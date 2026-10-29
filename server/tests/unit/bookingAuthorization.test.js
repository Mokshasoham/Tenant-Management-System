/**
 * server/tests/unit/bookingAuthorization.test.js
 *
 * Verifies strict Broken Object Level Authorization (BOLA / IDOR) protection on
 * getBookingById in bookingController.js:
 * 1. Authorized tenant access (user._id === booking.user) succeeds with 200.
 * 2. Authorized assigned manager access (user._id === booking.manager) succeeds with 200.
 * 3. Authorized property manager access (user._id === property.manager) succeeds with 200.
 * 4. Authorized property owner access (user._id === property.owner) succeeds with 200.
 * 5. Administrator / SuperAdmin access succeeds with 200.
 * 6. Unrelated tenant attempting access receives HTTP 403 Forbidden.
 * 7. Unrelated manager attempting access receives HTTP 403 Forbidden.
 * 8. Technician or unauthorized role receives HTTP 403 Forbidden.
 * 9. Missing booking ID or non-existent booking returns HTTP 404 Not Found.
 * 10. Malformed/invalid ObjectId returns HTTP 404 Not Found.
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import mongoose from 'mongoose';
import Booking from '../../src/models/Booking.js';
import Tenant from '../../src/models/Tenant.js';
import Lease from '../../src/models/Lease.js';
import Payment from '../../src/models/Payment.js';
import { getBookingById } from '../../src/controllers/bookingController.js';

describe('TMS Booking Authorization & IDOR Protection Suite (getBookingById)', () => {
  const sampleBookingId = new mongoose.Types.ObjectId().toString();
  const tenantUserId = new mongoose.Types.ObjectId().toString();
  const assignedManagerId = new mongoose.Types.ObjectId().toString();
  const propertyManagerId = new mongoose.Types.ObjectId().toString();
  const propertyOwnerId = new mongoose.Types.ObjectId().toString();
  const unrelatedTenantId = new mongoose.Types.ObjectId().toString();
  const unrelatedManagerId = new mongoose.Types.ObjectId().toString();
  const adminUserId = new mongoose.Types.ObjectId().toString();

  const createMockBooking = () => ({
    _id: new mongoose.Types.ObjectId(sampleBookingId),
    user: {
      _id: new mongoose.Types.ObjectId(tenantUserId),
      firstName: 'Tenant',
      lastName: 'User',
      email: 'tenant@example.com',
      phone: '9876543210',
    },
    manager: {
      _id: new mongoose.Types.ObjectId(assignedManagerId),
      firstName: 'Assigned',
      lastName: 'Manager',
      email: 'manager@example.com',
      phone: '9876543211',
    },
    property: {
      _id: new mongoose.Types.ObjectId(),
      name: 'Sunset Apartments #101',
      manager: new mongoose.Types.ObjectId(propertyManagerId),
      owner: new mongoose.Types.ObjectId(propertyOwnerId),
    },
    offer: null,
    totalAmount: 25000,
    status: 'pending',
    paymentStatus: 'pending',
    toObject() {
      return {
        _id: this._id,
        user: { ...this.user },
        manager: { ...this.manager },
        property: { ...this.property },
        offer: this.offer,
        totalAmount: this.totalAmount,
        status: this.status,
        paymentStatus: this.paymentStatus,
      };
    },
  });

  const setupFindByIdMock = (mockBooking) => {
    const chain = {
      populate: jest.fn().mockReturnThis(),
      then: (resolve) => Promise.resolve(mockBooking).then(resolve),
      catch: (reject) => Promise.resolve(mockBooking).catch(reject),
    };
    chain.populate.mockReturnValue(chain);
    jest.spyOn(Booking, 'findById').mockReturnValue(chain);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Tenant, 'findOne').mockResolvedValue(null);
    jest.spyOn(Lease, 'findOne').mockReturnValue({
      sort: jest.fn().mockResolvedValue(null),
    });
    jest.spyOn(Payment, 'findOne').mockReturnValue({
      sort: jest.fn().mockResolvedValue(null),
    });
  });

  it('1. should allow authorized tenant who created the booking to view it', async () => {
    const mockBooking = createMockBooking();
    setupFindByIdMock(mockBooking);

    const req = {
      params: { id: sampleBookingId },
      user: { userId: tenantUserId, role: 'tenant' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await getBookingById(req, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          totalAmount: 25000,
          user: expect.objectContaining({ email: 'tenant@example.com' }),
        }),
      })
    );
  });

  it('2. should allow assigned manager of the booking to view it', async () => {
    const mockBooking = createMockBooking();
    setupFindByIdMock(mockBooking);

    const req = {
      params: { id: sampleBookingId },
      user: { userId: assignedManagerId, role: 'manager' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await getBookingById(req, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
      })
    );
  });

  it('3. should allow property manager of the associated property to view it', async () => {
    const mockBooking = createMockBooking();
    setupFindByIdMock(mockBooking);

    const req = {
      params: { id: sampleBookingId },
      user: { userId: propertyManagerId, role: 'manager' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await getBookingById(req, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
      })
    );
  });

  it('4. should allow property owner of the associated property to view it', async () => {
    const mockBooking = createMockBooking();
    setupFindByIdMock(mockBooking);

    const req = {
      params: { id: sampleBookingId },
      user: { userId: propertyOwnerId, role: 'manager' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await getBookingById(req, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
      })
    );
  });

  it('5. should allow admin users to view any booking', async () => {
    const mockBooking = createMockBooking();
    setupFindByIdMock(mockBooking);

    const req = {
      params: { id: sampleBookingId },
      user: { userId: adminUserId, role: 'admin' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await getBookingById(req, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
      })
    );
  });

  it('6. should reject unrelated tenant with HTTP 403 Forbidden', async () => {
    const mockBooking = createMockBooking();
    setupFindByIdMock(mockBooking);

    const req = {
      params: { id: sampleBookingId },
      user: { userId: unrelatedTenantId, role: 'tenant' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await getBookingById(req, res, next);

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 403,
        message: expect.stringMatching(/Not authorized to access this booking/i),
      })
    );
    expect(res.json).not.toHaveBeenCalled();
  });

  it('7. should reject unrelated manager with HTTP 403 Forbidden', async () => {
    const mockBooking = createMockBooking();
    setupFindByIdMock(mockBooking);

    const req = {
      params: { id: sampleBookingId },
      user: { userId: unrelatedManagerId, role: 'manager' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await getBookingById(req, res, next);

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 403,
        message: expect.stringMatching(/Not authorized to access this booking/i),
      })
    );
    expect(res.json).not.toHaveBeenCalled();
  });

  it('8. should reject technician or arbitrary role with HTTP 403 Forbidden', async () => {
    const mockBooking = createMockBooking();
    setupFindByIdMock(mockBooking);

    const req = {
      params: { id: sampleBookingId },
      user: { userId: new mongoose.Types.ObjectId().toString(), role: 'technician' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await getBookingById(req, res, next);

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 403,
        message: expect.stringMatching(/Not authorized to access this booking/i),
      })
    );
    expect(res.json).not.toHaveBeenCalled();
  });

  it('9. should return HTTP 404 when booking is not found in database', async () => {
    setupFindByIdMock(null);

    const req = {
      params: { id: sampleBookingId },
      user: { userId: tenantUserId, role: 'tenant' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await getBookingById(req, res, next);

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 404,
        message: expect.stringMatching(/Booking not found/i),
      })
    );
    expect(res.json).not.toHaveBeenCalled();
  });

  it('10. should return HTTP 404 when booking ID format is invalid', async () => {
    const req = {
      params: { id: 'invalid-non-object-id' },
      user: { userId: tenantUserId, role: 'tenant' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    await getBookingById(req, res, next);

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 404,
        message: expect.stringMatching(/Booking not found/i),
      })
    );
    expect(res.json).not.toHaveBeenCalled();
  });
});
