import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Property from '../models/Property.js';
import Lease from '../models/Lease.js';
import Tenant from '../models/Tenant.js';
import Payment from '../models/Payment.js';
import User from '../models/User.js';
import Offer from '../models/Offer.js';
import NotificationModel from '../models/Notification.js';
import EventService from '../services/eventService.js';

// Backward-compatible Event proxy
const Notification = {
    create: async (data) => {
        try {
            let category = 'booking';
            let event = 'update';
            let priority = 'medium';
            let severity = 'information';

            const titleLower = (data.title || '').toLowerCase();
            if (titleLower.includes('approved')) {
                event = 'approved';
                priority = 'high';
                severity = 'success';
            } else if (titleLower.includes('rejected')) {
                event = 'rejected';
                priority = 'high';
                severity = 'warning';
            } else if (titleLower.includes('cancelled')) {
                event = 'cancelled';
                priority = 'medium';
                severity = 'warning';
            } else if (titleLower.includes('submitted')) {
                event = 'submitted';
                priority = 'medium';
            } else if (titleLower.includes('completed')) {
                event = 'completed';
                priority = 'high';
                severity = 'success';
            }

            return await EventService.publish({
                recipient: data.recipient,
                category,
                event,
                title: data.title,
                description: data.message,
                sourceModule: 'booking',
                entityType: data.relatedModel || 'Booking',
                entityId: data.relatedId,
                redirectUrl: data.link || '/bookings',
                action: 'view',
                priority,
                severity,
                metadata: {
                    bookingId: data.relatedId
                }
            });
        } catch (err) {
            logger.error('[Notification Wrapper] Failed: ' + err.message);
            return await NotificationModel.create(data);
        }
    },
    find: (...args) => NotificationModel.find(...args),
    findOne: (...args) => NotificationModel.findOne(...args),
    findOneAndUpdate: (...args) => NotificationModel.findOneAndUpdate(...args),
    updateMany: (...args) => NotificationModel.updateMany(...args),
    countDocuments: (...args) => NotificationModel.countDocuments(...args),
    findOneAndDelete: (...args) => NotificationModel.findOneAndDelete(...args)
};
import Bill from '../models/Bill.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import { normalizePagination } from '../utils/paginationHelper.js';
import logger from '../utils/logger.js';
import crypto from 'crypto';
import Razorpay from 'razorpay';
import { generateAndUploadLeasePDF, generateInvoicePDF, buildInvoiceViewModel } from '../services/pdfService.js';
import { processPostPayment } from '../services/paymentAutomation.js';
import { getSignedUrlForFile } from './fileController.js';
import { calculatePaymentBreakdown, recordVerifiedRevenue } from '../services/platformFeeService.js';
import {
    isMockPaymentsEnabled,
    getRazorpayClient,
    createMockBookingOrder,
    generateMockSignature,
    verifyMockSignature
} from '../services/paymentGatewayService.js';

// Helper: add timeline event
const addTimeline = (booking, event, note = '') => {
    booking.timeline.push({ event, timestamp: new Date(), note });
};

export const createRazorpayOrder = asyncHandler(async (req, res) => {
    let { bookingId, propertyId, signature } = req.body;

    logger.info(`[RAZORPAY CREATE ORDER DEBUG] Request received - userId: ${req.user?.userId || 'anonymous'}, bookingId: ${bookingId}, propertyId: ${propertyId}`);

    let booking;
    if (bookingId) {
        booking = await Booking.findById(bookingId).populate('property');
    }
    
    // Fallback: If booking not found by ID or propertyId provided, lookup active pending/approved booking
    if (!booking && (propertyId || bookingId)) {
        const propId = propertyId || bookingId;
        booking = await Booking.findOne({
            user: req.user?.userId,
            property: propId,
            status: { $in: ['pending', 'approved'] },
            paymentStatus: { $ne: 'paid' }
        }).populate('property');
    }

    if (!booking) {
        throw new AppError('Booking not found for payment processing', 404);
    }

    if (booking.status === 'cancelled' || booking.status === 'rejected') {
        throw new AppError(`Cannot create payment order for ${booking.status} booking`, 400);
    }
    if (booking.paymentStatus === 'paid') {
        throw new AppError('This booking has already been paid and processed.', 400);
    }

    // ══ TENANT SUBSCRIPTION LEASE CAPACITY GUARD & CHECKOUT GRACE WINDOW ══
    if (req.user?.userId) {
        const { assertAndReserveCapacity } = await import('../services/subscriptionService.js');
        await assertAndReserveCapacity(req.user.userId, 'tenant', 'payment_checkout', { excludeBookingId: booking._id });
        booking.checkoutExpiresAt = new Date(Date.now() + 30 * 60 * 1000);
        await booking.save();
    }

    const property = booking.property;
    if (!property) throw new AppError('Associated property not found', 404);
    
    // Use the exact security deposit amount selected for the booking or property
    const securityDeposit = booking.depositAmount || property.depositAmount || (property.rentAmount * 2) || booking.totalAmount || 1000;
    const breakdown = await calculatePaymentBreakdown(securityDeposit, booking.maintenanceSelected === true);

    const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
    const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();

    logger.info(`[RAZORPAY CREATE ORDER DEBUG] authenticatedUserId: ${req.user?.userId || 'anonymous'}, propertyId: ${property._id}, bookingId: ${booking._id}, rentAmount: ${breakdown.rentAmount}, platformFee: ${breakdown.platformFee}, totalPayable: ${breakdown.totalPayable}`);

    let amountInPaise = Math.round(Number(breakdown.totalPayable) * 100);

    let razorpayOrderId;

    // Staging / Test Mock Mode: ZERO external network or SDK calls
    if (isMockPaymentsEnabled()) {
        const mockOrder = createMockBookingOrder({
            amountInPaise,
            bookingId: booking._id,
        });

        razorpayOrderId = mockOrder.id;
        booking.razorpayOrderId = razorpayOrderId;
        booking.platformFee = breakdown.platformFee;
        booking.managerEarnings = breakdown.managerNetAmount;
        booking.ownerEarnings = breakdown.managerNetAmount;
        booking.totalAmount = breakdown.totalPayable;
        booking.isMock = true;
        await booking.save();

        return res.status(200).json({
            success: true,
            data: {
                bookingId: booking._id,
                razorpayOrderId,
                orderId: razorpayOrderId,
                amount: amountInPaise,
                currency: 'INR',
                keyId: 'mock_key_staging',
                isMock: true,
                booking
            }
        });
    }

    // Live Gateway Order Creation (Mock Disabled)
    const isTestMode = keyId.startsWith('rzp_test_');
    if (isTestMode && amountInPaise > 10000000) {
        logger.warn(`Test mode transaction amount ${amountInPaise} paise exceeds ₹1,00,000. Capping Razorpay order to 100,000 paise (₹1,000).`);
        amountInPaise = 100000;
    }

    logger.info(`[RAZORPAY] creating order - amount: ${amountInPaise} paise, currency: INR`);

    try {
        const rzp = getRazorpayClient();
        const rzpOrder = await rzp.orders.create({
            amount: amountInPaise, 
            currency: 'INR',
            receipt: `rcpt_${booking._id.toString().slice(-10)}`
        });
        
        razorpayOrderId = rzpOrder.id;
        logger.info(`[RAZORPAY] order created - orderId: ${razorpayOrderId}`);
    } catch (rzpErr) {
        const errMsg = rzpErr.description || rzpErr.error?.description || rzpErr.message || JSON.stringify(rzpErr);
        logger.error(`Razorpay API Order Creation Failed: ${errMsg}`);
        throw new AppError(`Razorpay API Order Creation Failed: ${errMsg}`, rzpErr.statusCode || 400);
    }

    booking.razorpayOrderId = razorpayOrderId;
    booking.platformFee = breakdown.platformFee;
    booking.managerEarnings = breakdown.managerNetAmount;
    booking.ownerEarnings = breakdown.managerNetAmount;
    booking.totalAmount = breakdown.totalPayable;
    await booking.save();

    // Save signature to the pending lease if provided
    if (signature) {
        const user = await User.findById(booking.user);
        if (user) {
            const tenants = await Tenant.find({ email: user.email });
            const tenantIds = tenants.map(t => t._id);
            const lease = await Lease.findOne({
                tenant: { $in: tenantIds },
                property: booking.property._id,
                status: { $in: ['pending', 'active'] }
            });
            if (lease) {
                const matchedTenant = tenants.find(t => t._id.toString() === lease.tenant.toString()) || tenants[0];
                lease.signature = signature;
                lease.signatureType = 'draw';
                lease.signedBy = `${matchedTenant.firstName} ${matchedTenant.lastName}`;
                lease.signedAt = new Date();
                await lease.save();
                logger.info(`Saved signature to lease ${lease._id} during order creation.`);
            }
        }
    }

    res.status(201).json({
        success: true,
        data: {
            bookingId: booking._id,
            razorpayOrderId,
            orderId: razorpayOrderId,
            amount: amountInPaise,
            currency: 'INR',
            keyId: keyId,
            isMock: false,
        },
    });
});

export const verifyAndProcessPaymentInternal = async ({
    bookingId,
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
    signature
}) => {
    const rawBooking = await Booking.findById(bookingId).populate('property');
    if (!rawBooking) throw new AppError('Booking not found', 404);

    const { withTenantCapacityLock, assertAndReserveCapacity } = await import('../services/subscriptionService.js');

    return await withTenantCapacityLock(rawBooking.user, async ({ lockId, session, assertOwnership, registerCompensation }) => {
        const booking = await Booking.findById(bookingId).populate('property').session(session || null);
        if (!booking) throw new AppError('Booking not found', 404);

        // ══ ORDER CONSISTENCY GUARD ══
        if (razorpayOrderId && booking.razorpayOrderId && booking.razorpayOrderId !== razorpayOrderId) {
            logger.error(`[Payment Verification] Order ID mismatch: booking has ${booking.razorpayOrderId}, received ${razorpayOrderId}`);
            throw new AppError('Payment verification failed. Order ID mismatch.', 400);
        }

        // ══ IDEMPOTENT CALLBACK PROTECTION & SAFE CONVERSION ══
        if (booking.paymentStatus === 'paid') {
            let existingLease = null;
            if (booking.lease) {
                existingLease = await Lease.findById(booking.lease).session(session || null);
            }
            if (!existingLease) {
                existingLease = await Lease.findOne({ booking: booking._id }).session(session || null);
            }
            if (existingLease) {
                if (!booking.lease || booking.lease.toString() !== existingLease._id.toString()) {
                    booking.lease = existingLease._id;
                    await booking.save();
                }
                logger.info(`[Payment Verification] Booking ${bookingId} already paid and converted to lease ${existingLease._id}. Returning existing booking idempotently.`);
                return booking;
            }
            logger.warn(`[Payment Reconciliation] Booking ${bookingId} was marked paid without confirmed lease. Proceeding to safe reconciliation.`);
        }

        // Capacity safety guard: assert capacity before converting
        if (booking.user) {
            await assertAndReserveCapacity(booking.user, 'tenant', 'payment_verification', { excludeBookingId: booking._id, session });
        }

        await assertOwnership?.();

    logger.info(`Processing payment verification: bookingId=${bookingId}, orderId=${razorpayOrderId}, paymentId=${razorpayPaymentId}, hasSignature=${!!razorpaySignature}`);

    // Verify signature & gateway status
    let isPaymentValid = false;

    if (isMockPaymentsEnabled()) {
        const isMockSigValid = verifyMockSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature);
        if (!isMockSigValid) {
            logger.error(`[Mock Booking] Invalid mock signature for order ${razorpayOrderId}`);
            booking.paymentStatus = 'failed';
            await booking.save();
            throw new AppError('Payment verification failed. Invalid transaction signature.', 400);
        }

        if (booking.razorpayOrderId && booking.razorpayOrderId !== razorpayOrderId) {
            logger.error(`[Mock Booking] Order ID mismatch: booking has ${booking.razorpayOrderId}, received ${razorpayOrderId}`);
            throw new AppError('Payment verification failed. Order ID mismatch.', 400);
        }

        isPaymentValid = true;
        booking.isMock = true;
    } else {
        const resolvedKeySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
        if (!resolvedKeySecret) {
            throw new AppError('Razorpay payment gateway credentials not configured (RAZORPAY_KEY_SECRET missing)', 503);
        }

        const body = razorpayOrderId + '|' + razorpayPaymentId;
        const expectedSig = crypto
            .createHmac('sha256', resolvedKeySecret)
            .update(body)
            .digest('hex');

        isPaymentValid = expectedSig === razorpaySignature;

        // Direct fetch fallback if signature fails but client configured
        if (!isPaymentValid) {
            try {
                const rzpInstance = getRazorpayClient();
                const paymentDetails = await rzpInstance.payments.fetch(razorpayPaymentId);
                if (paymentDetails && (paymentDetails.status === 'captured' || paymentDetails.status === 'authorized')) {
                    isPaymentValid = true;
                    logger.info(`Payment verified directly via Razorpay API: ${razorpayPaymentId}`);
                }
            } catch (apiErr) {
                logger.warn(`Razorpay API verification fallback failed: ${apiErr.message}`);
            }
        }

        if (!isPaymentValid) {
            logger.error(`Razorpay signature and API fallback both failed. Setting booking ${bookingId} paymentStatus to failed.`);
            booking.paymentStatus = 'failed';
            await booking.save();
            throw new AppError('Payment verification failed. Key/Secret mismatch or invalid signature.', 400);
        }
    }

    // Payment verified
    booking.razorpayPaymentId = razorpayPaymentId;
    booking.razorpaySignature = razorpaySignature;
    booking.paymentStatus = 'paid';
    booking.status = 'approved';
    booking.escrowStatus = 'held';
    booking.paymentDate = new Date();
    await booking.save();

    // 1. Fetch user to get matching Tenant
    const user = await User.findById(booking.user);
    if (user) {
        const managerId = booking.manager || (booking.property ? (booking.property.manager || booking.property.owner) : null);
        let tenant = await Tenant.findOne({ email: user.email, managedBy: managerId });
        if (!tenant) {
            tenant = await Tenant.findOne({ email: user.email });
        }
        if (!tenant) {
            tenant = await Tenant.create({
                firstName: user.firstName || 'Tenant',
                lastName: user.lastName || 'User',
                email: user.email,
                phone: user.phone || 'N/A',
                address: 'Update Address',
                managedBy: managerId,
                status: 'active',
            });
        }

        const now = new Date();
        const isFuture = new Date(booking.startDate) > now;

        // Fetch all tenant IDs for this user
        const allTenantsForUser = await Tenant.find({ email: user.email }).select('_id');
        const tenantIds = allTenantsForUser.map(t => t._id);
        if (!tenantIds.some(tId => tId.toString() === tenant._id.toString())) {
            tenantIds.push(tenant._id);
        }

        // Find existing lease created during approval or create a new pending lease (awaiting signatures)
        let lease = await Lease.findOne({
            tenant: { $in: tenantIds },
            property: booking.property._id,
            status: { $in: ['pending', 'active'] }
        });

        if (!lease) {
            const leaseNumber = `LEASE-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
            const createdLeases = await Lease.create([{
                leaseNumber,
                booking: booking._id,
                property: booking.property._id,
                tenant: tenant._id,
                startDate: booking.startDate,
                endDate: booking.endDate,
                rentAmount: booking.agreedRent || (booking.property ? booking.property.rentAmount : 0) || booking.totalAmount || 0,
                depositAmount: booking.depositAmount || (booking.property ? booking.property.depositAmount : 0) || booking.totalAmount || 0,
                status: 'pending', // Pending tenant and manager e-signatures
                createdBy: managerId,
                terms: 'Generated from booking approval and verified payment',
                utilities: {
                    water: true, electricity: true, gas: false, internet: false
                },
                // Lease-level maintenance add-on access control
                maintenanceEnabled: booking.maintenanceSelected === true,
                maintenanceAccessStatus: booking.maintenanceSelected ? 'included' : 'locked',
                maintenancePlan: booking.maintenanceSelected ? 'included' : 'none',
                maintenanceFee: booking.maintenanceFeeAtBooking || 0,
                maintenanceTermsAccepted: booking.maintenanceTermsAccepted === true,
                maintenanceTermsAcceptedAt: booking.maintenanceTermsAcceptedAt,
                maintenanceTermsVersion: booking.maintenanceTermsVersion,
            }], { session: session || undefined });
            lease = createdLeases[0];

            registerCompensation?.(async () => {
                logger.warn(`[Compensating Rollback] Deleting lease ${lease._id} created under preempted payment lock.`);
                await Lease.deleteOne({ _id: lease._id });
            });

            if (!tenant.leases.includes(lease._id)) {
                tenant.leases.push(lease._id);
                await tenant.save({ session: session || undefined });
                registerCompensation?.(async () => {
                    await Tenant.updateOne({ _id: tenant._id }, { $pull: { leases: lease._id } });
                });
            }
        } else {
            if (!lease.booking) {
                lease.booking = booking._id;
            }
            // Keep lease pending signature unless already signed
            if (!lease.signature || !lease.signedAt) {
                lease.status = 'pending';
            }
            if (booking.maintenanceSelected !== undefined) {
                lease.maintenanceEnabled = booking.maintenanceSelected === true;
                lease.maintenanceAccessStatus = booking.maintenanceSelected ? 'included' : 'locked';
                lease.maintenancePlan = booking.maintenanceSelected ? 'included' : 'none';
                lease.maintenanceFee = booking.maintenanceFeeAtBooking || 0;
                lease.maintenanceTermsAccepted = booking.maintenanceTermsAccepted === true;
                lease.maintenanceTermsAcceptedAt = booking.maintenanceTermsAcceptedAt;
                lease.maintenanceTermsVersion = booking.maintenanceTermsVersion;
            }
            await lease.save();
        }

        booking.lease = lease._id;
        await booking.save();

        // Record Payment and Bill history entry idempotently so it appears on /payments, /bills, and My Lease schedule
        try {
            const paymentLookupConditions = [
                { reference: razorpayPaymentId },
                { razorpayPaymentId: razorpayPaymentId }
            ];
            if (razorpayOrderId) {
                paymentLookupConditions.push({ razorpayOrderId, status: 'paid' });
            }
            if (lease?._id) {
                paymentLookupConditions.push({ lease: lease._id, type: 'security_deposit', status: 'paid' });
            }

            let payment = await Payment.findOne({ 
                $or: paymentLookupConditions
            });

            if (!payment) {
                const billNumber = `BILL-DEP-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
                const bill = await Bill.create({
                    billNumber,
                    type: 'security_deposit',
                    lease: lease?._id,
                    tenant: tenant._id,
                    property: booking.property._id,
                    status: 'paid',
                    dueDate: booking.startDate || new Date(),
                    billingPeriodStart: booking.startDate || new Date(),
                    billingPeriodEnd: booking.startDate || new Date(),
                    breakdown: [
                        { label: 'Security Deposit & Escrow', amount: booking.totalAmount }
                    ],
                    amountDue: booking.totalAmount,
                    amountPaid: booking.totalAmount,
                    timeline: [
                        { status: 'generated', note: 'Security deposit invoice generated automatically.' },
                        { status: 'paid', note: 'Security deposit paid successfully via Razorpay.' }
                    ]
                });

                const depositBase = booking.depositAmount || (booking.property ? booking.property.depositAmount : 0) || (booking.totalAmount - (booking.platformFee || 0));
                const breakdown = await calculatePaymentBreakdown(depositBase);

                payment = await Payment.create({
                    type: 'security_deposit',
                    tenant: tenant._id,
                    property: booking.property._id,
                    lease: lease?._id,
                    owner: managerId,
                    amount: breakdown.totalPayable,
                    amountPaid: breakdown.totalPayable,
                    rentAmount: breakdown.rentAmount,
                    platformFee: breakdown.platformFee,
                    platformFeePercentage: breakdown.platformFeePercentage,
                    taxAmount: breakdown.taxAmount,
                    totalAmount: breakdown.totalPayable,
                    managerGrossAmount: breakdown.managerGrossAmount,
                    managerCommission: breakdown.managerCommission,
                    managerNetAmount: breakdown.managerNetAmount,
                    platformRevenue: breakdown.platformRevenue,
                    paymentDate: new Date(),
                    dueDate: booking.startDate || new Date(),
                    status: 'paid',
                    paymentMethod: 'card',
                    reference: razorpayPaymentId,
                    razorpayOrderId: razorpayOrderId,
                    razorpayPaymentId: razorpayPaymentId,
                    razorpaySignature: razorpaySignature,
                    providerStatus: 'captured',
                    description: `Security deposit for ${booking.property?.name || 'Property'}`,
                    bill: bill._id
                });

                bill.payment = payment._id;
                await bill.save();

                // Idempotently record verified revenue in immutable PaymentTransaction ledger
                await recordVerifiedRevenue({
                    paymentId: payment._id,
                    tenantId: tenant._id,
                    leaseId: lease?._id,
                    propertyId: booking.property._id,
                    managerId: managerId,
                    rentAmount: breakdown.rentAmount,
                    platformFee: breakdown.platformFee,
                    platformFeePercentage: breakdown.platformFeePercentage,
                    platformTax: breakdown.taxAmount,
                    managerCommission: breakdown.managerCommission,
                    managerCommissionPercentage: breakdown.managerCommissionPercentage,
                    managerGrossAmount: breakdown.managerGrossAmount,
                    managerNetAmount: breakdown.managerNetAmount,
                    platformRevenue: breakdown.platformRevenue,
                    totalAmount: breakdown.totalPayable,
                    currency: 'INR',
                    feePayer: breakdown.feePayer,
                    razorpayOrderId: razorpayOrderId,
                    razorpayPaymentId: razorpayPaymentId,
                    razorpaySignature: razorpaySignature,
                });

                // Generate & upload invoice PDF asynchronously
                try {
                    const viewModel = buildInvoiceViewModel(bill, payment);
                    generateInvoicePDF(viewModel).then(async (pdfResult) => {
                        if (pdfResult?.fileId) {
                            bill.fileId = pdfResult.fileId;
                            bill.invoiceUrl = `/api/files/download/${pdfResult.fileId}`;
                            await bill.save();
                            payment.fileId = pdfResult.fileId;
                            payment.invoiceUrl = `/api/files/download/${pdfResult.fileId}`;
                            await payment.save();
                            logger.info(`[BILL/INVOICE PDF GENERATED] fileId=${pdfResult.fileId}`);
                        }
                    }).catch(err => logger.warn(`[BILL PDF ERROR] ${err.message}`));
                } catch (pdfBuildErr) {
                    logger.warn(`[BILL PDF VIEWMODEL ERROR] ${pdfBuildErr.message}`);
                }
                
                // Run post-payment automation asynchronously in the background
                processPostPayment(payment).catch(err => {
                    logger.error(`Post-payment processing failed: ${err.message}`);
                });
            }
        } catch (payErr) {
            logger.error(`Failed to record Payment and Bill entry: ${payErr.message}`);
        }

        if (lease) {
            const signatureToUse = signature || lease.signature;
            if (signatureToUse) {
                if (!lease.signature) {
                    lease.signature = signatureToUse;
                    lease.signatureType = 'draw';
                    lease.signedBy = `${tenant.firstName} ${tenant.lastName}`;
                    lease.signedAt = new Date();
                }
                if (!isFuture) {
                    lease.status = 'active';
                }
                await lease.save();
            }

            if (!booking.timeline?.some(t => t.event === 'payment_done')) {
                addTimeline(booking, 'payment_done', `Security deposit of ₹${booking.totalAmount.toLocaleString('en-IN')} secured in escrow. Lease #${lease.leaseNumber} generated awaiting signatures.`);
                await booking.save();
            }
        } else if (!booking.timeline?.some(t => t.event === 'payment_done')) {
            addTimeline(booking, 'payment_done', `Payment of ₹${booking.totalAmount.toLocaleString('en-IN')} locked into escrow.`);
            await booking.save();
        }

        if (booking.offer) {
            await Offer.findByIdAndUpdate(booking.offer, { status: 'completed' });
        }

        logger.info(`[PAYMENT SUCCESS] bookingId=${booking._id}, paymentId=${razorpayPaymentId}, paymentStatus=paid`);
        logger.info(`[LEASE GENERATED] bookingId=${booking._id}, tenantId=${tenant._id}, propertyId=${booking.property._id}, leaseId=${lease?._id}, leaseStatus=${lease?.status}`);

        logger.info(`[PAYMENT SUCCESS] bookingId=${booking._id}, paymentId=${razorpayPaymentId}, paymentStatus=paid`);
        logger.info(`[LEASE ACTIVATION] bookingId=${booking._id}, tenantId=${tenant._id}, propertyId=${booking.property._id}, leaseId=${lease?._id}, leaseStatus=${lease?.status}`);
    }

    // Notify manager
    await Notification.create({
        recipient: booking.manager,
        sender: booking.user,
        title: 'Escrow Secured — Lease Active',
        message: `Payment received in escrow for booking ${booking._id.toString().slice(-8)}. Lease is now active.`,
        type: 'success',
        link: `/bookings/${booking._id}`,
    });

    // Notify tenant
    await Notification.create({
        recipient: booking.user,
        sender: booking.manager,
        title: 'Payment Successful',
        message: `Your payment of ₹${booking.totalAmount.toLocaleString('en-IN')} for booking ${booking._id.toString().slice(-8)} has been received and verified successfully.`,
        type: 'success',
        link: `/my-lease`,
    });

        await assertOwnership?.();
        return booking;
    });
};

export const verifyRazorpayPayment = asyncHandler(async (req, res) => {
    let { bookingId, propertyId, razorpayOrderId, razorpayPaymentId, razorpaySignature, signature } = req.body;
    let targetBookingId = bookingId;
    const userId = req.user?.userId || req.user?._id || req.user?.id;
    if (!userId) {
        throw new AppError('Authentication required to verify payment', 401);
    }

    if (!targetBookingId && propertyId) {
        const foundBooking = await Booking.findOne({
            user: userId,
            property: propertyId,
            status: { $in: ['pending', 'approved'] }
        });
        if (foundBooking) targetBookingId = foundBooking._id;
    }

    if (!targetBookingId) {
        throw new AppError('Booking ID is required for payment verification', 400);
    }

    const bookingRecord = await Booking.findById(targetBookingId).populate('property');
    if (!bookingRecord) {
        throw new AppError('Booking not found', 404);
    }

    // Strict Authorization Guard: Authenticated user must own the booking, manage the property, or be admin
    const isOwner = bookingRecord.user?.toString() === userId.toString();
    const isManager = bookingRecord.manager?.toString() === userId.toString() ||
        bookingRecord.property?.manager?.toString() === userId.toString() ||
        bookingRecord.property?.owner?.toString() === userId.toString();
    const isSuper = req.user?.role === 'super_admin' || req.user?.isSuperAdmin === true;
    const isAdmin = isSuper || req.user?.role === 'admin';

    if (!isOwner && !isManager && !isAdmin) {
        throw new AppError('Forbidden: You are not authorized to verify payment for this booking', 403);
    }

    if (bookingRecord.status === 'cancelled' || bookingRecord.status === 'rejected') {
        throw new AppError(`Cannot verify payment for ${bookingRecord.status} booking`, 400);
    }

    if (!bookingRecord.razorpayOrderId) {
        throw new AppError('No payment order has been initiated for this booking', 400);
    }

    const clientOrderId = razorpayOrderId;
    if (clientOrderId && clientOrderId !== bookingRecord.razorpayOrderId) {
        throw new AppError('Payment verification failed. Order ID mismatch.', 400);
    }

    // In mock mode, enforce mock signature verification using server HMAC
    if (isMockPaymentsEnabled()) {
        const isMockSigValid = verifyMockSignature(bookingRecord.razorpayOrderId, razorpayPaymentId, razorpaySignature);
        if (!isMockSigValid) {
            throw new AppError('Payment verification failed. Invalid transaction signature.', 400);
        }
    }

    const booking = await verifyAndProcessPaymentInternal({
        bookingId: targetBookingId,
        razorpayOrderId: bookingRecord.razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        signature
    });
    res.status(200).json({ success: true, data: booking });
});

export const razorpayCallback = asyncHandler(async (req, res) => {
    const bookingId = req.query.bookingId;
    const frontendUrl = req.query.frontendUrl || 'http://localhost:3000';
    
    // Extract standard Razorpay callback body parameters
    const {
        razorpay_order_id: razorpayOrderId,
        razorpay_payment_id: razorpayPaymentId,
        razorpay_signature: razorpaySignature
    } = req.body;

    logger.info(`Razorpay callback received: bookingId=${bookingId}, orderId=${razorpayOrderId}, paymentId=${razorpayPaymentId}, frontendUrl=${frontendUrl}`);

    // Strictly reject unauthenticated mock payment attempts on public callback endpoint
    if (isMockPaymentsEnabled() || razorpayOrderId?.startsWith('order_mock_') || razorpayPaymentId?.startsWith('pay_mock_') || razorpayPaymentId?.startsWith('mock_pay_')) {
        logger.warn(`[Razorpay Callback] Rejected mock payment attempt on public callback endpoint for booking ${bookingId}`);
        throw new AppError('Mock payment simulation is not permitted on the public callback route. Please use the authenticated mock payment endpoint.', 403);
    }

    try {
        await verifyAndProcessPaymentInternal({
            bookingId,
            razorpayOrderId,
            razorpayPaymentId,
            razorpaySignature
        });
        // Redirect browser to success state on frontend root to avoid SPA 404 router issues, using 303 See Other
        return res.redirect(303, `${frontendUrl}/?bookingId=${bookingId}&paymentStatus=success`);
    } catch (err) {
        logger.error(`Razorpay callback verification failed: ${err.message}`);
        // Redirect browser to failure state on frontend root to avoid SPA 404 router issues, using 303 See Other
        return res.redirect(303, `${frontendUrl}/?bookingId=${bookingId}&paymentStatus=failed&error=${encodeURIComponent(err.message)}`);
    }
});

// PUT /api/bookings/:id/approve
export const approveBooking = asyncHandler(async (req, res, next) => {
    try {
        console.log(`[Approve] Starting approval for booking ${req.params.id}`);
        const booking = await Booking.findById(req.params.id).populate('property');
        if (!booking) throw new AppError('Booking not found', 404);

        if (booking.manager.toString() !== req.user.userId && req.user.role !== 'admin') {
            throw new AppError('Not authorized', 403);
        }

        // Tenants cannot approve or reject their own bookings
        if (booking.user.toString() === req.user.userId) {
            throw new AppError('Tenants cannot approve or reject their own bookings.', 403);
        }

        // --- 1. Prevent overlapping approvals (Double-Booking Engine) ---
        const reqStart = new Date(booking.startDate);
        const reqEnd = new Date(booking.endDate);

        const overlappingApprovedBooking = await Booking.findOne({
            _id: { $ne: booking._id },
            property: booking.property._id,
            status: 'approved',
            $or: [
                { startDate: { $lt: reqEnd }, endDate: { $gt: reqStart } }
            ]
        });

        if (overlappingApprovedBooking) {
            throw new AppError('CRITICAL: Another approved lease already occupies this exact timeline. You cannot double-book this property.', 409);
        }
        // ----------------------------------------------------------------

        // ─── NEW LOGIC: Make User a Tenant & Create Lease with Capacity Lock ───
        const { withTenantCapacityLock, assertAndReserveCapacity } = await import('../services/subscriptionService.js');
        const tenantTargetUserId = booking.user._id || booking.user;

        await withTenantCapacityLock(tenantTargetUserId, async ({ lockId, session, assertOwnership, registerCompensation }) => {
            // Guard: Assert that adding this booking reservation will not violate the tenant's plan capacity
            await assertAndReserveCapacity(tenantTargetUserId, 'tenant', 'approve_booking', { session });

            await assertOwnership?.();

            // 1. Check/Create Tenant
            console.log(`[Approve] Fetching user ${booking.user}`);
            const user = await User.findById(tenantTargetUserId).session(session || null);
            if (!user) throw new AppError('User not found', 404);

            const managerId = booking.manager || (booking.property ? booking.property.owner : null);
            if (!managerId) throw new AppError('Manager context missing', 400);

            let tenant = await Tenant.findOne({ email: user.email, managedBy: managerId }).session(session || null);
            if (!tenant) {
                console.log(`[Approve] Creating new tenant for ${user.email}`);
                const createdTenants = await Tenant.create([{
                    firstName: user.firstName,
                    lastName: user.lastName,
                    email: user.email,
                    phone: user.phone || 'N/A',
                    address: 'Update Address', // Placeholder
                    managedBy: managerId,
                    status: 'active',
                }], { session: session || undefined });
                tenant = createdTenants[0];

                registerCompensation?.(async () => {
                    await Tenant.deleteOne({ _id: tenant._id, leases: { $size: 0 } });
                });
            } else {
                console.log(`[Approve] Found existing tenant ${tenant._id}`);
            }

            // 2. Check/Create Lease (Idempotent per property + tenant)
            console.log(`[Approve] Checking/Creating lease for property ${booking.property._id}`);
            let lease = await Lease.findOne({
                property: booking.property._id,
                tenant: tenant._id,
                status: { $in: ['pending', 'active'] }
            }).session(session || null);

            if (!lease) {
                const leaseNumber = `LEASE-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
                const createdLeases = await Lease.create([{
                    leaseNumber,
                    booking: booking._id,
                    property: booking.property._id,
                    tenant: tenant._id,
                    startDate: booking.startDate,
                    endDate: booking.endDate,
                    rentAmount: booking.agreedRent || (booking.property ? booking.property.rentAmount : 0) || booking.totalAmount || 0,
                    depositAmount: booking.depositAmount || (booking.property ? booking.property.depositAmount : 0) || 0,
                    status: 'pending', // Lease awaits Razorpay security deposit payment
                    createdBy: managerId,
                    terms: 'Generated from booking approval',
                    utilities: {
                        water: true, electricity: true, gas: false, internet: false
                    },
                    maintenanceEnabled: booking.maintenanceSelected === true,
                    maintenanceAccessStatus: booking.maintenanceSelected ? 'included' : 'locked',
                    maintenancePlan: booking.maintenanceSelected ? 'included' : 'none',
                    maintenanceFee: booking.maintenanceFeeAtBooking || 0,
                    maintenanceTermsAccepted: booking.maintenanceTermsAccepted === true,
                    maintenanceTermsAcceptedAt: booking.maintenanceTermsAcceptedAt,
                    maintenanceTermsVersion: booking.maintenanceTermsVersion,
                }], { session: session || undefined });
                lease = createdLeases[0];

                registerCompensation?.(async () => {
                    logger.warn(`[Compensating Rollback] Deleting lease ${lease._id} created under preempted approval lock.`);
                    await Lease.deleteOne({ _id: lease._id });
                });

                if (!tenant.leases.includes(lease._id)) {
                    tenant.leases.push(lease._id);
                    await tenant.save({ session: session || undefined });
                    registerCompensation?.(async () => {
                        await Tenant.updateOne({ _id: tenant._id }, { $pull: { leases: lease._id } });
                    });
                }
            } else {
                if (!lease.booking) {
                    lease.booking = booking._id;
                    await lease.save({ session: session || undefined });
                }
            }

            const prevStatus = booking.status;
            const prevPaymentStatus = booking.paymentStatus;
            const prevLease = booking.lease;

            booking.lease = lease._id;
            booking.status = 'approved';
            booking.paymentStatus = 'pending';
            booking.approvalDate = new Date();
            booking.approvedBy = req.user.userId;
            addTimeline(booking, 'approved', 'Booking approved. Pending security deposit & payment.');
            await booking.save({ session: session || undefined });

            registerCompensation?.(async () => {
                logger.warn(`[Compensating Rollback] Reverting booking ${booking._id} approval status.`);
                await Booking.updateOne(
                    { _id: booking._id, status: 'approved' },
                    {
                        $set: { status: prevStatus, paymentStatus: prevPaymentStatus },
                        $unset: { approvalDate: '', approvedBy: '' },
                        ...(prevLease ? { $set: { lease: prevLease } } : { $unset: { lease: '' } })
                    }
                );
            });

            // Note: Property status remains 'available' until Escrow clears!
            // We only reserve the date block on calendar temporarily.
            console.log(`[Approve] Updating property calendar blocks`);
            // Update the specific booked date entry status
            await Property.updateOne(
                { _id: booking.property._id, 'bookedDates.bookingId': booking._id },
                { $set: { 'bookedDates.$.status': 'approved_pending_payment' } },
                { session: session || undefined }
            );

            await assertOwnership?.();
        });

        // Notify tenant
        console.log(`[Approve] Sending notification`);
        await Notification.create({
            recipient: booking.user,
            sender: req.user.userId,
            title: '🎉 Booking Approved!',
            message: `Your booking for ${booking.property?.name} is approved! You are now a tenant.`,
            type: 'success',
            link: `/my-lease`, // Redirect to lease
        });

        console.log(`[Approve] Success!`);
        res.status(200).json({ success: true, data: booking });
    } catch (error) {
        console.error('[Approve Error]', error);
        next(error);
    }
});

// PUT /api/bookings/:id/reject
export const rejectBooking = asyncHandler(async (req, res) => {
    const rejectionReason = req.body.rejectionReason || req.body.reason;
    const booking = await Booking.findById(req.params.id).populate('property');
    if (!booking) throw new AppError('Booking not found', 404);

    if (booking.manager.toString() !== req.user.userId && req.user.role !== 'admin') {
        throw new AppError('Not authorized', 403);
    }

    // Tenants cannot approve or reject their own bookings
    if (booking.user.toString() === req.user.userId) {
        throw new AppError('Tenants cannot approve or reject their own bookings.', 403);
    }

    // ══ IDEMPOTENCY GUARD & RECONCILIATION ══
    // If booking is already rejected, ensure associated offer is reconciled to expired without duplicate history
    if (booking.status === 'rejected') {
        let offer = null;
        if (booking.offer) {
            offer = await Offer.findById(booking.offer);
        }
        if (!offer) {
            offer = await Offer.findOne({ booking: booking._id });
        }
        if (offer && offer.status !== 'expired') {
            const now = booking.updatedAt || new Date();
            offer.status = 'expired';
            offer.expiredAt = now;
            offer.expirationReason = 'booking_rejected_by_manager';
            const hasExpiredAction = offer.offerHistory?.some(h => h.action === 'expired');
            if (!hasExpiredAction) {
                offer.offerHistory.push({
                    sender: booking.manager,
                    senderRole: 'manager',
                    receiver: booking.user,
                    proposedAmount: offer.agreedRent || offer.currentOffer || offer.offeredRent || 0,
                    amount: offer.agreedRent || offer.currentOffer || offer.offeredRent || 0,
                    startDate: offer.agreedStartDate || offer.startDate,
                    endDate: offer.agreedEndDate || offer.endDate,
                    message: `Deal expired: Booking request was declined by manager (${booking.rejectionReason || 'No reason provided'})`,
                    timestamp: now,
                    action: 'expired'
                });
            }
            await offer.save();
            logger.info(`[DEAL EXPIRED ON RECONCILE] Offer ${offer.dealNumber || offer._id} reconciled to expired for rejected booking ${booking._id}`);
        }
        return res.status(200).json({ success: true, data: booking });
    }

    let session = null;
    let useTransaction = false;
    try {
        session = await mongoose.startSession();
        session.startTransaction();
        useTransaction = true;
    } catch (sessionErr) {
        // Fallback for standalone MongoDB instances where replica set transactions aren't enabled
        session = null;
        useTransaction = false;
    }

    try {
        booking.status = 'rejected';
        booking.rejectionReason = rejectionReason || 'No reason provided';
        booking.escrowStatus = 'refunded';
        booking.paymentStatus = 'refunded';
        addTimeline(booking, 'rejected', `Rejected: ${booking.rejectionReason}`);
        addTimeline(booking, 'refunded', 'Refund initiated');
        await booking.save(useTransaction ? { session } : undefined);

        // ══ ATOMIC DEAL EXPIRATION ON BOOKING REJECTION ══
        // Strict lookup per user rule: booking.offer -> exact Offer, fallback to Offer.findOne({ booking: booking._id })
        let offer = null;
        if (booking.offer) {
            offer = await Offer.findById(booking.offer).session(useTransaction ? session : null);
        }
        if (!offer) {
            offer = await Offer.findOne({ booking: booking._id }).session(useTransaction ? session : null);
        }

        if (offer && offer.status !== 'expired') {
            const now = new Date();
            offer.status = 'expired';
            offer.expiredAt = now;
            offer.expirationReason = 'booking_rejected_by_manager';
            const hasExpiredAction = offer.offerHistory?.some(h => h.action === 'expired');
            if (!hasExpiredAction) {
                offer.offerHistory.push({
                    sender: req.user.userId,
                    senderRole: 'manager',
                    receiver: booking.user,
                    proposedAmount: offer.agreedRent || offer.currentOffer || offer.offeredRent || 0,
                    amount: offer.agreedRent || offer.currentOffer || offer.offeredRent || 0,
                    startDate: offer.agreedStartDate || offer.startDate,
                    endDate: offer.agreedEndDate || offer.endDate,
                    message: `Deal expired: Booking request was declined by manager (${booking.rejectionReason || 'No reason provided'})`,
                    timestamp: now,
                    action: 'expired'
                });
            }
            await offer.save(useTransaction ? { session } : undefined);
            logger.info(`[DEAL EXPIRED ON REJECTION] Offer ${offer.dealNumber || offer._id} expired due to rejection of booking ${booking._id}`);
        }

        // Remove pending dates from property
        await Property.updateOne(
            { _id: booking.property._id },
            { $pull: { bookedDates: { bookingId: booking._id } } },
            useTransaction ? { session } : undefined
        );

        if (useTransaction) {
            await session.commitTransaction();
        }
    } catch (err) {
        if (useTransaction && session) {
            await session.abortTransaction();
        }
        throw err;
    } finally {
        if (session) {
            session.endSession();
        }
    }

    // Notify tenant
    await Notification.create({
        recipient: booking.user,
        sender: req.user.userId,
        title: 'Booking Rejected',
        message: `Your booking for ${booking.property?.name} was rejected. Reason: ${booking.rejectionReason}. Refund has been initiated.`,
        type: 'alert',
        link: `/bookings/${booking._id}`,
    });

    res.status(200).json({ success: true, data: booking });
});

// POST /api/bookings/:id/cancel
export const cancelBooking = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { reason, feedback } = req.body;
    const booking = await Booking.findById(id).populate('property');

    if (!booking) throw new AppError('Booking not found', 404);

    const isTenant = booking.user.toString() === req.user.userId;
    const isManager = booking.manager.toString() === req.user.userId;
    const isSuper = req.user?.role === 'super_admin' || req.user?.isSuperAdmin === true;
    const isAdmin = isSuper || req.user?.role === 'admin';

    if (!isTenant && !isManager && !isAdmin) {
        throw new AppError('Not authorized to cancel this booking.', 403);
    }

    if (booking.status === 'cancelled') throw new AppError('Booking is already cancelled.', 400);
    if (booking.status === 'rejected') throw new AppError('Rejected bookings cannot be cancelled.', 400);

    const property = booking.property;
    const now = new Date();
    const startDate = new Date(booking.startDate);
    const hoursUntilStart = (startDate.getTime() - now.getTime()) / (1000 * 60 * 60);

    logger.info(`[CANCELLATION INITIATED] bookingId=${booking._id}, userRole=${req.user.role}, bookingStatus=${booking.status}, paymentStatus=${booking.paymentStatus}, totalAmount=${booking.totalAmount}`);

    // Handle security deposit and escrow refund if payment was completed
    let refundAmount = 0;
    let refundProcessed = false;
    if (booking.paymentStatus === 'paid' && booking.totalAmount > 0) {
        refundAmount = booking.totalAmount; // Full security deposit refund for cancellation prior to occupancy
        const policy = property?.cancellationPolicy || 'flexible';

        if (booking.razorpayPaymentId) {
            if (isMockPaymentsEnabled() || booking.isMock || booking.razorpayPaymentId.startsWith('pay_mock_') || booking.razorpayPaymentId.startsWith('mock_pay_')) {
                refundProcessed = true;
                logger.info(`[MOCK REFUND SUCCESS] Mock refund of ₹${refundAmount} processed for booking ${booking._id}`);
            } else {
                try {
                    const rzp = getRazorpayClient();
                    await rzp.payments.refund(booking.razorpayPaymentId, {
                        amount: Math.round(refundAmount * 100) // in paise
                    });
                    refundProcessed = true;
                    logger.info(`[REFUND SUCCESS] Refund of ₹${refundAmount} issued via Razorpay for booking ${booking._id}`);
                } catch (rzpErr) {
                    logger.warn(`[REFUND WARNING] Razorpay refund API warning: ${rzpErr.message}. Marking refund as scheduled.`);
                }
            }
        }

        booking.escrowStatus = 'refunded';
        booking.paymentStatus = 'refunded';
        addTimeline(booking, 'refunded', `Security deposit refund of ₹${refundAmount.toLocaleString('en-IN')} ${refundProcessed ? 'processed to original payment method' : 'scheduled for release'}.`);
    }

    // Update booking status and cancellation audit details
    const previousStatus = booking.status;
    booking.status = 'cancelled';
    booking.cancellationReason = reason || 'No reason provided';
    booking.cancellationFeedback = feedback || '';
    booking.cancellationDate = new Date();
    addTimeline(booking, 'cancelled', `${isTenant ? 'Tenant' : 'Manager'} formally cancelled the lease application. Reason: ${reason || 'None'}`);
    await booking.save();

    // Terminate ONLY the lease associated with this specific booking/property/tenant (do NOT affect other leases!)
    const user = await User.findById(booking.user);
    if (user && property) {
        const tenants = await Tenant.find({ email: user.email }).select('_id');
        const tenantIds = tenants.map(t => t._id);

        await Lease.updateMany(
            {
                property: property._id,
                tenant: { $in: tenantIds },
                status: { $in: ['pending', 'active'] }
            },
            {
                $set: {
                    status: 'terminated',
                    terms: `Terminated on ${new Date().toLocaleDateString('en-IN')} due to cancellation: ${reason || 'Application withdrawn'}`
                }
            }
        );
    }

    // Unlock property schedule & restore availability if no other active lease occupies it
    if (property) {
        await Property.updateOne(
            { _id: property._id },
            { $pull: { bookedDates: { bookingId: booking._id } } }
        );

        const remainingActiveLease = await Lease.findOne({
            property: property._id,
            status: 'active'
        });

        if (!remainingActiveLease) {
            await Property.updateOne(
                { _id: property._id },
                { $set: { status: 'available', currentTenant: null } }
            );
        }
    }

    // Send notifications to parties
    if (!isTenant) {
        await Notification.create({
            recipient: booking.user,
            sender: req.user.userId,
            title: 'Booking Cancelled By Manager',
            message: `Your booking for ${property?.name || 'property'} has been cancelled by the manager. Reason: ${reason || 'None'}.`,
            type: 'alert',
            link: `/bookings/${booking._id}`
        });
    } else {
        await Notification.create({
            recipient: property?.manager || property?.owner || booking.manager,
            sender: req.user.userId,
            title: 'Booking Cancelled By Tenant',
            message: `Booking ${booking._id.toString().slice(-8)} for ${property?.name || 'property'} has been cancelled by the tenant. Reason: ${reason || 'None'}.`,
            type: 'alert',
            link: `/bookings/${booking._id}`
        });

        await Notification.create({
            recipient: booking.user,
            sender: req.user.userId,
            title: 'Lease Application Cancelled',
            message: `Your booking for ${property?.name || 'property'} has been cancelled successfully.${booking.totalAmount > 0 ? ` Security deposit refund of ₹${booking.totalAmount.toLocaleString('en-IN')} has been scheduled.` : ''}`,
            type: 'info',
            link: `/bookings/${booking._id}`
        });
    }

    logger.info(`[CANCELLATION COMPLETE] bookingId=${booking._id}, previousStatus=${previousStatus}, newStatus=cancelled, paymentStatus=${booking.paymentStatus}`);

    res.status(200).json({
        success: true,
        message: 'Lease application cancelled successfully.',
        data: booking
    });
});

// POST /api/bookings/request (original simplified flow)
export const requestBooking = asyncHandler(async (req, res) => {
    const { propertyId, startDate, endDate, totalAmount, paymentReference, includeMaintenance, maintenanceTermsAccepted, offerId } = req.body;
    const userId = req.user.userId || req.user._id || req.user.id;

    // ══ TENANT SUBSCRIPTION LEASE CAPACITY GUARD ══
    if (userId) {
        const { checkSubscriptionLimit } = await import('../services/subscriptionService.js');
        await checkSubscriptionLimit(userId, 'tenant', 'request_booking');
    }

    const property = await Property.findById(propertyId);
    if (!property) throw new AppError('Property not found', 404);

    // Enforce property validation rules: must be published and status must be available
    if (property.publishStatus !== 'published' || property.status !== 'available' || property.isTest || property.isInternal || property.isArchived || property.isDeleted) {
        throw new AppError('This property is not currently available for booking (it may be inactive, occupied, rented, or under maintenance).', 400);
    }

    // ══ PRIVATE RENT DEAL RESOLUTION & VALIDATION ══
    let validOffer = null;
    if (offerId) {
        const targetOffer = await Offer.findOne({
            _id: offerId,
            property: propertyId,
            fromUser: userId
        });
        if (!targetOffer) {
            throw new AppError('Private deal offer not found or you are not authorized to use this offer.', 404);
        }
        if (targetOffer.status === 'expired' || (targetOffer.expiresAt && new Date() > new Date(targetOffer.expiresAt))) {
            if (targetOffer.status !== 'expired') {
                targetOffer.status = 'expired';
                targetOffer.expiredAt = new Date();
                targetOffer.expirationReason = 'deal_validity_expired';
                await targetOffer.save();
            }
            throw new AppError('This private deal has expired and cannot be used for booking. Please start a new negotiation.', 400);
        }
        if (targetOffer.status !== 'accepted') {
            throw new AppError('This private deal is not in an accepted state and cannot be used for booking.', 400);
        }
        validOffer = targetOffer;
    } else {
        // Automatically check if tenant has an active, accepted, unexpired private deal for this property
        const activeAccepted = await Offer.findOne({
            property: propertyId,
            fromUser: userId,
            status: 'accepted',
            expiresAt: { $gt: new Date() },
            booking: { $exists: false }
        });
        if (activeAccepted) {
            validOffer = activeAccepted;
        }
    }

    // ══ BACKEND AUTHORITY: STRICT DEAL DATE ENFORCEMENT ══
    let effectiveStartDate = startDate;
    let effectiveEndDate = endDate;
    if (validOffer && validOffer.status === 'accepted') {
        effectiveStartDate = validOffer.agreedStartDate || validOffer.startDate || startDate;
        effectiveEndDate = validOffer.agreedEndDate || validOffer.endDate || endDate;
    }

    // Validate 7-day lead time rule (move-in date must be at least 7 days from now)
    const now = new Date();
    const reqStart = new Date(effectiveStartDate);
    const reqEnd = new Date(effectiveEndDate);

    const getLocalDateString = (d) => {
        const year = d.getFullYear();
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    };

    const nowStr = getLocalDateString(now);
    const startStr = typeof effectiveStartDate === 'string' ? effectiveStartDate.split('T')[0] : getLocalDateString(reqStart);

    const d1 = new Date(nowStr);
    const d2 = new Date(startStr);

    const diffTime = d2.getTime() - d1.getTime();
    const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

    if (diffDays < 7) {
        throw new AppError('Tenants must submit a booking request at least 7 days before the intended move-in date.', 400);
    }

    // Enforce overlapping bookings check for Pending/Approved status in Booking collection
    const overlappingBooking = await Booking.findOne({
        property: propertyId,
        status: { $in: ['pending', 'approved'] },
        $or: [
            { startDate: { $lt: reqEnd }, endDate: { $gt: reqStart } }
        ]
    });

    if (overlappingBooking) {
        throw new AppError('The property is already booked or has a pending request for the selected dates.', 409);
    }

    const isFree = property.bookingType === 'free';
    // If a locked private deal exists, maintenance MUST be inherited authoritatively from validOffer!
    const isMaintenanceSelected = validOffer
        ? Boolean(validOffer.maintenanceIncluded)
        : Boolean(includeMaintenance !== undefined ? includeMaintenance : req.body.maintenanceIncluded);

    // If deal locked maintenance, terms were agreed as part of the locked agreement
    const termsAccepted = validOffer
        ? (validOffer.maintenanceIncluded ? true : false)
        : Boolean(maintenanceTermsAccepted);

    if (isMaintenanceSelected && !isFree && !termsAccepted) {
        throw new AppError('You must accept the Maintenance Terms & Conditions to include Maintenance & Repairs coverage.', 400);
    }

    const effectiveRent = validOffer ? validOffer.agreedRent : property.rentAmount;
    const baseDepositOrRent = property.depositAmount || effectiveRent || totalAmount || 0;
    const breakdown = isFree ? { totalPayable: 0, platformFee: 0, maintenanceFee: 0, maintenanceTermsVersion: '1.0' } : await calculatePaymentBreakdown(baseDepositOrRent, isMaintenanceSelected);

    // If validOffer has a locked maintenanceAmount, preserve the exact locked fee
    if (validOffer && isMaintenanceSelected && validOffer.maintenanceAmount !== undefined && validOffer.maintenanceAmount !== null) {
        breakdown.maintenanceFee = validOffer.maintenanceAmount;
        const feePayer = breakdown.feePayer || 'tenant';
        const pFee = breakdown.platformFee || 0;
        const tTax = breakdown.taxAmount || 0;
        if (feePayer === 'tenant') {
            breakdown.totalPayable = Math.round((baseDepositOrRent + breakdown.maintenanceFee + pFee + tTax) * 100) / 100;
        } else if (feePayer === 'split') {
            const halfFee = Math.round(((pFee + tTax) / 2) * 100) / 100;
            breakdown.totalPayable = Math.round((baseDepositOrRent + breakdown.maintenanceFee + halfFee) * 100) / 100;
        } else {
            breakdown.totalPayable = Math.round((baseDepositOrRent + breakdown.maintenanceFee) * 100) / 100;
        }
    }

    const booking = await Booking.create({
        user: userId,
        property: propertyId,
        manager: property.manager || property.owner,
        startDate: effectiveStartDate,
        endDate: effectiveEndDate,
        offer: validOffer ? validOffer._id : undefined,
        agreedRent: validOffer ? validOffer.agreedRent : undefined,
        agreedStartDate: validOffer ? (validOffer.agreedStartDate || validOffer.startDate) : undefined,
        agreedEndDate: validOffer ? (validOffer.agreedEndDate || validOffer.endDate) : undefined,
        listedRent: property.rentAmount,
        totalAmount: isFree ? 0 : breakdown.totalPayable,
        depositAmount: isFree ? 0 : baseDepositOrRent,
        platformFee: isFree ? 0 : breakdown.platformFee,
        maintenanceSelected: isFree ? false : isMaintenanceSelected,
        maintenanceFeeAtBooking: isFree ? 0 : (breakdown.maintenanceFee || 0),
        maintenanceTermsAccepted: isFree ? false : (isMaintenanceSelected && termsAccepted),
        maintenanceTermsAcceptedAt: (isMaintenanceSelected && !isFree) ? new Date() : null,
        maintenanceTermsVersion: (isMaintenanceSelected && !isFree) ? (breakdown.maintenanceTermsVersion || '1.0') : null,
        paymentStatus: isFree ? 'paid' : 'pending',
        paymentReference: isFree ? 'FREE-BOOKING' : 'PENDING',
        status: 'pending',
        escrowStatus: isFree ? 'not_started' : 'not_started',
        bookingDate: new Date(),
    });

    if (validOffer) {
        validOffer.booking = booking._id;
        await validOffer.save();
    }

    addTimeline(booking, 'request_sent');
    if (isFree) addTimeline(booking, 'payment_done');

    await booking.save();

    // Push the pending booking to the property's bookedDates
    await Property.findByIdAndUpdate(propertyId, {
        $push: {
            bookedDates: {
                startDate: effectiveStartDate,
                endDate: effectiveEndDate,
                bookingId: booking._id,
                status: 'pending'
            }
        }
    });

    // Notify Manager
    await Notification.create({
        recipient: property.manager || property.owner,
        sender: req.user.userId,
        title: isFree ? 'New Demo Booking Request' : 'New Booking Request',
        message: `You have a new ${isFree ? 'free/demo ' : ''}booking request for ${property.name}.`,
        type: 'booking',
        link: `/bookings/${booking._id}`,
    });

    // Notify Tenant
    await Notification.create({
        recipient: req.user.userId,
        sender: property.manager || property.owner,
        title: 'Booking Request Submitted',
        message: `Your booking request for ${property.name} has been submitted successfully and is pending manager approval.`,
        type: 'info',
        link: `/bookings/${booking._id}`,
    });

    logger.info(`[BOOKING FLOW] bookingId=${booking._id}, tenantId=${req.user.userId}, propertyId=${propertyId}, managerId=${booking.manager}, status=pending`);
    res.status(201).json({ success: true, data: booking });
});

// GET /api/bookings/my
export const getMyBookings = asyncHandler(async (req, res) => {
    const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
    const filter = { user: req.user.userId };
    if (req.query.propertyId || req.query.property) {
        filter.property = req.query.propertyId || req.query.property;
    }
    if (req.query.status) {
        filter.status = req.query.status;
    }
    const [bookings, total] = await Promise.all([
        Booking.find(filter)
            .populate('property', 'name address images city rating rentAmount depositAmount price')
            .populate('offer', 'dealNumber agreedRent maintenanceIncluded maintenanceAmount')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit),
        Booking.countDocuments(filter)
    ]);
    res.status(200).json({
        success: true,
        data: bookings,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) }
    });
});

import { getManagerPropertyIds } from '../utils/managerHelper.js';

// GET /api/bookings/manager
export const getManagerBookings = asyncHandler(async (req, res) => {
    const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
    const userId = req.user.userId || req.user._id || req.user.id;
    const propIds = await getManagerPropertyIds(userId);
    const baseFilter = {
        $or: [
            { manager: userId },
            { property: { $in: propIds } }
        ]
    };
    const filter = { ...baseFilter };
    if (req.query.status) {
        filter.status = req.query.status;
    }
    if (req.query.propertyId || req.query.property) {
        filter.property = req.query.propertyId || req.query.property;
    }
    const [
        bookings,
        total,
        pendingCount,
        approvedCount,
        paidCount,
        completedCount,
        rejectedCount,
        cancelledCount
    ] = await Promise.all([
        Booking.find(filter)
            .populate('property', 'name address city rentAmount depositAmount price')
            .populate('user', 'firstName lastName email avatar phone')
            .populate('offer', 'dealNumber agreedRent maintenanceIncluded maintenanceAmount')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit),
        Booking.countDocuments(filter),
        Booking.countDocuments({ ...baseFilter, status: 'pending' }),
        Booking.countDocuments({ ...baseFilter, status: 'approved', paymentStatus: { $in: ['pending', 'failed'] } }),
        Booking.countDocuments({ ...baseFilter, status: 'approved', paymentStatus: 'paid' }),
        Booking.countDocuments({ ...baseFilter, status: { $in: ['completed', 'active'] } }),
        Booking.countDocuments({ ...baseFilter, status: 'rejected' }),
        Booking.countDocuments({ ...baseFilter, status: 'cancelled' })
    ]);
    res.status(200).json({
        success: true,
        data: bookings,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        counts: {
            total,
            pending: pendingCount,
            approved: approvedCount,
            paid: paidCount,
            completed: completedCount,
            rejected: rejectedCount,
            cancelled: cancelledCount
        }
    });
});

// PUT /api/bookings/:id/status (legacy)
export const updateBookingStatus = asyncHandler(async (req, res, next) => {
    const { id } = req.params;
    const { status, rejectionReason } = req.body;

    const booking = await Booking.findById(id).populate('property');
    if (!booking) throw new AppError('Booking not found', 404);

    if (booking.manager.toString() !== req.user.userId && req.user.role !== 'admin') {
        throw new AppError('Not authorized', 403);
    }

    // Pass next to the handlers
    if (status === 'approved') return approveBooking({ ...req, params: { id } }, res, next);
    if (status === 'rejected') return rejectBooking({ ...req, body: { rejectionReason } }, res, next);

    booking.status = status;
    await booking.save();
    res.status(200).json({ success: true, data: booking });
});

// GET /api/bookings/:id
export const getBookingById = asyncHandler(async (req, res) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        throw new AppError('Booking not found', 404);
    }

    const booking = await Booking.findById(req.params.id)
        .populate('property')
        .populate('user', 'firstName lastName email phone avatar')
        .populate('manager', 'firstName lastName email phone')
        .populate('offer');

    if (!booking) throw new AppError('Booking not found', 404);

    // Strict Authorization Guard: Requester must be the booking tenant, assigned manager/property manager/owner, or admin
    const requesterId = (req.user?.userId || req.user?._id || req.user?.id || '').toString();
    const bookingTenantId = (booking.user?._id || booking.user || '').toString();
    const bookingManagerId = (booking.manager?._id || booking.manager || '').toString();
    const propertyManagerId = (booking.property?.manager?._id || booking.property?.manager || '').toString();
    const propertyOwnerId = (booking.property?.owner?._id || booking.property?.owner || '').toString();

    const isTenant = Boolean(requesterId && bookingTenantId === requesterId);
    const isManager = Boolean(requesterId && (
        bookingManagerId === requesterId ||
        propertyManagerId === requesterId ||
        propertyOwnerId === requesterId
    ));
    const isAdmin = Boolean(req.user?.role === 'admin' || req.user?.role === 'super_admin' || req.user?.isSuperAdmin);

    if (!isTenant && !isManager && !isAdmin) {
        throw new AppError('Not authorized to access this booking', 403);
    }

    const bookingObj = booking.toObject ? booking.toObject() : { ...booking };

    // Attach linked Lease (if exists)
    let tenantDoc = null;
    if (booking.user?.email) {
        tenantDoc = await Tenant.findOne({ email: booking.user.email });
    }

    let leaseDoc = null;
    if (tenantDoc && booking.property?._id) {
        leaseDoc = await Lease.findOne({
            property: booking.property._id,
            tenant: tenantDoc._id,
            status: { $in: ['active', 'pending'] }
        }).sort({ createdAt: -1 });
    }
    if (!leaseDoc && booking.property?._id) {
        leaseDoc = await Lease.findOne({
            property: booking.property._id,
            status: { $in: ['active', 'pending'] }
        }).sort({ createdAt: -1 });
    }

    // Attach linked Payment (if exists)
    let paymentDoc = null;
    if (booking.razorpayPaymentId) {
        paymentDoc = await Payment.findOne({
            $or: [
                { reference: booking.razorpayPaymentId },
                { razorpayPaymentId: booking.razorpayPaymentId }
            ]
        });
    }
    if (!paymentDoc && booking.property?._id) {
        paymentDoc = await Payment.findOne({
            property: booking.property._id,
            type: 'security_deposit'
        }).sort({ createdAt: -1 });
    }

    bookingObj.linkedLease = leaseDoc ? (leaseDoc.toObject ? leaseDoc.toObject() : leaseDoc) : null;
    bookingObj.linkedPayment = paymentDoc ? (paymentDoc.toObject ? paymentDoc.toObject() : paymentDoc) : null;

    res.status(200).json({ success: true, data: bookingObj });
});

// Simulated Mock Payment (for demo/UI testing)
// This forces a booking into "Paid" status, creates a tenant/lease, and generates a PDF
export const processMockPayment = asyncHandler(async (req, res, next) => {
    // 1. Strict Server-Side Mock Mode Enforcement
    if (!isMockPaymentsEnabled()) {
        throw new AppError('Mock payment simulation is strictly disabled in this environment', 403);
    }

    // 1b. Mock Payment Secret Guard
    const mockSecret = (process.env.MOCK_PAYMENT_SECRET || '').trim();
    if (!mockSecret) {
        throw new AppError('Mock payment signing secret is not configured on this server', 500);
    }

    // 2. Strict Authentication Enforcement
    const userId = req.user?.userId || req.user?._id || req.user?.id;
    if (!userId) {
        throw new AppError('Authentication required to process mock payment', 401);
    }

    try {
        let { propertyId, amount, method, startDate, endDate, leaseId, bookingId, razorpayOrderId, orderId } = req.body;

        // Path A: Booking-based mock payment simulation
        if (bookingId) {
            const booking = await Booking.findById(bookingId).populate('property');
            if (!booking) {
                throw new AppError('Booking not found for payment processing', 404);
            }

            // 3. Strict Ownership & Authorization Check
            if (booking.user.toString() !== userId.toString()) {
                throw new AppError('Forbidden: You are not authorized to process payment for this booking', 403);
            }

            // 4. Valid Payable State Check
            if (booking.status === 'cancelled' || booking.status === 'rejected') {
                throw new AppError(`Cannot process payment for ${booking.status} booking`, 400);
            }

            // 5. Order Existence & Consistency Check
            if (!booking.razorpayOrderId) {
                throw new AppError('No payment order has been initiated for this booking. Please initiate checkout first.', 400);
            }

            const clientOrderId = razorpayOrderId || orderId;
            if (clientOrderId && clientOrderId !== booking.razorpayOrderId) {
                throw new AppError('Payment verification failed. Order ID mismatch.', 400);
            }

            // 5b. Early Idempotency Guard: return existing successful payment result if already paid
            if (booking.paymentStatus === 'paid') {
                logger.info(`[Mock Payment] Booking ${booking._id} already paid for order ${booking.razorpayOrderId}. Returning existing booking idempotently.`);
                return res.status(200).json({
                    success: true,
                    message: 'Booking is already paid. Returning existing payment record.',
                    data: booking
                });
            }

            // 6. Server-Authoritative Identifiers & Signature Generation
            const orderIdToVerify = booking.razorpayOrderId;
            const paymentIdToVerify = `pay_mock_${crypto.randomBytes(12).toString('hex')}`;
            const signatureToVerify = generateMockSignature(orderIdToVerify, paymentIdToVerify);
            const leaseSignature = req.body.signature || null;

            const paidBooking = await verifyAndProcessPaymentInternal({
                bookingId: booking._id,
                razorpayPaymentId: paymentIdToVerify,
                razorpayOrderId: orderIdToVerify,
                razorpaySignature: signatureToVerify,
                signature: leaseSignature
            });

            return res.status(200).json({
                success: true,
                message: 'Mock payment verified and lease processed successfully',
                data: paidBooking
            });
        }

        // Path B: Bill-based mock payment simulation
        const { billId } = req.body;
        if (billId) {
            const Bill = (await import('../models/Bill.js')).default;
            const bill = await Bill.findById(billId);
            if (!bill) {
                throw new AppError('Bill not found', 404);
            }

            // Verify authorized tenant for this bill
            const user = await User.findById(userId).select('email');
            if (!user) {
                throw new AppError('User account not found', 404);
            }

            const tenants = await Tenant.find({ email: user.email });
            const tenantIds = tenants.map(t => t._id.toString());
            const billTenantId = bill.tenant?._id ? bill.tenant._id.toString() : bill.tenant.toString();

            if (!tenantIds.includes(billTenantId)) {
                throw new AppError('Forbidden: Access denied to this bill record', 403);
            }

            if (bill.status === 'paid') {
                return res.status(200).json({
                    success: true,
                    message: 'Bill is already paid',
                    data: bill
                });
            }

            if (['cancelled', 'voided'].includes(bill.status)) {
                throw new AppError(`Cannot pay a bill with status: ${bill.status}`, 400);
            }

            // Authoritative server amount derived strictly from bill.amountDue
            const payment = await Payment.create({
                type: bill.type === 'rent' ? 'rent' : bill.type === 'security_deposit' ? 'security_deposit' : 'rent',
                lease: bill.lease,
                tenant: bill.tenant,
                property: bill.property,
                amount: bill.amountDue,
                amountPaid: bill.amountDue,
                paymentDate: new Date(),
                status: 'paid',
                paymentMethod: method || 'card',
                reference: `MOCK-${Date.now()}`,
                bill: bill._id,
                isMock: true,
            });

            const { syncPaymentToBill } = await import('../services/billSyncService.js');
            await syncPaymentToBill(payment._id);

            return res.status(200).json({
                success: true,
                message: 'Bill payment processed successfully.',
                data: payment
            });
        }

        // Path C: Legacy fallback
        let lease = null;
        if (leaseId) {
            lease = await Lease.findById(leaseId).populate('property');
            if (lease && lease.property) {
                propertyId = lease.property._id || lease.property;
            }
        }

        if (!propertyId) {
            throw new AppError('Missing required parameter: bookingId, billId, or propertyId is required for mock payment', 400);
        }

        const property = await Property.findById(propertyId);
        const user = await User.findById(userId);
        if (!property || !user) {
            console.log('[MockPay] Trace: Missing context. P:', !!property, 'U:', !!user);
            throw new AppError('Context not found', 404);
        }

        // IMPORTANT FALLBACK: Ensure we always have a managerId for required fields
        const managerId = property.manager || property.owner || userId; 
        console.log('[MockPay] Trace: Using managerId:', managerId);

        // ══ TENANT SUBSCRIPTION LEASE CAPACITY GUARD ══
        const { withTenantCapacityLock, assertAndReserveCapacity } = await import('../services/subscriptionService.js');
        let finalLease = null;
        await withTenantCapacityLock(userId, async ({ lockId, session, assertOwnership, registerCompensation }) => {
            await assertAndReserveCapacity(userId, 'tenant', 'mock_payment', { session });
            await assertOwnership?.();

        // 1. Create Booking
        console.log('[MockPay] Trace: Step 1 (Booking)');
        const start = startDate ? new Date(startDate) : new Date();

        const isMaint = req.body.includeMaintenance === true || req.body.maintenanceIncluded === true;
        const maintFeeAtBooking = isMaint ? (req.body.maintenanceFee || 500) : 0;
        const booking = await Booking.create({
            user: userId,
            property: propertyId,
            manager: managerId,
            startDate: start,
            endDate: endDate || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
            totalAmount: Number(amount) || property.rentAmount || 1,
            status: 'approved',
            paymentStatus: 'paid',
            paymentReference: `MOCK-${Date.now()}`,
            escrowStatus: 'released',
            bookingDate: new Date(),
            paymentDate: new Date(),
            maintenanceSelected: isMaint,
            maintenanceFeeAtBooking: maintFeeAtBooking,
            maintenanceTermsAccepted: isMaint,
            maintenanceTermsAcceptedAt: isMaint ? new Date() : null,
            maintenanceTermsVersion: isMaint ? '1.0' : null,
        });

        registerCompensation?.(async () => {
            await Booking.deleteOne({ _id: booking._id });
        });

        // 2. Ensure Tenant
        console.log('[MockPay] Trace: Step 2 (Tenant)');
        let tenant = await Tenant.findOne({ email: user.email, managedBy: managerId });
        if (!tenant) {
            console.log('[MockPay] Trace: Creating new tenant');
            tenant = await Tenant.create({
                firstName: user.firstName,
                lastName: user.lastName,
                email: user.email,
                phone: user.phone || 'N/A',
                managedBy: managerId,
                status: 'active',
                address: 'Simulated Address'
            });
            registerCompensation?.(async () => {
                await Tenant.deleteOne({ _id: tenant._id, leases: { $size: 0 } });
            });
        }

        // 3. Ensure Lease (Reuse active lease if it exists, otherwise create new)
        console.log('[MockPay] Trace: Step 3 (Lease)');

        if (!lease) {
            lease = await Lease.findOne({ 
                tenant: tenant._id, 
                property: propertyId, 
                status: { $in: ['pending', 'active'] }
            });
        }

        if (!lease) {
            console.log('[MockPay] Trace: Creating new lease');
            lease = await Lease.create({
                leaseNumber: `LEASE-MOCK-${Date.now()}`,
                property: propertyId,
                tenant: tenant._id,
                startDate: booking.startDate,
                endDate: booking.endDate,
                rentAmount: booking.agreedRent || property.rentAmount || booking.totalAmount || 1, // Actual property rent or agreed private rent
                depositAmount: property.depositAmount || 0,
                status: 'pending', // Always start as pending; cron job activates it and completes booking
                createdBy: managerId,
                terms: 'Simulated for demo.',
                ...(req.body.signature ? {
                    signature: req.body.signature,
                    signatureType: 'draw',
                    signedBy: `${tenant.firstName} ${tenant.lastName}`,
                    signedAt: new Date(),
                } : {}),
                maintenanceEnabled: isMaint,
                maintenanceAccessStatus: isMaint ? 'included' : 'locked',
                maintenancePlan: isMaint ? 'included' : 'none',
                maintenanceFee: maintFeeAtBooking,
                maintenanceTermsAccepted: isMaint,
                maintenanceTermsAcceptedAt: isMaint ? new Date() : null,
                maintenanceTermsVersion: isMaint ? '1.0' : null,
            });
            registerCompensation?.(async () => {
                await Lease.deleteOne({ _id: lease._id });
            });
        }

        // 4. Record Payment
        console.log('[MockPay] Trace: Step 4 (Payment)');
        
        let safeMethod = 'card';
        if (method === 'upi' || method === 'transfer') safeMethod = 'transfer';
        else if (method && ['cash', 'check', 'transfer', 'card', 'other'].includes(method)) safeMethod = method;

        const actualRent = lease.rentAmount || property.rentAmount || 1;
        const amountPaid = Number(amount) || booking.totalAmount;
        const lateFee = Math.max(0, amountPaid - actualRent);

        const Bill = mongoose.model('Bill');
        const billNumber = `BILL-RENT-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
        const billStatus = amountPaid >= actualRent ? 'paid' : 'partially_paid';

        const breakdownItems = [{ label: 'Base Rent', amount: actualRent }];
        if (lateFee > 0) {
            breakdownItems.push({ label: 'Late Fee', amount: lateFee });
        }

        const bill = await Bill.create({
            billNumber,
            type: 'rent',
            lease: lease._id,
            tenant: tenant._id,
            property: propertyId,
            status: billStatus,
            dueDate: new Date(),
            billingPeriodStart: booking.startDate,
            billingPeriodEnd: new Date(new Date(booking.startDate).setMonth(new Date(booking.startDate).getMonth() + 1)),
            breakdown: breakdownItems,
            amountDue: actualRent + lateFee,
            amountPaid: amountPaid,
            lateFeeApplied: lateFee > 0,
            timeline: [
                { status: 'generated', note: 'Rent Invoice generated automatically.' },
                { status: billStatus, note: `Paid ₹${amountPaid} via Mock ${safeMethod}${lateFee > 0 ? ` (Includes ₹${lateFee} late fee)` : ''}.` }
            ]
        });

        // Check if there is an existing pending/overdue Payment record for this lease
        let payment = await Payment.findOne({
            lease: lease._id,
            status: { $in: ['pending', 'overdue', 'partially_paid', 'generated'] }
        });

        if (payment) {
            payment.status = billStatus;
            payment.amountPaid = (payment.amountPaid || 0) + amountPaid;
            payment.paymentDate = new Date();
            payment.paidAt = new Date();
            payment.paymentMethod = safeMethod;
            payment.reference = booking.paymentReference || payment.reference;
            if (lateFee > 0) {
                payment.lateFee = lateFee;
                payment.lateFeeApplied = true;
            }
            if (!payment.bill) {
                payment.bill = bill._id;
            }
            await payment.save();
        } else {
            payment = await Payment.create({
                lease: lease._id,
                tenant: tenant._id,
                property: propertyId,
                amount: actualRent,
                amountPaid: amountPaid,
                lateFee: lateFee,
                lateFeeApplied: lateFee > 0,
                status: billStatus,
                paymentDate: new Date(),
                paidAt: new Date(),
                dueDate: new Date(),
                paymentMethod: safeMethod,
                reference: booking.paymentReference,
                bill: bill._id
            });
        }

        bill.payment = payment._id;
        await bill.save();

        // Trigger invoice generation (non-blocking background task)
        processPostPayment(payment).catch((error) => {
            console.error('[MockPay] Failed to generate invoice:', error.message);
        });

        // 5. Generate Real PDF (The highlight feature requested)
        console.log('[MockPay] Trace: Step 5 (PDF)');
        try {
            const docUrl = await generateAndUploadLeasePDF(lease, tenant, property);
            lease.documents.push({
                fileId: docUrl.fileId,
                name: 'Residential Lease Agreement (Simulated)',
                url: `/api/files/download/${docUrl.fileId}`,
                uploadedAt: new Date()
            });
            await lease.save();
        } catch (pdfErr) {
            console.error('[MockPay] PDF Step Error (Non-Fatal):', pdfErr.message);
        }

        // Update property status: only occupied if start date has arrived
        console.log('[MockPay] Trace: Finalizing');
        const isFuture = new Date(booking.startDate) > new Date();
        if (!isFuture) {
            await Property.findByIdAndUpdate(propertyId, {
                $set: { status: 'occupied', currentTenant: tenant._id }
            });
        }

        // 7. Notification
        console.log('[MockPay] Trace: Sending notification');
        await Notification.create({
            recipient: userId,
            sender: managerId,
            title: isFuture ? '🏠 Lease Scheduled Successfully' : '🏠 Lease Executed Successfully',
            message: isFuture 
                ? `Your payment was processed. Your mock lease for ${property.name} is scheduled to start on ${new Date(booking.startDate).toLocaleDateString('en-IN')}.`
                : `Your payment was processed. Your mock lease for ${property.name} is now active!`,
            type: 'success',
            link: '/my-lease'
        });

        await assertOwnership?.();
        finalLease = lease;
    });

        console.log('[MockPay] TRACE COMPLETE: SUCCESS');
        res.status(200).json({ 
            success: true, 
            message: 'Payment recorded in history!',
            data: { lease: finalLease } 
        });
    } catch (error) {
        console.error('[MockPay] TRACE ERROR:', error);
        next(error);
    }
});

// GET /api/bookings/:id/receipt
export const getBookingReceipt = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const booking = await Booking.findById(id).populate('property').populate('user');
    if (!booking) throw new AppError('Booking not found', 404);

    const bookingUserId = booking.user?._id ? booking.user._id.toString() : booking.user.toString();
    const isTenant = bookingUserId === req.user.userId;
    const isManager = booking.manager?.toString() === req.user.userId;
    const isSuper = req.user?.role === 'super_admin' || req.user?.isSuperAdmin === true;
    const isAdmin = isSuper || req.user?.role === 'admin';

    if (!isTenant && !isManager && !isAdmin) {
        throw new AppError('Not authorized to access receipt for this booking', 403);
    }

    if (booking.paymentStatus !== 'paid' && booking.status !== 'completed' && booking.status !== 'active') {
        throw new AppError('Receipt is only available for confirmed/paid bookings', 400);
    }

    // Look for associated payment record
    let payment = await Payment.findOne({
        $or: [
            { reference: booking.razorpayPaymentId },
            { razorpayPaymentId: booking.razorpayPaymentId },
            { property: booking.property?._id, type: 'security_deposit' }
        ]
    });

    let bill = null;
    if (payment?.bill) {
        bill = await Bill.findById(payment.bill);
    } else {
        bill = await Bill.findOne({
            property: booking.property?._id,
            type: 'security_deposit'
        });
    }

    // If PDF metadata exists, redirect or return signed URL
    if (payment?.fileId || bill?.fileId) {
        const fileId = payment?.fileId || bill?.fileId;
        req.params.fileId = fileId.toString();
        return getSignedUrlForFile(req, res);
    }

    // If no PDF generated yet but payment and bill exist, generate on the fly
    if (payment && bill) {
        try {
            const viewModel = buildInvoiceViewModel(bill, payment);
            const pdfResult = await generateInvoicePDF(viewModel);
            if (pdfResult?.fileId) {
                bill.fileId = pdfResult.fileId;
                bill.invoiceUrl = `/api/files/download/${pdfResult.fileId}`;
                await bill.save();
                payment.fileId = pdfResult.fileId;
                payment.invoiceUrl = `/api/files/download/${pdfResult.fileId}`;
                await payment.save();
                req.params.fileId = pdfResult.fileId.toString();
                return getSignedUrlForFile(req, res);
            }
        } catch (genErr) {
            logger.warn(`Failed on-demand invoice PDF generation: ${genErr.message}`);
        }
    }

    // Return receipt metadata JSON if direct binary download is unavailable
    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.get('host');
    const invoiceUrl = payment?.invoiceUrl ? (payment.invoiceUrl.startsWith('http') ? payment.invoiceUrl : `${protocol}://${host}${payment.invoiceUrl.startsWith('/') ? '' : '/'}${payment.invoiceUrl}`) : null;

    res.status(200).json({
        success: true,
        data: {
            receiptNumber: `REC-BK-${booking._id.toString().slice(-8).toUpperCase()}`,
            bookingId: booking._id,
            amount: booking.totalAmount,
            paymentDate: booking.paymentDate || booking.updatedAt,
            paymentMethod: 'Card / NetBanking (Razorpay)',
            transactionId: booking.razorpayPaymentId || booking.paymentReference,
            property: booking.property?.name,
            status: 'Paid & Secured in Escrow',
            url: invoiceUrl
        }
    });
});

