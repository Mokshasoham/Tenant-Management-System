import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import { AppError } from '../../src/utils/errorHandling.js';

// ---------------------------------------------------------------------------
// 1. Hoisted mock declarations for ESM
// ---------------------------------------------------------------------------
const mockRazorpayOrdersCreate = jest.fn().mockResolvedValue({
  id: 'order_live_rzp_sub_123'
});

jest.unstable_mockModule('razorpay', () => ({
  default: jest.fn().mockImplementation(() => ({
    orders: {
      create: mockRazorpayOrdersCreate
    },
    payments: {
      fetch: jest.fn()
    }
  }))
}));

// ---------------------------------------------------------------------------
// 2. Dynamic imports after mocking
// ---------------------------------------------------------------------------
const { default: User } = await import('../../src/models/User.js');
const { default: Subscription } = await import('../../src/models/Subscription.js');
const { default: Payment } = await import('../../src/models/Payment.js');
const { default: PlatformSetting } = await import('../../src/models/PlatformSetting.js');
const { default: Property } = await import('../../src/models/Property.js');
const { default: Lease } = await import('../../src/models/Lease.js');
const {
  createSubscriptionOrder,
  verifySubscriptionPayment,
  getPlanConfigs
} = await import('../../src/services/subscriptionService.js');
const {
  generateMockSignature,
  verifyMockSignature
} = await import('../../src/services/paymentGatewayService.js');

describe('Subscription Payment Order Binding & Signature Hardening Suite', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.MOCK_PAYMENT_SECRET = 'test_mock_secret_sub_security_suite_12345';
    jest.clearAllMocks();
    jest.spyOn(PlatformSetting, 'findOne').mockReturnValue({
      sort: jest.fn().mockResolvedValue(null)
    });
    jest.spyOn(Property, 'countDocuments').mockResolvedValue(0);
    jest.spyOn(Lease, 'countDocuments').mockResolvedValue(0);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('1. createSubscriptionOrder Order Binding', () => {
    it('1.1: binds pendingOrderId and pendingPlanId on subscription document in mock mode', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      const userId = new mongoose.Types.ObjectId();

      jest.spyOn(User, 'findById').mockResolvedValue({
        _id: userId,
        email: 'manager@example.com',
        role: 'manager'
      });

      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: null,
        pendingPlanId: null,
        pendingBillingCycle: null,
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      const result = await createSubscriptionOrder(userId, 'manager', 'pro', 'monthly');

      expect(result.orderId).toMatch(/^order_mock_sub_/);
      expect(result.isMock).toBe(true);
      expect(fakeSub.pendingOrderId).toBe(result.orderId);
      expect(fakeSub.pendingPlanId).toBe('pro');
      expect(fakeSub.pendingBillingCycle).toBe('monthly');
      expect(fakeSub.save).toHaveBeenCalled();
    });
  });

  describe('2. verifySubscriptionPayment Order Binding Enforcement', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('2.1: rejects upgrade when no pending order was ever initiated for the user', async () => {
      const userId = new mongoose.Types.ObjectId();

      // No pending order
      jest.spyOn(Subscription, 'findOne').mockResolvedValue(null);

      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'monthly',
          razorpayOrderId: 'order_mock_sub_fabricated',
          razorpayPaymentId: 'pay_mock_123',
          razorpaySignature: 'mock_signature'
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Razorpay order was not initiated for this user or subscription upgrade')
      });
    });

    it('2.2: rejects upgrade when order ID does not match the pending order on the user subscription', async () => {
      const userId = new mongoose.Types.ObjectId();

      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: 'order_mock_sub_legit_111',
        pendingPlanId: 'pro'
      };

      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'monthly',
          razorpayOrderId: 'order_mock_sub_mismatched_222',
          razorpayPaymentId: 'pay_mock_123',
          razorpaySignature: 'mock_signature'
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Razorpay order was not initiated for this user or subscription upgrade')
      });
    });

    it('2.3: rejects upgrade when target plan differs from the plan for which order was initiated', async () => {
      const userId = new mongoose.Types.ObjectId();

      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: 'order_mock_sub_legit_111',
        pendingPlanId: 'starter' // Initiated for starter
      };

      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      // Caller attempts to verify for 'pro' (higher tier) using the starter order
      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'monthly',
          razorpayOrderId: 'order_mock_sub_legit_111',
          razorpayPaymentId: 'pay_mock_123',
          razorpaySignature: 'mock_signature'
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: 'Subscription plan does not match the initiated upgrade order'
      });
    });
  });

  describe('3. verifySubscriptionPayment Signature Verification Hardening', () => {
    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
    });

    it('3.1: rejects the bypass literal "mock_signature" in mock mode', async () => {
      const userId = new mongoose.Types.ObjectId();
      const mockOrderId = 'order_mock_sub_legit_777';
      const mockPayId = 'pay_mock_test_888';

      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: mockOrderId,
        pendingPlanId: 'pro',
        save: jest.fn()
      };

      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'monthly',
          razorpayOrderId: mockOrderId,
          razorpayPaymentId: mockPayId,
          razorpaySignature: 'mock_signature' // Literal bypass attempt
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: 'Payment verification failed. Invalid Razorpay signature.'
      });

      expect(fakeSub.save).not.toHaveBeenCalled();
    });

    it('3.2: accepts valid deterministic server HMAC signature and activates upgrade', async () => {
      const userId = new mongoose.Types.ObjectId();
      const mockOrderId = 'order_mock_sub_legit_999';
      const mockPayId = 'pay_mock_test_111';
      const validSig = generateMockSignature(mockOrderId, mockPayId);

      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: mockOrderId,
        pendingPlanId: 'pro',
        planId: 'free',
        planName: 'Resident Free',
        status: 'active',
        features: [],
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);
      jest.spyOn(User, 'findById').mockResolvedValue({ _id: userId, email: 'mgr@tms.com' });
      jest.spyOn(Payment, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId() });

      const result = await verifySubscriptionPayment({
        userId,
        role: 'manager',
        targetPlanId: 'pro',
        billingCycle: 'monthly',
        razorpayOrderId: mockOrderId,
        razorpayPaymentId: mockPayId,
        razorpaySignature: validSig
      });

      expect(fakeSub.pendingOrderId).toBeNull();
      expect(fakeSub.pendingPlanId).toBeNull();
      expect(fakeSub.planId).toBe('pro');
      expect(fakeSub.status).toBe('active');
      expect(fakeSub.save).toHaveBeenCalled();
    });

    it('3.3: in live mode (mock disabled), rejects mock signatures and requires live Razorpay credentials', async () => {
      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      delete process.env.RAZORPAY_KEY_SECRET;

      const userId = new mongoose.Types.ObjectId();
      const orderId = 'order_live_sub_555';

      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: orderId,
        pendingPlanId: 'pro'
      };

      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'monthly',
          razorpayOrderId: orderId,
          razorpayPaymentId: 'pay_live_123',
          razorpaySignature: 'mock_signature'
        })
      ).rejects.toMatchObject({
        statusCode: 503,
        message: expect.stringContaining('Razorpay credentials not configured')
      });
    });
  });
});
