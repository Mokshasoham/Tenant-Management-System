/**
 * server/tests/unit/hybridStorage.test.js
 *
 * Comprehensive Unit & Security Test Suite for the TMS Hybrid Storage Architecture:
 * - Cloudflare R2 for all new uploads (private bucket, canonical /api/files/download/:fileId URLs)
 * - Legacy MongoDB FileStorage read compatibility (never blindly redirected to R2/S3)
 * - Separate AWS S3 read/delete compatibility (broad URL format classification + HeadObject verification)
 * - Staging-only validator isolation (productionSecurityValidator.js untouched)
 * - Same-provider deduplication, strict cloud-delete metadata preservation, cross-tenant authorization,
 *   restart persistence using isolated temp directories, concurrency, and invoice reconciliation.
 */

import { jest, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import mongoose from 'mongoose';
import storageConfig, {
  validateStagingStorageConfig,
  getR2Config,
  getS3Config,
} from '../../src/platform/config/storage.js';
import { validateEnv } from '../../src/platform/config/validateEnv.js';
import {
  getR2Client,
  getS3Client,
  setR2ClientOverride,
  setS3ClientOverride,
  resetStorageClients,
  classifyLegacyCloudUrl,
  getStorageHealthDiagnostics,
} from '../../src/platform/storage/storageClientFactory.js';
import FileMetadata from '../../src/models/FileMetadata.js';
import FileStorage from '../../src/models/FileStorage.js';
import User from '../../src/models/User.js';
import Tenant from '../../src/models/Tenant.js';
import Lease from '../../src/models/Lease.js';
import Property from '../../src/models/Property.js';
import Payment from '../../src/models/Payment.js';
import Booking from '../../src/models/Booking.js';
import Message from '../../src/models/Message.js';
import Maintenance from '../../src/models/Maintenance.js';
import {
  uploadFileBuffer,
  deleteFileFromStorage,
  resolveStoredRecordProvider,
  resolveActiveUploadTarget,
  generateLocalOneTimeToken,
  generateCloudSignedUrl,
  verifyFileAccessPermission,
} from '../../src/services/fileService.js';
import {
  downloadFile,
  getSignedUrlForFile,
  accessFileByFilename,
  resolveLegacyUploadAlias,
} from '../../src/controllers/fileController.js';
import { uploadKycDocuments, getUserById } from '../../src/controllers/userController.js';
import { getCurrentUser, deleteAvatar } from '../../src/controllers/authController.js';
import ProfileAudit from '../../src/models/ProfileAudit.js';
import { getLeaseChecklist } from '../../src/controllers/leaseController.js';
import { generateAndStoreLeasePDF } from '../../src/modules/lease-engine/leaseDocumentService.js';
import { uploadPhasePhotos, uploadVoiceNote, deletePhasePhoto } from '../../src/controllers/maintenanceController.js';
import maintenanceService from '../../src/services/maintenanceService.js';
import maintenanceRepository from '../../src/repositories/maintenanceRepository.js';
import eventBus from '../../src/platform/events/eventBus.js';
import exportManager, { cleanupExpiredExports } from '../../src/modules/reporting/exporters/ExportManager.js';
import ReportResponseBuilder from '../../src/modules/reporting/builders/ReportResponseBuilder.js';
import ReportAudit from '../../src/modules/reporting/models/ReportAudit.js';
import ExportJob from '../../src/modules/reporting/models/ExportJob.js';
import { downloadExportJobArtifact } from '../../src/modules/reporting/controllers/reportingController.js';
import { renderBaseLayout } from '../../src/modules/reminders/templates/baseLayout.js';
import scheduledReportScheduler from '../../src/modules/reporting/services/ScheduledReportScheduler.js';
import SavedReport from '../../src/modules/reporting/models/SavedReport.js';
import reportService from '../../src/modules/reporting/services/ReportService.js';
import reminderEmailService from '../../src/modules/reminders/services/reminderEmailService.js';
import { reconcileQuarantinedInvoice, stageInvoiceFile } from '../../src/services/invoicePublicationService.js';

const makeMockRes = () => {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    redirectUrl: null,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    sendFile(filePath) {
      this.body = fs.readFileSync(filePath);
      return this;
    },
    redirect(url) {
      this.statusCode = 302;
      this.redirectUrl = url;
      return this;
    },
  };
  return res;
};

const invokeExpressHandler = (handler, req, res) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(res);
    };
    Promise.resolve(handler(req, res, done))
      .then(() => {
        if (!settled) {
          settled = true;
          resolve(res);
        }
      })
      .catch(done);
  });

const makeSelectChain = (val) => {
  const chain = {
    select: jest.fn(() => chain),
    lean: jest.fn(async () => val),
    populate: jest.fn(() => chain),
    then: (res, rej) => Promise.resolve(val).then(res, rej),
    catch: (rej) => Promise.resolve(val).catch(rej),
  };
  return chain;
};

describe('TMS Hybrid Storage Architecture Suite (R2 + Legacy MongoDB + S3 Read)', () => {
  const origEnv = { ...process.env };
  const origIsProd = storageConfig.isProduction;
  const origAllowLocal = storageConfig.allowLocalStorage;
  const origLocalPath = storageConfig.localPath;
  const origTempPath = storageConfig.tempPath;
  let sandboxDir;

  const r2StagingEnv = {
    NODE_ENV: 'production',
    APP_ENV: 'staging',
    STORAGE_PROVIDER: 'r2',
    R2_ACCOUNT_ID: 'cfacct123456',
    R2_BUCKET_NAME: 'tms-staging-r2-private',
    R2_ACCESS_KEY_ID: 'r2_test_access_key_placeholder',
    R2_SECRET_ACCESS_KEY: 'r2_test_secret_key_placeholder',
  };

  beforeAll(() => {
    sandboxDir = path.join(os.tmpdir(), `tms-hybrid-storage-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(sandboxDir, { recursive: true });
    storageConfig.localPath = path.join(sandboxDir, 'uploads');
    storageConfig.tempPath = path.join(sandboxDir, 'temp');
    fs.mkdirSync(storageConfig.localPath, { recursive: true });
    fs.mkdirSync(storageConfig.tempPath, { recursive: true });
  });

  afterAll(() => {
    storageConfig.isProduction = origIsProd;
    storageConfig.allowLocalStorage = origAllowLocal;
    storageConfig.localPath = origLocalPath;
    storageConfig.tempPath = origTempPath;
    resetStorageClients();
    process.env = origEnv;
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    resetStorageClients();
    process.env = { ...origEnv };
    delete process.env.AWS_S3_BUCKET_NAME;
    delete process.env.S3_BUCKET_NAME;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.R2_ACCOUNT_ID;
    delete process.env.R2_ENDPOINT;
    delete process.env.R2_BUCKET_NAME;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET_ACCESS_KEY;
    delete process.env.STORAGE_PROVIDER;
    delete process.env.S3_CUSTOM_DOMAIN;
    delete process.env.S3_PUBLIC_BASE_URL;
    storageConfig.isProduction = true;
    storageConfig.allowLocalStorage = false;
  });

  afterEach(() => {
    resetStorageClients();
  });

  describe('1. Staging Validator & Client Factory', () => {
    it('accepts staging R2 config without AWS S3 credentials and rejects incomplete/invalid R2 config', () => {
      expect(() => validateStagingStorageConfig(r2StagingEnv)).not.toThrow();

      // Incomplete R2 fails closed
      expect(() =>
        validateStagingStorageConfig({ ...r2StagingEnv, R2_SECRET_ACCESS_KEY: '' })
      ).toThrow(/R2_SECRET_ACCESS_KEY/i);

      // Non-HTTPS endpoint rejected
      expect(() =>
        validateStagingStorageConfig({
          ...r2StagingEnv,
          R2_ACCOUNT_ID: '',
          R2_ENDPOINT: 'http://insecure.r2.cloudflarestorage.com',
        })
      ).toThrow(/https:\/\//i);

      // Unsupported STORAGE_PROVIDER rejected in staging
      expect(() =>
        validateStagingStorageConfig({ ...r2StagingEnv, STORAGE_PROVIDER: 'ftp' })
      ).toThrow(/Unsupported STORAGE_PROVIDER/i);

      // STORAGE_PROVIDER=s3 requires AWS creds
      expect(() =>
        validateStagingStorageConfig({ APP_ENV: 'staging', STORAGE_PROVIDER: 's3' })
      ).toThrow(/AWS_S3_BUCKET_NAME/i);

      // Production skips staging-only validator (productionSecurityValidator.js remains untouched)
      expect(
        validateStagingStorageConfig({ APP_ENV: 'production', STORAGE_PROVIDER: 'ftp' })
      ).toBe(true);
    });

    it('configures R2 S3Client with region auto, endpoint, and SDK v3 checksum settings and unifies S3_BUCKET_NAME alias', async () => {
      Object.assign(process.env, r2StagingEnv, { S3_BUCKET_NAME: 'legacy-s3-alias-bucket' });
      const r2Client = getR2Client();
      expect(r2Client).not.toBeNull();
      expect(await r2Client.config.region()).toBe('auto');
      expect(r2Client.config.requestChecksumCalculation).toBeDefined();
      expect(await r2Client.config.requestChecksumCalculation()).toBe('WHEN_REQUIRED');
      expect(await r2Client.config.responseChecksumValidation()).toBe('WHEN_REQUIRED');
      expect(getR2Config().endpoint).toBe('https://cfacct123456.r2.cloudflarestorage.com');
      expect(getS3Config().bucketName).toBe('legacy-s3-alias-bucket');

      const diag = getStorageHealthDiagnostics();
      expect(diag.activeUploadProvider).toBe('r2');
      expect(diag.r2ReadReady).toBe(true);
      expect(JSON.stringify(diag)).not.toContain('r2_test_secret_key_placeholder');
    });

    it('classifies virtual-hosted, path-style, custom-domain S3, R2, and unknown external URLs deterministically', () => {
      const env = { ...r2StagingEnv, S3_CUSTOM_DOMAIN: 'media.legacy-tms.example' };
      expect(classifyLegacyCloudUrl('https://my-bucket.s3.ap-south-1.amazonaws.com/invoices/a.pdf', env)).toMatchObject({
        provider: 's3',
        bucket: 'my-bucket',
        region: 'ap-south-1',
        key: 'invoices/a.pdf',
      });
      expect(classifyLegacyCloudUrl('https://my-bucket.s3.amazonaws.com/properties/p1.webp', env)).toMatchObject({
        provider: 's3',
        bucket: 'my-bucket',
        key: 'properties/p1.webp',
      });
      expect(classifyLegacyCloudUrl('https://my-bucket.s3-us-west-2.amazonaws.com/leases/l1.pdf', env)).toMatchObject({
        provider: 's3',
        bucket: 'my-bucket',
        region: 'us-west-2',
      });
      expect(classifyLegacyCloudUrl('https://s3.eu-west-1.amazonaws.com/path-bucket/kyc/k1.png', env)).toMatchObject({
        provider: 's3',
        bucket: 'path-bucket',
        region: 'eu-west-1',
        key: 'kyc/k1.png',
      });
      expect(classifyLegacyCloudUrl('https://media.legacy-tms.example/properties/custom.webp', env)).toMatchObject({
        provider: 's3',
        key: 'properties/custom.webp',
      });
      expect(classifyLegacyCloudUrl('https://cfacct123456.r2.cloudflarestorage.com/tms-staging-r2-private/chat/c1.png', env)).toMatchObject({
        provider: 'r2',
        bucket: 'tms-staging-r2-private',
        key: 'chat/c1.png',
      });
      expect(classifyLegacyCloudUrl('https://unknown-cdn.attacker.example/file.pdf', env)).toMatchObject({
        provider: 'unknown_external',
      });
      expect(resolveStoredRecordProvider({ url: 'https://unknown-cdn.attacker.example/file.pdf', key: 'x/y.pdf' }, env).provider).toBe('unresolved');
    });
  });

  describe('2. Hybrid Uploads, Deduplication, Rollback & Concurrency', () => {
    it('routes new uploads strictly to R2, stores canonical download URL, and never writes to MongoDB FileStorage', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });
      const mongoWriteSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (doc) => ({
        ...doc,
        _id: '672f00000000000000000001',
        save: jest.fn().mockResolvedValue(true),
      }));

      const record = await uploadFileBuffer({
        buffer: Buffer.from('r2-bytes'),
        filename: 'lease.pdf',
        mimeType: 'application/pdf',
        category: 'leases',
        uploaderId: '672f00000000000000000099',
      });

      expect(mockR2Send).toHaveBeenCalledTimes(1);
      const putCmd = mockR2Send.mock.calls[0][0];
      expect(putCmd.input.Bucket).toBe('tms-staging-r2-private');
      expect(putCmd.input.ACL).toBeUndefined();
      expect(mongoWriteSpy).not.toHaveBeenCalled();
      expect(record.storageProvider).toBe('r2');
      expect(record.storageBucket).toBe('tms-staging-r2-private');
      expect(record.storageRegion).toBe('auto');
      expect(record.url).toBe('/api/files/download/672f00000000000000000001');
    });

    it('enforces same-provider deduplication (creates fresh R2 upload instead of reusing legacy MongoDB record)', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });

      const legacyMeta = {
        _id: '672f00000000000000000010',
        filename: 'same.jpg',
        key: 'properties/properties-legacy-1.jpg',
        url: '/api/files/download/672f00000000000000000010',
        category: 'properties',
        storageProvider: undefined,
      };
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(legacyMeta);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValueOnce({ filename: 'properties-legacy-1.jpg', data: Buffer.from('legacy') });
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (doc) => ({
        ...doc,
        _id: '672f00000000000000000011',
        save: jest.fn().mockResolvedValue(true),
      }));

      const uploaded = await uploadFileBuffer({
        buffer: Buffer.from('legacy'),
        filename: 'same.jpg',
        mimeType: 'image/jpeg',
        category: 'properties',
        uploaderId: '672f00000000000000000099',
      });

      expect(mockR2Send).toHaveBeenCalledTimes(1);
      expect(uploaded._id).toBe('672f00000000000000000011');
      expect(uploaded.storageProvider).toBe('r2');
      expect(uploaded._isDeduplicated).toBe(false);

      // Same-provider R2 match IS reused only after HeadObject verifies existence in the exact bucket
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce({
        ...uploaded,
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      });
      const reused = await uploadFileBuffer({
        buffer: Buffer.from('legacy'),
        filename: 'same.jpg',
        mimeType: 'image/jpeg',
        category: 'properties',
        uploaderId: '672f00000000000000000099',
      });
      expect(mockR2Send).toHaveBeenCalledTimes(2);
      expect(mockR2Send.mock.calls[1][0].constructor.name).toBe('HeadObjectCommand');
      expect(reused._isDeduplicated).toBe(true);
    });

    it('Phase 2: verifies R2/S3 objects via HeadObject before deduplicating and preserves existing objects on mismatch or failure', async () => {
      const uploaderId = '672f00000000000000000099';
      let idSeq = 1;
      const createSpy = jest.spyOn(FileMetadata, 'create').mockImplementation(async (doc) => ({
        ...doc,
        _id: `672f0000000000000000200${idSeq++}`,
        save: jest.fn().mockResolvedValue(true),
      }));
      const metaDeleteSpy = jest.spyOn(FileMetadata, 'deleteOne');

      // 1. Existing valid R2 object (exact bucket + HeadObject 200) -> reused
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValueOnce({});
      setR2ClientOverride({ send: mockR2Send });
      const findOneSpy = jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce({
        _id: '672f00000000000000002010',
        filename: 'r2-ok.jpg',
        key: 'properties/r2-ok.jpg',
        url: '/api/files/download/672f00000000000000002010',
        category: 'properties',
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      });
      const reusedR2 = await uploadFileBuffer({
        buffer: Buffer.from('same-bytes'),
        filename: 'r2-ok.jpg',
        mimeType: 'image/jpeg',
        category: 'properties',
        uploaderId,
      });
      expect(findOneSpy).toHaveBeenCalledWith(expect.objectContaining({ relatedEntity: null }));
      expect(reusedR2._isDeduplicated).toBe(true);
      expect(mockR2Send).toHaveBeenCalledTimes(1);
      expect(mockR2Send.mock.calls[0][0].constructor.name).toBe('HeadObjectCommand');
      expect(mockR2Send.mock.calls[0][0].input).toMatchObject({ Bucket: 'tms-staging-r2-private', Key: 'properties/r2-ok.jpg' });

      // 2. Missing R2 object (HeadObject 404) -> fresh upload, NO DeleteObject, NO metadata delete
      const r2NotFound = new Error('Not Found');
      r2NotFound.$metadata = { httpStatusCode: 404 };
      mockR2Send.mockRejectedValueOnce(r2NotFound).mockResolvedValueOnce({});
      findOneSpy.mockResolvedValueOnce({
        _id: '672f00000000000000002011',
        filename: 'r2-missing.jpg',
        key: 'properties/r2-missing.jpg',
        url: '/api/files/download/672f00000000000000002011',
        category: 'properties',
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      });
      const freshAfterMissingR2 = await uploadFileBuffer({
        buffer: Buffer.from('same-bytes'),
        filename: 'r2-missing.jpg',
        mimeType: 'image/jpeg',
        category: 'properties',
        uploaderId,
      });
      expect(freshAfterMissingR2._isDeduplicated).toBe(false);
      expect(freshAfterMissingR2.key).not.toBe('properties/r2-missing.jpg');
      expect(mockR2Send.mock.calls[1][0].constructor.name).toBe('HeadObjectCommand');
      expect(mockR2Send.mock.calls[2][0].constructor.name).toBe('PutObjectCommand');
      expect(mockR2Send.mock.calls.some(([c]) => c.constructor.name === 'DeleteObjectCommand')).toBe(false);
      expect(metaDeleteSpy).not.toHaveBeenCalled();

      // 3. Transient HeadObject error -> warning logged, skips dedup, fresh upload succeeds (existing untouched)
      mockR2Send.mockRejectedValueOnce(new Error('Transient R2 500')).mockResolvedValueOnce({});
      findOneSpy.mockResolvedValueOnce({
        _id: '672f00000000000000002012',
        filename: 'r2-err.jpg',
        key: 'properties/r2-err.jpg',
        category: 'properties',
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      });
      const freshAfterErr = await uploadFileBuffer({
        buffer: Buffer.from('same-bytes'),
        filename: 'r2-err.jpg',
        mimeType: 'image/jpeg',
        category: 'properties',
        uploaderId,
      });
      expect(freshAfterErr._isDeduplicated).toBe(false);
      expect(mockR2Send.mock.calls.some(([c]) => c.constructor.name === 'DeleteObjectCommand')).toBe(false);

      // 4. Different R2 bucket -> NO HeadObject called, fresh upload to active bucket
      const r2CallCountBeforeBucketMismatch = mockR2Send.mock.calls.length;
      mockR2Send.mockResolvedValueOnce({});
      findOneSpy.mockResolvedValueOnce({
        _id: '672f00000000000000002013',
        filename: 'r2-other-bucket.jpg',
        key: 'properties/r2-other-bucket.jpg',
        category: 'properties',
        storageProvider: 'r2',
        storageBucket: 'bucket-A-old',
      });
      const freshAfterBucketMismatch = await uploadFileBuffer({
        buffer: Buffer.from('same-bytes'),
        filename: 'r2-other-bucket.jpg',
        mimeType: 'image/jpeg',
        category: 'properties',
        uploaderId,
      });
      expect(freshAfterBucketMismatch._isDeduplicated).toBe(false);
      expect(mockR2Send.mock.calls.length).toBe(r2CallCountBeforeBucketMismatch + 1);
      expect(mockR2Send.mock.calls[r2CallCountBeforeBucketMismatch][0].constructor.name).toBe('PutObjectCommand');

      // 5. Missing R2 bucket -> NO HeadObject called, fresh upload
      const r2CallCountBeforeMissingBucket = mockR2Send.mock.calls.length;
      mockR2Send.mockResolvedValueOnce({});
      findOneSpy.mockResolvedValueOnce({
        _id: '672f00000000000000002014',
        filename: 'r2-nobucket.jpg',
        key: 'properties/r2-nobucket.jpg',
        category: 'properties',
        storageProvider: 'r2',
        storageBucket: null,
      });
      const freshNoBucket = await uploadFileBuffer({
        buffer: Buffer.from('same-bytes'),
        filename: 'r2-nobucket.jpg',
        mimeType: 'image/jpeg',
        category: 'properties',
        uploaderId,
      });
      expect(freshNoBucket._isDeduplicated).toBe(false);
      expect(mockR2Send.mock.calls.length).toBe(r2CallCountBeforeMissingBucket + 1);
      expect(mockR2Send.mock.calls[r2CallCountBeforeMissingBucket][0].constructor.name).toBe('PutObjectCommand');

      // 6. Different provider (existing S3 while activeTarget is R2) -> NO S3 HeadObject called, fresh R2 upload
      const mockS3Send = jest.fn();
      setS3ClientOverride({ send: mockS3Send });
      mockR2Send.mockResolvedValueOnce({});
      findOneSpy.mockResolvedValueOnce({
        _id: '672f00000000000000002015',
        filename: 's3-existing.jpg',
        key: 'properties/s3-existing.jpg',
        category: 'properties',
        storageProvider: 's3',
        storageBucket: 'legacy-s3-bucket',
      });
      const freshCrossProvider = await uploadFileBuffer({
        buffer: Buffer.from('same-bytes'),
        filename: 's3-existing.jpg',
        mimeType: 'image/jpeg',
        category: 'properties',
        uploaderId,
      });
      expect(freshCrossProvider._isDeduplicated).toBe(false);
      expect(freshCrossProvider.storageProvider).toBe('r2');
      expect(mockS3Send).not.toHaveBeenCalled();

      // 7. Active S3 target: existing valid S3 reused via S3 HeadObject; missing S3 -> fresh S3 upload (no DeleteObject)
      process.env.STORAGE_PROVIDER = 's3';
      process.env.AWS_S3_BUCKET_NAME = 'active-s3-bucket';
      process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLE';
      process.env.AWS_SECRET_ACCESS_KEY = 'secret_example';
      const r2CallsBeforeS3Mode = mockR2Send.mock.calls.length;

      mockS3Send.mockResolvedValueOnce({}); // HeadObject succeeds
      findOneSpy.mockResolvedValueOnce({
        _id: '672f00000000000000002016',
        filename: 's3-ok.jpg',
        key: 'properties/s3-ok.jpg',
        category: 'properties',
        storageProvider: 's3',
        storageBucket: 'active-s3-bucket',
      });
      const reusedS3 = await uploadFileBuffer({
        buffer: Buffer.from('same-bytes'),
        filename: 's3-ok.jpg',
        mimeType: 'image/jpeg',
        category: 'properties',
        uploaderId,
      });
      expect(reusedS3._isDeduplicated).toBe(true);
      expect(mockS3Send.mock.calls[0][0].constructor.name).toBe('HeadObjectCommand');
      expect(mockR2Send.mock.calls.length).toBe(r2CallsBeforeS3Mode);

      const s3NotFound = new Error('NoSuchKey');
      s3NotFound.name = 'NoSuchKey';
      mockS3Send.mockRejectedValueOnce(s3NotFound).mockResolvedValueOnce({});
      findOneSpy.mockResolvedValueOnce({
        _id: '672f00000000000000002017',
        filename: 's3-missing.jpg',
        key: 'properties/s3-missing.jpg',
        category: 'properties',
        storageProvider: 's3',
        storageBucket: 'active-s3-bucket',
      });
      const freshMissingS3 = await uploadFileBuffer({
        buffer: Buffer.from('same-bytes'),
        filename: 's3-missing.jpg',
        mimeType: 'image/jpeg',
        category: 'properties',
        uploaderId,
      });
      expect(freshMissingS3._isDeduplicated).toBe(false);
      expect(mockS3Send.mock.calls[1][0].constructor.name).toBe('HeadObjectCommand');
      expect(mockS3Send.mock.calls[2][0].constructor.name).toBe('PutObjectCommand');
      expect(mockS3Send.mock.calls.some(([c]) => c.constructor.name === 'DeleteObjectCommand')).toBe(false);
      expect(metaDeleteSpy).not.toHaveBeenCalled();
      expect(createSpy).toHaveBeenCalledTimes(6);
    });

    it('fails with 503 when R2 is unavailable (no MongoDB/local fallback) and rolls back R2 object when FileMetadata.create fails', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockRejectedValueOnce(new Error('R2 outage'));
      setR2ClientOverride({ send: mockR2Send });
      const mongoSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);

      await expect(
        uploadFileBuffer({
          buffer: Buffer.from('x'),
          filename: 'fail.jpg',
          mimeType: 'image/jpeg',
          category: 'properties',
        })
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(mongoSpy).not.toHaveBeenCalled();

      // Metadata failure after PutObject triggers R2 rollback DeleteObject
      mockR2Send.mockResolvedValueOnce({}); // PutObject succeeds
      mockR2Send.mockResolvedValueOnce({}); // DeleteObject rollback succeeds
      jest.spyOn(FileMetadata, 'create').mockRejectedValueOnce(new Error('DB write failed'));
      const metaDeleteSpy = jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 0 });

      await expect(
        uploadFileBuffer({
          buffer: Buffer.from('rollback-me'),
          filename: 'rb.jpg',
          mimeType: 'image/jpeg',
          category: 'properties',
        })
      ).rejects.toMatchObject({ statusCode: 500 });

      expect(mockR2Send).toHaveBeenCalledTimes(3);
      expect(mockR2Send.mock.calls[2][0].constructor.name).toBe('DeleteObjectCommand');
      expect(metaDeleteSpy).toHaveBeenCalledTimes(1);
    });

    it('handles concurrent R2 uploads with unique UUID keys and explicit storageProvider', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });
      let seq = 1;
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (doc) => ({
        ...doc,
        _id: `672f0000000000000000010${seq++}`,
        save: jest.fn().mockResolvedValue(true),
      }));

      const results = await Promise.all([
        uploadFileBuffer({ buffer: Buffer.from('a'), filename: 'pic.jpg', mimeType: 'image/jpeg', category: 'properties' }),
        uploadFileBuffer({ buffer: Buffer.from('b'), filename: 'pic.jpg', mimeType: 'image/jpeg', category: 'properties' }),
        uploadFileBuffer({ buffer: Buffer.from('c'), filename: 'pic.jpg', mimeType: 'image/jpeg', category: 'properties' }),
      ]);

      const keys = new Set(results.map((r) => r.key));
      expect(keys.size).toBe(3);
      expect(results.every((r) => r.storageProvider === 'r2')).toBe(true);
    });
  });

  describe('3. Legacy Reads, Direct S3 Protection, Auth & Expiry', () => {
    it('serves legacy MongoDB files even when R2 is active and completely unavailable (never redirects to R2)', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockRejectedValue(new Error('R2 down'));
      setR2ClientOverride({ send: mockR2Send });

      const legacyBytes = Buffer.from('legacy-property-image');
      const legacyId = '672f00000000000000000201';
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue({
        _id: legacyId,
        filename: 'old.webp',
        key: 'properties/properties-old-1.webp',
        url: `/api/files/download/${legacyId}`,
        mimeType: 'image/webp',
        category: 'properties',
        storageProvider: undefined,
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      });
      jest.spyOn(FileStorage, 'findOne').mockResolvedValue({ filename: 'properties-old-1.webp', mimeType: 'image/webp', data: legacyBytes });

      const res = await invokeExpressHandler(downloadFile, { params: { fileId: legacyId }, headers: {}, query: {} }, makeMockRes());
      expect(res.statusCode).toBe(200);
      expect(res.body.equals(legacyBytes)).toBe(true);
      expect(mockR2Send).not.toHaveBeenCalled();
    });

    it('probes S3 via HeadObject before redirecting ambiguous legacy records (404 when absent, 302 when present)', async () => {
      Object.assign(process.env, r2StagingEnv, {
        AWS_S3_BUCKET_NAME: 'legacy-prod-s3',
        AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
        AWS_SECRET_ACCESS_KEY: 'secret_example',
      });
      const mockR2Send = jest.fn();
      const mockS3Send = jest.fn();
      setR2ClientOverride({ send: mockR2Send });
      setS3ClientOverride({ send: mockS3Send, config: { region: async () => 'us-east-1', credentials: async () => ({ accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret_example' }) } });

      const legacyId = '672f00000000000000000202';
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue({
        _id: legacyId,
        filename: 'maybe-s3.webp',
        key: 'properties/properties-maybe-s3.webp',
        url: `/api/files/download/${legacyId}`,
        mimeType: 'image/webp',
        category: 'properties',
        storageProvider: undefined,
        storageBucket: 'legacy-prod-s3',
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      });
      jest.spyOn(FileStorage, 'findOne').mockResolvedValue(null);

      // HeadObject returns 404 -> must return 404 (no blind redirect!)
      const notFoundErr = new Error('Not Found');
      notFoundErr.$metadata = { httpStatusCode: 404 };
      mockS3Send.mockRejectedValueOnce(notFoundErr);

      await expect(
        invokeExpressHandler(downloadFile, { params: { fileId: legacyId }, headers: {}, query: {} }, makeMockRes())
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(mockR2Send).not.toHaveBeenCalled();
      expect(mockS3Send).toHaveBeenCalledTimes(1);
      expect(mockS3Send.mock.calls[0][0].constructor.name).toBe('HeadObjectCommand');
    });

    it('blocks cross-tenant access to private R2 files and rejects expired local signed URLs', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn();
      setR2ClientOverride({ send: mockR2Send });

      const ownerId = new mongoose.Types.ObjectId();
      const rivalTenantUserId = new mongoose.Types.ObjectId();
      const fileId = '672f00000000000000000301';
      const privateR2Record = {
        _id: fileId,
        filename: 'secret-kyc.pdf',
        key: 'kyc/kyc-secret-1.pdf',
        url: `/api/files/download/${fileId}`,
        mimeType: 'application/pdf',
        category: 'kyc',
        uploader: ownerId,
        relatedEntity: ownerId,
        relatedModel: 'User',
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      };

      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(privateR2Record);
      jest.spyOn(User, 'findById').mockImplementation(() => makeSelectChain({ _id: rivalTenantUserId, email: 'rival@example.com', role: 'tenant', isActive: true }));
      jest.spyOn(Tenant, 'find').mockResolvedValue([]);

      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId }, user: { userId: rivalTenantUserId.toString(), role: 'tenant' }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      await expect(
        invokeExpressHandler(
          getSignedUrlForFile,
          { params: { fileId }, user: { userId: rivalTenantUserId.toString(), role: 'tenant' }, headers: {}, query: {}, protocol: 'https', get: () => 'staging.example' },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      expect(mockR2Send).not.toHaveBeenCalled();

      // Expired / invalid query token rejected with 401
      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId }, headers: {}, query: { token: 'invalid.expired.token' } },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 401 });

      // Valid local token helper still works when bound to matching fileId
      const validToken = generateLocalOneTimeToken(fileId, ownerId.toString());
      expect(typeof validToken).toBe('string');
    });

    it('protects legacy direct S3 URLs on private files and populates kycFileIds on new KYC uploads', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });

      const userId = new mongoose.Types.ObjectId();
      const userDoc = {
        _id: userId,
        email: 'kyc@example.com',
        kycDocuments: [],
        kycFileIds: [],
        kycStatus: 'none',
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'findById').mockResolvedValue(userDoc);
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (doc) => ({
        ...doc,
        _id: '672f00000000000000000401',
        save: jest.fn().mockResolvedValue(true),
      }));

      const res = makeMockRes();
      await invokeExpressHandler(
        uploadKycDocuments,
        {
          user: { userId: userId.toString(), role: 'tenant' },
          files: [{ originalname: 'id.pdf', mimetype: 'application/pdf', buffer: Buffer.from('kyc-pdf') }],
          headers: { 'x-forwarded-proto': 'https' },
          protocol: 'https',
          get: () => 'api.staging.example',
        },
        res
      );

      expect(res.statusCode).toBe(200);
      expect(userDoc.kycFileIds).toEqual(['672f00000000000000000401']);
      expect(res.body.data.kycDocuments[0]).toContain('/api/files/download/672f00000000000000000401');

      // Direct S3 URL record still requires auth before redirecting/signing
      const rivalId = new mongoose.Types.ObjectId();
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue({
        _id: '672f00000000000000000402',
        filename: 'legacy-s3.pdf',
        key: 'kyc/legacy-s3.pdf',
        url: 'https://legacy-bucket.s3.ap-south-1.amazonaws.com/kyc/legacy-s3.pdf',
        mimeType: 'application/pdf',
        category: 'kyc',
        uploader: userId,
        relatedEntity: userId,
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      });
      jest.spyOn(User, 'findById').mockImplementation(() => makeSelectChain({ _id: rivalId, email: 'rival2@example.com', role: 'tenant', isActive: true }));
      jest.spyOn(Tenant, 'find').mockResolvedValue([]);

      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: '672f00000000000000000402' }, user: { userId: rivalId.toString(), role: 'tenant' }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('Phase 3: merges legacy KYC URLs and kycFileIds without duplicates, preserves privacy, enforces legacy KYC ownership, and updates lease checklist', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });

      const userId = new mongoose.Types.ObjectId();
      const rivalId = new mongoose.Types.ObjectId();
      const legacyDocUrl = 'https://legacy-bucket.s3.ap-south-1.amazonaws.com/kyc/legacy-pan.pdf';
      const existingFileId = new mongoose.Types.ObjectId('672f00000000000000003001');
      const newUploadedFileId = '672f00000000000000003002';
      const reqMeta = { headers: { 'x-forwarded-proto': 'https' }, protocol: 'https', get: () => 'api.staging.example' };

      // 1. User with ONLY legacy kycDocuments
      const legacyOnlyUser = {
        _id: userId,
        email: 'legacy@example.com',
        role: 'tenant',
        kycDocuments: [legacyDocUrl],
        kycFileIds: [],
        toObject() { return { ...this }; },
      };
      jest.spyOn(User, 'findById').mockImplementationOnce(() => makeSelectChain(legacyOnlyUser));
      const legacyRes = makeMockRes();
      await invokeExpressHandler(getCurrentUser, { ...reqMeta, user: { userId: userId.toString(), role: 'tenant' } }, legacyRes);
      expect(legacyRes.body.data.kycDocuments).toEqual([legacyDocUrl]);

      // 2. User with ONLY new kycFileIds (getCurrentUser + getLeaseChecklist)
      const idsOnlyUser = {
        _id: userId,
        email: 'idsonly@example.com',
        firstName: 'Ada',
        lastName: 'Lovelace',
        phone: '9999999999',
        role: 'tenant',
        kycDocuments: [],
        kycFileIds: [existingFileId],
        toObject() { return { ...this }; },
      };
      jest.spyOn(User, 'findById').mockImplementationOnce(() => makeSelectChain(idsOnlyUser));
      const idsOnlyRes = makeMockRes();
      await invokeExpressHandler(getCurrentUser, { ...reqMeta, user: { userId: userId.toString(), role: 'tenant' } }, idsOnlyRes);
      expect(idsOnlyRes.body.data.kycDocuments).toEqual([`https://api.staging.example/api/files/download/${existingFileId}`]);

      const leaseId = new mongoose.Types.ObjectId();
      const tenantId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();
      jest.spyOn(Lease, 'findById').mockImplementationOnce(() => makeSelectChain({ _id: leaseId, tenant: tenantId, property: { _id: propId, rentAmount: 10000 }, status: 'pending', startDate: new Date() }));
      jest.spyOn(User, 'findById').mockImplementationOnce(() => makeSelectChain(idsOnlyUser));
      jest.spyOn(Tenant, 'find').mockResolvedValueOnce([{ _id: tenantId, email: 'idsonly@example.com' }]);
      jest.spyOn(Booking, 'findOne').mockImplementationOnce(() => ({ sort: jest.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId(), paymentStatus: 'paid', depositAmount: 20000 }) }));
      const checklistRes = makeMockRes();
      await invokeExpressHandler(getLeaseChecklist, { params: { id: leaseId.toString() }, user: { userId: userId.toString(), role: 'tenant' } }, checklistRes);
      expect(checklistRes.body.data.items.kycComplete).toBe(true);
      expect(checklistRes.body.data.meta.kycDocCount).toBe(1);

      // 3. Both legacy URL + absolute duplicate of kycFileId -> merged in legacy order, zero duplicates
      const mixedUser = {
        _id: userId,
        email: 'mixed@example.com',
        role: 'tenant',
        kycDocuments: [legacyDocUrl, `https://api.staging.example/api/files/download/${existingFileId}`],
        kycFileIds: [existingFileId],
        toObject() { return { ...this }; },
      };
      jest.spyOn(User, 'findById').mockImplementationOnce(() => makeSelectChain(mixedUser));
      const mixedRes = makeMockRes();
      await invokeExpressHandler(getUserById, { ...reqMeta, params: { id: userId.toString() }, user: { userId: userId.toString(), role: 'tenant' } }, mixedRes);
      expect(mixedRes.body.data.kycDocuments).toEqual([
        legacyDocUrl,
        `https://api.staging.example/api/files/download/${existingFileId}`,
      ]);

      // 4. Uploading another KYC document preserves older legacy docs + kycFileIds without duplicates
      const uploadUserDoc = {
        _id: userId,
        email: 'mixed@example.com',
        kycDocuments: [legacyDocUrl, `/api/files/download/${existingFileId}`],
        kycFileIds: [existingFileId],
        kycStatus: 'none',
        save: jest.fn().mockResolvedValue(true),
        toObject() { return { ...this }; },
      };
      jest.spyOn(User, 'findById').mockResolvedValueOnce(uploadUserDoc);
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(null);
      jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => ({
        ...doc,
        _id: newUploadedFileId,
        save: jest.fn().mockResolvedValue(true),
      }));
      const uploadRes = makeMockRes();
      await invokeExpressHandler(
        uploadKycDocuments,
        {
          ...reqMeta,
          user: { userId: userId.toString(), role: 'tenant' },
          files: [{ originalname: 'aadhaar.pdf', mimetype: 'application/pdf', buffer: Buffer.from('aadhaar-bytes') }],
        },
        uploadRes
      );
      expect(uploadRes.statusCode).toBe(200);
      expect(uploadUserDoc.kycDocuments).toEqual([
        legacyDocUrl,
        `/api/files/download/${existingFileId}`,
        `/api/files/download/${newUploadedFileId}`,
      ]);
      expect(uploadUserDoc.kycFileIds.map(String)).toEqual([String(existingFileId), newUploadedFileId]);
      expect(uploadRes.body.data.kycDocuments).toEqual([
        legacyDocUrl,
        `https://api.staging.example/api/files/download/${existingFileId}`,
        `https://api.staging.example/api/files/download/${newUploadedFileId}`,
      ]);

      // 5. Privacy preserved: unauthorized manager/third-party DTO omits kycDocuments (stays undefined)
      const privateTargetUser = {
        _id: userId,
        email: 'target@example.com',
        role: 'tenant',
        properties: [propId],
        kycDocuments: [legacyDocUrl],
        kycFileIds: [existingFileId],
        toObject() { return { ...this }; },
      };
      jest.spyOn(User, 'findById').mockImplementationOnce(() => makeSelectChain(privateTargetUser));
      jest.spyOn(Property, 'find').mockImplementationOnce(() => makeSelectChain([{ _id: propId }]));
      jest.spyOn(Tenant, 'findOne').mockImplementationOnce(() => makeSelectChain({ _id: tenantId }));
      const managerViewRes = makeMockRes();
      await invokeExpressHandler(
        getUserById,
        { ...reqMeta, params: { id: userId.toString() }, user: { userId: new mongoose.Types.ObjectId().toString(), role: 'manager' } },
        managerViewRes
      );
      expect(managerViewRes.body.data.kycDocuments).toBeUndefined();

      // 6. Legacy KYC download authorization: owner allowed via kycDocuments/kycFileIds without relatedEntity; rival denied; empty string never matches
      const legacyKycRecord = {
        _id: existingFileId,
        category: 'kyc',
        url: legacyDocUrl,
        uploader: null,
        relatedEntity: null,
      };
      jest.spyOn(User, 'findById').mockImplementationOnce(() => makeSelectChain({ _id: userId, email: 'mixed@example.com', role: 'tenant', kycDocuments: [legacyDocUrl], kycFileIds: [] }));
      jest.spyOn(Tenant, 'find').mockResolvedValueOnce([]);
      await expect(verifyFileAccessPermission({ userId: userId.toString(), role: 'tenant' }, legacyKycRecord)).resolves.toBe(true);

      jest.spyOn(User, 'findById').mockImplementationOnce(() => makeSelectChain({ _id: rivalId, email: 'rival@example.com', role: 'tenant', kycDocuments: [''], kycFileIds: [] }));
      jest.spyOn(Tenant, 'find').mockResolvedValueOnce([]);
      await expect(verifyFileAccessPermission({ userId: rivalId.toString(), role: 'tenant' }, legacyKycRecord)).resolves.toBe(false);

      jest.spyOn(User, 'findById').mockImplementationOnce(() => makeSelectChain({ _id: rivalId, email: 'rival@example.com', role: 'tenant', kycDocuments: [''], kycFileIds: [] }));
      jest.spyOn(Tenant, 'find').mockResolvedValueOnce([]);
      await expect(verifyFileAccessPermission({ userId: rivalId.toString(), role: 'tenant' }, { _id: null, category: 'kyc', url: '', uploader: null, relatedEntity: null })).resolves.toBe(false);
    });

    it('rejects unresolved metadata URLs, metadata-less private prefixes, and traversal filenames', async () => {
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue({
        _id: '672f00000000000000000501',
        filename: 'mystery.pdf',
        key: 'kyc/mystery.pdf',
        url: 'https://random-untrusted-host.example/mystery.pdf',
        category: 'properties',
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      });

      await expect(
        invokeExpressHandler(downloadFile, { params: { fileId: '672f00000000000000000501' }, headers: {}, query: {} }, makeMockRes())
      ).rejects.toMatchObject({ statusCode: 404 });

      await expect(
        invokeExpressHandler(accessFileByFilename, { params: { filename: '../secret.pdf' }, headers: {}, query: {} }, makeMockRes())
      ).rejects.toMatchObject({ statusCode: 400 });

      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      await expect(
        invokeExpressHandler(accessFileByFilename, { params: { filename: 'kyc_orphan.pdf' }, headers: {}, query: {} }, makeMockRes())
      ).rejects.toMatchObject({ statusCode: 403 });

      // Legacy alias rejects unknown-provider public record without redirecting to R2
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue({
        _id: '672f00000000000000000502',
        filename: 'alias.webp',
        key: 'properties/alias.webp',
        url: 'https://random-untrusted-host.example/alias.webp',
        category: 'properties',
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      });
      await expect(
        invokeExpressHandler(resolveLegacyUploadAlias, { params: { category: 'properties', filename: 'alias.webp' }, headers: {}, query: {} }, makeMockRes())
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe('4. Deletion Routing, Failure Preservation & Authorization', () => {
    it('routes deletes to exact owning provider and preserves FileMetadata on cloud delete failure', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValueOnce({});
      setR2ClientOverride({ send: mockR2Send });
      const mongoDelSpy = jest.spyOn(FileStorage, 'deleteOne').mockResolvedValue({ deletedCount: 1 });
      const metaDelSpy = jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });

      // Successful R2 delete skips FileStorage.deleteOne
      await deleteFileFromStorage('properties/p1.webp', 'p1.webp', {
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      });
      expect(mockR2Send).toHaveBeenCalledTimes(1);
      expect(mongoDelSpy).not.toHaveBeenCalled();
      expect(metaDelSpy).toHaveBeenCalledTimes(1);

      // Failed R2 delete preserves FileMetadata (forceMetadataCleanup defaults to false)
      mockR2Send.mockRejectedValueOnce(new Error('R2 delete failure'));
      await expect(
        deleteFileFromStorage('properties/p2.webp', 'p2.webp', {
          storageProvider: 'r2',
          storageBucket: 'tms-staging-r2-private',
        })
      ).rejects.toMatchObject({ statusCode: 502 });
      expect(metaDelSpy).toHaveBeenCalledTimes(1); // NOT called a second time!

      // Legacy MongoDB delete never touches R2
      await deleteFileFromStorage('properties/old.webp', 'old.webp', { storageProvider: 'mongodb' });
      expect(mongoDelSpy).toHaveBeenCalledWith({ filename: 'old.webp' });
      expect(mockR2Send).toHaveBeenCalledTimes(2);
    });

    it('blocks unauthorized R2 deletion on maintenance photos/attachments without invoking R2 DeleteObject', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn();
      setR2ClientOverride({ send: mockR2Send });

      const ticket = {
        _id: '672f00000000000000000601',
        requestedBy: '672f00000000000000000611',
        assignedTo: '672f00000000000000000612',
        property: '672f00000000000000000613',
        beforePhotos: [{ fileId: '672f00000000000000000614', url: '/api/files/download/672f00000000000000000614' }],
        save: jest.fn(),
      };
      jest.spyOn(Maintenance, 'findById').mockResolvedValue(ticket);
      jest.spyOn(Property, 'findById').mockResolvedValue({ _id: '672f00000000000000000613', manager: '672f00000000000000000699', owner: '672f00000000000000000699' });
      jest.spyOn(User, 'findById').mockImplementation(() => makeSelectChain({ _id: '672f00000000000000000777', email: 'rival@example.com' }));
      jest.spyOn(Tenant, 'find').mockResolvedValue([]);

      await expect(
        invokeExpressHandler(
          deletePhasePhoto,
          {
            params: { id: ticket._id, phase: 'before' },
            body: { photoUrl: '/api/files/download/672f00000000000000000614' },
            user: { userId: '672f00000000000000000777', role: 'tenant' },
          },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      expect(mockR2Send).not.toHaveBeenCalled();
      expect(ticket.save).not.toHaveBeenCalled();

      // Verify all 6 Mongoose delete hooks exist cleanly (including Maintenance added in Phase 4)
      for (const Model of [Lease, Message, Payment, Property, User, Maintenance]) {
        expect(Model.schema.s.hooks._posts.get('deleteOne')?.length).toBeGreaterThan(0);
      }
    });

    it('Phase 4: enforces exact photo deletion, blocks partial suffixes, rolls back failed ticket saves, and fails closed on missing metadata', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });

      const requesterId = '672f00000000000000004001';
      const photoId1 = new mongoose.Types.ObjectId('672f00000000000000004011');
      const photoId2 = new mongoose.Types.ObjectId('672f00000000000000004012');
      const photoUrl1 = `/api/files/download/${photoId1}`;
      const photoUrl2 = `/api/files/download/${photoId2}`;
      const ticket = {
        _id: '672f00000000000000004099',
        requestedBy: requesterId,
        property: '672f00000000000000004098',
        beforePhotos: [
          { fileId: photoId1, url: photoUrl1, filename: 'one.jpg' },
          { fileId: photoId2, url: photoUrl2, filename: 'two.jpg' },
        ],
        duringPhotos: [],
        afterPhotos: [],
        voiceNotes: [],
        attachments: [],
        images: [photoUrl1, photoUrl2],
        fieldChecklist: {},
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(Maintenance, 'findById').mockResolvedValue(ticket);

      // 1. Partial suffix URL must NOT match or delete any photo
      await expect(
        invokeExpressHandler(
          deletePhasePhoto,
          { params: { id: ticket._id, phase: 'before' }, body: { photoUrl: '/' }, user: { userId: requesterId, role: 'tenant' } },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 404 });
      await expect(
        invokeExpressHandler(
          deletePhasePhoto,
          { params: { id: ticket._id, phase: 'before' }, body: { photoUrl: String(photoId1) }, user: { userId: requesterId, role: 'tenant' } },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(mockR2Send).not.toHaveBeenCalled();
      expect(ticket.beforePhotos).toHaveLength(2);

      // 2. Missing FileMetadata fails closed (409) preserving ticket reference
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(null);
      await expect(
        invokeExpressHandler(
          deletePhasePhoto,
          { params: { id: ticket._id, phase: 'before' }, body: { fileId: String(photoId1) }, user: { userId: requesterId, role: 'tenant' } },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(ticket.beforePhotos).toHaveLength(2);
      expect(mockR2Send).not.toHaveBeenCalled();

      // 3. Exact fileId deletion removes only photo 1; sibling photo 2 untouched
      const meta1 = {
        _id: photoId1,
        key: 'maintenance/maintenance-p1.jpg',
        filename: 'one.jpg',
        url: photoUrl1,
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(meta1);
      const metaDelSpy = jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });

      // First simulate R2 delete failure -> 502, metadata and ticket array preserved
      mockR2Send.mockRejectedValueOnce(new Error('R2 delete down'));
      await expect(
        invokeExpressHandler(
          deletePhasePhoto,
          { params: { id: ticket._id, phase: 'before' }, body: { fileId: String(photoId1) }, user: { userId: requesterId, role: 'tenant' } },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 502 });
      expect(ticket.beforePhotos).toHaveLength(2);
      expect(metaDelSpy).not.toHaveBeenCalled();

      // Now R2 delete succeeds -> only photo 1 removed
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(meta1);
      mockR2Send.mockResolvedValueOnce({});
      await invokeExpressHandler(
        deletePhasePhoto,
        { params: { id: ticket._id, phase: 'before' }, body: { fileId: String(photoId1) }, user: { userId: requesterId, role: 'tenant' } },
        makeMockRes()
      );
      expect(ticket.beforePhotos).toHaveLength(1);
      expect(ticket.beforePhotos[0].fileId).toBe(photoId2);
      expect(ticket.images).toEqual([photoUrl2]);

      // 4. Schema fields exist on Maintenance attachmentSchema and voiceNotes
      expect(Maintenance.schema.path('attachments').schema.path('fileId')).toBeDefined();
      expect(Maintenance.schema.path('attachments').schema.path('storageProvider')).toBeDefined();
      expect(Maintenance.schema.path('attachments').schema.path('storageBucket')).toBeDefined();
      expect(Maintenance.schema.path('attachments').schema.path('storageKey')).toBeDefined();
      expect(Maintenance.schema.path('voiceNotes').schema.path('fileId')).toBeDefined();
      expect(Maintenance.schema.path('voiceNotes').schema.path('storageProvider')).toBeDefined();

      // 5. Failed ticket.save() in uploadPhasePhotos rolls back ONLY newly created objects (never deduplicated)
      const dedupedId = new mongoose.Types.ObjectId('672f00000000000000004021');
      const newUploadId = '672f00000000000000004022';
      mockR2Send.mockReset();
      mockR2Send.mockResolvedValue({});
      jest.spyOn(FileMetadata, 'findOne')
        .mockResolvedValueOnce({
          _id: dedupedId,
          key: 'maintenance/existing-dedup.jpg',
          filename: 'existing-dedup.jpg',
          url: `/api/files/download/${dedupedId}`,
          category: 'maintenance',
          storageProvider: 'r2',
          storageBucket: 'tms-staging-r2-private',
        })
        .mockResolvedValueOnce(null);
      jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => ({
        ...doc,
        _id: newUploadId,
        save: jest.fn().mockResolvedValue(true),
      }));
      ticket.save.mockRejectedValueOnce(new Error('Ticket DB save failed'));

      await expect(
        invokeExpressHandler(
          uploadPhasePhotos,
          {
            params: { id: ticket._id, phase: 'before' },
            user: { userId: requesterId, role: 'tenant' },
            files: [
              { originalname: 'dup.jpg', mimetype: 'image/jpeg', size: 100, buffer: Buffer.from('dup-bytes') },
              { originalname: 'fresh.jpg', mimetype: 'image/jpeg', size: 120, buffer: Buffer.from('fresh-bytes') },
            ],
          },
          makeMockRes()
        )
      ).rejects.toThrow('Ticket DB save failed');

      const deletedKeys = mockR2Send.mock.calls
        .filter(([cmd]) => cmd.constructor.name === 'DeleteObjectCommand')
        .map(([cmd]) => cmd.input.Key);
      expect(deletedKeys).toHaveLength(1);
      expect(deletedKeys[0]).not.toBe('maintenance/existing-dedup.jpg');

      // 6. Failed ticket.save() in uploadVoiceNote rolls back newly created voice note
      mockR2Send.mockReset();
      mockR2Send.mockResolvedValue({});
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(null);
      jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => ({
        ...doc,
        _id: '672f00000000000000004033',
        save: jest.fn().mockResolvedValue(true),
      }));
      ticket.save.mockRejectedValueOnce(new Error('Voice note save failed'));

      await expect(
        invokeExpressHandler(
          uploadVoiceNote,
          {
            params: { id: ticket._id },
            body: { durationSeconds: 4, transcript: 'test' },
            user: { userId: requesterId, role: 'tenant' },
            file: { originalname: 'vn.webm', mimetype: 'audio/webm', size: 200, buffer: Buffer.from('audio-rb') },
          },
          makeMockRes()
        )
      ).rejects.toThrow('Voice note save failed');
      expect(mockR2Send.mock.calls.some(([c]) => c.constructor.name === 'DeleteObjectCommand')).toBe(true);
    });
  });

  describe('5. Restart Persistence (Maintenance & Exports) & Invoice Reconciliation', () => {
    it('keeps maintenance photos, voice notes, attachments, and report exports accessible via R2 after simulated restart', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });

      const storedRecords = new Map();
      let idSeq = 1;
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (doc) => {
        const rec = {
          ...doc,
          _id: `672f0000000000000000080${idSeq++}`,
          downloadCount: 0,
          save: jest.fn(async function saveFn() {
            storedRecords.set(this._id, this);
            return this;
          }),
        };
        storedRecords.set(rec._id, rec);
        return rec;
      });
      jest.spyOn(FileMetadata, 'findById').mockImplementation(async (id) => storedRecords.get(String(id)) || null);

      const ticket = {
        _id: '672f00000000000000000811',
        requestedBy: '672f00000000000000000812',
        property: '672f00000000000000000813',
        beforePhotos: [],
        duringPhotos: [],
        afterPhotos: [],
        voiceNotes: [],
        attachments: [],
        images: [],
        fieldChecklist: {},
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(Maintenance, 'findById').mockResolvedValue(ticket);
      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticket);
      jest.spyOn(maintenanceRepository, 'appendAttachment').mockImplementation(async (_id, att) => {
        ticket.attachments.push(att);
        return ticket;
      });
      jest.spyOn(eventBus, 'publish').mockResolvedValue(true);
      jest.spyOn(ReportAudit, 'create').mockResolvedValue({});

      // Phase photo + voice note + attachment + report export
      await invokeExpressHandler(
        uploadPhasePhotos,
        {
          params: { id: ticket._id, phase: 'before' },
          user: { userId: ticket.requestedBy, role: 'tenant' },
          files: [{ originalname: 'leak.jpg', mimetype: 'image/jpeg', size: 1200, buffer: Buffer.from('photo-bytes') }],
        },
        makeMockRes()
      );
      await invokeExpressHandler(
        uploadVoiceNote,
        {
          params: { id: ticket._id },
          body: { durationSeconds: 5, transcript: 'dripping pipe' },
          user: { userId: ticket.requestedBy, role: 'tenant' },
          file: { originalname: 'note.webm', mimetype: 'audio/webm', size: 1400, buffer: Buffer.from('audio-bytes') },
        },
        makeMockRes()
      );
      await maintenanceService.uploadAttachments(ticket._id, [
        { originalname: 'estimate.pdf', mimetype: 'application/pdf', size: 1600, buffer: Buffer.from('pdf-bytes') },
      ]);
      const dto = new ReportResponseBuilder('revenue').setSummary({ title: 'Rev', description: 'Desc' }).build();
      dto.summary = 'Desc';
      const exportResult = await exportManager.export('pdf', dto, { userId: ticket.requestedBy, reportType: 'revenue' });

      expect(mockR2Send).toHaveBeenCalledTimes(4);
      expect(ticket.beforePhotos[0].url).toMatch(/^\/api\/files\/download\//);
      expect(ticket.voiceNotes[0].url).toMatch(/^\/api\/files\/download\//);
      expect(ticket.attachments[0].url).toMatch(/^\/api\/files\/download\//);
      expect(exportResult.downloadUrl).toMatch(/^\/api\/files\/download\//);

      // Simulate ephemeral Render restart: isolated temp uploads dir is empty (nothing written locally!)
      expect(fs.readdirSync(storageConfig.localPath)).toEqual([]);

      // Every uploaded R2 object remains downloadable after auth check (zero local disk reads)
      jest.spyOn(User, 'findById').mockImplementation(() => makeSelectChain({ _id: ticket.requestedBy, email: 'req@example.com', role: 'tenant', isActive: true }));
      jest.spyOn(Tenant, 'find').mockResolvedValue([]);

      for (const rec of storedRecords.values()) {
        expect(rec.storageProvider).toBe('r2');
      }
      expect(storedRecords.size).toBe(4);

      // Switch to real configured R2 client for presigning (no network call) and prove 302 redirect works with empty local uploads dir
      setR2ClientOverride(undefined);
      const reportFileRec = Array.from(storedRecords.values()).find((r) => r.category === 'reports');
      const reportDownloadRes = await invokeExpressHandler(
        downloadFile,
        {
          params: { fileId: reportFileRec._id },
          user: { userId: ticket.requestedBy, role: 'tenant' },
          headers: {},
          query: {},
        },
        makeMockRes()
      );
      expect(reportDownloadRes.statusCode).toBe(302);
      expect(reportDownloadRes.redirectUrl).toContain('cfacct123456.r2.cloudflarestorage.com');
    });

    it('reconcileQuarantinedInvoice verifies R2 objects via HeadObject instead of assuming MongoDB FileStorage', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn();
      setR2ClientOverride({ send: mockR2Send });

      const paymentDoc = {
        _id: '672f00000000000000000901',
        fileId: '672f00000000000000000902',
        sideEffects: { invoice: { status: 'COMMIT_INDETERMINATE', leaseVersion: 1 } },
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(Payment, 'findById').mockResolvedValue(paymentDoc);
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue({
        _id: '672f00000000000000000902',
        key: 'invoices/invoices-r2-1.pdf',
        filename: 'invoice.pdf',
        relatedEntity: '672f00000000000000000901',
        relatedModel: 'Payment',
        category: 'invoices',
        publicationState: 'COMMITTED',
        leaseVersion: 1,
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      });

      // Missing in R2 -> reconciliation fails closed
      const notFound = new Error('NoSuchKey');
      notFound.$metadata = { httpStatusCode: 404 };
      mockR2Send.mockRejectedValueOnce(notFound);
      const failed = await reconcileQuarantinedInvoice({ paymentId: paymentDoc._id });
      expect(failed.reconciled).toBe(false);

      // Present in R2 -> reconciliation succeeds
      mockR2Send.mockResolvedValueOnce({});
      const ok = await reconcileQuarantinedInvoice({ paymentId: paymentDoc._id });
      expect(ok.reconciled).toBe(true);
      expect(ok.invoiceUrl).toBe('/api/files/download/672f00000000000000000902');
    });
  });

  describe('6. Phase 1 — Provider Identity & Bucket Safety', () => {
    it('fails closed on explicit R2/S3 records missing storageBucket without substituting current bucket', async () => {
      Object.assign(process.env, r2StagingEnv, {
        AWS_S3_BUCKET_NAME: 'current-s3-bucket',
        AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
        AWS_SECRET_ACCESS_KEY: 'secret_example',
      });
      const mockR2Send = jest.fn();
      const mockS3Send = jest.fn();
      setR2ClientOverride({ send: mockR2Send });
      setS3ClientOverride({ send: mockS3Send });
      const metaDelSpy = jest.spyOn(FileMetadata, 'deleteMany');
      const mongoDelSpy = jest.spyOn(FileStorage, 'deleteOne');

      const missingR2BucketId = '672f00000000000000001001';
      const missingR2Record = {
        _id: missingR2BucketId,
        filename: 'nobucket.pdf',
        key: 'properties/nobucket.pdf',
        url: `/api/files/download/${missingR2BucketId}`,
        category: 'properties',
        mimeType: 'application/pdf',
        storageProvider: 'r2',
        storageBucket: null,
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      };

      expect(resolveStoredRecordProvider(missingR2Record, process.env)).toMatchObject({
        provider: 'unresolved',
        bucket: null,
        source: 'missing_bucket',
      });
      expect(resolveStoredRecordProvider({ storageProvider: 's3', storageBucket: '', key: 'properties/a.webp' }, process.env)).toMatchObject({
        provider: 'unresolved',
        bucket: null,
        source: 'missing_bucket',
      });

      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(missingR2Record);
      await expect(
        invokeExpressHandler(downloadFile, { params: { fileId: missingR2BucketId }, headers: {}, query: {} }, makeMockRes())
      ).rejects.toMatchObject({ statusCode: 404 });

      await expect(
        deleteFileFromStorage(missingR2Record.key, 'nobucket.pdf', { storageProvider: 'r2', storageBucket: null })
      ).rejects.toMatchObject({ statusCode: 409 });

      expect(mockR2Send).not.toHaveBeenCalled();
      expect(mockS3Send).not.toHaveBeenCalled();
      expect(metaDelSpy).not.toHaveBeenCalled();
      expect(mongoDelSpy).not.toHaveBeenCalled();
    });

    it('enforces single-provider deletion and fails closed (409) on ambiguous legacy records', async () => {
      Object.assign(process.env, r2StagingEnv, {
        AWS_S3_BUCKET_NAME: 'current-s3-bucket',
        AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
        AWS_SECRET_ACCESS_KEY: 'secret_example',
      });
      const mockR2Send = jest.fn().mockResolvedValue({});
      const mockS3Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });
      setS3ClientOverride({ send: mockS3Send });

      const mongoDelSpy = jest.spyOn(FileStorage, 'deleteOne').mockResolvedValue({ deletedCount: 1 });
      const metaDelSpy = jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });

      // 1. MongoDB-only delete never touches R2 or S3
      await deleteFileFromStorage('properties/mongo-only.webp', 'mongo-only.webp', { storageProvider: 'mongodb' });
      expect(mongoDelSpy).toHaveBeenCalledTimes(1);
      expect(mockR2Send).not.toHaveBeenCalled();
      expect(mockS3Send).not.toHaveBeenCalled();

      // 2. S3-only delete uses recorded bucket and never touches MongoDB or R2
      await deleteFileFromStorage('properties/s3-only.webp', 's3-only.webp', {
        storageProvider: 's3',
        storageBucket: 'recorded-legacy-s3-bucket',
      });
      expect(mockS3Send).toHaveBeenCalledTimes(1);
      expect(mockS3Send.mock.calls[0][0].input.Bucket).toBe('recorded-legacy-s3-bucket');
      expect(mongoDelSpy).toHaveBeenCalledTimes(1);
      expect(mockR2Send).not.toHaveBeenCalled();

      // 3. R2-only delete uses recorded bucket (not current R2_BUCKET_NAME) and never touches MongoDB or S3
      await deleteFileFromStorage('properties/r2-only.webp', 'r2-only.webp', {
        storageProvider: 'r2',
        storageBucket: 'recorded-old-r2-bucket',
      });
      expect(mockR2Send).toHaveBeenCalledTimes(1);
      expect(mockR2Send.mock.calls[0][0].input.Bucket).toBe('recorded-old-r2-bucket');
      expect(mongoDelSpy).toHaveBeenCalledTimes(1);
      expect(mockS3Send).toHaveBeenCalledTimes(1);

      // 4. Ambiguous legacy record (no storageProvider, no cloud URL) throws 409 with zero deletes
      const metaCallsBefore = metaDelSpy.mock.calls.length;
      await expect(
        deleteFileFromStorage('properties/ambiguous.webp', 'ambiguous.webp')
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(mockR2Send).toHaveBeenCalledTimes(1);
      expect(mockS3Send).toHaveBeenCalledTimes(1);
      expect(mongoDelSpy).toHaveBeenCalledTimes(1);
      expect(metaDelSpy).toHaveBeenCalledTimes(metaCallsBefore);
    });

    it('rejects untrusted external hosts with /api/files/download/, handles malformed percent encoding, and parses virtual-hosted R2 & S3 accelerate/dualstack URLs', () => {
      const env = {
        ...r2StagingEnv,
        BASE_URL: 'https://api.tms-staging.example',
        FRONTEND_BASE_URL: 'https://frontend.tms-staging.example',
        S3_PUBLIC_BASE_URL: 'https://cdn.legacy-tms.example/media-prefix/',
      };

      // Untrusted external host containing /api/files/download/ must NOT be treated as internal
      expect(classifyLegacyCloudUrl('https://attacker.example/api/files/download/672f00000000000000000001', env)).toMatchObject({
        provider: 'unknown_external',
      });
      // Frontend origin is NOT in API origins list
      expect(classifyLegacyCloudUrl('https://frontend.tms-staging.example/api/files/download/672f00000000000000000001', env)).toMatchObject({
        provider: 'unknown_external',
      });
      // Configured API origin IS internal
      expect(classifyLegacyCloudUrl('https://api.tms-staging.example/api/files/download/672f00000000000000000001', env)).toMatchObject({
        provider: 'internal',
      });

      // Malformed percent encoding never crashes and fails closed as unknown_external
      expect(classifyLegacyCloudUrl('https://my-bucket.s3.ap-south-1.amazonaws.com/bad%GGfile.pdf', env)).toMatchObject({
        provider: 'unknown_external',
      });
      expect(classifyLegacyCloudUrl('https://cfacct123456.r2.cloudflarestorage.com/my-bucket/trunc%2', env)).toMatchObject({
        provider: 'unknown_external',
      });

      // Virtual-hosted R2 URL parsing
      expect(classifyLegacyCloudUrl('https://my-bucket.cfacct123456.r2.cloudflarestorage.com/properties/vh-r2.webp', env)).toMatchObject({
        provider: 'r2',
        bucket: 'my-bucket',
        account: 'cfacct123456',
        region: 'auto',
        key: 'properties/vh-r2.webp',
      });
      // Single-segment path-style R2 never substitutes current R2_BUCKET_NAME
      expect(resolveStoredRecordProvider({
        url: 'https://cfacct123456.r2.cloudflarestorage.com/only-one-segment',
        key: 'properties/a.webp',
      }, env)).toMatchObject({
        provider: 'unresolved',
        bucket: null,
        source: 'missing_bucket',
      });

      // S3 accelerate and dualstack URLs set region: null
      expect(classifyLegacyCloudUrl('https://my-bucket.s3-accelerate.amazonaws.com/invoices/a.pdf', env)).toMatchObject({
        provider: 's3',
        bucket: 'my-bucket',
        region: null,
        key: 'invoices/a.pdf',
      });
      expect(classifyLegacyCloudUrl('https://my-bucket.s3-accelerate.dualstack.us-east-1.amazonaws.com/invoices/b.pdf', env)).toMatchObject({
        provider: 's3',
        bucket: 'my-bucket',
        region: null,
        key: 'invoices/b.pdf',
      });
      expect(classifyLegacyCloudUrl('https://my-bucket.s3.dualstack.us-east-1.amazonaws.com/invoices/c.pdf', env)).toMatchObject({
        provider: 's3',
        bucket: 'my-bucket',
        region: null,
        key: 'invoices/c.pdf',
      });

      // Custom S3 domain strips pathPrefix and fails closed as missing_bucket when storageBucket absent
      expect(classifyLegacyCloudUrl('https://cdn.legacy-tms.example/media-prefix/properties/p9.webp', env)).toMatchObject({
        provider: 's3',
        bucket: null,
        key: 'properties/p9.webp',
      });
      expect(resolveStoredRecordProvider({
        url: 'https://cdn.legacy-tms.example/media-prefix/properties/p9.webp',
        key: 'properties/p9.webp',
      }, env)).toMatchObject({
        provider: 'unresolved',
        bucket: null,
        source: 'missing_bucket',
      });
    });

    it('rejects download with 409 when legacy file exists in multiple providers simultaneously', async () => {
      const bothId = '672f00000000000000001002';
      const filename = `properties-conflict-${Date.now()}.webp`;
      const catDir = path.join(storageConfig.localPath, 'properties');
      fs.mkdirSync(catDir, { recursive: true });
      const diskFile = path.join(catDir, filename);
      fs.writeFileSync(diskFile, Buffer.from('disk-bytes'));
      try {
        jest.spyOn(FileMetadata, 'findById').mockResolvedValue({
          _id: bothId,
          filename,
          key: `properties/${filename}`,
          url: `/api/files/download/${bothId}`,
          category: 'properties',
          mimeType: 'image/webp',
          storageProvider: undefined,
          downloadCount: 0,
          save: jest.fn().mockResolvedValue(true),
        });
        jest.spyOn(FileStorage, 'findOne').mockResolvedValue({ filename, mimeType: 'image/webp', data: Buffer.from('mongo-bytes') });

        await expect(
          invokeExpressHandler(downloadFile, { params: { fileId: bothId }, headers: {}, query: {} }, makeMockRes())
        ).rejects.toMatchObject({ statusCode: 409 });
      } finally {
        if (fs.existsSync(diskFile)) fs.unlinkSync(diskFile);
      }
    });
  });

  describe('7. Phase 5 — Upload Rollback, Metadata Integrity & Delete Hooks', () => {
    it('treats explicit R2/S3 404/NoSuchKey deletes as idempotent and surfaces FileMetadata.deleteMany failures', async () => {
      Object.assign(process.env, r2StagingEnv, {
        AWS_S3_BUCKET_NAME: 'legacy-s3',
        AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
        AWS_SECRET_ACCESS_KEY: 'secret_example',
      });
      const mockR2Send = jest.fn();
      const mockS3Send = jest.fn();
      setR2ClientOverride({ send: mockR2Send });
      setS3ClientOverride({ send: mockS3Send });

      const metaDelSpy = jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });

      // R2 404 -> idempotent success (cleans metadata)
      const r2Err404 = new Error('NotFound');
      r2Err404.$metadata = { httpStatusCode: 404 };
      mockR2Send.mockRejectedValueOnce(r2Err404);
      await expect(
        deleteFileFromStorage('properties/gone-r2.webp', 'gone-r2.webp', {
          storageProvider: 'r2',
          storageBucket: 'tms-staging-r2-private',
        })
      ).resolves.toBeUndefined();
      expect(metaDelSpy).toHaveBeenCalledTimes(1);

      // S3 NoSuchKey -> idempotent success (cleans metadata)
      const s3NoSuch = new Error('NoSuchKey');
      s3NoSuch.name = 'NoSuchKey';
      mockS3Send.mockRejectedValueOnce(s3NoSuch);
      await expect(
        deleteFileFromStorage('properties/gone-s3.webp', 'gone-s3.webp', {
          storageProvider: 's3',
          storageBucket: 'legacy-s3',
        })
      ).resolves.toBeUndefined();
      expect(metaDelSpy).toHaveBeenCalledTimes(2);

      // Metadata delete failure after successful R2 delete -> throws 500 (never silently swallowed)
      mockR2Send.mockResolvedValueOnce({});
      metaDelSpy.mockRejectedValueOnce(new Error('Mongo metadata delete outage'));
      await expect(
        deleteFileFromStorage('properties/ok-r2-db-fail.webp', 'ok-r2-db-fail.webp', {
          storageProvider: 'r2',
          storageBucket: 'tms-staging-r2-private',
        })
      ).rejects.toMatchObject({ statusCode: 500 });
    });

    it('rolls back non-deduplicated KYC uploads on user.save failure and propagates deleteAvatar failures safely', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });

      const userId = new mongoose.Types.ObjectId();
      const dedupId = new mongoose.Types.ObjectId('672f00000000000000005001');
      const newKycId = '672f00000000000000005002';
      const userDoc = {
        _id: userId,
        email: 'kyc-rb@example.com',
        kycDocuments: [],
        kycFileIds: [],
        kycStatus: 'none',
        save: jest.fn().mockRejectedValueOnce(new Error('User save failed')),
      };
      jest.spyOn(User, 'findById').mockResolvedValueOnce(userDoc);
      jest.spyOn(FileMetadata, 'findOne')
        .mockResolvedValueOnce({
          _id: dedupId,
          key: 'kyc/existing-dedup.pdf',
          filename: 'existing-dedup.pdf',
          url: `/api/files/download/${dedupId}`,
          category: 'kyc',
          storageProvider: 'r2',
          storageBucket: 'tms-staging-r2-private',
        })
        .mockResolvedValueOnce(null);
      jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => ({
        ...doc,
        _id: newKycId,
        save: jest.fn().mockResolvedValue(true),
      }));
      jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });

      await expect(
        invokeExpressHandler(
          uploadKycDocuments,
          {
            user: { userId: userId.toString(), role: 'tenant' },
            files: [
              { originalname: 'dup.pdf', mimetype: 'application/pdf', buffer: Buffer.from('dup-kyc') },
              { originalname: 'new.pdf', mimetype: 'application/pdf', buffer: Buffer.from('new-kyc') },
            ],
            headers: { 'x-forwarded-proto': 'https' },
            protocol: 'https',
            get: () => 'api.staging.example',
          },
          makeMockRes()
        )
      ).rejects.toThrow('User save failed');

      const kycDeletedKeys = mockR2Send.mock.calls
        .filter(([cmd]) => cmd.constructor.name === 'DeleteObjectCommand')
        .map(([cmd]) => cmd.input.Key);
      expect(kycDeletedKeys).toHaveLength(1);
      expect(kycDeletedKeys[0]).not.toBe('kyc/existing-dedup.pdf');

      // deleteAvatar propagates cloud delete error and keeps user.avatar untouched
      const avatarId = new mongoose.Types.ObjectId('672f00000000000000005011');
      jest.spyOn(User, 'findById').mockResolvedValueOnce({ _id: userId, avatar: `/api/files/download/${avatarId}` });
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce({
        _id: avatarId,
        key: 'avatars/avatars-1.webp',
        url: `/api/files/download/${avatarId}`,
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
        uploader: userId,
        category: 'avatars',
      });
      const userUpdateSpy = jest.spyOn(User, 'findByIdAndUpdate');
      mockR2Send.mockRejectedValueOnce(new Error('R2 delete failed'));

      await expect(
        invokeExpressHandler(
          deleteAvatar,
          { user: { userId: userId.toString() }, headers: {}, protocol: 'https', get: () => 'api.staging.example', ip: '127.0.0.1' },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 502 });
      expect(userUpdateSpy).not.toHaveBeenCalled();

      // deleteAvatar returns 500 with recovery log when DB update fails after cloud delete succeeds
      jest.spyOn(User, 'findById').mockResolvedValueOnce({ _id: userId, avatar: `/api/files/download/${avatarId}` });
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce({
        _id: avatarId,
        key: 'avatars/avatars-1.webp',
        url: `/api/files/download/${avatarId}`,
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
        uploader: userId,
        category: 'avatars',
      });
      mockR2Send.mockResolvedValueOnce({});
      userUpdateSpy.mockRejectedValueOnce(new Error('DB update down'));

      await expect(
        invokeExpressHandler(
          deleteAvatar,
          { user: { userId: userId.toString() }, headers: {}, protocol: 'https', get: () => 'api.staging.example', ip: '127.0.0.1' },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 500 });
    });

    it('rolls back stageInvoiceFile and leaseDocumentService cleanly without superseding active docs on upload failure', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });
      jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });

      // stageInvoiceFile rollback on record.save() failure (no uploaderId, so no dedup findOne)
      jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => ({
        ...doc,
        _id: '672f00000000000000005021',
        save: jest.fn()
          .mockResolvedValueOnce(true) // URL update save inside uploadFileBuffer succeeds
          .mockRejectedValueOnce(new Error('Stage save failed')), // STAGED save throws
      }));
      await expect(
        stageInvoiceFile({ paymentId: new mongoose.Types.ObjectId(), pdfBuffer: Buffer.from('pdf-inv'), leaseVersion: 1 })
      ).rejects.toThrow('Stage save failed');
      expect(mockR2Send.mock.calls.some(([c]) => c.constructor.name === 'DeleteObjectCommand')).toBe(true);

      // leaseDocumentService: R2 503 leaves prior active lease doc untouched (updateMany never called)
      mockR2Send.mockReset();
      const leaseId = new mongoose.Types.ObjectId();
      const priorDocId = new mongoose.Types.ObjectId('672f00000000000000005031');
      const leaseDoc = {
        _id: leaseId,
        leaseNumber: 'L-RB-1',
        startDate: new Date('2027-01-01'),
        endDate: new Date('2027-12-31'),
        rentAmount: 15000,
        depositAmount: 30000,
        documents: [],
        property: { name: 'Sunrise', address: '123 St', manager: { firstName: 'Mgr', lastName: 'One', email: 'm@example.com' } },
        tenant: { firstName: 'Ten', lastName: 'One', email: 't@example.com' },
        save: jest.fn().mockRejectedValueOnce(new Error('Lease save failed')),
      };
      jest.spyOn(Lease, 'findById').mockImplementation(() => makeSelectChain(leaseDoc));
      jest.spyOn(User, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'countDocuments').mockResolvedValue(1);
      const updateManySpy = jest.spyOn(FileMetadata, 'updateMany').mockResolvedValue({ modifiedCount: 1 });
      mockR2Send.mockRejectedValueOnce(new Error('R2 503 outage'));

      await expect(
        generateAndStoreLeasePDF({ leaseId: leaseId.toString(), user: { _id: new mongoose.Types.ObjectId() }, forceRegenerate: true })
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(updateManySpy).not.toHaveBeenCalled();

      // leaseDocumentService: lease.save() failure rolls back new upload AND restores only priorActiveIds
      mockR2Send.mockReset();
      mockR2Send.mockResolvedValue({});
      jest.spyOn(FileMetadata, 'findOne')
        .mockResolvedValueOnce({ _id: priorDocId }); // prior active lookup before superseding (uploadFileBuffer has no uploaderId here)
      jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => ({
        ...doc,
        _id: '672f00000000000000005032',
        save: jest.fn().mockResolvedValue(true),
      }));

      await expect(
        generateAndStoreLeasePDF({ leaseId: leaseId.toString(), user: { _id: new mongoose.Types.ObjectId() }, forceRegenerate: true })
      ).rejects.toThrow('Lease save failed');
      expect(updateManySpy).toHaveBeenNthCalledWith(
        1,
        { relatedEntity: leaseId, category: 'leases', status: 'active', _id: { $ne: '672f00000000000000005032' } },
        { $set: { status: 'superseded' } }
      );
      expect(updateManySpy).toHaveBeenNthCalledWith(2, { _id: priorDocId }, { $set: { status: 'active' } });
      expect(mockR2Send.mock.calls.some(([c]) => c.constructor.name === 'DeleteObjectCommand')).toBe(true);
    });

    it('User.post(deleteOne) restricts cleanup to user-owned files and Lease/Property hooks deduplicate and continue past single-file errors', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });
      jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });
      jest.spyOn(ProfileAudit, 'deleteMany').mockResolvedValue({ deletedCount: 0 });

      const userId = new mongoose.Types.ObjectId();
      const userHook = User.schema.s.hooks._posts.get('deleteOne')[0].fn;
      const userMetaFindSpy = jest.spyOn(FileMetadata, 'find').mockResolvedValueOnce([]);
      await userHook.call({ _id: userId });
      expect(userMetaFindSpy).toHaveBeenCalledWith({
        $or: [
          { relatedEntity: userId, relatedModel: 'User' },
          { uploader: userId, category: { $in: ['kyc', 'avatars'] } },
        ],
      });

      // Lease hook deduplicates embedded + relatedEntity references and continues after a single delete error
      const sharedDocId = new mongoose.Types.ObjectId('672f00000000000000005041');
      const secondDocId = new mongoose.Types.ObjectId('672f00000000000000005042');
      const sharedMeta = { _id: sharedDocId, key: 'leases/l1.pdf', url: `/api/files/download/${sharedDocId}`, storageProvider: 'r2', storageBucket: 'tms-staging-r2-private' };
      const secondMeta = { _id: secondDocId, key: 'leases/l2.pdf', url: `/api/files/download/${secondDocId}`, storageProvider: 'r2', storageBucket: 'tms-staging-r2-private' };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(sharedMeta);
      jest.spyOn(FileMetadata, 'find').mockResolvedValueOnce([sharedMeta, secondMeta]);
      mockR2Send
        .mockRejectedValueOnce(new Error('Single R2 delete failure'))
        .mockResolvedValueOnce({});
      const leaseHook = Lease.schema.s.hooks._posts.get('deleteOne')[0].fn;
      await leaseHook.call({ _id: new mongoose.Types.ObjectId(), documents: [{ fileId: sharedDocId }] });

      const attemptedLeaseKeys = mockR2Send.mock.calls.map(([cmd]) => cmd.input.Key);
      expect(attemptedLeaseKeys).toEqual(['leases/l1.pdf', 'leases/l2.pdf']);
    });
  });

  describe('8. Phase 6 — Download Security, Disposition, Audit Ordering & Error Mapping', () => {
    const s3LegacyEnv = {
      AWS_REGION: 'ap-south-1',
      AWS_S3_BUCKET_NAME: 'tms-legacy-s3-bucket',
      AWS_ACCESS_KEY_ID: 's3_test_access_key_placeholder',
      AWS_SECRET_ACCESS_KEY: 's3_test_secret_key_placeholder',
    };

    const makeFileDoc = (overrides = {}) => {
      const id = overrides._id || new mongoose.Types.ObjectId();
      const doc = {
        _id: id,
        filename: 'doc.pdf',
        key: 'invoices/doc.pdf',
        category: 'invoices',
        mimeType: 'application/pdf',
        url: `/api/files/download/${id}`,
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
        uploader: new mongoose.Types.ObjectId(),
        relatedModel: 'Lease',
        relatedEntity: new mongoose.Types.ObjectId(),
        downloadCount: 0,
        lastAccessedAt: null,
        save: jest.fn(async function save() {
          return this;
        }),
        ...overrides,
      };
      return doc;
    };

    it('rejects unauthenticated (401) and rival-tenant (403) private R2 downloads without incrementing downloadCount or calling R2', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn();
      setR2ClientOverride({ send: mockR2Send });

      const ownerUserId = new mongoose.Types.ObjectId();
      const rivalUserId = new mongoose.Types.ObjectId();
      const fileDoc = makeFileDoc({
        category: 'kyc',
        key: 'kyc/passport.pdf',
        relatedModel: 'User',
        relatedEntity: ownerUserId,
        uploader: ownerUserId,
      });

      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(fileDoc);
      jest.spyOn(User, 'findById').mockImplementation((id) =>
        makeSelectChain({
          _id: id,
          email: 'rival@example.test',
          role: 'tenant',
          isActive: true,
          isSuperAdmin: false,
          kycDocuments: [],
          kycFileIds: [],
        })
      );
      jest.spyOn(Tenant, 'find').mockResolvedValue([]);

      // 1. Unauthenticated -> 401
      const unauthRes = makeMockRes();
      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: fileDoc._id.toString() }, headers: {}, query: {} },
          unauthRes
        )
      ).rejects.toMatchObject({ statusCode: 401 });
      expect(fileDoc.downloadCount).toBe(0);
      expect(fileDoc.save).not.toHaveBeenCalled();
      expect(mockR2Send).not.toHaveBeenCalled();

      // 2. Rival tenant -> 403
      const rivalRes = makeMockRes();
      await expect(
        invokeExpressHandler(
          downloadFile,
          {
            params: { fileId: fileDoc._id.toString() },
            user: { userId: rivalUserId.toString(), role: 'tenant' },
            headers: {},
            query: {},
          },
          rivalRes
        )
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(fileDoc.downloadCount).toBe(0);
      expect(fileDoc.save).not.toHaveBeenCalled();
      expect(mockR2Send).not.toHaveBeenCalled();
    });

    it('serves public properties files without auth: R2 redirects to recorded bucket and MongoDB succeeds when R2 is down', async () => {
      Object.assign(process.env, r2StagingEnv);

      // Public R2 file uses exact recorded bucket (not substituted with current bucket)
      const r2PublicDoc = makeFileDoc({
        category: 'properties',
        filename: 'front.webp',
        key: 'properties/front.webp',
        mimeType: 'image/webp',
        storageProvider: 'r2',
        storageBucket: 'historical-r2-bucket',
      });
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(r2PublicDoc);

      const r2Res = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: r2PublicDoc._id.toString() }, headers: {}, query: {} },
        r2Res
      );
      expect(r2Res.statusCode).toBe(302);
      expect(r2Res.redirectUrl).toContain('historical-r2-bucket');
      expect(r2Res.redirectUrl).not.toContain('tms-staging-r2-private');
      expect(r2PublicDoc.downloadCount).toBe(1);
      expect(r2PublicDoc.save).toHaveBeenCalledTimes(1);

      // Public MongoDB file still works when R2 client throws / is unavailable
      setR2ClientOverride({ send: jest.fn().mockRejectedValue(new Error('R2 offline')) });
      const mongoPublicDoc = makeFileDoc({
        category: 'properties',
        filename: 'legacy-front.webp',
        key: 'properties/legacy-front.webp',
        mimeType: 'image/webp',
        storageProvider: 'mongodb',
        storageBucket: null,
      });
      const bytes = Buffer.from('legacy-webp-bytes');
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(mongoPublicDoc);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValueOnce({
        filename: 'legacy-front.webp',
        mimeType: 'image/webp',
        data: bytes,
      });

      const mongoRes = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: mongoPublicDoc._id.toString() }, headers: {}, query: {} },
        mongoRes
      );
      expect(mongoRes.statusCode).toBe(200);
      expect(mongoRes.body.equals(bytes)).toBe(true);
      expect(mongoPublicDoc.downloadCount).toBe(1);
      expect(mongoPublicDoc.save).toHaveBeenCalledTimes(1);
    });

    it('applies explicit disposition query parsing (?disposition=attachment, ?download=true, ?disposition=inline, default) for both R2 and S3 presigned URLs', async () => {
      Object.assign(process.env, r2StagingEnv, s3LegacyEnv);

      const cases = [
        { query: { disposition: 'attachment' }, expectedPrefix: 'attachment;' },
        { query: { download: 'true' }, expectedPrefix: 'attachment;' },
        { query: { disposition: 'inline' }, expectedPrefix: 'inline;' },
        { query: {}, expectedPrefix: 'inline;' },
      ];

      for (const provider of ['r2', 's3']) {
        for (const { query, expectedPrefix } of cases) {
          const doc = makeFileDoc({
            category: 'properties',
            filename: `${provider}-sample.pdf`,
            key: `properties/${provider}-sample.pdf`,
            storageProvider: provider,
            storageBucket: provider === 'r2' ? 'tms-staging-r2-private' : 'tms-legacy-s3-bucket',
          });
          jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(doc);

          const res = makeMockRes();
          await invokeExpressHandler(
            downloadFile,
            { params: { fileId: doc._id.toString() }, headers: {}, query },
            res
          );
          expect(res.statusCode).toBe(302);
          const parsed = new URL(res.redirectUrl);
          const contentDisp = parsed.searchParams.get('response-content-disposition');
          expect(contentDisp).toBeTruthy();
          expect(contentDisp.startsWith(expectedPrefix)).toBe(true);
          expect(doc.downloadCount).toBe(1);
        }
      }
    });

    it('does not increment downloadCount on 404, 409, or 503 failures, and increments on successful downloadFile and resolveLegacyUploadAlias', async () => {
      // 1. 404 missing_bucket (unresolved R2)
      const unresolvedDoc = makeFileDoc({
        category: 'properties',
        storageProvider: 'r2',
        storageBucket: null,
      });
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(unresolvedDoc);
      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: unresolvedDoc._id.toString() }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(unresolvedDoc.downloadCount).toBe(0);
      expect(unresolvedDoc.save).not.toHaveBeenCalled();

      // 2. 404 missing MongoDB binary
      const missingMongoDoc = makeFileDoc({
        category: 'properties',
        filename: 'missing.webp',
        key: 'properties/missing.webp',
        storageProvider: 'mongodb',
        storageBucket: null,
      });
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(missingMongoDoc);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValueOnce(null);
      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: missingMongoDoc._id.toString() }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(missingMongoDoc.downloadCount).toBe(0);
      expect(missingMongoDoc.save).not.toHaveBeenCalled();

      // 3. 409 ambiguous legacy record (both local disk and MongoDB FileStorage exist)
      const propDir = path.join(storageConfig.localPath, 'properties');
      fs.mkdirSync(propDir, { recursive: true });
      const ambigName = `ambig-${Date.now()}.webp`;
      const ambigPath = path.join(propDir, ambigName);
      fs.writeFileSync(ambigPath, Buffer.from('local-bytes'));
      try {
        const ambigDoc = makeFileDoc({
          category: 'properties',
          filename: ambigName,
          key: `properties/${ambigName}`,
          storageProvider: undefined,
          storageBucket: null,
          url: `/api/files/download/legacy`,
        });
        jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(ambigDoc);
        jest.spyOn(FileStorage, 'findOne').mockResolvedValueOnce({ filename: ambigName, data: Buffer.from('db-bytes') });
        await expect(
          invokeExpressHandler(
            downloadFile,
            { params: { fileId: ambigDoc._id.toString() }, headers: {}, query: {} },
            makeMockRes()
          )
        ).rejects.toMatchObject({ statusCode: 409 });
        expect(ambigDoc.downloadCount).toBe(0);
        expect(ambigDoc.save).not.toHaveBeenCalled();
      } finally {
        if (fs.existsSync(ambigPath)) fs.unlinkSync(ambigPath);
      }

      // 4. 503 cloud provider unavailable (R2 unconfigured)
      const unavailR2Doc = makeFileDoc({
        category: 'properties',
        filename: 'cloud.webp',
        key: 'properties/cloud.webp',
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      });
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(unavailR2Doc);
      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: unavailR2Doc._id.toString() }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(unavailR2Doc.downloadCount).toBe(0);
      expect(unavailR2Doc.save).not.toHaveBeenCalled();

      // 5. resolveLegacyUploadAlias: 503 does not increment, success increments once
      const aliasFailDoc = makeFileDoc({
        category: 'properties',
        filename: 'alias-cloud.webp',
        key: 'properties/alias-cloud.webp',
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      });
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(aliasFailDoc);
      await expect(
        invokeExpressHandler(
          resolveLegacyUploadAlias,
          { params: { category: 'properties', filename: 'alias-cloud.webp' }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(aliasFailDoc.downloadCount).toBe(0);
      expect(aliasFailDoc.save).not.toHaveBeenCalled();

      Object.assign(process.env, r2StagingEnv);
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(aliasFailDoc);
      const aliasOkRes = makeMockRes();
      await invokeExpressHandler(
        resolveLegacyUploadAlias,
        { params: { category: 'properties', filename: 'alias-cloud.webp' }, headers: {}, query: {} },
        aliasOkRes
      );
      expect(aliasOkRes.statusCode).toBe(302);
      expect(aliasFailDoc.downloadCount).toBe(1);
      expect(aliasFailDoc.save).toHaveBeenCalledTimes(1);
    });

    it('sanitizes Content-Disposition filenames (quotes, path separators, CR/LF, control chars, length <= 255) for MongoDB and R2', async () => {
      Object.assign(process.env, r2StagingEnv);
      const nastyName = `..\\dir\\evil"name\r\n\x00*?:<>|${'a'.repeat(300)}.pdf`;

      // MongoDB response header
      const mongoDoc = makeFileDoc({
        category: 'properties',
        filename: nastyName,
        key: 'properties/safe-key.pdf',
        storageProvider: 'mongodb',
        storageBucket: null,
      });
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(mongoDoc);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValueOnce({
        filename: 'safe-key.pdf',
        mimeType: 'application/pdf',
        data: Buffer.from('%PDF-1.4'),
      });
      const mongoRes = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: mongoDoc._id.toString() }, headers: {}, query: { disposition: 'attachment' } },
        mongoRes
      );
      const mongoHeader = mongoRes.headers['content-disposition'];
      expect(mongoHeader).toMatch(/^attachment; filename="[^"]+"$/);
      const mongoExtracted = mongoHeader.match(/^attachment; filename="([^"]+)"$/)[1];
      expect(mongoExtracted.length).toBeLessThanOrEqual(255);
      expect(mongoExtracted).not.toMatch(/[\\/:*?"<>|\x00-\x1f\x7f]/);

      // R2 presigned query parameter
      const r2Doc = makeFileDoc({
        category: 'properties',
        filename: nastyName,
        key: 'properties/safe-r2.pdf',
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      });
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(r2Doc);
      const r2Res = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: r2Doc._id.toString() }, headers: {}, query: { download: 'true' } },
        r2Res
      );
      const r2Disp = new URL(r2Res.redirectUrl).searchParams.get('response-content-disposition');
      expect(r2Disp).toMatch(/^attachment; filename="[^"]+"$/);
      const r2Extracted = r2Disp.match(/^attachment; filename="([^"]+)"$/)[1];
      expect(r2Extracted.length).toBeLessThanOrEqual(255);
      expect(r2Extracted).not.toMatch(/[\\/:*?"<>|\x00-\x1f\x7f]/);
    });

    it('maps non-AppError failures from resolveVerifiedLegacyOwner to HTTP 503 across all 4 file controller handlers', async () => {
      Object.assign(process.env, s3LegacyEnv);
      setS3ClientOverride({ send: jest.fn().mockRejectedValue(new Error('S3 timeout')) });

      const makeLegacyS3Doc = () =>
        makeFileDoc({
          category: 'properties',
          filename: 'legacy-s3.webp',
          key: 'properties/legacy-s3.webp',
          mimeType: 'image/webp',
          storageProvider: undefined,
          storageBucket: 'tms-legacy-s3-bucket',
          url: '/api/files/download/legacy-s3',
        });

      jest.spyOn(FileStorage, 'findOne').mockResolvedValue(null);

      // 1. downloadFile -> 503
      const d1 = makeLegacyS3Doc();
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(d1);
      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: d1._id.toString() }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(d1.downloadCount).toBe(0);

      // 2. getSignedUrlForFile -> 503
      const d2 = makeLegacyS3Doc();
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(d2);
      await expect(
        invokeExpressHandler(
          getSignedUrlForFile,
          {
            params: { fileId: d2._id.toString() },
            user: { userId: new mongoose.Types.ObjectId().toString(), role: 'admin' },
            headers: {},
            query: {},
            protocol: 'https',
            get: () => 'api.example.test',
          },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 503 });

      // 3. accessFileByFilename -> 503
      const d3 = makeLegacyS3Doc();
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(d3);
      await expect(
        invokeExpressHandler(
          accessFileByFilename,
          { params: { filename: 'legacy-s3.webp' }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 503 });

      // 4. resolveLegacyUploadAlias -> 503
      const d4 = makeLegacyS3Doc();
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(d4);
      await expect(
        invokeExpressHandler(
          resolveLegacyUploadAlias,
          { params: { category: 'properties', filename: 'legacy-s3.webp' }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(d4.downloadCount).toBe(0);
    });

    it('escapes regex metacharacters in filename lookups in getSignedUrlForFile and accessFileByFilename', async () => {
      Object.assign(process.env, r2StagingEnv);
      const weirdFilename = 'photo(1)[test]+v2.webp';
      const expectedEscaped = 'photo\\(1\\)\\[test\\]\\+v2\\.webp$';
      const fileDoc = makeFileDoc({
        category: 'properties',
        filename: weirdFilename,
        key: `properties/${weirdFilename}`,
        mimeType: 'image/webp',
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      });

      const findOneSpy = jest
        .spyOn(FileMetadata, 'findOne')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(fileDoc);

      const signedRes = makeMockRes();
      await invokeExpressHandler(
        getSignedUrlForFile,
        {
          params: { fileId: 'resolve' },
          query: { url: `/api/files/access/${weirdFilename}` },
          user: { userId: new mongoose.Types.ObjectId().toString(), role: 'admin' },
          headers: {},
          protocol: 'https',
          get: () => 'api.example.test',
        },
        signedRes
      );
      expect(signedRes.statusCode).toBe(200);
      expect(findOneSpy).toHaveBeenCalledTimes(2);
      const secondQuery = findOneSpy.mock.calls[1][0];
      expect(secondQuery.$or[1].key.$regex).toBeInstanceOf(RegExp);
      expect(secondQuery.$or[1].key.$regex.source).toBe(expectedEscaped);

      findOneSpy.mockClear();
      findOneSpy.mockResolvedValueOnce(fileDoc);
      const accessRes = makeMockRes();
      await invokeExpressHandler(
        accessFileByFilename,
        { params: { filename: weirdFilename }, headers: {}, query: {} },
        accessRes
      );
      expect(accessRes.statusCode).toBe(302);
      const accessQuery = findOneSpy.mock.calls[0][0];
      expect(accessQuery.$or[1].key).toBeInstanceOf(RegExp);
      expect(accessQuery.$or[1].key.source).toBe(expectedEscaped);
      expect(accessQuery.$or[1].key.flags).toContain('i');
    });

    it('fails closed (404) on legacy records carrying untrusted external URLs masquerading as /api/files/download/', async () => {
      const evilDoc = makeFileDoc({
        category: 'properties',
        filename: 'evil.webp',
        key: 'properties/evil.webp',
        storageProvider: undefined,
        storageBucket: null,
        url: 'https://evil.example.com/api/files/download/672f00000000000000009999',
      });
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(evilDoc);
      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: evilDoc._id.toString() }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(evilDoc.downloadCount).toBe(0);
      expect(evilDoc.save).not.toHaveBeenCalled();
    });
  });

  describe('9. Phase 7 — Export & Report Expiry Enforcement & Safe Cleanup', () => {
    const buildSampleDto = () => {
      const builder = new ReportResponseBuilder('revenue');
      builder.setSummary({ title: 'Revenue Expiry Test', description: 'Phase 7 DTO' });
      builder.setTable(['Month', 'Amount'], [{ Month: 'Dec', Amount: '$10,000' }]);
      const dto = builder.build();
      dto.tables = [{ title: 'Monthly', headers: ['Month', 'Amount'], rows: [{ Month: 'Dec', Amount: '$10,000' }] }];
      return dto;
    };

    const makeReportFileDoc = (overrides = {}) => {
      const id = overrides._id || new mongoose.Types.ObjectId();
      const uploader = overrides.uploader || new mongoose.Types.ObjectId();
      return {
        _id: id,
        filename: 'revenue_report.pdf',
        key: 'reports/revenue_report.pdf',
        category: 'reports',
        mimeType: 'application/pdf',
        url: `/api/files/download/${id}`,
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
        uploader,
        downloadCount: 0,
        lastAccessedAt: null,
        expiresAt: null,
        save: jest.fn(async function save() {
          return this;
        }),
        ...overrides,
      };
    };

    it('persists enforceable expiresAt on FileMetadata & ReportAudit, maps excel->xlsx, uses R2, and allows future downloads', async () => {
      Object.assign(process.env, r2StagingEnv);
      delete process.env.REPORT_EXPORT_TTL;
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });

      const creatorId = new mongoose.Types.ObjectId();
      const storedId = new mongoose.Types.ObjectId();
      const createdMeta = [];
      const createdAudits = [];

      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (doc) => {
        const rec = { ...doc, _id: storedId, save: jest.fn().mockResolvedValue(true) };
        createdMeta.push(rec);
        return rec;
      });
      jest.spyOn(ReportAudit, 'create').mockImplementation(async (doc) => {
        createdAudits.push(doc);
        return doc;
      });

      const result = await exportManager.export('excel', buildSampleDto(), {
        userId: creatorId,
        reportType: 'revenue',
        ttlSeconds: 3600,
      });

      await new Promise((r) => setImmediate(r));

      expect(result.success).toBe(true);
      expect(mockR2Send.mock.calls.some(([c]) => c.constructor.name === 'PutObjectCommand')).toBe(true);
      expect(createdMeta[0].storageProvider).toBe('r2');
      expect(createdMeta[0].expiresAt).toBeInstanceOf(Date);
      expect(createdMeta[0].expiresAt.toISOString()).toBe(result.expiresAt);
      expect(createdAudits[0].exportFormat).toBe('xlsx');
      expect(createdAudits[0].fileId).toEqual(storedId);
      expect(createdAudits[0].cleanupStatus).toBe('active');
      expect(createdAudits[0].expiresAt.toISOString()).toBe(result.expiresAt);

      // Future report downloads succeed for owner
      setR2ClientOverride(undefined);
      const futureDoc = makeReportFileDoc({
        _id: storedId,
        uploader: creatorId,
        key: createdMeta[0].key,
        expiresAt: new Date(Date.now() + 3600 * 1000),
      });
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(futureDoc);
      const dlRes = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: storedId.toString() }, user: { userId: creatorId.toString(), role: 'manager' }, headers: {}, query: {} },
        dlRes
      );
      expect(dlRes.statusCode).toBe(302);
      expect(dlRes.redirectUrl).toContain('cfacct123456.r2.cloudflarestorage.com');
      expect(futureDoc.downloadCount).toBe(1);

      // Signed URL endpoint succeeds for future report
      const signedRes = makeMockRes();
      await invokeExpressHandler(
        getSignedUrlForFile,
        {
          params: { fileId: storedId.toString() },
          user: { userId: creatorId.toString(), role: 'manager' },
          headers: {},
          query: {},
          protocol: 'https',
          get: () => 'api.example.test',
        },
        signedRes
      );
      expect(signedRes.statusCode).toBe(200);
      expect(signedRes.body.url).toContain('cfacct123456.r2.cloudflarestorage.com');

      // Invalid REPORT_EXPORT_TTL falls back safely to 86400s
      setR2ClientOverride({ send: mockR2Send });
      process.env.REPORT_EXPORT_TTL = 'not-a-number';
      const beforeFallback = Date.now();
      const fallbackRes = await exportManager.export('csv', buildSampleDto(), { userId: creatorId, reportType: 'revenue' });
      const deltaSec = (new Date(fallbackRes.expiresAt).getTime() - beforeFallback) / 1000;
      expect(deltaSec).toBeGreaterThan(86300);
      expect(deltaSec).toBeLessThan(86500);
    });

    it('rejects expired reports with HTTP 410 across downloadFile, getSignedUrlForFile, generateCloudSignedUrl, and downloadExportJobArtifact', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn();
      setR2ClientOverride({ send: mockR2Send });

      const creatorId = new mongoose.Types.ObjectId();
      const expiredDate = new Date(Date.now() - 60_000);
      const expiredDoc = makeReportFileDoc({ uploader: creatorId, expiresAt: expiredDate });
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(expiredDoc);

      // 1. downloadFile -> 410
      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: expiredDoc._id.toString() }, user: { userId: creatorId.toString(), role: 'manager' }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 410 });
      expect(expiredDoc.downloadCount).toBe(0);
      expect(expiredDoc.save).not.toHaveBeenCalled();

      // 2. getSignedUrlForFile -> 410
      await expect(
        invokeExpressHandler(
          getSignedUrlForFile,
          {
            params: { fileId: expiredDoc._id.toString() },
            user: { userId: creatorId.toString(), role: 'manager' },
            headers: {},
            query: {},
            protocol: 'https',
            get: () => 'api.example.test',
          },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 410 });

      // 3. generateCloudSignedUrl throws 410 directly (never returns null -> avoids 503)
      await expect(generateCloudSignedUrl(expiredDoc)).rejects.toMatchObject({ statusCode: 410 });
      expect(mockR2Send).not.toHaveBeenCalled();

      // 4. downloadExportJobArtifact -> 410 for both past expiresAt and status === 'expired'
      const expiredJobId = new mongoose.Types.ObjectId();
      jest.spyOn(ExportJob, 'findById').mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue({
          _id: expiredJobId,
          userId: creatorId,
          status: 'completed',
          downloadUrl: expiredDoc.url,
          expiresAt: expiredDate,
        }),
      });
      const resByDate = makeMockRes();
      await downloadExportJobArtifact(
        { params: { id: expiredJobId.toString() }, user: { userId: creatorId.toString(), role: 'manager' } },
        resByDate
      );
      expect(resByDate.statusCode).toBe(410);
      expect(resByDate.body.error.code).toBe('EXPORT_EXPIRED');

      jest.spyOn(ExportJob, 'findById').mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue({
          _id: expiredJobId,
          userId: creatorId,
          status: 'expired',
          downloadUrl: expiredDoc.url,
          expiresAt: null,
        }),
      });
      const resByStatus = makeMockRes();
      await downloadExportJobArtifact(
        { params: { id: expiredJobId.toString() }, user: { userId: creatorId.toString(), role: 'manager' } },
        resByStatus
      );
      expect(resByStatus.statusCode).toBe(410);
      expect(resByStatus.body.error.code).toBe('EXPORT_EXPIRED');
    });

    it('keeps reports without expiresAt backward compatible and enforces fallback expiry from linked ReportAudit', async () => {
      Object.assign(process.env, r2StagingEnv);
      const creatorId = new mongoose.Types.ObjectId();
      const noExpiryDoc = makeReportFileDoc({ uploader: creatorId, expiresAt: null });

      // No ReportAudit expiry -> succeeds
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(noExpiryDoc);
      jest.spyOn(ReportAudit, 'findOne').mockReturnValueOnce(makeSelectChain(null));
      const okRes = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: noExpiryDoc._id.toString() }, user: { userId: creatorId.toString(), role: 'manager' }, headers: {}, query: {} },
        okRes
      );
      expect(okRes.statusCode).toBe(302);
      expect(noExpiryDoc.downloadCount).toBe(1);

      // Linked ReportAudit has expired expiresAt -> 410
      const auditExpiredDoc = makeReportFileDoc({ uploader: creatorId, expiresAt: null });
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(auditExpiredDoc);
      jest.spyOn(ReportAudit, 'findOne').mockReturnValueOnce(
        makeSelectChain({ expiresAt: new Date(Date.now() - 5000) })
      );
      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: auditExpiredDoc._id.toString() }, user: { userId: creatorId.toString(), role: 'manager' }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 410 });
      expect(auditExpiredDoc.downloadCount).toBe(0);
    });

    it('skips deduplication for expired reports without deleting the old record and enforces owner/admin auth before expiry check', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });

      const creatorId = new mongoose.Types.ObjectId();
      const rivalId = new mongoose.Types.ObjectId();
      const expiredExisting = makeReportFileDoc({
        uploader: creatorId,
        key: 'reports/old-expired.pdf',
        expiresAt: new Date(Date.now() - 10_000),
      });

      const deleteOneSpy = jest.spyOn(FileMetadata, 'deleteOne');
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(expiredExisting);
      jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => ({
        ...doc,
        _id: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true),
      }));

      const newExpiresAt = new Date(Date.now() + 7200 * 1000);
      const freshRecord = await uploadFileBuffer({
        buffer: Buffer.from('%PDF-1.4 fresh export'),
        filename: 'revenue.pdf',
        mimeType: 'application/pdf',
        category: 'reports',
        uploaderId: creatorId,
        expiresAt: newExpiresAt,
      });

      expect(freshRecord._isDeduplicated).toBe(false);
      expect(freshRecord._id).not.toEqual(expiredExisting._id);
      expect(deleteOneSpy).not.toHaveBeenCalled();
      expect(mockR2Send.mock.calls.some(([c]) => c.constructor.name === 'PutObjectCommand')).toBe(true);

      // Rival user gets 403 (NOT 410) even when the report is expired (prevents expiry probing)
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(expiredExisting);
      jest.spyOn(User, 'findById').mockImplementationOnce((id) =>
        makeSelectChain({ _id: id, email: 'rival@example.test', role: 'manager', isActive: true, isSuperAdmin: false })
      );
      jest.spyOn(Tenant, 'find').mockResolvedValueOnce([]);
      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: expiredExisting._id.toString() }, user: { userId: rivalId.toString(), role: 'manager' }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      jest.spyOn(ExportJob, 'findById').mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          userId: creatorId,
          status: 'expired',
          downloadUrl: expiredExisting.url,
          expiresAt: expiredExisting.expiresAt,
        }),
      });
      const rivalJobRes = makeMockRes();
      await downloadExportJobArtifact(
        { params: { id: new mongoose.Types.ObjectId().toString() }, user: { userId: rivalId.toString(), role: 'manager' } },
        rivalJobRes
      );
      expect(rivalJobRes.statusCode).toBe(403);
    });

    it('cleanupExpiredExports cleans expired R2/Mongo/orphan reports without forceMetadataCleanup, preserves metadata on cloud failure, and spares active/extended files', async () => {
      Object.assign(process.env, r2StagingEnv);
      const now = new Date('2026-12-31T15:00:00.000Z');
      const past = new Date('2026-12-31T12:00:00.000Z');
      const future = new Date('2027-01-01T12:00:00.000Z');

      const r2ExpiredFile = makeReportFileDoc({ key: 'reports/exp-r2.pdf', storageProvider: 'r2', storageBucket: 'tms-staging-r2-private', expiresAt: past });
      const r2FailFile = makeReportFileDoc({ key: 'reports/fail-r2.pdf', storageProvider: 'r2', storageBucket: 'tms-staging-r2-private', expiresAt: past });
      const mongoExpiredFile = makeReportFileDoc({ key: 'reports/exp-mongo.pdf', filename: 'exp-mongo.pdf', storageProvider: 'mongodb', storageBucket: null, expiresAt: past });
      const extendedFile = makeReportFileDoc({ key: 'reports/extended.pdf', storageProvider: 'r2', storageBucket: 'tms-staging-r2-private', expiresAt: future });
      const orphanExpiredFile = makeReportFileDoc({ key: 'reports/orphan-r2.pdf', storageProvider: 'r2', storageBucket: 'tms-staging-r2-private', expiresAt: past });

      const makeAudit = (fileRecord) => ({
        _id: new mongoose.Types.ObjectId(),
        fileId: fileRecord._id,
        expiresAt: past,
        cleanupStatus: 'active',
        cleanupError: null,
        save: jest.fn().mockResolvedValue(true),
      });

      const auditR2Ok = makeAudit(r2ExpiredFile);
      const auditR2Fail = makeAudit(r2FailFile);
      const auditMongoOk = makeAudit(mongoExpiredFile);
      const auditExtended = makeAudit(extendedFile);

      const fileMap = new Map([
        [String(r2ExpiredFile._id), r2ExpiredFile],
        [String(r2FailFile._id), r2FailFile],
        [String(mongoExpiredFile._id), mongoExpiredFile],
        [String(extendedFile._id), extendedFile],
      ]);

      const mockR2Send = jest.fn(async (cmd) => {
        if (cmd.input?.Key === 'reports/fail-r2.pdf') {
          throw new Error('R2 transient 500');
        }
        return {};
      });
      setR2ClientOverride({ send: mockR2Send });

      const mongoDeleteSpy = jest.spyOn(FileStorage, 'deleteOne').mockResolvedValue({ deletedCount: 1 });
      const metaDeleteSpy = jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });
      const jobUpdateSpy = jest.spyOn(ExportJob, 'updateMany').mockResolvedValue({ modifiedCount: 1 });
      jest.spyOn(ReportAudit, 'find').mockResolvedValueOnce([auditR2Ok, auditR2Fail, auditMongoOk, auditExtended]);
      jest.spyOn(FileMetadata, 'findById').mockImplementation(async (id) => fileMap.get(String(id)) || null);
      const orphanFindSpy = jest.spyOn(FileMetadata, 'find').mockResolvedValueOnce([orphanExpiredFile]);

      const summary = await cleanupExpiredExports(now);

      expect(summary).toMatchObject({
        processedAudits: 4,
        cleanedAudits: 2,
        failedAudits: 1,
        processedOrphans: 1,
        cleanedOrphans: 1,
        failedOrphans: 0,
        expiredJobsUpdated: 3,
      });

      // Audit states
      expect(auditR2Ok.cleanupStatus).toBe('cleaned');
      expect(auditMongoOk.cleanupStatus).toBe('cleaned');
      expect(auditR2Fail.cleanupStatus).toBe('cleanup_failed');
      expect(auditR2Fail.cleanupError).toContain('Failed to delete file from cloud storage');
      expect(auditExtended.cleanupStatus).toBe('active'); // Untouched!

      // Cloud delete failure did NOT remove FileMetadata (no forceMetadataCleanup)
      const deletedKeys = metaDeleteSpy.mock.calls.map(([filter]) => JSON.stringify(filter));
      expect(deletedKeys.some((k) => k.includes('exp-r2.pdf'))).toBe(true);
      expect(deletedKeys.some((k) => k.includes('exp-mongo.pdf'))).toBe(true);
      expect(deletedKeys.some((k) => k.includes('orphan-r2.pdf'))).toBe(true);
      expect(deletedKeys.some((k) => k.includes('fail-r2.pdf'))).toBe(false);
      expect(deletedKeys.some((k) => k.includes('extended.pdf'))).toBe(false);

      // MongoDB FileStorage deleted strictly for mongo record
      expect(mongoDeleteSpy).toHaveBeenCalledTimes(1);
      expect(mongoDeleteSpy).toHaveBeenCalledWith({ filename: 'exp-mongo.pdf' });

      // Orphan query strictly targeted expired reports excluding handled audit fileIds
      expect(orphanFindSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'reports',
          expiresAt: { $ne: null, $lte: now },
        })
      );

      // Matching ExportJobs updated to expired for the 3 cleaned records
      expect(jobUpdateSpy).toHaveBeenCalledTimes(3);

      // ReportAudit.isExpired virtual works
      const expiredInstance = new ReportAudit({
        reportType: 'revenue',
        requestedBy: new mongoose.Types.ObjectId(),
        expiresAt: past,
      });
      const activeInstance = new ReportAudit({
        reportType: 'revenue',
        requestedBy: new mongoose.Types.ObjectId(),
        expiresAt: future,
      });
      expect(expiredInstance.isExpired).toBe(true);
      expect(activeInstance.isExpired).toBe(false);
    });
  });

  describe('10. Phase 8 — Reminder baseLayout & ScheduledReportScheduler Link Safety', () => {
    const validApiBase = 'https://api-staging.tms.example';

    beforeEach(() => {
      process.env.BASE_URL = validApiBase;
      delete process.env.APP_URL;
      delete process.env.PUBLIC_API_URL;
      delete process.env.API_BASE_URL;
      delete process.env.RENDER_EXTERNAL_URL;
    });

    it('rejects null, undefined, relative, and non-http(s) CTA actionUrl values in reminder baseLayout', () => {
      for (const badUrl of [null, undefined, '', 'null', 'undefined', '/api/files/download/123', 'javascript:alert(1)', 'data:text/html,hi']) {
        const html = renderBaseLayout({ title: 'Reminder', bodyHtml: '<p>Hi</p>', actionUrl: badUrl });
        expect(html).not.toContain('View Details');
        expect(html).not.toContain('javascript:');
        expect(html).not.toContain('href="null"');
      }

      const validHtml = renderBaseLayout({
        title: 'Reminder',
        bodyHtml: '<p>Hi</p>',
        actionUrl: 'https://app-staging.tms.example/payments?x=1&y=2',
        actionText: 'Pay <Now>',
      });
      expect(validHtml).toContain('href="https://app-staging.tms.example/payments?x=1&amp;y=2"');
      expect(validHtml).toContain('Pay &lt;Now&gt;');
    });

    it('ScheduledReportScheduler builds absolute canonical report links and falls back safely without valid fileId', async () => {
      const validFileId = new mongoose.Types.ObjectId('672f00000000000000008002');
      jest.spyOn(reportService, 'generateReport').mockResolvedValue({ table: { rows: [] } });
      const origSendEmail = reminderEmailService.sendEmail;
      const reminderSendSpy = jest.fn().mockResolvedValue({ success: true });
      reminderEmailService.sendEmail = reminderSendSpy;

      try {
        // 1. Valid fileId -> absolute canonical API link
        jest.spyOn(SavedReport, 'find').mockReturnValueOnce(makeSelectChain([
          { _id: 'sr1', name: 'Monthly <b>Rev</b>', reportType: 'revenue', schedule: { format: 'pdf' }, createdBy: { _id: 'u1', email: 'admin@example.test', firstName: 'Amy' } },
        ]));
        jest.spyOn(exportManager, 'export').mockResolvedValueOnce({
          fileId: validFileId,
          downloadUrl: `/api/files/download/${validFileId}`,
        });
        await scheduledReportScheduler._process({});
        expect(reminderSendSpy).toHaveBeenCalledTimes(1);
        expect(reminderSendSpy.mock.calls[0][0].body).toContain(`href="${validApiBase}/api/files/download/${validFileId}"`);
        expect(reminderSendSpy.mock.calls[0][0].body).toContain('Monthly &lt;b&gt;Rev&lt;/b&gt;');

        // 2. Invalid/missing fileId with raw S3 URL -> fallback text, no raw URL leak
        reminderSendSpy.mockClear();
        jest.spyOn(SavedReport, 'find').mockReturnValueOnce(makeSelectChain([
          { _id: 'sr2', name: 'Bad Export', reportType: 'revenue', schedule: { format: 'csv' }, createdBy: { _id: 'u1', email: 'admin@example.test', firstName: 'Amy' } },
        ]));
        jest.spyOn(exportManager, 'export').mockResolvedValueOnce({
          fileId: null,
          downloadUrl: 'https://legacy-bucket.s3.amazonaws.com/reports/secret.csv',
        });
        await scheduledReportScheduler._process({});
        expect(reminderSendSpy).toHaveBeenCalledTimes(1);
        const badBody = reminderSendSpy.mock.calls[0][0].body;
        expect(badBody).not.toContain('<a href=');
        expect(badBody).not.toContain('amazonaws.com');
        expect(badBody).toContain('currently unavailable');
      } finally {
        reminderEmailService.sendEmail = origSendEmail;
      }
    });
  });

  describe('11. Phase 9 — Explicit Staging Storage Configuration Enforcement', () => {
    it('rejects unset STORAGE_PROVIDER in staging across validateStagingStorageConfig, validateEnv, resolveActiveUploadTarget, and uploadFileBuffer', async () => {
      const stagingBase = {
        NODE_ENV: 'development',
        APP_ENV: 'staging',
        STAGING_ALLOW_MONGO_STORAGE: 'true',
        R2_ACCOUNT_ID: 'cfacct123456',
        R2_BUCKET_NAME: 'tms-staging-r2-private',
        R2_ACCESS_KEY_ID: 'r2_test_access_key_placeholder',
        R2_SECRET_ACCESS_KEY: 'r2_test_secret_key_placeholder',
        AWS_S3_BUCKET_NAME: 'legacy-s3-bucket',
        AWS_ACCESS_KEY_ID: 's3_test_access_key_placeholder',
        AWS_SECRET_ACCESS_KEY: 's3_test_secret_key_placeholder',
      };

      storageConfig.isProduction = false;
      storageConfig.allowLocalStorage = true;

      // 1. Validator throws when STORAGE_PROVIDER is missing
      expect(() => validateStagingStorageConfig(stagingBase)).toThrow(
        /STAGING STORAGE CONFIGURATION ERROR.*STORAGE_PROVIDER/i
      );

      // 2. validateEnv fails fast at startup when APP_ENV=staging and STORAGE_PROVIDER is unset
      Object.assign(process.env, stagingBase, {
        MONGODB_URI: 'mongodb://127.0.0.1:27017/tms-phase9-test',
        JWT_SECRET: 'phase9-test-secret',
        EMAIL_ENABLED: 'false',
      });
      delete process.env.STORAGE_PROVIDER;
      expect(() => validateEnv()).toThrow(/STAGING STORAGE CONFIGURATION ERROR.*STORAGE_PROVIDER/i);

      // 3. resolveActiveUploadTarget and uploadFileBuffer never auto-fallback to R2, S3, local disk, or MongoDB
      expect(() => resolveActiveUploadTarget(stagingBase)).toThrow(
        /STAGING STORAGE CONFIGURATION ERROR.*STORAGE_PROVIDER/i
      );
      const propDir = path.join(storageConfig.localPath, 'properties');
      const filesBefore = fs.existsSync(propDir) ? fs.readdirSync(propDir) : [];
      const mongoSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      await expect(
        uploadFileBuffer({
          buffer: Buffer.from('photo-bytes'),
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          category: 'properties',
        })
      ).rejects.toMatchObject({ statusCode: 500 });
      expect(mongoSpy).not.toHaveBeenCalled();
      const filesAfter = fs.existsSync(propDir) ? fs.readdirSync(propDir) : [];
      expect(filesAfter).toEqual(filesBefore);
    });

    it('rejects incomplete R2/S3 config, invalid R2_ACCOUNT_ID alongside R2_ENDPOINT, STORAGE_PROVIDER=local regardless of NODE_ENV, and mongodb without flag', () => {
      // Incomplete R2 config
      expect(() =>
        validateStagingStorageConfig({ APP_ENV: 'staging', STORAGE_PROVIDER: 'r2', R2_ACCOUNT_ID: 'cfacct123456' })
      ).toThrow(/R2_BUCKET_NAME/i);
      expect(() =>
        validateStagingStorageConfig({
          APP_ENV: 'staging',
          STORAGE_PROVIDER: 'r2',
          R2_ACCOUNT_ID: 'bad_account_id!',
          R2_ENDPOINT: 'https://custom.r2.cloudflarestorage.com',
          R2_BUCKET_NAME: 'tms-staging-r2-private',
          R2_ACCESS_KEY_ID: 'key',
          R2_SECRET_ACCESS_KEY: 'secret',
        })
      ).toThrow(/R2_ACCOUNT_ID contains invalid characters/i);

      // Incomplete S3 config
      expect(() =>
        validateStagingStorageConfig({ APP_ENV: 'staging', STORAGE_PROVIDER: 's3', AWS_REGION: 'ap-south-1' })
      ).toThrow(/AWS_S3_BUCKET_NAME/i);

      // STORAGE_PROVIDER=local rejected in staging even when NODE_ENV=development and allowLocalStorage=true
      storageConfig.isProduction = false;
      storageConfig.allowLocalStorage = true;
      const localStagingEnv = { NODE_ENV: 'development', APP_ENV: 'staging', STORAGE_PROVIDER: 'local' };
      expect(() => validateStagingStorageConfig(localStagingEnv)).toThrow(/Unsupported STORAGE_PROVIDER "local"/i);
      expect(() => resolveActiveUploadTarget(localStagingEnv)).toThrow(/Local disk storage is not permitted/i);

      // STORAGE_PROVIDER=mongodb rejected without STAGING_ALLOW_MONGO_STORAGE=true, allowed only with flag
      expect(() =>
        validateStagingStorageConfig({ APP_ENV: 'staging', STORAGE_PROVIDER: 'mongodb' })
      ).toThrow(/STAGING_ALLOW_MONGO_STORAGE=true/i);
      expect(() =>
        resolveActiveUploadTarget({ APP_ENV: 'staging', STORAGE_PROVIDER: 'mongodb' })
      ).toThrow(/STAGING_ALLOW_MONGO_STORAGE=true/i);
      expect(
        validateStagingStorageConfig({
          APP_ENV: 'staging',
          STORAGE_PROVIDER: 'mongodb',
          STAGING_ALLOW_MONGO_STORAGE: 'true',
        })
      ).toBe(true);
      expect(
        resolveActiveUploadTarget({
          APP_ENV: 'staging',
          STORAGE_PROVIDER: 'mongodb',
          STAGING_ALLOW_MONGO_STORAGE: 'true',
        }).provider
      ).toBe('mongodb');

      // Production bypasses staging-only validator (productionSecurityValidator remains separate)
      expect(validateStagingStorageConfig({ APP_ENV: 'production' })).toBe(true);
    });

    it('uploads to R2 when explicitly configured in staging while preserving legacy MongoDB and S3 reads', async () => {
      Object.assign(process.env, r2StagingEnv, {
        AWS_REGION: 'ap-south-1',
        AWS_S3_BUCKET_NAME: 'legacy-s3-bucket',
        AWS_ACCESS_KEY_ID: 's3_test_access_key_placeholder',
        AWS_SECRET_ACCESS_KEY: 's3_test_secret_key_placeholder',
      });
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });
      const realS3Client = getS3Client();
      jest.spyOn(realS3Client, 'send').mockResolvedValue({});

      // 1. Valid explicit R2 upload works
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(null);
      jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => ({
        ...doc,
        _id: new mongoose.Types.ObjectId('672f00000000000000009001'),
        save: jest.fn().mockResolvedValue(true),
      }));
      const uploaded = await uploadFileBuffer({
        buffer: Buffer.from('phase9-r2-bytes'),
        filename: 'phase9.jpg',
        mimeType: 'image/jpeg',
        category: 'properties',
      });
      expect(uploaded.storageProvider).toBe('r2');
      expect(mockR2Send).toHaveBeenCalledTimes(1);

      // 2. Legacy MongoDB read still succeeds while R2 is active
      const mongoDoc = {
        _id: new mongoose.Types.ObjectId('672f00000000000000009002'),
        filename: 'legacy-mongo.webp',
        key: 'properties/legacy-mongo.webp',
        category: 'properties',
        mimeType: 'image/webp',
        storageProvider: 'mongodb',
        storageBucket: null,
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(mongoDoc);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValueOnce({
        filename: 'legacy-mongo.webp',
        mimeType: 'image/webp',
        data: Buffer.from('legacy-mongo-bytes'),
      });
      const mongoRes = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: mongoDoc._id.toString() }, headers: {}, query: {} },
        mongoRes
      );
      expect(mongoRes.statusCode).toBe(200);
      expect(mongoRes.body.toString()).toBe('legacy-mongo-bytes');

      // 3. Verified legacy S3 read still succeeds while R2 is active
      const s3Doc = {
        _id: new mongoose.Types.ObjectId('672f00000000000000009003'),
        filename: 'legacy-s3.webp',
        key: 'properties/legacy-s3.webp',
        category: 'properties',
        mimeType: 'image/webp',
        storageProvider: undefined,
        storageBucket: 'legacy-s3-bucket',
        url: '/api/files/download/legacy-s3',
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(s3Doc);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValueOnce(null);
      const s3Res = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: s3Doc._id.toString() }, headers: {}, query: {} },
        s3Res
      );
      expect(s3Res.statusCode).toBe(302);
      expect(s3Res.redirectUrl).toContain('legacy-s3-bucket');
    });
  });

  describe('12. Phase 10 — Durable Restart Persistence & Storage Recovery', () => {
    it('recovers uploaded R2 file from durable disk fixture after ephemeral uploads wipe, resetStorageClients, and changed env bucket without changing provider identity', async () => {
      const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tms-phase10-fixture-'));
      const fixturePath = path.join(fixtureDir, 'filemetadata.json');
      const propUploadsDir = path.join(storageConfig.localPath, 'properties');

      try {
        // 1. Upload file to original R2 bucket
        Object.assign(process.env, r2StagingEnv);
        const mockR2Send = jest.fn().mockResolvedValue({});
        setR2ClientOverride({ send: mockR2Send });

        const uploadedId = new mongoose.Types.ObjectId('672f0000000000000000a001');
        let persistedRaw = null;
        jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(null);
        jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => {
          persistedRaw = {
            ...doc,
            _id: uploadedId.toString(),
            downloadCount: 0,
            lastAccessedAt: null,
          };
          return {
            ...doc,
            _id: uploadedId,
            save: jest.fn(async function save() {
              persistedRaw.url = this.url;
              return this;
            }),
          };
        });

        const uploaded = await uploadFileBuffer({
          buffer: Buffer.from('durable-r2-content'),
          filename: 'durable.webp',
          mimeType: 'image/webp',
          category: 'properties',
        });

        expect(uploaded.storageProvider).toBe('r2');
        expect(uploaded.storageBucket).toBe('tms-staging-r2-private');

        // Persist metadata durably to disk (NOT an in-memory Map)
        fs.writeFileSync(fixturePath, JSON.stringify(persistedRaw), 'utf8');

        // 2. Simulate full ephemeral container restart: wipe uploads/ + reset client caches + switch env bucket/S3
        fs.rmSync(storageConfig.localPath, { recursive: true, force: true });
        fs.mkdirSync(storageConfig.localPath, { recursive: true });
        resetStorageClients();

        process.env.R2_BUCKET_NAME = 'tms-new-rotated-r2-bucket';
        process.env.AWS_REGION = 'ap-south-1';
        process.env.AWS_S3_BUCKET_NAME = 'unrelated-s3-bucket';
        process.env.AWS_ACCESS_KEY_ID = 's3_test_access_key_placeholder';
        process.env.AWS_SECRET_ACCESS_KEY = 's3_test_secret_key_placeholder';

        // Confirm fresh client instances are created after resetStorageClients()
        const clientAfterReset = getR2Client();
        expect(clientAfterReset).not.toBeNull();
        expect(clientAfterReset).not.toEqual({ send: mockR2Send });

        // 3. Reload metadata solely from disk fixture (zero local uploads present)
        const reloadedRaw = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
        expect(reloadedRaw.storageProvider).toBe('r2');
        expect(reloadedRaw.storageBucket).toBe('tms-staging-r2-private');
        expect(reloadedRaw.key).toBe(uploaded.key);
        expect(fs.existsSync(propUploadsDir)).toBe(false);

        const reloadedDoc = {
          ...reloadedRaw,
          _id: new mongoose.Types.ObjectId(reloadedRaw._id),
          save: jest.fn(async function save() {
            fs.writeFileSync(fixturePath, JSON.stringify({
              ...reloadedRaw,
              downloadCount: this.downloadCount,
              lastAccessedAt: this.lastAccessedAt,
            }), 'utf8');
            return this;
          }),
        };
        jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(reloadedDoc);

        const dlRes = makeMockRes();
        await invokeExpressHandler(
          downloadFile,
          { params: { fileId: reloadedDoc._id.toString() }, headers: {}, query: {} },
          dlRes
        );

        expect(dlRes.statusCode).toBe(302);
        expect(dlRes.redirectUrl).toContain('tms-staging-r2-private');
        expect(dlRes.redirectUrl).not.toContain('tms-new-rotated-r2-bucket');
        expect(dlRes.redirectUrl).not.toContain('unrelated-s3-bucket');
        expect(JSON.parse(fs.readFileSync(fixturePath, 'utf8')).downloadCount).toBe(1);
        expect(fs.readdirSync(storageConfig.localPath)).toEqual([]);
      } finally {
        fs.rmSync(fixtureDir, { recursive: true, force: true });
      }
    });

    it('handles R2/S3 outages gracefully, keeps MongoDB readable when R2 is down, preserves metadata on cloud delete failure with retry, and logs rollback recovery info', async () => {
      Object.assign(process.env, r2StagingEnv, {
        AWS_REGION: 'ap-south-1',
        AWS_S3_BUCKET_NAME: 'legacy-s3-bucket',
        AWS_ACCESS_KEY_ID: 's3_test_access_key_placeholder',
        AWS_SECRET_ACCESS_KEY: 's3_test_secret_key_placeholder',
      });

      // 1. R2 temporarily unavailable -> upload throws 503 (no Mongo/local fallback), legacy Mongo read still works (200)
      const failingR2 = jest.fn().mockRejectedValue(new Error('R2 temporarily down'));
      setR2ClientOverride({ send: failingR2 });
      const mongoWriteSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      await expect(
        uploadFileBuffer({
          buffer: Buffer.from('r2-outage-bytes'),
          filename: 'outage.webp',
          mimeType: 'image/webp',
          category: 'properties',
        })
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(mongoWriteSpy).not.toHaveBeenCalled();

      const legacyMongoDoc = {
        _id: new mongoose.Types.ObjectId('672f0000000000000000a002'),
        filename: 'legacy-ok.webp',
        key: 'properties/legacy-ok.webp',
        category: 'properties',
        mimeType: 'image/webp',
        storageProvider: 'mongodb',
        storageBucket: null,
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(legacyMongoDoc);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValueOnce({
        filename: 'legacy-ok.webp',
        mimeType: 'image/webp',
        data: Buffer.from('mongo-survived-r2-outage'),
      });
      const r2CallsBefore = failingR2.mock.calls.length;
      const mongoRes = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: legacyMongoDoc._id.toString() }, headers: {}, query: {} },
        mongoRes
      );
      expect(mongoRes.statusCode).toBe(200);
      expect(mongoRes.body.toString()).toBe('mongo-survived-r2-outage');
      expect(failingR2.mock.calls.length).toBe(r2CallsBefore);

      // 2. S3 temporarily unavailable -> verified legacy S3 read fails gracefully with 503
      setS3ClientOverride({ send: jest.fn().mockRejectedValue(new Error('S3 timeout')) });
      const legacyS3Doc = {
        _id: new mongoose.Types.ObjectId('672f0000000000000000a003'),
        filename: 'legacy-s3-down.webp',
        key: 'properties/legacy-s3-down.webp',
        category: 'properties',
        mimeType: 'image/webp',
        storageProvider: undefined,
        storageBucket: 'legacy-s3-bucket',
        url: '/api/files/download/legacy-s3-down',
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(legacyS3Doc);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValueOnce(null);
      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: legacyS3Doc._id.toString() }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(legacyS3Doc.downloadCount).toBe(0);

      // 3. Cloud delete failure preserves FileMetadata (502), retry after recovery succeeds
      const metaDelSpy = jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });
      await expect(
        deleteFileFromStorage('properties/retry-me.webp', 'retry-me.webp', {
          storageProvider: 'r2',
          storageBucket: 'tms-staging-r2-private',
        })
      ).rejects.toMatchObject({ statusCode: 502 });
      expect(metaDelSpy).not.toHaveBeenCalled();

      setR2ClientOverride({ send: jest.fn().mockResolvedValue({}) });
      await deleteFileFromStorage('properties/retry-me.webp', 'retry-me.webp', {
        storageProvider: 'r2',
        storageBucket: 'tms-staging-r2-private',
      });
      expect(metaDelSpy).toHaveBeenCalledTimes(1);

      // 4. Failed upload rollback when rollback DeleteObject also fails logs recovery details (provider, bucket, key)
      const consoleErrSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const r2RollbackMock = jest.fn(async (cmd) => {
        if (cmd.constructor.name === 'DeleteObjectCommand') {
          throw new Error('Rollback delete unreachable');
        }
        return {};
      });
      setR2ClientOverride({ send: r2RollbackMock });
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(null);
      jest.spyOn(FileMetadata, 'create').mockRejectedValueOnce(new Error('DB write outage'));

      await expect(
        uploadFileBuffer({
          buffer: Buffer.from('rollback-recovery-bytes'),
          filename: 'rollback.webp',
          mimeType: 'image/webp',
          category: 'properties',
        })
      ).rejects.toMatchObject({ statusCode: 500 });

      const loggedErrors = consoleErrSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(loggedErrors).toContain('[FileService R2 Delete Error]');
      expect(loggedErrors).toContain('bucket=tms-staging-r2-private');
      expect(loggedErrors).toContain('key=properties/');
    });

    it('reports activeUploadProvider as unconfigured in getStorageHealthDiagnostics when APP_ENV=staging and STORAGE_PROVIDER is unset', () => {
      const diag = getStorageHealthDiagnostics({
        NODE_ENV: 'development',
        APP_ENV: 'staging',
        R2_ACCOUNT_ID: 'cfacct123456',
        R2_BUCKET_NAME: 'tms-staging-r2-private',
        R2_ACCESS_KEY_ID: 'r2_test_access_key_placeholder',
        R2_SECRET_ACCESS_KEY: 'r2_test_secret_key_placeholder',
      });
      expect(diag.activeUploadProvider).toBe('unconfigured');
      expect(diag.r2ReadReady).toBe(true);
    });
  });

  describe('13. Phase 11 — Regression Coverage Gap-Fill (Categories A & E)', () => {
    it('routes explicit STORAGE_PROVIDER=s3 uploads strictly to S3 even when R2 credentials exist (zero R2/Mongo writes)', async () => {
      Object.assign(process.env, r2StagingEnv, {
        STORAGE_PROVIDER: 's3',
        AWS_REGION: 'ap-south-1',
        AWS_S3_BUCKET_NAME: 'tms-explicit-s3-bucket',
        AWS_ACCESS_KEY_ID: 's3_test_access_key_placeholder',
        AWS_SECRET_ACCESS_KEY: 's3_test_secret_key_placeholder',
      });

      const mockR2Send = jest.fn().mockResolvedValue({});
      const mockS3Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });
      setS3ClientOverride({ send: mockS3Send });

      const mongoWriteSpy = jest.spyOn(FileStorage, 'findOneAndUpdate');
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(null);
      jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => ({
        ...doc,
        _id: new mongoose.Types.ObjectId('672f0000000000000000c001'),
        save: jest.fn().mockResolvedValue(true),
      }));

      const uploaded = await uploadFileBuffer({
        buffer: Buffer.from('%PDF-1.4 explicit-s3'),
        filename: 'explicit-s3-lease.pdf',
        mimeType: 'application/pdf',
        category: 'leases',
      });

      expect(uploaded.storageProvider).toBe('s3');
      expect(uploaded.storageBucket).toBe('tms-explicit-s3-bucket');
      expect(uploaded.storageRegion).toBe('ap-south-1');
      expect(uploaded.url).toBe('/api/files/download/672f0000000000000000c001');
      expect(mockS3Send).toHaveBeenCalledTimes(1);
      expect(mockS3Send.mock.calls[0][0].input.Bucket).toBe('tms-explicit-s3-bucket');
      expect(mockR2Send).not.toHaveBeenCalled();
      expect(mongoWriteSpy).not.toHaveBeenCalled();
    });

    it('supports property video R2 upload/download and enforces sender/receiver vs rival auth on chat attachments', async () => {
      Object.assign(process.env, r2StagingEnv);
      const mockR2Send = jest.fn().mockResolvedValue({});
      setR2ClientOverride({ send: mockR2Send });

      const senderId = new mongoose.Types.ObjectId('672f0000000000000000c011');
      const receiverId = new mongoose.Types.ObjectId('672f0000000000000000c012');
      const rivalId = new mongoose.Types.ObjectId('672f0000000000000000c013');
      const videoId = new mongoose.Types.ObjectId('672f0000000000000000c021');
      const chatId = new mongoose.Types.ObjectId('672f0000000000000000c022');

      // 1. Property video (video/mp4) uploads to R2 and downloads publicly
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(null);
      jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => ({
        ...doc,
        _id: videoId,
        save: jest.fn().mockResolvedValue(true),
      }));
      const videoRec = await uploadFileBuffer({
        buffer: Buffer.from('mp4-video-bytes'),
        filename: 'walkthrough.mp4',
        mimeType: 'video/mp4',
        category: 'properties',
      });
      expect(videoRec.storageProvider).toBe('r2');
      expect(videoRec.mimeType).toBe('video/mp4');
      expect(videoRec.key).toMatch(/^properties\/properties-.*\.mp4$/);

      setR2ClientOverride(undefined);
      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce({
        ...videoRec,
        _id: videoId,
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      });
      const videoRes = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: videoId.toString() }, headers: {}, query: {} },
        videoRes
      );
      expect(videoRes.statusCode).toBe(302);
      expect(videoRes.redirectUrl).toContain('tms-staging-r2-private');

      // 2. Chat attachment uploads to R2; sender & receiver allowed (302), rival denied (403)
      setR2ClientOverride({ send: mockR2Send });
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(null);
      jest.spyOn(FileMetadata, 'create').mockImplementationOnce(async (doc) => ({
        ...doc,
        _id: chatId,
        save: jest.fn().mockResolvedValue(true),
      }));
      const chatRec = await uploadFileBuffer({
        buffer: Buffer.from('%PDF-1.4 chat-doc'),
        filename: 'chat-doc.pdf',
        mimeType: 'application/pdf',
        category: 'chat',
        uploaderId: senderId,
      });
      expect(chatRec.storageProvider).toBe('r2');
      expect(chatRec.url).toBe(`/api/files/download/${chatId}`);

      setR2ClientOverride(undefined);
      const storedChatDoc = {
        ...chatRec,
        _id: chatId,
        uploader: senderId,
        downloadCount: 0,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(storedChatDoc);
      jest.spyOn(User, 'findById').mockImplementation((id) =>
        makeSelectChain({ _id: id, email: `${id}@example.test`, role: 'tenant', isActive: true, isSuperAdmin: false })
      );
      jest.spyOn(Tenant, 'find').mockResolvedValue([]);
      jest.spyOn(Message, 'findOne').mockResolvedValue({ sender: senderId, receiver: receiverId });

      const senderRes = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: chatId.toString() }, user: { userId: senderId.toString(), role: 'tenant' }, headers: {}, query: {} },
        senderRes
      );
      expect(senderRes.statusCode).toBe(302);

      const receiverRes = makeMockRes();
      await invokeExpressHandler(
        downloadFile,
        { params: { fileId: chatId.toString() }, user: { userId: receiverId.toString(), role: 'tenant' }, headers: {}, query: {} },
        receiverRes
      );
      expect(receiverRes.statusCode).toBe(302);

      await expect(
        invokeExpressHandler(
          downloadFile,
          { params: { fileId: chatId.toString() }, user: { userId: rivalId.toString(), role: 'tenant' }, headers: {}, query: {} },
          makeMockRes()
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('passes AWS_S3_ENDPOINT and forcePathStyle to S3Client for MinIO and omits them when unset', async () => {
      const baseS3Env = {
        AWS_REGION: 'us-east-1',
        AWS_S3_BUCKET_NAME: 'tms-minio-staging',
        AWS_ACCESS_KEY_ID: 'minio_test_access_key',
        AWS_SECRET_ACCESS_KEY: 'minio_test_secret_key',
      };

      const defaultClient = getS3Client(baseS3Env);
      expect(defaultClient.config.endpoint).toBeUndefined();
      expect(defaultClient.config.forcePathStyle).toBe(false);

      const minioClient = getS3Client({
        ...baseS3Env,
        AWS_S3_ENDPOINT: '  https://minio-staging.onrender.com  ',
        AWS_S3_FORCE_PATH_STYLE: 'true',
      });
      expect(minioClient).not.toBe(defaultClient);
      expect(minioClient.config.forcePathStyle).toBe(true);
      const resolvedEndpoint = await minioClient.config.endpoint();
      expect(`${resolvedEndpoint.protocol}//${resolvedEndpoint.hostname}`).toBe('https://minio-staging.onrender.com');
    });
  });
});
