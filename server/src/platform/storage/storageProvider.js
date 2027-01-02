import fs from 'fs';
import path from 'path';
import { StorageProvider } from '../contracts/StorageProvider.js';
import logger from '../logging/logger.js';
import storageConfig from '../config/storage.js';
import { PLATFORM_VERSION } from '../version.js';

/**
 * Checks whether candidatePath is strictly contained within rootPath using path.relative().
 * Prevents traversal, absolute re-rooting, and prefix-matching sibling directory escapes.
 */
export const isPathWithinRoot = (rootPath, candidatePath) => {
  if (!rootPath || !candidatePath) return false;
  const resolvedRoot = path.resolve(rootPath);
  const resolvedCandidate = path.resolve(candidatePath);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  return Boolean(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
};

/**
 * Validates category and filename segments, then resolves a fully validated path inside storageRoot.
 * Rejects empty values, '.', '..', path separators ('/' and '\'), drive letters, and UNC paths.
 */
export const resolveSafeStoragePath = (storageRoot, category, filename) => {
  if (!storageRoot || typeof storageRoot !== 'string') {
    throw new Error('Invalid storage root directory');
  }

  if (!category || typeof category !== 'string' || !category.trim()) {
    throw new Error('Invalid storage category');
  }

  if (!filename || typeof filename !== 'string' || !filename.trim()) {
    throw new Error('Invalid storage filename');
  }

  const trimmedCategory = category.trim();
  const trimmedFilename = filename.trim();

  // Reject traversal markers (. or ..)
  if (trimmedCategory === '.' || trimmedCategory === '..' || trimmedFilename === '.' || trimmedFilename === '..') {
    throw new Error('Invalid path segments (. or .. not permitted)');
  }

  // Reject drive-letter prefixes or UNC network prefixes
  if (/^[a-zA-Z]:/.test(trimmedCategory) || /^[a-zA-Z]:/.test(trimmedFilename) ||
      trimmedCategory.startsWith('\\\\') || trimmedFilename.startsWith('\\\\')) {
    throw new Error('Drive letters and UNC paths are not permitted');
  }

  // Reject null bytes
  if (trimmedCategory.includes('\0') || trimmedFilename.includes('\0')) {
    throw new Error('Null bytes are not permitted in storage path');
  }

  // Reject path separators in category or filename
  if (trimmedCategory.includes('/') || trimmedCategory.includes('\\') ||
      trimmedFilename.includes('/') || trimmedFilename.includes('\\')) {
    throw new Error('Path separators are not permitted in category or filename');
  }

  const resolvedRoot = path.resolve(storageRoot);
  const resolvedTarget = path.resolve(resolvedRoot, trimmedCategory, trimmedFilename);

  // Strict path.relative boundary containment verification
  if (!isPathWithinRoot(resolvedRoot, resolvedTarget)) {
    throw new Error('Path traversal outside storage root detected');
  }

  return resolvedTarget;
};

/**
 * Local Filesystem Storage Provider implementing the stable StorageProvider contract.
 */
class LocalStorageProvider extends StorageProvider {
  constructor() {
    super();
    this.basePath = storageConfig.localPath;
  }

  async initialize() {
    logger.info('Initializing Local Filesystem Storage Provider...');
    if (!fs.existsSync(this.basePath)) {
      fs.mkdirSync(this.basePath, { recursive: true });
    }
    return true;
  }

  async health() {
    const start = Date.now();
    try {
      fs.accessSync(this.basePath, fs.constants.W_OK);
      const latency = Date.now() - start;
      return {
        status: 'UP',
        latencyMs: latency,
        lastChecked: new Date().toISOString(),
        version: PLATFORM_VERSION,
        details: { basePath: this.basePath }
      };
    } catch (err) {
      logger.error('Storage health check failure:', err);
      return {
        status: 'DOWN',
        latencyMs: Date.now() - start,
        lastChecked: new Date().toISOString(),
        version: PLATFORM_VERSION,
        details: { error: err.message }
      };
    }
  }

  async shutdown() {
    logger.info('Shutting down Local Storage Provider...');
    return true;
  }

  async upload(fileBuffer, filename, mimeType, category) {
    const filePath = resolveSafeStoragePath(this.basePath, category || 'uploads', filename);
    const targetDir = path.dirname(filePath);

    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    await fs.promises.writeFile(filePath, fileBuffer);

    const safeCategory = path.basename(path.dirname(filePath));
    const safeFilename = path.basename(filePath);
    const virtualPath = `/uploads/${safeCategory}/${safeFilename}`;
    logger.info(`File uploaded successfully to local disk: ${virtualPath}`);
    return {
      success: true,
      filename: safeFilename,
      category: safeCategory,
      filePath,
      url: virtualPath
    };
  }

  async delete(filename, category) {
    let filePath;
    try {
      filePath = resolveSafeStoragePath(this.basePath, category || 'uploads', filename);
    } catch (err) {
      logger.warn(`Invalid path in delete: ${err.message}`);
      return false;
    }

    if (fs.existsSync(filePath)) {
      await fs.promises.unlink(filePath);
      logger.info(`File deleted successfully from local disk: ${filePath}`);
      return true;
    }
    logger.warn(`Attempted to delete file, but it was not found: ${filePath}`);
    return false;
  }

  async getSignedUrl(filename, ttlSeconds = 86400) {
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    return `/uploads/reports/${filename}?expires=${encodeURIComponent(expiresAt)}`;
  }
}

const storageProvider = new LocalStorageProvider();
export default storageProvider;
export { LocalStorageProvider };
