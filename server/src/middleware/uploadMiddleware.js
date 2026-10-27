import multer from 'multer';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { AppError } from '../utils/errorHandling.js';
import storageConfig from '../platform/config/storage.js';
import { isPathWithinRoot } from '../platform/storage/storageProvider.js';

const kycFilter = (req, file, cb) => {
  if (file.mimetype.startsWith('image/') || file.mimetype === 'application/pdf') {
    cb(null, true);
  } else {
    cb(new AppError('Invalid file type. Only JPG, PNG and PDF are allowed.', 400), false);
  }
};

export const uploadKYC = multer({
  storage: multer.memoryStorage(),
  fileFilter: kycFilter,
  limits: { fileSize: 5 * 1024 * 1024 } // 5MB limit
});

export const uploadChat = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    const mimePrefixes = ['image/', 'video/', 'audio/', 'text/'];
    const mimeTypes = [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/zip',
      'application/x-zip-compressed'
    ];
    
    const isAllowedPrefix = mimePrefixes.some(prefix => file.mimetype.startsWith(prefix));
    const isAllowedMime = mimeTypes.includes(file.mimetype);
    
    if (isAllowedPrefix || isAllowedMime) {
      cb(null, true);
    } else {
      cb(new AppError('File type not supported for chat. Allowed: Images, Videos, Audio, PDFs, Documents, Text, ZIP', 400), false);
    }
  }
});

export const uploadMemory = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, fieldSize: 50 * 1024 * 1024 }, // 50MB limit (supports 4K HD images & high bitrate video clips)
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/')) {
      cb(null, true);
    } else {
      cb(new AppError('Format restricted. Only images and videos allowed.', 400), false);
    }
  }
});

/**
 * Safely removes the per-request temporary directory and all files within it.
 */
export const cleanupRequestTempDir = async (req) => {
  if (req && req.uploadTempDir) {
    const targetDir = req.uploadTempDir;
    req.uploadTempDir = null; // Clear immediately to prevent double cleanup
    try {
      const baseTempRoot = path.resolve(storageConfig.tempPath);
      if (isPathWithinRoot(baseTempRoot, targetDir) && fs.existsSync(targetDir)) {
        await fs.promises.rm(targetDir, { recursive: true, force: true });
      }
    } catch (_) {}
  }
};

/**
 * Disk storage engine for property media uploads.
 * Isolates each upload request into a unique temporary directory under storageConfig.tempPath.
 */
const propertyMediaDiskStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      if (!req.uploadTempDir) {
        const requestId = crypto.randomUUID();
        req.uploadRequestId = requestId;
        const baseTempRoot = path.resolve(storageConfig.tempPath);
        const reqTempDir = path.resolve(baseTempRoot, `req-${requestId}`);
        if (!isPathWithinRoot(baseTempRoot, reqTempDir)) {
          return cb(new AppError('Invalid staging directory path', 500));
        }
        if (!fs.existsSync(reqTempDir)) {
          fs.mkdirSync(reqTempDir, { recursive: true });
        }
        req.uploadTempDir = reqTempDir;
      }
      cb(null, req.uploadTempDir);
    } catch (err) {
      cb(err);
    }
  },
  filename: (req, file, cb) => {
    try {
      const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(16).toString('hex')}`;
      const rawExt = path.extname(file.originalname || '').toLowerCase();
      const safeExt = /^\.[a-z0-9]+$/i.test(rawExt) ? rawExt : '';
      const safeFilename = `tms-upload-${uniqueSuffix}${safeExt}`;
      cb(null, safeFilename);
    } catch (err) {
      cb(err);
    }
  }
});

export const ALLOWED_PROPERTY_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-msvideo'
];

const propertyMediaFileFilter = (req, file, cb) => {
  const mime = (file.mimetype || '').toLowerCase();
  if (ALLOWED_PROPERTY_MIME_TYPES.includes(mime)) {
    cb(null, true);
  } else {
    cb(new AppError('Invalid media format. Supported formats: JPEG, PNG, WebP images and MP4, WebM, MOV, AVI videos.', 400), false);
  }
};

export const uploadPropertyMediaDisk = multer({
  storage: propertyMediaDiskStorage,
  limits: { fileSize: 50 * 1024 * 1024, files: 15 },
  fileFilter: propertyMediaFileFilter
});

/**
 * Route middleware wrapper for property media uploads.
 * Preserves 50MB per file and max 15 files limits.
 * Handles Multer errors and guarantees request-scoped temp file cleanup on abort.
 */
export const uploadPropertyMediaMiddleware = (req, res, next) => {
  uploadPropertyMediaDisk.array('media', 15)(req, res, async (err) => {
    if (err) {
      await cleanupRequestTempDir(req);
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(new AppError('File size exceeds the limit of 50MB for properties.', 400));
        }
        if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
          return next(new AppError('Maximum of 15 media files allowed per request.', 400));
        }
        return next(new AppError(`Upload error: ${err.message}`, 400));
      }
      return next(err);
    }
    next();
  });
};

export const uploadAvatar = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit for profile avatars
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new AppError('Invalid image format. Only JPG, PNG, and WEBP image files are allowed for profile photos.', 400), false);
    }
  }
});
