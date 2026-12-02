import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const isProduction = process.env.NODE_ENV === 'production';
const hasS3Config = Boolean(
  (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) &&
  (process.env.AWS_S3_BUCKET_NAME || process.env.S3_BUCKET_NAME)
);

/** Maximum binary size permitted in staging MongoDB FileStorage (12 MiB, safely under 16 MiB BSON limit). */
export const MAX_STAGING_MONGO_FILE_BYTES = 12 * 1024 * 1024;

/**
 * Evaluates dynamically whether staging-only MongoDB FileStorage fallback is explicitly enabled.
 * Strictly requires both APP_ENV=staging and STAGING_ALLOW_MONGO_STORAGE=true.
 */
export const isStagingMongoStorageAllowed = () => {
  const appEnv = (process.env.APP_ENV || '').trim().toLowerCase();
  const explicitFlag = (process.env.STAGING_ALLOW_MONGO_STORAGE || '').trim().toLowerCase();
  return appEnv === 'staging' && explicitFlag === 'true';
};

export default {
  localPath: path.join(__dirname, '..', '..', '..', 'uploads'),
  tempPath: path.resolve(process.env.STORAGE_TEMP_PATH || path.join(os.tmpdir(), 'tms-property-uploads')),
  s3: {
    bucketName: process.env.AWS_S3_BUCKET_NAME || process.env.S3_BUCKET_NAME,
    region: process.env.AWS_REGION || 'us-east-1',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
  },
  hasS3Config,
  isProduction,
  // Local disk storage is strictly forbidden in production regardless of STORAGE_ALLOW_LOCAL.
  // Permitted ONLY in non-production (development, test) environments.
  allowLocalStorage: !isProduction && (process.env.STORAGE_ALLOW_LOCAL !== 'false'),
  uploadTimeoutMs: parseInt(process.env.S3_UPLOAD_TIMEOUT_MS || '10000', 10),
  maxFileSize: 10 * 1024 * 1024, // 10MB default
  allowedExtensions: ['.pdf', '.png', '.jpg', '.jpeg', '.docx']
};
