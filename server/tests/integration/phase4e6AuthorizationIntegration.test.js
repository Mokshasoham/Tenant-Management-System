/**
 * server/tests/integration/phase4e6AuthorizationIntegration.test.js
 *
 * TMS Phase 4E.6 — Low-Severity Authorization Remediation Integration Suite
 *
 * Database-backed verification on dedicated local MongoDB Replica Set (rsTest / tms_test):
 * 1. Database & Safety Guard Verification:
 *    - Connects exclusively to dedicated 'tms_test' replica set via TEST_MONGODB_URI.
 *    - Confirms replica set topology ('rsTest') and write permissions (ALLOW_TEST_WRITES=true).
 * 2. Property Inspection BOLA Integration Verification (VULN-4E-12):
 *    - Tenant A reads own inspection (200), Tenant B fails closed with 403 Forbidden.
 *    - Manager A reads Property A inspection (200), Manager B fails closed with 403 Forbidden.
 *    - Rival Manager B attempting to complete Inspection A fails closed with 403 Forbidden (zero mutation in DB).
 *    - Tenant A and Technician attempting to complete Inspection A fail closed with 403 Forbidden (zero mutation).
 *    - Manager A successfully completes Inspection A: DB updates to 'completed' with actual repair costs.
 *    - Admin and Super-Admin retain full administrative inspection access (200).
 * 3. Exit Feedback BOLA Integration Verification (VULN-4E-12):
 *    - Tenant A submits exit feedback: derives property and tenant strictly from authoritative lease (persisted to DB).
 *    - Request-body ID tampering: Tenant A attempting to spoof property or tenant ID is ignored; lease values persist.
 *    - Tenant B attempting to submit exit feedback for Lease A fails closed with 403 Forbidden.
 *    - Duplicate exit feedback submission rejected with 400 Bad Request.
 *    - Tenant A reads own exit feedback (200), Tenant B fails closed with 403 Forbidden.
 *    - Manager A reads Property A exit feedback (200), Manager B fails closed with 403 Forbidden.
 *    - Technician fails closed with 403 Forbidden.
 * 4. Periodic Feedback BOLA Integration Verification (VULN-4E-12):
 *    - Tenant A reads own periodic feedback (200), Tenant B fails closed with 403 Forbidden.
 *    - Manager A reads periodic feedback (200), Manager B fails closed with 403 Forbidden.
 *    - Rival Manager B attempting to moderate feedback status fails closed with 403 Forbidden (zero mutation in DB).
 *    - Manager A successfully updates status to 'hidden' (200, DB mutated).
 * 5. File Attachment Access Control & Orphan Verification:
 *    - Inspection photo access: Tenant A (true), Tenant B (false), Manager A (true), Manager B (false), Technician (false), Admin (true).
 *    - Feedback photo access: Tenant A (true), Tenant B (false), Manager A (true), Manager B (false), Technician (false), Admin (true).
 */

import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';

jest.setTimeout(45000);

import mongoose from 'mongoose';
import User from '../../src/models/User.js';
import Property from '../../src/models/Property.js';
import Tenant from '../../src/models/Tenant.js';
import Lease from '../../src/models/Lease.js';
import PropertyInspection from '../../src/models/PropertyInspection.js';
import ExitFeedback from '../../src/models/ExitFeedback.js';
import Feedback from '../../src/models/Feedback.js';
import FileMetadata from '../../src/models/FileMetadata.js';
import LeaseRenewal from '../../src/models/LeaseRenewal.js';

import {
  getInspectionById,
  completeInspection,
  scheduleInspection,
  submitExitFeedback,
  getFeedbackByLeaseId,
  sendRenewalOffer,
  getUpcomingExpiringLeases
} from '../../src/controllers/leaseRenewalController.js';
import {
  getLeaseFeedback,
  updateFeedbackStatus
} from '../../src/controllers/feedbackController.js';
import { verifyFileAccessPermission } from '../../src/services/fileService.js';
import { NotificationService } from '../../src/services/NotificationService.js';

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

const runWithDb = (hasRealMongo && isReplicaSet) ? describe : describe.skip;

runWithDb('Phase 4E.6: Low-Severity Authorization Integration (Database-Backed)', () => {
  let timestamp;
  let managerAUser, managerBUser, tenantAUser, tenantBUser, technicianUser, adminUser, superAdminUser;
  let tenantADoc, tenantBDoc;
  let propertyA, propertyB;
  let leaseA, leaseB;
  let inspectionA, inspectionB;
  let exitFeedbackA;
  let periodicFeedbackA;
  let fileMetaInspection, fileMetaFeedback;

  const mockRes = () => {
    const res = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
  };

  const mockReq = (user, params = {}, body = {}, query = {}) => ({
    user: {
      userId: user._id.toString(),
      _id: user._id,
      id: user._id.toString(),
      role: user.role,
      isSuperAdmin: Boolean(user.role === 'super_admin' || user.isSuperAdmin),
      email: user.email
    },
    params,
    body,
    query,
    ip: '127.0.0.1',
    headers: {}
  });

  beforeAll(async () => {
    setupExternalServiceMocks();
    NotificationService.notify = jest.fn().mockResolvedValue(true);

    timestamp = Date.now();

    // 1. Seed Users
    managerAUser = await User.create({
      firstName: 'Manager',
      lastName: 'Alpha',
      email: `mgr_a_${timestamp}@test.local`,
      password: 'HashedPassword123!',
      role: 'manager'
    });

    managerBUser = await User.create({
      firstName: 'Manager',
      lastName: 'Beta',
      email: `mgr_b_${timestamp}@test.local`,
      password: 'HashedPassword123!',
      role: 'manager'
    });

    tenantAUser = await User.create({
      firstName: 'Tenant',
      lastName: 'Alpha',
      email: `tenant_a_${timestamp}@test.local`,
      password: 'HashedPassword123!',
      role: 'tenant'
    });

    tenantBUser = await User.create({
      firstName: 'Tenant',
      lastName: 'Beta',
      email: `tenant_b_${timestamp}@test.local`,
      password: 'HashedPassword123!',
      role: 'tenant'
    });

    technicianUser = await User.create({
      firstName: 'Tech',
      lastName: 'Techie',
      email: `tech_${timestamp}@test.local`,
      password: 'HashedPassword123!',
      role: 'technician'
    });

    adminUser = await User.create({
      firstName: 'Admin',
      lastName: 'User',
      email: `admin_${timestamp}@test.local`,
      password: 'HashedPassword123!',
      role: 'admin'
    });

    superAdminUser = await User.create({
      firstName: 'Super',
      lastName: 'Admin',
      email: `superadmin_${timestamp}@test.local`,
      password: 'HashedPassword123!',
      role: 'super_admin',
      isSuperAdmin: true
    });

    // 2. Seed Tenants
    tenantADoc = await Tenant.create({
      user: tenantAUser._id,
      firstName: 'Tenant',
      lastName: 'Alpha',
      email: tenantAUser.email,
      phone: `9876543210`,
      address: '100 Sunset Blvd, Apt 1',
      managedBy: managerAUser._id
    });

    tenantBDoc = await Tenant.create({
      user: tenantBUser._id,
      firstName: 'Tenant',
      lastName: 'Beta',
      email: tenantBUser.email,
      phone: `9876543211`,
      address: '200 Ocean Ave, Apt 2',
      managedBy: managerBUser._id
    });

    // 3. Seed Properties
    propertyA = await Property.create({
      name: `Property A ${timestamp}`,
      type: 'apartment',
      address: '100 Sunset Blvd',
      rentAmount: 25000,
      depositAmount: 50000,
      manager: managerAUser._id,
      owner: managerAUser._id,
      createdBy: managerAUser._id
    });

    propertyB = await Property.create({
      name: `Property B ${timestamp}`,
      type: 'apartment',
      address: '200 Ocean Ave',
      rentAmount: 30000,
      depositAmount: 60000,
      manager: managerBUser._id,
      owner: managerBUser._id,
      createdBy: managerBUser._id
    });

    // 4. Seed Leases
    leaseA = await Lease.create({
      property: propertyA._id,
      tenant: tenantADoc._id,
      leaseNumber: `LSE-A-${timestamp}`,
      startDate: new Date('2026-01-01'),
      endDate: new Date('2026-12-31'),
      rentAmount: 25000,
      depositAmount: 50000,
      status: 'active',
      moveOutStatus: 'requested',
      createdBy: managerAUser._id
    });

    leaseB = await Lease.create({
      property: propertyB._id,
      tenant: tenantBDoc._id,
      leaseNumber: `LSE-B-${timestamp}`,
      startDate: new Date('2026-01-01'),
      endDate: new Date('2026-12-31'),
      rentAmount: 30000,
      depositAmount: 60000,
      status: 'active',
      moveOutStatus: 'none',
      createdBy: managerBUser._id
    });

    // 5. Seed PropertyInspections
    inspectionA = await PropertyInspection.create({
      lease: leaseA._id,
      property: propertyA._id,
      manager: managerAUser._id,
      inspectionDate: new Date('2026-11-20'),
      inspectionStatus: 'scheduled',
      inspectionResult: 'none',
      notes: 'Initial move-out inspection',
      actualRepairCost: 0,
      estimatedRepairCost: 0,
      refundAmount: 0,
      createdBy: managerAUser._id,
      beforePhotos: [`/uploads/inspections/insp_before_${timestamp}.jpg`]
    });

    inspectionB = await PropertyInspection.create({
      lease: leaseB._id,
      property: propertyB._id,
      manager: managerBUser._id,
      inspectionDate: new Date('2026-11-25'),
      inspectionStatus: 'scheduled',
      inspectionResult: 'none',
      notes: 'Property B inspection',
      actualRepairCost: 0,
      createdBy: managerBUser._id
    });

    // 6. Seed Periodic Feedback
    periodicFeedbackA = await Feedback.create({
      tenant: tenantAUser._id,
      lease: leaseA._id,
      property: propertyA._id,
      periodIndex: 1,
      periodStart: new Date('2026-01-08'),
      periodEnd: new Date('2026-01-29'),
      overallRating: 5,
      categoryRatings: { propertyCondition: 5, cleanliness: 5 },
      status: 'published',
      submittedAt: new Date()
    });

    // 7. Seed FileMetadata for Inspection and Feedback
    fileMetaInspection = await FileMetadata.create({
      filename: `insp_photo_${timestamp}.jpg`,
      originalName: 'inspection.jpg',
      category: 'inspections',
      mimeType: 'image/jpeg',
      size: 1024,
      uploader: managerAUser._id,
      relatedModel: 'PropertyInspection',
      relatedEntity: inspectionA._id,
      sha256: `sha256_insp_${timestamp}`
    });

    fileMetaFeedback = await FileMetadata.create({
      filename: `fb_doc_${timestamp}.pdf`,
      originalName: 'feedback_report.pdf',
      category: 'feedback',
      mimeType: 'application/pdf',
      size: 2048,
      uploader: tenantAUser._id,
      relatedModel: 'Feedback',
      relatedEntity: periodicFeedbackA._id,
      sha256: `sha256_fb_${timestamp}`
    });
  });

  afterAll(async () => {
    restoreExternalServiceMocks();
    if (mongoose.connection?.readyState === 1) {
      await User.deleteMany({ email: new RegExp(`_${timestamp}@test\\.local$`) });
      await Tenant.deleteMany({ email: new RegExp(`_${timestamp}@test\\.local$`) });
      await Property.deleteMany({ _id: { $in: [propertyA?._id, propertyB?._id] } });
      await Lease.deleteMany({ _id: { $in: [leaseA?._id, leaseB?._id] } });
      await PropertyInspection.deleteMany({ _id: { $in: [inspectionA?._id, inspectionB?._id] } });
      await LeaseRenewal.deleteMany({ lease: { $in: [leaseA?._id, leaseB?._id] } });
      await ExitFeedback.deleteMany({ lease: { $in: [leaseA?._id, leaseB?._id] } });
      await Feedback.deleteMany({ _id: periodicFeedbackA?._id });
      await FileMetadata.deleteMany({ _id: { $in: [fileMetaInspection?._id, fileMetaFeedback?._id] } });
      await mongoose.disconnect();
    }
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 1. Property Inspection Authorization (VULN-4E-12)
  // ─────────────────────────────────────────────────────────────────────────────
  describe('1. Property Inspection Authorization & Non-Mutation', () => {
    it('Tenant A can view Inspection A (authorized tenant)', async () => {
      const req = mockReq(tenantAUser, { id: inspectionA._id.toString() });
      const res = mockRes();

      await getInspectionById(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ _id: inspectionA._id })
        })
      );
    });

    it('Tenant B strictly rejected with 403 Forbidden when viewing Inspection A', async () => {
      const req = mockReq(tenantBUser, { id: inspectionA._id.toString() });
      const res = mockRes();

      await expect(getInspectionById(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
    });

    it('Manager A can view Inspection A (property manager)', async () => {
      const req = mockReq(managerAUser, { id: inspectionA._id.toString() });
      const res = mockRes();

      await getInspectionById(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('Rival Manager B strictly rejected with 403 Forbidden when viewing Inspection A', async () => {
      const req = mockReq(managerBUser, { id: inspectionA._id.toString() });
      const res = mockRes();

      await expect(getInspectionById(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
    });

    it('Technician strictly rejected with 403 Forbidden when viewing Inspection A', async () => {
      const req = mockReq(technicianUser, { id: inspectionA._id.toString() });
      const res = mockRes();

      await expect(getInspectionById(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
    });

    it('Admin and Super-Admin can view Inspection A', async () => {
      const reqAdmin = mockReq(adminUser, { id: inspectionA._id.toString() });
      const resAdmin = mockRes();
      await getInspectionById(reqAdmin, resAdmin);
      expect(resAdmin.status).toHaveBeenCalledWith(200);

      const reqSuper = mockReq(superAdminUser, { id: inspectionA._id.toString() });
      const resSuper = mockRes();
      await getInspectionById(reqSuper, resSuper);
      expect(resSuper.status).toHaveBeenCalledWith(200);
    });

    it('Rival Manager B attempting completeInspection on Inspection A fails closed (zero DB mutation)', async () => {
      const req = mockReq(
        managerBUser,
        { id: inspectionA._id.toString() },
        { checklist: { walls: true }, actualRepairCost: 9999, inspectionResult: 'major_damage' }
      );
      const res = mockRes();

      await expect(completeInspection(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );

      // Verify ZERO database mutation
      const unchangedDoc = await PropertyInspection.findById(inspectionA._id);
      expect(unchangedDoc.inspectionStatus).toBe('scheduled');
      expect(unchangedDoc.actualRepairCost).toBe(0);
      expect(unchangedDoc.inspectionResult).toBe('none');
    });

    it('Tenant A attempting completeInspection on Inspection A fails closed (zero DB mutation)', async () => {
      const req = mockReq(
        tenantAUser,
        { id: inspectionA._id.toString() },
        { actualRepairCost: 100 }
      );
      const res = mockRes();

      await expect(completeInspection(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );

      const unchangedDoc = await PropertyInspection.findById(inspectionA._id);
      expect(unchangedDoc.inspectionStatus).toBe('scheduled');
      expect(unchangedDoc.actualRepairCost).toBe(0);
    });

    it('Technician attempting completeInspection on Inspection A fails closed (zero DB mutation)', async () => {
      const req = mockReq(
        technicianUser,
        { id: inspectionA._id.toString() },
        { actualRepairCost: 100 }
      );
      const res = mockRes();

      await expect(completeInspection(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );

      const unchangedDoc = await PropertyInspection.findById(inspectionA._id);
      expect(unchangedDoc.inspectionStatus).toBe('scheduled');
    });

    it('Authorized Manager A successfully completes Inspection A', async () => {
      const req = mockReq(
        managerAUser,
        { id: inspectionA._id.toString() },
        {
          checklist: { walls: true, paint: true, keysReturned: true },
          actualRepairCost: 250,
          inspectionResult: 'minor_damage',
          notes: 'Minor paint scratch near entryway'
        }
      );
      const res = mockRes();

      await completeInspection(req, res);
      expect(res.status).toHaveBeenCalledWith(200);

      // Verify database mutated appropriately
      const updatedDoc = await PropertyInspection.findById(inspectionA._id);
      expect(updatedDoc.inspectionStatus).toBe('completed');
      expect(updatedDoc.actualRepairCost).toBe(250);
      expect(updatedDoc.inspectionResult).toBe('minor_damage');
      expect(updatedDoc.checklist.keysReturned).toBe(true);

      // Verify associated lease moveOutStatus updated
      const updatedLease = await Lease.findById(leaseA._id);
      expect(updatedLease.moveOutStatus).toBe('inspection_completed');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 2. Exit Feedback BOLA Integration Verification (VULN-4E-12)
  // ─────────────────────────────────────────────────────────────────────────────
  describe('2. Exit Feedback Authorization & Tampering Protection', () => {
    it('Tenant B strictly rejected with 403 when submitting exit feedback for Lease A', async () => {
      const req = mockReq(
        tenantBUser,
        {},
        {
          leaseId: leaseA._id.toString(),
          ratings: { propertyCondition: 4, cleanliness: 4, managerSupport: 4, maintenanceService: 4, security: 4, amenities: 4, overallExperience: 4 },
          recommend: true,
          rentSatisfied: true,
          maintenanceSatisfied: true
        }
      );
      const res = mockRes();

      await expect(submitExitFeedback(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );

      // Verify no exit feedback created in database
      const count = await ExitFeedback.countDocuments({ lease: leaseA._id });
      expect(count).toBe(0);
    });

    it('Tenant A submits exit feedback with request body tampering (preserves authoritative DB values)', async () => {
      const req = mockReq(
        tenantAUser,
        {},
        {
          leaseId: leaseA._id.toString(),
          ratings: { propertyCondition: 5, cleanliness: 5, managerSupport: 5, maintenanceService: 5, security: 5, amenities: 5, overallExperience: 5 },
          recommend: true,
          rentSatisfied: true,
          maintenanceSatisfied: true,
          comments: 'Loved living here!',
          // Request-body tampering attempts:
          property: propertyB._id.toString(),
          tenant: tenantBDoc._id.toString(),
          createdBy: managerBUser._id.toString()
        }
      );
      const res = mockRes();

      await submitExitFeedback(req, res);
      expect(res.status).toHaveBeenCalledWith(201);

      // Query real MongoDB record to verify tampering was thwarted
      exitFeedbackA = await ExitFeedback.findOne({ lease: leaseA._id });
      expect(exitFeedbackA).toBeDefined();
      expect(exitFeedbackA.property.toString()).toBe(propertyA._id.toString()); // Derived from lease, not propertyB
      expect(exitFeedbackA.tenant.toString()).toBe(tenantADoc._id.toString()); // Derived from lease, not tenantB
      expect(exitFeedbackA.createdBy.toString()).toBe(tenantAUser._id.toString()); // Derived from auth user, not managerB
    });

    it('Duplicate exit feedback submission by Tenant A rejected with 400 Bad Request', async () => {
      const req = mockReq(
        tenantAUser,
        {},
        {
          leaseId: leaseA._id.toString(),
          ratings: { propertyCondition: 1, cleanliness: 1, managerSupport: 1, maintenanceService: 1, security: 1, amenities: 1, overallExperience: 1 },
          recommend: false,
          rentSatisfied: false,
          maintenanceSatisfied: false
        }
      );
      const res = mockRes();

      await expect(submitExitFeedback(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/already been submitted/i) })
      );

      // Count remains exactly 1 in MongoDB
      const count = await ExitFeedback.countDocuments({ lease: leaseA._id });
      expect(count).toBe(1);
    });

    it('Concurrent exit feedback submissions for Lease B create exactly 1 active record via database uniqueness', async () => {
      leaseB.moveOutStatus = 'requested';
      await leaseB.save();

      const ratingsData = {
        propertyCondition: 4,
        cleanliness: 4,
        managerSupport: 4,
        maintenanceService: 4,
        security: 4,
        amenities: 4,
        overallExperience: 4
      };

      const req1 = mockReq(tenantBUser, {}, { leaseId: leaseB._id.toString(), ratings: ratingsData, recommend: true, rentSatisfied: true, maintenanceSatisfied: true });
      const res1 = mockRes();
      const req2 = mockReq(tenantBUser, {}, { leaseId: leaseB._id.toString(), ratings: ratingsData, recommend: true, rentSatisfied: true, maintenanceSatisfied: true });
      const res2 = mockRes();

      const results = await Promise.allSettled([
        submitExitFeedback(req1, res1),
        submitExitFeedback(req2, res2)
      ]);

      const fulfilled = results.filter(r => r.status === 'fulfilled');
      const rejected = results.filter(r => r.status === 'rejected');

      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect(rejected[0].reason.statusCode).toBe(400);
      expect(rejected[0].reason.message).toMatch(/already been submitted/i);

      // Verify MongoDB contains strictly 1 active record for leaseB
      const count = await ExitFeedback.countDocuments({ lease: leaseB._id, isArchived: false });
      expect(count).toBe(1);
    });

    it('Archiving an existing feedback record permits a subsequent active exit feedback submission', async () => {
      // Archive the existing feedback for Lease B
      await ExitFeedback.updateOne({ lease: leaseB._id }, { $set: { isArchived: true, archivedAt: new Date() } });

      const reqResubmit = mockReq(tenantBUser, {}, {
        leaseId: leaseB._id.toString(),
        ratings: { propertyCondition: 5, cleanliness: 5, managerSupport: 5, maintenanceService: 5, security: 5, amenities: 5, overallExperience: 5 },
        recommend: true,
        rentSatisfied: true,
        maintenanceSatisfied: true,
        comments: 'Resubmitted after resolution'
      });
      const resResubmit = mockRes();

      await submitExitFeedback(reqResubmit, resResubmit);
      expect(resResubmit.status).toHaveBeenCalledWith(201);

      // Verify MongoDB now contains 1 archived and 1 active feedback
      const activeCount = await ExitFeedback.countDocuments({ lease: leaseB._id, isArchived: false });
      const archivedCount = await ExitFeedback.countDocuments({ lease: leaseB._id, isArchived: true });
      expect(activeCount).toBe(1);
      expect(archivedCount).toBe(1);
    });

    it('Tenant A can view exit feedback for Lease A', async () => {
      const req = mockReq(tenantAUser, { leaseId: leaseA._id.toString() });
      const res = mockRes();

      await getFeedbackByLeaseId(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ _id: exitFeedbackA._id })
        })
      );
    });

    it('Tenant B strictly rejected with 403 Forbidden when viewing exit feedback for Lease A', async () => {
      const req = mockReq(tenantBUser, { leaseId: leaseA._id.toString() });
      const res = mockRes();

      await expect(getFeedbackByLeaseId(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
    });

    it('Manager A can view exit feedback for Lease A (property manager)', async () => {
      const req = mockReq(managerAUser, { leaseId: leaseA._id.toString() });
      const res = mockRes();

      await getFeedbackByLeaseId(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('Rival Manager B strictly rejected with 403 Forbidden when viewing exit feedback for Lease A', async () => {
      const req = mockReq(managerBUser, { leaseId: leaseA._id.toString() });
      const res = mockRes();

      await expect(getFeedbackByLeaseId(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
    });

    it('Technician strictly rejected with 403 Forbidden when viewing exit feedback for Lease A', async () => {
      const req = mockReq(technicianUser, { leaseId: leaseA._id.toString() });
      const res = mockRes();

      await expect(getFeedbackByLeaseId(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
    });

    it('Admin and Super-Admin can view exit feedback for Lease A', async () => {
      const reqAdmin = mockReq(adminUser, { leaseId: leaseA._id.toString() });
      const resAdmin = mockRes();
      await getFeedbackByLeaseId(reqAdmin, resAdmin);
      expect(resAdmin.status).toHaveBeenCalledWith(200);

      const reqSuper = mockReq(superAdminUser, { leaseId: leaseA._id.toString() });
      const resSuper = mockRes();
      await getFeedbackByLeaseId(reqSuper, resSuper);
      expect(resSuper.status).toHaveBeenCalledWith(200);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 3. Periodic Feedback BOLA Integration Verification (VULN-4E-12)
  // ─────────────────────────────────────────────────────────────────────────────
  describe('3. Periodic Feedback Authorization & Moderation', () => {
    it('Tenant A can view periodic feedback for Lease A', async () => {
      const req = mockReq(tenantAUser, { leaseId: leaseA._id.toString() });
      const res = mockRes();

      await getLeaseFeedback(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('Tenant B strictly rejected with 403 Forbidden when viewing periodic feedback for Lease A', async () => {
      const req = mockReq(tenantBUser, { leaseId: leaseA._id.toString() });
      const res = mockRes();

      await expect(getLeaseFeedback(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
    });

    it('Manager A can view periodic feedback for Lease A', async () => {
      const req = mockReq(managerAUser, { leaseId: leaseA._id.toString() });
      const res = mockRes();

      await getLeaseFeedback(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('Rival Manager B strictly rejected with 403 Forbidden when viewing periodic feedback for Lease A', async () => {
      const req = mockReq(managerBUser, { leaseId: leaseA._id.toString() });
      const res = mockRes();

      await expect(getLeaseFeedback(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
    });

    it('Technician strictly rejected with 403 Forbidden when viewing periodic feedback for Lease A', async () => {
      const req = mockReq(technicianUser, { leaseId: leaseA._id.toString() });
      const res = mockRes();

      await expect(getLeaseFeedback(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
    });

    it('Rival Manager B attempting updateFeedbackStatus fails closed with 403 (zero mutation)', async () => {
      const req = mockReq(managerBUser, { id: periodicFeedbackA._id.toString() }, { status: 'hidden' });
      const res = mockRes();

      await expect(updateFeedbackStatus(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );

      // Verify status in DB remains published
      const unchangedDoc = await Feedback.findById(periodicFeedbackA._id);
      expect(unchangedDoc.status).toBe('published');
    });

    it('Tenant A attempting updateFeedbackStatus fails closed with 403 (zero mutation)', async () => {
      const req = mockReq(tenantAUser, { id: periodicFeedbackA._id.toString() }, { status: 'hidden' });
      const res = mockRes();

      await expect(updateFeedbackStatus(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );

      const unchangedDoc = await Feedback.findById(periodicFeedbackA._id);
      expect(unchangedDoc.status).toBe('published');
    });

    it('Technician attempting updateFeedbackStatus fails closed with 403 (zero mutation)', async () => {
      const req = mockReq(technicianUser, { id: periodicFeedbackA._id.toString() }, { status: 'hidden' });
      const res = mockRes();

      await expect(updateFeedbackStatus(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );

      const unchangedDoc = await Feedback.findById(periodicFeedbackA._id);
      expect(unchangedDoc.status).toBe('published');
    });

    it('Manager A successfully updates feedback status to hidden', async () => {
      const req = mockReq(managerAUser, { id: periodicFeedbackA._id.toString() }, { status: 'hidden' });
      const res = mockRes();

      await updateFeedbackStatus(req, res);
      expect(res.status).toHaveBeenCalledWith(200);

      // Verify database mutated
      const updatedDoc = await Feedback.findById(periodicFeedbackA._id);
      expect(updatedDoc.status).toBe('hidden');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 4. File Attachment Access Control (verifyFileAccessPermission)
  // ─────────────────────────────────────────────────────────────────────────────
  describe('4. File Attachment Access Control (verifyFileAccessPermission)', () => {
    describe('Inspection File Attachment', () => {
      it('permits authorized Tenant A to access Inspection A file', async () => {
        const canAccess = await verifyFileAccessPermission(tenantAUser, fileMetaInspection);
        expect(canAccess).toBe(true);
      });

      it('strictly denies unauthorized Tenant B access to Inspection A file', async () => {
        const canAccess = await verifyFileAccessPermission(tenantBUser, fileMetaInspection);
        expect(canAccess).toBe(false);
      });

      it('permits assigned Manager A to access Inspection A file', async () => {
        const canAccess = await verifyFileAccessPermission(managerAUser, fileMetaInspection);
        expect(canAccess).toBe(true);
      });

      it('strictly denies rival Manager B access to Inspection A file', async () => {
        const canAccess = await verifyFileAccessPermission(managerBUser, fileMetaInspection);
        expect(canAccess).toBe(false);
      });

      it('strictly denies Technician access to Inspection A file', async () => {
        const canAccess = await verifyFileAccessPermission(technicianUser, fileMetaInspection);
        expect(canAccess).toBe(false);
      });

      it('permits Admin and Super-Admin access to Inspection A file', async () => {
        const adminAccess = await verifyFileAccessPermission(adminUser, fileMetaInspection);
        expect(adminAccess).toBe(true);

        const superAccess = await verifyFileAccessPermission(superAdminUser, fileMetaInspection);
        expect(superAccess).toBe(true);
      });
    });

    describe('Feedback File Attachment', () => {
      it('permits authorized Tenant A to access Feedback A file', async () => {
        const canAccess = await verifyFileAccessPermission(tenantAUser, fileMetaFeedback);
        expect(canAccess).toBe(true);
      });

      it('strictly denies unauthorized Tenant B access to Feedback A file', async () => {
        const canAccess = await verifyFileAccessPermission(tenantBUser, fileMetaFeedback);
        expect(canAccess).toBe(false);
      });

      it('permits assigned Manager A to access Feedback A file', async () => {
        const canAccess = await verifyFileAccessPermission(managerAUser, fileMetaFeedback);
        expect(canAccess).toBe(true);
      });

      it('strictly denies rival Manager B access to Feedback A file', async () => {
        const canAccess = await verifyFileAccessPermission(managerBUser, fileMetaFeedback);
        expect(canAccess).toBe(false);
      });

      it('strictly denies Technician access to Feedback A file', async () => {
        const canAccess = await verifyFileAccessPermission(technicianUser, fileMetaFeedback);
        expect(canAccess).toBe(false);
      });

      it('permits Admin and Super-Admin access to Feedback A file', async () => {
        const adminAccess = await verifyFileAccessPermission(adminUser, fileMetaFeedback);
        expect(adminAccess).toBe(true);

        const superAccess = await verifyFileAccessPermission(superAdminUser, fileMetaFeedback);
        expect(superAccess).toBe(true);
      });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 5. Renewal Offer Authorization & Tampering Protection (sendRenewalOffer)
  // ─────────────────────────────────────────────────────────────────────────────
  describe('5. Renewal Offer Authorization & Tampering Protection (sendRenewalOffer)', () => {
    let renewalLease;

    beforeAll(async () => {
      renewalLease = await Lease.create({
        property: propertyA._id,
        tenant: tenantADoc._id,
        leaseNumber: `LSE-REN-${timestamp}`,
        startDate: new Date('2026-01-01'),
        endDate: new Date('2026-12-31'),
        rentAmount: 28000,
        depositAmount: 56000,
        status: 'active',
        createdBy: managerAUser._id
      });
    });

    afterAll(async () => {
      if (renewalLease?._id) {
        await Lease.deleteOne({ _id: renewalLease._id });
        await LeaseRenewal.deleteMany({ lease: renewalLease._id });
      }
    });

    it('Rival Manager B strictly rejected with 403 when sending renewal offer for Lease A', async () => {
      const req = mockReq(
        managerBUser,
        {},
        {
          leaseId: renewalLease._id.toString(),
          duration: '12 months',
          proposedRent: 30000,
          requestedStartDate: '2027-01-01',
          requestedEndDate: '2027-12-31'
        }
      );
      const res = mockRes();

      await expect(sendRenewalOffer(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403, message: expect.stringMatching(/access denied to send renewal offer/i) })
      );

      const count = await LeaseRenewal.countDocuments({ lease: renewalLease._id });
      expect(count).toBe(0);
    });

    it('Tenant A strictly rejected with 403 when attempting to send renewal offer', async () => {
      const req = mockReq(
        tenantAUser,
        {},
        {
          leaseId: renewalLease._id.toString(),
          duration: '12 months',
          proposedRent: 20000
        }
      );
      const res = mockRes();

      await expect(sendRenewalOffer(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
      const count = await LeaseRenewal.countDocuments({ lease: renewalLease._id });
      expect(count).toBe(0);
    });

    it('Technician strictly rejected with 403 when attempting to send renewal offer', async () => {
      const req = mockReq(
        technicianUser,
        {},
        {
          leaseId: renewalLease._id.toString(),
          duration: '12 months'
        }
      );
      const res = mockRes();

      await expect(sendRenewalOffer(req, res)).rejects.toThrow(
        expect.objectContaining({ statusCode: 403 })
      );
      const count = await LeaseRenewal.countDocuments({ lease: renewalLease._id });
      expect(count).toBe(0);
    });

    it('Owning Manager A successfully sends renewal offer with request body tampering thwarted', async () => {
      const req = mockReq(
        managerAUser,
        {},
        {
          leaseId: renewalLease._id.toString(),
          duration: '12 months',
          proposedRent: 29500,
          requestedStartDate: '2027-01-01',
          requestedEndDate: '2027-12-31',
          message: 'Renewal terms offered',
          property: propertyB._id.toString(),
          tenant: tenantBDoc._id.toString()
        }
      );
      const res = mockRes();

      await sendRenewalOffer(req, res);
      expect(res.status).toHaveBeenCalledWith(201);

      const offer = await LeaseRenewal.findOne({ lease: renewalLease._id });
      expect(offer).toBeDefined();
      expect(offer.property.toString()).toBe(propertyA._id.toString());
      expect(offer.tenant.toString()).toBe(tenantADoc._id.toString());
      expect(offer.manager.toString()).toBe(managerAUser._id.toString());
      expect(offer.proposedRent).toBe(29500);
      expect(offer.status).toBe('offered');
    });

    it('Admin can send renewal offer regardless of property manager assignment', async () => {
      const adminLease = await Lease.create({
        property: propertyB._id,
        tenant: tenantBDoc._id,
        leaseNumber: `LSE-ADM-${timestamp}`,
        startDate: new Date('2026-01-01'),
        endDate: new Date('2026-12-31'),
        rentAmount: 32000,
        depositAmount: 64000,
        status: 'active',
        createdBy: managerBUser._id
      });

      const req = mockReq(
        adminUser,
        {},
        {
          leaseId: adminLease._id.toString(),
          duration: '6 months',
          proposedRent: 33000,
          requestedStartDate: '2027-01-01',
          requestedEndDate: '2027-06-30'
        }
      );
      const res = mockRes();

      await sendRenewalOffer(req, res);
      expect(res.status).toHaveBeenCalledWith(201);

      const offer = await LeaseRenewal.findOne({ lease: adminLease._id });
      expect(offer).toBeDefined();
      expect(offer.proposedRent).toBe(33000);

      await Lease.deleteOne({ _id: adminLease._id });
      await LeaseRenewal.deleteMany({ lease: adminLease._id });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 6. Expiring Leases Scoping & Tenant Identity Mapping (getUpcomingExpiringLeases)
  // ─────────────────────────────────────────────────────────────────────────────
  describe('6. Expiring Leases Scoping & Tenant Identity Mapping (getUpcomingExpiringLeases)', () => {
    let expiringLeaseA;
    let duplicateTenantDoc;

    beforeAll(async () => {
      const now = new Date();
      const inFifteenDays = new Date(now.getTime() + 15 * 24 * 60 * 60 * 1000);

      expiringLeaseA = await Lease.create({
        property: propertyA._id,
        tenant: tenantADoc._id,
        leaseNumber: `LSE-EXP-${timestamp}`,
        startDate: new Date(now.getTime() - 300 * 24 * 60 * 60 * 1000),
        endDate: inFifteenDays,
        rentAmount: 25000,
        depositAmount: 50000,
        status: 'active',
        createdBy: managerAUser._id
      });
    });

    afterAll(async () => {
      if (expiringLeaseA?._id) {
        await Lease.deleteOne({ _id: expiringLeaseA._id });
      }
      if (duplicateTenantDoc?._id) {
        await Tenant.deleteOne({ _id: duplicateTenantDoc._id });
      }
    });

    it('scopes upcoming expiring leases to tenant own leases for Tenant A', async () => {
      const req = mockReq(tenantAUser);
      const res = mockRes();

      await getUpcomingExpiringLeases(req, res);
      expect(res.status).toHaveBeenCalledWith(200);

      const data = res.json.mock.calls[0][0].data;
      expect(Array.isArray(data)).toBe(true);
      const ids = data.map(l => l._id.toString());
      expect(ids).toContain(expiringLeaseA._id.toString());
      expect(ids).not.toContain(leaseB._id.toString());
    });

    it('scopes upcoming expiring leases for Manager A to managed properties only', async () => {
      const req = mockReq(managerAUser);
      const res = mockRes();

      await getUpcomingExpiringLeases(req, res);
      expect(res.status).toHaveBeenCalledWith(200);

      const data = res.json.mock.calls[0][0].data;
      const ids = data.map(l => l._id.toString());
      expect(ids).toContain(expiringLeaseA._id.toString());
      data.forEach(l => {
        expect(l.property._id.toString()).toBe(propertyA._id.toString());
      });
    });

    it('strictly returns empty array for technician calling getUpcomingExpiringLeases', async () => {
      const req = mockReq(technicianUser);
      const res = mockRes();

      await getUpcomingExpiringLeases(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: [] }));
    });

    it('fails closed and returns empty array when tenant identity mapping is ambiguous (duplicate emails)', async () => {
      duplicateTenantDoc = await Tenant.create({
        user: new mongoose.Types.ObjectId(),
        firstName: 'Tenant',
        lastName: 'Duplicate',
        email: tenantAUser.email,
        phone: '9998887776',
        address: '999 Collision Road',
        managedBy: managerBUser._id
      });

      const req = mockReq(tenantAUser);
      const res = mockRes();

      await getUpcomingExpiringLeases(req, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: [] }));
    });
  });
});
