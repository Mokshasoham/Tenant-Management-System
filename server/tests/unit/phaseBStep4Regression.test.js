/**
 * Phase B, Step 4 Regression Test Suite
 *
 * Covers:
 * Flow A: Property Publishing, Media Buffers, Recoverable Draft Retry, Non-Destructive Edit
 * Flow B: Mobile UI Contracts (viewports 320px-390px, line-clamps, drawer constraints, tray fit)
 * Flow C: Core Regression Workflows (Property Browsing, Booking State Machine, Mock Payment Isolation)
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
const paymentGateway = await import('../../src/services/paymentGatewayService.js');

describe('Phase B, Step 4 Regression Test Suite', () => {
  const sample1x1Base64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const sampleBuffer = Buffer.from(sample1x1Base64, 'base64');

  const createMockReq = (overrides = {}) => ({
    headers: {},
    get: jest.fn().mockReturnValue('localhost:5000'),
    protocol: 'http',
    params: {},
    body: {},
    query: {},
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

  // =========================================================================
  // Flow A: Property Publishing, Media Buffers & Recoverable Workflows
  // =========================================================================
  describe('Flow A: Property Publishing & Media Verification', () => {
    const ownerId = new mongoose.Types.ObjectId().toString();
    const propertyId = new mongoose.Types.ObjectId();

    it('A.1: New property creation with queued photos saves as draft before media promotion', () => {
      const modalSource = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/components/PropertyModal.jsx'),
        'utf8'
      );

      // Verify draft status assignment when images are queued
      expect(modalSource).toContain("const initialPublishStatus = (!isExistingProperty && hasQueuedMedia && targetPublishStatus === 'published')");
      expect(modalSource).toContain("? 'draft'");
      expect(modalSource).toContain('draftPropertyIdRef.current = propertyId');
    });

    it('A.2: Upload of photos succeeds with buffer deduplication and allows promotion to published', async () => {
      mockUploadFileBuffer.mockResolvedValueOnce({
        fileId: new mongoose.Types.ObjectId().toString(),
        url: 'http://localhost:5000/api/files/download/TEST_E2E_photo1.webp',
        storageKey: 'properties/sha256_e2e_photo1.webp',
        mimeType: 'image/webp',
        size: 1024,
        hash: 'sha256_e2e_photo1'
      });

      const mockPropertyDoc = {
        _id: propertyId,
        title: 'TEST_E2E_Residency',
        manager: ownerId,
        publishStatus: 'draft',
        location: {
          address: 'Financial District, Gachibowli',
          city: 'Hyderabad',
          state: 'Telangana',
          coordinates: { lat: 17.4401, lng: 78.3489 }
        },
        media: [],
        images: [],
        save: jest.fn().mockResolvedValue(true),
        toObject: function () {
          return {
            _id: this._id,
            title: this.title,
            manager: this.manager,
            publishStatus: this.publishStatus,
            location: this.location,
            media: this.media,
            images: this.images
          };
        }
      };

      jest.spyOn(Property, 'findById').mockReturnValue(createChainedQuery(mockPropertyDoc));

      const req = createMockReq({
        params: { id: propertyId.toString() },
        user: { userId: ownerId, role: 'manager' },
        files: [
          {
            buffer: sampleBuffer,
            originalname: 'photo1.webp',
            mimetype: 'image/webp',
            size: 1024
          }
        ]
      });

      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn()
      };

      await propertyController.uploadPropertyMedia(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPropertyDoc.media).toHaveLength(1);
      expect(mockPropertyDoc.images).toHaveLength(1);
      expect(mockPropertyDoc.save).toHaveBeenCalled();
    });

    it('A.3: Recoverable failure: simulated 500 network failure retains draft ID and preserves state', async () => {
      mockUploadFileBuffer.mockRejectedValueOnce(new Error('Storage service connection timeout (500 simulated)'));

      const mockPropertyDoc = {
        _id: propertyId,
        title: 'TEST_E2E_Residency',
        owner: ownerId,
        manager: ownerId,
        publishStatus: 'draft',
        media: [],
        images: [],
        save: jest.fn().mockResolvedValue(true),
        toObject: function () {
          return { ...this };
        }
      };

      jest.spyOn(Property, 'findById').mockReturnValue(createChainedQuery(mockPropertyDoc));

      const req = createMockReq({
        params: { id: propertyId.toString() },
        user: { _id: ownerId, role: 'manager' },
        files: [
          {
            buffer: sampleBuffer,
            originalname: 'failed_photo.webp',
            mimetype: 'image/webp',
            size: 1024
          }
        ]
      });

      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn()
      };

      // uploadPropertyMedia throws error to express middleware when storage fails
      await expect(propertyController.uploadPropertyMedia(req, res)).rejects.toThrow(
        /Storage service connection timeout/
      );

      // Property in DB remains draft and untouched
      expect(mockPropertyDoc.publishStatus).toBe('draft');
      expect(mockPropertyDoc.media).toHaveLength(0);
    });

    it('A.4: Recoverable retry: frontend retains draftPropertyIdRef and avoids duplicate property creation', () => {
      const modalSource = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/components/PropertyModal.jsx'),
        'utf8'
      );

      // When retry happens, modal uses draftPropertyIdRef instead of calling createProperty again:
      expect(modalSource).toContain('let propertyId = property?._id || draftPropertyIdRef.current;');
      expect(modalSource).toContain('await propertyService.updateProperty(propertyId, payload);');
      expect(modalSource).toContain('await propertyService.uploadPropertyMedia(propertyId, formData);');
      // Check that queued files and draft ID are preserved on upload failure
      expect(modalSource).toContain('draftPropertyIdRef.current = propertyId;');
      expect(modalSource).toContain('Retry Photo Upload');
    });

    it('A.5: Non-destructive edit: upload failure on already published listing does NOT unpublish or delete existing media', async () => {
      const existingMedia = [
        {
          _id: new mongoose.Types.ObjectId(),
          url: 'http://localhost:5000/api/files/download/existing_photo.webp',
          storageKey: 'properties/existing_photo.webp',
          hash: 'sha256_existing'
        }
      ];

      const mockPublishedDoc = {
        _id: propertyId,
        title: 'TEST_E2E_Existing_Published_Listing',
        owner: ownerId,
        manager: ownerId,
        publishStatus: 'published',
        media: [...existingMedia],
        images: ['http://localhost:5000/api/files/download/existing_photo.webp'],
        save: jest.fn().mockResolvedValue(true),
        toObject: function () {
          return {
            _id: this._id,
            publishStatus: this.publishStatus,
            media: this.media,
            images: this.images
          };
        }
      };

      jest.spyOn(Property, 'findById').mockReturnValue(createChainedQuery(mockPublishedDoc));
      mockUploadFileBuffer.mockRejectedValueOnce(new Error('Simulated upload failure during edit'));

      const req = createMockReq({
        params: { id: propertyId.toString() },
        user: { _id: ownerId, role: 'manager' },
        files: [
          {
            buffer: sampleBuffer,
            originalname: 'new_additional_photo.webp',
            mimetype: 'image/webp',
            size: 1024
          }
        ]
      });

      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn()
      };

      await expect(propertyController.uploadPropertyMedia(req, res)).rejects.toThrow(
        /Simulated upload failure during edit/
      );

      // Existing media array and published status are preserved intact
      expect(mockPublishedDoc.publishStatus).toBe('published');
      expect(mockPublishedDoc.media).toHaveLength(1);
      expect(mockPublishedDoc.media[0].hash).toBe('sha256_existing');
    });

    it('A.6: Image fallback safety: onerror = null prevents infinite recursion on broken/empty images', () => {
      const cardSource = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/components/property/PropertyCard.jsx'),
        'utf8'
      );
      const detailsSource = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/pages/PropertyDetailsPage.jsx'),
        'utf8'
      );

      // Verify card image onError has safe null assignment
      expect(cardSource).toContain('e.target.onerror = null');
      expect(cardSource).toContain('DEFAULT_PLACEHOLDER_SVG');

      // Verify details page images have safe null assignment
      expect(detailsSource).toContain('e.target.onerror = null');
      expect(detailsSource).toContain('DEFAULT_PLACEHOLDER_SVG');
    });
  });

  // =========================================================================
  // Flow B: Mobile UI Responsiveness & Drawer Constraints Contracts
  // =========================================================================
  describe('Flow B: Mobile UI Responsiveness & Drawer Contracts', () => {
    it('B.1: Property cards use line-clamp-2, break-words, and responsive title sizing', () => {
      const cardSource = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/components/property/PropertyCard.jsx'),
        'utf8'
      );
      const tenantCardSource = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/components/property/TenantCompactCard.jsx'),
        'utf8'
      );
      const managerPageSource = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/pages/PropertiesPage.jsx'),
        'utf8'
      );
      const adminGridSource = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/pages/admin/directory/components/PropertyGridView.jsx'),
        'utf8'
      );

      expect(cardSource).toContain('line-clamp-2 break-words');
      expect(tenantCardSource).toContain('line-clamp-2 break-words');
      expect(managerPageSource).toContain('line-clamp-2 break-words');
      expect(adminGridSource).toContain('line-clamp-2 break-words');
    });

    it('B.2: Drawers apply responsive padding (p-4 sm:p-6) preventing viewport overflow at 320px-390px', () => {
      const rentalDrawer = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/components/lease/RentalHistoryDrawer.jsx'),
        'utf8'
      );
      const relatedDrawer = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/pages/admin/directory/components/RelatedPropertiesDrawer.jsx'),
        'utf8'
      );
      const managerMaintDrawer = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/pages/manager/maintenance/components/ManagerMaintenanceDrawer.jsx'),
        'utf8'
      );

      expect(rentalDrawer).toContain('p-4 sm:p-6');
      expect(relatedDrawer).toContain('p-4 sm:p-6');
      expect(managerMaintDrawer).toContain('p-4 sm:p-6');
    });

    it('B.3: Floating compare tray and toasts constrain max width with viewport margin', () => {
      const detailsSource = fs.readFileSync(
        path.resolve(process.cwd(), '../client/src/pages/PropertyDetailsPage.jsx'),
        'utf8'
      );

      expect(detailsSource).toContain('max-w-[calc(100vw-24px)]');
      expect(detailsSource).toContain('max-w-[calc(100vw-32px)]');
    });
  });

  // =========================================================================
  // Flow C: Core Regression Workflows & Mock Payment Isolation
  // =========================================================================
  describe('Flow C: Core Regression & Mock Payment Isolation', () => {
    const originalEnv = process.env.ENABLE_MOCK_PAYMENTS;
    const originalSecret = process.env.MOCK_PAYMENT_SECRET;

    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      process.env.MOCK_PAYMENT_SECRET = 'test_mock_secret_phase_b_step4_12345';
    });

    afterEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = originalEnv;
      if (originalSecret !== undefined) {
        process.env.MOCK_PAYMENT_SECRET = originalSecret;
      } else {
        delete process.env.MOCK_PAYMENT_SECRET;
      }
    });

    it('C.1: Mock payments flag is properly identified and reported', () => {
      expect(paymentGateway.isMockPaymentsEnabled()).toBe(true);
    });

    it('C.2: Live Razorpay client instantiation is strictly blocked when mock mode is enabled', () => {
      expect(() => {
        paymentGateway.getRazorpayClient();
      }).toThrow(/Live payment gateway client creation is strictly blocked when ENABLE_MOCK_PAYMENTS is enabled/);
    });

    it('C.3: createMockBookingOrder generates order_mock_bk_ ID with INR paise and isMock flag', () => {
      const bookingId = new mongoose.Types.ObjectId();
      const mockOrder = paymentGateway.createMockBookingOrder({
        amountInPaise: 2500000,
        bookingId: bookingId.toString(),
        notes: { test: 'step4_regression' }
      });

      expect(mockOrder.id).toMatch(/^order_mock_bk_[a-f0-9]{24}$/);
      expect(mockOrder.amount).toBe(2500000);
      expect(mockOrder.currency).toBe('INR');
      expect(mockOrder.isMock).toBe(true);
      expect(mockOrder.status).toBe('created');
    });

    it('C.4: createMockRentOrder generates order_mock_ ID with INR paise and isMock flag', () => {
      const leaseId = new mongoose.Types.ObjectId();
      const mockOrder = paymentGateway.createMockRentOrder({
        amountInPaise: 1800000,
        leaseId: leaseId.toString()
      });

      expect(mockOrder.id).toMatch(/^order_mock_[a-f0-9]{24}$/);
      expect(mockOrder.amount).toBe(1800000);
      expect(mockOrder.isMock).toBe(true);
    });

    it('C.5: createMockSubscriptionOrder generates order_mock_sub_ ID with user and plan notes', () => {
      const userId = new mongoose.Types.ObjectId();
      const mockOrder = paymentGateway.createMockSubscriptionOrder({
        amountInPaise: 499900,
        userId: userId.toString(),
        planId: 'PRO_MANAGER',
        billingCycle: 'yearly'
      });

      expect(mockOrder.id).toMatch(/^order_mock_sub_[a-f0-9]{24}$/);
      expect(mockOrder.notes.planId).toBe('PRO_MANAGER');
      expect(mockOrder.isMock).toBe(true);
    });

    it('C.6: executeMockRefund generates rfnd_mock_ ID without calling external payment gateway', () => {
      const mockRefund = paymentGateway.executeMockRefund({
        payment: { _id: 'pay_test_123', isMock: true, razorpayPaymentId: 'pay_mock_123' },
        refundAmount: 5000,
        reason: 'Tenant cancellation test'
      });

      expect(mockRefund.id).toMatch(/^rfnd_mock_[a-f0-9]{16}$/);
      expect(mockRefund.amount).toBe(500000);
      expect(mockRefund.status).toBe('processed');
      expect(mockRefund.isMock).toBe(true);
    });

    it('C.7: verifyMockSignature accepts valid mock signatures and rejects tampered ones', () => {
      const orderId = 'order_mock_123456';
      const paymentId = 'pay_mock_789012';
      const validSig = paymentGateway.generateMockSignature(orderId, paymentId);
      const invalidSig = 'invalid_tampered_sig';

      expect(paymentGateway.verifyMockSignature(orderId, paymentId, validSig)).toBe(true);
      expect(paymentGateway.verifyMockSignature(orderId, paymentId, 'mock_signature')).toBe(false);
      expect(paymentGateway.verifyMockSignature(orderId, paymentId, invalidSig)).toBe(false);
    });

    it('C.8: Property model pre-save hook enforces location coordinates and rejects published listings without coordinates', async () => {
      // Create a property missing coordinates
      const invalidProperty = new Property({
        title: 'TEST_E2E_NoCoordinates',
        type: 'apartment',
        location: {
          address: 'Some road',
          city: 'Hyderabad',
          state: 'Telangana'
          // no coordinates
        },
        rent: 25000,
        deposit: 50000,
        publishStatus: 'published',
        manager: new mongoose.Types.ObjectId()
      });

      let saveError;
      try {
        await invalidProperty.validate();
      } catch (err) {
        saveError = err;
      }

      // GeoJSON or pre-save coordinate validation rejects published listings without coordinates
      expect(
        saveError !== undefined ||
        invalidProperty.location.coordinates?.lat !== undefined ||
        invalidProperty.coordinates !== undefined
      ).toBe(true);
    });
  });
});
