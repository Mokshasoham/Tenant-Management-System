/**
 * server/tests/integration/highSeverityAuthorizationIntegration.test.js
 *
 * TMS Phase 4E.3 — High-Severity Authorization & Data Isolation Integration Suite
 *
 * Database-backed verification on local MongoDB Replica Set (rsTest / tms_test):
 * 1. Database & Topology Verification:
 *    - Connects exclusively to dedicated 'tms_test' via TEST_MONGODB_URI.
 *    - Confirms replica set topology ('rsTest').
 * 2. Property Privacy & Tenant PII Disclosure (VULN-4E-03):
 *    - Public visitors receive sanitized property DTO: currentTenant and leases stripped, activeLease PII stripped.
 *    - Unrelated Tenant B and rival Manager B cannot view Tenant A PII or private lease agreements.
 *    - Authorized Manager A and Admin receive full property management details.
 * 3. Cross-Tenant Payment Information Exposure (VULN-4E-04):
 *    - Tenant A querying getAllPayments receives ONLY Tenant A payments; zero Tenant B records.
 *    - Tenant A query ?tenantId=tenantB fails closed (empty set).
 *    - Tenant A getPaymentById / getPaymentInvoice for Payment B fails closed with 403 Forbidden.
 *    - Manager B querying getAllPayments receives ONLY Property B payments; zero Property A records.
 *    - Manager B getPaymentById / getPaymentInvoice for Payment A fails closed with 403 Forbidden.
 *    - Technician attempting payment queries or invoice access is rejected with 403 Forbidden.
 * 4. Property QR Gate-Pass Authorization Bypass (VULN-4E-05):
 *    - Tenant B requesting QR pass for Property A fails closed with 403 Forbidden.
 *    - Tenant supplying foreign leaseId fails closed with 403 Forbidden.
 *    - Expired/terminated lease requests fail closed with 403 Forbidden.
 *    - Authorized Tenant A and authorized Manager A successfully generate gate passes.
 *    - Unauthorized Manager B attempting gate pass generation on Property A fails closed with 403 Forbidden.
 *    - verifyPropertyPublic validates the generated token without disclosing resident PII.
 * 5. Strict Fixture Isolation & Complete Cleanup:
 *    - All fixtures tracked and purged in afterAll.
 */

import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';

jest.setTimeout(30000);

import mongoose from 'mongoose';
import User from '../../src/models/User.js';
import Property from '../../src/models/Property.js';
import Tenant from '../../src/models/Tenant.js';
import Lease from '../../src/models/Lease.js';
import Payment from '../../src/models/Payment.js';
import {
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
  getOrCreatePropertyQr,
  derivePropertyQrToken,
  deriveLegacyPropertyQrToken,
  deriveModernPropertyQrToken,
  checkLegacyQrCompatibilityStatus,
  LEGACY_QR_PEPPER,
  getQrMigrationStatus
} from '../../src/services/propertyQrService.js';
import { migrateLegacyQrTokens } from '../../scripts/migrateLegacyQrTokens.js';
import {
  handleReadiness,
  handleVerificationHealth,
  handleLiveness
} from '../../src/routes/healthRoutes.js';
import container from '../../src/platform/container.js';
import { getTestDatabaseConfig, safeConnectTestDb } from '../helpers/testDbGuard.js';
import { setupExternalServiceMocks, restoreExternalServiceMocks } from '../helpers/mockExternalServices.js';

const testDbConfig = getTestDatabaseConfig();
let hasRealMongo = false;
let isReplicaSet = false;

if (testDbConfig.canConnect) {
  const connResult = await safeConnectTestDb({ serverSelectionTimeoutMS: 5000 });
  hasRealMongo = connResult.connected;
  isReplicaSet = connResult.isReplicaSet;
}

const itReplicaSet = (hasRealMongo && isReplicaSet) ? it : it.skip;

describe('Phase 4E.3: High-Severity Authorization Integration Suite (Replica Set / tms_test)', () => {
  // Tracked fixture IDs for cleanup
  const createdUserIds = [];
  const createdPropertyIds = [];
  const createdTenantIds = [];
  const createdLeaseIds = [];
  const createdPaymentIds = [];

  let managerAUser, managerBUser, adminUser, technicianUser;
  let tenantAUser, tenantBUser;
  let tenantADoc, tenantBDoc;
  let propertyA, propertyB;
  let leaseA, leaseB, expiredLease;
  let paymentA, paymentB;

  // Mock Express Request / Response Helper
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

  beforeAll(async () => {
    setupExternalServiceMocks();

    if (!hasRealMongo || !isReplicaSet) {
      console.warn('[SKIP NOTICE] Replica set not available; database-backed integration tests will be skipped.');
      return;
    }

    // 1. Verify Topology and Database Name
    const adminDb = mongoose.connection.db.admin();
    const hello = await adminDb.command({ hello: 1 });
    expect(hello.setName).toBe('rsTest');
    expect(hello.isWritablePrimary).toBe(true);
    expect(mongoose.connection.db.databaseName).toBe('tms_test');

    const timestamp = Date.now();

    // 2. Create Users
    managerAUser = await User.create({
      firstName: 'Manager',
      lastName: 'Alpha',
      email: `mgr.alpha.${timestamp}@tms-test.local`,
      password: 'HashedPassword123!',
      role: 'manager',
      phone: '9876543210',
    });
    createdUserIds.push(managerAUser._id);

    managerBUser = await User.create({
      firstName: 'Manager',
      lastName: 'Beta',
      email: `mgr.beta.${timestamp}@tms-test.local`,
      password: 'HashedPassword123!',
      role: 'manager',
      phone: '9876543211',
    });
    createdUserIds.push(managerBUser._id);

    adminUser = await User.create({
      firstName: 'Admin',
      lastName: 'TMS',
      email: `admin.${timestamp}@tms-test.local`,
      password: 'HashedPassword123!',
      role: 'admin',
    });
    createdUserIds.push(adminUser._id);

    technicianUser = await User.create({
      firstName: 'Tech',
      lastName: 'Maintenance',
      email: `tech.${timestamp}@tms-test.local`,
      password: 'HashedPassword123!',
      role: 'technician',
    });
    createdUserIds.push(technicianUser._id);

    tenantAUser = await User.create({
      firstName: 'Alice',
      lastName: 'TenantA',
      email: `alice.tenant.${timestamp}@tms-test.local`,
      password: 'HashedPassword123!',
      role: 'tenant',
      phone: '9111111111',
    });
    createdUserIds.push(tenantAUser._id);

    tenantBUser = await User.create({
      firstName: 'Bob',
      lastName: 'TenantB',
      email: `bob.tenant.${timestamp}@tms-test.local`,
      password: 'HashedPassword123!',
      role: 'tenant',
      phone: '9222222222',
    });
    createdUserIds.push(tenantBUser._id);

    // 3. Create Tenant Documents
    tenantADoc = await Tenant.create({
      user: tenantAUser._id,
      firstName: 'Alice',
      lastName: 'TenantA',
      email: tenantAUser.email,
      phone: '9111111111',
      address: '100 Alpha Boulevard, Unit 1',
      managedBy: managerAUser._id,
      emergencyContact: { name: 'EmergencyContactA', phone: '9000000001' },
      status: 'active',
    });
    createdTenantIds.push(tenantADoc._id);

    tenantBDoc = await Tenant.create({
      user: tenantBUser._id,
      firstName: 'Bob',
      lastName: 'TenantB',
      email: tenantBUser.email,
      phone: '9222222222',
      address: '200 Beta Avenue, Unit 2',
      managedBy: managerBUser._id,
      emergencyContact: { name: 'EmergencyContactB', phone: '9000000002' },
      status: 'active',
    });
    createdTenantIds.push(tenantBDoc._id);

    // 4. Create Properties
    propertyA = await Property.create({
      name: `Property Alpha ${timestamp}`,
      address: '100 Alpha Boulevard',
      city: 'Metropolis',
      state: 'NY',
      zipCode: '10001',
      rentAmount: 30000,
      depositAmount: 60000,
      type: 'apartment',
      status: 'available',
      publishStatus: 'published',
      owner: managerAUser._id,
      manager: managerAUser._id,
      createdBy: managerAUser._id,
      currentTenant: tenantADoc._id,
    });
    createdPropertyIds.push(propertyA._id);

    propertyB = await Property.create({
      name: `Property Beta ${timestamp}`,
      address: '200 Beta Avenue',
      city: 'Gotham',
      state: 'NY',
      zipCode: '10002',
      rentAmount: 45000,
      depositAmount: 90000,
      type: 'villa',
      status: 'available',
      publishStatus: 'published',
      owner: managerBUser._id,
      manager: managerBUser._id,
      createdBy: managerBUser._id,
      currentTenant: tenantBDoc._id,
    });
    createdPropertyIds.push(propertyB._id);

    // 5. Create Leases
    const oneYearFromNow = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    const oneYearAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);

    leaseA = await Lease.create({
      leaseNumber: `LSE-A-${timestamp}`,
      property: propertyA._id,
      tenant: tenantADoc._id,
      startDate: new Date(),
      endDate: oneYearFromNow,
      rentAmount: 30000,
      depositAmount: 60000,
      status: 'active',
      createdBy: managerAUser._id,
      documents: [{ name: 'SecretLeaseAgreementA.pdf', url: 'https://storage.local/secA.pdf' }],
    });
    createdLeaseIds.push(leaseA._id);

    leaseB = await Lease.create({
      leaseNumber: `LSE-B-${timestamp}`,
      property: propertyB._id,
      tenant: tenantBDoc._id,
      startDate: new Date(),
      endDate: oneYearFromNow,
      rentAmount: 45000,
      depositAmount: 90000,
      status: 'active',
      createdBy: managerBUser._id,
      documents: [{ name: 'SecretLeaseAgreementB.pdf', url: 'https://storage.local/secB.pdf' }],
    });
    createdLeaseIds.push(leaseB._id);

    expiredLease = await Lease.create({
      leaseNumber: `LSE-EXP-${timestamp}`,
      property: propertyA._id,
      tenant: tenantADoc._id,
      startDate: oneYearAgo,
      endDate: yesterday,
      rentAmount: 28000,
      status: 'expired',
      createdBy: managerAUser._id,
    });
    createdLeaseIds.push(expiredLease._id);

    // Link active leases to properties
    propertyA.activeLease = leaseA._id;
    propertyA.leases = [leaseA._id, expiredLease._id];
    await propertyA.save();

    propertyB.activeLease = leaseB._id;
    propertyB.leases = [leaseB._id];
    await propertyB.save();

    // 6. Create Payments
    paymentA = await Payment.create({
      paymentNumber: `PAY-A-${timestamp}`,
      property: propertyA._id,
      lease: leaseA._id,
      tenant: tenantADoc._id,
      owner: managerAUser._id,
      amount: 30000,
      rentAmount: 30000,
      totalAmount: 30000,
      status: 'paid',
      paymentMethod: 'transfer',
      transactionDate: new Date(),
    });
    createdPaymentIds.push(paymentA._id);

    paymentB = await Payment.create({
      paymentNumber: `PAY-B-${timestamp}`,
      property: propertyB._id,
      lease: leaseB._id,
      tenant: tenantBDoc._id,
      owner: managerBUser._id,
      amount: 45000,
      rentAmount: 45000,
      totalAmount: 45000,
      status: 'paid',
      paymentMethod: 'card',
      transactionDate: new Date(),
    });
    createdPaymentIds.push(paymentB._id);
  });

  afterAll(async () => {
    try {
      if (hasRealMongo && isReplicaSet) {
        if (createdPaymentIds.length) await Payment.deleteMany({ _id: { $in: createdPaymentIds } });
        if (createdLeaseIds.length) await Lease.deleteMany({ _id: { $in: createdLeaseIds } });
        if (createdPropertyIds.length) await Property.deleteMany({ _id: { $in: createdPropertyIds } });
        if (createdTenantIds.length) await Tenant.deleteMany({ _id: { $in: createdTenantIds } });
        if (createdUserIds.length) await User.deleteMany({ _id: { $in: createdUserIds } });
      }
    } finally {
      restoreExternalServiceMocks();
    }
  });

  // =========================================================================
  // PART 1: Property Privacy & Tenant PII Disclosure (VULN-4E-03)
  // =========================================================================
  describe('Part 1: Property Privacy & Tenant PII Disclosure (VULN-4E-03)', () => {
    itReplicaSet('1.1 Public visitor querying property detail receives sanitized DTO without tenant PII', async () => {
      const { req, res } = createMockReqRes({
        params: { id: propertyA._id.toString() },
        user: null,
      });

      await getPropertyById(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      const prop = res.body.data;
      expect(prop._id.toString()).toBe(propertyA._id.toString());
      expect(prop.name).toBe(propertyA.name);

      // Verify tenant PII and leases are stripped
      expect(prop.currentTenant).toBeUndefined();
      expect(prop.leases).toBeUndefined();
      expect(prop.activeLease?.tenant).toBeUndefined();
      expect(prop.activeLease?.documents).toBeUndefined();

      // Availability metadata is preserved for booking date calculations
      expect(prop.activeLease?.status).toBe('active');
      expect(prop.activeLease?.endDate).toBeDefined();

      const rawJson = JSON.stringify(prop);
      expect(rawJson).not.toContain('Alice');
      expect(rawJson).not.toContain(tenantAUser.email);
      expect(rawJson).not.toContain('9111111111');
      expect(rawJson).not.toContain('EmergencyContactA');
    });

    itReplicaSet('1.2 Unrelated Tenant B querying Property A does not receive Tenant A private lease', async () => {
      const { req, res } = createMockReqRes({
        params: { id: propertyA._id.toString() },
        user: { userId: tenantBUser._id.toString(), role: 'tenant', email: tenantBUser.email },
      });

      await getPropertyById(req, res);

      expect(res.statusCode).toBe(200);
      const prop = res.body.data;
      expect(prop.currentTenant).toBeUndefined();
      expect(prop.leases).toBeUndefined();
      expect(prop.activeLease?.tenant).toBeUndefined();
      expect(JSON.stringify(prop)).not.toContain(tenantAUser.email);
    });

    itReplicaSet('1.3 Rival Manager B querying Property A does not receive Tenant A management data', async () => {
      const { req, res } = createMockReqRes({
        params: { id: propertyA._id.toString() },
        user: { userId: managerBUser._id.toString(), role: 'manager' },
      });

      await getPropertyById(req, res);

      expect(res.statusCode).toBe(200);
      const prop = res.body.data;
      expect(prop.currentTenant).toBeUndefined();
      expect(prop.leases).toBeUndefined();
      expect(prop.activeLease?.tenant).toBeUndefined();
      expect(JSON.stringify(prop)).not.toContain(tenantAUser.email);
    });

    itReplicaSet('1.4 Authorized Manager A querying Property A receives full management details', async () => {
      const { req, res } = createMockReqRes({
        params: { id: propertyA._id.toString() },
        user: { userId: managerAUser._id.toString(), role: 'manager' },
      });

      await getPropertyById(req, res);

      expect(res.statusCode).toBe(200);
      const prop = res.body.data;
      expect(prop.currentTenant).toBeDefined();
      expect(prop.currentTenant.firstName).toBe('Alice');
      expect(prop.leases).toBeDefined();
      expect(prop.activeLease?.tenant?.email).toBe(tenantAUser.email);
    });

    itReplicaSet('1.5 Public property discovery (getAllProperties) returns zero resident PII across records', async () => {
      const { req, res } = createMockReqRes({
        query: { isPublic: 'true', limit: '20' },
        user: null,
      });

      await getAllProperties(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.length).toBeGreaterThanOrEqual(2);

      for (const item of res.body.data) {
        expect(item.currentTenant).toBeUndefined();
        expect(item.leases).toBeUndefined();
        expect(item.activeLease?.tenant).toBeUndefined();
        const json = JSON.stringify(item);
        expect(json).not.toContain(tenantAUser.email);
        expect(json).not.toContain(tenantBUser.email);
      }
    });
  });

  // =========================================================================
  // PART 2: Cross-Tenant Payment Information Exposure (VULN-4E-04)
  // =========================================================================
  describe('Part 2: Cross-Tenant Payment Information Exposure (VULN-4E-04)', () => {
    itReplicaSet('2.1 Tenant A querying getAllPayments receives ONLY Tenant A payment', async () => {
      const { req, res } = createMockReqRes({
        user: { userId: tenantAUser._id.toString(), role: 'tenant' },
      });

      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.length).toBe(1);
      expect(res.body.data[0]._id.toString()).toBe(paymentA._id.toString());
      expect(res.body.data[0].amount).toBe(30000);

      // Verify zero Payment B leakage
      const raw = JSON.stringify(res.body.data);
      expect(raw).not.toContain(paymentB._id.toString());
      expect(raw).not.toContain('PAY-B-');
    });

    itReplicaSet('2.2 Tenant A querying ?tenantId=tenantB fails closed with 0 payments', async () => {
      const { req, res } = createMockReqRes({
        query: { tenantId: tenantBDoc._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant' },
      });

      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data).toHaveLength(0);
      expect(res.body.pagination.total).toBe(0);
    });

    itReplicaSet('2.3 Tenant A querying getPaymentById for Payment B fails closed with HTTP 403', async () => {
      const { req, res } = createMockReqRes({
        params: { id: paymentB._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant' },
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

    itReplicaSet('2.4 Tenant A requesting getPaymentInvoice for Payment B fails closed with HTTP 403', async () => {
      const { req, res } = createMockReqRes({
        params: { id: paymentB._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant' },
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

    itReplicaSet('2.5 Manager B querying getAllPayments receives ONLY Property B payment', async () => {
      const { req, res } = createMockReqRes({
        user: { userId: managerBUser._id.toString(), role: 'manager' },
      });

      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data.length).toBe(1);
      expect(res.body.data[0]._id.toString()).toBe(paymentB._id.toString());

      const raw = JSON.stringify(res.body.data);
      expect(raw).not.toContain(paymentA._id.toString());
      expect(raw).not.toContain('PAY-A-');
    });

    itReplicaSet('2.6 Manager B querying getPaymentById for Payment A fails closed with HTTP 403', async () => {
      const { req, res } = createMockReqRes({
        params: { id: paymentA._id.toString() },
        user: { userId: managerBUser._id.toString(), role: 'manager' },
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

    itReplicaSet('2.7 Manager B requesting getPaymentInvoice for Payment A fails closed with HTTP 403', async () => {
      const { req, res } = createMockReqRes({
        params: { id: paymentA._id.toString() },
        user: { userId: managerBUser._id.toString(), role: 'manager' },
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

    itReplicaSet('2.8 Technician querying payments is rejected with HTTP 403', async () => {
      const { req, res } = createMockReqRes({
        user: { userId: technicianUser._id.toString(), role: 'technician' },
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

    itReplicaSet('2.9 Admin querying getAllPayments retains global visibility', async () => {
      const { req, res } = createMockReqRes({
        user: { userId: adminUser._id.toString(), role: 'admin' },
      });

      await getAllPayments(req, res);

      expect(res.statusCode).toBe(200);
      const ids = res.body.data.map((p) => p._id.toString());
      expect(ids).toContain(paymentA._id.toString());
      expect(ids).toContain(paymentB._id.toString());
    });
  });

  // =========================================================================
  // PART 3: Property QR Gate-Pass Authorization Bypass (VULN-4E-05)
  // =========================================================================
  describe('Part 3: Property QR Gate-Pass Authorization Bypass (VULN-4E-05)', () => {
    itReplicaSet('3.1 Tenant B requesting QR pass for Property A is rejected with HTTP 403', async () => {
      const { req, res } = createMockReqRes({
        params: { id: propertyA._id.toString() },
        user: { userId: tenantBUser._id.toString(), role: 'tenant' },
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

    itReplicaSet('3.2 Tenant A supplying ?leaseId=leaseB._id is rejected with HTTP 403', async () => {
      const { req, res } = createMockReqRes({
        params: { id: propertyA._id.toString() },
        query: { leaseId: leaseB._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant' },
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

    itReplicaSet('3.3 Tenant supplying expired lease ID is rejected with HTTP 403', async () => {
      const { req, res } = createMockReqRes({
        params: { id: propertyA._id.toString() },
        query: { leaseId: expiredLease._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant' },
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

    itReplicaSet('3.4 Unauthorized Manager B generating pass for Property A is rejected with HTTP 403', async () => {
      const { req, res } = createMockReqRes({
        params: { id: propertyA._id.toString() },
        user: { userId: managerBUser._id.toString(), role: 'manager' },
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

    itReplicaSet('3.5 Authorized Tenant A generates valid gate pass and verifies via verifyPropertyPublic', async () => {
      const { req, res } = createMockReqRes({
        params: { id: propertyA._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant' },
      });

      await getPropertyQrPass(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      const passData = res.body.data;
      expect(passData.verificationId).toBeDefined();
      expect(passData.qrToken).toBeDefined();

      // Verify the generated pass via public scanner
      const verified = await verifyPropertyPublic(passData.qrToken);
      expect(verified).toBeDefined();
      expect(verified.isValid).toBe(true);
      expect(verified.propertyName).toBe(propertyA.name);
      expect(verified.location).toContain('100 Alpha Boulevard');

      // Verify scanner receives zero tenant PII
      expect(verified.tenantName).toBeUndefined();
      expect(verified.tenantEmail).toBeUndefined();
      expect(verified.tenantPhone).toBeUndefined();
      expect(JSON.stringify(verified)).not.toContain(tenantAUser.email);
    });

    itReplicaSet('3.6 Authorized Manager A generates valid gate pass for managed property', async () => {
      const { req, res } = createMockReqRes({
        params: { id: propertyA._id.toString() },
        user: { userId: managerAUser._id.toString(), role: 'manager' },
      });

      await getPropertyQrPass(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.verificationId).toBeDefined();
      expect(res.body.data.qrToken).toBeDefined();
    });

    itReplicaSet('3.7 Public QR verification against real database rejects expired lease pass with isValid: false', async () => {
      // Assign verification tokens to expired lease
      expiredLease.propertyVerificationId = `TMS-PROP-EXP-${Date.now()}`;
      expiredLease.propertyQrToken = `expired_token_${Date.now()}`;
      await expiredLease.save();

      const verified = await verifyPropertyPublic(expiredLease.propertyQrToken);

      expect(verified).toBeDefined();
      expect(verified.isValid).toBe(false);
      expect(verified.leaseStatus).toBe('expired');
      expect(verified.propertyName).toBe(propertyA.name);
      // Zero PII leakage
      expect(verified.tenantName).toBeUndefined();
      expect(verified.tenantEmail).toBeUndefined();
    });

    itReplicaSet('3.8 Public QR verification returns null and HTTP 404 for non-existent token', async () => {
      const nonExistentToken = `non_existent_token_${Date.now()}`;
      const verified = await verifyPropertyPublic(nonExistentToken);
      expect(verified).toBeNull();

      const { verifyPropertyByToken: verifyController } = await import('../../src/controllers/propertyController.js');
      const { req, res } = createMockReqRes({ params: { token: nonExistentToken } });
      let caughtErr = null;
      try {
        await verifyController(req, res);
      } catch (e) {
        caughtErr = e;
      }
      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(404);
    });

    itReplicaSet('3.9 QR pass issued for Property A strictly authenticates Property A, never Property B', async () => {
      // Generate pass for Property A
      const { req: reqA, res: resA } = createMockReqRes({
        params: { id: propertyA._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant' },
      });
      await getPropertyQrPass(reqA, resA);
      expect(resA.statusCode).toBe(200);
      const tokenA = resA.body.data.qrToken;

      const verified = await verifyPropertyPublic(tokenA);
      expect(verified).toBeDefined();
      expect(verified.isValid).toBe(true);
      expect(verified.propertyName).toBe(propertyA.name);
      expect(verified.propertyName).not.toBe(propertyB.name);

      // Financial and PII fields remain omitted
      const serialized = JSON.stringify(verified);
      expect(serialized).not.toContain('rentAmount');
      expect(serialized).not.toContain('deposit');
      expect(serialized).not.toContain(tenantAUser.email);
    });

    itReplicaSet('3.10 Legacy unmigrated active lease beyond 100 newest candidates verifies successfully with self-healing migration in real database', async () => {
      const batchTag = `INT_105_${Date.now()}`;
      const baseDate = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
      const insertedLeaseIds = [];

      try {
        const leaseDocs = [];
        for (let i = 1; i <= 105; i++) {
          const cDate = new Date(baseDate.getTime() + i * 60 * 1000);
          leaseDocs.push({
            leaseNumber: `INT-LSE-105-${batchTag}-${i}`,
            property: propertyA._id,
            tenant: tenantAUser._id,
            status: 'active',
            startDate: new Date(),
            endDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
            rentAmount: 16000,
            createdAt: cDate,
            tag: batchTag,
            createdBy: managerAUser._id,
          });
        }

        const inserted = await Lease.insertMany(leaseDocs);
        inserted.forEach((d) => insertedLeaseIds.push(d._id));

        // Oldest lease is index 0 (doc #1)
        const oldestLease = inserted[0];
        const oldestToken = derivePropertyQrToken(oldestLease._id, propertyA._id, LEGACY_QR_PEPPER);

        // Verification must find and validate oldest lease even though it is outside newest 100
        const verified = await verifyPropertyPublic(oldestToken);
        expect(verified).toBeDefined();
        expect(verified.isValid).toBe(true);
        expect(verified.propertyName).toBe(propertyA.name);
        expect(verified.leaseNumber).toBe(oldestLease.leaseNumber);

        // Verify self-healing: persistent indexed token & ID were saved to the database
        const reloaded = await Lease.findById(oldestLease._id);
        expect(reloaded.propertyQrTokenAliases).toContain(oldestToken);
        expect(reloaded.propertyVerificationId).toBeDefined();
        expect(reloaded.propertyVerificationId).toMatch(/^TMS-PROP-/);

        // Subsequent verification succeeds directly via primary indexed O(1) query
        const directVerified = await verifyPropertyPublic(oldestToken);
        expect(directVerified).toBeDefined();
        expect(directVerified.isValid).toBe(true);
      } finally {
        if (insertedLeaseIds.length > 0) {
          await Lease.deleteMany({ _id: { $in: insertedLeaseIds } });
        }
      }
    });

    itReplicaSet('3.11 Malformed tokens fail closed returning null and HTTP 404 against public verification controller', async () => {
      // 1. Malformed inputs to verifyPropertyPublic fail closed with null
      expect(await verifyPropertyPublic(null)).toBeNull();
      expect(await verifyPropertyPublic(undefined)).toBeNull();
      expect(await verifyPropertyPublic(99999)).toBeNull();
      expect(await verifyPropertyPublic({})).toBeNull();
      expect(await verifyPropertyPublic([])).toBeNull();
      expect(await verifyPropertyPublic('')).toBeNull();
      expect(await verifyPropertyPublic('   ')).toBeNull();
      expect(await verifyPropertyPublic('malformed\0token')).toBeNull();
      expect(await verifyPropertyPublic('a'.repeat(250))).toBeNull();

      // 2. Controller endpoint verification: malformed / non-existent tokens return 404
      const { verifyPropertyByToken: verifyController } = await import('../../src/controllers/propertyController.js');
      const { req, res } = createMockReqRes({ params: { token: 'invalid_malformed_token_123' } });
      let caughtErr = null;
      try {
        await verifyController(req, res);
      } catch (e) {
        caughtErr = e;
      }
      expect(caughtErr).toBeDefined();
      expect(caughtErr.statusCode).toBe(404);
    });

    itReplicaSet('3.12 Complete 5-stage legacy pass verification lifecycle: first-time verification, repeated verification, restart simulation, batch migration, and new peppered pass', async () => {
      const stageTag = `STAGE5_${Date.now()}`;
      const insertedLeases = [];

      try {
        // Create initial legacy unmigrated lease
        const lease1 = await Lease.create({
          leaseNumber: `STAGE5-LSE-1-${stageTag}`,
          property: propertyA._id,
          tenant: tenantAUser._id,
          status: 'active',
          startDate: new Date(),
          endDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
          rentAmount: 20000,
          tag: stageTag,
          createdBy: managerAUser._id,
        });
        insertedLeases.push(lease1._id);

        const originalLegacyToken1 = deriveLegacyPropertyQrToken(lease1._id, propertyA._id, LEGACY_QR_PEPPER);

        // STAGE A: First-time verification of original legacy QR
        const verA = await verifyPropertyPublic(originalLegacyToken1);
        expect(verA).toBeDefined();
        expect(verA.isValid).toBe(true);
        expect(verA.propertyName).toBe(propertyA.name);

        // Verify DB state after self-healing: persistent indexed token and alias
        const dbLeaseA = await Lease.findById(lease1._id);
        expect(dbLeaseA.propertyQrToken).toBeDefined();
        expect(dbLeaseA.propertyQrTokenAliases).toContain(originalLegacyToken1);

        // STAGE B: Verify the EXACT same original QR token again after self-healing
        const verB = await verifyPropertyPublic(originalLegacyToken1);
        expect(verB).toBeDefined();
        expect(verB.isValid).toBe(true);

        // STAGE C: Simulate application restart (clean Mongoose model query)
        const reloadedLease = await Lease.findById(lease1._id);
        expect(reloadedLease.propertyQrTokenAliases).toContain(originalLegacyToken1);
        const verC = await verifyPropertyPublic(originalLegacyToken1);
        expect(verC).toBeDefined();
        expect(verC.isValid).toBe(true);

        // STAGE D: Run batch migration and verify same original QR again
        const lease2 = await Lease.create({
          leaseNumber: `STAGE5-LSE-2-${stageTag}`,
          property: propertyA._id,
          tenant: tenantAUser._id,
          status: 'active',
          startDate: new Date(),
          endDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
          rentAmount: 22000,
          tag: stageTag,
          createdBy: managerAUser._id,
        });
        insertedLeases.push(lease2._id);
        const originalLegacyToken2 = deriveLegacyPropertyQrToken(lease2._id, propertyA._id, LEGACY_QR_PEPPER);

        await migrateLegacyQrTokens({ batchSize: 50 });

        // Both lease 1 and lease 2 must still verify with original legacy tokens
        const verD1 = await verifyPropertyPublic(originalLegacyToken1);
        expect(verD1).toBeDefined();
        expect(verD1.isValid).toBe(true);

        const verD2 = await verifyPropertyPublic(originalLegacyToken2);
        expect(verD2).toBeDefined();
        expect(verD2.isValid).toBe(true);

        // STAGE E: Verify newly generated peppered QR token
        const newPass = await getOrCreatePropertyQr(lease2._id);
        expect(newPass.qrToken).toBeDefined();
        const verE = await verifyPropertyPublic(newPass.qrToken);
        expect(verE).toBeDefined();
        expect(verE.isValid).toBe(true);
      } finally {
        if (insertedLeases.length > 0) {
          await Lease.deleteMany({ _id: { $in: insertedLeases } });
        }
      }
    });

    itReplicaSet('3.13 Fallback boundary audit with 1,005 unmigrated leases: boundary overflow detection, batched migration, and post-migration resolution', async () => {
      const boundaryTag = `BND_INT_${Date.now()}`;
      const insertedLeaseIds = [];
      const baseDate = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);

      try {
        const leaseDocs = [];
        for (let i = 1; i <= 1005; i++) {
          leaseDocs.push({
            leaseNumber: `BND-INT-LSE-${boundaryTag}-${i}`,
            property: propertyA._id,
            tenant: tenantAUser._id,
            status: 'active',
            startDate: new Date(),
            endDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
            rentAmount: 15000,
            createdAt: new Date(baseDate.getTime() + i * 1000),
            tag: boundaryTag,
            createdBy: managerAUser._id,
          });
        }

        const inserted = await Lease.insertMany(leaseDocs);
        inserted.forEach((d) => insertedLeaseIds.push(d._id));

        // Lease outside the 1,000 candidate window (e.g. index 1004)
        const outsideLease = inserted[1004];
        const outsideToken = deriveLegacyPropertyQrToken(outsideLease._id, propertyA._id, LEGACY_QR_PEPPER);

        // Authoritative status check detects overflow
        const statusBefore = await checkLegacyQrCompatibilityStatus();
        expect(statusBefore.unmigratedLeases).toBeGreaterThanOrEqual(1005);
        expect(statusBefore.fallbackBudget).toBe(1000);
        expect(statusBefore.hasUnmigratedOverflow).toBe(true);
        expect(statusBefore.isFullyCompatible).toBe(false);
        expect(statusBefore.compatibilityState).toBe('MIGRATION_REQUIRED_OVERFLOW_RISK');

        // Verification before migration returns null (outside fallback budget)
        const verifyBefore = await verifyPropertyPublic(outsideToken);
        expect(verifyBefore).toBeNull();

        // Run batched migration
        const migResult = await migrateLegacyQrTokens({ batchSize: 300 });
        expect(migResult.isComplete).toBe(true);
        expect(migResult.unmigratedLeases).toBe(0);

        // Status check after migration confirms full compatibility
        const statusAfter = await checkLegacyQrCompatibilityStatus();
        expect(statusAfter.unmigratedLeases).toBe(0);
        expect(statusAfter.isFullyCompatible).toBe(true);
        expect(statusAfter.hasUnmigratedOverflow).toBe(false);
        expect(statusAfter.compatibilityState).toBe('FULLY_MIGRATED');

        // Verification after migration with original legacy token succeeds
        const verifyAfter = await verifyPropertyPublic(outsideToken);
        expect(verifyAfter).toBeDefined();
        expect(verifyAfter.isValid).toBe(true);
        expect(verifyAfter.leaseNumber).toBe(outsideLease.leaseNumber);
      } finally {
        if (insertedLeaseIds.length > 0) {
          await Lease.deleteMany({ _id: { $in: insertedLeaseIds } });
        }
      }
    });

    itReplicaSet('3.14 Physical alias index verification & 4-branch explain plan execution on local replica set', async () => {
      // Sync schema indexes onto physical database
      await Lease.syncIndexes();
      const rawIndexes = await mongoose.connection.db.collection('leases').indexes();
      const indexNames = rawIndexes.map((idx) => idx.name);

      // Verify physical presence of all 5 QR-related indexes
      expect(indexNames).toContain('propertyQrToken_1');
      expect(indexNames).toContain('propertyVerificationId_1');
      expect(indexNames).toContain('propertyQrTokenAliases_1');
      expect(indexNames).toContain('propertyVerificationIdAliases_1');
      expect(indexNames).toContain('propertyQrToken_1_status_1');

      // Test 4-branch verification query explain("executionStats") for each token variant
      const qrPass = await getOrCreatePropertyQr(leaseA._id);
      const freshLeaseA = await Lease.findById(leaseA._id).lean();
      const testCases = [
        { label: 'propertyQrToken', token: freshLeaseA.propertyQrToken },
        { label: 'propertyVerificationId', token: freshLeaseA.propertyVerificationId },
        { label: 'propertyQrTokenAliases', token: freshLeaseA.propertyQrTokenAliases?.[0] },
        { label: 'propertyVerificationIdAliases', token: freshLeaseA.propertyVerificationIdAliases?.[0] }
      ];

      for (const { label, token } of testCases) {
        if (!token) continue;
        const query = {
          $or: [
            { propertyQrToken: token },
            { propertyVerificationId: token },
            { propertyQrTokenAliases: token },
            { propertyVerificationIdAliases: token }
          ]
        };

        const explain = await mongoose.connection.db.collection('leases').find(query).explain('executionStats');
        const planStr = JSON.stringify(explain);

        // Winning plan must use SUBPLAN with indexed lookup
        expect(explain.queryPlanner?.winningPlan?.stage).toBe('SUBPLAN');
        // Zero collection scans allowed in primary verification
        expect(planStr).not.toContain('"COLLSCAN"');
        // O(1) indexed metrics: at most 2 keys examined across multikey array index branches, 1 doc returned
        expect(explain.executionStats?.nReturned).toBe(1);
        expect(explain.executionStats?.totalKeysExamined).toBeLessThanOrEqual(2);
        expect(explain.executionStats?.totalDocsExamined).toBe(1);
      }
    });

    itReplicaSet('3.15 Bounded fallback execution stats with status-filtering candidate dataset', async () => {
      await Lease.syncIndexes();
      const dummyLeases = [];
      const dummyAdminId = managerAUser._id;

      // Seed 200 unmigrated leases: 100 with matching status ('active') and 100 with non-matching status ('inactive_archived')
      for (let i = 1; i <= 100; i++) {
        dummyLeases.push({
          property: propertyA._id,
          tenant: tenantAUser._id,
          createdBy: dummyAdminId,
          startDate: new Date(),
          endDate: new Date(Date.now() + 1000000),
          rentAmount: 1000,
          status: 'inactive_archived',
          leaseNumber: `BOUNDED-FAIL-${Date.now()}-${i}`,
          createdAt: new Date(),
          updatedAt: new Date()
        });
      }
      for (let i = 1; i <= 100; i++) {
        dummyLeases.push({
          property: propertyA._id,
          tenant: tenantAUser._id,
          createdBy: dummyAdminId,
          startDate: new Date(),
          endDate: new Date(Date.now() + 1000000),
          rentAmount: 1000,
          status: 'active',
          leaseNumber: `BOUNDED-PASS-${Date.now()}-${i}`,
          createdAt: new Date(),
          updatedAt: new Date()
        });
      }

      await mongoose.connection.db.collection('leases').insertMany(dummyLeases);

      try {
        const legacyQuery = {
          $or: [
            { propertyQrToken: { $exists: false } },
            { propertyQrToken: null },
            { propertyQrToken: '' }
          ],
          status: { $in: ['active', 'pending', 'expired', 'terminated'] }
        };

        const explain = await mongoose.connection.db.collection('leases')
          .find(legacyQuery)
          .project({ _id: 1, property: 1, status: 1, leaseNumber: 1, endDate: 1 })
          .limit(50)
          .explain('executionStats');

        // Verify compound index bounded execution
        expect(explain.queryPlanner?.winningPlan?.stage).toBe('LIMIT');
        expect(explain.executionStats?.nReturned).toBe(50);
        // Documents examined must be bounded and not scan the 100 non-matching status documents
        expect(explain.executionStats?.totalDocsExamined).toBeLessThanOrEqual(100);
        expect(JSON.stringify(explain)).not.toContain('"COLLSCAN"');
      } finally {
        await mongoose.connection.db.collection('leases').deleteMany({
          leaseNumber: { $regex: /^BOUNDED-(FAIL|PASS)-/ }
        });
      }
    });

    itReplicaSet('3.16 Readiness endpoint HTTP simulation during migration overflow and post-migration recovery', async () => {
      const cacheSpy = jest.spyOn(container, 'resolveCache').mockReturnValue({
        health: jest.fn().mockResolvedValue({ status: 'UP', latencyMs: 1 }),
      });
      const storageSpy = jest.spyOn(container, 'resolveStorage').mockReturnValue({
        health: jest.fn().mockResolvedValue({ status: 'UP', latencyMs: 1 }),
      });

      const boundaryTag = `audit-ready-${Date.now()}`;
      const insertedLeaseIds = [];
      const baseDate = new Date('2025-01-01');

      try {
        // Seed 1,005 unmigrated leases to trigger overflow (> 1,000 budget)
        const leaseDocs = [];
        for (let i = 0; i < 1005; i++) {
          leaseDocs.push({
            leaseNumber: `L-READY-AUDIT-${boundaryTag}-${i.toString().padStart(4, '0')}`,
            property: propertyA._id,
            tenant: tenantAUser._id,
            status: 'active',
            startDate: new Date(),
            endDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
            rentAmount: 12000,
            createdAt: new Date(baseDate.getTime() + i * 1000),
            tag: boundaryTag,
            createdBy: managerAUser._id,
          });
        }
        const inserted = await Lease.insertMany(leaseDocs);
        inserted.forEach((d) => insertedLeaseIds.push(d._id));

        // Part A: Readiness under overflow
        const reqReady = createMockReqRes({ url: '/api/ready' });
        const resReady = createMockReqRes();
        await handleReadiness(reqReady.req, resReady.res);

        expect(resReady.res.statusCode).toBe(503);
        expect(resReady.res.body.status).toBe('DOWN');
        expect(resReady.res.body.components.qrCompatibility).toBeDefined();
        expect(resReady.res.body.components.qrCompatibility.status).toBe('DOWN');
        expect(resReady.res.body.components.qrCompatibility.compatibilityState).toBe('MIGRATION_REQUIRED_OVERFLOW_RISK');
        expect(resReady.res.body.components.qrCompatibility.unmigratedLeases).toBeGreaterThanOrEqual(1005);
        expect(resReady.res.body.components.qrCompatibility.diagnostic).toContain('Migration required');

        // Part B: Verification Health endpoint under overflow
        const reqVerif = createMockReqRes({ url: '/api/health/verification' });
        const resVerif = createMockReqRes();
        await handleVerificationHealth(reqVerif.req, resVerif.res);

        expect(resVerif.res.statusCode).toBe(503);
        expect(resVerif.res.body.overallReadiness).toBe('NOT_READY');
        expect(resVerif.res.body.status).toBe('DOWN');

        // Part C: Liveness remains HTTP 200 UP
        const reqLive = createMockReqRes({ url: '/api/health' });
        const resLive = createMockReqRes();
        handleLiveness(reqLive.req, resLive.res);
        expect(resLive.res.statusCode).toBe(200);
        expect(resLive.res.body.status).toBe('UP');

        // Part D: Run batched migration to recover
        const migResult = await migrateLegacyQrTokens({ batchSize: 400 });
        expect(migResult.isComplete).toBe(true);
        expect(migResult.unmigratedLeases).toBe(0);

        // Part E: Readiness recovers to HTTP 200 UP
        const reqReadyPost = createMockReqRes({ url: '/api/ready' });
        const resReadyPost = createMockReqRes();
        await handleReadiness(reqReadyPost.req, resReadyPost.res);

        expect(resReadyPost.res.statusCode).toBe(200);
        expect(resReadyPost.res.body.status).toBe('UP');
        expect(resReadyPost.res.body.components.qrCompatibility.status).toBe('UP');
        expect(resReadyPost.res.body.components.qrCompatibility.compatibilityState).toBe('FULLY_MIGRATED');
        expect(resReadyPost.res.body.components.qrCompatibility.unmigratedLeases).toBe(0);
      } finally {
        cacheSpy.mockRestore();
        storageSpy.mockRestore();
        if (insertedLeaseIds.length > 0) {
          await Lease.deleteMany({ _id: { $in: insertedLeaseIds } });
        }
      }
    });

    itReplicaSet('3.17 Dry-run migration execution makes zero database mutations on unmigrated leases', async () => {
      const dryRunTag = `DRY_RUN_${Date.now()}`;
      const leaseDocs = [
        {
          leaseNumber: `DRY-LSE-${dryRunTag}-1`,
          property: propertyA._id,
          tenant: tenantAUser._id,
          status: 'active',
          startDate: new Date(),
          endDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
          rentAmount: 12000,
          createdBy: managerAUser._id,
        },
        {
          leaseNumber: `DRY-LSE-${dryRunTag}-2`,
          property: propertyA._id,
          tenant: tenantAUser._id,
          status: 'active',
          startDate: new Date(),
          endDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
          rentAmount: 13000,
          createdBy: managerAUser._id,
        }
      ];

      const inserted = await Lease.insertMany(leaseDocs);
      const insertedIds = inserted.map(d => d._id);

      try {
        // Execute dry-run migration
        const dryResult = await migrateLegacyQrTokens({ batchSize: 50, dryRun: true });
        expect(dryResult.dryRun).toBe(true);
        expect(dryResult.updatedCount).toBeGreaterThanOrEqual(2);

        // Verify that database records remain completely unmutated
        const fetched = await Lease.find({ _id: { $in: insertedIds } }).lean();
        expect(fetched).toHaveLength(2);
        for (const lease of fetched) {
          expect(lease.propertyQrToken).toBeUndefined();
          expect(lease.propertyVerificationId).toBeUndefined();
          expect(lease.propertyQrTokenAliases || []).toHaveLength(0);
        }
      } finally {
        await Lease.deleteMany({ _id: { $in: insertedIds } });
      }
    });

    itReplicaSet('3.18 Guarded apply execution persists updates and verifies repeat execution idempotency', async () => {
      const applyTag = `APPLY_TEST_${Date.now()}`;
      const leaseDocs = [
        {
          leaseNumber: `APPLY-LSE-${applyTag}-1`,
          property: propertyA._id,
          tenant: tenantAUser._id,
          status: 'active',
          startDate: new Date(),
          endDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
          rentAmount: 14000,
          createdBy: managerAUser._id,
        },
        {
          leaseNumber: `APPLY-LSE-${applyTag}-2`,
          property: propertyA._id,
          tenant: tenantAUser._id,
          status: 'active',
          startDate: new Date(),
          endDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
          rentAmount: 15000,
          createdBy: managerAUser._id,
        }
      ];

      const inserted = await Lease.insertMany(leaseDocs);
      const insertedIds = inserted.map(d => d._id);

      try {
        // Step 1: Active apply migration
        const applyResult = await migrateLegacyQrTokens({ batchSize: 50, dryRun: false });
        expect(applyResult.dryRun).toBe(false);
        expect(applyResult.updatedCount).toBeGreaterThanOrEqual(2);

        // Verify documents are now updated in database
        const fetchedAfterApply = await Lease.find({ _id: { $in: insertedIds } }).lean();
        expect(fetchedAfterApply).toHaveLength(2);
        for (const lease of fetchedAfterApply) {
          expect(lease.propertyQrToken).toBeDefined();
          expect(lease.propertyVerificationId).toBeDefined();
          expect(lease.propertyQrTokenAliases).toBeDefined();
          expect(lease.propertyQrTokenAliases.length).toBeGreaterThanOrEqual(1);
        }

        // Step 2: Repeat execution on already-migrated database confirms idempotency & safe resume
        const repeatResult = await migrateLegacyQrTokens({ batchSize: 50, dryRun: false });
        expect(repeatResult.unmigratedLeases).toBe(0);
        expect(repeatResult.updatedCount).toBe(0);
      } finally {
        await Lease.deleteMany({ _id: { $in: insertedIds } });
      }
    });
  });
});
