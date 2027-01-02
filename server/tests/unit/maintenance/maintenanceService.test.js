import { jest, describe, beforeAll, afterAll, beforeEach, it, expect } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';
import mongoose from 'mongoose';
import maintenanceService from '../../../src/services/maintenanceService.js';
import maintenanceRepository from '../../../src/repositories/maintenanceRepository.js';
import storageConfig from '../../../src/platform/config/storage.js';
import { setR2ClientOverride, resetStorageClients } from '../../../src/platform/storage/storageClientFactory.js';
import { downloadFile } from '../../../src/controllers/fileController.js';
import FileMetadata from '../../../src/models/FileMetadata.js';
import Tenant from '../../../src/models/Tenant.js';
import eventBus from '../../../src/platform/events/eventBus.js';
import reminderQueue from '../../../src/modules/reminders/queue/reminderQueue.js';
import NotificationService from '../../../src/services/NotificationService.js';
import User from '../../../src/models/User.js';

describe('Enterprise MaintenanceService Unit Tests', () => {
  let tmpUploadDir;
  let origLocalPath;
  let origAllowLocal;

  beforeAll(() => {
    origLocalPath = storageConfig.localPath;
    origAllowLocal = storageConfig.allowLocalStorage;
    tmpUploadDir = path.join(os.tmpdir(), `tms-maint-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(tmpUploadDir, { recursive: true });
    storageConfig.localPath = tmpUploadDir;
    storageConfig.allowLocalStorage = true;
  });

  afterAll(() => {
    storageConfig.localPath = origLocalPath;
    storageConfig.allowLocalStorage = origAllowLocal;
    if (fs.existsSync(tmpUploadDir)) {
      fs.rmSync(tmpUploadDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe('validateRequest()', () => {
    it('should pass validation for valid ticket payload', () => {
      const validPayload = {
        title: 'Leaking Pipe',
        description: 'Water dripping under sink',
        category: 'plumbing',
        priority: 'high'
      };
      const res = maintenanceService.validateRequest(validPayload);
      expect(res.isValid).toBe(true);
      expect(res.errors.length).toBe(0);
    });

    it('should fail validation when required fields are missing', () => {
      const invalidPayload = {
        title: '',
        description: '   ',
      };
      const res = maintenanceService.validateRequest(invalidPayload);
      expect(res.isValid).toBe(false);
      expect(res.errors).toContain('Title is required');
      expect(res.errors).toContain('Description is required');
      expect(res.errors).toContain('Category is required');
      expect(res.errors).toContain('Priority is required');
    });
  });

  describe('createRequest() Emergency vs Standard Workflow', () => {
    it('should trigger Emergency workflow when priority is emergency', async () => {
      const mockTicket = {
        _id: 'ticket123',
        title: 'Gas Leak',
        category: 'hvac',
        priority: 'emergency',
        property: 'prop456',
        requestedVisitDate: '2026-08-10',
        requestedTimeSlot: 'morning'
      };

      jest.spyOn(maintenanceRepository, 'create').mockResolvedValue(mockTicket);
      jest.spyOn(User, 'find').mockReturnValue({ lean: jest.fn().mockResolvedValue([{ _id: 'mgr999', email: 'mgr@test.com' }]) });
      jest.spyOn(reminderQueue, 'enqueueReminder').mockResolvedValue({ success: true });
      jest.spyOn(NotificationService, 'notify').mockResolvedValue({ success: true });
      jest.spyOn(eventBus, 'publish').mockResolvedValue(true);

      const userContext = { userId: 'usr111', email: 'tenant@test.com' };
      const reqMeta = { ip: '192.168.1.1', userAgent: 'Jest Test' };

      const result = await maintenanceService.createRequest(
        {
          title: 'Gas Leak',
          description: 'Strong smell of gas',
          category: 'hvac',
          priority: 'emergency',
          requestedVisitDate: '2026-08-10',
          requestedTimeSlot: 'morning'
        },
        userContext,
        reqMeta
      );

      expect(result).toEqual(mockTicket);
      expect(eventBus.publish).toHaveBeenCalledWith('maintenance.emergency.created', expect.objectContaining({
        ticketId: 'ticket123',
        priority: 'emergency'
      }));
      expect(eventBus.publish).toHaveBeenCalledWith('maintenance.visit.requested', expect.objectContaining({
        ticketId: 'ticket123',
        requestedTimeSlot: 'morning'
      }));
      expect(reminderQueue.enqueueReminder).toHaveBeenCalledWith(expect.objectContaining({
        recipientId: 'usr111',
        entityType: 'Maintenance',
        metadata: expect.objectContaining({ slaMinutes: 30 })
      }));
      expect(NotificationService.notify).toHaveBeenCalledWith(expect.objectContaining({
        event: 'emergency_created',
        priority: 'high'
      }));
    });
  });

  describe('uploadAttachments()', () => {
    it('should throw error when max file count (10) is exceeded', async () => {
      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue({
        _id: 'ticket123',
        attachments: new Array(8).fill({ url: 'file' })
      });

      const files = [
        { originalname: '1.jpg', size: 1000, mimetype: 'image/jpeg', buffer: Buffer.from('a') },
        { originalname: '2.jpg', size: 1000, mimetype: 'image/jpeg', buffer: Buffer.from('b') },
        { originalname: '3.jpg', size: 1000, mimetype: 'image/jpeg', buffer: Buffer.from('c') }
      ];

      await expect(maintenanceService.uploadAttachments('ticket123', files)).rejects.toThrow(
        'Maximum 10 attachments allowed per maintenance request'
      );
    });

    it('should throw error when file exceeds 20MB limit', async () => {
      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue({
        _id: 'ticket123',
        attachments: []
      });

      const largeFile = [
        { originalname: 'big_video.mp4', size: 25 * 1024 * 1024, mimetype: 'video/mp4', buffer: Buffer.from('a') }
      ];

      await expect(maintenanceService.uploadAttachments('ticket123', largeFile)).rejects.toThrow(
        "File 'big_video.mp4' exceeds 20MB limit"
      );
    });

    it('should successfully upload file via unified uploadFileBuffer and append metadata', async () => {
      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue({
        _id: '507f1f77bcf86cd799439012',
        attachments: []
      });
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (doc) => ({
        ...doc,
        _id: '507f1f77bcf86cd799439099',
        save: jest.fn().mockResolvedValue(true)
      }));
      jest.spyOn(maintenanceRepository, 'appendAttachment').mockResolvedValue({ _id: '507f1f77bcf86cd799439012' });
      jest.spyOn(eventBus, 'publish').mockResolvedValue(true);

      const files = [
        { originalname: 'photo.jpg', size: 500000, mimetype: 'image/jpeg', buffer: Buffer.from('img') }
      ];

      await maintenanceService.uploadAttachments('507f1f77bcf86cd799439012', files);

      expect(FileMetadata.create).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'maintenance',
          mimeType: 'image/jpeg',
          relatedModel: 'Maintenance'
        })
      );
      expect(maintenanceRepository.appendAttachment).toHaveBeenCalledWith(
        '507f1f77bcf86cd799439012',
        expect.objectContaining({
          fileId: '507f1f77bcf86cd799439099',
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          url: '/api/files/download/507f1f77bcf86cd799439099'
        })
      );
      expect(eventBus.publish).toHaveBeenCalledWith('maintenance.attachment.uploaded', expect.objectContaining({
        ticketId: '507f1f77bcf86cd799439012',
        fileCount: 1
      }));
    });

    it('should roll back newly uploaded files if a later file fails in uploadAttachments batch', async () => {
      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue({
        _id: '507f1f77bcf86cd799439012',
        attachments: []
      });
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create')
        .mockImplementationOnce(async (doc) => ({
          ...doc,
          _id: '507f1f77bcf86cd799439101',
          save: jest.fn().mockResolvedValue(true)
        }))
        .mockRejectedValueOnce(new Error('Second file metadata failed'));
      const metaDelSpy = jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ deletedCount: 1 });
      const appendSpy = jest.spyOn(maintenanceRepository, 'appendAttachment').mockResolvedValue({});

      const files = [
        { originalname: 'first.jpg', size: 1000, mimetype: 'image/jpeg', buffer: Buffer.from('first') },
        { originalname: 'second.jpg', size: 1000, mimetype: 'image/jpeg', buffer: Buffer.from('second') }
      ];

      await expect(maintenanceService.uploadAttachments('507f1f77bcf86cd799439012', files)).rejects.toThrow();
      expect(appendSpy).not.toHaveBeenCalled();
      expect(metaDelSpy).toHaveBeenCalled();
    });

    it('should reject partial URLs and missing FileMetadata (409) in deleteAttachment without silent swallow', async () => {
      const attId = '507f1f77bcf86cd799439201';
      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue({
        _id: '507f1f77bcf86cd799439012',
        attachments: [{ fileId: attId, url: `/api/files/download/${attId}`, filename: 'est.pdf' }]
      });
      const repoDelSpy = jest.spyOn(maintenanceRepository, 'deleteAttachment').mockResolvedValue({});

      await expect(
        maintenanceService.deleteAttachment('507f1f77bcf86cd799439012', attId)
      ).rejects.toMatchObject({ statusCode: 404 });

      jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce(null);
      await expect(
        maintenanceService.deleteAttachment('507f1f77bcf86cd799439012', `/api/files/download/${attId}`, attId)
      ).rejects.toMatchObject({ statusCode: 409 });

      expect(repoDelSpy).not.toHaveBeenCalled();
    });

    it('should keep maintenance photo, voice note, and attachment accessible from R2 after restart using durable JSON fixture', async () => {
      const origEnv = { ...process.env };
      const origIsProd = storageConfig.isProduction;
      const origAllowLocal = storageConfig.allowLocalStorage;
      const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tms-maint-restart-'));
      const fixturePath = path.join(fixtureDir, 'maint-fixture.json');

      try {
        process.env.NODE_ENV = 'production';
        process.env.APP_ENV = 'staging';
        process.env.STORAGE_PROVIDER = 'r2';
        process.env.R2_ACCOUNT_ID = 'cfacct123456';
        process.env.R2_BUCKET_NAME = 'tms-maint-r2-original';
        process.env.R2_ACCESS_KEY_ID = 'r2_test_access_key_placeholder';
        process.env.R2_SECRET_ACCESS_KEY = 'r2_test_secret_key_placeholder';
        storageConfig.isProduction = true;
        storageConfig.allowLocalStorage = false;

        const mockR2Send = jest.fn().mockResolvedValue({});
        setR2ClientOverride({ send: mockR2Send });

        const requesterId = new mongoose.Types.ObjectId('672f0000000000000000b001');
        const ticketId = new mongoose.Types.ObjectId('672f0000000000000000b002');
        const persistedMeta = [];
        const persistedAttachments = [];

        jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue({
          _id: ticketId,
          requestedBy: requesterId,
          attachments: [],
        });
        jest.spyOn(maintenanceRepository, 'appendAttachment').mockImplementation(async (_id, att) => {
          persistedAttachments.push({ ...att, fileId: att.fileId.toString() });
          return att;
        });
        jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
        jest.spyOn(FileMetadata, 'create').mockImplementation(async (doc) => {
          const id = new mongoose.Types.ObjectId();
          const raw = { ...doc, _id: id.toString(), downloadCount: 0, lastAccessedAt: null };
          persistedMeta.push(raw);
          return {
            ...doc,
            _id: id,
            save: jest.fn(async function save() {
              raw.url = this.url;
              return this;
            }),
          };
        });
        jest.spyOn(eventBus, 'publish').mockResolvedValue(true);

        const files = [
          { originalname: 'leak.jpg', size: 512, mimetype: 'image/jpeg', buffer: Buffer.from('photo-bytes') },
          { originalname: 'note.mp3', size: 512, mimetype: 'audio/mpeg', buffer: Buffer.from('voice-bytes') },
          { originalname: 'quote.pdf', size: 512, mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.4') },
        ];
        await maintenanceService.uploadAttachments(ticketId.toString(), files);

        // Save both FileMetadata and Maintenance attachments durably to disk
        fs.writeFileSync(fixturePath, JSON.stringify({ meta: persistedMeta, attachments: persistedAttachments }), 'utf8');

        // Simulate restart: wipe ephemeral uploads dir, reset storage clients, rotate active R2 bucket
        fs.rmSync(tmpUploadDir, { recursive: true, force: true });
        fs.mkdirSync(tmpUploadDir, { recursive: true });
        resetStorageClients();
        process.env.R2_BUCKET_NAME = 'tms-maint-r2-rotated';

        const reloaded = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
        expect(reloaded.meta).toHaveLength(3);
        expect(reloaded.attachments).toHaveLength(3);
        expect(fs.readdirSync(tmpUploadDir)).toEqual([]);

        jest.spyOn(User, 'findById').mockImplementation((id) => {
          const chain = {
            select: jest.fn(() => chain),
            lean: jest.fn(async () => ({ _id: id, email: 'req@example.test', role: 'tenant', isActive: true })),
            then: (res, rej) => Promise.resolve({ _id: id, email: 'req@example.test', role: 'tenant', isActive: true }).then(res, rej),
          };
          return chain;
        });
        jest.spyOn(Tenant, 'find').mockResolvedValue([]);

        for (const rawMeta of reloaded.meta) {
          expect(rawMeta.storageProvider).toBe('r2');
          expect(rawMeta.storageBucket).toBe('tms-maint-r2-original');
          jest.spyOn(FileMetadata, 'findById').mockResolvedValueOnce({
            ...rawMeta,
            _id: new mongoose.Types.ObjectId(rawMeta._id),
            save: jest.fn().mockResolvedValue(true),
          });
          const res = {
            statusCode: 200,
            redirectUrl: null,
            redirect(url) { this.statusCode = 302; this.redirectUrl = url; return this; },
          };
          await new Promise((resolve, reject) => {
            Promise.resolve(
              downloadFile(
                { params: { fileId: rawMeta._id }, user: { userId: requesterId.toString(), role: 'tenant' }, headers: {}, query: {} },
                res,
                (err) => (err ? reject(err) : resolve())
              )
            ).then(resolve, reject);
          });
          expect(res.statusCode).toBe(302);
          expect(res.redirectUrl).toContain('tms-maint-r2-original');
          expect(res.redirectUrl).not.toContain('tms-maint-r2-rotated');
        }
      } finally {
        resetStorageClients();
        process.env = origEnv;
        storageConfig.isProduction = origIsProd;
        storageConfig.allowLocalStorage = origAllowLocal;
        fs.rmSync(fixtureDir, { recursive: true, force: true });
      }
    });
  });
});
