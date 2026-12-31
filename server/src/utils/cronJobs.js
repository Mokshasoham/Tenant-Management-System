import cron from 'node-cron';
import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Property from '../models/Property.js';
import NotificationModel from '../models/Notification.js';
import EventService from '../services/eventService.js';

// Backward-compatible Event proxy
const Notification = {
    create: async (data) => {
        try {
            let category = 'system';
            let event = 'cron_alert';
            let priority = 'medium';
            let severity = 'information';

            const titleLower = (data.title || '').toLowerCase();

            if (titleLower.includes('expired') || titleLower.includes('booking')) {
                category = 'booking';
                event = 'cancelled';
                priority = 'high';
                severity = 'warning';
            } else if (titleLower.includes('overdue') || titleLower.includes('late fee') || titleLower.includes('penalty')) {
                category = 'payments';
                event = 'payment_overdue';
                priority = 'critical';
                severity = 'critical';
            } else if (titleLower.includes('reminder') || titleLower.includes('rent') || titleLower.includes('due')) {
                category = 'billing';
                event = 'payment_due';
                priority = 'high';
                severity = 'warning';
            }

            return await EventService.publish({
                recipient: data.recipient,
                category,
                event,
                title: data.title,
                description: data.message,
                sourceModule: category,
                entityType: data.relatedModel || 'System',
                entityId: data.relatedId,
                redirectUrl: data.link || '/dashboard',
                action: 'view',
                priority,
                severity,
                metadata: {
                    relatedId: data.relatedId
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
import Payment from '../models/Payment.js';
import User from '../models/User.js';
import Lease from '../models/Lease.js';
import Tenant from '../models/Tenant.js';
import { sendLateFeeAppliedEmail, sendRentReminderEmail } from '../services/emailService.js';
import verificationService from '../services/verificationService.js';
import NotificationService from '../services/NotificationService.js';
import { getLeaseFeedbackEligibility } from '../services/feedbackService.js';
import { withDistributedLock, generateOwnerId } from '../services/distributedLockService.js';
import { leaseLifecycleService, hasRequiredLeaseSignatures } from '../modules/lease-engine/leaseLifecycleService.js';
import logger from './logger.js';

/**
 * Authoritative lock configurations for TMS core cron jobs.
 * Distinct permanent lock keys with appropriate leases and heartbeats.
 */
export const CORE_CRON_LOCK_CONFIGS = Object.freeze({
    BOOKING_EXPIRATION: {
        lockKey: 'cron:booking_expiration',
        ttlMs: 120000,
        heartbeatIntervalMs: 30000
    },
    LATE_FEES: {
        lockKey: 'cron:late_fees',
        ttlMs: 180000,
        heartbeatIntervalMs: 45000
    },
    RENT_BILLS: {
        lockKey: 'cron:rent_bills',
        ttlMs: 300000,
        heartbeatIntervalMs: 60000
    },
    PAYMENT_REMINDERS: {
        lockKey: 'cron:payment_reminders',
        ttlMs: 180000,
        heartbeatIntervalMs: 45000
    },
    LEASE_ACTIVATION: {
        lockKey: 'cron:lease_activation',
        ttlMs: 120000,
        heartbeatIntervalMs: 30000
    },
    LEASE_EXPIRY: {
        lockKey: 'cron:lease_expiry',
        ttlMs: 180000,
        heartbeatIntervalMs: 45000
    },
    VERIFICATION_MAINTENANCE: {
        lockKey: 'cron:verification_maintenance',
        ttlMs: 300000,
        heartbeatIntervalMs: 60000
    },
    AUTOPAY_PAYMENTS: {
        lockKey: 'cron:autopay_payments',
        ttlMs: 300000,
        heartbeatIntervalMs: 60000
    },
    FEEDBACK_REMINDERS: {
        lockKey: 'cron:feedback_reminders',
        ttlMs: 180000,
        heartbeatIntervalMs: 45000
    }
});

// State tracking for TMS core cron jobs
const tmsCronTasks = new Set();
const activeCronExecutions = new Set();
let isShuttingDown = false;

export const isCronShuttingDown = () => isShuttingDown;
export const setCronShuttingDown = (val) => { isShuttingDown = Boolean(val); };

/**
 * Execute a core cron sweep protected by a distributed lock.
 * Fail-closed on database disconnection or unconfirmed lock state.
 *
 * @param {string} jobName - Human-readable cron job title
 * @param {string} lockKey - Unique MongoDB lock document identifier
 * @param {object} lockConfig - Lock configuration { ttlMs, heartbeatIntervalMs }
 * @param {Function} sweepFn - Async function ({ abortSignal, fencingToken, owner, lockKey }) => Promise<any>
 * @returns {Promise<{ executed: boolean, reason?: string, result?: any }>}
 */
export async function executeDistributedCronJob(jobName, lockKey, lockConfig = {}, sweepFn) {
    if (isShuttingDown) {
        logger.info(`[CRON] Skipping ${jobName} execution because scheduler is shutting down.`);
        return { executed: false, reason: 'SHUTTING_DOWN' };
    }

    const ttlMs = Number(lockConfig.ttlMs) || 60000;
    const heartbeatIntervalMs = Number(lockConfig.heartbeatIntervalMs) || Math.max(500, Math.floor(ttlMs / 4));
    const ownerId = generateOwnerId(lockKey.replace(/^cron:/, 'cron-'));

    try {
        const lockRes = await withDistributedLock(
            lockKey,
            async ({ abortSignal, fencingToken, lockKey: key, owner }) => {
                logger.info(`[CRON] Acquired distributed lock for "${jobName}" (key: ${key}, token: ${fencingToken})`);
                const result = await sweepFn({ abortSignal, fencingToken, owner, lockKey: key });
                logger.info(`[CRON] Completed "${jobName}" under distributed lock (key: ${key}, token: ${fencingToken})`);
                return result;
            },
            {
                ttlMs,
                heartbeatIntervalMs,
                ownerId,
                metadata: {
                    jobName,
                    startedAt: new Date().toISOString()
                }
            }
        );

        if (!lockRes.executed) {
            if (lockRes.reason === 'HELD') {
                logger.info(`[CRON] Skipping ${jobName}: lock "${lockKey}" is currently held by another worker.`);
            } else if (lockRes.reason === 'DB_DISCONNECTED' || lockRes.reason === 'ACQUISITION_ERROR') {
                logger.warn(`[CRON] Skipping ${jobName} (fail-closed): database unavailable or lock error (${lockRes.reason}).`);
            } else {
                logger.warn(`[CRON] Skipping ${jobName}: lock acquisition failed with reason "${lockRes.reason}".`);
            }
            return { executed: false, reason: lockRes.reason };
        }

        return { executed: true, result: lockRes.result };
    } catch (err) {
        logger.error(`[CRON ERROR] Exception executing distributed ${jobName}: ${err.message}`);
        return { executed: false, reason: 'EXCEPTION', error: err };
    }
}

/**
 * Wrap a cron callback with execution tracking and graceful shutdown protection.
 */
export function wrapTrackedCronCallback(jobName, callback) {
    return async (...args) => {
        if (isShuttingDown) {
            logger.info(`[CRON] Skipping ${jobName} execution because scheduler is shutting down.`);
            return;
        }
        let execPromise;
        try {
            execPromise = Promise.resolve().then(() => callback(...args));
            activeCronExecutions.add(execPromise);
            await execPromise;
        } catch (err) {
            logger.error(`[CRON ERROR] Unhandled exception in ${jobName}: ${err.message}`);
        } finally {
            if (execPromise) {
                activeCronExecutions.delete(execPromise);
            }
        }
    };
}

/**
 * Register a TMS core cron task and track its handle.
 */
export function scheduleCoreTask(expression, jobName, callback) {
    const task = cron.schedule(expression, wrapTrackedCronCallback(jobName, callback));
    if (task) {
        tmsCronTasks.add(task);
    }
    return task;
}

/**
 * Detects whether the current execution is running in a deployed environment
 * (production or staging). In deployed environments, standalone fallback without
 * true multi-document transactions is strictly forbidden.
 *
 * @returns {boolean}
 */
export function isDeployedEnvironment() {
    const nodeEnv = (process.env.NODE_ENV || '').toLowerCase();
    const appEnv = (process.env.APP_ENV || '').toLowerCase();
    return ['production', 'staging'].includes(nodeEnv) || ['production', 'staging'].includes(appEnv);
}

/**
 * Classifies whether a MongoError / E11000 is specifically a collision on the
 * recurring-bill unique compound index { lease: 1, type: 1, billingPeriodStart: 1 }.
 *
 * Prevents swallowing unrelated unique collisions (e.g. billNumber_1, _id_).
 *
 * @param {Error|Object} err
 * @returns {boolean}
 */
export function isRecurringBillDuplicateKeyError(err) {
    if (!err) return false;
    const isMongoDup = err.code === 11000 || err.code === 11001 || (typeof err.message === 'string' && err.message.includes('E11000'));
    if (!isMongoDup) return false;

    // 1. Inspect keyPattern object provided by MongoDB driver
    if (err.keyPattern && typeof err.keyPattern === 'object') {
        const keys = Object.keys(err.keyPattern);
        const hasLease = keys.includes('lease');
        const hasType = keys.includes('type');
        const hasBillingPeriodStart = keys.includes('billingPeriodStart');
        if (hasLease && hasType && hasBillingPeriodStart) {
            return true;
        }
        return false;
    }

    // 2. Inspect keyValue object if keyPattern is absent
    if (err.keyValue && typeof err.keyValue === 'object') {
        const keys = Object.keys(err.keyValue);
        const hasLease = keys.includes('lease');
        const hasType = keys.includes('type');
        const hasBillingPeriodStart = keys.includes('billingPeriodStart');
        if (hasLease && hasType && hasBillingPeriodStart) {
            return true;
        }
        return false;
    }

    // 3. Fallback: inspect raw error message for specific index name
    const msg = String(err.message || '');
    if (msg.includes('lease_1_type_1_billingPeriodStart_1')) {
        return true;
    }

    // If message mentions billNumber_1 or other index, explicitly return false
    if (msg.includes('billNumber_1') || msg.includes('index: billNumber')) {
        return false;
    }

    return false;
}

/**
 * Standalone compensating saga fallback for dev/test environments without replica sets.
 * WARNING: Sequential operations are NOT crash-atomic. Replica sets are mandatory in deployed environments.
 *
 * @private
 */
async function applyLateFeeStandaloneSaga({ Bill, Payment, bill, now, abortSignal }) {
    if (isShuttingDown || abortSignal?.aborted) {
        return { updated: false, reason: 'aborted' };
    }

    const currentBill = await Bill.findOne({
        _id: bill._id,
        lateFeeApplied: false,
        status: { $in: ['generated', 'sent', 'viewed', 'partially_paid', 'overdue'] }
    });

    if (!currentBill) {
        return { updated: false, reason: 'already_applied_or_ineligible' };
    }

    const graceLimit = new Date(currentBill.dueDate);
    graceLimit.setDate(graceLimit.getDate() + (currentBill.gracePeriodDays || 0));
    if (graceLimit >= now) {
        return { updated: false, reason: 'within_grace_period' };
    }

    if ((currentBill.amountPaid || 0) >= currentBill.amountDue) {
        return { updated: false, reason: 'already_paid' };
    }

    const lateFeeAmount = Math.round((currentBill.amountDue || 0) * 0.05);
    if (lateFeeAmount <= 0) {
        return { updated: false, reason: 'zero_amount' };
    }

    const updatedBill = await Bill.findOneAndUpdate(
        {
            _id: currentBill._id,
            lateFeeApplied: false,
            amountDue: currentBill.amountDue
        },
        {
            $set: {
                lateFeeApplied: true,
                status: 'overdue'
            },
            $inc: {
                amountDue: lateFeeAmount
            },
            $push: {
                breakdown: {
                    label: 'Late Fee (5%)',
                    amount: lateFeeAmount
                },
                timeline: {
                    status: 'overdue',
                    note: `Overdue! Applied 5% late fee of ₹${lateFeeAmount}`,
                    timestamp: now
                }
            }
        },
        { new: true, returnDocument: 'after' }
    );

    if (!updatedBill) {
        return { updated: false, reason: 'already_applied_or_ineligible' };
    }

    let syncedPayment = null;
    try {
        let targetPayment = null;
        if (currentBill.payment) {
            targetPayment = await Payment.findById(currentBill.payment);
        }
        if (!targetPayment) {
            targetPayment = await Payment.findOne({ bill: currentBill._id });
        }

        if (targetPayment) {
            syncedPayment = await Payment.findOneAndUpdate(
                { _id: targetPayment._id },
                {
                    $set: {
                        amount: updatedBill.amountDue,
                        status: 'overdue',
                        lateFeeApplied: true,
                        lateFee: lateFeeAmount
                    }
                },
                { new: true }
            );
            if (!syncedPayment) {
                throw new Error(`FAILED_TO_UPDATE_SHADOW_PAYMENT: Could not update payment ${targetPayment._id}`);
            }
        } else {
            syncedPayment = await Payment.create({
                type: currentBill.type || 'rent',
                lease: currentBill.lease,
                tenant: currentBill.tenant,
                property: currentBill.property,
                amount: updatedBill.amountDue,
                dueDate: currentBill.dueDate,
                status: 'overdue',
                lateFeeApplied: true,
                lateFee: lateFeeAmount,
                notes: `Shadow payment auto-created during late fee assessment for bill ${currentBill.billNumber || currentBill._id}`,
                bill: currentBill._id
            });
            await Bill.updateOne({ _id: updatedBill._id }, { $set: { payment: syncedPayment._id } });
            updatedBill.payment = syncedPayment._id;
        }
    } catch (paymentErr) {
        // Compensating rollback: undo Bill update so financial records are not left inconsistent
        logger.error(`[CRON] Payment update failed during standalone late fee assessment. Executing compensating rollback for bill ${updatedBill._id}: ${paymentErr.message}`);
        await Bill.findOneAndUpdate(
            { _id: updatedBill._id, lateFeeApplied: true },
            {
                $set: {
                    lateFeeApplied: false,
                    status: currentBill.status
                },
                $inc: {
                    amountDue: -lateFeeAmount
                },
                $pull: {
                    breakdown: { label: 'Late Fee (5%)' },
                    timeline: { note: { $regex: /Applied 5% late fee/ } }
                }
            }
        ).catch((undoErr) => {
            logger.error(`[CRON] Compensating rollback failed for bill ${updatedBill._id}: ${undoErr.message}`);
        });
        throw paymentErr;
    }

    return {
        updated: true,
        bill: updatedBill,
        payment: syncedPayment,
        lateFeeAmount
    };
}

/**
 * Applies a 5% late fee to an overdue bill atomically, consistently, and idempotently.
 *
 * Guarantees:
 * 1. Transactional Atomicity (Replica Set):
 *    - Both Bill update and Payment update are executed within a single MongoDB ClientSession transaction.
 *    - If Payment update fails, the transaction is automatically aborted, rolling back the Bill update completely.
 * 2. Current Amount Validation & CAS Guard:
 *    - Re-reads fresh Bill inside the transaction and calculates the 5% fee from `currentBill.amountDue`.
 *    - CAS condition guarantees that `amountDue: currentBill.amountDue` has not been concurrently modified.
 *    - Re-validates grace period and full payment status on the fresh document.
 * 3. Shadow Payment Integrity:
 *    - Updates the linked shadow Payment atomically matching the Bill's updated amount and overdue status.
 *    - If the Payment is missing, auto-creates it atomically within the same transaction to guarantee consistent financial records.
 * 4. Isolated External Side Effects:
 *    - In-app notification and email transmission are dispatched strictly outside and after successful transaction commit.
 * 5. Standalone Dev/Test Fallback:
 *    - If running on a standalone mongod without replica set support, executes sequential updates with compensating rollback.
 *    - In production/staging environments (`isDeployedEnvironment()`), standalone fallback is strictly rejected with PRODUCTION_TRANSACTIONS_REQUIRED.
 *    - Note: Standalone sequential writes are NOT crash-atomic; transactions are required in production.
 *
 * @param {Object} params
 * @param {Object} params.bill - Bill document (populated or unpopulated)
 * @param {Date} [params.now=new Date()]
 * @param {AbortSignal} [params.abortSignal]
 * @returns {Promise<{ updated: boolean, reason?: string, bill?: Object, payment?: Object, lateFeeAmount?: number }>}
 */
export async function applyLateFeeToBill({ bill, now = new Date(), abortSignal }) {
    if (!bill?._id) return { updated: false, reason: 'invalid_bill' };
    if (isShuttingDown || abortSignal?.aborted) {
        return { updated: false, reason: 'aborted' };
    }

    const Bill = (await import('../models/Bill.js')).default;
    const Payment = (await import('../models/Payment.js')).default;
    const User = (await import('../models/User.js')).default;
    const Tenant = (await import('../models/Tenant.js')).default;

    let session = null;
    try {
        session = await mongoose.startSession();
    } catch {
        session = null;
    }

    let finalUpdatedBill = null;
    let finalSyncedPayment = null;
    let finalLateFeeAmount = 0;
    let outcome = { updated: false, reason: 'not_processed' };

    if (session) {
        try {
            await session.withTransaction(async () => {
                if (isShuttingDown || abortSignal?.aborted) {
                    throw new Error('OPERATION_ABORTED');
                }

                // 1. Transactionally consistent read of current bill
                const currentBill = await Bill.findOne({
                    _id: bill._id,
                    lateFeeApplied: false,
                    status: { $in: ['generated', 'sent', 'viewed', 'partially_paid', 'overdue'] }
                }).session(session);

                if (!currentBill) {
                    outcome = { updated: false, reason: 'already_applied_or_ineligible' };
                    return;
                }

                // 2. Validate grace period on fresh document
                const graceLimit = new Date(currentBill.dueDate);
                graceLimit.setDate(graceLimit.getDate() + (currentBill.gracePeriodDays || 0));
                if (graceLimit >= now) {
                    logger.debug(`[CRON] Bill ${currentBill.billNumber || currentBill._id} is within grace period. Skipping.`);
                    outcome = { updated: false, reason: 'within_grace_period' };
                    return;
                }

                // 3. Validate payment status (skip if already fully paid)
                if ((currentBill.amountPaid || 0) >= currentBill.amountDue) {
                    logger.debug(`[CRON] Bill ${currentBill.billNumber || currentBill._id} is fully paid. Skipping late fee.`);
                    outcome = { updated: false, reason: 'already_paid' };
                    return;
                }

                // 4. Calculate 5% late fee from current amountDue
                const lateFeeAmount = Math.round((currentBill.amountDue || 0) * 0.05);
                if (lateFeeAmount <= 0) {
                    outcome = { updated: false, reason: 'zero_amount' };
                    return;
                }

                // 5. CAS conditional update on Bill
                const updatedBill = await Bill.findOneAndUpdate(
                    {
                        _id: currentBill._id,
                        lateFeeApplied: false,
                        amountDue: currentBill.amountDue
                    },
                    {
                        $set: {
                            lateFeeApplied: true,
                            status: 'overdue'
                        },
                        $inc: {
                            amountDue: lateFeeAmount
                        },
                        $push: {
                            breakdown: {
                                label: 'Late Fee (5%)',
                                amount: lateFeeAmount
                            },
                            timeline: {
                                status: 'overdue',
                                note: `Overdue! Applied 5% late fee of ₹${lateFeeAmount}`,
                                timestamp: now
                            }
                        }
                    },
                    { session, new: true, returnDocument: 'after' }
                );

                if (!updatedBill) {
                    // Concurrent modification of amountDue or lateFeeApplied
                    outcome = { updated: false, reason: 'already_applied_or_ineligible' };
                    return;
                }

                // 6. Find or heal corresponding shadow Payment within the same transaction
                let targetPayment = null;
                if (currentBill.payment) {
                    targetPayment = await Payment.findById(currentBill.payment).session(session);
                }
                if (!targetPayment) {
                    targetPayment = await Payment.findOne({ bill: currentBill._id }).session(session);
                }

                let syncedPayment = null;
                if (targetPayment) {
                    syncedPayment = await Payment.findOneAndUpdate(
                        { _id: targetPayment._id },
                        {
                            $set: {
                                amount: updatedBill.amountDue,
                                status: 'overdue',
                                lateFeeApplied: true,
                                lateFee: lateFeeAmount
                            }
                        },
                        { session, new: true }
                    );

                    if (!syncedPayment) {
                        throw new Error(`FAILED_TO_UPDATE_SHADOW_PAYMENT: Could not update payment ${targetPayment._id}`);
                    }
                } else {
                    // Missing shadow payment healing: create atomically within transaction
                    logger.warn(`[CRON] Bill ${updatedBill.billNumber || updatedBill._id} has no linked shadow payment. Auto-creating within transaction.`);
                    const [createdPayment] = await Payment.create(
                        [
                            {
                                type: currentBill.type || 'rent',
                                lease: currentBill.lease,
                                tenant: currentBill.tenant,
                                property: currentBill.property,
                                amount: updatedBill.amountDue,
                                dueDate: currentBill.dueDate,
                                status: 'overdue',
                                lateFeeApplied: true,
                                lateFee: lateFeeAmount,
                                notes: `Shadow payment auto-created during late fee assessment for bill ${currentBill.billNumber || currentBill._id}`,
                                bill: currentBill._id
                            }
                        ],
                        { session }
                    );
                    syncedPayment = createdPayment;

                    // Update bill to reference the newly created shadow payment
                    await Bill.updateOne(
                        { _id: updatedBill._id },
                        { $set: { payment: syncedPayment._id } },
                        { session }
                    );
                    updatedBill.payment = syncedPayment._id;
                }

                finalUpdatedBill = updatedBill;
                finalSyncedPayment = syncedPayment;
                finalLateFeeAmount = lateFeeAmount;
                outcome = {
                    updated: true,
                    bill: finalUpdatedBill,
                    payment: finalSyncedPayment,
                    lateFeeAmount: finalLateFeeAmount
                };
            });
        } catch (txErr) {
            const isReplicaSetRequired =
                txErr.code === 20 ||
                txErr.message?.includes('replica set') ||
                txErr.message?.includes('Transactions are not supported') ||
                txErr.message?.includes('Transaction numbers are only allowed on a replica set member or mongos');

            if (!isReplicaSetRequired) {
                if (txErr.message === 'OPERATION_ABORTED') {
                    return { updated: false, reason: 'aborted' };
                }
                throw txErr;
            }

            // Standalone mongod detected (local dev/test environment only)
            if (isDeployedEnvironment()) {
                throw new Error('PRODUCTION_TRANSACTIONS_REQUIRED: MongoDB multi-document transactions are required in production/staging environments for late fee assessment.');
            }

            logger.debug('[CRON] Standalone mongod detected. Executing late fee assessment with compensating saga rollback.');
            outcome = await applyLateFeeStandaloneSaga({
                Bill,
                Payment,
                bill,
                now,
                abortSignal
            });
            if (outcome.updated) {
                finalUpdatedBill = outcome.bill;
                finalSyncedPayment = outcome.payment;
                finalLateFeeAmount = outcome.lateFeeAmount;
            }
        } finally {
            await session.endSession().catch(() => {});
        }
    } else {
        // No session support at all
        if (isDeployedEnvironment()) {
            throw new Error('PRODUCTION_TRANSACTIONS_REQUIRED: MongoDB client sessions are required in production/staging environments for late fee assessment.');
        }

        logger.debug('[CRON] No client sessions available. Executing late fee assessment with compensating saga rollback.');
        outcome = await applyLateFeeStandaloneSaga({
            Bill,
            Payment,
            bill,
            now,
            abortSignal
        });
        if (outcome.updated) {
            finalUpdatedBill = outcome.bill;
            finalSyncedPayment = outcome.payment;
            finalLateFeeAmount = outcome.lateFeeAmount;
        }
    }

    if (!outcome.updated || !finalUpdatedBill) {
        return outcome;
    }

    logger.info(`[CRON] Applied Late Fee to Bill: ${finalUpdatedBill.billNumber} (amount: ₹${finalLateFeeAmount})`);

    // 7. Side Effects: Notifications and Emails (Strictly AFTER Transaction Commit)
    try {
        const tenantId = finalUpdatedBill.tenant?._id || finalUpdatedBill.tenant || bill.tenant?._id || bill.tenant;
        let tenantEmail = bill.tenant?.email;
        if (!tenantEmail && tenantId) {
            const tenantDoc = await Tenant.findById(tenantId).select('email');
            tenantEmail = tenantDoc?.email;
        }

        if (tenantEmail) {
            const tenantUser = await User.findOne({ email: tenantEmail });
            if (tenantUser) {
                await Notification.create({
                    recipient: tenantUser._id,
                    title: '⚠️ Late Fee Applied',
                    message: `A 5% late fee (₹${finalLateFeeAmount}) has been applied to your overdue ${finalUpdatedBill.type} bill on ${bill.property?.name || 'Property'}.`,
                    type: 'alert',
                    link: '/bills'
                });

                // Send email alert
                try {
                    const paymentForEmail = finalSyncedPayment || { amount: finalUpdatedBill.amountDue, dueDate: finalUpdatedBill.dueDate };
                    await sendLateFeeAppliedEmail(tenantUser, paymentForEmail, bill.property, finalLateFeeAmount);
                } catch (emailErr) {
                    logger.error(`Failed to send late fee email to ${tenantUser.email}: ${emailErr.message}`);
                }
            }
        }
    } catch (notifErr) {
        logger.error(`[CRON] Failed to send late fee notifications for bill ${finalUpdatedBill.billNumber}: ${notifErr.message}`);
    }

    return outcome;
}

/**
 * Generates an automatic monthly rent bill and shadow payment for an active lease.
 *
 * Guarantees:
 * 1. Deduplication: Pre-checks for existing rent bill for the current billing period.
 * 2. Uniqueness: Compound unique index { lease: 1, type: 1, billingPeriodStart: 1 } guarantees
 *    no duplicate bills can exist for the same logical billing period.
 * 3. Atomic Co-Creation: Generates ObjectIds up front so Bill and Payment reference each other
 *    immediately upon insert (no secondary save roundtrips).
 * 4. Transactional Isolation: Runs inside a MongoDB multi-document transaction when a replica set
 *    is active. In standalone dev/test environments, uses compensating saga rollback if Payment creation
 *    fails so neither record remains orphaned.
 * 5. Specific Duplicate-Key Classification: Catches E11000 errors and only treats them as idempotent
 *    success when they specifically match the recurring bill unique index; unrelated conflicts (e.g. billNumber_1)
 *    are propagated.
 * 6. Isolated External I/O: PDF generation and notification dispatch are executed outside the database transaction.
 *
 * @param {Object} params
 * @param {Object} params.lease - Active Lease document (populated or unpopulated)
 * @param {Date} [params.now=new Date()]
 * @param {AbortSignal} [params.abortSignal]
 * @returns {Promise<{ created: boolean, skipped?: boolean, reason?: string, bill?: Object, payment?: Object }>}
 */
export async function generateRentBillForLease({ lease, now = new Date(), abortSignal }) {
    if (!lease?._id) return { created: false, skipped: true, reason: 'invalid_lease' };
    if (isShuttingDown || abortSignal?.aborted) {
        return { created: false, skipped: true, reason: 'aborted' };
    }

    const Bill = (await import('../models/Bill.js')).default;
    const Payment = (await import('../models/Payment.js')).default;
    const Counter = (await import('../models/Counter.js')).default;
    const User = (await import('../models/User.js')).default;
    const Tenant = (await import('../models/Tenant.js')).default;
    const { generateInvoicePDF, buildInvoiceViewModel } = await import('../services/pdfService.js');

    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);

    // 1. Check if rent bill already exists for this lease in the current month
    const existingBill = await Bill.findOne({
        lease: lease._id,
        type: 'rent',
        billingPeriodStart: { $gte: startOfMonth, $lte: endOfMonth }
    });

    if (existingBill) {
        logger.debug(`[CRON] Rent bill already exists for lease ${lease.leaseNumber || lease._id} in current month. Skipping.`);
        return { created: false, skipped: true, reason: 'already_exists', bill: existingBill };
    }

    logger.info(`[CRON] Generating automatic Rent Bill for Lease: ${lease.leaseNumber || lease._id}`);

    // 2. Generate sequential bill number atomically
    const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '');
    const counter = await Counter.findOneAndUpdate(
        { _id: `BILL-RENT-${dateStr}` },
        { $inc: { seq: 1 } },
        { upsert: true, new: true }
    );
    const seqStr = String(counter.seq).padStart(4, '0');
    const billNumber = `BILL-RENT-${dateStr}-${seqStr}`;

    const dueDate = new Date(now.getFullYear(), now.getMonth(), 5); // default to 5th

    // 3. Pre-allocate ObjectIds for atomic bidirectional linking
    const billId = new mongoose.Types.ObjectId();
    const paymentId = new mongoose.Types.ObjectId();

    const tenantId = lease.tenant?._id || lease.tenant;
    const propertyId = lease.property?._id || lease.property;

    const billData = {
        _id: billId,
        billNumber,
        type: 'rent',
        lease: lease._id,
        tenant: tenantId,
        property: propertyId,
        status: 'generated',
        dueDate,
        billingPeriodStart: startOfMonth,
        billingPeriodEnd: endOfMonth,
        breakdown: [{ label: 'Monthly Rent', amount: lease.rentAmount }],
        amountDue: lease.rentAmount,
        timeline: [
            { status: 'draft', note: 'Rent bill drafted automatically.' },
            { status: 'generated', note: 'Rent bill generated automatically.' }
        ],
        payment: paymentId
    };

    const paymentData = {
        _id: paymentId,
        type: 'rent',
        lease: lease._id,
        tenant: tenantId,
        property: propertyId,
        amount: lease.rentAmount,
        dueDate,
        status: 'pending',
        notes: `Automatic monthly rent invoice - Ref: ${billNumber}`,
        bill: billId
    };

    let billDoc = null;
    let paymentDoc = null;

    // 4. Transactional creation with fallback
    let session = null;
    try {
        session = await mongoose.startSession();
    } catch {
        session = null;
    }

    if (session) {
        try {
            await session.withTransaction(async () => {
                // Secondary check under snapshot isolation
                const inTxExisting = await Bill.findOne({
                    lease: lease._id,
                    type: 'rent',
                    billingPeriodStart: { $gte: startOfMonth, $lte: endOfMonth }
                }).session(session);

                if (inTxExisting) {
                    billDoc = inTxExisting;
                    return;
                }

                const [b] = await Bill.create([billData], { session });
                const [p] = await Payment.create([paymentData], { session });
                billDoc = b;
                paymentDoc = p;
            });
        } catch (txErr) {
            const isReplicaSetRequired =
                txErr.code === 20 ||
                txErr.message?.includes('replica set') ||
                txErr.message?.includes('Transactions are not supported') ||
                txErr.message?.includes('Transaction numbers are only allowed on a replica set member or mongos');

            if (!isReplicaSetRequired) {
                // Check if this was specifically a recurring bill duplicate key conflict (E11000)
                if (isRecurringBillDuplicateKeyError(txErr)) {
                    const existingAfterConflict = await Bill.findOne({
                        lease: lease._id,
                        type: 'rent',
                        billingPeriodStart: { $gte: startOfMonth, $lte: endOfMonth }
                    });
                    if (existingAfterConflict) {
                        logger.info(`[CRON] Idempotent duplicate rent bill suppressed for lease ${lease.leaseNumber || lease._id} (bill: ${existingAfterConflict.billNumber}). Skipping.`);
                        return { created: false, skipped: true, reason: 'duplicate_key_idempotent', bill: existingAfterConflict };
                    }
                }
                // Propagate unrelated errors (e.g. billNumber_1 collisions, connection errors)
                throw txErr;
            }

            // Standalone mongod detected (local dev/test environment)
            if (isDeployedEnvironment()) {
                throw new Error('PRODUCTION_TRANSACTIONS_REQUIRED: MongoDB multi-document transactions are required in production/staging environments for rent billing.');
            }

            logger.debug(`[CRON] Standalone mongod detected. Executing rent bill creation with compensating saga rollback.`);
            billDoc = null;
            paymentDoc = null;
            try {
                billDoc = await Bill.create(billData);
                paymentDoc = await Payment.create(paymentData);
            } catch (sagaErr) {
                // Compensating rollback: delete newly created Bill if Payment creation fails
                if (billDoc?._id) {
                    await Bill.deleteOne({ _id: billDoc._id }).catch((delErr) => {
                        logger.error(`[CRON] Compensating rollback failed for bill ${billDoc._id}: ${delErr.message}`);
                    });
                    billDoc = null;
                }
                if (isRecurringBillDuplicateKeyError(sagaErr)) {
                    const existingAfterConflict = await Bill.findOne({
                        lease: lease._id,
                        type: 'rent',
                        billingPeriodStart: { $gte: startOfMonth, $lte: endOfMonth }
                    });
                    if (existingAfterConflict) {
                        logger.info(`[CRON] Idempotent duplicate rent bill suppressed for lease ${lease.leaseNumber || lease._id} (bill: ${existingAfterConflict.billNumber}). Skipping.`);
                        return { created: false, skipped: true, reason: 'duplicate_key_idempotent', bill: existingAfterConflict };
                    }
                }
                throw sagaErr;
            }
        } finally {
            await session.endSession().catch(() => {});
        }
    } else {
        // No session support at all
        if (isDeployedEnvironment()) {
            throw new Error('PRODUCTION_TRANSACTIONS_REQUIRED: MongoDB client sessions are required in production/staging environments for rent billing.');
        }
        try {
            billDoc = await Bill.create(billData);
            paymentDoc = await Payment.create(paymentData);
        } catch (createErr) {
            if (billDoc?._id) {
                await Bill.deleteOne({ _id: billDoc._id }).catch(() => {});
                billDoc = null;
            }
            if (isRecurringBillDuplicateKeyError(createErr)) {
                const existingAfterConflict = await Bill.findOne({
                    lease: lease._id,
                    type: 'rent',
                    billingPeriodStart: { $gte: startOfMonth, $lte: endOfMonth }
                });
                if (existingAfterConflict) {
                    logger.info(`[CRON] Idempotent duplicate rent bill suppressed for lease ${lease.leaseNumber || lease._id}. Skipping.`);
                    return { created: false, skipped: true, reason: 'duplicate_key_idempotent', bill: existingAfterConflict };
                }
            }
            throw createErr;
        }
    }

    if (!billDoc || !paymentDoc) {
        return { created: false, skipped: true, reason: 'already_exists_or_not_created' };
    }

    // 5. External Side Effects: PDF Generation, Notifications, Emails (OUTSIDE database transaction)
    try {
        const viewModel = buildInvoiceViewModel(billDoc, paymentDoc);
        const pdfData = await generateInvoicePDF(viewModel, lease.tenant, lease.property, lease);

        const validPdfFileId = pdfData?.fileId instanceof mongoose.Types.ObjectId
            ? pdfData.fileId.toHexString()
            : (typeof pdfData?.fileId === 'string' && /^[a-fA-F0-9]{24}$/.test(pdfData.fileId.trim())
                ? pdfData.fileId.trim()
                : (pdfData?.fileId && typeof pdfData.fileId === 'object' && typeof pdfData.fileId.toHexString === 'function' && /^[a-fA-F0-9]{24}$/.test(pdfData.fileId.toHexString())
                    ? pdfData.fileId.toHexString()
                    : null));

        if (validPdfFileId) {
            const canonicalInvoiceUrl = `/api/files/download/${validPdfFileId}`;
            await Bill.updateOne({ _id: billDoc._id }, { $set: { invoiceUrl: canonicalInvoiceUrl, fileId: pdfData.fileId } });
            await Payment.updateOne({ _id: paymentDoc._id }, { $set: { invoiceUrl: canonicalInvoiceUrl, fileId: pdfData.fileId } });
            billDoc.invoiceUrl = canonicalInvoiceUrl;
            billDoc.fileId = pdfData.fileId;
            paymentDoc.invoiceUrl = canonicalInvoiceUrl;
            paymentDoc.fileId = pdfData.fileId;
        }

        // Notify tenant
        let tenantEmail = lease.tenant?.email;
        if (!tenantEmail && tenantId) {
            const tenantDoc = await Tenant.findById(tenantId).select('email');
            tenantEmail = tenantDoc?.email;
        }

        if (tenantEmail) {
            const tenantUser = await User.findOne({ email: tenantEmail });
            if (tenantUser) {
                await Notification.create({
                    recipient: tenantUser._id,
                    title: '📄 Rent Bill Generated',
                    message: `Your rent invoice for ${startOfMonth.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })} has been generated. Due on ${dueDate.toLocaleDateString('en-IN')}.`,
                    type: 'info',
                    link: '/bills'
                });

                try {
                    const { sendPaymentReceiptEmail } = await import('../services/emailService.js');
                    await sendPaymentReceiptEmail(lease.tenant, paymentDoc, lease.property, pdfData || {});
                } catch (emailErr) {
                    logger.error(`Failed to send rent bill email to ${tenantUser.email}: ${emailErr.message}`);
                }
            }
        }
    } catch (sideEffectErr) {
        logger.error(`[CRON] Non-fatal side effect error for bill ${billDoc.billNumber}: ${sideEffectErr.message}`);
    }

    return { created: true, bill: billDoc, payment: paymentDoc };
}

export const startCronJobs = () => {
    if (tmsCronTasks.size > 0) {
        logger.warn('[CRON] Core cron jobs already started. Skipping duplicate registration.');
        return Array.from(tmsCronTasks);
    }
    isShuttingDown = false;

    // 1. Run exactly at minute 0 of every hour
    scheduleCoreTask('0 * * * *', 'Hourly Booking Expiration Check', async () => {
        await executeDistributedCronJob(
            'Hourly Booking Expiration Check',
            CORE_CRON_LOCK_CONFIGS.BOOKING_EXPIRATION.lockKey,
            CORE_CRON_LOCK_CONFIGS.BOOKING_EXPIRATION,
            async ({ abortSignal }) => {
                logger.info('[CRON] Initializing precise hourly active-booking expiration check...');
                try {
                    // Compute the exact threshold for 48 hours ago
                    const threshold = new Date(Date.now() - 48 * 60 * 60 * 1000);
                    const now = new Date();
                    
                    const expiredBookings = await Booking.find({
                        status: 'approved',
                        paymentStatus: 'pending',
                        $or: [
                            { approvalDate: { $lt: threshold } },
                            { approvalDate: { $exists: false }, updatedAt: { $lt: threshold } }
                        ],
                        $and: [
                            {
                                $or: [
                                    { checkoutExpiresAt: null },
                                    { checkoutExpiresAt: { $exists: false } },
                                    { checkoutExpiresAt: { $lt: now } }
                                ]
                            }
                        ]
                    });

                    if (expiredBookings.length === 0) {
                        logger.debug('[CRON] No stagnant bookings detected. Sleeping.');
                    } else {
                        for (const booking of expiredBookings) {
                            if (isShuttingDown || abortSignal?.aborted) {
                                logger.info('[CRON] Booking expiration sweep halted at safe boundary due to shutdown or lock cancellation.');
                                break;
                            }
                            logger.info(`[CRON] Executing TTL Expiration protocol on stagnant booking: ${booking._id}`);
                            
                            // Formally cancel the legal holding
                            booking.status = 'cancelled';
                            booking.timeline.push({ 
                                event: 'cancelled', 
                                timestamp: new Date(), 
                                note: 'Mechanical booking expiration applied automatically due to severe non-payment within 48-hour compliance window.' 
                            });
                            await booking.save();

                            // Mechanically decouple the target property calendar lock
                            if (booking.property) {
                                await Property.updateOne(
                                    { _id: booking.property },
                                    { $pull: { bookedDates: { bookingId: booking._id } } }
                                );
                            }

                            // Notify User dynamically
                            await Notification.create({
                                recipient: booking.user,
                                sender: booking.manager,
                                title: 'Escrow Lock Expired',
                                message: `Your approved property holding period has legally expired mechanically because the physical security deposit escrow was not engaged within the 48-hour window. The property has been returned into the marketplace pool.`,
                                type: 'alert',
                                link: '/dashboard'
                            });
                        }
                        logger.info(`[CRON] Successfully decoupled ${expiredBookings.length} stagnant bookings.`);
                    }
                } catch (error) {
                    logger.error(`[CRON ERROR] Severe exception encountered during expiration scrubbing daemon iteration: ${error.message}`);
                }
            }
        );
    });

    // 2. Run every midnight to check for overdue bills and apply late fees
    scheduleCoreTask('0 0 * * *', 'Daily Late Fee Assessment Sweep', async () => {
        await executeDistributedCronJob(
            'Daily Late Fee Assessment Sweep',
            CORE_CRON_LOCK_CONFIGS.LATE_FEES.lockKey,
            CORE_CRON_LOCK_CONFIGS.LATE_FEES,
            async ({ abortSignal }) => {
                logger.info('[CRON] Initializing Daily Late Fee assessment sweep...');
                try {
                    const Bill = (await import('../models/Bill.js')).default;
                    const now = new Date();
                    
                    // Find bills that are past due date + gracePeriodDays and don't have lateFeeApplied
                    const overdueBills = await Bill.find({
                        status: { $in: ['generated', 'sent', 'viewed', 'partially_paid', 'overdue'] },
                        dueDate: { $lt: now },
                        lateFeeApplied: false
                    }).populate('property').populate('tenant');

                    for (const bill of overdueBills) {
                        if (isShuttingDown || abortSignal?.aborted) {
                            logger.info('[CRON] Late fee assessment sweep halted at safe boundary due to shutdown or lock cancellation.');
                            break;
                        }

                        try {
                            await applyLateFeeToBill({ bill, now, abortSignal });
                        } catch (billErr) {
                            logger.error(`[CRON] Error applying late fee to bill ${bill.billNumber || bill._id}: ${billErr.message}`);
                        }
                    }
                } catch (error) {
                    logger.error(`[CRON ERROR] Late Fee daemon exception: ${error.message}`);
                }
            }
        );
    });

    // 3. Run every midnight to generate Rent Bills automatically
    scheduleCoreTask('0 0 * * *', 'Daily Rent Bill Generation Sweep', async () => {
        await executeDistributedCronJob(
            'Daily Rent Bill Generation Sweep',
            CORE_CRON_LOCK_CONFIGS.RENT_BILLS.lockKey,
            CORE_CRON_LOCK_CONFIGS.RENT_BILLS,
            async ({ abortSignal }) => {
                logger.info('[CRON] Initializing Daily Rent Bill Generation sweep...');
                try {
                    const activeLeases = await Lease.find({ status: 'active' }).populate('tenant property');

                    for (const lease of activeLeases) {
                        if (isShuttingDown || abortSignal?.aborted) {
                            logger.info('[CRON] Rent Bill generation sweep halted at safe boundary due to shutdown or lock cancellation.');
                            break;
                        }

                        try {
                            await generateRentBillForLease({ lease, abortSignal });
                        } catch (leaseErr) {
                            logger.error(`[CRON] Error generating rent bill for lease ${lease.leaseNumber || lease._id}: ${leaseErr.message}`);
                        }
                    }
                } catch (error) {
                    logger.error(`[CRON ERROR] Rent Bill Generation sweep exception: ${error.message}`);
                }
            }
        );
    });

    // 4. Run every midnight to check for upcoming rent due dates and send reminders
    scheduleCoreTask('0 0 * * *', 'Daily Payment Reminder Sweep', async () => {
        await executeDistributedCronJob(
            'Daily Payment Reminder Sweep',
            CORE_CRON_LOCK_CONFIGS.PAYMENT_REMINDERS.lockKey,
            CORE_CRON_LOCK_CONFIGS.PAYMENT_REMINDERS,
            async ({ abortSignal }) => {
                logger.info('[CRON] Initializing Daily Payment Reminder sweep...');
                try {
                    const Bill = (await import('../models/Bill.js')).default;
                    const now = new Date();
                    
                    const activeBills = await Bill.find({
                        status: { $in: ['generated', 'sent', 'viewed', 'partially_paid', 'overdue'] }
                    }).populate('property').populate('tenant');

                    for (const bill of activeBills) {
                        if (isShuttingDown || abortSignal?.aborted) {
                            logger.info('[CRON] Payment reminder sweep halted at safe boundary due to shutdown or lock cancellation.');
                            break;
                        }
                        if (!bill.tenant) continue;
                        const tenantUser = await User.findOne({ email: bill.tenant.email });
                        if (!tenantUser) continue;

                        let reminderType = null;
                        const billDueDate = new Date(bill.dueDate);
                        
                        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
                        const due = new Date(billDueDate.getFullYear(), billDueDate.getMonth(), billDueDate.getDate());
                        
                        const diffTime = due - today;
                        const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

                        if (diffDays === 3 && !bill.remindersSent.includes('T-3')) {
                            reminderType = 'T-3';
                        } else if (diffDays === 0 && !bill.remindersSent.includes('T-0')) {
                            reminderType = 'T-0';
                        } else if (bill.status === 'overdue' && !bill.remindersSent.includes('overdue')) {
                            reminderType = 'overdue';
                        }

                        if (reminderType) {
                            logger.info(`[CRON] Sending payment reminder (${reminderType}) to: ${tenantUser.email} for bill ${bill.billNumber}`);

                            let title = '⏰ Payment Reminder';
                            let message = `Reminder: Your ${bill.type} bill of ₹${bill.amountDue} is due on ${billDueDate.toLocaleDateString()}.`;

                            if (reminderType === 'T-0') {
                                title = '⚡ Bill Due Today';
                                message = `Friendly reminder: Your ${bill.type} bill of ₹${bill.amountDue} is due today! Please pay to avoid late fees.`;
                            } else if (reminderType === 'overdue') {
                                title = '⚠️ Overdue Bill Notice';
                                message = `Urgent: Your ${bill.type} bill of ₹${bill.amountDue} is overdue. Please settle it immediately.`;
                            }

                            // Create Notification
                            await Notification.create({
                                recipient: tenantUser._id,
                                title,
                                message,
                                type: reminderType === 'overdue' ? 'alert' : 'info',
                                link: '/bills'
                            });

                            // Email reminder
                            try {
                                await sendRentReminderEmail(tenantUser, bill.payment ? { amount: bill.amountDue, dueDate: bill.dueDate } : bill, bill.property);
                            } catch (emailErr) {
                                logger.error(`Failed to send reminder email to ${tenantUser.email}: ${emailErr.message}`);
                            }

                            bill.remindersSent.push(reminderType);
                            await bill.save();
                        }
                    }
                } catch (error) {
                    logger.error(`[CRON ERROR] Payment Reminder sweep exception: ${error.message}`);
                }
            }
        );
    });

    // 5. Sweep every 5 minutes for pending leases whose start date has arrived to activate them
    scheduleCoreTask('*/5 * * * *', '5-Minute Lease Activation Sweep', async () => {
        await executeDistributedCronJob(
            '5-Minute Lease Activation Sweep',
            CORE_CRON_LOCK_CONFIGS.LEASE_ACTIVATION.lockKey,
            CORE_CRON_LOCK_CONFIGS.LEASE_ACTIVATION,
            async ({ abortSignal }) => {
                logger.info('[CRON] Initializing precise 5-minute Lease Activation check sweep...');
                try {
                    const now = new Date();
                    // Find all pending leases where the start date is <= now AND the lease has been signed
                    const upcomingLeases = await Lease.find({
                        status: 'pending',
                        startDate: { $lte: now },
                        signature: { $exists: true, $ne: null },
                    });

                    if (upcomingLeases.length > 0) {
                        logger.info(`[CRON] Detected ${upcomingLeases.length} candidate leases for activation.`);
                        for (const lease of upcomingLeases) {
                            if (isShuttingDown || abortSignal?.aborted) {
                                logger.info('[CRON] Lease activation sweep halted at safe boundary due to shutdown or lock cancellation.');
                                break;
                            }

                            // ── Checklist Guard 1: Security deposit must be paid ──
                            const booking = await Booking.findOne({
                                property: lease.property,
                                status: { $in: ['approved', 'active', 'completed'] },
                            }).sort({ createdAt: -1 });

                            if (!booking || booking.paymentStatus !== 'paid') {
                                logger.debug(`[CRON] Skipping lease ${lease.leaseNumber}: deposit not paid.`);
                                continue;
                            }

                            // ── Checklist Guard 2: Tenant profile + KYC ──
                            // Find User record for this tenant
                            const tenantDoc = await Tenant.findById(lease.tenant).select('email');
                            if (!tenantDoc) {
                                logger.debug(`[CRON] Skipping lease ${lease.leaseNumber}: tenant record not found.`);
                                continue;
                            }
                            const tenantUser = await User.findOne({ email: tenantDoc.email })
                                .select('firstName lastName phone kycDocuments');

                            if (!tenantUser || !tenantUser.firstName || !tenantUser.lastName || !tenantUser.phone) {
                                logger.debug(`[CRON] Skipping lease ${lease.leaseNumber}: tenant profile incomplete.`);
                                continue;
                            }

                            if (!tenantUser.kycDocuments || tenantUser.kycDocuments.length === 0) {
                                logger.debug(`[CRON] Skipping lease ${lease.leaseNumber}: KYC documents missing.`);
                                continue;
                            }

                            // ── All checklist items passed — activate the lease ──
                            lease.status = 'active';
                            await lease.save();

                            if (hasRequiredLeaseSignatures(lease) && lease.documentGeneration?.status !== 'completed') {
                                await leaseLifecycleService.dispatch('LEASE_ACTIVATED', {
                                    leaseId: lease._id,
                                }).catch(err => logger.error(`[CRON] Lease PDF dispatch error for ${lease.leaseNumber}: ${err.message}`));
                            }

                            // Update property status to occupied and set currentTenant
                            await Property.findByIdAndUpdate(lease.property, {
                                $set: { status: 'occupied', currentTenant: lease.tenant }
                            });

                            // Find and complete the corresponding booking
                            const approvedBooking = await Booking.findOne({
                                property: lease.property,
                                user: tenantUser._id,
                                status: 'approved',
                            }).sort({ createdAt: -1 });

                            if (approvedBooking) {
                                approvedBooking.status = 'completed';
                                approvedBooking.completedDate = new Date();
                                approvedBooking.timeline.push({
                                    event: 'completed',
                                    timestamp: new Date(),
                                    note: 'Lease activated. Booking formally marked completed.'
                                });
                                await approvedBooking.save();
                                logger.info(`[CRON] Booking ${approvedBooking._id} set to completed as lease started.`);

                                // Send Booking Completed notification
                                await Notification.create({
                                    recipient: approvedBooking.user,
                                    sender: lease.createdBy,
                                    title: 'Booking Completed',
                                    message: `Your booking for property under lease ${lease.leaseNumber} has been successfully completed.`,
                                    type: 'success',
                                    link: `/bookings/${approvedBooking._id}`
                                });
                            }

                            // Send notification to Tenant
                            await Notification.create({
                                recipient: tenantUser._id,
                                title: '🎉 Lease Activated!',
                                message: `Your lease ${lease.leaseNumber} has officially started today and is now active.`,
                                type: 'success',
                                link: '/my-lease'
                            });

                            logger.info(`[CRON] Lease ${lease.leaseNumber} activated automatically. Property set to occupied.`);
                        }
                    }
                } catch (error) {
                    logger.error(`[CRON ERROR] Lease Activation daemon exception: ${error.message}`);
                }
            }
        );
    });

    // 6. Daily sweep for Lease Expiry Reminders and Rollover/Activation
    scheduleCoreTask('0 0 * * *', 'Daily Lease Expiry and Rollover Sweep', async () => {
        await executeDistributedCronJob(
            'Daily Lease Expiry and Rollover Sweep',
            CORE_CRON_LOCK_CONFIGS.LEASE_EXPIRY.lockKey,
            CORE_CRON_LOCK_CONFIGS.LEASE_EXPIRY,
            async ({ abortSignal }) => {
                logger.info('[CRON] Initializing daily Lease Expiry and Rollover sweep...');
                try {
                    const now = new Date();
                    const activeLeases = await Lease.find({ status: 'active' });
                    for (const lease of activeLeases) {
                        if (isShuttingDown || abortSignal?.aborted) {
                            logger.info('[CRON] Lease expiry and rollover sweep halted at safe boundary due to shutdown or lock cancellation.');
                            break;
                        }
                        const diffTime = new Date(lease.endDate) - now;
                        const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

                        // Reminders at 30, 15, 7, 1 days
                        const intervals = [30, 15, 7, 1];
                        if (intervals.includes(diffDays)) {
                            if (!lease.sentReminders.includes(diffDays)) {
                                const tenantRecord = await Tenant.findById(lease.tenant);
                                const tenantUser = await User.findOne({ email: tenantRecord?.email });
                                const propertyRecord = await Property.findById(lease.property);
                                const propName = propertyRecord?.name || 'residence';

                                // Notify Tenant
                                if (tenantUser) {
                                    await Notification.create({
                                        recipient: tenantUser._id,
                                        sender: lease.createdBy,
                                        title: 'Lease Expiry Warning',
                                        message: `Your lease for ${propName} will expire on ${new Date(lease.endDate).toLocaleDateString()}. Please choose whether you want to Renew your lease or Move Out.`,
                                        type: 'warning',
                                        link: '/my-lease'
                                    });
                                }

                                // Notify Manager
                                await Notification.create({
                                    recipient: lease.createdBy,
                                    sender: lease.createdBy,
                                    title: 'Lease Approaching Expiry',
                                    message: `Tenant's lease for ${propName} will expire soon. Awaiting tenant response.`,
                                    type: 'info',
                                    link: '/leases'
                                });

                                lease.sentReminders.push(diffDays);
                                lease.lastReminderSent = now;
                                
                                const idx = intervals.indexOf(diffDays);
                                if (idx !== -1 && idx < intervals.length - 1) {
                                    const nextInterval = intervals[idx + 1];
                                    const nextDate = new Date(lease.endDate);
                                    nextDate.setDate(nextDate.getDate() - nextInterval);
                                    lease.nextReminderDate = nextDate;
                                }
                                await lease.save();
                            }
                        }

                        // Daily Expiry Check
                        if (diffDays <= 0) {
                            lease.status = 'expired';
                            lease.leaseDecision = 'expired';
                            await lease.save();

                            logger.info(`[CRON] Lease ${lease.leaseNumber} expired.`);

                            // If a pending future lease exists for this property, activate it!
                            const futureLease = await Lease.findOne({
                                property: lease.property,
                                status: 'pending',
                                renewedFrom: lease._id
                            });

                            if (futureLease) {
                                futureLease.status = 'active';
                                await futureLease.save();

                                const tenantRecord = await Tenant.findById(futureLease.tenant);
                                const tenantUser = await User.findOne({ email: tenantRecord?.email });
                                if (tenantUser) {
                                    const booking = await Booking.findOne({
                                        property: lease.property,
                                        user: tenantUser._id,
                                        status: 'approved'
                                    });
                                    if (booking) {
                                        booking.status = 'completed';
                                        booking.completedDate = new Date();
                                        await booking.save();
                                    }
                                }
                                logger.info(`[CRON] Future lease ${futureLease.leaseNumber} activated automatically upon expiry of old lease.`);
                            } else {
                                const propertyRecord = await Property.findById(lease.property);
                                if (propertyRecord) {
                                    propertyRecord.currentTenant = null;
                                    propertyRecord.status = 'available';
                                    propertyRecord.leases = propertyRecord.leases.filter(l => l.toString() !== lease._id.toString());
                                    await propertyRecord.save();
                                }
                            }
                        }
                    }
                } catch (err) {
                    logger.error(`[CRON ERROR] Daily lease expiry runner exception: ${err.message}`);
                }
            }
        );
    });

    // 7. Run every midnight to perform Verification Retention & Reconciliation Maintenance
    scheduleCoreTask('0 0 * * *', 'Daily Verification Maintenance Sweep', async () => {
        await executeDistributedCronJob(
            'Daily Verification Maintenance Sweep',
            CORE_CRON_LOCK_CONFIGS.VERIFICATION_MAINTENANCE.lockKey,
            CORE_CRON_LOCK_CONFIGS.VERIFICATION_MAINTENANCE,
            async ({ abortSignal }) => {
                logger.info('[CRON] Initializing Daily Verification Maintenance & Retention Purge sweep...');
                try {
                    if (isShuttingDown || abortSignal?.aborted) return;
                    const result = await verificationService.runVerificationMaintenanceJobs({
                        abortSignal,
                        isShuttingDown: () => isShuttingDown
                    });
                    if (result?.skipped) {
                        logger.warn(`[CRON] Verification maintenance sweep skipped: ${result.reason}`);
                    } else if (result) {
                        logger.info(`[CRON] Verification maintenance sweep completed. Reconciled: ${result.abandonedSessionsReconciled}, Video KYC Purged: ${result.videoKycMetadataPurged}, Facial Purged: ${result.facialMetadataPurged}${result.aborted ? ' (halted early at safe boundary)' : ''}`);
                    }
                } catch (error) {
                    logger.error(`[CRON ERROR] Verification Maintenance daemon exception: ${error.message}`);
                }
            }
        );
    });

    // 8. Run every midnight to execute scheduled Auto-Pay rent payments
    scheduleCoreTask('0 0 * * *', 'Daily Auto-Pay Rent Payments Sweep', async () => {
        await executeDistributedCronJob(
            'Daily Auto-Pay Rent Payments Sweep',
            CORE_CRON_LOCK_CONFIGS.AUTOPAY_PAYMENTS.lockKey,
            CORE_CRON_LOCK_CONFIGS.AUTOPAY_PAYMENTS,
            async ({ abortSignal }) => {
                try {
                    if (isShuttingDown || abortSignal?.aborted) return;
                    const { processDueAutoPayments } = await import('../controllers/autoPayController.js');
                    await processDueAutoPayments();
                } catch (error) {
                    logger.error(`[CRON ERROR] Auto-Pay execution daemon exception: ${error.message}`);
                }
            }
        );
    });

    // 9. Daily sweep to send automated feedback reminder notifications for active leases
    scheduleCoreTask('0 0 * * *', 'Daily Feedback Reminder Sweep', async () => {
        await executeDistributedCronJob(
            'Daily Feedback Reminder Sweep',
            CORE_CRON_LOCK_CONFIGS.FEEDBACK_REMINDERS.lockKey,
            CORE_CRON_LOCK_CONFIGS.FEEDBACK_REMINDERS,
            async ({ abortSignal }) => {
                logger.info('[CRON] Initializing Daily Feedback Reminder sweep...');
                try {
                    if (isShuttingDown || abortSignal?.aborted) return;
                    await sendFeedbackReminders(new Date(), { abortSignal });
                } catch (error) {
                    logger.error(`[CRON ERROR] Feedback Reminder daemon exception: ${error.message}`);
                }
            }
        );
    });

    return Array.from(tmsCronTasks);
};

/**
 * Stop and deregister TMS-owned core cron tasks and await active in-flight executions.
 * Safe to call idempotently.
 *
 * @param {Map|Array|null} [tasksOverride] Optional tasks collection for testing overrides
 * @returns {Promise<number>} Count of tasks stopped
 */
export const stopCoreCronJobs = async (tasksOverride = null) => {
    isShuttingDown = true;
    let stoppedCount = 0;

    const tasksToStop = tasksOverride
        ? (tasksOverride instanceof Map
            ? Array.from(tasksOverride.values())
            : Array.isArray(tasksOverride)
                ? tasksOverride
                : (typeof tasksOverride.values === 'function' ? Array.from(tasksOverride.values()) : []))
        : Array.from(tmsCronTasks);

    for (const task of tasksToStop) {
        if (!task) continue;
        try {
            if (typeof task.stop === 'function') task.stop();
            if (typeof task.destroy === 'function') task.destroy();
            stoppedCount++;
        } catch (taskErr) {
            logger.warn(`[CRON] Warning while stopping individual task: ${taskErr.message}`);
        }
    }

    if (!tasksOverride) {
        tmsCronTasks.clear();
    }

    if (activeCronExecutions.size > 0) {
        logger.info(`[CRON] Awaiting ${activeCronExecutions.size} active cron execution(s)...`);
        await Promise.allSettled(Array.from(activeCronExecutions));
    }

    return stoppedCount;
};

export const getTmsCronTasks = () => Array.from(tmsCronTasks);
export const getActiveCronExecutions = () => Array.from(activeCronExecutions);
export const resetTmsCronState = () => {
    tmsCronTasks.clear();
    activeCronExecutions.clear();
    isShuttingDown = false;
};

/**
 * Daily sweep to check for active leases with due feedback periods
 * and dispatch idempotent feedback reminder notifications to tenants.
 * 
 * Uses feedbackService.getLeaseFeedbackEligibility as the single source of truth.
 * Ensures strict idempotency via key: feedback:{leaseId}:{periodIndex}
 * 
 * @param {Date} [now=new Date()] Reference date for evaluation
 * @param {object} [options={}] Optional execution options (e.g. abortSignal)
 * @returns {Promise<{ scanned: number, reminded: number, skipped: number, errors: number }>}
 */
export async function sendFeedbackReminders(now = new Date(), options = {}) {
    logger.info('[CRON] Executing Tenant Feedback Reminder sweep...');
    const stats = { scanned: 0, reminded: 0, skipped: 0, errors: 0 };
    const abortSignal = options.abortSignal;

    try {
        const activeLeases = await Lease.find({ status: 'active' }).populate('property').populate('tenant');
        stats.scanned = activeLeases.length;

        for (const lease of activeLeases) {
            if (isShuttingDown || abortSignal?.aborted) {
                logger.info('[CRON] Feedback reminder sweep halted at safe lease boundary due to shutdown or lock cancellation.');
                break;
            }
            try {
                if (lease.status !== 'active') {
                    stats.skipped++;
                    continue;
                }

                // Resolve tenant user account
                let tenantUser = null;
                if (lease.tenant) {
                    if (lease.tenant.user) {
                        tenantUser = await User.findById(lease.tenant.user);
                    }
                    if (!tenantUser && lease.tenant.userId) {
                        tenantUser = await User.findById(lease.tenant.userId);
                    }
                    if (!tenantUser && lease.tenant.email) {
                        tenantUser = await User.findOne({ email: lease.tenant.email.trim().toLowerCase() });
                    }
                }

                if (!tenantUser && lease.tenant) {
                    const tenantId = lease.tenant._id || lease.tenant;
                    tenantUser = await User.findById(tenantId);
                }

                if (!tenantUser && lease.user) {
                    tenantUser = await User.findById(lease.user._id || lease.user);
                }

                if (!tenantUser) {
                    logger.warn(`[CRON] Feedback reminder skipped for lease ${lease.leaseNumber || lease._id}: tenant User record could not be resolved.`);
                    stats.skipped++;
                    continue;
                }

                // Authoritative eligibility check from single source of truth (feedbackService)
                const eligibility = await getLeaseFeedbackEligibility(lease._id, tenantUser._id, now);

                if (!eligibility || eligibility.status !== 'DUE') {
                    stats.skipped++;
                    continue;
                }

                // Strict Idempotency Key: feedback:{leaseId}:{periodIndex}
                const idempotencyKey = `feedback:${lease._id}:${eligibility.periodIndex}`;

                // Pre-check existing notification
                const existingNotif = await NotificationModel.findOne({ idempotencyKey });
                if (existingNotif) {
                    stats.skipped++;
                    continue;
                }

                const propertyName = lease.property?.name || eligibility.propertyName || 'your residence';

                // Dispatch notification via centralized NotificationService
                const notif = await NotificationService.notify({
                    recipient: tenantUser._id,
                    title: 'Feedback Requested',
                    message: `Your feedback for ${propertyName} is due. Share your experience with the property.`,
                    category: 'lease',
                    type: 'info',
                    priority: 'medium',
                    severity: 'information',
                    link: `/my-lease?leaseId=${lease._id}&openFeedback=true`,
                    actionUrl: `/my-lease?leaseId=${lease._id}&openFeedback=true`,
                    redirectUrl: `/my-lease?leaseId=${lease._id}&openFeedback=true`,
                    idempotencyKey,
                    entityType: 'Lease',
                    entityId: lease._id,
                    sourceModule: 'lease',
                    metadata: {
                        leaseId: lease._id,
                        periodIndex: eligibility.periodIndex,
                        propertyId: lease.property?._id
                    }
                });

                if (notif) {
                    stats.reminded++;
                    logger.info(`[CRON] Feedback reminder dispatched to ${tenantUser.email} for lease ${lease.leaseNumber || lease._id} (period ${eligibility.periodIndex})`);
                } else {
                    stats.skipped++;
                }
            } catch (leaseErr) {
                stats.errors++;
                logger.error(`[CRON ERROR] Feedback reminder error on lease ${lease?._id || 'unknown'}: ${leaseErr.message}`);
            }
        }

        logger.info(`[CRON] Tenant Feedback Reminder sweep completed. Scanned: ${stats.scanned}, Reminded: ${stats.reminded}, Skipped: ${stats.skipped}, Errors: ${stats.errors}`);
        return stats;
    } catch (err) {
        logger.error(`[CRON ERROR] Tenant Feedback Reminder sweep critical error: ${err.message}`);
        return stats;
    }
}

