import FileMetadata from '../models/FileMetadata.js';
import FileStorage from '../models/FileStorage.js';
import User from '../models/User.js';
import ReportAudit from '../modules/reporting/models/ReportAudit.js';
import {
  verifyFileAccessPermission,
  generateCloudSignedUrl,
  generateLocalOneTimeToken,
  verifyLocalOneTimeToken,
  resolveStoredRecordProvider,
  resolveVerifiedLegacyOwner,
  getS3Client as getSharedS3Client,
  getR2Client as getSharedR2Client,
  setS3Client as setSharedS3Client,
  setR2Client as setSharedR2Client,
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

export const getS3Client = () => getSharedS3Client();
export const setS3Client = (client) => { setSharedS3Client(client); };
export const getR2Client = () => getSharedR2Client();
export const setR2Client = (client) => { setSharedR2Client(client); };

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const sanitizeFilename = (filename) => {
  if (!filename || typeof filename !== 'string') return 'file';
  const cleaned = path.basename(filename)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 255);
  return cleaned || 'file';
};

const resolveLegacyOwnerOr503 = async (fileRecord) => {
  try {
    return await resolveVerifiedLegacyOwner(fileRecord, process.env);
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    logger.error(`[FileController] Legacy storage verification failed for fileId ${fileRecord?._id}: ${err.message}`);
    throw new AppError('Storage provider is temporarily unavailable.', 503);
  }
};

const recordDownloadAudit = async (fileRecord, fileId) => {
  fileRecord.downloadCount = (fileRecord.downloadCount || 0) + 1;
  fileRecord.lastAccessedAt = new Date();
  await fileRecord.save();
  logger.info(`[FileController Auditing] Access logged for fileId: ${fileId}, MIME: ${fileRecord.mimeType}`);
};

const ensureReportNotExpired = async (fileRecord) => {
  if (!fileRecord || fileRecord.category !== 'reports') return;

  let expiresAt = fileRecord.expiresAt || null;
  if (!expiresAt && fileRecord._id) {
    const audit = await ReportAudit.findOne({ fileId: fileRecord._id }).select('expiresAt').lean();
    if (audit?.expiresAt) {
      expiresAt = audit.expiresAt;
    }
  }

  if (expiresAt && Date.now() >= new Date(expiresAt).getTime()) {
    throw new AppError('Export has expired', 410);
  }
};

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
            { key: { $regex: new RegExp(`${escapeRegex(filename)}$`) } }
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

  await ensureReportNotExpired(fileRecord);

  // Provider-aware presigned URL generation (strict routing; never blind-redirect legacy MongoDB files)
  const resolved = resolveStoredRecordProvider(fileRecord, process.env);

  if (resolved.provider === 'r2' || resolved.provider === 's3') {
    const signedUrl = await generateCloudSignedUrl(fileRecord, { expiresIn: 900, inlineDisposition: true, resolvedProviderInfo: resolved });
    if (!signedUrl) {
      throw new AppError(`Storage provider "${resolved.provider}" is currently unavailable.`, 503);
    }
    logger.info(`[FileController] Secure ${resolved.provider.toUpperCase()} signed URL generated for fileId: ${resolvedFileId}`);
    return res.status(200).json({ success: true, url: signedUrl, fileId: resolvedFileId });
  }

  if (resolved.provider === 'unresolved') {
    const msg = resolved.source === 'missing_bucket'
      ? 'File storage bucket could not be verified.'
      : 'File storage location could not be verified.';
    throw new AppError(msg, 404);
  }

  // For legacy records with no explicit storageProvider, run single deterministic owner resolution
  if (resolved.provider === 'legacy') {
    const owner = await resolveLegacyOwnerOr503(fileRecord);
    if (owner.status === 'ambiguous') {
      throw new AppError('File storage location is ambiguous across multiple providers.', 409);
    }
    if (owner.status === 'not_found') {
      throw new AppError('File binary content not found', 404);
    }
    if (owner.provider === 's3') {
      const s3SignedUrl = await generateCloudSignedUrl(fileRecord, { expiresIn: 900, inlineDisposition: true, resolvedProviderInfo: owner.s3Info });
      if (!s3SignedUrl) {
        throw new AppError('Storage provider "s3" is currently unavailable.', 503);
      }
      return res.status(200).json({ success: true, url: s3SignedUrl, fileId: resolvedFileId });
    }
  }

  // Local / MongoDB fallback signed URL with a temporary short-lived token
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

  await ensureReportNotExpired(fileRecord);

  const disposition = (req.query?.download === 'true' || req.query?.disposition === 'attachment')
    ? 'attachment'
    : 'inline';

  const resolved = resolveStoredRecordProvider(fileRecord, process.env);

  // Strict explicit cloud provider routing (no blind cross-provider fallback)
  if (resolved.provider === 'r2' || resolved.provider === 's3') {
    const cloudUrl = await generateCloudSignedUrl(fileRecord, {
      expiresIn: 300,
      disposition,
      resolvedProviderInfo: resolved,
    });
    if (!cloudUrl) {
      throw new AppError(`Storage provider "${resolved.provider}" is currently unavailable.`, 503);
    }
    await recordDownloadAudit(fileRecord, fileId);
    return res.redirect(cloudUrl);
  }

  if (resolved.provider === 'unresolved') {
    const msg = resolved.source === 'missing_bucket'
      ? 'File storage bucket could not be verified.'
      : 'File storage location could not be verified.';
    throw new AppError(msg, 404);
  }

  const cleanFilename = fileRecord.key ? fileRecord.key.split('/').pop() : fileRecord.filename;
  const category = fileRecord.category || (fileRecord.key && fileRecord.key.includes('/') ? fileRecord.key.split('/')[0] : 'uploads');
  const safeFilename = path.basename(cleanFilename || '');
  const safeCategory = path.basename(category || '');

  // Explicit MongoDB-only routing
  if (resolved.provider === 'mongodb') {
    const dbFile = await FileStorage.findOne({ filename: safeFilename });
    if (dbFile && dbFile.data) {
      await recordDownloadAudit(fileRecord, fileId);
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', fileRecord.mimeType || dbFile.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `${disposition}; filename="${sanitizeFilename(fileRecord.filename || safeFilename)}"`);

      return res.send(dbFile.data);
    }
    throw new AppError('File binary content not found', 404);
  }

  // Explicit local disk routing
  if (resolved.provider === 'local') {
    let localFilePath = null;
    try {
      localFilePath = resolveSafeStoragePath(storageConfig.localPath, safeCategory, safeFilename);
    } catch (pathErr) {
      logger.warn(`[FileController Download] Unsafe storage path for fileId ${fileId}: ${pathErr.message}`);
    }

    if (localFilePath && fs.existsSync(localFilePath)) {
      await recordDownloadAudit(fileRecord, fileId);
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', fileRecord.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `${disposition}; filename="${sanitizeFilename(fileRecord.filename || safeFilename)}"`);

      return res.sendFile(localFilePath);
    }
    throw new AppError('File binary content not found', 404);
  }

  // Legacy records: single deterministic owner resolution (never guess bucket/provider)
  const owner = await resolveLegacyOwnerOr503(fileRecord);
  if (owner.status === 'ambiguous') {
    throw new AppError('File storage location is ambiguous across multiple providers.', 409);
  }
  if (owner.status === 'not_found') {
    throw new AppError('File binary content not found', 404);
  }

  if (owner.provider === 'local') {
    await recordDownloadAudit(fileRecord, fileId);
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', fileRecord.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `${disposition}; filename="${sanitizeFilename(fileRecord.filename || owner.safeFilename)}"`);

    return res.sendFile(owner.localFilePath);
  }

  if (owner.provider === 'mongodb') {
    await recordDownloadAudit(fileRecord, fileId);
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', fileRecord.mimeType || owner.dbFile.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `${disposition}; filename="${sanitizeFilename(fileRecord.filename || owner.safeFilename)}"`);

    return res.send(owner.dbFile.data);
  }

  if (owner.provider === 's3') {
    const s3Url = await generateCloudSignedUrl(fileRecord, {
      expiresIn: 300,
      disposition,
      resolvedProviderInfo: owner.s3Info,
    });
    if (!s3Url) {
      throw new AppError('Storage provider "s3" is currently unavailable.', 503);
    }
    await recordDownloadAudit(fileRecord, fileId);
    return res.redirect(s3Url);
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
      { key: new RegExp(`${escapeRegex(safeFilename)}$`, 'i') },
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
    const resolvedMeta = resolveStoredRecordProvider(meta, process.env);
    if (resolvedMeta.provider === 'r2' || resolvedMeta.provider === 's3') {
      const cloudUrl = await generateCloudSignedUrl(meta, {
        expiresIn: 300,
        inlineDisposition: false,
        resolvedProviderInfo: resolvedMeta,
      });
      if (!cloudUrl) {
        throw new AppError(`Storage provider "${resolvedMeta.provider}" is currently unavailable.`, 503);
      }
      return res.redirect(cloudUrl);
    }
    if (resolvedMeta.provider === 'unresolved') {
      const msg = resolvedMeta.source === 'missing_bucket'
        ? 'File storage bucket could not be verified.'
        : 'File storage location could not be verified.';
      throw new AppError(msg, 404);
    }

    const cleanName = meta.key ? path.basename(meta.key) : safeFilename;
    if (resolvedMeta.provider === 'mongodb') {
      const fileData = await FileStorage.findOne({ filename: cleanName });
      if (fileData && fileData.data) {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Content-Type', meta.mimeType || fileData.mimeType || 'image/webp');
        res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(meta.filename || cleanName)}"`);
        return res.send(fileData.data);
      }
      throw new AppError('File not found', 404);
    }

    if (resolvedMeta.provider === 'local') {
      let localFilePath = null;
      try {
        localFilePath = resolveSafeStoragePath(storageConfig.localPath, category, cleanName);
      } catch (err) {
        logger.warn(`[FileController Access] Unsafe storage path in meta for ${safeFilename}: ${err.message}`);
      }
      if (localFilePath && fs.existsSync(localFilePath)) {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Content-Type', meta.mimeType || 'application/octet-stream');
        res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(meta.filename || cleanName)}"`);
        return res.sendFile(localFilePath);
      }
      throw new AppError('File not found', 404);
    }

    // Legacy record: single deterministic owner resolution (never fall through to metadata-less lookups)
    const owner = await resolveLegacyOwnerOr503(meta);
    if (owner.status === 'ambiguous') {
      throw new AppError('File storage location is ambiguous across multiple providers.', 409);
    }
    if (owner.status === 'not_found') {
      throw new AppError('File not found', 404);
    }
    if (owner.provider === 'local') {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', meta.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(meta.filename || owner.safeFilename)}"`);
      return res.sendFile(owner.localFilePath);
    }
    if (owner.provider === 'mongodb') {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', meta.mimeType || owner.dbFile.mimeType || 'image/webp');
      res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(meta.filename || owner.safeFilename)}"`);
      return res.send(owner.dbFile.data);
    }
    if (owner.provider === 's3') {
      const s3Url = await generateCloudSignedUrl(meta, {
        expiresIn: 300,
        inlineDisposition: false,
        resolvedProviderInfo: owner.s3Info,
      });
      if (!s3Url) {
        throw new AppError('Storage provider "s3" is currently unavailable.', 503);
      }
      return res.redirect(s3Url);
    }
    throw new AppError('File not found', 404);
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
      res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(safeFilename)}"`);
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
    res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(safeFilename)}"`);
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
    const resolvedAlias = resolveStoredRecordProvider(fileRecord, process.env);
    if (resolvedAlias.provider === 'r2' || resolvedAlias.provider === 's3') {
      const cloudUrl = await generateCloudSignedUrl(fileRecord, {
        expiresIn: 300,
        inlineDisposition: false,
        resolvedProviderInfo: resolvedAlias,
      });
      if (!cloudUrl) {
        throw new AppError(`Storage provider "${resolvedAlias.provider}" is currently unavailable.`, 503);
      }
      await recordDownloadAudit(fileRecord, fileRecord._id);
      return res.redirect(cloudUrl);
    }
    if (resolvedAlias.provider === 'unresolved') {
      const msg = resolvedAlias.source === 'missing_bucket'
        ? 'File storage bucket could not be verified.'
        : 'File storage location could not be verified.';
      throw new AppError(msg, 404);
    }

    const cleanName = path.basename(fileRecord.key ? fileRecord.key.split('/').pop() : fileRecord.filename);
    if (resolvedAlias.provider === 'local') {
      const safeCategory = path.basename(category);
      let localFilePath = null;
      try {
        localFilePath = resolveSafeStoragePath(storageConfig.localPath, safeCategory, cleanName);
      } catch (err) {
        logger.warn(`[LegacyAlias Disk Path Error]: ${err.message}`);
      }
      if (localFilePath && fs.existsSync(localFilePath)) {
        await recordDownloadAudit(fileRecord, fileRecord._id);
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Content-Type', fileRecord.mimeType);
        res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(fileRecord.filename || cleanName)}"`);
        return res.sendFile(localFilePath);
      }
      throw new AppError('File binary content not found', 404);
    }

    if (resolvedAlias.provider === 'mongodb') {
      const dbFile = await FileStorage.findOne({ filename: cleanName });
      if (dbFile && dbFile.data) {
        await recordDownloadAudit(fileRecord, fileRecord._id);
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Content-Type', fileRecord.mimeType);
        res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(fileRecord.filename || cleanName)}"`);
        return res.send(dbFile.data);
      }
      throw new AppError('File binary content not found', 404);
    }

    // Legacy record: single deterministic owner resolution (never fall through to 403 or guess bucket)
    const owner = await resolveLegacyOwnerOr503(fileRecord);
    if (owner.status === 'ambiguous') {
      throw new AppError('File storage location is ambiguous across multiple providers.', 409);
    }
    if (owner.status === 'not_found') {
      throw new AppError('File binary content not found', 404);
    }
    if (owner.provider === 'local') {
      await recordDownloadAudit(fileRecord, fileRecord._id);
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', fileRecord.mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(fileRecord.filename || owner.safeFilename)}"`);
      return res.sendFile(owner.localFilePath);
    }
    if (owner.provider === 'mongodb') {
      await recordDownloadAudit(fileRecord, fileRecord._id);
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', fileRecord.mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${sanitizeFilename(fileRecord.filename || owner.safeFilename)}"`);
      return res.send(owner.dbFile.data);
    }
    if (owner.provider === 's3') {
      const s3Url = await generateCloudSignedUrl(fileRecord, {
        expiresIn: 300,
        inlineDisposition: false,
        resolvedProviderInfo: owner.s3Info,
      });
      if (!s3Url) {
        throw new AppError('Storage provider "s3" is currently unavailable.', 503);
      }
      await recordDownloadAudit(fileRecord, fileRecord._id);
      return res.redirect(s3Url);
    }
    throw new AppError('File binary content not found', 404);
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
