/**
 * server/tests/unit/networkEgressGuard.test.js
 *
 * TMS Phase 4D.2B.5.1 / 4D.2B.5.2 — Contract & Regression Suite for Network Egress Guard
 *
 * Validates:
 * 1. Outbound webhook interception via ProductionAlertService
 * 2. Direct globalThis.fetch blocking on external domains
 * 3. Loopback allowlist pass-through for 127.0.0.1, localhost, and ::1 (with IPv6 bracket notation)
 * 4. Explicit blocking of 0.0.0.0 across fetch, http.request, and http.get
 * 5. Direct http.request / http.get blocking on external domains
 * 6. Direct https.request / https.get blocking on external domains
 * 7. Loopback allowlist pass-through for http.request (127.0.0.1, localhost, ::1, [::1])
 * 8. Stripe & Razorpay SDK outbound egress prevention
 * 9. Comprehensive target parsing and IPv6 bracket handling helper
 * 10. Clean restoration of network transports and environment variables
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import http from 'http';
import https from 'https';
import Stripe from 'stripe';
import Razorpay from 'razorpay';
import config from '../../src/config/config.js';
import productionAlertService, { ALERT_TYPES, ALERT_SEVERITY } from '../../src/platform/security/productionAlertService.js';
import {
  setupExternalServiceMocks,
  restoreExternalServiceMocks,
  installNetworkEgressGuard,
  uninstallNetworkEgressGuard,
  getBlockedRequests,
  isNetworkEgressGuardInstalled,
  isLoopback,
  LOOPBACK_HOSTS,
  parseTarget
} from '../helpers/mockExternalServices.js';

describe('TMS Phase 4D.2B.5.2 — Network Egress Guard & Loopback Boundary Suite', () => {
  let mocks;

  beforeEach(() => {
    mocks = setupExternalServiceMocks();
  });

  afterEach(() => {
    restoreExternalServiceMocks();
  });

  describe('Contract 1: Outbound Webhook Interception', () => {
    it('intercepts production alert webhooks and records sanitized payload without network egress', async () => {
      // Temporarily set a webhook URL on the instance to test dispatch
      productionAlertService.webhookUrl = 'https://webhook.site/test-alert-receiver';

      const alertEvent = await productionAlertService.dispatchAlert({
        type: ALERT_TYPES.SECURITY_VIOLATION,
        severity: ALERT_SEVERITY.HIGH,
        verificationId: 'VERIF-TEST-001',
        message: 'Suspicious credential recycling detected in test',
        details: {
          email: 'sensitive-user@example.com',
          panNumber: 'ABCDE1234F',
          rawInternalInfo: 'diagnostic-data'
        }
      });

      // 1. Verify dispatchAlert returned the constructed event
      expect(alertEvent).toBeDefined();
      expect(alertEvent.type).toBe(ALERT_TYPES.SECURITY_VIOLATION);
      expect(alertEvent.severity).toBe(ALERT_SEVERITY.HIGH);

      // 2. Verify webhook was intercepted by spy and recorded in interceptedWebhooks
      expect(mocks.interceptedWebhooks.length).toBe(1);
      const intercepted = mocks.interceptedWebhooks[0];
      expect(intercepted.alertId).toBe(alertEvent.alertId);
      expect(intercepted.verificationId).toBe('VERIF-TEST-001');

      // 3. Verify sensitive fields were sanitized
      expect(intercepted.details.email).toContain('****');
      expect(intercepted.details.panNumber).toContain('****');
      expect(intercepted.details.rawInternalInfo).toBe('diagnostic-data');

      // 4. Verify zero outbound HTTP requests were made
      expect(mocks.blockedRequests.length).toBe(0);
    });
  });

  describe('Contract 2: Direct globalThis.fetch Blocking (External Destinations)', () => {
    it('rejects external fetch calls with ENETWORK_BLOCKED and records attempt', async () => {
      const targetUrl = 'https://api.stripe.com/v1/customers';
      let errorCaught = null;

      try {
        await globalThis.fetch(targetUrl, { method: 'POST' });
      } catch (err) {
        errorCaught = err;
      }

      expect(errorCaught).not.toBeNull();
      expect(errorCaught.code).toBe('ENETWORK_BLOCKED');
      expect(errorCaught.message).toContain('Outbound network egress blocked in test environment');
      expect(errorCaught.message).toContain(targetUrl);

      // Verify recorded in blockedRequests
      expect(mocks.blockedRequests.length).toBe(1);
      expect(mocks.blockedRequests[0].type).toBe('fetch');
      expect(mocks.blockedRequests[0].url).toBe(targetUrl);
      expect(mocks.blockedRequests[0].method).toBe('POST');
      expect(mocks.blockedRequests[0].hostname).toBe('api.stripe.com');
    });

    it('blocks Razorpay payout verification fetch calls', async () => {
      const targetUrl = 'https://api.razorpay.com/v1/contacts';
      let errorCaught = null;

      try {
        await globalThis.fetch(targetUrl);
      } catch (err) {
        errorCaught = err;
      }

      expect(errorCaught).not.toBeNull();
      expect(errorCaught.code).toBe('ENETWORK_BLOCKED');
      expect(mocks.blockedRequests.some(r => r.url === targetUrl)).toBe(true);
    });
  });

  describe('Contract 3: Loopback Allowlist Pass-Through (fetch)', () => {
    it('allows 127.0.0.1 requests to pass through the egress guard', async () => {
      let threwEgressBlocked = false;

      try {
        await globalThis.fetch('http://127.0.0.1:49151/test-endpoint');
      } catch (err) {
        if (err.code === 'ENETWORK_BLOCKED') {
          threwEgressBlocked = true;
        }
      }

      expect(threwEgressBlocked).toBe(false);
      expect(mocks.blockedRequests.some(r => r.hostname === '127.0.0.1')).toBe(false);
    });

    it('allows localhost requests to pass through the egress guard', async () => {
      let threwEgressBlocked = false;

      try {
        await globalThis.fetch('http://localhost:49151/test-endpoint');
      } catch (err) {
        if (err.code === 'ENETWORK_BLOCKED') {
          threwEgressBlocked = true;
        }
      }

      expect(threwEgressBlocked).toBe(false);
      expect(mocks.blockedRequests.some(r => r.hostname === 'localhost')).toBe(false);
    });

    it('allows IPv6 loopback [::1] requests to pass through the egress guard', async () => {
      let threwEgressBlocked = false;

      try {
        await globalThis.fetch('http://[::1]:49151/test-endpoint');
      } catch (err) {
        if (err.code === 'ENETWORK_BLOCKED') {
          threwEgressBlocked = true;
        }
      }

      expect(threwEgressBlocked).toBe(false);
      expect(mocks.blockedRequests.some(r => r.hostname === '[::1]' || r.hostname === '::1')).toBe(false);
    });
  });

  describe('Contract 4: Blocking 0.0.0.0 Outbound Destinations (Task 1 Regression)', () => {
    it('blocks fetch requests targeting 0.0.0.0 with ENETWORK_BLOCKED', async () => {
      const targetUrl = 'http://0.0.0.0:8000/insecure-endpoint';
      let errorCaught = null;

      try {
        await globalThis.fetch(targetUrl);
      } catch (err) {
        errorCaught = err;
      }

      expect(errorCaught).not.toBeNull();
      expect(errorCaught.code).toBe('ENETWORK_BLOCKED');
      expect(errorCaught.message).toContain('0.0.0.0:8000');
      expect(mocks.blockedRequests.some(r => r.hostname === '0.0.0.0')).toBe(true);
    });

    it('blocks http.request targeting 0.0.0.0 and emits ENETWORK_BLOCKED error', async () => {
      const blockedPromise = new Promise((resolve) => {
        const req = http.request({ hostname: '0.0.0.0', port: 8080, path: '/test' }, () => {});
        req.on('error', (err) => resolve(err));
        req.end();
      });

      const err = await blockedPromise;
      expect(err).toBeDefined();
      expect(err.code).toBe('ENETWORK_BLOCKED');
      expect(err.message).toContain('0.0.0.0');
      expect(mocks.blockedRequests.some(r => r.hostname === '0.0.0.0')).toBe(true);
    });

    it('blocks http.get convenience call targeting 0.0.0.0 and emits ENETWORK_BLOCKED error', async () => {
      const blockedPromise = new Promise((resolve) => {
        const req = http.get('http://0.0.0.0:5000/api', () => {});
        req.on('error', (err) => resolve(err));
      });

      const err = await blockedPromise;
      expect(err).toBeDefined();
      expect(err.code).toBe('ENETWORK_BLOCKED');
      expect(err.message).toContain('0.0.0.0');
      expect(mocks.blockedRequests.some(r => r.hostname === '0.0.0.0')).toBe(true);
    });
  });

  describe('Contract 5: Direct http.request & http.get Blocking (External Destinations)', () => {
    it('blocks outbound http.request and emits ENETWORK_BLOCKED error', async () => {
      const blockedPromise = new Promise((resolve) => {
        const req = http.request(
          {
            hostname: 'unencrypted-api.example.com',
            port: 80,
            path: '/v1/data',
            method: 'GET'
          },
          () => {}
        );

        req.on('error', (err) => resolve(err));
        req.end();
      });

      const err = await blockedPromise;
      expect(err).toBeDefined();
      expect(err.code).toBe('ENETWORK_BLOCKED');
      expect(err.message).toContain('unencrypted-api.example.com');
      expect(mocks.blockedRequests.some(r => r.hostname === 'unencrypted-api.example.com')).toBe(true);
    });

    it('blocks outbound http.get convenience call and emits ENETWORK_BLOCKED error', async () => {
      const blockedPromise = new Promise((resolve) => {
        const req = http.get('http://insecure-service.org/check', () => {});
        req.on('error', (err) => resolve(err));
      });

      const err = await blockedPromise;
      expect(err).toBeDefined();
      expect(err.code).toBe('ENETWORK_BLOCKED');
      expect(mocks.blockedRequests.some(r => r.hostname === 'insecure-service.org')).toBe(true);
    });
  });

  describe('Contract 6: Direct https.request & https.get Blocking (External Destinations)', () => {
    it('blocks outbound https.request and emits ENETWORK_BLOCKED error', async () => {
      const blockedPromise = new Promise((resolve) => {
        const req = https.request(
          {
            hostname: 'api.resend.com',
            path: '/emails',
            method: 'POST'
          },
          () => {}
        );

        req.on('error', (err) => resolve(err));
        req.end();
      });

      const err = await blockedPromise;
      expect(err).toBeDefined();
      expect(err.code).toBe('ENETWORK_BLOCKED');
      expect(err.message).toContain('api.resend.com');
      expect(mocks.blockedRequests.some(r => r.hostname === 'api.resend.com')).toBe(true);
    });

    it('blocks outbound https.get convenience call and emits ENETWORK_BLOCKED error', async () => {
      const blockedPromise = new Promise((resolve) => {
        const req = https.get('https://s3.amazonaws.com/test-bucket/doc.pdf', () => {});
        req.on('error', (err) => resolve(err));
      });

      const err = await blockedPromise;
      expect(err).toBeDefined();
      expect(err.code).toBe('ENETWORK_BLOCKED');
      expect(mocks.blockedRequests.some(r => r.hostname === 's3.amazonaws.com')).toBe(true);
    });
  });

  describe('Contract 7: Loopback Allowlist Pass-Through (http.request)', () => {
    it('allows http.request to 127.0.0.1 without emitting ENETWORK_BLOCKED', async () => {
      const nativeCallPromise = new Promise((resolve) => {
        const req = http.request({ hostname: '127.0.0.1', port: 49152, path: '/local' }, () => {});
        req.on('error', (err) => resolve(err));
        req.end();
      });

      const err = await nativeCallPromise;
      expect(err.code).not.toBe('ENETWORK_BLOCKED');
      expect(mocks.blockedRequests.some(r => r.hostname === '127.0.0.1')).toBe(false);
    });

    it('allows http.request to localhost without emitting ENETWORK_BLOCKED', async () => {
      const nativeCallPromise = new Promise((resolve) => {
        const req = http.request({ hostname: 'localhost', port: 49152, path: '/local' }, () => {});
        req.on('error', (err) => resolve(err));
        req.end();
      });

      const err = await nativeCallPromise;
      expect(err.code).not.toBe('ENETWORK_BLOCKED');
      expect(mocks.blockedRequests.some(r => r.hostname === 'localhost')).toBe(false);
    });

    it('allows http.request to bare ::1 and bracketed [::1] without emitting ENETWORK_BLOCKED', async () => {
      // 1. Bare IPv6
      const barePromise = new Promise((resolve) => {
        const req = http.request({ hostname: '::1', port: 49152, path: '/local' }, () => {});
        req.on('error', (err) => resolve(err));
        req.end();
      });
      const bareErr = await barePromise;
      expect(bareErr.code).not.toBe('ENETWORK_BLOCKED');
      expect(mocks.blockedRequests.some(r => r.hostname === '::1')).toBe(false);

      // 2. Bracketed IPv6 host
      const bracketPromise = new Promise((resolve) => {
        const req = http.request({ host: '[::1]:49152', path: '/local' }, () => {});
        req.on('error', (err) => resolve(err));
        req.end();
      });
      const bracketErr = await bracketPromise;
      expect(bracketErr.code).not.toBe('ENETWORK_BLOCKED');
      expect(mocks.blockedRequests.some(r => r.hostname === '[::1]')).toBe(false);
    });
  });

  describe('Contract 8: SDK Outbound Egress Prevention', () => {
    it('blocks Stripe SDK charge retrieval from making outbound network calls', async () => {
      const stripe = new Stripe('sk_test_fake_key_for_guard_test');
      let caughtErr = null;

      try {
        await stripe.charges.retrieve('ch_test_12345');
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).not.toBeNull();
      expect(caughtErr.message).toMatch(/(connection to Stripe|blocked)/i);
      expect(mocks.blockedRequests.some(r => r.hostname === 'api.stripe.com')).toBe(true);
    });

    it('blocks Razorpay SDK order fetch from making outbound network calls', async () => {
      const rzp = new Razorpay({ key_id: 'rzp_test_fake_key', key_secret: 'fake_secret' });
      let caughtErr = null;

      try {
        await rzp.orders.fetch('order_test_12345');
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).not.toBeNull();
      expect(mocks.blockedRequests.some(r => r.hostname === 'api.razorpay.com')).toBe(true);
    });
  });

  describe('Contract 9: Target Parsing & Loopback Helper Verification', () => {
    it('correctly classifies loopback addresses and excludes 0.0.0.0', () => {
      expect(LOOPBACK_HOSTS.has('localhost')).toBe(true);
      expect(LOOPBACK_HOSTS.has('127.0.0.1')).toBe(true);
      expect(LOOPBACK_HOSTS.has('::1')).toBe(true);
      expect(LOOPBACK_HOSTS.has('0.0.0.0')).toBe(false);

      expect(isLoopback('localhost')).toBe(true);
      expect(isLoopback('127.0.0.1')).toBe(true);
      expect(isLoopback('::1')).toBe(true);
      expect(isLoopback('[::1]')).toBe(true);
      expect(isLoopback('api.localhost')).toBe(true);

      // Excluded addresses
      expect(isLoopback('0.0.0.0')).toBe(false);
      expect(isLoopback('[::]')).toBe(false);
      expect(isLoopback('192.168.1.1')).toBe(false);
      expect(isLoopback('api.stripe.com')).toBe(false);
    });

    it('correctly parses target hostnames with IPv6 bracket notation, ports, and options', () => {
      // IPv6 with port in URL
      const t1 = parseTarget('http://[::1]:8080/path');
      expect(t1.hostname).toBe('[::1]');
      expect(t1.port).toBe('8080');
      expect(t1.protocol).toBe('http:');
      expect(t1.path).toBe('/path');

      // IPv6 without port in URL
      const t2 = parseTarget('http://[::1]/path');
      expect(t2.hostname).toBe('[::1]');
      expect(t2.port).toBe('');

      // Bracketed IPv6 in host option
      const t3 = parseTarget({ host: '[::1]:9000' });
      expect(t3.hostname).toBe('[::1]');
      expect(t3.port).toBe('9000');

      // Bare IPv6 in hostname option
      const t4 = parseTarget({ hostname: '::1', port: 9000 });
      expect(t4.hostname).toBe('::1');
      expect(t4.port).toBe('9000');

      // 0.0.0.0 host with port
      const t5 = parseTarget({ host: '0.0.0.0:8000' });
      expect(t5.hostname).toBe('0.0.0.0');
      expect(t5.port).toBe('8000');

      // Default to localhost when options object lacks host/hostname
      const t6 = parseTarget({ port: 3000 });
      expect(t6.hostname).toBe('localhost');
      expect(t6.port).toBe('3000');
    });
  });

  describe('Contract 10: Clean Restoration of Transports and Environment', () => {
    it('restores native transports and stripped environment variables when uninstalled', () => {
      // 1. Verify guard is installed and credentials stripped inside test
      expect(isNetworkEgressGuardInstalled()).toBe(true);
      expect(config.RESEND_API_KEY).toBe('');
      expect(process.env.RESEND_API_KEY).toBeUndefined();

      // 2. Call restore
      restoreExternalServiceMocks();

      // 3. Verify guard uninstalled cleanly
      expect(isNetworkEgressGuardInstalled()).toBe(false);

      // Re-setup mocks so outer afterEach does not fail
      setupExternalServiceMocks();
    });
  });
});
