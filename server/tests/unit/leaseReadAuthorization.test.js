import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import mongoose from 'mongoose';

import Lease from '../../src/models/Lease.js';
import Property from '../../src/models/Property.js';
import Tenant from '../../src/models/Tenant.js';
import User from '../../src/models/User.js';
import Payment from '../../src/models/Payment.js';
import DepositSettlement from '../../src/models/DepositSettlement.js';
import leaseRoutes from '../../src/routes/leaseRoutes.js';
import { getLeaseById } from '../../src/controllers/leaseController.js';
import { generateToken } from '../../src/utils/jwt.js';
import { errorHandler } from '../../src/utils/errorHandling.js';

const createMockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(data) {
    this.body = data;
    return this;
  },
});

const mockSelectableThenable = (value) => ({
  select: jest.fn().mockReturnValue({
    lean: jest.fn().mockResolvedValue(value),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  }),
  lean: jest.fn().mockResolvedValue(value),
  then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
});

const createPopulateChain = (value) => ({
  populate: jest.fn().mockReturnValue({
    populate: jest.fn().mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(value),
        }),
      }),
    }),
  }),
});

const requestEndpoint = (server, { method = 'GET', path: reqPath, headers = {} }) =>
  new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null });
          } catch {
            resolve({ status: res.statusCode, body: raw });
          }
        });
      }
    );
    req.on('error', reject);
    req.end();
  });

describe('GET /api/leases/:id Read Authorization & Anti-Enumeration', () => {
  const originalEnv = process.env;

  const leaseAId = new mongoose.Types.ObjectId();
  const nonExistentLeaseId = new mongoose.Types.ObjectId();
  const propertyAId = new mongoose.Types.ObjectId();
  const tenantAUserId = new mongoose.Types.ObjectId();
  const tenantADocId = new mongoose.Types.ObjectId();
  const tenantBUserId = new mongoose.Types.ObjectId();
  const tenantBDocId = new mongoose.Types.ObjectId();
  const assignedManagerId = new mongoose.Types.ObjectId();
  const ownerManagerId = new mongoose.Types.ObjectId();
  const rivalManagerId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const superAdminId = new mongoose.Types.ObjectId();
  const technicianId = new mongoose.Types.ObjectId();

  const buildLeaseA = () => ({
    _id: leaseAId,
    leaseNumber: 'LEASE-READ-AUTH-1',
    property: {
      _id: propertyAId,
      name: 'Sunset Enclave',
      manager: assignedManagerId,
      owner: ownerManagerId,
      images: [],
      toString() {
        return propertyAId.toString();
      },
    },
    tenant: {
      _id: tenantADocId,
      firstName: 'Aarav',
      lastName: 'Sharma',
      email: 'tenanta@example.com',
      toString() {
        return tenantADocId.toString();
      },
    },
    startDate: new Date(Date.now() - 10 * 86400000),
    endDate: new Date(Date.now() + 180 * 86400000),
    rentAmount: 22000,
    depositAmount: 44000,
    status: 'active',
    documents: [],
  });

  beforeEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
    jest.clearAllMocks();

    jest.spyOn(Payment, 'find').mockReturnValue({
      sort: jest.fn().mockResolvedValue([]),
    });
    jest.spyOn(DepositSettlement, 'findOne').mockReturnValue({
      sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
    });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('rejects unauthenticated requests directly and through Express middleware with 401', async () => {
    await expect(
      getLeaseById({ params: { id: leaseAId.toString() }, headers: {} }, createMockRes())
    ).rejects.toMatchObject({ statusCode: 401 });

    const app = express();
    app.use('/api/leases', leaseRoutes);
    app.use(errorHandler);
    const server = app.listen(0);
    try {
      const resp = await requestEndpoint(server, { path: `/api/leases/${leaseAId.toString()}` });
      expect(resp.status).toBe(401);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects technicians and unknown roles consistently with 403 before probing lease existence', async () => {
    const findByIdSpy = jest.spyOn(Lease, 'findById').mockReturnValue(createPopulateChain(buildLeaseA()));
    const findOneSpy = jest.spyOn(Lease, 'findOne').mockReturnValue(createPopulateChain(null));

    for (const role of ['technician', 'guest', 'vendor', undefined]) {
      const existingReq = {
        params: { id: leaseAId.toString() },
        user: { userId: technicianId.toString(), role },
        headers: {},
      };
      const missingReq = {
        params: { id: nonExistentLeaseId.toString() },
        user: { userId: technicianId.toString(), role },
        headers: {},
      };

      let errExisting;
      let errMissing;
      try {
        await getLeaseById(existingReq, createMockRes());
      } catch (err) {
        errExisting = err;
      }
      try {
        await getLeaseById(missingReq, createMockRes());
      } catch (err) {
        errMissing = err;
      }

      expect(errExisting).toMatchObject({ statusCode: 403, message: 'Forbidden: Access denied to this lease' });
      expect(errMissing).toMatchObject({ statusCode: 403, message: 'Forbidden: Access denied to this lease' });
    }

    expect(findByIdSpy).not.toHaveBeenCalled();
    expect(findOneSpy).not.toHaveBeenCalled();
  });

  it('denies unrelated tenant and rival manager with identical 403 responses for existing foreign vs non-existent leases (no enumeration)', async () => {
    const leaseA = buildLeaseA();

    jest.spyOn(Lease, 'findById').mockImplementation((id) =>
      createPopulateChain(String(id) === leaseAId.toString() ? leaseA : null)
    );
    jest.spyOn(Lease, 'findOne').mockImplementation(({ leaseNumber }) =>
      createPopulateChain(leaseNumber === leaseA.leaseNumber ? leaseA : null)
    );

    // 1. Foreign Tenant B probing Tenant A's lease ID, leaseNumber, and non-existent ID
    jest.spyOn(User, 'findById').mockReturnValue(
      mockSelectableThenable({ _id: tenantBUserId, email: 'tenantb@example.com' })
    );
    jest.spyOn(Tenant, 'find').mockResolvedValue([{ _id: tenantBDocId, email: 'tenantb@example.com' }]);

    const captureErr = async (req) => {
      try {
        await getLeaseById(req, createMockRes());
        return null;
      } catch (err) {
        return err;
      }
    };

    const tenantForeignIdErr = await captureErr({
      params: { id: leaseAId.toString() },
      user: { userId: tenantBUserId.toString(), role: 'tenant' },
      headers: {},
    });
    const tenantForeignNumErr = await captureErr({
      params: { id: leaseA.leaseNumber },
      user: { userId: tenantBUserId.toString(), role: 'tenant' },
      headers: {},
    });
    const tenantMissingIdErr = await captureErr({
      params: { id: nonExistentLeaseId.toString() },
      user: { userId: tenantBUserId.toString(), role: 'tenant' },
      headers: {},
    });
    const tenantMissingNumErr = await captureErr({
      params: { id: 'LEASE-DOES-NOT-EXIST-999' },
      user: { userId: tenantBUserId.toString(), role: 'tenant' },
      headers: {},
    });

    expect(tenantForeignIdErr.statusCode).toBe(403);
    expect(tenantMissingIdErr.statusCode).toBe(403);
    expect(tenantForeignNumErr.statusCode).toBe(403);
    expect(tenantMissingNumErr.statusCode).toBe(403);
    expect(tenantForeignIdErr.message).toBe(tenantMissingIdErr.message);
    expect(tenantForeignNumErr.message).toBe(tenantMissingNumErr.message);

    // 2. Rival Manager B probing Property A lease ID vs non-existent lease ID
    const mgrForeignErr = await captureErr({
      params: { id: leaseAId.toString() },
      user: { userId: rivalManagerId.toString(), role: 'manager' },
      headers: {},
    });
    const mgrMissingErr = await captureErr({
      params: { id: nonExistentLeaseId.toString() },
      user: { userId: rivalManagerId.toString(), role: 'manager' },
      headers: {},
    });

    expect(mgrForeignErr.statusCode).toBe(403);
    expect(mgrMissingErr.statusCode).toBe(403);
    expect(mgrForeignErr.message).toBe(mgrMissingErr.message);
  });

  it('allows owning tenant, assigned manager, property owner-manager, admin, and super_admin to read existing leases (and 404 when missing for admin)', async () => {
    const leaseA = buildLeaseA();

    jest.spyOn(Lease, 'findById').mockImplementation((id) =>
      createPopulateChain(String(id) === leaseAId.toString() ? leaseA : null)
    );
    jest.spyOn(Lease, 'findOne').mockImplementation(({ leaseNumber }) =>
      createPopulateChain(leaseNumber === leaseA.leaseNumber ? leaseA : null)
    );
    jest.spyOn(User, 'findById').mockReturnValue(
      mockSelectableThenable({
        _id: tenantAUserId,
        email: 'tenanta@example.com',
        role: 'tenant',
        isSuperAdmin: false,
        isActive: true,
        tokenVersion: 0,
      })
    );
    jest.spyOn(Tenant, 'find').mockResolvedValue([{ _id: tenantADocId, email: 'tenanta@example.com' }]);

    // 1. Owning Tenant via real Express route (and via leaseNumber directly)
    const app = express();
    app.use('/api/leases', leaseRoutes);
    app.use(errorHandler);
    const server = app.listen(0);
    try {
      const tenantToken = generateToken(tenantAUserId.toString(), 'tenant', 0);
      const httpResp = await requestEndpoint(server, {
        path: `/api/leases/${leaseAId.toString()}`,
        headers: { Authorization: `Bearer ${tenantToken}` },
      });
      expect(httpResp.status).toBe(200);
      expect(httpResp.body.data._id).toBe(leaseAId.toString());
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    const resTenantNum = createMockRes();
    await getLeaseById(
      { params: { id: leaseA.leaseNumber }, user: { userId: tenantAUserId.toString(), role: 'tenant' }, headers: {} },
      resTenantNum
    );
    expect(resTenantNum.statusCode).toBe(200);

    // 2. Assigned Manager & Owner Manager
    const resMgr = createMockRes();
    await getLeaseById(
      { params: { id: leaseAId.toString() }, user: { userId: assignedManagerId.toString(), role: 'manager' }, headers: {} },
      resMgr
    );
    expect(resMgr.statusCode).toBe(200);

    const resOwnerMgr = createMockRes();
    await getLeaseById(
      { params: { id: leaseAId.toString() }, user: { userId: ownerManagerId.toString(), role: 'manager' }, headers: {} },
      resOwnerMgr
    );
    expect(resOwnerMgr.statusCode).toBe(200);

    // 3. Admin & Super Admin succeed on existing lease, and get 404 when missing
    for (const adminUser of [
      { userId: adminId.toString(), role: 'admin', isSuperAdmin: false },
      { userId: superAdminId.toString(), role: 'super_admin', isSuperAdmin: true },
      { userId: adminId.toString(), role: 'admin', isSuperAdmin: true },
    ]) {
      const resAdmin = createMockRes();
      await getLeaseById({ params: { id: leaseAId.toString() }, user: adminUser, headers: {} }, resAdmin);
      expect(resAdmin.statusCode).toBe(200);

      await expect(
        getLeaseById({ params: { id: nonExistentLeaseId.toString() }, user: adminUser, headers: {} }, createMockRes())
      ).rejects.toMatchObject({ statusCode: 404, message: 'Lease not found' });
    }
  });

  it('standard runUnitTests runner registers mockPaymentIntegration, futureLeasePdfGeneration, generateLeasePdfAuthorization, and leaseReadAuthorization without duplicates', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const runnerPath = path.resolve(testDir, '../../scripts/runUnitTests.js');
    const source = fs.readFileSync(runnerPath, 'utf8');

    const expectedSuites = [
      'tests/unit/mockPaymentIntegration.test.js',
      'tests/unit/futureLeasePdfGeneration.test.js',
      'tests/unit/generateLeasePdfAuthorization.test.js',
      'tests/unit/leaseReadAuthorization.test.js',
    ];

    for (const suite of expectedSuites) {
      const occurrences = source.split(suite).length - 1;
      expect(occurrences).toBe(1);
    }
    expect(source).not.toContain('RUN_REAL_MONGO_TESTS');
    expect(source).toContain('delete env.TEST_MONGODB_URI');
  });
});
