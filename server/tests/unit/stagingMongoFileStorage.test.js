/**
 * server/tests/unit/stagingMongoFileStorage.test.js
 *
 * Phase 5A.8 — Staging-Only MongoDB Binary Storage Fallback & Cleanup Security Suite
 *
 * Verifies:
 * 1. Explicit dual staging guard & production isolation (startup + runtime).
 * 2. S3 precedence & fail-closed 503 behavior (never falls back to MongoDB).
 * 3. Bounded 12 MiB cap checked via fs.stat() before readFile() for filePath, and buffer.length for buffers (HTTP 413).
 * 4. Temp-file & per-request staging directory cleanup when uploadPropertyMedia rejects oversized uploads.
 * 5. Rollback cleanup when FileMetadata creation fails after FileStorage write, without touching unrelated files.
 * 6. Entity-scoped deduplication (cross-property isolation vs same-property retry idempotency).
 * 7. Avatar replace/delete cleanup ownership & entity deletion cleanup paths.
 * 8. Private-file download authorization, public property image serving, and orphaned private-prefix defense in accessFileByFilename.
 */

import { jest, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { AppError } from '../../src/utils/errorHandling.js';
import storageConfig, {
  MAX_STAGING_MONGO_FILE_BYTES,
  isStagingMongoStorageAllowed,
} from '../../src/platform/config/storage.js';
import { validateProductionSecurityConfig } from '../../src/platform/security/productionSecurityValidator.js';
import FileMetadata from '../../src/models/FileMetadata.js';
import FileStorage from '../../src/models/FileStorage.js';
import Property from '../../src/models/Property.js';
import User from '../../src/models/User.js';
import ProfileAudit from '../../src/models/ProfileAudit.js';
import Lease from '../../src/models/Lease.js';
import Tenant from '../../src/models/Tenant.js';
import Payment from '../../src/models/Payment.js';
import {
  uploadFileBuffer,
  deleteFileFromStorage,
  getS3Client,
  setS3Client,
  resetS3Client,
} from '../../src/services/fileService.js';
import {
  downloadFile,
  accessFileByFilename,
  setS3Client as setControllerS3Client,
} from '../../src/controllers/fileController.js';
import { uploadPropertyMedia } from '../../src/controllers/propertyController.js';
import { uploadAvatar, deleteAvatar } from '../../src/controllers/authController.js';

describe('Phase 5A.8: Staging-Only MongoDB Binary Storage & Safety Suite', () => {
  const originalEnv = { ...process.env };
  const originalIsProduction = storageConfig.isProduction;
  const originalAllowLocalStorage = storageConfig.allowLocalStorage;
  const originalLocalPath = storageConfig.localPath;
  const originalTempPath = storageConfig.tempPath;
  const originalS3Client = getS3Client();
  let sandboxDir;

  const validBaseProdEnv = {
    NODE_ENV: 'production',
    APP_ENV: 'production',
    JWT_SECRET: 'a_very_secure_high_entropy_jwt_secret_key_32chars',
    PROPERTY_QR_PEPPER: 'a_very_secure_high_entropy_property_qr_pepper_32chars',
    RESEND_API_KEY: 're_valid_prod_key_12345',
    AWS_S3_BUCKET_NAME: 'tms-prod-documents-bucket',
    AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    DEMO_MODE: 'false',
  };

  beforeAll(() => {
    sandboxDir = path.join(os.tmpdir(), `tms-staging-mongo-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(sandboxDir, { recursive: true });
    storageConfig.localPath = path.join(sandboxDir, 'uploads');
    storageConfig.tempPath = path.join(sandboxDir, 'temp');
    fs.mkdirSync(storageConfig.localPath, { recursive: true });
    fs.mkdirSync(storageConfig.tempPath, { recursive: true });
  });

  afterAll(() => {
    storageConfig.isProduction = originalIsProduction;
    storageConfig.allowLocalStorage = originalAllowLocalStorage;
    storageConfig.localPath = originalLocalPath;
    storageConfig.tempPath = originalTempPath;
    setS3Client(originalS3Client);
    setControllerS3Client(originalS3Client);
    process.env = originalEnv;

    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_S3_BUCKET_NAME;
    delete process.env.S3_BUCKET_NAME;
    delete process.env.APP_ENV;
    delete process.env.STORAGE_PROVIDER;
    delete process.env.STAGING_ALLOW_MONGO_STORAGE;

    setS3Client(null);
    setControllerS3Client(null);
    storageConfig.isProduction = true;
    storageConfig.allowLocalStorage = false;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Explicit Environment Guard & Production Isolation', () => {
    it('disables fallback when APP_ENV=production even if STAGING_ALLOW_MONGO_STORAGE=true', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'production';
      process.env.STAGING_ALLOW_MONGO_STORAGE = 'true';

      expect(isStagingMongoStorageAllowed()).toBe(false);

      const upsertSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      await expect(
        uploadFileBuffer({
          buffer: Buffer.from('prod image'),
          filename: 'prod.webp',
          mimeType: 'image/webp',
          category: 'properties',
        })
      ).rejects.toMatchObject({
        statusCode: 500,
        message: 'File storage backend is not configured for production environment.',
      });
      expect(upsertSpy).not.toHaveBeenCalled();

      process.env = {
        ...validBaseProdEnv,
        STAGING_ALLOW_MONGO_STORAGE: 'true',
      };
      expect(() => validateProductionSecurityConfig()).toThrow(
        /STAGING_ALLOW_MONGO_STORAGE: Staging MongoDB binary storage fallback is strictly forbidden/i
      );
    });

    it('disables fallback when APP_ENV is unset even if STAGING_ALLOW_MONGO_STORAGE=true', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.APP_ENV;
      process.env.STAGING_ALLOW_MONGO_STORAGE = 'true';

      expect(isStagingMongoStorageAllowed()).toBe(false);

      const upsertSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      await expect(
        uploadFileBuffer({
          buffer: Buffer.from('unset app env'),
          filename: 'photo.webp',
          mimeType: 'image/webp',
          category: 'properties',
        })
      ).rejects.toMatchObject({
        statusCode: 500,
        message: 'File storage backend is not configured for production environment.',
      });
      expect(upsertSpy).not.toHaveBeenCalled();

      process.env = {
        ...validBaseProdEnv,
        STAGING_ALLOW_MONGO_STORAGE: 'true',
      };
      delete process.env.APP_ENV;
      expect(() => validateProductionSecurityConfig()).toThrow(
        /STAGING_ALLOW_MONGO_STORAGE/i
      );
    });

    it('disables fallback when APP_ENV=staging without STAGING_ALLOW_MONGO_STORAGE=true', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';

      expect(isStagingMongoStorageAllowed()).toBe(false);

      const upsertSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      await expect(
        uploadFileBuffer({
          buffer: Buffer.from('missing flag'),
          filename: 'photo.webp',
          mimeType: 'image/webp',
          category: 'properties',
        })
      ).rejects.toMatchObject({ statusCode: 500 });
      expect(upsertSpy).not.toHaveBeenCalled();

      process.env.STAGING_ALLOW_MONGO_STORAGE = 'false';
      expect(isStagingMongoStorageAllowed()).toBe(false);
    });

    it('enables fallback only when APP_ENV=staging AND STAGING_ALLOW_MONGO_STORAGE=true (with NODE_ENV=production)', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.STAGING_ALLOW_MONGO_STORAGE = 'true';

      expect(isStagingMongoStorageAllowed()).toBe(true);
      expect(validateProductionSecurityConfig()).toBe(true);
    });
  });

  describe('2. S3 Priority & Fail-Closed Precedence', () => {
    it('uses S3 first and never falls back to MongoDB FileStorage when S3 fails', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.STORAGE_PROVIDER = 's3';
      process.env.STAGING_ALLOW_MONGO_STORAGE = 'true';
      process.env.AWS_S3_BUCKET_NAME = 'tms-staging-bucket';

      const failingS3 = { send: jest.fn().mockRejectedValue(new Error('S3 Outage')) };
      setS3Client(failingS3);

      const upsertSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');

      await expect(
        uploadFileBuffer({
          buffer: Buffer.from('lease pdf data'),
          filename: 'lease.pdf',
          mimeType: 'application/pdf',
          category: 'leases',
        })
      ).rejects.toMatchObject({
        statusCode: 503,
        message: 'File storage service is temporarily unavailable. Please try again.',
      });

      expect(failingS3.send).toHaveBeenCalledTimes(1);
      expect(upsertSpy).not.toHaveBeenCalled();
    });
  });

  describe('3. Buffer & filePath Uploads, 12 MiB Cap, and Temp Cleanup', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.STORAGE_PROVIDER = 'mongodb';
      process.env.STAGING_ALLOW_MONGO_STORAGE = 'true';
    });

    it('stores buffer upload (e.g. lease PDF) in MongoDB FileStorage and creates FileMetadata', async () => {
      const pdfBytes = Buffer.from('%PDF-1.4 staging lease test content');
      const storedId = new mongoose.Types.ObjectId();

      const upsertSpy = jest.spyOn(FileStorage, 'findOneAndUpdate').mockResolvedValue({
        filename: 'leases-mock.pdf',
        mimeType: 'application/pdf',
        data: pdfBytes,
      });
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: storedId,
        save: jest.fn().mockResolvedValue(true),
      }));

      const record = await uploadFileBuffer({
        buffer: pdfBytes,
        filename: 'lease_L-1001.pdf',
        mimeType: 'application/pdf',
        category: 'leases',
      });

      expect(upsertSpy).toHaveBeenCalledTimes(1);
      expect(upsertSpy.mock.calls[0][1]).toMatchObject({
        mimeType: 'application/pdf',
        data: pdfBytes,
      });
      expect(record.url).toBe(`/api/files/download/${storedId}`);
    });

    it('stores filePath upload (e.g. property WebP media) in MongoDB FileStorage without AWS creds', async () => {
      const webpPath = path.join(storageConfig.tempPath, `sample-${Date.now()}.webp`);
      const webpBytes = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 staging-webp-payload');
      fs.writeFileSync(webpPath, webpBytes);
      const storedId = new mongoose.Types.ObjectId();

      const upsertSpy = jest.spyOn(FileStorage, 'findOneAndUpdate').mockResolvedValue({
        filename: 'properties-mock.webp',
        mimeType: 'image/webp',
        data: webpBytes,
      });
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: storedId,
        save: jest.fn().mockResolvedValue(true),
      }));

      const record = await uploadFileBuffer({
        filePath: webpPath,
        filename: 'property-photo.webp',
        mimeType: 'image/webp',
        category: 'properties',
      });

      expect(upsertSpy).toHaveBeenCalledTimes(1);
      expect(Buffer.isBuffer(upsertSpy.mock.calls[0][1].data)).toBe(true);
      expect(upsertSpy.mock.calls[0][1].data.equals(webpBytes)).toBe(true);
      expect(record.url).toBe(`/api/files/download/${storedId}`);
    });

    it('checks fs.stat() and rejects >12 MiB filePath with HTTP 413 before reading into memory', async () => {
      const oversizedPath = path.join(storageConfig.tempPath, `oversized-${Date.now()}.mp4`);
      fs.writeFileSync(oversizedPath, Buffer.from('small dummy header'));

      const realStat = fs.promises.stat.bind(fs.promises);
      jest.spyOn(fs.promises, 'stat').mockImplementation(async (target) => {
        if (path.resolve(String(target)) === path.resolve(oversizedPath)) {
          return {
            isFile: () => true,
            size: MAX_STAGING_MONGO_FILE_BYTES + 1,
          };
        }
        return realStat(target);
      });

      const readFileSpy = jest.spyOn(fs.promises, 'readFile');
      const upsertSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);

      await expect(
        uploadFileBuffer({
          filePath: oversizedPath,
          filename: 'large-tour.mp4',
          mimeType: 'video/mp4',
          category: 'properties',
        })
      ).rejects.toMatchObject({
        statusCode: 413,
        message: expect.stringContaining('12 MiB staging MongoDB storage limit'),
      });

      expect(readFileSpy).not.toHaveBeenCalled();
      expect(upsertSpy).not.toHaveBeenCalled();
    });

    it('rejects >12 MiB buffer uploads immediately with HTTP 413 before FileStorage write', async () => {
      const oversizedBuffer = Buffer.alloc(MAX_STAGING_MONGO_FILE_BYTES + 1, 0x41);
      const upsertSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);

      await expect(
        uploadFileBuffer({
          buffer: oversizedBuffer,
          filename: 'oversized-video.mp4',
          mimeType: 'video/mp4',
          category: 'properties',
        })
      ).rejects.toMatchObject({
        statusCode: 413,
        message: expect.stringContaining('12 MiB staging MongoDB storage limit'),
      });

      expect(upsertSpy).not.toHaveBeenCalled();
    });

    it('rejects >12 MiB uploadPropertyMedia file with 413 and removes temporary files and request dir', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${crypto.randomUUID()}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const videoTempPath = path.join(reqTempDir, 'large-tour.mp4');
      fs.writeFileSync(videoTempPath, Buffer.from('mp4 stream placeholder'));

      const realStat = fs.promises.stat.bind(fs.promises);
      jest.spyOn(fs.promises, 'stat').mockImplementation(async (target) => {
        if (path.resolve(String(target)) === path.resolve(videoTempPath)) {
          return { isFile: () => true, size: MAX_STAGING_MONGO_FILE_BYTES + 512 };
        }
        return realStat(target);
      });
      const readFileSpy = jest.spyOn(fs.promises, 'readFile');
      const upsertSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);

      jest.spyOn(Property, 'findById').mockResolvedValue({
        _id: propId,
        name: 'Staging Property',
        owner: ownerId,
        manager: ownerId,
        media: [],
        images: [],
        videos: [],
        save: jest.fn(),
      });

      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'manager' },
        uploadTempDir: reqTempDir,
        files: [{ path: videoTempPath, originalname: 'large-tour.mp4', mimetype: 'video/mp4' }],
        headers: {},
        protocol: 'https',
        get: () => 'tenant-management-backend-staging.onrender.com',
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await expect(uploadPropertyMedia(req, res)).rejects.toMatchObject({
        statusCode: 413,
      });

      expect(readFileSpy).not.toHaveBeenCalled();
      expect(upsertSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(videoTempPath)).toBe(false);
      expect(fs.existsSync(reqTempDir)).toBe(false);
    });
  });

  describe('4. Rollback, Cross-Property Deduplication & Cleanup Isolation', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.STORAGE_PROVIDER = 'mongodb';
      process.env.STAGING_ALLOW_MONGO_STORAGE = 'true';
    });

    it('rolls back newly inserted FileStorage binary when FileMetadata.create fails without touching unrelated records', async () => {
      const payload = Buffer.from('image bytes');
      let writtenFilename;

      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileStorage, 'findOneAndUpdate').mockImplementation(async (filter, doc) => {
        writtenFilename = doc.filename;
        return doc;
      });
      jest.spyOn(FileMetadata, 'create').mockRejectedValue(new Error('Simulated Metadata Error'));

      const storageDeleteSpy = jest.spyOn(FileStorage, 'deleteOne').mockResolvedValue({ deletedCount: 1 });
      const metaDeleteManySpy = jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 0 });

      await expect(
        uploadFileBuffer({
          buffer: payload,
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          category: 'properties',
        })
      ).rejects.toMatchObject({ statusCode: 500 });

      expect(writtenFilename).toMatch(/^properties-[a-f0-9-]+\.jpg$/);
      expect(storageDeleteSpy).toHaveBeenCalledWith({ filename: writtenFilename });
      // Must scope metadata cleanup to unique key/access url, NOT non-unique original display filename 'photo.jpg'
      expect(metaDeleteManySpy).toHaveBeenCalledTimes(1);
      const filterArg = metaDeleteManySpy.mock.calls[0][0];
      expect(JSON.stringify(filterArg)).not.toContain('"filename":"photo.jpg"');
      expect(filterArg.$or).toEqual(
        expect.arrayContaining([
          { key: `properties/${writtenFilename}` },
        ])
      );
    });

    it('isolates deduplication across different properties while preserving same-property retry idempotency', async () => {
      const managerId = new mongoose.Types.ObjectId();
      const propA = new mongoose.Types.ObjectId();
      const propB = new mongoose.Types.ObjectId();
      const sharedBytes = Buffer.from('identical-property-image-bytes');
      const expectedSha = crypto.createHash('sha256').update(sharedBytes).digest('hex');

      const existingPropAMeta = {
        _id: new mongoose.Types.ObjectId(),
        filename: 'room.webp',
        key: 'properties/properties-existing-a.webp',
        category: 'properties',
        url: '/api/files/download/671f000000000000000000aa',
      };

      const metaFindOneSpy = jest.spyOn(FileMetadata, 'findOne').mockImplementation(async (query) => {
        if (String(query.relatedEntity) === String(propA)) {
          return existingPropAMeta;
        }
        return null;
      });
      const storageFindOneSpy = jest.spyOn(FileStorage, 'findOne').mockResolvedValue({
        filename: 'properties-existing-a.webp',
      });
      const storageUpsertSpy = jest.spyOn(FileStorage, 'findOneAndUpdate').mockImplementation(async (_, doc) => doc);
      const metaCreateSpy = jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true),
      }));

      // Same-property retry reuses Property A metadata without duplicate FileStorage write
      const retryResult = await uploadFileBuffer({
        buffer: sharedBytes,
        filename: 'room.webp',
        mimeType: 'image/webp',
        category: 'properties',
        uploaderId: managerId,
        relatedEntityId: propA,
        relatedModelName: 'Property',
      });
      expect(retryResult._isDeduplicated).toBe(true);
      expect(retryResult._id).toEqual(existingPropAMeta._id);
      expect(storageFindOneSpy).toHaveBeenCalledWith({ filename: 'properties-existing-a.webp' });
      expect(storageUpsertSpy).not.toHaveBeenCalled();

      // Upload to Property B checks relatedEntity=propB and writes an independent record
      const propBResult = await uploadFileBuffer({
        buffer: sharedBytes,
        filename: 'room.webp',
        mimeType: 'image/webp',
        category: 'properties',
        uploaderId: managerId,
        relatedEntityId: propB,
        relatedModelName: 'Property',
      });
      expect(metaFindOneSpy).toHaveBeenCalledWith({
        sha256: expectedSha,
        uploader: managerId,
        category: 'properties',
        relatedEntity: propB,
      });
      expect(propBResult._isDeduplicated).toBe(false);
      expect(storageUpsertSpy).toHaveBeenCalledTimes(1);
      expect(metaCreateSpy).toHaveBeenCalledTimes(1);
    });

    it('cleans up owned previous /api/files/download/:id avatar on uploadAvatar/deleteAvatar and blocks cross-user cleanup', async () => {
      const userId = new mongoose.Types.ObjectId();
      const oldAvatarId = new mongoose.Types.ObjectId();
      const newAvatarId = new mongoose.Types.ObjectId();
      const foreignAvatarId = new mongoose.Types.ObjectId();

      jest.spyOn(ProfileAudit, 'create').mockResolvedValue({});
      jest.spyOn(FileMetadata, 'findOne').mockImplementation(async (query) => {
        if (query && String(query._id) === String(oldAvatarId) && String(query.uploader) === String(userId)) {
          return {
            _id: oldAvatarId,
            key: 'avatars/avatars-old-owned.png',
            category: 'avatars',
            uploader: userId,
            storageProvider: 'mongodb',
          };
        }
        return null;
      });
      jest.spyOn(FileStorage, 'findOneAndUpdate').mockImplementation(async (_, doc) => doc);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: newAvatarId,
        save: jest.fn().mockResolvedValue(true),
      }));

      const storageDeleteSpy = jest.spyOn(FileStorage, 'deleteOne').mockResolvedValue({ deletedCount: 1 });
      const metaDeleteSpy = jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });

      // 1. Replacing own avatar cleans old owned avatar key & binary
      jest.spyOn(User, 'findById').mockResolvedValue({
        _id: userId,
        avatar: `/api/files/download/${oldAvatarId}`,
        avatarVersion: 1,
      });
      jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue({
        _id: userId,
        avatar: `/api/files/download/${newAvatarId}`,
        avatarVersion: 2,
      });

      const uploadRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await uploadAvatar(
        {
          user: { userId: userId.toString() },
          file: { buffer: Buffer.from('new-avatar'), originalname: 'me.png', mimetype: 'image/png' },
          headers: {},
          protocol: 'https',
          get: () => 'tenant-management-backend-staging.onrender.com',
        },
        uploadRes
      );

      expect(storageDeleteSpy).toHaveBeenCalledWith({ filename: 'avatars-old-owned.png' });
      expect(metaDeleteSpy).toHaveBeenCalledWith({
        $or: [
          { key: 'avatars/avatars-old-owned.png' },
          { url: '/api/files/access/avatars-old-owned.png' },
        ],
      });

      // 2. Attempting deleteAvatar when user.avatar points to another user's fileId does NOT delete foreign file
      jest.clearAllMocks();
      jest.spyOn(ProfileAudit, 'create').mockResolvedValue({});
      jest.spyOn(User, 'findById').mockResolvedValue({
        _id: userId,
        avatar: `/api/files/download/${foreignAvatarId}`,
      });
      jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue({
        _id: userId,
        avatar: null,
      });
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      const foreignStorageDeleteSpy = jest.spyOn(FileStorage, 'deleteOne');

      const delRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await deleteAvatar(
        {
          user: { userId: userId.toString() },
          headers: {},
          protocol: 'https',
          get: () => 'tenant-management-backend-staging.onrender.com',
        },
        delRes
      );

      expect(foreignStorageDeleteSpy).not.toHaveBeenCalled();
    });

    it('cleans up FileStorage records when Property, Lease, and Payment deleteOne document hooks run', async () => {
      const storageDeleteSpy = jest.spyOn(FileStorage, 'deleteOne').mockResolvedValue({ deletedCount: 1 });
      const metaDeleteManySpy = jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });

      // Simulate direct key cleanup invoked by entity hooks across Property, Lease, and Payment
      // Provide explicit storageProvider: 'mongodb' since Phase 1 requires explicit provider for legacy deletes
      await deleteFileFromStorage('properties/properties-hook-test.webp', 'properties-hook-test.webp', { storageProvider: 'mongodb' });
      await deleteFileFromStorage('leases/leases-hook-test.pdf', 'leases-hook-test.pdf', { storageProvider: 'mongodb' });
      await deleteFileFromStorage('invoices/invoices-hook-test.pdf', 'invoices-hook-test.pdf', { storageProvider: 'mongodb' });

      expect(storageDeleteSpy).toHaveBeenCalledWith({ filename: 'properties-hook-test.webp' });
      expect(storageDeleteSpy).toHaveBeenCalledWith({ filename: 'leases-hook-test.pdf' });
      expect(storageDeleteSpy).toHaveBeenCalledWith({ filename: 'invoices-hook-test.pdf' });
      expect(metaDeleteManySpy).toHaveBeenCalledTimes(3);

      // Verify post('deleteOne') hooks exist cleanly on Property, Lease, and Payment schemas
      expect(Property.schema.s.hooks._posts.get('deleteOne')?.length).toBeGreaterThan(0);
      expect(Lease.schema.s.hooks._posts.get('deleteOne')?.length).toBeGreaterThan(0);
      expect(Payment.schema.s.hooks._posts.get('deleteOne')?.length).toBeGreaterThan(0);
    });
  });

  describe('5. Download Authorization, Public Access & Orphaned Private Prefix Protection', () => {
    it('serves public property WebP image inline from FileStorage without authentication', async () => {
      const fileId = new mongoose.Types.ObjectId();
      const webpBuffer = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 inline-image');

      jest.spyOn(FileMetadata, 'findById').mockResolvedValue({
        _id: fileId,
        filename: 'property-photo.webp',
        key: 'properties/properties-public-1.webp',
        category: 'properties',
        mimeType: 'image/webp',
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      });
      jest.spyOn(FileStorage, 'findOne').mockResolvedValue({
        filename: 'properties-public-1.webp',
        mimeType: 'image/webp',
        data: webpBuffer,
      });

      const req = { params: { fileId: fileId.toString() }, query: {}, headers: {} };
      const res = { setHeader: jest.fn(), sendFile: jest.fn(), send: jest.fn(), redirect: jest.fn() };

      await downloadFile(req, res);

      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'image/webp');
      expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'inline; filename="property-photo.webp"');
      expect(res.send).toHaveBeenCalledWith(webpBuffer);
    });

    it('protects private lease PDF in FileStorage: rejects 401/403 and allows authorized tenant/manager', async () => {
      const fileId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();
      const tenantUserId = new mongoose.Types.ObjectId();
      const tenantDocId = new mongoose.Types.ObjectId();
      const otherTenantUserId = new mongoose.Types.ObjectId();
      const managerId = new mongoose.Types.ObjectId();
      const propertyId = new mongoose.Types.ObjectId();
      const pdfBytes = Buffer.from('%PDF-1.4 confidential lease agreement');

      const leaseMeta = {
        _id: fileId,
        filename: 'lease_L-500.pdf',
        key: 'leases/leases-private-500.pdf',
        category: 'leases',
        mimeType: 'application/pdf',
        relatedEntity: leaseId,
        relatedModel: 'Lease',
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      };

      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(leaseMeta);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValue({
        filename: 'leases-private-500.pdf',
        mimeType: 'application/pdf',
        data: pdfBytes,
      });

      // 1. Anonymous rejected with 401
      await expect(
        downloadFile({ params: { fileId: fileId.toString() }, query: {}, headers: {} }, { setHeader: jest.fn(), send: jest.fn() })
      ).rejects.toMatchObject({ statusCode: 401 });

      // Mock Lease, Tenant, Property, User lookups
      jest.spyOn(Lease, 'findById').mockResolvedValue({
        _id: leaseId,
        tenant: tenantDocId,
        property: propertyId,
        createdBy: managerId,
      });
      jest.spyOn(Property, 'findById').mockResolvedValue({
        _id: propertyId,
        manager: managerId,
        owner: managerId,
      });
      jest.spyOn(User, 'findById').mockImplementation((id) => ({
        select: jest.fn().mockResolvedValue(
          String(id) === String(tenantUserId)
            ? { _id: tenantUserId, email: 'lease-tenant@example.com', role: 'tenant' }
            : String(id) === String(otherTenantUserId)
              ? { _id: otherTenantUserId, email: 'other@example.com', role: 'tenant' }
              : { _id: managerId, email: 'manager@example.com', role: 'manager' }
        ),
      }));
      jest.spyOn(Tenant, 'find').mockImplementation(async (q) =>
        q.email === 'lease-tenant@example.com' ? [{ _id: tenantDocId, email: q.email }] : []
      );
      jest.spyOn(Tenant, 'findById').mockResolvedValue({ _id: tenantDocId, email: 'lease-tenant@example.com' });

      // 2. Unrelated tenant rejected with 403
      await expect(
        downloadFile(
          {
            params: { fileId: fileId.toString() },
            query: { download: 'true' },
            user: { userId: otherTenantUserId.toString(), role: 'tenant' },
            headers: {},
          },
          { setHeader: jest.fn(), send: jest.fn() }
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      // 3. Owning tenant downloads 200 attachment
      const tenantRes = { setHeader: jest.fn(), sendFile: jest.fn(), send: jest.fn() };
      await downloadFile(
        {
          params: { fileId: fileId.toString() },
          query: { download: 'true' },
          user: { userId: tenantUserId.toString(), role: 'tenant' },
          headers: {},
        },
        tenantRes
      );
      expect(tenantRes.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
      expect(tenantRes.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="lease_L-500.pdf"');
      expect(tenantRes.send).toHaveBeenCalledWith(pdfBytes);

      // 4. Property manager downloads 200 attachment
      const managerRes = { setHeader: jest.fn(), sendFile: jest.fn(), send: jest.fn() };
      await downloadFile(
        {
          params: { fileId: fileId.toString() },
          query: { download: 'true' },
          user: { userId: managerId.toString(), role: 'manager' },
          headers: {},
        },
        managerRes
      );
      expect(managerRes.send).toHaveBeenCalledWith(pdfBytes);
    });

    it('rejects orphaned private category filenames in accessFileByFilename before querying FileStorage', async () => {
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      const storageFindSpy = jest.spyOn(FileStorage, 'findOne');

      for (const orphanPrivateName of [
        'leases-orphan-123.pdf',
        'invoices-orphan-456.pdf',
        'kyc-orphan-doc.pdf',
        'chat-secret.png',
        'inspection-orphan.jpg',
      ]) {
        await expect(
          accessFileByFilename(
            { params: { filename: orphanPrivateName } },
            { setHeader: jest.fn(), sendFile: jest.fn(), send: jest.fn() }
          )
        ).rejects.toMatchObject({ statusCode: 403 });
      }

      expect(storageFindSpy).not.toHaveBeenCalled();
    });
  });
});
