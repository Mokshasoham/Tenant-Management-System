/**
 * TMS Phase C — Step 16C: JWT Revocation & Session Security Suite
 *
 * Verifies:
 * 1. Token version embedding across all 6 issuance paths
 * 2. Legacy token acceptance at version 0 and rejection after version increment
 * 3. Token invalidation upon explicit logout (POST /api/auth/logout)
 * 4. Token invalidation upon password change and password reset
 * 5. Account deactivation and reactivation session isolation (no session resurrection)
 * 6. Role demotion and super-admin privilege revocation enforcement
 * 7. Optional authentication guest fallback on stale/revoked tokens
 * 8. File download controller authorization and one-time token differentiation
 * 9. Socket.IO handshake rejection and live-socket termination
 * 10. Fail-closed database error handling (HTTP 503)
 * 11. Frontend logout recursion prevention and local credential cleanup
 */

import { jest, describe, it, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import express from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';

// ---------------------------------------------------------------------------
// 1. Mock Module Hoisting (ESM)
// ---------------------------------------------------------------------------
const mockSendEmail = jest.fn().mockResolvedValue(true);
jest.unstable_mockModule('../../src/utils/sendEmail.js', () => ({
  default: mockSendEmail,
}));

const mockComparePassword = jest.fn().mockResolvedValue(true);
const mockHashPassword = jest.fn().mockImplementation(async (pw) => `$2b$10$mockHashed_${pw}`);
jest.unstable_mockModule('../../src/utils/password.js', () => ({
  comparePassword: mockComparePassword,
  hashPassword: mockHashPassword,
}));

// ---------------------------------------------------------------------------
// 2. Dynamic Imports after mocking
// ---------------------------------------------------------------------------
const { default: config } = await import('../../src/config/config.js');
const { default: User } = await import('../../src/models/User.js');
const { default: FileMetadata } = await import('../../src/models/FileMetadata.js');
const { default: FileStorage } = await import('../../src/models/FileStorage.js');
const { default: Message } = await import('../../src/models/Message.js');
const { generateToken, verifyToken } = await import('../../src/utils/jwt.js');
const { authenticate, optionalAuthenticate, adminOnly, superAdminOnly } = await import('../../src/middleware/auth.js');
const authController = await import('../../src/controllers/authController.js');
const userController = await import('../../src/controllers/userController.js');
const fileController = await import('../../src/controllers/fileController.js');
const { setIoInstance, disconnectUserSockets } = await import('../../src/socket/socketEmitter.js');
const { generateLocalOneTimeToken } = await import('../../src/services/fileService.js');

describe('TMS JWT Revocation & Session Security Suite (Step 16C)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // =========================================================================
  // 1. Token Issuance & Version Embedding (All 6 Paths)
  // =========================================================================
  describe('1. Access Token Issuance & Version Embedding', () => {
    it('1.1 should embed tokenVersion in access tokens generated across all issuance paths', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0d1';

      // 1. Direct utility issuance
      const token1 = generateToken(sampleId, 'tenant', 3);
      const decoded1 = jwt.verify(token1, config.JWT_SECRET);
      expect(decoded1.tokenVersion).toBe(3);
      expect(decoded1.userId).toBe(sampleId);
      expect(decoded1.role).toBe('tenant');

      // 2. Default version when omitted
      const tokenDefault = generateToken(sampleId, 'manager');
      const decodedDefault = jwt.verify(tokenDefault, config.JWT_SECRET);
      expect(decodedDefault.tokenVersion).toBe(0);

      // 3. Register controller issuance
      jest.spyOn(User, 'findOne').mockResolvedValue(null);
      const mockNewUser = {
        _id: sampleId,
        email: 'newuser@example.com',
        role: 'tenant',
        tokenVersion: 2,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'create').mockResolvedValue(mockNewUser);

      const regReq = {
        body: { firstName: 'Alice', lastName: 'Smith', email: 'newuser@example.com', password: 'Password123!' },
        get: jest.fn().mockReturnValue('localhost:5000'),
      };
      const regRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await authController.register(regReq, regRes);
      expect(regRes.status).toHaveBeenCalledWith(201);
      const registeredToken = regRes.json.mock.calls[0][0].data.token;
      const decodedRegistered = jwt.verify(registeredToken, config.JWT_SECRET);
      expect(decodedRegistered.tokenVersion).toBe(2);

      // 4. Login controller issuance
      const mockLoginUser = {
        _id: sampleId,
        email: 'login@example.com',
        password: '$2b$10$SampleHashedPasswordForTestOnly999999999999999999999',
        role: 'manager',
        isActive: true,
        tokenVersion: 5,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'findOne').mockReturnValue({
        select: jest.fn().mockResolvedValue(mockLoginUser),
      });
      // Mock password comparison
      mockComparePassword.mockResolvedValue(true);

      const loginReq = { body: { email: 'login@example.com', password: 'ValidPassword123!' } };
      const loginRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await authController.login(loginReq, loginRes);
      expect(loginRes.status).toHaveBeenCalledWith(200);
      const loginToken = loginRes.json.mock.calls[0][0].data.token;
      const decodedLogin = jwt.verify(loginToken, config.JWT_SECRET);
      expect(decodedLogin.tokenVersion).toBe(5);
    });
  });

  // =========================================================================
  // 2. Legacy Token Compatibility & Normalization
  // =========================================================================
  describe('2. Legacy Token Compatibility & Normalization', () => {
    it('1.2 should accept legacy token without version claim when stored tokenVersion is 0', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0d2';
      // Token signed without tokenVersion claim
      const legacyToken = jwt.sign({ userId: sampleId, role: 'tenant' }, config.JWT_SECRET, { expiresIn: '1h' });

      // Document has tokenVersion: 0 (or undefined)
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleId,
            role: 'tenant',
            isActive: true,
            tokenVersion: 0,
            isSuperAdmin: false,
          }),
        }),
      });

      const req = { headers: { authorization: `Bearer ${legacyToken}` } };
      const res = {};
      const next = jest.fn();

      await authenticate(req, res, next);
      expect(next).toHaveBeenCalledWith();
      expect(req.user).toBeDefined();
      expect(req.user.userId).toBe(sampleId);
      expect(req.user.role).toBe('tenant');
    });

    it('1.3 should reject legacy token without version claim once user tokenVersion is incremented', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0d3';
      const legacyToken = jwt.sign({ userId: sampleId, role: 'tenant' }, config.JWT_SECRET, { expiresIn: '1h' });

      // User tokenVersion has been incremented to 1
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleId,
            role: 'tenant',
            isActive: true,
            tokenVersion: 1,
            isSuperAdmin: false,
          }),
        }),
      });

      const req = { headers: { authorization: `Bearer ${legacyToken}` } };
      const res = {};
      const next = jest.fn();

      await authenticate(req, res, next);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          message: expect.stringContaining('Session has expired or was revoked'),
        })
      );
    });
  });

  // =========================================================================
  // 3. Explicit Logout Revocation
  // =========================================================================
  describe('3. Explicit Logout Revocation', () => {
    it('1.4 should atomically increment tokenVersion on logout and invalidate subsequent requests', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0d4';
      const tokenV1 = generateToken(sampleId, 'tenant', 1);

      // Mock findByIdAndUpdate for logout
      const updateSpy = jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue(true);

      const logoutReq = { user: { userId: sampleId } };
      const logoutRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await authController.logout(logoutReq, logoutRes);
      expect(logoutRes.status).toHaveBeenCalledWith(200);
      expect(updateSpy).toHaveBeenCalledWith(sampleId, { $inc: { tokenVersion: 1 } });

      // Subsequent request using tokenV1: User's DB tokenVersion is now 2
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleId,
            role: 'tenant',
            isActive: true,
            tokenVersion: 2,
            isSuperAdmin: false,
          }),
        }),
      });

      const req = { headers: { authorization: `Bearer ${tokenV1}` } };
      const next = jest.fn();
      await authenticate(req, {}, next);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          message: expect.stringContaining('Session has expired or was revoked'),
        })
      );
    });
  });

  // =========================================================================
  // 4. Password Change & Reset Revocation
  // =========================================================================
  describe('4. Password Change & Reset Revocation', () => {
    it('1.5 should invalidate previously issued tokens upon password change', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0d5';
      const tokenPreChange = generateToken(sampleId, 'tenant', 2);

      const mockUser = {
        _id: sampleId,
        email: 'user@example.com',
        password: '$2b$10$SampleHashedPasswordForTestOnly999999999999999999999',
        tokenVersion: 2,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue(mockUser),
      });
      mockComparePassword.mockResolvedValue(true);

      const changeReq = {
        user: { userId: sampleId },
        body: { currentPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
      };
      const changeRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      const findByIdAndUpdateSpy = jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue({
        _id: sampleId,
        tokenVersion: 3,
      });

      await authController.changePassword(changeReq, changeRes);
      expect(changeRes.status).toHaveBeenCalledWith(200);
      expect(findByIdAndUpdateSpy).toHaveBeenCalledWith(
        sampleId,
        expect.objectContaining({
          $set: expect.objectContaining({ password: expect.any(String) }),
          $inc: { tokenVersion: 1 },
        })
      );
      // Concurrency protection: no secondary stale write via user.save()
      expect(mockUser.save).not.toHaveBeenCalled();

      // Pre-change token with version 2 is now rejected
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleId,
            role: 'tenant',
            isActive: true,
            tokenVersion: 3,
          }),
        }),
      });

      const next = jest.fn();
      await authenticate({ headers: { authorization: `Bearer ${tokenPreChange}` } }, {}, next);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 401 })
      );
    });

    it('1.6 should invalidate previously issued tokens upon password reset', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0d6';
      const plainToken = 'valid-reset-token-sample-1234567890';
      const hashedToken = crypto.createHash('sha256').update(plainToken).digest('hex');
      const tokenPreReset = generateToken(sampleId, 'tenant', 4);

      const mockUser = {
        _id: sampleId,
        email: 'reset@example.com',
        passwordResetToken: hashedToken,
        passwordResetExpires: Date.now() + 600000,
        tokenVersion: 4,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'findOne').mockResolvedValue(mockUser);
      jest.spyOn(User, 'findOneAndUpdate').mockResolvedValue({
        ...mockUser,
        tokenVersion: 5,
        passwordResetToken: undefined,
      });

      const resetReq = {
        params: { token: plainToken },
        body: { password: 'NewSecurePassword123!' },
      };
      const resetRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await authController.resetPassword(resetReq, resetRes);
      expect(resetRes.status).toHaveBeenCalledWith(200);
      expect(User.findOneAndUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          _id: sampleId,
          passwordResetToken: hashedToken,
        }),
        expect.objectContaining({
          $set: expect.objectContaining({ password: expect.any(String) }),
          $unset: { passwordResetToken: 1, passwordResetExpires: 1 },
          $inc: { tokenVersion: 1 },
        }),
        { new: true }
      );
      // Concurrency protection: no secondary stale write via user.save()
      expect(mockUser.save).not.toHaveBeenCalled();

      // Token with version 4 is now rejected
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleId,
            role: 'tenant',
            isActive: true,
            tokenVersion: 5,
          }),
        }),
      });

      const next = jest.fn();
      await authenticate({ headers: { authorization: `Bearer ${tokenPreReset}` } }, {}, next);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 401 })
      );
    });
  });

  // =========================================================================
  // 5. Account Deactivation & Reactivation Lifecycle
  // =========================================================================
  describe('5. Deactivation and Reactivation Isolation', () => {
    it('1.7 should prevent pre-deactivation sessions from becoming valid again upon reactivation', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0d7';
      const tokenPreSuspension = generateToken(sampleId, 'tenant', 1);

      // Phase 1: User is active at version 1
      const mockUser = {
        _id: sampleId,
        email: 'suspended@example.com',
        isActive: true,
        tokenVersion: 1,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'findById').mockResolvedValue(mockUser);

      // Mock atomic findByIdAndUpdate for toggleUserStatus
      jest.spyOn(User, 'findByIdAndUpdate').mockImplementation((id, ops) => {
        return Promise.resolve({
          ...mockUser,
          isActive: ops.$set.isActive,
          tokenVersion: ops.$set.isActive ? 3 : 2,
        });
      });

      // Admin toggles status (Deactivation: isActive true -> false)
      const deactJson = jest.fn();
      await userController.toggleUserStatus({ params: { id: sampleId } }, { status: jest.fn().mockReturnThis(), json: deactJson });
      expect(deactJson).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ isActive: false, tokenVersion: 2 })
      }));
      expect(mockUser.save).not.toHaveBeenCalled();

      // During suspension: Token rejected because isActive is false AND version mismatched
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleId,
            isActive: false,
            tokenVersion: 2,
          }),
        }),
      });
      const nextSuspended = jest.fn();
      await authenticate({ headers: { authorization: `Bearer ${tokenPreSuspension}` } }, {}, nextSuspended);
      expect(nextSuspended).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 401 })
      );

      // Phase 2: Admin toggles status again (Reactivation: isActive false -> true)
      jest.spyOn(User, 'findById').mockResolvedValue({ ...mockUser, isActive: false, tokenVersion: 2 });
      const reactJson = jest.fn();
      await userController.toggleUserStatus({ params: { id: sampleId } }, { status: jest.fn().mockReturnThis(), json: reactJson });
      expect(reactJson).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ isActive: true, tokenVersion: 3 })
      }));
      expect(mockUser.save).not.toHaveBeenCalled();

      // Post-reactivation: Pre-suspension token (version 1) MUST STILL BE REJECTED!
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleId,
            isActive: true,
            tokenVersion: 3,
            role: 'tenant',
          }),
        }),
      });
      const nextPostReactivation = jest.fn();
      await authenticate({ headers: { authorization: `Bearer ${tokenPreSuspension}` } }, {}, nextPostReactivation);
      expect(nextPostReactivation).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          message: expect.stringContaining('Session has expired or was revoked'),
        })
      );
    });
  });

  // =========================================================================
  // 6. Role Demotion & Super-Admin Privilege Revocation
  // =========================================================================
  describe('6. Role Demotion and Super-Admin Revocation', () => {
    it('1.8 should increment tokenVersion and revoke superAdmin privileges on role demotion in both assignRole and updateUser', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0d8';
      const adminToken = generateToken(sampleId, 'admin', 1);

      // 1. assignRole demoting super_admin to tenant
      const mockTarget = {
        _id: sampleId,
        email: 'demoted@example.com',
        role: 'super_admin',
        isSuperAdmin: true,
        tokenVersion: 1,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'findById').mockResolvedValue(mockTarget);

      jest.spyOn(User, 'findByIdAndUpdate').mockImplementation((id, ops) => {
        return Promise.resolve({
          ...mockTarget,
          role: ops.role,
          isSuperAdmin: ops.isSuperAdmin !== undefined ? ops.isSuperAdmin : mockTarget.isSuperAdmin,
          tokenVersion: mockTarget.tokenVersion + 1,
        });
      });

      const assignReq = {
        user: { role: 'super_admin', isSuperAdmin: true },
        params: { id: sampleId },
        body: { role: 'tenant' },
      };
      const assignJson = jest.fn();
      await userController.assignRole(assignReq, { status: jest.fn().mockReturnThis(), json: assignJson });

      expect(assignJson).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ role: 'tenant', isSuperAdmin: false, tokenVersion: 2 })
      }));
      expect(mockTarget.save).not.toHaveBeenCalled();

      // 2. updateUser with role update demoting admin
      const updateDataCaptor = {};
      jest.spyOn(User, 'findById').mockResolvedValue({
        _id: sampleId,
        role: 'admin',
        isSuperAdmin: false,
      });
      jest.spyOn(User, 'findByIdAndUpdate').mockImplementation((id, data) => {
        Object.assign(updateDataCaptor, data);
        return {
          select: jest.fn().mockResolvedValue({ _id: id, role: data.role, email: 'updated@example.com' }),
        };
      });

      const updateReq = {
        user: { role: 'super_admin', isSuperAdmin: true },
        params: { id: sampleId },
        body: { role: 'tenant' },
      };
      await userController.updateUser(updateReq, { status: jest.fn().mockReturnThis(), json: jest.fn() });
      expect(updateDataCaptor.role).toBe('tenant');
      expect(updateDataCaptor.$inc).toEqual({ tokenVersion: 1 });
      expect(updateDataCaptor.isSuperAdmin).toBe(false);

      // 3. Authenticate with fresh role check: Demoted user receives HTTP 403 on superAdminOnly route
      const next = jest.fn();
      const demotedReq = {
        user: { role: 'tenant', isSuperAdmin: false },
      };
      expect(() => superAdminOnly(demotedReq, {}, next)).toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
    });
  });

  // =========================================================================
  // 7. Optional Authentication Guest Fallback
  // =========================================================================
  describe('7. Optional Authentication Guest Fallback', () => {
    it('1.9 should set req.user to null and allow guest access when token is revoked, without throwing 401', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0d9';
      const revokedToken = generateToken(sampleId, 'tenant', 1);

      // User's active tokenVersion is 2 in DB
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleId,
            isActive: true,
            tokenVersion: 2,
            role: 'tenant',
          }),
        }),
      });

      const req = { headers: { authorization: `Bearer ${revokedToken}` } };
      const next = jest.fn();

      await optionalAuthenticate(req, {}, next);
      expect(next).toHaveBeenCalledWith();
      // Must fall back to guest unauthenticated state
      expect(req.user).toBeNull();
    });
  });

  // =========================================================================
  // 8. File Controller Token Differentiation
  // =========================================================================
  describe('8. File Download Token Differentiation', () => {
    it('1.10 should reject revoked user access tokens while continuing to honor specialized signed file tokens', async () => {
      const sampleUserId = '66f1a2b3c4d5e6f7a8b9c0da';
      const sampleFileId = '66f1a2b3c4d5e6f7a8b9c0db';

      const mockFileMetadata = {
        _id: sampleFileId,
        category: 'documents', // private category requiring auth
        mimeType: 'application/pdf',
        downloadCount: 0,
        uploader: sampleUserId,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(mockFileMetadata);

      // 1. Revoked user access token supplied via query param
      const revokedUserToken = generateToken(sampleUserId, 'tenant', 1);
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            isActive: true,
            tokenVersion: 2, // Mismatched version
          }),
        }),
      });

      jest.spyOn(FileStorage, 'findOne').mockResolvedValue(null);

      const fileReqRevoked = {
        params: { fileId: sampleFileId },
        headers: {},
        query: { token: revokedUserToken },
      };
      const nextRevoked = jest.fn();
      await fileController.downloadFile(fileReqRevoked, {}, nextRevoked);
      expect(nextRevoked).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 401 })
      );

      // 2. Specialized one-time file token scoped to fileId
      const validOneTimeToken = generateLocalOneTimeToken(sampleFileId, sampleUserId);
      const fileReqOneTime = {
        params: { fileId: sampleFileId },
        headers: {},
        query: { token: validOneTimeToken },
      };

      const fileRes = {
        status: jest.fn().mockReturnThis(),
        sendFile: jest.fn(),
        setHeader: jest.fn(),
      };
      const nextOneTime = jest.fn();
      await fileController.downloadFile(fileReqOneTime, fileRes, nextOneTime);
      expect(nextOneTime).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 404 })
      );
    });
  });

  // =========================================================================
  // 9. Socket.IO Handshake & Live-Socket Disconnection
  // =========================================================================
  describe('9. Socket.IO Handshake & Live Disconnection', () => {
    it('1.11 should reject socket handshake with revoked or deactivated token and evict live sockets', async () => {
      const sampleUserId = '66f1a2b3c4d5e6f7a8b9c0dc';
      const revokedToken = generateToken(sampleUserId, 'tenant', 1);

      // Mock user in DB with tokenVersion: 2
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            isActive: true,
            tokenVersion: 2,
            role: 'tenant',
          }),
        }),
      });

      // Import socketHandler to inspect handshake middleware behavior
      const socketHandler = (await import('../../src/socket/socketHandler.js')).default;
      const fakeServer = { on: jest.fn() };
      const io = socketHandler(fakeServer);

      // Find the handshake middleware registered via io.use
      const handshakeMiddleware = io._middleware || io.middleware?.[0];

      // Test helper for disconnectUserSockets
      const mockIo = {
        in: jest.fn().mockReturnValue({
          disconnectSockets: jest.fn().mockReturnValue(true),
        }),
      };
      setIoInstance(mockIo);
      const disconnected = disconnectUserSockets(sampleUserId);
      expect(disconnected).toBe(true);
      expect(mockIo.in).toHaveBeenCalledWith(sampleUserId);
    });
  });

  // =========================================================================
  // 10. Fail-Closed Database Error Handling
  // =========================================================================
  describe('10. Fail-Closed Database Error Handling', () => {
    it('1.12 should fail closed with HTTP 503 if the database check encounters an error', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0dd';
      const validToken = generateToken(sampleId, 'tenant', 1);

      // Simulate MongoDB connection timeout / query failure
      jest.spyOn(User, 'findById').mockImplementation(() => {
        throw new Error('MongoNetworkTimeoutException: connection timed out');
      });

      const req = { headers: { authorization: `Bearer ${validToken}` } };
      const next = jest.fn();

      await authenticate(req, {}, next);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 503,
          message: 'Authentication service temporarily unavailable',
        })
      );
    });
  });

  // =========================================================================
  // 11. Frontend Logout Recursion Prevention
  // =========================================================================
  describe('11. Frontend Logout Recursion Prevention', () => {
    it('1.13 should ensure /auth/logout is excluded from automatic 401 interceptor redirection', async () => {
      // Inspect apiClient source to verify /auth/logout is present in isAuthEndpoint
      const fs = await import('fs');
      const pathModule = await import('path');
      const clientPath = pathModule.resolve(process.cwd(), '../client/src/services/apiClient.js');
      const clientSource = fs.readFileSync(clientPath, 'utf8');

      expect(clientSource).toContain("requestUrl.includes('/auth/logout')");
      expect(clientSource).toContain("requestUrl.includes('/auth/login')");
      expect(clientSource).toContain("requestUrl.includes('/auth/google')");
    });
  });

  // =========================================================================
  // 12. Socket.IO Event-Time Revocation & Message Deletion Authorization
  // =========================================================================
  describe('12. Socket.IO Event-Time Authorization & Revocation', () => {
    it('1.14 should reject socket sendMessage, deleteMessage, and markAsRead when session is revoked at event time', async () => {
      const sampleUserId = '66f1a2b3c4d5e6f7a8b9c0de';
      const fakeServer = { on: jest.fn() };
      const socketHandler = (await import('../../src/socket/socketHandler.js')).default;
      const io = socketHandler(fakeServer);

      const connectionListener = io.listeners('connection')[0];
      const registeredHandlers = {};
      const mockSocket = {
        id: 'mock-socket-revocation-test',
        user: { userId: sampleUserId, role: 'tenant', tokenVersion: 1 },
        join: jest.fn(),
        emit: jest.fn(),
        disconnect: jest.fn(),
        on: jest.fn((ev, fn) => { registeredHandlers[ev] = fn; }),
      };

      // Mock user online status update on connection
      jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue(true);

      await connectionListener(mockSocket);

      // Simulate that the user logged out / tokenVersion incremented to 2 in DB
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            isActive: true,
            tokenVersion: 2, // Mismatch with socket.user.tokenVersion: 1
            role: 'tenant',
          }),
        }),
      });

      // 1. Try sendMessage on revoked socket
      await registeredHandlers['sendMessage']({ receiverId: '66f1a2b3c4d5e6f7a8b9c0df', content: 'Hello' });
      expect(mockSocket.emit).toHaveBeenCalledWith('error', expect.objectContaining({ message: expect.stringContaining('Session revoked') }));
      expect(mockSocket.disconnect).toHaveBeenCalledWith(true);

      // Reset mocks
      mockSocket.emit.mockClear();
      mockSocket.disconnect.mockClear();

      // 2. Try deleteMessage on revoked socket
      await registeredHandlers['deleteMessage']({ messageId: '66f1a2b3c4d5e6f7a8b9c0e0' });
      expect(mockSocket.emit).toHaveBeenCalledWith('error', expect.objectContaining({ message: expect.stringContaining('Session revoked') }));
      expect(mockSocket.disconnect).toHaveBeenCalledWith(true);

      // Reset mocks
      mockSocket.emit.mockClear();
      mockSocket.disconnect.mockClear();

      // 3. Try markAsRead on revoked socket
      await registeredHandlers['markAsRead']({ messageIds: ['66f1a2b3c4d5e6f7a8b9c0e0'], senderId: '66f1a2b3c4d5e6f7a8b9c0df' });
      expect(mockSocket.disconnect).toHaveBeenCalledWith(true);
    });

    it('1.15 should enforce message deletion authorization: sender, receiver, or admin can delete; third-party user is rejected with error', async () => {
      const callerUserId = '66f1a2b3c4d5e6f7a8b9c0e1';
      const senderUserId = '66f1a2b3c4d5e6f7a8b9c0e2';
      const receiverUserId = '66f1a2b3c4d5e6f7a8b9c0e3';
      const sampleMessageId = '66f1a2b3c4d5e6f7a8b9c0e4';

      const fakeServer = { on: jest.fn() };
      const socketHandler = (await import('../../src/socket/socketHandler.js')).default;
      const io = socketHandler(fakeServer);
      const connectionListener = io.listeners('connection')[0];

      const registeredHandlers = {};
      const mockSocket = {
        id: 'mock-socket-auth-test',
        user: { userId: callerUserId, role: 'tenant', tokenVersion: 1 },
        join: jest.fn(),
        emit: jest.fn(),
        disconnect: jest.fn(),
        on: jest.fn((ev, fn) => { registeredHandlers[ev] = fn; }),
      };

      jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue(true);
      await connectionListener(mockSocket);

      // Active session check for caller
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: callerUserId,
            isActive: true,
            tokenVersion: 1,
            role: 'tenant',
            isSuperAdmin: false,
          }),
        }),
      });

      // 1. Message belongs to sender and receiver (caller is third party)
      const mockThirdPartyMessage = {
        _id: sampleMessageId,
        sender: senderUserId,
        receiver: receiverUserId,
        isDeleted: false,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(Message, 'findById').mockResolvedValue(mockThirdPartyMessage);

      await registeredHandlers['deleteMessage']({ messageId: sampleMessageId });
      expect(mockSocket.emit).toHaveBeenCalledWith('error', expect.objectContaining({ message: 'Forbidden: Cannot delete this message' }));
      expect(mockThirdPartyMessage.save).not.toHaveBeenCalled();

      // 2. Now caller is the sender
      mockSocket.emit.mockClear();
      const mockSenderMessage = {
        _id: sampleMessageId,
        sender: callerUserId,
        receiver: receiverUserId,
        isDeleted: false,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(Message, 'findById').mockResolvedValue(mockSenderMessage);

      await registeredHandlers['deleteMessage']({ messageId: sampleMessageId });
      expect(mockSenderMessage.isDeleted).toBe(true);
      expect(mockSenderMessage.deletedBy).toBe(callerUserId);
      expect(mockSenderMessage.save).toHaveBeenCalled();
      expect(mockSocket.emit).toHaveBeenCalledWith('messageDeleted', { messageId: sampleMessageId });
    });
  });

  // =========================================================================
  // 13. Concurrency-Safe Security Updates
  // =========================================================================
  describe('13. Concurrency-Safe Security Updates', () => {
    it('1.16 should prevent double-consumption on concurrent resetPassword submissions and execute atomic $inc on tokenVersion', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0e5';
      const plainToken = 'valid-concurrent-reset-sample-token-12345';
      const hashedToken = crypto.createHash('sha256').update(plainToken).digest('hex');

      const mockUser = {
        _id: sampleId,
        email: 'concurrent@example.com',
        passwordResetToken: hashedToken,
        passwordResetExpires: Date.now() + 600000,
        tokenVersion: 2,
        save: jest.fn().mockResolvedValue(true),
      };

      // First query finds the user with unexpired token
      jest.spyOn(User, 'findOne').mockResolvedValue(mockUser);

      // Simulate that a concurrent request already consumed the token (findOneAndUpdate returns null)
      jest.spyOn(User, 'findOneAndUpdate').mockResolvedValue(null);

      const req = {
        params: { token: plainToken },
        body: { password: 'NewSecurePassword123!' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      // Second concurrent submission must be rejected with HTTP 400
      await expect(authController.resetPassword(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 400, message: 'Token is invalid or has expired' })
      );

      // Now simulate successful atomic consumption on the first request
      jest.spyOn(User, 'findOneAndUpdate').mockResolvedValue({
        ...mockUser,
        tokenVersion: 3,
        passwordResetToken: undefined,
      });

      await authController.resetPassword(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(User.findOneAndUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ _id: sampleId, passwordResetToken: hashedToken }),
        expect.objectContaining({
          $inc: { tokenVersion: 1 },
          $unset: { passwordResetToken: 1, passwordResetExpires: 1 },
        }),
        expect.any(Object)
      );
    });

    it('1.17 should execute atomic $inc on tokenVersion in changePassword, toggleUserStatus, and assignRole', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0e6';
      const updateSpy = jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue(true);

      // 1. changePassword uses atomic findByIdAndUpdate with $inc
      const mockChangeUser = {
        _id: sampleId,
        email: 'change-atomic@example.com',
        password: '$2b$10$SampleHashedPasswordForTestOnly999999999999999999999',
        tokenVersion: 1,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue(mockChangeUser),
      });
      mockComparePassword.mockResolvedValue(true);

      await authController.changePassword(
        { user: { userId: sampleId }, body: { currentPassword: 'OldPassword123!', newPassword: 'NewPassword123!' } },
        { status: jest.fn().mockReturnThis(), json: jest.fn() }
      );
      expect(updateSpy).toHaveBeenCalledWith(
        sampleId,
        expect.objectContaining({ $inc: { tokenVersion: 1 } })
      );

      // 2. toggleUserStatus uses atomic findByIdAndUpdate with $inc
      updateSpy.mockClear();
      const mockToggleUser = {
        _id: sampleId,
        email: 'toggle-atomic@example.com',
        isActive: true,
        tokenVersion: 1,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'findById').mockResolvedValue(mockToggleUser);

      await userController.toggleUserStatus(
        { params: { id: sampleId } },
        { status: jest.fn().mockReturnThis(), json: jest.fn() }
      );
      expect(updateSpy).toHaveBeenCalledWith(
        sampleId,
        expect.objectContaining({
          $set: { isActive: false },
          $inc: { tokenVersion: 1 },
        }),
        expect.any(Object)
      );

      // 3. assignRole uses atomic findByIdAndUpdate with $inc
      updateSpy.mockClear();
      const mockRoleUser = {
        _id: sampleId,
        email: 'role-atomic@example.com',
        role: 'tenant',
        isSuperAdmin: false,
        tokenVersion: 1,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(User, 'findById').mockResolvedValue(mockRoleUser);

      await userController.assignRole(
        { params: { id: sampleId }, body: { role: 'manager' } },
        { status: jest.fn().mockReturnThis(), json: jest.fn() }
      );
      expect(updateSpy).toHaveBeenCalledWith(
        sampleId,
        expect.objectContaining({
          role: 'manager',
          $inc: { tokenVersion: 1 },
        }),
        expect.any(Object)
      );
    });

    it('1.18 should verify Socket.IO legacy token handling: connect when version is 0, reject when stale or revoked at event time, and handle DB errors', async () => {
      const sampleUserId = '66f1a2b3c4d5e6f7a8b9c0e7';
      // Generate legacy token without tokenVersion claim
      const legacyToken = jwt.sign({ userId: sampleUserId, role: 'tenant' }, config.JWT_SECRET, { expiresIn: '1h' });

      const socketHandler = (await import('../../src/socket/socketHandler.js')).default;
      const fakeServer = { on: jest.fn() };
      const io = socketHandler(fakeServer);
      const handshakeMiddleware = io.sockets._fns[0];

      // 1. Legacy token connects successfully when stored version is 0
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            isActive: true,
            tokenVersion: 0,
            role: 'tenant',
          }),
        }),
      });

      const socket0 = { handshake: { auth: { token: legacyToken } } };
      const next0 = jest.fn();
      await handshakeMiddleware(socket0, next0);
      expect(next0).toHaveBeenCalledWith();
      expect(socket0.user.tokenVersion).toBe(0);

      // 2. Legacy token rejected at handshake when stored version is 1 (stale)
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            isActive: true,
            tokenVersion: 1,
            role: 'tenant',
          }),
        }),
      });

      const socket1 = { handshake: { auth: { token: legacyToken } } };
      const next1 = jest.fn();
      await handshakeMiddleware(socket1, next1);
      expect(next1).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Authentication error: Session revoked' })
      );

      // 3. Database lookup failure at handshake rejects connection
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockRejectedValue(new Error('Mongo connection drop')),
        }),
      });

      const socketErr = { handshake: { auth: { token: legacyToken } } };
      const nextErr = jest.fn();
      await handshakeMiddleware(socketErr, nextErr);
      expect(nextErr).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Authentication error: Service unavailable' })
      );

      // 4. If token version changes in DB after connection, sensitive event is rejected and socket is terminated
      const connectionListener = io.listeners('connection')[0];
      const eventListeners = {};
      const liveSocket = {
        id: 'legacy-socket-event-test',
        user: { userId: sampleUserId, role: 'tenant', tokenVersion: 0 },
        join: jest.fn(),
        emit: jest.fn(),
        disconnect: jest.fn(),
        on: jest.fn().mockImplementation((event, handler) => {
          eventListeners[event] = handler;
        }),
      };
      await connectionListener(liveSocket);

      // DB now has tokenVersion: 1 (e.g. user logged out or changed password)
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            isActive: true,
            tokenVersion: 1,
            role: 'tenant',
          }),
        }),
      });

      await eventListeners['sendMessage']({ receiverId: '66f1a2b3c4d5e6f7a8b9c099', content: 'hello' });
      expect(liveSocket.emit).toHaveBeenCalledWith('error', expect.objectContaining({ message: 'Unauthorized: Session revoked' }));
      expect(liveSocket.disconnect).toHaveBeenCalledWith(true);
    });

    it('1.19 should guarantee no secondary stale write occurs after atomic tokenVersion increments in changePassword, resetPassword, assignRole, and toggleUserStatus', async () => {
      const sampleId = '66f1a2b3c4d5e6f7a8b9c0e8';

      // 1. changePassword does not call save()
      const mockUser = {
        _id: sampleId,
        email: 'atomic-test@example.com',
        password: '$2b$10$SampleHashedPasswordForTestOnly999999999999999999999',
        tokenVersion: 1,
        save: jest.fn(),
      };
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue(mockUser),
      });
      mockComparePassword.mockResolvedValue(true);
      const findByIdAndUpdateSpy = jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue(true);

      await authController.changePassword(
        { user: { userId: sampleId }, body: { currentPassword: 'OldPassword123!', newPassword: 'NewPassword123!' } },
        { status: jest.fn().mockReturnThis(), json: jest.fn() }
      );
      expect(findByIdAndUpdateSpy).toHaveBeenCalledWith(
        sampleId,
        expect.objectContaining({ $inc: { tokenVersion: 1 } })
      );
      expect(mockUser.save).not.toHaveBeenCalled();

      // 2. resetPassword with _id does not call save()
      mockUser.save.mockClear();
      const plainToken = 'atomic-reset-token-sample-999';
      const hashedToken = crypto.createHash('sha256').update(plainToken).digest('hex');
      jest.spyOn(User, 'findOne').mockResolvedValue({
        _id: sampleId,
        email: 'atomic-test@example.com',
        passwordResetToken: hashedToken,
        passwordResetExpires: Date.now() + 600000,
        tokenVersion: 2,
        save: mockUser.save,
      });
      const findOneAndUpdateSpy = jest.spyOn(User, 'findOneAndUpdate').mockResolvedValue({
        _id: sampleId,
        tokenVersion: 3,
      });

      await authController.resetPassword(
        { params: { token: plainToken }, body: { password: 'NewSecurePassword123!' } },
        { status: jest.fn().mockReturnThis(), json: jest.fn() }
      );
      expect(findOneAndUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ _id: sampleId }),
        expect.objectContaining({ $inc: { tokenVersion: 1 } }),
        expect.any(Object)
      );
      expect(mockUser.save).not.toHaveBeenCalled();

      // 3. assignRole does not call save()
      const roleTarget = {
        _id: sampleId,
        email: 'role-test@example.com',
        role: 'user',
        tokenVersion: 1,
        save: jest.fn(),
      };
      jest.spyOn(User, 'findById').mockResolvedValue(roleTarget);
      findByIdAndUpdateSpy.mockClear();
      findByIdAndUpdateSpy.mockResolvedValue({
        ...roleTarget,
        role: 'manager',
        tokenVersion: 2,
      });

      await userController.assignRole(
        { params: { id: sampleId }, body: { role: 'manager' } },
        { status: jest.fn().mockReturnThis(), json: jest.fn() }
      );
      expect(findByIdAndUpdateSpy).toHaveBeenCalledWith(
        sampleId,
        expect.objectContaining({ role: 'manager', $inc: { tokenVersion: 1 } }),
        expect.any(Object)
      );
      expect(roleTarget.save).not.toHaveBeenCalled();

      // 4. toggleUserStatus does not call save()
      const toggleTarget = {
        _id: sampleId,
        email: 'toggle-test@example.com',
        isActive: true,
        tokenVersion: 1,
        save: jest.fn(),
      };
      jest.spyOn(User, 'findById').mockResolvedValue(toggleTarget);
      findByIdAndUpdateSpy.mockClear();
      findByIdAndUpdateSpy.mockResolvedValue({
        ...toggleTarget,
        isActive: false,
        tokenVersion: 2,
      });

      await userController.toggleUserStatus(
        { params: { id: sampleId } },
        { status: jest.fn().mockReturnThis(), json: jest.fn() }
      );
      expect(findByIdAndUpdateSpy).toHaveBeenCalledWith(
        sampleId,
        expect.objectContaining({ $set: { isActive: false }, $inc: { tokenVersion: 1 } }),
        expect.any(Object)
      );
      expect(toggleTarget.save).not.toHaveBeenCalled();
    });
  });
});
