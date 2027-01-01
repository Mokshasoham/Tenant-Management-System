/**
 * server/src/platform/storage/storageClientFactory.js
 *
 * Centralized, provider-separated object storage client factory for:
 * - Cloudflare R2 (new uploads + R2 reads/deletes)
 * - AWS S3 (separate read/delete compatibility for existing S3 objects + explicit S3 mode)
 *
 * Also provides deterministic legacy URL classification without guessing unknown external URLs.
 */

import { S3Client } from '@aws-sdk/client-s3';
import {
  getR2Config,
  getS3Config,
  getConfiguredUploadProvider,
  getConfiguredAppOrigins,
  isStagingMongoStorageAllowed,
} from '../config/storage.js';

let cachedR2Client = null;
let cachedR2Fingerprint = null;
let overrideR2Client = undefined;

let cachedS3Client = null;
let cachedS3Fingerprint = null;
let overrideS3Client = undefined;

/**
 * Returns the shared Cloudflare R2 S3-compatible client (region: 'auto').
 * Sets flexible checksums to WHEN_REQUIRED for AWS SDK v3.1014+ compatibility with R2.
 */
export const getR2Client = (env = process.env) => {
  if (overrideR2Client !== undefined) {
    return overrideR2Client;
  }

  const r2 = getR2Config(env);
  if (!r2.configured) {
    return null;
  }

  const fingerprint = `${r2.endpoint}|${r2.accessKeyId}|${r2.secretAccessKey}`;
  if (cachedR2Client && cachedR2Fingerprint === fingerprint) {
    return cachedR2Client;
  }

  cachedR2Client = new S3Client({
    region: 'auto',
    endpoint: r2.endpoint,
    maxAttempts: 3,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: {
      accessKeyId: r2.accessKeyId,
      secretAccessKey: r2.secretAccessKey,
    },
  });
  cachedR2Fingerprint = fingerprint;
  return cachedR2Client;
};

/**
 * Returns the separate AWS S3 client (for legacy S3 reads/deletes or explicit S3 mode).
 */
export const getS3Client = (env = process.env) => {
  if (overrideS3Client !== undefined) {
    return overrideS3Client;
  }

  const s3 = getS3Config(env);
  if (!s3.accessKeyId || !s3.secretAccessKey) {
    return null;
  }

  const fingerprint = `${s3.region}|${s3.accessKeyId}|${s3.secretAccessKey}|${s3.endpoint || ''}|${s3.forcePathStyle}`;
  if (cachedS3Client && cachedS3Fingerprint === fingerprint) {
    return cachedS3Client;
  }

  const clientConfig = {
    region: s3.region,
    maxAttempts: 3,
    credentials: {
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
    },
  };
  if (s3.endpoint) {
    clientConfig.endpoint = s3.endpoint;
    clientConfig.requestChecksumCalculation = 'WHEN_REQUIRED';
    clientConfig.responseChecksumValidation = 'WHEN_REQUIRED';
  }
  if (s3.forcePathStyle) {
    clientConfig.forcePathStyle = true;
  }

  cachedS3Client = new S3Client(clientConfig);
  cachedS3Fingerprint = fingerprint;
  return cachedS3Client;
};

export const setR2ClientOverride = (client) => {
  overrideR2Client = client;
};

export const setS3ClientOverride = (client) => {
  overrideS3Client = client;
};

export const resetStorageClients = () => {
  cachedR2Client = null;
  cachedR2Fingerprint = null;
  overrideR2Client = undefined;
  cachedS3Client = null;
  cachedS3Fingerprint = null;
  overrideS3Client = undefined;
};

/**
 * Safely decodes a URI component without throwing on malformed percent sequences.
 */
const safeDecodeURIComponent = (value) => {
  try {
    return { ok: true, value: decodeURIComponent(value) };
  } catch {
    return { ok: false, value: null };
  }
};

/**
 * Classifies a stored file URL into its verified storage provider without guessing unknown URLs.
 *
 * Recognized S3 formats:
 * - Virtual-hosted: <bucket>.s3.amazonaws.com, <bucket>.s3.<region>.amazonaws.com,
 *                   <bucket>.s3-<region>.amazonaws.com, <bucket>.s3.dualstack.<region>.amazonaws.com,
 *                   <bucket>.s3-accelerate.amazonaws.com, <bucket>.s3-accelerate.dualstack.<region>.amazonaws.com
 * - Path-style:     s3.amazonaws.com/<bucket>/<key>, s3.<region>.amazonaws.com/<bucket>/<key>,
 *                   s3-<region>.amazonaws.com/<bucket>/<key>, s3.dualstack.<region>.amazonaws.com/<bucket>/<key>,
 *                   s3-accelerate.amazonaws.com/<bucket>/<key>, s3-accelerate.dualstack.<region>.amazonaws.com/<bucket>/<key>
 * - Explicit configured custom domains (S3_CUSTOM_DOMAIN / S3_PUBLIC_BASE_URL) — bucket remains null unless recorded in metadata
 *
 * Recognized R2 formats:
 * - Virtual-hosted: <bucket>.<account>.r2.cloudflarestorage.com/<key>
 * - Path-style:     <account>.r2.cloudflarestorage.com/<bucket>/<key>
 * - Configured R2_ENDPOINT origin (path-style /<bucket>/<key>)
 *
 * Internal URLs:
 * - Relative /api/files/download/, /api/files/access/, /uploads/
 * - Absolute URLs with those paths ONLY when hostname matches getConfiguredAppOrigins(env)
 *
 * Malformed percent encoding or unrecognized external URLs return { provider: 'unknown_external' }.
 */
export const classifyLegacyCloudUrl = (rawUrl, env = process.env) => {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { provider: 'none', bucket: null, region: null, key: null };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { provider: 'none', bucket: null, region: null, key: null };
  }

  if (
    trimmed.startsWith('/api/files/download/') ||
    trimmed.startsWith('/api/files/access/') ||
    trimmed.startsWith('/uploads/')
  ) {
    return { provider: 'internal', bucket: null, region: null, key: null };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { provider: 'none', bucket: null, region: null, key: null };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { provider: 'unknown_external', bucket: null, region: null, key: null };
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.replace(/^\/+/, '');
  const pathParts = pathname.split('/').filter(Boolean);

  // Internal app download/alias URLs served ONLY from explicitly configured API origins
  const configuredOrigins = getConfiguredAppOrigins(env);
  if (
    configuredOrigins.has(host) &&
    (
      pathname.startsWith('api/files/download/') ||
      pathname.startsWith('api/files/access/') ||
      pathname.startsWith('uploads/')
    )
  ) {
    return { provider: 'internal', bucket: null, region: null, key: null };
  }

  // 1a. Cloudflare R2 virtual-hosted format: <bucket>.<account>.r2.cloudflarestorage.com/<key>
  const vhR2Match = host.match(/^([a-z0-9][a-z0-9.-]*)\.([a-z0-9-]+)\.r2\.cloudflarestorage\.com$/i);
  if (vhR2Match) {
    let decodedKey = null;
    if (pathname) {
      const dec = safeDecodeURIComponent(pathname);
      if (!dec.ok) {
        return { provider: 'unknown_external', bucket: null, region: null, key: null };
      }
      decodedKey = dec.value;
    }
    return {
      provider: 'r2',
      bucket: vhR2Match[1].toLowerCase(),
      account: vhR2Match[2].toLowerCase(),
      region: 'auto',
      key: decodedKey,
    };
  }

  // 1b. Cloudflare R2 path-style format: <account>.r2.cloudflarestorage.com/<bucket>/<key>
  const pathR2Match = host.match(/^([a-z0-9-]+)\.r2\.cloudflarestorage\.com$/i);
  if (pathR2Match) {
    if (pathParts.length < 2) {
      // Never substitute currently configured R2_BUCKET_NAME when bucket segment is absent
      return { provider: 'r2', bucket: null, account: pathR2Match[1].toLowerCase(), region: 'auto', key: null };
    }
    const dec = safeDecodeURIComponent(pathParts.slice(1).join('/'));
    if (!dec.ok) {
      return { provider: 'unknown_external', bucket: null, region: null, key: null };
    }
    return {
      provider: 'r2',
      bucket: pathParts[0],
      account: pathR2Match[1].toLowerCase(),
      region: 'auto',
      key: dec.value,
    };
  }

  // 1c. Explicit custom R2_ENDPOINT origin match (path-style /<bucket>/<key>)
  const r2 = getR2Config(env);
  let configuredR2Host = '';
  if (r2.endpoint) {
    try {
      configuredR2Host = new URL(r2.endpoint).hostname.toLowerCase();
    } catch {}
  }
  if (configuredR2Host && host === configuredR2Host) {
    if (pathParts.length < 2) {
      return { provider: 'r2', bucket: null, region: 'auto', key: null };
    }
    const dec = safeDecodeURIComponent(pathParts.slice(1).join('/'));
    if (!dec.ok) {
      return { provider: 'unknown_external', bucket: null, region: null, key: null };
    }
    return { provider: 'r2', bucket: pathParts[0], region: 'auto', key: dec.value };
  }

  // 2a. AWS S3 accelerate / dual-stack virtual-hosted formats (region explicitly null)
  const vhS3AccelOrDualMatch = host.match(
    /^([a-z0-9][a-z0-9.-]*)\.(?:s3-accelerate(?:\.dualstack)?(?:\.[a-z0-9-]+)?|s3\.dualstack\.[a-z0-9-]+)\.amazonaws\.com$/i
  );
  if (vhS3AccelOrDualMatch) {
    let decodedKey = null;
    if (pathname) {
      const dec = safeDecodeURIComponent(pathname);
      if (!dec.ok) {
        return { provider: 'unknown_external', bucket: null, region: null, key: null };
      }
      decodedKey = dec.value;
    }
    return {
      provider: 's3',
      bucket: vhS3AccelOrDualMatch[1],
      region: null,
      key: decodedKey,
    };
  }

  // 2b. AWS S3 standard / regional virtual-hosted formats:
  //     <bucket>.s3.amazonaws.com
  //     <bucket>.s3.<region>.amazonaws.com
  //     <bucket>.s3-<region>.amazonaws.com
  const vhMatch = host.match(/^([a-z0-9][a-z0-9.-]*)\.s3(?:[.-]([a-z0-9-]+))?\.amazonaws\.com$/i);
  if (vhMatch) {
    let decodedKey = null;
    if (pathname) {
      const dec = safeDecodeURIComponent(pathname);
      if (!dec.ok) {
        return { provider: 'unknown_external', bucket: null, region: null, key: null };
      }
      decodedKey = dec.value;
    }
    return {
      provider: 's3',
      bucket: vhMatch[1],
      region: vhMatch[2] || null,
      key: decodedKey,
    };
  }

  // 3a. AWS S3 accelerate / dual-stack path-style formats (region explicitly null)
  const pathS3AccelOrDualMatch = host.match(
    /^(?:s3-accelerate(?:\.dualstack)?(?:\.[a-z0-9-]+)?|s3\.dualstack\.[a-z0-9-]+)\.amazonaws\.com$/i
  );
  if (pathS3AccelOrDualMatch && pathParts.length >= 2) {
    const dec = safeDecodeURIComponent(pathParts.slice(1).join('/'));
    if (!dec.ok) {
      return { provider: 'unknown_external', bucket: null, region: null, key: null };
    }
    return {
      provider: 's3',
      bucket: pathParts[0],
      region: null,
      key: dec.value,
    };
  }

  // 3b. AWS S3 standard / regional path-style formats:
  //     s3.amazonaws.com/<bucket>/<key>
  //     s3.<region>.amazonaws.com/<bucket>/<key>
  //     s3-<region>.amazonaws.com/<bucket>/<key>
  const pathStyleMatch = host.match(/^s3(?:[.-]([a-z0-9-]+))?\.amazonaws\.com$/i);
  if (pathStyleMatch && pathParts.length >= 2) {
    const dec = safeDecodeURIComponent(pathParts.slice(1).join('/'));
    if (!dec.ok) {
      return { provider: 'unknown_external', bucket: null, region: null, key: null };
    }
    return {
      provider: 's3',
      bucket: pathParts[0],
      region: pathStyleMatch[1] || null,
      key: dec.value,
    };
  }

  // 4. Explicit configured custom S3 domains only (preserve pathPrefix; never assume S3_BUCKET_NAME)
  const s3 = getS3Config(env);
  const matchedCustom = s3.customDomains.find((entry) => {
    if (entry.host !== host) return false;
    if (!entry.pathPrefix) return true;
    return pathname === entry.pathPrefix || pathname.startsWith(`${entry.pathPrefix}/`);
  });
  if (matchedCustom) {
    const strippedPath = matchedCustom.pathPrefix
      ? pathname.slice(matchedCustom.pathPrefix.length).replace(/^\/+/, '')
      : pathname;
    let decodedKey = null;
    if (strippedPath) {
      const dec = safeDecodeURIComponent(strippedPath);
      if (!dec.ok) {
        return { provider: 'unknown_external', bucket: null, region: null, key: null };
      }
      decodedKey = dec.value;
    }
    return {
      provider: 's3',
      bucket: null,
      region: s3.region || null,
      key: decodedKey,
    };
  }

  // 5. Unknown absolute external URL — never guess MongoDB or R2
  return { provider: 'unknown_external', bucket: null, region: null, key: null };
};

/**
 * Returns non-secret storage health diagnostics for /health without exposing credentials.
 */
export const getStorageHealthDiagnostics = (env = process.env) => {
  const appEnv = String(env.APP_ENV || '').trim().toLowerCase();
  const configuredProvider = getConfiguredUploadProvider(env);
  const r2 = getR2Config(env);
  const s3 = getS3Config(env);
  const r2ReadReady = Boolean(overrideR2Client || (r2.configured && r2.bucketName));
  const s3ReadReady = Boolean(overrideS3Client || (s3.configured && s3.bucketName));
  const stagingMongoFallback = isStagingMongoStorageAllowed(env);

  let activeUploadProvider = configuredProvider || 'auto';
  if (!configuredProvider) {
    if (appEnv === 'staging') activeUploadProvider = 'unconfigured';
    else if (r2ReadReady) activeUploadProvider = 'r2';
    else if (s3ReadReady) activeUploadProvider = 's3';
    else if (stagingMongoFallback) activeUploadProvider = 'mongodb';
    else activeUploadProvider = env.NODE_ENV === 'production' ? 'unconfigured' : 'local';
  }

  return {
    activeUploadProvider,
    r2ReadReady,
    s3ReadReady,
    stagingMongoFallback,
  };
};
