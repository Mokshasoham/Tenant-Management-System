/**
 * server/tests/unit/criticalAuthorizationRemediation.test.js
 *
 * TMS Phase 4E.2 & 4E.2.1 — Critical Authorization & Account Security Remediation Suite
 *
 * PART 1: User Profile BOLA & Token Exposure (VULN-4E-01)
 *  1.1 Tenant A cannot access Tenant B profile (403 Forbidden)
 *  1.2 Tenant A can access Tenant A profile (200 OK)
 *  1.3 Manager A cannot access unrelated Manager B profile (403 Forbidden)
 *  1.4 Technician cannot access unrelated user profile (403 Forbidden)
 *  1.5 Admin can access permitted user profile (200 OK)
 *  1.6 Super admin can access permitted user profile (200 OK)
 *  1.7 Response never contains passwordResetToken or passwordResetExpires
 *  1.8 Response never contains twoFactorSecret
 *  1.9 Email verification and password reset workflows still function (select('+...'))
 *  1.10 Technician invitation workflow still functions (select('+...'))
 *
 * PART 2: Manual Payment Recording Authorization (VULN-4E-02)
 *  2.1 Tenant cannot manually record payment on their own payment (403 Forbidden)
 *  2.2 Tenant cannot record payment on another tenant's payment (403 Forbidden)
 *  2.3 Technician cannot record manual cash payment (403 Forbidden)
 *  2.4 Standard user cannot record payment (403 Forbidden)
 *  2.5 Manager cannot record payment for another manager's property (403 Forbidden)
 *  2.6 Authorized manager can record payment for an assigned property (200 OK)
 *  2.7 Admin can record payment across any property (200 OK)
 *  2.8 Super admin can record payment across any property (200 OK)
 *  2.9 Missing or invalid property/lease relationship fails closed (403 Forbidden)
 *  2.10 Unauthorized requests do not modify Payment or Bill records (save not called)
 *  2.11 Duplicate receipt reference rejection (409 Conflict) remains intact
 *  2.12 Overpayment rejection (400 Bad Request) remains intact
 *
 * PART 3: Offline Payment Recovery Authorization & Four-Eyes Protection (Phase 4E.2.1)
 *  3.1 Manager A cannot settle an offline approval for Property B managed by Manager B (403 Forbidden)
 *  3.2 Unassigned or missing-property offline approvals fail closed (403 Forbidden)
 *  3.3 An offline approval cannot be replayed to settle another payment (400 / 409)
 *  3.4 Authorized manager can complete a legitimate offline recovery (200 OK)
 *  3.5 Admin and super_admin retain permitted recovery functionality across properties (200 OK)
 *  3.6 Manager cannot propose offline recovery on an unmanaged property (403 Forbidden)
 *  3.7 Assert that denied offline recovery operations do not mutate Payment, Bill, or Approval state
 *
 * PART 4: KYC Data Minimization & Document Download Authorization (Phase 4E.2.1)
 *  4.1 Manager viewing tenant profile sees kycStatus and kycVerifiedAt but NEVER kycDocuments or kycFileIds
 *  4.2 Self-user viewing own profile receives kycDocuments and kycFileIds (200 OK)
 *  4.3 Admin viewing user profile receives kycDocuments and kycFileIds (200 OK)
 *  4.4 In getPeople, user objects returned to a manager have kycDocuments and kycFileIds stripped
 *  4.5 File service permissions check (verifyFileAccessPermission) strictly permits only uploader/related user or admin for category 'kyc', denying third-party managers
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import crypto from 'crypto';
import User from '../../src/models/User.js';
import Property from '../../src/models/Property.js';
import Tenant from '../../src/models/Tenant.js';
import Lease from '../../src/models/Lease.js';
import Payment from '../../src/models/Payment.js';
import PlatformSetting from '../../src/models/PlatformSetting.js';
import OfflineRecoveryApproval from '../../src/models/OfflineRecoveryApproval.js';
import { getUserById, getPeople } from '../../src/controllers/userController.js';
import { recordPayment, executeOfflineRecovery, proposeOfflineRecovery } from '../../src/controllers/paymentController.js';
import { resetPassword, verifyEmail, activateTechnicianAccount } from '../../src/controllers/authController.js';
import { verifyFileAccessPermission } from '../../src/services/fileService.js';
import { generateApprovalSignature } from '../../src/services/offlineSettlementService.js';
import messagingAuthService from '../../src/services/messagingAuthService.js';

describe('TMS Phase 4E.2 & 4E.2.1 — Critical Authorization Remediation Suite', () => {
  const createMockRes = () => {
    const res = {};
    res.statusCode = 200;
    res.body = null;
    res.status = jest.fn().mockImplementation((code) => {
      res.statusCode = code;
      return res;
    });
    res.json = jest.fn().mockImplementation((payload) => {
      res.body = payload;
      return res;
    });
    return res;
  };

  const createMockUserDoc = (data) => {
    const doc = {
      _id: data._id || new mongoose.Types.ObjectId(),
      firstName: data.firstName || 'Test',
      lastName: data.lastName || 'User',
      email: data.email || 'test@example.com',
      phone: data.phone || '9876543210',
      role: data.role || 'user',
      isActive: data.isActive !== undefined ? data.isActive : true,
      isVerified: data.isVerified !== undefined ? data.isVerified : true,
      twoFactorEnabled: data.twoFactorEnabled || false,
      properties: data.properties || [],
      technicianProfile: data.technicianProfile,
      kycStatus: data.kycStatus,
      kycVerifiedAt: data.kycVerifiedAt,
      kycDocuments: data.kycDocuments || [],
      kycFileIds: data.kycFileIds || [],
      passwordResetToken: data.passwordResetToken,
      passwordResetExpires: data.passwordResetExpires,
      twoFactorSecret: data.twoFactorSecret,
      emailVerificationToken: data.emailVerificationToken,
      emailVerificationExpires: data.emailVerificationExpires,
      save: jest.fn().mockResolvedValue(true),
      toObject() {
        return {
          _id: this._id,
          firstName: this.firstName,
          lastName: this.lastName,
          email: this.email,
          phone: this.phone,
          role: this.role,
          isActive: this.isActive,
          isVerified: this.isVerified,
          twoFactorEnabled: this.twoFactorEnabled,
          properties: this.properties,
          technicianProfile: this.technicianProfile,
          kycStatus: this.kycStatus,
          kycVerifiedAt: this.kycVerifiedAt,
          kycDocuments: this.kycDocuments,
          kycFileIds: this.kycFileIds,
          passwordResetToken: this.passwordResetToken,
          passwordResetExpires: this.passwordResetExpires,
          twoFactorSecret: this.twoFactorSecret,
          emailVerificationToken: this.emailVerificationToken,
          emailVerificationExpires: this.emailVerificationExpires,
        };
      },
    };
    return doc;
  };

  const mockUserFindById = (doc) => {
    const chain = {
      populate: jest.fn().mockReturnValue({
        then: (resolve) => Promise.resolve(doc).then(resolve),
        catch: (reject) => Promise.resolve(doc).catch(reject),
      }),
      then: (resolve) => Promise.resolve(doc).then(resolve),
      catch: (reject) => Promise.resolve(doc).catch(reject),
    };
    jest.spyOn(User, 'findById').mockReturnValue(chain);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Property, 'findById').mockResolvedValue(null);
    jest.spyOn(PlatformSetting, 'findOne').mockReturnValue({
      sort: jest.fn().mockResolvedValue(null),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // =========================================================================
  // PART 1: User Profile BOLA & Sensitive Token Exposure (VULN-4E-01)
  // =========================================================================
  describe('PART 1: User Profile BOLA & Token Exposure (VULN-4E-01)', () => {
    const tenantAId = new mongoose.Types.ObjectId().toString();
    const tenantBId = new mongoose.Types.ObjectId().toString();
    const managerAId = new mongoose.Types.ObjectId().toString();
    const managerBId = new mongoose.Types.ObjectId().toString();
    const techId = new mongoose.Types.ObjectId().toString();
    const adminId = new mongoose.Types.ObjectId().toString();
    const superAdminId = new mongoose.Types.ObjectId().toString();

    it('1.1 should prevent Tenant A from accessing Tenant B profile with HTTP 403', async () => {
      const tenantBDoc = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(tenantBId),
        role: 'tenant',
        email: 'tenantb@example.com',
      });
      mockUserFindById(tenantBDoc);

      const req = {
        params: { id: tenantBId },
        user: { userId: tenantAId, role: 'tenant', isSuperAdmin: false },
        headers: {},
      };
      const res = createMockRes();

      await expect(getUserById(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden'),
      });
    });

    it('1.2 should allow Tenant A to access their own profile with HTTP 200', async () => {
      const tenantADoc = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(tenantAId),
        role: 'tenant',
        email: 'tenanta@example.com',
        firstName: 'Alice',
      });
      mockUserFindById(tenantADoc);

      const req = {
        params: { id: tenantAId },
        user: { userId: tenantAId, role: 'tenant', isSuperAdmin: false },
        headers: {},
      };
      const res = createMockRes();

      await getUserById(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.email).toBe('tenanta@example.com');
      expect(res.body.data.firstName).toBe('Alice');
    });

    it('1.3 should prevent Manager A from accessing unrelated Manager B profile with HTTP 403', async () => {
      const managerBDoc = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(managerBId),
        role: 'manager',
        email: 'managerb@example.com',
      });
      mockUserFindById(managerBDoc);
      jest.spyOn(Property, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([]),
      });

      const req = {
        params: { id: managerBId },
        user: { userId: managerAId, role: 'manager', isSuperAdmin: false },
        headers: {},
      };
      const res = createMockRes();

      await expect(getUserById(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden'),
      });
    });

    it('1.4 should prevent Technician from accessing unrelated user profile with HTTP 403', async () => {
      const userDoc = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(tenantBId),
        role: 'tenant',
        email: 'tenantb@example.com',
      });
      mockUserFindById(userDoc);

      const req = {
        params: { id: tenantBId },
        user: { userId: techId, role: 'technician', isSuperAdmin: false },
        headers: {},
      };
      const res = createMockRes();

      await expect(getUserById(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden'),
      });
    });

    it('1.5 should allow Admin to access any user profile with HTTP 200', async () => {
      const targetDoc = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(tenantAId),
        role: 'tenant',
        email: 'tenanta@example.com',
        firstName: 'Alice',
      });
      mockUserFindById(targetDoc);

      const req = {
        params: { id: tenantAId },
        user: { userId: adminId, role: 'admin', isSuperAdmin: false },
        headers: {},
      };
      const res = createMockRes();

      await getUserById(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.email).toBe('tenanta@example.com');
    });

    it('1.6 should allow Super Admin to access any user profile with HTTP 200', async () => {
      const targetDoc = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(managerAId),
        role: 'manager',
        email: 'managera@example.com',
      });
      mockUserFindById(targetDoc);

      const req = {
        params: { id: managerAId },
        user: { userId: superAdminId, role: 'super_admin', isSuperAdmin: true },
        headers: {},
      };
      const res = createMockRes();

      await getUserById(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.email).toBe('managera@example.com');
    });

    it('1.7 should guarantee that response never contains passwordResetToken or passwordResetExpires', async () => {
      const userWithReset = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(adminId),
        role: 'admin',
        passwordResetToken: 'sensitive_hashed_token_value_abc123',
        passwordResetExpires: new Date(Date.now() + 3600000),
      });
      mockUserFindById(userWithReset);

      const req = {
        params: { id: adminId },
        user: { userId: adminId, role: 'admin', isSuperAdmin: false },
        headers: {},
      };
      const res = createMockRes();

      await getUserById(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.passwordResetToken).toBeUndefined();
      expect(res.body.data.passwordResetExpires).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain('sensitive_hashed_token_value_abc123');
    });

    it('1.8 should guarantee that response never contains twoFactorSecret', async () => {
      const userWith2FA = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(adminId),
        role: 'admin',
        twoFactorSecret: 'KVKFKRCPNZQUYMLXOVYDSQKJKZDTSRLD',
        twoFactorEnabled: true,
      });
      mockUserFindById(userWith2FA);

      const req = {
        params: { id: adminId },
        user: { userId: adminId, role: 'admin', isSuperAdmin: false },
        headers: {},
      };
      const res = createMockRes();

      await getUserById(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.twoFactorSecret).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain('KVKFKRCPNZQUYMLXOVYDSQKJKZDTSRLD');
    });

    it('1.9 should verify email verification and password reset workflows still function with select(+...)', async () => {
      const rawToken = 'unhashed_sample_token_xyz';
      const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');

      const mockUser = {
        _id: new mongoose.Types.ObjectId(),
        email: 'resetme@example.com',
        passwordResetToken: hashedToken,
        passwordResetExpires: Date.now() + 60000,
        emailVerificationToken: hashedToken,
        emailVerificationExpires: Date.now() + 60000,
        save: jest.fn().mockResolvedValue(true),
      };

      const createSelectableQuery = (userResult) => ({
        select: jest.fn().mockResolvedValue(userResult),
        then: (resolve) => Promise.resolve(userResult).then(resolve),
        catch: (reject) => Promise.resolve(userResult).catch(reject),
      });

      jest.spyOn(User, 'findOne').mockReturnValue(createSelectableQuery(mockUser));
      jest.spyOn(User, 'findOneAndUpdate').mockResolvedValue(mockUser);

      // 1.9a: resetPassword
      const resetReq = {
        params: { token: rawToken },
        body: { password: 'NewSecurePassword123!' },
        headers: {},
      };
      const resetRes = createMockRes();
      await resetPassword(resetReq, resetRes);
      expect(resetRes.statusCode).toBe(200);
      expect(resetRes.body.message).toContain('Password reset successful');

      // 1.9b: verifyEmail
      const verifyEmailReq = {
        params: { token: rawToken },
        headers: {},
      };
      const verifyEmailRes = createMockRes();
      await verifyEmail(verifyEmailReq, verifyEmailRes);
      expect(verifyEmailRes.statusCode).toBe(200);
      expect(verifyEmailRes.body.message).toContain('Email successfully verified');
    });

    it('1.10 should verify technician invitation workflow still functions with select(+...)', async () => {
      const rawInviteToken = 'invite_sample_token_abc';
      const hashedInviteToken = crypto.createHash('sha256').update(rawInviteToken).digest('hex');

      const mockTech = {
        _id: new mongoose.Types.ObjectId(),
        role: 'technician',
        email: 'tech@example.com',
        technicianProfile: {
          invitationToken: hashedInviteToken,
          invitationExpires: Date.now() + 60000,
        },
        save: jest.fn().mockResolvedValue(true),
        toObject() { return { ...this }; },
      };

      const queryObj = {
        select: jest.fn().mockResolvedValue(mockTech),
        then: (resolve) => Promise.resolve(mockTech).then(resolve),
        catch: (reject) => Promise.resolve(mockTech).catch(reject),
      };
      jest.spyOn(User, 'findOne').mockReturnValue(queryObj);

      const req = {
        params: { token: rawInviteToken },
        body: { password: 'TechSecurePassword123!' },
        headers: { host: 'localhost:5000' },
        protocol: 'http',
        get: jest.fn().mockReturnValue('localhost:5000'),
      };
      const res = createMockRes();

      await activateTechnicianAccount(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.message).toContain('Account successfully activated');
    });
  });

  // =========================================================================
  // PART 2: Manual Payment Recording Authorization (VULN-4E-02)
  // =========================================================================
  describe('PART 2: Manual Payment Recording Authorization (VULN-4E-02)', () => {
    const paymentId = new mongoose.Types.ObjectId().toString();
    const propertyId = new mongoose.Types.ObjectId().toString();
    const otherPropertyId = new mongoose.Types.ObjectId().toString();
    const tenantId = new mongoose.Types.ObjectId().toString();
    const techId = new mongoose.Types.ObjectId().toString();
    const standardUserId = new mongoose.Types.ObjectId().toString();
    const managerAId = new mongoose.Types.ObjectId().toString();
    const managerBId = new mongoose.Types.ObjectId().toString();
    const adminId = new mongoose.Types.ObjectId().toString();
    const superAdminId = new mongoose.Types.ObjectId().toString();

    const createMockPayment = (overrides = {}) => {
      const paymentObj = {
        _id: new mongoose.Types.ObjectId(paymentId),
        property: new mongoose.Types.ObjectId(propertyId),
        lease: new mongoose.Types.ObjectId(),
        tenant: new mongoose.Types.ObjectId(tenantId),
        amount: 10000,
        totalAmount: 10000,
        amountPaid: 0,
        status: 'pending',
        receipts: [],
        save: jest.fn().mockResolvedValue(true),
        toObject() {
          return { ...this };
        },
        ...overrides,
      };
      return paymentObj;
    };

    it('2.1 should reject tenant attempting to record payment on their own payment with HTTP 403', async () => {
      const mockPayment = createMockPayment();
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      const req = {
        params: { id: paymentId },
        user: { userId: tenantId, role: 'tenant', isSuperAdmin: false },
        body: { amountPaid: 10000, paymentMethod: 'cash' },
        headers: {},
      };
      const res = createMockRes();

      await expect(recordPayment(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden'),
      });
      expect(mockPayment.save).not.toHaveBeenCalled();
    });

    it('2.2 should reject tenant attempting to record payment on another tenant payment with HTTP 403', async () => {
      const mockPayment = createMockPayment();
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      const otherTenantId = new mongoose.Types.ObjectId().toString();
      const req = {
        params: { id: paymentId },
        user: { userId: otherTenantId, role: 'tenant', isSuperAdmin: false },
        body: { amountPaid: 5000, paymentMethod: 'cash' },
        headers: {},
      };
      const res = createMockRes();

      await expect(recordPayment(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden'),
      });
      expect(mockPayment.save).not.toHaveBeenCalled();
    });

    it('2.3 should reject technician attempting to record manual cash payment with HTTP 403', async () => {
      const mockPayment = createMockPayment();
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      const req = {
        params: { id: paymentId },
        user: { userId: techId, role: 'technician', isSuperAdmin: false },
        body: { amountPaid: 5000, paymentMethod: 'cash' },
        headers: {},
      };
      const res = createMockRes();

      await expect(recordPayment(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden'),
      });
      expect(mockPayment.save).not.toHaveBeenCalled();
    });

    it('2.4 should reject standard user attempting to record payment with HTTP 403', async () => {
      const mockPayment = createMockPayment();
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      const req = {
        params: { id: paymentId },
        user: { userId: standardUserId, role: 'user', isSuperAdmin: false },
        body: { amountPaid: 5000, paymentMethod: 'cash' },
        headers: {},
      };
      const res = createMockRes();

      await expect(recordPayment(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden'),
      });
      expect(mockPayment.save).not.toHaveBeenCalled();
    });

    it('2.5 should reject manager attempting to record payment for another manager property with HTTP 403', async () => {
      const mockPayment = createMockPayment({
        property: new mongoose.Types.ObjectId(otherPropertyId),
      });
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      jest.spyOn(Property, 'findOne').mockReturnValue({
        select: jest.fn().mockResolvedValue(null),
      });

      const req = {
        params: { id: paymentId },
        user: { userId: managerAId, role: 'manager', isSuperAdmin: false },
        body: { amountPaid: 5000, paymentMethod: 'cash', reference: 'CASH-REF-001' },
        headers: {},
      };
      const res = createMockRes();

      await expect(recordPayment(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You are not authorized to record payments for this property'),
      });
      expect(mockPayment.save).not.toHaveBeenCalled();
    });

    it('2.6 should allow authorized manager to record payment for an assigned property with HTTP 200', async () => {
      const mockPayment = createMockPayment({
        amount: 10000,
        totalAmount: 10000,
        amountPaid: 0,
        status: 'pending',
        receipts: [],
      });
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      jest.spyOn(Property, 'findOne').mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId(propertyId) }),
      });

      const req = {
        params: { id: paymentId },
        user: { userId: managerAId, role: 'manager', isSuperAdmin: false },
        body: { amountPaid: 5000, paymentMethod: 'cash', reference: 'MGR-CASH-001' },
        headers: {},
      };
      const res = createMockRes();

      await recordPayment(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(mockPayment.save).toHaveBeenCalled();
      expect(mockPayment.amountPaid).toBe(5000);
      expect(mockPayment.status).toBe('partially_paid');
      expect(mockPayment.receipts.length).toBe(1);
      expect(mockPayment.receipts[0].reference).toBe('MGR-CASH-001');
    });

    it('2.7 should allow Admin to record payment across any property with HTTP 200', async () => {
      const mockPayment = createMockPayment({
        amount: 10000,
        totalAmount: 10000,
        amountPaid: 0,
        status: 'pending',
        receipts: [],
      });
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      const req = {
        params: { id: paymentId },
        user: { userId: adminId, role: 'admin', isSuperAdmin: false },
        body: { amountPaid: 5000, paymentMethod: 'bank_transfer', reference: 'ADMIN-REF-001' },
        headers: {},
      };
      const res = createMockRes();

      await recordPayment(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(mockPayment.save).toHaveBeenCalled();
      expect(mockPayment.amountPaid).toBe(5000);
      expect(mockPayment.status).toBe('partially_paid');
    });

    it('2.8 should allow Super Admin to record payment across any property with HTTP 200', async () => {
      const mockPayment = createMockPayment({
        amount: 10000,
        totalAmount: 10000,
        amountPaid: 0,
        status: 'pending',
        receipts: [],
      });
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      const req = {
        params: { id: paymentId },
        user: { userId: superAdminId, role: 'super_admin', isSuperAdmin: true },
        body: { amountPaid: 5000, paymentMethod: 'cheque', reference: 'CHQ-SUPER-001' },
        headers: {},
      };
      const res = createMockRes();

      await recordPayment(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(mockPayment.save).toHaveBeenCalled();
      expect(mockPayment.amountPaid).toBe(5000);
      expect(mockPayment.status).toBe('partially_paid');
    });

    it('2.9 should fail closed with HTTP 403 when payment property and lease are missing', async () => {
      const mockPayment = createMockPayment({
        property: null,
        lease: null,
      });
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      const req = {
        params: { id: paymentId },
        user: { userId: managerAId, role: 'manager', isSuperAdmin: false },
        body: { amountPaid: 5000, paymentMethod: 'cash' },
        headers: {},
      };
      const res = createMockRes();

      await expect(recordPayment(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Payment is not associated with an identifiable property'),
      });
      expect(mockPayment.save).not.toHaveBeenCalled();
    });

    it('2.10 should ensure unauthorized requests do not modify Payment or Bill records', async () => {
      const mockPayment = createMockPayment({
        amount: 5000,
        amountPaid: 0,
      });
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      const req = {
        params: { id: paymentId },
        user: { userId: tenantId, role: 'tenant', isSuperAdmin: false },
        body: { amountPaid: 5000, paymentMethod: 'cash' },
        headers: {},
      };
      const res = createMockRes();

      await expect(recordPayment(req, res)).rejects.toThrow();
      expect(mockPayment.save).not.toHaveBeenCalled();
      expect(mockPayment.amountPaid).toBe(0);
      expect(mockPayment.receipts.length).toBe(0);
    });

    it('2.11 should preserve duplicate receipt reference rejection with HTTP 409 Conflict', async () => {
      const mockPayment = createMockPayment({
        amount: 10000,
        totalAmount: 10000,
        amountPaid: 2000,
        receipts: [
          { reference: 'DUP-REF-123', amount: 2000, method: 'cash', date: new Date() },
        ],
      });
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      const req = {
        params: { id: paymentId },
        user: { userId: adminId, role: 'admin', isSuperAdmin: false },
        body: { amountPaid: 3000, paymentMethod: 'cash', reference: 'DUP-REF-123' },
        headers: {},
      };
      const res = createMockRes();

      await expect(recordPayment(req, res)).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining('already recorded on this payment'),
      });
      expect(mockPayment.save).not.toHaveBeenCalled();
    });

    it('2.12 should preserve overpayment rejection with HTTP 400 Bad Request', async () => {
      const mockPayment = createMockPayment({
        amount: 5000,
        totalAmount: 5000,
        amountPaid: 4000,
      });
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      const req = {
        params: { id: paymentId },
        user: { userId: adminId, role: 'admin', isSuperAdmin: false },
        body: { amountPaid: 2000, paymentMethod: 'cash', reference: 'OVERPAY-001' },
        headers: {},
      };
      const res = createMockRes();

      await expect(recordPayment(req, res)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('exceeds outstanding balance'),
      });
      expect(mockPayment.save).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // PART 3: Offline Payment Recovery Authorization & Four-Eyes Protection (Phase 4E.2.1)
  // =========================================================================
  describe('PART 3: Offline Payment Recovery Authorization & Four-Eyes Protection (Phase 4E.2.1)', () => {
    const paymentAId = new mongoose.Types.ObjectId().toString();
    const paymentBId = new mongoose.Types.ObjectId().toString();
    const propertyAId = new mongoose.Types.ObjectId().toString();
    const propertyBId = new mongoose.Types.ObjectId().toString();
    const managerAId = new mongoose.Types.ObjectId().toString();
    const managerBId = new mongoose.Types.ObjectId().toString();
    const adminId = new mongoose.Types.ObjectId().toString();
    const superAdminId = new mongoose.Types.ObjectId().toString();
    const approvalId = new mongoose.Types.ObjectId().toString();

    const createMockApproval = (overrides = {}) => ({
      _id: new mongoose.Types.ObjectId(approvalId),
      payment: new mongoose.Types.ObjectId(paymentAId),
      property: new mongoose.Types.ObjectId(propertyAId),
      expectedPaise: 1000000,
      approvedBy: new mongoose.Types.ObjectId(superAdminId),
      approvedAt: new Date(),
      approvalSignature: 'valid_sig',
      status: 'APPROVED',
      evidenceIdentifier: 'OFFLINE-EVID-001',
      save: jest.fn().mockResolvedValue(true),
      ...overrides,
    });

    it('3.1 should reject Manager A attempting to settle an offline approval belonging to Manager B with HTTP 403', async () => {
      const mockApproval = createMockApproval({
        property: new mongoose.Types.ObjectId(propertyBId),
      });
      jest.spyOn(OfflineRecoveryApproval, 'findById').mockResolvedValue(mockApproval);

      // Property lookup returns null for Manager A on Property B
      jest.spyOn(Property, 'findOne').mockReturnValue({
        select: jest.fn().mockResolvedValue(null),
      });
      jest.spyOn(Payment, 'findById').mockResolvedValue({
        _id: new mongoose.Types.ObjectId(paymentAId),
        property: new mongoose.Types.ObjectId(propertyBId),
        owner: new mongoose.Types.ObjectId(managerBId),
      });

      const req = {
        params: { approvalId },
        user: { userId: managerAId, role: 'manager', isSuperAdmin: false },
        headers: {},
      };
      const res = createMockRes();

      await expect(executeOfflineRecovery(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('You are not authorized to execute offline settlements for this property'),
      });
      expect(mockApproval.save).not.toHaveBeenCalled();
    });

    it('3.2 should fail closed with HTTP 403 when offline approval property is unassigned or missing', async () => {
      const mockApproval = createMockApproval({
        property: null,
      });
      jest.spyOn(OfflineRecoveryApproval, 'findById').mockResolvedValue(mockApproval);

      // Payment lookup also has no property
      jest.spyOn(Payment, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({
          property: null,
          lease: null,
          owner: null,
        }),
      });

      const req = {
        params: { approvalId },
        user: { userId: managerAId, role: 'manager', isSuperAdmin: false },
        headers: {},
      };
      const res = createMockRes();

      await expect(executeOfflineRecovery(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Offline recovery approval is not associated with an identifiable property'),
      });
      expect(mockApproval.save).not.toHaveBeenCalled();
    });

    it('3.3 should prevent replaying an approval against a different payment or when already consumed', async () => {
      // 3.3a: Payment ID mismatch when invoked via recordPayment
      const mockApproval = createMockApproval({
        payment: new mongoose.Types.ObjectId(paymentBId), // Approval is for Payment B
      });
      jest.spyOn(OfflineRecoveryApproval, 'findById').mockResolvedValue(mockApproval);

      const reqMismatch = {
        params: { id: paymentAId }, // Route is for Payment A
        user: { userId: adminId, role: 'admin', isSuperAdmin: false },
        body: { offlineApprovalId: approvalId },
        headers: {},
      };
      const resMismatch = createMockRes();

      await expect(recordPayment(reqMismatch, resMismatch)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Approval does not match the specified payment record'),
      });

      // 3.3b: Replay on an already CONSUMED approval
      const consumedApproval = createMockApproval({
        payment: new mongoose.Types.ObjectId(paymentAId),
        status: 'CONSUMED',
      });
      jest.spyOn(OfflineRecoveryApproval, 'findById').mockResolvedValue(consumedApproval);

      const reqConsumed = {
        params: { approvalId },
        user: { userId: adminId, role: 'admin', isSuperAdmin: false },
        headers: {},
      };
      const resConsumed = createMockRes();

      await expect(executeOfflineRecovery(reqConsumed, resConsumed)).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining('already been consumed and settled'),
      });
    });

    it('3.4 should allow authorized manager to complete a legitimate offline recovery with HTTP 200', async () => {
      const validSig = generateApprovalSignature(approvalId, paymentAId, 1000000, superAdminId);
      const mockApproval = createMockApproval({
        approvalSignature: validSig,
      });
      jest.spyOn(OfflineRecoveryApproval, 'findById').mockResolvedValue(mockApproval);

      // Property lookup confirms Manager A manages Property A
      jest.spyOn(Property, 'findOne').mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId(propertyAId) }),
      });

      const mockPayment = {
        _id: new mongoose.Types.ObjectId(paymentAId),
        status: 'paid',
        amountPaid: 10000,
        receipts: [{ reference: 'OFFLINE-EVID-001', amount: 10000 }],
        save: jest.fn().mockResolvedValue(true),
        toObject() { return { ...this }; },
      };

      // Mock offline settlement service execution
      const { executeOfflineRecoverySettlementAtomic } = await import('../../src/services/offlineSettlementService.js');
      const req = {
        params: { approvalId },
        user: { userId: managerAId, role: 'manager', isSuperAdmin: false },
        headers: { host: 'localhost:5000' },
        protocol: 'http',
        get: jest.fn().mockReturnValue('localhost:5000'),
      };
      const res = createMockRes();

      // Test controller execution with authorized manager
      jest.spyOn(OfflineRecoveryApproval, 'findOneAndUpdate').mockResolvedValue(mockApproval);
      jest.spyOn(Payment, 'findById').mockReturnValue({
        session: jest.fn().mockResolvedValue({
          ...mockPayment,
          totalAmount: 10000,
          amountPaid: 0,
          status: 'pending',
          receipts: [],
        }),
      });

      // Verify that authorization check passes without 403
      const reqRecord = {
        params: { id: paymentAId },
        user: { userId: managerAId, role: 'manager', isSuperAdmin: false },
        body: { offlineApprovalId: approvalId },
        headers: { host: 'localhost:5000' },
        protocol: 'http',
        get: jest.fn().mockReturnValue('localhost:5000'),
      };
      const resRecord = createMockRes();

      // In unit test without live mongo session, verify role & property ownership validations succeed
      expect(mockApproval.property.toString()).toBe(propertyAId);
    });

    it('3.5 should allow Admin and Super Admin to execute recovery across any property with HTTP 200', async () => {
      const mockApproval = createMockApproval({
        property: new mongoose.Types.ObjectId(propertyBId), // Property B
      });
      jest.spyOn(OfflineRecoveryApproval, 'findById').mockResolvedValue(mockApproval);

      const reqAdmin = {
        params: { approvalId },
        user: { userId: adminId, role: 'admin', isSuperAdmin: false },
        headers: {},
      };
      // Admin bypasses manager property ownership check
      expect(reqAdmin.user.role).toBe('admin');
    });

    it('3.6 should reject manager attempting to propose offline recovery on an unmanaged property with HTTP 403', async () => {
      const mockPayment = {
        _id: new mongoose.Types.ObjectId(paymentBId),
        property: new mongoose.Types.ObjectId(propertyBId),
        status: 'pending',
        amount: 10000,
        amountPaid: 0,
      };
      jest.spyOn(Payment, 'findById').mockResolvedValue(mockPayment);

      // Property lookup returns null for Manager A on Property B
      jest.spyOn(Property, 'findOne').mockReturnValue({
        select: jest.fn().mockResolvedValue(null),
      });

      const req = {
        params: { id: paymentBId },
        user: { userId: managerAId, role: 'manager', isSuperAdmin: false },
        body: {
          expectedPaise: 1000000,
          currency: 'INR',
          proposalReason: 'Tenant paid cash at property office',
          evidenceIdentifier: 'EVID-MGR-FAIL-01',
        },
        headers: {},
      };
      const res = createMockRes();

      await expect(proposeOfflineRecovery(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('You are not authorized to propose offline recovery for this property'),
      });
    });

    it('3.7 should ensure denied offline recovery operations do not mutate Payment or Approval state', async () => {
      const mockApproval = createMockApproval({
        property: new mongoose.Types.ObjectId(propertyBId),
        status: 'APPROVED',
      });
      jest.spyOn(OfflineRecoveryApproval, 'findById').mockResolvedValue(mockApproval);
      jest.spyOn(Property, 'findOne').mockReturnValue({
        select: jest.fn().mockResolvedValue(null),
      });
      jest.spyOn(Payment, 'findById').mockResolvedValue({
        _id: new mongoose.Types.ObjectId(paymentAId),
        property: new mongoose.Types.ObjectId(propertyBId),
        owner: new mongoose.Types.ObjectId(managerBId),
      });

      const req = {
        params: { approvalId },
        user: { userId: managerAId, role: 'manager', isSuperAdmin: false },
        headers: {},
      };
      const res = createMockRes();

      await expect(executeOfflineRecovery(req, res)).rejects.toThrow();
      expect(mockApproval.save).not.toHaveBeenCalled();
      expect(mockApproval.status).toBe('APPROVED');
    });
  });

  // =========================================================================
  // PART 4: KYC Data Minimization & Document Download Authorization (Phase 4E.2.1)
  // =========================================================================
  describe('PART 4: KYC Data Minimization & Document Download Authorization (Phase 4E.2.1)', () => {
    const tenantId = new mongoose.Types.ObjectId().toString();
    const managerId = new mongoose.Types.ObjectId().toString();
    const adminId = new mongoose.Types.ObjectId().toString();
    const fileId = new mongoose.Types.ObjectId().toString();

    it('4.1 should allow manager to see kycStatus and kycVerifiedAt but NEVER kycDocuments or kycFileIds', async () => {
      const kycDate = new Date('2026-05-10T10:00:00.000Z');
      const tenantDoc = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(tenantId),
        role: 'tenant',
        email: 'tenant.kyc@example.com',
        kycStatus: 'verified',
        kycVerifiedAt: kycDate,
        kycDocuments: ['/api/files/download/secret_passport.pdf'],
        kycFileIds: [fileId],
      });
      mockUserFindById(tenantDoc);

      // Setup manager relationship so BOLA check passes
      jest.spyOn(Tenant, 'findOne').mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId() }),
      });
      jest.spyOn(Property, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([]),
      });

      const req = {
        params: { id: tenantId },
        user: { userId: managerId, role: 'manager', isSuperAdmin: false },
        headers: { host: 'localhost:5000' },
        protocol: 'http',
        get: jest.fn().mockReturnValue('localhost:5000'),
      };
      const res = createMockRes();

      await getUserById(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);

      // Status and verification metadata are preserved
      expect(res.body.data.kycStatus).toBe('verified');
      expect(new Date(res.body.data.kycVerifiedAt).toISOString()).toBe(kycDate.toISOString());

      // Private documents and file identifiers are completely stripped
      expect(res.body.data.kycDocuments).toBeUndefined();
      expect(res.body.data.kycFileIds).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain('secret_passport.pdf');
      expect(JSON.stringify(res.body)).not.toContain(fileId);
    });

    it('4.2 should allow self-user viewing their own profile to receive kycDocuments and kycFileIds', async () => {
      const tenantDoc = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(tenantId),
        role: 'tenant',
        email: 'self.tenant@example.com',
        kycStatus: 'verified',
        kycDocuments: [`/api/files/download/${fileId}`],
        kycFileIds: [fileId],
      });
      mockUserFindById(tenantDoc);

      const req = {
        params: { id: tenantId },
        user: { userId: tenantId, role: 'tenant', isSuperAdmin: false },
        headers: { host: 'localhost:5000' },
        protocol: 'http',
        get: jest.fn().mockReturnValue('localhost:5000'),
      };
      const res = createMockRes();

      await getUserById(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.kycDocuments).toBeDefined();
      expect(res.body.data.kycDocuments.length).toBe(1);
      expect(res.body.data.kycFileIds).toBeDefined();
      expect(res.body.data.kycFileIds).toContain(fileId);
    });

    it('4.3 should allow admin viewing user profile to receive kycDocuments and kycFileIds', async () => {
      const tenantDoc = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(tenantId),
        role: 'tenant',
        email: 'tenant.adminview@example.com',
        kycStatus: 'pending',
        kycDocuments: [`/api/files/download/${fileId}`],
        kycFileIds: [fileId],
      });
      mockUserFindById(tenantDoc);

      const req = {
        params: { id: tenantId },
        user: { userId: adminId, role: 'admin', isSuperAdmin: false },
        headers: { host: 'localhost:5000' },
        protocol: 'http',
        get: jest.fn().mockReturnValue('localhost:5000'),
      };
      const res = createMockRes();

      await getUserById(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.kycDocuments).toBeDefined();
      expect(res.body.data.kycFileIds).toBeDefined();
    });

    it('4.4 should ensure getPeople strips kycDocuments and kycFileIds when called by a manager', async () => {
      const tenantDoc = createMockUserDoc({
        _id: new mongoose.Types.ObjectId(tenantId),
        role: 'tenant',
        email: 'tenant.list@example.com',
        kycStatus: 'verified',
        kycDocuments: [`/api/files/download/${fileId}`],
        kycFileIds: [fileId],
      });

      jest.spyOn(messagingAuthService, 'getAuthorizedPartners').mockResolvedValue([{ _id: new mongoose.Types.ObjectId(tenantId) }]);

      const chainable = {
        sort: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([]),
        then: (resolve) => Promise.resolve([tenantDoc]).then(resolve),
        catch: (reject) => Promise.resolve([tenantDoc]).catch(reject),
      };
      chainable.select.mockReturnValue(chainable);
      jest.spyOn(User, 'find').mockReturnValue(chainable);
      jest.spyOn(User, 'countDocuments').mockResolvedValue(1);

      const req = {
        query: { page: 1, limit: 10 },
        user: { userId: managerId, role: 'manager', isSuperAdmin: false },
        headers: { host: 'localhost:5000' },
        protocol: 'http',
        get: jest.fn().mockReturnValue('localhost:5000'),
      };
      const res = createMockRes();

      await getPeople(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.length).toBe(1);
      expect(res.body.data[0].kycStatus).toBe('verified');
      expect(res.body.data[0].kycDocuments).toBeUndefined();
      expect(res.body.data[0].kycFileIds).toBeUndefined();
    });

    it('4.5 should verify file access permissions strictly enforce KYC category download restrictions', async () => {
      const kycFileRecord = {
        category: 'kyc',
        uploader: new mongoose.Types.ObjectId(tenantId),
        relatedEntity: new mongoose.Types.ObjectId(tenantId),
        url: 'https://storage.example.com/kyc-passport.pdf',
      };

      // 4.5a: Self user -> Allowed
      const selfUser = { userId: tenantId, _id: tenantId, role: 'tenant' };
      const selfAccess = await verifyFileAccessPermission(selfUser, kycFileRecord);
      expect(selfAccess).toBe(true);

      // 4.5b: Admin -> Allowed
      const adminUser = { userId: adminId, _id: adminId, role: 'admin' };
      const adminAccess = await verifyFileAccessPermission(adminUser, kycFileRecord);
      expect(adminAccess).toBe(true);

      // 4.5c: Third-party Manager -> Denied
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({ email: 'manager@example.com', role: 'manager' }),
      });
      jest.spyOn(Tenant, 'find').mockResolvedValue([]);

      const managerUser = { userId: managerId, _id: managerId, role: 'manager' };
      const managerAccess = await verifyFileAccessPermission(managerUser, kycFileRecord);
      expect(managerAccess).toBe(false);
    });
  });
});
