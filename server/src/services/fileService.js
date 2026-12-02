import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { AppError } from '../utils/errorHandling.js';
import mongoose from 'mongoose';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import jwt from 'jsonwebtoken';
import FileMetadata from '../models/FileMetadata.js';
import FileStorage from '../models/FileStorage.js';
import logger from '../utils/logger.js';
import config from '../config/config.js';
import storageConfig, {
  MAX_STAGING_MONGO_FILE_BYTES,
  isStagingMongoStorageAllowed,
} from '../platform/config/storage.js';
import { resolveSafeStoragePath, isPathWithinRoot } from '../platform/storage/storageProvider.js';
import { isManagerPropertyOwner } from '../utils/managerHelper.js';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let s3Client;

const initS3Client = () => {
  if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    return new S3Client({
      region: process.env.AWS_REGION || 'us-east-1',
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    });
  }
  return null;
};

s3Client = initS3Client();

export const getS3Client = () => s3Client;
export const setS3Client = (client) => { s3Client = client; };
export const resetS3Client = () => { s3Client = initS3Client(); };

import FILE_CATEGORIES from '../constants/fileCategories.js';

// CENTRALIZED ALLOWED TYPES
const ALLOWED_MIME_TYPES = {
  [FILE_CATEGORIES.CHAT]: [
    'image/jpeg', 'image/png', 'image/gif', 'image/webp',
    'video/mp4', 'video/mpeg', 'audio/mpeg', 'audio/wav', 'audio/mp3',
    'application/pdf', 'text/plain', 'application/zip', 'application/x-zip-compressed',
    'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  ],
  [FILE_CATEGORIES.KYC]: ['image/jpeg', 'image/png', 'application/pdf'],
  [FILE_CATEGORIES.PROPERTIES]: ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime', 'video/x-msvideo', 'video/avi'],
  [FILE_CATEGORIES.LEASES]: ['application/pdf'],
  [FILE_CATEGORIES.INVOICES]: ['application/pdf'],
  [FILE_CATEGORIES.REVIEWS]: ['image/jpeg', 'image/png'],
  [FILE_CATEGORIES.AVATARS]: ['image/jpeg', 'image/png', 'image/webp']
};

const MAX_FILE_SIZE = {
  [FILE_CATEGORIES.CHAT]: 10 * 1024 * 1024,      // 10MB
  [FILE_CATEGORIES.KYC]: 5 * 1024 * 1024,        // 5MB
  [FILE_CATEGORIES.PROPERTIES]: 50 * 1024 * 1024,// 50MB (Supports 4K HD images & property video clips)
  [FILE_CATEGORIES.LEASES]: 10 * 1024 * 1024,    // 10MB
  [FILE_CATEGORIES.INVOICES]: 10 * 1024 * 1024,  // 10MB
  [FILE_CATEGORIES.REVIEWS]: 5 * 1024 * 1024,    // 5MB
  [FILE_CATEGORIES.AVATARS]: 5 * 1024 * 1024     // 5MB
};

/**
 * Computes SHA-256 hash incrementally via read stream without buffering large files in RAM.
 */
export const computeFileSha256 = (filePath) => {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', (err) => reject(err));
  });
};

/**
 * Validates and uploads a file buffer or staged disk file to centralized AWS S3 or Local DB Fallback.
 * Creates a FileMetadata entry in MongoDB.
 * Supports both object payload { buffer, filePath, filename, ... } and positional parameters.
 */
export const uploadFileBuffer = async (
  optionsOrBuffer = {},
  filenameParam = null,
  mimeTypeParam = null,
  categoryParam = null,
  uploaderIdParam = null,
  relatedEntityIdParam = null,
  relatedModelNameParam = null
) => {
  let buffer, filePath, filename, mimeType, category, uploaderId, relatedEntityId, relatedModelName;

  if (Buffer.isBuffer(optionsOrBuffer)) {
    buffer = optionsOrBuffer;
    filename = typeof filenameParam === 'string' ? filenameParam : 'uploaded-file.bin';
    mimeType = typeof mimeTypeParam === 'string' ? mimeTypeParam : 'application/octet-stream';
    category = typeof categoryParam === 'string' ? categoryParam : 'chat';
    uploaderId = uploaderIdParam || null;
    relatedEntityId = relatedEntityIdParam || null;
    relatedModelName = relatedModelNameParam || null;
  } else {
    buffer = optionsOrBuffer?.buffer;
    filePath = optionsOrBuffer?.filePath;
    filename = typeof optionsOrBuffer?.filename === 'string' ? optionsOrBuffer.filename : 'uploaded-file.bin';
    mimeType = typeof optionsOrBuffer?.mimeType === 'string' ? optionsOrBuffer.mimeType : 'application/octet-stream';
    category = typeof optionsOrBuffer?.category === 'string' ? optionsOrBuffer.category : 'chat';
    uploaderId = optionsOrBuffer?.uploaderId || null;
    relatedEntityId = optionsOrBuffer?.relatedEntityId || null;
    relatedModelName = optionsOrBuffer?.relatedModelName || null;
  }

  if (!filePath && (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0)) {
    throw new AppError('File content buffer or filePath is required', 400);
  }

  let fileSize = 0;
  if (filePath) {
    if (typeof filePath !== 'string' || !fs.existsSync(filePath)) {
      throw new AppError('Specified filePath does not exist or is invalid', 400);
    }
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) {
      throw new AppError('Specified filePath is not a regular file', 400);
    }
    fileSize = stat.size;
  } else {
    fileSize = buffer.length;
  }

  // 1. Validation & Deduplication Check
  let sha256;
  if (filePath) {
    sha256 = await computeFileSha256(filePath);
  } else {
    sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  }

  const s3Bucket = process.env.AWS_S3_BUCKET_NAME || process.env.S3_BUCKET_NAME;
  const isS3Configured = Boolean(s3Client && s3Bucket);

  if (uploaderId) {
    const dedupQuery = {
      sha256,
      uploader: uploaderId,
      category,
      ...(relatedEntityId ? { relatedEntity: relatedEntityId } : {}),
    };
    const existingMetadata = await FileMetadata.findOne(dedupQuery);
    if (existingMetadata) {
      const cleanName = existingMetadata.key ? existingMetadata.key.split('/').pop() : existingMetadata.filename;
      const categoryDir = existingMetadata.category || category;
      let diskPath = null;
      try {
        diskPath = resolveSafeStoragePath(storageConfig.localPath, categoryDir, cleanName);
      } catch (_) {}
      const diskExists = diskPath && fs.existsSync(diskPath);
      const storageExists = diskExists || (await FileStorage.findOne({ filename: cleanName }));

      if (storageExists || isS3Configured) {
        logger.info(`[FileService Deduplication] Identical file found for uploader ${uploaderId} (SHA256: ${sha256}). Reusing existing file URL.`);
        existingMetadata._isDeduplicated = true;
        if (existingMetadata._doc) existingMetadata._doc._isDeduplicated = true;
        return existingMetadata;
      } else {
        logger.warn(`[FileService Deduplication] Found stale FileMetadata ${existingMetadata._id} without storage content. Removing stale metadata.`);
        await FileMetadata.deleteOne({ _id: existingMetadata._id });
      }
    }
  }

  const allowedTypes = ALLOWED_MIME_TYPES[category] || [];
  const maxSize = MAX_FILE_SIZE[category] || 10 * 1024 * 1024;

  if (allowedTypes.length > 0 && !allowedTypes.includes(mimeType)) {
    throw new AppError(`Mime type "${mimeType}" is not supported for ${category} uploads.`, 400);
  }

  if (fileSize > maxSize) {
    throw new AppError(`File size exceeds the limit of ${maxSize / (1024 * 1024)}MB for ${category}.`, 400);
  }

  // 2. Generate Unique Key
  const uniqueId = crypto.randomUUID();
  const safeFilename = typeof filename === 'string' ? path.basename(filename) : 'file.bin';
  const ext = path.extname(safeFilename) || '';
  const cleanFilename = `${category}-${uniqueId}${ext}`;
  const key = `${category}/${cleanFilename}`;

  let url = '';

  // 3. Upload to S3 if configured
  if (isS3Configured) {
    logger.info(`[FileService] Uploading ${filename} to AWS S3 key: ${key}`);
    const abortController = new AbortController();
    const timeoutMs = storageConfig.uploadTimeoutMs || 10000;
    let timeoutId;

    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        abortController.abort();
        reject(new AppError('File storage service timed out. Please try again.', 503));
      }, timeoutMs);
    });

    const s3Body = filePath ? fs.createReadStream(filePath) : buffer;
    const params = {
      Bucket: s3Bucket,
      Key: key,
      Body: s3Body,
      ContentType: mimeType,
      ContentLength: fileSize,
    };

    try {
      const command = new PutObjectCommand(params);
      const s3UploadPromise = s3Client.send(command, { abortSignal: abortController.signal });
      await Promise.race([s3UploadPromise, timeoutPromise]);
      clearTimeout(timeoutId);
      url = `https://${s3Bucket}.s3.${process.env.AWS_REGION || 'us-east-1'}.amazonaws.com/${key}`;
    } catch (err) {
      clearTimeout(timeoutId);
      logger.error(`[FileService S3] S3 upload failed for key ${key}: ${err.message}`);
      // Do not set s3Client = null. Do not fall back to MongoDB or disk.
      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError('File storage service is temporarily unavailable. Please try again.', 503);
    }
  } else if (!storageConfig.isProduction && storageConfig.allowLocalStorage) {
    // 4a. Local Disk storage (non-production development/test when S3 is not configured)
    logger.info(`[FileService] S3 not configured. Storing ${filename} to local filesystem.`);
    try {
      const localFilePath = resolveSafeStoragePath(storageConfig.localPath, category || 'chat', cleanFilename);
      const targetDir = path.dirname(localFilePath);

      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }

      if (filePath) {
        await fs.promises.copyFile(filePath, localFilePath);
      } else {
        await fs.promises.writeFile(localFilePath, buffer);
      }
      url = `/api/files/download/pending`;
    } catch (err) {
      logger.error('[FileService Local Fallback Error] Failed to persist file to disk:', err);
      if (err instanceof AppError) throw err;
      throw new AppError('File storage persistence failure', 500);
    }
  } else if (isStagingMongoStorageAllowed()) {
    // 4b. Staging-only MongoDB FileStorage fallback (APP_ENV=staging && STAGING_ALLOW_MONGO_STORAGE=true)
    if (fileSize > MAX_STAGING_MONGO_FILE_BYTES) {
      throw new AppError(
        `File exceeds the ${MAX_STAGING_MONGO_FILE_BYTES / (1024 * 1024)} MiB staging MongoDB storage limit. Configure S3 for larger uploads.`,
        413
      );
    }

    logger.info(`[FileService] S3 not configured. Storing ${filename} in staging MongoDB FileStorage.`);
    try {
      const storageBuffer = filePath ? await fs.promises.readFile(filePath) : buffer;
      await FileStorage.findOneAndUpdate(
        { filename: cleanFilename },
        { filename: cleanFilename, mimeType, data: storageBuffer },
        { upsert: true, new: true }
      );
      url = `/api/files/download/pending`;
    } catch (err) {
      logger.error('[FileService Staging Mongo Fallback Error] Failed to persist file:', err);
      if (err instanceof AppError) throw err;
      throw new AppError('File storage persistence failure', 500);
    }
  } else {
    logger.error('[FileService] S3 storage backend is required in production environment but not configured.');
    throw new AppError('File storage backend is not configured for production environment.', 500);
  }

  // 5. Store Metadata record in MongoDB with immediate storage rollback on failure
  try {
    const fileRecord = await FileMetadata.create({
      filename,
      mimeType,
      size: fileSize,
      url,
      key,
      sha256,
      category,
      uploader: uploaderId,
      relatedEntity: relatedEntityId,
      relatedModel: relatedModelName,
    });

    if (!isS3Configured) {
      fileRecord.url = `/api/files/download/${fileRecord._id}`;
      await fileRecord.save();
    }

    fileRecord._isDeduplicated = false;
    if (fileRecord._doc) fileRecord._doc._isDeduplicated = false;

    return fileRecord;
  } catch (dbErr) {
    logger.error(`[FileService Rollback] FileMetadata creation failed for ${key}. Rolling back uploaded storage file: ${dbErr.message}`);
    await deleteFileFromStorage(key, cleanFilename);
    throw new AppError(`File metadata record creation failed: ${dbErr.message}`, 500);
  }

  logger.info(`[FileService Success] Centralized metadata created for key: ${key}, fileId: ${fileRecord._id}`);
  return fileRecord;
};

/**
 * Generates secure temporary signed S3 URL.
 */
export const generateSecureS3Url = async (fileRecord) => {
  if (s3Client && process.env.AWS_S3_BUCKET_NAME) {
    const command = new GetObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: fileRecord.key,
      ResponseContentType: fileRecord.mimeType,
      ResponseContentDisposition: `inline; filename="${fileRecord.filename}"`
    });
    return await getSignedUrl(s3Client, command, { expiresIn: 900 }); // 15m
  }
  return null;
};

/**
 * Generates short-lived local access token for DB fallbacks.
 */
export const generateLocalOneTimeToken = (fileId, userId) => {
  return jwt.sign({ fileId, userId }, config.JWT_SECRET, { expiresIn: '15m' });
};

/**
 * Verifies short-lived local token.
 */
export const verifyLocalOneTimeToken = (token, fileId) => {
  try {
    const decoded = jwt.verify(token, config.JWT_SECRET);
    return decoded.fileId === fileId;
  } catch (err) {
    return false;
  }
};

/**
 * Centralized permissions checker.
 */
export const verifyFileAccessPermission = async (user, fileRecord) => {
  if (!user) return false;
  if (user.role === 'admin' || user.role === 'super_admin' || user.isSuperAdmin === true) return true;

  const currentUserId = user.userId || user._id;
  const { category, uploader, relatedEntity } = fileRecord;

  // Uploader always has access
  if (uploader && uploader.toString() === currentUserId?.toString()) {
    return true;
  }

  // Public categories
  if (['properties', 'reviews'].includes(category)) {
    return true;
  }

  const User = mongoose.model('User');
  const Tenant = mongoose.model('Tenant');

  // Load User record to get email, role and admin status
  const currentUserRecord = await User.findById(currentUserId).select('email role isSuperAdmin');
  if (!currentUserRecord) return false;

  if (currentUserRecord.role === 'admin' || currentUserRecord.role === 'super_admin' || currentUserRecord.isSuperAdmin === true) {
    return true;
  }

  // Resolve all corresponding Tenant profiles for this user email
  const tenants = await Tenant.find({ email: currentUserRecord.email });
  const tenantIds = tenants.map(t => t._id.toString());

  if (category === 'chat') {
    const Message = mongoose.model('Message');
    const msg = await Message.findOne({
      $or: [
        { attachments: { $elemMatch: { url: fileRecord.url } } },
        { attachments: { $elemMatch: { key: fileRecord.key } } }
      ]
    });
    if (msg) {
      if (msg.sender.toString() === currentUserId.toString() || msg.receiver.toString() === currentUserId.toString()) {
        return true;
      }
    }
    return false;
  }

  if (category === 'kyc') {
    // KYC relates to the User ID
    return relatedEntity && relatedEntity.toString() === currentUserId.toString();
  }

  if (category === 'leases') {
    const Lease = mongoose.model('Lease');
    let lease = null;
    if (relatedEntity && mongoose.Types.ObjectId.isValid(relatedEntity)) {
      lease = await Lease.findById(relatedEntity);
    }
    if (!lease && fileRecord._id) {
      lease = await Lease.findOne({
        $or: [
          { 'documents.fileId': fileRecord._id },
          { 'documents.url': { $regex: fileRecord._id.toString() } }
        ]
      });
    }
    if (!lease) return false;

    // Tenant Check (compares Tenant IDs or email)
    const leaseTenantId = (lease.tenant?._id || lease.tenant)?.toString();
    if (leaseTenantId && (tenantIds.includes(leaseTenantId) || (lease.tenant?.email === currentUserRecord.email))) {
      return true;
    }

    if (currentUserRecord && currentUserRecord.email) {
      const tenantDoc = await Tenant.findById(lease.tenant);
      if (tenantDoc && tenantDoc.email === currentUserRecord.email) {
        return true;
      }
    }

    // Manager/Owner Check
    if (currentUserRecord && currentUserRecord.role === 'manager') {
      if (lease.createdBy && lease.createdBy.toString() === currentUserId.toString()) return true;

      const Property = mongoose.model('Property');
      const property = await Property.findById(lease.property);
      if (property && (property.manager?.toString() === currentUserId.toString() || property.owner?.toString() === currentUserId.toString())) {
        return true;
      }
    }
    return false;
  }

  if (category === 'invoices' || category === 'receipts') {
    const Payment = mongoose.model('Payment');
    const Bill = mongoose.model('Bill');
    const Booking = mongoose.model('Booking');

    // 1. Check Payment linkage
    let payment = null;
    if (relatedEntity && mongoose.Types.ObjectId.isValid(relatedEntity)) {
      payment = await Payment.findById(relatedEntity);
    }
    if (!payment && fileRecord._id) {
      payment = await Payment.findOne({
        $or: [
          { fileId: fileRecord._id },
          { invoiceUrl: { $regex: fileRecord._id.toString() } }
        ]
      });
    }

    if (payment) {
      const payTenantId = (payment.tenant?._id || payment.tenant)?.toString();
      if (payTenantId && tenantIds.includes(payTenantId)) {
        return true;
      }
      if (currentUserRecord.role === 'manager') {
        if (payment.createdBy?.toString() === currentUserId.toString()) return true;
        const Property = mongoose.model('Property');
        const property = await Property.findById(payment.property);
        if (property && (property.manager?.toString() === currentUserId.toString() || property.owner?.toString() === currentUserId.toString())) {
          return true;
        }
      }
    }

    // 2. Check Bill linkage
    let bill = null;
    if (relatedEntity && mongoose.Types.ObjectId.isValid(relatedEntity)) {
      bill = await Bill.findById(relatedEntity);
    }
    if (!bill && fileRecord._id) {
      bill = await Bill.findOne({
        $or: [
          { fileId: fileRecord._id },
          { invoiceUrl: { $regex: fileRecord._id.toString() } }
        ]
      });
    }

    if (bill) {
      const billTenantId = (bill.tenant?._id || bill.tenant)?.toString();
      if (billTenantId && tenantIds.includes(billTenantId)) {
        return true;
      }
      if (currentUserRecord.role === 'manager') {
        const Property = mongoose.model('Property');
        const property = await Property.findById(bill.property);
        if (property && (property.manager?.toString() === currentUserId.toString() || property.owner?.toString() === currentUserId.toString())) {
          return true;
        }
      }
    }

    // 3. Check Booking linkage
    let booking = null;
    if (relatedEntity && mongoose.Types.ObjectId.isValid(relatedEntity)) {
      booking = await Booking.findById(relatedEntity);
    }
    if (booking) {
      if (booking.user?.toString() === currentUserId.toString()) return true;
      if (booking.manager?.toString() === currentUserId.toString()) return true;
    }

    return false;
  }

  if (category === 'maintenance') {
    const Maintenance = mongoose.model('Maintenance');
    let ticket = null;

    if (relatedEntity && mongoose.Types.ObjectId.isValid(relatedEntity)) {
      ticket = await Maintenance.findById(relatedEntity);
    }

    if (!ticket) {
      const fileUrl = fileRecord.url;
      const fileName = fileRecord.filename;
      ticket = await Maintenance.findOne({
        $or: [
          { 'attachments.url': fileUrl },
          { 'attachments.filename': fileName },
          { 'beforePhotos.url': fileUrl },
          { 'duringPhotos.url': fileUrl },
          { 'afterPhotos.url': fileUrl },
          { 'voiceNotes.url': fileUrl },
          { images: fileUrl }
        ]
      });
    }

    if (!ticket && fileRecord.filename) {
      const match = fileRecord.filename.match(/^(?:maint|before|during|after|voicenote)_([a-f0-9]{24})_/i);
      if (match && match[1] && mongoose.Types.ObjectId.isValid(match[1])) {
        ticket = await Maintenance.findById(match[1]);
      }
    }

    if (!ticket) return false;

    // 1. Requester Tenant Check
    const requesterId = (ticket.requestedBy?._id || ticket.requestedBy)?.toString();
    const ticketTenantId = (ticket.tenant?._id || ticket.tenant)?.toString();
    if (requesterId === currentUserId?.toString()) return true;
    if (ticketTenantId && tenantIds.includes(ticketTenantId)) return true;

    // 2. Assigned Technician Check
    const assignedTechId = (ticket.assignedTo?._id || ticket.assignedTo || ticket.technicianId?._id || ticket.technicianId)?.toString();
    if (assignedTechId && assignedTechId === currentUserId?.toString()) return true;

    // 3. Property Manager Check
    if (currentUserRecord.role === 'manager') {
      const Property = mongoose.model('Property');
      const property = await Property.findById(ticket.property);
      if (property && (property.manager?.toString() === currentUserId.toString() || property.owner?.toString() === currentUserId.toString())) {
        return true;
      }
    }

    return false;
  }

  if (category === 'inspections' || (relatedEntity && fileRecord.relatedModel === 'PropertyInspection')) {
    const PropertyInspection = mongoose.model('PropertyInspection');
    let inspection = null;
    if (relatedEntity && mongoose.Types.ObjectId.isValid(relatedEntity)) {
      inspection = await PropertyInspection.findById(relatedEntity).populate('lease property');
    }
    if (!inspection && fileRecord.url) {
      inspection = await PropertyInspection.findOne({
        $or: [
          { beforePhotos: fileRecord.url },
          { damagePhotos: fileRecord.url },
          { afterRepairPhotos: fileRecord.url }
        ]
      }).populate('lease property');
    }
    if (inspection) {
      if (currentUserRecord.role === 'manager') {
        const propId = inspection.property?._id || inspection.property;
        const isOwner = await isManagerPropertyOwner(propId, currentUserId);
        if (isOwner) return true;
      }
      const leaseTenantId = (inspection.lease?.tenant?._id || inspection.lease?.tenant)?.toString();
      if (leaseTenantId && tenantIds.includes(leaseTenantId)) return true;
    }
    return false;
  }

  if (category === 'feedback' || (relatedEntity && (fileRecord.relatedModel === 'ExitFeedback' || fileRecord.relatedModel === 'Feedback'))) {
    const ExitFeedback = mongoose.model('ExitFeedback');
    const Feedback = mongoose.model('Feedback');
    let fb = null;
    if (relatedEntity && mongoose.Types.ObjectId.isValid(relatedEntity)) {
      fb = await ExitFeedback.findById(relatedEntity).populate('lease property') ||
           await Feedback.findById(relatedEntity).populate('lease property');
    }
    if (fb) {
      if (currentUserRecord.role === 'manager') {
        const propId = fb.property?._id || fb.property;
        const isOwner = await isManagerPropertyOwner(propId, currentUserId);
        if (isOwner) return true;
      }
      const tenantId = (fb.tenant?._id || fb.tenant)?.toString();
      if (tenantId && (tenantIds.includes(tenantId) || tenantId === currentUserId.toString())) return true;
    }
    return false;
  }

  return false;
};

/**
 * Deletes file from S3 bucket and local fallback storages.
 */
export const deleteFileFromStorage = async (key, filename) => {
  if (key && s3Client && process.env.AWS_S3_BUCKET_NAME) {
    logger.info(`[FileService] Deleting S3 key: ${key}`);
    try {
      const command = new DeleteObjectCommand({
        Bucket: process.env.AWS_S3_BUCKET_NAME,
        Key: key
      });
      await s3Client.send(command);
    } catch (err) {
      logger.error(`[FileService S3 Delete Error] Key: ${key}:`, err);
    }
  }

  try {
    const targetFilename = typeof filename === 'string' ? filename : (typeof key === 'string' ? path.basename(key) : null);
    if (targetFilename) {
      await FileStorage.deleteOne({ filename: targetFilename });
      const metadataFilter = (typeof key === 'string' && key.trim())
        ? {
            $or: [
              { key },
              { url: `/api/files/access/${targetFilename}` }
            ]
          }
        : {
            $or: [
              { filename: targetFilename },
              { url: `/api/files/access/${targetFilename}` }
            ]
          };
      await FileMetadata.deleteMany(metadataFilter);
      const categoryDir = typeof key === 'string' && key.includes('/') ? path.basename(key.split('/')[0]) : 'avatars';
      const safeTarget = path.basename(targetFilename);
      let localPath = null;
      try {
        localPath = resolveSafeStoragePath(storageConfig.localPath, categoryDir, safeTarget);
      } catch (_) {}
      if (localPath && fs.existsSync(localPath)) {
        fs.unlinkSync(localPath);
      }
    }
  } catch (err) {
    logger.error(`[FileService Local Delete Error] Filename: ${filename}:`, err);
  }
};
