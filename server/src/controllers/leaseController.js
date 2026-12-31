import mongoose from 'mongoose';
import Lease from '../models/Lease.js';
import Property from '../models/Property.js';
import Tenant from '../models/Tenant.js';
import Payment from '../models/Payment.js';
import User from '../models/User.js';
import Booking from '../models/Booking.js';
import PropertyInspection from '../models/PropertyInspection.js';
import DepositSettlement from '../models/DepositSettlement.js';
import AutoPay from '../models/AutoPay.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import logger from '../utils/logger.js';
import { leaseLifecycleService, hasRequiredLeaseSignatures } from '../modules/lease-engine/leaseLifecycleService.js';
import { calculateNextPaymentDue } from '../utils/paymentSchedule.js';
import { resolvePropertyUrls } from './propertyController.js';
import { resolveLeaseLifecycle, computeLeasePaymentSummary, isLeaseAuthoritativelyActive } from '../utils/leaseLifecycle.js';
import { getAuthenticatedTenant, isTenantRole, getTenantUserForCapacity } from '../utils/tenantHelper.js';
import { withTenantCapacityLock, assertAndReserveCapacity } from '../services/subscriptionService.js';
import { normalizePagination } from '../utils/paginationHelper.js';

export const resolveLeaseUrls = (lease, req) => {
  if (!lease) return lease;
  const leaseObj = lease.toObject ? lease.toObject() : lease;

  const protocol = req?.headers?.['x-forwarded-proto'] || req?.protocol || 'http';
  const host = (req?.get ? req.get('host') : req?.headers?.host) || 'localhost:5000';
  const baseUrl = `${protocol}://${host}`;

  if (leaseObj.fileId) {
    leaseObj.pdfUrl = `${baseUrl}/api/files/download/${leaseObj.fileId}`;
  }

  if (leaseObj.property && typeof leaseObj.property === 'object') {
    leaseObj.property = resolvePropertyUrls(leaseObj.property, req);
  }

  if (leaseObj.documents && leaseObj.documents.length > 0) {
    leaseObj.documents = leaseObj.documents.map(doc => {
      delete doc.legacyUrl;

      if (doc.fileId) {
        doc.url = `${baseUrl}/api/files/download/${doc.fileId}`;
      } else if (doc.url) {
        if (!doc.url.startsWith('http://') && !doc.url.startsWith('https://')) {
          doc.url = `${baseUrl}${doc.url.startsWith('/') ? '' : '/'}${doc.url}`;
        }
      }
      return doc;
    });
  }
  return leaseObj;
};


// Tenant-scoped: get the current user's own lease
export const getMyLease = asyncHandler(async (req, res) => {
  const { user, tenant } = await getAuthenticatedTenant(req);
  if (!user || !tenant) {
    return res.status(200).json({ success: true, data: null, activeLeases: [], pastLeases: [] });
  }

  // Exact single authoritative tenant ID — strictly isolated, zero phone/name matching
  const allLeases = await Lease.find({ tenant: tenant._id })
    .sort({ createdAt: -1 })
    .limit(100)
    .populate({
      path: 'property',
      select: 'name address city state zipCode type bedrooms bathrooms floor totalFloors squareFeet furnishing rentAmount depositAmount amenities images videos media virtualTourUrl coverImage manager location geo owner',
      populate: [
        { path: 'manager', select: 'firstName lastName name email phone phoneNumber avatar role' },
        { path: 'owner', select: 'firstName lastName name email phone phoneNumber avatar role' }
      ]
    })
    .populate('tenant', 'firstName lastName email phone')
    .populate('renewedTo', 'leaseNumber startDate endDate rentAmount status')
    .populate('renewedFrom', 'leaseNumber startDate endDate rentAmount status');

  const allLeaseIds = allLeases.map(l => l._id);
  const [tenantPayments, settlements] = await Promise.all([
    Payment.find({ tenant: tenant._id }).sort({ dueDate: -1, createdAt: -1 }),
    DepositSettlement.find({
      lease: { $in: allLeaseIds },
      isArchived: { $ne: true }
    }).sort({ createdAt: -1 }).lean()
  ]);

  const settlementsByLease = {};
  settlements.forEach(s => {
    const k = s.lease?.toString();
    if (!settlementsByLease[k]) {
      settlementsByLease[k] = s;
    }
  });

  const now = new Date();

  // Process and enrich each lease with authoritative lifecycle and payment summary
  const enrichedLeases = allLeases.map(lease => {
    const lifecycle = resolveLeaseLifecycle(lease, tenantPayments, now);
    const leaseSettlement = settlementsByLease[lease._id.toString()] || null;

    // Non-blocking lazy database synchronization for overdue transitions
    if (lease.status === 'active' && lifecycle.isPastEndDate && lifecycle.effectiveStatus === 'expired') {
      lease.status = 'expired';
      if (lease.leaseDecision === 'pending') {
        lease.leaseDecision = 'expired';
      }
      lease.save().catch(e => logger.warn('[LAZY LEASE SYNC ERROR]', e));
    } else if (lease.status === 'pending' && lifecycle.effectiveStatus === 'active') {
      lease.status = 'active';
      lease.save()
        .then(() => {
          if (hasRequiredLeaseSignatures(lease) && lease.documentGeneration?.status !== 'completed') {
            return leaseLifecycleService.dispatch('LEASE_ACTIVATED', {
              leaseId: lease._id,
              user,
            });
          }
        })
        .catch(e => logger.warn('[LAZY LEASE ACTIVATE ERROR]', e));
    }

    const resolved = resolveLeaseUrls(lease, req);
    const schedule = calculateNextPaymentDue(lease, tenantPayments);

    return {
      ...resolved,
      status: ['terminated', 'cancelled'].includes(lease.status) ? lease.status : (lifecycle.effectiveStatus === 'expired' ? 'expired' : lease.status),
      effectiveStatus: lifecycle.effectiveStatus,
      canPayRent: lifecycle.canPayRent,
      lifecycle,
      paymentSummary: lifecycle.paymentSummary,
      settlementId: leaseSettlement ? leaseSettlement._id.toString() : null,
      settlement: leaseSettlement ? {
        _id: leaseSettlement._id,
        depositAmount: leaseSettlement.depositAmount,
        totalDeduction: leaseSettlement.totalDeduction,
        refundAmount: leaseSettlement.refundAmount,
        outstandingBalance: leaseSettlement.outstandingBalance || 0,
        refundStatus: leaseSettlement.refundStatus || 'due',
        refundDate: leaseSettlement.refundDate,
        gatewayRefundId: leaseSettlement.gatewayRefundId,
        gatewayPaymentId: leaseSettlement.gatewayPaymentId,
        gatewayRefundStatus: leaseSettlement.gatewayRefundStatus,
        refundFailureReason: leaseSettlement.refundFailureReason,
        refundMethod: leaseSettlement.refundMethod,
        deductions: leaseSettlement.deductions || [],
        status: leaseSettlement.status,
        updatedAt: leaseSettlement.updatedAt
      } : null,
      isSettled: leaseSettlement?.status === 'Completed',
      moveOutStatus: lease.moveOutStatus || 'none',
      isMoveOutFinalized: lease.moveOutStatus === 'completed',
      renewedLease: lease.renewedTo ? {
        _id: lease.renewedTo._id,
        leaseNumber: lease.renewedTo.leaseNumber,
        startDate: lease.renewedTo.startDate,
        endDate: lease.renewedTo.endDate,
        rentAmount: lease.renewedTo.rentAmount,
        status: lease.renewedTo.status
      } : null,
      nextPaymentDueAt: schedule?.nextPaymentDueAt || null,
      nextPaymentAmount: schedule?.amount ?? lease.rentAmount,
      nextPaymentStatus: schedule?.status || 'scheduled',
      nextPaymentIsEstimate: schedule?.isEstimate ?? true,
      nextPaymentSchedule: schedule
    };
  });

  // Authoritative separation: ONLY currently active leases enter activeLeases.
  // Expired, terminated, cancelled, renewed, and move-out finalized tenancies are routed strictly to pastLeases.
  const activeLeases = [];
  const pastLeases = [];

  for (const enriched of enrichedLeases) {
    if (isLeaseAuthoritativelyActive(enriched, now)) {
      activeLeases.push(enriched);
    } else {
      pastLeases.push(enriched);
    }
  }

  // Prioritize primary lease: authoritative active lease first, then primary past lease
  const primaryActiveLease = activeLeases[0] 
    || pastLeases[0] 
    || null;

  logger.info(`[MY LEASES] tenantUserId=${req.user?.userId || req.user?._id}, tenantId=${tenant._id}, activeCount=${activeLeases.length}, pastCount=${pastLeases.length}`);

  res.status(200).json({ 
    success: true, 
    data: primaryActiveLease, 
    leases: activeLeases,
    activeLeases: activeLeases, 
    pastLeases: pastLeases,
    monthlyRent: primaryActiveLease?.rentAmount || null,
    leaseStartDate: primaryActiveLease?.startDate || null,
    nextPaymentDueAt: primaryActiveLease?.nextPaymentDueAt || null,
    paymentFrequency: 'MONTHLY'
  });
});

// Tenant-scoped: get all historical (past/ended) leases for the authenticated tenant
export const getMyLeaseHistory = asyncHandler(async (req, res) => {
  const { user, tenant } = await getAuthenticatedTenant(req);
  if (!user || !tenant) {
    return res.status(200).json({ 
      success: true, 
      count: 0, 
      propertiesCount: 0, 
      data: [] 
    });
  }

  // Exact single authoritative tenant ID — strictly isolated, zero phone/name matching
  const allLeases = await Lease.find({ tenant: tenant._id })
    .sort({ endDate: -1, createdAt: -1 })
    .limit(100)
    .populate({
      path: 'property',
      select: 'name address city state zipCode type bedrooms bathrooms floor totalFloors squareFeet furnishing rentAmount depositAmount amenities images videos media virtualTourUrl coverImage manager location geo owner',
      populate: [
        { path: 'manager', select: 'firstName lastName name email phone phoneNumber avatar role' },
        { path: 'owner', select: 'firstName lastName name email phone phoneNumber avatar role' }
      ]
    })
    .populate('tenant', 'firstName lastName email phone')
    .populate('renewedTo', 'leaseNumber startDate endDate rentAmount status')
    .populate('renewedFrom', 'leaseNumber startDate endDate rentAmount status');

  const allLeaseIds = allLeases.map(l => l._id);
  const settlements = await DepositSettlement.find({
    lease: { $in: allLeaseIds },
    isArchived: { $ne: true }
  }).sort({ createdAt: -1 }).lean();

  const settlementsByLease = {};
  settlements.forEach(s => {
    const k = s.lease?.toString();
    if (!settlementsByLease[k]) {
      settlementsByLease[k] = s;
    }
  });

  const now = new Date();

  // Filter STRICTLY for non-active (historical) leases
  const historicalLeases = [];
  const uniquePropertyIds = new Set();

  for (const lease of allLeases) {
    if (!isLeaseAuthoritativelyActive(lease, now)) {
      const resolved = resolveLeaseUrls(lease, req);
      const leaseSettlement = settlementsByLease[lease._id.toString()] || null;

      if (lease.property?._id) {
        uniquePropertyIds.add(lease.property._id.toString());
      }

      historicalLeases.push({
        ...resolved,
        settlement: leaseSettlement ? {
          _id: leaseSettlement._id,
          depositAmount: leaseSettlement.depositAmount,
          totalDeduction: leaseSettlement.totalDeduction,
          refundAmount: leaseSettlement.refundAmount,
          outstandingBalance: leaseSettlement.outstandingBalance || 0,
          refundStatus: leaseSettlement.refundStatus || 'due',
          refundDate: leaseSettlement.refundDate,
          status: leaseSettlement.status,
          deductions: leaseSettlement.deductions || [],
        } : null,
      });
    }
  }

  logger.info(`[MY LEASE HISTORY] tenantUserId=${req.user?.userId || req.user?._id}, tenantId=${tenant._id}, historyCount=${historicalLeases.length}`);

  res.status(200).json({
    success: true,
    count: historicalLeases.length,
    propertiesCount: uniquePropertyIds.size,
    data: historicalLeases,
  });
});

import { getAuthenticatedUserId, getManagerPropertyIds } from '../utils/managerHelper.js';

export const getAllLeases = asyncHandler(async (req, res) => {
  const { status, propertyId, tenantId, moveOutStatus, leaseDecision, filter: queryFilter } = req.query;
  const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 10, maxLimit: 100 });
  const userId = getAuthenticatedUserId(req);
  const now = new Date();

  const filter = {};
  const targetPropertyId = propertyId || req.query.property;
  if (targetPropertyId) filter.property = targetPropertyId;
  if (tenantId) filter.tenant = tenantId;
  if (moveOutStatus) filter.moveOutStatus = moveOutStatus;
  if (leaseDecision) filter.leaseDecision = leaseDecision;

  if (queryFilter === 'expiring_soon') {
    const sevenDaysFromNow = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    filter.status = 'active';
    filter.endDate = { $gte: now, $lte: sevenDaysFromNow };
  } else if (status === 'expired') {
    filter.$or = [
      { status: 'expired' },
      { status: 'active', endDate: { $lt: now } }
    ];
  } else if (status) {
    filter.status = status;
  }

  if (req.user?.role === 'manager') {
    const propIds = await getManagerPropertyIds(userId);
    if (propIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: [],
        pagination: { page, limit, total: 0, pages: 0 },
      });
    }
    if (filter.property) {
      if (!propIds.map(String).includes(String(filter.property))) {
        return res.status(200).json({
          success: true,
          data: [],
          pagination: { page, limit, total: 0, pages: 0 },
        });
      }
    } else {
      filter.property = { $in: propIds };
    }
  }

  if (queryFilter === 'unpaid_expired' || queryFilter === 'expired_unpaid') {
    const expiredDocs = await Lease.find({
      ...(filter.property ? { property: filter.property } : {}),
      $or: [
        { status: 'expired' },
        { status: 'active', endDate: { $lt: now } }
      ]
    }).select('_id').lean();
    const expIds = expiredDocs.map(d => d._id);
    const unpaidPayments = await Payment.find({
      lease: { $in: expIds },
      status: { $in: ['pending', 'partially_paid', 'overdue'] }
    }).distinct('lease');
    filter._id = { $in: unpaidPayments };
  }

  const leases = await Lease.find(filter)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .populate('property', 'name address rentAmount')
    .populate('tenant', 'firstName lastName email phone')
    .populate('createdBy', 'firstName lastName')
    .populate('renewedTo', 'leaseNumber startDate endDate rentAmount status')
    .populate('renewedFrom', 'leaseNumber startDate endDate rentAmount status');

  const total = await Lease.countDocuments(filter);

  // Enrich each lease with authoritative lifecycle and payment summary
  const leaseIds = leases.map(l => l._id);
  const payments = await Payment.find({ lease: { $in: leaseIds } }).lean();
  const paymentsByLease = {};
  payments.forEach(p => {
    const k = p.lease?.toString();
    if (!paymentsByLease[k]) paymentsByLease[k] = [];
    paymentsByLease[k].push(p);
  });

  const enrichedLeases = leases.map(l => {
    const leasePayments = paymentsByLease[l._id.toString()] || [];
    const lifecycle = resolveLeaseLifecycle(l, leasePayments, now);
    const resolved = resolveLeaseUrls(l, req);
    return {
      ...resolved,
      status: lifecycle.effectiveStatus === 'expired' ? 'expired' : l.status,
      effectiveStatus: lifecycle.effectiveStatus,
      lifecycle,
      paymentSummary: lifecycle.paymentSummary,
      renewedLease: l.renewedTo ? {
        _id: l.renewedTo._id,
        leaseNumber: l.renewedTo.leaseNumber,
        startDate: l.renewedTo.startDate,
        endDate: l.renewedTo.endDate,
        rentAmount: l.renewedTo.rentAmount,
        status: l.renewedTo.status,
      } : null,
      renewedFromLease: l.renewedFrom ? {
        _id: l.renewedFrom._id,
        leaseNumber: l.renewedFrom.leaseNumber,
        startDate: l.renewedFrom.startDate,
        endDate: l.renewedFrom.endDate,
        rentAmount: l.renewedFrom.rentAmount,
        status: l.renewedFrom.status,
      } : null,
    };
  });

  res.status(200).json({
    success: true,
    data: enrichedLeases,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
});

export const getMoveOutRequests = asyncHandler(async (req, res) => {
  const userId = getAuthenticatedUserId(req);
  const now = new Date();
  const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
  const filter = {
    $or: [
      { moveOutStatus: { $in: ['requested', 'inspection_scheduled', 'inspection_completed', 'refund_processing', 'completed'] } },
      { leaseDecision: 'moving_out' }
    ]
  };

  if (req.user?.role === 'manager') {
    const propIds = await getManagerPropertyIds(userId);
    if (propIds.length === 0) {
      return res.status(200).json({ success: true, data: [], pagination: { page, limit, total: 0, pages: 0 }, activeCount: 0 });
    }
    filter.property = { $in: propIds };
  }

  const [leases, total, activeCount] = await Promise.all([
    Lease.find(filter)
      .sort({ moveOutNoticeDate: -1, updatedAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('property', 'name address rentAmount')
      .populate('tenant', 'firstName lastName email phone')
      .populate('createdBy', 'firstName lastName'),
    Lease.countDocuments(filter),
    Lease.countDocuments({
      ...filter,
      $or: [
        { moveOutStatus: { $in: ['requested', 'inspection_scheduled', 'inspection_completed', 'refund_processing'] } },
        { leaseDecision: 'moving_out', moveOutStatus: { $ne: 'completed' } }
      ]
    })
  ]);

  const leaseIds = leases.map(l => l._id);
  const [payments, inspections, settlements] = await Promise.all([
    Payment.find({ lease: { $in: leaseIds } }).lean(),
    PropertyInspection.find({ lease: { $in: leaseIds }, isArchived: false }).sort({ createdAt: -1 }).lean(),
    DepositSettlement.find({ lease: { $in: leaseIds }, isArchived: { $ne: true } }).sort({ createdAt: -1 }).lean()
  ]);

  const paymentsByLease = {};
  payments.forEach(p => {
    const k = p.lease?.toString();
    if (!paymentsByLease[k]) paymentsByLease[k] = [];
    paymentsByLease[k].push(p);
  });

  const inspectionsByLease = {};
  inspections.forEach(insp => {
    const k = insp.lease?.toString();
    if (!inspectionsByLease[k]) {
      inspectionsByLease[k] = insp;
    }
  });

  const settlementsByLease = {};
  settlements.forEach(s => {
    const k = s.lease?.toString();
    if (!settlementsByLease[k]) {
      settlementsByLease[k] = s;
    }
  });

  const enriched = leases.map(l => {
    const leasePayments = paymentsByLease[l._id.toString()] || [];
    const leaseInspection = inspectionsByLease[l._id.toString()] || null;
    const leaseSettlement = settlementsByLease[l._id.toString()] || null;
    const lifecycle = resolveLeaseLifecycle(l, leasePayments, now);
    const resolved = resolveLeaseUrls(l, req);
    return {
      ...resolved,
      status: lifecycle.effectiveStatus === 'expired' ? 'expired' : l.status,
      effectiveStatus: lifecycle.effectiveStatus,
      lifecycle,
      paymentSummary: lifecycle.paymentSummary,
      inspectionId: leaseInspection ? leaseInspection._id.toString() : null,
      inspection: leaseInspection,
      settlementId: leaseSettlement ? leaseSettlement._id.toString() : null,
      settlement: leaseSettlement,
      isSettled: leaseSettlement?.status === 'Completed',
    };
  });

  res.status(200).json({ success: true, data: enriched, pagination: { page, limit, total, pages: Math.ceil(total / limit) }, activeCount });
});

const isAdminCaller = (user) => Boolean(
  user?.role === 'super_admin' ||
  user?.isSuperAdmin === true ||
  user?.role === 'admin'
);

/**
 * Evaluates role and ownership access to a Lease for both read and PDF operations.
 * Returns { authorized: boolean, statusCode?: number, message?: string }.
 */
const evaluateLeaseAccess = async (lease, req) => {
  const requesterId = getAuthenticatedUserId(req);
  if (!req?.user || !requesterId) {
    return { authorized: false, statusCode: 401, message: 'Authentication required' };
  }

  if (isAdminCaller(req.user)) {
    return { authorized: true };
  }

  const requesterIdStr = requesterId.toString();

  if (req.user.role === 'manager') {
    if (!lease) {
      return { authorized: false, statusCode: 403, message: 'Forbidden: Access denied to this lease' };
    }
    const property = (
      lease.property &&
      typeof lease.property === 'object' &&
      ('manager' in lease.property || 'owner' in lease.property)
    )
      ? lease.property
      : await Property.findById(lease.property?._id || lease.property);

    if (!property) {
      return {
        authorized: false,
        statusCode: 404,
        message: 'Property associated with this lease not found',
      };
    }

    const propertyManagerId = (property.manager?._id || property.manager)?.toString();
    const propertyOwnerId = (property.owner?._id || property.owner)?.toString();
    const isAssignedManager = Boolean(propertyManagerId && propertyManagerId === requesterIdStr);
    const isPropertyOwner = Boolean(propertyOwnerId && propertyOwnerId === requesterIdStr);

    if (!isAssignedManager && !isPropertyOwner) {
      return { authorized: false, statusCode: 403, message: 'Forbidden: Access denied to this lease' };
    }
    return { authorized: true };
  }

  if (isTenantRole(req.user)) {
    if (!lease) {
      return { authorized: false, statusCode: 403, message: 'Forbidden: Access denied to this lease' };
    }

    const user = await User.findById(requesterIdStr).select('_id email');
    if (!user) {
      return { authorized: false, statusCode: 404, message: 'User not found' };
    }

    const normalizedEmail = user.email ? String(user.email).trim().toLowerCase() : '';
    if (!normalizedEmail) {
      return { authorized: false, statusCode: 403, message: 'Forbidden: Access denied to this lease' };
    }

    const tenants = await Tenant.find({ email: normalizedEmail });
    const tenantIds = tenants.map((t) => t._id.toString());
    const leaseTenantId = lease.tenant?._id
      ? lease.tenant._id.toString()
      : lease.tenant?.toString();

    if (!leaseTenantId || !tenantIds.includes(leaseTenantId)) {
      return { authorized: false, statusCode: 403, message: 'Forbidden: Access denied to this lease' };
    }
    return { authorized: true };
  }

  return { authorized: false, statusCode: 403, message: 'Forbidden: Access denied to this lease' };
};

export const getLeaseById = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = getAuthenticatedUserId(req);
  if (!req?.user || !userId) {
    throw new AppError('Authentication required', 401);
  }

  const isAdmin = isAdminCaller(req.user);
  if (!isAdmin && req.user.role !== 'manager' && !isTenantRole(req.user)) {
    throw new AppError('Forbidden: Access denied to this lease', 403);
  }

  let lease = null;

  if (mongoose.Types.ObjectId.isValid(id)) {
    lease = await Lease.findById(id)
      .populate('property')
      .populate('tenant')
      .populate('createdBy', 'firstName lastName email')
      .populate('renewedTo', 'leaseNumber startDate endDate rentAmount status')
      .populate('renewedFrom', 'leaseNumber startDate endDate rentAmount status');
  }

  if (!lease) {
    lease = await Lease.findOne({ leaseNumber: id })
      .populate('property')
      .populate('tenant')
      .populate('createdBy', 'firstName lastName email')
      .populate('renewedTo', 'leaseNumber startDate endDate rentAmount status')
      .populate('renewedFrom', 'leaseNumber startDate endDate rentAmount status');
  }

  if (isAdmin) {
    if (!lease) {
      throw new AppError('Lease not found', 404);
    }
  } else {
    if (!lease) {
      throw new AppError('Forbidden: Access denied to this lease', 403);
    }
    const access = await evaluateLeaseAccess(lease, req);
    if (!access.authorized) {
      // Uniform 403 response prevents lease ID / leaseNumber enumeration
      throw new AppError('Forbidden: Access denied to this lease', 403);
    }
  }

  const [payments, settlement] = await Promise.all([
    Payment.find({ lease: lease._id }).sort({ dueDate: -1, createdAt: -1 }),
    DepositSettlement.findOne({ lease: lease._id, isArchived: { $ne: true } }).sort({ createdAt: -1 }).lean()
  ]);
  const lifecycle = resolveLeaseLifecycle(lease, payments, new Date());
  const schedule = calculateNextPaymentDue(lease, payments);
  const resolved = resolveLeaseUrls(lease, req);

  res.status(200).json({
    success: true,
    data: {
      ...resolved,
      status: lifecycle.effectiveStatus === 'expired' ? 'expired' : lease.status,
      effectiveStatus: lifecycle.effectiveStatus,
      lifecycle,
      paymentSummary: lifecycle.paymentSummary,
      settlementId: settlement ? settlement._id.toString() : null,
      settlement: settlement ? {
        _id: settlement._id,
        depositAmount: settlement.depositAmount,
        totalDeduction: settlement.totalDeduction,
        refundAmount: settlement.refundAmount,
        outstandingBalance: settlement.outstandingBalance || 0,
        refundStatus: settlement.refundStatus || 'due',
        refundDate: settlement.refundDate,
        gatewayRefundId: settlement.gatewayRefundId,
        gatewayPaymentId: settlement.gatewayPaymentId,
        gatewayRefundStatus: settlement.gatewayRefundStatus,
        refundFailureReason: settlement.refundFailureReason,
        refundMethod: settlement.refundMethod,
        deductions: settlement.deductions || [],
        status: settlement.status,
        updatedAt: settlement.updatedAt
      } : null,
      isSettled: settlement?.status === 'Completed',
      moveOutStatus: lease.moveOutStatus || 'none',
      isMoveOutFinalized: lease.moveOutStatus === 'completed',
      renewedLease: lease.renewedTo ? {
        _id: lease.renewedTo._id,
        leaseNumber: lease.renewedTo.leaseNumber,
        startDate: lease.renewedTo.startDate,
        endDate: lease.renewedTo.endDate,
        rentAmount: lease.renewedTo.rentAmount,
        status: lease.renewedTo.status
      } : null,
      nextPaymentDueAt: schedule?.nextPaymentDueAt || null,
      nextPaymentAmount: schedule?.totalDue ?? schedule?.amount ?? lease.rentAmount,
      nextPaymentStatus: schedule?.status || 'scheduled',
      nextPaymentIsEstimate: schedule?.isEstimate ?? true,
      nextPaymentSchedule: schedule
    },
  });
});

export const createLease = asyncHandler(async (req, res) => {
  const {
    propertyId,
    tenantId,
    startDate,
    endDate,
    rentAmount,
    depositAmount,
    utilities,
    terms,
  } = req.body;

  // Validate dates
  if (new Date(startDate) >= new Date(endDate)) {
    throw new AppError('Start date must be before end date', 400);
  }

  // Verify property and tenant exist
  const property = await Property.findById(propertyId);
  if (!property) {
    throw new AppError('Property not found', 404);
  }

  const tenant = await Tenant.findById(tenantId);
  if (!tenant) {
    throw new AppError('Tenant not found', 404);
  }

  // Authoritatively resolve tenant User for subscription lease capacity check
  const tenantUser = await getTenantUserForCapacity(tenantId);
  if (!tenantUser) {
    throw new AppError(
      'TENANT_ACCOUNT_REQUIRED: Unable to resolve an authoritative registered tenant user account for subscription capacity verification. Leases can only be created for tenants with an unambiguous registered user profile.',
      400,
      { code: 'TENANT_ACCOUNT_UNRESOLVED', tenantId }
    );
  }

  const now = new Date();
  const isFuture = new Date(startDate) > now;

  let lease;

  await withTenantCapacityLock(tenantUser._id, async ({ lockId, session, assertOwnership, registerCompensation }) => {
    await assertAndReserveCapacity(tenantUser._id, 'tenant', 'manager_create_lease', { session });

    await assertOwnership?.();

    const createdLeases = await Lease.create([
      {
        property: propertyId,
        tenant: tenantId,
        startDate,
        endDate,
        rentAmount,
        depositAmount,
        utilities,
        terms,
        status: isFuture ? 'pending' : 'active',
        createdBy: req.user.userId,
      }
    ], { session: session || undefined });
    lease = createdLeases[0];

    registerCompensation?.(async () => {
      logger.warn(`[Compensating Rollback] Deleting lease ${lease._id} created under preempted lock.`);
      await Lease.deleteOne({ _id: lease._id });
    });

    // Add lease to tenant's leases
    tenant.leases.push(lease._id);
    await tenant.save({ session: session || undefined });
    registerCompensation?.(async () => {
      await Tenant.updateOne({ _id: tenantId }, { $pull: { leases: lease._id } });
    });

    // Add lease to property's leases
    property.leases.push(lease._id);
    if (!isFuture) {
      property.currentTenant = tenantId;
      property.status = 'occupied';
    }
    await property.save({ session: session || undefined });
    registerCompensation?.(async () => {
      await Property.updateOne(
        { _id: propertyId },
        { $pull: { leases: lease._id } }
      );
      if (!isFuture) {
        await Property.updateOne(
          { _id: propertyId, currentTenant: tenantId },
          { $set: { status: 'available', currentTenant: null } }
        );
      }
    });

    await assertOwnership?.();
  });

  logger.info(`New lease created: ${lease.leaseNumber}`);

  res.status(201).json({
    success: true,
    message: 'Lease created successfully',
    data: resolveLeaseUrls(lease, req),
  });
});

export const updateLease = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = getAuthenticatedUserId(req);
  const { rentAmount, depositAmount, utilities, terms, status } = req.body;

  const existingLease = await Lease.findById(id);
  if (!existingLease) {
    throw new AppError('Lease not found', 404);
  }

  if (req.user?.role === 'manager') {
    const propIds = await getManagerPropertyIds(userId);
    const leasePropId = existingLease.property?._id ? existingLease.property._id.toString() : existingLease.property?.toString();
    if (!propIds.map(String).includes(leasePropId)) {
      throw new AppError('Forbidden: Access denied to update this lease', 403);
    }
  }

  const lease = await Lease.findByIdAndUpdate(
    id,
    { rentAmount, depositAmount, utilities, terms, status },
    { new: true, runValidators: true }
  )
    .populate('property', 'name')
    .populate('tenant', 'firstName lastName');

  logger.info(`Lease updated: ${lease.leaseNumber}`);

  res.status(200).json({
    success: true,
    message: 'Lease updated successfully',
    data: resolveLeaseUrls(lease, req),
  });
});

export const terminateLease = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = getAuthenticatedUserId(req);

  const lease = await Lease.findById(id);
  if (!lease) {
    throw new AppError('Lease not found', 404);
  }

  if (req.user?.role === 'manager') {
    const propIds = await getManagerPropertyIds(userId);
    const leasePropId = lease.property?._id ? lease.property._id.toString() : lease.property?.toString();
    if (!propIds.map(String).includes(leasePropId)) {
      throw new AppError('Forbidden: Access denied to terminate this lease', 403);
    }
  }

  lease.status = 'terminated';
  await lease.save();

  // Disable any active AutoPay configurations for this lease
  await AutoPay.updateMany(
    { lease: id, status: { $ne: 'disabled' } },
    {
      $set: {
        status: 'disabled',
        disabledAt: new Date(),
        failureReason: 'Lease tenancy concluded'
      }
    }
  );

  // Update property status
  const property = await Property.findById(lease.property);
  if (property) {
    property.currentTenant = null;
    property.status = 'available';
    await property.save();
  }

  logger.info(`Lease terminated: ${lease.leaseNumber}`);

  res.status(200).json({
    success: true,
    message: 'Lease terminated successfully',
    data: resolveLeaseUrls(lease, req),
  });
});

export const uploadLeaseDocument = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = getAuthenticatedUserId(req);
  const { name, url } = req.body;

  if (!name || !url) {
    throw new AppError('Document name and URL are required', 400);
  }

  const lease = await Lease.findById(id);
  if (!lease) {
    throw new AppError('Lease not found', 404);
  }

  if (req.user?.role === 'manager') {
    const propIds = await getManagerPropertyIds(userId);
    const leasePropId = lease.property?._id ? lease.property._id.toString() : lease.property?.toString();
    if (!propIds.map(String).includes(leasePropId)) {
      throw new AppError('Forbidden: Access denied to modify this lease', 403);
    }
  }

  lease.documents.push({
    name,
    url,
    uploadedAt: new Date(),
  });

  await lease.save();

  logger.info(`Document uploaded to lease: ${lease.leaseNumber}`);

  res.status(200).json({
    success: true,
    message: 'Document uploaded successfully',
    data: resolveLeaseUrls(lease, req),
  });
});

export const getLeaseStats = asyncHandler(async (req, res) => {
  const userId = getAuthenticatedUserId(req);
  let filter = {};

  if (req.user?.role === 'manager') {
    const propIds = await getManagerPropertyIds(userId);
    if (propIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          totalLeases: 0,
          activeLeases: 0,
          pendingLeases: 0,
          terminatedLeases: 0,
          avgRent: 0,
        },
      });
    }
    filter.property = { $in: propIds };
  }

  const totalLeases = await Lease.countDocuments(filter);
  const activeLeases = await Lease.countDocuments({ ...filter, status: 'active' });
  const pendingLeases = await Lease.countDocuments({ ...filter, status: 'pending' });
  const terminatedLeases = await Lease.countDocuments({ ...filter, status: 'terminated' });

  const avgRent = await Lease.aggregate([
    { $match: filter },
    { $group: { _id: null, avgRent: { $avg: '$rentAmount' } } },
  ]);

  res.status(200).json({
    success: true,
    data: {
      totalLeases,
      activeLeases,
      pendingLeases,
      terminatedLeases,
      avgRent: avgRent[0]?.avgRent || 0,
    },
  });
});

export const signLease = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { signature, signatureType, signedBy } = req.body;

  if (!signature || !signatureType || !signedBy) {
    throw new AppError('Signature, signature type, and printed legal name are required', 400);
  }

  const lease = await Lease.findById(id);
  if (!lease) {
    throw new AppError('Lease not found', 404);
  }

  // Verify user is the tenant associated with the lease
  const user = await User.findById(req.user.userId).select('email kycDocuments kycFileIds firstName lastName phone');
  if (!user) {
    throw new AppError('User not found', 404);
  }

  const tenants = await Tenant.find({ email: user.email });
  const tenantIds = tenants.map(t => t._id.toString());
  if (!tenantIds.includes(lease.tenant.toString())) {
    throw new AppError('You are not authorized to sign this lease', 403);
  }

  if (lease.status !== 'pending') {
    throw new AppError('Lease is not pending signature or has already been signed', 400);
  }

  // ── Guard 1: Security deposit must be paid before signing ──
  const relatedBooking = await Booking.findOne({
    property: lease.property,
    status: { $in: ['approved', 'active', 'completed'] },
  }).sort({ createdAt: -1 });

  if (!relatedBooking || relatedBooking.paymentStatus !== 'paid') {
    throw new AppError(
      'Security deposit payment must be completed before signing the lease agreement.',
      400
    );
  }

  // ── Guard 2: Tenant profile must be complete ──
  if (!user.firstName || !user.lastName || !user.phone) {
    throw new AppError(
      'Please complete your profile (first name, last name, and phone number) before signing.',
      400
    );
  }

  // ── Guard 3: At least one KYC document must be uploaded ──
  const hasKycDocs = (Array.isArray(user.kycDocuments) && user.kycDocuments.filter(Boolean).length > 0) ||
    (Array.isArray(user.kycFileIds) && user.kycFileIds.filter(Boolean).length > 0);
  if (!hasKycDocs) {
    throw new AppError(
      'Please upload at least one identity document (KYC) before signing the lease.',
      400
    );
  }

  const now = new Date();
  const isFuture = new Date(lease.startDate) > now;

  lease.signature = signature;
  lease.signatureType = signatureType;
  lease.signedBy = signedBy;
  lease.signedAt = now;
  lease.tenantSignatureIp = req.ip || req.headers['x-forwarded-for'] || '127.0.0.1';

  // ── Keep 'pending' if start date is in the future; activate immediately otherwise ──
  if (!isFuture) {
    lease.status = 'active';
    // Mark property occupied
    await Property.findByIdAndUpdate(lease.property, {
      $set: { status: 'occupied', currentTenant: lease.tenant },
    });

    try {
        const tenantModel = mongoose.model('Tenant');
        const userModel = mongoose.model('User');
        const bookingModel = mongoose.model('Booking');

        const tenant = await tenantModel.findById(lease.tenant);
        if (tenant) {
            const user = await userModel.findOne({ email: tenant.email });
            if (user) {
                const booking = await bookingModel.findOne({
                    property: lease.property,
                    user: user._id,
                    status: 'approved'
                }).sort({ createdAt: -1 });

                if (booking) {
                    booking.status = 'completed';
                    booking.completedDate = new Date();
                    booking.timeline.push({
                        event: 'completed',
                        timestamp: new Date(),
                        note: 'Lease signed & activated immediately. Booking formally marked completed.'
                    });
                    await booking.save();
                    logger.info(`Booking ${booking._id} set to completed upon immediate lease signature activation.`);

                    // Send Booking Completed notification
                    try {
                        const notificationModel = mongoose.model('Notification');
                        await notificationModel.create({
                            recipient: booking.user,
                            sender: lease.createdBy,
                            title: 'Booking Completed',
                            message: `Your booking for property under lease ${lease.leaseNumber} has been successfully completed.`,
                            type: 'success',
                            link: `/bookings/${booking._id}`
                        });
                    } catch (notifErr) {
                        logger.error(`Failed to send Booking Completed notification during lease signature: ${notifErr.message}`);
                    }
                }
            }
        }
    } catch (bookingErr) {
        logger.error(`Failed to transition booking to completed during lease activation: ${bookingErr.message}`);
    }
  }
  // If isFuture: status remains 'pending'; cron job will activate on start date

  await lease.save();

  // Only generate final PDF once both tenant and manager signatures are complete
  if (hasRequiredLeaseSignatures(lease)) {
    const lifecycleEvent = lease.status === 'active' ? 'LEASE_ACTIVATED' : 'LEASE_SIGNED';
    leaseLifecycleService.dispatch(lifecycleEvent, {
      leaseId: lease._id,
      user: req.user,
    }).catch(err => logger.error(`[signLease] Lifecycle dispatch error: ${err.message}`));
  }

  logger.info(`Lease ${lease.leaseNumber} digitally signed by ${signedBy}${isFuture ? ' (activation deferred to start date)' : ' (activated immediately)'}`);

  res.status(200).json({
    success: true,
    message: isFuture
      ? 'Lease signed successfully. It will activate automatically on your start date.'
      : 'Lease signed and activated successfully.',
    data: resolveLeaseUrls(lease, req),
  });
});

/**
 * Enforces role- and relationship-based access control for lease PDF generation.
 * Preserves existing admin/super_admin, manager (assigned/owner), and tenant ownership rules.
 */
const authorizeLeasePdfAccess = async (lease, req) => {
  const access = await evaluateLeaseAccess(lease, req);
  if (!access.authorized) {
    throw new AppError(access.message, access.statusCode);
  }
};

export const generateLeasePDF = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { forceRegenerate = true } = req.body || {};

  const requesterId = getAuthenticatedUserId(req);
  if (!req?.user || !requesterId) {
    throw new AppError('Authentication required to generate lease PDF', 401);
  }

  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError('Invalid lease ID format', 400);
  }

  const lease = await Lease.findById(id);
  if (!lease) throw new AppError('Lease not found', 404);

  await authorizeLeasePdfAccess(lease, req);

  if (!hasRequiredLeaseSignatures(lease)) {
    throw new AppError(
      'Both tenant signature and manager counter-signature are required before generating a lease PDF.',
      400
    );
  }

  const pdfResult = await leaseLifecycleService.dispatch('LEASE_REGENERATION_REQUESTED', {
    leaseId: lease._id,
    user: req.user,
    forceRegenerate,
  });

  const updatedLease = await Lease.findById(id);

  res.status(200).json({
    success: true,
    message: 'Lease PDF generated successfully',
    data: {
      pdf: pdfResult,
      lease: resolveLeaseUrls(updatedLease || lease, req),
    },
  });
});

// ── Pre-Lease Checklist Endpoint (tenant-accessible) ──
export const getLeaseChecklist = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const lease = await Lease.findById(id).populate('property');
  if (!lease) throw new AppError('Lease not found', 404);

  const user = await User.findById(req.user.userId).select('firstName lastName phone kycDocuments kycFileIds email');
  if (!user) throw new AppError('User not found', 404);

  const tenants = await Tenant.find({ email: user.email });
  const tenantIds = tenants.map(t => t._id.toString());
  if (!tenantIds.includes(lease.tenant.toString())) {
    throw new AppError('You are not authorized to view this checklist', 403);
  }

  // Item 1: Profile completeness
  const profileComplete = !!(user.firstName && user.lastName && user.phone);

  // Item 2: KYC/Identity document uploaded (count across both legacy kycDocuments and kycFileIds without duplicates)
  const kycLegacy = Array.isArray(user.kycDocuments) ? user.kycDocuments.filter(Boolean) : [];
  const kycIds = Array.isArray(user.kycFileIds) ? user.kycFileIds.filter(Boolean) : [];
  const kycDocSet = new Set([
    ...kycLegacy.map((d) => {
      if (typeof d === 'string' && d.includes('/api/files/download/')) {
        return `/api/files/download/${d.split('/api/files/download/')[1].split('?')[0].trim()}`;
      }
      return d;
    }),
    ...kycIds.map((fid) => `/api/files/download/${fid}`),
  ]);
  const kycDocCount = kycDocSet.size;
  const kycComplete = kycDocCount > 0;

  // Item 3: Security deposit paid
  const relatedBooking = await Booking.findOne({
    property: lease.property._id,
    status: { $in: ['approved', 'active', 'completed'] },
  }).sort({ createdAt: -1 });

  const depositPaid = !!(relatedBooking && relatedBooking.paymentStatus === 'paid');
  const depositAmount = relatedBooking?.depositAmount || (lease.property?.rentAmount * 2) || 0;

  // Item 4: Lease signed
  const leaseSigned = !!(lease.signature && lease.signedAt);

  const allComplete = profileComplete && kycComplete && depositPaid && leaseSigned;

  res.status(200).json({
    success: true,
    data: {
      allComplete,
      leaseStatus: lease.status,
      startDate: lease.startDate,
      items: {
        profileComplete,
        kycComplete,
        depositPaid,
        leaseSigned,
      },
      meta: {
        depositAmount,
        bookingId: relatedBooking?._id || null,
        kycDocCount,
        signedAt: lease.signedAt || null,
      },
    },
  });
});

export const managerSignLease = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { signature, signatureType, signedBy } = req.body;

  const lease = await Lease.findById(id);
  if (!lease) throw new AppError('Lease not found', 404);

  // Authoritative Property-Manager Validation Guard (VULN-4E-11)
  const property = await Property.findById(lease.property);
  if (!property) {
    throw new AppError('Property associated with this lease not found', 404);
  }

  const requesterId = (req.user?.userId || req.user?._id || req.user?.id || '').toString();
  const isSuper = req.user?.role === 'super_admin' || req.user?.isSuperAdmin === true;
  const isAdmin = isSuper || req.user?.role === 'admin';

  if (!isAdmin) {
    if (req.user?.role === 'manager') {
      const isAssignedManager = Boolean(property.manager && property.manager.toString() === requesterId);
      const isPropertyOwner = Boolean(property.owner && property.owner.toString() === requesterId);

      if (!isAssignedManager && !isPropertyOwner) {
        throw new AppError('You are not authorized to counter-sign leases for this property', 403);
      }
    } else {
      throw new AppError('You are not authorized to counter-sign leases for this property', 403);
    }
  }

  // Manager counter-signature requires tenant signature first
  if (!lease.signature || !lease.signedBy || !lease.signedAt) {
    throw new AppError('Tenant must sign the lease agreement before manager counter-signature.', 400);
  }

  const now = new Date();
  const managerName = signedBy || (req.user.firstName ? `${req.user.firstName} ${req.user.lastName || ''}`.trim() : (req.user.name || 'Property Manager'));
  lease.managerSignature = signature || 'system-signed';
  lease.managerSignatureType = signatureType || 'draw';
  lease.managerSignedBy = managerName;
  lease.managerSignedAt = now;
  lease.managerSignatureIp = req.ip || req.headers?.['x-forwarded-for'] || '127.0.0.1';

  // Both tenant and manager have signed: activate lease if not future
  const isFuture = new Date(lease.startDate) > now;
  if (!isFuture) {
    lease.status = 'active';
    await Property.findByIdAndUpdate(lease.property, {
      $set: { status: 'occupied', currentTenant: lease.tenant },
    });
  }

  try {
    const Tenant = mongoose.model('Tenant');
    const User = mongoose.model('User');
    const Booking = mongoose.model('Booking');

    const tenant = await Tenant.findById(lease.tenant);
    if (tenant) {
      const user = await User.findOne({ email: tenant.email });
      if (user) {
        const booking = await Booking.findOne({
          property: lease.property,
          user: user._id,
          status: { $in: ['approved', 'active', 'pending'] }
        }).sort({ createdAt: -1 });

        if (booking) {
          if (!isFuture) {
            booking.status = 'completed';
            booking.completedDate = now;
          }
          booking.timeline.push({
            event: !isFuture ? 'completed' : 'approved',
            timestamp: now,
            note: `Manager counter-signed lease agreement (${lease.leaseNumber}).`
          });
          await booking.save();
        }

        // Notify tenant of counter-signature
        try {
          const Notification = mongoose.model('Notification');
          await Notification.create({
            recipient: user._id,
            sender: req.user.userId,
            title: 'Lease Agreement Counter-Signed',
            message: `Property management has counter-signed your lease agreement for ${lease.leaseNumber}.`,
            type: 'lease',
            link: '/my-lease'
          });
        } catch (notifErr) {
          logger.error(`[managerSignLease] Error sending notification: ${notifErr.message}`);
        }
      }
    }
  } catch (bookingErr) {
    logger.error(`[managerSignLease] Error updating booking status: ${bookingErr.message}`);
  }

  await lease.save();

  if (hasRequiredLeaseSignatures(lease)) {
    const lifecycleEvent = lease.status === 'active' ? 'LEASE_ACTIVATED' : 'LEASE_SIGNED';
    leaseLifecycleService.dispatch(lifecycleEvent, {
      leaseId: lease._id,
      user: req.user,
    }).catch(err => logger.error(`[managerSignLease] Lifecycle dispatch error: ${err.message}`));
  }

  logger.info(`Lease ${lease.leaseNumber} counter-signed by Manager ${lease.managerSignedBy}`);

  res.status(200).json({
    success: true,
    message: 'Lease counter-signed successfully',
    data: resolveLeaseUrls(lease, req),
  });
});

