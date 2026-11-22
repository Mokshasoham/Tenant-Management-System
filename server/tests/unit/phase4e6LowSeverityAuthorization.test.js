/**
 * server/tests/unit/phase4e6LowSeverityAuthorization.test.js
 *
 * Dedicated unit test suite for TMS Phase 4E.6 Low-Severity Authorization Remediation:
 * - VULN-4E-12: Property Inspection and Feedback BOLA
 *
 * Verifies:
 * 1. Property Inspection Authorization:
 *    - Own inspection vs foreign inspection (tenant isolation)
 *    - Manager property isolation (rival manager 403)
 *    - Technician fail-closed behavior (technician 403)
 *    - Admin and super_admin privileged access
 *    - Request-body ID tampering defense
 * 2. Exit Feedback & Periodic Feedback Authorization:
 *    - Own feedback vs foreign feedback (tenant isolation)
 *    - Manager property isolation (rival manager 403)
 *    - Technician fail-closed behavior (technician 403)
 *    - Feedback submission duplicate prevention and body tampering defense
 *    - Feedback status moderation authorization
 * 3. Expiring Leases & Deposit Settlement Scoping:
 *    - Upcoming leases scoped strictly by role (tenant, manager, admin, technician)
 *    - Deposit settlement scoping (technician fail-closed 403)
 * 4. File Attachment Access Control:
 *    - Inspection and feedback file access authorization
 */

import { jest, describe, it, expect, beforeAll, beforeEach } from '@jest/globals';
import mongoose from 'mongoose';
import {
  getInspectionById,
  scheduleInspection,
  completeInspection,
  getFeedbackByLeaseId,
  submitExitFeedback,
  getUpcomingExpiringLeases,
  sendRenewalOffer,
  getDepositByLeaseId
} from '../../src/controllers/leaseRenewalController.js';
import {
  getLeaseFeedback,
  updateFeedbackStatus
} from '../../src/controllers/feedbackController.js';
import { verifyFileAccessPermission } from '../../src/services/fileService.js';
import { NotificationService } from '../../src/services/NotificationService.js';
import EventService from '../../src/services/eventService.js';
import NotificationModel from '../../src/models/Notification.js';
import { AppError } from '../../src/utils/errorHandling.js';

// Mocks
import PropertyInspection from '../../src/models/PropertyInspection.js';
import ExitFeedback from '../../src/models/ExitFeedback.js';
import Feedback from '../../src/models/Feedback.js';
import Lease from '../../src/models/Lease.js';
import Property from '../../src/models/Property.js';
import Tenant from '../../src/models/Tenant.js';
import User from '../../src/models/User.js';
import DepositSettlement from '../../src/models/DepositSettlement.js';
import LeaseRenewal from '../../src/models/LeaseRenewal.js';

describe('Phase 4E.6: Low-Severity Authorization Remediation — VULN-4E-12 (Unit)', () => {
  const propertyOwnerId = new mongoose.Types.ObjectId().toString();
  const managerAId = new mongoose.Types.ObjectId().toString();
  const rivalManagerId = new mongoose.Types.ObjectId().toString();
  const tenantAUserId = new mongoose.Types.ObjectId().toString();
  const tenantATenantId = new mongoose.Types.ObjectId().toString();
  const tenantBUserId = new mongoose.Types.ObjectId().toString();
  const tenantBTenantId = new mongoose.Types.ObjectId().toString();
  const technicianId = new mongoose.Types.ObjectId().toString();
  const adminId = new mongoose.Types.ObjectId().toString();
  const superAdminId = new mongoose.Types.ObjectId().toString();

  const propertyAId = new mongoose.Types.ObjectId().toString();
  const propertyBId = new mongoose.Types.ObjectId().toString();
  const leaseAId = new mongoose.Types.ObjectId().toString();
  const inspectionAId = new mongoose.Types.ObjectId().toString();

  // Mock Request Helper
  const mockReq = (user, params = {}, body = {}, query = {}) => ({
    user: {
      userId: user.id || user._id,
      _id: user.id || user._id,
      id: user.id || user._id,
      role: user.role,
      isSuperAdmin: Boolean(user.role === 'super_admin' || user.isSuperAdmin),
      email: user.email || 'user@example.com'
    },
    params,
    body,
    query
  });

  const mockRes = () => {
    const res = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
  };

  const mockPropertyA = {
    _id: propertyAId,
    name: 'Property A',
    manager: managerAId,
    owner: propertyOwnerId,
    save: jest.fn().mockResolvedValue(true)
  };

  const mockLeaseA = {
    _id: leaseAId,
    property: propertyAId,
    tenant: tenantATenantId,
    createdBy: managerAId,
    status: 'active',
    leaseNumber: 'LEASE-001',
    depositAmount: 1000,
    rentAmount: 500,
    save: jest.fn().mockResolvedValue(true)
  };

  const mockInspectionA = {
    _id: inspectionAId,
    lease: {
      _id: leaseAId,
      property: propertyAId,
      tenant: { _id: tenantATenantId }
    },
    property: {
      _id: propertyAId,
      manager: managerAId,
      owner: propertyOwnerId
    },
    manager: managerAId,
    inspectionDate: new Date(),
    inspectionStatus: 'scheduled',
    inspectionResult: 'none',
    timeline: [],
    save: jest.fn().mockResolvedValue(true)
  };

  beforeAll(() => {
    NotificationService.notify = jest.fn().mockResolvedValue(true);
    EventService.publish = jest.fn().mockResolvedValue(true);
    NotificationModel.create = jest.fn().mockResolvedValue(true);
    Property.findByIdAndUpdate = jest.fn().mockResolvedValue(true);
  });

  beforeEach(() => {
    jest.clearAllMocks();

    // Default User.findById mock
    User.findById = jest.fn().mockImplementation((id) => {
      const strId = String(id?._id || id);
      let userDoc = null;
      if (strId === String(tenantAUserId)) {
        userDoc = { _id: tenantAUserId, email: 'tenanta@example.com', role: 'tenant' };
      } else if (strId === String(tenantBUserId)) {
        userDoc = { _id: tenantBUserId, email: 'tenantb@example.com', role: 'tenant' };
      } else if (strId === String(managerAId)) {
        userDoc = { _id: managerAId, email: 'managera@example.com', role: 'manager' };
      } else if (strId === String(rivalManagerId)) {
        userDoc = { _id: rivalManagerId, email: 'rival@example.com', role: 'manager' };
      } else if (strId === String(technicianId)) {
        userDoc = { _id: technicianId, email: 'tech@example.com', role: 'technician' };
      } else if (strId === String(adminId)) {
        userDoc = { _id: adminId, email: 'admin@example.com', role: 'admin' };
      } else if (strId === String(superAdminId)) {
        userDoc = { _id: superAdminId, email: 'super@example.com', role: 'super_admin', isSuperAdmin: true };
      }
      return {
        select: jest.fn().mockResolvedValue(userDoc),
        then: (resolve) => resolve(userDoc)
      };
    });

    // Default Tenant.findOne mock
    Tenant.findOne = jest.fn().mockImplementation((query) => {
      const email = query?.email?.toLowerCase();
      let doc = null;
      if (email === 'tenanta@example.com') {
        doc = { _id: tenantATenantId, email: 'tenanta@example.com', user: tenantAUserId };
      } else if (email === 'tenantb@example.com') {
        doc = { _id: tenantBTenantId, email: 'tenantb@example.com', user: tenantBUserId };
      }
      return {
        select: jest.fn().mockResolvedValue(doc),
        then: (resolve) => resolve(doc)
      };
    });

    // Default Tenant.findById mock
    Tenant.findById = jest.fn().mockImplementation((id) => {
      const strId = String(id?._id || id);
      const doc = strId === String(tenantATenantId)
        ? { _id: tenantATenantId, email: 'tenanta@example.com', user: tenantAUserId }
        : { _id: strId, email: 'other@example.com', user: 'other-user' };
      return {
        select: jest.fn().mockResolvedValue(doc),
        then: (resolve) => resolve(doc)
      };
    });

    // Default Tenant.find mock
    Tenant.find = jest.fn().mockImplementation((query) => {
      const email = query?.email?.toLowerCase();
      if (email === 'tenanta@example.com') {
        return Promise.resolve([{ _id: tenantATenantId, email: 'tenanta@example.com' }]);
      }
      if (email === 'tenantb@example.com') {
        return Promise.resolve([{ _id: tenantBTenantId, email: 'tenantb@example.com' }]);
      }
      return Promise.resolve([]);
    });

    // Default User.findOne mock
    User.findOne = jest.fn().mockImplementation((query) => {
      const email = query?.email?.toLowerCase();
      if (email === 'tenanta@example.com') {
        return Promise.resolve({ _id: tenantAUserId, email: 'tenanta@example.com', role: 'tenant' });
      }
      if (email === 'tenantb@example.com') {
        return Promise.resolve({ _id: tenantBUserId, email: 'tenantb@example.com', role: 'tenant' });
      }
      return Promise.resolve(null);
    });

    // Default Property.findOne mock (for managerHelper)
    Property.findOne = jest.fn().mockImplementation((query) => {
      const propId = String(query?._id || '');
      const orList = query?.$or || [];
      const managerIds = (orList[0]?.owner?.$in || []).map(m => String(m?._id || m));

      if (propId === String(propertyAId) && managerIds.includes(String(managerAId))) {
        return {
          select: jest.fn().mockResolvedValue(mockPropertyA),
          then: (resolve) => resolve(mockPropertyA)
        };
      }
      return {
        select: jest.fn().mockResolvedValue(null),
        then: (resolve) => resolve(null)
      };
    });

    // Default Feedback.find mock
    Feedback.find = jest.fn().mockImplementation(() => {
      const arr = [{ _id: 'fb-1', lease: leaseAId, overallRating: 5, periodIndex: 1, categoryRatings: { propertyCondition: 5 } }];
      return {
        sort: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockResolvedValue(arr)
          }),
          select: jest.fn().mockResolvedValue(arr),
          then: (resolve) => resolve(arr)
        }),
        select: jest.fn().mockResolvedValue(arr),
        then: (resolve) => resolve(arr)
      };
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 1. Property Inspection Authorization (VULN-4E-12)
  // ─────────────────────────────────────────────────────────────────────────────
  describe('Property Inspection Authorization (getInspectionById, scheduleInspection, completeInspection)', () => {
    describe('getInspectionById', () => {
      it('allows authorized tenant to view their own inspection report', async () => {
        PropertyInspection.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockInspectionA)
        });

        const req = mockReq({ id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' }, { id: inspectionAId });
        const res = mockRes();

        await getInspectionById(req, res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: mockInspectionA }));
      });

      it('strictly forbids unrelated tenant from viewing foreign inspection report', async () => {
        PropertyInspection.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockInspectionA)
        });

        const req = mockReq({ id: tenantBUserId, role: 'tenant', email: 'tenantb@example.com' }, { id: inspectionAId });
        const res = mockRes();

        await expect(getInspectionById(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/access denied/i) })
        );
      });

      it('allows property manager to view inspection report for their managed property', async () => {
        PropertyInspection.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockInspectionA)
        });

        const req = mockReq({ id: managerAId, role: 'manager', email: 'managera@example.com' }, { id: inspectionAId });
        const res = mockRes();

        await getInspectionById(req, res);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('strictly forbids rival manager from viewing inspection report for another property', async () => {
        PropertyInspection.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockInspectionA)
        });

        const req = mockReq({ id: rivalManagerId, role: 'manager', email: 'rival@example.com' }, { id: inspectionAId });
        const res = mockRes();

        await expect(getInspectionById(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/access denied/i) })
        );
      });

      it('strictly forbids technician from viewing inspection report (fail-closed)', async () => {
        PropertyInspection.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockInspectionA)
        });

        const req = mockReq({ id: technicianId, role: 'technician', email: 'tech@example.com' }, { id: inspectionAId });
        const res = mockRes();

        await expect(getInspectionById(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/access denied/i) })
        );
      });

      it('allows admin and super_admin to view any inspection report', async () => {
        PropertyInspection.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockInspectionA)
        });

        const reqAdmin = mockReq({ id: adminId, role: 'admin' }, { id: inspectionAId });
        const resAdmin = mockRes();
        await getInspectionById(reqAdmin, resAdmin);
        expect(resAdmin.status).toHaveBeenCalledWith(200);

        const reqSuper = mockReq({ id: superAdminId, role: 'super_admin' }, { id: inspectionAId });
        const resSuper = mockRes();
        await getInspectionById(reqSuper, resSuper);
        expect(resSuper.status).toHaveBeenCalledWith(200);
      });
    });

    describe('scheduleInspection', () => {
      it('allows assigned property manager to schedule an inspection', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);
        PropertyInspection.findOne = jest.fn().mockReturnValue({
          sort: jest.fn().mockResolvedValue(null)
        });
        PropertyInspection.create = jest.fn().mockResolvedValue(mockInspectionA);

        const req = mockReq(
          { id: managerAId, role: 'manager', email: 'managera@example.com' },
          {},
          { leaseId: leaseAId, inspectionDate: '2026-12-01', notes: 'Check condition' }
        );
        const res = mockRes();

        await scheduleInspection(req, res);
        expect(res.status).toHaveBeenCalledWith(201);
      });

      it('strictly forbids rival manager from scheduling an inspection', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);

        const req = mockReq(
          { id: rivalManagerId, role: 'manager', email: 'rival@example.com' },
          {},
          { leaseId: leaseAId, inspectionDate: '2026-12-01' }
        );
        const res = mockRes();

        await expect(scheduleInspection(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/access denied/i) })
        );
      });

      it('strictly forbids tenant from scheduling an inspection', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);

        const req = mockReq(
          { id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' },
          {},
          { leaseId: leaseAId, inspectionDate: '2026-12-01' }
        );
        const res = mockRes();

        await expect(scheduleInspection(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/only managers and administrators/i) })
        );
      });

      it('strictly forbids technician from scheduling an inspection', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);

        const req = mockReq(
          { id: technicianId, role: 'technician', email: 'tech@example.com' },
          {},
          { leaseId: leaseAId, inspectionDate: '2026-12-01' }
        );
        const res = mockRes();

        await expect(scheduleInspection(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/only managers and administrators/i) })
        );
      });
    });

    describe('completeInspection', () => {
      it('allows assigned property manager to complete an inspection report', async () => {
        const editableInspection = {
          ...mockInspectionA,
          property: propertyAId,
          checklist: {},
          timeline: [],
          save: jest.fn().mockResolvedValue(true)
        };
        PropertyInspection.findById = jest.fn().mockResolvedValue(editableInspection);
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);

        const req = mockReq(
          { id: managerAId, role: 'manager', email: 'managera@example.com' },
          { id: inspectionAId },
          { checklist: { walls: true, paint: true }, actualRepairCost: 200, inspectionResult: 'minor_damage' }
        );
        const res = mockRes();

        await completeInspection(req, res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(editableInspection.inspectionStatus).toBe('completed');
        expect(editableInspection.inspectionResult).toBe('minor_damage');
      });

      it('strictly forbids rival manager from completing an inspection report', async () => {
        const editableInspection = {
          ...mockInspectionA,
          property: propertyAId,
          save: jest.fn()
        };
        PropertyInspection.findById = jest.fn().mockResolvedValue(editableInspection);

        const req = mockReq(
          { id: rivalManagerId, role: 'manager', email: 'rival@example.com' },
          { id: inspectionAId },
          { actualRepairCost: 5000 }
        );
        const res = mockRes();

        await expect(completeInspection(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/access denied/i) })
        );
        expect(editableInspection.save).not.toHaveBeenCalled();
      });

      it('strictly forbids tenant from completing an inspection report', async () => {
        const editableInspection = { ...mockInspectionA, property: propertyAId, save: jest.fn() };
        PropertyInspection.findById = jest.fn().mockResolvedValue(editableInspection);

        const req = mockReq(
          { id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' },
          { id: inspectionAId },
          { inspectionResult: 'passed' }
        );
        const res = mockRes();

        await expect(completeInspection(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403 })
        );
        expect(editableInspection.save).not.toHaveBeenCalled();
      });

      it('strictly forbids technician from completing an inspection report', async () => {
        const editableInspection = { ...mockInspectionA, property: propertyAId, save: jest.fn() };
        PropertyInspection.findById = jest.fn().mockResolvedValue(editableInspection);

        const req = mockReq(
          { id: technicianId, role: 'technician', email: 'tech@example.com' },
          { id: inspectionAId },
          { inspectionResult: 'passed' }
        );
        const res = mockRes();

        await expect(completeInspection(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403 })
        );
        expect(editableInspection.save).not.toHaveBeenCalled();
      });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 2. Exit Feedback & Periodic Feedback Authorization (VULN-4E-12)
  // ─────────────────────────────────────────────────────────────────────────────
  describe('Feedback Authorization (submitExitFeedback, getFeedbackByLeaseId, getLeaseFeedback, updateFeedbackStatus)', () => {
    const mockExitFeedbackA = {
      _id: new mongoose.Types.ObjectId().toString(),
      lease: leaseAId,
      property: propertyAId,
      tenant: tenantATenantId,
      ratings: { propertyCondition: 5, cleanliness: 5 },
      recommend: true,
      rentSatisfied: true,
      maintenanceSatisfied: true,
      comments: 'Great property',
      timeline: []
    };

    describe('getFeedbackByLeaseId', () => {
      it('allows authorized tenant to view their exit feedback', async () => {
        Lease.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockLeaseA)
        });
        ExitFeedback.findOne = jest.fn().mockResolvedValue(mockExitFeedbackA);

        const req = mockReq({ id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' }, { leaseId: leaseAId });
        const res = mockRes();

        await getFeedbackByLeaseId(req, res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: mockExitFeedbackA }));
      });

      it('strictly forbids unrelated tenant from viewing foreign exit feedback', async () => {
        Lease.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockLeaseA)
        });

        const req = mockReq({ id: tenantBUserId, role: 'tenant', email: 'tenantb@example.com' }, { leaseId: leaseAId });
        const res = mockRes();

        await expect(getFeedbackByLeaseId(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/access denied/i) })
        );
      });

      it('allows assigned property manager to view exit feedback for their property', async () => {
        Lease.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockLeaseA)
        });
        ExitFeedback.findOne = jest.fn().mockResolvedValue(mockExitFeedbackA);

        const req = mockReq({ id: managerAId, role: 'manager', email: 'managera@example.com' }, { leaseId: leaseAId });
        const res = mockRes();

        await getFeedbackByLeaseId(req, res);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('strictly forbids rival manager from viewing exit feedback for another property', async () => {
        Lease.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockLeaseA)
        });

        const req = mockReq({ id: rivalManagerId, role: 'manager', email: 'rival@example.com' }, { leaseId: leaseAId });
        const res = mockRes();

        await expect(getFeedbackByLeaseId(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/access denied/i) })
        );
      });

      it('strictly forbids technician from viewing exit feedback (fail-closed)', async () => {
        Lease.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockLeaseA)
        });

        const req = mockReq({ id: technicianId, role: 'technician', email: 'tech@example.com' }, { leaseId: leaseAId });
        const res = mockRes();

        await expect(getFeedbackByLeaseId(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/access denied/i) })
        );
      });
    });

    describe('submitExitFeedback', () => {
      it('allows authorized tenant to submit exit feedback', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);
        ExitFeedback.findOne = jest.fn().mockResolvedValue(null);
        ExitFeedback.create = jest.fn().mockResolvedValue(mockExitFeedbackA);

        const req = mockReq(
          { id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' },
          {},
          {
            leaseId: leaseAId,
            ratings: { propertyCondition: 5 },
            recommend: true,
            rentSatisfied: true,
            maintenanceSatisfied: true,
            property: propertyBId,
            tenant: tenantBTenantId
          }
        );
        const res = mockRes();

        await submitExitFeedback(req, res);
        expect(res.status).toHaveBeenCalledWith(201);

        expect(ExitFeedback.create).toHaveBeenCalledWith(
          expect.objectContaining({
            lease: leaseAId,
            property: propertyAId,
            tenant: tenantATenantId
          })
        );
      });

      it('rejects duplicate exit feedback submission for the same lease', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);
        ExitFeedback.findOne = jest.fn().mockResolvedValue(mockExitFeedbackA);

        const req = mockReq(
          { id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' },
          {},
          { leaseId: leaseAId, ratings: { propertyCondition: 5 } }
        );
        const res = mockRes();

        await expect(submitExitFeedback(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/already been submitted/i) })
        );
      });

      it('strictly forbids foreign tenant from submitting exit feedback for another lease', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);

        const req = mockReq(
          { id: tenantBUserId, role: 'tenant', email: 'tenantb@example.com' },
          {},
          { leaseId: leaseAId, ratings: { propertyCondition: 5 } }
        );
        const res = mockRes();

        await expect(submitExitFeedback(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/unauthorized/i) })
        );
      });

      it('handles concurrent duplicate key error (11000) gracefully and throws 400', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);
        ExitFeedback.findOne = jest.fn().mockResolvedValue(null);
        const dupError = new Error('E11000 duplicate key error collection: tms_test.exitfeedbacks index: lease_active_unique dup key: { lease: ObjectId(...) }');
        dupError.code = 11000;
        ExitFeedback.create = jest.fn().mockRejectedValue(dupError);

        const req = mockReq(
          { id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' },
          {},
          { leaseId: leaseAId, ratings: { propertyCondition: 5 } }
        );
        const res = mockRes();

        await expect(submitExitFeedback(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/already been submitted/i) })
        );
      });
    });

    describe('sendRenewalOffer', () => {
      const mockRenewalOffer = {
        _id: 'ren-offer-1',
        lease: leaseAId,
        property: propertyAId,
        tenant: tenantATenantId,
        manager: managerAId,
        proposedRent: 26000,
        status: 'offered'
      };

      it('allows owning property manager to send renewal offer', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);
        LeaseRenewal.findOne = jest.fn().mockResolvedValue(null);
        Lease.findOne = jest.fn().mockResolvedValue(null);
        LeaseRenewal.create = jest.fn().mockResolvedValue(mockRenewalOffer);

        const req = mockReq(
          { id: managerAId, role: 'manager', email: 'managera@example.com' },
          {},
          {
            leaseId: leaseAId,
            duration: '12 months',
            proposedRent: 26000,
            requestedStartDate: '2027-01-01',
            requestedEndDate: '2027-12-31',
            message: 'Renewal terms'
          }
        );
        const res = mockRes();

        await sendRenewalOffer(req, res);
        expect(res.status).toHaveBeenCalledWith(201);
        expect(LeaseRenewal.create).toHaveBeenCalledWith(
          expect.objectContaining({
            lease: leaseAId,
            property: propertyAId,
            tenant: tenantATenantId,
            manager: managerAId,
            proposedRent: 26000
          })
        );
      });

      it('strictly forbids rival manager from sending renewal offer for another property', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);

        const req = mockReq(
          { id: rivalManagerId, role: 'manager', email: 'rival@example.com' },
          {},
          { leaseId: leaseAId, duration: '12 months' }
        );
        const res = mockRes();

        await expect(sendRenewalOffer(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/access denied to send renewal offer/i) })
        );
      });

      it('strictly forbids tenant from sending renewal offer', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);

        const req = mockReq(
          { id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' },
          {},
          { leaseId: leaseAId, duration: '12 months' }
        );
        const res = mockRes();

        await expect(sendRenewalOffer(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/only managers and administrators/i) })
        );
      });

      it('strictly forbids technician from sending renewal offer', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);

        const req = mockReq(
          { id: technicianId, role: 'technician', email: 'tech@example.com' },
          {},
          { leaseId: leaseAId, duration: '12 months' }
        );
        const res = mockRes();

        await expect(sendRenewalOffer(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/only managers and administrators/i) })
        );
      });

      it('allows administrator to send renewal offer regardless of property manager assignment', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);
        LeaseRenewal.findOne = jest.fn().mockResolvedValue(null);
        Lease.findOne = jest.fn().mockResolvedValue(null);
        LeaseRenewal.create = jest.fn().mockResolvedValue(mockRenewalOffer);

        const req = mockReq(
          { id: adminId, role: 'admin', email: 'admin@example.com' },
          {},
          {
            leaseId: leaseAId,
            duration: '12 months',
            proposedRent: 26000,
            requestedStartDate: '2027-01-01',
            requestedEndDate: '2027-12-31'
          }
        );
        const res = mockRes();

        await sendRenewalOffer(req, res);
        expect(res.status).toHaveBeenCalledWith(201);
      });

      it('ignores client-supplied tenant and property in body and binds strictly to authoritative lease', async () => {
        Lease.findById = jest.fn().mockResolvedValue(mockLeaseA);
        LeaseRenewal.findOne = jest.fn().mockResolvedValue(null);
        Lease.findOne = jest.fn().mockResolvedValue(null);
        LeaseRenewal.create = jest.fn().mockResolvedValue(mockRenewalOffer);

        const req = mockReq(
          { id: managerAId, role: 'manager', email: 'managera@example.com' },
          {},
          {
            leaseId: leaseAId,
            duration: '12 months',
            tenant: tenantBTenantId, // Attacker passes foreign tenant
            property: propertyBId,   // Attacker passes foreign property
            proposedRent: 26000
          }
        );
        const res = mockRes();

        await sendRenewalOffer(req, res);
        expect(res.status).toHaveBeenCalledWith(201);
        expect(LeaseRenewal.create).toHaveBeenCalledWith(
          expect.objectContaining({
            lease: leaseAId,
            property: propertyAId,   // Must be leaseA property, NOT propertyB
            tenant: tenantATenantId  // Must be leaseA tenant, NOT tenantB
          })
        );
      });
    });

    describe('getLeaseFeedback (periodic feedback)', () => {
      it('allows authorized tenant to view periodic feedback history for their lease', async () => {
        Lease.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue({ ...mockLeaseA, property: mockPropertyA })
        });

        const req = mockReq({ id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' }, { leaseId: leaseAId });
        const res = mockRes();

        await getLeaseFeedback(req, res);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('strictly forbids unrelated tenant from viewing periodic feedback for foreign lease', async () => {
        Lease.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue({ ...mockLeaseA, property: mockPropertyA })
        });

        const req = mockReq({ id: tenantBUserId, role: 'tenant', email: 'tenantb@example.com' }, { leaseId: leaseAId });
        const res = mockRes();

        await expect(getLeaseFeedback(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/not authorized/i) })
        );
      });

      it('strictly forbids rival manager from viewing periodic feedback for foreign property', async () => {
        Lease.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue({ ...mockLeaseA, property: mockPropertyA })
        });

        const req = mockReq({ id: rivalManagerId, role: 'manager', email: 'rival@example.com' }, { leaseId: leaseAId });
        const res = mockRes();

        await expect(getLeaseFeedback(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/not authorized/i) })
        );
      });
    });

    describe('updateFeedbackStatus (moderation)', () => {
      const mockFeedbackRecord = {
        _id: 'fb-1',
        property: mockPropertyA,
        status: 'published',
        save: jest.fn().mockResolvedValue(true)
      };

      it('allows assigned property manager to moderate feedback status', async () => {
        Feedback.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockFeedbackRecord)
        });
        Property.findById = jest.fn().mockResolvedValue(mockPropertyA);

        const req = mockReq({ id: managerAId, role: 'manager', email: 'managera@example.com' }, { id: 'fb-1' }, { status: 'hidden' });
        const res = mockRes();

        await updateFeedbackStatus(req, res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(mockFeedbackRecord.status).toBe('hidden');
      });

      it('strictly forbids rival manager from moderating feedback status', async () => {
        Feedback.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockFeedbackRecord)
        });

        const req = mockReq({ id: rivalManagerId, role: 'manager', email: 'rival@example.com' }, { id: 'fb-1' }, { status: 'hidden' });
        const res = mockRes();

        await expect(updateFeedbackStatus(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/not authorized/i) })
        );
      });

      it('strictly forbids tenant from moderating feedback status', async () => {
        Feedback.findById = jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(mockFeedbackRecord)
        });

        const req = mockReq({ id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' }, { id: 'fb-1' }, { status: 'hidden' });
        const res = mockRes();

        await expect(updateFeedbackStatus(req, res)).rejects.toThrow(
          expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/not authorized/i) })
        );
      });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 3. Expiring Leases & Deposit Settlement Scoping (VULN-4E-12)
  // ─────────────────────────────────────────────────────────────────────────────
  describe('Expiring Leases & Deposit Settlement Scoping', () => {
    it('scopes getUpcomingExpiringLeases to tenant own leases when caller is tenant', async () => {
      Lease.find = jest.fn().mockReturnValue({
        populate: jest.fn().mockResolvedValue([{ _id: leaseAId, tenant: tenantATenantId }])
      });

      const req = mockReq({ id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' });
      const res = mockRes();

      await getUpcomingExpiringLeases(req, res);
      expect(Lease.find).toHaveBeenCalledWith(
        expect.objectContaining({ tenant: tenantATenantId, status: 'active' })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('returns empty array for technician calling getUpcomingExpiringLeases', async () => {
      const req = mockReq({ id: technicianId, role: 'technician', email: 'tech@example.com' });
      const res = mockRes();

      await getUpcomingExpiringLeases(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: [] }));
    });

    it('strictly forbids technician from viewing deposit settlement (getDepositByLeaseId)', async () => {
      DepositSettlement.findOne = jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue({
            _id: 'dep-1',
            lease: { _id: leaseAId, tenant: { _id: tenantATenantId }, property: { _id: propertyAId } }
          })
        })
      });

      const req = mockReq({ id: technicianId, role: 'technician', email: 'tech@example.com' }, { leaseId: leaseAId });
      const res = mockRes();

      await expect(getDepositByLeaseId(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/access denied/i) })
      );
    });

    it('fails closed (returns empty array) for tenant when tenant mapping is ambiguous (duplicate emails)', async () => {
      Tenant.find = jest.fn().mockResolvedValue([
        { _id: tenantATenantId, email: 'tenanta@example.com' },
        { _id: tenantBTenantId, email: 'tenanta@example.com' }
      ]);
      User.findById = jest.fn().mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: tenantAUserId, email: 'tenanta@example.com' })
      });

      const req = mockReq({ id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' });
      const res = mockRes();

      await getUpcomingExpiringLeases(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: [] }));
    });

    it('fails closed (returns empty array) for tenant when tenant record is missing', async () => {
      Tenant.find = jest.fn().mockResolvedValue([]);
      Tenant.findOne = jest.fn().mockResolvedValue(null);
      User.findById = jest.fn().mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: tenantAUserId, email: 'tenanta@example.com' })
      });

      const req = mockReq({ id: tenantAUserId, role: 'tenant', email: 'tenanta@example.com' });
      const res = mockRes();

      await getUpcomingExpiringLeases(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: [] }));
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 4. File Attachment Access Control (verifyFileAccessPermission)
  // ─────────────────────────────────────────────────────────────────────────────
  describe('File Attachment Access Control (verifyFileAccessPermission)', () => {
    const mockInspectionRecord = {
      _id: inspectionAId,
      lease: {
        _id: leaseAId,
        tenant: { _id: tenantATenantId }
      },
      property: mockPropertyA
    };

    it('permits authorized tenant to access inspection photos', async () => {
      PropertyInspection.findById = jest.fn().mockReturnValue({
        populate: jest.fn().mockResolvedValue(mockInspectionRecord)
      });

      const fileRecord = {
        category: 'inspections',
        relatedModel: 'PropertyInspection',
        relatedEntity: inspectionAId,
        url: '/api/files/access/inspection_photo_1.jpg'
      };

      const result = await verifyFileAccessPermission(
        { userId: tenantAUserId, role: 'tenant' },
        fileRecord
      );
      expect(result).toBe(true);
    });

    it('strictly rejects unrelated tenant from accessing inspection photos', async () => {
      PropertyInspection.findById = jest.fn().mockReturnValue({
        populate: jest.fn().mockResolvedValue(mockInspectionRecord)
      });

      const fileRecord = {
        category: 'inspections',
        relatedModel: 'PropertyInspection',
        relatedEntity: inspectionAId,
        url: '/api/files/access/inspection_photo_1.jpg'
      };

      const result = await verifyFileAccessPermission(
        { userId: tenantBUserId, role: 'tenant' },
        fileRecord
      );
      expect(result).toBe(false);
    });

    it('permits property manager to access inspection photos for their property', async () => {
      PropertyInspection.findById = jest.fn().mockReturnValue({
        populate: jest.fn().mockResolvedValue(mockInspectionRecord)
      });

      const fileRecord = {
        category: 'inspections',
        relatedModel: 'PropertyInspection',
        relatedEntity: inspectionAId,
        url: '/api/files/access/inspection_photo_1.jpg'
      };

      const result = await verifyFileAccessPermission(
        { userId: managerAId, role: 'manager' },
        fileRecord
      );
      expect(result).toBe(true);
    });

    it('strictly rejects rival manager from accessing inspection photos', async () => {
      PropertyInspection.findById = jest.fn().mockReturnValue({
        populate: jest.fn().mockResolvedValue(mockInspectionRecord)
      });

      const fileRecord = {
        category: 'inspections',
        relatedModel: 'PropertyInspection',
        relatedEntity: inspectionAId,
        url: '/api/files/access/inspection_photo_1.jpg'
      };

      const result = await verifyFileAccessPermission(
        { userId: rivalManagerId, role: 'manager' },
        fileRecord
      );
      expect(result).toBe(false);
    });

    it('strictly rejects technician from accessing inspection photos', async () => {
      PropertyInspection.findById = jest.fn().mockReturnValue({
        populate: jest.fn().mockResolvedValue(mockInspectionRecord)
      });

      const fileRecord = {
        category: 'inspections',
        relatedModel: 'PropertyInspection',
        relatedEntity: inspectionAId,
        url: '/api/files/access/inspection_photo_1.jpg'
      };

      const result = await verifyFileAccessPermission(
        { userId: technicianId, role: 'technician' },
        fileRecord
      );
      expect(result).toBe(false);
    });

    it('permits admin and super_admin to access inspection photos', async () => {
      const fileRecord = {
        category: 'inspections',
        relatedModel: 'PropertyInspection',
        relatedEntity: inspectionAId,
        url: '/api/files/access/inspection_photo_1.jpg'
      };

      const resultAdmin = await verifyFileAccessPermission(
        { userId: adminId, role: 'admin' },
        fileRecord
      );
      expect(resultAdmin).toBe(true);

      const resultSuper = await verifyFileAccessPermission(
        { userId: superAdminId, role: 'super_admin' },
        fileRecord
      );
      expect(resultSuper).toBe(true);
    });
  });
});
