import crypto from 'crypto';
import Razorpay from 'razorpay';
import config from '../config/config.js';
import { AppError } from '../utils/errorHandling.js';
import logger from '../utils/logger.js';

/**
 * Checks whether mock payments are enabled globally for the environment.
 */
export function isMockPaymentsEnabled() {
  if (process.env.NODE_ENV === 'production') {
    return false;
  }
  return process.env.ENABLE_MOCK_PAYMENTS === 'true' || config.ENABLE_MOCK_PAYMENTS === true;
}

/**
 * Instantiates and returns a live Razorpay SDK client.
 * Strictly enforces that:
 * 1. Live client creation is BLOCKED if ENABLE_MOCK_PAYMENTS is true.
 * 2. Missing credentials throw 503 instead of falling back to embedded/hardcoded keys.
 */
export function getRazorpayClient() {
  if (isMockPaymentsEnabled()) {
    throw new AppError('Live payment gateway client creation is strictly blocked when ENABLE_MOCK_PAYMENTS is enabled', 400);
  }

  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();

  if (!keyId || !keySecret) {
    throw new AppError('Razorpay payment gateway credentials not configured (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET missing)', 503);
  }

  return new Razorpay({ key_id: keyId, key_secret: keySecret });
}

/**
 * Creates a server-side mock order for rent / bill payment.
 */
export function createMockRentOrder({ amountInPaise, leaseId, receiptId, notes = {} }) {
  if (!isMockPaymentsEnabled()) {
    throw new AppError('createMockRentOrder called when ENABLE_MOCK_PAYMENTS is disabled', 400);
  }

  const mockOrderId = `order_mock_${crypto.randomBytes(12).toString('hex')}`;
  logger.info(`[MockPayment] Generated mock rent order: ${mockOrderId} for amount: ${amountInPaise} paise`);

  return {
    id: mockOrderId,
    entity: 'order',
    amount: amountInPaise,
    currency: 'INR',
    receipt: receiptId || (leaseId ? `rcpt_mock_${String(leaseId).slice(-8)}` : `rcpt_mock_${Date.now()}`),
    status: 'created',
    notes,
    isMock: true,
  };
}

/**
 * Creates a server-side mock order for booking payment.
 */
export function createMockBookingOrder({ amountInPaise, bookingId, notes = {} }) {
  if (!isMockPaymentsEnabled()) {
    throw new AppError('createMockBookingOrder called when ENABLE_MOCK_PAYMENTS is disabled', 400);
  }

  const mockOrderId = `order_mock_bk_${crypto.randomBytes(12).toString('hex')}`;
  logger.info(`[MockPayment] Generated mock booking order: ${mockOrderId} for booking: ${bookingId}`);

  return {
    id: mockOrderId,
    entity: 'order',
    amount: amountInPaise,
    currency: 'INR',
    receipt: bookingId ? `rcpt_mock_${String(bookingId).slice(-8)}` : `rcpt_mock_${Date.now()}`,
    status: 'created',
    notes,
    isMock: true,
  };
}

/**
 * Creates a server-side mock order for subscription upgrade.
 */
export function createMockSubscriptionOrder({ amountInPaise, userId, planId, billingCycle, notes = {} }) {
  if (!isMockPaymentsEnabled()) {
    throw new AppError('createMockSubscriptionOrder called when ENABLE_MOCK_PAYMENTS is disabled', 400);
  }

  const mockOrderId = `order_mock_sub_${crypto.randomBytes(12).toString('hex')}`;
  logger.info(`[MockPayment] Generated mock subscription order: ${mockOrderId} for plan: ${planId}`);

  return {
    id: mockOrderId,
    entity: 'order',
    amount: amountInPaise,
    currency: 'INR',
    status: 'created',
    notes: { ...notes, planId, billingCycle, userId: String(userId) },
    isMock: true,
  };
}

/**
 * Creates a server-side mock order for maintenance fee.
 */
export function createMockMaintenanceOrder({ amountInPaise, leaseId, notes = {} }) {
  if (!isMockPaymentsEnabled()) {
    throw new AppError('createMockMaintenanceOrder called when ENABLE_MOCK_PAYMENTS is disabled', 400);
  }

  const mockOrderId = `order_mock_maint_${crypto.randomBytes(12).toString('hex')}`;
  logger.info(`[MockPayment] Generated mock maintenance order: ${mockOrderId} for lease: ${leaseId}`);

  return {
    id: mockOrderId,
    entity: 'order',
    amount: amountInPaise,
    currency: 'INR',
    status: 'created',
    notes,
    isMock: true,
  };
}

/**
 * Retrieves the dedicated server-only secret for mock payment HMAC signatures.
 * Strictly throws if missing or invalid, preventing any mock signature operation without a configured secret.
 */
export function getMockPaymentSecret() {
  const secret = (process.env.MOCK_PAYMENT_SECRET || config.MOCK_PAYMENT_SECRET || '').trim();
  if (!secret) {
    throw new AppError('Mock payment signing secret (MOCK_PAYMENT_SECRET) is not configured', 500);
  }
  return secret;
}

/**
 * Generates an HMAC-SHA256 signature for mock payments using server-only MOCK_PAYMENT_SECRET.
 * Canonical format: `${orderId}|${paymentId}` signed with HMAC SHA-256.
 */
export function generateMockSignature(orderId, paymentId) {
  if (!orderId || !paymentId) {
    throw new AppError('Both orderId and paymentId are required to generate a mock signature', 400);
  }
  const secret = getMockPaymentSecret();
  const canonicalMessage = `${orderId}|${paymentId}`;
  const hmacHex = crypto.createHmac('sha256', secret).update(canonicalMessage).digest('hex');
  return `mock_sig_${hmacHex}`;
}

/**
 * Validates an HMAC-SHA256 mock signature in mock payment mode using timing-safe comparison.
 * Missing secret, missing parameters, malformed format, or mismatched signature return false.
 */
export function verifyMockSignature(orderId, paymentId, signature) {
  if (!isMockPaymentsEnabled()) return false;
  if (!signature || typeof signature !== 'string' || !orderId || !paymentId) return false;
  if (!signature.startsWith('mock_sig_')) return false;

  let expected;
  try {
    expected = generateMockSignature(orderId, paymentId);
  } catch (err) {
    logger.error(`[MockPayment] Failed to generate expected signature during verification: ${err.message}`);
    return false;
  }

  const sigBuf = Buffer.from(signature, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length) return false;

  return crypto.timingSafeEqual(sigBuf, expBuf);
}

/**
 * Verifies and constructs a trusted mock payment entity based on authoritative server calculations.
 * Client request body CANNOT dictate payment success or amount.
 */
export function verifyMockPayment({ orderId, paymentId, expectedAmountPaise, expectedCurrency = 'INR' }) {
  if (!isMockPaymentsEnabled()) {
    throw new AppError('verifyMockPayment called when ENABLE_MOCK_PAYMENTS is disabled', 400);
  }

  if (!orderId || !paymentId) {
    throw new AppError('Missing mock payment verification parameters (orderId, paymentId)', 400);
  }

  const isValidMockOrderId = orderId.startsWith('order_mock_') || orderId.startsWith('order_test_');
  const isValidMockPaymentId = paymentId.startsWith('pay_mock_') || paymentId.startsWith('mock_pay_') || paymentId.startsWith('pay_test_');

  if (!isValidMockOrderId) {
    throw new AppError(`Invalid mock order ID format: ${orderId}`, 400);
  }
  if (!isValidMockPaymentId) {
    throw new AppError(`Invalid mock payment ID format: ${paymentId}`, 400);
  }

  return {
    id: paymentId,
    order_id: orderId,
    amount: expectedAmountPaise,
    currency: expectedCurrency,
    status: 'captured',
    method: 'mock',
    isMock: true,
  };
}

/**
 * Executes an offline durable mock refund without calling external gateway APIs.
 */
export function executeMockRefund({ payment, refundAmount, reason, refundIntentId }) {
  if (process.env.NODE_ENV === 'production') {
    throw new AppError('Mock refunds cannot be executed in production environment', 400);
  }
  if (!isMockPaymentsEnabled() && !payment?.isMock) {
    throw new AppError('executeMockRefund called on non-mock payment while mock mode is disabled', 400);
  }

  const mockRefundId = `rfnd_mock_${crypto.randomBytes(8).toString('hex')}`;
  const amountPaise = Math.round(Number(refundAmount) * 100);

  logger.info(`[MockRefund] Processed mock refund ${mockRefundId} for payment ${payment?._id || payment}: ₹${refundAmount}`);

  return {
    id: mockRefundId,
    entity: 'refund',
    amount: amountPaise,
    currency: 'INR',
    payment_id: payment?.razorpayPaymentId || `pay_mock_${Date.now()}`,
    status: 'processed',
    notes: {
      reason,
      refundIntentId: refundIntentId ? String(refundIntentId) : undefined,
    },
    isMock: true,
  };
}
