/**
 * server/tests/unit/networkSecurity.test.js
 *
 * TMS Phase C — Phase 2: Security and Network Hardening Suite
 *
 * Tests:
 * 1. CORS Origin Policy:
 *    - Explicitly configured production origins (AWS Amplify default and CORS_ORIGIN custom values)
 *    - Rejection of unapproved arbitrary origins
 *    - Rejection of arbitrary third-party *.amplifyapp.com subdomains
 *    - Rejection of origins that merely end with text "amplifyapp.com" (e.g. evil-amplifyapp.com)
 *    - Safe local development behavior (localhost / 127.0.0.1)
 *    - Non-browser / same-origin requests without Origin headers (curl, server-to-server, mobile)
 *    - corsOriginDelegate callback contract (omits CORS headers on rejection)
 * 2. Reverse-Proxy Trust Configuration:
 *    - Default unset behavior in dev vs prod (safe fallback to false)
 *    - Valid non-negative integer hop counts (0, 1, 2)
 *    - Rejection of insecure unconditional trust ("true")
 *    - Explicit boolean false
 *    - Valid keywords and CIDR subnet lists
 *    - Rejection of negative, fractional, or malformed inputs
 *    - Express req.ip resolution and spoofing resistance
 * 3. Mock Payment Production Safeguards:
 *    - Invariant: NODE_ENV=production forces isMockPaymentsEnabled() to false regardless of ENABLE_MOCK_PAYMENTS
 *    - Invariant: NODE_ENV=production without flags keeps mock payments disabled
 *    - Development and test environment compatibility preserved
 *    - Mock signatures strictly rejected in production
 *    - Mock order creation and mock refunds fail closed with AppError in production
 *    - Environment clean-up guarantees between tests
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import express from 'express';
import {
  getAllowedOrigins,
  isOriginAllowed,
  corsOriginDelegate,
  parseTrustProxy,
  parseConfiguredOrigins,
  VERIFIED_PRODUCTION_ORIGINS,
  LOCAL_DEV_ORIGINS,
} from '../../src/config/networkSecurity.js';
import {
  isMockPaymentsEnabled,
  generateMockSignature,
  verifyMockSignature,
  createMockRentOrder,
  createMockBookingOrder,
  createMockSubscriptionOrder,
  createMockMaintenanceOrder,
  verifyMockPayment,
  executeMockRefund,
} from '../../src/services/paymentGatewayService.js';
import { AppError } from '../../src/utils/errorHandling.js';

describe('TMS Phase C — Phase 2: Security and Network Hardening Suite', () => {
  const origEnv = process.env;

  beforeEach(() => {
    process.env = { ...origEnv };
    process.env.MOCK_PAYMENT_SECRET = 'test_mock_payment_secret_32_characters_long_12345';
  });

  afterEach(() => {
    process.env = origEnv;
    jest.clearAllMocks();
  });

  // =========================================================================
  // Section 1: CORS Origin Policy Hardening
  // =========================================================================
  describe('1. CORS Origin Policy Hardening', () => {
    const verifiedProdOrigin = 'https://main.d1fq6q7ihzuzlq.amplifyapp.com';

    it('1.1 should allow explicitly configured production origins in production', () => {
      // Verified default production origin
      expect(
        isOriginAllowed(verifiedProdOrigin, { nodeEnv: 'production', corsOrigin: '' })
      ).toBe(true);

      // Custom explicitly configured production origin via CORS_ORIGIN
      expect(
        isOriginAllowed('https://app.tenantmanagement.com', {
          nodeEnv: 'production',
          configuredOrigins: 'https://app.tenantmanagement.com',
        })
      ).toBe(true);

      // Comma-separated list in CORS_ORIGIN
      expect(
        isOriginAllowed('https://admin.tenantmanagement.com', {
          nodeEnv: 'production',
          configuredOrigins: 'https://app.tenantmanagement.com, https://admin.tenantmanagement.com',
        })
      ).toBe(true);
    });

    it('1.2 should reject arbitrary unapproved origins in production', () => {
      expect(
        isOriginAllowed('https://evil.com', { nodeEnv: 'production', configuredOrigins: verifiedProdOrigin })
      ).toBe(false);
      expect(
        isOriginAllowed('https://attacker.org', { nodeEnv: 'production', configuredOrigins: verifiedProdOrigin })
      ).toBe(false);
    });

    it('1.3 should reject arbitrary third-party *.amplifyapp.com origins in production', () => {
      // Must NOT allow arbitrary AWS Amplify applications (zero wildcard matching)
      expect(
        isOriginAllowed('https://attacker.amplifyapp.com', { nodeEnv: 'production', configuredOrigins: verifiedProdOrigin })
      ).toBe(false);
      expect(
        isOriginAllowed('https://other-customer.amplifyapp.com', { nodeEnv: 'production', configuredOrigins: verifiedProdOrigin })
      ).toBe(false);
      expect(
        isOriginAllowed('https://fake-app.d1fq6q7ihzuzlq.amplifyapp.com', { nodeEnv: 'production', configuredOrigins: verifiedProdOrigin })
      ).toBe(false);
    });

    it('1.4 should reject origins that merely end with text "amplifyapp.com" without being valid subdomains', () => {
      expect(
        isOriginAllowed('https://evil-amplifyapp.com', { nodeEnv: 'production', configuredOrigins: verifiedProdOrigin })
      ).toBe(false);
      expect(
        isOriginAllowed('https://notamplifyapp.com', { nodeEnv: 'production', configuredOrigins: verifiedProdOrigin })
      ).toBe(false);
      expect(
        isOriginAllowed('http://fakeamplifyapp.com', { nodeEnv: 'production', configuredOrigins: verifiedProdOrigin })
      ).toBe(false);
    });

    it('1.5 should preserve safe local development behavior in development and test environments', () => {
      // Localhost with Vite default port 5173
      expect(isOriginAllowed('http://localhost:5173', { nodeEnv: 'development' })).toBe(true);
      // Localhost with React default port 3000
      expect(isOriginAllowed('http://localhost:3000', { nodeEnv: 'development' })).toBe(true);
      // 127.0.0.1
      expect(isOriginAllowed('http://127.0.0.1:5173', { nodeEnv: 'development' })).toBe(true);
      // Arbitrary local development port
      expect(isOriginAllowed('http://localhost:8080', { nodeEnv: 'development' })).toBe(true);
      // Non-production test environment
      expect(isOriginAllowed('http://localhost:5173', { nodeEnv: 'test' })).toBe(true);
    });

    it('1.6 should allow non-browser requests without an Origin header', () => {
      // curl, Postman, server-to-server webhooks, and mobile applications omit the Origin header
      expect(isOriginAllowed(undefined, { nodeEnv: 'production' })).toBe(true);
      expect(isOriginAllowed(null, { nodeEnv: 'production' })).toBe(true);
      expect(isOriginAllowed('', { nodeEnv: 'production' })).toBe(true);
    });

    it('1.7 corsOriginDelegate should invoke callback(null, true) for allowed and callback(null, false) for rejected origins', (done) => {
      // Allowed origin
      corsOriginDelegate(verifiedProdOrigin, (err, allow) => {
        expect(err).toBeNull();
        expect(allow).toBe(true);

        // Missing origin
        corsOriginDelegate(undefined, (err2, allow2) => {
          expect(err2).toBeNull();
          expect(allow2).toBe(true);

          // Rejected origin (omits CORS headers without crashing Express)
          corsOriginDelegate(
            'https://evil.com',
            (err3, allow3) => {
              expect(err3).toBeNull();
              expect(allow3).toBe(false);
              done();
            },
            { nodeEnv: 'production', configuredOrigins: verifiedProdOrigin }
          );
        });
      }, { nodeEnv: 'production', configuredOrigins: verifiedProdOrigin });
    });
  });

  // =========================================================================
  // Section 2: Reverse-Proxy Trust Configuration
  // =========================================================================
  describe('2. Reverse-Proxy Trust Configuration', () => {
    it('2.1 should safely default to false when TRUST_PROXY is unset or empty', () => {
      // In development / test: safe false
      expect(parseTrustProxy(undefined, 'development')).toBe(false);
      expect(parseTrustProxy('', 'development')).toBe(false);
      expect(parseTrustProxy(null, 'development')).toBe(false);

      // In production: safe false (with logged warning)
      expect(parseTrustProxy(undefined, 'production')).toBe(false);
      expect(parseTrustProxy('', 'production')).toBe(false);
    });

    it('2.2 should accept explicit boolean or string false', () => {
      expect(parseTrustProxy(false, 'production')).toBe(false);
      expect(parseTrustProxy('false', 'production')).toBe(false);
    });

    it('2.3 should strictly reject insecure unconditional trust ("true")', () => {
      // Unconditional "true" allows any client to spoof X-Forwarded-For and bypass rate limits
      expect(() => parseTrustProxy(true, 'production')).toThrow(
        /Insecure TRUST_PROXY configuration: "true" unconditionally trusts all X-Forwarded-For headers/
      );
      expect(() => parseTrustProxy('true', 'production')).toThrow(
        /Insecure TRUST_PROXY configuration: "true" unconditionally trusts all X-Forwarded-For headers/
      );
    });

    it('2.4 should validate safe non-negative integer hop counts', () => {
      // Single reverse proxy (e.g. Render standard routing)
      expect(parseTrustProxy('1', 'production')).toBe(1);
      expect(parseTrustProxy(1, 'production')).toBe(1);

      // Two hops (e.g. Cloudflare -> Render reverse proxy)
      expect(parseTrustProxy('2', 'production')).toBe(2);
      expect(parseTrustProxy(2, 'production')).toBe(2);

      // Zero hops (direct internet exposure without proxy)
      expect(parseTrustProxy('0', 'production')).toBe(0);
      expect(parseTrustProxy(0, 'production')).toBe(0);
    });

    it('2.5 should accept valid Express keywords and CIDR / IP subnet lists', () => {
      expect(parseTrustProxy('loopback', 'production')).toBe('loopback');
      expect(parseTrustProxy('linklocal', 'production')).toBe('linklocal');
      expect(parseTrustProxy('uniquelocal', 'production')).toBe('uniquelocal');

      // Valid single IP
      expect(parseTrustProxy('127.0.0.1', 'production')).toBe('127.0.0.1');

      // Valid CIDR list
      const subnetList = parseTrustProxy('10.0.0.0/8, 172.16.0.0/12', 'production');
      expect(subnetList).toEqual(['10.0.0.0/8', '172.16.0.0/12']);
    });

    it('2.6 should reject negative numbers, decimals, or malformed strings with a clear error', () => {
      expect(() => parseTrustProxy('-1', 'production')).toThrow(
        /Hop count must be a non-negative integer/
      );
      expect(() => parseTrustProxy('1.5', 'production')).toThrow(
        /is not a valid IP address, CIDR range, or keyword/
      );
      expect(() => parseTrustProxy('invalid_proxy_setting', 'production')).toThrow(
        /is not a valid IP address, CIDR range, or keyword/
      );
    });

    it('2.7 Express req.ip integration should resolve client IP safely based on trust proxy setting', () => {
      // Case A: trust proxy = false (ignores X-Forwarded-For, uses socket address)
      const appFalse = express();
      appFalse.set('trust proxy', parseTrustProxy(false));
      const reqUntrusted = {
        headers: { 'x-forwarded-for': '198.51.100.99' },
        connection: { remoteAddress: '10.0.0.1' },
        socket: { remoteAddress: '10.0.0.1' },
      };
      Object.setPrototypeOf(reqUntrusted, appFalse.request);
      expect(reqUntrusted.ip).toBe('10.0.0.1');

      // Case B: trust proxy = 1 (single hop: trusts last hop added by front proxy, ignores spoofed prefix)
      const appSingleHop = express();
      appSingleHop.set('trust proxy', parseTrustProxy('1'));
      const reqSingleHop = {
        headers: { 'x-forwarded-for': 'spoofed.attacker.ip, 203.0.113.50' },
        connection: { remoteAddress: '10.0.0.1' },
        socket: { remoteAddress: '10.0.0.1' },
      };
      Object.setPrototypeOf(reqSingleHop, appSingleHop.request);
      expect(reqSingleHop.ip).toBe('203.0.113.50');
    });
  });

  // =========================================================================
  // Section 3: Mock Payment Production Safeguards
  // =========================================================================
  describe('3. Mock Payment Production Safeguards', () => {
    it('3.1 should unconditionally disable mock payments when NODE_ENV=production even if ENABLE_MOCK_PAYMENTS=true', () => {
      process.env.NODE_ENV = 'production';
      process.env.ENABLE_MOCK_PAYMENTS = 'true';

      expect(isMockPaymentsEnabled()).toBe(false);
    });

    it('3.2 should disable mock payments in production when ENABLE_MOCK_PAYMENTS is unset or false', () => {
      process.env.NODE_ENV = 'production';
      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      expect(isMockPaymentsEnabled()).toBe(false);

      delete process.env.ENABLE_MOCK_PAYMENTS;
      expect(isMockPaymentsEnabled()).toBe(false);
    });

    it('3.3 should preserve intended development mode configuration', () => {
      process.env.NODE_ENV = 'development';

      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      expect(isMockPaymentsEnabled()).toBe(true);

      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      expect(isMockPaymentsEnabled()).toBe(false);
    });

    it('3.4 should preserve intended test mode configuration for existing regression suites', () => {
      process.env.NODE_ENV = 'test';

      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      expect(isMockPaymentsEnabled()).toBe(true);

      process.env.ENABLE_MOCK_PAYMENTS = 'false';
      expect(isMockPaymentsEnabled()).toBe(false);
    });

    it('3.5 should strictly reject mock signatures when NODE_ENV=production', () => {
      // In development, valid signature passes
      process.env.NODE_ENV = 'development';
      process.env.ENABLE_MOCK_PAYMENTS = 'true';
      const orderId = 'order_mock_test_123';
      const paymentId = 'pay_mock_test_123';
      const sig = generateMockSignature(orderId, paymentId);
      expect(verifyMockSignature(orderId, paymentId, sig)).toBe(true);

      // In production, the EXACT same signature MUST be rejected
      process.env.NODE_ENV = 'production';
      expect(verifyMockSignature(orderId, paymentId, sig)).toBe(false);
    });

    it('3.6 should throw AppError on mock order creation when NODE_ENV=production', () => {
      process.env.NODE_ENV = 'production';
      process.env.ENABLE_MOCK_PAYMENTS = 'true';

      expect(() => createMockRentOrder({ amount: 10000, tenantId: 't1' })).toThrow(AppError);
      expect(() => createMockBookingOrder({ amount: 10000, bookingId: 'b1' })).toThrow(AppError);
      expect(() => createMockSubscriptionOrder({ plan: 'PRO', userId: 'u1' })).toThrow(AppError);
      expect(() => createMockMaintenanceOrder({ leaseId: 'l1' })).toThrow(AppError);
      expect(() =>
        verifyMockPayment({ orderId: 'order_mock_1', paymentId: 'pay_mock_1', expectedAmountPaise: 10000 })
      ).toThrow(AppError);
    });

    it('3.7 should throw AppError on executeMockRefund when NODE_ENV=production', () => {
      process.env.NODE_ENV = 'production';
      process.env.ENABLE_MOCK_PAYMENTS = 'true';

      expect(() =>
        executeMockRefund({ payment: { _id: 'p1', isMock: true }, refundAmount: 500, reason: 'Test' })
      ).toThrow(/Mock refunds cannot be executed in production environment/);
    });
  });
});
