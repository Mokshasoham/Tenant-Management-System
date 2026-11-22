/**
 * server/tests/unit/phase4e5MediumSeverityAuthorization.test.js
 *
 * Dedicated unit test suite for TMS Phase 4E.5 Medium-Severity Authorization Remediation:
 * - VULN-4E-09: Verification history authorization & relationship checks
 * - VULN-4E-10: Super-admin authorization consistency across middleware & controllers
 * - VULN-4E-11: Lease manager-sign authorization & null manager guard
 * - Supplementary: Maintenance upload pre-authorization & orphan prevention
 */

import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import { authenticate, authorize, adminOnly, managerOrAdmin, superAdminOnly } from '../../src/middleware/auth.js';
import { verifyEntityVerificationAccess } from '../../src/utils/verificationAuthHelper.js';
import verificationService from '../../src/services/verificationService.js';
import verificationRepository from '../../src/repositories/verificationRepository.js';
import { managerSignLease } from '../../src/controllers/leaseController.js';
import { authorizeTicketUploadAccess } from '../../src/controllers/maintenanceController.js';
import { AppError } from '../../src/utils/errorHandling.js';
import { generateToken } from '../../src/utils/jwt.js';
import User from '../../src/models/User.js';

describe('Phase 4E.5: Medium-Severity Authorization Remediation (Unit)', () => {

  // ─────────────────────────────────────────────────────────────────────────────
  // 1. VULN-4E-10: Super-Admin Authorization Consistency in Auth Middleware
  // ─────────────────────────────────────────────────────────────────────────────
  describe('VULN-4E-10: Super-Admin Consistency in authorize()', () => {
    const adminUser = { role: 'admin', isSuperAdmin: false };
    const superAdminRoleUser = { role: 'super_admin', isSuperAdmin: true };
    const superAdminFlagUser = { role: 'admin', isSuperAdmin: true };
    const managerUser = { role: 'manager', isSuperAdmin: false };
    const tenantUser = { role: 'tenant', isSuperAdmin: false };
    const technicianUser = { role: 'technician', isSuperAdmin: false };

    it('authorize("admin") permits admin, super_admin by role, and super_admin by flag', () => {
      const middleware = authorize('admin');
      const next1 = jest.fn();
      const next2 = jest.fn();
      const next3 = jest.fn();

      middleware({ user: adminUser }, {}, next1);
      expect(next1).toHaveBeenCalled();

      middleware({ user: superAdminRoleUser }, {}, next2);
      expect(next2).toHaveBeenCalled();

      middleware({ user: superAdminFlagUser }, {}, next3);
      expect(next3).toHaveBeenCalled();
    });

    it('authorize("admin") strictly rejects manager, tenant, and technician', () => {
      const middleware = authorize('admin');
      const next = jest.fn();

      expect(() => middleware({ user: managerUser }, {}, next)).toThrow(AppError);
      expect(() => middleware({ user: tenantUser }, {}, next)).toThrow(AppError);
      expect(() => middleware({ user: technicianUser }, {}, next)).toThrow(AppError);
      expect(next).not.toHaveBeenCalled();
    });

    it('authorize("manager", "admin") permits manager, admin, and super_admin', () => {
      const middleware = authorize('manager', 'admin');
      const nextManager = jest.fn();
      const nextAdmin = jest.fn();
      const nextSuper = jest.fn();

      middleware({ user: managerUser }, {}, nextManager);
      expect(nextManager).toHaveBeenCalled();

      middleware({ user: adminUser }, {}, nextAdmin);
      expect(nextAdmin).toHaveBeenCalled();

      middleware({ user: superAdminRoleUser }, {}, nextSuper);
      expect(nextSuper).toHaveBeenCalled();
    });

    it('authorize("manager", "admin") strictly rejects tenant and technician', () => {
      const middleware = authorize('manager', 'admin');
      const next = jest.fn();

      expect(() => middleware({ user: tenantUser }, {}, next)).toThrow(AppError);
      expect(() => middleware({ user: technicianUser }, {}, next)).toThrow(AppError);
      expect(next).not.toHaveBeenCalled();
    });

    it('authorize("technician") preserves least privilege and rejects super_admin and manager', () => {
      const middleware = authorize('technician');
      const nextTech = jest.fn();
      const nextSuper = jest.fn();
      const nextMgr = jest.fn();

      middleware({ user: technicianUser }, {}, nextTech);
      expect(nextTech).toHaveBeenCalled();

      expect(() => middleware({ user: superAdminRoleUser }, {}, nextSuper)).toThrow(AppError);
      expect(() => middleware({ user: managerUser }, {}, nextMgr)).toThrow(AppError);
    });

    it('superAdminOnly permits super_admin and rejects regular admin', () => {
      const nextSuper = jest.fn();
      const nextAdmin = jest.fn();

      superAdminOnly({ user: superAdminRoleUser }, {}, nextSuper);
      expect(nextSuper).toHaveBeenCalled();

      expect(() => superAdminOnly({ user: adminUser }, {}, nextAdmin)).toThrow(AppError);
      expect(nextAdmin).not.toHaveBeenCalled();
    });

    it('authenticate hydrations derive role and isSuperAdmin strictly from DB User document (ignoring req.body tampering)', async () => {
      const mockDbUser = {
        _id: new mongoose.Types.ObjectId(),
        role: 'tenant',
        isSuperAdmin: false,
        isActive: true,
        tokenVersion: 1,
        email: 'tenant@test.com'
      };
      const origFindById = User.findById;
      User.findById = jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(mockDbUser)
        })
      });

      try {
        const token = generateToken(mockDbUser._id.toString(), 'tenant', 1);
        const req = {
          headers: { authorization: `Bearer ${token}` },
          body: { isSuperAdmin: true, role: 'super_admin' }, // Attacker body manipulation
        };
        const next = jest.fn();

        await authenticate(req, {}, next);
        expect(next).toHaveBeenCalled();
        expect(req.user.role).toBe('tenant');
        expect(req.user.isSuperAdmin).toBe(false);
      } finally {
        User.findById = origFindById;
      }
    });

    it('rejects stale token when tokenVersion has been incremented upon demotion or revocation', async () => {
      const mockDbUser = {
        _id: new mongoose.Types.ObjectId(),
        role: 'tenant',
        isSuperAdmin: false,
        isActive: true,
        tokenVersion: 2, // Incremented version in DB!
        email: 'demoted@test.com'
      };
      const origFindById = User.findById;
      User.findById = jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(mockDbUser)
        })
      });

      try {
        const staleToken = generateToken(mockDbUser._id.toString(), 'admin', 1); // Old tokenVersion 1
        const req = {
          headers: { authorization: `Bearer ${staleToken}` }
        };
        const next = jest.fn();

        await authenticate(req, {}, next);
        expect(next).toHaveBeenCalledWith(expect.objectContaining({
          message: expect.stringContaining('Session has expired or was revoked'),
          statusCode: 401
        }));
      } finally {
        User.findById = origFindById;
      }
    });

    it('rejects forged token with invalid signature with 401', async () => {
      const forgedToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VySWQiOiIxMjM0NTYiLCJyb2xlIjoic3VwZXJfYWRtaW4ifQ.forged_signature_invalid';
      const req = {
        headers: { authorization: `Bearer ${forgedToken}` }
      };
      const next = jest.fn();

      await authenticate(req, {}, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining('Invalid or expired token'),
        statusCode: 401
      }));
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 2. VULN-4E-09: Verification History Authorization Guard
  // ─────────────────────────────────────────────────────────────────────────────
  describe('VULN-4E-09: verifyEntityVerificationAccess()', () => {
    const adminUser = { userId: new mongoose.Types.ObjectId().toString(), role: 'admin' };
    const superAdminUser = { userId: new mongoose.Types.ObjectId().toString(), role: 'super_admin', isSuperAdmin: true };
    const tenantUser = { userId: new mongoose.Types.ObjectId().toString(), role: 'tenant', email: 'tenant@test.com' };
    const otherTenantId = new mongoose.Types.ObjectId().toString();
    const managerUser = { userId: new mongoose.Types.ObjectId().toString(), role: 'manager' };
    const technicianUser = { userId: new mongoose.Types.ObjectId().toString(), role: 'technician' };

    it('grants full administrative access to admin and super_admin', async () => {
      const anyEntityId = new mongoose.Types.ObjectId().toString();
      await expect(verifyEntityVerificationAccess({ user: adminUser }, 'TENANT', anyEntityId)).resolves.toBe(true);
      await expect(verifyEntityVerificationAccess({ user: superAdminUser }, 'PROPERTY', anyEntityId)).resolves.toBe(true);
    });

    it('denies verification history access to technician and regular user', async () => {
      const anyEntityId = new mongoose.Types.ObjectId().toString();
      await expect(verifyEntityVerificationAccess({ user: technicianUser }, 'TENANT', anyEntityId))
        .rejects.toThrow('Forbidden: Access denied to verification history');
      await expect(verifyEntityVerificationAccess({ user: { role: 'user', userId: '123' } }, 'PROPERTY', anyEntityId))
        .rejects.toThrow('Forbidden: Access denied to verification history');
    });

    it('permits tenant to access their own user verification history', async () => {
      await expect(verifyEntityVerificationAccess({ user: tenantUser }, 'TENANT', tenantUser.userId))
        .resolves.toBe(true);
    });

    it('strictly forbids tenant from querying another tenant verification history', async () => {
      // Mock Tenant model to return null for foreign tenant ID
      const Tenant = (await import('../../src/models/Tenant.js')).default;
      const originalExists = Tenant.exists;
      Tenant.exists = jest.fn().mockResolvedValue(false);

      try {
        await expect(verifyEntityVerificationAccess({ user: tenantUser }, 'TENANT', otherTenantId))
          .rejects.toThrow('Forbidden: You can only access your own verification records');
      } finally {
        Tenant.exists = originalExists;
      }
    });

    it('strictly forbids tenant from querying property or manager verification history', async () => {
      const propId = new mongoose.Types.ObjectId().toString();
      await expect(verifyEntityVerificationAccess({ user: tenantUser }, 'PROPERTY', propId))
        .rejects.toThrow('Forbidden: Access denied to this verification record');
      await expect(verifyEntityVerificationAccess({ user: tenantUser }, 'MANAGER', propId))
        .rejects.toThrow('Forbidden: Access denied to this verification record');
    });

    it('strictly rejects unauthenticated callers with 401', async () => {
      await expect(verifyEntityVerificationAccess({}, 'TENANT', otherTenantId))
        .rejects.toThrow('Unauthorized access');
    });

    it('verificationService.getHistoryByEntity throws 403 when caller is omitted or null (fail-closed)', async () => {
      const entityId = new mongoose.Types.ObjectId().toString();
      await expect(verificationService.getHistoryByEntity('TENANT', entityId))
        .rejects.toThrow('Caller context is required to access entity verification data');
      await expect(verificationService.getHistoryByEntity('TENANT', entityId, null))
        .rejects.toThrow('Caller context is required to access entity verification data');
    });

    it('verificationService.getLatestByEntity throws 403 when caller is omitted or null (fail-closed)', async () => {
      const entityId = new mongoose.Types.ObjectId().toString();
      await expect(verificationService.getLatestByEntity('TENANT', entityId))
        .rejects.toThrow('Caller context is required to access entity verification data');
      await expect(verificationService.getLatestByEntity('TENANT', entityId, null))
        .rejects.toThrow('Caller context is required to access entity verification data');
    });

    it('verificationService.getHistoryByEntity permits trusted internal caller (isInternal: true)', async () => {
      const entityId = new mongoose.Types.ObjectId().toString();
      const origFind = verificationRepository.findHistoryByEntity;
      verificationRepository.findHistoryByEntity = jest.fn().mockResolvedValue([{ _id: 'rec1' }]);

      try {
        const res = await verificationService.getHistoryByEntity('TENANT', entityId, { isInternal: true });
        expect(res).toEqual([{ _id: 'rec1' }]);
      } finally {
        verificationRepository.findHistoryByEntity = origFind;
      }
    });

    it('verificationService.getLatestByEntity permits trusted system caller (role: system)', async () => {
      const entityId = new mongoose.Types.ObjectId().toString();
      const origFind = verificationRepository.findLatestByEntity;
      verificationRepository.findLatestByEntity = jest.fn().mockResolvedValue({ _id: 'rec1' });

      try {
        const res = await verificationService.getLatestByEntity('TENANT', entityId, { role: 'system' });
        expect(res).toEqual({ _id: 'rec1' });
      } finally {
        verificationRepository.findLatestByEntity = origFind;
      }
    });

    it('verificationService.getHistoryByEntity rejects tenant caller querying another tenant history with 403', async () => {
      const foreignTenantId = new mongoose.Types.ObjectId().toString();
      const tenantCaller = { role: 'tenant', userId: new mongoose.Types.ObjectId().toString(), email: 'tenant@test.com' };

      const Tenant = (await import('../../src/models/Tenant.js')).default;
      const originalExists = Tenant.exists;
      Tenant.exists = jest.fn().mockResolvedValue(false);

      try {
        await expect(verificationService.getHistoryByEntity('TENANT', foreignTenantId, tenantCaller))
          .rejects.toThrow('Forbidden: You can only access your own verification records');
      } finally {
        Tenant.exists = originalExists;
      }
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 3. VULN-4E-11: Lease Manager-Sign Authoritative Validation
  // ─────────────────────────────────────────────────────────────────────────────
  describe('VULN-4E-11: Lease Manager-Sign Authorization (managerSignLease)', () => {
    const assignedManagerId = new mongoose.Types.ObjectId();
    const rivalManagerId = new mongoose.Types.ObjectId();
    const propertyId = new mongoose.Types.ObjectId();
    const leaseId = new mongoose.Types.ObjectId();

    let Lease;
    let Property;
    let Tenant;
    let originalLeaseFindById;
    let originalPropertyFindById;
    let originalTenantFindById;

    beforeAll(async () => {
      Lease = (await import('../../src/models/Lease.js')).default;
      Property = (await import('../../src/models/Property.js')).default;
      Tenant = (await import('../../src/models/Tenant.js')).default;
      originalLeaseFindById = Lease.findById;
      originalPropertyFindById = Property.findById;
      originalTenantFindById = Tenant.findById;
      Tenant.findById = jest.fn().mockResolvedValue(null);
    });

    afterAll(() => {
      Lease.findById = originalLeaseFindById;
      Property.findById = originalPropertyFindById;
      Tenant.findById = originalTenantFindById;
    });

    it('strictly rejects counter-signature when property.manager is null (no short-circuit bypass)', async () => {
      const mockLease = {
        _id: leaseId,
        property: propertyId,
        signature: 'tenant_sig_base64',
        signedBy: 'John Tenant',
        signedAt: new Date(),
        status: 'pending',
      };
      const mockProperty = {
        _id: propertyId,
        manager: null, // Null manager!
        owner: new mongoose.Types.ObjectId(), // Different owner
      };

      Lease.findById = jest.fn().mockResolvedValue(mockLease);
      Property.findById = jest.fn().mockResolvedValue(mockProperty);

      const req = {
        params: { id: leaseId.toString() },
        body: { signature: 'mgr_sig', signatureType: 'draw', signedBy: 'Manager Dave' },
        user: { userId: rivalManagerId.toString(), role: 'manager' },
      };
      const res = {};

      await expect(managerSignLease(req, res)).rejects.toThrow(
        'You are not authorized to counter-sign leases for this property'
      );
      // Ensure lease signature was not modified
      expect(mockLease.managerSignature).toBeUndefined();
      expect(mockLease.managerSignedBy).toBeUndefined();
    });

    it('strictly rejects rival manager from signing lease of another manager property', async () => {
      const mockLease = {
        _id: leaseId,
        property: propertyId,
        signature: 'tenant_sig_base64',
        signedBy: 'John Tenant',
        signedAt: new Date(),
        status: 'pending',
      };
      const mockProperty = {
        _id: propertyId,
        manager: assignedManagerId, // Assigned to Manager A
        owner: new mongoose.Types.ObjectId(),
      };

      Lease.findById = jest.fn().mockResolvedValue(mockLease);
      Property.findById = jest.fn().mockResolvedValue(mockProperty);

      // Rival Manager B tries to sign
      const req = {
        params: { id: leaseId.toString() },
        body: { signature: 'mgr_sig', signatureType: 'draw', signedBy: 'Rival Manager' },
        user: { userId: rivalManagerId.toString(), role: 'manager' },
      };
      const res = {};

      await expect(managerSignLease(req, res)).rejects.toThrow(
        'You are not authorized to counter-sign leases for this property'
      );
      expect(mockLease.managerSignature).toBeUndefined();
    });

    it('strictly rejects tenant or technician from invoking manager-sign', async () => {
      const mockLease = {
        _id: leaseId,
        property: propertyId,
        signature: 'tenant_sig_base64',
        signedBy: 'John Tenant',
        signedAt: new Date(),
        status: 'pending',
      };
      const mockProperty = {
        _id: propertyId,
        manager: assignedManagerId,
      };

      Lease.findById = jest.fn().mockResolvedValue(mockLease);
      Property.findById = jest.fn().mockResolvedValue(mockProperty);

      const req = {
        params: { id: leaseId.toString() },
        body: { signature: 'hacked_sig', signatureType: 'draw', signedBy: 'Attacker' },
        user: { userId: new mongoose.Types.ObjectId().toString(), role: 'tenant' },
      };
      const res = {};

      await expect(managerSignLease(req, res)).rejects.toThrow(
        'You are not authorized to counter-sign leases for this property'
      );
    });

    it('requires tenant signature before manager can counter-sign', async () => {
      const mockLease = {
        _id: leaseId,
        property: propertyId,
        signature: null, // Tenant has not signed yet!
        signedBy: null,
        signedAt: null,
        status: 'pending',
      };
      const mockProperty = {
        _id: propertyId,
        manager: assignedManagerId,
        owner: assignedManagerId,
      };

      Lease.findById = jest.fn().mockResolvedValue(mockLease);
      Property.findById = jest.fn().mockResolvedValue(mockProperty);

      const req = {
        params: { id: leaseId.toString() },
        body: { signature: 'mgr_sig', signatureType: 'draw', signedBy: 'Assigned Manager' },
        user: { userId: assignedManagerId.toString(), role: 'manager' },
      };
      const res = {};

      await expect(managerSignLease(req, res)).rejects.toThrow(
        'Tenant must sign the lease agreement before manager counter-signature.'
      );
    });

    it('permits property owner with role manager to counter-sign when property.manager is null (200 OK)', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const mockLease = {
        _id: leaseId,
        property: propertyId,
        signature: 'tenant_sig',
        signedBy: 'Jane Tenant',
        signedAt: new Date(),
        startDate: new Date(Date.now() - 86400000), // past date
        status: 'pending',
        save: jest.fn().mockResolvedValue(true),
      };
      const mockProperty = {
        _id: propertyId,
        manager: null,
        owner: ownerId,
      };

      Lease.findById = jest.fn().mockResolvedValue(mockLease);
      Property.findById = jest.fn().mockResolvedValue(mockProperty);
      Property.findByIdAndUpdate = jest.fn().mockResolvedValue(true);

      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (d) => { resJson = d; } };
        }
      };

      const req = {
        params: { id: leaseId.toString() },
        body: { signature: 'owner_mgr_sig', signatureType: 'draw', signedBy: 'Owner Landlord' },
        user: { userId: ownerId.toString(), role: 'manager', firstName: 'Owner', lastName: 'Landlord' },
      };

      await managerSignLease(req, res);
      expect(resJson.success).toBe(true);
      expect(mockLease.managerSignature).toBe('owner_mgr_sig');
      expect(mockLease.managerSignedBy).toBe('Owner Landlord');
    });

    it('rejects property owner with role tenant (not manager) from counter-signing with 403', async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const mockLease = {
        _id: leaseId,
        property: propertyId,
        signature: 'tenant_sig',
        signedBy: 'Jane Tenant',
        signedAt: new Date(),
        status: 'pending',
      };
      const mockProperty = {
        _id: propertyId,
        manager: null,
        owner: ownerId,
      };

      Lease.findById = jest.fn().mockResolvedValue(mockLease);
      Property.findById = jest.fn().mockResolvedValue(mockProperty);

      const req = {
        params: { id: leaseId.toString() },
        body: { signature: 'sig', signedBy: 'Owner' },
        user: { userId: ownerId.toString(), role: 'tenant' }, // Tenant role, not manager!
      };
      const res = {};

      await expect(managerSignLease(req, res)).rejects.toThrow(
        'You are not authorized to counter-sign leases for this property'
      );
      expect(mockLease.managerSignature).toBeUndefined();
    });

    it('rejects former reassigned manager and permits newly assigned manager', async () => {
      const formerManagerId = new mongoose.Types.ObjectId();
      const newManagerId = new mongoose.Types.ObjectId();
      const mockLease = {
        _id: leaseId,
        property: propertyId,
        signature: 'tenant_sig',
        signedBy: 'Jane Tenant',
        signedAt: new Date(),
        startDate: new Date(Date.now() - 86400000),
        status: 'pending',
        save: jest.fn().mockResolvedValue(true),
      };
      const mockProperty = {
        _id: propertyId,
        manager: newManagerId, // Reassigned to newManagerId!
        owner: new mongoose.Types.ObjectId(),
      };

      Lease.findById = jest.fn().mockResolvedValue(mockLease);
      Property.findById = jest.fn().mockResolvedValue(mockProperty);
      Property.findByIdAndUpdate = jest.fn().mockResolvedValue(true);

      // 1. Former manager attempts to sign -> rejected with 403
      const reqFormer = {
        params: { id: leaseId.toString() },
        body: { signature: 'former_sig', signedBy: 'Former Manager' },
        user: { userId: formerManagerId.toString(), role: 'manager' },
      };
      await expect(managerSignLease(reqFormer, {})).rejects.toThrow(
        'You are not authorized to counter-sign leases for this property'
      );
      expect(mockLease.managerSignature).toBeUndefined();

      // 2. Newly assigned manager signs -> 200 OK
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (d) => { resJson = d; } };
        }
      };
      const reqNew = {
        params: { id: leaseId.toString() },
        body: { signature: 'new_sig', signedBy: 'New Manager' },
        user: { userId: newManagerId.toString(), role: 'manager' },
      };
      await managerSignLease(reqNew, res);
      expect(resJson.success).toBe(true);
      expect(mockLease.managerSignature).toBe('new_sig');
    });

    it('fails closed with 404 when property associated with lease is missing', async () => {
      const mockLease = {
        _id: leaseId,
        property: propertyId,
        signature: 'tenant_sig',
        signedBy: 'Jane Tenant',
        signedAt: new Date(),
        status: 'pending',
      };

      Lease.findById = jest.fn().mockResolvedValue(mockLease);
      Property.findById = jest.fn().mockResolvedValue(null); // Property missing!

      const req = {
        params: { id: leaseId.toString() },
        body: { signature: 'sig', signedBy: 'Manager' },
        user: { userId: assignedManagerId.toString(), role: 'manager' },
      };

      await expect(managerSignLease(req, {})).rejects.toThrow(
        'Property associated with this lease not found'
      );
    });

    it('permits super_admin to counter-sign lease even when property.manager is null (200 OK)', async () => {
      const mockLease = {
        _id: leaseId,
        property: propertyId,
        signature: 'tenant_sig',
        signedBy: 'Jane Tenant',
        signedAt: new Date(),
        startDate: new Date(Date.now() - 86400000),
        status: 'pending',
        save: jest.fn().mockResolvedValue(true),
      };
      const mockProperty = {
        _id: propertyId,
        manager: null,
        owner: new mongoose.Types.ObjectId(),
      };

      Lease.findById = jest.fn().mockResolvedValue(mockLease);
      Property.findById = jest.fn().mockResolvedValue(mockProperty);
      Property.findByIdAndUpdate = jest.fn().mockResolvedValue(true);

      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (d) => { resJson = d; } };
        }
      };
      const req = {
        params: { id: leaseId.toString() },
        body: { signature: 'super_sig', signedBy: 'Super Admin' },
        user: { userId: new mongoose.Types.ObjectId().toString(), role: 'super_admin', isSuperAdmin: true },
      };

      await managerSignLease(req, res);
      expect(resJson.success).toBe(true);
      expect(mockLease.managerSignature).toBe('super_sig');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 4. Supplementary: Maintenance Upload Pre-Middleware Authorization Guard
  // ─────────────────────────────────────────────────────────────────────────────
  describe('Maintenance Upload Pre-Middleware Guard (authorizeTicketUploadAccess)', () => {
    it('rejects invalid ticket ID format with 400 before Multer stream parsing', async () => {
      const req = { params: { id: 'invalid-non-oid-format' }, user: { role: 'admin' } };
      const next = jest.fn();

      await authorizeTicketUploadAccess(req, {}, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining('Invalid maintenance ticket ID format'),
        statusCode: 400
      }));
    });

    it('rejects non-existent ticket with 404 before Multer stream parsing', async () => {
      const nonExistentId = new mongoose.Types.ObjectId().toString();
      const Maintenance = (await import('../../src/models/Maintenance.js')).default;
      const originalFindById = Maintenance.findById;
      Maintenance.findById = jest.fn().mockResolvedValue(null);

      try {
        const req = { params: { id: nonExistentId }, user: { role: 'admin' } };
        const next = jest.fn();

        await authorizeTicketUploadAccess(req, {}, next);
        expect(next).toHaveBeenCalledWith(expect.objectContaining({
          message: expect.stringContaining('Maintenance request not found'),
          statusCode: 404
        }));
      } finally {
        Maintenance.findById = originalFindById;
      }
    });

    it('attaches req.ticket and calls next() when caller is authorized', async () => {
      const ticketId = new mongoose.Types.ObjectId();
      const mockTicket = {
        _id: ticketId,
        property: new mongoose.Types.ObjectId(),
        tenant: new mongoose.Types.ObjectId(),
      };

      const Maintenance = (await import('../../src/models/Maintenance.js')).default;
      const originalFindById = Maintenance.findById;
      Maintenance.findById = jest.fn().mockResolvedValue(mockTicket);

      try {
        const req = {
          params: { id: ticketId.toString() },
          user: { role: 'admin', isSuperAdmin: true }
        };
        const next = jest.fn();

        await authorizeTicketUploadAccess(req, {}, next);
        expect(req.ticket).toBe(mockTicket);
        expect(next).toHaveBeenCalledWith();
      } finally {
        Maintenance.findById = originalFindById;
      }
    });
  });
});
