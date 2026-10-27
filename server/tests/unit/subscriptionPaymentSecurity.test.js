import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import { AppError } from '../../src/utils/errorHandling.js';

// ---------------------------------------------------------------------------
// 1. Hoisted mock declarations for ESM
// ---------------------------------------------------------------------------
const mockRazorpayOrdersCreate = jest.fn().mockResolvedValue({
  id: 'order_live_rzp_sub_123'
});
const mockRazorpayPaymentsFetch = jest.fn();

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
    jest.spyOn(Payment, 'findOne').mockResolvedValue(null);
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

  describe('4. SEC-03 Live Gateway Fallback Hardening & Idempotency', () => {
    const liveKeySecret = 'rzp_live_test_secret_sec03_12345';
    const liveKeyId = 'rzp_live_test_key_sec03_12345';

    beforeEach(() => {
      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      process.env.RAZORPAY_KEY_SECRET = liveKeySecret;
      process.env.RAZORPAY_KEY_ID = liveKeyId;
      mockRazorpayPaymentsFetch.mockReset();
    });

    it('4.1: rejects fallback when paymentDetails.order_id does not match bound pending order', async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = 'order_live_sub_correct_111';
      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: orderId,
        pendingPlanId: 'pro',
        pendingBillingCycle: 'monthly',
        save: jest.fn()
      };
      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      // Gateway returns payment with a DIFFERENT order_id
      mockRazorpayPaymentsFetch.mockResolvedValue({
        id: 'pay_live_unrelated_999',
        order_id: 'order_live_sub_WRONG_222',
        amount: 299900,
        currency: 'INR',
        status: 'captured'
      });

      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'monthly',
          razorpayOrderId: orderId,
          razorpayPaymentId: 'pay_live_unrelated_999',
          razorpaySignature: 'invalid_mismatched_sig_trigger_fallback'
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Payment verification failed')
      });

      expect(fakeSub.save).not.toHaveBeenCalled();
    });

    it('4.2: rejects fallback when paymentDetails.amount does not match expected plan price', async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = 'order_live_sub_amount_333';
      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: orderId,
        pendingPlanId: 'pro',
        pendingBillingCycle: 'monthly',
        save: jest.fn()
      };
      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      // Pro plan is ₹2,999 (299900 paise); gateway returns ₹10 (1000 paise)
      mockRazorpayPaymentsFetch.mockResolvedValue({
        id: 'pay_live_underpaid_333',
        order_id: orderId,
        amount: 1000,
        currency: 'INR',
        status: 'captured'
      });

      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'monthly',
          razorpayOrderId: orderId,
          razorpayPaymentId: 'pay_live_underpaid_333',
          razorpaySignature: 'bad_sig'
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Payment verification failed')
      });

      expect(fakeSub.save).not.toHaveBeenCalled();
    });

    it('4.3: rejects fallback when paymentDetails.currency is not INR', async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = 'order_live_sub_curr_444';
      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: orderId,
        pendingPlanId: 'pro',
        pendingBillingCycle: 'monthly',
        save: jest.fn()
      };
      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      mockRazorpayPaymentsFetch.mockResolvedValue({
        id: 'pay_live_usd_444',
        order_id: orderId,
        amount: 299900,
        currency: 'USD',
        status: 'captured'
      });

      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'monthly',
          razorpayOrderId: orderId,
          razorpayPaymentId: 'pay_live_usd_444',
          razorpaySignature: 'bad_sig'
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Payment verification failed')
      });
    });

    it('4.4: rejects fallback when paymentDetails.status is authorized rather than captured', async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = 'order_live_sub_auth_555';
      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: orderId,
        pendingPlanId: 'pro',
        pendingBillingCycle: 'monthly',
        save: jest.fn()
      };
      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      // Authorized status is NOT captured funds
      mockRazorpayPaymentsFetch.mockResolvedValue({
        id: 'pay_live_authorized_555',
        order_id: orderId,
        amount: 299900,
        currency: 'INR',
        status: 'authorized'
      });

      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'monthly',
          razorpayOrderId: orderId,
          razorpayPaymentId: 'pay_live_authorized_555',
          razorpaySignature: 'bad_sig'
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Payment verification failed')
      });

      expect(fakeSub.save).not.toHaveBeenCalled();
    });

    it('4.5: rejects fallback when paymentDetails fetch returns null or throws', async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = 'order_live_sub_null_666';
      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: orderId,
        pendingPlanId: 'pro',
        pendingBillingCycle: 'monthly',
        save: jest.fn()
      };
      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      mockRazorpayPaymentsFetch.mockResolvedValue(null);

      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'monthly',
          razorpayOrderId: orderId,
          razorpayPaymentId: 'pay_live_missing_666',
          razorpaySignature: 'bad_sig'
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Payment verification failed')
      });
    });

    it('4.6: rejects unrelated captured payment IDs belonging to other orders', async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = 'order_live_sub_victim_777';
      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: orderId,
        pendingPlanId: 'pro',
        pendingBillingCycle: 'monthly',
        save: jest.fn()
      };
      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      // Captured payment but belongs to a completely different order
      mockRazorpayPaymentsFetch.mockResolvedValue({
        id: 'pay_live_stolen_777',
        order_id: 'order_live_other_party_888',
        amount: 299900,
        currency: 'INR',
        status: 'captured'
      });

      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'monthly',
          razorpayOrderId: orderId,
          razorpayPaymentId: 'pay_live_stolen_777',
          razorpaySignature: 'bad_sig'
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Payment verification failed')
      });
    });

    it('4.7: accepts valid, correctly bound captured payment fallback and activates upgrade', async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = 'order_live_sub_valid_888';
      const paymentId = 'pay_live_captured_888';

      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: orderId,
        pendingPlanId: 'pro',
        pendingBillingCycle: 'monthly',
        planId: 'free',
        planName: 'Resident Free',
        status: 'active',
        features: [],
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);
      jest.spyOn(User, 'findById').mockResolvedValue({ _id: userId, email: 'manager@tms.com' });
      jest.spyOn(Payment, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId() });

      // Live fetch returns valid captured payment matching all constraints
      mockRazorpayPaymentsFetch.mockResolvedValue({
        id: paymentId,
        order_id: orderId,
        amount: 299900,
        currency: 'INR',
        status: 'captured'
      });

      const result = await verifySubscriptionPayment({
        userId,
        role: 'manager',
        targetPlanId: 'pro',
        billingCycle: 'monthly',
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        razorpaySignature: 'fallback_triggering_sig'
      });

      expect(fakeSub.pendingOrderId).toBeNull();
      expect(fakeSub.pendingPlanId).toBeNull();
      expect(fakeSub.planId).toBe('pro');
      expect(fakeSub.status).toBe('active');
      expect(fakeSub.save).toHaveBeenCalled();
    });

    it('4.8: retrying verification after successful activation returns subscription idempotently without duplicate payments', async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = 'order_live_sub_idempotent_999';
      const paymentId = 'pay_live_idempotent_999';

      // Subscription is ALREADY upgraded and active with this orderId and paymentId
      const alreadyActiveSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: null,
        pendingPlanId: null,
        pendingBillingCycle: null,
        planId: 'pro',
        planName: 'Manager Pro',
        status: 'active',
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        save: jest.fn()
      };

      jest.spyOn(Subscription, 'findOne').mockResolvedValue(alreadyActiveSub);
      const spyPaymentCreate = jest.spyOn(Payment, 'create');

      const result = await verifySubscriptionPayment({
        userId,
        role: 'manager',
        targetPlanId: 'pro',
        billingCycle: 'monthly',
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        razorpaySignature: 'any_sig'
      });

      expect(result.subscription.planId).toBe('pro');
      expect(alreadyActiveSub.save).not.toHaveBeenCalled();
      expect(spyPaymentCreate).not.toHaveBeenCalled();
    });

    it('4.9: rejects when billingCycle in request does not match pending billingCycle', async () => {
      const userId = new mongoose.Types.ObjectId();
      const orderId = 'order_live_sub_cycle_123';
      const fakeSub = {
        user: userId,
        role: 'manager',
        pendingOrderId: orderId,
        pendingPlanId: 'pro',
        pendingBillingCycle: 'monthly',
        save: jest.fn()
      };
      jest.spyOn(Subscription, 'findOne').mockResolvedValue(fakeSub);

      // Caller requests yearly when order was initiated for monthly
      await expect(
        verifySubscriptionPayment({
          userId,
          role: 'manager',
          targetPlanId: 'pro',
          billingCycle: 'yearly',
          razorpayOrderId: orderId,
          razorpayPaymentId: 'pay_test_123',
          razorpaySignature: 'sig'
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: 'Subscription billing cycle does not match the initiated upgrade order'
      });
    });
  });
});
