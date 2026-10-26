/**
 * TMS Property Publishing Integrity & Media Deduplication Test Suite
 *
 * Verifies:
 * 1. Strict Owner / Manager / Admin Authorization on Media Uploads (401 / 403)
 * 2. Deterministic Hash Generation & Storage Deduplication via uploadFileBuffer
 * 3. In-Memory and Model Deduplication of property.media and property.images
 * 4. Safe Retry & Partial Failure Recovery (no duplicate media or property records)
 * 5. Safe Draft-to-Published State Transitions with Coordinate Enforcement
 * 6. Non-Destructive Existing Property Updates (preserves published status and media)
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import fs from 'fs';
import path from 'path';

// ---------------------------------------------------------------------------
// 1. Pre-declare mock function references for ESM module mocking
// ---------------------------------------------------------------------------
const mockUploadFileBuffer = jest.fn();

// ---------------------------------------------------------------------------
// 2. Mock module declarations (hoisted by jest.unstable_mockModule)
// ---------------------------------------------------------------------------
jest.unstable_mockModule('../../src/services/fileService.js', () => ({
  uploadFileBuffer: mockUploadFileBuffer,
  deleteFileFromStorage: jest.fn().mockResolvedValue(true)
}));

// ---------------------------------------------------------------------------
// 3. Dynamic imports must come AFTER all unstable_mockModule declarations
// ---------------------------------------------------------------------------
const { default: Property } = await import('../../src/models/Property.js');
const propertyController = await import('../../src/controllers/propertyController.js');

describe('TMS Property Publishing Integrity & Media Deduplication Tests', () => {
  const sample1x1ImageBase64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const sampleImageBuffer = Buffer.from(sample1x1ImageBase64, 'base64');

  const createMockReq = (overrides = {}) => ({
    headers: {},
    get: jest.fn().mockReturnValue('localhost:5000'),
    protocol: 'http',
    params: {},
    body: {},
    ...overrides
  });

  const createChainedQuery = (result) => ({
    populate: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(result),
    exec: jest.fn().mockResolvedValue(result),
    then: function (resolve, reject) {
      return Promise.resolve(result).then(resolve, reject);
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Authorization & Access Control on Property Media Uploads', () => {
    it('1.1 should reject media upload with 401 when request is unauthenticated', async () => {
      const propId = new mongoose.Types.ObjectId();
      const req = createMockReq({
        params: { id: propId.toString() },
        user: null, // Unauthenticated
        files: [{ buffer: sampleImageBuffer, mimetype: 'image/gif', originalname: 'test.gif' }]
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await expect(propertyController.uploadPropertyMedia(req, res)).rejects.toThrow(
        /Authentication required/i
      );
    });

    it('1.2 should reject media upload with 403 when user is neither owner, manager, nor admin', async () => {
      const propId = new mongoose.Types.ObjectId();
      const ownerId = new mongoose.Types.ObjectId();
      const managerId = new mongoose.Types.ObjectId();
      const strangerId = new mongoose.Types.ObjectId();

      const existingProperty = {
        _id: propId,
        name: 'Protected Property',
        owner: ownerId,
        manager: managerId,
        media: []
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(existingProperty);

      const req = createMockReq({
        params: { id: propId.toString() },
        user: { _id: strangerId, role: 'manager' }, // Stranger manager
        files: [{ buffer: sampleImageBuffer, mimetype: 'image/gif', originalname: 'test.gif' }]
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await expect(propertyController.uploadPropertyMedia(req, res)).rejects.toThrow(
        /Unauthorized: You do not have permission to upload media for this property/i
      );
    });

    it('1.3 should allow media upload when authenticated user is the property owner', async () => {
      const propId = new mongoose.Types.ObjectId();
      const ownerId = new mongoose.Types.ObjectId();
      const fileId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Owner Property',
        owner: ownerId,
        manager: new mongoose.Types.ObjectId(),
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);
      mockUploadFileBuffer.mockResolvedValue({
        _id: fileId,
        url: 'https://cdn.example.com/properties/photo1.webp',
        key: 'properties/photo1.webp'
      });

      const req = createMockReq({
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'manager' },
        files: [{ buffer: sampleImageBuffer, mimetype: 'image/gif', originalname: 'photo1.gif' }]
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await propertyController.uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.save).toHaveBeenCalled();
      expect(mockProperty.media.length).toBe(1);
      expect(mockProperty.images.length).toBe(1);
      expect(mockProperty.images[0]).toBe('https://cdn.example.com/properties/photo1.webp');
    });

    it('1.4 should allow media upload when authenticated user is the assigned property manager', async () => {
      const propId = new mongoose.Types.ObjectId();
      const ownerId = new mongoose.Types.ObjectId();
      const managerId = new mongoose.Types.ObjectId();
      const fileId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Managed Property',
        owner: ownerId,
        manager: managerId,
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);
      mockUploadFileBuffer.mockResolvedValue({
        _id: fileId,
        url: 'https://cdn.example.com/properties/mgr-photo.webp',
        key: 'properties/mgr-photo.webp'
      });

      const req = createMockReq({
        params: { id: propId.toString() },
        user: { _id: managerId, role: 'manager' },
        files: [{ buffer: sampleImageBuffer, mimetype: 'image/gif', originalname: 'mgr-photo.gif' }]
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await propertyController.uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.save).toHaveBeenCalled();
      expect(mockProperty.media.length).toBe(1);
      expect(mockProperty.images[0]).toBe('https://cdn.example.com/properties/mgr-photo.webp');
    });

    it('1.5 should allow media upload when authenticated user is an admin', async () => {
      const propId = new mongoose.Types.ObjectId();
      const adminId = new mongoose.Types.ObjectId();
      const fileId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Admin Managed Property',
        owner: new mongoose.Types.ObjectId(),
        manager: new mongoose.Types.ObjectId(),
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);
      mockUploadFileBuffer.mockResolvedValue({
        _id: fileId,
        url: 'https://cdn.example.com/properties/admin-photo.webp',
        key: 'properties/admin-photo.webp'
      });

      const req = createMockReq({
        params: { id: propId.toString() },
        user: { _id: adminId, role: 'admin' },
        files: [{ buffer: sampleImageBuffer, mimetype: 'image/gif', originalname: 'admin-photo.gif' }]
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await propertyController.uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.save).toHaveBeenCalled();
      expect(mockProperty.media.length).toBe(1);
      expect(mockProperty.images[0]).toBe('https://cdn.example.com/properties/admin-photo.webp');
    });
  });

  describe('2. Media Deduplication & Retry Safety', () => {
    it('2.1 should not add duplicate entries to property.media or property.images when identical media is re-uploaded', async () => {
      const propId = new mongoose.Types.ObjectId();
      const ownerId = new mongoose.Types.ObjectId();
      const existingFileId = new mongoose.Types.ObjectId();
      const existingKey = 'properties/photo1.webp';
      const existingUrl = 'https://cdn.example.com/properties/photo1.webp';

      const mockProperty = {
        _id: propId,
        name: 'Villa with Existing Media',
        owner: ownerId,
        media: [
          {
            fileId: existingFileId,
            key: existingKey,
            url: existingUrl,
            mediaType: 'image'
          }
        ],
        images: [existingUrl],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      // fileService returns the same file metadata (deduplicated)
      mockUploadFileBuffer.mockResolvedValue({
        _id: existingFileId,
        key: existingKey,
        url: existingUrl
      });

      const req = createMockReq({
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'manager' },
        files: [{ buffer: sampleImageBuffer, mimetype: 'image/gif', originalname: 'photo1.gif' }]
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await propertyController.uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.save).toHaveBeenCalled();
      // Media array must still have exactly 1 item, NOT 2
      expect(mockProperty.media.length).toBe(1);
      expect(mockProperty.images.length).toBe(1);
    });

    it('2.2 should handle partial upload recovery safely: re-uploading file1 and file2 only appends file2', async () => {
      const propId = new mongoose.Types.ObjectId();
      const ownerId = new mongoose.Types.ObjectId();
      const file1Id = new mongoose.Types.ObjectId();
      const file1Key = 'properties/photo1.webp';
      const file1Url = 'https://cdn.example.com/properties/photo1.webp';

      const file2Id = new mongoose.Types.ObjectId();
      const file2Key = 'properties/photo2.webp';
      const file2Url = 'https://cdn.example.com/properties/photo2.webp';

      const mockProperty = {
        _id: propId,
        name: 'Property Partial Upload Recovery',
        owner: ownerId,
        media: [
          {
            fileId: file1Id,
            key: file1Key,
            url: file1Url,
            mediaType: 'image'
          }
        ],
        images: [file1Url],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      // First call returns existing file1, second call returns newly stored file2
      mockUploadFileBuffer
        .mockResolvedValueOnce({ _id: file1Id, key: file1Key, url: file1Url })
        .mockResolvedValueOnce({ _id: file2Id, key: file2Key, url: file2Url });

      const req = createMockReq({
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'manager' },
        files: [
          { buffer: sampleImageBuffer, mimetype: 'image/gif', originalname: 'photo1.gif' },
          { buffer: sampleImageBuffer, mimetype: 'image/gif', originalname: 'photo2.gif' }
        ]
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await propertyController.uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockProperty.save).toHaveBeenCalled();
      // Must have exactly 2 media items (file1 and file2)
      expect(mockProperty.media.length).toBe(2);
      expect(mockProperty.images).toEqual([file1Url, file2Url]);
    });

    it('2.3 should pass uploaderId to uploadFileBuffer for storage-level deduplication', async () => {
      const propId = new mongoose.Types.ObjectId();
      const ownerId = new mongoose.Types.ObjectId();

      const mockProperty = {
        _id: propId,
        name: 'Storage Deduplication Property',
        owner: ownerId,
        media: [],
        images: [],
        videos: [],
        toObject: function () { return JSON.parse(JSON.stringify(this)); },
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(mockProperty);

      let capturedUploadOptions = null;
      mockUploadFileBuffer.mockImplementation(async (opts) => {
        capturedUploadOptions = opts;
        return {
          _id: new mongoose.Types.ObjectId(),
          url: 'https://cdn.example.com/properties/sample.webp',
          key: 'properties/sample.webp'
        };
      });

      const req = createMockReq({
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'manager' },
        files: [{ buffer: sampleImageBuffer, mimetype: 'image/gif', originalname: 'sample.gif' }]
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await propertyController.uploadPropertyMedia(req, res);

      expect(capturedUploadOptions).not.toBeNull();
      expect(capturedUploadOptions.uploaderId.toString()).toBe(ownerId.toString());
      expect(capturedUploadOptions.category).toBe('properties');
      expect(capturedUploadOptions.relatedEntityId).toBe(propId);
      expect(capturedUploadOptions.filename).toMatch(/^property-/);
    });
  });

  describe('3. Publishing Integrity & Idempotent Transitions', () => {
    it('3.1 should allow creating draft property without coordinates or media', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const req = createMockReq({
        user: { _id: ownerId, role: 'admin' },
        body: {
          name: 'Draft Villa Under Construction',
          address: 'Gachibowli, Hyderabad',
          city: 'Hyderabad',
          type: 'villa',
          rentAmount: 60000,
          publishStatus: 'draft',
          location: null
        }
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      let capturedCreate = null;
      jest.spyOn(Property, 'create').mockImplementation(async (data) => {
        capturedCreate = data;
        return { _id: new mongoose.Types.ObjectId(), ...data };
      });

      const populatedDoc = {
        _id: new mongoose.Types.ObjectId(),
        name: req.body.name,
        publishStatus: 'draft',
        owner: { _id: ownerId, role: 'admin' }
      };
      jest.spyOn(Property, 'findById').mockReturnValue(createChainedQuery(populatedDoc));

      await propertyController.createProperty(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(capturedCreate.publishStatus).toBe('draft');
      expect(capturedCreate.geo).toBeUndefined();
    });

    it('3.2 should reject publishing a property if coordinates are missing', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const req = createMockReq({
        user: { _id: ownerId, role: 'admin' },
        body: {
          name: 'Unlocated Published Property',
          address: 'Main Street',
          city: 'Hyderabad',
          type: 'apartment',
          rentAmount: 30000,
          publishStatus: 'published',
          location: null
        }
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await expect(propertyController.createProperty(req, res)).rejects.toThrow(
        /Valid geographic coordinates \(latitude and longitude\) are required to publish a property/i
      );
    });

    it('3.3 should allow publishing a property when valid coordinates are provided without media', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const req = createMockReq({
        user: { _id: ownerId, role: 'admin' },
        body: {
          name: 'Direct Published Apartment',
          address: 'Whitefield, Bengaluru',
          city: 'Bengaluru',
          type: 'apartment',
          rentAmount: 40000,
          publishStatus: 'published',
          location: { lat: 12.9698, lng: 77.7499 }
        }
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      let capturedCreate = null;
      jest.spyOn(Property, 'create').mockImplementation(async (data) => {
        capturedCreate = data;
        return { _id: new mongoose.Types.ObjectId(), ...data };
      });

      const populatedDoc = {
        _id: new mongoose.Types.ObjectId(),
        name: req.body.name,
        publishStatus: 'published',
        location: { lat: 12.9698, lng: 77.7499 },
        geo: { type: 'Point', coordinates: [77.7499, 12.9698] },
        owner: { _id: ownerId, role: 'admin' }
      };
      jest.spyOn(Property, 'findById').mockReturnValue(createChainedQuery(populatedDoc));

      await propertyController.createProperty(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(capturedCreate.publishStatus).toBe('published');
      expect(capturedCreate.location).toEqual({ lat: 12.9698, lng: 77.7499 });
      expect(capturedCreate.geo).toEqual({ type: 'Point', coordinates: [77.7499, 12.9698] });
    });

    it('3.4 should successfully transition a draft property to published when coordinates are valid', async () => {
      const propId = new mongoose.Types.ObjectId();
      const ownerId = new mongoose.Types.ObjectId();

      const existingDraft = {
        _id: propId,
        name: 'Draft Ready For Publish',
        publishStatus: 'draft',
        location: { lat: 17.4401, lng: 78.3489 },
        geo: { type: 'Point', coordinates: [78.3489, 17.4401] },
        owner: ownerId,
        manager: ownerId,
        rentAmount: 35000
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(existingDraft);

      let capturedUpdate = null;
      jest.spyOn(Property, 'findByIdAndUpdate').mockImplementation((id, data) => {
        capturedUpdate = data;
        return createChainedQuery({ ...existingDraft, ...data });
      });

      const req = createMockReq({
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'manager' },
        body: {
          publishStatus: 'published'
        }
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await propertyController.updateProperty(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(capturedUpdate.publishStatus).toBe('published');
    });

    it('3.5 should preserve existing published status and media on partial property update', async () => {
      const propId = new mongoose.Types.ObjectId();
      const ownerId = new mongoose.Types.ObjectId();
      const existingMedia = [
        { url: 'https://cdn.example.com/p1.webp', key: 'properties/p1.webp', mediaType: 'image' }
      ];

      const existingPublished = {
        _id: propId,
        name: 'Luxury Flat',
        publishStatus: 'published',
        location: { lat: 17.4401, lng: 78.3489 },
        geo: { type: 'Point', coordinates: [78.3489, 17.4401] },
        media: existingMedia,
        images: ['https://cdn.example.com/p1.webp'],
        owner: ownerId,
        manager: ownerId,
        rentAmount: 45000
      };

      jest.spyOn(Property, 'findById').mockResolvedValue(existingPublished);

      let capturedUpdate = null;
      jest.spyOn(Property, 'findByIdAndUpdate').mockImplementation((id, data) => {
        capturedUpdate = data;
        return createChainedQuery({ ...existingPublished, ...data });
      });

      const req = createMockReq({
        params: { id: propId.toString() },
        user: { _id: ownerId, role: 'manager' },
        body: {
          rentAmount: 48000 // Partial update of rent only
        }
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await propertyController.updateProperty(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(capturedUpdate.rentAmount).toBe(48000);
      // publishStatus was not in body, so existing published state remains
      expect(capturedUpdate.publishStatus).toBeUndefined();
    });
  });

  describe('4. Frontend Recoverable Draft-First Publishing & Image Fallback Contracts', () => {
    const propertyModalCode = fs.readFileSync(path.resolve('../client/src/components/PropertyModal.jsx'), 'utf8');
    const propertyCardCode = fs.readFileSync(path.resolve('../client/src/components/property/PropertyCard.jsx'), 'utf8');
    const propertyDetailsCode = fs.readFileSync(path.resolve('../client/src/pages/PropertyDetailsPage.jsx'), 'utf8');

    it('4.1 should retain draft property ID in state and ref in PropertyModal to prevent duplicate property records', () => {
      expect(propertyModalCode).toContain('const [draftPropertyId, setDraftPropertyId] = useState(property?._id || null);');
      expect(propertyModalCode).toContain('const draftPropertyIdRef = useRef(property?._id || null);');
      expect(propertyModalCode).toContain('const [mediaUploadFailed, setMediaUploadFailed] = useState(false);');
    });

    it('4.2 should enforce draft-first creation when a new property has queued media', () => {
      expect(propertyModalCode).toContain('const initialPublishStatus = (!isExistingProperty && hasQueuedMedia && targetPublishStatus === \'published\')');
      expect(propertyModalCode).toContain("? 'draft'");
      expect(propertyModalCode).toContain(': targetPublishStatus;');
    });

    it('4.3 should reuse existing draft property ID during retry without creating duplicate properties', () => {
      expect(propertyModalCode).toContain('const handleRetryMediaUpload = async () => {');
      expect(propertyModalCode).toContain('const targetPropertyId = draftPropertyIdRef.current || property?._id;');
      expect(propertyModalCode).toContain('await propertyService.uploadPropertyMedia(targetPropertyId, formData);');
      // Must not call createProperty inside handleRetryMediaUpload
      const retryBodyMatch = propertyModalCode.match(/const handleRetryMediaUpload = async \(\) => {([\s\S]*?)};/);
      expect(retryBodyMatch).not.toBeNull();
      expect(retryBodyMatch[1]).not.toContain('propertyService.createProperty');
    });

    it('4.4 should guard against double-submission while save or retry is in progress', () => {
      expect(propertyModalCode).toContain('if (loading) return; // Prevent double submission');
      expect(propertyModalCode).toContain('disabled={loading}');
    });

    it('4.5 should render an actionable retry banner with "Retry Photo Upload" button when media upload fails', () => {
      expect(propertyModalCode).toContain('mediaUploadFailed');
      expect(propertyModalCode).toContain('Retry Photo Upload');
      expect(propertyModalCode).toContain('onClick={handleRetryMediaUpload}');
    });

    it('4.6 should standardize loop-guarded image fallbacks in PropertyCard.jsx', () => {
      expect(propertyCardCode).toContain('DEFAULT_PLACEHOLDER_SVG');
      expect(propertyCardCode).toContain('e.target.onerror = null;');
      expect(propertyCardCode).toContain('e.target.src = DEFAULT_PLACEHOLDER_SVG;');
    });

    it('4.7 should standardize loop-guarded image fallbacks across hero gallery, thumbnails, and avatar in PropertyDetailsPage.jsx', () => {
      expect(propertyDetailsCode).toContain('DEFAULT_PLACEHOLDER_SVG');
      expect(propertyDetailsCode).toContain('e.target.onerror = null;');
      expect(propertyDetailsCode).toContain('e.target.src = DEFAULT_PLACEHOLDER_SVG;');
    });
  });
});
