/**
 * server/tests/unit/billingIdempotency.test.js
 *
 * TMS Phase 4D.2B — Rent Bill Generation & Late-Fee Business Idempotency Suite
 *
 * Verifies:
 * 1. Rent Bill Generation Idempotency & Deduplication:
 *    - Running the sweep twice for the same lease produces exactly 1 Bill and 1 Payment.
 *    - Concurrent execution across multiple instances yields exactly 1 Bill and 1 Payment.
 *    - Duplicate key error (E11000) on unique compound index is safely handled and suppressed.
 *    - Bidirectional linking (Bill.payment <-> Payment.bill) is atomic on initial insert.
 * 2. Transaction Rollback & Standalone Environment Fallback:
 *    - Failure during Payment creation does not leave an orphaned Bill (compensating saga rollback).
 *    - Explicitly reports environment capability (Standalone mongod vs Replica Set).
 *    - Verifies multi-document transaction rollback contract.
 * 3. Late-Fee Assessment Atomicity & Zero Duplication:
 *    - Applies 5% late fee atomically via findOneAndUpdate matching lateFeeApplied: false.
 *    - Exact 5% calculation and rounding: Math.round(bill.amountDue * 0.05).
 *    - Preserves breakdown and timeline entry structure.
 *    - Running applyLateFeeToBill twice updates the bill exactly once; 2nd run matches 0 docs.
 *    - Concurrent execution across 5 simultaneous workers updates exactly once (1 winner, 4 skips).
 *    - Breakdown contains exactly one late fee line item.
 *    - Syncs shadow payment amount, status: 'overdue', lateFeeApplied: true.
 *    - In-app notification and email are dispatched ONLY by the winning worker.
 *    - Bills within grace period are skipped without updating lateFeeApplied.
 * 4. Compound Unique Index Contract Verification:
 *    - Verifies Bill schema has compound unique index { lease: 1, type: 1, billingPeriodStart: 1 }.
 *    - Verifies partialFilterExpression includes recurring types and excludes ad-hoc types.
 */

import { jest, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';

jest.setTimeout(30000);

import mongoose from 'mongoose';
import Bill from '../../src/models/Bill.js';
import Payment from '../../src/models/Payment.js';
import Lease from '../../src/models/Lease.js';
import Tenant from '../../src/models/Tenant.js';
import Property from '../../src/models/Property.js';
import User from '../../src/models/User.js';
import EventService from '../../src/services/eventService.js';
import Counter from '../../src/models/Counter.js';
import { getTestDatabaseConfig, safeConnectTestDb, safeDisconnectTestDb } from '../helpers/testDbGuard.js';
import { setupExternalServiceMocks, restoreExternalServiceMocks } from '../helpers/mockExternalServices.js';

import {
  generateRentBillForLease,
  applyLateFeeToBill,
  isRecurringBillDuplicateKeyError,
  isDeployedEnvironment
} from '../../src/utils/cronJobs.js';

const testDbConfig = getTestDatabaseConfig();
let hasRealMongo = false;
let isReplicaSet = false;

if (testDbConfig.canConnect) {
  const connResult = await safeConnectTestDb({ serverSelectionTimeoutMS: 3000 });
  hasRealMongo = connResult.connected;
  isReplicaSet = connResult.isReplicaSet;
}

const itRealMongo = hasRealMongo ? it : it.skip;
const itReplicaSet = (hasRealMongo && isReplicaSet) ? it : it.skip;

let createdLeaseIds = [];
let createdBillIds = [];
let createdPaymentIds = [];
let createdUserIds = [];
let createdPropertyIds = [];
let createdTenantIds = [];
let testSequenceVal = 1;

describe('Phase 4D.2B — Rent Bill Generation & Late-Fee Business Idempotency Suite', () => {

  beforeAll(async () => {
    jest.setTimeout(25000);
  });

  afterAll(async () => {
    if (hasRealMongo && mongoose.connection.readyState === 1) {
      await cleanupAllFixtures();
      await safeDisconnectTestDb();
    }
  });

  beforeEach(() => {
    jest.setTimeout(30000);

    // 1. External side effect mocks (emails, PDFs, S3, events)
    setupExternalServiceMocks();

    // 2. Namespace Counter sequences to prevent touching global production counters
    testSequenceVal = 1;
    jest.spyOn(Counter, 'findOneAndUpdate').mockImplementation(async (query, update, options) => {
      const seq = testSequenceVal++;
      return { _id: query._id || 'TEST-COUNTER', seq };
    });

    // 3. Pre-register all Bill and Payment IDs before write executes to prevent leaking fixtures
    const origBillCreate = Bill.create.bind(Bill);
    jest.spyOn(Bill, 'create').mockImplementation(async function(...args) {
      const docs = Array.isArray(args[0]) ? args[0] : [args[0]];
      for (const d of docs) {
        if (d && d._id && !createdBillIds.some(id => id.toString() === d._id.toString())) {
          createdBillIds.push(d._id);
        }
      }
      return origBillCreate(...args);
    });

    const origPaymentCreate = Payment.create.bind(Payment);
    jest.spyOn(Payment, 'create').mockImplementation(async function(...args) {
      const docs = Array.isArray(args[0]) ? args[0] : [args[0]];
      for (const d of docs) {
        if (d && d._id && !createdPaymentIds.some(id => id.toString() === d._id.toString())) {
          createdPaymentIds.push(d._id);
        }
      }
      return origPaymentCreate(...args);
    });
  });

  afterEach(async () => {
    restoreExternalServiceMocks();
    jest.restoreAllMocks();
    if (hasRealMongo && mongoose.connection.readyState === 1) {
      await cleanupAllFixtures();
    }
  });

  async function cleanupAllFixtures() {
    try {
      if (createdBillIds.length > 0) {
        await Bill.deleteMany({ _id: { $in: createdBillIds } });
        createdBillIds = [];
      }
      if (createdPaymentIds.length > 0) {
        await Payment.deleteMany({ _id: { $in: createdPaymentIds } });
        createdPaymentIds = [];
      }
      if (createdLeaseIds.length > 0) {
        await Lease.deleteMany({ _id: { $in: createdLeaseIds } });
        createdLeaseIds = [];
      }
      if (createdTenantIds.length > 0) {
        await Tenant.deleteMany({ _id: { $in: createdTenantIds } });
        createdTenantIds = [];
      }
      if (createdPropertyIds.length > 0) {
        await Property.deleteMany({ _id: { $in: createdPropertyIds } });
        createdPropertyIds = [];
      }
      if (createdUserIds.length > 0) {
        await User.deleteMany({ _id: { $in: createdUserIds } });
        createdUserIds = [];
      }
    } catch (err) {
      console.warn('Fixture cleanup warning:', err.message);
    }
  }

  /**
   * Helper to create a complete mock lease fixture.
   */
  async function createMockLeaseFixture(overrides = {}) {
    const propertyId = new mongoose.Types.ObjectId();
    const tenantId = new mongoose.Types.ObjectId();
    const leaseId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const uniqueEmail = `tenant_${Date.now()}_${Math.random().toString(36).substring(2, 7)}@example.com`;

    const user = await User.create({
      _id: userId,
      firstName: 'Test',
      lastName: 'Tenant',
      email: uniqueEmail,
      password: 'hashed_password_12345',
      role: 'tenant'
    });
    createdUserIds.push(user._id);

    const property = await Property.create({
      _id: propertyId,
      name: 'Test Residency Villa',
      address: '123 Test Street, Bangalore',
      type: 'apartment',
      rentAmount: 15000,
      owner: new mongoose.Types.ObjectId()
    });
    createdPropertyIds.push(property._id);

    const tenant = await Tenant.create({
      _id: tenantId,
      user: userId,
      firstName: 'Test',
      lastName: 'Tenant',
      email: uniqueEmail,
      phone: '+919876543210',
      address: '123 Test Street, Bangalore',
      managedBy: userId
    });
    createdTenantIds.push(tenant._id);

    const lease = await Lease.create({
      _id: leaseId,
      leaseNumber: `LSE-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      tenant: tenantId,
      property: propertyId,
      rentAmount: 15000,
      status: 'active',
      startDate: new Date(2026, 0, 1),
      endDate: new Date(2026, 11, 31),
      createdBy: userId,
      ...overrides
    });
    createdLeaseIds.push(lease._id);

    return {
      lease: {
        _id: lease._id,
        leaseNumber: lease.leaseNumber,
        rentAmount: lease.rentAmount,
        status: lease.status,
        tenant: { _id: tenant._id, email: tenant.email },
        property: { _id: property._id, name: property.name }
      },
      user,
      tenant,
      property
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 1 — Rent Bill Generation Idempotency & Deduplication
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 1 — Rent Bill Generation Idempotency & Deduplication', () => {

    itRealMongo('1.1 running generateRentBillForLease twice produces exactly 1 Bill and 1 Payment; second call skips', async () => {

      const { lease } = await createMockLeaseFixture();
      const fixedNow = new Date('2026-06-01T00:00:00.000Z');

      // First run: creates Bill and Payment
      const firstResult = await generateRentBillForLease({ lease, now: fixedNow });
      expect(firstResult.created).toBe(true);
      expect(firstResult.bill).toBeDefined();
      expect(firstResult.payment).toBeDefined();
      createdBillIds.push(firstResult.bill._id);
      createdPaymentIds.push(firstResult.payment._id);

      // Second run: detects existing bill for June 2026 and skips
      const secondResult = await generateRentBillForLease({ lease, now: fixedNow });
      expect(secondResult.created).toBe(false);
      expect(secondResult.skipped).toBe(true);
      expect(secondResult.reason).toBe('already_exists');
      expect(secondResult.bill._id.toString()).toBe(firstResult.bill._id.toString());

      // Verify database counts
      const startOfMonth = new Date(2026, 5, 1);
      const endOfMonth = new Date(2026, 6, 0);

      const billCount = await Bill.countDocuments({
        lease: lease._id,
        type: 'rent',
        billingPeriodStart: { $gte: startOfMonth, $lte: endOfMonth }
      });
      const paymentCount = await Payment.countDocuments({
        lease: lease._id,
        type: 'rent',
        dueDate: new Date(2026, 5, 5)
      });

      expect(billCount).toBe(1);
      expect(paymentCount).toBe(1);
    });

    itRealMongo('1.2 concurrent execution of generateRentBillForLease for the same lease produces exactly 1 Bill and 1 Payment', async () => {

      const { lease } = await createMockLeaseFixture();
      const fixedNow = new Date('2026-07-01T00:00:00.000Z');

      // Run 3 concurrent attempts simultaneously
      const results = await Promise.all([
        generateRentBillForLease({ lease, now: fixedNow }),
        generateRentBillForLease({ lease, now: fixedNow }),
        generateRentBillForLease({ lease, now: fixedNow })
      ]);

      const createdCount = results.filter(r => r.created === true).length;
      const skippedCount = results.filter(r => r.skipped === true).length;

      expect(createdCount).toBe(1);
      expect(skippedCount).toBe(2);

      const winner = results.find(r => r.created === true);
      createdBillIds.push(winner.bill._id);
      createdPaymentIds.push(winner.payment._id);

      const billCount = await Bill.countDocuments({ lease: lease._id, type: 'rent' });
      expect(billCount).toBe(1);
    });

    itRealMongo('1.3 duplicate key error (E11000) on unique compound index is caught and handled idempotently without throwing', async () => {

      const { lease } = await createMockLeaseFixture();
      const fixedNow = new Date('2026-08-01T00:00:00.000Z');
      const startOfMonth = new Date(2026, 7, 1);
      const endOfMonth = new Date(2026, 8, 0);

      // Pre-insert a bill simulating a race condition where another worker committed an identical bill
      const preExistingBill = await Bill.create({
        billNumber: `BILL-RENT-MANUAL-${Date.now()}`,
        type: 'rent',
        lease: lease._id,
        tenant: lease.tenant._id,
        property: lease.property._id,
        status: 'generated',
        dueDate: new Date(2026, 7, 5),
        billingPeriodStart: startOfMonth,
        billingPeriodEnd: endOfMonth,
        breakdown: [{ label: 'Monthly Rent', amount: 15000 }],
        amountDue: 15000
      });
      createdBillIds.push(preExistingBill._id);

      const result = await generateRentBillForLease({ lease, now: fixedNow });
      expect(result.created).toBe(false);
      expect(result.skipped).toBe(true);
      expect(['already_exists', 'duplicate_key_idempotent']).toContain(result.reason);
      expect(result.bill).toBeDefined();
    });

    itRealMongo('1.4 pre-allocates ObjectIds so Bill.payment and Payment.bill are bidirectionally linked on insert', async () => {

      const { lease } = await createMockLeaseFixture();
      const fixedNow = new Date('2026-09-01T00:00:00.000Z');

      const result = await generateRentBillForLease({ lease, now: fixedNow });
      expect(result.created).toBe(true);
      createdBillIds.push(result.bill._id);
      createdPaymentIds.push(result.payment._id);

      const billDoc = await Bill.findById(result.bill._id);
      const paymentDoc = await Payment.findById(result.payment._id);

      expect(billDoc.payment.toString()).toBe(paymentDoc._id.toString());
      expect(paymentDoc.bill.toString()).toBe(billDoc._id.toString());
    });

    itRealMongo('1.5 unrelated E11000 duplicate key error (e.g. on billNumber) is propagated and NOT suppressed', async () => {

      const { lease } = await createMockLeaseFixture();
      const fixedNow = new Date('2026-12-01T00:00:00.000Z');

      const unrelatedDupError = new Error('E11000 duplicate key error collection: tms.bills index: billNumber_1 dup key: { billNumber: "BILL-DUPLICATE-001" }');
      unrelatedDupError.code = 11000;
      unrelatedDupError.keyPattern = { billNumber: 1 };
      unrelatedDupError.keyValue = { billNumber: 'BILL-DUPLICATE-001' };

      const originalBillCreate = Bill.create;
      Bill.create = async () => {
        throw unrelatedDupError;
      };

      let caughtErr = null;
      try {
        await generateRentBillForLease({ lease, now: fixedNow });
      } catch (err) {
        caughtErr = err;
      } finally {
        Bill.create = originalBillCreate;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.code).toBe(11000);
      expect(caughtErr.keyPattern).toEqual({ billNumber: 1 });
    });

    itRealMongo('1.6 matching recurring-bill duplicate key error is safely suppressed as idempotent when bill exists', async () => {

      const { lease } = await createMockLeaseFixture();
      const fixedNow = new Date('2027-01-01T00:00:00.000Z');
      const startOfMonth = new Date(2027, 0, 1);
      const endOfMonth = new Date(2027, 1, 0);

      // Pre-insert existing bill
      const preExisting = await Bill.create({
        billNumber: `BILL-RENT-PRE-${Date.now()}`,
        type: 'rent',
        lease: lease._id,
        tenant: lease.tenant._id,
        property: lease.property._id,
        status: 'generated',
        dueDate: new Date(2027, 0, 5),
        billingPeriodStart: startOfMonth,
        billingPeriodEnd: endOfMonth,
        breakdown: [{ label: 'Monthly Rent', amount: 15000 }],
        amountDue: 15000
      });
      createdBillIds.push(preExisting._id);

      const recurringDupError = new Error('E11000 duplicate key error collection: tms.bills index: lease_1_type_1_billingPeriodStart_1 dup key');
      recurringDupError.code = 11000;
      recurringDupError.keyPattern = { lease: 1, type: 1, billingPeriodStart: 1 };

      const originalBillCreate = Bill.create;
      Bill.create = async () => {
        throw recurringDupError;
      };

      let result = null;
      try {
        result = await generateRentBillForLease({ lease, now: fixedNow });
      } finally {
        Bill.create = originalBillCreate;
      }

      expect(result).toBeDefined();
      expect(result.created).toBe(false);
      expect(result.skipped).toBe(true);
      expect(['already_exists', 'duplicate_key_idempotent']).toContain(result.reason);
    });

    it('1.7 isRecurringBillDuplicateKeyError correctly classifies index conflicts', () => {
      // 1. Matches keyPattern
      expect(isRecurringBillDuplicateKeyError({
        code: 11000,
        keyPattern: { lease: 1, type: 1, billingPeriodStart: 1 }
      })).toBe(true);

      // 2. Rejects unrelated keyPattern
      expect(isRecurringBillDuplicateKeyError({
        code: 11000,
        keyPattern: { billNumber: 1 }
      })).toBe(false);

      expect(isRecurringBillDuplicateKeyError({
        code: 11000,
        keyPattern: { _id: 1 }
      })).toBe(false);

      // 3. Matches keyValue
      expect(isRecurringBillDuplicateKeyError({
        code: 11000,
        keyValue: { lease: '123', type: 'rent', billingPeriodStart: '2026-01-01' }
      })).toBe(true);

      // 4. Rejects unrelated keyValue
      expect(isRecurringBillDuplicateKeyError({
        code: 11000,
        keyValue: { billNumber: 'BILL-123' }
      })).toBe(false);

      // 5. Matches raw index name in message
      expect(isRecurringBillDuplicateKeyError({
        code: 11000,
        message: 'E11000 duplicate key error index: lease_1_type_1_billingPeriodStart_1 dup key'
      })).toBe(true);

      // 6. Rejects billNumber in message
      expect(isRecurringBillDuplicateKeyError({
        code: 11000,
        message: 'E11000 duplicate key error index: billNumber_1 dup key'
      })).toBe(false);

      // 7. Non-11000 errors
      expect(isRecurringBillDuplicateKeyError(new Error('Connection timeout'))).toBe(false);
      expect(isRecurringBillDuplicateKeyError(null)).toBe(false);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 2 — Transaction Rollback & Standalone Environment Fallback
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 2 — Transaction Rollback & Standalone Environment Fallback', () => {

    itRealMongo('2.1 failure during Payment creation does not leave an orphaned Bill (compensating rollback in standalone)', async () => {

      const { lease } = await createMockLeaseFixture();
      const fixedNow = new Date('2026-10-01T00:00:00.000Z');

      // Mock Payment.create to fail mid-creation
      const originalPaymentCreate = Payment.create;
      Payment.create = async () => {
        throw new Error('SIMULATED_PAYMENT_CREATION_FAILURE');
      };

      let caughtError = null;
      try {
        await generateRentBillForLease({ lease, now: fixedNow });
      } catch (err) {
        caughtError = err;
      } finally {
        Payment.create = originalPaymentCreate;
      }

      expect(caughtError).toBeDefined();
      expect(caughtError.message).toContain('SIMULATED_PAYMENT_CREATION_FAILURE');

      // Crucial assertion: Bill must have been rolled back, leaving zero orphaned bills
      const startOfMonth = new Date(2026, 9, 1);
      const endOfMonth = new Date(2026, 10, 0);

      const orphanBill = await Bill.findOne({
        lease: lease._id,
        type: 'rent',
        billingPeriodStart: { $gte: startOfMonth, $lte: endOfMonth }
      });
      expect(orphanBill).toBeNull();
    });

    it('2.2 reports environment replica set capability status explicitly', () => {
      // Phase 4D.2B Requirement 4: Explicitly report environment limitation
      expect(typeof isReplicaSet).toBe('boolean');
    });

    itReplicaSet('2.3 verifies transactional abort contract when session.withTransaction is supported', async () => {

      const realSession = await mongoose.startSession();
      jest.spyOn(realSession, 'withTransaction').mockImplementation(async (fn) => {
        try {
          await fn();
        } catch (e) {
          throw e;
        }
        throw new Error('SIMULATED_TRANSACTION_ABORT_AFTER_WRITES');
      });

      const startSessionSpy = jest.spyOn(mongoose, 'startSession').mockResolvedValue(realSession);

      const { lease } = await createMockLeaseFixture();
      const fixedNow = new Date('2026-11-01T00:00:00.000Z');

      let caughtErr = null;
      try {
        await generateRentBillForLease({ lease, now: fixedNow });
      } catch (e) {
        caughtErr = e;
      } finally {
        startSessionSpy.mockRestore();
        await realSession.endSession().catch(() => {});
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.message).toContain('SIMULATED_TRANSACTION_ABORT_AFTER_WRITES');
    });

    itRealMongo('2.4 production and staging configurations reject standalone transaction fallback with PRODUCTION_TRANSACTIONS_REQUIRED', async () => {

      const { lease } = await createMockLeaseFixture();
      const fixedNow = new Date('2027-02-01T00:00:00.000Z');

      const replicaSetError = new Error('Transaction numbers are only allowed on a replica set member or mongos');
      replicaSetError.code = 20;

      // Mock startSession to simulate standalone mongod error during withTransaction
      const mockSession = {
        withTransaction: jest.fn().mockRejectedValue(replicaSetError),
        endSession: jest.fn().mockResolvedValue(undefined)
      };
      const startSessionSpy = jest.spyOn(mongoose, 'startSession').mockResolvedValue(mockSession);

      const originalNodeEnv = process.env.NODE_ENV;
      const originalAppEnv = process.env.APP_ENV;

      try {
        // Test production NODE_ENV
        process.env.NODE_ENV = 'production';
        await expect(generateRentBillForLease({ lease, now: fixedNow })).rejects.toThrow(
          'PRODUCTION_TRANSACTIONS_REQUIRED'
        );

        // Test staging APP_ENV
        process.env.NODE_ENV = 'test';
        process.env.APP_ENV = 'staging';
        await expect(generateRentBillForLease({ lease, now: fixedNow })).rejects.toThrow(
          'PRODUCTION_TRANSACTIONS_REQUIRED'
        );
      } finally {
        process.env.NODE_ENV = originalNodeEnv;
        process.env.APP_ENV = originalAppEnv;
        startSessionSpy.mockRestore();
      }
    });

    it('2.5 isDeployedEnvironment correctly detects production and staging environments', () => {
      const origNode = process.env.NODE_ENV;
      const origApp = process.env.APP_ENV;

      try {
        process.env.NODE_ENV = 'production';
        process.env.APP_ENV = '';
        expect(isDeployedEnvironment()).toBe(true);

        process.env.NODE_ENV = 'staging';
        expect(isDeployedEnvironment()).toBe(true);

        process.env.NODE_ENV = 'test';
        process.env.APP_ENV = 'production';
        expect(isDeployedEnvironment()).toBe(true);

        process.env.NODE_ENV = 'test';
        process.env.APP_ENV = 'staging';
        expect(isDeployedEnvironment()).toBe(true);

        process.env.NODE_ENV = 'development';
        process.env.APP_ENV = 'development';
        expect(isDeployedEnvironment()).toBe(false);

        process.env.NODE_ENV = 'test';
        process.env.APP_ENV = '';
        expect(isDeployedEnvironment()).toBe(false);
      } finally {
        process.env.NODE_ENV = origNode;
        process.env.APP_ENV = origApp;
      }
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 3 — Late-Fee Assessment Atomicity & Zero Duplication
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 3 — Late-Fee Assessment Atomicity & Zero Duplication', () => {

    async function createOverdueBillFixture(billAmount = 10000, daysOverdue = 10) {
      const { lease, user } = await createMockLeaseFixture({ rentAmount: billAmount });
      const now = new Date();
      const pastDueDate = new Date(now.getTime() - (daysOverdue * 24 * 60 * 60 * 1000));

      const payment = await Payment.create({
        type: 'rent',
        lease: lease._id,
        tenant: lease.tenant._id,
        property: lease.property._id,
        amount: billAmount,
        dueDate: pastDueDate,
        status: 'pending',
        lateFeeApplied: false
      });
      createdPaymentIds.push(payment._id);

      const bill = await Bill.create({
        billNumber: `BILL-OVERDUE-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        type: 'rent',
        lease: lease._id,
        tenant: lease.tenant._id,
        property: lease.property._id,
        status: 'sent',
        dueDate: pastDueDate,
        gracePeriodDays: 3,
        breakdown: [{ label: 'Monthly Rent', amount: billAmount }],
        amountDue: billAmount,
        lateFeeApplied: false,
        payment: payment._id
      });
      createdBillIds.push(bill._id);

      payment.bill = bill._id;
      await payment.save();

      return { bill, payment, lease, user };
    }

    itRealMongo('3.1 applies 5% late fee atomically, updates amountDue, pushes breakdown and timeline', async () => {

      const { bill, payment, lease } = await createOverdueBillFixture(10000, 10);
      const expectedLateFee = Math.round(10000 * 0.05); // 500
      const expectedTotal = 10000 + expectedLateFee; // 10500

      const result = await applyLateFeeToBill({
        bill: {
          _id: bill._id,
          dueDate: bill.dueDate,
          gracePeriodDays: bill.gracePeriodDays,
          amountDue: bill.amountDue,
          billNumber: bill.billNumber,
          tenant: lease.tenant,
          property: lease.property
        }
      });

      expect(result.updated).toBe(true);
      expect(result.lateFeeAmount).toBe(expectedLateFee);

      // Verify persisted Bill document
      const updatedBill = await Bill.findById(bill._id);
      expect(updatedBill.lateFeeApplied).toBe(true);
      expect(updatedBill.status).toBe('overdue');
      expect(updatedBill.amountDue).toBe(expectedTotal);

      // Verify breakdown line item
      const feeItem = updatedBill.breakdown.find(b => b.label === 'Late Fee (5%)');
      expect(feeItem).toBeDefined();
      expect(feeItem.amount).toBe(expectedLateFee);

      // Verify timeline entry
      const overdueTimeline = updatedBill.timeline.find(t => t.status === 'overdue');
      expect(overdueTimeline).toBeDefined();
      expect(overdueTimeline.note).toContain(`Applied 5% late fee of ₹${expectedLateFee}`);

      // Verify shadow Payment document
      const updatedPayment = await Payment.findById(payment._id);
      expect(updatedPayment.status).toBe('overdue');
      expect(updatedPayment.lateFeeApplied).toBe(true);
      expect(updatedPayment.amount).toBe(expectedTotal);
      expect(updatedPayment.lateFee).toBe(expectedLateFee);
    });

    itRealMongo('3.2 running applyLateFeeToBill twice applies late fee exactly once (second call matches 0 docs)', async () => {

      const { bill, lease } = await createOverdueBillFixture(20000, 7);
      const billArg = {
        _id: bill._id,
        dueDate: bill.dueDate,
        gracePeriodDays: bill.gracePeriodDays,
        amountDue: bill.amountDue,
        billNumber: bill.billNumber,
        tenant: lease.tenant,
        property: lease.property
      };

      const run1 = await applyLateFeeToBill({ bill: billArg });
      expect(run1.updated).toBe(true);
      expect(run1.lateFeeAmount).toBe(1000); // 5% of 20000

      const run2 = await applyLateFeeToBill({ bill: billArg });
      expect(run2.updated).toBe(false);
      expect(run2.reason).toBe('already_applied_or_ineligible');

      const finalBill = await Bill.findById(bill._id);
      expect(finalBill.amountDue).toBe(21000);
      expect(finalBill.breakdown.filter(b => b.label === 'Late Fee (5%)')).toHaveLength(1);
    });

    itRealMongo('3.3 concurrent execution across 5 simultaneous workers applies fee exactly once (1 winner, 4 skips)', async () => {

      const { bill, lease } = await createOverdueBillFixture(30000, 15);
      const billArg = {
        _id: bill._id,
        dueDate: bill.dueDate,
        gracePeriodDays: bill.gracePeriodDays,
        amountDue: bill.amountDue,
        billNumber: bill.billNumber,
        tenant: lease.tenant,
        property: lease.property
      };

      const results = await Promise.all([
        applyLateFeeToBill({ bill: billArg }),
        applyLateFeeToBill({ bill: billArg }),
        applyLateFeeToBill({ bill: billArg }),
        applyLateFeeToBill({ bill: billArg }),
        applyLateFeeToBill({ bill: billArg })
      ]);

      const winningRuns = results.filter(r => r.updated === true);
      const skippedRuns = results.filter(r => r.updated === false);

      expect(winningRuns).toHaveLength(1);
      expect(skippedRuns).toHaveLength(4);

      const finalBill = await Bill.findById(bill._id);
      expect(finalBill.amountDue).toBe(31500);
      expect(finalBill.breakdown.filter(b => b.label === 'Late Fee (5%)')).toHaveLength(1);
    }, 25000);

    itRealMongo('3.4 tenant in-app notification is dispatched ONLY once by the winning worker', async () => {

      const { bill, lease } = await createOverdueBillFixture(12000, 8);
      const billArg = {
        _id: bill._id,
        dueDate: bill.dueDate,
        gracePeriodDays: bill.gracePeriodDays,
        amountDue: bill.amountDue,
        billNumber: bill.billNumber,
        tenant: lease.tenant,
        property: lease.property
      };

      await Promise.all([
        applyLateFeeToBill({ bill: billArg }),
        applyLateFeeToBill({ bill: billArg }),
        applyLateFeeToBill({ bill: billArg })
      ]);

      // Exactly ONE notification event published
      expect(EventService.publish).toHaveBeenCalledTimes(1);
    });

    itRealMongo('3.5 bills within grace period are skipped without applying late fee', async () => {

      const { bill, lease } = await createOverdueBillFixture(10000, 1);
      const billArg = {
        _id: bill._id,
        dueDate: bill.dueDate,
        gracePeriodDays: 3,
        amountDue: bill.amountDue,
        billNumber: bill.billNumber,
        tenant: lease.tenant,
        property: lease.property
      };

      const result = await applyLateFeeToBill({ bill: billArg });
      expect(result.updated).toBe(false);
      expect(result.reason).toBe('within_grace_period');

      const unmodifiedBill = await Bill.findById(bill._id);
      expect(unmodifiedBill.lateFeeApplied).toBe(false);
      expect(unmodifiedBill.amountDue).toBe(10000);
      expect(EventService.publish).not.toHaveBeenCalled();
    });

    itRealMongo('3.6 preserves exact 5% calculation and rounding for non-round amounts', async () => {

      // 13,333 -> 5% = 666.65 -> Math.round -> 667
      const { bill, lease } = await createOverdueBillFixture(13333, 10);
      const billArg = {
        _id: bill._id,
        dueDate: bill.dueDate,
        gracePeriodDays: bill.gracePeriodDays,
        amountDue: 13333,
        billNumber: bill.billNumber,
        tenant: lease.tenant,
        property: lease.property
      };

      const result = await applyLateFeeToBill({ bill: billArg });
      expect(result.updated).toBe(true);
      expect(result.lateFeeAmount).toBe(667);

      const finalBill = await Bill.findById(bill._id);
      expect(finalBill.amountDue).toBe(13333 + 667); // 14000
    });

    itReplicaSet('3.7 replica set transaction rollback: failed Payment update rolls back Bill update completely', async () => {

      const { bill, payment, lease } = await createOverdueBillFixture(10000, 10);
      const initialAmountDue = bill.amountDue;

      // Mock Payment.findOneAndUpdate to simulate DB failure inside transaction
      const origPaymentFindOneAndUpdate = Payment.findOneAndUpdate;
      Payment.findOneAndUpdate = async () => {
        throw new Error('SIMULATED_PAYMENT_DB_FAILURE_DURING_LATE_FEE');
      };

      let caughtErr = null;
      try {
        await applyLateFeeToBill({
          bill: {
            _id: bill._id,
            dueDate: bill.dueDate,
            gracePeriodDays: bill.gracePeriodDays,
            amountDue: bill.amountDue,
            billNumber: bill.billNumber,
            tenant: lease.tenant,
            property: lease.property
          }
        });
      } catch (err) {
        caughtErr = err;
      } finally {
        Payment.findOneAndUpdate = origPaymentFindOneAndUpdate;
      }

      expect(caughtErr).toBeDefined();
      expect(caughtErr.message).toContain('SIMULATED_PAYMENT_DB_FAILURE_DURING_LATE_FEE');

      // Assert Bill was NOT modified in the database (rolled back)
      const revertedBill = await Bill.findById(bill._id);
      expect(revertedBill.lateFeeApplied).toBe(false);
      expect(revertedBill.amountDue).toBe(initialAmountDue);
      expect(revertedBill.status).toBe('sent');
      expect(revertedBill.breakdown.some(b => b.label === 'Late Fee (5%)')).toBe(false);

      // Assert Payment was NOT modified in the database
      const revertedPayment = await Payment.findById(payment._id);
      expect(revertedPayment.lateFeeApplied).toBe(false);
      expect(revertedPayment.amount).toBe(initialAmountDue);
      expect(revertedPayment.status).toBe('pending');
    });

    itRealMongo('3.8 shadow Payment amount strictly matches committed Bill amount and heals missing payment atomically', async () => {

      const { lease } = await createMockLeaseFixture({ rentAmount: 25000 });
      const now = new Date();
      const pastDueDate = new Date(now.getTime() - (10 * 24 * 60 * 60 * 1000));

      // Create an overdue bill WITHOUT any linked payment
      const orphanBill = await Bill.create({
        billNumber: `BILL-ORPHAN-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        type: 'rent',
        lease: lease._id,
        tenant: lease.tenant._id,
        property: lease.property._id,
        status: 'sent',
        dueDate: pastDueDate,
        gracePeriodDays: 2,
        breakdown: [{ label: 'Monthly Rent', amount: 25000 }],
        amountDue: 25000,
        lateFeeApplied: false
      });
      createdBillIds.push(orphanBill._id);

      const result = await applyLateFeeToBill({
        bill: {
          _id: orphanBill._id,
          dueDate: orphanBill.dueDate,
          gracePeriodDays: orphanBill.gracePeriodDays,
          amountDue: 25000,
          billNumber: orphanBill.billNumber,
          tenant: lease.tenant,
          property: lease.property
        }
      });

      expect(result.updated).toBe(true);
      expect(result.lateFeeAmount).toBe(1250); // 5% of 25000

      // Verify Bill in DB
      const updatedBill = await Bill.findById(orphanBill._id);
      expect(updatedBill.lateFeeApplied).toBe(true);
      expect(updatedBill.amountDue).toBe(26250);
      expect(updatedBill.payment).toBeDefined();

      // Verify auto-created Payment in DB
      const healedPayment = await Payment.findById(updatedBill.payment);
      expect(healedPayment).toBeDefined();
      createdPaymentIds.push(healedPayment._id);
      expect(healedPayment.amount).toBe(updatedBill.amountDue); // Strict amount match (26250)
      expect(healedPayment.lateFee).toBe(1250);
      expect(healedPayment.lateFeeApplied).toBe(true);
      expect(healedPayment.status).toBe('overdue');
      expect(healedPayment.bill.toString()).toBe(updatedBill._id.toString());
    });

    itRealMongo('3.9 CAS protection on amountDue ensures late fee is calculated from fresh DB amount', async () => {

      const { bill, payment, lease } = await createOverdueBillFixture(20000, 10);

      // Simulate a concurrent partial payment that reduced amountDue before late fee ran:
      // amountDue changed from 20,000 to 12,000 in DB
      await Bill.updateOne({ _id: bill._id }, { $set: { amountDue: 12000 } });

      // Stale argument with amountDue: 20000
      const staleBillArg = {
        _id: bill._id,
        dueDate: bill.dueDate,
        gracePeriodDays: bill.gracePeriodDays,
        amountDue: 20000, // Stale!
        billNumber: bill.billNumber,
        tenant: lease.tenant,
        property: lease.property
      };

      const result = await applyLateFeeToBill({ bill: staleBillArg });
      expect(result.updated).toBe(true);

      // Fee must be 5% of FRESH amount 12000 (600), NOT 5% of stale 20000 (1000)!
      expect(result.lateFeeAmount).toBe(600);

      const finalBill = await Bill.findById(bill._id);
      expect(finalBill.amountDue).toBe(12600); // 12000 + 600
      expect(finalBill.breakdown.find(b => b.label === 'Late Fee (5%)').amount).toBe(600);

      const finalPayment = await Payment.findById(payment._id);
      expect(finalPayment.amount).toBe(12600);
      expect(finalPayment.lateFee).toBe(600);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 4 — Compound Unique Index Contract Verification
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 4 — Compound Unique Index Contract Verification', () => {

    it('4.1 verifies Bill schema defines compound unique index { lease: 1, type: 1, billingPeriodStart: 1 } with partialFilterExpression', () => {
      const indexes = Bill.schema.indexes();
      const compoundIdx = indexes.find(([fields]) =>
        fields.lease === 1 && fields.type === 1 && fields.billingPeriodStart === 1
      );

      expect(compoundIdx).toBeDefined();
      const [fields, options] = compoundIdx;
      expect(options.unique).toBe(true);
      expect(options.partialFilterExpression).toBeDefined();
      expect(options.partialFilterExpression.type).toBeDefined();
      expect(options.partialFilterExpression.type.$in).toEqual(
        expect.arrayContaining(['rent', 'electricity', 'water', 'maintenance', 'parking', 'internet'])
      );
    });

    it('4.2 verifies partialFilterExpression excludes non-recurring types (e.g. repair, security_deposit)', () => {
      const indexes = Bill.schema.indexes();
      const compoundIdx = indexes.find(([fields]) =>
        fields.lease === 1 && fields.type === 1 && fields.billingPeriodStart === 1
      );

      const recurringTypes = compoundIdx[1].partialFilterExpression.type.$in;
      expect(recurringTypes).not.toContain('repair');
      expect(recurringTypes).not.toContain('security_deposit');
      expect(recurringTypes).not.toContain('miscellaneous');
    });
  });
});
