import { jest } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { AppError } from '../../src/utils/errorHandling.js';
import storageConfig from '../../src/platform/config/storage.js';
import storageProvider, { resolveSafeStoragePath, isPathWithinRoot } from '../../src/platform/storage/storageProvider.js';
import FileMetadata from '../../src/models/FileMetadata.js';
import FileStorage from '../../src/models/FileStorage.js';
import {
  uploadFileBuffer,
  getS3Client,
  setS3Client,
  setR2Client,
  objectExistsInCloud,
  deleteFileFromStorage
} from '../../src/services/fileService.js';
import {
  downloadFile,
  accessFileByFilename,
  setS3Client as setControllerS3Client
} from '../../src/controllers/fileController.js';

describe('TMS File Storage Safety & Resilience Suite (Step 13D)', () => {
  let testTmpDir;
  let originalLocalPath;
  let originalEnv;
  let originalAllowLocal;

  beforeAll(() => {
    originalEnv = { ...process.env };
    originalLocalPath = storageConfig.localPath;
    originalAllowLocal = storageConfig.allowLocalStorage;

    testTmpDir = path.join(os.tmpdir(), `tms-storage-safety-${Date.now()}-${Math.random().toString(36).substring(2)}`);
    fs.mkdirSync(testTmpDir, { recursive: true });
    storageConfig.localPath = testTmpDir;
    storageProvider.basePath = testTmpDir;
  });

  afterAll(() => {
    storageConfig.localPath = originalLocalPath;
    storageConfig.allowLocalStorage = originalAllowLocal;
    storageProvider.basePath = originalLocalPath;
    process.env = originalEnv;

    if (fs.existsSync(testTmpDir)) {
      fs.rmSync(testTmpDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.AWS_S3_BUCKET_NAME;
    delete process.env.S3_BUCKET_NAME;
    storageConfig.allowLocalStorage = true;
  });

  describe('1. Binary Buffer Protection: Elimination of MongoDB FileStorage Writes', () => {
    it('1.1 should persist local upload to disk and NEVER call FileStorage.findOneAndUpdate', async () => {
      const fileStorageSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      const metadataCreateSpy = jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: '671f00000000000000000001',
        save: jest.fn().mockResolvedValue(true)
      }));
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);

      const buffer = Buffer.from('Simulated video or large document content');
      const filename = 'property-tour-video.mp4';

      const result = await uploadFileBuffer({
        buffer,
        filename,
        mimeType: 'video/mp4',
        category: 'properties',
        uploaderId: '671f00000000000000000099'
      });

      // Verification: FileStorage.findOneAndUpdate MUST NOT be called
      expect(fileStorageSpy).not.toHaveBeenCalled();

      // Verification: FileMetadata created with local download route
      expect(metadataCreateSpy).toHaveBeenCalled();
      expect(result.url).toBe('/api/files/download/671f00000000000000000001');

      // Verification: File persisted on local disk
      const savedFiles = fs.readdirSync(path.join(testTmpDir, 'properties'));
      expect(savedFiles.length).toBeGreaterThan(0);
      const savedPath = path.join(testTmpDir, 'properties', savedFiles[0]);
      const savedBytes = fs.readFileSync(savedPath);
      expect(savedBytes.equals(buffer)).toBe(true);

      fileStorageSpy.mockRestore();
      metadataCreateSpy.mockRestore();
    });

    it('1.2 should strictly reject FileStorage fallback for a 20MB buffer', async () => {
      const fileStorageSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      const buffer20MB = Buffer.alloc(20 * 1024 * 1024, 0x41); // 20 MB of 'A's

      jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: '671f00000000000000000002',
        save: jest.fn().mockResolvedValue(true)
      }));
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);

      const result = await uploadFileBuffer({
        buffer: buffer20MB,
        filename: 'large-property-walkthrough.mp4',
        mimeType: 'video/mp4',
        category: 'properties',
        uploaderId: '671f00000000000000000099'
      });

      // Crucial: 20MB buffer must never touch FileStorage BSON document
      expect(fileStorageSpy).not.toHaveBeenCalled();
      expect(result.size).toBe(20 * 1024 * 1024);

      fileStorageSpy.mockRestore();
    });

    it('1.3 should fail closed in production environment if S3 is unconfigured', async () => {
      storageConfig.allowLocalStorage = false; // Disallow local storage (production default without explicit opt-in)
      const buffer = Buffer.from('test production data');

      await expect(
        uploadFileBuffer({
          buffer,
          filename: 'prod-doc.pdf',
          mimeType: 'application/pdf',
          category: 'leases'
        })
      ).rejects.toThrow('File storage backend is not configured for production environment');
    });
  });

  describe('2. S3 Resilience & Error Sanitization', () => {
    it('2.1 should NOT set s3Client to null when S3 upload fails or times out', async () => {
      process.env.AWS_S3_BUCKET_NAME = 'tms-test-bucket';
      const mockS3Client = {
        send: jest.fn().mockRejectedValue(new Error('S3 Network Connection Reset (Simulated)'))
      };

      setS3Client(mockS3Client);

      const buffer = Buffer.from('test data');

      await expect(
        uploadFileBuffer({
          buffer,
          filename: 'doc.pdf',
          mimeType: 'application/pdf',
          category: 'leases'
        })
      ).rejects.toThrow('File storage service is temporarily unavailable');

      // Crucial: s3Client must remain alive and not nullified
      expect(getS3Client()).toBe(mockS3Client);
      expect(getS3Client()).not.toBeNull();
    });

    it('2.2 should return clean HTTP 503 error on S3 failure without silent downgrade to MongoDB or disk', async () => {
      process.env.AWS_S3_BUCKET_NAME = 'tms-test-bucket';
      const mockS3Client = {
        send: jest.fn().mockRejectedValue(new Error('Slow network timeout'))
      };
      setS3Client(mockS3Client);

      const fileStorageSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      const buffer = Buffer.from('test data');

      let thrownError;
      try {
        await uploadFileBuffer({
          buffer,
          filename: 'doc.pdf',
          mimeType: 'application/pdf',
          category: 'leases'
        });
      } catch (err) {
        thrownError = err;
      }

      expect(thrownError).toBeInstanceOf(AppError);
      expect(thrownError.statusCode).toBe(503);
      expect(thrownError.message).toBe('File storage service is temporarily unavailable. Please try again.');

      // Must NOT silently downgrade to FileStorage
      expect(fileStorageSpy).not.toHaveBeenCalled();

      fileStorageSpy.mockRestore();
    });

    it('2.3 should store canonical auth-gated download URL and S3 provider metadata when S3 upload succeeds', async () => {
      process.env.AWS_S3_BUCKET_NAME = 'tms-production-bucket';
      process.env.AWS_REGION = 'ap-south-1';

      const mockS3Client = {
        send: jest.fn().mockResolvedValue({ ETag: '"test-etag-1234"' })
      };
      setS3Client(mockS3Client);

      const metadataCreateSpy = jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: '671f00000000000000000003',
        save: jest.fn().mockResolvedValue(true)
      }));
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);

      const buffer = Buffer.from('s3 payload');
      const result = await uploadFileBuffer({
        buffer,
        filename: 'contract.pdf',
        mimeType: 'application/pdf',
        category: 'leases'
      });

      expect(mockS3Client.send).toHaveBeenCalled();
      expect(mockS3Client.send.mock.calls[0][0].input.Bucket).toBe('tms-production-bucket');
      expect(mockS3Client.send.mock.calls[0][0].input.Key).toMatch(/^leases\/leases-/);
      expect(result.storageProvider).toBe('s3');
      expect(result.storageBucket).toBe('tms-production-bucket');
      expect(result.url).toBe('/api/files/download/671f00000000000000000003');

      metadataCreateSpy.mockRestore();
    });
  });

  describe('3. File Retrieval Compatibility & Path Traversal Prevention', () => {
    it('3.1 should stream file from local disk when S3 is inactive and FileStorage is empty', async () => {
      setControllerS3Client(null);

      // Write test file to local test directory
      const leasesDir = path.join(testTmpDir, 'leases');
      fs.mkdirSync(leasesDir, { recursive: true });
      const testFile = path.join(leasesDir, 'lease-doc-123.pdf');
      fs.writeFileSync(testFile, Buffer.from('PDF Local Disk Content'));

      const fileRecord = {
        _id: '671f00000000000000000010',
        filename: 'lease-agreement.pdf',
        key: 'leases/lease-doc-123.pdf',
        category: 'leases',
        mimeType: 'application/pdf',
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(fileRecord);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValue(null);

      const req = {
        params: { fileId: '671f00000000000000000010' },
        query: {},
        user: { userId: 'admin1', role: 'admin' },
        headers: {}
      };

      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn()
      };

      await downloadFile(req, res);

      expect(res.sendFile).toHaveBeenCalledWith(testFile);
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
    });

    it('3.2 should fall back to legacy FileStorage if file is absent from disk', async () => {
      setControllerS3Client(null);

      const fileRecord = {
        _id: '671f00000000000000000020',
        filename: 'old-seeded-invoice.pdf',
        key: 'invoices/seeded-legacy-file.pdf',
        category: 'invoices',
        mimeType: 'application/pdf',
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true)
      };

      const legacyBuffer = Buffer.from('Legacy MongoDB binary content');

      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(fileRecord);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValue({
        filename: 'seeded-legacy-file.pdf',
        data: legacyBuffer,
        mimeType: 'application/pdf'
      });

      const req = {
        params: { fileId: '671f00000000000000000020' },
        query: {},
        user: { userId: 'admin1', role: 'admin' },
        headers: {}
      };

      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn()
      };

      await downloadFile(req, res);

      expect(res.send).toHaveBeenCalledWith(legacyBuffer);
    });

    it('3.3 should throw 404 when file is missing from both disk and FileStorage', async () => {
      setControllerS3Client(null);

      const fileRecord = {
        _id: '671f00000000000000000030',
        filename: 'ghost.pdf',
        key: 'leases/ghost.pdf',
        category: 'leases',
        mimeType: 'application/pdf',
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(fileRecord);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValue(null);

      const req = {
        params: { fileId: '671f00000000000000000030' },
        query: {},
        user: { userId: 'admin1', role: 'admin' },
        headers: {}
      };

      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn()
      };

      await expect(downloadFile(req, res)).rejects.toThrow('File binary content not found');
    });

    it('3.4 should safely sanitize path traversal attempts in accessFileByFilename', async () => {
      const req = {
        params: { filename: '../../../../etc/passwd' }
      };

      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn()
      };

      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValue(null);

      await expect(accessFileByFilename(req, res)).rejects.toThrow(
        'Invalid filename: path traversal characters are not permitted'
      );
    });
  });

  describe('4. Maintenance Photos Duplicate Write Removal', () => {
    it('4.1 should upload maintenance photo via storageProvider and omit FileStorage duplicate', async () => {
      const fileStorageSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');

      const photoBuffer = Buffer.from('Maintenance before photo bytes');
      const filename = 'before_ticket123_1000_sample.jpg';

      const uploadResult = await storageProvider.upload(photoBuffer, filename, 'image/jpeg', 'maintenance');

      expect(uploadResult.success).toBe(true);
      expect(uploadResult.url).toBe('/uploads/maintenance/before_ticket123_1000_sample.jpg');

      // Crucial: FileStorage must not be invoked during maintenance uploads
      expect(fileStorageSpy).not.toHaveBeenCalled();

      // Check on disk
      const photoPath = path.join(testTmpDir, 'maintenance', filename);
      expect(fs.existsSync(photoPath)).toBe(true);

      fileStorageSpy.mockRestore();
    });
  });

  describe('5. StorageProvider Defense-in-Depth & Cleanup', () => {
    it('5.1 should reject path traversal in storageProvider.upload', async () => {
      const evilBuffer = Buffer.from('evil bytes');
      const evilFilename = '../../evil.sh';

      await expect(
        storageProvider.upload(evilBuffer, evilFilename, 'text/plain', 'maintenance')
      ).rejects.toThrow('Path separators are not permitted in category or filename');
    });

    it('5.2 should safely delete local file on demand', async () => {
      const buffer = Buffer.from('temp file to delete');
      const filename = 'temp-cleanup-file.bin';

      await storageProvider.upload(buffer, filename, 'application/octet-stream', 'chat');
      const filePath = path.join(testTmpDir, 'chat', filename);
      expect(fs.existsSync(filePath)).toBe(true);

      const deleted = await storageProvider.delete(filename, 'chat');
      expect(deleted).toBe(true);
      expect(fs.existsSync(filePath)).toBe(false);

      // Deleting non-existent file returns false cleanly
      const deletedAgain = await storageProvider.delete('non-existent.bin', 'chat');
      expect(deletedAgain).toBe(false);
    });
  });

  describe('6. Path Containment & Boundary Traversal Defense (Step 13D.1)', () => {
    it('6.1 should verify isPathWithinRoot detects and rejects sibling-directory prefix bypass', () => {
      const root = path.resolve('C:/uploads');
      const siblingEvil = path.resolve('C:/uploads-evil/secret.txt');
      const childNormal = path.resolve('C:/uploads/avatars/user.png');

      // The old flaw: siblingEvil.startsWith(root) was true!
      expect(siblingEvil.startsWith(root)).toBe(true);

      // The hardened boundary check: isPathWithinRoot must be false for siblingEvil
      expect(isPathWithinRoot(root, siblingEvil)).toBe(false);
      // And true for real child:
      expect(isPathWithinRoot(root, childNormal)).toBe(true);
    });

    it('6.2 should reject directory traversal attempts in resolveSafeStoragePath', () => {
      const root = testTmpDir;

      expect(() => resolveSafeStoragePath(root, '..', 'file.txt')).toThrow('Invalid path segments');
      expect(() => resolveSafeStoragePath(root, 'avatars', '..')).toThrow('Invalid path segments');
      expect(() => resolveSafeStoragePath(root, '.', 'file.txt')).toThrow('Invalid path segments');
      expect(() => resolveSafeStoragePath(root, 'avatars', '.')).toThrow('Invalid path segments');
      expect(() => resolveSafeStoragePath(root, '../evil', 'file.txt')).toThrow('Path separators');
      expect(() => resolveSafeStoragePath(root, 'avatars', '../../etc/passwd')).toThrow('Path separators');
      expect(() => resolveSafeStoragePath(root, 'avatars', '..\\..\\windows\\win.ini')).toThrow('Path separators');
    });

    it('6.3 should reject absolute paths, drive letters, UNC paths, and null bytes', () => {
      const root = testTmpDir;

      // Absolute paths with root separator
      expect(() => resolveSafeStoragePath(root, '/etc', 'passwd')).toThrow('Path separators');
      expect(() => resolveSafeStoragePath(root, 'avatars', '/file.txt')).toThrow('Path separators');

      // Windows Drive Letters
      expect(() => resolveSafeStoragePath(root, 'C:', 'file.txt')).toThrow('Drive letters');
      expect(() => resolveSafeStoragePath(root, 'avatars', 'D:\\file.txt')).toThrow('Drive letters');

      // UNC paths
      expect(() => resolveSafeStoragePath(root, '\\\\server\\share', 'file.txt')).toThrow('Drive letters and UNC paths');
      expect(() => resolveSafeStoragePath(root, 'avatars', '\\\\evil\\share\\payload')).toThrow('Drive letters and UNC paths');

      // Null bytes
      expect(() => resolveSafeStoragePath(root, 'avatars\0', 'file.txt')).toThrow('Null bytes');
      expect(() => resolveSafeStoragePath(root, 'avatars', 'file.txt\0.png')).toThrow('Null bytes');

      // Empty or non-string inputs
      expect(() => resolveSafeStoragePath(root, '', 'file.txt')).toThrow('Invalid storage category');
      expect(() => resolveSafeStoragePath(root, 'avatars', '')).toThrow('Invalid storage filename');
      expect(() => resolveSafeStoragePath(null, 'avatars', 'file.txt')).toThrow('Invalid storage root directory');
    });

    it('6.4 should resolve normal valid category and filename safely within root', () => {
      const root = testTmpDir;
      const resolved = resolveSafeStoragePath(root, 'properties', 'photo-12345.webp');

      expect(resolved).toBe(path.resolve(root, 'properties', 'photo-12345.webp'));
      expect(isPathWithinRoot(root, resolved)).toBe(true);
    });

    it('6.5 should reject traversal in storageProvider.upload and storageProvider.delete', async () => {
      const evilBuffer = Buffer.from('malicious payload');

      await expect(
        storageProvider.upload(evilBuffer, '../traversal.sh', 'text/plain', 'maintenance')
      ).rejects.toThrow('Path separators');

      await expect(
        storageProvider.upload(evilBuffer, 'clean.sh', 'text/plain', '..')
      ).rejects.toThrow('Invalid path segments');

      // storageProvider.delete safely returns false for traversal attempts without crashing
      const deleteResult1 = await storageProvider.delete('../evil.sh', 'maintenance');
      expect(deleteResult1).toBe(false);

      const deleteResult2 = await storageProvider.delete('evil.sh', '..');
      expect(deleteResult2).toBe(false);
    });

    it('6.6 should reject traversal in accessFileByFilename with 400 Bad Request', async () => {
      const req = {
        params: { filename: '../../secret.txt' }
      };
      const res = { setHeader: jest.fn(), sendFile: jest.fn(), send: jest.fn() };

      await expect(accessFileByFilename(req, res)).rejects.toThrow(
        'Invalid filename: path traversal characters are not permitted'
      );
    });
  });

  describe('7. objectExistsInCloud Verification (R2 & S3)', () => {
    it('7.1 returns true on 200, false on 404/NoSuchKey, and rethrows transient errors for both R2 and S3', async () => {
      const mockR2 = { send: jest.fn() };
      const mockS3 = { send: jest.fn() };
      setR2Client(mockR2);
      setS3Client(mockS3);

      try {
        mockR2.send.mockResolvedValueOnce({});
        await expect(objectExistsInCloud({ provider: 'r2', bucket: 'r2-bkt', key: 'k/1' })).resolves.toBe(true);

        const err404 = new Error('NotFound');
        err404.$metadata = { httpStatusCode: 404 };
        mockR2.send.mockRejectedValueOnce(err404);
        await expect(objectExistsInCloud({ provider: 'r2', bucket: 'r2-bkt', key: 'k/missing' })).resolves.toBe(false);

        mockR2.send.mockRejectedValueOnce(new Error('R2 timeout'));
        await expect(objectExistsInCloud({ provider: 'r2', bucket: 'r2-bkt', key: 'k/err' })).rejects.toThrow('R2 timeout');

        mockS3.send.mockResolvedValueOnce({});
        await expect(objectExistsInCloud({ provider: 's3', bucket: 's3-bkt', key: 'k/1' })).resolves.toBe(true);

        const noSuchKey = new Error('NoSuchKey');
        noSuchKey.name = 'NoSuchKey';
        mockS3.send.mockRejectedValueOnce(noSuchKey);
        await expect(objectExistsInCloud({ provider: 's3', bucket: 's3-bkt', key: 'k/missing' })).resolves.toBe(false);

        mockS3.send.mockRejectedValueOnce(new Error('S3 403'));
        await expect(objectExistsInCloud({ provider: 's3', bucket: 's3-bkt', key: 'k/err' })).rejects.toThrow('S3 403');
      } finally {
        setR2Client(undefined);
        setS3Client(undefined);
      }
    });
  });
});
