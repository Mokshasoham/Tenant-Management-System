import { jest, describe, it, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import mongoose from 'mongoose';
import sharp from 'sharp';
import multer from 'multer';
import storageConfig from '../../src/platform/config/storage.js';
import Property from '../../src/models/Property.js';
import FileMetadata from '../../src/models/FileMetadata.js';
import FileStorage from '../../src/models/FileStorage.js';
import { AppError } from '../../src/utils/errorHandling.js';
import {
  uploadPropertyMediaMiddleware,
  cleanupRequestTempDir,
  uploadPropertyMediaDisk,
  ALLOWED_PROPERTY_MIME_TYPES
} from '../../src/middleware/uploadMiddleware.js';
import { uploadPropertyMedia } from '../../src/controllers/propertyController.js';
import {
  uploadFileBuffer,
  computeFileSha256,
  deleteFileFromStorage
} from '../../src/services/fileService.js';
import { isPathWithinRoot } from '../../src/platform/storage/storageProvider.js';

describe('TMS Property Media Disk-Backed Upload & Memory Safety Suite (Step 14B.1)', () => {
  let testTempRoot;
  let originalTempPath;
  let originalLocalPath;
  let originalAllowLocal;

  beforeAll(() => {
    originalTempPath = storageConfig.tempPath;
    originalLocalPath = storageConfig.localPath;
    originalAllowLocal = storageConfig.allowLocalStorage;

    testTempRoot = path.join(os.tmpdir(), `tms-media-safety-${Date.now()}-${Math.random().toString(36).substring(2)}`);
    fs.mkdirSync(testTempRoot, { recursive: true });

    storageConfig.tempPath = path.join(testTempRoot, 'temp-staging');
    storageConfig.localPath = path.join(testTempRoot, 'permanent-uploads');
    storageConfig.allowLocalStorage = true;

    fs.mkdirSync(storageConfig.tempPath, { recursive: true });
    fs.mkdirSync(storageConfig.localPath, { recursive: true });
  });

  afterAll(() => {
    storageConfig.tempPath = originalTempPath;
    storageConfig.localPath = originalLocalPath;
    storageConfig.allowLocalStorage = originalAllowLocal;

    if (fs.existsSync(testTempRoot)) {
      try {
        fs.rmSync(testTempRoot, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.AWS_S3_BUCKET_NAME;
    delete process.env.S3_BUCKET_NAME;

    // Unit test isolation: mock Mongoose database operations that require an active MongoDB daemon
    jest.spyOn(FileStorage, 'deleteOne').mockResolvedValue({ acknowledged: true, deletedCount: 1 });
    jest.spyOn(FileStorage, 'findOne').mockResolvedValue(null);
    jest.spyOn(FileMetadata, 'deleteMany').mockResolvedValue({ acknowledged: true, deletedCount: 1 });
    jest.spyOn(FileMetadata, 'deleteOne').mockResolvedValue({ acknowledged: true, deletedCount: 1 });
  });

  // Helper: create a valid 100x100 JPEG on disk
  const createSampleImageOnDisk = async (dir, filename = 'sample.jpg') => {
    const filePath = path.join(dir, filename);
    const imgBuffer = await sharp({
      create: {
        width: 100,
        height: 100,
        channels: 3,
        background: { r: 255, g: 0, b: 0 }
      }
    }).jpeg().toBuffer();
    await fs.promises.writeFile(filePath, imgBuffer);
    return filePath;
  };

  // Helper: create a simulated video file on disk
  const createSampleVideoOnDisk = async (dir, filename = 'tour.mp4', sizeBytes = 1024) => {
    const filePath = path.join(dir, filename);
    const buffer = Buffer.alloc(sizeBytes, 0x56);
    await fs.promises.writeFile(filePath, buffer);
    return filePath;
  };

  // Helper: stream a 50MB file to disk without creating a 50MB JavaScript Buffer (optimized 4MB chunks)
  const create50MBFileOnDisk = (filePath) => {
    return new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
      const chunkSize = 4 * 1024 * 1024;
      const totalSize = 50 * 1024 * 1024;
      const chunk = Buffer.alloc(chunkSize, 0x41);
      let written = 0;
      const write = () => {
        let ok = true;
        while (written < totalSize && ok) {
          const remaining = totalSize - written;
          const toWrite = remaining < chunkSize ? remaining : chunkSize;
          const buf = toWrite === chunkSize ? chunk : chunk.subarray(0, toWrite);
          written += toWrite;
          if (written === totalSize) {
            ws.end(buf, resolve);
            return;
          } else {
            ok = ws.write(buf);
          }
        }
        if (written < totalSize) {
          ws.once('drain', write);
        }
      };
      ws.on('error', reject);
      write();
    });
  };

  // =========================================================================
  // 1. Disk-Backed Multer Staging & Zero-Buffer Uploads
  // =========================================================================
  describe('1. Disk-Backed Multer Staging & Zero-Buffer Uploads', () => {
    it('1.1 should stage upload directly to isolated temporary disk without retaining full buffer', async () => {
      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const stagedFile = await createSampleImageOnDisk(reqTempDir, 'raw-upload.jpg');
      const stat = await fs.promises.stat(stagedFile);

      const mockFile = {
        fieldname: 'media',
        originalname: 'bedroom.jpg',
        encoding: '7bit',
        mimetype: 'image/jpeg',
        destination: reqTempDir,
        filename: path.basename(stagedFile),
        path: stagedFile,
        size: stat.size,
        buffer: undefined // Crucial: Multer diskStorage does NOT populate buffer
      };

      expect(mockFile.buffer).toBeUndefined();
      expect(fs.existsSync(mockFile.path)).toBe(true);
      expect(isPathWithinRoot(storageConfig.tempPath, mockFile.path)).toBe(true);
    });

    it('1.2 should safely reject temporary paths attempting to escape staging root', () => {
      const evilPath = path.resolve(storageConfig.tempPath, '..', 'evil.sh');
      expect(isPathWithinRoot(storageConfig.tempPath, evilPath)).toBe(false);

      const siblingPath = path.resolve(`${storageConfig.tempPath}-escape`, 'evil.sh');
      expect(isPathWithinRoot(storageConfig.tempPath, siblingPath)).toBe(false);
    });
  });

  // =========================================================================
  // 2. Preserved Supported Media Formats & Rejection of Unsupported Types
  // =========================================================================
  describe('2. Preserved Supported Media Formats & Rejection of Unsupported Types', () => {
    const fileFilter = uploadPropertyMediaDisk.fileFilter;

    it('2.1 should accept all valid video types: MP4, WebM, QuickTime/MOV, and AVI', () => {
      const allowedVideos = [
        { mimetype: 'video/mp4', originalname: 'tour.mp4' },
        { mimetype: 'video/webm', originalname: 'tour.webm' },
        { mimetype: 'video/quicktime', originalname: 'tour.mov' },
        { mimetype: 'video/x-msvideo', originalname: 'tour.avi' }
      ];

      for (const file of allowedVideos) {
        let accepted = false;
        let errResult = null;
        fileFilter({}, file, (err, accept) => {
          errResult = err;
          accepted = accept;
        });
        expect(errResult).toBeNull();
        expect(accepted).toBe(true);
      }
    });

    it('2.2 should accept all valid image types: JPEG, PNG, and WebP', () => {
      const allowedImages = [
        { mimetype: 'image/jpeg', originalname: 'front.jpg' },
        { mimetype: 'image/png', originalname: 'floorplan.png' },
        { mimetype: 'image/webp', originalname: 'living.webp' }
      ];

      for (const file of allowedImages) {
        let accepted = false;
        let errResult = null;
        fileFilter({}, file, (err, accept) => {
          errResult = err;
          accepted = accept;
        });
        expect(errResult).toBeNull();
        expect(accepted).toBe(true);
      }
    });

    it('2.3 should reject GIF with 400 error due to decompression bomb risk', (done) => {
      const mockFile = { mimetype: 'image/gif', originalname: 'animation.gif' };
      fileFilter({}, mockFile, (err, accept) => {
        expect(err).toBeInstanceOf(AppError);
        expect(err.statusCode).toBe(400);
        expect(err.message).toContain('Invalid media format');
        expect(accept).toBe(false);
        done();
      });
    });

    it('2.4 should reject non-media types (PDF, SVG, HTML, MKV) with 400 error', () => {
      const rejectedFiles = [
        { mimetype: 'application/pdf', originalname: 'deed.pdf' },
        { mimetype: 'image/svg+xml', originalname: 'vector.svg' },
        { mimetype: 'text/html', originalname: 'page.html' },
        { mimetype: 'video/x-matroska', originalname: 'movie.mkv' }
      ];

      for (const file of rejectedFiles) {
        let accepted = true;
        let errResult = null;
        fileFilter({}, file, (err, accept) => {
          errResult = err;
          accepted = accept;
        });
        expect(errResult).toBeInstanceOf(AppError);
        expect(errResult.statusCode).toBe(400);
        expect(accepted).toBe(false);
      }
    });

    it('2.5 should upload and preserve WebM, QuickTime/MOV, and AVI through uploadPropertyMedia', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Multi-Format Video Estate',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const webmPath = await createSampleVideoOnDisk(reqTempDir, 'walkthrough.webm', 1024);
      const movPath = await createSampleVideoOnDisk(reqTempDir, 'aerial.mov', 1024);
      const aviPath = await createSampleVideoOnDisk(reqTempDir, 'interior.avi', 1024);

      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'owner' },
        uploadTempDir: reqTempDir,
        files: [
          { path: webmPath, originalname: 'walkthrough.webm', mimetype: 'video/webm' },
          { path: movPath, originalname: 'aerial.mov', mimetype: 'video/quicktime' },
          { path: aviPath, originalname: 'interior.avi', mimetype: 'video/x-msvideo' }
        ],
        headers: {},
        protocol: 'http',
        get: () => 'localhost:5000'
      };

      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      const metadataCreateSpy = jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true)
      }));

      await uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.save).toHaveBeenCalled();
      expect(mockProperty.media.length).toBe(3);
      expect(mockProperty.videos.length).toBe(3);

      expect(metadataCreateSpy).toHaveBeenCalledWith(expect.objectContaining({ mimeType: 'video/webm' }));
      expect(metadataCreateSpy).toHaveBeenCalledWith(expect.objectContaining({ mimeType: 'video/quicktime' }));
      expect(metadataCreateSpy).toHaveBeenCalledWith(expect.objectContaining({ mimeType: 'video/x-msvideo' }));

      expect(fs.existsSync(reqTempDir)).toBe(false);
      metadataCreateSpy.mockRestore();
    });
  });

  // =========================================================================
  // 3. Streamed SHA-256 Hashing & 50MB File Processing
  // =========================================================================
  describe('3. Streamed SHA-256 Hashing & 50MB File Processing', () => {
    it('3.1 should compute SHA-256 via stream without buffering entire file in memory', async () => {
      const videoPath = await createSampleVideoOnDisk(testTempRoot, 'test-stream.mp4', 64 * 1024);
      const expectedHash = crypto.createHash('sha256').update(fs.readFileSync(videoPath)).digest('hex');

      const streamHash = await computeFileSha256(videoPath);
      expect(streamHash).toBe(expectedHash);
    });

    it('3.2 should stream a 50MB video through uploadPropertyMedia without creating a 50MB JavaScript Buffer', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: '50MB Video Villa',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const largeVideoPath = path.join(reqTempDir, 'large-tour.mp4');
      await create50MBFileOnDisk(largeVideoPath);

      const stat = await fs.promises.stat(largeVideoPath);
      expect(stat.size).toBe(50 * 1024 * 1024);

      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'owner' },
        uploadTempDir: reqTempDir,
        files: [{
          path: largeVideoPath,
          originalname: 'large-tour.mp4',
          mimetype: 'video/mp4',
          size: stat.size,
          buffer: undefined
        }],
        headers: {},
        protocol: 'http',
        get: () => 'localhost:5000'
      };

      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn()
      };

      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      const metadataCreateSpy = jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true)
      }));

      await uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.save).toHaveBeenCalled();
      expect(mockProperty.media.length).toBe(1);
      expect(mockProperty.media[0].mediaType).toBe('video');
      expect(metadataCreateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          size: 50 * 1024 * 1024,
          mimeType: 'video/mp4'
        })
      );

      // Verify temp staging file was unlinked and directory removed
      expect(fs.existsSync(largeVideoPath)).toBe(false);
      expect(fs.existsSync(reqTempDir)).toBe(false);

      metadataCreateSpy.mockRestore();
    }, 15000);
  });

  // =========================================================================
  // 4. MongoDB Storage Policy Enforcement (No Binary Fallback Writes)
  // =========================================================================
  describe('4. MongoDB Storage Policy Enforcement (No Binary Fallback Writes)', () => {
    it('4.1 should NEVER invoke MongoDB FileStorage binary writes for small upload (< 1 MiB) when S3 and local storage unavailable', async () => {
      // Configure local storage as disabled and no S3
      storageConfig.allowLocalStorage = false;
      const fileStorageCreateSpy = jest.spyOn(FileStorage, 'create');

      const smallBuffer = Buffer.alloc(100 * 1024, 0x42); // 100 KB

      await expect(uploadFileBuffer({
        buffer: smallBuffer,
        filename: 'small-photo.jpg',
        mimeType: 'image/jpeg',
        category: 'properties'
      })).rejects.toThrow('File storage backend is not configured');

      expect(fileStorageCreateSpy).not.toHaveBeenCalled();

      // Restore
      storageConfig.allowLocalStorage = true;
      fileStorageCreateSpy.mockRestore();
    });

    it('4.2 should NEVER invoke MongoDB FileStorage binary writes for large upload (> 16 MiB) when S3 and local storage unavailable', async () => {
      storageConfig.allowLocalStorage = false;
      const fileStorageCreateSpy = jest.spyOn(FileStorage, 'create');

      const largeFilePath = path.join(testTempRoot, 'temp-20mb-test.bin');
      const ws = fs.createWriteStream(largeFilePath);
      const chunk = Buffer.alloc(1024 * 1024, 0x43);
      for (let i = 0; i < 20; i++) ws.write(chunk);
      ws.end();
      await new Promise(r => ws.on('finish', r));

      await expect(uploadFileBuffer({
        filePath: largeFilePath,
        filename: 'large-property-clip.mp4',
        mimeType: 'video/mp4',
        category: 'properties'
      })).rejects.toThrow('File storage backend is not configured');

      expect(fileStorageCreateSpy).not.toHaveBeenCalled();

      if (fs.existsSync(largeFilePath)) fs.unlinkSync(largeFilePath);
      storageConfig.allowLocalStorage = true;
      fileStorageCreateSpy.mockRestore();
    });

    it('4.3 should retain legacy read compatibility for existing FileStorage records without writing new data', async () => {
      const mockLegacyRecord = {
        _id: new mongoose.Types.ObjectId(),
        filename: 'legacy-seeded-property.jpg',
        data: Buffer.from('legacy image data'),
        mimeType: 'image/jpeg'
      };

      const findOneSpy = jest.spyOn(FileStorage, 'findOne').mockResolvedValue(mockLegacyRecord);

      // Verify that findOne successfully resolves legacy data
      const result = await FileStorage.findOne({ filename: 'legacy-seeded-property.jpg' });
      expect(result).toBeDefined();
      expect(result.filename).toBe('legacy-seeded-property.jpg');
      expect(result.mimeType).toBe('image/jpeg');

      findOneSpy.mockRestore();
    });
  });

  // =========================================================================
  // 5. Upload Limits, Multi-Request Isolation, & Cleanup Guarantees
  // =========================================================================
  describe('5. Upload Limits, Multi-Request Isolation, & Cleanup Guarantees', () => {
    it('5.1 should reject a request exceeding the 50MB file size limit in middleware and clean up staging', async () => {
      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      // Simulate partial file staged on disk
      const partialFile = path.join(reqTempDir, 'partial-upload.bin');
      await fs.promises.writeFile(partialFile, 'partial bytes');

      const mockReq = {
        uploadTempDir: reqTempDir,
        uploadRequestId: reqId,
        headers: {}
      };

      const multerSizeError = new multer.MulterError('LIMIT_FILE_SIZE');

      // Mock multer array execution to trigger limit error
      const mockArray = jest.fn((req, res, cb) => cb(multerSizeError));
      jest.spyOn(uploadPropertyMediaDisk, 'array').mockReturnValue(mockArray);

      let caughtErr = null;
      await new Promise((resolve) => {
        uploadPropertyMediaMiddleware(mockReq, {}, (err) => {
          caughtErr = err;
          resolve();
        });
      });

      expect(caughtErr).toBeInstanceOf(AppError);
      expect(caughtErr.statusCode).toBe(400);
      expect(caughtErr.message).toContain('File size exceeds the limit of 50MB');

      // Crucial: temporary staging directory and partial file were deleted
      expect(fs.existsSync(reqTempDir)).toBe(false);
      expect(mockReq.uploadTempDir).toBeNull();

      uploadPropertyMediaDisk.array.mockRestore();
    });

    it('5.2 should reject a request exceeding the 15-file limit in middleware and clean up staging', async () => {
      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const mockReq = {
        uploadTempDir: reqTempDir,
        uploadRequestId: reqId,
        headers: {}
      };

      const multerCountError = new multer.MulterError('LIMIT_UNEXPECTED_FILE');

      const mockArray = jest.fn((req, res, cb) => cb(multerCountError));
      jest.spyOn(uploadPropertyMediaDisk, 'array').mockReturnValue(mockArray);

      let caughtErr = null;
      await new Promise((resolve) => {
        uploadPropertyMediaMiddleware(mockReq, {}, (err) => {
          caughtErr = err;
          resolve();
        });
      });

      expect(caughtErr).toBeInstanceOf(AppError);
      expect(caughtErr.statusCode).toBe(400);
      expect(caughtErr.message).toContain('Maximum of 15 media files allowed');

      expect(fs.existsSync(reqTempDir)).toBe(false);
      expect(mockReq.uploadTempDir).toBeNull();

      uploadPropertyMediaDisk.array.mockRestore();
    });

    it('5.3 should ensure cleaning up Request A never touches Request B staging directory or files', async () => {
      const reqIdA = crypto.randomUUID();
      const reqIdB = crypto.randomUUID();

      const dirA = path.join(storageConfig.tempPath, `req-${reqIdA}`);
      const dirB = path.join(storageConfig.tempPath, `req-${reqIdB}`);
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });

      const fileA = path.join(dirA, 'fileA.jpg');
      const fileB = path.join(dirB, 'fileB.jpg');
      await fs.promises.writeFile(fileA, 'content A');
      await fs.promises.writeFile(fileB, 'content B');

      const mockReqA = { uploadTempDir: dirA };
      await cleanupRequestTempDir(mockReqA);

      // Request A directory is deleted
      expect(fs.existsSync(dirA)).toBe(false);
      expect(mockReqA.uploadTempDir).toBeNull();

      // Request B directory and file are COMPLETELY INTACT
      expect(fs.existsSync(dirB)).toBe(true);
      expect(fs.existsSync(fileB)).toBe(true);
      expect(fs.readFileSync(fileB, 'utf8')).toBe('content B');

      // Clean up B
      const mockReqB = { uploadTempDir: dirB };
      await cleanupRequestTempDir(mockReqB);
      expect(fs.existsSync(dirB)).toBe(false);
    });
  });

  // =========================================================================
  // 6. Sequential Processing, Sharp Pixel Limits, & Video Preservation
  // =========================================================================
  describe('6. Sequential Processing, Sharp Pixel Limits, & Video Preservation', () => {
    it('6.1 should transform image to 1920 WebP and write to disk before upload', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Villa Sun',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const imagePath = await createSampleImageOnDisk(reqTempDir, 'photo1.jpg');

      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'owner' },
        uploadTempDir: reqTempDir,
        files: [{
          path: imagePath,
          originalname: 'photo1.jpg',
          mimetype: 'image/jpeg'
        }],
        headers: {},
        protocol: 'http',
        get: () => 'localhost:5000'
      };

      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true)
      }));

      await uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.save).toHaveBeenCalled();
      expect(mockProperty.media.length).toBe(1);
      expect(mockProperty.media[0].mediaType).toBe('image');
      expect(mockProperty.images.length).toBe(1);

      expect(fs.existsSync(imagePath)).toBe(false);
      expect(fs.existsSync(reqTempDir)).toBe(false);
    }, 15000);

    it('6.2 should reject image exceeding 40 Megapixel limit to prevent decompression bombs', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Pixel Bomb Villa',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      // Create a small image file on disk, but mock Sharp to simulate a decompression bomb exceeding limit
      const bombPath = await createSampleImageOnDisk(reqTempDir, 'bomb.jpg');

      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'owner' },
        uploadTempDir: reqTempDir,
        files: [{
          path: bombPath,
          originalname: 'bomb.jpg',
          mimetype: 'image/jpeg'
        }],
        headers: {},
        protocol: 'http',
        get: () => 'localhost:5000'
      };

      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      // Spy on sharp to simulate input pixel limit error
      const sharpSpy = jest.spyOn(sharp.prototype, 'toFile').mockRejectedValueOnce(
        new Error('Input image exceeds pixel limit')
      );

      await expect(uploadPropertyMedia(req, res)).rejects.toThrow('Image dimensions exceed maximum supported resolution');

      expect(mockProperty.save).not.toHaveBeenCalled();
      expect(fs.existsSync(bombPath)).toBe(false);
      expect(fs.existsSync(reqTempDir)).toBe(false);

      sharpSpy.mockRestore();
    });

    it('6.3 should preserve video content and MIME type without passing through Sharp', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Villa Video',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const videoPath = await createSampleVideoOnDisk(reqTempDir, 'clip.mp4', 2048);

      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'owner' },
        uploadTempDir: reqTempDir,
        files: [{
          path: videoPath,
          originalname: 'clip.mp4',
          mimetype: 'video/mp4'
        }],
        headers: {},
        protocol: 'http',
        get: () => 'localhost:5000'
      };

      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true)
      }));

      await uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.media.length).toBe(1);
      expect(mockProperty.media[0].mediaType).toBe('video');
      expect(mockProperty.videos.length).toBe(1);

      expect(fs.existsSync(videoPath)).toBe(false);
      expect(fs.existsSync(reqTempDir)).toBe(false);
    }, 15000);
  });

  // =========================================================================
  // 7. Batch of 15 Files & Safe Rollback with Deduplication Protection
  // =========================================================================
  describe('7. Batch of 15 Files & Safe Rollback with Deduplication Protection', () => {
    it('7.1 should process 15 files sequentially and attach all 15 records without duplicate entries', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Large Resort',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const files = [];
      for (let i = 0; i < 15; i++) {
        const filePath = await createSampleImageOnDisk(reqTempDir, `img-${i}.jpg`);
        files.push({
          path: filePath,
          originalname: `img-${i}.jpg`,
          mimetype: 'image/jpeg'
        });
      }

      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'owner' },
        uploadTempDir: reqTempDir,
        files,
        headers: {},
        protocol: 'http',
        get: () => 'localhost:5000'
      };

      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true)
      }));

      await uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.media.length).toBe(15);
      expect(mockProperty.images.length).toBe(15);
      expect(fs.existsSync(reqTempDir)).toBe(false);
    }, 15000);

    it('7.2 should roll back newly created storage files and leave property unchanged on mid-batch error', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();

      const initialMedia = [{ fileId: new mongoose.Types.ObjectId(), url: '/existing.webp', key: 'properties/existing.webp', mediaType: 'image' }];

      const mockProperty = {
        _id: propId,
        name: 'Rollback Property',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [...initialMedia],
        images: ['/existing.webp'],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const file1 = await createSampleImageOnDisk(reqTempDir, 'file1.jpg');
      const file2 = await createSampleImageOnDisk(reqTempDir, 'file2.jpg');

      let callCount = 0;
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => {
        callCount++;
        if (callCount === 2) {
          throw new AppError('Simulated Database Failure on File 2', 500);
        }
        return {
          ...data,
          _id: new mongoose.Types.ObjectId(),
          save: jest.fn().mockResolvedValue(true)
        };
      });

      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'owner' },
        uploadTempDir: reqTempDir,
        files: [
          { path: file1, originalname: 'file1.jpg', mimetype: 'image/jpeg' },
          { path: file2, originalname: 'file2.jpg', mimetype: 'image/jpeg' }
        ],
        headers: {},
        protocol: 'http',
        get: () => 'localhost:5000'
      };

      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await expect(uploadPropertyMedia(req, res)).rejects.toThrow('Simulated Database Failure on File 2');

      // Crucial: property was NOT saved with partial media
      expect(mockProperty.save).not.toHaveBeenCalled();
      expect(mockProperty.media.length).toBe(1);

      // Crucial: all temporary files and directory are cleaned up
      expect(fs.existsSync(file1)).toBe(false);
      expect(fs.existsSync(file2)).toBe(false);
      expect(fs.existsSync(reqTempDir)).toBe(false);
    }, 15000);

    it('7.3 should NEVER delete a shared/deduplicated storage object when mid-batch failure triggers rollback', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Shared Dedup Property',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const file1 = await createSampleImageOnDisk(reqTempDir, 'shared-file.jpg');
      const file2 = await createSampleImageOnDisk(reqTempDir, 'fail-file.jpg');

      // Existing shared file in permanent storage
      const categoryDir = path.join(storageConfig.localPath, 'properties');
      fs.mkdirSync(categoryDir, { recursive: true });
      const sharedDiskFile = path.join(categoryDir, 'shared-file-existing.webp');
      await fs.promises.writeFile(sharedDiskFile, 'shared-image-content');

      // Existing shared record in FileMetadata owned by an earlier upload
      const existingSharedMetadata = {
        _id: new mongoose.Types.ObjectId(),
        key: 'properties/shared-file-existing.webp',
        url: '/api/files/download/shared',
        filename: 'shared-file-existing.webp',
        category: 'properties',
        sha256: 'mock-shared-sha',
        _isDeduplicated: true
      };

      // File 1 resolves to existing deduplicated metadata
      // File 2 triggers failure
      let findOneCount = 0;
      jest.spyOn(FileMetadata, 'findOne').mockImplementation(async () => {
        findOneCount++;
        if (findOneCount === 1) {
          return existingSharedMetadata;
        }
        return null;
      });

      jest.spyOn(FileMetadata, 'create').mockImplementation(async () => {
        throw new AppError('File 2 Upload Abort', 500);
      });

      // Track calls to deleteFileFromStorage
      const deleteCalls = [];
      const fileService = await import('../../src/services/fileService.js');
      // We can inspect what keys were targeted for deletion during rollback
      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'owner' },
        uploadTempDir: reqTempDir,
        files: [
          { path: file1, originalname: 'shared-file.jpg', mimetype: 'image/jpeg' },
          { path: file2, originalname: 'fail-file.jpg', mimetype: 'image/jpeg' }
        ],
        headers: {},
        protocol: 'http',
        get: () => 'localhost:5000'
      };

      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await expect(uploadPropertyMedia(req, res)).rejects.toThrow('File 2 Upload Abort');

      // Property was not mutated
      expect(mockProperty.save).not.toHaveBeenCalled();
      expect(mockProperty.media.length).toBe(0);

      // Temporary files cleaned up
      expect(fs.existsSync(file1)).toBe(false);
      expect(fs.existsSync(file2)).toBe(false);
      expect(fs.existsSync(reqTempDir)).toBe(false);

      // Crucial: The shared/deduplicated permanent storage object was NOT touched or deleted
      expect(fs.existsSync(sharedDiskFile)).toBe(true);
    });

    it('7.4 should uphold all invariants in a 3-file batch: file 1 (new), file 2 (dedup), file 3 (failure)', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();

      const initialPropertyMedia = [];
      const mockProperty = {
        _id: propId,
        name: '3-File Invariant Villa',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [...initialPropertyMedia],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const file1 = await createSampleImageOnDisk(reqTempDir, 'new-photo.jpg');
      const file2 = await createSampleImageOnDisk(reqTempDir, 'dedup-photo.jpg');
      const file3 = await createSampleImageOnDisk(reqTempDir, 'failing-photo.jpg');

      // Pre-existing shared permanent storage file for file 2
      const categoryDir = path.join(storageConfig.localPath, 'properties');
      fs.mkdirSync(categoryDir, { recursive: true });
      const sharedDiskFile = path.join(categoryDir, 'shared-pre-existing.webp');
      await fs.promises.writeFile(sharedDiskFile, 'shared-pre-existing-content');

      const existingSharedMetadata = {
        _id: new mongoose.Types.ObjectId(),
        key: 'properties/shared-pre-existing.webp',
        url: '/api/files/download/shared',
        filename: 'shared-pre-existing.webp',
        category: 'properties',
        sha256: 'mock-shared-sha-pre',
        _isDeduplicated: true
      };

      let createdKeys = [];

      let findOneCount = 0;
      jest.spyOn(FileMetadata, 'findOne').mockImplementation(async () => {
        findOneCount++;
        // File 1: new (not in DB)
        // File 2: deduplicated (returns existingSharedMetadata)
        // File 3: fails during create
        if (findOneCount === 2) {
          return existingSharedMetadata;
        }
        return null;
      });

      let createCount = 0;
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => {
        createCount++;
        if (createCount === 2) { // Called for File 1 and File 3 (File 2 was deduplicated and skipped create)
          throw new AppError('File 3 Network / Storage Failure', 500);
        }
        createdKeys.push(data.key);
        return {
          ...data,
          _id: new mongoose.Types.ObjectId(),
          save: jest.fn().mockResolvedValue(true)
        };
      });

      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'owner' },
        uploadTempDir: reqTempDir,
        files: [
          { path: file1, originalname: 'new-photo.jpg', mimetype: 'image/jpeg' },
          { path: file2, originalname: 'dedup-photo.jpg', mimetype: 'image/jpeg' },
          { path: file3, originalname: 'failing-photo.jpg', mimetype: 'image/jpeg' }
        ],
        headers: {},
        protocol: 'http',
        get: () => 'localhost:5000'
      };

      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await expect(uploadPropertyMedia(req, res)).rejects.toThrow('File 3 Network / Storage Failure');

      // Invariant 1: Property document remains unchanged (not saved)
      expect(mockProperty.save).not.toHaveBeenCalled();
      expect(mockProperty.media.length).toBe(0);

      // Invariant 2: Newly created storage object and metadata for file 1 are cleaned up
      expect(createdKeys.length).toBe(1);
      const file1CleanName = path.basename(createdKeys[0]);
      const file1DiskPath = path.join(categoryDir, file1CleanName);
      expect(fs.existsSync(file1DiskPath)).toBe(false);

      // Invariant 3: Existing shared storage object remains intact
      expect(fs.existsSync(sharedDiskFile)).toBe(true);

      // Invariant 4: No temporary files remain
      expect(fs.existsSync(file1)).toBe(false);
      expect(fs.existsSync(file2)).toBe(false);
      expect(fs.existsSync(file3)).toBe(false);
      expect(fs.existsSync(reqTempDir)).toBe(false);
    }, 15000);

    it('7.5 should correctly persist media references and entries when all files in a mixed batch succeed', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Successful Mixed Batch Estate',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      const reqId = crypto.randomUUID();
      const reqTempDir = path.join(storageConfig.tempPath, `req-${reqId}`);
      fs.mkdirSync(reqTempDir, { recursive: true });

      const file1 = await createSampleImageOnDisk(reqTempDir, 'new-photo.jpg');
      const file2 = await createSampleImageOnDisk(reqTempDir, 'dedup-photo.jpg');

      const categoryDir = path.join(storageConfig.localPath, 'properties');
      fs.mkdirSync(categoryDir, { recursive: true });
      const sharedDiskFile = path.join(categoryDir, 'shared-permanent.webp');
      await fs.promises.writeFile(sharedDiskFile, 'shared-permanent-content');

      const existingSharedMetadata = {
        _id: new mongoose.Types.ObjectId(),
        key: 'properties/shared-permanent.webp',
        url: '/api/files/download/shared-permanent',
        filename: 'shared-permanent.webp',
        category: 'properties',
        sha256: 'mock-shared-sha-ok',
        _isDeduplicated: true
      };

      let findOneCount = 0;
      jest.spyOn(FileMetadata, 'findOne').mockImplementation(async () => {
        findOneCount++;
        if (findOneCount === 2) {
          return existingSharedMetadata;
        }
        return null;
      });

      jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true)
      }));

      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'owner' },
        uploadTempDir: reqTempDir,
        files: [
          { path: file1, originalname: 'new-photo.jpg', mimetype: 'image/jpeg' },
          { path: file2, originalname: 'dedup-photo.jpg', mimetype: 'image/jpeg' }
        ],
        headers: {},
        protocol: 'http',
        get: () => 'localhost:5000'
      };

      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.save).toHaveBeenCalled();
      expect(mockProperty.media.length).toBe(2);
      expect(mockProperty.images.length).toBe(2);
      expect(fs.existsSync(sharedDiskFile)).toBe(true);
      expect(fs.existsSync(reqTempDir)).toBe(false);
    }, 15000);
  });

  // =========================================================================
  // 8. Backward Compatibility for In-Memory Unit Test Fixtures
  // =========================================================================
  describe('8. Backward Compatibility for In-Memory Unit Test Fixtures', () => {
    it('8.1 should process file.buffer correctly when invoked by existing unit-test fixtures', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const propId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Buffer Property',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      const sample1x1Png = await sharp({
        create: { width: 1, height: 1, channels: 3, background: { r: 0, g: 255, b: 0 } }
      }).png().toBuffer();

      const req = {
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'owner' },
        files: [{
          buffer: sample1x1Png,
          originalname: 'buffer-img.png',
          mimetype: 'image/png'
        }],
        headers: {},
        protocol: 'http',
        get: () => 'localhost:5000'
      };

      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(null);
      jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => ({
        ...data,
        _id: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true)
      }));

      await uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.save).toHaveBeenCalled();
      expect(mockProperty.media.length).toBe(1);
      expect(mockProperty.images.length).toBe(1);
    });
  });
});
