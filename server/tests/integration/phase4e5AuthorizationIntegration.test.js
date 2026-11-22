/**
 * server/tests/integration/phase4e5AuthorizationIntegration.test.js
 *
 * TMS Phase 4E.5 — Medium-Severity Authorization Remediation Integration Suite
 *
 * Database-backed verification on dedicated local MongoDB Replica Set (rsTest / tms_test):
 * 1. Database & Safety Guard Verification:
 *    - Connects exclusively to dedicated 'tms_test' replica set via TEST_MONGODB_URI.
 *    - Confirms replica set topology ('rsTest') and write permissions (ALLOW_TEST_WRITES=true).
 * 2. Verification History Authorization (VULN-4E-09):
 *    - Tenant A reads own verification history (200), Tenant B fails closed with 403 Forbidden.
 *    - Tenant A attempting to read property or manager verification history fails closed with 403 Forbidden.
 *    - Manager A reads Property A verification history (200), Manager B fails closed with 403 Forbidden.
 *    - Manager A reads Tenant A verification history (lease on Property A) (200).
 *    - Manager A attempting to read Tenant B verification history (unrelated) fails closed with 403 Forbidden.
 *    - Admin and Super-Admin retain full administrative access across all entity types (200).
 *    - Technician and regular user fail closed with 403 Forbidden.
 * 3. Super-Admin Authorization Consistency (VULN-4E-10):
 *    - Super-Admin can access manager/admin maintenance endpoints (internal notes, costs, checklist, assign, escalate, override).
 *    - Route-level and controller-level authorization uniformly recognize super_admin.
 * 4. Lease Manager-Sign Authoritative Validation (VULN-4E-11):
 *    - Lease for property with manager: null strictly rejects rival managers with 403 Forbidden.
 *    - Assigned Manager A successfully counter-signs lease.
 *    - Rival Manager B strictly rejected with 403 Forbidden.
 *    - Reassigned manager: original manager rejected with 403 Forbidden.
 *    - Tenant, technician, and unauthorized roles rejected with 403 Forbidden.
 *    - Lease audit metadata and signature fields remain unmutated after unauthorized attempts.
 * 5. Supplementary Maintenance Upload Pre-Multer Protection:
 *    - Unauthorized tenant upload attempts rejected with 403 Forbidden before payload processing.
 *    - Zero orphaned files or metadata persisted.
 */

import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';

jest.setTimeout(45000);

import mongoose from 'mongoose';
import User from '../../src/models/User.js';
import Property from '../../src/models/Property.js';
import Tenant from '../../src/models/Tenant.js';
import Lease from '../../src/models/Lease.js';
import Verification from '../../src/models/Verification.js';
import Maintenance from '../../src/models/Maintenance.js';
import verificationService from '../../src/services/verificationService.js';

// Verification Controller
import {
  getHistoryByEntity,
  getLatestByEntity,
  getActivePropertyVerification,
  getVerificationById
} from '../../src/controllers/verificationController.js';

// Lease Controller
import { managerSignLease } from '../../src/controllers/leaseController.js';

// Maintenance Controller
import {
  authorizeTicketUploadAccess,
  uploadAttachments,
  addInternalNote,
  escalateTicket,
  updateCosts,
  updateChecklist,
  assignTechnician,
  overrideCheckInGps
} from '../../src/controllers/maintenanceController.js';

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

describe('Phase 4E.5: Medium-Severity Authorization Integration Suite (Replica Set / tms_test)', () => {
  // Tracked fixture IDs for cleanup
  const createdUserIds = [];
  const createdPropertyIds = [];
  const createdTenantIds = [];
  const createdLeaseIds = [];
  const createdVerificationIds = [];
  const createdMaintenanceIds = [];

  // Users
  let superAdminUser, adminUser, managerAUser, managerBUser, tenantAUser, tenantBUser, technicianUser;
  let timestamp;

  // Properties
  let propA, propB, propUnmanaged;

  // Tenant documents
  let tenantDocA, tenantDocB;

  // Leases
  let leaseA, leaseUnmanaged;

  // Verifications
  let vrfTenantA, vrfTenantB, vrfPropA, vrfPropB;

  // Maintenance Ticket
  let ticketA;

  beforeAll(async () => {
    if (!hasRealMongo || !isReplicaSet) return;
    setupExternalServiceMocks();

    timestamp = Date.now();

    // 1. Create Users
    [superAdminUser, adminUser, managerAUser, managerBUser, tenantAUser, tenantBUser, technicianUser] = await Promise.all([
      User.create({
        firstName: 'Super',
        lastName: 'Admin',
        email: `superadmin_4e5_${timestamp}@test.com`,
        password: 'Password123!',
        role: 'super_admin',
        isSuperAdmin: true,
        isActive: true,
      }),
      User.create({
        firstName: 'Regular',
        lastName: 'Admin',
        email: `admin_4e5_${timestamp}@test.com`,
        password: 'Password123!',
        role: 'admin',
        isSuperAdmin: false,
        isActive: true,
      }),
      User.create({
        firstName: 'Manager',
        lastName: 'Alpha',
        email: `managerA_4e5_${timestamp}@test.com`,
        password: 'Password123!',
        role: 'manager',
        isActive: true,
      }),
      User.create({
        firstName: 'Manager',
        lastName: 'Beta',
        email: `managerB_4e5_${timestamp}@test.com`,
        password: 'Password123!',
        role: 'manager',
        isActive: true,
      }),
      User.create({
        firstName: 'Tenant',
        lastName: 'Alice',
        email: `tenantA_4e5_${timestamp}@test.com`,
        password: 'Password123!',
        role: 'tenant',
        isActive: true,
      }),
      User.create({
        firstName: 'Tenant',
        lastName: 'Bob',
        email: `tenantB_4e5_${timestamp}@test.com`,
        password: 'Password123!',
        role: 'tenant',
        isActive: true,
      }),
      User.create({
        firstName: 'Tech',
        lastName: 'Tom',
        email: `technician_4e5_${timestamp}@test.com`,
        password: 'Password123!',
        role: 'technician',
        isActive: true,
      }),
    ]);

    createdUserIds.push(
      superAdminUser._id, adminUser._id, managerAUser._id, managerBUser._id,
      tenantAUser._id, tenantBUser._id, technicianUser._id
    );

    // 2. Create Properties
    [propA, propB, propUnmanaged] = await Promise.all([
      Property.create({
        name: `Property Alpha 4E5 ${timestamp}`,
        address: '100 Alpha Boulevard',
        city: 'Mumbai',
        state: 'Maharashtra',
        country: 'India',
        rentAmount: 35000,
        type: 'apartment',
        owner: managerAUser._id,
        manager: managerAUser._id,
        status: 'occupied',
        publishStatus: 'published',
      }),
      Property.create({
        name: `Property Beta 4E5 ${timestamp}`,
        address: '200 Beta Road',
        city: 'Mumbai',
        state: 'Maharashtra',
        country: 'India',
        rentAmount: 45000,
        type: 'apartment',
        owner: managerBUser._id,
        manager: managerBUser._id,
        status: 'occupied',
        publishStatus: 'published',
      }),
      Property.create({
        name: `Property Unmanaged 4E5 ${timestamp}`,
        address: '300 Orphan Street',
        city: 'Mumbai',
        state: 'Maharashtra',
        country: 'India',
        rentAmount: 25000,
        type: 'apartment',
        owner: managerAUser._id,
        manager: null, // Null manager!
        status: 'available',
        publishStatus: 'published',
      }),
    ]);

    createdPropertyIds.push(propA._id, propB._id, propUnmanaged._id);

    // 3. Create Tenant documents
    [tenantDocA, tenantDocB] = await Promise.all([
      Tenant.create({
        firstName: 'Tenant',
        lastName: 'Alice',
        email: tenantAUser.email,
        phone: '+919876543210',
        address: '100 Alpha Boulevard',
        managedBy: managerAUser._id,
        status: 'active',
      }),
      Tenant.create({
        firstName: 'Tenant',
        lastName: 'Bob',
        email: tenantBUser.email,
        phone: '+919876543211',
        address: '200 Beta Road',
        managedBy: managerBUser._id,
        status: 'active',
      }),
    ]);

    createdTenantIds.push(tenantDocA._id, tenantDocB._id);

    // 4. Create Leases
    const startDate = new Date();
    const endDate = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

    [leaseA, leaseUnmanaged] = await Promise.all([
      Lease.create({
        leaseNumber: `LSE-4E5-A-${timestamp}`,
        property: propA._id,
        tenant: tenantDocA._id,
        createdBy: managerAUser._id,
        startDate,
        endDate,
        rentAmount: 35000,
        status: 'pending',
        signature: 'tenant_sig_hash_alice',
        signatureType: 'draw',
        signedBy: 'Tenant Alice',
        signedAt: new Date(),
      }),
      Lease.create({
        leaseNumber: `LSE-4E5-UNM-${timestamp}`,
        property: propUnmanaged._id,
        tenant: tenantDocA._id,
        createdBy: managerAUser._id,
        startDate,
        endDate,
        rentAmount: 25000,
        status: 'pending',
        signature: 'tenant_sig_hash_alice',
        signatureType: 'draw',
        signedBy: 'Tenant Alice',
        signedAt: new Date(),
      }),
    ]);

    createdLeaseIds.push(leaseA._id, leaseUnmanaged._id);

    // 5. Create Verifications
    [vrfTenantA, vrfTenantB, vrfPropA, vrfPropB] = await Promise.all([
      Verification.create({
        verificationNumber: `VRF-4E5-TA-${timestamp}`,
        entityType: 'TENANT',
        entityId: tenantAUser._id,
        entityModel: 'User',
        status: 'APPROVED',
        submissionVersion: 1,
        isLatestVersion: true,
      }),
      Verification.create({
        verificationNumber: `VRF-4E5-TB-${timestamp}`,
        entityType: 'TENANT',
        entityId: tenantBUser._id,
        entityModel: 'User',
        status: 'APPROVED',
        submissionVersion: 1,
        isLatestVersion: true,
      }),
      Verification.create({
        verificationNumber: `VRF-4E5-PA-${timestamp}`,
        entityType: 'PROPERTY',
        entityId: propA._id,
        entityModel: 'Property',
        status: 'APPROVED',
        submissionVersion: 1,
        isLatestVersion: true,
      }),
      Verification.create({
        verificationNumber: `VRF-4E5-PB-${timestamp}`,
        entityType: 'PROPERTY',
        entityId: propB._id,
        entityModel: 'Property',
        status: 'APPROVED',
        submissionVersion: 1,
        isLatestVersion: true,
      }),
    ]);

    createdVerificationIds.push(vrfTenantA._id, vrfTenantB._id, vrfPropA._id, vrfPropB._id);

    // 6. Create Maintenance Ticket on Property A
    ticketA = await Maintenance.create({
      ticketCode: `TCK-4E5-${timestamp}`,
      property: propA._id,
      tenant: tenantDocA._id,
      requestedBy: tenantAUser._id,
      title: 'Plumbing leak in kitchen',
      description: 'Kitchen sink pipe dripping',
      category: 'plumbing',
      priority: 'medium',
      status: 'assigned',
      assignedTo: technicianUser._id,
    });

    createdMaintenanceIds.push(ticketA._id);
  });

  afterAll(async () => {
    if (!hasRealMongo || !isReplicaSet) return;
    restoreExternalServiceMocks();

    // Complete cleanup of test fixtures
    await Promise.all([
      User.deleteMany({ _id: { $in: createdUserIds } }),
      Property.deleteMany({ _id: { $in: createdPropertyIds } }),
      Tenant.deleteMany({ _id: { $in: createdTenantIds } }),
      Lease.deleteMany({ _id: { $in: createdLeaseIds } }),
      Verification.deleteMany({ _id: { $in: createdVerificationIds } }),
      Maintenance.deleteMany({ _id: { $in: createdMaintenanceIds } }),
    ]);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 1. VULN-4E-09: Verification History Authorization Tests
  // ─────────────────────────────────────────────────────────────────────────────
  describe('VULN-4E-09: Verification History Access Control', () => {
    itReplicaSet('Tenant A reads own verification history (200 OK)', async () => {
      const req = {
        params: { entityType: 'TENANT', entityId: tenantAUser._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant', email: tenantAUser.email },
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (data) => { resJson = data; } };
        },
      };

      await getHistoryByEntity(req, res);
      expect(resJson.success).toBe(true);
      expect(resJson.data).toBeInstanceOf(Array);
      expect(resJson.data.length).toBeGreaterThan(0);
      expect(resJson.data[0].verificationNumber).toBe(vrfTenantA.verificationNumber);
    });

    itReplicaSet('Tenant A strictly denied when attempting to read Tenant B history (403 Forbidden)', async () => {
      const req = {
        params: { entityType: 'TENANT', entityId: tenantBUser._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant', email: tenantAUser.email },
      };
      const res = {};

      await expect(getHistoryByEntity(req, res)).rejects.toThrow(
        'Forbidden: You can only access your own verification records'
      );
    });

    itReplicaSet('Tenant A strictly denied when attempting to read Property A history (403 Forbidden)', async () => {
      const req = {
        params: { entityType: 'PROPERTY', entityId: propA._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant', email: tenantAUser.email },
      };
      const res = {};

      await expect(getHistoryByEntity(req, res)).rejects.toThrow(
        'Forbidden: Access denied to this verification record'
      );
    });

    itReplicaSet('Manager A reads managed Property A verification history (200 OK)', async () => {
      const req = {
        params: { entityType: 'PROPERTY', entityId: propA._id.toString() },
        user: { userId: managerAUser._id.toString(), role: 'manager' },
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (data) => { resJson = data; } };
        },
      };

      await getHistoryByEntity(req, res);
      expect(resJson.success).toBe(true);
      expect(resJson.data[0].verificationNumber).toBe(vrfPropA.verificationNumber);
    });

    itReplicaSet('Manager A strictly denied when attempting to read Property B history (403 Forbidden)', async () => {
      const req = {
        params: { entityType: 'PROPERTY', entityId: propB._id.toString() },
        user: { userId: managerAUser._id.toString(), role: 'manager' },
      };
      const res = {};

      await expect(getHistoryByEntity(req, res)).rejects.toThrow(
        'Forbidden: Access denied to this property verification'
      );
    });

    itReplicaSet('Manager A reads Tenant A history (associated via managed Property A lease) (200 OK)', async () => {
      const req = {
        params: { entityType: 'TENANT', entityId: tenantAUser._id.toString() },
        user: { userId: managerAUser._id.toString(), role: 'manager' },
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (data) => { resJson = data; } };
        },
      };

      await getHistoryByEntity(req, res);
      expect(resJson.success).toBe(true);
      expect(resJson.data[0].verificationNumber).toBe(vrfTenantA.verificationNumber);
    });

    itReplicaSet('Manager A strictly denied when attempting to read unrelated Tenant B history (403 Forbidden)', async () => {
      const req = {
        params: { entityType: 'TENANT', entityId: tenantBUser._id.toString() },
        user: { userId: managerAUser._id.toString(), role: 'manager' },
      };
      const res = {};

      await expect(getHistoryByEntity(req, res)).rejects.toThrow(
        'Forbidden: Access denied to this tenant verification'
      );
    });

    itReplicaSet('Super-Admin has full administrative access to all entity verification histories (200 OK)', async () => {
      const req = {
        params: { entityType: 'TENANT', entityId: tenantBUser._id.toString() },
        user: { userId: superAdminUser._id.toString(), role: 'super_admin', isSuperAdmin: true },
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (data) => { resJson = data; } };
        },
      };

      await getHistoryByEntity(req, res);
      expect(resJson.success).toBe(true);
      expect(resJson.data[0].verificationNumber).toBe(vrfTenantB.verificationNumber);
    });

    itReplicaSet('Admin has full administrative access to all entity verification histories (200 OK)', async () => {
      const req = {
        params: { entityType: 'PROPERTY', entityId: propB._id.toString() },
        user: { userId: adminUser._id.toString(), role: 'admin', isSuperAdmin: false },
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (data) => { resJson = data; } };
        },
      };

      await getHistoryByEntity(req, res);
      expect(resJson.success).toBe(true);
      expect(resJson.data[0].verificationNumber).toBe(vrfPropB.verificationNumber);
    });

    itReplicaSet('Technician strictly denied verification history access (403 Forbidden)', async () => {
      const req = {
        params: { entityType: 'TENANT', entityId: tenantAUser._id.toString() },
        user: { userId: technicianUser._id.toString(), role: 'technician' },
      };
      const res = {};

      await expect(getHistoryByEntity(req, res)).rejects.toThrow(
        'Forbidden: Access denied to verification history'
      );
    });

    itReplicaSet('Invalid entityId format rejected with 400 Bad Request', async () => {
      const req = {
        params: { entityType: 'TENANT', entityId: 'not-a-valid-object-id' },
        user: { userId: adminUser._id.toString(), role: 'admin' },
      };
      const res = {};

      await expect(getHistoryByEntity(req, res)).rejects.toThrow('Invalid entityId format');
    });

    itReplicaSet('Direct verificationService.getHistoryByEntity throws 403 when caller is omitted (fail-closed)', async () => {
      await expect(verificationService.getHistoryByEntity('TENANT', tenantAUser._id.toString()))
        .rejects.toThrow('Caller context is required to access entity verification data');
    });

    itReplicaSet('Direct verificationService.getLatestByEntity throws 403 when caller is omitted (fail-closed)', async () => {
      await expect(verificationService.getLatestByEntity('TENANT', tenantAUser._id.toString()))
        .rejects.toThrow('Caller context is required to access entity verification data');
    });

    itReplicaSet('Direct verificationService.getHistoryByEntity permits trusted internal caller ({ isInternal: true })', async () => {
      const records = await verificationService.getHistoryByEntity('TENANT', tenantAUser._id.toString(), { isInternal: true });
      expect(Array.isArray(records)).toBe(true);
    });

    itReplicaSet('Direct verificationService.getHistoryByEntity rejects tenant caller querying foreign tenant with 403', async () => {
      const tenantBCaller = { userId: tenantBUser._id.toString(), role: 'tenant', email: tenantBUser.email };
      await expect(verificationService.getHistoryByEntity('TENANT', tenantAUser._id.toString(), tenantBCaller))
        .rejects.toThrow('Forbidden: You can only access your own verification records');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 2. VULN-4E-11: Lease Manager-Sign Authoritative Validation Tests
  // ─────────────────────────────────────────────────────────────────────────────
  describe('VULN-4E-11: Lease Manager-Sign Authorization (Database-Backed)', () => {
    itReplicaSet('Strictly rejects counter-signing when property.manager is null (no bypass)', async () => {
      // Lease on propUnmanaged where property.manager is null
      // Manager B (not owner, not manager) attempts to sign
      const req = {
        params: { id: leaseUnmanaged._id.toString() },
        body: { signature: 'mgr_sig_base64', signatureType: 'draw', signedBy: 'Manager Beta' },
        user: { userId: managerBUser._id.toString(), role: 'manager' },
      };
      const res = {};

      await expect(managerSignLease(req, res)).rejects.toThrow(
        'You are not authorized to counter-sign leases for this property'
      );

      // Verify lease is completely untouched in database
      const unchangedLease = await Lease.findById(leaseUnmanaged._id);
      expect(unchangedLease.managerSignature).toBeUndefined();
      expect(unchangedLease.managerSignedBy).toBeUndefined();
      expect(unchangedLease.managerSignedAt).toBeUndefined();
      expect(unchangedLease.status).toBe('pending');
    });

    itReplicaSet('Strictly rejects rival Manager B from signing Lease A on Property A', async () => {
      const req = {
        params: { id: leaseA._id.toString() },
        body: { signature: 'rival_sig_base64', signatureType: 'draw', signedBy: 'Manager Beta' },
        user: { userId: managerBUser._id.toString(), role: 'manager' },
      };
      const res = {};

      await expect(managerSignLease(req, res)).rejects.toThrow(
        'You are not authorized to counter-sign leases for this property'
      );

      const unchangedLease = await Lease.findById(leaseA._id);
      expect(unchangedLease.managerSignature).toBeUndefined();
    });

    itReplicaSet('Permits assigned Manager A to counter-sign Lease A (200 OK)', async () => {
      const req = {
        params: { id: leaseA._id.toString() },
        body: { signature: 'legit_mgr_sig', signatureType: 'draw', signedBy: 'Manager Alpha' },
        user: { userId: managerAUser._id.toString(), role: 'manager' },
        ip: '127.0.0.1',
        headers: {},
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (data) => { resJson = data; } };
        },
      };

      await managerSignLease(req, res);
      expect(resJson.success).toBe(true);

      // Verify persisted in database
      const signedLease = await Lease.findById(leaseA._id);
      expect(signedLease.managerSignature).toBe('legit_mgr_sig');
      expect(signedLease.managerSignedBy).toBe('Manager Alpha');
      expect(signedLease.managerSignedAt).toBeDefined();
    });

    itReplicaSet('Strictly rejects old manager after property manager reassignment', async () => {
      // Create a fresh lease for Property A
      const freshLease = await Lease.create({
        leaseNumber: `LSE-REASSIGN-${Date.now()}`,
        property: propA._id,
        tenant: tenantDocA._id,
        createdBy: managerAUser._id,
        startDate: new Date(),
        endDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        rentAmount: 35000,
        status: 'pending',
        signature: 'tenant_sig_hash',
        signatureType: 'draw',
        signedBy: 'Tenant Alice',
        signedAt: new Date(),
      });
      createdLeaseIds.push(freshLease._id);

      // Reassign property.manager to Manager B and set owner to Manager B
      await Property.findByIdAndUpdate(propA._id, {
        $set: { manager: managerBUser._id, owner: managerBUser._id }
      });

      // Manager A (the old manager) attempts to sign
      const req = {
        params: { id: freshLease._id.toString() },
        body: { signature: 'old_mgr_sig', signatureType: 'draw', signedBy: 'Manager Alpha' },
        user: { userId: managerAUser._id.toString(), role: 'manager' },
      };
      const res = {};

      await expect(managerSignLease(req, res)).rejects.toThrow(
        'You are not authorized to counter-sign leases for this property'
      );

      // Restore Property A manager back to Manager A
      await Property.findByIdAndUpdate(propA._id, {
        $set: { manager: managerAUser._id, owner: managerAUser._id }
      });
    });

    itReplicaSet('Strictly rejects tenant and technician from manager counter-signing', async () => {
      const reqTenant = {
        params: { id: leaseUnmanaged._id.toString() },
        body: { signature: 'sig', signatureType: 'draw', signedBy: 'Tenant' },
        user: { userId: tenantAUser._id.toString(), role: 'tenant' },
      };
      await expect(managerSignLease(reqTenant, {})).rejects.toThrow(
        'You are not authorized to counter-sign leases for this property'
      );

      const reqTech = {
        params: { id: leaseUnmanaged._id.toString() },
        body: { signature: 'sig', signatureType: 'draw', signedBy: 'Tech' },
        user: { userId: technicianUser._id.toString(), role: 'technician' },
      };
      await expect(managerSignLease(reqTech, {})).rejects.toThrow(
        'You are not authorized to counter-sign leases for this property'
      );
    });

    itReplicaSet('Permits property owner with role manager to counter-sign when property.manager is null (200 OK)', async () => {
      const propOwnerManaged = await Property.create({
        name: `Prop Owner Managed ${timestamp}`,
        address: '123 Owner Way',
        city: 'Mumbai',
        state: 'Maharashtra',
        country: 'India',
        type: 'apartment',
        rentAmount: 30000,
        depositAmount: 60000,
        owner: managerAUser._id,
        manager: null,
        status: 'available',
        createdBy: managerAUser._id,
      });
      createdPropertyIds.push(propOwnerManaged._id);

      const leaseOwnerManaged = await Lease.create({
        leaseNumber: `LSE-OWNER-${timestamp}-${Date.now()}`,
        property: propOwnerManaged._id,
        tenant: tenantDocA._id,
        startDate: new Date(),
        endDate: new Date(Date.now() + 365 * 86400000),
        rentAmount: 30000,
        depositAmount: 60000,
        status: 'pending',
        signature: 'tenant_signature_owner_test',
        signedBy: 'Tenant Alpha',
        signedAt: new Date(),
        createdBy: managerAUser._id,
      });
      createdLeaseIds.push(leaseOwnerManaged._id);

      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (d) => { resJson = d; } };
        }
      };
      const req = {
        params: { id: leaseOwnerManaged._id.toString() },
        body: { signature: 'owner_mgr_sig', signatureType: 'draw', signedBy: 'Manager Alpha (Owner)' },
        user: { userId: managerAUser._id.toString(), role: 'manager', firstName: 'Manager', lastName: 'Alpha' },
        ip: '127.0.0.1',
        headers: {},
      };

      await managerSignLease(req, res);
      expect(resJson.success).toBe(true);

      const updatedLease = await Lease.findById(leaseOwnerManaged._id);
      expect(updatedLease.managerSignature).toBe('owner_mgr_sig');
    });

    itReplicaSet('Strictly rejects property owner with role tenant (not manager) from counter-signing (403 Forbidden)', async () => {
      const propTenantOwned = await Property.create({
        name: `Prop Tenant Owned ${timestamp}`,
        address: '456 Tenant Way',
        city: 'Mumbai',
        state: 'Maharashtra',
        country: 'India',
        type: 'apartment',
        rentAmount: 25000,
        depositAmount: 50000,
        owner: tenantAUser._id,
        manager: null,
        status: 'available',
        createdBy: tenantAUser._id,
      });
      createdPropertyIds.push(propTenantOwned._id);

      const leaseTenantOwned = await Lease.create({
        leaseNumber: `LSE-TOWNER-${timestamp}-${Date.now()}`,
        property: propTenantOwned._id,
        tenant: tenantDocB._id,
        startDate: new Date(),
        endDate: new Date(Date.now() + 365 * 86400000),
        rentAmount: 25000,
        depositAmount: 50000,
        status: 'pending',
        signature: 'tenant_signature_b',
        signedBy: 'Tenant Beta',
        signedAt: new Date(),
        createdBy: tenantAUser._id,
      });
      createdLeaseIds.push(leaseTenantOwned._id);

      const req = {
        params: { id: leaseTenantOwned._id.toString() },
        body: { signature: 'tenant_attempt_sig', signedBy: 'Tenant A' },
        user: { userId: tenantAUser._id.toString(), role: 'tenant' },
        headers: {},
      };
      await expect(managerSignLease(req, {})).rejects.toThrow(
        'You are not authorized to counter-sign leases for this property'
      );

      const unchangedLease = await Lease.findById(leaseTenantOwned._id);
      expect(unchangedLease.managerSignature).toBeUndefined();
    });

    itReplicaSet('Fails closed with 404 when property associated with lease is missing', async () => {
      const nonExistentPropId = new mongoose.Types.ObjectId();
      const orphanLease = await Lease.create({
        leaseNumber: `LSE-ORPHAN-${timestamp}-${Date.now()}`,
        property: nonExistentPropId,
        tenant: tenantDocA._id,
        startDate: new Date(),
        endDate: new Date(Date.now() + 365 * 86400000),
        rentAmount: 20000,
        depositAmount: 40000,
        status: 'pending',
        signature: 'tenant_sig',
        signedBy: 'Tenant',
        signedAt: new Date(),
        createdBy: managerAUser._id,
      });
      createdLeaseIds.push(orphanLease._id);

      const req = {
        params: { id: orphanLease._id.toString() },
        body: { signature: 'sig', signedBy: 'Manager' },
        user: { userId: managerAUser._id.toString(), role: 'manager' },
        headers: {},
      };
      await expect(managerSignLease(req, {})).rejects.toThrow(
        'Property associated with this lease not found'
      );
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 3. VULN-4E-10: Super-Admin Consistency Across Maintenance Routes
  // ─────────────────────────────────────────────────────────────────────────────
  describe('VULN-4E-10: Super-Admin Access Consistency across Maintenance Endpoints', () => {
    itReplicaSet('Super-Admin can add internal notes to any maintenance ticket (201 Created)', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        body: { text: 'Super admin internal observation note' },
        user: { userId: superAdminUser._id.toString(), role: 'super_admin', isSuperAdmin: true },
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(201);
          return { json: (data) => { resJson = data; } };
        },
      };

      await addInternalNote(req, res);
      expect(resJson.success).toBe(true);
      expect(resJson.message).toBe('Internal note added');
    });

    itReplicaSet('Super-Admin can escalate any maintenance ticket to emergency (200 OK)', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        body: { reason: 'Escalated by super-admin oversight' },
        user: { userId: superAdminUser._id.toString(), role: 'super_admin', isSuperAdmin: true },
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (data) => { resJson = data; } };
        },
      };

      await escalateTicket(req, res);
      expect(resJson.success).toBe(true);
      expect(resJson.data.priority).toBe('emergency');
    });

    itReplicaSet('Super-Admin can update cost tracking on any maintenance ticket (200 OK)', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        body: { estimated: 2000, actual: 2300 },
        user: { userId: superAdminUser._id.toString(), role: 'super_admin', isSuperAdmin: true },
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (data) => { resJson = data; } };
        },
      };

      await updateCosts(req, res);
      expect(resJson.success).toBe(true);
      expect(resJson.data.actualCost).toBe(2300);
    });

    itReplicaSet('Super-Admin can update completion checklist on any maintenance ticket (200 OK)', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        body: { items: [{ item: 'Pipe sealed', completed: true }] },
        user: { userId: superAdminUser._id.toString(), role: 'super_admin', isSuperAdmin: true },
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (data) => { resJson = data; } };
        },
      };

      await updateChecklist(req, res);
      expect(resJson.success).toBe(true);
    });

    itReplicaSet('Super-Admin can assign technician to any maintenance ticket (200 OK)', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        body: {
          technicianId: technicianUser._id.toString(),
          scheduledDate: new Date().toISOString(),
          scheduledTimeSlot: 'morning',
        },
        user: { userId: superAdminUser._id.toString(), role: 'super_admin', isSuperAdmin: true },
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (data) => { resJson = data; } };
        },
      };

      await assignTechnician(req, res);
      expect(resJson.success).toBe(true);
    });

    itReplicaSet('Super-Admin can override check-in GPS on any maintenance ticket (200 OK)', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        body: { reason: 'Technician cell service lost in basement' },
        user: { userId: superAdminUser._id.toString(), role: 'super_admin', isSuperAdmin: true },
      };
      let resJson;
      const res = {
        status: (code) => {
          expect(code).toBe(200);
          return { json: (data) => { resJson = data; } };
        },
      };

      await overrideCheckInGps(req, res);
      expect(resJson.success).toBe(true);
    });

    itReplicaSet('Rival Manager B is strictly denied access to Ticket A actions (403 Forbidden)', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        body: { text: 'Unauthorized note from Manager B' },
        user: { userId: managerBUser._id.toString(), role: 'manager' },
      };
      await expect(addInternalNote(req, {})).rejects.toThrow(
        'Forbidden: Access denied to this maintenance request'
      );
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 4. Supplementary: Maintenance Upload Pre-Multer Protection Tests
  // ─────────────────────────────────────────────────────────────────────────────
  describe('Supplementary: Maintenance Upload Pre-Multer Protection', () => {
    itReplicaSet('Strictly rejects unauthorized tenant before upload processing (403 Forbidden, 0 orphans)', async () => {
      // Ticket A belongs to Property A / Tenant A
      // Tenant B attempts upload
      const req = {
        params: { id: ticketA._id.toString() },
        user: { userId: tenantBUser._id.toString(), role: 'tenant' },
      };
      const next = jest.fn();

      await authorizeTicketUploadAccess(req, {}, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request'),
        statusCode: 403
      }));

      // Verify ticket attachments untouched
      const freshTicket = await Maintenance.findById(ticketA._id);
      expect(freshTicket.attachments).toHaveLength(0);
    });

    itReplicaSet('Strictly rejects rival manager before upload processing (403 Forbidden, 0 orphans)', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        user: { userId: managerBUser._id.toString(), role: 'manager' },
      };
      const next = jest.fn();

      await authorizeTicketUploadAccess(req, {}, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request'),
        statusCode: 403
      }));
    });

    itReplicaSet('Permits authorized Tenant A to proceed through upload pre-guard (calls next, attaches req.ticket)', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant' },
      };
      const next = jest.fn();

      await authorizeTicketUploadAccess(req, {}, next);
      expect(next).toHaveBeenCalledWith(); // success next()
      expect(req.ticket).toBeDefined();
      expect(req.ticket._id.toString()).toBe(ticketA._id.toString());
    });

    itReplicaSet('Rejected upload attempts generate exactly zero FileMetadata documents and zero orphan files', async () => {
      const FileMetadata = (await import('../../src/models/FileMetadata.js')).default;
      const countBefore = await FileMetadata.countDocuments({ relatedEntity: ticketA._id });

      const reqUnauthorized = {
        params: { id: ticketA._id.toString() },
        user: { userId: tenantBUser._id.toString(), role: 'tenant' },
      };
      const next = jest.fn();

      await authorizeTicketUploadAccess(reqUnauthorized, {}, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));

      const countAfter = await FileMetadata.countDocuments({ relatedEntity: ticketA._id });
      expect(countAfter).toBe(countBefore);
      expect(countAfter).toBe(0);
    });
  });
});
