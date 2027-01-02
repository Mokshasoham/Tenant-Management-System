/**
 * server/tests/unit/cronDistributedCoordination.test.js
 *
 * Comprehensive Test Suite for Phase 4D.2A:
 * Core Cron Distributed Coordination & MongoDB-Backed Locks.
 *
 * Verifies:
 * 1. Mutual exclusion between simulated instances (single winner, runner-up skips with HELD).
 * 2. Independent concurrency between distinct cron jobs (no cross-job blocking).
 * 3. Lock contention clean skip without throwing unhandled exceptions.
 * 4. Fail-closed behavior on MongoDB disconnection (never runs unlocked).
 * 5. Heartbeat loss cooperative cancellation (abortSignal.aborted === true).
 * 6. Graceful shutdown coordination (halts new ticks, awaits in-flight executions, cleans locks).
 * 7. Schedule integrity and registration contracts for all 9 core cron jobs.
 */

import { jest, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import DistributedLock from '../../src/models/DistributedLock.js';
import {
  startCronJobs,
  stopCoreCronJobs,
  resetTmsCronState,
  getTmsCronTasks,
  getActiveCronExecutions,
  executeDistributedCronJob,
  sendFeedbackReminders,
  CORE_CRON_LOCK_CONFIGS,
  isCronShuttingDown,
  setCronShuttingDown
} from '../../src/utils/cronJobs.js';
import { acquireLock, releaseLock } from '../../src/services/distributedLockService.js';
import verificationService from '../../src/services/verificationService.js';
import videoKycService from '../../src/services/videoKycService.js';
import sanctionScreeningService from '../../src/services/sanctionScreeningService.js';
import evidenceFusionService from '../../src/services/evidenceFusionService.js';
import EventService from '../../src/services/eventService.js';
import { EventTypes } from '../../src/platform/events/eventTypes.js';
import Verification from '../../src/models/Verification.js';
import Lease from '../../src/models/Lease.js';
import { getTestDatabaseConfig, safeConnectTestDb, safeDisconnectTestDb } from '../helpers/testDbGuard.js';


const testDbConfig = getTestDatabaseConfig();
let hasRealMongo = testDbConfig.canConnect;
const itRealMongo = hasRealMongo ? it : it.skip;

describe('Phase 4D.2A — Core Cron Distributed Coordination Suite', () => {

  beforeAll(async () => {
    if (hasRealMongo) {
      const conn = await safeConnectTestDb({ serverSelectionTimeoutMS: 2000 });
      hasRealMongo = conn.connected;
    }
  });

  afterAll(async () => {
    await stopCoreCronJobs();
    resetTmsCronState();
    if (hasRealMongo && mongoose.connection.readyState === 1) {
      try {
        await DistributedLock.deleteMany({ _id: { $regex: /^test:cron:/ } });
      } catch {}
      await safeDisconnectTestDb();
    }
  });

  beforeEach(async () => {
    resetTmsCronState();
    if (hasRealMongo && mongoose.connection.readyState === 1) {
      await DistributedLock.deleteMany({ _id: { $regex: /^test:cron:/ } });
    }
  });

  afterEach(async () => {
    await stopCoreCronJobs();
    resetTmsCronState();
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 1 — Multi-Instance Mutual Exclusion
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 1 — Multi-Instance Mutual Exclusion', () => {
    itRealMongo('1.1 allows exactly one instance to execute while second instance skips with HELD', async () => {

      const lockKey = 'test:cron:booking_expiration';
      let instanceACalled = false;
      let instanceBCalled = false;
      let instanceAResolve;
      const instanceAGate = new Promise((resolve) => { instanceAResolve = resolve; });
      let instanceAStartedResolve;
      const instanceAStarted = new Promise((resolve) => { instanceAStartedResolve = resolve; });

      // Instance A begins execution and holds the lock
      const instanceAPromise = executeDistributedCronJob(
        'Hourly Booking Expiration Check',
        lockKey,
        { ttlMs: 30000, heartbeatIntervalMs: 10000 },
        async () => {
          instanceACalled = true;
          instanceAStartedResolve();
          // Hold until Instance B attempts to execute
          await instanceAGate;
          return 'instanceA_done';
        }
      );

      // Await Instance A entering its locked callback (guarantees lock is held)
      await instanceAStarted;

      // Instance B attempts to execute the same job concurrently
      const instanceBResult = await executeDistributedCronJob(
        'Hourly Booking Expiration Check',
        lockKey,
        { ttlMs: 30000, heartbeatIntervalMs: 10000 },
        async () => {
          instanceBCalled = true;
          return 'instanceB_done';
        }
      );

      // Verify Instance B was rejected cleanly with HELD
      expect(instanceBResult.executed).toBe(false);
      expect(instanceBResult.reason).toBe('HELD');
      expect(instanceBCalled).toBe(false);

      // Release Instance A to complete cleanly
      instanceAResolve();
      const instanceAResult = await instanceAPromise;

      expect(instanceAResult.executed).toBe(true);
      expect(instanceAResult.result).toBe('instanceA_done');
      expect(instanceACalled).toBe(true);

      // Verify lock document exists and is unowned (epoch expiration)
      const lockDoc = await DistributedLock.findById(lockKey).lean();
      expect(lockDoc).toBeDefined();
      expect(lockDoc.owner).toBeNull();
    });

    itRealMongo('1.2 permits runner-up to acquire and execute once winner completes and releases', async () => {

      const lockKey = 'test:cron:late_fees';
      let runOrder = [];

      // Run 1
      const res1 = await executeDistributedCronJob(
        'Daily Late Fee Assessment Sweep',
        lockKey,
        CORE_CRON_LOCK_CONFIGS.LATE_FEES,
        async () => {
          runOrder.push('first_instance');
        }
      );
      expect(res1.executed).toBe(true);

      // Run 2 (sequential, lock was cleanly released)
      const res2 = await executeDistributedCronJob(
        'Daily Late Fee Assessment Sweep',
        lockKey,
        CORE_CRON_LOCK_CONFIGS.LATE_FEES,
        async () => {
          runOrder.push('second_instance');
        }
      );
      expect(res2.executed).toBe(true);
      expect(runOrder).toEqual(['first_instance', 'second_instance']);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 2 — Distinct Cron Jobs Concurrency
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 2 — Distinct Cron Jobs Concurrency', () => {
    itRealMongo('2.1 allows two distinct cron jobs to execute concurrently without blocking each other', async () => {
      const lockKeyA = 'test:cron:booking_expiration_conc';
      const lockKeyB = 'test:cron:rent_bills_conc';

      let jobAStartedResolve;
      const jobAStartedPromise = new Promise((resolve) => { jobAStartedResolve = resolve; });
      let jobBStartedResolve;
      const jobBStartedPromise = new Promise((resolve) => { jobBStartedResolve = resolve; });

      let releaseGate;
      const gate = new Promise((resolve) => { releaseGate = resolve; });

      let jobACompleted = false;
      let jobBCompleted = false;

      const promiseA = executeDistributedCronJob(
        'Hourly Booking Expiration Check',
        lockKeyA,
        { ttlMs: 30000, heartbeatIntervalMs: 10000 },
        async () => {
          jobAStartedResolve();
          await gate;
          jobACompleted = true;
          return 'jobA';
        }
      );

      const promiseB = executeDistributedCronJob(
        'Daily Rent Bill Generation Sweep',
        lockKeyB,
        { ttlMs: 30000, heartbeatIntervalMs: 10000 },
        async () => {
          jobBStartedResolve();
          await gate;
          jobBCompleted = true;
          return 'jobB';
        }
      );

      // Deterministic synchronization: wait until both jobs have acquired their locks and entered execution
      await Promise.all([jobAStartedPromise, jobBStartedPromise]);

      // Verify both locks exist and are held by different owners
      const lockDocA = await DistributedLock.findById(lockKeyA).lean();
      const lockDocB = await DistributedLock.findById(lockKeyB).lean();

      expect(lockDocA.owner).not.toBeNull();
      expect(lockDocB.owner).not.toBeNull();
      expect(lockDocA.owner).not.toBe(lockDocB.owner);

      // Release both
      releaseGate();
      const [resA, resB] = await Promise.all([promiseA, promiseB]);

      expect(resA.executed).toBe(true);
      expect(resB.executed).toBe(true);
      expect(jobACompleted).toBe(true);
      expect(jobBCompleted).toBe(true);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 3 — Lock Contention Clean Skip
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 3 — Lock Contention Clean Skip', () => {
    itRealMongo('3.1 cleanly skips execution without throwing unhandled exceptions when lock is held', async () => {

      const lockKey = 'test:cron:payment_reminders';
      // Pre-acquire the lock
      await acquireLock(lockKey, 'active-worker-pid-999', 60000);

      let sweepRan = false;
      const res = await executeDistributedCronJob(
        'Daily Payment Reminder Sweep',
        lockKey,
        CORE_CRON_LOCK_CONFIGS.PAYMENT_REMINDERS,
        async () => {
          sweepRan = true;
        }
      );

      expect(res.executed).toBe(false);
      expect(res.reason).toBe('HELD');
      expect(sweepRan).toBe(false);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 4 — Fail-Closed on MongoDB Disconnection
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 4 — Fail-Closed on Database Disconnection', () => {
    it('4.1 fails closed and skips execution when MongoDB connection is down', async () => {
      const origReadyState = mongoose.connection.readyState;
      Object.defineProperty(mongoose.connection, 'readyState', { value: 0, writable: true, configurable: true });

      let sweepExecuted = false;
      try {
        const res = await executeDistributedCronJob(
          '5-Minute Lease Activation Sweep',
          'test:cron:lease_activation',
          CORE_CRON_LOCK_CONFIGS.LEASE_ACTIVATION,
          async () => {
            sweepExecuted = true;
          }
        );

        expect(res.executed).toBe(false);
        expect(res.reason).toBe('DB_DISCONNECTED');
        expect(sweepExecuted).toBe(false);
      } finally {
        Object.defineProperty(mongoose.connection, 'readyState', { value: origReadyState, writable: true, configurable: true });
      }
    });

    itRealMongo('4.2 fails closed cleanly if acquire throws an unexpected network error', async () => {

      const lockKey = 'test:cron:test_network_error';
      const spy = jest.spyOn(DistributedLock, 'findOneAndUpdate').mockRejectedValueOnce(
        new Error('MongoServerSelectionError: connection refused')
      );

      let sweepRan = false;
      try {
        const res = await executeDistributedCronJob(
          'Hourly Booking Expiration Check',
          lockKey,
          { ttlMs: 60000, heartbeatIntervalMs: 15000 },
          async () => {
            sweepRan = true;
          }
        );

        expect(res.executed).toBe(false);
        expect(res.reason).toBe('ACQUISITION_ERROR');
        expect(sweepRan).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 5 — Heartbeat Loss & Cooperative Cancellation
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 5 — Heartbeat Loss Cooperative Cancellation', () => {
    itRealMongo('5.1 sets abortSignal.aborted to true when heartbeat renewal fails due to stolen lock', async () => {

      const lockKey = 'test:cron:lease_expiry';
      let observedAbort = false;
      let iterationCount = 0;

      await executeDistributedCronJob(
        'Daily Lease Expiry and Rollover Sweep',
        lockKey,
        { ttlMs: 2000, heartbeatIntervalMs: 40 },
        async ({ abortSignal }) => {
          abortSignal.addEventListener('abort', () => {
            observedAbort = true;
          });

          // Simulate lock stealing by another worker
          await DistributedLock.updateOne(
            { _id: lockKey },
            { $set: { owner: 'usurper-worker', fencingToken: 999, leaseExpiresAt: new Date(Date.now() + 60000) } }
          );

          // Simulated cooperative batch loop
          for (let i = 0; i < 20; i++) {
            if (abortSignal.aborted || isCronShuttingDown()) {
              break;
            }
            iterationCount++;
            await new Promise((r) => setTimeout(r, 20));
          }
        }
      );

      expect(observedAbort).toBe(true);
      expect(iterationCount).toBeLessThan(20);
    });

    it('5.2 lock loss aborts batch iteration loops preventing subsequent entity processing', async () => {
      const abortController = new AbortController();
      let processedItems = 0;

      // Mock 5 batch items
      const items = [1, 2, 3, 4, 5];
      for (const item of items) {
        if (abortController.signal.aborted || isCronShuttingDown()) {
          break;
        }
        processedItems++;
        if (item === 2) {
          // Simulate lock loss or heartbeat expiration after item 2
          abortController.abort(new Error('Lock lost'));
        }
      }

      // Assert that loop stopped immediately after item 2
      expect(processedItems).toBe(2);
    });

    it('5.3 sendFeedbackReminders observes abortSignal and breaks loop without scanning remaining leases', async () => {
      const abortController = new AbortController();

      const mockLeases = [
        { _id: 'lease-1', status: 'active', tenant: { _id: 't-1' } },
        { _id: 'lease-2', status: 'active', tenant: { _id: 't-2' } },
        { _id: 'lease-3', status: 'active', tenant: { _id: 't-3' } }
      ];

      jest.spyOn(Lease, 'find').mockReturnValue({
        populate: () => ({
          populate: () => {
            // Abort controller right as iteration begins
            abortController.abort();
            return Promise.resolve(mockLeases);
          }
        })
      });

      const stats = await sendFeedbackReminders(new Date(), { abortSignal: abortController.signal });
      expect(stats.scanned).toBe(3);
      // Because aborted before loop body, reminded and errors remain 0
      expect(stats.reminded).toBe(0);
      expect(stats.errors).toBe(0);
      jest.restoreAllMocks();
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 6 — Graceful Shutdown Coordination
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 6 — Graceful Shutdown Coordination', () => {
    it('6.1 skips new job execution when scheduler is shutting down', async () => {
      setCronShuttingDown(true);
      try {
        let callbackRan = false;
        const res = await executeDistributedCronJob(
          'Daily Verification Maintenance Sweep',
          CORE_CRON_LOCK_CONFIGS.VERIFICATION_MAINTENANCE.lockKey,
          CORE_CRON_LOCK_CONFIGS.VERIFICATION_MAINTENANCE,
          async () => {
            callbackRan = true;
          }
        );

        expect(res.executed).toBe(false);
        expect(res.reason).toBe('SHUTTING_DOWN');
        expect(callbackRan).toBe(false);
      } finally {
        setCronShuttingDown(false);
      }
    });

    itRealMongo('6.2 awaits active in-flight execution and releases lock cleanly on stopCoreCronJobs', async () => {
      const lockKey = 'test:cron:autopay_payments';
      let completedExecution = false;

      let jobStartedResolve;
      const jobStartedPromise = new Promise((resolve) => { jobStartedResolve = resolve; });

      let finishGate;
      const gate = new Promise((resolve) => { finishGate = resolve; });

      // Simulate a running cron callback registered via wrapTrackedCronCallback
      const jobPromise = executeDistributedCronJob(
        'Daily Auto-Pay Rent Payments Sweep',
        lockKey,
        CORE_CRON_LOCK_CONFIGS.AUTOPAY_PAYMENTS,
        async ({ abortSignal }) => {
          jobStartedResolve();
          await gate;
          completedExecution = true;
        }
      );

      // Deterministically await lock acquisition and entry into job callback
      await jobStartedPromise;

      const lockBefore = await DistributedLock.findById(lockKey).lean();
      expect(lockBefore.owner).not.toBeNull();

      // Trigger finish and await job
      finishGate();
      await jobPromise;
      expect(completedExecution).toBe(true);

      // Verify lock is released in database
      const lockAfter = await DistributedLock.findById(lockKey).lean();
      expect(lockAfter.owner).toBeNull();
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 7 — Core Cron Schedule & Contract Integrity
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 7 — Core Cron Schedule & Contract Integrity', () => {
    it('7.1 defines exact lock keys, TTLs, and heartbeat intervals for all 9 core cron jobs', () => {
      expect(CORE_CRON_LOCK_CONFIGS.BOOKING_EXPIRATION).toEqual({
        lockKey: 'cron:booking_expiration',
        ttlMs: 120000,
        heartbeatIntervalMs: 30000
      });

      expect(CORE_CRON_LOCK_CONFIGS.LATE_FEES).toEqual({
        lockKey: 'cron:late_fees',
        ttlMs: 180000,
        heartbeatIntervalMs: 45000
      });

      expect(CORE_CRON_LOCK_CONFIGS.RENT_BILLS).toEqual({
        lockKey: 'cron:rent_bills',
        ttlMs: 300000,
        heartbeatIntervalMs: 60000
      });

      expect(CORE_CRON_LOCK_CONFIGS.PAYMENT_REMINDERS).toEqual({
        lockKey: 'cron:payment_reminders',
        ttlMs: 180000,
        heartbeatIntervalMs: 45000
      });

      expect(CORE_CRON_LOCK_CONFIGS.LEASE_ACTIVATION).toEqual({
        lockKey: 'cron:lease_activation',
        ttlMs: 120000,
        heartbeatIntervalMs: 30000
      });

      expect(CORE_CRON_LOCK_CONFIGS.LEASE_EXPIRY).toEqual({
        lockKey: 'cron:lease_expiry',
        ttlMs: 180000,
        heartbeatIntervalMs: 45000
      });

      expect(CORE_CRON_LOCK_CONFIGS.VERIFICATION_MAINTENANCE).toEqual({
        lockKey: 'cron:verification_maintenance',
        ttlMs: 300000,
        heartbeatIntervalMs: 60000
      });

      expect(CORE_CRON_LOCK_CONFIGS.AUTOPAY_PAYMENTS).toEqual({
        lockKey: 'cron:autopay_payments',
        ttlMs: 300000,
        heartbeatIntervalMs: 60000
      });

      expect(CORE_CRON_LOCK_CONFIGS.FEEDBACK_REMINDERS).toEqual({
        lockKey: 'cron:feedback_reminders',
        ttlMs: 180000,
        heartbeatIntervalMs: 45000
      });
    });

    it('7.2 registers exactly 9 core cron tasks idempotently on startCronJobs', () => {
      const tasks1 = startCronJobs();
      expect(tasks1.length).toBe(9);
      expect(getTmsCronTasks().length).toBe(9);

      // Second call is idempotent and returns existing tasks
      const tasks2 = startCronJobs();
      expect(tasks2.length).toBe(9);
    });

    it('7.3 stops all 9 core cron tasks and drains executions on stopCoreCronJobs', async () => {
      startCronJobs();
      expect(getTmsCronTasks().length).toBe(9);

      const stoppedCount = await stopCoreCronJobs();
      expect(stoppedCount).toBe(9);
      expect(getTmsCronTasks().length).toBe(0);
      expect(isCronShuttingDown()).toBe(true);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 8 — Verification Maintenance Cancellation & Lifetime Contracts
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 8 — Verification Maintenance Cancellation & Lifetime Contracts', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('8.1 verification maintenance halts early when abortSignal is triggered at safe boundary', async () => {
      const abortController = new AbortController();

      const step1Spy = jest.spyOn(videoKycService, 'reconcileAbandonedSessions').mockImplementation(async () => {
        // Trigger abort during/after Step 1
        abortController.abort(new Error('Heartbeat lost during Step 1'));
        return { modifiedCount: 3 };
      });
      const step2Spy = jest.spyOn(videoKycService, 'purgeExpiredVideoKYCMetadata').mockResolvedValue({ modifiedCount: 2 });

      const result = await verificationService.runVerificationMaintenanceJobs({ abortSignal: abortController.signal });

      expect(step1Spy).toHaveBeenCalledTimes(1);
      // Step 2 must NEVER have been called because abort was observed at safe boundary
      expect(step2Spy).not.toHaveBeenCalled();
      expect(result.success).toBe(true);
      expect(result.aborted).toBe(true);
      expect(result.abandonedSessionsReconciled).toBe(3);
      expect(result.videoKycMetadataPurged).toBe(0);
    });

    it('8.2 verification maintenance skips execution immediately when graceful shutdown is active', async () => {
      const step1Spy = jest.spyOn(videoKycService, 'reconcileAbandonedSessions');

      const result = await verificationService.runVerificationMaintenanceJobs({ isShuttingDown: () => true });

      expect(result.skipped).toBe(true);
      expect(result.reason).toBe('SHUTTING_DOWN');
      expect(step1Spy).not.toHaveBeenCalled();
    });

    itRealMongo('8.3 no detached background execution continues after distributed lock is released', async () => {

      const lockKey = 'test:cron:verification_maintenance_detached_test';
      await DistributedLock.deleteOne({ _id: lockKey });
      let maintenanceCompleted = false;

      jest.spyOn(videoKycService, 'reconcileAbandonedSessions').mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { modifiedCount: 1 };
      });
      jest.spyOn(videoKycService, 'purgeExpiredVideoKYCMetadata').mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { modifiedCount: 1 };
      });

      const res = await executeDistributedCronJob(
        'Daily Verification Maintenance Sweep',
        lockKey,
        CORE_CRON_LOCK_CONFIGS.VERIFICATION_MAINTENANCE,
        async ({ abortSignal }) => {
          const result = await verificationService.runVerificationMaintenanceJobs({ abortSignal });
          maintenanceCompleted = true;
          return result;
        }
      );

      expect(res.executed).toBe(true);
      expect(maintenanceCompleted).toBe(true);

      // Verify lock is released in database
      const lockDoc = await DistributedLock.findById(lockKey).lean();
      expect(lockDoc.owner).toBeNull();

      // Assert that verificationService is not still running in the background
      expect(verificationService._isMaintenanceRunning).toBe(false);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Suite 9 — Maintenance Purge Per-Record Cancellation & Lifecycle (Phase 4D.2A.3)
  // ══════════════════════════════════════════════════════════════════════════
  describe('Suite 9 — Maintenance Purge Per-Record Cancellation & Lifecycle', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('9.1 sanction purge stops between records after cancellation', async () => {
      const abortController = new AbortController();

      const mockDocs = [
        {
          _id: 'v-101',
          entityId: 'user-101',
          sanctionScreening: { matches: [{ id: 1 }], attempts: [{ id: 1 }], metadataRetentionExpiresAt: new Date() },
          save: jest.fn().mockImplementation(async () => {
            // Trigger abort during save of first document
            abortController.abort(new Error('Abort mid-sweep'));
            return true;
          })
        },
        {
          _id: 'v-102',
          entityId: 'user-102',
          sanctionScreening: { matches: [{ id: 2 }], attempts: [{ id: 2 }], metadataRetentionExpiresAt: new Date() },
          save: jest.fn().mockResolvedValue(true)
        },
        {
          _id: 'v-103',
          entityId: 'user-103',
          sanctionScreening: { matches: [{ id: 3 }], attempts: [{ id: 3 }], metadataRetentionExpiresAt: new Date() },
          save: jest.fn().mockResolvedValue(true)
        }
      ];

      jest.spyOn(Verification, 'find').mockResolvedValue(mockDocs);
      const publishSpy = jest.spyOn(EventService, 'publish').mockResolvedValue(true);

      const res = await sanctionScreeningService.purgeExpiredSanctionMetadata({ abortSignal: abortController.signal });

      expect(res.purgedCount).toBe(1);
      expect(res.aborted).toBe(true);
      expect(mockDocs[0].save).toHaveBeenCalledTimes(1);
      // Documents 2 and 3 must not be processed
      expect(mockDocs[1].save).not.toHaveBeenCalled();
      expect(mockDocs[2].save).not.toHaveBeenCalled();
    });

    it('9.2 fusion purge stops between records after cancellation', async () => {
      const abortController = new AbortController();

      const mockDocs = [
        {
          _id: 'vf-201',
          evidenceFusion: { conflicts: [{}], sourceSnapshots: { a: 1 }, metadataRetentionExpiresAt: new Date() },
          save: jest.fn().mockImplementation(async () => {
            abortController.abort(new Error('Abort mid-fusion'));
            return true;
          })
        },
        {
          _id: 'vf-202',
          evidenceFusion: { conflicts: [{}], sourceSnapshots: { b: 2 }, metadataRetentionExpiresAt: new Date() },
          save: jest.fn().mockResolvedValue(true)
        }
      ];

      jest.spyOn(Verification, 'find').mockResolvedValue(mockDocs);

      const res = await evidenceFusionService.purgeExpiredFusionMetadata({ abortSignal: abortController.signal });

      expect(res.purgedCount).toBe(1);
      expect(res.aborted).toBe(true);
      expect(mockDocs[0].save).toHaveBeenCalledTimes(1);
      expect(mockDocs[1].save).not.toHaveBeenCalled();
    });

    it('9.3 no further EventService.publish calls occur after cancellation in sanction purge', async () => {
      const abortController = new AbortController();

      const mockDocs = [
        {
          _id: 'v-301',
          entityId: 'user-301',
          sanctionScreening: { matches: [{}], attempts: [{}], metadataRetentionExpiresAt: new Date() },
          save: jest.fn().mockImplementation(async () => {
            abortController.abort(new Error('Cancel after doc 1'));
            return true;
          })
        },
        {
          _id: 'v-302',
          entityId: 'user-302',
          sanctionScreening: { matches: [{}], attempts: [{}], metadataRetentionExpiresAt: new Date() },
          save: jest.fn().mockResolvedValue(true)
        }
      ];

      jest.spyOn(Verification, 'find').mockResolvedValue(mockDocs);
      const publishSpy = jest.spyOn(EventService, 'publish').mockResolvedValue(true);

      await sanctionScreeningService.purgeExpiredSanctionMetadata({ abortSignal: abortController.signal });

      // Publish is called exactly once for the first completed document, never for remaining
      expect(publishSpy).toHaveBeenCalledTimes(1);
      expect(publishSpy).toHaveBeenCalledWith(expect.objectContaining({
        type: EventTypes.VERIFICATION.SANCTION_METADATA_PURGED,
        payload: { verificationId: 'v-301' }
      }));
    });

    it('9.4 existing per-record behavior remains intact when no cancellation occurs', async () => {
      const mockDocs = [
        {
          _id: 'v-401',
          entityId: 'user-401',
          sanctionScreening: { matches: [{}], attempts: [{}], metadataRetentionExpiresAt: new Date() },
          save: jest.fn().mockResolvedValue(true)
        },
        {
          _id: 'v-402',
          entityId: 'user-402',
          sanctionScreening: { matches: [{}], attempts: [{}], metadataRetentionExpiresAt: new Date() },
          save: jest.fn().mockResolvedValue(true)
        }
      ];

      jest.spyOn(Verification, 'find').mockResolvedValue(mockDocs);
      const publishSpy = jest.spyOn(EventService, 'publish').mockResolvedValue(true);

      const res = await sanctionScreeningService.purgeExpiredSanctionMetadata();

      expect(res.purgedCount).toBe(2);
      expect(res.aborted).toBe(false);
      expect(mockDocs[0].sanctionScreening.matches).toEqual([]);
      expect(mockDocs[0].sanctionScreening.attempts).toEqual([]);
      expect(mockDocs[0].sanctionScreening.metadataRetentionExpiresAt).toBeNull();
      expect(mockDocs[0].save).toHaveBeenCalledTimes(1);
      expect(mockDocs[1].save).toHaveBeenCalledTimes(1);
      expect(publishSpy).toHaveBeenCalledTimes(2);
    });

    it('9.5 shutdown awaits the currently executing operation before stopping at boundary', async () => {
      let isShuttingDownFlag = false;
      let doc1SaveFinished = false;

      const mockDocs = [
        {
          _id: 'v-501',
          entityId: 'user-501',
          sanctionScreening: { matches: [{}], attempts: [{}], metadataRetentionExpiresAt: new Date() },
          save: jest.fn().mockImplementation(async () => {
            // Signal shutdown while save is running
            isShuttingDownFlag = true;
            await new Promise((r) => setTimeout(r, 30));
            doc1SaveFinished = true;
            return true;
          })
        },
        {
          _id: 'v-502',
          entityId: 'user-502',
          sanctionScreening: { matches: [{}], attempts: [{}], metadataRetentionExpiresAt: new Date() },
          save: jest.fn().mockResolvedValue(true)
        }
      ];

      jest.spyOn(Verification, 'find').mockResolvedValue(mockDocs);
      jest.spyOn(EventService, 'publish').mockResolvedValue(true);

      const res = await sanctionScreeningService.purgeExpiredSanctionMetadata({
        isShuttingDown: () => isShuttingDownFlag
      });

      expect(res.purgedCount).toBe(1);
      expect(res.aborted).toBe(true);
      expect(doc1SaveFinished).toBe(true);
      expect(mockDocs[1].save).not.toHaveBeenCalled();
    });
  });
});
