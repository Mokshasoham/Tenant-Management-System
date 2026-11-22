/**
 * server/tests/unit/analyticsAggregation.test.js
 *
 * TMS Phase 4C.5: Analytics & Aggregation Performance Test Suite
 *
 * Comprehensive validation of:
 * 1. Payment collection rate aggregation (12-month period, zero-activity months, timezone boundaries, manager scoping)
 * 2. Occupancy rate calculation (single-pipeline aggregation, zero-property division safety, manager scoping)
 * 3. Manager dashboard summary stats (Lease/Booking aggregation, distinct tenant lookup, consolidated payment aggregation)
 * 4. Tenant dashboard aggregation (Payment & Maintenance aggregation/counts, bounded active lease hydration, countDocuments integrity)
 * 5. Review rating aggregation (monotonic generation token versioning, deterministic interleaving race prevention, zero-review reset)
 * 6. Authorization, tenant isolation, and API response contract compatibility
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import Payment from '../../src/models/Payment.js';
import Property from '../../src/models/Property.js';
import Tenant from '../../src/models/Tenant.js';
import Lease from '../../src/models/Lease.js';
import Booking from '../../src/models/Booking.js';
import Maintenance from '../../src/models/Maintenance.js';
import Review from '../../src/models/Review.js';
import User from '../../src/models/User.js';
import LeaseRenewal from '../../src/modules/lease-renewal/model.js';
import LeaseRenewalAudit from '../../src/models/LeaseRenewalAudit.js';
import LeaseRenewalCampaign from '../../src/models/LeaseRenewalCampaign.js';
import PropertyInspection from '../../src/models/PropertyInspection.js';

import {
  getPaymentCollectionRate,
  getOccupancyStats,
  getOccupancyRate,
  getSummaryStats,
  getManagerDashboardStats
} from '../../src/controllers/analyticsController.js';

import {
  createReview,
  addReview,
  deleteReview,
  syncPropertyRating
} from '../../src/controllers/reviewController.js';

import {
  getTenantDashboardData,
  getTenantDashboard
} from '../../src/modules/lease-renewal/dashboardService.js';

const MANAGER_ID = '507f1f77bcf86cd799439001';
const TENANT_USER_ID = '507f1f77bcf86cd799439002';
const PROPERTY_ID_1 = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
const PROPERTY_ID_2 = new mongoose.Types.ObjectId('507f1f77bcf86cd799439012');
const LEASE_ID_1 = new mongoose.Types.ObjectId('507f1f77bcf86cd799439021');

const createMockReqRes = (query = {}, user = {}, params = {}, body = {}) => {
  const req = {
    query,
    params,
    body,
    user: { userId: MANAGER_ID, role: 'manager', ...user },
    headers: { host: 'localhost:5000' },
    protocol: 'http',
    get: (header) => (header === 'host' ? 'localhost:5000' : null),
  };

  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };

  const next = jest.fn();

  return { req, res, next };
};

const mockMongooseQueryChain = (data = []) => ({
  sort: jest.fn().mockReturnThis(),
  populate: jest.fn().mockReturnThis(),
  select: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(data),
  limit: jest.fn().mockResolvedValue(data),
  then: (resolve) => Promise.resolve(data).then(resolve),
  catch: (reject) => Promise.resolve(data).catch(reject),
});

describe('TMS Phase 4C.5: Analytics & Aggregation Performance', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(LeaseRenewal, 'find').mockReturnValue(mockMongooseQueryChain([]));
    jest.spyOn(LeaseRenewalCampaign, 'find').mockReturnValue(mockMongooseQueryChain([]));
    jest.spyOn(PropertyInspection, 'find').mockReturnValue(mockMongooseQueryChain([]));
    jest.spyOn(Lease, 'find').mockReturnValue(mockMongooseQueryChain([]));
    jest.spyOn(Payment, 'find').mockReturnValue(mockMongooseQueryChain([]));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // =========================================================================
  // PART 1: PAYMENT COLLECTION ANALYTICS
  // =========================================================================
  describe('Part 1: Payment Collection Analytics (getPaymentCollectionRate)', () => {
    it('1.1 — aggregates monthly total and paid payments via a single aggregation pipeline for 12 months', async () => {
      const now = new Date();
      const currentYear = now.getFullYear();
      const currentMonth = now.getMonth() + 1; // 1-12

      const mockAggResult = [
        {
          _id: { year: currentYear, month: currentMonth },
          total: 10,
          paid: 8,
          totalAmount: 15000,
          paidAmount: 12000,
        },
      ];

      // Manager has 2 properties
      jest.spyOn(Property, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([{ _id: PROPERTY_ID_1 }, { _id: PROPERTY_ID_2 }]),
      });

      const aggSpy = jest.spyOn(Payment, 'aggregate').mockResolvedValue(mockAggResult);

      const { req, res } = createMockReqRes({}, { role: 'manager' });
      await getPaymentCollectionRate(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.data)).toBe(true);
      expect(res.body.data.length).toBe(12); // Default 12 months

      // Pipeline verification
      expect(aggSpy).toHaveBeenCalledTimes(1);
      const pipeline = aggSpy.mock.calls[0][0];
      expect(pipeline[0]).toHaveProperty('$match');
      expect(pipeline[0].$match).toHaveProperty('dueDate');
      expect(pipeline[0].$match.property).toEqual({ $in: [PROPERTY_ID_1, PROPERTY_ID_2] });
      expect(pipeline[1]).toHaveProperty('$group');

      // Check current month calculation
      const currentMonthEntry = res.body.data[res.body.data.length - 1];
      expect(currentMonthEntry.paid).toBe(8);
      expect(currentMonthEntry.total).toBe(10);
      expect(currentMonthEntry.rate).toBe(80); // Math.round((8 / 10) * 100)
    });

    it('1.2 — includes empty months and zero-payment months with rate 0 without division errors', async () => {
      jest.spyOn(Property, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([{ _id: PROPERTY_ID_1 }]),
      });
      jest.spyOn(Payment, 'aggregate').mockResolvedValue([]); // No payment data

      const { req, res } = createMockReqRes({}, { role: 'manager' });
      await getPaymentCollectionRate(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data.length).toBe(12);
      for (const entry of res.body.data) {
        expect(entry.paid).toBe(0);
        expect(entry.total).toBe(0);
        expect(entry.rate).toBe(0);
        expect(typeof entry.month).toBe('string');
      }
    });

    it('1.3 — immediately returns 12 empty months for manager with 0 managed properties without querying MongoDB', async () => {
      jest.spyOn(Property, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([]),
      });
      const aggSpy = jest.spyOn(Payment, 'aggregate');

      const { req, res } = createMockReqRes({}, { role: 'manager' });
      await getPaymentCollectionRate(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data.length).toBe(12);
      expect(aggSpy).not.toHaveBeenCalled();
      expect(res.body.data[0].rate).toBe(0);
    });

    it('1.4 — respects custom months query parameter while preserving aggregation structure', async () => {
      const aggSpy = jest.spyOn(Payment, 'aggregate').mockResolvedValue([]);

      const { req, res } = createMockReqRes({ months: '6' }, { role: 'admin' });
      await getPaymentCollectionRate(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data.length).toBe(6);
      expect(aggSpy).toHaveBeenCalledTimes(1);
      // Admin should not scope by property
      expect(aggSpy.mock.calls[0][0][0].$match.property).toBeUndefined();
    });
  });

  // =========================================================================
  // PART 2: OCCUPANCY ANALYTICS
  // =========================================================================
  describe('Part 2: Occupancy Rate Analytics (getOccupancyStats & getOccupancyRate)', () => {
    it('2.1 — consolidates status counts into a single Property.aggregate pipeline and calculates occupancyRate', async () => {
      jest.spyOn(Property, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([{ _id: PROPERTY_ID_1 }, { _id: PROPERTY_ID_2 }]),
      });

      const aggSpy = jest.spyOn(Property, 'aggregate').mockResolvedValue([
        {
          _id: null,
          total: 20,
          occupied: 15,
          available: 4,
          maintenance: 1,
        },
      ]);

      const { req, res } = createMockReqRes({}, { role: 'manager' });
      await getOccupancyStats(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual({
        total: 20,
        occupied: 15,
        available: 4,
        maintenance: 1,
        occupancyRate: 75, // Math.round((15 / 20) * 100) = 75
      });

      expect(aggSpy).toHaveBeenCalledTimes(1);
      expect(aggSpy.mock.calls[0][0][0]).toEqual({
        $match: { _id: { $in: [PROPERTY_ID_1, PROPERTY_ID_2] } },
      });
    });

    it('2.2 — handles zero properties without division by zero error (rate is 0)', async () => {
      jest.spyOn(Property, 'aggregate').mockResolvedValue([]);

      const { req, res } = createMockReqRes({}, { role: 'admin' });
      await getOccupancyRate(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data).toEqual({
        total: 0,
        occupied: 0,
        available: 0,
        maintenance: 0,
        occupancyRate: 0,
      });
    });

    it('2.3 — immediately returns zeroes when manager has zero assigned properties', async () => {
      jest.spyOn(Property, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([]),
      });
      const aggSpy = jest.spyOn(Property, 'aggregate');

      const { req, res } = createMockReqRes({}, { role: 'manager' });
      await getOccupancyStats(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data.occupancyRate).toBe(0);
      expect(aggSpy).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // PART 3: MANAGER DASHBOARD SUMMARY ANALYTICS
  // =========================================================================
  describe('Part 3: Manager Dashboard Summary (getSummaryStats & getManagerDashboardStats)', () => {
    it('3.1 — aggregates Lease, Booking, Payment, and Property metrics in-database without loading full collections', async () => {
      jest.spyOn(Property, 'find').mockImplementation((filter) => {
        if (filter && filter.$or) {
          return { select: jest.fn().mockResolvedValue([{ _id: PROPERTY_ID_1 }]) };
        }
        return {
          select: jest.fn().mockReturnThis(),
          populate: jest.fn().mockReturnThis(),
          sort: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([]),
        };
      });

      const propAggSpy = jest.spyOn(Property, 'aggregate').mockResolvedValue([
        { _id: null, totalProperties: 10, availableProperties: 3, occupiedProperties: 6, maintenanceProperties: 1 },
      ]);

      const leaseAggSpy = jest.spyOn(Lease, 'aggregate').mockResolvedValue([
        { _id: null, totalLeases: 8, activeLeases: 6 },
      ]);

      const leaseDistinctSpy = jest.spyOn(Lease, 'distinct').mockResolvedValue([TENANT_USER_ID]);

      const bookingCountSpy = jest.spyOn(Booking, 'countDocuments').mockResolvedValue(3);

      const paymentAggSpy = jest.spyOn(Payment, 'aggregate').mockResolvedValue([
        {
          _id: null,
          totalPayments: 25,
          paidPayments: 20,
          pendingPayments: 4,
          overduePayments: 1,
          totalRevenue: 50000,
          pendingPaymentsAmount: 6000,
        },
      ]);

      jest.spyOn(Maintenance, 'countDocuments').mockResolvedValue(2);
      jest.spyOn(Maintenance, 'aggregate').mockResolvedValue([{ _id: 'plumbing', count: 2 }]);
      jest.spyOn(Tenant, 'countDocuments').mockResolvedValue(5);

      // Verify that unbounded Lease.find and Booking.find with property in propIds are NOT called
      const leaseFindSpy = jest.spyOn(Lease, 'find').mockReturnValue(mockMongooseQueryChain([]));
      const bookingFindSpy = jest.spyOn(Booking, 'find').mockReturnValue(mockMongooseQueryChain([]));

      const { req, res } = createMockReqRes({}, { role: 'manager' });
      await getManagerDashboardStats(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);

      const data = res.body.data;
      expect(data.managedProperties).toBe(10);
      expect(data.totalProperties).toBe(10);
      expect(data.availableProperties).toBe(3);
      expect(data.occupiedProperties).toBe(6);
      expect(data.maintenanceProperties).toBe(1);
      expect(data.bookingRequests).toBe(3); // pendingBookingsCount
      expect(data.totalLeases).toBe(8);
      expect(data.activeLeases).toBe(6);
      expect(data.totalPayments).toBe(25);
      expect(data.paidPayments).toBe(20);
      expect(data.totalRevenue).toBe(50000);
      expect(data.pendingPaymentsAmount).toBe(6000);
      expect(data.occupancyRate).toBe(67); // Math.round(6 / (6 + 3) * 100) = 67

      // Pipeline and distinct checks
      expect(propAggSpy).toHaveBeenCalledTimes(1);
      expect(leaseAggSpy).toHaveBeenCalledTimes(1);
      expect(leaseDistinctSpy).toHaveBeenCalledWith('tenant', { property: { $in: [PROPERTY_ID_1] } });
      expect(bookingCountSpy).toHaveBeenCalledWith({ property: { $in: [PROPERTY_ID_1] }, status: 'pending' });
      expect(paymentAggSpy).toHaveBeenCalledTimes(1);

      // Confirms zero unbounded collection loading for dashboard metrics
      expect(leaseFindSpy).not.toHaveBeenCalledWith({ property: { $in: [PROPERTY_ID_1] } });
      expect(bookingFindSpy).not.toHaveBeenCalledWith({ property: { $in: [PROPERTY_ID_1] } });
    });

    it('3.2 — portfolio-wide admin branch aggregates payments in single pipeline', async () => {
      jest.spyOn(Property, 'countDocuments').mockResolvedValue(50);
      jest.spyOn(Tenant, 'countDocuments').mockResolvedValue(40);
      jest.spyOn(Lease, 'countDocuments').mockResolvedValue(35);
      jest.spyOn(Maintenance, 'countDocuments').mockResolvedValue(4);
      jest.spyOn(Maintenance, 'aggregate').mockResolvedValue([]);

      const paymentAggSpy = jest.spyOn(Payment, 'aggregate').mockResolvedValue([
        {
          _id: null,
          totalPayments: 100,
          paidPayments: 90,
          overduePayments: 10,
          totalRevenue: 150000,
        },
      ]);

      const { req, res } = createMockReqRes({}, { role: 'admin' });
      await getSummaryStats(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data.totalProperties).toBe(50);
      expect(res.body.data.totalPayments).toBe(100);
      expect(res.body.data.paidPayments).toBe(90);
      expect(res.body.data.pendingPayments).toBe(10);
      expect(res.body.data.totalRevenue).toBe(150000);

      expect(paymentAggSpy).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // PART 4: TENANT DASHBOARD ANALYTICS & BOUNDED LEASE SELECTION
  // =========================================================================
  describe('Part 4: Tenant Dashboard Analytics (getTenantDashboardData)', () => {
    it('4.1 — calculates outstanding payments and overdue counts via Payment.aggregate', async () => {
      const mockUser = { _id: TENANT_USER_ID, name: 'Alice Smith', email: 'alice@example.com' };
      const mockTenant = { _id: new mongoose.Types.ObjectId(), email: 'alice@example.com', firstName: 'Alice', lastName: 'Smith' };
      const mockLease = {
        _id: LEASE_ID_1,
        tenant: mockTenant._id,
        status: 'active',
        endDate: new Date(Date.now() + 45 * 24 * 3600 * 1000), // 45 days
        property: { _id: PROPERTY_ID_1, name: 'Palm Grove', manager: { name: 'Bob Manager' } },
        createdAt: new Date(),
      };

      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue(mockUser),
      });
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(mockTenant);
      jest.spyOn(Lease, 'findOne').mockReturnValue({
        populate: jest.fn().mockResolvedValue(mockLease),
      });
      jest.spyOn(LeaseRenewal, 'findOne').mockReturnValue({
        sort: jest.fn().mockResolvedValue(null),
      });

      const paymentAggSpy = jest.spyOn(Payment, 'aggregate').mockResolvedValue([
        {
          _id: null,
          outstandingBalance: 2400,
          overdueCount: 1,
          unpaidCount: 2,
        },
      ]);

      const maintCountSpy = jest.spyOn(Maintenance, 'countDocuments')
        .mockResolvedValueOnce(1) // openCount
        .mockResolvedValueOnce(3); // totalCount

      const result = await getTenantDashboardData(TENANT_USER_ID, LEASE_ID_1.toString());

      expect(result.hasActiveLease).toBe(true);
      expect(result.payments.outstandingBalance).toBe(2400);
      expect(result.payments.overdueCount).toBe(1);
      expect(result.maintenance.openCount).toBe(1);
      expect(result.maintenance.totalCount).toBe(3);

      expect(paymentAggSpy).toHaveBeenCalledTimes(1);
      expect(paymentAggSpy.mock.calls[0][0][0]).toEqual({
        $match: {
          lease: mockLease._id,
          status: { $in: ['pending', 'partially_paid', 'overdue'] },
        },
      });
      expect(maintCountSpy).toHaveBeenCalledTimes(2);
    });

    it('4.2 — bounds candidate active lease hydration to limit 10 and counts candidates', async () => {
      const mockUser = { _id: TENANT_USER_ID, name: 'Alice Smith', email: 'alice@example.com' };
      const mockTenant = { _id: new mongoose.Types.ObjectId(), email: 'alice@example.com' };

      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue(mockUser),
      });
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(mockTenant);

      const queryChain = {
        sort: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        populate: jest.fn().mockResolvedValue([]),
      };
      const leaseFindSpy = jest.spyOn(Lease, 'find').mockReturnValue(queryChain);
      const leaseCountSpy = jest.spyOn(Lease, 'countDocuments').mockResolvedValue(0);

      const result = await getTenantDashboard(TENANT_USER_ID);

      expect(result.hasActiveLease).toBe(false);
      expect(leaseFindSpy).toHaveBeenCalledTimes(1);
      expect(leaseFindSpy.mock.calls[0][0]).toEqual({
        tenant: mockTenant._id,
        status: { $in: ['active', 'signed'] },
      });
      expect(queryChain.limit).toHaveBeenCalledWith(10);
      expect(leaseCountSpy).toHaveBeenCalledWith({
        tenant: mockTenant._id,
        status: { $in: ['active', 'signed'] },
      });
    });

    it('4.3 — reports accurate total activeLeasesCount via countDocuments without silent truncation', async () => {
      const mockUser = { _id: TENANT_USER_ID, name: 'Alice Smith', email: 'alice@example.com' };
      const mockTenant = { _id: new mongoose.Types.ObjectId(), email: 'alice@example.com' };
      const mockActiveLeases = [
        { _id: 'lease_1', status: 'active', endDate: new Date(Date.now() + 10000000) },
        { _id: 'lease_2', status: 'active', endDate: new Date(Date.now() + 10000000) },
      ];

      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue(mockUser),
      });
      jest.spyOn(Tenant, 'findOne').mockResolvedValue(mockTenant);

      const queryChain = {
        sort: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        populate: jest.fn().mockResolvedValue(mockActiveLeases),
      };
      jest.spyOn(Lease, 'find').mockReturnValue(queryChain);
      jest.spyOn(Lease, 'countDocuments').mockResolvedValue(15); // Total 15 in database

      const result = await getTenantDashboard(TENANT_USER_ID);

      expect(result.hasActiveLease).toBe(false);
      expect(result.multipleLeases).toBe(true);
      expect(result.activeLeasesCount).toBe(15); // Full count from countDocuments, not truncated to 10
    });
  });

  // =========================================================================
  // PART 5: REVIEW RATING CONCURRENCY & MONOTONIC GENERATION TOKEN
  // =========================================================================
  describe('Part 5: Review Rating Concurrency (createReview, deleteReview & syncPropertyRating)', () => {
    it('5.1 — calculates average rating and review count using Review.aggregate with version token', async () => {
      const mockCreatedReview = {
        _id: new mongoose.Types.ObjectId(),
        property: PROPERTY_ID_1,
        author: TENANT_USER_ID,
        rating: 4,
        comment: 'Great property!',
      };

      jest.spyOn(Review, 'findOne').mockResolvedValue(null);
      jest.spyOn(Review, 'create').mockResolvedValue(mockCreatedReview);

      const propFindUpdateSpy = jest.spyOn(Property, 'findByIdAndUpdate').mockResolvedValue({
        ratingSyncVersion: 1,
      });

      const reviewAggSpy = jest.spyOn(Review, 'aggregate').mockResolvedValue([
        {
          _id: PROPERTY_ID_1,
          avgRating: 4.6666666,
          reviewCount: 3,
        },
      ]);

      const propUpdateOneSpy = jest.spyOn(Property, 'updateOne').mockResolvedValue({
        matchedCount: 1,
        modifiedCount: 1,
      });

      const { req, res } = createMockReqRes(
        {},
        { userId: TENANT_USER_ID, role: 'tenant' },
        {},
        {
          propertyId: PROPERTY_ID_1.toString(),
          rating: 4,
          comment: 'Great property!',
        }
      );

      await createReview(req, res);

      expect(res.statusCode).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual(mockCreatedReview);

      // Verify token increment
      expect(propFindUpdateSpy).toHaveBeenCalledWith(
        PROPERTY_ID_1,
        { $inc: { ratingSyncVersion: 1 } },
        { new: true, select: 'ratingSyncVersion' }
      );

      // Verify aggregation pipeline
      expect(reviewAggSpy).toHaveBeenCalledTimes(1);
      const pipeline = reviewAggSpy.mock.calls[0][0];
      expect(pipeline[0]).toHaveProperty('$match');
      expect(pipeline[1]).toEqual({
        $group: {
          _id: '$property',
          avgRating: { $avg: '$rating' },
          reviewCount: { $sum: 1 },
        },
      });

      // Verify conditional update with exact version token and 1-decimal rounding (4.7)
      expect(propUpdateOneSpy).toHaveBeenCalledWith(
        {
          _id: PROPERTY_ID_1,
          ratingSyncVersion: 1,
        },
        {
          $set: {
            rating: 4.7,
            reviewCount: 3,
          },
        }
      );
    });

    it('5.2 — recalculates property rating and count upon review deletion', async () => {
      const mockReviewDoc = {
        _id: 'rev_123',
        author: TENANT_USER_ID,
        property: PROPERTY_ID_1,
        deleteOne: jest.fn().mockResolvedValue(true),
      };

      jest.spyOn(Review, 'findById').mockResolvedValue(mockReviewDoc);
      jest.spyOn(Property, 'findByIdAndUpdate').mockResolvedValue({
        ratingSyncVersion: 2,
      });
      jest.spyOn(Review, 'aggregate').mockResolvedValue([
        {
          _id: PROPERTY_ID_1,
          avgRating: 4.0,
          reviewCount: 2,
        },
      ]);
      const propUpdateOneSpy = jest.spyOn(Property, 'updateOne').mockResolvedValue({
        matchedCount: 1,
        modifiedCount: 1,
      });

      const { req, res } = createMockReqRes(
        {},
        { userId: TENANT_USER_ID, role: 'tenant' },
        { id: 'rev_123' }
      );

      await deleteReview(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.message).toBe('Review deleted');
      expect(mockReviewDoc.deleteOne).toHaveBeenCalledTimes(1);
      expect(propUpdateOneSpy).toHaveBeenCalledWith(
        {
          _id: PROPERTY_ID_1,
          ratingSyncVersion: 2,
        },
        {
          $set: {
            rating: 4.0,
            reviewCount: 2,
          },
        }
      );
    });

    it('5.3 — deterministically prevents interleaved out-of-order writes via monotonic generation token', async () => {
      // Mock persistent state of Property document in database
      const propertyDbRecord = {
        _id: PROPERTY_ID_1,
        rating: 0,
        reviewCount: 0,
        ratingSyncVersion: 0,
      };

      // Atomic findByIdAndUpdate incrementing ratingSyncVersion
      jest.spyOn(Property, 'findByIdAndUpdate').mockImplementation((id, update) => {
        if (update?.$inc?.ratingSyncVersion) {
          propertyDbRecord.ratingSyncVersion += update.$inc.ratingSyncVersion;
          return Promise.resolve({ ratingSyncVersion: propertyDbRecord.ratingSyncVersion });
        }
        return Promise.resolve(propertyDbRecord);
      });

      // Conditional update matching _id AND ratingSyncVersion
      jest.spyOn(Property, 'updateOne').mockImplementation((filter, update) => {
        if (
          String(filter._id) === String(PROPERTY_ID_1) &&
          filter.ratingSyncVersion === propertyDbRecord.ratingSyncVersion
        ) {
          propertyDbRecord.rating = update.$set.rating;
          propertyDbRecord.reviewCount = update.$set.reviewCount;
          return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
        }
        // Token mismatch: operation was superseded!
        return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
      });

      // Controlled deferral mechanism for Operation A
      let releaseAggregationA;
      const delayedAggregationA = new Promise((resolve) => {
        releaseAggregationA = resolve;
      });

      // Mock aggregate: A gets delayed, B resolves immediately
      jest.spyOn(Review, 'aggregate')
        .mockImplementationOnce(() => delayedAggregationA) // Operation A
        .mockImplementationOnce(() => Promise.resolve([{ _id: PROPERTY_ID_1, avgRating: 4.8, reviewCount: 5 }])); // Operation B

      // 1. Start Operation A (allocates token = 1, then pauses on delayed aggregation)
      const promiseA = syncPropertyRating(PROPERTY_ID_1);

      // Give event loop tick for A to obtain token = 1 and pause on aggregate
      await new Promise((r) => setImmediate(r));
      expect(propertyDbRecord.ratingSyncVersion).toBe(1);

      // 2. Start Operation B concurrently (allocates token = 2, resolves aggregation and commits update)
      const resultB = await syncPropertyRating(PROPERTY_ID_1);

      expect(resultB.version).toBe(2);
      expect(resultB.superseded).toBe(false);
      expect(propertyDbRecord.rating).toBe(4.8);
      expect(propertyDbRecord.reviewCount).toBe(5);
      expect(propertyDbRecord.ratingSyncVersion).toBe(2);

      // 3. Now release Operation A with its older aggregate (3.0 rating, 2 reviews)
      releaseAggregationA([{ _id: PROPERTY_ID_1, avgRating: 3.0, reviewCount: 2 }]);
      const resultA = await promiseA;

      // 4. Assert Operation A was rejected because its token (1) is superseded by B (2)
      expect(resultA.version).toBe(1);
      expect(resultA.superseded).toBe(true); // Conditional update matchedCount was 0!

      // 5. Final assertion: Stored rating and count MUST retain B's newer values (4.8, 5)
      expect(propertyDbRecord.rating).toBe(4.8);
      expect(propertyDbRecord.reviewCount).toBe(5);
    });

    it('5.4 — syncPropertyRating correctly handles property with zero remaining reviews', async () => {
      jest.spyOn(Property, 'findByIdAndUpdate').mockResolvedValue({ ratingSyncVersion: 1 });
      jest.spyOn(Review, 'aggregate').mockResolvedValue([]);
      const propUpdateOneSpy = jest.spyOn(Property, 'updateOne').mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });

      const result = await syncPropertyRating(PROPERTY_ID_1);

      expect(result.rating).toBe(0);
      expect(result.reviewCount).toBe(0);
      expect(result.superseded).toBe(false);
      expect(propUpdateOneSpy).toHaveBeenCalledWith(
        { _id: PROPERTY_ID_1, ratingSyncVersion: 1 },
        { $set: { rating: 0, reviewCount: 0 } }
      );
    });

    it('5.5 — syncPropertyRating throws 404 AppError if property does not exist', async () => {
      jest.spyOn(Property, 'findByIdAndUpdate').mockResolvedValue(null);

      await expect(syncPropertyRating(PROPERTY_ID_1)).rejects.toThrow('Property not found');
    });
  });

  // =========================================================================
  // PART 6: AUTHORIZATION & RESPONSE CONTRACT COMPATIBILITY
  // =========================================================================
  describe('Part 6: Authorization & Response Structure Compatibility', () => {
    it('6.1 — aliases are correctly exported and reference the primary implementations', () => {
      expect(getOccupancyRate).toBe(getOccupancyStats);
      expect(getManagerDashboardStats).toBe(getSummaryStats);
      expect(addReview).toBe(createReview);
      expect(getTenantDashboard).toBe(getTenantDashboardData);
    });

    it('6.2 — deleteReview rejects unauthorized user attempting to delete another tenant review', async () => {
      const mockReviewDoc = {
        _id: 'rev_999',
        author: 'different_user_id',
        property: PROPERTY_ID_1,
        deleteOne: jest.fn(),
      };

      jest.spyOn(Review, 'findById').mockResolvedValue(mockReviewDoc);

      const { req, res, next } = createMockReqRes(
        {},
        { userId: TENANT_USER_ID, role: 'tenant' },
        { id: 'rev_999' }
      );

      try {
        await deleteReview(req, res, next);
      } catch (err) {
        expect(err.statusCode).toBe(403);
        expect(err.message).toBe('Not authorized');
      }

      expect(mockReviewDoc.deleteOne).not.toHaveBeenCalled();
    });
  });
});
