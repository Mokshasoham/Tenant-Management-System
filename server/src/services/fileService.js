import { PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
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
  getConfiguredUploadProvider,
  getR2Config,
  getS3Config,
  getUploadTimeoutMs,
} from '../platform/config/storage.js';
import {
  getR2Client,
  getS3Client,
  setR2ClientOverride,
  setS3ClientOverride,
  resetStorageClients,
  classifyLegacyCloudUrl,
} from '../platform/storage/storageClientFactory.js';
import { resolveSafeStoragePath, isPathWithinRoot } from '../platform/storage/storageProvider.js';
import { isManagerPropertyOwner } from '../utils/managerHelper.js';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export { getR2Client, getS3Client };
export const setR2Client = (client) => { setR2ClientOverride(client); };
export const setS3Client = (client) => { setS3ClientOverride(client); };
export const resetS3Client = () => { resetStorageClients(); };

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
  [FILE_CATEGORIES.AVATARS]: ['image/jpeg', 'image/png', 'image/webp'],
  [FILE_CATEGORIES.MAINTENANCE]: [
    'image/jpeg', 'image/png', 'image/webp', 'image/gif',
    'video/mp4', 'video/webm', 'video/quicktime',
    'audio/webm', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/ogg', 'audio/mp4',
    'application/pdf', 'text/plain',
    'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ],
  [FILE_CATEGORIES.REPORTS]: [
    'application/pdf',
    'text/csv',
    'application/csv',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel'
  ]
};

const MAX_FILE_SIZE = {
  [FILE_CATEGORIES.CHAT]: 10 * 1024 * 1024,        // 10MB
  [FILE_CATEGORIES.KYC]: 5 * 1024 * 1024,          // 5MB
  [FILE_CATEGORIES.PROPERTIES]: 50 * 1024 * 1024,  // 50MB (Supports 4K HD images & property video clips)
  [FILE_CATEGORIES.LEASES]: 10 * 1024 * 1024,      // 10MB
  [FILE_CATEGORIES.INVOICES]: 10 * 1024 * 1024,    // 10MB
  [FILE_CATEGORIES.REVIEWS]: 5 * 1024 * 1024,      // 5MB
  [FILE_CATEGORIES.AVATARS]: 5 * 1024 * 1024,      // 5MB
  [FILE_CATEGORIES.MAINTENANCE]: 20 * 1024 * 1024, // 20MB (Matches maintenanceRoutes multer limit)
  [FILE_CATEGORIES.REPORTS]: 20 * 1024 * 1024      // 20MB
};

/**
 * Deterministically resolves the owning storage provider for a FileMetadata document
 * without assuming missing storageProvider is MongoDB or substituting missing buckets.
 */
export const resolveStoredRecordProvider = (fileRecord, env = process.env) => {
  if (!fileRecord || typeof fileRecord !== 'object') {
    return { provider: 'unresolved', bucket: null, region: null, key: null, explicit: false, source: 'missing_record' };
  }

  const explicitProvider = typeof fileRecord.storageProvider === 'string'
    ? fileRecord.storageProvider.trim().toLowerCase()
    : '';
  const recordedBucket = typeof fileRecord.storageBucket === 'string'
    ? fileRecord.storageBucket.trim()
    : '';
  const fallbackKey = fileRecord.key || null;

  if (explicitProvider) {
    if (explicitProvider === 'r2') {
      if (!recordedBucket) {
        return {
          provider: 'unresolved',
          bucket: null,
          region: null,
          key: fallbackKey,
          explicit: true,
          source: 'missing_bucket',
        };
      }
      return {
        provider: 'r2',
        bucket: recordedBucket,
        region: fileRecord.storageRegion || 'auto',
        key: fallbackKey,
        explicit: true,
        source: 'metadata',
      };
    }
    if (explicitProvider === 's3') {
      if (!recordedBucket) {
        return {
          provider: 'unresolved',
          bucket: null,
          region: null,
          key: fallbackKey,
          explicit: true,
          source: 'missing_bucket',
        };
      }
      const s3 = getS3Config(env);
      return {
        provider: 's3',
        bucket: recordedBucket,
        region: fileRecord.storageRegion || s3.region || null,
        key: fallbackKey,
        explicit: true,
        source: 'metadata',
      };
    }
    if (explicitProvider === 'mongodb' || explicitProvider === 'local') {
      return {
        provider: explicitProvider,
        bucket: null,
        region: null,
        key: fallbackKey,
        explicit: true,
        source: 'metadata',
      };
    }
    return {
      provider: 'unresolved',
      bucket: null,
      region: null,
      key: fallbackKey,
      explicit: true,
      source: 'unknown_provider',
    };
  }

  // Legacy record without explicit storageProvider — classify stored URL strictly
  const urlClass = classifyLegacyCloudUrl(fileRecord.url, env);
  if (urlClass.provider === 's3') {
    const resolvedBucket = recordedBucket || urlClass.bucket || '';
    if (!resolvedBucket) {
      return {
        provider: 'unresolved',
        bucket: null,
        region: null,
        key: fallbackKey || urlClass.key || null,
        explicit: false,
        source: 'missing_bucket',
      };
    }
    const s3 = getS3Config(env);
    return {
      provider: 's3',
      bucket: resolvedBucket,
      region: fileRecord.storageRegion || urlClass.region || s3.region || null,
      key: fallbackKey || urlClass.key || null,
      explicit: false,
      source: 'legacy_url_s3',
    };
  }
  if (urlClass.provider === 'r2') {
    const resolvedBucket = recordedBucket || urlClass.bucket || '';
    if (!resolvedBucket) {
      return {
        provider: 'unresolved',
        bucket: null,
        region: null,
        key: fallbackKey || urlClass.key || null,
        explicit: false,
        source: 'missing_bucket',
      };
    }
    return {
      provider: 'r2',
      bucket: resolvedBucket,
      region: 'auto',
      key: fallbackKey || urlClass.key || null,
      explicit: false,
      source: 'legacy_url_r2',
    };
  }
  if (urlClass.provider === 'unknown_external') {
    return {
      provider: 'unresolved',
      bucket: null,
      region: null,
      key: fallbackKey,
      explicit: false,
      source: 'unknown_external_url',
    };
  }

  return {
    provider: 'legacy',
    bucket: null,
    region: null,
    key: fallbackKey,
    explicit: false,
    source: 'legacy_probe',
  };
};

/**
 * Single deterministic legacy owner check for records without explicit storageProvider.
 * Checks verified local path, MongoDB FileStorage, and S3 HeadObject (ONLY when bucket is recorded on fileRecord.storageBucket).
 * Returns exactly one owner, or fails closed as 'ambiguous' (>1 match) or 'not_found' (0 matches).
 */
export const resolveVerifiedLegacyOwner = async (fileRecord, env = process.env) => {
  const cleanFilename = fileRecord?.key ? fileRecord.key.split('/').pop() : fileRecord?.filename;
  const category = fileRecord?.category || (fileRecord?.key && fileRecord.key.includes('/') ? fileRecord.key.split('/')[0] : 'uploads');
  const safeFilename = path.basename(cleanFilename || '');
  const safeCategory = path.basename(category || '');

  const matches = [];
  let localFilePath = null;
  let dbFile = null;
  let s3Info = null;

  if (safeFilename && safeCategory) {
    try {
      const candidatePath = resolveSafeStoragePath(storageConfig.localPath, safeCategory, safeFilename);
      if (candidatePath && fs.existsSync(candidatePath)) {
        localFilePath = candidatePath;
        matches.push('local');
      }
    } catch (_) {}
  }

  if (safeFilename) {
    dbFile = await FileStorage.findOne({ filename: safeFilename });
    if (dbFile && dbFile.data) {
      matches.push('mongodb');
    } else {
      dbFile = null;
    }
  }

  const recordedBucket = typeof fileRecord?.storageBucket === 'string'
    ? fileRecord.storageBucket.trim()
    : '';
  const s3Cfg = getS3Config(env);
  const s3Client = getS3Client(env);
  if (recordedBucket && fileRecord?.key && s3Client) {
    const existsInS3 = await objectExistsInCloud(
      { provider: 's3', bucket: recordedBucket, key: fileRecord.key },
      env
    );
    if (existsInS3) {
      s3Info = {
        provider: 's3',
        bucket: recordedBucket,
        region: fileRecord.storageRegion || s3Cfg.region || null,
        key: fileRecord.key,
      };
      matches.push('s3');
    }
  }

  if (matches.length === 1) {
    return {
      status: 'resolved',
      provider: matches[0],
      safeFilename,
      safeCategory,
      localFilePath,
      dbFile,
      s3Info,
    };
  }
  if (matches.length > 1) {
    return {
      status: 'ambiguous',
      owners: matches,
    };
  }
  return {
    status: 'not_found',
    safeFilename,
    safeCategory,
  };
};

/**
 * Resolves the active provider for NEW uploads only (never affects legacy read routing).
 */
export const resolveActiveUploadTarget = (env = process.env) => {
  const appEnv = String(env.APP_ENV || '').trim().toLowerCase();
  const configured = getConfiguredUploadProvider(env);
  const r2 = getR2Config(env);
  const r2Client = getR2Client(env);
  const s3 = getS3Config(env);
  const s3Client = getS3Client(env);

  if (appEnv === 'staging' && !configured) {
    throw new AppError(
      'STAGING STORAGE CONFIGURATION ERROR: STORAGE_PROVIDER must be explicitly configured for staging uploads.',
      500
    );
  }

  if (configured === 'r2') {
    if (!r2Client || !r2.bucketName) {
      throw new AppError('Cloudflare R2 storage is selected (STORAGE_PROVIDER=r2) but not properly configured.', 503);
    }
    return { provider: 'r2', client: r2Client, bucketName: r2.bucketName, region: 'auto' };
  }

  if (configured === 's3') {
    if (!s3Client || !s3.bucketName) {
      throw new AppError('AWS S3 storage is selected (STORAGE_PROVIDER=s3) but not properly configured.', 503);
    }
    return { provider: 's3', client: s3Client, bucketName: s3.bucketName, region: s3.region };
  }

  if (configured === 'mongodb') {
    if (!isStagingMongoStorageAllowed(env)) {
      throw new AppError('MongoDB FileStorage uploads are only permitted when APP_ENV=staging and STAGING_ALLOW_MONGO_STORAGE=true.', 500);
    }
    return { provider: 'mongodb', client: null, bucketName: null, region: null };
  }

  if (configured === 'local') {
    if (appEnv === 'staging' || storageConfig.isProduction || !storageConfig.allowLocalStorage) {
      throw new AppError('Local disk storage is not permitted in this environment.', 500);
    }
    return { provider: 'local', client: null, bucketName: null, region: null };
  }

  if (configured) {
    throw new AppError(`Unsupported STORAGE_PROVIDER "${configured}".`, 500);
  }

  // Non-staging automatic resolution when STORAGE_PROVIDER is unset (preserves dev/test/prod behavior)
  if (r2Client && r2.bucketName) {
    return { provider: 'r2', client: r2Client, bucketName: r2.bucketName, region: 'auto' };
  }
  if (s3Client && s3.bucketName) {
    return { provider: 's3', client: s3Client, bucketName: s3.bucketName, region: s3.region };
  }
  if (!storageConfig.isProduction && storageConfig.allowLocalStorage) {
    return { provider: 'local', client: null, bucketName: null, region: null };
  }
  if (isStagingMongoStorageAllowed(env)) {
    return { provider: 'mongodb', client: null, bucketName: null, region: null };
  }

  logger.error('[FileService] Cloud storage backend is required in production environment but not configured.');
  throw new AppError('File storage backend is not configured for production environment.', 500);
};

/**
 * Checks whether an object exists in R2 or S3 using HeadObjectCommand.
 * Returns true on 200, false on 404/NoSuchKey/NotFound, and rethrows transient/auth failures.
 */
export const objectExistsInCloud = async ({ provider, bucket, key }, env = process.env) => {
  if (!key || !bucket) return false;
  const client = provider === 'r2' ? getR2Client(env) : (provider === 's3' ? getS3Client(env) : null);
  if (!client) {
    throw new AppError(`Storage provider "${provider}" client is not configured.`, 503);
  }

  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (err) {
    const httpStatus = err?.$metadata?.httpStatusCode;
    const code = err?.name || err?.Code || '';
    if (httpStatus === 404 || code === 'NotFound' || code === 'NoSuchKey') {
      return false;
    }
    throw err;
  }
};

/**
 * Verifies that an existing deduplication candidate exists on the exact same
 * verified provider and bucket as activeTarget.
 *
 * Order: provider + bucket match are checked FIRST so no cross-provider HeadObject call is ever issued.
 * Non-404 HeadObject errors are caught, logged, and skip deduplication (fail-closed without deleting existing objects).
 */
const verifyObjectExistsForDeduplication = async (existingMetadata, activeTarget, fallbackCategory, env = process.env) => {
  const resolved = resolveStoredRecordProvider(existingMetadata, env);
  if (resolved.provider === 'unresolved') {
    return { canDeduplicate: false, verifiedProvider: 'unresolved', storageExists: false, reason: resolved.source || 'unresolved' };
  }

  const isActiveCloud = activeTarget.provider === 'r2' || activeTarget.provider === 's3';

  if (resolved.provider === 'r2' || resolved.provider === 's3') {
    if (resolved.provider !== activeTarget.provider) {
      return { canDeduplicate: false, verifiedProvider: resolved.provider, storageExists: false, reason: 'provider_mismatch' };
    }
    if (!resolved.bucket || !activeTarget.bucketName || resolved.bucket !== activeTarget.bucketName) {
      return { canDeduplicate: false, verifiedProvider: resolved.provider, storageExists: false, reason: 'bucket_mismatch' };
    }
    if (!resolved.key) {
      return { canDeduplicate: false, verifiedProvider: resolved.provider, storageExists: false, reason: 'missing_key' };
    }
    try {
      const exists = await objectExistsInCloud(
        { provider: resolved.provider, bucket: resolved.bucket, key: resolved.key },
        env
      );
      return {
        canDeduplicate: exists,
        verifiedProvider: resolved.provider,
        storageExists: exists,
        reason: exists ? undefined : 'object_missing',
      };
    } catch (headErr) {
      logger.warn(
        `[FileService Deduplication] HeadObject verification failed for ${resolved.provider} key "${resolved.key}": ${headErr.message}. Skipping deduplication.`
      );
      return { canDeduplicate: false, verifiedProvider: resolved.provider, storageExists: false, reason: 'verification_error' };
    }
  }

  if (isActiveCloud) {
    return { canDeduplicate: false, verifiedProvider: resolved.provider, storageExists: false, reason: 'provider_mismatch' };
  }

  const cleanName = existingMetadata.key ? existingMetadata.key.split('/').pop() : existingMetadata.filename;
  const categoryDir = existingMetadata.category || fallbackCategory;
  let diskPath = null;
  try {
    diskPath = resolveSafeStoragePath(storageConfig.localPath, categoryDir, cleanName);
  } catch (_) {}

  let verifiedProvider = resolved.provider;
  let storageExists = false;

  if (resolved.provider === 'legacy') {
    const diskExists = Boolean(diskPath && fs.existsSync(diskPath));
    const dbExists = diskExists ? false : Boolean(await FileStorage.findOne({ filename: cleanName }));
    if (diskExists) {
      verifiedProvider = 'local';
      storageExists = true;
    } else if (dbExists) {
      verifiedProvider = 'mongodb';
      storageExists = true;
    }
  } else if (resolved.provider === 'local') {
    storageExists = Boolean(diskPath && fs.existsSync(diskPath));
  } else if (resolved.provider === 'mongodb') {
    storageExists = Boolean(await FileStorage.findOne({ filename: cleanName }));
  }

  if (verifiedProvider !== activeTarget.provider) {
    return { canDeduplicate: false, verifiedProvider, storageExists, reason: 'provider_mismatch' };
  }

  return {
    canDeduplicate: storageExists,
    verifiedProvider,
    storageExists,
    reason: storageExists ? undefined : 'object_missing',
  };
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
  let buffer, filePath, filename, mimeType, category, uploaderId, relatedEntityId, relatedModelName, rawExpiresAt;

  if (Buffer.isBuffer(optionsOrBuffer)) {
    buffer = optionsOrBuffer;
    filename = typeof filenameParam === 'string' ? filenameParam : 'uploaded-file.bin';
    mimeType = typeof mimeTypeParam === 'string' ? mimeTypeParam : 'application/octet-stream';
    category = typeof categoryParam === 'string' ? categoryParam : 'chat';
    uploaderId = uploaderIdParam || null;
    relatedEntityId = relatedEntityIdParam || null;
    relatedModelName = relatedModelNameParam || null;
    rawExpiresAt = undefined;
  } else {
    buffer = optionsOrBuffer?.buffer;
    filePath = optionsOrBuffer?.filePath;
    filename = typeof optionsOrBuffer?.filename === 'string' ? optionsOrBuffer.filename : 'uploaded-file.bin';
    mimeType = typeof optionsOrBuffer?.mimeType === 'string' ? optionsOrBuffer.mimeType : 'application/octet-stream';
    category = typeof optionsOrBuffer?.category === 'string' ? optionsOrBuffer.category : 'chat';
    uploaderId = optionsOrBuffer?.uploaderId || null;
    relatedEntityId = optionsOrBuffer?.relatedEntityId || null;
    relatedModelName = optionsOrBuffer?.relatedModelName || null;
    rawExpiresAt = optionsOrBuffer?.expiresAt;
  }

  let expiresAt = null;
  if (rawExpiresAt !== undefined && rawExpiresAt !== null) {
    const parsedExpiry = rawExpiresAt instanceof Date ? rawExpiresAt : new Date(rawExpiresAt);
    if (Number.isNaN(parsedExpiry.getTime())) {
      throw new AppError('Invalid expiresAt timestamp.', 400);
    }
    expiresAt = parsedExpiry;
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

  const activeTarget = resolveActiveUploadTarget(process.env);
  const isCloudUpload = activeTarget.provider === 'r2' || activeTarget.provider === 's3';

  if (uploaderId) {
    const dedupQuery = {
      sha256,
      uploader: uploaderId,
      category,
      relatedEntity: relatedEntityId || null,
    };
    const existingMetadata = await FileMetadata.findOne(dedupQuery);
    if (existingMetadata) {
      const isExpiredReport = category === 'reports'
        && existingMetadata.expiresAt
        && Date.now() >= new Date(existingMetadata.expiresAt).getTime();

      if (isExpiredReport) {
        logger.info(`[FileService Deduplication] Skipping expired report FileMetadata ${existingMetadata._id}; uploading fresh export.`);
      } else {
        const dedupCheck = await verifyObjectExistsForDeduplication(
          existingMetadata,
          activeTarget,
          category,
          process.env
        );

        if (dedupCheck.canDeduplicate) {
          logger.info(`[FileService Deduplication] Identical verified file found on active provider "${activeTarget.provider}" for uploader ${uploaderId} (SHA256: ${sha256}). Reusing existing file.`);
          existingMetadata._isDeduplicated = true;
          if (existingMetadata._doc) existingMetadata._doc._isDeduplicated = true;
          return existingMetadata;
        } else if (!dedupCheck.storageExists && dedupCheck.verifiedProvider === activeTarget.provider && !isCloudUpload) {
          logger.warn(`[FileService Deduplication] Found stale FileMetadata ${existingMetadata._id} without storage content. Removing stale metadata.`);
          await FileMetadata.deleteOne({ _id: existingMetadata._id });
        }
        // On skipped/failed cloud deduplication, never delete the existing object or metadata; proceed with fresh upload.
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

  // Canonical backend-gated download URL for ALL providers (never store direct bucket URLs)
  const url = `/api/files/download/pending`;

  // 3. Persist binary strictly to the active upload target (zero silent fallback)
  if (isCloudUpload) {
    const providerLabel = activeTarget.provider === 'r2' ? 'Cloudflare R2' : 'AWS S3';
    logger.info(`[FileService] Uploading ${filename} to ${providerLabel} key: ${key}`);
    const abortController = new AbortController();
    const timeoutMs = getUploadTimeoutMs(category, process.env);
    let timeoutId;

    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        abortController.abort();
        reject(new AppError('File storage service timed out. Please try again.', 503));
      }, timeoutMs);
    });

    const body = filePath ? fs.createReadStream(filePath) : buffer;
    const params = {
      Bucket: activeTarget.bucketName,
      Key: key,
      Body: body,
      ContentType: mimeType,
      ContentLength: fileSize,
    };

    try {
      const command = new PutObjectCommand(params);
      const uploadPromise = activeTarget.client.send(command, { abortSignal: abortController.signal });
      await Promise.race([uploadPromise, timeoutPromise]);
      clearTimeout(timeoutId);
    } catch (err) {
      clearTimeout(timeoutId);
      const rawEndpoint = process.env.AWS_S3_ENDPOINT;
      const trimmedEndpoint = typeof rawEndpoint === 'string' ? rawEndpoint.trim() : '';
      const stackHead = typeof err?.stack === 'string'
        ? err.stack.split('\n').slice(0, 3).join(' | ')
        : 'none';
      logger.error(
        `[FileService ${providerLabel}] Upload failed for key ${key}: ${err?.message} | ` +
        `name=${err?.name || 'unknown'} code=${err?.code || 'none'} httpStatus=${err?.$metadata?.httpStatusCode ?? 'none'} stack=${stackHead} | ` +
        `endpointType=${typeof rawEndpoint} endpointLen=${typeof rawEndpoint === 'string' ? rawEndpoint.length : 0} ` +
        `startsWithHttp=${trimmedEndpoint.startsWith('http://')} startsWithHttps=${trimmedEndpoint.startsWith('https://')} ` +
        `forcePathStyle=${JSON.stringify(process.env.AWS_S3_FORCE_PATH_STYLE ?? null)}`
      );
      // Do not nullify the client. Do not fall back to MongoDB or local disk.
      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError('File storage service is temporarily unavailable. Please try again.', 503);
    }
  } else if (activeTarget.provider === 'local') {
    // 4a. Local Disk storage (non-production development/test only)
    logger.info(`[FileService] Storing ${filename} to local filesystem.`);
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
    } catch (err) {
      logger.error('[FileService Local Fallback Error] Failed to persist file to disk:', err);
      if (err instanceof AppError) throw err;
      throw new AppError('File storage persistence failure', 500);
    }
  } else if (activeTarget.provider === 'mongodb') {
    // 4b. Staging-only MongoDB FileStorage fallback (APP_ENV=staging && STAGING_ALLOW_MONGO_STORAGE=true)
    if (fileSize > MAX_STAGING_MONGO_FILE_BYTES) {
      throw new AppError(
        `File exceeds the ${MAX_STAGING_MONGO_FILE_BYTES / (1024 * 1024)} MiB staging MongoDB storage limit. Configure cloud storage for larger uploads.`,
        413
      );
    }

    logger.info(`[FileService] Storing ${filename} in staging MongoDB FileStorage.`);
    try {
      const storageBuffer = filePath ? await fs.promises.readFile(filePath) : buffer;
      await FileStorage.findOneAndUpdate(
        { filename: cleanFilename },
        { filename: cleanFilename, mimeType, data: storageBuffer },
        { upsert: true, new: true }
      );
    } catch (err) {
      logger.error('[FileService Staging Mongo Fallback Error] Failed to persist file:', err);
      if (err instanceof AppError) throw err;
      throw new AppError('File storage persistence failure', 500);
    }
  } else {
    logger.error('[FileService] Cloud storage backend is required in production environment but not configured.');
    throw new AppError('File storage backend is not configured for production environment.', 500);
  }

  // 5. Store Metadata record in MongoDB with confirmed-rollback cleanup on failure
  try {
    const fileRecord = await FileMetadata.create({
      filename,
      mimeType,
      size: fileSize,
      url,
      key,
      storageProvider: activeTarget.provider,
      storageBucket: activeTarget.bucketName || null,
      storageRegion: activeTarget.region || null,
      sha256,
      category,
      uploader: uploaderId,
      relatedEntity: relatedEntityId,
      relatedModel: relatedModelName,
      ...(expiresAt ? { expiresAt } : {}),
    });

    fileRecord.url = `/api/files/download/${fileRecord._id}`;
    if (typeof fileRecord.save === 'function') {
      await fileRecord.save();
    }

    fileRecord._isDeduplicated = false;
    if (fileRecord._doc) fileRecord._doc._isDeduplicated = false;

    return fileRecord;
  } catch (dbErr) {
    logger.error(`[FileService Rollback] FileMetadata creation failed for ${key}. Rolling back uploaded storage file: ${dbErr.message}`);
    try {
      await deleteFileFromStorage(key, path.basename(key), {
        storageProvider: activeTarget.provider,
        storageBucket: activeTarget.bucketName || null,
        forceMetadataCleanup: true, // Strictly pre-commit upload rollback
      });
    } catch (rollbackErr) {
      logger.error(`[FileService Rollback] Failed to remove uploaded object after metadata error (provider=${activeTarget.provider}, bucket=${activeTarget.bucketName || 'none'}, key=${key}): ${rollbackErr.message}`);
    }
    throw new AppError(`File metadata record creation failed: ${dbErr.message}`, 500);
  }
};

const sanitizeContentDispositionFilename = (filename) => {
  if (!filename || typeof filename !== 'string') return 'file';
  const cleaned = path.basename(filename)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 255);
  return cleaned || 'file';
};

/**
 * Generates a short-lived presigned GET URL for an R2 or S3 file record.
 * Supports explicit disposition ('inline' | 'attachment') while remaining backward-compatible with inlineDisposition.
 */
export const generateCloudSignedUrl = async (
  fileRecord,
  { expiresIn = 900, inlineDisposition = true, disposition = null, resolvedProviderInfo = null } = {}
) => {
  if (
    fileRecord?.category === 'reports'
    && fileRecord.expiresAt
    && Date.now() >= new Date(fileRecord.expiresAt).getTime()
  ) {
    throw new AppError('Export has expired', 410);
  }

  const resolved = resolvedProviderInfo || resolveStoredRecordProvider(fileRecord, process.env);
  if (resolved.provider !== 'r2' && resolved.provider !== 's3') {
    return null;
  }

  const client = resolved.provider === 'r2' ? getR2Client(process.env) : getS3Client(process.env);
  if (!client || !resolved.bucket || !resolved.key) {
    return null;
  }

  const effectiveDisposition = (disposition === 'attachment' || disposition === 'inline')
    ? disposition
    : (inlineDisposition ? 'inline' : null);

  const commandInput = {
    Bucket: resolved.bucket,
    Key: resolved.key,
    ...(effectiveDisposition && fileRecord.mimeType ? { ResponseContentType: fileRecord.mimeType } : {}),
    ...(effectiveDisposition && fileRecord.filename
      ? { ResponseContentDisposition: `${effectiveDisposition}; filename="${sanitizeContentDispositionFilename(fileRecord.filename)}"` }
      : {}),
  };

  const command = new GetObjectCommand(commandInput);
  return await getSignedUrl(client, command, { expiresIn });
};

/**
 * Generates secure temporary signed URL (backward-compatible wrapper).
 */
export const generateSecureS3Url = async (fileRecord, options = {}) => {
  return generateCloudSignedUrl(fileRecord, { expiresIn: 900, inlineDisposition: true, ...options });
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

  // Load User record to get email, role, admin status, and KYC ownership references
  const currentUserRecord = await User.findById(currentUserId).select('email role isSuperAdmin kycDocuments kycFileIds');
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
    // Primary check: explicit relatedEntity matches current user
    if (relatedEntity && relatedEntity.toString() === currentUserId.toString()) {
      return true;
    }
    // Legacy fallback: allow owner when file record is explicitly linked in kycFileIds or kycDocuments
    const fileIdStr = fileRecord._id ? String(fileRecord._id) : '';
    const canonicalUrl = fileIdStr ? `/api/files/download/${fileIdStr}` : '';
    const recordUrl = typeof fileRecord.url === 'string' ? fileRecord.url.trim() : '';
    const legacyUrls = Array.isArray(currentUserRecord.kycDocuments)
      ? currentUserRecord.kycDocuments.filter((u) => typeof u === 'string' && u.trim()).map((u) => u.trim())
      : [];
    const fileIdSet = new Set(
      Array.isArray(currentUserRecord.kycFileIds)
        ? currentUserRecord.kycFileIds.filter(Boolean).map((id) => String(id))
        : []
    );
    if (fileIdStr && fileIdSet.has(fileIdStr)) {
      return true;
    }
    if (recordUrl && legacyUrls.includes(recordUrl)) {
      return true;
    }
    if (canonicalUrl && legacyUrls.includes(canonicalUrl)) {
      return true;
    }
    return false;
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

  if (category === 'reports') {
    // Reports are private to their creator and admins (checked above)
    return false;
  }

  return false;
};

/**
 * Deletes a file from its EXACT verified owning storage provider (R2, S3, MongoDB FileStorage, or local disk).
 *
 * Safeguards:
 * - Never substitutes a missing cloud bucket with the currently configured bucket.
 * - Fails closed (HTTP 409) preserving metadata when provider identity is unresolved or legacy/ambiguous.
 * - Never attempts multi-provider deletion for a single record.
 * - On cloud delete failure, FileMetadata is PRESERVED unless options.forceMetadataCleanup === true
 *   (restricted exclusively to confirmed pre-commit upload rollbacks).
 */
export const deleteFileFromStorage = async (key, filename, options = {}) => {
  const {
    storageProvider: explicitProvider,
    storageBucket: explicitBucket,
    url: storedUrl,
    forceMetadataCleanup = false,
  } = options || {};

  const targetFilename = typeof filename === 'string'
    ? filename
    : (typeof key === 'string' ? path.basename(key) : null);

  // 1. Resolve provider FIRST
  const resolved = resolveStoredRecordProvider(
    { storageProvider: explicitProvider, storageBucket: explicitBucket, url: storedUrl, key },
    process.env
  );

  // 2. Fail closed on unresolved or legacy (ambiguous) — zero deletions attempted, metadata preserved
  if (resolved.provider === 'unresolved' || resolved.provider === 'legacy') {
    const reason = resolved.source === 'missing_bucket'
      ? 'storage bucket metadata is missing'
      : 'storage provider could not be verified';
    logger.error(`[FileService Delete Error] Refusing delete (${reason}) for key: ${key}`);
    throw new AppError(`Cannot delete: ${reason}; metadata preserved for recovery.`, 409);
  }

  let cloudDeleteFailed = false;
  let cloudError = null;

  // 3. Delete from EXACTLY ONE verified provider
  if (resolved.provider === 'r2') {
    const r2Client = getR2Client(process.env);
    if (!r2Client || !resolved.bucket || !resolved.key) {
      cloudDeleteFailed = true;
      cloudError = new AppError('Cloudflare R2 delete configuration is incomplete.', 503);
      logger.error(`[FileService R2 Delete Error] Incomplete R2 config for key: ${key}`);
    } else {
      logger.info(`[FileService] Deleting R2 key: ${resolved.key} from bucket: ${resolved.bucket}`);
      try {
        await r2Client.send(new DeleteObjectCommand({ Bucket: resolved.bucket, Key: resolved.key }));
      } catch (err) {
        const httpStatus = err?.$metadata?.httpStatusCode;
        const code = err?.name || err?.Code || '';
        const isNotFound = httpStatus === 404 || code === 'NotFound' || code === 'NoSuchKey';
        if (isNotFound) {
          logger.info(`[FileService] R2 key already absent (idempotent delete): bucket=${resolved.bucket}, key=${resolved.key}`);
        } else {
          cloudDeleteFailed = true;
          cloudError = err;
          logger.error(`[FileService R2 Delete Error] bucket=${resolved.bucket}, key=${resolved.key}:`, err);
        }
      }
    }

    if (cloudDeleteFailed && !forceMetadataCleanup) {
      throw new AppError('Failed to delete file from cloud storage; metadata preserved for recovery.', 502);
    }
  } else if (resolved.provider === 's3') {
    const s3Client = getS3Client(process.env);
    if (!s3Client || !resolved.bucket || !resolved.key) {
      cloudDeleteFailed = true;
      cloudError = new AppError('AWS S3 delete configuration is incomplete.', 503);
      logger.error(`[FileService S3 Delete Error] Incomplete S3 config for key: ${key}`);
    } else {
      logger.info(`[FileService] Deleting S3 key: ${resolved.key} from bucket: ${resolved.bucket}`);
      try {
        await s3Client.send(new DeleteObjectCommand({ Bucket: resolved.bucket, Key: resolved.key }));
      } catch (err) {
        const httpStatus = err?.$metadata?.httpStatusCode;
        const code = err?.name || err?.Code || '';
        const isNotFound = httpStatus === 404 || code === 'NotFound' || code === 'NoSuchKey';
        if (isNotFound) {
          logger.info(`[FileService] S3 key already absent (idempotent delete): bucket=${resolved.bucket}, key=${resolved.key}`);
        } else {
          cloudDeleteFailed = true;
          cloudError = err;
          logger.error(`[FileService S3 Delete Error] bucket=${resolved.bucket}, key=${resolved.key}:`, err);
        }
      }
    }

    if (cloudDeleteFailed && !forceMetadataCleanup) {
      throw new AppError('Failed to delete file from cloud storage; metadata preserved for recovery.', 502);
    }
  } else if (resolved.provider === 'mongodb') {
    if (targetFilename) {
      await FileStorage.deleteOne({ filename: targetFilename });
    }
  } else if (resolved.provider === 'local') {
    if (targetFilename) {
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
  }

  // 4. Delete FileMetadata ONLY if cloud delete succeeded OR forceMetadataCleanup === true
  try {
    if (targetFilename && (!cloudDeleteFailed || forceMetadataCleanup)) {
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
    }
  } catch (err) {
    logger.error(
      `[FileService Metadata Delete Error] Failed to remove FileMetadata (provider=${resolved.provider}, bucket=${resolved.bucket || 'none'}, key=${resolved.key || key || 'none'}): ${err.message}`
    );
    if (!forceMetadataCleanup && cloudError) {
      throw cloudError;
    }
    throw new AppError(
      `Storage deletion completed, but metadata cleanup failed (provider=${resolved.provider}, key=${resolved.key || key || targetFilename}). Retry safely.`,
      500
    );
  }
};
