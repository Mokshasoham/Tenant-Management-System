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
export const isStagingMongoStorageAllowed = (env = process.env) => {
  const appEnv = (env.APP_ENV || '').trim().toLowerCase();
  const explicitFlag = (env.STAGING_ALLOW_MONGO_STORAGE || '').trim().toLowerCase();
  return appEnv === 'staging' && explicitFlag === 'true';
};

/**
 * Validates and normalizes an HTTPS Cloudflare R2 endpoint URL (rejects HTTP, credentials, query/hash).
 */
export const normalizeR2Endpoint = (rawEndpoint) => {
  if (!rawEndpoint || typeof rawEndpoint !== 'string') return '';
  const trimmed = rawEndpoint.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return '';
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return '';
    return parsed.origin;
  } catch {
    return '';
  }
};

/**
 * Reads explicit STORAGE_PROVIDER selection ('r2', 's3', 'mongodb', 'local', or '').
 */
export const getConfiguredUploadProvider = (env = process.env) => {
  return String(env.STORAGE_PROVIDER || '').trim().toLowerCase();
};

/**
 * Resolves Cloudflare R2 configuration without falling back to AWS S3 credentials.
 */
export const getR2Config = (env = process.env) => {
  const accountId = String(env.R2_ACCOUNT_ID || '').trim();
  const rawEndpoint = String(env.R2_ENDPOINT || '').trim();
  const bucketName = String(env.R2_BUCKET_NAME || '').trim();
  const accessKeyId = String(env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(env.R2_SECRET_ACCESS_KEY || '').trim();
  const errors = [];

  let endpoint = '';
  if (accountId && !/^[a-zA-Z0-9-]+$/.test(accountId)) {
    errors.push('R2_ACCOUNT_ID contains invalid characters.');
  }
  if (rawEndpoint) {
    endpoint = normalizeR2Endpoint(rawEndpoint);
    if (!endpoint) {
      errors.push('R2_ENDPOINT must be a valid https:// origin URL without credentials, query parameters, or fragments.');
    }
  } else if (accountId && /^[a-zA-Z0-9-]+$/.test(accountId)) {
    endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  }

  const anyR2VarSet = Boolean(accountId || rawEndpoint || bucketName || accessKeyId || secretAccessKey);
  if (anyR2VarSet || getConfiguredUploadProvider(env) === 'r2') {
    if (!bucketName) errors.push('R2_BUCKET_NAME is required for Cloudflare R2 storage.');
    if (!accessKeyId) errors.push('R2_ACCESS_KEY_ID is required for Cloudflare R2 storage.');
    if (!secretAccessKey) errors.push('R2_SECRET_ACCESS_KEY is required for Cloudflare R2 storage.');
    if (!endpoint && !rawEndpoint && !accountId) {
      errors.push('Either R2_ACCOUNT_ID or R2_ENDPOINT is required for Cloudflare R2 storage.');
    }
  }

  const configured = Boolean(endpoint && bucketName && accessKeyId && secretAccessKey && errors.length === 0);

  return {
    configured,
    anyVarSet: anyR2VarSet,
    accountId,
    endpoint,
    bucketName,
    region: 'auto',
    accessKeyId,
    secretAccessKey,
    errors,
  };
};

/**
 * Returns a Set of configured API origin hostnames (lowercase) for strict internal URL recognition.
 * Only inspects explicit API origin environment variables — never frontend origins or hardcoded defaults.
 */
export const getConfiguredAppOrigins = (env = process.env) => {
  const originVars = [
    env.APP_URL,
    env.BASE_URL,
    env.PUBLIC_API_URL,
    env.API_BASE_URL,
    env.RENDER_EXTERNAL_URL,
  ];
  const hosts = new Set();
  for (const raw of originVars) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname) {
        hosts.add(parsed.hostname.toLowerCase());
      }
    } catch {
      // Ignore malformed env origin entries rather than throwing during URL classification
    }
  }
  return hosts;
};

/**
 * Resolves AWS S3 configuration (unifying AWS_S3_BUCKET_NAME and S3_BUCKET_NAME aliases).
 * Custom domain entries preserve both hostname and normalized pathPrefix for accurate key extraction.
 */
export const getS3Config = (env = process.env) => {
  const bucketName = String(env.AWS_S3_BUCKET_NAME || env.S3_BUCKET_NAME || '').trim();
  const region = String(env.AWS_REGION || 'us-east-1').trim() || 'us-east-1';
  const accessKeyId = String(env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(env.AWS_SECRET_ACCESS_KEY || '').trim();
  const endpoint = String(env.AWS_S3_ENDPOINT || '').trim();
  const forcePathStyle = String(env.AWS_S3_FORCE_PATH_STYLE || '').trim() === 'true';
  const seen = new Set();
  const customDomains = [];
  const rawEntries = [env.S3_CUSTOM_DOMAIN, env.S3_PUBLIC_BASE_URL]
    .filter((v) => typeof v === 'string' && v.trim())
    .flatMap((v) => v.split(','));

  for (const entry of rawEntries) {
    const cleaned = entry.trim();
    if (!cleaned) continue;
    try {
      const parsed = cleaned.startsWith('http://') || cleaned.startsWith('https://')
        ? new URL(cleaned)
        : new URL(`https://${cleaned}`);
      if (!parsed.hostname) continue;
      const host = parsed.hostname.toLowerCase();
      const pathPrefix = parsed.pathname.replace(/^\/+|\/+$/g, '');
      const key = `${host}|${pathPrefix}`;
      if (!seen.has(key)) {
        seen.add(key);
        customDomains.push({ host, pathPrefix });
      }
    } catch {
      // Skip malformed custom domain entry
    }
  }

  // Sort longer path prefixes first for deterministic longest-prefix matching
  customDomains.sort((a, b) => b.pathPrefix.length - a.pathPrefix.length);

  return {
    configured: Boolean(bucketName && accessKeyId && secretAccessKey),
    bucketName,
    region,
    accessKeyId,
    secretAccessKey,
    endpoint,
    forcePathStyle,
    customDomains,
  };
};

/**
 * Returns upload timeout in milliseconds (larger default for property videos).
 */
export const getUploadTimeoutMs = (category, env = process.env) => {
  const rawTimeout = env.STORAGE_UPLOAD_TIMEOUT_MS || env.S3_UPLOAD_TIMEOUT_MS;
  const parsed = parseInt(rawTimeout || '', 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return category === 'properties' ? 60000 : 10000;
};

/**
 * Dedicated STAGING-ONLY storage validator.
 * Runs exclusively when APP_ENV=staging so productionSecurityValidator.js remains untouched.
 */
export const validateStagingStorageConfig = (env = process.env) => {
  const appEnv = String(env.APP_ENV || '').trim().toLowerCase();
  if (appEnv !== 'staging') {
    return true;
  }

  const provider = getConfiguredUploadProvider(env);
  if (!provider) {
    throw new Error(
      'STAGING STORAGE CONFIGURATION ERROR: STORAGE_PROVIDER must be explicitly set in staging. Allowed values: r2, s3, mongodb.'
    );
  }

  if (!['r2', 's3', 'mongodb'].includes(provider)) {
    throw new Error(
      `STAGING STORAGE CONFIGURATION ERROR: Unsupported STORAGE_PROVIDER "${provider}". Allowed values in staging: r2, s3, mongodb.`
    );
  }

  if (provider === 'r2') {
    const r2 = getR2Config(env);
    if (!r2.configured) {
      throw new Error(
        `STAGING STORAGE CONFIGURATION ERROR (R2):\n- ${r2.errors.join('\n- ')}`
      );
    }
    return true;
  }

  if (provider === 's3') {
    const s3 = getS3Config(env);
    if (!s3.configured) {
      throw new Error(
        'STAGING STORAGE CONFIGURATION ERROR (S3): AWS_S3_BUCKET_NAME (or S3_BUCKET_NAME), AWS_ACCESS_KEY_ID, and AWS_SECRET_ACCESS_KEY are required when STORAGE_PROVIDER=s3.'
      );
    }
    return true;
  }

  if (provider === 'mongodb' && !isStagingMongoStorageAllowed(env)) {
    throw new Error(
      'STAGING STORAGE CONFIGURATION ERROR (MongoDB): STAGING_ALLOW_MONGO_STORAGE=true is required when STORAGE_PROVIDER=mongodb.'
    );
  }

  return true;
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
