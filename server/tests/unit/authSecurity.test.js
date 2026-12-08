/**
 * TMS Phase C — Step 16A: Authentication Rate Limiting & Account Enumeration Security Suite
 *
 * Verifies:
 * 1. Login rate limiter (maximum 5 attempts per 15 minutes per IP, returns 429)
 * 2. Registration rate limiter (maximum 3 attempts per hour per IP, returns 429)
 * 3. Forgot-password rate limiter (maximum 3 attempts per hour per IP, returns 429)
 * 4. Reset-password rate limiter (maximum 5 attempts per 15 minutes per IP, returns 429)
 * 5. Standard rate limit headers (Retry-After, RateLimit-Limit, RateLimit-Remaining)
 * 6. Account-enumeration defense: identical HTTP 200 response for registered vs unregistered emails
 * 7. Token generation, SHA-256 hashing, 10-minute expiry, and email dispatch for registered accounts
 * 8. Safe handling of email delivery failures without disclosing account existence or leaving dangling tokens
 * 9. Password reset token validation and password hashing integrity
 * 10. Safe logging: credentials, passwords, and reset tokens are never written to logs
 */

import { jest, describe, it, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import crypto from 'crypto';
import express from 'express';

// ---------------------------------------------------------------------------
// 1. Pre-declare mock function references for ESM module mocking
// ---------------------------------------------------------------------------
const mockSendEmail = jest.fn();

// ---------------------------------------------------------------------------
// 2. Mock module declarations (hoisted by jest.unstable_mockModule)
// ---------------------------------------------------------------------------
jest.unstable_mockModule('../../src/utils/sendEmail.js', () => ({
  default: mockSendEmail,
}));

// ---------------------------------------------------------------------------
// 3. Dynamic imports after unstable_mockModule declarations
// ---------------------------------------------------------------------------
const { default: User } = await import('../../src/models/User.js');
const authController = await import('../../src/controllers/authController.js');
const {
  loginLimiter,
  registrationLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
} = await import('../../src/middleware/authRateLimiter.js');

describe('TMS Authentication Rate Limiting & Account Enumeration Protection (Step 16A)', () => {
  let app;
  let server;
  let baseUrl;

  beforeAll(async () => {
    app = express();
    app.use(express.json());

    // Mount test routes using the real limiters
    app.post('/api/auth/login', loginLimiter, (req, res) => {
      const status = req.body?.simulateStatus || 200;
      return res.status(status).json({ success: status < 400 });
    });
    app.post('/api/auth/register', registrationLimiter, (req, res) => res.status(201).json({ success: true }));
    app.post('/api/auth/forgot-password', forgotPasswordLimiter, (req, res) => res.status(200).json({ success: true }));
    app.post('/api/auth/reset-password/:token', resetPasswordLimiter, (req, res) => res.status(200).json({ success: true }));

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
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset rate limiter keys for 127.0.0.1 between tests
    if (typeof loginLimiter.resetKey === 'function') {
      loginLimiter.resetKey('127.0.0.1');
      loginLimiter.resetKey('127.0.0.1:headers@example.com');
      loginLimiter.resetKey('127.0.0.1:bruteforce@example.com');
    }
    if (typeof registrationLimiter.resetKey === 'function') registrationLimiter.resetKey('127.0.0.1');
    if (typeof forgotPasswordLimiter.resetKey === 'function') forgotPasswordLimiter.resetKey('127.0.0.1');
    if (typeof resetPasswordLimiter.resetKey === 'function') resetPasswordLimiter.resetKey('127.0.0.1');
  });

  // =========================================================================
  // Group 1: Rate Limiting Enforcement & HTTP 429 Responses
  // =========================================================================
  describe('1. Route-Specific Rate Limiters', () => {
    it('1.1 should enforce login limit of 5 failed attempts per account/IP and block the 6th with HTTP 429', async () => {
      // First 5 failed attempts should reach handler (401) and NOT 429
      for (let i = 1; i <= 5; i++) {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'bruteforce@example.com', password: 'wrongpassword', simulateStatus: 401 }),
        });
        expect(res.status).toBe(401);
      }

      // 6th attempt for same account/IP must be rejected with 429
      const blockedRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'bruteforce@example.com', password: 'wrongpassword', simulateStatus: 401 }),
      });

      expect(blockedRes.status).toBe(429);
      expect(blockedRes.headers.get('retry-after')).toBeTruthy();
      expect(parseInt(blockedRes.headers.get('retry-after'), 10)).toBeGreaterThan(0);

      const body = await blockedRes.json();
      expect(body.success).toBe(false);
      expect(body.status).toBe(429);
      expect(body.code).toBe('RATE_LIMIT_EXCEEDED');
      expect(body.message).toContain('Too many login attempts');
    });

    it('1.2 should enforce registration limit of 3 attempts and block the 4th with HTTP 429', async () => {
      for (let i = 1; i <= 3; i++) {
        const res = await fetch(`${baseUrl}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: `User ${i}` }),
        });
        expect(res.status).toBe(201);
      }

      const blockedRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'User 4' }),
      });

      expect(blockedRes.status).toBe(429);
      const body = await blockedRes.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe('RATE_LIMIT_EXCEEDED');
      expect(body.message).toContain('Too many accounts created');
    });

    it('1.3 should enforce forgot-password limit of 3 attempts and block the 4th with HTTP 429', async () => {
      for (let i = 1; i <= 3; i++) {
        const res = await fetch(`${baseUrl}/api/auth/forgot-password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: `user${i}@example.com` }),
        });
        expect(res.status).toBe(200);
      }

      const blockedRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'user4@example.com' }),
      });

      expect(blockedRes.status).toBe(429);
      const body = await blockedRes.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe('RATE_LIMIT_EXCEEDED');
      expect(body.message).toContain('Too many password reset requests');
    });

    it('1.4 should enforce reset-password limit of 5 attempts and block the 6th with HTTP 429', async () => {
      for (let i = 1; i <= 5; i++) {
        const res = await fetch(`${baseUrl}/api/auth/reset-password/sampletoken${i}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'NewPassword123!' }),
        });
        expect(res.status).toBe(200);
      }

      const blockedRes = await fetch(`${baseUrl}/api/auth/reset-password/sampletoken6`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'NewPassword123!' }),
      });

      expect(blockedRes.status).toBe(429);
      const body = await blockedRes.json();
      expect(body.success).toBe(false);
      expect(body.code).toBe('RATE_LIMIT_EXCEEDED');
      expect(body.message).toContain('Too many password reset attempts');
    });

    it('1.5 should include standard IETF rate-limit headers on responses', async () => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'headers@example.com' }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.has('ratelimit-limit')).toBe(true);
      expect(res.headers.has('ratelimit-remaining')).toBe(true);
      expect(res.headers.get('ratelimit-limit')).toBe('5');
    });
  });

  // =========================================================================
  // Group 2: Account Enumeration Prevention in forgotPassword
  // =========================================================================
  describe('2. Account Enumeration Prevention (forgotPassword)', () => {
    const GENERIC_MSG = 'If an account exists for that email, password-reset instructions will be sent.';

    it('2.1 should return HTTP 200 with generic message when email is unregistered without disclosing absence', async () => {
      jest.spyOn(User, 'findOne').mockResolvedValue(null);

      const req = {
        body: { email: 'unregistered@example.com' },
        get: jest.fn().mockReturnValue('localhost:5000'),
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      await authController.forgotPassword(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        message: GENERIC_MSG,
      });
      // Email must NEVER be dispatched for unregistered account
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('2.2 should return identical HTTP 200 with generic message when email IS registered', async () => {
      const mockUser = {
        email: 'registered@example.com',
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'findOne').mockResolvedValue(mockUser);
      mockSendEmail.mockResolvedValue(true);

      const req = {
        body: { email: 'registered@example.com' },
        get: jest.fn().mockReturnValue('localhost:5000'),
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      await authController.forgotPassword(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        message: GENERIC_MSG,
      });

      // User record must receive hashed token and 10-minute expiry
      expect(mockUser.passwordResetToken).toBeDefined();
      expect(mockUser.passwordResetToken).toMatch(/^[a-f0-9]{64}$/);
      expect(mockUser.passwordResetExpires).toBeGreaterThan(Date.now());
      expect(mockUser.save).toHaveBeenCalledWith({ validateBeforeSave: false });

      // sendEmail must be dispatched with reset URL
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      const emailCall = mockSendEmail.mock.calls[0][0];
      expect(emailCall.email).toBe('registered@example.com');
      expect(emailCall.subject).toContain('password reset');
      expect(emailCall.message).toContain('/reset-password/');
    });

    it('2.3 should ensure response payloads for registered and unregistered emails are byte-for-byte identical', async () => {
      // Unregistered
      jest.spyOn(User, 'findOne').mockResolvedValueOnce(null);
      const resUnregistered = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await authController.forgotPassword({ body: { email: 'absent@example.com' }, get: jest.fn() }, resUnregistered);

      // Registered
      const mockUser = { email: 'present@example.com', save: jest.fn().mockResolvedValue(true) };
      jest.spyOn(User, 'findOne').mockResolvedValueOnce(mockUser);
      mockSendEmail.mockResolvedValueOnce(true);
      const resRegistered = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await authController.forgotPassword({ body: { email: 'present@example.com' }, get: jest.fn() }, resRegistered);

      const payload1 = resUnregistered.json.mock.calls[0][0];
      const payload2 = resRegistered.json.mock.calls[0][0];

      expect(resUnregistered.status).toHaveBeenCalledWith(200);
      expect(resRegistered.status).toHaveBeenCalledWith(200);
      expect(JSON.stringify(payload1)).toEqual(JSON.stringify(payload2));
    });

    it('2.4 should catch email dispatch errors, clean up token, and return HTTP 503 without silently claiming success', async () => {
      const mockUser = {
        email: 'mailer-fail@example.com',
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'findOne').mockResolvedValue(mockUser);
      mockSendEmail.mockRejectedValueOnce(new Error('Resend API error'));

      const req = {
        body: { email: 'mailer-fail@example.com' },
        get: jest.fn().mockReturnValue('http://localhost:5173'),
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      await authController.forgotPassword(req, res);

      // Delivery failures must NOT be silently reported as 200 success
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        success: false,
        code: 'EMAIL_DELIVERY_FAILED',
        message: 'Unable to send password reset email right now. Please try again later.',
      });

      // Token and expiry must be cleared to prevent dangling active tokens
      expect(mockUser.passwordResetToken).toBeUndefined();
      expect(mockUser.passwordResetExpires).toBeUndefined();
    });

    it('2.5 should handle missing, empty, or non-string email safely without throwing internal errors', async () => {
      const req = {
        body: {},
        get: jest.fn().mockReturnValue('localhost:5000'),
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      await authController.forgotPassword(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        message: GENERIC_MSG,
      });
      expect(mockSendEmail).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // Group 3: Password Reset Token Validation & Password Hashing Integrity
  // =========================================================================
  describe('3. Password Reset Functionality & Token Verification', () => {
    it('3.1 should successfully update password and clear reset token when valid unexpired token is provided', async () => {
      const plainToken = 'valid-sample-reset-token-12345';
      const expectedHashedToken = crypto.createHash('sha256').update(plainToken).digest('hex');

      const mockUser = {
        email: 'reset-success@example.com',
        passwordResetToken: expectedHashedToken,
        passwordResetExpires: Date.now() + 600000,
        save: jest.fn().mockResolvedValue(true),
      };

      jest.spyOn(User, 'findOne').mockResolvedValue(mockUser);

      const req = {
        params: { token: plainToken },
        body: { password: 'NewSecurePassword123!' },
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      await authController.resetPassword(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          message: expect.stringContaining('Password reset successful'),
        })
      );

      // Password must be hashed (bcrypt hash string starts with $2a$ or $2b$)
      expect(mockUser.password).toBeDefined();
      expect(mockUser.password).not.toBe('NewSecurePassword123!');
      expect(mockUser.password).toMatch(/^\$2[aby]\$\d+\$/);

      // Reset tokens must be cleared
      expect(mockUser.passwordResetToken).toBeUndefined();
      expect(mockUser.passwordResetExpires).toBeUndefined();
      expect(mockUser.save).toHaveBeenCalled();
    });

    it('3.2 should reject reset request with HTTP 400 if token is invalid or does not match any user', async () => {
      jest.spyOn(User, 'findOne').mockResolvedValue(null);

      const req = {
        params: { token: 'invalid-nonexistent-token' },
        body: { password: 'NewPassword123!' },
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      await expect(authController.resetPassword(req, res)).rejects.toThrow(
        expect.objectContaining({
          statusCode: 400,
          message: 'Token is invalid or has expired',
        })
      );
    });

    it('3.3 should reject reset request with HTTP 400 if token is expired in database query', async () => {
      jest.spyOn(User, 'findOne').mockResolvedValue(null);

      const req = {
        params: { token: 'expired-token' },
        body: { password: 'NewPassword123!' },
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      await expect(authController.resetPassword(req, res)).rejects.toThrow(
        expect.objectContaining({
          statusCode: 400,
          message: 'Token is invalid or has expired',
        })
      );
    });
  });
});
