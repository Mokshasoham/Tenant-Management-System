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
  // Local disk storage is permitted in development and test environments, or when explicitly allowed via STORAGE_ALLOW_LOCAL
  allowLocalStorage: process.env.STORAGE_ALLOW_LOCAL === 'true' || !isProduction,
  uploadTimeoutMs: parseInt(process.env.S3_UPLOAD_TIMEOUT_MS || '10000', 10),
  maxFileSize: 10 * 1024 * 1024, // 10MB default
  allowedExtensions: ['.pdf', '.png', '.jpg', '.jpeg', '.docx']
};
