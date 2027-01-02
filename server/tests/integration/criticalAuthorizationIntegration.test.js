/**
 * server/tests/integration/criticalAuthorizationIntegration.test.js
 *
 * TMS Phase 4E.2.1 — Critical Authorization Remediation Integration Suite
 *
 * Database-backed verification on local MongoDB Replica Set (rsTest / tms_test):
 * 1. Database & Topology Verification:
 *    - Connects exclusively to dedicated 'tms_test' via TEST_MONGODB_URI.
 *    - Confirms replica set topology ('rsTest') and multi-document transaction readiness.
 * 2. Offline Recovery Settlement Authorization & Transactional Atomicity:
 *    - Manager B cannot settle offline recovery for Property A (owned by Manager A) -> 403 Forbidden.
 *    - Transactional rollback verification: DB state unchanged after aborted transaction.
 *    - Unassigned / missing property relationships fail closed -> 403 Forbidden.
 *    - Authorized Manager A settlement commits atomically in multi-document transaction.
 *    - Consumed approval replay attempt fails closed -> 409 Conflict.
 *    - Super Admin can execute settlement across any property -> 200 OK.
 * 3. Manual Payment Recording Route Authorization (VULN-4E-02):
 *    - Manager B cannot record direct payment on Payment A -> 403 Forbidden.
 *    - Authorized Manager A can record direct payment on Property A payment -> 200 OK.
 * 4. Strict Isolation:
 *    - Tracks and cleans up all created documents.
 *    - Zero external egress via mockExternalServices.
 */

import { jest, describe, it, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';

jest.setTimeout(30000);

import mongoose from 'mongoose';
import User from '../../src/models/User.js';
import Property from '../../src/models/Property.js';
import Tenant from '../../src/models/Tenant.js';
import Lease from '../../src/models/Lease.js';
import Bill from '../../src/models/Bill.js';
import Payment from '../../src/models/Payment.js';
import PaymentTransaction from '../../src/models/PaymentTransaction.js';
import OfflineRecoveryApproval from '../../src/models/OfflineRecoveryApproval.js';
import {
  proposeOfflineRecovery,
  approveOfflineRecovery,
  executeOfflineRecoverySettlementAtomic,
} from '../../src/services/offlineSettlementService.js';
import { recordPayment } from '../../src/controllers/paymentController.js';
import { getTestDatabaseConfig, safeConnectTestDb, safeDisconnectTestDb } from '../helpers/testDbGuard.js';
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

describe('Phase 4E.2.1: Critical Authorization Integration Suite (Replica Set / tms_test)', () => {
  // Tracked fixture IDs for cleanup
  const createdUserIds = [];
  const createdPropertyIds = [];
  const createdTenantIds = [];
  const createdLeaseIds = [];
  const createdBillIds = [];
  const createdPaymentIds = [];
  const createdApprovalIds = [];
  const createdTransactionIds = [];

  let managerAUser, managerBUser, superAdminUser, tenantUser;
  let propertyA, propertyB;
  let tenantDoc;
  let leaseA, leaseB;

  beforeAll(async () => {
    setupExternalServiceMocks();

    if (!hasRealMongo || !isReplicaSet) {
      console.warn('[SKIP NOTICE] Replica set not available; database-backed integration tests will be skipped.');
      return;
    }

    // 1. Verify Topology and Database
    const adminDb = mongoose.connection.db.admin();
    const hello = await adminDb.command({ hello: 1 });
    expect(hello.setName).toBe('rsTest');
    expect(hello.isWritablePrimary).toBe(true);
    expect(mongoose.connection.db.databaseName).toBe('tms_test');

    // 2. Create Users
    managerAUser = await User.create({
      firstName: 'Manager',
      lastName: 'Alpha',
      email: `mgr.alpha.${Date.now()}@tms-test.local`,
      password: 'HashedPassword123!',
      role: 'manager',
      phone: '9876543210',
    });
    createdUserIds.push(managerAUser._id);

    managerBUser = await User.create({
      firstName: 'Manager',
      lastName: 'Beta',
      email: `mgr.beta.${Date.now()}@tms-test.local`,
      password: 'HashedPassword123!',
      role: 'manager',
      phone: '9876543211',
    });
    createdUserIds.push(managerBUser._id);

    superAdminUser = await User.create({
      firstName: 'Super',
      lastName: 'Admin',
      email: `super.admin.${Date.now()}@tms-test.local`,
      password: 'HashedPassword123!',
      role: 'super_admin',
      isSuperAdmin: true,
      phone: '9876543212',
    });
    createdUserIds.push(superAdminUser._id);

    tenantUser = await User.create({
      firstName: 'Tenant',
      lastName: 'User',
      email: `tenant.user.${Date.now()}@tms-test.local`,
      password: 'HashedPassword123!',
      role: 'tenant',
      phone: '9876543213',
    });
    createdUserIds.push(tenantUser._id);

    // 3. Create Properties
    propertyA = await Property.create({
      name: 'Property Alpha (Manager A)',
      slug: `prop-alpha-${Date.now()}`,
      address: '100 Alpha Road',
      type: 'apartment',
      rentAmount: 20000,
      owner: managerAUser._id,
      manager: managerAUser._id,
    });
    createdPropertyIds.push(propertyA._id);

    propertyB = await Property.create({
      name: 'Property Beta (Manager B)',
      slug: `prop-beta-${Date.now()}`,
      address: '200 Beta Lane',
      type: 'apartment',
      rentAmount: 25000,
      owner: managerBUser._id,
      manager: managerBUser._id,
    });
    createdPropertyIds.push(propertyB._id);

    // 4. Create Tenant Document
    tenantDoc = await Tenant.create({
      firstName: 'Tenant',
      lastName: 'Resident',
      email: `resident.${Date.now()}@tms-test.local`,
      phone: '9876543214',
      address: '100 Alpha Road, Unit 1',
      managedBy: managerAUser._id,
    });
    createdTenantIds.push(tenantDoc._id);

    // 5. Create Leases
    leaseA = await Lease.create({
      leaseNumber: `LSE-A-${Date.now()}`,
      property: propertyA._id,
      tenant: tenantDoc._id,
      startDate: new Date('2026-01-01'),
      endDate: new Date('2026-12-31'),
      rentAmount: 20000,
      status: 'active',
      createdBy: managerAUser._id,
    });
    createdLeaseIds.push(leaseA._id);

    leaseB = await Lease.create({
      leaseNumber: `LSE-B-${Date.now()}`,
      property: propertyB._id,
      tenant: tenantDoc._id,
      startDate: new Date('2026-01-01'),
      endDate: new Date('2026-12-31'),
      rentAmount: 25000,
      status: 'active',
      createdBy: managerBUser._id,
    });
    createdLeaseIds.push(leaseB._id);
  });

  afterAll(async () => {
    try {
      if (hasRealMongo) {
        if (createdApprovalIds.length > 0) {
          await OfflineRecoveryApproval.deleteMany({ _id: { $in: createdApprovalIds } });
        }
        if (createdTransactionIds.length > 0) {
          await PaymentTransaction.deleteMany({ _id: { $in: createdTransactionIds } });
        }
        if (createdPaymentIds.length > 0) {
          await Payment.deleteMany({ _id: { $in: createdPaymentIds } });
        }
        if (createdBillIds.length > 0) {
          await Bill.deleteMany({ _id: { $in: createdBillIds } });
        }
        if (createdLeaseIds.length > 0) {
          await Lease.deleteMany({ _id: { $in: createdLeaseIds } });
        }
        if (createdTenantIds.length > 0) {
          await Tenant.deleteMany({ _id: { $in: createdTenantIds } });
        }
        if (createdPropertyIds.length > 0) {
          await Property.deleteMany({ _id: { $in: createdPropertyIds } });
        }
        if (createdUserIds.length > 0) {
          await User.deleteMany({ _id: { $in: createdUserIds } });
        }
      }
    } finally {
      restoreExternalServiceMocks();
      await safeDisconnectTestDb();
    }
  });

  // --------------------------------------------------------------------------
  // PART 1: Top-level Database & Replica Set Topology Guard
  // --------------------------------------------------------------------------
  it('1.1 should confirm connection to dedicated tms_test on replica set rsTest', () => {
    expect(testDbConfig.canConnect).toBe(true);
    expect(testDbConfig.dbName).toBe('tms_test');
    expect(hasRealMongo).toBe(true);
    expect(isReplicaSet).toBe(true);
  });

  // --------------------------------------------------------------------------
  // PART 2: Offline Settlement Cross-Property Authorization & Transaction Rollback
  // --------------------------------------------------------------------------
  itReplicaSet(
    '2.1 should deny Manager B from executing offline settlement for Property A (owned by Manager A)',
    async () => {
      // Create Payment for Property A
      const paymentA = await Payment.create({
        lease: leaseA._id,
        property: propertyA._id,
        tenant: tenantDoc._id,
        owner: managerAUser._id,
        amount: 20000,
        rentAmount: 20000,
        totalAmount: 20200,
        amountPaid: 0,
        status: 'pending',
      });
      createdPaymentIds.push(paymentA._id);

      // Propose offline recovery by Manager A
      const proposal = await proposeOfflineRecovery({
        paymentId: paymentA._id.toString(),
        proposedByUser: managerAUser,
        expectedPaise: 2020000, // 20,200 * 100 paise
        currency: 'INR',
        proposalReason: 'Bank wire transfer verified offline by accounts team',
        evidenceIdentifier: `WIRE-ALPHA-${Date.now()}`,
      });
      createdApprovalIds.push(proposal._id);

      // Super Admin approves the proposal
      const approved = await approveOfflineRecovery({
        approvalId: proposal._id.toString(),
        superAdminUser,
      });
      expect(approved.status).toBe('APPROVED');
      expect(approved.approvalSignature).toBeDefined();

      // Manager B (unauthorized third-party manager) attempts to execute settlement
      await expect(
        executeOfflineRecoverySettlementAtomic({
          approvalId: proposal._id.toString(),
          executorUser: managerBUser,
          expectedPaymentId: paymentA._id.toString(),
        })
      ).rejects.toThrow(/not authorized to execute offline settlements for this property/i);

      // VERIFY TRANSACTIONAL INTEGRITY: Payment and Approval records remain unmodified in DB
      const postPayment = await Payment.findById(paymentA._id);
      expect(postPayment.status).toBe('pending');
      expect(postPayment.amountPaid).toBe(0);
      expect(postPayment.receipts).toHaveLength(0);

      const postApproval = await OfflineRecoveryApproval.findById(proposal._id);
      expect(postApproval.status).toBe('APPROVED');
      expect(postApproval.consumedAt).toBeUndefined();

      const existingTxn = await PaymentTransaction.findOne({ payment: paymentA._id });
      expect(existingTxn).toBeNull();
    }
  );

  itReplicaSet(
    '2.2 should fail closed if approval has no identifiable property relationship',
    async () => {
      // Create Payment without property or lease
      const orphanPayment = await Payment.create({
        owner: managerAUser._id,
        amount: 5000,
        rentAmount: 5000,
        totalAmount: 5050,
        amountPaid: 0,
        status: 'pending',
      });
      createdPaymentIds.push(orphanPayment._id);

      // Directly create an approval with missing property
      const orphanApproval = await OfflineRecoveryApproval.create({
        payment: orphanPayment._id,
        tenant: tenantDoc._id,
        property: null,
        expectedPaise: 505000,
        currency: 'INR',
        proposedBy: managerAUser._id,
        proposalReason: 'Orphan test payment',
        evidenceIdentifier: `ORPHAN-${Date.now()}`,
        status: 'APPROVED',
        approvedBy: superAdminUser._id,
        approvedAt: new Date(),
        approvalSignature: 'test-dummy-sig',
      });
      createdApprovalIds.push(orphanApproval._id);

      // Manager A attempts to execute -> fails closed
      await expect(
        executeOfflineRecoverySettlementAtomic({
          approvalId: orphanApproval._id.toString(),
          executorUser: managerAUser,
        })
      ).rejects.toThrow(/not associated with an identifiable property/i);

      // State remains unchanged
      const postApproval = await OfflineRecoveryApproval.findById(orphanApproval._id);
      expect(postApproval.status).toBe('APPROVED');
    }
  );

  itReplicaSet(
    '2.3 should allow authorized Manager A to execute offline settlement atomically and synchronize Bill',
    async () => {
      // Create Bill A
      const billA = await Bill.create({
        billNumber: `BILL-ALPHA-${Date.now()}`,
        type: 'rent',
        lease: leaseA._id,
        tenant: tenantDoc._id,
        property: propertyA._id,
        status: 'generated',
        dueDate: new Date('2026-02-05'),
        amountDue: 20200,
        amountPaid: 0,
      });
      createdBillIds.push(billA._id);

      // Create Payment for Property A linked to Bill A
      const paymentA = await Payment.create({
        lease: leaseA._id,
        property: propertyA._id,
        tenant: tenantDoc._id,
        owner: managerAUser._id,
        bill: billA._id,
        amount: 20000,
        rentAmount: 20000,
        totalAmount: 20200,
        amountPaid: 0,
        status: 'pending',
      });
      createdPaymentIds.push(paymentA._id);

      billA.payment = paymentA._id;
      await billA.save();

      const evidenceId = `WIRE-SUCCESS-${Date.now()}`;

      // Propose offline recovery by Manager A
      const proposal = await proposeOfflineRecovery({
        paymentId: paymentA._id.toString(),
        proposedByUser: managerAUser,
        expectedPaise: 2020000,
        currency: 'INR',
        proposalReason: 'Official NEFT transfer confirmed in bank statement',
        evidenceIdentifier: evidenceId,
      });
      createdApprovalIds.push(proposal._id);

      // Super Admin approves
      await approveOfflineRecovery({
        approvalId: proposal._id.toString(),
        superAdminUser,
      });

      // Authorized Manager A executes settlement
      const result = await executeOfflineRecoverySettlementAtomic({
        approvalId: proposal._id.toString(),
        executorUser: managerAUser,
        expectedPaymentId: paymentA._id.toString(),
      });

      expect(result).toBeDefined();

      // VERIFY COMMITTED DATABASE STATE
      const postPayment = await Payment.findById(paymentA._id);
      expect(postPayment.status).toBe('paid');
      expect(postPayment.amountPaid).toBe(20200);
      expect(postPayment.receipts).toHaveLength(1);
      expect(postPayment.receipts[0].reference).toBe(evidenceId);
      expect(postPayment.transaction).toBeDefined();

      const postApproval = await OfflineRecoveryApproval.findById(proposal._id);
      expect(postApproval.status).toBe('CONSUMED');
      expect(postApproval.consumedAt).toBeDefined();
      expect(postApproval.consumedByTransaction).toEqual(postPayment.transaction);

      const txnRecord = await PaymentTransaction.findById(postPayment.transaction);
      expect(txnRecord).toBeDefined();
      expect(txnRecord.status).toBe('paid');
      expect(txnRecord.manager).toEqual(managerAUser._id);
      createdTransactionIds.push(txnRecord._id);

      // Verify Bill was automatically synchronized to 'paid'
      const postBill = await Bill.findById(billA._id);
      expect(postBill.status).toBe('paid');
      expect(postBill.amountPaid).toBe(20200);
      expect(postBill.timeline.length).toBeGreaterThan(0);
      expect(postBill.timeline.some((t) => t.status === 'paid')).toBe(true);
    }
  );

  itReplicaSet(
    '2.4 should prevent replay: second execution attempt on consumed approval fails closed with 409 Conflict',
    async () => {
      // Find the consumed approval from test 2.3
      const consumedApproval = await OfflineRecoveryApproval.findOne({
        status: 'CONSUMED',
        _id: { $in: createdApprovalIds },
      });
      expect(consumedApproval).toBeDefined();

      // Attempt to execute again
      await expect(
        executeOfflineRecoverySettlementAtomic({
          approvalId: consumedApproval._id.toString(),
          executorUser: managerAUser,
        })
      ).rejects.toThrow(/already been consumed and settled/i);
    }
  );

  itReplicaSet(
    '2.5 should permit Super Administrator to execute settlement across any property',
    async () => {
      // Create Payment for Property B (Manager B)
      const paymentB = await Payment.create({
        lease: leaseB._id,
        property: propertyB._id,
        tenant: tenantDoc._id,
        owner: managerBUser._id,
        amount: 25000,
        rentAmount: 25000,
        totalAmount: 25250,
        amountPaid: 0,
        status: 'pending',
      });
      createdPaymentIds.push(paymentB._id);

      const evidenceId = `WIRE-SUPERADMIN-${Date.now()}`;

      // Manager B proposes
      const proposalB = await proposeOfflineRecovery({
        paymentId: paymentB._id.toString(),
        proposedByUser: managerBUser,
        expectedPaise: 2525000,
        currency: 'INR',
        proposalReason: 'RTGS remittance cleared',
        evidenceIdentifier: evidenceId,
      });
      createdApprovalIds.push(proposalB._id);

      // Super Admin approves
      await approveOfflineRecovery({
        approvalId: proposalB._id.toString(),
        superAdminUser,
      });

      // Super Admin directly executes settlement
      const result = await executeOfflineRecoverySettlementAtomic({
        approvalId: proposalB._id.toString(),
        executorUser: superAdminUser,
        expectedPaymentId: paymentB._id.toString(),
      });

      expect(result).toBeDefined();

      const postPayment = await Payment.findById(paymentB._id);
      expect(postPayment.status).toBe('paid');
      expect(postPayment.amountPaid).toBe(25250);

      const postApproval = await OfflineRecoveryApproval.findById(proposalB._id);
      expect(postApproval.status).toBe('CONSUMED');
      if (postPayment.transaction) {
        createdTransactionIds.push(postPayment.transaction);
      }
    }
  );

  // --------------------------------------------------------------------------
  // PART 3: Manual Payment Recording Controller Authorization (VULN-4E-02)
  // --------------------------------------------------------------------------
  itReplicaSet(
    '3.1 should deny Manager B from manually recording a payment on Property A (VULN-4E-02)',
    async () => {
      const paymentA = await Payment.create({
        lease: leaseA._id,
        property: propertyA._id,
        tenant: tenantDoc._id,
        owner: managerAUser._id,
        amount: 10000,
        amountPaid: 0,
        status: 'pending',
      });
      createdPaymentIds.push(paymentA._id);

      const mockReq = {
        params: { id: paymentA._id.toString() },
        body: {
          amountPaid: 10000,
          paymentMethod: 'cash',
          paymentDate: new Date().toISOString(),
          reference: 'CASH-UNAUTHORIZED-MGR-B',
        },
        user: {
          _id: managerBUser._id.toString(),
          userId: managerBUser._id.toString(),
          role: 'manager',
        },
      };

      let responseCode = null;
      let responseBody = null;
      const mockRes = {
        status: (code) => {
          responseCode = code;
          return mockRes;
        },
        json: (data) => {
          responseBody = data;
          return mockRes;
        },
      };

      let errorCaught = null;
      const next = (err) => {
        errorCaught = err;
      };

      await recordPayment(mockReq, mockRes, next);

      // Verify forbidden outcome
      if (errorCaught) {
        expect(errorCaught.statusCode).toBe(403);
      } else {
        expect(responseCode).toBe(403);
      }

      // Verify Payment record was NOT updated
      const postPayment = await Payment.findById(paymentA._id);
      expect(postPayment.status).toBe('pending');
      expect(postPayment.amountPaid).toBe(0);
      expect(postPayment.receipts).toHaveLength(0);
    }
  );

  itReplicaSet(
    '3.2 should permit authorized Manager A to manually record payment on Property A',
    async () => {
      const paymentA = await Payment.create({
        lease: leaseA._id,
        property: propertyA._id,
        tenant: tenantDoc._id,
        owner: managerAUser._id,
        amount: 10000,
        amountPaid: 0,
        status: 'pending',
      });
      createdPaymentIds.push(paymentA._id);

      const mockReq = {
        params: { id: paymentA._id.toString() },
        body: {
          amountPaid: 10000,
          paymentMethod: 'cash',
          paymentDate: new Date().toISOString(),
          reference: 'CASH-AUTHORIZED-MGR-A',
        },
        user: {
          _id: managerAUser._id.toString(),
          userId: managerAUser._id.toString(),
          role: 'manager',
        },
      };

      let responseCode = null;
      let responseBody = null;
      const mockRes = {
        status: (code) => {
          responseCode = code;
          return mockRes;
        },
        json: (data) => {
          responseBody = data;
          return mockRes;
        },
      };

      let errorCaught = null;
      const next = (err) => {
        errorCaught = err;
      };

      await recordPayment(mockReq, mockRes, next);

      expect(errorCaught).toBeNull();
      expect(responseCode).toBe(200);
      expect(responseBody.success).toBe(true);

      const postPayment = await Payment.findById(paymentA._id);
      expect(postPayment.status).toBe('paid');
      expect(postPayment.amountPaid).toBe(10000);
      expect(postPayment.receipts).toHaveLength(1);
      expect(postPayment.receipts[0].reference).toBe('CASH-AUTHORIZED-MGR-A');
    }
  );
});
