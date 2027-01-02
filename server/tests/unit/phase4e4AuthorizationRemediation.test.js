/**
 * server/tests/unit/phase4e4AuthorizationRemediation.test.js
 *
 * TMS Phase 4E.4 — High-Severity Authorization Remediation Unit Test Suite
 *
 * Validates complete authorization and data isolation:
 * - VULN-4E-06: Bill Authorization & Manager Cross-Property Isolation
 * - VULN-4E-07: V1 Reporting Authorization & Global Data Exposure
 * - VULN-4E-08: Maintenance-Ticket BOLA & Attachment Authorization
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';

// Models
import Bill from '../../src/models/Bill.js';
import Payment from '../../src/models/Payment.js';
import Lease from '../../src/models/Lease.js';
import Property from '../../src/models/Property.js';
import Tenant from '../../src/models/Tenant.js';
import User from '../../src/models/User.js';
import Maintenance from '../../src/models/Maintenance.js';
import FileMetadata from '../../src/models/FileMetadata.js';
import Notification from '../../src/models/Notification.js';
import NotificationService from '../../src/services/NotificationService.js';
import ExportJob from '../../src/modules/reporting/models/ExportJob.js';
import exportQueue from '../../src/modules/reporting/queue/exportQueue.js';
import exportWorkerSingleton from '../../src/modules/reporting/workers/ExportWorker.js';
import {
  getExportJobStatus,
  downloadExportJobArtifact,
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
import auditReportService from '../../src/modules/reporting/services/AuditReportService.js';
import managerPerformanceReportService from '../../src/modules/reporting/services/ManagerPerformanceReportService.js';
import notificationReportService from '../../src/modules/reporting/services/NotificationReportService.js';
import { managerOrAdmin } from '../../src/middleware/auth.js';

// Maintenance
import {
  getRequestById,
  getTimeline,
  getComments,
  getAuditTrail,
  getRelatedTickets,
  getTicketQr,
  uploadAttachments,
  deleteAttachment,
  updateStatus,
  updateRequest,
  deleteRequest,
  addNote,
  addInternalNote,
  updateCosts,
  updateChecklist,
  escalateTicket,
  mergeTicket,
  getStats,
  verifyMaintenanceTicketAccess,
  submitCompletion,
  resolveTicket,
} from '../../src/controllers/maintenanceController.js';
import maintenanceRepository from '../../src/repositories/maintenanceRepository.js';
import maintenanceService from '../../src/services/maintenanceService.js';
import * as maintenanceTicketService from '../../src/services/maintenanceTicketService.js';

// File Service & Controller
import { verifyFileAccessPermission } from '../../src/services/fileService.js';
import { accessFileByFilename } from '../../src/controllers/fileController.js';

describe('TMS Phase 4E.4 — High-Severity Authorization Remediation Suite', () => {
  // Deterministic Mock Object IDs
  const managerAId = new mongoose.Types.ObjectId().toString();
  const managerBId = new mongoose.Types.ObjectId().toString();
  const adminId = new mongoose.Types.ObjectId().toString();
  const superAdminId = new mongoose.Types.ObjectId().toString();
  const tenantAUserId = new mongoose.Types.ObjectId().toString();
  const tenantBUserId = new mongoose.Types.ObjectId().toString();
  const techAssignedId = new mongoose.Types.ObjectId().toString();
  const techUnassignedId = new mongoose.Types.ObjectId().toString();

  const tenantADocId = new mongoose.Types.ObjectId().toString();
  const tenantBDocId = new mongoose.Types.ObjectId().toString();

  const propertyAId = new mongoose.Types.ObjectId().toString();
  const propertyBId = new mongoose.Types.ObjectId().toString();

  const leaseAId = new mongoose.Types.ObjectId().toString();
  const leaseBId = new mongoose.Types.ObjectId().toString();

  const billAId = new mongoose.Types.ObjectId().toString();
  const billBId = new mongoose.Types.ObjectId().toString();

  const ticketAId = new mongoose.Types.ObjectId().toString();
  const ticketBId = new mongoose.Types.ObjectId().toString();

  const fileAId = new mongoose.Types.ObjectId().toString();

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

  const mockAuthenticatedTenant = (userId, tenantDocId, email = 'tenantA@example.com') => {
    jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({ _id: userId, email, role: 'tenant' }));
    if (tenantDocId) {
      const doc = { _id: tenantDocId, email, user: userId };
      jest.spyOn(Tenant, 'find').mockReturnValue(createSelectableQuery([doc]));
      jest.spyOn(Tenant, 'findOne').mockReturnValue(createSelectableQuery(doc));
      jest.spyOn(Tenant, 'findById').mockReturnValue(createSelectableQuery(doc));
    } else {
      jest.spyOn(Tenant, 'find').mockReturnValue(createSelectableQuery([]));
      jest.spyOn(Tenant, 'findOne').mockReturnValue(createSelectableQuery(null));
      jest.spyOn(Tenant, 'findById').mockReturnValue(createSelectableQuery(null));
    }
  };

  const mockManagerProperties = (propertyIds) => {
    jest.spyOn(Property, 'find').mockReturnValue(
      createSelectableQuery(propertyIds.map((id) => ({ _id: id })))
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Notification, 'create').mockResolvedValue({});
    jest.spyOn(NotificationService, 'notify').mockResolvedValue({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // =========================================================================
  // SECTION 1: VULN-4E-06 — Bill Authorization & Manager Cross-Property Isolation
  // =========================================================================
  describe('1. VULN-4E-06: Bill Authorization & Manager Cross-Property Isolation', () => {
    it('1.1 Tenant A can view their own bill (HTTP 200)', async () => {
      const billData = {
        _id: billAId,
        billNumber: 'BILL-RENT-202611-0001',
        tenant: { _id: tenantADocId, email: 'tenantA@example.com' },
        property: { _id: propertyAId, name: 'Palm Residency' },
        lease: { _id: leaseAId },
        amountDue: 25000,
        status: 'pending'
      };

      jest.spyOn(Bill, 'findById').mockReturnValue(createSelectableQuery(billData));
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'tenantA@example.com');

      const req = {
        params: { id: billAId },
        user: { userId: tenantAUserId, role: 'tenant', email: 'tenantA@example.com' }
      };
      const res = mockResponse();

      await getBillById(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data._id).toBe(billAId);
    });

    it('1.2 Tenant B is rejected with HTTP 403 when requesting Tenant A bill', async () => {
      const billData = {
        _id: billAId,
        billNumber: 'BILL-RENT-202611-0001',
        tenant: { _id: tenantADocId, email: 'tenantA@example.com' },
        property: { _id: propertyAId },
        lease: { _id: leaseAId },
        amountDue: 25000
      };

      jest.spyOn(Bill, 'findById').mockReturnValue(createSelectableQuery(billData));
      mockAuthenticatedTenant(tenantBUserId, tenantBDocId, 'tenantB@example.com');

      const req = {
        params: { id: billAId },
        user: { userId: tenantBUserId, role: 'tenant', email: 'tenantB@example.com' }
      };
      const res = mockResponse();

      await expect(getBillById(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this bill record')
      });
    });

    it('1.3 Manager A is authorized when bill belongs to managed Property A', async () => {
      const billData = {
        _id: billAId,
        billNumber: 'BILL-RENT-202611-0001',
        tenant: { _id: tenantADocId },
        property: { _id: propertyAId, name: 'Palm Residency' },
        lease: { _id: leaseAId },
        amountDue: 25000
      };

      jest.spyOn(Bill, 'findById').mockReturnValue(createSelectableQuery(billData));
      mockManagerProperties([propertyAId]);

      const req = {
        params: { id: billAId },
        user: { userId: managerAId, role: 'manager' }
      };
      const res = mockResponse();

      await getBillById(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it('1.4 Manager B is rejected with HTTP 403 when requesting bill on Property A', async () => {
      const billData = {
        _id: billAId,
        billNumber: 'BILL-RENT-202611-0001',
        tenant: { _id: tenantADocId },
        property: { _id: propertyAId },
        lease: { _id: leaseAId }
      };

      jest.spyOn(Bill, 'findById').mockReturnValue(createSelectableQuery(billData));
      mockManagerProperties([propertyBId]); // Manager B only manages Property B

      const req = {
        params: { id: billAId },
        user: { userId: managerBId, role: 'manager' }
      };
      const res = mockResponse();

      await expect(getBillById(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this bill record')
      });
    });

    it('1.5 Technician is rejected with HTTP 403 when requesting bill record', async () => {
      const billData = {
        _id: billAId,
        property: { _id: propertyAId },
        tenant: { _id: tenantADocId }
      };

      jest.spyOn(Bill, 'findById').mockReturnValue(createSelectableQuery(billData));

      const req = {
        params: { id: billAId },
        user: { userId: techAssignedId, role: 'technician' }
      };
      const res = mockResponse();

      await expect(getBillById(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Technicians are not authorized to access billing records')
      });
    });

    it('1.6 Admin and Super Admin can view any bill (HTTP 200)', async () => {
      const billData = {
        _id: billAId,
        property: { _id: propertyAId },
        tenant: { _id: tenantADocId }
      };

      jest.spyOn(Bill, 'findById').mockReturnValue(createSelectableQuery(billData));

      const reqAdmin = {
        params: { id: billAId },
        user: { userId: adminId, role: 'admin' }
      };
      const resAdmin = mockResponse();
      await getBillById(reqAdmin, resAdmin);
      expect(resAdmin.statusCode).toBe(200);

      const reqSuper = {
        params: { id: billAId },
        user: { userId: superAdminId, role: 'super_admin', isSuperAdmin: true }
      };
      const resSuper = mockResponse();
      await getBillById(reqSuper, resSuper);
      expect(resSuper.statusCode).toBe(200);
    });

    it('1.7 Manager B is rejected with HTTP 403 when downloading invoice for Property A bill', async () => {
      const billData = {
        _id: billAId,
        property: propertyAId,
        tenant: tenantADocId,
        fileId: fileAId
      };

      jest.spyOn(Bill, 'findById').mockReturnValue(createSelectableQuery(billData));
      mockManagerProperties([propertyBId]);

      const req = {
        params: { id: billAId },
        user: { userId: managerBId, role: 'manager' }
      };
      const res = mockResponse();

      await expect(getBillDownload(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this bill record')
      });
    });

    it('1.8 Tenant B is rejected with HTTP 403 when downloading invoice for Tenant A bill', async () => {
      const billData = {
        _id: billAId,
        property: propertyAId,
        tenant: tenantADocId,
        fileId: fileAId
      };

      jest.spyOn(Bill, 'findById').mockReturnValue(createSelectableQuery(billData));
      mockAuthenticatedTenant(tenantBUserId, tenantBDocId, 'tenantB@example.com');

      const req = {
        params: { id: billAId },
        user: { userId: tenantBUserId, role: 'tenant', email: 'tenantB@example.com' }
      };
      const res = mockResponse();

      await expect(getBillDownload(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this bill record')
      });
    });

    it('1.9 Manager B is rejected with HTTP 403 when creating a bill on Property A lease', async () => {
      const leaseData = {
        _id: leaseAId,
        property: { _id: propertyAId, name: 'Palm Residency' },
        tenant: { _id: tenantADocId, email: 'tenantA@example.com' }
      };

      jest.spyOn(Lease, 'findById').mockReturnValue(createSelectableQuery(leaseData));
      mockManagerProperties([propertyBId]); // Manager B does not manage Property A

      const req = {
        body: {
          type: 'rent',
          leaseId: leaseAId,
          dueDate: new Date(),
          breakdown: [{ label: 'Rent', amount: 20000 }]
        },
        user: { userId: managerBId, role: 'manager' }
      };
      const res = mockResponse();

      await expect(createBill(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You can only create bills for properties you manage')
      });
    });

    it('1.10 Manager B is rejected with HTTP 403 when recording payment on Property A bill', async () => {
      const billData = {
        _id: billAId,
        property: propertyAId,
        tenant: tenantADocId,
        lease: leaseAId,
        amountDue: 20000,
        status: 'pending'
      };

      jest.spyOn(Bill, 'findById').mockReturnValue(createSelectableQuery(billData));
      mockManagerProperties([propertyBId]);

      const req = {
        params: { id: billAId },
        body: { amountPaid: 20000, paymentMethod: 'cash' },
        user: { userId: managerBId, role: 'manager' }
      };
      const res = mockResponse();

      await expect(recordBillPayment(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You can only record payments for bills on properties you manage')
      });
    });

    it('1.11 Manager B is rejected with HTTP 403 when voiding a bill on Property A', async () => {
      const billData = {
        _id: billAId,
        property: propertyAId,
        tenant: tenantADocId,
        status: 'generated'
      };

      jest.spyOn(Bill, 'findById').mockReturnValue(createSelectableQuery(billData));
      mockManagerProperties([propertyBId]);

      const req = {
        params: { id: billAId },
        body: { reason: 'Incorrect reading' },
        user: { userId: managerBId, role: 'manager' }
      };
      const res = mockResponse();

      await expect(voidBill(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You can only void bills for properties you manage')
      });
    });

    it('1.12 getAllBills scopes manager query strictly to managed properties', async () => {
      mockManagerProperties([propertyAId]);

      const findSpy = jest.spyOn(Bill, 'find').mockReturnValue(createSelectableQuery([]));
      jest.spyOn(Bill, 'countDocuments').mockResolvedValue(0);

      const req = {
        query: { page: '1', limit: '10' },
        user: { userId: managerAId, role: 'manager' }
      };
      const res = mockResponse();

      await getAllBills(req, res);

      expect(res.statusCode).toBe(200);
      expect(findSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          property: { $in: [propertyAId] }
        })
      );
    });
  });

  // =========================================================================
  // SECTION 2: VULN-4E-07 — V1 Reporting Authorization & Global Data Exposure
  // =========================================================================
  describe('2. VULN-4E-07: V1 Reporting Authorization & Global Data Exposure', () => {
    it('2.1 Reporting RBAC rejects tenant with HTTP 403', () => {
      const req = { user: { role: 'tenant', userId: tenantAUserId } };
      const res = mockResponse();
      const next = jest.fn();

      expect(() => {
        managerOrAdmin(req, res, next);
      }).toThrow();
      expect(next).not.toHaveBeenCalled();
    });

    it('2.2 Reporting RBAC rejects technician with HTTP 403', () => {
      const req = { user: { role: 'technician', userId: techAssignedId } };
      const res = mockResponse();
      const next = jest.fn();

      expect(() => {
        managerOrAdmin(req, res, next);
      }).toThrow();
      expect(next).not.toHaveBeenCalled();
    });

    it('2.3 Reporting RBAC authorizes manager, admin, and super_admin', () => {
      const next = jest.fn();
      const res = mockResponse();

      managerOrAdmin({ user: { role: 'manager', userId: managerAId } }, res, next);
      expect(next).toHaveBeenCalledTimes(1);

      managerOrAdmin({ user: { role: 'admin', userId: adminId } }, res, next);
      expect(next).toHaveBeenCalledTimes(2);

      managerOrAdmin({ user: { role: 'super_admin', userId: superAdminId, isSuperAdmin: true } }, res, next);
      expect(next).toHaveBeenCalledTimes(3);
    });

    it('2.4 ReportService.generateReport directly blocks tenant with Forbidden error', async () => {
      await expect(
        reportService.generateReport('revenue', {}, tenantAUserId, 'tenant')
      ).rejects.toThrow(/FORBIDDEN_REPORT_ACCESS.*tenant/);
    });

    it('2.5 ReportService.generateReport directly blocks technician with Forbidden error', async () => {
      await expect(
        reportService.generateReport('revenue', {}, techAssignedId, 'technician')
      ).rejects.toThrow(/FORBIDDEN_REPORT_ACCESS.*technician/);
    });

    it('2.6 RevenueReportService scopes manager query to manager properties', async () => {
      mockManagerProperties([propertyAId]);

      const aggregateSpy = jest.spyOn(Payment, 'aggregate').mockResolvedValue([]);

      const report = await revenueReportService.generate({}, managerAId, 'manager');

      expect(report).toBeDefined();
      expect(aggregateSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            $match: expect.objectContaining({
              property: { $in: [propertyAId] },
              status: 'paid'
            })
          })
        ])
      );
    });

    it('2.7 RevenueReportService fails closed when manager requests foreign propertyId', async () => {
      mockManagerProperties([propertyAId]); // Manager A only manages Property A

      const aggregateSpy = jest.spyOn(Payment, 'aggregate').mockResolvedValue([]);

      // Manager A requests Property B report
      const report = await revenueReportService.generate({ propertyId: propertyBId }, managerAId, 'manager');

      expect(report).toBeDefined();
      expect(report.summary.totalRevenue).toBe(0);
      expect(report.table.rows).toEqual([]);
      // Does NOT query database with foreign propertyId
      expect(aggregateSpy).not.toHaveBeenCalled();
    });

    it('2.8 PaymentReportService fails closed when manager requests foreign propertyId', async () => {
      mockManagerProperties([propertyAId]);

      const countSpy = jest.spyOn(Payment, 'countDocuments').mockResolvedValue(0);

      const report = await paymentReportService.generate({ propertyId: propertyBId }, managerAId, 'manager');

      expect(report).toBeDefined();
      expect(report.summary.totalPayments).toBe(0);
      expect(countSpy).not.toHaveBeenCalled();
    });

    it('2.9 LeaseReportService fails closed when manager requests foreign propertyId', async () => {
      mockManagerProperties([propertyAId]);

      const countSpy = jest.spyOn(Lease, 'countDocuments').mockResolvedValue(0);

      const report = await leaseReportService.generate({ propertyId: propertyBId }, managerAId, 'manager');

      expect(report).toBeDefined();
      expect(report.summary.activeLeases).toBe(0);
      expect(countSpy).not.toHaveBeenCalled();
    });

    it('2.10 OccupancyReportService fails closed when manager requests foreign propertyId', async () => {
      mockManagerProperties([propertyAId]);

      const countSpy = jest.spyOn(Property, 'countDocuments').mockResolvedValue(0);

      const report = await occupancyReportService.generate({ propertyId: propertyBId }, managerAId, 'manager');

      expect(report).toBeDefined();
      expect(report.summary.totalProperties).toBe(0);
      expect(countSpy).not.toHaveBeenCalled();
    });

    it('2.11 MaintenanceReportService fails closed when manager requests foreign propertyId', async () => {
      mockManagerProperties([propertyAId]);

      const countSpy = jest.spyOn(Maintenance, 'countDocuments').mockResolvedValue(0);

      const report = await maintenanceReportService.generate({ propertyId: propertyBId }, managerAId, 'manager');

      expect(report).toBeDefined();
      expect(report.summary.totalTickets).toBe(0);
      expect(countSpy).not.toHaveBeenCalled();
    });

    it('2.12 AuditReportService scopes manager queries strictly to their own user ID', async () => {
      const ReportAudit = (await import('../../src/modules/reporting/models/ReportAudit.js')).default;
      const countSpy = jest.spyOn(ReportAudit, 'countDocuments').mockResolvedValue(0);
      const findSpy = jest.spyOn(ReportAudit, 'find').mockReturnValue(createSelectableQuery([]));
      jest.spyOn(ReportAudit, 'aggregate').mockResolvedValue([]);

      await auditReportService.generate({}, managerAId, 'manager');

      expect(countSpy).toHaveBeenCalledWith(expect.objectContaining({ requestedBy: managerAId }));
      expect(findSpy).toHaveBeenCalledWith(expect.objectContaining({ requestedBy: managerAId }));
    });

    it('2.13 ManagerPerformanceReportService scopes manager queries strictly to their own ID', async () => {
      const findSpy = jest.spyOn(User, 'find').mockReturnValue(createSelectableQuery([]));

      await managerPerformanceReportService.generate({}, managerAId, 'manager');

      expect(findSpy).toHaveBeenCalledWith(expect.objectContaining({
        role: 'manager',
        _id: managerAId
      }));
    });

    it('2.14 ExportWorker.processJob fails closed when user account is inactive or disabled', async () => {
      const job = {
        _id: new mongoose.Types.ObjectId(),
        userId: managerAId,
        role: 'manager',
        reportType: 'revenue',
        format: 'pdf',
        filters: {},
        attempts: 0,
        maxAttempts: 3,
        progress: 0
      };

      jest.spyOn(exportQueue, 'updateProgress').mockResolvedValue({});
      jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({
        _id: managerAId,
        role: 'manager',
        isActive: false
      }));

      await exportWorkerSingleton.processJob(job);

      expect(exportQueue.updateProgress).toHaveBeenCalledWith(
        job._id.toString(),
        0,
        'failed',
        expect.objectContaining({ error: expect.stringContaining('inactive, disabled, or deleted') })
      );
    });

    it('2.15 ExportWorker.processJob fails closed when user was demoted to tenant', async () => {
      const job = {
        _id: new mongoose.Types.ObjectId(),
        userId: managerAId,
        role: 'manager', // stale snapshot role
        reportType: 'revenue',
        format: 'csv',
        filters: {},
        attempts: 0,
        maxAttempts: 3,
        progress: 0
      };

      jest.spyOn(exportQueue, 'updateProgress').mockResolvedValue({});
      jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({
        _id: managerAId,
        role: 'tenant', // live demoted role
        isActive: true
      }));

      await exportWorkerSingleton.processJob(job);

      expect(exportQueue.updateProgress).toHaveBeenCalledWith(
        job._id.toString(),
        0,
        'failed',
        expect.objectContaining({ error: expect.stringContaining("not authorized to generate or export reports") })
      );
    });

    it('2.16 ExportWorker.processJob fails closed when manager has no assigned properties', async () => {
      const job = {
        _id: new mongoose.Types.ObjectId(),
        userId: managerAId,
        role: 'manager',
        reportType: 'revenue',
        format: 'pdf',
        filters: { propertyId: propertyAId },
        attempts: 0,
        maxAttempts: 3,
        progress: 0
      };

      jest.spyOn(exportQueue, 'updateProgress').mockResolvedValue({});
      jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({
        _id: managerAId,
        role: 'manager',
        isActive: true
      }));
      mockManagerProperties([]); // Manager A has no properties assigned

      await exportWorkerSingleton.processJob(job);

      expect(exportQueue.updateProgress).toHaveBeenCalledWith(
        job._id.toString(),
        0,
        'failed',
        expect.objectContaining({ error: expect.stringContaining('Manager has no assigned properties') })
      );
    });

    it('2.17 getExportJobStatus and downloadExportJobArtifact reject foreign user with HTTP 403', async () => {
      const exportJobRecord = {
        _id: new mongoose.Types.ObjectId(),
        userId: managerAId,
        reportType: 'revenue',
        format: 'pdf',
        status: 'completed',
        downloadUrl: '/uploads/reports/rev.pdf',
        fileSizeBytes: 1024
      };

      jest.spyOn(ExportJob, 'findById').mockReturnValue({
        lean: jest.fn().mockResolvedValue(exportJobRecord)
      });

      // Manager B attempts to view status of Manager A's export job
      const reqStatus = {
        params: { id: exportJobRecord._id.toString() },
        user: { userId: managerBId, role: 'manager' }
      };
      const resStatus = mockResponse();
      await getExportJobStatus(reqStatus, resStatus);

      expect(resStatus.statusCode).toBe(403);
      expect(resStatus.body.error.code).toBe('FORBIDDEN');

      // Manager B attempts to download Manager A's export artifact
      const reqDownload = {
        params: { id: exportJobRecord._id.toString() },
        user: { userId: managerBId, role: 'manager' }
      };
      const resDownload = mockResponse();
      await downloadExportJobArtifact(reqDownload, resDownload);

      expect(resDownload.statusCode).toBe(403);
      expect(resDownload.body.error.code).toBe('FORBIDDEN');
    });

    it('2.18 downloadExportJobArtifact allows job creator and global admin to download completed artifact', async () => {
      const exportJobRecord = {
        _id: new mongoose.Types.ObjectId(),
        userId: managerAId,
        reportType: 'revenue',
        format: 'pdf',
        status: 'completed',
        downloadUrl: '/uploads/reports/rev.pdf',
        fileSizeBytes: 2048
      };

      jest.spyOn(ExportJob, 'findById').mockReturnValue({
        lean: jest.fn().mockResolvedValue(exportJobRecord)
      });

      // 1. Creator downloads
      const reqCreator = {
        params: { id: exportJobRecord._id.toString() },
        user: { userId: managerAId, role: 'manager' }
      };
      const resCreator = mockResponse();
      await downloadExportJobArtifact(reqCreator, resCreator);

      expect(resCreator.statusCode).toBe(200);
      expect(resCreator.body.data.downloadUrl).toBe('/uploads/reports/rev.pdf');

      // 2. Admin downloads
      const reqAdmin = {
        params: { id: exportJobRecord._id.toString() },
        user: { userId: adminId, role: 'admin' }
      };
      const resAdmin = mockResponse();
      await downloadExportJobArtifact(reqAdmin, resAdmin);

      expect(resAdmin.statusCode).toBe(200);
      expect(resAdmin.body.data.downloadUrl).toBe('/uploads/reports/rev.pdf');
    });
  });

  // =========================================================================
  // SECTION 3: VULN-4E-08 — Maintenance-Ticket BOLA & Attachment Authorization
  // =========================================================================
  describe('3. VULN-4E-08: Maintenance-Ticket BOLA & Attachment Authorization', () => {
    it('3.1 Tenant A can view their own maintenance ticket (HTTP 200)', async () => {
      const ticketData = {
        _id: ticketAId,
        title: 'Leaking Faucet in Kitchen',
        requestedBy: tenantAUserId,
        tenant: tenantADocId,
        property: propertyAId,
        status: 'open'
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);

      const req = {
        params: { id: ticketAId },
        user: { userId: tenantAUserId, role: 'tenant' }
      };
      const res = mockResponse();

      await getRequestById(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data._id).toBe(ticketAId);
    });

    it('3.2 Tenant B is rejected with HTTP 403 when requesting Tenant A ticket', async () => {
      const ticketData = {
        _id: ticketAId,
        requestedBy: tenantAUserId,
        tenant: tenantADocId,
        property: propertyAId,
        status: 'open'
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);
      mockAuthenticatedTenant(tenantBUserId, tenantBDocId, 'tenantB@example.com');

      const req = {
        params: { id: ticketAId },
        user: { userId: tenantBUserId, role: 'tenant', email: 'tenantB@example.com' }
      };
      const res = mockResponse();

      await expect(getRequestById(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });
    });

    it('3.3 Manager A can view tickets on managed Property A (HTTP 200)', async () => {
      const ticketData = {
        _id: ticketAId,
        property: propertyAId,
        requestedBy: tenantAUserId,
        status: 'open'
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);
      mockManagerProperties([propertyAId]);

      const req = {
        params: { id: ticketAId },
        user: { userId: managerAId, role: 'manager' }
      };
      const res = mockResponse();

      await getRequestById(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it('3.4 Manager B is rejected with HTTP 403 on Property A ticket', async () => {
      const ticketData = {
        _id: ticketAId,
        property: propertyAId,
        requestedBy: tenantAUserId,
        status: 'open'
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);
      mockManagerProperties([propertyBId]); // Manager B only manages Property B

      const req = {
        params: { id: ticketAId },
        user: { userId: managerBId, role: 'manager' }
      };
      const res = mockResponse();

      await expect(getRequestById(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });
    });

    it('3.5 Assigned technician can view assigned ticket (HTTP 200)', async () => {
      const ticketData = {
        _id: ticketAId,
        assignedTo: techAssignedId,
        property: propertyAId,
        status: 'in_progress'
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);

      const req = {
        params: { id: ticketAId },
        user: { userId: techAssignedId, role: 'technician' }
      };
      const res = mockResponse();

      await getRequestById(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it('3.6 Unassigned technician is rejected with HTTP 403', async () => {
      const ticketData = {
        _id: ticketAId,
        assignedTo: techAssignedId,
        property: propertyAId,
        status: 'in_progress'
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);

      const req = {
        params: { id: ticketAId },
        user: { userId: techUnassignedId, role: 'technician' }
      };
      const res = mockResponse();

      await expect(getRequestById(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You are not assigned to this maintenance ticket')
      });
    });

    it('3.7 Admin and Super Admin can view any maintenance ticket (HTTP 200)', async () => {
      const ticketData = {
        _id: ticketAId,
        property: propertyAId,
        requestedBy: tenantAUserId
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);

      const resAdmin = mockResponse();
      await getRequestById({ params: { id: ticketAId }, user: { userId: adminId, role: 'admin' } }, resAdmin);
      expect(resAdmin.statusCode).toBe(200);

      const resSuper = mockResponse();
      await getRequestById({ params: { id: ticketAId }, user: { userId: superAdminId, role: 'super_admin', isSuperAdmin: true } }, resSuper);
      expect(resSuper.statusCode).toBe(200);
    });

    it('3.8 getTimeline and getComments reject unauthorized tenant with HTTP 403', async () => {
      const ticketData = {
        _id: ticketAId,
        requestedBy: tenantAUserId,
        statusHistory: [{ status: 'open' }],
        notes: [{ text: 'Plumber contacted' }]
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);
      mockAuthenticatedTenant(tenantBUserId, tenantBDocId, 'tenantB@example.com');

      const req = {
        params: { id: ticketAId },
        user: { userId: tenantBUserId, role: 'tenant', email: 'tenantB@example.com' }
      };

      await expect(getTimeline(req, mockResponse())).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });

      await expect(getComments(req, mockResponse())).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });
    });

    it('3.9 uploadAttachments and deleteAttachment reject rival Manager B with HTTP 403', async () => {
      const ticketData = {
        _id: ticketAId,
        property: propertyAId,
        attachments: [{ url: '/uploads/maintenance/pic.jpg' }]
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);
      mockManagerProperties([propertyBId]);

      const req = {
        params: { id: ticketAId },
        body: { attachmentUrl: '/uploads/maintenance/pic.jpg' },
        user: { userId: managerBId, role: 'manager' }
      };

      await expect(uploadAttachments(req, mockResponse())).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });

      await expect(deleteAttachment(req, mockResponse())).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });
    });

    it('3.10 Tenant cannot arbitrarily transition ticket status to in_progress (HTTP 403)', async () => {
      const ticketData = {
        _id: ticketAId,
        requestedBy: tenantAUserId,
        property: propertyAId,
        status: 'open'
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);

      const req = {
        params: { id: ticketAId },
        body: { status: 'in_progress', note: 'Tenant attempting status bypass' },
        user: { userId: tenantAUserId, role: 'tenant' }
      };
      const res = mockResponse();

      await expect(updateStatus(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Tenants can only cancel their own maintenance requests')
      });
    });

    it('3.11 Manager B is rejected with HTTP 403 when updating or deleting Property A ticket', async () => {
      const ticketData = {
        _id: ticketAId,
        property: propertyAId
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);
      mockManagerProperties([propertyBId]);

      const reqUpdate = {
        params: { id: ticketAId },
        body: { description: 'Malicious update' },
        user: { userId: managerBId, role: 'manager' }
      };
      await expect(updateRequest(reqUpdate, mockResponse())).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });

      const reqDelete = {
        params: { id: ticketAId },
        user: { userId: managerBId, role: 'manager' }
      };
      await expect(deleteRequest(reqDelete, mockResponse())).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });
    });

    it('3.12 getStats strictly scopes queries by user role', async () => {
      const countSpy = jest.spyOn(maintenanceRepository, 'countWithFilters').mockResolvedValue(0);
      jest.spyOn(maintenanceRepository, 'aggregateByPriority').mockResolvedValue([]);

      // 1. Tenant: scopes to requestedBy
      await getStats({ user: { userId: tenantAUserId, role: 'tenant' } }, mockResponse());
      expect(countSpy).toHaveBeenCalledWith(expect.objectContaining({ requestedBy: tenantAUserId }));

      // 2. Technician: scopes to assignedTo
      await getStats({ user: { userId: techAssignedId, role: 'technician' } }, mockResponse());
      expect(countSpy).toHaveBeenCalledWith(expect.objectContaining({ assignedTo: techAssignedId }));

      // 3. Manager: scopes to property $in
      mockManagerProperties([propertyAId]);
      await getStats({ user: { userId: managerAId, role: 'manager' } }, mockResponse());
      expect(countSpy).toHaveBeenCalledWith(expect.objectContaining({ property: { $in: [propertyAId] } }));
    });

    it('3.13 verifyTicketByCode rejects rival Manager B with HTTP 403', async () => {
      const ticketData = {
        _id: ticketAId,
        ticketCode: 'TMS-MNT-20261114-XYZ123',
        ticketNumber: 'TMS-MNT-20261114-XYZ123',
        qrToken: 'mock_qr_token_xyz',
        qrCodeDataUrl: 'data:image/png;base64,mock',
        property: { _id: propertyAId },
        requestedBy: { _id: tenantAUserId },
        auditLog: [],
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Maintenance, 'findOne').mockReturnValue(createSelectableQuery(ticketData));
      mockManagerProperties([propertyBId]);

      await expect(
        maintenanceTicketService.verifyTicketByCode('TMS-MNT-20261114-XYZ123', {
          userId: managerBId,
          role: 'manager'
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance ticket')
      });
    });

    it('3.14 resolveMaintenanceTicket rejects rival Manager B with HTTP 403', async () => {
      const ticketData = {
        _id: ticketAId,
        ticketCode: 'TMS-MNT-20261114-XYZ123',
        status: 'open',
        property: { _id: propertyAId },
        requestedBy: { _id: tenantAUserId },
        auditLog: [],
        save: jest.fn().mockResolvedValue(true)
      };

      jest.spyOn(Maintenance, 'findOne').mockReturnValue(createSelectableQuery(ticketData));
      mockManagerProperties([propertyBId]);

      await expect(
        maintenanceTicketService.resolveMaintenanceTicket('TMS-MNT-20261114-XYZ123', {}, {
          userId: managerBId,
          role: 'manager'
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You are not authorized to resolve maintenance tickets on this property')
      });
    });

    it('3.15 submitTechnicianCompletion rejects rival Manager B with HTTP 403', async () => {
      const ticketData = {
        _id: ticketAId,
        status: 'in_progress',
        property: { _id: propertyAId },
        assignedTo: { _id: techAssignedId }
      };

      jest.spyOn(Maintenance, 'findOne').mockReturnValue(createSelectableQuery(ticketData));
      mockManagerProperties([propertyBId]);

      await expect(
        maintenanceTicketService.submitTechnicianCompletion(ticketAId, {}, {
          userId: managerBId,
          role: 'manager'
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to complete maintenance ticket on this property')
      });
    });

    it('3.16 verifyFileAccessPermission authorizes tenant requester, assigned tech, property manager, and admin for maintenance files', async () => {
      const ticketData = {
        _id: ticketAId,
        requestedBy: tenantAUserId,
        assignedTo: techAssignedId,
        property: propertyAId
      };

      jest.spyOn(Maintenance, 'findById').mockResolvedValue(ticketData);
      jest.spyOn(Property, 'findById').mockResolvedValue({ _id: propertyAId, manager: managerAId });

      const fileRecord = {
        _id: fileAId,
        category: 'maintenance',
        relatedEntity: ticketAId,
        filename: `maint_${ticketAId}_1720000_photo.jpg`,
        url: `/uploads/maintenance/maint_${ticketAId}_1720000_photo.jpg`
      };

      // 1. Admin authorized
      expect(await verifyFileAccessPermission({ role: 'admin' }, fileRecord)).toBe(true);
      expect(await verifyFileAccessPermission({ role: 'super_admin' }, fileRecord)).toBe(true);

      // 2. Tenant Requester authorized
      mockAuthenticatedTenant(tenantAUserId, tenantADocId, 'tenantA@example.com');
      expect(await verifyFileAccessPermission({ userId: tenantAUserId, role: 'tenant' }, fileRecord)).toBe(true);

      // 3. Assigned Technician authorized
      jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({ _id: techAssignedId, role: 'technician' }));
      expect(await verifyFileAccessPermission({ userId: techAssignedId, role: 'technician' }, fileRecord)).toBe(true);

      // 4. Property Manager authorized
      jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({ _id: managerAId, role: 'manager' }));
      expect(await verifyFileAccessPermission({ userId: managerAId, role: 'manager' }, fileRecord)).toBe(true);
    });

    it('3.17 verifyFileAccessPermission denies unrelated tenant and rival manager for maintenance files', async () => {
      const ticketData = {
        _id: ticketAId,
        requestedBy: tenantAUserId,
        assignedTo: techAssignedId,
        property: propertyAId
      };

      jest.spyOn(Maintenance, 'findById').mockResolvedValue(ticketData);
      jest.spyOn(Property, 'findById').mockResolvedValue({ _id: propertyAId, manager: managerAId });

      const fileRecord = {
        _id: fileAId,
        category: 'maintenance',
        relatedEntity: ticketAId,
        filename: `maint_${ticketAId}_1720000_photo.jpg`
      };

      // Unrelated Tenant B denied
      mockAuthenticatedTenant(tenantBUserId, tenantBDocId, 'tenantB@example.com');
      expect(await verifyFileAccessPermission({ userId: tenantBUserId, role: 'tenant' }, fileRecord)).toBe(false);

      // Rival Manager B denied
      jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({ _id: managerBId, role: 'manager' }));
      expect(await verifyFileAccessPermission({ userId: managerBId, role: 'manager' }, fileRecord)).toBe(false);
    });

    it('3.18 accessFileByFilename rejects unauthenticated direct access for private categories with HTTP 403', async () => {
      const metaMaintenance = {
        category: 'maintenance',
        filename: 'maint_sensitive_report.jpg',
        key: 'maintenance/maint_sensitive_report.jpg'
      };

      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(metaMaintenance);

      const req = {
        params: { filename: 'maint_sensitive_report.jpg' }
      };
      const res = mockResponse();

      await expect(accessFileByFilename(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access to private files requires authentication')
      });
    });

    it('3.19 submitCompletion controller rejects tenant calling it with HTTP 403', async () => {
      const ticketData = {
        _id: ticketAId,
        requestedBy: tenantAUserId,
        tenant: tenantADocId,
        property: propertyAId,
        assignedTo: techAssignedId,
        status: 'in_progress'
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);

      const req = {
        params: { id: ticketAId },
        body: { workPerformed: 'Fixed leak', partsUsed: 'Tape' },
        user: { userId: tenantAUserId, role: 'tenant' }
      };
      const res = mockResponse();

      await expect(submitCompletion(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Tenants are not authorized to submit technician completion')
      });
    });

    it('3.20 submitCompletion controller rejects unassigned technician with HTTP 403', async () => {
      const ticketData = {
        _id: ticketAId,
        requestedBy: tenantAUserId,
        tenant: tenantADocId,
        property: propertyAId,
        assignedTo: techAssignedId,
        status: 'in_progress'
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);

      const req = {
        params: { id: ticketAId },
        body: { workPerformed: 'Fixed leak', partsUsed: 'Tape' },
        user: { userId: techUnassignedId, role: 'technician' }
      };
      const res = mockResponse();

      await expect(submitCompletion(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: You are not assigned to this maintenance ticket')
      });
    });

    it('3.21 submitCompletion controller succeeds for assigned technician', async () => {
      const ticketData = {
        _id: ticketAId,
        requestedBy: tenantAUserId,
        tenant: tenantADocId,
        property: propertyAId,
        assignedTo: techAssignedId,
        status: 'in_progress',
        statusHistory: [],
        save: jest.fn().mockResolvedValue(true),
        auditLog: []
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);
      jest.spyOn(Maintenance, 'findOne').mockReturnValue({
        populate: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue(ticketData),
        then: function(resolve, reject) {
          return Promise.resolve(ticketData).then(resolve, reject);
        }
      });
      jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({
        _id: techAssignedId,
        firstName: 'Tom',
        lastName: 'Tech',
        role: 'technician'
      }));

      const req = {
        params: { id: ticketAId },
        body: { workPerformed: 'Replaced compressor valve', partsUsed: 'Valve kit' },
        user: { userId: techAssignedId, role: 'technician' }
      };
      const res = mockResponse();

      await submitCompletion(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.message).toContain('Technician work completion submitted');
    });

    it('3.22 resolveTicket controller rejects foreign tenant with HTTP 403', async () => {
      mockAuthenticatedTenant(tenantBUserId, tenantBDocId, 'tenantB@example.com');

      const ticketData = {
        _id: ticketAId,
        requestedBy: tenantAUserId,
        tenant: tenantADocId,
        property: propertyAId,
        assignedTo: techAssignedId,
        status: 'awaiting_tenant_confirmation'
      };

      jest.spyOn(maintenanceRepository, 'findById').mockResolvedValue(ticketData);

      const req = {
        params: { id: ticketAId },
        body: { rating: 5, feedback: 'Great job' },
        user: { userId: tenantBUserId, role: 'tenant', email: 'tenantB@example.com' }
      };
      const res = mockResponse();

      await expect(resolveTicket(req, res)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('Forbidden: Access denied to this maintenance request')
      });
    });

    it('3.23 verifyFileAccessPermission authorizes super_admin with isSuperAdmin on User document', async () => {
      const ticketData = {
        _id: ticketAId,
        requestedBy: tenantAUserId,
        assignedTo: techAssignedId,
        property: propertyAId
      };

      jest.spyOn(Maintenance, 'findById').mockResolvedValue(ticketData);
      jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({
        _id: superAdminId,
        role: 'super_admin',
        isSuperAdmin: true,
        email: 'superadmin@example.com'
      }));

      const fileRecord = {
        _id: fileAId,
        category: 'maintenance',
        relatedEntity: ticketAId,
        filename: `maint_${ticketAId}_1720000_photo.jpg`
      };

      expect(await verifyFileAccessPermission({ userId: superAdminId }, fileRecord)).toBe(true);
    });

    it('3.24 verifyFileAccessPermission denies unassigned technician access to maintenance attachments', async () => {
      const ticketData = {
        _id: ticketAId,
        requestedBy: tenantAUserId,
        assignedTo: techAssignedId, // assigned to techAssignedId, NOT techUnassignedId
        property: propertyAId
      };

      jest.spyOn(Maintenance, 'findById').mockResolvedValue(ticketData);
      jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({
        _id: techUnassignedId,
        role: 'technician',
        email: 'unassigned@example.com'
      }));
      jest.spyOn(Tenant, 'find').mockReturnValue(createSelectableQuery([]));

      const fileRecord = {
        _id: fileAId,
        category: 'maintenance',
        relatedEntity: ticketAId,
        filename: `maint_${ticketAId}_1720000_photo.jpg`
      };

      expect(await verifyFileAccessPermission({ userId: techUnassignedId, role: 'technician' }, fileRecord)).toBe(false);
    });

    it('3.25 verifyFileAccessPermission denies access when maintenance ticket cannot be resolved', async () => {
      jest.spyOn(Maintenance, 'findById').mockResolvedValue(null);
      jest.spyOn(Maintenance, 'findOne').mockResolvedValue(null);
      jest.spyOn(User, 'findById').mockReturnValue(createSelectableQuery({
        _id: tenantAUserId,
        role: 'tenant',
        email: 'tenantA@example.com'
      }));
      jest.spyOn(Tenant, 'find').mockReturnValue(createSelectableQuery([]));

      const fileRecord = {
        _id: fileAId,
        category: 'maintenance',
        relatedEntity: new mongoose.Types.ObjectId().toString(),
        filename: 'random_unlinked_file.jpg'
      };

      expect(await verifyFileAccessPermission({ userId: tenantAUserId, role: 'tenant' }, fileRecord)).toBe(false);
    });
  });
});
