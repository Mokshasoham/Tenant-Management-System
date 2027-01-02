/**
 * server/tests/unit/paginationSecurity.test.js
 *
 * TMS Phase 4C.2: Query Sanitization and Pagination Bounds Test Suite
 *
 * Verifies:
 * 1. Pagination helper unit tests:
 *    - Default page and limit
 *    - Valid page and limit
 *    - Maximum limit clamping to 100
 *    - Negative page handling
 *    - Negative limit handling
 *    - Malformed numeric values
 *    - Decimal values
 *    - Zero values
 *    - Array inputs
 *    - Extremely large values and skip overflow protection
 *    - Endpoint-specific defaults
 * 2. Controller pagination enforcement:
 *    - Property list enforces maximum limit
 *    - Tenant list enforces maximum limit
 *    - Lease list enforces maximum limit
 *    - Payment list enforces maximum limit
 *    - Maintenance list enforces maximum limit
 *    - Notification list enforces maximum limit
 *    - Bill list enforces maximum limit
 *    - User list enforces maximum limit
 *    - Booking histories are bounded
 *    - Lease history and move-out queue are bounded
 *    - Review lists are bounded
 * 3. Query safety and compatibility:
 *    - Invalid property sort fields fall back safely
 *    - Valid property sort fields retain expected behavior
 *    - Invalid sort order is normalized safely
 *    - Regex metacharacters are escaped in search endpoints
 *    - Existing response structures remain compatible
 *    - Existing authorization filters are preserved
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  normalizePagination,
  escapeRegex,
  normalizeSort
} from '../../src/utils/paginationHelper.js';

import Property from '../../src/models/Property.js';
import Tenant from '../../src/models/Tenant.js';
import Lease from '../../src/models/Lease.js';
import Payment from '../../src/models/Payment.js';
import Booking from '../../src/models/Booking.js';
import Notification from '../../src/models/Notification.js';
import Bill from '../../src/models/Bill.js';
import User from '../../src/models/User.js';
import Review from '../../src/models/Review.js';
import PropertyInspection from '../../src/models/PropertyInspection.js';
import DepositSettlement from '../../src/models/DepositSettlement.js';
import maintenanceRepository from '../../src/repositories/maintenanceRepository.js';

import { getAllProperties } from '../../src/controllers/propertyController.js';
import { getAllTenants } from '../../src/controllers/tenantController.js';
import { getAllLeases, getMoveOutRequests, getMyLease } from '../../src/controllers/leaseController.js';
import { getAllPayments } from '../../src/controllers/paymentController.js';
import { getAllRequests } from '../../src/controllers/maintenanceController.js';
import { getMyNotifications } from '../../src/controllers/notificationController.js';
import { getAllBills } from '../../src/controllers/billController.js';
import { getAllUsers, getUsers } from '../../src/controllers/userController.js';
import { getMyBookings, getManagerBookings } from '../../src/controllers/bookingController.js';
import { getReviewsForProperty } from '../../src/controllers/reviewController.js';

const VALID_OBJECT_ID = '507f1f77bcf86cd799439011';

// Helper to create mock Express req and res
const createMockReqRes = (query = {}, user = {}, params = {}, body = {}) => {
  const req = {
    query,
    user: { userId: VALID_OBJECT_ID, role: 'admin', ...user },
    params,
    body,
    headers: {},
    protocol: 'http',
    get: () => 'localhost:5000'
  };

  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json: jest.fn().mockImplementation(function (data) {
      this.body = data;
      return this;
    })
  };

  return { req, res };
};

describe('TMS Phase 4C.2: Query Sanitization and Pagination Bounds Suite', () => {

  // =========================================================================
  // SECTION A: Pagination Helper Unit Tests
  // =========================================================================
  describe('Pagination Helper Unit Tests (normalizePagination, escapeRegex, normalizeSort)', () => {

    it('1. returns default page and limit when query is empty', () => {
      const result = normalizePagination({});
      expect(result.page).toBe(1);
      expect(result.limit).toBe(10);
      expect(result.skip).toBe(0);
    });

    it('2. preserves valid positive page and limit', () => {
      const result = normalizePagination({ page: '3', limit: '25' });
      expect(result.page).toBe(3);
      expect(result.limit).toBe(25);
      expect(result.skip).toBe(50); // (3 - 1) * 25
    });

    it('3. clamps limits exceeding maxLimit to 100', () => {
      const result = normalizePagination({ page: '1', limit: '500000' });
      expect(result.limit).toBe(100);
      expect(result.skip).toBe(0);
    });

    it('4. safely normalizes negative page numbers to defaultPage (1)', () => {
      const result = normalizePagination({ page: '-5', limit: '20' });
      expect(result.page).toBe(1);
      expect(result.skip).toBe(0);
    });

    it('5. safely normalizes negative limit values to defaultLimit', () => {
      const result = normalizePagination({ page: '2', limit: '-50' }, { defaultLimit: 15 });
      expect(result.limit).toBe(15);
      expect(result.skip).toBe(15);
    });

    it('6. safely handles malformed numeric strings (NaN, alpha) by falling back to defaults', () => {
      const result = normalizePagination({ page: 'invalid_page', limit: 'fifty' });
      expect(result.page).toBe(1);
      expect(result.limit).toBe(10);
      expect(result.skip).toBe(0);
    });

    it('7. safely truncates decimal numbers to integers', () => {
      const result = normalizePagination({ page: '2.85', limit: '15.99' });
      expect(result.page).toBe(2);
      expect(result.limit).toBe(15);
      expect(result.skip).toBe(15);
    });

    it('8. safely handles zero values for page and limit', () => {
      const result = normalizePagination({ page: '0', limit: '0' }, { defaultLimit: 20 });
      expect(result.page).toBe(1);
      expect(result.limit).toBe(20);
      expect(result.skip).toBe(0);
    });

    it('9. safely extracts scalar value from array query inputs', () => {
      const result = normalizePagination({ page: ['3', '4'], limit: ['25', '50'] });
      expect(result.page).toBe(3);
      expect(result.limit).toBe(25);
      expect(result.skip).toBe(50);
    });

    it('10. protects against integer overflow for huge page numbers and never returns negative skip', () => {
      const result = normalizePagination({ page: '999999999999', limit: '100' });
      expect(result.page).toBe(1);
      expect(result.skip).toBe(0);
      expect(Number.isSafeInteger(result.skip)).toBe(true);

      const negSkip = normalizePagination({ page: '1', skip: '-500' });
      expect(negSkip.skip).toBe(0);
    });

    it('10b. handles oversized page values (1000000, 1000000000, Number.MAX_SAFE_INTEGER, large string) by safely falling back to page 1 and skip 0', () => {
      const values = [1000000, 1000000000, Number.MAX_SAFE_INTEGER, '99999999999999999999999999999999'];
      for (const v of values) {
        const res = normalizePagination({ page: v, limit: '10' });
        expect(res.page).toBe(1);
        expect(res.skip).toBe(0);
      }
    });

    it('10c. never allows oversized skip or Number.MAX_SAFE_INTEGER to produce unsafe MongoDB skip values', () => {
      const hugeSkip = normalizePagination({ skip: Number.MAX_SAFE_INTEGER });
      expect(hugeSkip.skip).toBeLessThanOrEqual(100000);
      expect(hugeSkip.skip).not.toBe(Number.MAX_SAFE_INTEGER);

      const strSkip = normalizePagination({ skip: '99999999999999999999999999999999' });
      expect(strSkip.skip).toBeLessThanOrEqual(100000);
      expect(strSkip.skip).not.toBe(Number.MAX_SAFE_INTEGER);
    });

    it('10d. ensures returned page and skip values remain strictly consistent', () => {
      // Normal valid page
      const valid = normalizePagination({ page: '5', limit: '20' });
      expect(valid.skip).toBe((valid.page - 1) * valid.limit);

      // Oversized offset triggers safe reset maintaining consistency
      const oversizedOffset = normalizePagination({ page: '5000', limit: '100' });
      expect(oversizedOffset.page).toBe(1);
      expect(oversizedOffset.skip).toBe(0);
      expect(oversizedOffset.skip).toBe((oversizedOffset.page - 1) * oversizedOffset.limit);
    });

    it('11. respects custom endpoint-specific defaults and max limits', () => {
      const result = normalizePagination({}, { defaultPage: 2, defaultLimit: 20, maxLimit: 50 });
      expect(result.page).toBe(2);
      expect(result.limit).toBe(20);
      expect(result.skip).toBe(20);

      const clampedResult = normalizePagination({ limit: '75' }, { defaultLimit: 20, maxLimit: 50 });
      expect(clampedResult.limit).toBe(50);
    });
  });

  // =========================================================================
  // SECTION B: Controller Pagination Enforcement & Boundary Clamping
  // =========================================================================
  describe('Controller Pagination Enforcement & Max Limit Clamping', () => {
    let mockChain;

    beforeEach(() => {
      mockChain = {
        sort: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        populate: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        lean: jest.fn().mockReturnThis(),
        then: jest.fn((resolve) => resolve([])),
      };
    });

    it('12. Property list (getAllProperties) clamps limit to 100', async () => {
      const spyFind = jest.spyOn(Property, 'find').mockReturnValue(mockChain);
      const spyCount = jest.spyOn(Property, 'countDocuments').mockResolvedValue(42);

      const { req, res } = createMockReqRes({ limit: '99999', page: '2' });
      await getAllProperties(req, res);

      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(mockChain.skip).toHaveBeenCalledWith(100);
      expect(res.body.pagination.limit).toBe(100);
      expect(res.body.pagination.page).toBe(2);

      spyFind.mockRestore();
      spyCount.mockRestore();
    });

    it('13. Tenant list (getAllTenants) clamps limit to 100', async () => {
      const spyFind = jest.spyOn(Tenant, 'find').mockReturnValue(mockChain);
      const spyCount = jest.spyOn(Tenant, 'countDocuments').mockResolvedValue(15);

      const { req, res } = createMockReqRes({ limit: '500' });
      await getAllTenants(req, res);

      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(res.body.pagination.limit).toBe(100);

      spyFind.mockRestore();
      spyCount.mockRestore();
    });

    it('14. Lease list (getAllLeases) clamps limit to 100', async () => {
      const spyFind = jest.spyOn(Lease, 'find').mockReturnValue(mockChain);
      const spyCount = jest.spyOn(Lease, 'countDocuments').mockResolvedValue(10);
      const spyPayment = jest.spyOn(Payment, 'find').mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });

      const { req, res } = createMockReqRes({ limit: '1000' });
      await getAllLeases(req, res);

      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(res.body.pagination.limit).toBe(100);

      spyFind.mockRestore();
      spyCount.mockRestore();
      spyPayment.mockRestore();
    });

    it('15. Payment list (getAllPayments) clamps limit to 100', async () => {
      const spyFind = jest.spyOn(Payment, 'find').mockReturnValue(mockChain);
      const spyCount = jest.spyOn(Payment, 'countDocuments').mockResolvedValue(30);

      const { req, res } = createMockReqRes({ limit: '800' });
      await getAllPayments(req, res);

      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(res.body.pagination.limit).toBe(100);

      spyFind.mockRestore();
      spyCount.mockRestore();
    });

    it('16. Maintenance request list (getAllRequests) clamps limit to 100', async () => {
      const spyRepoFind = jest.spyOn(maintenanceRepository, 'findWithFilters').mockResolvedValue([]);
      const spyRepoCount = jest.spyOn(maintenanceRepository, 'countWithFilters').mockResolvedValue(5);

      const { req, res } = createMockReqRes({ limit: '2000' });
      await getAllRequests(req, res);

      expect(spyRepoFind).toHaveBeenCalledWith(expect.any(Object), 0, 100);
      expect(res.body.pagination.limit).toBe(100);

      spyRepoFind.mockRestore();
      spyRepoCount.mockRestore();
    });

    it('17. Notification list (getMyNotifications) clamps limit to 100', async () => {
      const spyFind = jest.spyOn(Notification, 'find').mockReturnValue(mockChain);
      const spyCount = jest.spyOn(Notification, 'countDocuments').mockResolvedValue(8);

      const { req, res } = createMockReqRes({ limit: '500' });
      await getMyNotifications(req, res);

      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(res.body.pagination.limit).toBe(100);

      spyFind.mockRestore();
      spyCount.mockRestore();
    });

    it('18. Bill list (getAllBills) clamps limit to 100', async () => {
      const spyFind = jest.spyOn(Bill, 'find').mockReturnValue(mockChain);
      const spyCount = jest.spyOn(Bill, 'countDocuments').mockResolvedValue(22);

      const { req, res } = createMockReqRes({ limit: '750' });
      await getAllBills(req, res);

      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(res.body.pagination.limit).toBe(100);

      spyFind.mockRestore();
      spyCount.mockRestore();
    });

    it('19. User list (getAllUsers and getUsers) clamps limit to 100', async () => {
      const spyFind = jest.spyOn(User, 'find').mockReturnValue(mockChain);
      const spyCount = jest.spyOn(User, 'countDocuments').mockResolvedValue(12);

      const { req: req1, res: res1 } = createMockReqRes({ limit: '9999' });
      await getAllUsers(req1, res1);
      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(res1.body.pagination.limit).toBe(100);

      const { req: req2, res: res2 } = createMockReqRes({ limit: '9999' });
      await getUsers(req2, res2);
      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(res2.body.pagination.limit).toBe(100);

      spyFind.mockRestore();
      spyCount.mockRestore();
    });

    it('20. Booking histories (getMyBookings & getManagerBookings) are bounded to 100 max', async () => {
      const spyBookingFind = jest.spyOn(Booking, 'find').mockReturnValue(mockChain);
      const spyBookingCount = jest.spyOn(Booking, 'countDocuments').mockResolvedValue(50);
      const spyPropFind = jest.spyOn(Property, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([])
      });

      // getMyBookings
      const { req: req1, res: res1 } = createMockReqRes({ limit: '500' });
      await getMyBookings(req1, res1);
      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(res1.body.pagination.limit).toBe(100);

      // getManagerBookings
      const { req: req2, res: res2 } = createMockReqRes({ limit: '500' }, { role: 'manager' });
      await getManagerBookings(req2, res2);
      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(res2.body.pagination.limit).toBe(100);
      expect(res2.body).toHaveProperty('counts');
      expect(res2.body.counts.pending).toBe(50);

      // getMyBookings with propertyId filter
      const { req: reqProp, res: resProp } = createMockReqRes({ propertyId: VALID_OBJECT_ID });
      await getMyBookings(reqProp, resProp);
      expect(spyBookingFind).toHaveBeenCalledWith(expect.objectContaining({ property: VALID_OBJECT_ID }));

      // getManagerBookings with status filter
      const { req: reqStatus, res: resStatus } = createMockReqRes({ status: 'pending' }, { role: 'manager' });
      await getManagerBookings(reqStatus, resStatus);
      expect(spyBookingFind).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending' }));

      spyBookingFind.mockRestore();
      spyBookingCount.mockRestore();
      spyPropFind.mockRestore();
    });

    it('21. Move-out queue (getMoveOutRequests) is bounded to 100 max', async () => {
      const spyFind = jest.spyOn(Lease, 'find').mockReturnValue(mockChain);
      const spyCount = jest.spyOn(Lease, 'countDocuments').mockResolvedValue(10);
      const spyPayment = jest.spyOn(Payment, 'find').mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });
      const spyInsp = jest.spyOn(PropertyInspection, 'find').mockReturnValue({
        sort: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([])
      });
      const spySettlement = jest.spyOn(DepositSettlement, 'find').mockReturnValue({
        sort: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([])
      });

      const { req, res } = createMockReqRes({ limit: '300' });
      await getMoveOutRequests(req, res);

      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(res.body.pagination.limit).toBe(100);
      expect(res.body).toHaveProperty('activeCount', 10);

      spyFind.mockRestore();
      spyCount.mockRestore();
      spyPayment.mockRestore();
      spyInsp.mockRestore();
      spySettlement.mockRestore();
    });

    it('22. Review list (getReviewsForProperty) is bounded to 100 max', async () => {
      const spyFind = jest.spyOn(Review, 'find').mockReturnValue(mockChain);
      const spyCount = jest.spyOn(Review, 'countDocuments').mockResolvedValue(18);

      const { req, res } = createMockReqRes({ limit: '1000' }, {}, { propertyId: VALID_OBJECT_ID });
      await getReviewsForProperty(req, res);

      expect(mockChain.limit).toHaveBeenCalledWith(100);
      expect(res.body.pagination.limit).toBe(100);

      spyFind.mockRestore();
      spyCount.mockRestore();
    });
  });

  // =========================================================================
  // SECTION C: Query Safety, Whitelisting, and Regex Metacharacter Escaping
  // =========================================================================
  describe('Query Safety, Whitelisting, and Regex Escaping', () => {

    it('23. Invalid property sort fields fall back safely to createdAt', () => {
      const allowed = ['createdAt', 'rentAmount', 'bedrooms', 'squareFeet'];
      const result = normalizeSort('malicious_unindexed_column', 'desc', allowed, 'createdAt', 'desc');

      expect(result.sortBy).toBe('createdAt');
      expect(result.sortOrder).toBe('desc');
      expect(result.sortObj).toEqual({ createdAt: -1 });
    });

    it('24. Valid property sort fields retain expected behavior', () => {
      const allowed = ['createdAt', 'rentAmount', 'bedrooms', 'squareFeet'];
      const result = normalizeSort('rentAmount', 'asc', allowed, 'createdAt', 'desc');

      expect(result.sortBy).toBe('rentAmount');
      expect(result.sortOrder).toBe('asc');
      expect(result.sortObj).toEqual({ rentAmount: 1 });
    });

    it('25. Invalid sort order defaults safely to desc', () => {
      const allowed = ['createdAt', 'rentAmount'];
      const result = normalizeSort('createdAt', 'DROP TABLE', allowed, 'createdAt', 'desc');

      expect(result.sortOrder).toBe('desc');
      expect(result.sortObj).toEqual({ createdAt: -1 });
    });

    it('26. escapeRegex escapes all regex metacharacters preventing ReDoS and syntax errors', () => {
      const dangerousInput = '.*+?^${}()|[]\\hello';
      const escaped = escapeRegex(dangerousInput);

      expect(escaped).toBe('\\.\\*\\+\\?\\^\\$\\{\\}\\(\\)\\|\\[\\]\\\\hello');
      // Must not throw when passed to RegExp
      expect(() => new RegExp(escaped)).not.toThrow();
    });

    it('27. Existing paginated response structures remain 100% backward-compatible', async () => {
      const mockChain = {
        sort: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        populate: jest.fn().mockReturnThis(),
        then: jest.fn((resolve) => resolve([])),
      };
      const spyFind = jest.spyOn(Property, 'find').mockReturnValue(mockChain);
      const spyCount = jest.spyOn(Property, 'countDocuments').mockResolvedValue(5);

      const { req, res } = createMockReqRes({ page: '1', limit: '10' });
      await getAllProperties(req, res);

      expect(res.body).toHaveProperty('success', true);
      expect(res.body).toHaveProperty('data');
      expect(Array.isArray(res.body.data)).toBe(true);
      expect(res.body).toHaveProperty('pagination');
      expect(res.body.pagination).toEqual({
        page: 1,
        limit: 10,
        total: 5,
        pages: 1,
      });

      spyFind.mockRestore();
      spyCount.mockRestore();
    });

    it('28. Existing authorization filters are strictly preserved under pagination', async () => {
      const mockChain = {
        sort: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        populate: jest.fn().mockReturnThis(),
        then: jest.fn((resolve) => resolve([])),
      };
      const spyFind = jest.spyOn(Tenant, 'find').mockReturnValue(mockChain);
      const spyCount = jest.spyOn(Tenant, 'countDocuments').mockResolvedValue(1);

      // Manager user must only filter tenants by managedBy
      const { req, res } = createMockReqRes({ page: '1', limit: '10' }, { userId: 'mgr-456', role: 'manager' });
      await getAllTenants(req, res);

      expect(spyFind).toHaveBeenCalledWith(expect.objectContaining({
        managedBy: 'mgr-456'
      }));

      spyFind.mockRestore();
      spyCount.mockRestore();
    });

  });
});
