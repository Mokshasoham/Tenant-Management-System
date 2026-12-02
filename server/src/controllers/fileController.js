import FileMetadata from '../models/FileMetadata.js';
import FileStorage from '../models/FileStorage.js';
import User from '../models/User.js';
import {
  verifyFileAccessPermission,
  generateSecureS3Url,
  generateLocalOneTimeToken,
  verifyLocalOneTimeToken
} from '../services/fileService.js';
import { verifyToken } from '../utils/jwt.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import logger from '../utils/logger.js';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import path from 'path';
import storageConfig from '../platform/config/storage.js';
import { resolveSafeStoragePath, isPathWithinRoot } from '../platform/storage/storageProvider.js';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

let s3Client;
if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
  s3Client = new S3Client({
    region: process.env.AWS_REGION || 'us-east-1',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
  });
}

export const getS3Client = () => s3Client;
export const setS3Client = (client) => { s3Client = client; };

/**
 * Endpoint to obtain a temporary secure signed URL or local fallback URL.
 * GET /api/files/signed-url/:fileId
 */
export const getSignedUrlForFile = asyncHandler(async (req, res) => {
  const { fileId } = req.params;
  const { url, key } = req.query;

  let fileRecord;
  if (fileId && fileId !== 'resolve' && mongoose.Types.ObjectId.isValid(fileId)) {
    fileRecord = await FileMetadata.findById(fileId);
  } else if (url) {
    let relativeUrl = url;
    try {
      if (url.startsWith('http')) {
        const parsedUrl = new URL(url);
        relativeUrl = parsedUrl.pathname + parsedUrl.search;
      }
    } catch (_) {}
    
    fileRecord = await FileMetadata.findOne({ 
      $or: [
        { url: url },
        { url: relativeUrl },
        { key: url },
        { key: relativeUrl.replace(/^\//, '') }
      ]
    });
    
    if (!fileRecord) {
      const filename = url.split('/').pop();
      if (filename) {
        fileRecord = await FileMetadata.findOne({
          $or: [
            { filename },
            { key: { $regex: new RegExp(filename + '$') } }
          ]
        });
      }
    }
  } else if (key) {
    fileRecord = await FileMetadata.findOne({ key });
  }

  if (!fileRecord) {
    throw new AppError('File metadata not found', 404);
  }

  const resolvedFileId = fileRecord._id;

  // Permission Check
  const hasAccess = await verifyFileAccessPermission(req.user, fileRecord);
  if (!hasAccess) {
    logger.warn(`[FileController] Access Denied: User ${req.user.userId} attempted to access file ${resolvedFileId}`);
    throw new AppError('Forbidden: You do not have permission to access this file', 403);
  }

  // If S3 is active, generate secure presigned URL
  if (s3Client && process.env.AWS_S3_BUCKET_NAME) {
    const signedUrl = await generateSecureS3Url(fileRecord);
    if (signedUrl) {
      logger.info(`[FileController] Secure S3 signed URL generated for fileId: ${resolvedFileId}`);
      return res.status(200).json({ success: true, url: signedUrl });
    }
  }

  // Local fallback signed URL with a temporary short-lived token
  const tempToken = generateLocalOneTimeToken(resolvedFileId.toString(), req.user.userId);
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.get('host');
  const localSignedUrl = `${protocol}://${host}/api/files/download/${resolvedFileId}?token=${tempToken}`;

  logger.info(`[FileController] Local fallback signed URL generated for fileId: ${resolvedFileId}`);
  res.status(200).json({ success: true, url: localSignedUrl, fileId: resolvedFileId });
});

/**
 * Centralized file download/streaming handler.
 * GET /api/files/download/:fileId
 */
export const downloadFile = asyncHandler(async (req, res) => {
  const { fileId } = req.params;

  if (!mongoose.Types.ObjectId.isValid(fileId)) {
    throw new AppError('Invalid file ID format', 400);
  }

  const fileRecord = await FileMetadata.findById(fileId);
  if (!fileRecord) {
    throw new AppError('File not found', 404);
  }

  // Authenticate user from standard req.user, Authorization header, or specialized file query token
  let currentUser = req.user;

  // 1. Authorization header: standard application access tokens
  const authHeader = req.headers?.authorization;
  const headerToken = (typeof authHeader === 'string' && authHeader.startsWith('Bearer '))
    ? authHeader.split(' ')[1]
    : null;

  if (!currentUser && headerToken) {
    try {
      const decoded = verifyToken(headerToken);
      if (decoded && decoded.userId) {
        const user = await User.findById(decoded.userId)
          .select('tokenVersion isActive role isSuperAdmin')
          .lean();

        if (user && user.isActive) {
          const storedVersion = (user.tokenVersion !== undefined && user.tokenVersion !== null && !isNaN(Number(user.tokenVersion)))
            ? Number(user.tokenVersion)
            : 0;

          let claimVersion = 0;
          let isValidClaim = true;
          if (decoded.tokenVersion !== undefined && decoded.tokenVersion !== null) {
            const parsed = Number(decoded.tokenVersion);
            if (isNaN(parsed)) isValidClaim = false;
            else claimVersion = parsed;
          }

          if (isValidClaim && claimVersion === storedVersion) {
            currentUser = {
              ...decoded,
              userId: user._id.toString(),
              _id: user._id,
              id: user._id.toString(),
              role: user.role,
              isSuperAdmin: Boolean(user.role === 'super_admin' || user.isSuperAdmin === true),
            };
          }
        }
      }
    } catch (_) {
      // Ignored: Header token is invalid or expired
    }
  }

  // 2. Query token: ONLY specialized short-lived one-time file tokens bound to fileId
  const queryToken = req.query?.token || req.query?.authorization;
  if (queryToken) {
    // SECURITY: Never call verifyToken() on query tokens and never treat query tokens as application session JWTs.
    // Query tokens are strictly restricted to verifyLocalOneTimeToken(queryToken, fileId).
    const isValidOneTime = verifyLocalOneTimeToken(queryToken, fileId);
    if (!isValidOneTime) {
      throw new AppError('Unauthorized: Invalid, expired, or unauthorized query token', 401);
    }

    try {
      const decodedPayload = jwt.decode(queryToken);
      // Do NOT copy a role claim or invent user privileges from specialized file tokens.
      currentUser = {
        userId: decodedPayload?.userId?.toString?.() || decodedPayload?.userId,
      };
    } catch (_) {
      throw new AppError('Unauthorized: Malformed file token', 401);
    }
  }

  const PUBLIC_CATEGORIES = ['properties', 'reviews', 'avatars'];

  if (!currentUser && !PUBLIC_CATEGORIES.includes(fileRecord.category)) {
    throw new AppError('Unauthorized access: Authentication is required', 401);
  }

  // Permission Check
  if (currentUser && !PUBLIC_CATEGORIES.includes(fileRecord.category)) {
    const hasAccess = await verifyFileAccessPermission(currentUser, fileRecord);
    if (!hasAccess) {
      throw new AppError('Forbidden: Access denied to this file resource', 403);
    }
  }

  // Audit access
  fileRecord.downloadCount += 1;
  fileRecord.lastAccessedAt = new Date();
  await fileRecord.save();

  logger.info(`[FileController Auditing] Access logged for fileId: ${fileId}, MIME: ${fileRecord.mimeType}`);

  const bucketName = process.env.AWS_S3_BUCKET_NAME || process.env.S3_BUCKET_NAME;

  // 1. If S3 is active, stream from S3 or redirect
  if (s3Client && bucketName) {
    try {
      const command = new GetObjectCommand({
        Bucket: bucketName,
        Key: fileRecord.key,
      });
      const s3Url = await getSignedUrl(s3Client, command, { expiresIn: 300 });
      return res.redirect(s3Url);
    } catch (err) {
      logger.error('[FileController S3 Download Error] S3 redirect failed, checking local storages:', err.message);
    }
  }

  const cleanFilename = fileRecord.key ? fileRecord.key.split('/').pop() : fileRecord.filename;
  const category = fileRecord.category || (fileRecord.key && fileRecord.key.includes('/') ? fileRecord.key.split('/')[0] : 'uploads');
  const safeFilename = path.basename(cleanFilename || '');
  const safeCategory = path.basename(category || '');

  // 2. Check local disk storage with strict path containment
  let localFilePath = null;
  try {
    localFilePath = resolveSafeStoragePath(storageConfig.localPath, safeCategory, safeFilename);
  } catch (pathErr) {
    logger.warn(`[FileController Download] Unsafe storage path for fileId ${fileId}: ${pathErr.message}`);
  }

  if (localFilePath && fs.existsSync(localFilePath)) {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', fileRecord.mimeType || 'application/octet-stream');

    const isDownload = req.query.download === 'true' || req.query.disposition === 'attachment';
    const disposition = isDownload ? 'attachment' : 'inline';
    res.setHeader('Content-Disposition', `${disposition}; filename="${fileRecord.filename || safeFilename}"`);

    return res.sendFile(localFilePath);
  }

  // 3. Legacy Fallback: streaming from MongoDB FileStorage collection (for older seeded/DB records)
  const dbFile = await FileStorage.findOne({ filename: safeFilename });
  if (dbFile && dbFile.data) {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', fileRecord.mimeType || dbFile.mimeType || 'application/octet-stream');

    const isDownload = req.query.download === 'true' || req.query.disposition === 'attachment';
    const disposition = isDownload ? 'attachment' : 'inline';
    res.setHeader('Content-Disposition', `${disposition}; filename="${fileRecord.filename || safeFilename}"`);

    return res.send(dbFile.data);
  }

  throw new AppError('File binary content not found', 404);
});

/**
 * Access file directly by filename (supporting /api/files/access/:filename)
 */
export const accessFileByFilename = asyncHandler(async (req, res) => {
  const { filename } = req.params;
  if (!filename || typeof filename !== 'string') {
    throw new AppError('Filename parameter is required', 400);
  }

  // Reject traversal markers, separators, drive letters, UNC, and null bytes early
  if (filename.includes('..') || filename.includes('/') || filename.includes('\\') ||
      filename.includes('\0') || /^[a-zA-Z]:/.test(filename) || filename.startsWith('\\\\')) {
    throw new AppError('Invalid filename: path traversal characters are not permitted', 400);
  }

  const safeFilename = path.basename(filename.trim());
  if (!safeFilename || safeFilename === '.' || safeFilename === '..') {
    throw new AppError('Invalid filename parameter', 400);
  }

  // 1. Try FileMetadata lookup
  const meta = await FileMetadata.findOne({
    $or: [
      { filename: safeFilename },
      { key: new RegExp(safeFilename + '$', 'i') },
      { key: `properties/${safeFilename}` },
      { key: `chat/${safeFilename}` },
      { key: `avatars/${safeFilename}` },
      { key: `maintenance/${safeFilename}` },
      { key: `leases/${safeFilename}` },
      { key: `invoices/${safeFilename}` },
      { key: `kyc/${safeFilename}` }
    ]
  });

  if (meta) {
    const PUBLIC_CATEGORIES = ['properties', 'reviews', 'avatars'];
    const category = meta.category || (meta.key && meta.key.includes('/') ? path.basename(meta.key.split('/')[0]) : 'properties');
    if (!PUBLIC_CATEGORIES.includes(category)) {
      throw new AppError('Forbidden: Access to private files requires authentication', 403);
    }
    const cleanName = meta.key ? path.basename(meta.key) : safeFilename;
    let localFilePath = null;
    try {
      localFilePath = resolveSafeStoragePath(storageConfig.localPath, category, cleanName);
    } catch (err) {
      logger.warn(`[FileController Access] Unsafe storage path in meta for ${safeFilename}: ${err.message}`);
    }

    // Check disk first
    if (localFilePath && fs.existsSync(localFilePath)) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', meta.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename="${meta.filename || cleanName}"`);
      return res.sendFile(localFilePath);
    }

    // Check legacy FileStorage
    const fileData = await FileStorage.findOne({ filename: cleanName });
    if (fileData && fileData.data) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', meta.mimeType || fileData.mimeType || 'image/webp');
      res.setHeader('Content-Disposition', `inline; filename="${meta.filename || cleanName}"`);
      return res.send(fileData.data);
    }
  }

  // 2. Try direct local disk lookup across public categories only with strict path containment
  const PUBLIC_CATEGORIES = ['properties', 'reviews', 'avatars'];
  for (const cat of PUBLIC_CATEGORIES) {
    let diskPath = null;
    try {
      diskPath = resolveSafeStoragePath(storageConfig.localPath, cat, safeFilename);
    } catch (_) {
      continue;
    }
    if (diskPath && fs.existsSync(diskPath)) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename="${safeFilename}"`);
      return res.sendFile(diskPath);
    }
  }

  // 3. Reject orphaned private category prefixes before legacy FileStorage lookup
  const PRIVATE_FILENAME_PREFIX = /^(?:chat|kyc|leases?|invoices?|receipts?|maintenance|maint|before|during|after|voicenote|verification|inspections?|feedback)[-_]/i;
  if (PRIVATE_FILENAME_PREFIX.test(safeFilename)) {
    throw new AppError('Forbidden: Access to private files requires authentication', 403);
  }

  // 4. Try legacy FileStorage lookup directly (non-private legacy filenames only)
  const dbFile = await FileStorage.findOne({ filename: safeFilename });
  if (dbFile && dbFile.data) {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', dbFile.mimeType || 'image/webp');
    res.setHeader('Content-Disposition', `inline; filename="${safeFilename}"`);
    return res.send(dbFile.data);
  }

  throw new AppError('File not found', 404);
});

/**
 * Temporary backward-compatible alias resolver.
 * Handles old pathing (/uploads/:category/:filename) internally.
 */
export const resolveLegacyUploadAlias = asyncHandler(async (req, res, next) => {
  const { category, filename } = req.params;

  if (!category || !filename ||
      category.includes('..') || category.includes('/') || category.includes('\\') || category.includes('\0') ||
      filename.includes('..') || filename.includes('/') || filename.includes('\\') || filename.includes('\0') ||
      /^[a-zA-Z]:/.test(category) || /^[a-zA-Z]:/.test(filename) ||
      category.startsWith('\\\\') || filename.startsWith('\\\\')) {
    throw new AppError('Invalid upload alias path parameters', 400);
  }

  const key = `${category}/${filename}`;

  const fileRecord = await FileMetadata.findOne({ $or: [{ key }, { filename }] });
  if (!fileRecord) {
    // If not found in metadata, let index.js next handler check filesystem or regenerate
    return next();
  }

  const PUBLIC_CATEGORIES = ['properties', 'reviews', 'avatars'];

  // If it's a public asset, serve it directly
  if (PUBLIC_CATEGORIES.includes(fileRecord.category)) {
    // Audit access
    fileRecord.downloadCount += 1;
    fileRecord.lastAccessedAt = new Date();
    await fileRecord.save();

    const bucketName = process.env.AWS_S3_BUCKET_NAME || process.env.S3_BUCKET_NAME;
    if (s3Client && bucketName) {
      try {
        const command = new GetObjectCommand({
          Bucket: bucketName,
          Key: fileRecord.key,
        });
        const s3Url = await getSignedUrl(s3Client, command, { expiresIn: 300 });
        return res.redirect(s3Url);
      } catch (err) {
        logger.error('[LegacyAlias S3 Error]:', err);
      }
    }

    // Check disk with strict path containment
    const cleanName = path.basename(fileRecord.key ? fileRecord.key.split('/').pop() : fileRecord.filename);
    const safeCategory = path.basename(category);
    let localFilePath = null;
    try {
      localFilePath = resolveSafeStoragePath(storageConfig.localPath, safeCategory, cleanName);
    } catch (err) {
      logger.warn(`[LegacyAlias Disk Path Error]: ${err.message}`);
    }

    if (localFilePath && fs.existsSync(localFilePath)) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', fileRecord.mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${fileRecord.filename || cleanName}"`);
      return res.sendFile(localFilePath);
    }

    const dbFile = await FileStorage.findOne({ filename: cleanName });
    if (dbFile && dbFile.data) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', fileRecord.mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${fileRecord.filename}"`);
      return res.send(dbFile.data);
    }
  }

  // For private files, redirect them to access route if credentials/tokens present
  const hasAuth = req.headers?.authorization || req.query?.token || req.query?.authorization;
  if (hasAuth) {
    // Map request parameters to run through standard download logic
    req.params.fileId = fileRecord._id.toString();
    return downloadFile(req, res, next);
  }

  res.status(403).json({
    success: false,
    message: 'Forbidden: Private file access requires permission headers or temporary signed tokens'
  });
});
