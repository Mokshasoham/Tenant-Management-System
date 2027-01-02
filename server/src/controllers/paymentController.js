import crypto from 'crypto';
import Razorpay from 'razorpay';
import mongoose from 'mongoose';
import Payment from '../models/Payment.js';
import Bill from '../models/Bill.js';
import Booking from '../models/Booking.js';
import Lease from '../models/Lease.js';
import Tenant from '../models/Tenant.js';
import User from '../models/User.js';
import Property from '../models/Property.js';
import AutoPay from '../models/AutoPay.js';
import CheckoutSession from '../models/CheckoutSession.js';
import RefundIntent from '../models/RefundIntent.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import logger from '../utils/logger.js';
import { processPostPayment } from '../services/paymentAutomation.js';
import { generateInvoicePDF, buildInvoiceViewModel } from '../services/pdfService.js';
import { getSignedUrlForFile } from './fileController.js';
import { calculatePaymentBreakdown, recordVerifiedRevenue } from '../services/platformFeeService.js';
import { calculateNextPaymentDue } from '../utils/paymentSchedule.js';
import { canLeasePayRent } from '../utils/leaseLifecycle.js';
import { getAuthenticatedTenant, isTenantRole } from '../utils/tenantHelper.js';
import { isManagerPropertyOwner, getAuthenticatedUserId, getManagerPropertyIds } from '../utils/managerHelper.js';
import {
  isMockPaymentsEnabled,
  getRazorpayClient,
  createMockRentOrder,
  verifyMockSignature,
  verifyMockPayment
} from '../services/paymentGatewayService.js';

const resolveInvoiceUrl = (payment, req) => {
  if (!payment) return payment;
  const payObj = payment.toObject ? payment.toObject() : payment;
  if (payObj.fileId) {
    payObj.invoiceUrl = `/api/files/download/${payObj.fileId}`;
  }
  if (payObj.invoiceUrl) {
    if (payObj.invoiceUrl.startsWith('https://') || (payObj.invoiceUrl.startsWith('http://') && !payObj.invoiceUrl.includes('/api/files/download/'))) {
      return payObj;
    }
    let relativePath = payObj.invoiceUrl;
    try {
      if (relativePath.startsWith('http')) {
        const parsed = new URL(relativePath);
        relativePath = parsed.pathname + parsed.search;
      }
    } catch (_) {}
    if (!relativePath.startsWith('/')) {
      relativePath = '/' + relativePath;
    }
    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.get('host');
    payObj.invoiceUrl = `${protocol}://${host}${relativePath}`;
  }
  return payObj;
};


// Tenant-scoped: get the logged-in user's own payment history
export const getMyPayments = asyncHandler(async (req, res) => {
  // JWT has userId + role only — look up email via User model
  const user = await User.findById(req.user.userId).select('email');
  if (!user) return res.status(200).json({ success: true, data: [] });

  const tenants = await Tenant.find({ email: user.email });
  const tenantIds = tenants.map(t => t._id);
  if (tenantIds.length === 0) return res.status(200).json({ success: true, data: [] });

  // Self-heal: ensure paid bookings with deposits have Payment and Bill records
  try {
    const paidBookings = await Booking.find({
      user: req.user.userId,
      paymentStatus: 'paid',
      totalAmount: { $gt: 0 }
    }).populate('property');

    for (const b of paidBookings) {
      if (!b.razorpayPaymentId && !b.paymentReference) continue;
      const ref = b.razorpayPaymentId || b.paymentReference;
      const existingPay = await Payment.findOne({
        $or: [{ reference: ref }, { razorpayPaymentId: ref }]
      });
      if (!existingPay && b.property) {
        const primaryTenant = tenants[0];
        const lease = await Lease.findOne({
          property: b.property._id,
          tenant: { $in: tenantIds }
        });

        const billNumber = `BILL-DEP-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
        const bill = await Bill.create({
          billNumber,
          type: 'security_deposit',
          lease: lease?._id,
          tenant: primaryTenant._id,
          property: b.property._id,
          status: 'paid',
          dueDate: b.startDate || new Date(),
          billingPeriodStart: b.startDate || new Date(),
          billingPeriodEnd: b.startDate || new Date(),
          breakdown: [{ label: 'Security Deposit & Escrow', amount: b.totalAmount }],
          amountDue: b.totalAmount,
          amountPaid: b.totalAmount,
          timeline: [
            { status: 'generated', note: 'Security deposit invoice generated automatically.' },
            { status: 'paid', note: 'Security deposit paid successfully via Razorpay.' }
          ]
        });

        const newPay = await Payment.create({
          type: 'security_deposit',
          tenant: primaryTenant._id,
          property: b.property._id,
          lease: lease?._id,
          amount: b.totalAmount,
          amountPaid: b.totalAmount,
          paymentDate: b.paymentDate || b.updatedAt || new Date(),
          dueDate: b.startDate || new Date(),
          status: 'paid',
          paymentMethod: 'card',
          reference: ref,
          razorpayPaymentId: b.razorpayPaymentId,
          description: `Security deposit for ${b.property.name || 'Property'}`,
          bill: bill._id
        });

        bill.payment = newPay._id;
        await bill.save();

        try {
          const viewModel = buildInvoiceViewModel(bill, newPay);
          generateInvoicePDF(viewModel).then(async (pdfResult) => {
            if (pdfResult?.fileId) {
              bill.fileId = pdfResult.fileId;
              bill.invoiceUrl = `/api/files/download/${pdfResult.fileId}`;
              await bill.save();
              newPay.fileId = pdfResult.fileId;
              newPay.invoiceUrl = `/api/files/download/${pdfResult.fileId}`;
              await newPay.save();
            }
          }).catch(() => {});
        } catch (_) {}
      }
    }
  } catch (healErr) {
    logger.warn(`[getMyPayments] Self-heal check non-fatal warning: ${healErr.message}`);
  }

  const filter = { tenant: { $in: tenantIds } };
  if (req.query.bill === 'null') {
    filter.$or = [
      { bill: null },
      { bill: { $exists: false } }
    ];
  }

  const payments = await Payment.find(filter)
    .sort({ paymentDate: -1, dueDate: -1, createdAt: -1 })
    .limit(100)
    .populate('lease', 'leaseNumber rentAmount')
    .populate('tenant', 'firstName lastName email')
    .populate('property', 'name address');

  const resolvedPayments = payments.map(p => resolveInvoiceUrl(p, req));
  res.status(200).json({ success: true, data: resolvedPayments });
});


import { normalizePagination } from '../utils/paginationHelper.js';

export const getAllPayments = asyncHandler(async (req, res) => {
  const { status, leaseId, tenantId, propertyId } = req.query;
  const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 10, maxLimit: 100 });
  const userId = getAuthenticatedUserId(req);

  const filter = {};
  if (status) filter.status = status;
  if (leaseId) filter.lease = leaseId;
  if (req.query.bill === 'null') {
    filter.$or = [
      { bill: null },
      { bill: { $exists: false } }
    ];
  }

  const reqUser = req.user;
  const isSuperAdmin = reqUser?.isSuperAdmin === true || reqUser?.role === 'super_admin';
  const isAdmin = isSuperAdmin || reqUser?.role === 'admin';
  const isManager = reqUser?.role === 'manager';
  const isTenant = isTenantRole(reqUser);

  // ══ ROLE-BASED ACCESS SCOPING (VULN-4E-04) ══
  if (isAdmin) {
    if (tenantId) filter.tenant = tenantId;
    if (propertyId) filter.property = propertyId;
  } else if (isManager) {
    const propIds = await getManagerPropertyIds(userId);
    if (propIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: [],
        pagination: { page, limit, total: 0, pages: 0 },
      });
    }
    if (propertyId) {
      if (!propIds.map(String).includes(String(propertyId))) {
        return res.status(200).json({
          success: true,
          data: [],
          pagination: { page, limit, total: 0, pages: 0 },
        });
      }
      filter.property = propertyId;
    } else {
      filter.property = { $in: propIds };
    }
    if (tenantId) filter.tenant = tenantId;
  } else if (isTenant) {
    // Tenant identity resolution: fail closed if no tenant document exists
    const { tenant } = await getAuthenticatedTenant(req);
    if (!tenant) {
      return res.status(200).json({
        success: true,
        data: [],
        pagination: { page, limit, total: 0, pages: 0 },
      });
    }

    // Strict personal scope: tenant can only query their own payments
    if (tenantId && String(tenantId) !== String(tenant._id)) {
      return res.status(200).json({
        success: true,
        data: [],
        pagination: { page, limit, total: 0, pages: 0 },
      });
    }

    filter.tenant = tenant._id;
    if (propertyId) filter.property = propertyId;
  } else if (reqUser?.role === 'technician') {
    throw new AppError('Forbidden: Technicians are not authorized to access payment records', 403);
  } else {
    throw new AppError('Forbidden: Access denied to payment records', 403);
  }

  const payments = await Payment.find(filter)
    .skip(skip)
    .limit(limit)
    .populate('lease', 'leaseNumber')
    .populate('tenant', 'firstName lastName email')
    .populate('property', 'name address');

  const total = await Payment.countDocuments(filter);

  const resolvedPayments = payments.map(p => resolveInvoiceUrl(p, req));
  res.status(200).json({
    success: true,
    data: resolvedPayments,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
});

export const getPaymentById = asyncHandler(async (req, res) => {
  const userId = getAuthenticatedUserId(req);
  const payment = await Payment.findById(req.params.id)
    .populate('lease')
    .populate('tenant')
    .populate('property');

  if (!payment) {
    throw new AppError('Payment not found', 404);
  }

  const reqUser = req.user;
  const isSuperAdmin = reqUser?.isSuperAdmin === true || reqUser?.role === 'super_admin';
  const isAdmin = isSuperAdmin || reqUser?.role === 'admin';

  if (isAdmin) {
    // Admin authorized
  } else if (reqUser?.role === 'manager') {
    const propIds = await getManagerPropertyIds(userId);
    const paymentPropId = payment.property?._id ? payment.property._id.toString() : payment.property?.toString();
    if (!paymentPropId || !propIds.map(String).includes(paymentPropId)) {
      throw new AppError('Forbidden: Access denied to this payment record', 403);
    }
  } else if (isTenantRole(reqUser)) {
    const { tenant } = await getAuthenticatedTenant(req);
    const paymentTenantId = payment.tenant?._id ? payment.tenant._id.toString() : (payment.tenant ? payment.tenant.toString() : '');
    if (!tenant || paymentTenantId !== String(tenant._id)) {
      throw new AppError('Forbidden: Access denied to this payment record', 403);
    }
  } else if (reqUser?.role === 'technician') {
    throw new AppError('Forbidden: Technicians are not authorized to access payment records', 403);
  } else {
    throw new AppError('Forbidden: Access denied to this payment record', 403);
  }

  res.status(200).json({
    success: true,
    data: resolveInvoiceUrl(payment, req),
  });
});

export const getPaymentInvoice = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const payment = await Payment.findById(id).populate('lease');
  if (!payment) throw new AppError('Payment not found', 404);

  // Authenticate ownership: enforce strict role-based access control
  const reqUser = req.user;
  const isSuperAdmin = reqUser?.isSuperAdmin === true || reqUser?.role === 'super_admin';
  const isAdmin = isSuperAdmin || reqUser?.role === 'admin';

  if (isAdmin) {
    // Admin authorized
  } else if (reqUser?.role === 'manager') {
    const userId = getAuthenticatedUserId(req);
    const propIds = await getManagerPropertyIds(userId);
    const paymentPropId = payment.property?._id ? payment.property._id.toString() : payment.property?.toString();
    if (!paymentPropId || !propIds.map(String).includes(paymentPropId)) {
      throw new AppError('Forbidden: Access denied to this invoice', 403);
    }
  } else if (isTenantRole(reqUser)) {
    const { tenant } = await getAuthenticatedTenant(req);
    const paymentTenantId = payment.tenant?._id ? payment.tenant._id.toString() : (payment.tenant ? payment.tenant.toString() : '');
    if (!tenant || paymentTenantId !== String(tenant._id)) {
      throw new AppError('Forbidden: Access denied to this invoice', 403);
    }
  } else if (reqUser?.role === 'technician') {
    throw new AppError('Forbidden: Technicians are not authorized to access invoices', 403);
  } else {
    throw new AppError('Forbidden: Access denied to this invoice', 403);
  }

  // 1. If payment has a linked bill, delegate to the Bill download flow
  if (payment.bill) {
    const Bill = (await import('../models/Bill.js')).default;
    const bill = await Bill.findById(payment.bill);
    if (!bill) throw new AppError('Linked bill not found', 404);
    if (!bill.fileId) throw new AppError('Invoice file metadata not generated yet', 404);
    
    req.params.fileId = bill.fileId.toString();
    return getSignedUrlForFile(req, res);
  }

  // 2. Generate legacy PDF invoice on the fly if not already done
  if (!payment.fileId) {
    const placeholderId = new mongoose.Types.ObjectId();
    // Try to claim the generation lock atomically
    const lockedPayment = await Payment.findOneAndUpdate(
      { _id: payment._id, fileId: { $exists: false } },
      { $set: { fileId: placeholderId } },
      { new: true }
    );

    if (lockedPayment && lockedPayment.fileId.toString() === placeholderId.toString()) {
      try {
        const tenant = await Tenant.findById(payment.tenant);
        const property = await Property.findById(payment.property);
        const pdfData = await generateInvoicePDF(payment, tenant, property, payment.lease);
        
        payment.fileId = pdfData.fileId;
        // Clean up legacy invoiceUrl to ensure signed URL security is enforced
        payment.invoiceUrl = undefined;
        await payment.save();
      } catch (err) {
        // Rollback on failure
        await Payment.updateOne({ _id: payment._id, fileId: placeholderId }, { $unset: { fileId: 1 } });
        throw err;
      }
    } else {
      // Wait for parallel generation to finish
      let pollCount = 0;
      let freshPayment = payment;
      while (pollCount < 10) {
        await new Promise(resolve => setTimeout(resolve, 500));
        freshPayment = await Payment.findById(payment._id);
        if (!freshPayment.fileId) {
          // Winning thread failed and rolled back the lock
          break;
        }
        if (freshPayment.fileId.toString() !== placeholderId.toString()) {
          break;
        }
        pollCount++;
      }
      
      if (!freshPayment.fileId || freshPayment.fileId.toString() === placeholderId.toString()) {
        throw new AppError('PDF generation timed out. Please try again.', 408);
      }
      payment.fileId = freshPayment.fileId;
    }
  }

  // 3. Return fresh short-lived signed URL
  req.params.fileId = payment.fileId.toString();
  return getSignedUrlForFile(req, res);
});

export const createPayment = asyncHandler(async (req, res) => {
  const { leaseId, tenantId, propertyId, amount, dueDate, paymentMethod, reference } =
    req.body;

  // Verify lease exists
  const lease = await Lease.findById(leaseId);
  if (!lease) {
    throw new AppError('Lease not found', 404);
  }

  const payment = await Payment.create({
    lease: leaseId,
    tenant: tenantId,
    property: propertyId,
    amount,
    dueDate,
    status: 'pending',
    paymentMethod,
    reference,
  });

  logger.info(`New payment created: ${payment._id}`);

  res.status(201).json({
    success: true,
    message: 'Payment created successfully',
    data: resolveInvoiceUrl(payment, req),
  });
});

export const recordPayment = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { amountPaid, paymentDate, paymentMethod, reference, offlineApprovalId } = req.body;

  // 1. Role verification: manager or admin required (defense-in-depth)
  const callerRole = req.user?.role;
  const isSuperAdmin = req.user?.isSuperAdmin === true || callerRole === 'super_admin';
  const isAdmin = isSuperAdmin || callerRole === 'admin';
  const isManager = callerRole === 'manager';

  if (!isAdmin && !isManager) {
    throw new AppError('Forbidden: Only managers and administrators can record manual payments', 403);
  }

  // If an offline recovery approval ID is provided, route through atomic offline recovery settlement
  if (offlineApprovalId) {
    const { executeOfflineRecoverySettlementAtomic } = await import('../services/offlineSettlementService.js');
    const recoveryResult = await executeOfflineRecoverySettlementAtomic({
      approvalId: offlineApprovalId,
      executorUser: req.user,
      expectedPaymentId: id,
    });
    return res.status(200).json({
      success: true,
      message: 'Offline payment recovery settled successfully via approved authorization',
      data: resolveInvoiceUrl(recoveryResult.payment, req),
    });
  }

  if (!id || !mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError('Payment not found', 404);
  }

  const payment = await Payment.findById(id);
  if (!payment) {
    throw new AppError('Payment not found', 404);
  }

  // 2. Ownership & Property Management Enforcement for Managers
  if (isManager && !isAdmin) {
    const managerId = (req.user?.userId || req.user?._id || req.user?.id || '').toString();
    let targetPropertyId = payment.property?._id || payment.property;

    if (!targetPropertyId && payment.lease) {
      const lease = await Lease.findById(payment.lease).select('property');
      if (lease) targetPropertyId = lease.property?._id || lease.property;
    }

    if (!targetPropertyId) {
      throw new AppError('Forbidden: Payment is not associated with an identifiable property', 403);
    }

    const isDirectPaymentOwner = Boolean(payment.owner && payment.owner.toString() === managerId);
    const isOwnerOrManager = await isManagerPropertyOwner(targetPropertyId, managerId);

    if (!isOwnerOrManager && !isDirectPaymentOwner) {
      throw new AppError('Forbidden: You are not authorized to record payments for this property', 403);
    }
  }

  if (payment.status === 'paid') {
    throw new AppError('Payment obligation has already been fully settled', 400);
  }

  const numAmountPaid = Number(amountPaid);
  if (!numAmountPaid || numAmountPaid <= 0) {
    throw new AppError('Payment amount must be greater than zero', 400);
  }

  // Validate exact unpaid balance using gross obligation (totalAmount || amount)
  const grossObligation = payment.totalAmount || payment.amount;
  const alreadyPaid = payment.amountPaid || 0;
  const unpaidBalance = Math.max(0, grossObligation - alreadyPaid);

  if (numAmountPaid > unpaidBalance) {
    throw new AppError(`Payment amount (₹${numAmountPaid}) exceeds outstanding balance (₹${unpaidBalance})`, 400);
  }

  // Receipt deduplication check: prevent duplicate receipt references
  if (reference && (payment.receipts || []).some((r) => r.reference && r.reference === reference)) {
    throw new AppError(`A receipt with reference "${reference}" is already recorded on this payment`, 409);
  }

  // Add receipt
  payment.receipts.push({
    amount: numAmountPaid,
    date: paymentDate || new Date(),
    method: paymentMethod || 'other',
    reference,
  });

  payment.amountPaid = alreadyPaid + numAmountPaid;

  // Update status based on gross obligation
  if (payment.amountPaid >= grossObligation) {
    payment.status = 'paid';
    payment.paymentDate = paymentDate || new Date();
    payment.paidAt = paymentDate || new Date();
  } else if (payment.amountPaid > 0) {
    payment.status = 'partially_paid';
  }

  await payment.save();

  if (payment.status === 'paid') {
    try {
      const breakdown = await calculatePaymentBreakdown(payment.rentAmount || payment.amount);
      const property = await Property.findById(payment.property);
      const managerId = payment.owner || property?.manager || property?.owner;

      await recordVerifiedRevenue({
        paymentId: payment._id,
        tenantId: payment.tenant,
        leaseId: payment.lease,
        propertyId: payment.property,
        managerId: managerId,
        rentAmount: payment.rentAmount || breakdown.rentAmount,
        platformFee: payment.platformFee !== undefined ? payment.platformFee : breakdown.platformFee,
        platformFeePercentage: payment.platformFeePercentage || breakdown.platformFeePercentage,
        platformTax: payment.taxAmount || breakdown.taxAmount,
        managerCommission: payment.managerCommission || breakdown.managerCommission,
        managerCommissionPercentage: breakdown.managerCommissionPercentage,
        managerGrossAmount: payment.managerGrossAmount || breakdown.managerGrossAmount,
        managerNetAmount: payment.managerNetAmount !== undefined ? payment.managerNetAmount : breakdown.managerNetAmount,
        platformRevenue: payment.platformRevenue !== undefined ? payment.platformRevenue : breakdown.platformRevenue,
        totalAmount: payment.totalAmount || breakdown.totalPayable,
        currency: payment.currency || 'INR',
        feePayer: payment.feePayer || breakdown.feePayer,
        razorpayOrderId: payment.razorpayOrderId,
        razorpayPaymentId: payment.razorpayPaymentId || reference,
        razorpaySignature: payment.razorpaySignature,
      });
    } catch (revErr) {
      logger.warn(`[PaymentRecord] Revenue recording non-fatal warning: ${revErr.message}`);
    }
  }

  if (payment.bill) {
    try {
      const { syncPaymentToBill } = await import('../services/billSyncService.js');
      await syncPaymentToBill(payment._id);
    } catch (syncErr) {
      logger.error(`Failed to sync payment ${payment._id} to bill: ${syncErr.message}`);
    }
  }

  if (['paid', 'partially_paid'].includes(payment.status)) {
    processPostPayment(payment).catch((error) => {
      logger.error(`Failed to process post-payment for ${payment._id}: ${error.message}`);
    });
  }

  logger.info(`Payment recorded: ${payment._id}`);

  res.status(200).json({
    success: true,
    message: 'Payment recorded successfully',
    data: resolveInvoiceUrl(payment, req),
  });
});

export const updatePaymentStatus = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  if (
    !['pending', 'partially_paid', 'paid', 'overdue', 'cancelled'].includes(status)
  ) {
    throw new AppError('Invalid status', 400);
  }

  const payment = await Payment.findByIdAndUpdate(id, { status }, { new: true });

  if (!payment) {
    throw new AppError('Payment not found', 404);
  }

  if (payment.bill) {
    try {
      const { syncPaymentToBill } = await import('../services/billSyncService.js');
      await syncPaymentToBill(payment._id);
    } catch (syncErr) {
      logger.error(`Failed to sync payment status change for ${payment._id}: ${syncErr.message}`);
    }
  }

  if (['paid', 'partially_paid'].includes(payment.status)) {
    processPostPayment(payment).catch((error) => {
      logger.error(`Failed to process post-payment for ${payment._id}: ${error.message}`);
    });
  }

  logger.info(`Payment status updated: ${payment._id} - ${status}`);

  res.status(200).json({
    success: true,
    message: 'Payment status updated successfully',
    data: resolveInvoiceUrl(payment, req),
  });
});

export const getPaymentStats = asyncHandler(async (req, res) => {
  const userId = getAuthenticatedUserId(req);
  let filter = {};

  if (req.user?.role === 'manager') {
    const propIds = await getManagerPropertyIds(userId);
    if (propIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          totalPayments: 0,
          paidPayments: 0,
          pendingPayments: 0,
          overduePayments: 0,
          totalCollected: 0,
          totalOutstanding: 0,
        },
      });
    }
    filter.property = { $in: propIds };
  }

  const now = new Date();

  const totalPayments = await Payment.countDocuments(filter);
  const paidPayments = await Payment.countDocuments({ ...filter, status: 'paid' });
  const pendingPayments = await Payment.countDocuments({
    ...filter,
    status: { $in: ['pending', 'partially_paid'] },
    $or: [
      { dueDate: { $gte: now } },
      { dueDate: { $exists: false } },
      { dueDate: null }
    ]
  });
  const overduePayments = await Payment.countDocuments({
    ...filter,
    $or: [
      { status: 'overdue' },
      { status: { $in: ['pending', 'partially_paid'] }, dueDate: { $lt: now } }
    ]
  });

  const totalCollectedAgg = await Payment.aggregate([
    { $match: { ...filter, status: { $in: ['paid', 'partially_paid'] } } },
    {
      $group: {
        _id: null,
        total: {
          $sum: {
            $cond: [
              { $eq: ['$status', 'paid'] },
              { $ifNull: ['$amountPaid', '$amount'] },
              { $ifNull: ['$amountPaid', 0] }
            ]
          }
        }
      }
    },
  ]);

  const totalOutstandingAgg = await Payment.aggregate([
    {
      $match: {
        ...filter,
        status: { $in: ['pending', 'partially_paid', 'overdue'] },
      },
    },
    {
      $group: {
        _id: null,
        total: {
          $sum: {
            $subtract: [
              { $ifNull: ['$amount', 0] },
              { $ifNull: ['$amountPaid', 0] }
            ]
          }
        },
      },
    },
  ]);

  const totalCollected = totalCollectedAgg[0]?.total || 0;
  const totalOutstanding = totalOutstandingAgg[0]?.total || 0;

  res.status(200).json({
    success: true,
    data: {
      totalPayments,
      paidPayments,
      pendingPayments,
      overduePayments,
      totalCollected,
      totalOutstanding,
    },
  });
});

/**
 * GET /api/payments/rent-summary
 * Single Source of Truth for Rent Payment calculation across the application.
 */
export const getRentPaymentSummary = asyncHandler(async (req, res) => {
  const { leaseId, billId, paymentId } = req.query;
  const { user, tenant } = await getAuthenticatedTenant(req);
  if (!user || !tenant) {
    throw new AppError('Tenant profile not found', 404);
  }
  const tenantId = String(tenant._id);
  let targetLease = null;

  if (billId) {
    let bill = null;
    if (mongoose.Types.ObjectId.isValid(billId)) {
      bill = await Bill.findById(billId).populate('lease property tenant');
    }
    if (!bill) {
      bill = await Bill.findOne({ billNumber: billId }).populate('lease property tenant');
    }
    if (!bill) {
      throw new AppError('Bill not found', 404);
    }
    const billTenantId = String(bill.tenant?._id || bill.tenant);
    if (billTenantId !== tenantId) {
      throw new AppError('Forbidden: Access denied to this bill', 403);
    }
    const unpaidBalance = Math.max(0, (bill.amountDue || 0) - (bill.amountPaid || 0));
    if (unpaidBalance <= 0 || bill.status === 'paid') {
      throw new AppError('This bill has already been settled', 400);
    }

    targetLease = bill.lease ? await Lease.findById(bill.lease).populate('property tenant') : null;
    const targetProperty = bill.property || targetLease?.property;

    const breakdown = await calculatePaymentBreakdown(unpaidBalance);
    return res.status(200).json({
      success: true,
      data: {
        billId: bill._id,
        billNumber: bill.billNumber,
        isBillPayment: true,
        canPayRent: false,
        leaseId: targetLease?._id || null,
        leaseNumber: targetLease?.leaseNumber || null,
        propertyId: targetProperty?._id || null,
        propertyName: targetProperty?.name || 'TMS Residence',
        tenantId: bill.tenant?._id || bill.tenant,
        monthlyRent: unpaidBalance,
        lateFee: 0,
        daysOverdue: 0,
        lateFeePerDay: 0,
        platformFee: breakdown.platformFee,
        platformFeePercentage: breakdown.platformFeePercentage || 1,
        taxAmount: breakdown.taxAmount || 0,
        totalDue: breakdown.totalPayable,
        currency: 'INR',
        status: bill.status || 'due',
        dueDate: bill.dueDate,
        isOverdue: bill.status === 'overdue' || (bill.dueDate && new Date(bill.dueDate) < new Date()),
        isDueToday: false,
        isUpcoming: false,
        isEstimate: false,
        autoPay: {
          enabled: false,
          status: 'disabled'
        }
      }
    });
  } else if (leaseId) {
    if (mongoose.Types.ObjectId.isValid(leaseId)) {
      targetLease = await Lease.findById(leaseId).populate('property tenant');
    }
    if (!targetLease) {
      targetLease = await Lease.findOne({ leaseNumber: leaseId }).populate('property tenant');
    }
    if (!targetLease) {
      throw new AppError('Lease not found', 404);
    }
    const isOwner = String(targetLease.tenant?._id || targetLease.tenant) === tenantId;
    if (!isOwner) {
      throw new AppError('Forbidden: Access denied to this lease', 403);
    }
    if (!canLeasePayRent(targetLease)) {
      throw new AppError('Lease is not active for rent payment', 400);
    }
  }

  // Authoritatively validate paymentId if supplied
  let targetPayment = null;
  if (paymentId) {
    if (mongoose.Types.ObjectId.isValid(paymentId)) {
      targetPayment = await Payment.findById(paymentId);
    }
    if (!targetPayment) {
      throw new AppError('Payment record not found', 404);
    }
    const isOwner = String(targetPayment.tenant) === tenantId;
    if (!isOwner) {
      throw new AppError('Forbidden: Access denied to this payment record', 403);
    }
    if (targetLease && String(targetPayment.lease) !== String(targetLease._id)) {
      throw new AppError('Forbidden: Payment record does not belong to the selected lease', 403);
    }
  }

  // If no explicit lease requested, find authoritative ACTIVE payable lease only for this tenant
  if (!targetLease) {
    targetLease = await Lease.findOne({
      tenant: tenant._id,
      status: 'active'
    }).sort({ createdAt: -1 }).populate('property tenant');
  }

  if (!targetLease || !canLeasePayRent(targetLease)) {
    throw new AppError('No active lease found for rent payment', 404);
  }

  const targetProperty = targetLease.property;
  const leasePayments = await Payment.find({ lease: targetLease._id }).sort({ dueDate: -1, createdAt: -1 });

  // Deterministic schedule & overdue calculation
  const schedule = calculateNextPaymentDue(targetLease, leasePayments, new Date());

  const rentAmount = schedule?.rentAmount ?? targetLease.rentAmount ?? 0;
  const lateFee = schedule?.lateFee ?? 0;
  const daysOverdue = schedule?.daysLate ?? 0;
  const lateFeePerDay = schedule?.lateFeePerDay ?? (targetLease.lateFeePerDay || 100);
  const status = schedule?.status || 'upcoming';
  const dueDate = schedule?.nextPaymentDueAt || targetLease.startDate;
  const paymentPeriodStart = schedule?.billingPeriodStart || targetLease.startDate;
  const paymentPeriodEnd = schedule?.billingPeriodEnd || null;

  // Base payable = Monthly Rent + Late Fee
  const basePayable = rentAmount + lateFee;
  const breakdown = await calculatePaymentBreakdown(basePayable);

  const platformFee = breakdown.platformFee;
  const platformFeePercentage = breakdown.platformFeePercentage || 1;
  const taxAmount = breakdown.taxAmount || 0;
  const totalDue = breakdown.totalPayable; // e.g. 15000 + 100 + 151 = 15251

  // Authoritative lease-specific AutoPay check
  const autoPayDoc = await AutoPay.findOne({
    tenant: tenant._id,
    lease: targetLease._id,
  });

  const isAutoPayActive = Boolean(autoPayDoc && autoPayDoc.status === 'active' && canLeasePayRent(targetLease));

  res.status(200).json({
    success: true,
    data: {
      leaseId: targetLease._id,
      leaseNumber: targetLease.leaseNumber,
      canPayRent: true,
      propertyId: targetProperty?._id || targetLease.property,
      propertyName: targetProperty?.name || 'TMS Residence',
      tenantId: targetLease.tenant?._id || targetLease.tenant,
      monthlyRent: rentAmount,
      lateFee,
      daysOverdue,
      lateFeePerDay,
      platformFee,
      platformFeePercentage,
      taxAmount,
      totalDue,
      currency: 'INR',
      status,
      dueDate,
      paymentPeriodStart,
      paymentPeriodEnd,
      isOverdue: schedule?.isOverdue ?? (status === 'overdue'),
      isDueToday: schedule?.isDueToday ?? (status === 'due'),
      isUpcoming: schedule?.isUpcoming ?? (status === 'upcoming'),
      isEstimate: schedule?.isEstimate ?? true,
      autoPay: {
        enabled: isAutoPayActive,
        status: isAutoPayActive ? 'active' : 'disabled'
      }
    }
  });
});

/**
 * POST /api/payments/create-order
 * Creates a server-authoritative Razorpay Order for rent payment.
 */
export const createRazorpayRentOrder = asyncHandler(async (req, res) => {
  const { leaseId, billId, paymentId } = req.body;
  const { user, tenant } = await getAuthenticatedTenant(req);
  if (!user || !tenant) {
    throw new AppError('Tenant profile not found', 404);
  }
  const tenantId = String(tenant._id);

  let targetLease = null;
  let targetBill = null;
  let targetPayment = null;
  let basePayable = 0;
  let rentAmount = 0;
  let lateFee = 0;
  let daysOverdue = 0;

  if (billId) {
    if (mongoose.Types.ObjectId.isValid(billId)) {
      targetBill = await Bill.findById(billId).populate('lease property tenant');
    }
    if (!targetBill) {
      targetBill = await Bill.findOne({ billNumber: billId }).populate('lease property tenant');
    }
    if (!targetBill) {
      throw new AppError('Bill not found', 404);
    }
    const billTenantId = String(targetBill.tenant?._id || targetBill.tenant);
    if (billTenantId !== tenantId) {
      throw new AppError('Forbidden: Access denied to this bill', 403);
    }
    const unpaidBillBalance = Math.max(0, (targetBill.amountDue || 0) - (targetBill.amountPaid || 0));
    if (unpaidBillBalance <= 0 || targetBill.status === 'paid') {
      throw new AppError('This bill has already been settled', 400);
    }
    targetLease = targetBill.lease ? await Lease.findById(targetBill.lease).populate('property tenant') : null;
    basePayable = unpaidBillBalance;
  } else if (paymentId) {
    targetPayment = await Payment.findById(paymentId);
    if (!targetPayment) throw new AppError('Payment record not found', 404);
    if (String(targetPayment.tenant) !== tenantId) {
      throw new AppError('Forbidden: Access denied to this payment record', 403);
    }
    const unpaidBalance = Math.max(0, (targetPayment.amount || 0) - (targetPayment.amountPaid || 0));
    if (unpaidBalance <= 0 || targetPayment.status === 'paid') {
      throw new AppError('This payment obligation has already been settled', 400);
    }
    targetLease = targetPayment.lease ? await Lease.findById(targetPayment.lease).populate('property tenant') : null;
    basePayable = unpaidBalance;
  } else {
    // Normal monthly rent payment: REQUIRES an active, payable lease
    if (leaseId) {
      if (mongoose.Types.ObjectId.isValid(leaseId)) {
        targetLease = await Lease.findById(leaseId).populate('property tenant');
      }
      if (!targetLease) {
        targetLease = await Lease.findOne({ leaseNumber: leaseId }).populate('property tenant');
      }
      if (!targetLease) {
        throw new AppError('Lease not found', 404);
      }
      const isOwner = String(targetLease.tenant?._id || targetLease.tenant) === tenantId;
      if (!isOwner) {
        throw new AppError('Forbidden: Access denied to this lease', 403);
      }
      if (!canLeasePayRent(targetLease)) {
        throw new AppError('Lease is not active for rent payment', 400);
      }
    } else {
      // Find active payable lease for this single tenant
      targetLease = await Lease.findOne({
        tenant: tenant._id,
        status: 'active'
      }).sort({ createdAt: -1 }).populate('property tenant');

      if (!targetLease || !canLeasePayRent(targetLease)) {
        throw new AppError('No active lease found for rent payment', 404);
      }
    }

    // Calculate authoritative total from server — never trust client amounts
    const leasePayments = await Payment.find({ lease: targetLease._id }).sort({ dueDate: -1, createdAt: -1 });
    const schedule = calculateNextPaymentDue(targetLease, leasePayments, new Date());

    rentAmount = schedule?.rentAmount ?? targetLease.rentAmount ?? 0;
    lateFee = schedule?.lateFee ?? 0;
    daysOverdue = schedule?.daysLate ?? 0;
    basePayable = rentAmount + lateFee;
  }

  const breakdown = await calculatePaymentBreakdown(basePayable);
  const totalDue = breakdown.totalPayable;
  const amountInPaise = Math.round(totalDue * 100);

  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();

  // Pre-call Checkout Intent Claim and Deterministic Receipt Derivation
  const { claimCheckoutAttempt, bindGatewayOrderToCheckoutAtomic } = await import('../services/checkoutBindingService.js');
  const targetId = targetPayment?._id || targetBill?._id || targetLease?._id;
  const targetType = targetPayment ? 'payment' : (targetBill ? 'bill' : 'lease');
  const periodEpochSec = Math.floor(Date.now() / 1000);

  const claim = await claimCheckoutAttempt({
    targetId,
    targetType,
    tenantId,
    expectedAmountPaise: amountInPaise,
    periodEpochSec,
  });

  // If already bound to an active order for this checkout session, reuse it idempotently
  if (claim.alreadyBound && claim.activeOrderId) {
    logger.info(`[Razorpay Rent] Idempotently returning existing bound order ${claim.activeOrderId} for session ${claim.sessionId || targetId}`);
    return res.status(200).json({
      success: true,
      data: {
        orderId: claim.activeOrderId,
        keyId: isMockPaymentsEnabled() ? 'mock_key_staging' : keyId,
        amount: amountInPaise,
        currency: 'INR',
        leaseId: targetLease?._id || null,
        billId: targetBill?._id || null,
        totalDue,
        receipt: claim.activeReceiptId,
        isMock: isMockPaymentsEnabled(),
        breakdown: {
          basePayable,
          monthlyRent: rentAmount,
          lateFee,
          daysOverdue,
          platformFee: breakdown.platformFee,
          taxAmount: breakdown.taxAmount || 0,
          totalDue,
        },
      },
    });
  }

  let razorpayOrderId = null;

  // Staging / Test Mock Mode: ZERO external network or SDK calls
  if (isMockPaymentsEnabled()) {
    const mockOrder = createMockRentOrder({
      amountInPaise,
      receiptId: claim.receiptId,
      notes: {
        leaseId: targetLease ? String(targetLease._id) : '',
        propertyId: String(targetLease?.property?._id || targetLease?.property || targetBill?.property || ''),
        tenantId: String(targetLease?.tenant?._id || targetLease?.tenant || targetBill?.tenant || ''),
        billId: targetBill ? String(targetBill._id) : '',
        paymentId: targetPayment ? String(targetPayment._id) : '',
        paymentType: targetBill ? 'bill' : (targetPayment ? 'debt_settlement' : 'rent'),
        monthlyRent: String(rentAmount || basePayable),
        lateFee: String(lateFee),
        daysOverdue: String(daysOverdue),
        platformFee: String(breakdown.platformFee),
        totalDue: String(totalDue),
      },
    });

    razorpayOrderId = mockOrder.id;

    await bindGatewayOrderToCheckoutAtomic({
      sessionId: claim.sessionId,
      attempt: claim.attempt,
      workerId: claim.workerId,
      razorpayOrderId: mockOrder.id,
      receiptId: claim.receiptId,
      paymentId: targetPayment?._id,
    });

    return res.status(201).json({
      success: true,
      data: {
        orderId: razorpayOrderId,
        keyId: 'mock_key_staging',
        amount: amountInPaise,
        currency: 'INR',
        leaseId: targetLease?._id || null,
        billId: targetBill?._id || null,
        totalDue,
        receipt: claim.receiptId,
        isMock: true,
        breakdown: {
          basePayable,
          monthlyRent: rentAmount,
          lateFee,
          daysOverdue,
          platformFee: breakdown.platformFee,
          taxAmount: breakdown.taxAmount || 0,
          totalDue,
        },
      },
    });
  }

  // Live Gateway Order Creation (Mock Disabled)
  try {
    const rzp = getRazorpayClient();
    const order = await rzp.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: claim.receiptId, // Strictly <= 40 chars deterministic ID
      notes: {
        leaseId: targetLease ? String(targetLease._id) : '',
        propertyId: String(targetLease?.property?._id || targetLease?.property || targetBill?.property || ''),
        tenantId: String(targetLease?.tenant?._id || targetLease?.tenant || targetBill?.tenant || ''),
        billId: targetBill ? String(targetBill._id) : '',
        paymentId: targetPayment ? String(targetPayment._id) : '',
        paymentType: targetBill ? 'bill' : (targetPayment ? 'debt_settlement' : 'rent'),
        monthlyRent: String(rentAmount || basePayable),
        lateFee: String(lateFee),
        daysOverdue: String(daysOverdue),
        platformFee: String(breakdown.platformFee),
        totalDue: String(totalDue),
      },
    });
    razorpayOrderId = order.id;
    logger.info(`[Razorpay Rent] Created order ${razorpayOrderId} for amount ${amountInPaise} paise (Receipt: ${claim.receiptId})`);

    // Atomically bind order to CheckoutSession and Payment
    await bindGatewayOrderToCheckoutAtomic({
      sessionId: claim.sessionId,
      attempt: claim.attempt,
      workerId: claim.workerId,
      razorpayOrderId: order.id,
      receiptId: claim.receiptId,
      paymentId: targetPayment?._id,
    });
  } catch (rzpErr) {
    const errMsg = rzpErr.description || rzpErr.error?.description || rzpErr.message || JSON.stringify(rzpErr);
    logger.error(`[Razorpay Rent] API order creation or binding failed: ${errMsg}`);
    throw new AppError(`Razorpay API order creation failed: ${errMsg}`, rzpErr.statusCode || 400);
  }

  res.status(201).json({
    success: true,
    data: {
      orderId: razorpayOrderId,
      keyId: keyId,
      amount: amountInPaise,
      currency: 'INR',
      leaseId: targetLease?._id || null,
      billId: targetBill?._id || null,
      totalDue,
      breakdown: {
        basePayable,
        monthlyRent: rentAmount,
        lateFee,
        daysOverdue,
        platformFee: breakdown.platformFee,
        taxAmount: breakdown.taxAmount || 0,
        totalDue
      }
    }
  });
});

/**
 * POST /api/payments/verify-razorpay
 * Cryptographically verifies Razorpay payment and marks lease payment as paid.
 */
export const verifyRazorpayRentPayment = asyncHandler(async (req, res) => {
  const { leaseId, billId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;
  const { user, tenant } = await getAuthenticatedTenant(req);
  if (!user || !tenant) {
    throw new AppError('Tenant profile not found for payment verification', 404);
  }
  const tenantId = String(tenant._id);

  let targetLease = null;
  let targetBill = null;

  if (billId) {
    if (mongoose.Types.ObjectId.isValid(billId)) {
      targetBill = await Bill.findById(billId).populate('lease property tenant');
    }
    if (!targetBill) {
      targetBill = await Bill.findOne({ billNumber: billId }).populate('lease property tenant');
    }
    if (!targetBill) {
      throw new AppError('Bill not found for payment verification', 404);
    }
    const billTenantId = String(targetBill.tenant?._id || targetBill.tenant);
    if (billTenantId !== tenantId) {
      throw new AppError('Forbidden: Access denied to this bill', 403);
    }
    if (targetBill.status === 'paid') {
      throw new AppError('This bill has already been settled', 400);
    }
    targetLease = targetBill.lease ? await Lease.findById(targetBill.lease).populate('property tenant') : null;
  } else {
    // Rent payment: MUST verify active lease
    if (leaseId) {
      if (mongoose.Types.ObjectId.isValid(leaseId)) {
        targetLease = await Lease.findById(leaseId).populate('property tenant');
      }
      if (!targetLease) {
        targetLease = await Lease.findOne({ leaseNumber: leaseId }).populate('property tenant');
      }
      if (!targetLease) {
        throw new AppError('Lease not found for payment verification', 404);
      }
      const isOwner = String(targetLease.tenant?._id || targetLease.tenant) === tenantId;
      if (!isOwner) {
        throw new AppError('Forbidden: Access denied to this lease', 403);
      }
    } else {
      targetLease = await Lease.findOne({
        tenant: tenant._id,
        status: 'active'
      }).sort({ createdAt: -1 }).populate('property tenant');

      if (!targetLease) {
        throw new AppError('Lease not found for payment verification', 404);
      }
    }

    // GATE 2 (RACE CONDITION DEFENSE):
    // Lease must STILL be active and payable at verification time!
    if (!canLeasePayRent(targetLease)) {
      throw new AppError('Lease has expired or move-out has been finalized. Rent payment cannot be completed.', 400);
    }
  }

  if (isMockPaymentsEnabled()) {
    if (!razorpaySignature || !razorpayOrderId || !razorpayPaymentId) {
      throw new AppError('Missing Razorpay verification parameters (signature, orderId, paymentId)', 400);
    }
    const isMockSigValid = verifyMockSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature);
    if (!isMockSigValid) {
      logger.error(`[Mock Rent] Invalid mock signature for order ${razorpayOrderId}`);
      throw new AppError('Payment signature verification failed. Invalid transaction signature.', 400);
    }
  } else {
    // SEC-02: Require configured server-side RAZORPAY_KEY_SECRET. Never fallback to hardcoded test secrets.
    const keySecret = (req.razorpaySecret || process.env.RAZORPAY_KEY_SECRET || '').trim();
    if (!keySecret) {
      logger.error('[Razorpay Rent] Missing RAZORPAY_KEY_SECRET on server during live payment verification');
      throw new AppError('Razorpay payment gateway credentials not configured (RAZORPAY_KEY_SECRET missing)', 503);
    }

    // Strict HMAC SHA-256 signature verification
    if (!razorpaySignature || !razorpayOrderId || !razorpayPaymentId) {
      throw new AppError('Missing Razorpay verification parameters (signature, orderId, paymentId)', 400);
    }

    const cleanSig = String(razorpaySignature).trim();
    if (!/^[a-f0-9]{64}$/i.test(cleanSig)) {
      logger.error(`[Razorpay Rent] Malformed signature format for order ${razorpayOrderId}`);
      throw new AppError('Payment signature verification failed. Invalid transaction signature format.', 400);
    }

    const hmac = crypto.createHmac('sha256', keySecret);
    hmac.update(`${razorpayOrderId}|${razorpayPaymentId}`);
    const generatedSignature = hmac.digest('hex');

    const genSigBuffer = Buffer.from(generatedSignature.toLowerCase(), 'utf8');
    const clientSigBuffer = Buffer.from(cleanSig.toLowerCase(), 'utf8');

    if (genSigBuffer.length !== clientSigBuffer.length || !crypto.timingSafeEqual(genSigBuffer, clientSigBuffer)) {
      logger.error(`[Razorpay Rent] Signature mismatch for order ${razorpayOrderId}`);
      throw new AppError('Payment signature verification failed. Invalid transaction signature.', 400);
    }
  }

  // 1. Gateway Order Binding Verification
  // Verify that the razorpayOrderId is bound to an active CheckoutSession or existing Payment for this tenant and obligation
  const session = await CheckoutSession.findOne({ activeOrderId: razorpayOrderId });
  const targetEntityId = targetBill ? String(targetBill._id) : String(targetLease._id);

  if (session) {
    if (String(session.tenantId) !== tenantId || String(session.targetId) !== targetEntityId) {
      logger.warn(`[Razorpay Rent] Forbidden: Order ${razorpayOrderId} belongs to session ${session._id} for tenant ${session.tenantId}, expected tenant ${tenantId}`);
      throw new AppError('Razorpay order does not belong to this tenant or obligation', 403);
    }
  } else {
    // If no CheckoutSession exists (e.g. legacy/offline order), verify existing Payment record
    const existingOrderPayment = await Payment.findOne({ razorpayOrderId });
    if (existingOrderPayment) {
      if (String(existingOrderPayment.tenant) !== tenantId) {
        logger.warn(`[Razorpay Rent] Forbidden: Order ${razorpayOrderId} belongs to tenant ${existingOrderPayment.tenant}, expected tenant ${tenantId}`);
        throw new AppError('Razorpay order does not belong to this tenant', 403);
      }
    } else {
      // Order ID is completely unbound to any local session or payment
      logger.warn(`[Razorpay Rent] Unbound order ${razorpayOrderId}: no matching CheckoutSession or Payment found`);
      throw new AppError('Razorpay order is not bound to a valid checkout session or obligation', 400);
    }
  }

  // 2. Idempotent Replay Protection: never reset settled or refunded financial values
  const existingSettledPayment = await Payment.findOne({
    $or: [{ razorpayPaymentId }, { reference: razorpayPaymentId }],
  });
  if (existingSettledPayment && ['paid', 'partially_refunded', 'refunded'].includes(existingSettledPayment.status)) {
    logger.info(`[Razorpay Rent] Idempotent replay: Payment ${existingSettledPayment._id} is already in status "${existingSettledPayment.status}". Returning durable record without resetting ledger.`);
    return res.status(200).json({
      success: true,
      data: {
        payment: resolveInvoiceUrl(existingSettledPayment, req),
        bill: targetBill,
        totalPaid: existingSettledPayment.amountPaid,
        status: existingSettledPayment.status,
        alreadySettled: true,
      },
      message: 'Payment already verified and settled',
    });
  }

  // 3. Compute Authoritative Server Financial Breakdown
  let remainingBalance = 0;
  let rentAmount = 0;
  let lateFee = 0;
  let daysOverdue = 0;
  let basePayable = 0;
  let schedule = null;
  let breakdown = null;
  let totalDue = 0;
  let expectedPaise = 0;

  if (targetBill) {
    remainingBalance = Math.max(0, (targetBill.amountDue || 0) - (targetBill.amountPaid || 0));
    breakdown = await calculatePaymentBreakdown(remainingBalance);
    totalDue = breakdown.totalPayable;
    expectedPaise = Math.round(totalDue * 100);
  } else {
    const leasePayments = await Payment.find({ lease: targetLease._id }).sort({ dueDate: -1, createdAt: -1 });
    schedule = calculateNextPaymentDue(targetLease, leasePayments, new Date());
    rentAmount = schedule?.rentAmount ?? targetLease.rentAmount ?? 0;
    lateFee = schedule?.lateFee ?? 0;
    daysOverdue = schedule?.daysLate ?? 0;
    basePayable = rentAmount + lateFee;
    breakdown = await calculatePaymentBreakdown(basePayable);
    totalDue = breakdown.totalPayable;
    expectedPaise = Math.round(totalDue * 100);
  }

  // Fail-fast sanity check if client submitted conflicting parameter overrides
  if (req.body.amountInPaise !== undefined && Number(req.body.amountInPaise) !== expectedPaise) {
    throw new AppError(`Payment amount mismatch: expected ${expectedPaise} paise, received ${req.body.amountInPaise} paise`, 400);
  }
  if (req.body.currency && req.body.currency.toUpperCase() !== 'INR') {
    throw new AppError(`Invalid payment currency: expected INR, received ${req.body.currency}`, 400);
  }

  // 4. Establish Actual Gateway Status Exclusively From Trusted Gateway Entity
  // Client request-body `providerStatus` is STRICTLY UNTRUSTED and NEVER USED to determine capture status.
  // Missing status is NEVER defaulted to captured.
  let gatewayPayment = null;
  if (isMockPaymentsEnabled()) {
    gatewayPayment = verifyMockPayment({
      orderId: razorpayOrderId,
      paymentId: razorpayPaymentId,
      expectedAmountPaise: expectedPaise,
      expectedCurrency: 'INR',
    });
  } else {
    const rzp = req.razorpayClient || getRazorpayClient();
    try {
      gatewayPayment = await rzp.payments.fetch(razorpayPaymentId);
    } catch (fetchErr) {
      logger.error(`[Razorpay Rent] Gateway verification unavailable for payment ${razorpayPaymentId}: ${fetchErr.message}`);
      throw new AppError(`Gateway verification unavailable: unable to fetch payment entity for ${razorpayPaymentId}`, 502);
    }
  }

  if (!gatewayPayment) {
    logger.error(`[Razorpay Rent] Gateway returned null payment entity for ${razorpayPaymentId}`);
    throw new AppError('Gateway verification failed: payment record not found on gateway', 400);
  }

  // Strictly validate payment identifier from gateway entity
  if (gatewayPayment.id !== razorpayPaymentId) {
    logger.error(`[Razorpay Rent] Gateway entity paymentId mismatch: expected ${razorpayPaymentId}, got ${gatewayPayment.id}`);
    throw new AppError('Gateway verification failed: payment identifier mismatch', 400);
  }

  // Strictly validate order identifier from gateway entity
  if (gatewayPayment.order_id !== razorpayOrderId) {
    logger.error(`[Razorpay Rent] Gateway entity orderId mismatch: expected ${razorpayOrderId}, got ${gatewayPayment.order_id}`);
    throw new AppError('Gateway verification failed: order identifier mismatch between gateway entity and request', 400);
  }

  // Strictly validate currency from gateway entity
  const gatewayCurrency = (gatewayPayment.currency || '').toUpperCase();
  if (gatewayCurrency !== 'INR') {
    logger.error(`[Razorpay Rent] Invalid payment currency reported by gateway: ${gatewayCurrency}`);
    throw new AppError(`Invalid payment currency: expected INR, gateway reports ${gatewayCurrency}`, 400);
  }

  // Strictly validate amount in paise from gateway entity
  if (Number(gatewayPayment.amount) !== expectedPaise) {
    logger.error(`[Razorpay Rent] Gateway payment amount mismatch: expected ${expectedPaise} paise, gateway reports ${gatewayPayment.amount} paise`);
    throw new AppError(`Gateway payment amount mismatch: expected ${expectedPaise} paise, gateway reports ${gatewayPayment.amount} paise`, 400);
  }

  // Establish actual gateway status from trusted gateway entity ONLY
  const gatewayStatus = (gatewayPayment.status || '').toLowerCase();
  if (!['captured', 'authorized'].includes(gatewayStatus)) {
    logger.warn(`[Razorpay Rent] Gateway payment status unverifiable or non-payable: "${gatewayStatus}"`);
    throw new AppError(`Gateway payment verification failed: payment status is "${gatewayStatus || 'unknown'}"`, 400);
  }

  const isCaptured = gatewayStatus === 'captured';
  const providerStatus = gatewayStatus;

  // Handle Bill Settlement Payment
  if (targetBill) {
    if (!isCaptured) {
      // Payment is authorized but uncaptured: do NOT settle bill or record revenue
      const payment = await Payment.create({
        type: targetBill.type || 'bill',
        lease: targetBill.lease,
        tenant: targetBill.tenant?._id || targetBill.tenant,
        property: targetBill.property?._id || targetBill.property,
        bill: targetBill._id,
        amount: remainingBalance,
        amountPaid: 0,
        platformFee: breakdown.platformFee,
        taxAmount: breakdown.taxAmount || 0,
        totalAmount: totalDue,
        totalDue,
        status: 'pending',
        dueDate: targetBill.dueDate,
        paymentMethod: 'card',
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        providerStatus: 'authorized',
        reference: razorpayPaymentId,
        notes: `Bill payment authorized via Razorpay (Ref: ${razorpayPaymentId}). Awaiting capture confirmation.`
      });

      targetBill.payment = payment._id;
      targetBill.timeline.push({
        status: 'authorized',
        note: `Payment authorized for ₹${totalDue} via Razorpay (Ref: ${razorpayPaymentId}). Capture pending.`,
        timestamp: new Date()
      });
      await targetBill.save();

      logger.info(`[Razorpay Rent] Bill payment authorized but uncaptured: paymentId=${payment._id}. Settlement deferred.`);

      return res.status(200).json({
        success: true,
        data: {
          payment: resolveInvoiceUrl(payment, req),
          bill: targetBill,
          totalPaid: 0,
          status: 'pending',
          providerStatus: 'authorized',
          settled: false,
        },
        message: 'Payment authorized at gateway. Settlement deferred until capture confirmation.'
      });
    }

    targetBill.status = 'paid';
    targetBill.amountPaid = targetBill.amountDue;
    targetBill.timeline.push({
      status: 'paid',
      note: `Paid ₹${totalDue} via Razorpay (Ref: ${razorpayPaymentId}).`,
      timestamp: new Date()
    });

    const payment = await Payment.create({
      type: targetBill.type || 'bill',
      lease: targetBill.lease,
      tenant: targetBill.tenant?._id || targetBill.tenant,
      property: targetBill.property?._id || targetBill.property,
      bill: targetBill._id,
      amount: remainingBalance,
      amountPaid: totalDue,
      platformFee: breakdown.platformFee,
      taxAmount: breakdown.taxAmount || 0,
      totalAmount: totalDue,
      totalDue,
      status: 'paid',
      paidAt: new Date(),
      paymentDate: new Date(),
      dueDate: targetBill.dueDate,
      paymentMethod: 'card',
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      providerStatus: 'captured',
      reference: razorpayPaymentId,
      notes: `Bill settlement payment for ${targetBill.billNumber} via Razorpay`
    });

    targetBill.payment = payment._id;
    await targetBill.save();

    await recordVerifiedRevenue({
      paymentId: payment._id,
      amount: totalDue,
      platformFee: breakdown.platformFee,
      taxAmount: breakdown.taxAmount,
      currency: 'INR',
      paymentMethod: 'card',
      razorpayOrderId,
      razorpayPaymentId,
      leaseId: targetBill.lease,
      propertyId: targetBill.property?._id || targetBill.property,
      tenantId: targetBill.tenant?._id || targetBill.tenant
    });

    return res.status(200).json({
      success: true,
      data: {
        payment: resolveInvoiceUrl(payment, req),
        bill: targetBill,
        totalPaid: totalDue,
        status: 'paid',
        providerStatus: 'captured',
        settled: true,
      },
      message: 'Bill payment verified and marked paid successfully'
    });
  }

  // Handle Rent Payment
  const BillModel = mongoose.model('Bill');
  const billNumber = `BILL-RENT-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;

  const breakdownItems = [{ label: 'Monthly Rent', amount: rentAmount }];
  if (lateFee > 0) {
    breakdownItems.push({ label: `Late Fee (${daysOverdue} days overdue)`, amount: lateFee });
  }
  if (breakdown.platformFee > 0) {
    breakdownItems.push({ label: 'TMS Platform Fee', amount: breakdown.platformFee });
  }


  if (!isCaptured) {
    // Payment is authorized but uncaptured: do NOT mark paid or record revenue
    const bill = await BillModel.create({
      billNumber,
      type: 'rent',
      lease: targetLease._id,
      tenant: targetLease.tenant?._id || targetLease.tenant,
      property: targetLease.property?._id || targetLease.property,
      status: 'due',
      dueDate: schedule?.nextPaymentDueAt || new Date(),
      billingPeriodStart: schedule?.billingPeriodStart || targetLease.startDate,
      billingPeriodEnd: schedule?.billingPeriodEnd || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      breakdown: breakdownItems,
      amountDue: totalDue,
      amountPaid: 0,
      lateFeeApplied: lateFee > 0,
      timeline: [
        { status: 'generated', note: 'Rent invoice generated automatically.' },
        { status: 'authorized', note: `Payment authorized for ₹${totalDue} via Razorpay (Ref: ${razorpayPaymentId}). Capture pending.` }
      ]
    });

    let payment = await Payment.findOne({
      lease: targetLease._id,
      status: { $in: ['pending', 'overdue', 'partially_paid', 'generated'] }
    });

    if (payment) {
      payment.status = 'pending';
      payment.amount = rentAmount;
      payment.amountPaid = 0;
      payment.rentAmount = rentAmount;
      payment.lateFee = lateFee;
      payment.lateFeeApplied = lateFee > 0;
      payment.daysLate = daysOverdue;
      payment.platformFee = breakdown.platformFee;
      payment.taxAmount = breakdown.taxAmount || 0;
      payment.totalAmount = totalDue;
      payment.totalDue = totalDue;
      payment.paymentMethod = 'card';
      payment.razorpayOrderId = razorpayOrderId;
      payment.razorpayPaymentId = razorpayPaymentId;
      payment.razorpaySignature = razorpaySignature;
      payment.providerStatus = 'authorized';
      payment.reference = razorpayPaymentId;
      if (!payment.bill) payment.bill = bill._id;
      await payment.save();
    } else {
      payment = await Payment.create({
        type: 'rent',
        lease: targetLease._id,
        tenant: targetLease.tenant?._id || targetLease.tenant,
        property: targetLease.property?._id || targetLease.property,
        amount: rentAmount,
        amountPaid: 0,
        rentAmount,
        lateFee,
        lateFeeApplied: lateFee > 0,
        daysLate: daysOverdue,
        platformFee: breakdown.platformFee,
        taxAmount: breakdown.taxAmount || 0,
        totalAmount: totalDue,
        totalDue,
        status: 'pending',
        dueDate: schedule?.nextPaymentDueAt || new Date(),
        paymentMethod: 'card',
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        providerStatus: 'authorized',
        reference: razorpayPaymentId,
        bill: bill._id
      });
    }

    bill.payment = payment._id;
    await bill.save();

    logger.info(`[Razorpay Rent] Rent payment authorized but uncaptured: paymentId=${payment._id}. Settlement deferred.`);

    return res.status(200).json({
      success: true,
      message: 'Payment authorized at gateway. Settlement deferred until capture confirmation.',
      data: {
        payment: resolveInvoiceUrl(payment, req),
        bill,
        totalPaid: 0,
        status: 'pending',
        providerStatus: 'authorized',
        settled: false,
      }
    });
  }

  const bill = await BillModel.create({
    billNumber,
    type: 'rent',
    lease: targetLease._id,
    tenant: targetLease.tenant?._id || targetLease.tenant,
    property: targetLease.property?._id || targetLease.property,
    status: 'paid',
    dueDate: schedule?.nextPaymentDueAt || new Date(),
    billingPeriodStart: schedule?.billingPeriodStart || targetLease.startDate,
    billingPeriodEnd: schedule?.billingPeriodEnd || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    breakdown: breakdownItems,
    amountDue: totalDue,
    amountPaid: totalDue,
    lateFeeApplied: lateFee > 0,
    timeline: [
      { status: 'generated', note: 'Rent invoice generated automatically.' },
      { status: 'paid', note: `Paid ₹${totalDue} via Razorpay (Ref: ${razorpayPaymentId}).` }
    ]
  });

  // Find or create Payment record
  let payment = await Payment.findOne({
    lease: targetLease._id,
    status: { $in: ['pending', 'overdue', 'partially_paid', 'generated'] }
  });

  if (payment) {
    payment.status = 'paid';
    payment.amount = rentAmount;
    payment.amountPaid = totalDue;
    payment.rentAmount = rentAmount;
    payment.lateFee = lateFee;
    payment.lateFeeApplied = lateFee > 0;
    payment.daysLate = daysOverdue;
    payment.platformFee = breakdown.platformFee;
    payment.taxAmount = breakdown.taxAmount || 0;
    payment.totalAmount = totalDue;
    payment.totalDue = totalDue;
    payment.paidAt = new Date();
    payment.paymentDate = new Date();
    payment.paymentMethod = 'card';
    payment.razorpayOrderId = razorpayOrderId;
    payment.razorpayPaymentId = razorpayPaymentId;
    payment.razorpaySignature = razorpaySignature;
    payment.providerStatus = 'captured';
    payment.reference = razorpayPaymentId;
    if (!payment.bill) payment.bill = bill._id;
    await payment.save();
  } else {
    payment = await Payment.create({
      type: 'rent',
      lease: targetLease._id,
      tenant: targetLease.tenant?._id || targetLease.tenant,
      property: targetLease.property?._id || targetLease.property,
      amount: rentAmount,
      amountPaid: totalDue,
      rentAmount,
      lateFee,
      lateFeeApplied: lateFee > 0,
      daysLate: daysOverdue,
      platformFee: breakdown.platformFee,
      taxAmount: breakdown.taxAmount || 0,
      totalAmount: totalDue,
      totalDue,
      status: 'paid',
      paidAt: new Date(),
      paymentDate: new Date(),
      dueDate: schedule?.nextPaymentDueAt || new Date(),
      paymentMethod: 'card',
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      providerStatus: 'captured',
      reference: razorpayPaymentId,
      bill: bill._id
    });
  }

  bill.payment = payment._id;
  await bill.save();

  // Ledger entry
  try {
    const propertyObj = await Property.findById(targetLease.property?._id || targetLease.property);
    const managerId = targetLease.createdBy || propertyObj?.manager || propertyObj?.owner;
    await recordVerifiedRevenue({
      paymentId: payment._id,
      tenantId: targetLease.tenant?._id || targetLease.tenant,
      leaseId: targetLease._id,
      propertyId: targetLease.property?._id || targetLease.property,
      managerId,
      rentAmount,
      platformFee: breakdown.platformFee,
      platformFeePercentage: breakdown.platformFeePercentage,
      platformTax: breakdown.taxAmount,
      managerCommission: breakdown.managerCommission,
      managerGrossAmount: breakdown.managerGrossAmount,
      managerNetAmount: breakdown.managerNetAmount,
      platformRevenue: breakdown.platformRevenue,
      totalAmount: totalDue,
      currency: 'INR',
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature
    });
  } catch (revErr) {
    logger.warn(`[Razorpay Rent] Revenue recording warning: ${revErr.message}`);
  }

  // Trigger invoice generation and notifications
  processPostPayment(payment).catch(err => {
    logger.error(`[Razorpay Rent] Post-payment processing error: ${err.message}`);
  });

  logger.info(`[Razorpay Rent] Payment verified successfully: paymentId=${payment._id}, totalPaid=₹${totalDue}`);

  res.status(200).json({
    success: true,
    message: 'Payment verified and marked paid successfully',
    data: {
      payment: resolveInvoiceUrl(payment, req),
      totalPaid: totalDue,
      status: 'paid'
    }
  });
});

/**
 * POST /api/payments/webhook
 * Razorpay Webhook receiver for background payment event confirmation.
 */
export const handleRazorpayWebhook = asyncHandler(async (req, res) => {
  // SEC-01: Secure Razorpay Webhook — require secret, require signature, verify over exact raw bytes, constant-time compare
  const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  const signature = req.headers['x-razorpay-signature'];

  // 1. Mandatory secret configuration check — fail closed
  if (!webhookSecret) {
    logger.error('[Razorpay Webhook] RAZORPAY_WEBHOOK_SECRET is not configured. Webhook processing refused.');
    return res.status(500).json({
      status: 'configuration_error',
      message: 'Payment gateway webhook configuration is missing'
    });
  }

  // 2. Mandatory signature presence and format check
  if (!signature || typeof signature !== 'string') {
    logger.warn('[Razorpay Webhook] Missing x-razorpay-signature header in webhook request');
    return res.status(400).json({
      status: 'missing_signature',
      message: 'Razorpay webhook signature header is required'
    });
  }

  const cleanSignature = signature.trim();
  const isValidFormat = /^[a-f0-9]{64}$/i.test(cleanSignature);

  // 3. Extract exact raw request bytes
  let rawPayload = req.rawBody;
  if (!rawPayload && Buffer.isBuffer(req.body) && req.body.length > 0) {
    rawPayload = req.body;
  }
  if (!rawPayload && typeof req.body === 'string' && req.body.length > 0) {
    rawPayload = Buffer.from(req.body, 'utf8');
  }
  if (!rawPayload && typeof req.body === 'object' && req.body !== null && !Buffer.isBuffer(req.body)) {
    rawPayload = Buffer.from(JSON.stringify(req.body), 'utf8');
  }

  if (!rawPayload || (Buffer.isBuffer(rawPayload) && rawPayload.length === 0)) {
    logger.error('[Razorpay Webhook] Raw request body not available for HMAC verification. Failing closed.');
    return res.status(400).json({
      status: 'missing_raw_body',
      message: 'Raw request body is required for signature verification'
    });
  }

  // 4. Compute expected HMAC-SHA256 signature over exact raw bytes
  const expectedSignature = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawPayload)
    .digest('hex');

  // 5. Constant-time signature comparison (fails if malformed format or mismatch)
  const sigBuffer = Buffer.from(cleanSignature.toLowerCase(), 'utf8');
  const expectedBuffer = Buffer.from(expectedSignature.toLowerCase(), 'utf8');

  if (!isValidFormat || sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
    logger.warn('[Razorpay Webhook] Invalid webhook signature received');
    return res.status(400).json({
      status: 'invalid_signature',
      message: 'Payment webhook signature verification failed'
    });
  }

  // 6. Parse JSON payload from verified raw bytes (ONLY after HMAC signature is cryptographically verified)
  if (Buffer.isBuffer(req.body) || typeof req.body !== 'object' || req.body === null) {
    try {
      req.body = JSON.parse(rawPayload.toString('utf8'));
    } catch (parseErr) {
      logger.warn('[Razorpay Webhook] Failed to parse JSON body from verified payload');
      return res.status(400).json({
        status: 'malformed_json',
        message: 'Invalid JSON payload structure'
      });
    }
  }

  const event = req.body?.event;
  const payload = req.body?.payload;

  logger.info(`[Razorpay Webhook] Received event: ${event}`);

  if (event === 'payment.captured' || event === 'order.paid') {
    const paymentEntity = payload?.payment?.entity;
    const orderId = paymentEntity?.order_id || payload?.order?.entity?.id;
    const paymentId = paymentEntity?.id;
    const amountInPaise = paymentEntity?.amount;
    const gatewayStatus = (paymentEntity?.status || '').toLowerCase();

    // Invariant: Webhook settlement is permitted ONLY when the gateway payment status is confirmed 'captured'
    if (paymentEntity && gatewayStatus && gatewayStatus !== 'captured') {
      logger.warn(`[Razorpay Webhook] Ignoring uncaptured event: event=${event}, gatewayStatus=${gatewayStatus}`);
      return res.status(200).json({ status: 'ignored_uncaptured' });
    }

    if (orderId) {
      let payment = await Payment.findOne({ razorpayOrderId: orderId });

      // Crash-window recovery: If Payment.razorpayOrderId was not bound before crash, resolve via CheckoutSession
      if (!payment) {
        const CheckoutSession = mongoose.model('CheckoutSession');
        const session = await CheckoutSession.findOne({ activeOrderId: orderId });
        if (session) {
          logger.info(`[Razorpay Webhook] Resolved pre-call intent from CheckoutSession ${session._id} for order ${orderId}`);
          payment = await Payment.findById(session.targetId);
          if (payment) {
            payment.razorpayOrderId = orderId;
          }
          session.dispatchState = 'SETTLED';
          await session.save();
        }
      }

      if (payment && payment.status !== 'paid') {
        const settledAmount = amountInPaise ? amountInPaise / 100 : (payment.totalAmount || payment.amount);
        payment.status = 'paid';
        payment.paidAt = new Date();
        payment.paymentDate = new Date();
        payment.razorpayPaymentId = paymentId;
        payment.providerStatus = 'captured';
        payment.amountPaid = settledAmount;
        await payment.save();

        try {
          const breakdown = await calculatePaymentBreakdown(payment.rentAmount || payment.amount);
          await recordVerifiedRevenue({
            paymentId: payment._id,
            tenantId: payment.tenant,
            leaseId: payment.lease,
            propertyId: payment.property,
            managerId: payment.owner,
            rentAmount: payment.rentAmount || breakdown.rentAmount,
            platformFee: payment.platformFee !== undefined ? payment.platformFee : breakdown.platformFee,
            platformFeePercentage: breakdown.platformFeePercentage,
            platformTax: payment.taxAmount || breakdown.taxAmount,
            managerCommission: payment.managerCommission || breakdown.managerCommission,
            managerCommissionPercentage: breakdown.managerCommissionPercentage,
            managerGrossAmount: payment.managerGrossAmount || breakdown.managerGrossAmount,
            managerNetAmount: payment.managerNetAmount !== undefined ? payment.managerNetAmount : breakdown.managerNetAmount,
            platformRevenue: breakdown.platformRevenue,
            totalAmount: settledAmount,
            currency: paymentEntity?.currency || 'INR',
            razorpayOrderId: orderId,
            razorpayPaymentId: paymentId,
            providerStatus: 'captured',
          });
        } catch (revErr) {
          logger.warn(`[Razorpay Webhook] Revenue recording warning: ${revErr.message}`);
        }

        processPostPayment(payment).catch((err) => {
          logger.error(`[Razorpay Webhook] Post-payment processing error: ${err.message}`);
        });

        logger.info(`[Razorpay Webhook] Settled payment ${payment._id} via webhook.`);
      }
    }
  } else if (event === 'payment.authorized') {
    const paymentEntity = payload?.payment?.entity;
    const orderId = paymentEntity?.order_id;
    const paymentId = paymentEntity?.id;

    if (orderId) {
      let payment = await Payment.findOne({ razorpayOrderId: orderId });
      if (!payment) {
        const CheckoutSession = mongoose.model('CheckoutSession');
        const session = await CheckoutSession.findOne({ activeOrderId: orderId });
        if (session) {
          payment = await Payment.findById(session.targetId);
          if (payment) payment.razorpayOrderId = orderId;
        }
      }
      if (payment && payment.status !== 'paid') {
        payment.status = 'pending';
        payment.amountPaid = 0;
        payment.razorpayPaymentId = paymentId;
        payment.providerStatus = 'authorized';
        await payment.save();
        logger.info(`[Razorpay Webhook] Recorded authorized hold for payment ${payment._id} via webhook.`);
      }
    }
  }

  res.status(200).json({ status: 'ok' });
});

/**
 * POST /api/payments/:id/offline-recovery/propose
 * Propose offline recovery settlement (Manager or Admin)
 */
export const proposeOfflineRecovery = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { expectedPaise, currency, proposalReason, evidenceIdentifier } = req.body;
  const { proposeOfflineRecovery: proposeService } = await import('../services/offlineSettlementService.js');

  const proposal = await proposeService({
    paymentId: id,
    proposedByUser: req.user,
    expectedPaise: Number(expectedPaise),
    currency,
    proposalReason,
    evidenceIdentifier,
  });

  res.status(201).json({
    success: true,
    message: 'Offline recovery proposal created successfully. Awaiting Super Admin Four-Eyes approval.',
    data: proposal,
  });
});

/**
 * POST /api/payments/offline-recovery/:approvalId/approve
 * Four-Eyes approval by Super Admin (Admin only, distinct from proposer)
 */
export const approveOfflineRecovery = asyncHandler(async (req, res) => {
  const { approvalId } = req.params;
  const { approveOfflineRecovery: approveService } = await import('../services/offlineSettlementService.js');

  const approved = await approveService({
    approvalId,
    superAdminUser: req.user,
  });

  res.status(200).json({
    success: true,
    message: 'Offline recovery proposal approved by Super Admin. Ready for atomic execution.',
    data: approved,
  });
});

/**
 * POST /api/payments/offline-recovery/:approvalId/execute
 * Execute offline recovery settlement atomically
 */
export const executeOfflineRecovery = asyncHandler(async (req, res) => {
  const { approvalId } = req.params;
  const { executeOfflineRecoverySettlementAtomic } = await import('../services/offlineSettlementService.js');

  const result = await executeOfflineRecoverySettlementAtomic({
    approvalId,
    executorUser: req.user,
  });

  res.status(200).json({
    success: result.success,
    outcome: result.outcome,
    message: result.message || 'Offline recovery settled successfully',
    data: result.payment ? resolveInvoiceUrl(result.payment, req) : null,
  });
});

/**
 * POST /api/payments/:id/reconcile-invoice
 * 3-point reconciliation for quarantined invoices
 */
export const reconcileInvoice = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { reconcileQuarantinedInvoice } = await import('../services/invoicePublicationService.js');

  const result = await reconcileQuarantinedInvoice({ paymentId: id });

  res.status(200).json({
    success: result.reconciled,
    data: result,
    message: result.reconciled
      ? 'Quarantined invoice successfully reconciled and committed'
      : `Reconciliation incomplete: ${result.reason}`,
  });
});

/**
 * POST /api/payments/:id/refund
 * Initiate durable refund with pre-call persistence and indeterminate outcome quarantine
 */
export const processPaymentRefund = asyncHandler(async (req, res) => {
  if (!req.user) {
    throw new AppError('Unauthorized: Authentication required', 401);
  }

  const isPrivileged = req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.isSuperAdmin === true;
  if (!isPrivileged) {
    throw new AppError('Forbidden: Only Administrators or Super Administrators can initiate payment refunds', 403);
  }

  const { id } = req.params;
  const { amount, reason, idempotencyKey } = req.body;
  const { initiateDurableRefund } = await import('../services/refundService.js');

  // Live vs Mock Refund client resolution
  let rzp = null;
  if (!isMockPaymentsEnabled()) {
    rzp = getRazorpayClient();
  }

  const result = await initiateDurableRefund({
    paymentId: id,
    refundAmount: Number(amount),
    reason: reason || 'Administrative refund',
    requestedByUser: req.user,
    idempotencyKey,
    razorpayClient: rzp,
  });

  const statusCode = result.success ? (result.alreadySettled ? 200 : 201) : (result.quarantined ? 202 : 400);

  res.status(statusCode).json({
    success: result.success,
    status: result.status,
    message: result.message || (result.success ? 'Refund processed successfully' : 'Refund processing failed'),
    data: result.refundIntent || null,
  });
});

