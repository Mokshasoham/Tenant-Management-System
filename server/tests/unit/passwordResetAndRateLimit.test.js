/**
 * server/tests/unit/passwordResetAndRateLimit.test.js
 *
 * Comprehensive regression suite covering:
 * - Resend email delivery, verified sender configuration, replyTo handling, and error propagation
 * - Staging frontend URL isolation (no production URL / no Origin header poisoning)
 * - Password reset flows for tenant, manager, admin/super_admin, dotted Gmail, unregistered, inactive & Google-only accounts
 * - Cryptographic token generation, SHA-256 hashing, TTL expiry, single-use invalidation, bcrypt hashing, and log hygiene
 * - Login rate limiter behavior (failed attempts only, successful login reset, multi-user NAT isolation, IP spraying guard,
 *   Render reverse-proxy IP extraction, and independent forgot-password / reset-password availability during login lockouts)
 */

import { jest, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';

// ---------------------------------------------------------------------------
// 1. Pre-declare ESM module mocks before importing application modules
// ---------------------------------------------------------------------------
const mockResendSend = jest.fn();
const MockResend = jest.fn().mockImplementation(() => ({
  emails: {
    send: mockResendSend,
  },
}));

jest.unstable_mockModule('resend', () => ({
  Resend: MockResend,
}));

// ---------------------------------------------------------------------------
// 2. Dynamic imports after mocks
// ---------------------------------------------------------------------------
const {
  sendEmailMessage,
  validateEmailSenderConfig,
  validateSandboxRecipientPolicy,
  getStagingResendSandboxState,
  isEmailDeliveryConfigured,
  getEmailServiceHealth,
  resetResendClient,
  canonicalizeGmailAddress,
  isValidEmailAddress,
} = await import('../../src/services/emailProvider.js');
const { validateProductionSecurityConfig } = await import('../../src/platform/security/productionSecurityValidator.js');
const { ResendProvider } = await import('../../src/modules/reminders/providers/ResendProvider.js');
const { SmtpProvider } = await import('../../src/modules/reminders/providers/SmtpProvider.js');
const { SimulatedEmailProvider } = await import('../../src/modules/reminders/providers/SimulatedEmailProvider.js');
const { default: reminderEmailService } = await import('../../src/modules/reminders/services/reminderEmailService.js');
const {
  sendPaymentReceiptEmail,
  sendPaymentFailedEmail,
  sendLateFeeAppliedEmail,
  sendRentReminderEmail,
} = await import('../../src/services/emailService.js');
const { resolveFrontendBaseUrl, parseTrustProxy, resolveTrustProxySetting } = await import('../../src/config/networkSecurity.js');
const { comparePassword, hashPassword } = await import('../../src/utils/password.js');
const { generateToken, verifyToken, generateTwoFactorChallengeToken, verifyTwoFactorChallengeToken } = await import('../../src/utils/jwt.js');
const { default: User } = await import('../../src/models/User.js');
const { default: technicianService } = await import('../../src/services/technicianService.js');
const { createUser, updateUser } = await import('../../src/controllers/userController.js');
const { OAuth2Client } = await import('google-auth-library');
const { default: speakeasy } = await import('speakeasy');
const authRoutes = (await import('../../src/routes/authRoutes.js')).default;
const { authenticate } = await import('../../src/middleware/auth.js');
const { requestContextMiddleware, redactSensitiveUrlPath } = await import('../../src/platform/security/requestContextMiddleware.js');
const { errorHandler, notFoundHandler } = await import('../../src/utils/errorHandling.js');
const { default: platformErrorHandler } = await import('../../src/platform/errors/errorHandler.js');
const {
  loginLimiter,
  loginIpLimiter,
  twoFactorLimiter,
  twoFactorAccountLimiter,
  twoFactorIpLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
  resetTokenCheckLimiter,
  normalizeClientIp,
  sanitizeTwoFactorUserId,
  resetTwoFactorChallengeReplayStore,
  getLoginAccountKey,
} = await import('../../src/middleware/authRateLimiter.js');

const createSelectableResult = (value) => {
  const chain = {
    select: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
    catch: (reject) => Promise.resolve(value).catch(reject),
  };
  return chain;
};

describe('Password Reset, Resend Delivery & Login Rate Limiting Suite', () => {
  const origEnv = { ...process.env };
  let app;
  let server;
  let baseUrl;
  let inMemoryUsers;
  let consoleLogSpy;
  let consoleWarnSpy;
  let consoleErrorSpy;

  beforeAll(async () => {
    app = express();
    app.set('trust proxy', parseTrustProxy('1', 'production'));
    app.use(express.json());
    app.use(requestContextMiddleware);
    app.use('/api/auth', authRoutes);
    app.use(notFoundHandler);
    app.use(errorHandler);

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    resetResendClient();
    resetTwoFactorChallengeReplayStore();
    process.env = { ...origEnv };
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const tenantHash = await hashPassword('TenantPass@123');
    const managerHash = await hashPassword('ManagerPass@123');
    const adminHash = await hashPassword('AdminPass@123');

    const attachSave = (userObj) => {
      userObj.save = jest.fn(async function saveDoc() {
        const stored = inMemoryUsers.find((u) => u._id === this._id);
        if (stored) {
          stored.passwordResetToken = this.passwordResetToken;
          stored.passwordResetExpires = this.passwordResetExpires;
          stored.emailVerificationToken = this.emailVerificationToken;
          stored.emailVerificationExpires = this.emailVerificationExpires;
          stored.isEmailVerified = this.isEmailVerified ?? stored.isEmailVerified;
          stored.googleId = this.googleId ?? stored.googleId;
          stored.isActive = this.isActive ?? stored.isActive;
          stored.password = this.password ?? stored.password;
          stored.lastLogin = this.lastLogin ?? stored.lastLogin;
          stored.tokenVersion = this.tokenVersion ?? stored.tokenVersion;
          stored.technicianProfile = this.technicianProfile ?? stored.technicianProfile;
        }
        return this;
      });
      return userObj;
    };

    const cloneDoc = (userObj) => {
      if (!userObj) return null;
      return attachSave({
        ...userObj,
        ...(userObj.technicianProfile ? { technicianProfile: { ...userObj.technicianProfile } } : {}),
      });
    };

    const twoFactorSecret = speakeasy.generateSecret({ length: 20 }).base32;

    inMemoryUsers = [
      attachSave({
        _id: '65f000000000000000000001',
        firstName: 'Alex',
        lastName: 'Tenant',
        email: 'tenant.user@staging-tms.org',
        role: 'tenant',
        password: tenantHash,
        isActive: true,
        tokenVersion: 0,
      }),
      attachSave({
        _id: '65f000000000000000000002',
        firstName: 'Maya',
        lastName: 'Manager',
        email: 'manager.user@staging-tms.org',
        role: 'manager',
        password: managerHash,
        isActive: true,
        tokenVersion: 0,
      }),
      attachSave({
        _id: '65f000000000000000000003',
        firstName: 'Sam',
        lastName: 'Admin',
        email: 'admin.team@gmail.com',
        role: 'admin',
        password: adminHash,
        isActive: true,
        tokenVersion: 0,
      }),
      attachSave({
        _id: '65f000000000000000000004',
        firstName: 'Gina',
        lastName: 'OAuth',
        email: 'google.only@staging-tms.org',
        role: 'tenant',
        googleId: 'google-sub-999',
        password: null,
        isActive: true,
        tokenVersion: 0,
      }),
      attachSave({
        _id: '65f000000000000000000005',
        firstName: 'Dan',
        lastName: 'Disabled',
        email: 'disabled.user@staging-tms.org',
        role: 'tenant',
        password: tenantHash,
        isActive: false,
        tokenVersion: 0,
      }),
      attachSave({
        _id: '65f000000000000000000006',
        firstName: 'Terry',
        lastName: 'ActiveTech',
        email: 'active.tech@staging-tms.org',
        role: 'technician',
        password: managerHash,
        isActive: true,
        tokenVersion: 0,
        technicianProfile: {
          employeeId: 'TECH-101',
          verificationStatus: 'ACTIVE',
        },
      }),
      attachSave({
        _id: '65f000000000000000000007',
        firstName: 'Pat',
        lastName: 'PendingTech',
        email: 'pending.tech@staging-tms.org',
        role: 'technician',
        password: managerHash,
        isActive: true,
        tokenVersion: 0,
        technicianProfile: {
          employeeId: 'TECH-102',
          verificationStatus: 'PENDING',
        },
      }),
      attachSave({
        _id: '65f000000000000000000008',
        firstName: 'TwoFa',
        lastName: 'User',
        email: 'twofa.user@staging-tms.org',
        role: 'manager',
        password: managerHash,
        isActive: true,
        twoFactorEnabled: true,
        twoFactorSecret,
        tokenVersion: 0,
      }),
    ];

    const matchesFilter = (user, filter) => {
      if (!filter) return false;
      if (filter.$or && !filter.$or.some((sub) => matchesFilter(user, sub))) return false;
      if (filter._id && user._id !== filter._id) return false;
      if (filter.role && user.role !== filter.role) return false;
      if (filter.googleId && user.googleId !== filter.googleId) return false;
      if (filter['technicianProfile.employeeId'] && user.technicianProfile?.employeeId !== filter['technicianProfile.employeeId']) {
        return false;
      }
      if (filter.email) {
        if (typeof filter.email === 'string' && user.email !== filter.email) return false;
        if (filter.email.$in && !filter.email.$in.includes(user.email)) return false;
        if (filter.email.$regex && !filter.email.$regex.test(user.email)) return false;
      }
      if (filter.passwordResetToken && user.passwordResetToken !== filter.passwordResetToken) {
        return false;
      }
      if (filter.passwordResetExpires?.$gt !== undefined) {
        if (!user.passwordResetExpires || user.passwordResetExpires <= filter.passwordResetExpires.$gt) {
          return false;
        }
      }
      if (filter.emailVerificationToken && user.emailVerificationToken !== filter.emailVerificationToken) {
        return false;
      }
      if (filter.emailVerificationExpires?.$gt !== undefined) {
        if (!user.emailVerificationExpires || user.emailVerificationExpires <= filter.emailVerificationExpires.$gt) {
          return false;
        }
      }
      if (
        filter['technicianProfile.invitationToken'] &&
        user.technicianProfile?.invitationToken !== filter['technicianProfile.invitationToken']
      ) {
        return false;
      }
      if (filter['technicianProfile.invitationExpires']?.$gt !== undefined) {
        if (
          !user.technicianProfile?.invitationExpires ||
          user.technicianProfile.invitationExpires <= filter['technicianProfile.invitationExpires'].$gt
        ) {
          return false;
        }
      }
      return true;
    };

    jest.spyOn(User, 'findOne').mockImplementation((filter) => {
      const found = inMemoryUsers.find((u) => matchesFilter(u, filter)) || null;
      return createSelectableResult(cloneDoc(found));
    });

    jest.spyOn(User, 'find').mockImplementation((filter) => {
      const matched = inMemoryUsers.filter((u) => matchesFilter(u, filter)).map(cloneDoc);
      return createSelectableResult(matched);
    });

    jest.spyOn(User, 'findById').mockImplementation((id) => {
      const found = inMemoryUsers.find((u) => String(u._id) === String(id)) || null;
      return createSelectableResult(cloneDoc(found));
    });

    jest.spyOn(User, 'findByIdAndUpdate').mockImplementation((id, update) => {
      const user = inMemoryUsers.find((u) => String(u._id) === String(id)) || null;
      if (!user) return createSelectableResult(null);
      const { $set, $unset, $inc, ...directFields } = update || {};
      Object.assign(user, directFields);
      if ($set) Object.assign(user, $set);
      if ($unset) {
        for (const key of Object.keys($unset)) {
          delete user[key];
        }
      }
      if ($inc) {
        for (const [key, delta] of Object.entries($inc)) {
          user[key] = (user[key] || 0) + delta;
        }
      }
      return createSelectableResult(cloneDoc(user));
    });

    jest.spyOn(User, 'findOneAndUpdate').mockImplementation(async (filter, update) => {
      await Promise.resolve();
      const user = inMemoryUsers.find((u) => matchesFilter(u, filter));
      if (!user) return null;
      if (update?.$set) {
        Object.assign(user, update.$set);
      }
      if (update?.$unset) {
        for (const key of Object.keys(update.$unset)) {
          delete user[key];
        }
      }
      if (update?.$inc) {
        for (const [key, delta] of Object.entries(update.$inc)) {
          user[key] = (user[key] || 0) + delta;
        }
      }
      return cloneDoc(user);
    });

    let createdCounter = 100;
    jest.spyOn(User, 'create').mockImplementation(async (docData) => {
      createdCounter += 1;
      const newDoc = attachSave({
        _id: `65f000000000000000000${String(createdCounter).padStart(3, '0')}`,
        isActive: docData.isActive ?? true,
        isEmailVerified: docData.isEmailVerified ?? false,
        tokenVersion: docData.tokenVersion ?? 0,
        ...docData,
      });
      newDoc.toObject = () => ({ ...newDoc });
      inMemoryUsers.push(newDoc);
      return cloneDoc(newDoc);
    });

    // Clear rate-limiter keys across common test IPs & accounts
    const testIps = [
      '127.0.0.1',
      '203.0.113.10',
      '203.0.113.20',
      '203.0.113.30',
      '203.0.113.40',
      '203.0.113.50',
      '198.51.100.77',
      '198.51.100.88',
      '198.51.100.99',
      '198.51.100.120',
      '198.51.100.121',
      '198.51.100.122',
      '198.51.100.123',
      '198.51.100.124',
      '198.51.100.125',
      '198.51.100.126',
      '203.0.113.60',
      '203.0.113.61',
      '203.0.113.62',
      '203.0.113.63',
      '203.0.113.64',
      '203.0.113.65',
      '203.0.113.66',
      '203.0.113.67',
      '203.0.113.68',
      normalizeClientIp('2001:db8:abcd:0012::1'),
    ];
    for (const ip of testIps) {
      loginLimiter.resetKey?.(ip);
      loginIpLimiter.resetKey?.(ip);
      forgotPasswordLimiter.resetKey?.(ip);
      resetPasswordLimiter.resetKey?.(ip);
      resetTokenCheckLimiter.resetKey?.(ip);
      twoFactorLimiter.resetKey?.(ip);
      twoFactorIpLimiter.resetKey?.(ip);
      twoFactorAccountLimiter.resetKey?.(`2fa-ip:${ip}`);
      twoFactorLimiter.resetKey?.(`${ip}:2fa:invalid`);
      for (const u of inMemoryUsers) {
        loginLimiter.resetKey?.(`${ip}:${u.email}`);
        loginLimiter.resetKey?.(`${ip}:adminteam@gmail.com`);
        twoFactorLimiter.resetKey?.(`${ip}:2fa:${u._id}`);
        twoFactorAccountLimiter.resetKey?.(`2fa-acct:${u._id}`);
      }
      for (let i = 1; i <= 30; i++) {
        loginLimiter.resetKey?.(`${ip}:spray${i}@staging-tms.org`);
        twoFactorLimiter.resetKey?.(`${ip}:2fa:fakeUser${i}`);
      }
    }
    twoFactorAccountLimiter.resetKey?.('2fa-acct:65f000000000000000000008');
  });

  afterEach(() => {
    process.env = { ...origEnv };
    resetResendClient();
    consoleLogSpy?.mockRestore();
    consoleWarnSpy?.mockRestore();
    consoleErrorSpy?.mockRestore();
  });

  // -------------------------------------------------------------------------
  // Group 1: Resend Sender Validation, Reply-To, and Error Handling
  // -------------------------------------------------------------------------
  describe('1. Resend Delivery & Sender Domain Safety', () => {
    it('rejects missing EMAIL_FROM, onboarding@resend.dev, and yourdomain.com placeholders in staging/production', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_key_staging';
      delete process.env.ALLOW_EMAIL_SIMULATION;

      delete process.env.EMAIL_FROM;
      await expect(
        sendEmailMessage({ to: 'tenant@example.com', subject: 'Test', text: 'Body' })
      ).rejects.toThrow(/EMAIL_FROM is not configured/i);

      process.env.EMAIL_FROM = 'onboarding@resend.dev';
      await expect(
        sendEmailMessage({ to: 'tenant@example.com', subject: 'Test', text: 'Body' })
      ).rejects.toThrow(/onboarding@resend\.dev/i);

      process.env.EMAIL_FROM = 'support@yourdomain.com';
      await expect(
        sendEmailMessage({ to: 'tenant@example.com', subject: 'Test', text: 'Body' })
      ).rejects.toThrow(/placeholder domain/i);

      expect(mockResendSend).not.toHaveBeenCalled();
    });

    it('sends via Resend with verified EMAIL_FROM (without double display-name wrapping) and valid EMAIL_REPLY_TO', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_key_staging';
      process.env.EMAIL_FROM = 'TMS Staging <noreply@mail.staging-tms.org>';
      process.env.EMAIL_REPLY_TO = 'help@mail.staging-tms.org';
      mockResendSend.mockResolvedValueOnce({ data: { id: 're_msg_001' }, error: null });

      const result = await sendEmailMessage({
        to: 'tenant@mail.staging-tms.org',
        subject: 'Password Reset',
        text: 'Plain body',
        html: '<p>HTML body</p>',
      });

      expect(result).toEqual({ id: 're_msg_001' });
      expect(mockResendSend).toHaveBeenCalledWith({
        from: 'TMS Staging <noreply@mail.staging-tms.org>',
        to: ['tenant@mail.staging-tms.org'],
        replyTo: 'help@mail.staging-tms.org',
        subject: 'Password Reset',
        text: 'Plain body',
        html: '<p>HTML body</p>',
      });

      const health = getEmailServiceHealth();
      expect(health.status).toBe('UP');
      expect(health.senderConfigured).toBe(true);
      expect(health.replyToConfigured).toBe(true);
    });

    it('omits replyTo when EMAIL_REPLY_TO is unset or uses yourdomain.com placeholder', async () => {
      process.env.NODE_ENV = 'production';
      process.env.RESEND_API_KEY = 're_test_key_staging';
      process.env.EMAIL_FROM = 'noreply@mail.staging-tms.org';
      process.env.EMAIL_REPLY_TO = 'support@yourdomain.com';
      mockResendSend.mockResolvedValueOnce({ data: { id: 're_msg_002' }, error: null });

      await sendEmailMessage({
        to: 'manager@mail.staging-tms.org',
        subject: 'Reset',
        text: 'Text',
      });

      const sentPayload = mockResendSend.mock.calls[0][0];
      expect(sentPayload.from).toBe('TMS Platform <noreply@mail.staging-tms.org>');
      expect(sentPayload.replyTo).toBeUndefined();
    });

    it('surfaces Resend API errors cleanly without false success', async () => {
      process.env.NODE_ENV = 'production';
      process.env.RESEND_API_KEY = 're_test_key_staging';
      process.env.EMAIL_FROM = 'noreply@mail.staging-tms.org';
      mockResendSend.mockResolvedValueOnce({
        data: null,
        error: { name: 'validation_error', message: 'Domain not verified', statusCode: 403 },
      });

      await expect(
        sendEmailMessage({ to: 'anyone@external.org', subject: 'Reset', text: 'Body' })
      ).rejects.toThrow(/Domain not verified/);

      expect(validateEmailSenderConfig({ from: 'noreply@mail.staging-tms.org' }).valid).toBe(true);
    });

    it('treats APP_ENV=staging as strict even when NODE_ENV differs from production', async () => {
      process.env.NODE_ENV = 'development';
      process.env.APP_ENV = 'staging';
      delete process.env.ALLOW_EMAIL_SIMULATION;
      process.env.RESEND_API_KEY = 're_staging_key';
      process.env.EMAIL_FROM = 'onboarding@resend.dev';

      expect(validateEmailSenderConfig().valid).toBe(false);
      await expect(
        sendEmailMessage({ to: 'user@example.com', subject: 'Reset', text: 'Body' })
      ).rejects.toThrow(/onboarding@resend\.dev/i);

      delete process.env.RESEND_API_KEY;
      process.env.EMAIL_FROM = 'noreply@mail.staging-tms.org';
      const health = getEmailServiceHealth();
      expect(health.status).toBe('DOWN');
      await expect(
        sendEmailMessage({ to: 'user@example.com', subject: 'Reset', text: 'Body' })
      ).rejects.toThrow(/RESEND_API_KEY is not configured/i);
    });

    it('rejects missing message IDs in both sendEmailMessage and ResendProvider without false success', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_key_staging';
      process.env.EMAIL_FROM = 'noreply@mail.staging-tms.org';

      mockResendSend.mockResolvedValueOnce({ data: {}, error: null });
      await expect(
        sendEmailMessage({ to: 'user@external.org', subject: 'Reset', text: 'Body' })
      ).rejects.toThrow(/did not return a delivery message ID/i);

      mockResendSend.mockResolvedValueOnce({ data: {}, error: null });
      const provider = new ResendProvider({
        apiKey: 're_test_key_staging',
        fromAddress: 'noreply@mail.staging-tms.org',
      });
      const result = await provider.send({
        to: 'user@external.org',
        subject: 'Reminder',
        text: 'Reminder body',
      });
      expect(result.success).toBe(false);
      expect(result.error.code).toBe('RESEND_INVALID_RESPONSE');
    });
  });

  // -------------------------------------------------------------------------
  // Group 2: Staging Frontend URL Resolution & Spoofing Protection
  // -------------------------------------------------------------------------
  describe('2. Staging Reset URL Isolation', () => {
    it('always resolves staging URL in APP_ENV=staging and rejects spoofed or production origins', () => {
      const fakeReqWithEvilOrigin = { get: () => 'https://evil-phishing.attacker' };
      const resolvedEvil = resolveFrontendBaseUrl(fakeReqWithEvilOrigin, {
        nodeEnv: 'production',
        appEnv: 'staging',
        frontendBaseUrl: '',
        clientUrl: '',
        configuredOrigins: 'https://tenant-management-staging.pages.dev',
      });
      expect(resolvedEvil).toBe('https://tenant-management-staging.pages.dev');

      const fakeReqWithProdOrigin = { get: () => 'https://main.d1fq6q7ihzuzlq.amplifyapp.com' };
      const resolvedProdInStaging = resolveFrontendBaseUrl(fakeReqWithProdOrigin, {
        nodeEnv: 'production',
        appEnv: 'staging',
        frontendBaseUrl: 'https://main.d1fq6q7ihzuzlq.amplifyapp.com',
        configuredOrigins: 'https://tenant-management-staging.pages.dev',
      });
      expect(resolvedProdInStaging).toBe('https://tenant-management-staging.pages.dev');
      expect(resolvedProdInStaging).not.toContain('amplifyapp.com');
      expect(resolvedProdInStaging).not.toContain('localhost');
    });

    it('configures single-hop Render proxy trust automatically when RENDER=true and TRUST_PROXY is unset', () => {
      expect(resolveTrustProxySetting({ NODE_ENV: 'production', RENDER: 'true' })).toBe(1);
      expect(resolveTrustProxySetting({ NODE_ENV: 'production', RENDER: 'true', TRUST_PROXY: '2' })).toBe(2);
      expect(resolveTrustProxySetting({ NODE_ENV: 'production', RENDER: 'true', TRUST_PROXY: 'false' })).toBe(false);
      expect(resolveTrustProxySetting({ NODE_ENV: 'production' })).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Group 3: End-to-End Password Reset HTTP Route Tests (All Roles + Edge Cases)
  // -------------------------------------------------------------------------
  describe('3. End-to-End Password Reset HTTP Flows', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_staging_key';
      process.env.EMAIL_FROM = 'TMS Staging <noreply@mail.staging-tms.org>';
      process.env.FRONTEND_BASE_URL = 'https://tenant-management-staging.pages.dev';
      process.env.CORS_ORIGIN = 'https://tenant-management-staging.pages.dev';
      delete process.env.ALLOW_EMAIL_SIMULATION;
      mockResendSend.mockResolvedValue({ data: { id: 're_reset_ok' }, error: null });
    });

    it.each([
      ['tenant', 'tenant.user@staging-tms.org', 'NewTenantPass@999'],
      ['manager', 'manager.user@staging-tms.org', 'NewManagerPass@999'],
      ['admin (dotted gmail)', 'admin.team@gmail.com', 'NewAdminPass@999'],
    ])('completes full reset lifecycle for %s without leaking raw tokens or production URLs', async (_label, email, newPassword) => {
      const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.10',
          Origin: 'https://tenant-management-staging.pages.dev',
        },
        body: JSON.stringify({ email }),
      });

      expect(forgotRes.status).toBe(200);
      const forgotBody = await forgotRes.json();
      expect(forgotBody.success).toBe(true);
      expect(forgotBody.message).toBe('If an account exists for that email, password-reset instructions will be sent.');
      expect(JSON.stringify(forgotBody)).not.toContain('/reset-password/');

      // Extract single-use reset token from outbound Resend call
      expect(mockResendSend).toHaveBeenCalledTimes(1);
      const payload = mockResendSend.mock.calls[0][0];
      expect(payload.to).toEqual([email]);
      expect(payload.from).toBe('TMS Staging <noreply@mail.staging-tms.org>');
      expect(payload.text).toContain('https://tenant-management-staging.pages.dev/reset-password/');
      expect(payload.html).toContain('https://tenant-management-staging.pages.dev/reset-password/');
      expect(payload.text).not.toContain('amplifyapp.com');

      const match = payload.text.match(/https:\/\/tenant-management-staging\.pages\.dev\/reset-password\/([a-f0-9]{64})/);
      expect(match).toBeTruthy();
      const rawToken = match[1];

      // Raw token must NOT be stored verbatim in DB or printed to console logs
      const userRecord = inMemoryUsers.find((u) => u.email === email);
      expect(userRecord.passwordResetToken).toBe(crypto.createHash('sha256').update(rawToken).digest('hex'));
      expect(userRecord.passwordResetToken).not.toBe(rawToken);
      const allConsoleOutput = consoleLogSpy.mock.calls.flat().join(' ');
      expect(allConsoleOutput).not.toContain(rawToken);

      // Token pre-check GET returns valid=true
      const validateRes = await fetch(`${baseUrl}/api/auth/reset-password/${rawToken}`, {
        headers: { 'X-Forwarded-For': '203.0.113.10' },
      });
      expect(validateRes.status).toBe(200);
      const validateBody = await validateRes.json();
      expect(validateBody.valid).toBe(true);

      // Submit new password
      const resetRes = await fetch(`${baseUrl}/api/auth/reset-password/${rawToken}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.10',
        },
        body: JSON.stringify({ password: newPassword }),
      });
      expect(resetRes.status).toBe(200);

      // Verify bcrypt hash saved, token invalidated, and tokenVersion bumped
      expect(userRecord.password).toMatch(/^\$2[aby]\$\d+\$/);
      expect(userRecord.password).not.toBe(newPassword);
      expect(await comparePassword(newPassword, userRecord.password)).toBe(true);
      expect(userRecord.passwordResetToken).toBeUndefined();
      expect(userRecord.passwordResetExpires).toBeUndefined();
      expect(userRecord.tokenVersion).toBe(1);

      // Reusing the same token must fail on both GET and POST
      const replayGet = await fetch(`${baseUrl}/api/auth/reset-password/${rawToken}`, {
        headers: { 'X-Forwarded-For': '203.0.113.10' },
      });
      expect(replayGet.status).toBe(400);

      const replayPost = await fetch(`${baseUrl}/api/auth/reset-password/${rawToken}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.10',
        },
        body: JSON.stringify({ password: 'AnotherPassword@123' }),
      });
      expect(replayPost.status).toBe(400);
    });

    it('returns identical generic 200 for unregistered, Google-only without local password, and disabled accounts without emailing', async () => {
      const unregisteredRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.20' },
        body: JSON.stringify({ email: 'nobody@staging-tms.org' }),
      });
      const oauthRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.20' },
        body: JSON.stringify({ email: 'google.only@staging-tms.org' }),
      });
      const disabledRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.20' },
        body: JSON.stringify({ email: 'disabled.user@staging-tms.org' }),
      });

      expect(unregisteredRes.status).toBe(200);
      expect(oauthRes.status).toBe(200);
      expect(disabledRes.status).toBe(200);

      const b1 = await unregisteredRes.json();
      const b2 = await oauthRes.json();
      const b3 = await disabledRes.json();
      expect(b1).toEqual(b2);
      expect(b2).toEqual(b3);
      expect(mockResendSend).not.toHaveBeenCalled();

      const oauthUser = inMemoryUsers.find((u) => u.email === 'google.only@staging-tms.org');
      expect(oauthUser.passwordResetToken).toBeUndefined();
    });

    it('rejects invalid email input with HTTP 400 validation error', async () => {
      const res = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ email: 'not-a-valid-email' }),
      });
      expect(res.status).toBe(400);
      expect(mockResendSend).not.toHaveBeenCalled();
    });

    it('returns non-enumerating 503 when EMAIL_FROM sender config is missing for both registered and unregistered emails', async () => {
      delete process.env.EMAIL_FROM;

      const regRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org' }),
      });
      const unregRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ email: 'nonexistent@staging-tms.org' }),
      });

      expect(regRes.status).toBe(503);
      expect(unregRes.status).toBe(503);
      expect(await regRes.json()).toEqual(await unregRes.json());
      expect(mockResendSend).not.toHaveBeenCalled();
    });

    it('returns HTTP 503 and removes reset token when Resend rejects email delivery', async () => {
      mockResendSend.mockResolvedValueOnce({
        data: null,
        error: { name: 'validation_error', message: 'You can only send testing emails to your own email address', statusCode: 403 },
      });

      const res = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org' }),
      });

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe('EMAIL_DELIVERY_FAILED');

      const tenant = inMemoryUsers.find((u) => u.email === 'tenant.user@staging-tms.org');
      expect(tenant.passwordResetToken).toBeUndefined();
      expect(tenant.passwordResetExpires).toBeUndefined();
    });

    it('rejects expired and invalid reset tokens on both GET and POST', async () => {
      const expiredRaw = 'a'.repeat(64);
      const expiredHash = crypto.createHash('sha256').update(expiredRaw).digest('hex');
      const tenant = inMemoryUsers.find((u) => u.email === 'tenant.user@staging-tms.org');
      tenant.passwordResetToken = expiredHash;
      tenant.passwordResetExpires = Date.now() - 60_000;

      const expiredGet = await fetch(`${baseUrl}/api/auth/reset-password/${expiredRaw}`, {
        headers: { 'X-Forwarded-For': '203.0.113.10' },
      });
      expect(expiredGet.status).toBe(400);

      const expiredPost = await fetch(`${baseUrl}/api/auth/reset-password/${expiredRaw}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ password: 'NewTenantPass@999' }),
      });
      expect(expiredPost.status).toBe(400);

      const invalidGet = await fetch(`${baseUrl}/api/auth/reset-password/not-a-real-token`, {
        headers: { 'X-Forwarded-For': '203.0.113.10' },
      });
      expect(invalidGet.status).toBe(400);

      const invalidPost = await fetch(`${baseUrl}/api/auth/reset-password/not-a-real-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ password: 'NewTenantPass@999' }),
      });
      expect(invalidPost.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // Group 4: Login Rate Limiter & Independence From Password Reset
  // -------------------------------------------------------------------------
  describe('4. Login Rate Limiting & Independent Password Reset Access', () => {
    it('does not count successful logins against brute-force limit and resets failed counter on success', async () => {
      // 4 failed login attempts for tenant
      for (let i = 0; i < 4; i++) {
        const failRes = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' },
          body: JSON.stringify({ email: 'tenant.user@staging-tms.org', password: 'WrongPassword@1' }),
        });
        expect(failRes.status).toBe(401);
      }

      // 1 successful login must succeed and reset the failed-attempt counter
      const okRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org', password: 'TenantPass@123' }),
      });
      expect(okRes.status).toBe(200);

      // Can log in multiple times successfully without locking out
      for (let i = 0; i < 6; i++) {
        const repeatOk = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' },
          body: JSON.stringify({ email: 'tenant.user@staging-tms.org', password: 'TenantPass@123' }),
        });
        expect(repeatOk.status).toBe(200);
      }

      // After reset, user still gets full 5 failed attempt tolerance before 6th locks with 429
      for (let i = 0; i < 5; i++) {
        const postResetFail = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' },
          body: JSON.stringify({ email: 'tenant.user@staging-tms.org', password: 'WrongPassword@1' }),
        });
        expect(postResetFail.status).toBe(401);
      }
    });

    it('isolates failed login limits per (IP, email) so one user lockout behind NAT does not block another user, while password reset remains accessible', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_staging_key';
      process.env.EMAIL_FROM = 'noreply@mail.staging-tms.org';
      process.env.FRONTEND_BASE_URL = 'https://tenant-management-staging.pages.dev';
      mockResendSend.mockResolvedValue({ data: { id: 're_after_429' }, error: null });

      const sharedOfficeIp = '198.51.100.88';

      // Exhaust tenant's 5 failed login attempts
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': sharedOfficeIp },
          body: JSON.stringify({ email: 'tenant.user@staging-tms.org', password: 'WrongPassword@1' }),
        });
        expect(res.status).toBe(401);
      }

      // 6th login for tenant is rate limited with 429 + retryAfterSeconds
      const lockedRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': sharedOfficeIp },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org', password: 'WrongPassword@1' }),
      });
      expect(lockedRes.status).toBe(429);
      const lockedBody = await lockedRes.json();
      expect(lockedBody.retryAfterSeconds).toBeGreaterThan(0);

      // Different user behind the SAME public IP can still log in cleanly
      const managerRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': sharedOfficeIp },
        body: JSON.stringify({ email: 'manager.user@staging-tms.org', password: 'ManagerPass@123' }),
      });
      expect(managerRes.status).toBe(200);

      // Password reset remains independently accessible even when login is rate-limited on that IP
      const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': sharedOfficeIp },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org' }),
      });
      expect(forgotRes.status).toBe(200);
      expect(mockResendSend).toHaveBeenCalledTimes(1);
    });

    it('blocks password-spraying attacks across many different emails from one IP via loginIpLimiter', async () => {
      const attackerIp = '198.51.100.99';
      for (let i = 1; i <= 25; i++) {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': attackerIp },
          body: JSON.stringify({ email: `spray${i}@staging-tms.org`, password: 'WrongPassword@1' }),
        });
        expect(res.status).toBe(401);
      }

      const blockedSpray = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': attackerIp },
        body: JSON.stringify({ email: 'spray26@staging-tms.org', password: 'WrongPassword@1' }),
      });
      expect(blockedSpray.status).toBe(429);
    });

    it('handles concurrent POST reset submissions atomically (only 1 succeeds) and supports body-based reset endpoints', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_staging_key';
      process.env.EMAIL_FROM = 'noreply@mail.staging-tms.org';
      process.env.FRONTEND_BASE_URL = 'https://tenant-management-staging.pages.dev';
      mockResendSend.mockResolvedValue({ data: { id: 're_concurrent_ok' }, error: null });

      await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.30' },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org' }),
      });

      const rawToken = mockResendSend.mock.calls[0][0].text.match(/\/reset-password\/([a-f0-9]{64})/)[1];

      // Body-based pre-check succeeds without putting token in URL
      const bodyValidateRes = await fetch(`${baseUrl}/api/auth/reset-password/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.30' },
        body: JSON.stringify({ token: rawToken }),
      });
      expect(bodyValidateRes.status).toBe(200);
      expect((await bodyValidateRes.json()).valid).toBe(true);

      // Parallel reset submissions: only 1 may succeed atomically
      const [resA, resB] = await Promise.all([
        fetch(`${baseUrl}/api/auth/reset-password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.30' },
          body: JSON.stringify({ token: rawToken, password: 'ParallelPass@101' }),
        }),
        fetch(`${baseUrl}/api/auth/reset-password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.30' },
          body: JSON.stringify({ token: rawToken, password: 'ParallelPass@202' }),
        }),
      ]);

      const statuses = [resA.status, resB.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 400]);

      const tenant = inMemoryUsers.find((u) => u.email === 'tenant.user@staging-tms.org');
      expect(tenant.tokenVersion).toBe(1);
      expect(tenant.passwordResetToken).toBeUndefined();
    });

    it('resolves Gmail lookup exact-first, supports unique canonical fallback, fails closed on ambiguity, and blocks colliding registration', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_staging_key';
      process.env.EMAIL_FROM = 'noreply@mail.staging-tms.org';
      process.env.FRONTEND_BASE_URL = 'https://tenant-management-staging.pages.dev';
      mockResendSend.mockResolvedValue({ data: { id: 're_gmail_safe' }, error: null });

      // 1) Unique canonical fallback: DB stores 'admin.team@gmail.com', request uses dotless 'adminteam@gmail.com'
      const dotlessReq = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.40' },
        body: JSON.stringify({ email: 'adminteam@gmail.com' }),
      });
      expect(dotlessReq.status).toBe(200);
      expect(mockResendSend).toHaveBeenCalledTimes(1);
      expect(mockResendSend.mock.calls[0][0].to).toEqual(['admin.team@gmail.com']);

      // 2) Add a colliding second Gmail account ('adminteam@gmail.com') alongside 'admin.team@gmail.com'
      const dupHash = await hashPassword('DupPass@123');
      inMemoryUsers.push({
        _id: '65f000000000000000000099',
        firstName: 'Collide',
        lastName: 'Account',
        email: 'adminteam@gmail.com',
        role: 'tenant',
        password: dupHash,
        isActive: true,
        tokenVersion: 0,
        save: jest.fn().mockResolvedValue(true),
      });

      mockResendSend.mockClear();

      // Exact match 'admin.team@gmail.com' MUST strictly resolve to admin.team@gmail.com, never adminteam@gmail.com
      const exactRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.40' },
        body: JSON.stringify({ email: 'admin.team@gmail.com' }),
      });
      expect(exactRes.status).toBe(200);
      expect(mockResendSend).toHaveBeenCalledTimes(1);
      expect(mockResendSend.mock.calls[0][0].to).toEqual(['admin.team@gmail.com']);

      mockResendSend.mockClear();

      // Ambiguous dot variant ('a.dminteam@gmail.com') with no exact match must FAIL CLOSED (no email sent, still 200)
      const ambiguousRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.40' },
        body: JSON.stringify({ email: 'a.dminteam@gmail.com' }),
      });
      expect(ambiguousRes.status).toBe(200);
      expect(mockResendSend).not.toHaveBeenCalled();

      // Registration of a canonical Gmail collision ('ad.minteam@googlemail.com') must be blocked
      const dupRegisterRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.40' },
        body: JSON.stringify({
          firstName: 'Clash',
          lastName: 'User',
          email: 'ad.minteam@googlemail.com',
          password: 'ValidPassword@123',
          role: 'tenant',
        }),
      });
      expect(dupRegisterRes.status).toBe(400);
    });

    it('allows password reset for ACTIVE technician and silently skips PENDING unactivated technician', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_staging_key';
      process.env.EMAIL_FROM = 'noreply@mail.staging-tms.org';
      process.env.FRONTEND_BASE_URL = 'https://tenant-management-staging.pages.dev';
      mockResendSend.mockResolvedValue({ data: { id: 're_tech_check' }, error: null });

      const pendingRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.50' },
        body: JSON.stringify({ email: 'pending.tech@staging-tms.org' }),
      });
      expect(pendingRes.status).toBe(200);
      expect(mockResendSend).not.toHaveBeenCalled();

      const activeRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.50' },
        body: JSON.stringify({ email: 'active.tech@staging-tms.org' }),
      });
      expect(activeRes.status).toBe(200);
      expect(mockResendSend).toHaveBeenCalledTimes(1);
      expect(mockResendSend.mock.calls[0][0].to).toEqual(['active.tech@staging-tms.org']);
    });

    it('clears failed login lockout on the client IP after a successful password reset', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_staging_key';
      process.env.EMAIL_FROM = 'noreply@mail.staging-tms.org';
      process.env.FRONTEND_BASE_URL = 'https://tenant-management-staging.pages.dev';
      mockResendSend.mockResolvedValue({ data: { id: 're_clear_lockout' }, error: null });

      const lockedIp = '198.51.100.120';
      for (let i = 0; i < 5; i++) {
        const failRes = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': lockedIp },
          body: JSON.stringify({ email: 'tenant.user@staging-tms.org', password: 'WrongPassword@1' }),
        });
        expect(failRes.status).toBe(401);
      }

      const blockedLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': lockedIp },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org', password: 'TenantPass@123' }),
      });
      expect(blockedLogin.status).toBe(429);

      await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': lockedIp },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org' }),
      });
      const rawToken = mockResendSend.mock.calls[0][0].text.match(/\/reset-password\/([a-f0-9]{64})/)[1];

      const resetRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': lockedIp },
        body: JSON.stringify({ token: rawToken, password: 'UnlockedPass@999' }),
      });
      expect(resetRes.status).toBe(200);

      // Same IP & email can immediately log in with new password
      const unlockedLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': lockedIp },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org', password: 'UnlockedPass@999' }),
      });
      expect(unlockedLogin.status).toBe(200);
    });

    it('enforces isolated 2FA rate limits across (IP, userId), account-wide, and signed challenge verification', async () => {
      const twoFaIp = '198.51.100.121';
      const twoFaUser = inMemoryUsers.find((u) => u.email === 'twofa.user@staging-tms.org');
      expect(sanitizeTwoFactorUserId('abc_123')).toBe('abc_123');
      expect(sanitizeTwoFactorUserId({ $ne: null })).toBe('');
      expect(sanitizeTwoFactorUserId('bad id with spaces')).toBe('');

      // Obtain a real signed 2FA challengeToken via password login
      const loginStart = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': twoFaIp },
        body: JSON.stringify({ email: 'twofa.user@staging-tms.org', password: 'ManagerPass@123' }),
      });
      expect(loginStart.status).toBe(200);
      const loginStartBody = await loginStart.json();
      expect(loginStartBody.data.requires2FA).toBe(true);
      const initialChallenge = loginStartBody.data.challengeToken;
      expect(typeof initialChallenge).toBe('string');

      // 5 failed 2FA attempts lock out that (IP, userId)
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${baseUrl}/api/auth/login/2fa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': twoFaIp },
          body: JSON.stringify({ challengeToken: initialChallenge, token: '000000' }),
        });
        expect(res.status).toBe(400);
      }

      const blocked2Fa = await fetch(`${baseUrl}/api/auth/login/2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': twoFaIp },
        body: JSON.stringify({ challengeToken: initialChallenge, token: '000000' }),
      });
      expect(blocked2Fa.status).toBe(429);

      // Login endpoint & valid 2FA check from another IP succeed and clear account counters
      const freshLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.122' },
        body: JSON.stringify({ email: 'twofa.user@staging-tms.org', password: 'ManagerPass@123' }),
      });
      const freshChallenge = (await freshLogin.json()).data.challengeToken;
      const validCode = speakeasy.totp({ secret: twoFaUser.twoFactorSecret, encoding: 'base32' });
      const rotatedIpRes = await fetch(`${baseUrl}/api/auth/login/2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.122' },
        body: JSON.stringify({ challengeToken: freshChallenge, token: validCode }),
      });
      expect(rotatedIpRes.status).toBe(200);
      twoFactorLimiter.resetKey?.('198.51.100.122:2fa:65f000000000000000000008');

      // Distributed brute-force with a signed challenge hits twoFactorAccountLimiter at attempt 11
      const distributedChallenge = generateTwoFactorChallengeToken({
        userId: twoFaUser._id,
        tokenVersion: twoFaUser.tokenVersion,
      });
      for (let i = 0; i < 10; i++) {
        const res = await fetch(`${baseUrl}/api/auth/login/2fa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.51.101.${i + 1}` },
          body: JSON.stringify({ challengeToken: distributedChallenge, token: '000000' }),
        });
        expect(res.status).toBe(400);
        twoFactorLimiter.resetKey?.(`198.51.101.${i + 1}:2fa:${twoFaUser._id}`);
      }
      const distributedBlocked = await fetch(`${baseUrl}/api/auth/login/2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.101.99' },
        body: JSON.stringify({ challengeToken: distributedChallenge, token: '000000' }),
      });
      expect(distributedBlocked.status).toBe(429);
      twoFactorLimiter.resetKey?.(`198.51.101.99:2fa:${twoFaUser._id}`);
    });

    it('normalizes IPv6 addresses to /56 subnets to prevent subnet-rotation rate-limit bypass', async () => {
      expect(normalizeClientIp('2001:db8:abcd:0012::1')).toBe(normalizeClientIp('2001:db8:abcd:0012:ffff::9999'));
      expect(normalizeClientIp('::ffff:198.51.100.44')).toBe('198.51.100.44');

      // 5 failed attempts from rotating interface IDs within the SAME /56 must lock out the 6th
      for (let i = 1; i <= 5; i++) {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `2001:db8:abcd:0012:dead:beef::${i}`,
          },
          body: JSON.stringify({ email: 'tenant.user@staging-tms.org', password: 'WrongPassword@1' }),
        });
        expect(res.status).toBe(401);
      }

      const ipv6Blocked = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '2001:db8:abcd:0012:cafe:babe::99',
        },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org', password: 'WrongPassword@1' }),
      });
      expect(ipv6Blocked.status).toBe(429);
    });

    it('redacts reset, verification, and technician activation tokens across request, error, and rate-limit logs', async () => {
      expect(redactSensitiveUrlPath('/api/auth/reset-password/secretToken123')).toBe('/api/auth/reset-password/[REDACTED]');
      expect(redactSensitiveUrlPath('/api/auth/verify-email/verifySecret456')).toBe('/api/auth/verify-email/[REDACTED]');
      expect(redactSensitiveUrlPath('/api/auth/activate-technician/techSecret789')).toBe('/api/auth/activate-technician/[REDACTED]');
      expect(redactSensitiveUrlPath('/api/auth/reset-password/validate')).toBe('/api/auth/reset-password/validate');

      const secretResetToken = 'deadbeef'.repeat(8);
      const secretVerifyToken = 'feedface'.repeat(8);
      const secretTechToken = 'cafebabe'.repeat(8);

      const tenant = inMemoryUsers.find((u) => u.email === 'tenant.user@staging-tms.org');
      tenant.passwordResetToken = crypto.createHash('sha256').update(secretResetToken).digest('hex');
      tenant.passwordResetExpires = Date.now() + 300_000;
      tenant.emailVerificationToken = crypto.createHash('sha256').update(secretVerifyToken).digest('hex');
      tenant.emailVerificationExpires = Date.now() + 300_000;

      const tech = inMemoryUsers.find((u) => u.email === 'pending.tech@staging-tms.org');
      tech.technicianProfile.invitationToken = crypto.createHash('sha256').update(secretTechToken).digest('hex');
      tech.technicianProfile.invitationExpires = Date.now() + 300_000;

      // Trigger GET pre-check (200), POST invalid reset password (errorHandler 400), GET verify-email,
      // POST activate-technician, and 429 resetPasswordLimiter warning (5 fails + 6th triggers handler)
      await fetch(`${baseUrl}/api/auth/reset-password/${secretResetToken}`, {
        headers: { 'X-Forwarded-For': '203.0.113.10' },
      });
      await fetch(`${baseUrl}/api/auth/verify-email/${secretVerifyToken}`, {
        headers: { 'X-Forwarded-For': '203.0.113.10' },
      });
      await fetch(`${baseUrl}/api/auth/activate-technician/${secretTechToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ password: 'TechPass@123' }),
      });

      // Consume resetPasswordLimiter quota & trigger errorHandler via expired token / bad route
      for (let i = 0; i < 6; i++) {
        await fetch(`${baseUrl}/api/auth/reset-password/${secretResetToken}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
          body: JSON.stringify({ password: 'weak' }),
        });
      }

      const allCapturedLogs = [
        ...consoleLogSpy.mock.calls.flat(),
        ...consoleWarnSpy.mock.calls.flat(),
        ...consoleErrorSpy.mock.calls.flat(),
      ].join('\n');

      expect(allCapturedLogs).toContain('[REDACTED]');
      expect(allCapturedLogs).not.toContain(secretResetToken);
      expect(allCapturedLogs).not.toContain(secretVerifyToken);
      expect(allCapturedLogs).not.toContain(secretTechToken);
    });
  });

  // -------------------------------------------------------------------------
  // Group 6: Focused Security Remediation Regressions (H1, M1, M2, M3)
  // -------------------------------------------------------------------------
  describe('6. Security Remediation Regressions (H1, M1, M2, M3)', () => {
    it('H1: omits activationUrl and raw invitationToken from technicianService warning logs on email failure', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_staging_key';
      process.env.EMAIL_FROM = 'noreply@mail.staging-tms.org';
      process.env.FRONTEND_BASE_URL = 'https://tenant-management-staging.pages.dev';

      mockResendSend.mockRejectedValueOnce(new Error('Resend upstream timeout 504'));

      const created = await technicianService.createTechnician(
        {
          firstName: 'Nina',
          lastName: 'Tech',
          email: 'nina.tech@staging-tms.org',
          employeeId: 'TECH-999',
        },
        '65f000000000000000000002'
      );

      expect(created.technicianProfile?.employeeId).toBe('TECH-999');
      expect(created.activationUrl).toMatch(/\/activate-account\/[a-f0-9]{64}$/i);
      const rawTokenFromReturn = created.invitationToken || '';
      expect(rawTokenFromReturn).toMatch(/^[a-f0-9]{64}$/i);

      // Sent email contained the raw token URL; logs MUST NOT contain it or any 64-char hex token
      const capturedLogs = [
        ...consoleLogSpy.mock.calls.flat(),
        ...consoleWarnSpy.mock.calls.flat(),
        ...consoleErrorSpy.mock.calls.flat(),
      ].join('\n');

      expect(capturedLogs).toContain('[TechnicianService] Email delivery warning');
      expect(capturedLogs).toContain('TECH-999');
      expect(capturedLogs).toContain('Resend upstream timeout 504');
      expect(capturedLogs).not.toContain('Activation URL:');
      expect(capturedLogs).not.toContain('/activate-account/');
      expect(capturedLogs).not.toContain('/activate-technician/');
      expect(capturedLogs).not.toContain(created.activationUrl);
      expect(capturedLogs).not.toContain(rawTokenFromReturn);
      expect(capturedLogs).not.toMatch(/[a-f0-9]{40,}/i);
    });

    it('M1: redacts double-slash, /validate/<token>, query tokens, and malformed routes across middleware and error handlers', async () => {
      expect(redactSensitiveUrlPath('/api/auth/reset-password//secretToken123')).toBe('/api/auth/reset-password/[REDACTED]');
      expect(redactSensitiveUrlPath('/api/auth//reset-password///secretToken123?foo=bar')).toBe('/api/auth/reset-password/[REDACTED]?foo=bar');
      expect(redactSensitiveUrlPath('/api/auth/reset-password/validate/secretToken123')).toBe('/api/auth/reset-password/[REDACTED]');
      expect(redactSensitiveUrlPath('/api/auth/reset-password/validate')).toBe('/api/auth/reset-password/validate');
      expect(redactSensitiveUrlPath('/api/auth/reset-password/validate/')).toBe('/api/auth/reset-password/validate/');
      expect(redactSensitiveUrlPath('/api/auth/reset-password/validate/?token=querySecret999')).toBe(
        '/api/auth/reset-password/validate/?token=[REDACTED]'
      );
      expect(redactSensitiveUrlPath('/api/auth/verify-email//verifySecret456')).toBe('/api/auth/verify-email/[REDACTED]');
      expect(redactSensitiveUrlPath('/api/auth/activate-technician//techSecret789')).toBe('/api/auth/activate-technician/[REDACTED]');
      expect(redactSensitiveUrlPath('/api/auth/activate-account//acctSecret000')).toBe('/api/auth/activate-account/[REDACTED]');

      const secretVal = 'm1validateSecret12345';
      const secretSlash = 'm1doubleSlashSecret67890';
      const secretVerify = 'm1verifySecret11111';
      const secretTech = 'm1techSecret22222';

      const malformedRes = await fetch(`${baseUrl}/api/auth/reset-password/validate/${secretVal}`, {
        headers: { 'X-Forwarded-For': '203.0.113.60' },
      });
      await fetch(`${baseUrl}/api/auth/reset-password//${secretSlash}`, {
        headers: { 'X-Forwarded-For': '203.0.113.60' },
      });
      await fetch(`${baseUrl}/api/auth/verify-email//${secretVerify}`, {
        headers: { 'X-Forwarded-For': '203.0.113.60' },
      });
      await fetch(`${baseUrl}/api/auth/activate-technician//${secretTech}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.60' },
        body: JSON.stringify({ password: 'TechPass@123' }),
      });

      // Also exercise platform/errors/errorHandler.js directly with req.originalUrl
      const mockRes = {
        statusCode: 200,
        body: null,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(payload) {
          this.body = payload;
          return this;
        },
      };
      platformErrorHandler(
        Object.assign(new Error(`Invalid token ${secretVal}`), { statusCode: 400, isOperational: true }),
        {
          originalUrl: `/api/auth/reset-password/validate/${secretVal}`,
          path: `/api/auth/reset-password/validate/${secretVal}`,
          params: { token: secretVal },
          method: 'GET',
          headers: {},
          ip: '203.0.113.60',
          requestId: 'req-m1-check',
        },
        mockRes,
        () => {}
      );
      expect(mockRes.statusCode).toBe(400);

      const allLogs = [
        ...consoleLogSpy.mock.calls.flat(),
        ...consoleWarnSpy.mock.calls.flat(),
        ...consoleErrorSpy.mock.calls.flat(),
      ].map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry))).join('\n');
      const malformedText = await malformedRes.text();

      expect(allLogs).toContain('[REDACTED]');
      expect(allLogs).not.toContain(secretVal);
      expect(allLogs).not.toContain(secretSlash);
      expect(allLogs).not.toContain(secretVerify);
      expect(allLogs).not.toContain(secretTech);
      expect(malformedText).not.toContain(secretVal);
    });

    it('M2: enforces safe canonical Gmail handling across googleAuth, userController.createUser, login buckets, and reset clearing', async () => {
      process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';

      const adminUser = inMemoryUsers.find((u) => u.email === 'admin.team@gmail.com');
      adminUser.isEmailVerified = true;

      // Mark an unverified Gmail user to confirm canonical Google lookup rejects account hijacking
      const localUnverified = await User.create({
        firstName: 'Local',
        lastName: 'Unverified',
        email: 'local.only@gmail.com',
        role: 'tenant',
        isActive: true,
        isEmailVerified: false,
      });
      expect(localUnverified.email).toBe('local.only@gmail.com');

      const verifySpy = jest.spyOn(OAuth2Client.prototype, 'verifyIdToken');

      // 1) googleAuth unique verified canonical Gmail match logs into existing account without creating duplicate
      const beforeCount = inMemoryUsers.length;
      verifySpy.mockResolvedValueOnce({
        getPayload: () => ({
          sub: 'google-sub-admin-1',
          email: 'adminteam@gmail.com',
          email_verified: true,
          given_name: 'Sam',
          family_name: 'Admin',
        }),
      });
      const googleOk = await fetch(`${baseUrl}/api/auth/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.61' },
        body: JSON.stringify({ idToken: 'valid-token-1' }),
      });
      expect(googleOk.status).toBe(200);
      expect(inMemoryUsers.length).toBe(beforeCount);

      // 2) googleAuth unverified local canonical match fails closed with 409
      verifySpy.mockResolvedValueOnce({
        getPayload: () => ({
          sub: 'google-sub-hijack',
          email: 'l.ocalonly@gmail.com',
          email_verified: true,
        }),
      });
      const googleUnverifiedBlocked = await fetch(`${baseUrl}/api/auth/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.61' },
        body: JSON.stringify({ idToken: 'valid-token-2' }),
      });
      expect(googleUnverifiedBlocked.status).toBe(409);

      // 3) googleAuth ambiguous Gmail collision fails closed with 409 and creates no extra account
      await User.create({
        firstName: 'Collide',
        lastName: 'Gmail',
        email: 'adminteam@gmail.com',
        role: 'tenant',
        isActive: true,
        isEmailVerified: true,
      });
      const countAfterCollideSeed = inMemoryUsers.length;
      verifySpy.mockResolvedValueOnce({
        getPayload: () => ({
          sub: 'google-sub-ambig',
          email: 'a.dminteam@gmail.com',
          email_verified: true,
        }),
      });
      const googleAmbiguous = await fetch(`${baseUrl}/api/auth/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.61' },
        body: JSON.stringify({ idToken: 'valid-token-3' }),
      });
      expect(googleAmbiguous.status).toBe(409);
      expect(inMemoryUsers.length).toBe(countAfterCollideSeed);

      // 4) googleAuth mismatched googleId is rejected (403)
      verifySpy.mockResolvedValueOnce({
        getPayload: () => ({
          sub: 'google-sub-wrong',
          email: 'google.only@staging-tms.org',
          email_verified: true,
        }),
      });
      const googleMismatch = await fetch(`${baseUrl}/api/auth/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.61' },
        body: JSON.stringify({ idToken: 'valid-token-4' }),
      });
      expect(googleMismatch.status).toBe(403);

      // 5) +subaddress and non-Gmail domains remain isolated in googleAuth and userController.createUser
      expect(canonicalizeGmailAddress('Sam.Admin+work@googlemail.com')).toBe('samadmin+work@gmail.com');
      expect(canonicalizeGmailAddress('dot.name@staging-tms.org')).toBe('dot.name@staging-tms.org');

      verifySpy.mockResolvedValueOnce({
        getPayload: () => ({
          sub: 'google-sub-plus',
          email: 'admin.team+work@gmail.com',
          email_verified: true,
          given_name: 'Sam',
          family_name: 'Work',
        }),
      });
      const googlePlusSub = await fetch(`${baseUrl}/api/auth/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.61' },
        body: JSON.stringify({ idToken: 'valid-token-5' }),
      });
      expect(googlePlusSub.status).toBe(200);

      // userController.createUser blocks canonical Gmail collision (400) while allowing distinct non-Gmail dots (201)
      const makeRes = () => ({
        statusCode: 200,
        payload: null,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(body) {
          this.payload = body;
          return this;
        },
      });
      const adminActor = { _id: '65f000000000000000000003', role: 'super_admin' };
      const dupCreateRes = makeRes();
      await expect(
        createUser(
          {
            user: adminActor,
            body: {
              firstName: 'Dup',
              lastName: 'Gmail',
              email: 'a.dminteam@googlemail.com',
              password: 'ValidPassword@123',
              role: 'tenant',
            },
          },
          dupCreateRes
        )
      ).rejects.toThrow(/User with this email already exists/i);

      const nonGmailRes = makeRes();
      await createUser(
        {
          user: adminActor,
          body: {
            firstName: 'Dot',
            lastName: 'Tenant',
            email: 'tenantuser@staging-tms.org',
            password: 'ValidPassword@123',
            role: 'tenant',
          },
        },
        nonGmailRes
      );
      expect(nonGmailRes.statusCode).toBe(201);

      // 6) Shared canonical login bucket & symmetrical reset clearing across dotted Gmail variants
      // Remove the extra collision record created above so admin.team@gmail.com resolves uniquely again
      const extraCollideIdx = inMemoryUsers.findIndex((u) => u.email === 'adminteam@gmail.com');
      if (extraCollideIdx !== -1) inMemoryUsers.splice(extraCollideIdx, 1);

      const sharedGmailIp = '198.51.100.123';
      expect(getLoginAccountKey({ ip: sharedGmailIp, body: { email: 'a.dminteam@googlemail.com' } })).toBe(
        `${sharedGmailIp}:adminteam@gmail.com`
      );
      for (let i = 0; i < 3; i++) {
        const failDot = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': sharedGmailIp },
          body: JSON.stringify({ email: 'a.dminteam@gmail.com', password: 'WrongPassword@1' }),
        });
        expect(failDot.status).toBe(401);
      }
      for (let i = 0; i < 2; i++) {
        const failGooglemail = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': sharedGmailIp },
          body: JSON.stringify({ email: 'ad.minteam@googlemail.com', password: 'WrongPassword@1' }),
        });
        expect(failGooglemail.status).toBe(401);
      }
      // 6th attempt via canonical form is blocked (429), while another user on same IP is unaffected
      const sixthBlocked = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': sharedGmailIp },
        body: JSON.stringify({ email: 'admin.team@gmail.com', password: 'AdminPass@123' }),
      });
      expect(sixthBlocked.status).toBe(429);

      const otherUserOk = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': sharedGmailIp },
        body: JSON.stringify({ email: 'manager.user@staging-tms.org', password: 'ManagerPass@123' }),
      });
      expect(otherUserOk.status).toBe(200);

      // Password reset clears canonical bucket symmetrically for all Gmail variants
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_staging_key';
      process.env.EMAIL_FROM = 'noreply@mail.staging-tms.org';
      process.env.FRONTEND_BASE_URL = 'https://tenant-management-staging.pages.dev';
      mockResendSend.mockResolvedValueOnce({ data: { id: 're_gmail_reset_unlock' }, error: null });

      const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': sharedGmailIp },
        body: JSON.stringify({ email: 'admin.team@gmail.com' }),
      });
      expect(forgotRes.status).toBe(200);
      const resetUrl = mockResendSend.mock.calls[0][0].text.match(/https:\/\/[^\s]+\/reset-password\/([a-f0-9]+)/i)[1];
      const resetComplete = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': sharedGmailIp },
        body: JSON.stringify({ token: resetUrl, password: 'UnlockedGmailPass@999' }),
      });
      expect(resetComplete.status).toBe(200);

      const postResetLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': sharedGmailIp },
        body: JSON.stringify({ email: 'a.dminteam@googlemail.com', password: 'UnlockedGmailPass@999' }),
      });
      expect(postResetLogin.status).toBe(200);
    });

    it('M3: blocks unauthenticated raw userId 2FA lockout DoS, purpose confusion, tampering, and challenge replay', async () => {
      const twoFaUser = inMemoryUsers.find((u) => u.email === 'twofa.user@staging-tms.org');

      // 1) Unauthenticated attacker knowing victim userId sends raw { userId, token } across 12 different IPs:
      // every request MUST fail at requireValidTwoFactorChallenge (401) and NEVER consume victim's account bucket.
      for (let i = 0; i < 12; i++) {
        const res = await fetch(`${baseUrl}/api/auth/login/2fa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.51.102.${i + 1}` },
          body: JSON.stringify({ userId: twoFaUser._id, token: '000000' }),
        });
        expect(res.status).toBe(401);
        const body = await res.json();
        expect(body.code).toBe('INVALID_OR_EXPIRED_2FA_CHALLENGE');
      }

      // Victim logs in legitimately from clean IP 198.51.100.124 -> account limiter was untouched, 200 succeeds!
      const victimLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.124' },
        body: JSON.stringify({ email: 'twofa.user@staging-tms.org', password: 'ManagerPass@123' }),
      });
      expect(victimLogin.status).toBe(200);
      const { challengeToken } = (await victimLogin.json()).data;

      // 2) Access token vs 2FA challenge token confusion is blocked in both directions
      const normalAccessJwt = generateToken(twoFaUser._id, twoFaUser.role, twoFaUser.tokenVersion);
      expect(() => verifyTwoFactorChallengeToken(normalAccessJwt)).toThrow();
      expect(() => verifyToken(challengeToken)).toThrow();

      // Calling authenticated /api/auth/profile with challengeToken as Bearer token MUST fail 401
      const profileApp = express();
      profileApp.use(express.json());
      profileApp.get('/test-profile', authenticate, (req, res) => res.json({ ok: true }));
      profileApp.use(errorHandler);
      const profileServer = await new Promise((resolve) => {
        const s = profileApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        const bearerConfusionRes = await fetch(
          `http://127.0.0.1:${profileServer.address().port}/test-profile`,
          { headers: { Authorization: `Bearer ${challengeToken}` } }
        );
        expect(bearerConfusionRes.status).toBe(401);
      } finally {
        await new Promise((resolve) => profileServer.close(resolve));
      }

      // Calling /api/auth/login/2fa with normal Bearer JWT or tampered challengeToken returns 401
      const wrongTypeRes = await fetch(`${baseUrl}/api/auth/login/2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.125' },
        body: JSON.stringify({ challengeToken: normalAccessJwt, token: '123456' }),
      });
      expect(wrongTypeRes.status).toBe(401);

      const tamperedParts = challengeToken.split('.');
      const tamperedChallenge = `${tamperedParts[0]}.${tamperedParts[1]}.tamperedSignature`;
      const tamperedRes = await fetch(`${baseUrl}/api/auth/login/2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.125' },
        body: JSON.stringify({ challengeToken: tamperedChallenge, token: '123456' }),
      });
      expect(tamperedRes.status).toBe(401);

      // Expired challenge token fails 401
      const expiredChallenge = generateTwoFactorChallengeToken({
        userId: twoFaUser._id,
        tokenVersion: twoFaUser.tokenVersion,
        expiresIn: '-1s',
      });
      const expiredRes = await fetch(`${baseUrl}/api/auth/login/2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.125' },
        body: JSON.stringify({ challengeToken: expiredChallenge, token: '123456' }),
      });
      expect(expiredRes.status).toBe(401);

      // 3) Single-use replay & concurrent replay protection on valid challenge
      const validTotp = speakeasy.totp({ secret: twoFaUser.twoFactorSecret, encoding: 'base32' });
      const concurrentResults = await Promise.all([
        fetch(`${baseUrl}/api/auth/login/2fa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.124' },
          body: JSON.stringify({ challengeToken, token: validTotp }),
        }),
        fetch(`${baseUrl}/api/auth/login/2fa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.124' },
          body: JSON.stringify({ challengeToken, token: validTotp }),
        }),
      ]);
      const statuses = concurrentResults.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 401]);

      // Subsequent sequential reuse of spent challengeToken returns 401
      const sequentialReplay = await fetch(`${baseUrl}/api/auth/login/2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.124' },
        body: JSON.stringify({ challengeToken, token: validTotp }),
      });
      expect(sequentialReplay.status).toBe(401);

      // 4) Single-IP flooding of invalid challenges is still stopped by twoFactorIpLimiter at attempt 16
      for (let i = 0; i < 15; i++) {
        const res = await fetch(`${baseUrl}/api/auth/login/2fa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.126' },
          body: JSON.stringify({ userId: twoFaUser._id, token: '000000' }),
        });
        expect(res.status).toBe(401);
      }
      const ipFloodBlocked = await fetch(`${baseUrl}/api/auth/login/2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.126' },
        body: JSON.stringify({ userId: twoFaUser._id, token: '000000' }),
      });
      expect(ipFloodBlocked.status).toBe(429);
    });

    it('canonical Gmail follow-up: blocks collisions in technicianService.createTechnician & userController.updateUser while supporting Gmail +subaddress and non-Gmail domains', async () => {
      const makeRes = () => ({
        statusCode: 200,
        payload: null,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(body) {
          this.payload = body;
          return this;
        },
      });
      const superAdminActor = { _id: '65f000000000000000000003', role: 'super_admin', isSuperAdmin: true };
      const initialCount = inMemoryUsers.length;

      // 1) Technician creation with dotted/dotless Gmail collision MUST be rejected (409)
      await expect(
        technicianService.createTechnician(
          {
            firstName: 'Dotless',
            lastName: 'Tech',
            email: 'adminteam@gmail.com',
            employeeId: 'TECH-701',
          },
          superAdminActor._id
        )
      ).rejects.toMatchObject({ statusCode: 409 });

      // 2) Technician creation with Googlemail/Gmail collision MUST be rejected (409)
      await expect(
        technicianService.createTechnician(
          {
            firstName: 'Googlemail',
            lastName: 'Tech',
            email: 'a.d.minteam@googlemail.com',
            employeeId: 'TECH-702',
          },
          superAdminActor._id
        )
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(inMemoryUsers.length).toBe(initialCount);

      // 3) Technician creation preserves distinct Gmail +subaddress & distinct non-Gmail dots
      const plusTech = await technicianService.createTechnician(
        {
          firstName: 'Plus',
          lastName: 'FieldTech',
          email: 'admin.team+field@gmail.com',
          employeeId: 'TECH-703',
        },
        superAdminActor._id
      );
      expect(plusTech.email).toBe('admin.team+field@gmail.com');

      const nonGmailTech = await technicianService.createTechnician(
        {
          firstName: 'NonGmail',
          lastName: 'FieldTech',
          email: 'tenantuser@staging-tms.org',
          employeeId: 'TECH-704',
        },
        superAdminActor._id
      );
      expect(nonGmailTech.email).toBe('tenantuser@staging-tms.org');

      // 4) userController.updateUser rejects colliding canonical Gmail / Googlemail & invalid emails with another user
      const targetTenant = inMemoryUsers.find((u) => u.email === 'tenant.user@staging-tms.org');
      await expect(
        updateUser(
          {
            user: superAdminActor,
            params: { id: targetTenant._id },
            body: { email: 'ad.minteam@gmail.com' },
          },
          makeRes()
        )
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        updateUser(
          {
            user: superAdminActor,
            params: { id: targetTenant._id },
            body: { email: 'a.d.m.i.n.team@googlemail.com' },
          },
          makeRes()
        )
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        updateUser(
          {
            user: superAdminActor,
            params: { id: targetTenant._id },
            body: { email: 'not-an-email' },
          },
          makeRes()
        )
      ).rejects.toMatchObject({ statusCode: 400 });

      // 5) Updating a user's email to their own existing email (or their own canonical dot variant) excludes self
      const adminUser = inMemoryUsers.find((u) => u.email === 'admin.team@gmail.com');
      const ownEmailRes = makeRes();
      await updateUser(
        {
          user: superAdminActor,
          params: { id: adminUser._id },
          body: { firstName: 'Samuel', email: '  Admin.Team@Gmail.Com  ' },
        },
        ownEmailRes
      );
      expect(ownEmailRes.statusCode).toBe(200);
      expect(ownEmailRes.payload.data.email).toBe('admin.team@gmail.com');

      // 6) Updating to a distinct Gmail +subaddress succeeds without colliding against base address
      const plusUpdateRes = makeRes();
      await updateUser(
        {
          user: superAdminActor,
          params: { id: targetTenant._id },
          body: { email: 'admin.team+billing@gmail.com' },
        },
        plusUpdateRes
      );
      expect(plusUpdateRes.statusCode).toBe(200);
      expect(plusUpdateRes.payload.data.email).toBe('admin.team+billing@gmail.com');

      // Non-Gmail email update remains distinct even with dots stripped compared to tenant.user@staging-tms.org
      const nonGmailUpdateRes = makeRes();
      await updateUser(
        {
          user: superAdminActor,
          params: { id: targetTenant._id },
          body: { email: 'm.anager.user@staging-tms.org' },
        },
        nonGmailUpdateRes
      );
      expect(nonGmailUpdateRes.statusCode).toBe(200);
      expect(nonGmailUpdateRes.payload.data.email).toBe('m.anager.user@staging-tms.org');

      // 7) Real Mongoose User schema validation accepts +subaddress while rejecting malformed addresses
      expect(isValidEmailAddress('alice.bob+work@gmail.com')).toBe(true);
      expect(isValidEmailAddress('ops.lead+alerts@company.org')).toBe(true);
      expect(isValidEmailAddress('+bad@gmail.com')).toBe(false);

      const validSchemaUser = new User({
        firstName: 'Plus',
        lastName: 'Schema',
        email: 'Alice.Bob+Work@Gmail.com',
        password: 'ValidPassword@123',
      });
      expect(validSchemaUser.email).toBe('alice.bob+work@gmail.com');
      expect(validSchemaUser.validateSync()).toBeUndefined();

      const invalidSchemaUser = new User({
        firstName: 'Bad',
        lastName: 'Schema',
        email: 'user+@gmail.com',
        password: 'ValidPassword@123',
      });
      expect(invalidSchemaUser.validateSync()?.errors?.email?.message).toBe('Invalid email format');

      // Registration flow with valid Gmail +subaddress creates distinct account & blocks its dot/googlemail variant
      const plusReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.62' },
        body: JSON.stringify({
          firstName: 'Alice',
          lastName: 'Plus',
          email: 'alice.plus+work@gmail.com',
          password: 'ValidPassword@123',
          role: 'tenant',
        }),
      });
      expect(plusReg.status).toBe(201);

      const plusDupReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.62' },
        body: JSON.stringify({
          firstName: 'Alice',
          lastName: 'DupPlus',
          email: 'aliceplus+work@googlemail.com',
          password: 'ValidPassword@123',
          role: 'tenant',
        }),
      });
      expect(plusDupReg.status).toBe(400);

      // Base email without +work remains unaffected and succeeds, and non-Gmail + dots remain unaffected
      const baseReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.62' },
        body: JSON.stringify({
          firstName: 'Alice',
          lastName: 'Base',
          email: 'alice.plus@gmail.com',
          password: 'ValidPassword@123',
          role: 'tenant',
        }),
      });
      expect(baseReg.status).toBe(201);
      expect(canonicalizeGmailAddress('Ops.Lead+alerts@Company.Org')).toBe('ops.lead+alerts@company.org');
    });
  });

  // -------------------------------------------------------------------------
  // Group 7: Staging-Only Resend Sandbox Testing Mode
  // -------------------------------------------------------------------------
  describe('7. Staging-Only Resend Sandbox Testing Mode', () => {
    it('accepts onboarding@resend.dev and completes reset lifecycle only in explicitly enabled staging for the approved recipient', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_sandbox_staging_secret_value';
      process.env.EMAIL_FROM = 'onboarding@resend.dev';
      process.env.RESEND_ALLOW_SANDBOX_SENDER = 'true';
      process.env.RESEND_TEST_RECIPIENT_EMAIL = '  Admin.Team@Gmail.com  ';
      process.env.FRONTEND_BASE_URL = 'https://tenant-management-staging.pages.dev';

      const sandboxState = getStagingResendSandboxState();
      expect(sandboxState.enabled).toBe(true);
      expect(sandboxState.valid).toBe(true);
      expect(sandboxState.approvedRecipient).toBe('admin.team@gmail.com');

      const senderCheck = validateEmailSenderConfig();
      expect(senderCheck.valid).toBe(true);
      expect(senderCheck.sandboxMode).toBe(true);
      expect(senderCheck.fromHeader).toBe('TMS Platform <onboarding@resend.dev>');

      const health = getEmailServiceHealth();
      expect(health.status).toBe('UP');
      expect(health.senderConfigured).toBe(true);
      expect(health.sandboxMode).toBe(true);
      expect(JSON.stringify(health)).not.toContain('admin.team@gmail.com');

      mockResendSend.mockResolvedValueOnce({ data: { id: 're_sandbox_ok_1' }, error: null });
      const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.63' },
        body: JSON.stringify({ email: 'admin.team@gmail.com' }),
      });
      expect(forgotRes.status).toBe(200);
      expect(mockResendSend).toHaveBeenCalledTimes(1);

      const sentPayload = mockResendSend.mock.calls[0][0];
      expect(sentPayload.from).toBe('TMS Platform <onboarding@resend.dev>');
      expect(sentPayload.to).toEqual(['admin.team@gmail.com']);
      const tokenMatch = sentPayload.text.match(/https:\/\/tenant-management-staging\.pages\.dev\/reset-password\/([a-f0-9]{64})/);
      expect(tokenMatch).not.toBeNull();
      const rawToken = tokenMatch[1];

      const resetRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.63' },
        body: JSON.stringify({ token: rawToken, password: 'SandboxResetPass@123' }),
      });
      expect(resetRes.status).toBe(200);

      // Token cannot be reused and session version incremented
      const replayRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.63' },
        body: JSON.stringify({ token: rawToken, password: 'SandboxResetPass@456' }),
      });
      expect(replayRes.status).toBe(400);

      const updatedAdmin = inMemoryUsers.find((u) => u.email === 'admin.team@gmail.com');
      expect(updatedAdmin.tokenVersion).toBe(1);

      // ResendProvider also honors enabled sandbox mode for exact approved recipient
      mockResendSend.mockResolvedValueOnce({ data: { id: 're_sandbox_provider_1' }, error: null });
      const provider = new ResendProvider({
        apiKey: 're_test_sandbox_staging_secret_value',
        fromAddress: 'TMS Staging <onboarding@resend.dev>',
      });
      const providerOk = await provider.send({
        to: 'ADMIN.TEAM@GMAIL.COM',
        subject: 'Staging Sandbox Test',
        text: 'Hello',
      });
      expect(providerOk.success).toBe(true);
      expect(providerOk.providerMessageId).toBe('re_sandbox_provider_1');

      const capturedLogs = [
        ...consoleLogSpy.mock.calls.flat(),
        ...consoleWarnSpy.mock.calls.flat(),
        ...consoleErrorSpy.mock.calls.flat(),
      ].join('\n');
      expect(capturedLogs).not.toContain('re_test_sandbox_staging_secret_value');
      expect(capturedLogs).not.toContain(rawToken);
      expect(capturedLogs).not.toContain('admin.team@gmail.com');
    });

    it('rejects onboarding@resend.dev when RESEND_ALLOW_SANDBOX_SENDER is disabled or non-true', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_key_staging';
      process.env.EMAIL_FROM = 'onboarding@resend.dev';
      process.env.RESEND_TEST_RECIPIENT_EMAIL = 'admin.team@gmail.com';

      for (const flagValue of [undefined, '', 'false', '1', 'yes']) {
        if (flagValue === undefined) {
          delete process.env.RESEND_ALLOW_SANDBOX_SENDER;
        } else {
          process.env.RESEND_ALLOW_SANDBOX_SENDER = flagValue;
        }

        const senderCheck = validateEmailSenderConfig();
        expect(senderCheck.valid).toBe(false);
        expect(senderCheck.code).toBe('EMAIL_SENDER_UNVERIFIED');

        await expect(
          sendEmailMessage({ to: 'admin.team@gmail.com', subject: 'Reset', text: 'Body' })
        ).rejects.toMatchObject({ code: 'EMAIL_SENDER_UNVERIFIED' });

        const provider = new ResendProvider();
        const result = await provider.send({
          to: 'admin.team@gmail.com',
          subject: 'Reminder',
          text: 'Body',
        });
        expect(result.success).toBe(false);
        expect(result.error.code).toBe('EMAIL_SENDER_UNVERIFIED');
      }

      const forgotBlocked = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.64' },
        body: JSON.stringify({ email: 'admin.team@gmail.com' }),
      });
      expect(forgotBlocked.status).toBe(503);
      expect(mockResendSend).not.toHaveBeenCalled();
    });

    it('rejects sandbox mode in production and uncertain/non-staging environments regardless of flags', async () => {
      process.env.RESEND_API_KEY = 're_prod_secret_key';
      process.env.EMAIL_FROM = 'onboarding@resend.dev';
      process.env.RESEND_ALLOW_SANDBOX_SENDER = 'true';
      process.env.RESEND_TEST_RECIPIENT_EMAIL = 'admin.team@gmail.com';

      const nonStagingCombos = [
        { NODE_ENV: 'production', APP_ENV: 'production' },
        { NODE_ENV: 'production', APP_ENV: undefined },
        { NODE_ENV: 'staging', APP_ENV: undefined },
        { NODE_ENV: 'development', APP_ENV: 'development' },
        { NODE_ENV: 'test', APP_ENV: '' },
      ];

      for (const combo of nonStagingCombos) {
        process.env.NODE_ENV = combo.NODE_ENV;
        if (combo.APP_ENV === undefined) {
          delete process.env.APP_ENV;
        } else {
          process.env.APP_ENV = combo.APP_ENV;
        }

        expect(getStagingResendSandboxState().enabled).toBe(false);
        expect(validateEmailSenderConfig().valid).toBe(false);
        expect(validateEmailSenderConfig().code).toBe('EMAIL_SENDER_UNVERIFIED');

        await expect(
          sendEmailMessage({ to: 'admin.team@gmail.com', subject: 'Test', text: 'Body' })
        ).rejects.toMatchObject({ code: 'EMAIL_SENDER_UNVERIFIED' });
      }

      // Even with APP_ENV=staging, arbitrary non-onboarding @resend.dev sender MUST fail
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.EMAIL_FROM = 'someone@resend.dev';
      expect(validateEmailSenderConfig().valid).toBe(false);
      expect(validateEmailSenderConfig().code).toBe('EMAIL_SENDER_UNVERIFIED');

      // Production startup validator MUST fail if RESEND_ALLOW_SANDBOX_SENDER=true
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'production';
      process.env.JWT_SECRET = 'a_very_strong_production_jwt_secret_value_12345';
      process.env.PROPERTY_QR_PEPPER = 'a_very_strong_property_qr_pepper_at_least_32_chars';
      process.env.AWS_S3_BUCKET_NAME = 'tms-prod-bucket';
      process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLE';
      process.env.AWS_SECRET_ACCESS_KEY = 'secret_example';
      expect(() => validateProductionSecurityConfig()).toThrow(/RESEND_ALLOW_SANDBOX_SENDER/i);
      expect(mockResendSend).not.toHaveBeenCalled();
    });

    it('rejects non-approved and malformed recipients before calling Resend and prevents forgot-password account enumeration', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_sandbox_staging_secret_value';
      process.env.EMAIL_FROM = 'onboarding@resend.dev';
      process.env.RESEND_ALLOW_SANDBOX_SENDER = 'true';
      process.env.RESEND_TEST_RECIPIENT_EMAIL = 'admin.team@gmail.com';
      process.env.FRONTEND_BASE_URL = 'https://tenant-management-staging.pages.dev';

      // Legitimate display-name wrapper around exact approved email normalizes to bare email
      expect(validateSandboxRecipientPolicy('Sam Admin <ADMIN.TEAM@GMAIL.COM>')).toMatchObject({
        allowed: true,
        sandboxMode: true,
        normalizedRecipients: ['admin.team@gmail.com'],
      });

      const disallowedRecipients = [
        'tenant.user@staging-tms.org',
        'adminteam@gmail.com',
        'admin.team+tag@gmail.com',
        'admin.team@gmail.com, evil@attacker.com',
        'admin.team@gmail.com; evil@attacker.com',
        'evil@attacker.com <admin.team@gmail.com>',
        '"evil@attacker.com" <admin.team@gmail.com>',
        '<admin.team@gmail.com> <evil@attacker.com>',
        '<admin.team@gmail.com> evil@attacker.com',
        'admin.team@gmail.com<evil@attacker.com>',
        'admin.team@gmail.com\r\nBcc: evil@attacker.com',
        'Admin <admin.team@gmail.com>\nBcc: evil@attacker.com',
        ['admin.team@gmail.com', 'evil@attacker.com'],
        [],
        '',
        null,
        { email: 'admin.team@gmail.com' },
      ];

      for (const target of disallowedRecipients) {
        expect(validateSandboxRecipientPolicy(target).allowed).toBe(false);
        await expect(
          sendEmailMessage({ to: target, subject: 'Reset', text: 'Body' })
        ).rejects.toMatchObject({ code: 'EMAIL_SANDBOX_RECIPIENT_RESTRICTED' });

        const provider = new ResendProvider();
        const providerBlocked = await provider.send({
          to: target,
          subject: 'Reminder',
          text: 'Body',
        });
        expect(providerBlocked.success).toBe(false);
        expect(providerBlocked.error.code).toBe('EMAIL_SANDBOX_RECIPIENT_RESTRICTED');
      }

      // Pre-populate a stale reset token on registered non-approved user to verify cleanup
      const tenantRecord = inMemoryUsers.find((u) => u.email === 'tenant.user@staging-tms.org');
      tenantRecord.passwordResetToken = 'stale_hashed_reset_token';
      tenantRecord.passwordResetExpires = Date.now() + 60_000;

      // Compare HTTP forgot-password responses between unregistered and registered-but-unapproved emails
      const unknownRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.65' },
        body: JSON.stringify({ email: 'does.not.exist@unregistered-tms.org' }),
      });
      const unknownBody = await unknownRes.json();

      const unapprovedRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.65' },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org' }),
      });
      const unapprovedBody = await unapprovedRes.json();

      expect(unknownRes.status).toBe(200);
      expect(unapprovedRes.status).toBe(200);
      expect(unapprovedBody).toEqual(unknownBody);
      expect(mockResendSend).not.toHaveBeenCalled();

      expect(tenantRecord.passwordResetToken).toBeUndefined();
      expect(tenantRecord.passwordResetExpires).toBeUndefined();

      // Ensure forgot-password rate limiting still enforces quota identically across blocked requests
      const rateProbeRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.65' },
        body: JSON.stringify({ email: 'manager.user@staging-tms.org' }),
      });
      expect(rateProbeRes.status).toBe(200);
      const ratelimitedRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.65' },
        body: JSON.stringify({ email: 'tenant.user@staging-tms.org' }),
      });
      expect(ratelimitedRes.status).toBe(429);

      const capturedLogs = [
        ...consoleLogSpy.mock.calls.flat(),
        ...consoleWarnSpy.mock.calls.flat(),
        ...consoleErrorSpy.mock.calls.flat(),
      ].join('\n');
      expect(capturedLogs).toContain('EMAIL_SANDBOX_RECIPIENT_RESTRICTED');
      expect(capturedLogs).not.toContain('tenant.user@staging-tms.org');
      expect(capturedLogs).not.toContain('admin.team@gmail.com');
      expect(capturedLogs).not.toContain('evil@attacker.com');
      expect(capturedLogs).not.toContain('re_test_sandbox_staging_secret_value');
    });

    it('enforces sandbox recipient allowlist across verification, activation, reminders, SMTP/simulated drivers, and billing emails', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_sandbox_staging_secret_value';
      process.env.EMAIL_FROM = 'onboarding@resend.dev';
      process.env.RESEND_ALLOW_SANDBOX_SENDER = 'true';
      process.env.RESEND_TEST_RECIPIENT_EMAIL = 'admin.team@gmail.com';
      process.env.FRONTEND_BASE_URL = 'https://tenant-management-staging.pages.dev';

      // 1) Registration email verification blocked for non-approved user
      const blockedRegRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.66' },
        body: JSON.stringify({
          firstName: 'Unapproved',
          lastName: 'User',
          email: 'unapproved.verify@staging-tms.org',
          password: 'VerifyPass@123',
          role: 'tenant',
        }),
      });
      expect(blockedRegRes.status).toBe(201);
      expect((await blockedRegRes.json()).message).toMatch(/could not be sent/i);
      expect(mockResendSend).not.toHaveBeenCalled();

      process.env.RESEND_TEST_RECIPIENT_EMAIL = 'approved.verify@staging-tms.org';
      mockResendSend.mockResolvedValueOnce({ data: { id: 're_verify_ok_1' }, error: null });
      const okRegRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.67' },
        body: JSON.stringify({
          firstName: 'Approved',
          lastName: 'User',
          email: 'approved.verify@staging-tms.org',
          password: 'VerifyPass@123',
          role: 'tenant',
        }),
      });
      expect(okRegRes.status).toBe(201);
      expect((await okRegRes.json()).message).toMatch(/check your email to verify/i);
      expect(mockResendSend).toHaveBeenCalledTimes(1);
      expect(mockResendSend.mock.calls[0][0].to).toEqual(['approved.verify@staging-tms.org']);

      // 2) Technician activation blocked for non-approved user, permitted only for approved recipient
      process.env.RESEND_TEST_RECIPIENT_EMAIL = 'approved.tech@staging-tms.org';
      const blockedTech = await technicianService.createTechnician(
        {
          firstName: 'Blocked',
          lastName: 'Tech',
          email: 'blocked.tech@staging-tms.org',
          employeeId: 'EMP-SBX-1',
        },
        '65f000000000000000000002'
      );
      expect(blockedTech.activationUrl).toMatch(/\/activate-account\//);
      expect(mockResendSend).toHaveBeenCalledTimes(1);
      expect(consoleWarnSpy.mock.calls.flat().join('\n')).toContain('EMAIL_SANDBOX_RECIPIENT_RESTRICTED');
      expect(consoleWarnSpy.mock.calls.flat().join('\n')).not.toContain(blockedTech.activationUrl);

      // Approved activation succeeds via onboarding@resend.dev only for approved recipient
      mockResendSend.mockResolvedValueOnce({ data: { id: 're_tech_ok_1' }, error: null });
      const okTech = await technicianService.createTechnician(
        {
          firstName: 'Approved',
          lastName: 'Tech',
          email: 'approved.tech@staging-tms.org',
          employeeId: 'EMP-SBX-2',
        },
        '65f000000000000000000002'
      );
      expect(okTech.activationUrl).toMatch(/\/activate-account\//);
      expect(mockResendSend).toHaveBeenCalledTimes(2);
      expect(mockResendSend.mock.calls[1][0].to).toEqual(['approved.tech@staging-tms.org']);

      // 3) Reminder service & all provider drivers (Resend, SMTP, Simulated) cannot bypass recipient policy
      process.env.RESEND_TEST_RECIPIENT_EMAIL = 'admin.team@gmail.com';
      const reminderTemplate = {
        templateId: 'SANDBOX_TEST_TPL',
        version: 1,
        subject: 'Reminder {{name}}',
        htmlBody: '<p>Hi {{name}}</p>',
        textBody: 'Hi {{name}}',
      };
      for (const providerName of ['resend', 'smtp', 'simulated']) {
        const blockedRem = await reminderEmailService.sendReminderEmail({
          template: reminderTemplate,
          payload: { name: 'Tenant' },
          recipientEmail: 'blocked.reminder@staging-tms.org',
          providerName,
        });
        expect(blockedRem.success).toBe(false);
        expect(blockedRem.error.code).toBe('EMAIL_SANDBOX_RECIPIENT_RESTRICTED');
      }
      const directSmtpBlocked = await new SmtpProvider({ host: 'smtp.example.com', user: 'u' }).send({
        to: 'blocked.smtp@staging-tms.org',
        subject: 'Direct',
        text: 'Body',
      });
      expect(directSmtpBlocked.success).toBe(false);
      expect(directSmtpBlocked.error.code).toBe('EMAIL_SANDBOX_RECIPIENT_RESTRICTED');

      const directSimBlocked = await new SimulatedEmailProvider({ delayMs: 0 }).send({
        to: 'blocked.sim@staging-tms.org',
        subject: 'Direct',
        text: 'Body',
      });
      expect(directSimBlocked.success).toBe(false);
      expect(directSimBlocked.error.code).toBe('EMAIL_SANDBOX_RECIPIENT_RESTRICTED');

      // Approved reminder still delivers cleanly via Resend
      mockResendSend.mockResolvedValueOnce({ data: { id: 're_rem_ok_1' }, error: null });
      const okRem = await reminderEmailService.sendReminderEmail({
        template: reminderTemplate,
        payload: { name: 'Admin' },
        recipientEmail: 'Admin <ADMIN.TEAM@GMAIL.COM>',
        providerName: 'resend',
      });
      expect(okRem.success).toBe(true);
      expect(mockResendSend).toHaveBeenCalledTimes(3);
      expect(mockResendSend.mock.calls[2][0].to).toEqual(['admin.team@gmail.com']);

      // 4) Payment/transactional service helper blocks unapproved recipient without calling Resend
      const receiptBlocked = await sendPaymentReceiptEmail(
        { firstName: 'T', email: 'blocked.billing@staging-tms.org' },
        { _id: 'pay1', type: 'monthly_rent', amount: 1000 },
        { name: 'Apt 1' },
        { fileId: 'file1' }
      );
      expect(receiptBlocked).toBeNull();
      expect(mockResendSend).toHaveBeenCalledTimes(3);
    });

    it('fails safely when RESEND_ALLOW_SANDBOX_SENDER=true in staging but RESEND_TEST_RECIPIENT_EMAIL is missing or invalid', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_test_key_staging';
      process.env.EMAIL_FROM = 'onboarding@resend.dev';
      process.env.RESEND_ALLOW_SANDBOX_SENDER = 'true';

      for (const badRecipient of [undefined, '', 'not-an-email']) {
        if (badRecipient === undefined) {
          delete process.env.RESEND_TEST_RECIPIENT_EMAIL;
        } else {
          process.env.RESEND_TEST_RECIPIENT_EMAIL = badRecipient;
        }

        const deliveryState = isEmailDeliveryConfigured();
        expect(deliveryState.ready).toBe(false);
        expect(deliveryState.code).toBe('EMAIL_SANDBOX_RECIPIENT_MISSING');

        const senderCheck = validateEmailSenderConfig();
        expect(senderCheck.valid).toBe(false);
        expect(senderCheck.code).toBe('EMAIL_SANDBOX_RECIPIENT_MISSING');

        await expect(
          sendEmailMessage({ to: 'admin.team@gmail.com', subject: 'Test', text: 'Body' })
        ).rejects.toMatchObject({ code: 'EMAIL_SANDBOX_RECIPIENT_MISSING' });

        const provider = new ResendProvider();
        const providerRes = await provider.send({
          to: 'admin.team@gmail.com',
          subject: 'Reminder',
          text: 'Body',
        });
        expect(providerRes.success).toBe(false);
        expect(providerRes.error.code).toBe('EMAIL_SANDBOX_RECIPIENT_MISSING');
      }

      const forgotMissingRecipient = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.65' },
        body: JSON.stringify({ email: 'admin.team@gmail.com' }),
      });
      expect(forgotMissingRecipient.status).toBe(503);
      expect((await forgotMissingRecipient.json()).code).toBe('EMAIL_SERVICE_UNAVAILABLE');
      expect(inMemoryUsers.find((u) => u.email === 'admin.team@gmail.com').passwordResetToken).toBeUndefined();
      expect(mockResendSend).not.toHaveBeenCalled();
    });

    it('keeps verified custom-domain sending unchanged in staging and production when sandbox flag is off', async () => {
      process.env.RESEND_API_KEY = 're_verified_domain_key';
      process.env.EMAIL_FROM = 'TMS Auth <noreply@mail.staging-tms.org>';
      delete process.env.RESEND_ALLOW_SANDBOX_SENDER;
      delete process.env.RESEND_TEST_RECIPIENT_EMAIL;

      for (const envPair of [
        { NODE_ENV: 'production', APP_ENV: 'staging' },
        { NODE_ENV: 'production', APP_ENV: 'production' },
      ]) {
        process.env.NODE_ENV = envPair.NODE_ENV;
        process.env.APP_ENV = envPair.APP_ENV;
        mockResendSend.mockResolvedValueOnce({ data: { id: `re_verified_${envPair.APP_ENV}` }, error: null });

        const result = await sendEmailMessage({
          to: 'any.recipient@external-domain.org',
          subject: 'Verified Domain Email',
          text: 'Hello',
        });
        expect(result.id).toBe(`re_verified_${envPair.APP_ENV}`);
      }
      expect(mockResendSend).toHaveBeenCalledTimes(2);
    });
  });

  describe('Phase 8 — Email Service Links, Attachment Safety & URL Validation', () => {
    const validApiBase = 'https://api-staging.tms.example';
    const validFrontendBase = 'https://app-staging.tms.example';
    let savedEnv;
    let tempDir;

    beforeEach(() => {
      savedEnv = { ...process.env };
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tms-phase8-email-'));
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RESEND_API_KEY = 're_phase8_test_key';
      process.env.EMAIL_FROM = 'TMS Billing <noreply@mail.staging-tms.org>';
      process.env.BASE_URL = validApiBase;
      process.env.FRONTEND_BASE_URL = validFrontendBase;
      delete process.env.RESEND_ALLOW_SANDBOX_SENDER;
      delete process.env.RESEND_TEST_RECIPIENT_EMAIL;
      delete process.env.APP_URL;
      delete process.env.PUBLIC_API_URL;
      delete process.env.API_BASE_URL;
      delete process.env.RENDER_EXTERNAL_URL;
      delete process.env.CLIENT_URL;
      mockResendSend.mockClear();
      resetResendClient();
    });

    afterEach(() => {
      process.env = savedEnv;
      resetResendClient();
      if (tempDir && fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('builds canonical absolute receipt link with valid ObjectId, omits API download attachments, and keeps local filePath attachment', async () => {
      const validFileId = new mongoose.Types.ObjectId('672f00000000000000008001');
      mockResendSend.mockResolvedValueOnce({ data: { id: 're_p8_1' }, error: null });

      const r1 = await sendPaymentReceiptEmail(
        { firstName: 'Alice <script>', email: 'alice@example.test' },
        { _id: 'pay_1', type: 'monthly_rent', amount: 15000, paymentDate: '2026-12-01' },
        { name: 'Sunrise "A" Apt' },
        { fileId: validFileId }
      );
      expect(r1?.id).toBe('re_p8_1');
      const mail1 = mockResendSend.mock.calls[0][0];
      expect(mail1.html).toContain(`href="${validApiBase}/api/files/download/${validFileId}"`);
      expect(mail1.html).not.toContain('href="null"');
      expect(mail1.html).not.toContain('or see attached');
      expect(mail1.html).toContain('Alice &lt;script&gt;');
      expect(mail1.attachments).toBeUndefined();

      // Local filePath attachment still works end-to-end through emailProvider fs.readFile
      const tmpPdf = path.join(tempDir, 'receipt.pdf');
      fs.writeFileSync(tmpPdf, Buffer.from('%PDF-1.4'));
      mockResendSend.mockResolvedValueOnce({ data: { id: 're_p8_2' }, error: null });
      const r2 = await sendPaymentReceiptEmail(
        { firstName: 'Alice', email: 'alice@example.test' },
        { _id: 'pay_2', type: 'monthly_rent', amount: 15000 },
        { name: 'Sunrise Apt' },
        { fileId: validFileId.toString(), filePath: tmpPdf }
      );
      expect(r2?.id).toBe('re_p8_2');
      const mail2 = mockResendSend.mock.calls[1][0];
      expect(mail2.html).toContain('or see attached');
      expect(mail2.attachments).toHaveLength(1);
      expect(mail2.attachments[0].filename).toBe('invoice_pay_2.pdf');
      expect(Buffer.isBuffer(mail2.attachments[0].content)).toBe(true);
    });

    it('renders safe fallback text (never href="null", raw bucket URLs, or crashes) for missing/invalid fileId and uploadResult', async () => {
      const badInputs = [
        null,
        undefined,
        {},
        { fileId: null },
        { fileId: 'null' },
        { fileId: 'undefined' },
        { fileId: '123456789012' },
        { fileId: 'https://tms-bucket.r2.cloudflarestorage.com/secret.pdf' },
        { fileId: 'file1' },
      ];

      for (let i = 0; i < badInputs.length; i += 1) {
        mockResendSend.mockResolvedValueOnce({ data: { id: `re_p8_bad_${i}` }, error: null });
        const res = await sendPaymentReceiptEmail(
          { firstName: 'Bob', email: 'bob@example.test' },
          { _id: 'pay_bad', type: 'monthly_rent', amount: 5000 },
          { name: 'Oak Apt' },
          badInputs[i]
        );
        expect(res?.id).toBe(`re_p8_bad_${i}`);
        const mail = mockResendSend.mock.calls[i][0];
        expect(mail.html).not.toContain('<a href=');
        expect(mail.html).not.toContain('href="null"');
        expect(mail.html).not.toContain('href="undefined"');
        expect(mail.html).not.toContain('cloudflarestorage.com');
        expect(mail.html).toContain('Receipt document is currently unavailable');
        expect(mail.attachments).toBeUndefined();
      }
    });

    it('uses FRONTEND_BASE_URL (not nonexistent config.FRONTEND_URL), escapes HTML, and omits unsafe non-http(s) action links', async () => {
      mockResendSend
        .mockResolvedValueOnce({ data: { id: 're_p8_f1' }, error: null })
        .mockResolvedValueOnce({ data: { id: 're_p8_f2' }, error: null })
        .mockResolvedValueOnce({ data: { id: 're_p8_f3' }, error: null })
        .mockResolvedValueOnce({ data: { id: 're_p8_f4' }, error: null });

      await sendPaymentFailedEmail({ firstName: '<b>Dan</b>', email: 'dan@example.test' }, 12000, 'Declined <err>');
      expect(mockResendSend.mock.calls[0][0].html).toContain(`href="${validFrontendBase}/dashboard"`);
      expect(mockResendSend.mock.calls[0][0].html).not.toContain('localhost:3000');
      expect(mockResendSend.mock.calls[0][0].html).toContain('Declined &lt;err&gt;');
      expect(mockResendSend.mock.calls[0][0].html).toContain('&lt;b&gt;Dan&lt;/b&gt;');

      await sendLateFeeAppliedEmail(
        { firstName: 'Dan', email: 'dan@example.test' },
        { amount: 12000, dueDate: '2026-12-01' },
        { name: 'Oak & Pine' },
        600
      );
      expect(mockResendSend.mock.calls[1][0].html).toContain(`href="${validFrontendBase}/payments"`);
      expect(mockResendSend.mock.calls[1][0].html).toContain('Oak &amp; Pine');

      await sendRentReminderEmail(
        { firstName: 'Dan', email: 'dan@example.test' },
        { amount: 12000, dueDate: '2026-12-01' },
        { name: 'Oak Apt' }
      );
      expect(mockResendSend.mock.calls[2][0].html).toContain(`href="${validFrontendBase}/payments"`);

      process.env.FRONTEND_BASE_URL = 'javascript:alert(1)';
      await sendPaymentFailedEmail({ firstName: 'Dan', email: 'dan@example.test' }, 12000, 'Declined');
      expect(mockResendSend.mock.calls[3][0].html).not.toContain('javascript:');
      expect(mockResendSend.mock.calls[3][0].html).not.toContain('<a href=');
    });
  });
});
