/**
 * server/tests/integration/phase4e4AuthorizationIntegration.test.js
 *
 * TMS Phase 4E.4 — High-Severity Authorization & Data Isolation Integration Suite
 *
 * Database-backed verification on local MongoDB Replica Set (rsTest / tms_test):
 * 1. Database & Topology Verification:
 *    - Connects exclusively to dedicated 'tms_test' via TEST_MONGODB_URI.
 *    - Confirms replica set topology ('rsTest').
 * 2. Bill Authorization & Manager Cross-Property Isolation (VULN-4E-06):
 *    - Tenant A reads Bill A (200), Tenant B fails closed with 403 Forbidden.
 *    - Manager A reads Bill A (200), Manager B fails closed with 403 Forbidden.
 *    - Technician attempting bill read fails closed with 403 Forbidden.
 *    - Manager B attempting createBill, recordBillPayment, voidBill on Property A fails closed with 403 Forbidden.
 *    - getAllBills for Manager A returns strictly Property A bills; 0 Property B bills.
 * 3. V1 Reporting Authorization & Global Data Exposure (VULN-4E-07):
 *    - Tenant role direct report generation fails closed with Forbidden error.
 *    - Manager A revenue, payment, lease, occupancy, maintenance reports strictly isolate to Property A.
 *    - Manager A requesting foreign propertyId fails closed with zeroed metrics.
 * 4. Maintenance-Ticket BOLA & Attachment Authorization (VULN-4E-08):
 *    - Tenant A reads Ticket A (200), Tenant B fails closed with 403 Forbidden.
 *    - Manager A reads Ticket A (200), Manager B fails closed with 403 Forbidden.
 *    - Assigned Technician reads Ticket A (200), unassigned technician fails closed with 403 Forbidden.
 *    - Manager B attempting status update, attachments, notes, deletion fails closed with 403 Forbidden.
 *    - Maintenance file permissions verify Tenant A, Manager A, Assigned Tech, and Admin; reject Tenant B and Manager B.
 *    - accessFileByFilename fails closed with 403 Forbidden on private files.
 * 5. Strict Fixture Isolation & Complete Cleanup:
 *    - All fixtures tracked and purged in afterAll.
 */

import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';

jest.setTimeout(45000);

import mongoose from 'mongoose';
import User from '../../src/models/User.js';
import Property from '../../src/models/Property.js';
import Tenant from '../../src/models/Tenant.js';
import Lease from '../../src/models/Lease.js';
import Bill from '../../src/models/Bill.js';
import Payment from '../../src/models/Payment.js';
import Maintenance from '../../src/models/Maintenance.js';
import FileMetadata from '../../src/models/FileMetadata.js';
import ExportJob from '../../src/modules/reporting/models/ExportJob.js';
import exportQueue from '../../src/modules/reporting/queue/exportQueue.js';
import exportWorkerSingleton from '../../src/modules/reporting/workers/ExportWorker.js';
import {
  getExportJobStatus,
  downloadExportJobArtifact
} from '../../src/modules/reporting/controllers/reportingController.js';

// Bill Controller
import {
  getBillById,
  getBillDownload,
  createBill,
  recordBillPayment,
  voidBill,
  getAllBills,
} from '../../src/controllers/billController.js';

// Reporting
import reportService from '../../src/modules/reporting/services/ReportService.js';
import revenueReportService from '../../src/modules/reporting/services/RevenueReportService.js';
import paymentReportService from '../../src/modules/reporting/services/PaymentReportService.js';
import leaseReportService from '../../src/modules/reporting/services/LeaseReportService.js';
import occupancyReportService from '../../src/modules/reporting/services/OccupancyReportService.js';
import maintenanceReportService from '../../src/modules/reporting/services/MaintenanceReportService.js';

// Maintenance Controller & Services
import {
  getRequestById,
  getTimeline,
  getComments,
  uploadAttachments,
  deleteAttachment,
  updateStatus,
  updateRequest,
  deleteRequest,
  addNote,
  getStats,
  submitCompletion,
  resolveTicket,
} from '../../src/controllers/maintenanceController.js';
import * as maintenanceTicketService from '../../src/services/maintenanceTicketService.js';

// File Service & Controller
import { verifyFileAccessPermission } from '../../src/services/fileService.js';
import { accessFileByFilename } from '../../src/controllers/fileController.js';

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

describe('Phase 4E.4: High-Severity Authorization Integration Suite (Replica Set / tms_test)', () => {
  // Tracked fixture IDs for cleanup
  const createdUserIds = [];
  const createdPropertyIds = [];
  const createdTenantIds = [];
  const createdLeaseIds = [];
  const createdBillIds = [];
  const createdPaymentIds = [];
  const createdMaintenanceIds = [];
  const createdFileMetadataIds = [];
  const createdExportJobIds = [];

  // Reusable Fixtures
  let managerAUser, managerBUser, adminUser, superAdminUser;
  let tenantAUser, tenantBUser;
  let techAssignedUser, techUnassignedUser;
  let tenantADoc, tenantBDoc;
  let propertyA, propertyB;
  let leaseA, leaseB;
  let billA, billB;
  let paymentA, paymentB;
  let ticketA, ticketB;
  let fileMetaMaintenance;

  const mockResponse = () => {
    const res = {};
    res.statusCode = 200;
    res.status = jest.fn().mockImplementation((code) => {
      res.statusCode = code;
      return res;
    });
    res.json = jest.fn().mockImplementation((payload) => {
      res.body = payload;
      return res;
    });
    res.send = jest.fn().mockImplementation((body) => {
      res.body = body;
      return res;
    });
    res.sendFile = jest.fn().mockImplementation((filePath) => {
      res.sentFile = filePath;
      return res;
    });
    res.setHeader = jest.fn();
    return res;
  };

  beforeAll(async () => {
    setupExternalServiceMocks();
    if (!hasRealMongo || !isReplicaSet) {
      console.warn('⚠️  Skipping Phase 4E.4 integration tests: local replica set tms_test is unavailable.');
      return;
    }

    const uniqueTag = `p4e4_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

    // 1. Create Users
    managerAUser = await User.create({
      firstName: 'Alice',
      lastName: 'Manager',
      email: `managerA_${uniqueTag}@test.com`,
      password: 'HashedPassword123!',
      role: 'manager',
      isActive: true,
      tokenVersion: 0
    });
    createdUserIds.push(managerAUser._id);

    managerBUser = await User.create({
      firstName: 'Bob',
      lastName: 'Manager',
      email: `managerB_${uniqueTag}@test.com`,
      password: 'HashedPassword123!',
      role: 'manager',
      isActive: true,
      tokenVersion: 0
    });
    createdUserIds.push(managerBUser._id);

    tenantAUser = await User.create({
      firstName: 'Charlie',
      lastName: 'Tenant',
      email: `tenantA_${uniqueTag}@test.com`,
      password: 'HashedPassword123!',
      role: 'tenant',
      isActive: true,
      tokenVersion: 0
    });
    createdUserIds.push(tenantAUser._id);

    tenantBUser = await User.create({
      firstName: 'Diana',
      lastName: 'Tenant',
      email: `tenantB_${uniqueTag}@test.com`,
      password: 'HashedPassword123!',
      role: 'tenant',
      isActive: true,
      tokenVersion: 0
    });
    createdUserIds.push(tenantBUser._id);

    techAssignedUser = await User.create({
      firstName: 'Tom',
      lastName: 'Technician',
      email: `techAssigned_${uniqueTag}@test.com`,
      password: 'HashedPassword123!',
      role: 'technician',
      isActive: true,
      tokenVersion: 0
    });
    createdUserIds.push(techAssignedUser._id);

    techUnassignedUser = await User.create({
      firstName: 'Uma',
      lastName: 'Technician',
      email: `techUnassigned_${uniqueTag}@test.com`,
      password: 'HashedPassword123!',
      role: 'technician',
      isActive: true,
      tokenVersion: 0
    });
    createdUserIds.push(techUnassignedUser._id);

    adminUser = await User.create({
      firstName: 'Admin',
      lastName: 'User',
      email: `admin_${uniqueTag}@test.com`,
      password: 'HashedPassword123!',
      role: 'admin',
      isActive: true,
      tokenVersion: 0
    });
    createdUserIds.push(adminUser._id);

    superAdminUser = await User.create({
      firstName: 'Super',
      lastName: 'Admin',
      email: `superAdmin_${uniqueTag}@test.com`,
      password: 'HashedPassword123!',
      role: 'super_admin',
      isSuperAdmin: true,
      isActive: true,
      tokenVersion: 0
    });
    createdUserIds.push(superAdminUser._id);

    // 2. Create Tenants
    tenantADoc = await Tenant.create({
      user: tenantAUser._id,
      firstName: 'Charlie',
      lastName: 'Tenant',
      email: tenantAUser.email,
      phone: '9876543210',
      address: '100 Beach Road, Unit 101',
      managedBy: managerAUser._id,
      emergencyContact: { name: 'EmergencyContactA', phone: '9876543219' },
      status: 'active'
    });
    createdTenantIds.push(tenantADoc._id);

    tenantBDoc = await Tenant.create({
      user: tenantBUser._id,
      firstName: 'Diana',
      lastName: 'Tenant',
      email: tenantBUser.email,
      phone: '9876543211',
      address: '200 Ocean View, Unit 202',
      managedBy: managerBUser._id,
      emergencyContact: { name: 'EmergencyContactB', phone: '9876543218' },
      status: 'active'
    });
    createdTenantIds.push(tenantBDoc._id);

    // 3. Create Properties
    propertyA = await Property.create({
      name: `Palm Towers A ${uniqueTag}`,
      address: '100 Beach Road',
      city: 'Mumbai',
      state: 'MH',
      zipCode: '400001',
      type: 'apartment',
      rentAmount: 35000,
      manager: managerAUser._id,
      owner: managerAUser._id,
      status: 'occupied'
    });
    createdPropertyIds.push(propertyA._id);

    propertyB = await Property.create({
      name: `Seaside Heights B ${uniqueTag}`,
      address: '200 Ocean View',
      city: 'Goa',
      state: 'GA',
      zipCode: '403001',
      type: 'villa',
      rentAmount: 45000,
      manager: managerBUser._id,
      owner: managerBUser._id,
      status: 'occupied'
    });
    createdPropertyIds.push(propertyB._id);

    // 4. Create Leases
    leaseA = await Lease.create({
      leaseNumber: `LSE-A-${uniqueTag}`,
      property: propertyA._id,
      tenant: tenantADoc._id,
      rentAmount: 35000,
      depositAmount: 70000,
      startDate: new Date('2026-01-01'),
      endDate: new Date('2026-12-31'),
      status: 'active',
      maintenanceEnabled: true,
      createdBy: managerAUser._id,
    });
    createdLeaseIds.push(leaseA._id);

    leaseB = await Lease.create({
      leaseNumber: `LSE-B-${uniqueTag}`,
      property: propertyB._id,
      tenant: tenantBDoc._id,
      rentAmount: 45000,
      depositAmount: 90000,
      startDate: new Date('2026-01-01'),
      endDate: new Date('2026-12-31'),
      status: 'active',
      maintenanceEnabled: true,
      createdBy: managerBUser._id,
    });
    createdLeaseIds.push(leaseB._id);

    propertyA.activeLease = leaseA._id;
    propertyA.leases = [leaseA._id];
    await propertyA.save();

    propertyB.activeLease = leaseB._id;
    propertyB.leases = [leaseB._id];
    await propertyB.save();

    // 5. Create Bills
    billA = await Bill.create({
      billNumber: `BILL-A-${uniqueTag}`,
      type: 'rent',
      lease: leaseA._id,
      tenant: tenantADoc._id,
      property: propertyA._id,
      amountDue: 35000,
      amountPaid: 35000,
      status: 'paid',
      dueDate: new Date(),
      billingPeriodStart: new Date('2026-06-01'),
      billingPeriodEnd: new Date('2026-06-30')
    });
    createdBillIds.push(billA._id);

    billB = await Bill.create({
      billNumber: `BILL-B-${uniqueTag}`,
      type: 'rent',
      lease: leaseB._id,
      tenant: tenantBDoc._id,
      property: propertyB._id,
      amountDue: 45000,
      amountPaid: 0,
      status: 'sent',
      dueDate: new Date(),
      billingPeriodStart: new Date('2026-06-01'),
      billingPeriodEnd: new Date('2026-06-30')
    });
    createdBillIds.push(billB._id);

    // 6. Create Payments
    paymentA = await Payment.create({
      type: 'rent',
      lease: leaseA._id,
      tenant: tenantADoc._id,
      property: propertyA._id,
      owner: managerAUser._id,
      amount: 35000,
      amountPaid: 35000,
      rentAmount: 35000,
      totalAmount: 35000,
      status: 'paid',
      paymentMethod: 'transfer',
      reference: `PAY-A-${uniqueTag}`,
      paymentDate: new Date(),
      bill: billA._id
    });
    createdPaymentIds.push(paymentA._id);

    paymentB = await Payment.create({
      type: 'rent',
      lease: leaseB._id,
      tenant: tenantBDoc._id,
      property: propertyB._id,
      owner: managerBUser._id,
      amount: 45000,
      amountPaid: 45000,
      rentAmount: 45000,
      totalAmount: 45000,
      status: 'paid',
      paymentMethod: 'transfer',
      reference: `PAY-B-${uniqueTag}`,
      paymentDate: new Date(),
      bill: billB._id
    });
    createdPaymentIds.push(paymentB._id);

    // 7. Create Maintenance Tickets
    ticketA = await Maintenance.create({
      title: 'AC Refrigerant Refill',
      description: 'Air conditioner in Master Bedroom is blowing ambient air.',
      category: 'hvac',
      priority: 'high',
      status: 'in_progress',
      property: propertyA._id,
      tenant: tenantADoc._id,
      requestedBy: tenantAUser._id,
      assignedTo: techAssignedUser._id,
      lease: leaseA._id,
      ticketCode: `TMS-MNT-${uniqueTag}-A`,
      ticketNumber: `TMS-MNT-${uniqueTag}-A`
    });
    createdMaintenanceIds.push(ticketA._id);

    ticketB = await Maintenance.create({
      title: 'Water Heater Replacement',
      description: 'Geyser in bathroom 2 tripped MCB switch.',
      category: 'plumbing',
      priority: 'medium',
      status: 'open',
      property: propertyB._id,
      tenant: tenantBDoc._id,
      requestedBy: tenantBUser._id,
      assignedTo: techAssignedUser._id,
      lease: leaseB._id,
      ticketCode: `TMS-MNT-${uniqueTag}-B`,
      ticketNumber: `TMS-MNT-${uniqueTag}-B`
    });
    createdMaintenanceIds.push(ticketB._id);

    // 8. Create File Metadata
    fileMetaMaintenance = await FileMetadata.create({
      filename: `maint_${ticketA._id}_${Date.now()}_hvac_unit.jpg`,
      key: `maintenance/maint_${ticketA._id}_${Date.now()}_hvac_unit.jpg`,
      url: `/api/files/download/test_${uniqueTag}`,
      category: 'maintenance',
      relatedEntity: ticketA._id,
      relatedModel: 'Maintenance',
      uploader: techAssignedUser._id,
      mimeType: 'image/jpeg',
      size: 204800,
      fileSizeBytes: 204800,
      storageBackend: 'local'
    });
    createdFileMetadataIds.push(fileMetaMaintenance._id);
  });

  afterAll(async () => {
    restoreExternalServiceMocks();
    if (hasRealMongo) {
      if (createdFileMetadataIds.length > 0) await FileMetadata.deleteMany({ _id: { $in: createdFileMetadataIds } });
      if (createdExportJobIds.length > 0) await ExportJob.deleteMany({ _id: { $in: createdExportJobIds } });
      if (createdMaintenanceIds.length > 0) await Maintenance.deleteMany({ _id: { $in: createdMaintenanceIds } });
      if (createdPaymentIds.length > 0) await Payment.deleteMany({ _id: { $in: createdPaymentIds } });
      if (createdBillIds.length > 0) await Bill.deleteMany({ _id: { $in: createdBillIds } });
      if (createdLeaseIds.length > 0) await Lease.deleteMany({ _id: { $in: createdLeaseIds } });
      if (createdPropertyIds.length > 0) await Property.deleteMany({ _id: { $in: createdPropertyIds } });
      if (createdTenantIds.length > 0) await Tenant.deleteMany({ _id: { $in: createdTenantIds } });
      if (createdUserIds.length > 0) await User.deleteMany({ _id: { $in: createdUserIds } });
    }
  });

  // =========================================================================
  // SUITE 1: Bill Authorization & Manager Cross-Property Isolation (VULN-4E-06)
  // =========================================================================
  describe('Database-Backed Bill Authorization & Manager Isolation (VULN-4E-06)', () => {
    itReplicaSet('1.1 Tenant A views Bill A (HTTP 200), Tenant B rejected with HTTP 403', async () => {
      // Tenant A views their own bill
      const reqA = {
        params: { id: billA._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant', email: tenantAUser.email }
      };
      const resA = mockResponse();
      await getBillById(reqA, resA);
      expect(resA.statusCode).toBe(200);
      expect(resA.body.data._id.toString()).toBe(billA._id.toString());

      // Tenant B attempts cross-tenant access to Bill A
      const reqB = {
        params: { id: billA._id.toString() },
        user: { userId: tenantBUser._id.toString(), role: 'tenant', email: tenantBUser.email }
      };
      const resB = mockResponse();
      await expect(getBillById(reqB, resB)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this bill record')
      });
    });

    itReplicaSet('1.2 Manager A views Bill A (HTTP 200), Manager B rejected with HTTP 403', async () => {
      // Manager A manages Property A
      const reqA = {
        params: { id: billA._id.toString() },
        user: { userId: managerAUser._id.toString(), role: 'manager' }
      };
      const resA = mockResponse();
      await getBillById(reqA, resA);
      expect(resA.statusCode).toBe(200);

      // Manager B does NOT manage Property A
      const reqB = {
        params: { id: billA._id.toString() },
        user: { userId: managerBUser._id.toString(), role: 'manager' }
      };
      const resB = mockResponse();
      await expect(getBillById(reqB, resB)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this bill record')
      });
    });

    itReplicaSet('1.3 Technician is rejected with HTTP 403 on bill read', async () => {
      const req = {
        params: { id: billA._id.toString() },
        user: { userId: techAssignedUser._id.toString(), role: 'technician' }
      };
      const res = mockResponse();
      await expect(getBillById(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Technicians are not authorized to access billing records')
      });
    });

    itReplicaSet('1.4 Manager B rejected with HTTP 403 when creating bill on Property A lease', async () => {
      const req = {
        body: {
          type: 'rent',
          leaseId: leaseA._id.toString(),
          dueDate: new Date(),
          breakdown: [{ label: 'Rent', amount: 35000 }]
        },
        user: { userId: managerBUser._id.toString(), role: 'manager' }
      };
      const res = mockResponse();
      await expect(createBill(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You can only create bills for properties you manage')
      });
    });

    itReplicaSet('1.5 Manager B rejected with HTTP 403 when recording manual payment on Bill A', async () => {
      const req = {
        params: { id: billA._id.toString() },
        body: { amountPaid: 35000, paymentMethod: 'cash' },
        user: { userId: managerBUser._id.toString(), role: 'manager' }
      };
      const res = mockResponse();
      await expect(recordBillPayment(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You can only record payments for bills on properties you manage')
      });
    });

    itReplicaSet('1.6 Manager B rejected with HTTP 403 when voiding Bill A', async () => {
      const req = {
        params: { id: billA._id.toString() },
        body: { reason: 'Unauthorized void attempt' },
        user: { userId: managerBUser._id.toString(), role: 'manager' }
      };
      const res = mockResponse();
      await expect(voidBill(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You can only void bills for properties you manage')
      });
    });

    itReplicaSet('1.7 getAllBills for Manager A returns exclusively Property A bills', async () => {
      const req = {
        query: { page: '1', limit: '50' },
        user: { userId: managerAUser._id.toString(), role: 'manager' }
      };
      const res = mockResponse();
      await getAllBills(req, res);

      expect(res.statusCode).toBe(200);
      const bills = res.body.data;
      expect(bills.length).toBeGreaterThan(0);
      // All returned bills must belong to Property A
      for (const b of bills) {
        const propId = b.property?._id ? b.property._id.toString() : b.property.toString();
        expect(propId).toBe(propertyA._id.toString());
      }
    });
  });

  // =========================================================================
  // SUITE 2: V1 Reporting Authorization & Global Data Exposure (VULN-4E-07)
  // =========================================================================
  describe('Database-Backed Reporting Isolation (VULN-4E-07)', () => {
    itReplicaSet('2.1 Tenant direct report generation fails closed with Forbidden error', async () => {
      await expect(
        reportService.generateReport('revenue', {}, tenantAUser._id.toString(), 'tenant')
      ).rejects.toThrow(/FORBIDDEN_REPORT_ACCESS.*tenant/);
    });

    itReplicaSet('2.2 Manager A revenue report aggregates ONLY Property A payments (zero Property B revenue)', async () => {
      const report = await revenueReportService.generate({}, managerAUser._id.toString(), 'manager');

      expect(report).toBeDefined();
      expect(report.summary.totalRevenue).toBe(35000); // Exclusively Property A payment (35,000), Property B (45,000) omitted
      expect(report.summary.transactionCount).toBe(1);
    });

    itReplicaSet('2.3 Manager A requesting foreign Property B revenue report fails closed with 0', async () => {
      const report = await revenueReportService.generate(
        { propertyId: propertyB._id.toString() },
        managerAUser._id.toString(),
        'manager'
      );

      expect(report).toBeDefined();
      expect(report.summary.totalRevenue).toBe(0);
      expect(report.summary.transactionCount).toBe(0);
      expect(report.table.rows).toEqual([]);
    });

    itReplicaSet('2.4 Manager A payment report isolates strictly to Property A payments', async () => {
      const report = await paymentReportService.generate({}, managerAUser._id.toString(), 'manager');

      expect(report).toBeDefined();
      expect(report.summary.totalPayments).toBe(1);
      expect(report.summary.paidPayments).toBe(1);
    });

    itReplicaSet('2.5 Manager A occupancy report isolates strictly to Property A units', async () => {
      const report = await occupancyReportService.generate({}, managerAUser._id.toString(), 'manager');

      expect(report).toBeDefined();
      expect(report.summary.totalProperties).toBe(1);
      expect(report.table.rows.length).toBe(1);
      expect(report.table.rows[0][0]).toContain('Palm Towers A');
    });

    itReplicaSet('2.6 Manager A maintenance report isolates strictly to Property A work orders', async () => {
      const report = await maintenanceReportService.generate({}, managerAUser._id.toString(), 'manager');

      expect(report).toBeDefined();
      expect(report.summary.totalTickets).toBe(1);
      expect(report.table.rows[0][0]).toBe('AC Refrigerant Refill'); // Property A ticket only
    });

    // -----------------------------------------------------------------------
    // Sub-Suite: Background Export Worker Authorization & Lifecycle Isolation
    // -----------------------------------------------------------------------
    itReplicaSet('2.7 ExportWorker fails closed when manager loses property access', async () => {
      // 1. Manager A creates an export job targeting Property A
      const job = await exportQueue.createJob(
        managerAUser._id.toString(),
        'revenue',
        'pdf',
        { propertyId: propertyA._id.toString() },
        'manager'
      );
      createdExportJobIds.push(job._id);

      // Temporarily remove Property A from Manager A's management
      propertyA.manager = managerBUser._id;
      propertyA.owner = managerBUser._id;
      await propertyA.save();

      try {
        await exportWorkerSingleton.processJob(job);

        const updatedJob = await ExportJob.findById(job._id);
        expect(updatedJob.status).toBe('failed');
        expect(updatedJob.error).toMatch(/Forbidden|Manager no longer has access|no assigned properties/i);
      } finally {
        // Restore Property A management
        propertyA.manager = managerAUser._id;
        propertyA.owner = managerAUser._id;
        await propertyA.save();
      }
    });

    itReplicaSet('2.8 ExportWorker fails closed when admin requester is demoted to tenant', async () => {
      // Create user originally as admin
      const demotedUser = await User.create({
        firstName: 'Demoted',
        lastName: 'Admin',
        email: `demoted_${Date.now()}@test.com`,
        password: 'HashedPassword123!',
        role: 'admin',
        isActive: true,
        tokenVersion: 0
      });
      createdUserIds.push(demotedUser._id);

      const job = await exportQueue.createJob(
        demotedUser._id.toString(),
        'revenue',
        'csv',
        {},
        'admin' // stale snapshot role claim from before demotion
      );
      createdExportJobIds.push(job._id);

      // Demote to tenant
      demotedUser.role = 'tenant';
      await demotedUser.save();

      await exportWorkerSingleton.processJob(job);

      const updatedJob = await ExportJob.findById(job._id);
      expect(updatedJob.status).toBe('failed');
      expect(updatedJob.error).toMatch(/not authorized to generate or export reports/i);
    });

    itReplicaSet('2.9 ExportWorker fails closed when requester is deactivated or deleted', async () => {
      const deactUser = await User.create({
        firstName: 'Inactive',
        lastName: 'Manager',
        email: `inactive_${Date.now()}@test.com`,
        password: 'HashedPassword123!',
        role: 'manager',
        isActive: true,
        tokenVersion: 0
      });
      createdUserIds.push(deactUser._id);

      const job = await exportQueue.createJob(
        deactUser._id.toString(),
        'revenue',
        'pdf',
        {},
        'manager'
      );
      createdExportJobIds.push(job._id);

      // Deactivate user
      deactUser.isActive = false;
      await deactUser.save();

      await exportWorkerSingleton.processJob(job);

      const updatedJob = await ExportJob.findById(job._id);
      expect(updatedJob.status).toBe('failed');
      expect(updatedJob.error).toMatch(/inactive, disabled, or deleted/i);
    });

    itReplicaSet('2.10 Authorized manager export completes successfully with downloadUrl', async () => {
      const job = await exportQueue.createJob(
        managerAUser._id.toString(),
        'revenue',
        'pdf',
        { propertyId: propertyA._id.toString() },
        'manager'
      );
      createdExportJobIds.push(job._id);

      await exportWorkerSingleton.processJob(job);

      const completedJob = await ExportJob.findById(job._id);
      expect(completedJob.status).toBe('completed');
      expect(completedJob.progress).toBe(100);
      expect(completedJob.downloadUrl).toBeDefined();
      expect(completedJob.downloadUrl).toMatch(/uploads\/reports/);
    });

    itReplicaSet('2.11 Different user cannot download completed export artifact or view status (HTTP 403)', async () => {
      // Find completed job created by Manager A
      const completedJob = await ExportJob.findOne({ userId: managerAUser._id, status: 'completed' });
      expect(completedJob).toBeDefined();

      // Manager B attempts to view status -> 403
      const reqStatusB = {
        params: { id: completedJob._id.toString() },
        user: { userId: managerBUser._id.toString(), role: 'manager' }
      };
      const resStatusB = mockResponse();
      await getExportJobStatus(reqStatusB, resStatusB);
      expect(resStatusB.statusCode).toBe(403);
      expect(resStatusB.body.error.code).toBe('FORBIDDEN');

      // Manager B attempts to download artifact -> 403
      const reqDownloadB = {
        params: { id: completedJob._id.toString() },
        user: { userId: managerBUser._id.toString(), role: 'manager' }
      };
      const resDownloadB = mockResponse();
      await downloadExportJobArtifact(reqDownloadB, resDownloadB);
      expect(resDownloadB.statusCode).toBe(403);
      expect(resDownloadB.body.error.code).toBe('FORBIDDEN');

      // Manager A (owner) can download -> 200
      const reqDownloadA = {
        params: { id: completedJob._id.toString() },
        user: { userId: managerAUser._id.toString(), role: 'manager' }
      };
      const resDownloadA = mockResponse();
      await downloadExportJobArtifact(reqDownloadA, resDownloadA);
      expect(resDownloadA.statusCode).toBe(200);
      expect(resDownloadA.body.data.downloadUrl).toBe(completedJob.downloadUrl);

      // Super Admin can download -> 200
      const reqDownloadAdmin = {
        params: { id: completedJob._id.toString() },
        user: { userId: superAdminUser._id.toString(), role: 'super_admin', isSuperAdmin: true }
      };
      const resDownloadAdmin = mockResponse();
      await downloadExportJobArtifact(reqDownloadAdmin, resDownloadAdmin);
      expect(resDownloadAdmin.statusCode).toBe(200);
      expect(resDownloadAdmin.body.data.downloadUrl).toBe(completedJob.downloadUrl);
    });

    itReplicaSet('2.12 Retried/previously queued jobs re-verify current authorization and fail closed', async () => {
      // Simulate previously queued job for user whose current role is technician
      const demotedTech = await User.create({
        firstName: 'DemotedTech',
        lastName: 'User',
        email: `demotedtech_${Date.now()}@test.com`,
        password: 'HashedPassword123!',
        role: 'technician',
        isActive: true,
        tokenVersion: 0
      });
      createdUserIds.push(demotedTech._id);

      const job = await exportQueue.createJob(
        demotedTech._id.toString(),
        'revenue',
        'pdf',
        {},
        'admin' // stale snapshot role claim from before demotion
      );
      createdExportJobIds.push(job._id);

      // Worker executes the job and reloads user from DB
      await exportWorkerSingleton.processJob(job);

      const updatedJob = await ExportJob.findById(job._id);
      expect(updatedJob.status).toBe('failed');
      expect(updatedJob.error).toMatch(/not authorized to generate or export reports/i);
    });
  });

  // =========================================================================
  // SUITE 3: Maintenance-Ticket BOLA & Attachment Authorization (VULN-4E-08)
  // =========================================================================
  describe('Database-Backed Maintenance BOLA & Attachment Isolation (VULN-4E-08)', () => {
    itReplicaSet('3.1 Tenant A views Ticket A (HTTP 200), Tenant B rejected with HTTP 403', async () => {
      // Tenant A views own ticket
      const reqA = {
        params: { id: ticketA._id.toString() },
        user: { userId: tenantAUser._id.toString(), role: 'tenant', email: tenantAUser.email }
      };
      const resA = mockResponse();
      await getRequestById(reqA, resA);
      expect(resA.statusCode).toBe(200);
      expect(resA.body.data._id.toString()).toBe(ticketA._id.toString());

      // Tenant B attempts cross-tenant ticket inspection
      const reqB = {
        params: { id: ticketA._id.toString() },
        user: { userId: tenantBUser._id.toString(), role: 'tenant', email: tenantBUser.email }
      };
      const resB = mockResponse();
      await expect(getRequestById(reqB, resB)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });
    });

    itReplicaSet('3.2 Manager A views Ticket A (HTTP 200), Manager B rejected with HTTP 403', async () => {
      // Manager A views Ticket A on managed property
      const reqA = {
        params: { id: ticketA._id.toString() },
        user: { userId: managerAUser._id.toString(), role: 'manager' }
      };
      const resA = mockResponse();
      await getRequestById(reqA, resA);
      expect(resA.statusCode).toBe(200);

      // Manager B attempts cross-property inspection
      const reqB = {
        params: { id: ticketA._id.toString() },
        user: { userId: managerBUser._id.toString(), role: 'manager' }
      };
      const resB = mockResponse();
      await expect(getRequestById(reqB, resB)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });
    });

    itReplicaSet('3.3 Assigned tech views Ticket A (HTTP 200), unassigned tech rejected with HTTP 403', async () => {
      // Assigned tech
      const reqAssigned = {
        params: { id: ticketA._id.toString() },
        user: { userId: techAssignedUser._id.toString(), role: 'technician' }
      };
      const resAssigned = mockResponse();
      await getRequestById(reqAssigned, resAssigned);
      expect(resAssigned.statusCode).toBe(200);

      // Unassigned tech
      const reqUnassigned = {
        params: { id: ticketA._id.toString() },
        user: { userId: techUnassignedUser._id.toString(), role: 'technician' }
      };
      const resUnassigned = mockResponse();
      await expect(getRequestById(reqUnassigned, resUnassigned)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You are not assigned to this maintenance ticket')
      });
    });

    itReplicaSet('3.4 getTimeline and getComments reject unauthorized users with HTTP 403', async () => {
      const reqUnauthorized = {
        params: { id: ticketA._id.toString() },
        user: { userId: tenantBUser._id.toString(), role: 'tenant', email: tenantBUser.email }
      };
      await expect(getTimeline(reqUnauthorized, mockResponse())).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });

      await expect(getComments(reqUnauthorized, mockResponse())).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });
    });

    itReplicaSet('3.5 Manager B rejected with HTTP 403 when modifying or deleting Ticket A', async () => {
      const reqUpdate = {
        params: { id: ticketA._id.toString() },
        body: { description: 'Tampered description' },
        user: { userId: managerBUser._id.toString(), role: 'manager' }
      };
      await expect(updateRequest(reqUpdate, mockResponse())).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });

      const reqDelete = {
        params: { id: ticketA._id.toString() },
        user: { userId: managerBUser._id.toString(), role: 'manager' }
      };
      await expect(deleteRequest(reqDelete, mockResponse())).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });
    });

    itReplicaSet('3.6 verifyTicketByCode rejects foreign tenant and rival manager with HTTP 403', async () => {
      // Rival manager B rejected
      await expect(
        maintenanceTicketService.verifyTicketByCode(ticketA.ticketCode, {
          userId: managerBUser._id.toString(),
          role: 'manager'
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance ticket')
      });

      // Foreign tenant B rejected
      await expect(
        maintenanceTicketService.verifyTicketByCode(ticketA.ticketCode, {
          userId: tenantBUser._id.toString(),
          role: 'tenant',
          email: tenantBUser.email
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance ticket')
      });

      // Authorized manager A succeeds
      const verifiedA = await maintenanceTicketService.verifyTicketByCode(ticketA.ticketCode, {
        userId: managerAUser._id.toString(),
        role: 'manager'
      });
      expect(verifiedA.canResolve).toBe(true);
      expect(verifiedA.userRelationship).toBe('manager');
    });

    itReplicaSet('3.7 Maintenance file permission authorizes legitimate parties and denies outsiders', async () => {
      // Tenant A authorized
      expect(
        await verifyFileAccessPermission(
          { userId: tenantAUser._id.toString(), role: 'tenant' },
          fileMetaMaintenance
        )
      ).toBe(true);

      // Assigned tech authorized
      expect(
        await verifyFileAccessPermission(
          { userId: techAssignedUser._id.toString(), role: 'technician' },
          fileMetaMaintenance
        )
      ).toBe(true);

      // Manager A authorized
      expect(
        await verifyFileAccessPermission(
          { userId: managerAUser._id.toString(), role: 'manager' },
          fileMetaMaintenance
        )
      ).toBe(true);

      // Admin authorized
      expect(
        await verifyFileAccessPermission(
          { userId: adminUser._id.toString(), role: 'admin' },
          fileMetaMaintenance
        )
      ).toBe(true);

      // Tenant B DENIED
      expect(
        await verifyFileAccessPermission(
          { userId: tenantBUser._id.toString(), role: 'tenant' },
          fileMetaMaintenance
        )
      ).toBe(false);

      // Manager B DENIED
      expect(
        await verifyFileAccessPermission(
          { userId: managerBUser._id.toString(), role: 'manager' },
          fileMetaMaintenance
        )
      ).toBe(false);
    });

    itReplicaSet('3.8 accessFileByFilename fails closed with HTTP 403 on private maintenance files', async () => {
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValueOnce(fileMetaMaintenance);
      const req = {
        params: { filename: fileMetaMaintenance.filename }
      };
      const res = mockResponse();

      await expect(accessFileByFilename(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access to private files requires authentication')
      });
    });

    itReplicaSet('3.9 Super-admin is authorized to access maintenance attachments', async () => {
      expect(
        await verifyFileAccessPermission(
          { userId: superAdminUser._id.toString(), role: 'super_admin', isSuperAdmin: true },
          fileMetaMaintenance
        )
      ).toBe(true);
    });

    itReplicaSet('3.10 Unassigned technician is denied access to maintenance attachments', async () => {
      expect(
        await verifyFileAccessPermission(
          { userId: techUnassignedUser._id.toString(), role: 'technician' },
          fileMetaMaintenance
        )
      ).toBe(false);
    });

    itReplicaSet('3.11 FileMetadata relatedEntity links to actual ticket, preventing orphan attachment access', async () => {
      const fakeTicketId = new mongoose.Types.ObjectId();
      const orphanFileMeta = await FileMetadata.create({
        filename: `maint_${fakeTicketId}_${Date.now()}_orphan.jpg`,
        key: `maintenance/maint_${fakeTicketId}_${Date.now()}_orphan.jpg`,
        url: `/api/files/download/orphan_${Date.now()}`,
        category: 'maintenance',
        relatedEntity: fakeTicketId,
        relatedModel: 'Maintenance',
        uploader: techAssignedUser._id,
        mimeType: 'image/jpeg',
        size: 1024,
        fileSizeBytes: 1024,
        storageBackend: 'local'
      });
      createdFileMetadataIds.push(orphanFileMeta._id);

      // Tenant A cannot access when ticket does not exist
      expect(
        await verifyFileAccessPermission(
          { userId: tenantAUser._id.toString(), role: 'tenant' },
          orphanFileMeta
        )
      ).toBe(false);
    });

    itReplicaSet('3.12 submitCompletion rejects tenant calling it with HTTP 403', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        body: { workPerformed: 'Tenant fixed faucet' },
        user: { userId: tenantAUser._id.toString(), role: 'tenant' }
      };
      const res = mockResponse();

      await expect(submitCompletion(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Tenants are not authorized to submit technician completion')
      });
    });

    itReplicaSet('3.13 submitCompletion rejects unassigned technician with HTTP 403', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        body: { workPerformed: 'Unassigned tech repair' },
        user: { userId: techUnassignedUser._id.toString(), role: 'technician' }
      };
      const res = mockResponse();

      await expect(submitCompletion(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You are not assigned to this maintenance ticket')
      });
    });

    itReplicaSet('3.14 submitCompletion succeeds for assigned technician', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        body: { workPerformed: 'Compressor valve replaced', partsUsed: 'Valve kit' },
        user: { userId: techAssignedUser._id.toString(), role: 'technician' }
      };
      const res = mockResponse();

      await submitCompletion(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.message).toContain('Technician work completion submitted');
    });

    itReplicaSet('3.15 resolveTicket rejects foreign tenant B with HTTP 403', async () => {
      const req = {
        params: { id: ticketA._id.toString() },
        body: { rating: 5, feedback: 'Resolved' },
        user: { userId: tenantBUser._id.toString(), role: 'tenant' }
      };
      const res = mockResponse();

      await expect(resolveTicket(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });
    });
  });
});
