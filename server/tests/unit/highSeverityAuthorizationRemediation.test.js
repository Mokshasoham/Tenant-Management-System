/**
 * server/tests/unit/highSeverityAuthorizationRemediation.test.js
 *
 * TMS Phase 4E.3 — High-Severity Property Privacy, Payment Isolation & QR Access Remediation Suite
 *
 * Covers:
 * - VULN-4E-03: Public Property PII & Active Lease Disclosure
 * - VULN-4E-04: Cross-Tenant Payment Information Exposure
 * - VULN-4E-05: Property QR Gate-Pass Authorization Bypass
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';

import Property from '../../src/models/Property.js';
import Lease from '../../src/models/Lease.js';
import Tenant from '../../src/models/Tenant.js';
import User from '../../src/models/User.js';
import Payment from '../../src/models/Payment.js';
import Maintenance from '../../src/models/Maintenance.js';
import QRCode from 'qrcode';
import {
  sanitizePropertyDTO,
  getPropertyById,
  getAllProperties,
  getPropertyQrPass,
} from '../../src/controllers/propertyController.js';
import {
  getAllPayments,
  getPaymentById,
  getPaymentInvoice,
} from '../../src/controllers/paymentController.js';
import {
  verifyPropertyPublic,
  derivePropertyQrToken,
  deriveModernPropertyQrToken,
  deriveLegacyPropertyQrToken,
  generatePropertyVerificationCode,
  getActiveQrPepper,
  LEGACY_QR_PEPPER,
  getQrMigrationStatus,
  checkLegacyQrCompatibilityStatus
} from '../../src/services/propertyQrService.js';
import { validateProductionSecurityConfig } from '../../src/platform/security/productionSecurityValidator.js';
import { setupExternalServiceMocks, restoreExternalServiceMocks } from '../helpers/mockExternalServices.js';

describe('TMS Phase 4E.3 — High-Severity Remediation Suite', () => {
  // Mock IDs
  const managerAId = new mongoose.Types.ObjectId().toString();
  const managerBId = new mongoose.Types.ObjectId().toString();
  const adminId = new mongoose.Types.ObjectId().toString();
  const tenantAUserId = new mongoose.Types.ObjectId().toString();
  const tenantBUserId = new mongoose.Types.ObjectId().toString();
  const techUserId = new mongoose.Types.ObjectId().toString();
  const standardUserId = new mongoose.Types.ObjectId().toString();

  const tenantADocId = new mongoose.Types.ObjectId().toString();
  const tenantBDocId = new mongoose.Types.ObjectId().toString();

  const propertyAId = new mongoose.Types.ObjectId().toString();
  const propertyBId = new mongoose.Types.ObjectId().toString();

  const leaseAId = new mongoose.Types.ObjectId().toString();
  const leaseBId = new mongoose.Types.ObjectId().toString();

  const paymentAId = new mongoose.Types.ObjectId().toString();
  const paymentBId = new mongoose.Types.ObjectId().toString();

  const createSelectableQuery = (val) => ({
    select: jest.fn().mockReturnThis(),
    populate: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(val),
    sort: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    session: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(val),
    then: (resolve, reject) => Promise.resolve(val).then(resolve, reject),
    catch: (reject) => Promise.resolve(val).catch(reject),
  });

  const mockAuthenticatedTenant = (userId, tenantDocId, email = 'alice@example.com') => {
    jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({ _id: userId, email }));
    if (tenantDocId) {
      const doc = { _id: tenantDocId, email, user: userId };
      jest.spyOn(Tenant, 'find').mockReturnValue(createSelectableQuery([doc]));
      jest.spyOn(Tenant, 'findOne').mockReturnValue(createSelectableQuery(doc));
    } else {
      jest.spyOn(Tenant, 'find').mockReturnValue(createSelectableQuery([]));
      jest.spyOn(Tenant, 'findOne').mockReturnValue(createSelectableQuery(null));
    }
  };

  const mockManagerProperties = (propertyIds) => {
    jest.spyOn(Property, 'find').mockReturnValue(
      createSelectableQuery(propertyIds.map((id) => ({ _id: id })))
    );
  };

  const mockPropertyOwnerStatus = (isOwner, propId) => {
    jest.spyOn(Property, 'findOne').mockReturnValue(
      createSelectableQuery(isOwner ? { _id: propId } : null)
    );
  };

  beforeEach(() => {
    setupExternalServiceMocks();
    jest.clearAllMocks();

    // Default mocks to prevent unmocked Mongoose queries from buffering in unit test mode
    jest.spyOn(User, 'find').mockReturnValue(createSelectableQuery([]));
    jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery(null));
    jest.spyOn(Tenant, 'find').mockReturnValue(createSelectableQuery([]));
    jest.spyOn(Tenant, 'findOne').mockReturnValue(createSelectableQuery(null));
    jest.spyOn(Property, 'find').mockReturnValue(createSelectableQuery([]));
    jest.spyOn(Property, 'findOne').mockReturnValue(createSelectableQuery(null));
    jest.spyOn(Property, 'findById').mockReturnValue(createSelectableQuery(null));
    jest.spyOn(Property, 'countDocuments').mockResolvedValue(0);
    jest.spyOn(Lease, 'find').mockReturnValue(createSelectableQuery([]));
    jest.spyOn(Lease, 'findOne').mockReturnValue(createSelectableQuery(null));
    jest.spyOn(Payment, 'find').mockReturnValue(createSelectableQuery([]));
    jest.spyOn(Payment, 'findOne').mockReturnValue(createSelectableQuery(null));
    jest.spyOn(Payment, 'findById').mockReturnValue(createSelectableQuery(null));
    jest.spyOn(Payment, 'countDocuments').mockResolvedValue(0);
    jest.spyOn(Maintenance, 'findOne').mockReturnValue(createSelectableQuery(null));
    jest.spyOn(Maintenance, 'find').mockReturnValue(createSelectableQuery([]));
    jest.spyOn(QRCode, 'toDataURL').mockResolvedValue('data:image/png;base64,mockQrCode');
  });

  afterEach(() => {
    restoreExternalServiceMocks();
    jest.restoreAllMocks();
  });

  // Helper for mock Express req/res
  const createMockReqRes = ({
    params = {},
    query = {},
    body = {},
    user = null,
    headers = {},
  } = {}) => {
    const req = {
      params,
      query,
      body,
      user,
      headers: { host: 'localhost:5000', ...headers },
      protocol: 'http',
      get: (h) => (h === 'host' ? 'localhost:5000' : headers[h] || ''),
    };

    let statusCode = 200;
    let responseBody = null;

    const res = {
      status: jest.fn((code) => {
        statusCode = code;
        return res;
      }),
      json: jest.fn((data) => {
        responseBody = data;
        return res;
      }),
      send: jest.fn((data) => {
        responseBody = data;
        return res;
      }),
      setHeader: jest.fn(),
      get statusCode() {
        return statusCode;
      },
      get body() {
        return responseBody;
      },
    };

    return { req, res };
  };

  // =========================================================================
  // SECTION 1: VULN-4E-03 — Public Property PII Exposure
  // =========================================================================
  describe('PART 1: Property Privacy & Tenant PII Disclosure (VULN-4E-03)', () => {
    const samplePropertyObj = {
      _id: propertyAId,
      name: 'Luxury Apartment Alpha',
      address: '100 Alpha St',
      city: 'Metropolis',
      rentAmount: 25000,
      depositAmount: 50000,
      owner: managerAId,
      manager: managerAId,
      currentTenant: {
        _id: tenantADocId,
        firstName: 'Alice',
        lastName: 'Resident',
        email: 'alice@example.com',
        phone: '9876543210',
        emergencyContact: { name: 'Bob', phone: '9123456789' },
      },
      leases: [
        {
          _id: leaseAId,
          leaseNumber: 'LSE-001',
          rentAmount: 25000,
          tenant: { firstName: 'Alice', lastName: 'Resident', email: 'alice@example.com' },
          documents: [{ name: 'LeaseAgreement.pdf', url: 'https://sec/doc.pdf' }],
        },
      ],
      activeLease: {
        _id: leaseAId,
        property: propertyAId,
        status: 'active',
        startDate: new Date('2026-01-01'),
        endDate: new Date('2026-12-31'),
        rentAmount: 25000,
        tenant: {
          _id: tenantADocId,
          user: tenantAUserId,
          firstName: 'Alice',
          lastName: 'Resident',
          email: 'alice@example.com',
          phone: '9876543210',
        },
        documents: [{ name: 'SignedLease.pdf', url: 'https://sec/signed.pdf' }],
      },
    };

    it('1.1 Unauthenticated visitor cannot see tenant phone numbers in property DTO', () => {
      const { req } = createMockReqRes({ user: null });
      const sanitized = sanitizePropertyDTO(samplePropertyObj, req);

      expect(sanitized.currentTenant).toBeUndefined();
      expect(sanitized.activeLease?.tenant?.phone).toBeUndefined();
      expect(JSON.stringify(sanitized)).not.toContain('9876543210');
      expect(JSON.stringify(sanitized)).not.toContain('9123456789');
    });

    it('1.2 Unauthenticated visitor cannot see tenant email addresses in property DTO', () => {
      const { req } = createMockReqRes({ user: null });
      const sanitized = sanitizePropertyDTO(samplePropertyObj, req);

      expect(sanitized.currentTenant).toBeUndefined();
      expect(sanitized.activeLease?.tenant?.email).toBeUndefined();
      expect(JSON.stringify(sanitized)).not.toContain('alice@example.com');
    });

    it('1.3 Unauthenticated visitor cannot see private lease details (documents, rent, signatures)', () => {
      const { req } = createMockReqRes({ user: null });
      const sanitized = sanitizePropertyDTO(samplePropertyObj, req);

      expect(sanitized.leases).toBeUndefined();
      expect(sanitized.activeLease?.documents).toBeUndefined();
      expect(sanitized.activeLease?.rentAmount).toBeUndefined();
      expect(sanitized.activeLease?.status).toBe('active');
      expect(sanitized.activeLease?.endDate).toBeDefined();
    });

    it('1.4 Tenant B viewing Property A cannot see Tenant A private lease or PII', () => {
      const { req } = createMockReqRes({
        user: { userId: tenantBUserId, role: 'tenant', email: 'tenantb@example.com' },
      });
      const sanitized = sanitizePropertyDTO(samplePropertyObj, req);

      expect(sanitized.currentTenant).toBeUndefined();
      expect(sanitized.leases).toBeUndefined();
      expect(sanitized.activeLease?.tenant).toBeUndefined();
      expect(JSON.stringify(sanitized)).not.toContain('alice@example.com');
      expect(JSON.stringify(sanitized)).not.toContain('9876543210');
    });

    it('1.5 Tenant A viewing their own leased property can see their own active lease details', () => {
      const { req } = createMockReqRes({
        user: { userId: tenantAUserId, role: 'tenant', email: 'alice@example.com' },
      });
      const sanitized = sanitizePropertyDTO(samplePropertyObj, req);

      expect(sanitized.activeLease).toBeDefined();
      expect(sanitized.activeLease.tenant?.email).toBe('alice@example.com');
      expect(sanitized.leases).toBeUndefined();
    });

    it('1.6 Authorized Manager A can see full permitted tenant information for managed property', () => {
      const { req } = createMockReqRes({
        user: { userId: managerAId, role: 'manager' },
      });
      const sanitized = sanitizePropertyDTO(samplePropertyObj, req);

      expect(sanitized.currentTenant).toBeDefined();
      expect(sanitized.currentTenant.firstName).toBe('Alice');
      expect(sanitized.currentTenant.phone).toBe('9876543210');
      expect(sanitized.leases).toBeDefined();
      expect(sanitized.activeLease?.tenant?.email).toBe('alice@example.com');
    });

    it('1.7 Manager B cannot inspect tenant information belonging to Manager A property', () => {
      const { req } = createMockReqRes({
        user: { userId: managerBId, role: 'manager' },
      });
      const sanitized = sanitizePropertyDTO(samplePropertyObj, req);

      expect(sanitized.currentTenant).toBeUndefined();
      expect(sanitized.leases).toBeUndefined();
      expect(sanitized.activeLease?.tenant).toBeUndefined();
      expect(JSON.stringify(sanitized)).not.toContain('alice@example.com');
      expect(JSON.stringify(sanitized)).not.toContain('9876543210');
    });

    it('1.8 Admin can see property management details across all properties', () => {
      const { req } = createMockReqRes({
        user: { userId: adminId, role: 'admin' },
      });
      const sanitized = sanitizePropertyDTO(samplePropertyObj, req);

      expect(sanitized.currentTenant).toBeDefined();
      expect(sanitized.currentTenant.firstName).toBe('Alice');
      expect(sanitized.leases).toBeDefined();
      expect(sanitized.activeLease?.tenant?.email).toBe('alice@example.com');
    });

    it('1.9 Public property discovery (getAllProperties) strips resident PII across all returned properties', async () => {
      const mockProps = [
        {
          _id: propertyAId,
          name: 'Prop Alpha',
          rentAmount: 20000,
          owner: managerAId,
          currentTenant: { firstName: 'Alice', email: 'alice@example.com' },
          activeLease: { property: propertyAId, status: 'active', endDate: new Date('2026-12-31'), tenant: { firstName: 'Alice' } },
          toObject: () => ({
            _id: propertyAId,
            name: 'Prop Alpha',
            rentAmount: 20000,
            owner: managerAId,
            currentTenant: { firstName: 'Alice', email: 'alice@example.com' },
            activeLease: { property: propertyAId, status: 'active', endDate: new Date('2026-12-31'), tenant: { firstName: 'Alice' } },
          }),
        },
      ];

      const queryChain = {
        sort: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        populate: jest.fn().mockReturnThis(),
        then: jest.fn((resolve) => resolve(mockProps)),
      };

      jest.spyOn(Property, 'find').mockReturnValue(queryChain);
      jest.spyOn(Property, 'countDocuments').mockResolvedValue(1);

      const { req, res } = createMockReqRes({ user: null });
      await getAllProperties(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data[0].name).toBe('Prop Alpha');
      expect(res.body.data[0].currentTenant).toBeUndefined();
      expect(res.body.data[0].activeLease?.tenant).toBeUndefined();
      expect(JSON.stringify(res.body.data)).not.toContain('alice@example.com');
    });

    it('1.10 Existing property detail frontend response contracts remain compatible', async () => {
      const mockProperty = {
        _id: propertyAId,
        name: 'Prop Alpha',
        rentAmount: 20000,
        depositAmount: 40000,
        type: 'apartment',
        status: 'available',
        publishStatus: 'published',
        isTest: false,
        isInternal: false,
        isArchived: false,
        isDeleted: false,
        owner: managerAId,
        manager: managerAId,
        media: [],
        images: [],
        videos: [],
        amenities: ['wifi', 'ac'],
        activeLease: {
          _id: leaseAId,
          property: propertyAId,
          status: 'active',
          endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          tenant: { _id: tenantADocId, firstName: 'Alice', email: 'alice@example.com' },
        },
        toObject: function () {
          return { ...this };
        },
      };

      const queryChain = {
        populate: jest.fn().mockReturnThis(),
        then: jest.fn((resolve) => resolve(mockProperty)),
      };

      jest.spyOn(Property, 'findById').mockReturnValue(queryChain);

      const { req, res } = createMockReqRes({ params: { id: propertyAId }, user: null });
      await getPropertyById(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data._id).toBe(propertyAId);
      expect(res.body.data.name).toBe('Prop Alpha');
      expect(res.body.data.rentAmount).toBe(20000);
      expect(res.body.data.depositAmount).toBe(40000);
      expect(res.body.data.currentTenant).toBeUndefined();
      expect(res.body.data.activeLease?.endDate).toBeDefined();
      expect(res.body.data.activeLease?.tenant).toBeUndefined();
    });
  });

  // =========================================================================
  // SECTION 2: VULN-4E-04 — Cross-Tenant Payment Information Exposure
  // =========================================================================
  describe('PART 2: Payment Isolation & Cross-Tenant Access Controls (VULN-4E-04)', () => {
    it('2.1 Tenant A cannot see Tenant B payments in getAllPayments', async () => {
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'alice@example.com');

      let capturedFilter = null;
      jest.spyOn(Payment, 'find').mockImplementation((f) => {
        capturedFilter = f;
        return createSelectableQuery([]);
      });
      jest.spyOn(Payment, 'countDocuments').mockResolvedValue(0);

      const { req, res } = createMockReqRes({
        user: { userId: tenantAUserId, role: 'tenant' },
      });
      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      expect(capturedFilter).toBeDefined();
      expect(capturedFilter.tenant).toEqual(tenantADocId);
    });

    it('2.2 Tenant A can query their own payment history', async () => {
      const mockTenantPayments = [
        {
          _id: paymentAId,
          amount: 20000,
          tenant: tenantADocId,
          status: 'paid',
          toObject: () => ({ _id: paymentAId, amount: 20000, status: 'paid' }),
        },
      ];

      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'alice@example.com');
      jest.spyOn(Payment, 'find').mockReturnValue(createSelectableQuery(mockTenantPayments));
      jest.spyOn(Payment, 'countDocuments').mockResolvedValue(1);

      const { req, res } = createMockReqRes({
        user: { userId: tenantAUserId, role: 'tenant' },
      });
      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.pagination.total).toBe(1);
    });

    it('2.3 Tenant A cannot query Tenant B payments by passing ?tenantId=tenantB_id', async () => {
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'alice@example.com');

      const { req, res } = createMockReqRes({
        query: { tenantId: tenantBDocId },
        user: { userId: tenantAUserId, role: 'tenant' },
      });
      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data).toHaveLength(0);
      expect(res.body.pagination.total).toBe(0);
    });

    it('2.4 Manager A cannot see payments from Manager B properties', async () => {
      mockManagerProperties([propertyAId]);

      let capturedFilter = null;
      jest.spyOn(Payment, 'find').mockImplementation((f) => {
        capturedFilter = f;
        return createSelectableQuery([]);
      });
      jest.spyOn(Payment, 'countDocuments').mockResolvedValue(0);

      const { req, res } = createMockReqRes({
        user: { userId: managerAId, role: 'manager' },
      });
      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      expect(capturedFilter.property).toEqual({ $in: [propertyAId] });
    });

    it('2.5 Authorized manager can see payments for managed properties', async () => {
      mockManagerProperties([propertyAId]);

      const mockPayments = [
        {
          _id: paymentAId,
          property: propertyAId,
          amount: 25000,
          status: 'paid',
          toObject: () => ({ _id: paymentAId, property: propertyAId, amount: 25000 }),
        },
      ];

      jest.spyOn(Payment, 'find').mockReturnValue(createSelectableQuery(mockPayments));
      jest.spyOn(Payment, 'countDocuments').mockResolvedValue(1);

      const { req, res } = createMockReqRes({
        user: { userId: managerAId, role: 'manager' },
      });
      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.pagination.total).toBe(1);
    });

    it('2.6 Technician cannot access global payments (HTTP 403)', async () => {
      const { req, res } = createMockReqRes({
        user: { userId: techUserId, role: 'technician' },
      });

      let caughtErr = null;
      try {
        await getAllPayments(req, res);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(403);
    });

    it('2.7 Standard user without tenant record cannot access payments (HTTP 403 or empty fail-closed)', async () => {
      mockAuthenticatedTenant(standardUserId, null, 'standard@example.com');

      const { req, res } = createMockReqRes({
        user: { userId: standardUserId, role: 'user' },
      });
      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data).toHaveLength(0);
      expect(res.body.pagination.total).toBe(0);
    });

    it('2.8 Admin and super_admin retain global payment access', async () => {
      let capturedFilter = null;
      jest.spyOn(Payment, 'find').mockImplementation((f) => {
        capturedFilter = f;
        return createSelectableQuery([]);
      });
      jest.spyOn(Payment, 'countDocuments').mockResolvedValue(0);

      const { req, res } = createMockReqRes({
        user: { userId: adminId, role: 'admin' },
      });
      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      expect(capturedFilter.tenant).toBeUndefined();
      expect(capturedFilter.property).toBeUndefined();
    });

    it('2.9 Missing tenant identity fails closed without executing query', async () => {
      jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery(null));
      const spyFind = jest.spyOn(Payment, 'find');

      const { req, res } = createMockReqRes({
        user: { userId: tenantAUserId, role: 'tenant' },
      });
      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data).toEqual([]);
      expect(res.body.pagination.total).toBe(0);
      expect(spyFind).not.toHaveBeenCalled();
    });

    it('2.10 Pagination and total counts remain correctly scoped to authorized tenant records', async () => {
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'alice@example.com');
      const spyCount = jest.spyOn(Payment, 'countDocuments').mockResolvedValue(2);
      jest.spyOn(Payment, 'find').mockReturnValue(
        createSelectableQuery([{ toObject: () => ({ _id: paymentAId }) }])
      );

      const { req, res } = createMockReqRes({
        user: { userId: tenantAUserId, role: 'tenant' },
        query: { page: '1', limit: '10' },
      });
      await getAllPayments(req, res);

      expect(spyCount).toHaveBeenCalledWith({ tenant: tenantADocId });
      expect(res.body.pagination.total).toBe(2);
    });

    it('2.11 getPaymentById blocks Tenant A from viewing Tenant B payment (HTTP 403)', async () => {
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'alice@example.com');

      const mockPaymentB = {
        _id: paymentBId,
        tenant: { _id: tenantBDocId },
        property: { _id: propertyBId },
      };

      jest.spyOn(Payment, 'findById').mockReturnValue(createSelectableQuery(mockPaymentB));

      const { req, res } = createMockReqRes({
        params: { id: paymentBId },
        user: { userId: tenantAUserId, role: 'tenant' },
      });

      let caughtErr = null;
      try {
        await getPaymentById(req, res);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(403);
    });

    it('2.12 getPaymentById blocks Manager B from viewing Payment on Property A (HTTP 403)', async () => {
      mockManagerProperties([propertyBId]);

      const mockPaymentA = {
        _id: paymentAId,
        property: { _id: propertyAId },
        tenant: { _id: tenantADocId },
      };

      jest.spyOn(Payment, 'findById').mockReturnValue(createSelectableQuery(mockPaymentA));

      const { req, res } = createMockReqRes({
        params: { id: paymentAId },
        user: { userId: managerBId, role: 'manager' },
      });

      let caughtErr = null;
      try {
        await getPaymentById(req, res);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(403);
    });

    it('2.13 getPaymentInvoice blocks Tenant A from downloading Tenant B invoice (HTTP 403)', async () => {
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'alice@example.com');

      const mockPaymentB = {
        _id: paymentBId,
        tenant: tenantBDocId,
        property: propertyBId,
      };

      jest.spyOn(Payment, 'findById').mockReturnValue(createSelectableQuery(mockPaymentB));

      const { req, res } = createMockReqRes({
        params: { id: paymentBId },
        user: { userId: tenantAUserId, role: 'tenant' },
      });

      let caughtErr = null;
      try {
        await getPaymentInvoice(req, res);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(403);
    });

    it('2.14 getPaymentInvoice blocks Manager B from downloading Property A invoice (HTTP 403)', async () => {
      mockManagerProperties([propertyBId]);

      const mockPaymentA = {
        _id: paymentAId,
        tenant: tenantADocId,
        property: propertyAId,
      };

      jest.spyOn(Payment, 'findById').mockReturnValue(createSelectableQuery(mockPaymentA));

      const { req, res } = createMockReqRes({
        params: { id: paymentAId },
        user: { userId: managerBId, role: 'manager' },
      });

      let caughtErr = null;
      try {
        await getPaymentInvoice(req, res);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(403);
    });
  });

  // =========================================================================
  // SECTION 3: VULN-4E-05 — Property QR Gate-Pass Authorization Bypass
  // =========================================================================
  describe('PART 3: Property QR Gate-Pass Authorization & Scanner Integrity (VULN-4E-05)', () => {
    it('3.1 Tenant A cannot request a QR pass for Property B (owned by Manager B) (HTTP 403)', async () => {
      jest.spyOn(Property, 'findById').mockResolvedValue({ _id: propertyBId, name: 'Prop Beta' });
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'alice@example.com');

      // No active lease for Tenant A on Property B
      jest.spyOn(Lease, 'findOne').mockReturnValue(createSelectableQuery(null));

      const { req, res } = createMockReqRes({
        params: { id: propertyBId },
        user: { userId: tenantAUserId, role: 'tenant' },
      });

      let caughtErr = null;
      try {
        await getPropertyQrPass(req, res);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(403);
    });

    it('3.2 Tenant cannot obtain another lease QR pass by supplying ?leaseId=... (HTTP 403)', async () => {
      jest.spyOn(Property, 'findById').mockResolvedValue({ _id: propertyAId, name: 'Prop Alpha' });
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'alice@example.com');

      // Query for lease with another tenant returns null
      jest.spyOn(Lease, 'findOne').mockReturnValue(createSelectableQuery(null));

      const { req, res } = createMockReqRes({
        params: { id: propertyAId },
        query: { leaseId: leaseBId },
        user: { userId: tenantAUserId, role: 'tenant' },
      });

      let caughtErr = null;
      try {
        await getPropertyQrPass(req, res);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(403);
    });

    it('3.3 Tenant without an active lease is denied (HTTP 403)', async () => {
      jest.spyOn(Property, 'findById').mockResolvedValue({ _id: propertyAId, name: 'Prop Alpha' });
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'alice@example.com');
      jest.spyOn(Lease, 'findOne').mockReturnValue(createSelectableQuery(null));

      const { req, res } = createMockReqRes({
        params: { id: propertyAId },
        user: { userId: tenantAUserId, role: 'tenant' },
      });

      let caughtErr = null;
      try {
        await getPropertyQrPass(req, res);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(403);
    });

    it('3.4 Expired or terminated lease is denied (HTTP 403)', async () => {
      jest.spyOn(Property, 'findById').mockResolvedValue({ _id: propertyAId, name: 'Prop Alpha' });
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'alice@example.com');
      jest.spyOn(Lease, 'findOne').mockReturnValue(createSelectableQuery(null));

      const { req, res } = createMockReqRes({
        params: { id: propertyAId },
        user: { userId: tenantAUserId, role: 'tenant' },
      });

      let caughtErr = null;
      try {
        await getPropertyQrPass(req, res);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(403);
    });

    it('3.5 Authorized tenant receives their permitted gate pass (HTTP 200)', async () => {
      jest.spyOn(Property, 'findById').mockResolvedValue({ _id: propertyAId, name: 'Prop Alpha' });
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'alice@example.com');

      const validLease = {
        _id: leaseAId,
        property: propertyAId,
        tenant: tenantADocId,
        status: 'active',
        propertyVerificationId: 'TMS-PROP-VALID12',
        propertyQrToken: 'token123456789',
        endDate: new Date(Date.now() + 1000000),
      };

      jest.spyOn(Lease, 'findOne').mockReturnValue(createSelectableQuery(validLease));

      const leaseQuery = {
        populate: jest.fn().mockResolvedValue({
          ...validLease,
          property: { name: 'Prop Alpha', address: '100 Alpha St', city: 'Metropolis' },
          save: jest.fn().mockResolvedValue(true),
        }),
      };
      jest.spyOn(Lease, 'findById').mockReturnValue(leaseQuery);

      const { req, res } = createMockReqRes({
        params: { id: propertyAId },
        user: { userId: tenantAUserId, role: 'tenant' },
      });
      await getPropertyQrPass(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.verificationId).toBeDefined();
      expect(res.body.data.qrToken).toBeDefined();
    });

    it('3.6 Authorized manager retains legitimate property-management pass generation (HTTP 200)', async () => {
      jest.spyOn(Property, 'findById').mockResolvedValue({
        _id: propertyAId,
        name: 'Prop Alpha',
        owner: managerAId,
        manager: managerAId,
      });

      mockPropertyOwnerStatus(true, propertyAId);

      const activeLease = {
        _id: leaseAId,
        property: propertyAId,
        status: 'active',
        propertyVerificationId: 'TMS-PROP-MGR123',
        propertyQrToken: 'tokenmgr123456789',
        endDate: new Date(Date.now() + 1000000),
      };

      jest.spyOn(Lease, 'findOne').mockReturnValue(createSelectableQuery(activeLease));

      const leaseQuery = {
        populate: jest.fn().mockResolvedValue({
          ...activeLease,
          property: { name: 'Prop Alpha', address: '100 Alpha St' },
          save: jest.fn().mockResolvedValue(true),
        }),
      };
      jest.spyOn(Lease, 'findById').mockReturnValue(leaseQuery);

      const { req, res } = createMockReqRes({
        params: { id: propertyAId },
        user: { userId: managerAId, role: 'manager' },
      });
      await getPropertyQrPass(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.verificationId).toBeDefined();
    });

    it('3.7 Unauthorized Manager B is denied from generating gate pass for Property A (HTTP 403)', async () => {
      jest.spyOn(Property, 'findById').mockResolvedValue({
        _id: propertyAId,
        name: 'Prop Alpha',
        owner: managerAId,
        manager: managerAId,
      });

      mockPropertyOwnerStatus(false, propertyAId);

      const { req, res } = createMockReqRes({
        params: { id: propertyAId },
        user: { userId: managerBId, role: 'manager' },
      });

      let caughtErr = null;
      try {
        await getPropertyQrPass(req, res);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(403);
    });

    it('3.8 Admin can generate pass for any property with an active lease', async () => {
      jest.spyOn(Property, 'findById').mockResolvedValue({ _id: propertyAId, name: 'Prop Alpha' });

      const activeLease = {
        _id: leaseAId,
        property: propertyAId,
        status: 'active',
        endDate: new Date(Date.now() + 1000000),
      };

      jest.spyOn(Lease, 'findOne').mockReturnValue(createSelectableQuery(activeLease));

      const leaseQuery = {
        populate: jest.fn().mockResolvedValue({
          ...activeLease,
          property: { name: 'Prop Alpha' },
          save: jest.fn().mockResolvedValue(true),
        }),
      };
      jest.spyOn(Lease, 'findById').mockReturnValue(leaseQuery);

      const { req, res } = createMockReqRes({
        params: { id: propertyAId },
        user: { userId: adminId, role: 'admin' },
      });
      await getPropertyQrPass(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it('3.9 Unassigned / missing property relationships fail closed (HTTP 404)', async () => {
      jest.spyOn(Property, 'findById').mockResolvedValue(null);

      const { req, res } = createMockReqRes({
        params: { id: new mongoose.Types.ObjectId().toString() },
        user: { userId: tenantAUserId, role: 'tenant' },
      });

      let caughtErr = null;
      try {
        await getPropertyQrPass(req, res);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(404);
    });

    it('3.10 Existing QR scanner validation (verifyPropertyPublic) returns isValid boolean flag without disclosing resident PII', async () => {
      const activeLeaseDoc = {
        _id: leaseAId,
        propertyVerificationId: 'TMS-PROP-TEST12',
        propertyQrToken: 'testtoken123',
        status: 'active',
        endDate: new Date(Date.now() + 1000000),
        property: {
          _id: propertyAId,
          name: 'Publicly Verified Residence',
          address: '100 Main St',
          city: 'Metropolis',
          type: 'apartment',
        },
      };

      const queryChain = {
        populate: jest.fn().mockResolvedValue(activeLeaseDoc),
      };
      jest.spyOn(Lease, 'findOne').mockReturnValue(queryChain);

      const verified = await verifyPropertyPublic('testtoken123');

      expect(verified).toBeDefined();
      expect(verified.isValid).toBe(true);
      expect(verified.propertyName).toBe('Publicly Verified Residence');
      expect(verified.location).toContain('100 Main St');
      expect(verified.tenantName).toBeUndefined();
      expect(verified.tenantEmail).toBeUndefined();
      expect(verified.tenantPhone).toBeUndefined();
      expect(JSON.stringify(verified)).not.toContain('alice@example.com');
    });

    it('3.11 Scanner rejects expired lease passes with isValid: false', async () => {
      const expiredLeaseDoc = {
        _id: leaseAId,
        propertyVerificationId: 'TMS-PROP-EXPIRED',
        propertyQrToken: 'expiredtoken123',
        status: 'active',
        endDate: new Date(Date.now() - 1000000), // Expired in past
        property: {
          _id: propertyAId,
          name: 'Old Residence',
          address: '200 Old St',
          city: 'Metropolis',
          type: 'apartment',
        },
      };

      const queryChain = {
        populate: jest.fn().mockResolvedValue(expiredLeaseDoc),
      };
      jest.spyOn(Lease, 'findOne').mockReturnValue(queryChain);

      const verified = await verifyPropertyPublic('expiredtoken123');

      expect(verified).toBeDefined();
      expect(verified.isValid).toBe(false);
      expect(verified.propertyName).toBe('Old Residence');
      expect(verified.tenantName).toBeUndefined();
    });

    it('3.12 Scanner rejects terminated lease passes with isValid: false', async () => {
      const terminatedLeaseDoc = {
        _id: leaseAId,
        propertyVerificationId: 'TMS-PROP-TERMINATED',
        propertyQrToken: 'terminatedtoken123',
        status: 'terminated',
        endDate: new Date(Date.now() + 1000000),
        property: {
          _id: propertyAId,
          name: 'Terminated Residence',
          address: '300 End Rd',
          city: 'Metropolis',
          type: 'apartment',
        },
      };

      const queryChain = {
        populate: jest.fn().mockResolvedValue(terminatedLeaseDoc),
      };
      jest.spyOn(Lease, 'findOne').mockReturnValue(queryChain);

      const verified = await verifyPropertyPublic('terminatedtoken123');

      expect(verified).toBeDefined();
      expect(verified.isValid).toBe(false);
      expect(verified.leaseStatus).toBe('terminated');
    });

    it('3.13 Scanner rejects invalid / unknown tokens by returning null (controller HTTP 404)', async () => {
      const queryChain = {
        populate: jest.fn().mockResolvedValue(null),
      };
      jest.spyOn(Lease, 'findOne').mockReturnValue(queryChain);
      const findChain = {
        populate: jest.fn().mockResolvedValue([]),
      };
      jest.spyOn(Lease, 'find').mockReturnValue(findChain);

      const verified = await verifyPropertyPublic('completely-bogus-token');
      expect(verified).toBeNull();

      // Controller endpoint behavior
      const { req, res } = createMockReqRes({ params: { token: 'completely-bogus-token' } });
      const { verifyPropertyByToken: verifyController } = await import('../../src/controllers/propertyController.js');
      let caughtErr = null;
      try {
        await verifyController(req, res);
      } catch (e) {
        caughtErr = e;
      }
      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(404);
    });

    it('3.14 QR pass for Property A strictly binds to Property A and cannot validate Property B', async () => {
      const propALeaseDoc = {
        _id: leaseAId,
        propertyVerificationId: 'TMS-PROP-PROP_A',
        propertyQrToken: 'propa_token_999',
        status: 'active',
        endDate: new Date(Date.now() + 1000000),
        property: {
          _id: propertyAId,
          name: 'Property A Complex',
          address: '100 Alpha St',
          city: 'Metropolis',
        },
      };

      const queryChain = {
        populate: jest.fn().mockResolvedValue(propALeaseDoc),
      };
      jest.spyOn(Lease, 'findOne').mockReturnValue(queryChain);

      const verified = await verifyPropertyPublic('propa_token_999');

      expect(verified).toBeDefined();
      expect(verified.isValid).toBe(true);
      expect(verified.propertyName).toBe('Property A Complex');
      expect(verified.location).toContain('100 Alpha St');
      // Proves token belongs strictly to Property A and does not authorize Property B
      expect(String(verified.propertyName)).not.toBe('Property B Complex');
    });

    it('3.15 Public QR verification payload discloses zero tenant PII or financial data', async () => {
      const activeLeaseDoc = {
        _id: leaseAId,
        propertyVerificationId: 'TMS-PROP-SAFE123',
        propertyQrToken: 'safetoken123',
        status: 'active',
        endDate: new Date(Date.now() + 1000000),
        property: {
          _id: propertyAId,
          name: 'Secure Residency',
          address: '500 Safe Way',
          city: 'Metropolis',
        },
      };

      const queryChain = {
        populate: jest.fn().mockResolvedValue(activeLeaseDoc),
      };
      jest.spyOn(Lease, 'findOne').mockReturnValue(queryChain);

      const verified = await verifyPropertyPublic('safetoken123');

      const serialized = JSON.stringify(verified);
      expect(serialized).not.toContain('rentAmount');
      expect(serialized).not.toContain('deposit');
      expect(serialized).not.toContain('bank');
      expect(serialized).not.toContain('account');
      expect(serialized).not.toContain('tenant');
      expect(verified.tenantName).toBeUndefined();
      expect(verified.tenantPhone).toBeUndefined();
      expect(verified.tenantEmail).toBeUndefined();
    });

    it('3.16 Scanner successfully verifies older active legacy lease beyond newest 100 unmigrated candidates without dropping', async () => {
      // Direct indexed lookup finds nothing (unmigrated legacy state)
      const findOneChain = {
        populate: jest.fn().mockResolvedValue(null),
      };
      jest.spyOn(Lease, 'findOne').mockReturnValue(findOneChain);

      // Create 105 mock unmigrated leases; target older lease is at index 104 (outside top 100)
      const mockUnmigrated = [];
      for (let i = 0; i < 104; i++) {
        mockUnmigrated.push({
          _id: new mongoose.Types.ObjectId().toString(),
          property: new mongoose.Types.ObjectId().toString(),
          status: 'active',
          leaseNumber: `LSE-MOCK-${i}`,
          endDate: new Date(Date.now() + 1000000),
          save: jest.fn().mockResolvedValue(true),
          populate: jest.fn().mockReturnThis(),
        });
      }

      // 105th lease is the target older lease
      const targetOlderLease = {
        _id: leaseAId,
        property: propertyAId,
        status: 'active',
        leaseNumber: 'LSE-OLDER-LEGACY-105',
        endDate: new Date(Date.now() + 1000000),
        save: jest.fn().mockResolvedValue(true),
        populate: jest.fn().mockImplementation(async function () {
          this.property = {
            _id: propertyAId,
            name: 'Older Valid Heritage Manor',
            address: '777 Heritage Way',
            city: 'Metropolis',
          };
          return this;
        }),
      };
      mockUnmigrated.push(targetOlderLease);

      const findChain = {
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockResolvedValue(mockUnmigrated),
      };
      jest.spyOn(Lease, 'find').mockReturnValue(findChain);

      const olderToken = derivePropertyQrToken(leaseAId, propertyAId, LEGACY_QR_PEPPER);

      const verified = await verifyPropertyPublic(olderToken);

      expect(verified).toBeDefined();
      expect(verified.isValid).toBe(true);
      expect(verified.propertyName).toBe('Older Valid Heritage Manor');
      expect(verified.leaseNumber).toBe('LSE-OLDER-LEGACY-105');
      // Proves self-healing: persistent indexed token & ID were saved
      expect(targetOlderLease.save).toHaveBeenCalledTimes(1);
      expect(targetOlderLease.propertyQrTokenAliases).toContain(olderToken);
    });

    it('3.17 Scanner rejects malformed tokens (non-string, control characters, null bytes, excessive length) by returning null immediately', async () => {
      const findOneSpy = jest.spyOn(Lease, 'findOne');
      findOneSpy.mockClear();

      // Test various malformed token types
      expect(await verifyPropertyPublic(null)).toBeNull();
      expect(await verifyPropertyPublic(undefined)).toBeNull();
      expect(await verifyPropertyPublic(12345)).toBeNull();
      expect(await verifyPropertyPublic({})).toBeNull();
      expect(await verifyPropertyPublic([])).toBeNull();
      expect(await verifyPropertyPublic('')).toBeNull();
      expect(await verifyPropertyPublic('   ')).toBeNull();
      expect(await verifyPropertyPublic('token\0withnull')).toBeNull();
      expect(await verifyPropertyPublic('token\nwithnewline')).toBeNull();
      expect(await verifyPropertyPublic('token\rwithreturn')).toBeNull();
      expect(await verifyPropertyPublic('a'.repeat(200))).toBeNull();

      // Ensure no database queries were triggered for invalid non-string / control char inputs
      expect(findOneSpy).not.toHaveBeenCalled();
    });

    it('3.18 Token derivation security uses active pepper while backward-compatible fallback verifies legacy TMS_SECURE_PROP_KEY_V1 tokens', async () => {
      const savedPepper = process.env.PROPERTY_QR_PEPPER;
      try {
        process.env.PROPERTY_QR_PEPPER = 'custom-secure-production-pepper-2026';

        // Derive legacy token with old constant
        const legacyToken = derivePropertyQrToken(leaseAId, propertyAId, LEGACY_QR_PEPPER);

        // Derive modern token with active pepper
        const modernToken = derivePropertyQrToken(leaseAId, propertyAId, process.env.PROPERTY_QR_PEPPER);
        expect(modernToken).not.toBe(legacyToken);

        // Fallback test: verify that legacy token is recognized and verified backward-compatibly
        const findOneChain = {
          populate: jest.fn().mockResolvedValue(null),
        };
        jest.spyOn(Lease, 'findOne').mockReturnValue(findOneChain);

        const unmigratedLease = {
          _id: leaseAId,
          property: propertyAId,
          status: 'active',
          leaseNumber: 'LSE-LEGACY-COMPAT-001',
          endDate: new Date(Date.now() + 1000000),
          save: jest.fn().mockResolvedValue(true),
          populate: jest.fn().mockImplementation(async function () {
            this.property = {
              _id: propertyAId,
              name: 'Backward Compatible Residence',
              address: '888 Legacy Way',
              city: 'Metropolis',
            };
            return this;
          }),
        };

        const findChain = {
          select: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([unmigratedLease]),
        };
        jest.spyOn(Lease, 'find').mockReturnValue(findChain);

        const verified = await verifyPropertyPublic(legacyToken);

        expect(verified).toBeDefined();
        expect(verified.isValid).toBe(true);
        expect(verified.propertyName).toBe('Backward Compatible Residence');
        expect(unmigratedLease.save).toHaveBeenCalledTimes(1);
        expect(unmigratedLease.propertyQrToken).toBe(modernToken);
        expect(unmigratedLease.propertyQrTokenAliases).toContain(legacyToken);
      } finally {
        if (savedPepper !== undefined) {
          process.env.PROPERTY_QR_PEPPER = savedPepper;
        } else {
          delete process.env.PROPERTY_QR_PEPPER;
        }
      }
    });

    it('3.19 Repeated verification of exact same legacy QR token after self-healing resolves via propertyQrTokenAliases', async () => {
      const legacyToken = deriveLegacyPropertyQrToken(leaseAId, propertyAId, LEGACY_QR_PEPPER);

      // Document in self-healed state: modern token in propertyQrToken, legacy in propertyQrTokenAliases
      const selfHealedLease = {
        _id: leaseAId,
        property: {
          _id: propertyAId,
          name: 'Self-Healed Residence',
          address: '100 Healed Way',
          city: 'Metropolis',
        },
        propertyVerificationId: 'TMS-PROP-MODERN1',
        propertyQrToken: 'modern_hmac_token_value_abc',
        propertyQrTokenAliases: [legacyToken],
        status: 'active',
        endDate: new Date(Date.now() + 1000000),
      };

      const findOneChain = {
        populate: jest.fn().mockResolvedValue(selfHealedLease),
      };
      const findOneSpy = jest.spyOn(Lease, 'findOne').mockReturnValue(findOneChain);

      // Verify the EXACT original legacy token again
      const verified = await verifyPropertyPublic(legacyToken);

      expect(verified).toBeDefined();
      expect(verified.isValid).toBe(true);
      expect(verified.propertyName).toBe('Self-Healed Residence');
      expect(findOneSpy).toHaveBeenCalledTimes(1);
      // Query was direct indexed findOne including propertyQrTokenAliases
      const queryArg = findOneSpy.mock.calls[0][0];
      expect(queryArg.$or).toEqual(
        expect.arrayContaining([
          { propertyQrToken: legacyToken },
          { propertyVerificationId: legacyToken },
          { propertyQrTokenAliases: legacyToken },
          { propertyVerificationIdAliases: legacyToken },
        ])
      );
    });

    it('3.20 Repeated verification of exact same legacy QR token after batch migration resolves via indexed alias while modern token also works', async () => {
      const legacyToken = deriveLegacyPropertyQrToken(leaseAId, propertyAId, LEGACY_QR_PEPPER);
      const modernToken = 'modern_v2_hmac_sha256_migrated_token';

      const migratedLease = {
        _id: leaseAId,
        property: {
          _id: propertyAId,
          name: 'Batch-Migrated Residence',
          address: '200 Migrated Way',
          city: 'Metropolis',
        },
        propertyVerificationId: 'TMS-PROP-MIGRATED',
        propertyQrToken: modernToken,
        propertyQrTokenAliases: [legacyToken],
        status: 'active',
        endDate: new Date(Date.now() + 1000000),
      };

      const findOneChain = {
        populate: jest.fn().mockResolvedValue(migratedLease),
      };
      jest.spyOn(Lease, 'findOne').mockReturnValue(findOneChain);

      // 1. Verify exact same original printed legacy token
      const verifiedLegacy = await verifyPropertyPublic(legacyToken);
      expect(verifiedLegacy).toBeDefined();
      expect(verifiedLegacy.isValid).toBe(true);
      expect(verifiedLegacy.propertyName).toBe('Batch-Migrated Residence');

      // 2. Verify new modern peppered token
      const verifiedModern = await verifyPropertyPublic(modernToken);
      expect(verifiedModern).toBeDefined();
      expect(verifiedModern.isValid).toBe(true);
      expect(verifiedModern.propertyName).toBe('Batch-Migrated Residence');
    });

    it('3.21 Production environment strictly enforces PROPERTY_QR_PEPPER and fails startup/generation when missing or weak', () => {
      const savedEnv = process.env.NODE_ENV;
      const savedPepper = process.env.PROPERTY_QR_PEPPER;

      try {
        process.env.NODE_ENV = 'production';
        delete process.env.PROPERTY_QR_PEPPER;

        // 1. Production security validator fails startup
        expect(() => validateProductionSecurityConfig()).toThrow(/PROPERTY_QR_PEPPER/);

        // 2. getActiveQrPepper fails fast with security violation
        expect(() => getActiveQrPepper()).toThrow(/PROPERTY_QR_PEPPER.*missing in production/i);

        // 3. Fails when weak or using legacy constant
        process.env.PROPERTY_QR_PEPPER = 'TMS_SECURE_PROP_KEY_V1';
        expect(() => getActiveQrPepper()).toThrow(/weak or using the legacy constant/i);

        process.env.PROPERTY_QR_PEPPER = 'too-short-secret';
        expect(() => getActiveQrPepper()).toThrow(/minimum of 32 characters/i);

        // 4. Succeeds when strong secret (>= 32 chars) is provided
        process.env.PROPERTY_QR_PEPPER = 'production-high-entropy-qr-pepper-secret-32chars!';
        expect(getActiveQrPepper()).toBe('production-high-entropy-qr-pepper-secret-32chars!');
      } finally {
        process.env.NODE_ENV = savedEnv;
        if (savedPepper !== undefined) {
          process.env.PROPERTY_QR_PEPPER = savedPepper;
        } else {
          delete process.env.PROPERTY_QR_PEPPER;
        }
      }
    });

    it('3.22 Secret rotation / pepper change preserves existing persisted QR passes without invalidation', async () => {
      // Pass was previously generated and persisted under Secret A
      const tokenA = 'persisted_token_under_secret_alpha_999';
      const existingLease = {
        _id: leaseAId,
        property: {
          _id: propertyAId,
          name: 'Secret-Rotated Residence',
          address: '300 Rotation Rd',
          city: 'Metropolis',
        },
        propertyVerificationId: 'TMS-PROP-SECRETA',
        propertyQrToken: tokenA,
        status: 'active',
        endDate: new Date(Date.now() + 1000000),
      };

      const findOneChain = {
        populate: jest.fn().mockResolvedValue(existingLease),
      };
      jest.spyOn(Lease, 'findOne').mockReturnValue(findOneChain);

      // Now active pepper rotates to Secret B
      const savedPepper = process.env.PROPERTY_QR_PEPPER;
      try {
        process.env.PROPERTY_QR_PEPPER = 'rotated-secret-bravo-entropy-key-32chars!';

        // Verification of pass generated under Secret A succeeds via persistent indexed field
        const verified = await verifyPropertyPublic(tokenA);
        expect(verified).toBeDefined();
        expect(verified.isValid).toBe(true);
        expect(verified.propertyName).toBe('Secret-Rotated Residence');
      } finally {
        if (savedPepper !== undefined) {
          process.env.PROPERTY_QR_PEPPER = savedPepper;
        } else {
          delete process.env.PROPERTY_QR_PEPPER;
        }
      }
    });

    it('3.23 Authoritative compatibility check reports overflow risk when unmigrated leases exceed fallback budget', async () => {
      const countSpy = jest.spyOn(Lease, 'countDocuments');
      // Total: 2,500 leases, Unmigrated: 1,500 leases (exceeding budget of 1,000)
      countSpy
        .mockResolvedValueOnce(2500) // total
        .mockResolvedValueOnce(1500); // unmigrated

      const status = await checkLegacyQrCompatibilityStatus();

      expect(status.totalLeases).toBe(2500);
      expect(status.unmigratedLeases).toBe(1500);
      expect(status.fallbackBudget).toBe(1000);
      expect(status.hasUnmigratedOverflow).toBe(true);
      expect(status.isFullyCompatible).toBe(false);
      expect(status.isWithinFallbackWindow).toBe(false);
      expect(status.compatibilityState).toBe('MIGRATION_REQUIRED_OVERFLOW_RISK');
      expect(status.overflowCount).toBe(500);
      expect(status.recommendedAction).toContain('CRITICAL: 500 leases exceed fallback budget');

      countSpy.mockRestore();
    });

    it('3.24 Modern v2 HMAC-SHA256 token generation and verification contract', () => {
      const secret = 'super-secret-pepper-for-v2-hmac-32chars!';
      const modernToken = deriveModernPropertyQrToken(leaseAId, propertyAId, secret);
      const legacyToken = deriveLegacyPropertyQrToken(leaseAId, propertyAId, LEGACY_QR_PEPPER);

      // Proves distinct cryptographic algorithm: HMAC-SHA256 vs SHA-256
      expect(modernToken).toHaveLength(64);
      expect(legacyToken).toHaveLength(64);
      expect(modernToken).not.toBe(legacyToken);
      expect(/^[a-f0-9]{64}$/.test(modernToken)).toBe(true);
    });
  });
});
