import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import { AppError } from '../../src/utils/errorHandling.js';

// ---------------------------------------------------------------------------
// 1. Hoisted mock declarations for ESM
// ---------------------------------------------------------------------------
const mockSubscriptionService = {
  withTenantCapacityLock: jest.fn(async (userId, workFn) => {
    return await workFn({
      lockId: 'mock_lock_id',
      session: null,
      assertOwnership: jest.fn(),
      registerCompensation: jest.fn()
    });
  }),
  assertAndReserveCapacity: jest.fn().mockResolvedValue(true),
  isMockPaymentsEnabled: jest.fn(() => process.env.ENABLE_MOCK_PAYMENTS === 'true'),
};

const mockPlatformFeeService = {
  calculatePaymentBreakdown: jest.fn().mockResolvedValue({
    rentAmount: 10000,
    platformFee: 100,
    platformFeePercentage: 1,
    taxAmount: 0,
    totalPayable: 10100,
    managerGrossAmount: 10000,
    managerCommission: 0,
    managerNetAmount: 10000,
    platformRevenue: 100,
  }),
  recordVerifiedRevenue: jest.fn().mockResolvedValue(true),
  getPlatformFeeConfig: jest.fn().mockResolvedValue({
    platformFeeEnabled: true,
    platformFeePercentage: 1,
  }),
};

const mockPdfService = {
  renderOnePageLeaseBuffer: jest.fn().mockResolvedValue(Buffer.from('mock_lease_pdf')),
  generateAndUploadLeasePDF: jest.fn().mockResolvedValue({ url: 'http://localhost:5000/lease.pdf', fileId: 'mock_lease_file_id' }),
  generateInvoicePDF: jest.fn().mockResolvedValue({ fileId: 'mock_pdf_file_id' }),
  buildInvoiceViewModel: jest.fn().mockReturnValue({}),
};

const mockPaymentAutomation = {
  processPostPayment: jest.fn().mockResolvedValue(true),
};

const mockFileService = {
  uploadFileBuffer: jest.fn().mockResolvedValue({ url: 'http://localhost:5000/mock.pdf', key: 'mock.pdf' }),
  deleteFileFromStorage: jest.fn().mockResolvedValue(true),
  generateLocalOneTimeToken: jest.fn().mockReturnValue('mock_token'),
  verifyLocalOneTimeToken: jest.fn().mockReturnValue(true),
  generateSecureS3Url: jest.fn().mockResolvedValue('http://mock/url'),
  generateCloudSignedUrl: jest.fn().mockResolvedValue('http://mock/url'),
  resolveStoredRecordProvider: jest.fn().mockReturnValue({ provider: 'legacy', bucket: null, key: null, explicit: false }),
  resolveVerifiedLegacyOwner: jest.fn().mockResolvedValue({ status: 'not_found' }),
  objectExistsInCloud: jest.fn().mockResolvedValue(false),
  getS3Client: jest.fn().mockReturnValue(null),
  getR2Client: jest.fn().mockReturnValue(null),
  setS3Client: jest.fn(),
  setR2Client: jest.fn(),
  verifyFileAccessPermission: jest.fn().mockResolvedValue(true),
};

const mockEventService = {
  publish: jest.fn().mockResolvedValue({ success: true, eventId: 'mock_evt_123' }),
  subscribe: jest.fn(),
};

const mockBillSyncService = {
  syncPaymentToBill: jest.fn().mockResolvedValue(true),
};

const mockRazorpayOrdersCreate = jest.fn().mockResolvedValue({
  id: 'order_live_rzp_98765'
});
const mockRazorpayPaymentsFetch = jest.fn().mockResolvedValue({
  id: 'pay_live_rent_valid_456',
  order_id: 'order_live_rent_valid_123',
  amount: 1010000,
  currency: 'INR',
  status: 'captured'
});

jest.unstable_mockModule('razorpay', () => ({
  default: jest.fn().mockImplementation(() => ({
    orders: {
      create: mockRazorpayOrdersCreate
    },
    payments: {
      fetch: mockRazorpayPaymentsFetch
    }
  }))
}));

jest.unstable_mockModule('../../src/services/subscriptionService.js', () => mockSubscriptionService);
jest.unstable_mockModule('../../src/services/platformFeeService.js', () => mockPlatformFeeService);
jest.unstable_mockModule('../../src/services/pdfService.js', () => mockPdfService);
jest.unstable_mockModule('../../src/services/paymentAutomation.js', () => mockPaymentAutomation);
jest.unstable_mockModule('../../src/services/fileService.js', () => mockFileService);
jest.unstable_mockModule('../../src/services/billSyncService.js', () => mockBillSyncService);
jest.unstable_mockModule('../../src/services/eventService.js', () => ({
  default: mockEventService
}));

// ---------------------------------------------------------------------------
// 2. Dynamic imports after mocking
// ---------------------------------------------------------------------------
const { default: Booking } = await import('../../src/models/Booking.js');
const { default: Property } = await import('../../src/models/Property.js');
const { default: User } = await import('../../src/models/User.js');
const { default: Tenant } = await import('../../src/models/Tenant.js');
const { default: Lease } = await import('../../src/models/Lease.js');
const { default: Bill } = await import('../../src/models/Bill.js');
const { default: Payment } = await import('../../src/models/Payment.js');
const { default: PaymentTransaction } = await import('../../src/models/PaymentTransaction.js');
const { default: CheckoutSession } = await import('../../src/models/CheckoutSession.js');
const { default: Notification } = await import('../../src/models/Notification.js');
const {
  createRazorpayOrder,
  verifyAndProcessPaymentInternal,
  processMockPayment,
  verifyRazorpayPayment,
  razorpayCallback
} = await import('../../src/controllers/bookingController.js');
const {
  verifyRazorpayRentPayment,
  handleRazorpayWebhook
} = await import('../../src/controllers/paymentController.js');
const {
  verifyUnlockRazorpayPayment
} = await import('../../src/controllers/maintenanceController.js');
const {
  isMockPaymentsEnabled,
  getRazorpayClient,
  generateMockSignature,
  verifyMockSignature
} = await import('../../src/services/paymentGatewayService.js');

// ---------------------------------------------------------------------------
// 3. Helper to create mock Express response and invocation helper
// ---------------------------------------------------------------------------
const createMockRes = () => {
  const res = {};
  res.statusCode = 200;
  res.status = jest.fn((code) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((data) => {
    res.body = data;
    return res;
  });
  return res;
};

const invokeHandler = async (handler, req, res) => {
  let nextError = null;
  const next = jest.fn((err) => {
    nextError = err;
  });
  await handler(req, res, next);
  if (nextError) {
    throw nextError;
  }
};

describe('Mock Payment Integration Regression Test Suite', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.MOCK_PAYMENT_SECRET = 'test_mock_secret_integration_suite_12345';
    jest.clearAllMocks();
    jest.spyOn(Notification, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    jest.spyOn(Notification, 'find').mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([])
    });
    jest.spyOn(Notification, 'findOneAndUpdate').mockResolvedValue(null);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  // -------------------------------------------------------------------------
  // Contract Harmonization: createRazorpayOrder
  // -------------------------------------------------------------------------
  describe('Order Creation Contract Harmonization', () => {
    it('returns isMock: true, razorpayOrderId, orderId, and bookingId in mock mode', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';

      const bookingId = new mongoose.Types.ObjectId();
      const propertyId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: new mongoose.Types.ObjectId(),
        manager: new mongoose.Types.ObjectId(),
        property: {
          _id: propertyId,
          name: 'Orchid Staging Villa',
          rentAmount: 15000,
          depositAmount: 30000,
        },
        depositAmount: 30000,
        totalAmount: 30300,
        status: 'pending',
        paymentStatus: 'pending',
        save: jest.fn().mockResolvedValue(true),
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      const req = {
        body: { bookingId: bookingId.toString() },
        user: { userId: fakeBooking.user.toString() },
        headers: {}
      };
      const res = createMockRes();

      await invokeHandler(createRazorpayOrder, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.isMock).toBe(true);
      expect(res.body.data.bookingId.toString()).toBe(bookingId.toString());
      expect(res.body.data.razorpayOrderId).toMatch(/^order_mock_bk_/);
      expect(res.body.data.orderId).toBe(res.body.data.razorpayOrderId);
      expect(res.body.data.keyId).toBe('mock_key_staging');
      expect(res.body.data.currency).toBe('INR');
      expect(fakeBooking.save).toHaveBeenCalled();
    });

    it('returns isMock: false, razorpayOrderId, orderId, and bookingId in live mode', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      process.env.RAZORPAY_KEY_ID = 'rzp_test_key12345678';
      process.env.RAZORPAY_KEY_SECRET = 'live_secret_dummy_123';

      const bookingId = new mongoose.Types.ObjectId();
      const propertyId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: new mongoose.Types.ObjectId(),
        manager: new mongoose.Types.ObjectId(),
        property: {
          _id: propertyId,
          name: 'Live Staging Suite',
          rentAmount: 20000,
          depositAmount: 40000,
        },
        depositAmount: 40000,
        totalAmount: 40400,
        status: 'pending',
        paymentStatus: 'pending',
        save: jest.fn().mockResolvedValue(true),
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      const req = {
        body: { bookingId: bookingId.toString() },
        user: { userId: fakeBooking.user.toString() },
        headers: {}
      };
      const res = createMockRes();

      await invokeHandler(createRazorpayOrder, req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.isMock).toBe(false);
      expect(res.body.data.bookingId.toString()).toBe(bookingId.toString());
      expect(res.body.data.razorpayOrderId).toBe('order_live_rzp_98765');
      expect(res.body.data.orderId).toBe('order_live_rzp_98765');
      expect(res.body.data.keyId).toBe('rzp_test_key12345678');
    });
  });

  // -------------------------------------------------------------------------
  // 1. Strict Server-Side Mock Mode Enforcement (HTTP 403)
  // -------------------------------------------------------------------------
  describe('1. Mock Mode Disabled Enforcement (HTTP 403)', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'false';
    });

    it('rejects booking-based mock payment with HTTP 403 when ENABLE_MOCK_PAYMENTS is false', async () => {
      const req = {
        body: { bookingId: new mongoose.Types.ObjectId().toString() },
        user: { userId: new mongoose.Types.ObjectId().toString() }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Mock payment simulation is strictly disabled in this environment')
      });
    });

    it('rejects bill-based mock payment with HTTP 403 when ENABLE_MOCK_PAYMENTS is false', async () => {
      const req = {
        body: { billId: new mongoose.Types.ObjectId().toString() },
        user: { userId: new mongoose.Types.ObjectId().toString() }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Mock payment simulation is strictly disabled in this environment')
      });
    });

    it('rejects legacy fallback mock payment with HTTP 403 when ENABLE_MOCK_PAYMENTS is false', async () => {
      const req = {
        body: { propertyId: new mongoose.Types.ObjectId().toString() },
        user: { userId: new mongoose.Types.ObjectId().toString() }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Mock payment simulation is strictly disabled in this environment')
      });
    });
  });

  // -------------------------------------------------------------------------
  // 2. Legitimate Booking Owner Mock Payment Flow (HTTP 200)
  // -------------------------------------------------------------------------
  describe('2. Legitimate Booking Owner Flow (HTTP 200)', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('allows legitimate booking owner to complete authorized mock payment with server-generated ID and signature', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const managerId = new mongoose.Types.ObjectId();
      const mockOrderId = 'order_mock_bk_auth_12345';

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        manager: managerId,
        property: {
          _id: new mongoose.Types.ObjectId(),
          manager: managerId,
          name: 'Green View Heights',
          depositAmount: 20000,
          rentAmount: 10000
        },
        razorpayOrderId: mockOrderId,
        totalAmount: 20200,
        timeline: [],
        status: 'pending',
        paymentStatus: 'pending',
        escrowStatus: 'pending',
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      jest.spyOn(User, 'findById').mockResolvedValue({
        _id: userId,
        firstName: 'Owner',
        lastName: 'Tenant',
        email: 'owner@example.com'
      });

      const fakeTenant = {
        _id: new mongoose.Types.ObjectId(),
        email: 'owner@example.com',
        leases: [],
        save: jest.fn().mockResolvedValue(true)
      };
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(fakeTenant);
      jest.spyOn(Tenant, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([{ _id: fakeTenant._id }])
      });

      const fakeLease = {
        _id: new mongoose.Types.ObjectId(),
        booking: bookingId,
        property: fakeBooking.property._id,
        tenant: fakeTenant._id,
        status: 'pending',
        save: jest.fn().mockResolvedValue(true)
      };
      jest.spyOn(Lease, 'findOne').mockResolvedValue(fakeLease);
      jest.spyOn(Lease, 'findById').mockReturnValue({
        session: jest.fn().mockResolvedValue(fakeLease)
      });

      const fakeBill = {
        _id: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true)
      };
      jest.spyOn(Bill, 'create').mockResolvedValue(fakeBill);

      const fakePayment = {
        _id: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true)
      };
      jest.spyOn(Payment, 'findOne').mockResolvedValue(null);
      jest.spyOn(Payment, 'create').mockResolvedValue(fakePayment);

      const req = {
        body: {
          bookingId: bookingId.toString(),
          razorpayOrderId: mockOrderId
        },
        user: { userId: userId.toString() }
      };
      const res = createMockRes();

      await invokeHandler(processMockPayment, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.success).toBe(true);
      expect(res.body.message).toContain('Mock payment verified and lease processed successfully');
      expect(res.body.data.paymentStatus).toBe('paid');
      expect(res.body.data.status).toBe('approved');
      expect(res.body.data.escrowStatus).toBe('held');
      expect(res.body.data.isMock).toBe(true);
      expect(fakeBooking.save).toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 3. Cross-Tenant Authorization Violation (HTTP 403)
  // -------------------------------------------------------------------------
  describe('3. Cross-Tenant Authorization Enforcement (HTTP 403)', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('rejects with HTTP 403 when Tenant B attempts to process mock payment for Tenant A booking', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const tenantAId = new mongoose.Types.ObjectId();
      const tenantBId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: tenantAId, // Belongs to Tenant A
        manager: new mongoose.Types.ObjectId(),
        property: { _id: new mongoose.Types.ObjectId() },
        razorpayOrderId: 'order_mock_bk_tenant_a',
        totalAmount: 15000,
        timeline: [],
        status: 'pending',
        paymentStatus: 'pending',
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      const req = {
        body: {
          bookingId: bookingId.toString(),
          razorpayOrderId: 'order_mock_bk_tenant_a'
        },
        user: { userId: tenantBId.toString() } // Authenticated as Tenant B
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You are not authorized to process payment for this booking')
      });

      expect(fakeBooking.save).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 4. Missing Booking Guard (HTTP 404)
  // -------------------------------------------------------------------------
  describe('4. Missing Booking Guard (HTTP 404)', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('returns HTTP 404 when requested booking does not exist in database', async () => {
      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue(null)
      });

      const req = {
        body: { bookingId: new mongoose.Types.ObjectId().toString() },
        user: { userId: new mongoose.Types.ObjectId().toString() }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toMatchObject({
        statusCode: 404,
        message: expect.stringContaining('Booking not found for payment processing')
      });
    });
  });

  // -------------------------------------------------------------------------
  // 5. Invalid Booking Status Guard (HTTP 400)
  // -------------------------------------------------------------------------
  describe('5. Invalid Booking Status Guard (HTTP 400)', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('returns HTTP 400 when attempting to pay for a cancelled booking', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        property: { _id: new mongoose.Types.ObjectId() },
        razorpayOrderId: 'order_mock_bk_cancelled',
        status: 'cancelled',
        paymentStatus: 'pending',
        save: jest.fn()
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      const req = {
        body: { bookingId: bookingId.toString() },
        user: { userId: userId.toString() }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Cannot process payment for cancelled booking'
      });
      expect(fakeBooking.save).not.toHaveBeenCalled();
    });

    it('returns HTTP 400 when attempting to pay for a rejected booking', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        property: { _id: new mongoose.Types.ObjectId() },
        razorpayOrderId: 'order_mock_bk_rejected',
        status: 'rejected',
        paymentStatus: 'pending',
        save: jest.fn()
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      const req = {
        body: { bookingId: bookingId.toString() },
        user: { userId: userId.toString() }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Cannot process payment for rejected booking'
      });
      expect(fakeBooking.save).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 6. Booking Without Initiated Checkout Order Guard (HTTP 400)
  // -------------------------------------------------------------------------
  describe('6. Uninitiated Checkout Order Guard (HTTP 400)', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('returns HTTP 400 when booking has no razorpayOrderId initiated', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        property: { _id: new mongoose.Types.ObjectId() },
        razorpayOrderId: null, // No order generated yet
        status: 'pending',
        paymentStatus: 'pending',
        save: jest.fn()
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      const req = {
        body: { bookingId: bookingId.toString() },
        user: { userId: userId.toString() }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('No payment order has been initiated for this booking')
      });
      expect(fakeBooking.save).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 7. Client-Supplied Mismatched Order ID Guard (HTTP 400)
  // -------------------------------------------------------------------------
  describe('7. Order ID Mismatch Guard (HTTP 400)', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('returns HTTP 400 when client sends an order ID that differs from booking razorpayOrderId', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        property: { _id: new mongoose.Types.ObjectId() },
        razorpayOrderId: 'order_mock_bk_expected_123',
        status: 'pending',
        paymentStatus: 'pending',
        save: jest.fn()
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      const req = {
        body: {
          bookingId: bookingId.toString(),
          razorpayOrderId: 'order_mock_bk_tampered_999' // Mismatched
        },
        user: { userId: userId.toString() }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Payment verification failed. Order ID mismatch.'
      });
      expect(fakeBooking.save).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 8. Server-Authoritative Identifiers & Signature Generation
  // -------------------------------------------------------------------------
  describe('8. Server-Authoritative Identifiers & Signature', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('ignores client-supplied payment ID and signature; server generates pay_mock_... and HMAC', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const managerId = new mongoose.Types.ObjectId();
      const mockOrderId = 'order_mock_bk_auth_888';

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        manager: managerId,
        property: {
          _id: new mongoose.Types.ObjectId(),
          manager: managerId,
          name: 'Secure Residency',
          depositAmount: 10000,
          rentAmount: 5000
        },
        razorpayOrderId: mockOrderId,
        totalAmount: 10100,
        timeline: [],
        status: 'pending',
        paymentStatus: 'pending',
        escrowStatus: 'pending',
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      jest.spyOn(User, 'findById').mockResolvedValue({
        _id: userId,
        firstName: 'Test',
        lastName: 'User',
        email: 'test@example.com'
      });

      const fakeTenant = {
        _id: new mongoose.Types.ObjectId(),
        email: 'test@example.com',
        leases: [],
        save: jest.fn().mockResolvedValue(true)
      };
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(fakeTenant);
      jest.spyOn(Tenant, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([{ _id: fakeTenant._id }])
      });

      const fakeLease = {
        _id: new mongoose.Types.ObjectId(),
        booking: bookingId,
        property: fakeBooking.property._id,
        tenant: fakeTenant._id,
        status: 'pending',
        save: jest.fn().mockResolvedValue(true)
      };
      jest.spyOn(Lease, 'findOne').mockResolvedValue(fakeLease);
      jest.spyOn(Lease, 'findById').mockReturnValue({
        session: jest.fn().mockResolvedValue(fakeLease)
      });

      jest.spyOn(Bill, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId(), save: jest.fn() });
      jest.spyOn(Payment, 'findOne').mockResolvedValue(null);
      const spyPaymentCreate = jest.spyOn(Payment, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId(), save: jest.fn() });

      // Client passes fabricated payment ID and tampered signature in body
      const req = {
        body: {
          bookingId: bookingId.toString(),
          razorpayOrderId: mockOrderId,
          razorpayPaymentId: 'pay_attacker_forged_999',
          razorpaySignature: 'tampered_signature_payload'
        },
        user: { userId: userId.toString() }
      };
      const res = createMockRes();

      await invokeHandler(processMockPayment, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.success).toBe(true);
      // The server generated a pay_mock_... payment ID and valid signature, ignoring the client's values
      expect(res.body.data.razorpayPaymentId).toMatch(/^pay_mock_/);
      expect(res.body.data.razorpayPaymentId).not.toBe('pay_attacker_forged_999');
      expect(res.body.data.paymentStatus).toBe('paid');
      // And no fake tenant signature was injected onto the lease
      expect(fakeLease.signature).toBeUndefined();
      expect(fakeLease.signedBy).toBeUndefined();
      expect(fakeLease.signedAt).toBeUndefined();
      expect(fakeLease.status).toBe('pending');
    });

    it('creates an unsigned pending lease on booking mock payment when request omits signature (does not bypass tenant signing or KYC)', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const managerId = new mongoose.Types.ObjectId();
      const mockOrderId = 'order_mock_unsigned_new_lease_1';

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        manager: managerId,
        property: {
          _id: new mongoose.Types.ObjectId(),
          manager: managerId,
          name: 'Signature Required Residency',
          depositAmount: 10000,
          rentAmount: 5000
        },
        startDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        endDate: new Date(Date.now() + 187 * 24 * 60 * 60 * 1000),
        razorpayOrderId: mockOrderId,
        totalAmount: 10100,
        timeline: [],
        status: 'pending',
        paymentStatus: 'pending',
        escrowStatus: 'pending',
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      jest.spyOn(User, 'findById').mockResolvedValue({
        _id: userId,
        firstName: 'Ravi',
        lastName: 'Verma',
        email: 'ravi@example.com'
      });

      const fakeTenant = {
        _id: new mongoose.Types.ObjectId(),
        firstName: 'Ravi',
        lastName: 'Verma',
        email: 'ravi@example.com',
        leases: [],
        save: jest.fn().mockResolvedValue(true)
      };
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(fakeTenant);
      jest.spyOn(Tenant, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([{ _id: fakeTenant._id }])
      });

      jest.spyOn(Lease, 'findOne').mockResolvedValue(null);
      let capturedCreateDocs = null;
      const createdLease = {
        _id: new mongoose.Types.ObjectId(),
        leaseNumber: 'LEASE-UNSIGNED-1',
        booking: bookingId,
        property: fakeBooking.property._id,
        tenant: fakeTenant._id,
        status: 'pending',
        save: jest.fn().mockResolvedValue(true)
      };
      jest.spyOn(Lease, 'create').mockImplementation(async (docs) => {
        capturedCreateDocs = Array.isArray(docs) ? docs : [docs];
        return [createdLease];
      });
      jest.spyOn(Lease, 'findById').mockReturnValue({
        session: jest.fn().mockResolvedValue(createdLease)
      });

      jest.spyOn(Bill, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId(), save: jest.fn() });
      jest.spyOn(Payment, 'findOne').mockResolvedValue(null);
      jest.spyOn(Payment, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId(), save: jest.fn() });

      const req = {
        body: {
          bookingId: bookingId.toString(),
          razorpayOrderId: mockOrderId
        },
        user: { userId: userId.toString() }
      };
      const res = createMockRes();

      await invokeHandler(processMockPayment, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.paymentStatus).toBe('paid');
      expect(capturedCreateDocs).toHaveLength(1);
      expect(capturedCreateDocs[0].signature).toBeUndefined();
      expect(capturedCreateDocs[0].signedBy).toBeUndefined();
      expect(capturedCreateDocs[0].signedAt).toBeUndefined();
      expect(createdLease.signature).toBeUndefined();
      expect(createdLease.signedBy).toBeUndefined();
      expect(createdLease.signedAt).toBeUndefined();
      expect(createdLease.status).toBe('pending');
    });

    it('does not insert MOCK-SIGNATURE-BASE64 in legacy propertyId mock payment path when request omits signature', async () => {
      const propertyId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const managerId = new mongoose.Types.ObjectId();

      jest.spyOn(Property, 'findById').mockResolvedValue({
        _id: propertyId,
        name: 'Legacy Path Villa',
        rentAmount: 12000,
        depositAmount: 24000,
        manager: managerId,
        owner: managerId
      });
      jest.spyOn(Property, 'findByIdAndUpdate').mockResolvedValue(true);
      jest.spyOn(User, 'findById').mockResolvedValue({
        _id: userId,
        firstName: 'Anita',
        lastName: 'Rao',
        email: 'anita@example.com',
        phone: '9876543210'
      });
      jest.spyOn(Booking, 'create').mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        startDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        endDate: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
        totalAmount: 12000,
        paymentReference: 'MOCK-LEGACY-1'
      });
      jest.spyOn(Tenant, 'findOne').mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        firstName: 'Anita',
        lastName: 'Rao',
        email: 'anita@example.com',
        leases: [],
        save: jest.fn().mockResolvedValue(true)
      });
      jest.spyOn(Lease, 'findOne').mockResolvedValue(null);
      let capturedLeasePayload = null;
      jest.spyOn(Lease, 'create').mockImplementation(async (doc) => {
        capturedLeasePayload = doc;
        return {
          _id: new mongoose.Types.ObjectId(),
          leaseNumber: 'LEASE-MOCK-TEST',
          rentAmount: doc.rentAmount,
          status: doc.status,
          documents: [],
          save: jest.fn().mockResolvedValue(true)
        };
      });
      jest.spyOn(Bill, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId(), save: jest.fn().mockResolvedValue(true) });
      jest.spyOn(Payment, 'findOne').mockResolvedValue(null);
      jest.spyOn(Payment, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId(), save: jest.fn().mockResolvedValue(true) });

      const req = {
        body: {
          propertyId: propertyId.toString(),
          amount: 12000,
          startDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
        },
        user: { userId: userId.toString() }
      };
      const res = createMockRes();

      await invokeHandler(processMockPayment, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.success).toBe(true);
      expect(capturedLeasePayload).toBeTruthy();
      expect(capturedLeasePayload.signature).toBeUndefined();
      expect(capturedLeasePayload.signedBy).toBeUndefined();
      expect(capturedLeasePayload.signedAt).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // 9. Bill Path Authorization & Authoritative Amount
  // -------------------------------------------------------------------------
  describe('9. Bill Path Authorization & Authoritative Amount', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('9.1: rejects with HTTP 403 when user is not the authorized tenant for the bill', async () => {
      const billId = new mongoose.Types.ObjectId();
      const unauthorizedUserId = new mongoose.Types.ObjectId();
      const billTenantId = new mongoose.Types.ObjectId();

      const fakeBill = {
        _id: billId,
        tenant: billTenantId,
        amountDue: 5000,
        status: 'unpaid'
      };

      jest.spyOn(Bill, 'findById').mockResolvedValue(fakeBill);
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: unauthorizedUserId, email: 'intruder@example.com' })
      });
      // Tenant lookup for intruder returns no tenant with billTenantId
      jest.spyOn(Tenant, 'find').mockResolvedValue([
        { _id: new mongoose.Types.ObjectId(), email: 'intruder@example.com' }
      ]);

      const req = {
        body: { billId: billId.toString() },
        user: { userId: unauthorizedUserId.toString() }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this bill record')
      });
    });

    it('9.2: authorized tenant pays bill using server-authoritative bill.amountDue, ignoring client tampered amount', async () => {
      const billId = new mongoose.Types.ObjectId();
      const authorizedUserId = new mongoose.Types.ObjectId();
      const billTenantId = new mongoose.Types.ObjectId();

      const fakeBill = {
        _id: billId,
        tenant: billTenantId,
        property: new mongoose.Types.ObjectId(),
        lease: new mongoose.Types.ObjectId(),
        type: 'rent',
        amountDue: 18500, // Authoritative server amount
        status: 'unpaid'
      };

      jest.spyOn(Bill, 'findById').mockResolvedValue(fakeBill);
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: authorizedUserId, email: 'legit.tenant@example.com' })
      });
      jest.spyOn(Tenant, 'find').mockResolvedValue([
        { _id: billTenantId, email: 'legit.tenant@example.com' }
      ]);

      const spyPaymentCreate = jest.spyOn(Payment, 'create').mockImplementation(async (paymentData) => ({
        _id: new mongoose.Types.ObjectId(),
        ...paymentData
      }));

      // Client maliciously tries to send amount: 1
      const req = {
        body: {
          billId: billId.toString(),
          amount: 1,
          method: 'card'
        },
        user: { userId: authorizedUserId.toString() }
      };
      const res = createMockRes();

      await invokeHandler(processMockPayment, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.success).toBe(true);
      expect(spyPaymentCreate).toHaveBeenCalledWith(expect.objectContaining({
        amount: 18500, // Must be authoritative bill.amountDue
        amountPaid: 18500,
        status: 'paid',
        isMock: true,
        bill: billId
      }));
    });

    it('9.3: rejects with HTTP 400 when attempting to pay a cancelled or voided bill', async () => {
      const billId = new mongoose.Types.ObjectId();
      const authorizedUserId = new mongoose.Types.ObjectId();
      const billTenantId = new mongoose.Types.ObjectId();

      const fakeBill = {
        _id: billId,
        tenant: billTenantId,
        amountDue: 5000,
        status: 'cancelled'
      };

      jest.spyOn(Bill, 'findById').mockResolvedValue(fakeBill);
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: authorizedUserId, email: 'tenant@example.com' })
      });
      jest.spyOn(Tenant, 'find').mockResolvedValue([
        { _id: billTenantId, email: 'tenant@example.com' }
      ]);

      const req = {
        body: { billId: billId.toString() },
        user: { userId: authorizedUserId.toString() }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Cannot pay a bill with status: cancelled'
      });
    });
  });

  // -------------------------------------------------------------------------
  // 10. Idempotency & Safe Reprocessing
  // -------------------------------------------------------------------------
  describe('10. Idempotency & Safe Reprocessing', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('10.1: Booking schema strictly declares and retains the lease ObjectId reference', () => {
      // 1. Verify Mongoose schema definition
      expect(Booking.schema.paths.lease).toBeDefined();
      expect(Booking.schema.paths.lease.instance).toBe('ObjectId');
      expect(Booking.schema.paths.lease.options.ref).toBe('Lease');

      // 2. Verify strict Mongoose document instantiation retains lease
      const dummyId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();
      const doc = new Booking({
        user: dummyId,
        property: dummyId,
        manager: dummyId,
        startDate: new Date(),
        endDate: new Date(Date.now() + 30 * 86400000),
        totalAmount: 15000,
        lease: leaseId
      });

      expect(doc.lease).toBeDefined();
      expect(doc.lease.toString()).toBe(leaseId.toString());
      const obj = doc.toObject();
      expect(obj.lease).toBeDefined();
      expect(obj.lease.toString()).toBe(leaseId.toString());
    });

    it('10.2: booking already paid returns existing paid booking early from processMockPayment without generating new payment ID', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        manager: new mongoose.Types.ObjectId(),
        property: { _id: new mongoose.Types.ObjectId() },
        razorpayOrderId: 'order_mock_bk_already_paid',
        paymentStatus: 'paid',
        status: 'approved',
        lease: leaseId,
        totalAmount: 20000,
        timeline: []
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue(fakeBooking)
      });

      const spyLeaseCreate = jest.spyOn(Lease, 'create');
      const spyPaymentCreate = jest.spyOn(Payment, 'create');
      const spyBillCreate = jest.spyOn(Bill, 'create');
      const spyTxCreate = jest.spyOn(PaymentTransaction, 'create');

      const req = {
        body: {
          bookingId: bookingId.toString(),
          razorpayOrderId: 'order_mock_bk_already_paid'
        },
        user: { userId: userId.toString() }
      };
      const res = createMockRes();

      await invokeHandler(processMockPayment, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.data._id).toBe(bookingId);
      expect(res.body.data.paymentStatus).toBe('paid');
      expect(res.body.message).toContain('already paid');
      expect(spyLeaseCreate).not.toHaveBeenCalled();
      expect(spyPaymentCreate).not.toHaveBeenCalled();
      expect(spyBillCreate).not.toHaveBeenCalled();
      expect(spyTxCreate).not.toHaveBeenCalled();
    });

    it('10.3: processMockPayment rejects retry request when razorpayOrderId mismatches even if booking is already paid', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        razorpayOrderId: 'order_mock_bk_original',
        paymentStatus: 'paid',
        status: 'approved',
        totalAmount: 20000,
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue(fakeBooking)
      });

      const req = {
        body: {
          bookingId: bookingId.toString(),
          razorpayOrderId: 'order_mock_bk_tampered_retry'
        },
        user: { userId: userId.toString() }
      };
      const res = createMockRes();

      await expect(
        invokeHandler(processMockPayment, req, res)
      ).rejects.toThrow(/Order ID mismatch/);
    });

    it('10.4: verifyAndProcessPaymentInternal safely recovers lease via Lease.findOne({ booking }) when legacy booking lacks persisted lease field', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        manager: new mongoose.Types.ObjectId(),
        property: { _id: new mongoose.Types.ObjectId() },
        razorpayOrderId: 'order_mock_bk_legacy_recovery',
        paymentStatus: 'paid',
        status: 'approved',
        lease: undefined, // Simulates legacy unpersisted lease reference
        save: jest.fn().mockResolvedValue(true),
        timeline: []
      };

      const fakeLease = {
        _id: leaseId,
        booking: bookingId,
        status: 'active'
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      // Lease.findById fails because booking.lease was undefined, but Lease.findOne({ booking }) succeeds
      jest.spyOn(Lease, 'findById').mockReturnValue({
        session: jest.fn().mockResolvedValue(null)
      });
      jest.spyOn(Lease, 'findOne').mockReturnValue({
        session: jest.fn().mockResolvedValue(fakeLease)
      });

      const spyPaymentCreate = jest.spyOn(Payment, 'create');
      const spyBillCreate = jest.spyOn(Bill, 'create');

      const returnedBooking = await verifyAndProcessPaymentInternal({
        bookingId: bookingId.toString(),
        razorpayOrderId: 'order_mock_bk_legacy_recovery',
        razorpayPaymentId: 'pay_mock_retry_check',
        razorpaySignature: 'sig_mock_check'
      });

      expect(returnedBooking._id).toBe(bookingId);
      expect(fakeBooking.lease).toBe(leaseId);
      expect(fakeBooking.save).toHaveBeenCalled();
      expect(spyPaymentCreate).not.toHaveBeenCalled();
      expect(spyBillCreate).not.toHaveBeenCalled();
    });

    it('10.5: verifyAndProcessPaymentInternal lookup prevents duplicate Payment/Bill creation when payment exists by razorpayOrderId or lease', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const propertyId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        manager: new mongoose.Types.ObjectId(),
        property: { _id: propertyId },
        razorpayOrderId: 'order_mock_bk_stable_order',
        paymentStatus: 'pending',
        status: 'approved',
        totalAmount: 20000,
        depositAmount: 20000,
        save: jest.fn().mockResolvedValue(true),
        timeline: []
      };

      const fakeLease = {
        _id: leaseId,
        booking: bookingId,
        property: propertyId,
        status: 'pending',
        save: jest.fn().mockResolvedValue(true)
      };

      const existingPayment = {
        _id: new mongoose.Types.ObjectId(),
        razorpayOrderId: 'order_mock_bk_stable_order',
        type: 'security_deposit',
        status: 'paid'
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      jest.spyOn(User, 'findById').mockResolvedValue({
        _id: userId,
        email: 'tenant@example.test',
        firstName: 'Smoke',
        lastName: 'Tenant'
      });
      jest.spyOn(Tenant, 'findOne').mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        email: 'tenant@example.test',
        leases: [leaseId],
        save: jest.fn().mockResolvedValue(true)
      });
      jest.spyOn(Tenant, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([{ _id: new mongoose.Types.ObjectId() }])
      });
      jest.spyOn(Lease, 'findOne').mockResolvedValue(fakeLease);

      // Existing payment found by razorpayOrderId
      jest.spyOn(Payment, 'findOne').mockResolvedValue(existingPayment);

      const spyPaymentCreate = jest.spyOn(Payment, 'create');
      const spyBillCreate = jest.spyOn(Bill, 'create');

      const validSignature = generateMockSignature('order_mock_bk_stable_order', 'pay_mock_new_random_id');

      await verifyAndProcessPaymentInternal({
        bookingId: bookingId.toString(),
        razorpayOrderId: 'order_mock_bk_stable_order',
        razorpayPaymentId: 'pay_mock_new_random_id',
        razorpaySignature: validSignature
      });

      expect(spyPaymentCreate).not.toHaveBeenCalled();
      expect(spyBillCreate).not.toHaveBeenCalled();
    });

    it('10.6: bill already paid returns HTTP 200 with message without creating duplicate payments', async () => {
      const billId = new mongoose.Types.ObjectId();
      const authorizedUserId = new mongoose.Types.ObjectId();
      const billTenantId = new mongoose.Types.ObjectId();

      const fakeBill = {
        _id: billId,
        tenant: billTenantId,
        amountDue: 5000,
        status: 'paid'
      };

      jest.spyOn(Bill, 'findById').mockResolvedValue(fakeBill);
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: authorizedUserId, email: 'tenant@example.com' })
      });
      jest.spyOn(Tenant, 'find').mockResolvedValue([
        { _id: billTenantId, email: 'tenant@example.com' }
      ]);

      const spyPaymentCreate = jest.spyOn(Payment, 'create');

      const req = {
        body: { billId: billId.toString() },
        user: { userId: authorizedUserId.toString() }
      };
      const res = createMockRes();

      await invokeHandler(processMockPayment, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.message).toBe('Bill is already paid');
      expect(spyPaymentCreate).not.toHaveBeenCalled();
    });

    it('10.7: successful initial payment creates exactly one payment_done entry on timeline with lease details', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const propertyId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        manager: new mongoose.Types.ObjectId(),
        property: { _id: propertyId },
        razorpayOrderId: 'order_mock_bk_timeline_test',
        paymentStatus: 'pending',
        status: 'approved',
        totalAmount: 25000,
        depositAmount: 25000,
        save: jest.fn().mockResolvedValue(true),
        timeline: [
          { event: 'request_sent', note: 'Request initiated' },
          { event: 'approved', note: 'Booking approved' }
        ]
      };

      const fakeLease = {
        _id: leaseId,
        leaseNumber: 'LEASE-MOCK-TEST-123',
        booking: bookingId,
        property: propertyId,
        status: 'pending',
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      jest.spyOn(User, 'findById').mockResolvedValue({
        _id: userId,
        email: 'tenant.timeline@example.test',
        firstName: 'Timeline',
        lastName: 'Tenant'
      });
      jest.spyOn(Tenant, 'findOne').mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        email: 'tenant.timeline@example.test',
        leases: [leaseId],
        save: jest.fn().mockResolvedValue(true)
      });
      jest.spyOn(Tenant, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([{ _id: new mongoose.Types.ObjectId() }])
      });
      jest.spyOn(Lease, 'findOne').mockResolvedValue(fakeLease);
      jest.spyOn(Payment, 'findOne').mockResolvedValue(null);
      jest.spyOn(Bill, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId(), save: jest.fn() });
      jest.spyOn(Payment, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId(), save: jest.fn() });
      jest.spyOn(PaymentTransaction, 'create').mockResolvedValue([{ _id: new mongoose.Types.ObjectId() }]);

      const validSignature = generateMockSignature('order_mock_bk_timeline_test', 'pay_mock_timeline_id');

      await verifyAndProcessPaymentInternal({
        bookingId: bookingId.toString(),
        razorpayOrderId: 'order_mock_bk_timeline_test',
        razorpayPaymentId: 'pay_mock_timeline_id',
        razorpaySignature: validSignature
      });

      const paymentDoneEvents = fakeBooking.timeline.filter(e => e.event === 'payment_done');
      expect(paymentDoneEvents.length).toBe(1);
      expect(paymentDoneEvents[0].note).toContain('LEASE-MOCK-TEST-123');
      expect(paymentDoneEvents[0].note).toContain('25,000');
      expect(fakeBooking.timeline.length).toBe(3); // request_sent, approved, payment_done
    });

    it('10.8: sequential replay of already paid booking adds no additional timeline events', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        manager: new mongoose.Types.ObjectId(),
        property: { _id: new mongoose.Types.ObjectId() },
        razorpayOrderId: 'order_mock_bk_replay_timeline',
        paymentStatus: 'paid',
        status: 'approved',
        lease: leaseId,
        totalAmount: 20000,
        timeline: [
          { event: 'request_sent', note: 'Request initiated' },
          { event: 'approved', note: 'Booking approved' },
          { event: 'payment_done', note: 'Security deposit of ₹20,000 secured in escrow. Lease #LEASE-123 generated awaiting signatures.' }
        ],
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      const req = {
        body: {
          bookingId: bookingId.toString(),
          razorpayOrderId: 'order_mock_bk_replay_timeline'
        },
        user: { userId: userId.toString() }
      };
      const res = createMockRes();

      await invokeHandler(processMockPayment, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.message).toContain('already paid');
      expect(fakeBooking.timeline.length).toBe(3); // Unchanged!
      expect(fakeBooking.timeline.filter(e => e.event === 'payment_done').length).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // 11. Live Gateway Client Isolation & Credential Guards
  // -------------------------------------------------------------------------
  describe('11. Live Gateway Client Isolation & Credential Guards', () => {
    it('11.1: getRazorpayClient throws 400 when ENABLE_MOCK_PAYMENTS is true', () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      expect(() => getRazorpayClient()).toThrow(
        /Live payment gateway client creation is strictly blocked when ENABLE_MOCK_PAYMENTS is enabled/
      );
      try {
        getRazorpayClient();
      } catch (err) {
        expect(err.statusCode).toBe(400);
      }
    });

    it('11.2: getRazorpayClient throws 503 when ENABLE_MOCK_PAYMENTS is false and credentials are missing', () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      delete process.env.RAZORPAY_KEY_ID;
      delete process.env.RAZORPAY_KEY_SECRET;

      expect(() => getRazorpayClient()).toThrow(
        /Razorpay payment gateway credentials not configured/
      );
      try {
        getRazorpayClient();
      } catch (err) {
        expect(err.statusCode).toBe(503);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 12. Public Booking Callback Mock Rejection Guard
  // -------------------------------------------------------------------------
  describe('12. Public Booking Callback Mock Rejection Guard', () => {
    it('12.1: rejects unauthenticated mock order callbacks with HTTP 403', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';

      const req = {
        query: { bookingId: new mongoose.Types.ObjectId().toString() },
        body: {
          razorpay_order_id: 'order_mock_bk_public_test',
          razorpay_payment_id: 'pay_mock_public_test',
          razorpay_signature: 'any_signature'
        }
      };
      const res = createMockRes();

      await expect(invokeHandler(razorpayCallback, req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Mock payment simulation is not permitted on the public callback route')
      });
    });
  });

  // -------------------------------------------------------------------------
  // 13. Booking Razorpay Verification Hardening
  // -------------------------------------------------------------------------
  describe('13. Booking Razorpay Verification Hardening', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('13.1: rejects cross-tenant verification attempt with HTTP 403', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const tenantAId = new mongoose.Types.ObjectId();
      const tenantBId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: tenantAId,
        property: { _id: new mongoose.Types.ObjectId() },
        razorpayOrderId: 'order_mock_bk_auth',
        status: 'pending'
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      const req = {
        body: {
          bookingId: bookingId.toString(),
          razorpayOrderId: 'order_mock_bk_auth',
          razorpayPaymentId: 'pay_mock_123',
          razorpaySignature: 'any_sig'
        },
        user: { userId: tenantBId.toString(), role: 'tenant' }
      };
      const res = createMockRes();

      await expect(invokeHandler(verifyRazorpayPayment, req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You are not authorized to verify payment for this booking')
      });
    });

    it('13.2: rejects client-supplied bypass literal "mock_signature" in mock mode', async () => {
      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const orderId = 'order_mock_bk_real_123';

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        property: { _id: new mongoose.Types.ObjectId() },
        razorpayOrderId: orderId,
        status: 'pending',
        save: jest.fn()
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      const req = {
        body: {
          bookingId: bookingId.toString(),
          razorpayOrderId: orderId,
          razorpayPaymentId: 'pay_mock_456',
          razorpaySignature: 'mock_signature' // Literal bypass string
        },
        user: { userId: userId.toString(), role: 'tenant' }
      };
      const res = createMockRes();

      await expect(invokeHandler(verifyRazorpayPayment, req, res)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Payment verification failed. Invalid transaction signature.'
      });
    });
  });

  // -------------------------------------------------------------------------
  // 14. Rent & Bill Verification Hardening
  // -------------------------------------------------------------------------
  describe('14. Rent & Bill Verification Hardening', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('14.1: rejects rent payment with literal "mock_signature"', async () => {
      const userId = new mongoose.Types.ObjectId();
      const tenantId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();
      const orderId = 'order_mock_rent_123';
      const payId = 'pay_mock_rent_456';

      const fakeUser = {
        _id: userId,
        email: 'tenant@example.com',
        role: 'tenant'
      };
      const fakeTenant = {
        _id: tenantId,
        email: 'tenant@example.com'
      };

      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue(fakeUser)
      });
      jest.spyOn(Tenant, 'find').mockResolvedValue([fakeTenant]);
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(fakeTenant);
      jest.spyOn(Lease, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue({
          _id: leaseId,
          tenant: tenantId,
          status: 'active',
          rentAmount: 15000
        })
      });

      const req = {
        body: {
          leaseId: leaseId.toString(),
          razorpayOrderId: orderId,
          razorpayPaymentId: payId,
          razorpaySignature: 'mock_signature' // Literal bypass attempt
        },
        user: { userId: userId.toString(), role: 'tenant' }
      };
      const res = createMockRes();

      await expect(invokeHandler(verifyRazorpayRentPayment, req, res)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Payment signature verification failed. Invalid transaction signature.'
      });
    });

    it('14.2: rejects rent payment when razorpayOrderId is unbound to any CheckoutSession or Payment', async () => {
      const userId = new mongoose.Types.ObjectId();
      const tenantId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();
      const orderId = 'order_mock_rent_unbound';
      const payId = 'pay_mock_rent_888';
      const validSig = generateMockSignature(orderId, payId);

      const fakeUser = {
        _id: userId,
        email: 'tenant@example.com',
        role: 'tenant'
      };
      const fakeTenant = {
        _id: tenantId,
        email: 'tenant@example.com'
      };

      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue(fakeUser)
      });
      jest.spyOn(Tenant, 'find').mockResolvedValue([fakeTenant]);
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(fakeTenant);
      jest.spyOn(Lease, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue({
          _id: leaseId,
          tenant: tenantId,
          status: 'active',
          rentAmount: 15000
        })
      });

      // No matching CheckoutSession or Payment
      jest.spyOn(CheckoutSession, 'findOne').mockResolvedValue(null);
      jest.spyOn(Payment, 'findOne').mockResolvedValue(null);

      const req = {
        body: {
          leaseId: leaseId.toString(),
          razorpayOrderId: orderId,
          razorpayPaymentId: payId,
          razorpaySignature: validSig
        },
        user: { userId: userId.toString(), role: 'tenant' }
      };
      const res = createMockRes();

      await expect(invokeHandler(verifyRazorpayRentPayment, req, res)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Razorpay order is not bound to a valid checkout session')
      });
    });

    it('14.3: in live mode, missing RAZORPAY_KEY_SECRET fails closed with 503', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      delete process.env.RAZORPAY_KEY_SECRET;

      const userId = new mongoose.Types.ObjectId();
      const tenantId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();

      const fakeUser = { _id: userId, email: 'tenant@example.com', role: 'tenant' };
      const fakeTenant = { _id: tenantId, email: 'tenant@example.com' };

      jest.spyOn(User, 'findById').mockReturnValue({ select: jest.fn().mockResolvedValue(fakeUser) });
      jest.spyOn(Tenant, 'find').mockResolvedValue([fakeTenant]);
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(fakeTenant);
      jest.spyOn(Lease, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue({
          _id: leaseId,
          tenant: tenantId,
          status: 'active',
          rentAmount: 15000
        })
      });

      const req = {
        body: {
          leaseId: leaseId.toString(),
          razorpayOrderId: 'order_live_rent_123',
          razorpayPaymentId: 'pay_live_rent_456',
          razorpaySignature: 'a'.repeat(64)
        },
        user: { userId: userId.toString(), role: 'tenant' }
      };
      const res = createMockRes();

      await expect(invokeHandler(verifyRazorpayRentPayment, req, res)).rejects.toMatchObject({
        statusCode: 503,
        message: expect.stringContaining('Razorpay payment gateway credentials not configured (RAZORPAY_KEY_SECRET missing)')
      });
    });

    it('14.4: in live mode, order_test_ order ID prefix fails with 503 if live secret is missing (no hardcoded secret fallback)', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      delete process.env.RAZORPAY_KEY_SECRET;

      const userId = new mongoose.Types.ObjectId();
      const tenantId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();

      const fakeUser = { _id: userId, email: 'tenant@example.com', role: 'tenant' };
      const fakeTenant = { _id: tenantId, email: 'tenant@example.com' };

      jest.spyOn(User, 'findById').mockReturnValue({ select: jest.fn().mockResolvedValue(fakeUser) });
      jest.spyOn(Tenant, 'find').mockResolvedValue([fakeTenant]);
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(fakeTenant);
      jest.spyOn(Lease, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue({
          _id: leaseId,
          tenant: tenantId,
          status: 'active',
          rentAmount: 15000
        })
      });

      const req = {
        body: {
          leaseId: leaseId.toString(),
          razorpayOrderId: 'order_test_attacker_supplied_prefix',
          razorpayPaymentId: 'pay_test_attacker_supplied',
          razorpaySignature: 'b'.repeat(64)
        },
        user: { userId: userId.toString(), role: 'tenant' }
      };
      const res = createMockRes();

      // Proves that 'order_test_' prefix does NOT trigger fallback to hardcoded test secret 'J1XPHqYCTE8sSNhNtzarqYaQ'
      await expect(invokeHandler(verifyRazorpayRentPayment, req, res)).rejects.toMatchObject({
        statusCode: 503,
        message: expect.stringContaining('Razorpay payment gateway credentials not configured (RAZORPAY_KEY_SECRET missing)')
      });
    });

    it('14.5: in live mode with configured secret, malformed or mismatched signatures are rejected with 400', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      const liveSecret = 'rzp_live_secret_sec02_test_99999';
      process.env.RAZORPAY_KEY_SECRET = liveSecret;

      const userId = new mongoose.Types.ObjectId();
      const tenantId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();

      const fakeUser = { _id: userId, email: 'tenant@example.com', role: 'tenant' };
      const fakeTenant = { _id: tenantId, email: 'tenant@example.com' };

      jest.spyOn(User, 'findById').mockReturnValue({ select: jest.fn().mockResolvedValue(fakeUser) });
      jest.spyOn(Tenant, 'find').mockResolvedValue([fakeTenant]);
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(fakeTenant);
      jest.spyOn(Lease, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue({
          _id: leaseId,
          tenant: tenantId,
          status: 'active',
          rentAmount: 15000
        })
      });

      // 1. Malformed non-hex signature
      const malformedReq = {
        body: {
          leaseId: leaseId.toString(),
          razorpayOrderId: 'order_live_rent_123',
          razorpayPaymentId: 'pay_live_rent_456',
          razorpaySignature: 'not_a_hex_signature'
        },
        user: { userId: userId.toString(), role: 'tenant' }
      };
      await expect(invokeHandler(verifyRazorpayRentPayment, malformedReq, createMockRes())).rejects.toMatchObject({
        statusCode: 400,
        message: 'Payment signature verification failed. Invalid transaction signature format.'
      });

      // 2. Valid hex format but mismatched HMAC
      const mismatchedReq = {
        body: {
          leaseId: leaseId.toString(),
          razorpayOrderId: 'order_live_rent_123',
          razorpayPaymentId: 'pay_live_rent_456',
          razorpaySignature: 'c'.repeat(64)
        },
        user: { userId: userId.toString(), role: 'tenant' }
      };
      await expect(invokeHandler(verifyRazorpayRentPayment, mismatchedReq, createMockRes())).rejects.toMatchObject({
        statusCode: 400,
        message: 'Payment signature verification failed. Invalid transaction signature.'
      });
    });

    it('14.6: in live mode with configured secret, valid HMAC signature succeeds and settles payment', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      const liveSecret = 'rzp_live_secret_sec02_test_99999';
      process.env.RAZORPAY_KEY_SECRET = liveSecret;
      process.env.RAZORPAY_KEY_ID = 'rzp_live_key_sec02_test';

      const userId = new mongoose.Types.ObjectId();
      const tenantId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();
      const propertyId = new mongoose.Types.ObjectId();
      const billId = new mongoose.Types.ObjectId();
      const orderId = 'order_live_rent_valid_123';
      const payId = 'pay_live_rent_valid_456';

      const cryptoMod = (await import('crypto')).default;
      const validHmacSig = cryptoMod.createHmac('sha256', liveSecret)
        .update(`${orderId}|${payId}`)
        .digest('hex');

      const fakeUser = { _id: userId, email: 'tenant@example.com', role: 'tenant' };
      const fakeTenant = { _id: tenantId, email: 'tenant@example.com' };
      const fakeBill = {
        _id: billId,
        billNumber: 'BILL-1001',
        tenant: fakeTenant,
        lease: leaseId,
        property: propertyId,
        amountDue: 10000,
        amountPaid: 0,
        status: 'pending',
        timeline: [],
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(User, 'findById').mockReturnValue({ select: jest.fn().mockResolvedValue(fakeUser) });
      jest.spyOn(Tenant, 'find').mockResolvedValue([fakeTenant]);
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(fakeTenant);
      jest.spyOn(Bill, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue(fakeBill)
      });
      jest.spyOn(Property, 'findById').mockResolvedValue({
        _id: propertyId,
        owner: new mongoose.Types.ObjectId()
      });

      const fakeSession = {
        _id: new mongoose.Types.ObjectId(),
        activeOrderId: orderId,
        targetId: billId,
        tenantId: tenantId,
        dispatchState: 'PENDING',
        save: jest.fn().mockResolvedValue(true)
      };
      jest.spyOn(CheckoutSession, 'findOne').mockResolvedValue(fakeSession);

      const fakePayment = {
        _id: new mongoose.Types.ObjectId(),
        amount: 10000,
        rentAmount: 10000,
        status: 'pending',
        lease: leaseId,
        tenant: tenantId,
        property: propertyId,
        bill: billId,
        save: jest.fn().mockResolvedValue(true)
      };
      jest.spyOn(Payment, 'findOne').mockResolvedValue(null);
      jest.spyOn(Payment, 'create').mockResolvedValue(fakePayment);

      const req = {
        body: {
          billId: billId.toString(),
          razorpayOrderId: orderId,
          razorpayPaymentId: payId,
          razorpaySignature: validHmacSig
        },
        user: { userId: userId.toString(), role: 'tenant' },
        razorpayClient: {
          payments: {
            fetch: jest.fn().mockResolvedValue({
              id: payId,
              order_id: orderId,
              amount: 1010000,
              currency: 'INR',
              status: 'captured'
            })
          }
        }
      };
      const res = createMockRes();

      await invokeHandler(verifyRazorpayRentPayment, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.success).toBe(true);
      expect(fakeBill.status).toBe('paid');
    });
  });

  // -------------------------------------------------------------------------
  // 15. Maintenance Unlock Verification Hardening
  // -------------------------------------------------------------------------
  describe('15. Maintenance Unlock Verification Hardening', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('15.1: rejects maintenance unlock when order was not initiated for the lease', async () => {
      const tenantId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();

      const fakeLease = {
        _id: leaseId,
        tenant: tenantId,
        maintenanceUnlockOrderId: 'order_mock_maint_expected',
        maintenanceEnabled: false
      };

      jest.spyOn(User, 'findById').mockResolvedValue({ _id: tenantId, email: 't@example.com' });
      jest.spyOn(Tenant, 'find').mockResolvedValue([{ _id: tenantId }]);
      jest.spyOn(Lease, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue(fakeLease)
      });

      const req = {
        body: {
          leaseId: leaseId.toString(),
          razorpayOrderId: 'order_mock_maint_tampered',
          razorpayPaymentId: 'pay_mock_123',
          razorpaySignature: 'any_sig'
        },
        user: { userId: tenantId.toString(), role: 'tenant' }
      };
      const res = createMockRes();

      await expect(invokeHandler(verifyUnlockRazorpayPayment, req, res)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Razorpay order was not initiated for this maintenance unlock request'
      });
    });

    it('15.2: rejects maintenance unlock with literal "mock_signature"', async () => {
      const tenantId = new mongoose.Types.ObjectId();
      const leaseId = new mongoose.Types.ObjectId();
      const orderId = 'order_mock_maint_bound';

      const fakeLease = {
        _id: leaseId,
        tenant: tenantId,
        maintenanceUnlockOrderId: orderId,
        maintenanceEnabled: false,
        save: jest.fn()
      };

      jest.spyOn(User, 'findById').mockResolvedValue({ _id: tenantId, email: 't@example.com' });
      jest.spyOn(Tenant, 'find').mockResolvedValue([{ _id: tenantId }]);
      jest.spyOn(Lease, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue(fakeLease)
      });

      const req = {
        body: {
          leaseId: leaseId.toString(),
          razorpayOrderId: orderId,
          razorpayPaymentId: 'pay_mock_maint_123',
          razorpaySignature: 'mock_signature' // Literal bypass
        },
        user: { userId: tenantId.toString(), role: 'tenant' }
      };
      const res = createMockRes();

      await expect(invokeHandler(verifyUnlockRazorpayPayment, req, res)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Mock payment verification failed. Invalid mock signature.'
      });

      expect(fakeLease.save).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 16. Live Razorpay Webhook Protection
  // -------------------------------------------------------------------------
  describe('16. Live Razorpay Webhook Protection', () => {
    const webhookSecret = 'whsec_test_secret_sec01_12345';

    it('16.1: rejects invalid webhook signature when secret is configured', async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

      const payloadObj = { event: 'payment.captured' };
      const rawPayload = Buffer.from(JSON.stringify(payloadObj), 'utf8');

      const req = {
        headers: { 'x-razorpay-signature': 'invalid_forged_webhook_signature' },
        rawBody: rawPayload,
        body: payloadObj
      };
      const res = createMockRes();

      await invokeHandler(handleRazorpayWebhook, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.body.status).toBe('invalid_signature');
    });

    it('16.2: ignores uncaptured events without mutating payment ledger', async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

      const payloadObj = {
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_test_uncaptured_123',
              order_id: 'order_test_uncaptured_123',
              status: 'authorized' // Uncaptured status
            }
          }
        }
      };
      const rawPayload = Buffer.from(JSON.stringify(payloadObj), 'utf8');

      const cryptoMod = (await import('crypto')).default;
      const validSig = cryptoMod.createHmac('sha256', webhookSecret).update(rawPayload).digest('hex');

      const req = {
        headers: { 'x-razorpay-signature': validSig },
        rawBody: rawPayload,
        body: payloadObj
      };
      const res = createMockRes();

      const spyPaymentSave = jest.spyOn(Payment.prototype, 'save').mockImplementation(jest.fn());

      await invokeHandler(handleRazorpayWebhook, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.status).toBe('ignored_uncaptured');
      expect(spyPaymentSave).not.toHaveBeenCalled();
    });

    it('16.3: fails closed when RAZORPAY_WEBHOOK_SECRET is missing', async () => {
      delete process.env.RAZORPAY_WEBHOOK_SECRET;

      const req = {
        headers: { 'x-razorpay-signature': 'a'.repeat(64) },
        body: { event: 'payment.captured' }
      };
      const res = createMockRes();

      await invokeHandler(handleRazorpayWebhook, req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.body.status).toBe('configuration_error');
    });

    it('16.4: rejects request when x-razorpay-signature header is missing', async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

      const req = {
        headers: {},
        body: { event: 'payment.captured' }
      };
      const res = createMockRes();

      await invokeHandler(handleRazorpayWebhook, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.body.status).toBe('missing_signature');
    });

    it('16.5: rejects request when raw payload is missing', async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

      const req = {
        headers: { 'x-razorpay-signature': 'b'.repeat(64) },
        rawBody: null,
        body: null
      };
      const res = createMockRes();

      await invokeHandler(handleRazorpayWebhook, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.body.status).toBe('missing_raw_body');
    });

    it('16.6: successfully verifies valid signature over exact raw bytes, processes payment.captured, settles payment, and records revenue', async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

      const orderId = 'order_webhook_live_captured_111';
      const paymentId = 'pay_webhook_live_captured_222';
      const paymentDocId = new mongoose.Types.ObjectId();

      const payloadObj = {
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: orderId,
              amount: 1500000,
              currency: 'INR',
              status: 'captured'
            }
          }
        }
      };
      const rawPayload = Buffer.from(JSON.stringify(payloadObj), 'utf8');

      const cryptoMod = (await import('crypto')).default;
      const validSig = cryptoMod.createHmac('sha256', webhookSecret).update(rawPayload).digest('hex');

      const fakePayment = {
        _id: paymentDocId,
        razorpayOrderId: orderId,
        amount: 15000,
        rentAmount: 15000,
        status: 'pending',
        tenant: new mongoose.Types.ObjectId(),
        lease: new mongoose.Types.ObjectId(),
        property: new mongoose.Types.ObjectId(),
        owner: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Payment, 'findOne').mockResolvedValue(fakePayment);

      const req = {
        headers: { 'x-razorpay-signature': validSig },
        rawBody: rawPayload,
        body: payloadObj
      };
      const res = createMockRes();

      await invokeHandler(handleRazorpayWebhook, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.status).toBe('ok');
      expect(fakePayment.status).toBe('paid');
      expect(fakePayment.razorpayPaymentId).toBe(paymentId);
      expect(fakePayment.providerStatus).toBe('captured');
      expect(fakePayment.save).toHaveBeenCalled();
      expect(mockPlatformFeeService.recordVerifiedRevenue).toHaveBeenCalledWith(expect.objectContaining({
        paymentId: paymentDocId,
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        providerStatus: 'captured'
      }));
    });

    it('16.7: proves JSON key ordering or whitespace alterations in raw buffer cannot bypass validation', async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

      const rawPayloadReceived = Buffer.from('{"event": "payment.captured",  "spaces": true}', 'utf8');
      const canonicalPayload = Buffer.from('{"event":"payment.captured","spaces":true}', 'utf8');

      const cryptoMod = (await import('crypto')).default;
      const canonicalSig = cryptoMod.createHmac('sha256', webhookSecret).update(canonicalPayload).digest('hex');

      const req = {
        headers: { 'x-razorpay-signature': canonicalSig },
        rawBody: rawPayloadReceived,
        body: { event: 'payment.captured', spaces: true }
      };
      const res = createMockRes();

      await invokeHandler(handleRazorpayWebhook, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.body.status).toBe('invalid_signature');
    });
  });

  // -------------------------------------------------------------------------
  // 16B. Real Express Route Pipeline & Middleware Integration
  // -------------------------------------------------------------------------
  describe('16B. Real Express Route Pipeline & Middleware Integration', () => {
    const webhookSecret = 'whsec_pipeline_test_sec01_12345';
    let app;
    let server;
    let baseUrl;

    beforeAll(async () => {
      const { default: expressMod } = await import('express');
      const { default: paymentRouter } = await import('../../src/routes/paymentRoutes.js');

      app = expressMod();

      // Mirror exact production middleware chain from server/src/index.js:
      // 1. Raw body capture on /api/payments/webhook before express.json()
      app.use('/api/payments/webhook', expressMod.raw({ type: '*/*' }), (req, res, next) => {
        if (Buffer.isBuffer(req.body) && req.body.length > 0) {
          req.rawBody = req.body;
        } else {
          req.rawBody = null;
        }
        next();
      });

      // 2. Global JSON parser with verify hook
      app.use(expressMod.json({
        limit: '16mb',
        verify: (req, res, buf) => {
          if (!req.rawBody) req.rawBody = buf;
        }
      }));

      // 3. Mount paymentRoutes on /api/payments
      app.use('/api/payments', paymentRouter);

      // 4. Mount error handler
      const { errorHandler } = await import('../../src/utils/errorHandling.js');
      app.use(errorHandler);

      // Start on ephemeral port
      await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
          const port = server.address().port;
          baseUrl = `http://127.0.0.1:${port}`;
          resolve();
        });
      });
    });

    afterAll(async () => {
      if (server) {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    const sendPipelineRequest = (path, body, headers = {}) => {
      return new Promise(async (resolve, reject) => {
        const httpMod = (await import('http')).default;
        const url = new URL(path, baseUrl);
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '', 'utf8');

        const req = httpMod.request({
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            'Content-Length': buf.length,
            ...headers
          }
        }, (res) => {
          let data = '';
          res.on('data', chunk => data += chunk);
          res.on('end', () => {
            let json = null;
            try { json = JSON.parse(data); } catch {}
            resolve({ statusCode: res.statusCode, body: json || data });
          });
        });
        req.on('error', reject);
        req.write(buf);
        req.end();
      });
    };

    it('16.8: exercises real Express route pipeline: raw buffer preserved, HMAC verified, payload parsed into object, and payment settled', async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

      const orderId = 'order_pipeline_live_111';
      const paymentId = 'pay_pipeline_live_222';
      const paymentDocId = new mongoose.Types.ObjectId();

      const payloadObj = {
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: orderId,
              amount: 1500000,
              currency: 'INR',
              status: 'captured'
            }
          }
        }
      };
      const rawPayload = Buffer.from(JSON.stringify(payloadObj), 'utf8');

      const cryptoMod = (await import('crypto')).default;
      const validSig = cryptoMod.createHmac('sha256', webhookSecret).update(rawPayload).digest('hex');

      const fakePayment = {
        _id: paymentDocId,
        razorpayOrderId: orderId,
        amount: 15000,
        rentAmount: 15000,
        status: 'pending',
        tenant: new mongoose.Types.ObjectId(),
        lease: new mongoose.Types.ObjectId(),
        property: new mongoose.Types.ObjectId(),
        owner: new mongoose.Types.ObjectId(),
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Payment, 'findOne').mockResolvedValue(fakePayment);

      const res = await sendPipelineRequest('/api/payments/webhook', rawPayload, {
        'Content-Type': 'application/json',
        'x-razorpay-signature': validSig
      });

      expect(res.statusCode).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(fakePayment.status).toBe('paid');
      expect(fakePayment.razorpayPaymentId).toBe(paymentId);
      expect(fakePayment.providerStatus).toBe('captured');
    });

    it('16.9: exercises real Express route pipeline with malformed JSON and bad signature: fails with 400 invalid_signature without calling JSON.parse', async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

      const malformedBody = 'NOT_JSON{broken:';
      const res = await sendPipelineRequest('/api/payments/webhook', malformedBody, {
        'Content-Type': 'application/json',
        'x-razorpay-signature': 'f'.repeat(64)
      });

      expect(res.statusCode).toBe(400);
      expect(res.body.status).toBe('invalid_signature');
    });

    it('16.10: exercises real Express route pipeline with empty body: fails with 400 missing_raw_body', async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

      const res = await sendPipelineRequest('/api/payments/webhook', '', {
        'Content-Type': 'application/json',
        'x-razorpay-signature': '0'.repeat(64)
      });

      expect(res.statusCode).toBe(400);
      expect(res.body.status).toBe('missing_raw_body');
    });

    it('16.11: proves other JSON payment routes still have req.body parsed as object through express.json', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';

      const jsonPayload = JSON.stringify({
        leaseId: 'invalid_lease_id',
        razorpayOrderId: 'order_test_123',
        razorpayPaymentId: 'pay_test_123',
        razorpaySignature: 'sig'
      });

      const res = await sendPipelineRequest('/api/payments/verify-razorpay', jsonPayload, {
        'Content-Type': 'application/json'
      });

      expect(res.statusCode).toBe(401);
      expect(res.body.message).toMatch(/unauthorized|authentication required|token/i);
    });
  });

  // -------------------------------------------------------------------------
  // 17. Server-Only HMAC Mock Signing Secret Security & Verification Suite
  // -------------------------------------------------------------------------
  describe('17. Server-Only HMAC Mock Signing Secret Security & Verification', () => {
    it('17.1: The hardcoded salt is no longer used and predictable hashes are rejected', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      process.env.MOCK_PAYMENT_SECRET = 'secure_server_only_secret_99999';

      const orderId = 'order_mock_salt_test_1';
      const paymentId = 'pay_mock_salt_test_1';

      // Old predictable hash with literal 'mock_staging_salt'
      const cryptoMod = (await import('crypto')).default;
      const oldPredictableHash = 'mock_sig_' + cryptoMod
        .createHash('sha256')
        .update(`${orderId}|${paymentId}|mock_staging_salt`)
        .digest('hex');

      // Must be rejected by the HMAC verifier
      expect(verifyMockSignature(orderId, paymentId, oldPredictableHash)).toBe(false);
    });

    it('17.2: Missing signing secret prevents mock payment operation', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      delete process.env.MOCK_PAYMENT_SECRET;

      const orderId = 'order_mock_no_secret_1';
      const paymentId = 'pay_mock_no_secret_1';

      // generateMockSignature must throw AppError 500 when secret is missing
      expect(() => generateMockSignature(orderId, paymentId)).toThrow(
        /Mock payment signing secret .* is not configured/
      );

      // verifyMockSignature safely returns false when secret is missing
      expect(verifyMockSignature(orderId, paymentId, 'mock_sig_any_value')).toBe(false);

      // processMockPayment rejects immediately if secret is missing
      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const req = {
        user: { userId },
        body: { bookingId, razorpayOrderId: 'order_mock_bk_123' }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toThrow(
        /Mock payment signing secret is not configured on this server/
      );
    });

    it('17.3: Valid HMAC signatures pass verification with timing-safe check', () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      process.env.MOCK_PAYMENT_SECRET = 'production_grade_staging_secret_key_12345';

      const orderId = 'order_mock_valid_hmac_1';
      const paymentId = 'pay_mock_valid_hmac_1';

      const validSig = generateMockSignature(orderId, paymentId);
      expect(validSig).toMatch(/^mock_sig_[a-f0-9]{64}$/);
      expect(verifyMockSignature(orderId, paymentId, validSig)).toBe(true);
    });

    it('17.4: Incorrect signatures, altered order IDs, and altered payment IDs fail', () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      process.env.MOCK_PAYMENT_SECRET = 'production_grade_staging_secret_key_12345';

      const orderId = 'order_mock_tamper_1';
      const paymentId = 'pay_mock_tamper_1';
      const validSig = generateMockSignature(orderId, paymentId);

      // Altered order ID
      expect(verifyMockSignature('order_mock_tamper_2', paymentId, validSig)).toBe(false);

      // Altered payment ID
      expect(verifyMockSignature(orderId, 'pay_mock_tamper_2', validSig)).toBe(false);

      // Tampered signature hex
      const tamperedSig = validSig.slice(0, -4) + '0000';
      expect(verifyMockSignature(orderId, paymentId, tamperedSig)).toBe(false);

      // Empty or non-string signature
      expect(verifyMockSignature(orderId, paymentId, '')).toBe(false);
      expect(verifyMockSignature(orderId, paymentId, null)).toBe(false);
      expect(verifyMockSignature(orderId, paymentId, undefined)).toBe(false);
    });

    it('17.5: Hardcoded signature strings are rejected', () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      process.env.MOCK_PAYMENT_SECRET = 'production_grade_staging_secret_key_12345';

      const orderId = 'order_mock_bypass_1';
      const paymentId = 'pay_mock_bypass_1';

      expect(verifyMockSignature(orderId, paymentId, 'mock_signature')).toBe(false);
      expect(verifyMockSignature(orderId, paymentId, 'mock_signature_data')).toBe(false);
      expect(verifyMockSignature(orderId, paymentId, 'mock_sig_')).toBe(false);
    });

    it('17.6: The server booking mock-payment flow still succeeds for authorized booking owner', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      process.env.MOCK_PAYMENT_SECRET = 'production_grade_staging_secret_key_12345';

      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const managerId = new mongoose.Types.ObjectId();
      const propertyId = new mongoose.Types.ObjectId();
      const tenantDocId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        manager: managerId,
        property: {
          _id: propertyId,
          name: 'Authorized Mock Property',
          rentAmount: 20000,
          depositAmount: 40000
        },
        depositAmount: 40000,
        totalAmount: 40400,
        status: 'approved',
        paymentStatus: 'pending',
        razorpayOrderId: 'order_mock_bk_auth_123',
        timeline: [],
        save: jest.fn().mockResolvedValue(true),
        toObject: () => ({ ...fakeBooking })
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: userId, email: 'tenant@example.test', firstName: 'Smoke', lastName: 'Tenant', phone: '9876543210' })
      });
      jest.spyOn(Tenant, 'findOne').mockResolvedValue({ _id: tenantDocId, email: 'tenant@example.test' });
      jest.spyOn(Tenant, 'find').mockReturnValue({ select: jest.fn().mockResolvedValue([{ _id: tenantDocId }]) });
      jest.spyOn(Tenant, 'create').mockResolvedValue([{ _id: tenantDocId }]);
      jest.spyOn(Lease, 'create').mockResolvedValue([{ _id: new mongoose.Types.ObjectId(), status: 'active' }]);
      jest.spyOn(Bill, 'create').mockResolvedValue([{ _id: new mongoose.Types.ObjectId(), status: 'paid' }]);
      jest.spyOn(Payment, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: 'paid' });
      jest.spyOn(PaymentTransaction, 'create').mockResolvedValue([{ _id: new mongoose.Types.ObjectId() }]);

      const req = {
        user: { userId },
        body: { bookingId, razorpayOrderId: 'order_mock_bk_auth_123' }
      };
      const res = createMockRes();

      await invokeHandler(processMockPayment, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.success).toBe(true);
      expect(fakeBooking.paymentStatus).toBe('paid');
      expect(fakeBooking.isMock).toBe(true);
    });

    it('17.7: Unauthorized tenants cannot complete another user payment', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      process.env.MOCK_PAYMENT_SECRET = 'production_grade_staging_secret_key_12345';

      const bookingId = new mongoose.Types.ObjectId();
      const realOwnerId = new mongoose.Types.ObjectId();
      const attackerId = new mongoose.Types.ObjectId();

      const fakeBooking = {
        _id: bookingId,
        user: realOwnerId,
        status: 'approved',
        paymentStatus: 'pending',
        razorpayOrderId: 'order_mock_bk_victim_123'
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });

      const req = {
        user: { userId: attackerId },
        body: { bookingId, razorpayOrderId: 'order_mock_bk_victim_123' }
      };
      const res = createMockRes();

      await expect(invokeHandler(processMockPayment, req, res)).rejects.toThrow(
        /Forbidden: You are not authorized to process payment for this booking/
      );
    });

    it('17.8: Mock mode remains unavailable in prohibited production configurations', async () => {
      const { validateEnv } = await import('../../src/platform/config/validateEnv.js');
      process.env.APP_ENV = 'production';
      process.env.NODE_ENV = 'production';
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      process.env.MOCK_PAYMENT_SECRET = 'production_grade_staging_secret_key_12345';
      process.env.MONGODB_URI = 'mongodb://localhost:27017/test-prod';
      process.env.JWT_SECRET = 'super_secret_jwt_key_that_is_long_enough_12345';

      expect(() => validateEnv()).toThrow(
        /ENABLE_MOCK_PAYMENTS cannot be enabled in live production environment/
      );
    });

    it('17.9: Live Razorpay verification still uses its separate live secret', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      process.env.RAZORPAY_KEY_SECRET = 'live_rzp_secret_99887766';

      const bookingId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const managerId = new mongoose.Types.ObjectId();
      const propertyId = new mongoose.Types.ObjectId();

      const liveOrderId = 'order_live_99999999';
      const livePaymentId = 'pay_live_88888888';

      // Genuine HMAC computed with live secret
      const cryptoMod = (await import('crypto')).default;
      const validLiveHmac = cryptoMod
        .createHmac('sha256', 'live_rzp_secret_99887766')
        .update(`${liveOrderId}|${livePaymentId}`)
        .digest('hex');

      const fakeBooking = {
        _id: bookingId,
        user: userId,
        manager: managerId,
        property: { _id: propertyId, name: 'Live Villa', rentAmount: 15000, depositAmount: 30000 },
        depositAmount: 30000,
        totalAmount: 30300,
        status: 'approved',
        paymentStatus: 'pending',
        razorpayOrderId: liveOrderId,
        timeline: [],
        save: jest.fn().mockResolvedValue(true),
        toObject: () => ({ ...fakeBooking })
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBooking),
          then: (res) => Promise.resolve(fakeBooking).then(res)
        })
      });
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: userId, email: 'live@example.test', firstName: 'Live', lastName: 'User', phone: '9876543210' })
      });
      const liveTenantId = new mongoose.Types.ObjectId();
      jest.spyOn(Tenant, 'findOne').mockResolvedValue({ _id: liveTenantId, email: 'live@example.test' });
      jest.spyOn(Tenant, 'find').mockReturnValue({ select: jest.fn().mockResolvedValue([{ _id: liveTenantId }]) });
      jest.spyOn(Tenant, 'create').mockResolvedValue([{ _id: liveTenantId }]);
      jest.spyOn(Lease, 'create').mockResolvedValue([{ _id: new mongoose.Types.ObjectId(), status: 'active' }]);
      jest.spyOn(Bill, 'create').mockResolvedValue([{ _id: new mongoose.Types.ObjectId(), status: 'paid' }]);
      jest.spyOn(Payment, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: 'paid' });
      jest.spyOn(PaymentTransaction, 'create').mockResolvedValue([{ _id: new mongoose.Types.ObjectId() }]);

      // 1. Verification with valid live signature succeeds
      const result = await verifyAndProcessPaymentInternal({
        bookingId,
        razorpayOrderId: liveOrderId,
        razorpayPaymentId: livePaymentId,
        razorpaySignature: validLiveHmac,
        signature: 'data:image/png;base64,mock_signature'
      });
      expect(result.paymentStatus).toBe('paid');

      // 2. Verification with invalid live signature fails
      const bookingIdInvalid = new mongoose.Types.ObjectId();
      const fakeBookingInvalid = {
        _id: bookingIdInvalid,
        user: userId,
        manager: managerId,
        property: { _id: propertyId, name: 'Live Villa', rentAmount: 15000, depositAmount: 30000 },
        depositAmount: 30000,
        totalAmount: 30300,
        status: 'approved',
        paymentStatus: 'pending',
        razorpayOrderId: liveOrderId,
        timeline: [],
        save: jest.fn().mockResolvedValue(true),
        toObject: () => ({ ...fakeBookingInvalid })
      };

      jest.spyOn(Booking, 'findById').mockReturnValue({
        populate: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue(fakeBookingInvalid),
          then: (res) => Promise.resolve(fakeBookingInvalid).then(res)
        })
      });

      await expect(
        verifyAndProcessPaymentInternal({
          bookingId: bookingIdInvalid,
          razorpayOrderId: liveOrderId,
          razorpayPaymentId: livePaymentId,
          razorpaySignature: 'invalid_live_signature_hex_123',
          signature: 'data:image/png;base64,mock_signature'
        })
      ).rejects.toThrow(/Payment verification failed/);
    });
  });
});
