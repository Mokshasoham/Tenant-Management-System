/**
 * server/tests/unit/distributedLock.test.js
 *
 * Comprehensive Test Suite for Phase 4D.1:
 * Core Distributed Lock Engine & Platform Scheduler Integration.
 *
 * Verifies:
 * 1. First-time lock initialization (cold-start unowned placeholder).
 * 2. Single winner under concurrent acquisition.
 * 3. Rejection of a second active owner.
 * 4. Expired lease takeover.
 * 5. Heartbeat renewal.
 * 6. Renewal after expiration rejected.
 * 7. Stale owner's release rejected.
 * 8. Fencing token monotonicity.
 * 9. Lock release and subsequent reacquisition.
 * 10. MongoDB failure behavior (fail-closed).
 * 11. withDistributedLock helper & cooperative AbortController cancellation.
 * 12. Platform SchedulerLock adapter.
 * 13. ScheduledReportScheduler base-class compatibility (_process & run).
 */

import { jest, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import DistributedLock from '../../src/models/DistributedLock.js';
import {
  acquireLock,
  renewLock,
  releaseLock,
  withDistributedLock,
  generateOwnerId
} from '../../src/services/distributedLockService.js';
import { SchedulerLock, INSTANCE_ID } from '../../src/platform/scheduler/SchedulerLock.js';
import { ScheduledReportScheduler } from '../../src/modules/reporting/services/ScheduledReportScheduler.js';
import { Scheduler, SchedulerState } from '../../src/platform/scheduler/Scheduler.js';
import SavedReport from '../../src/modules/reporting/models/SavedReport.js';
import reportService from '../../src/modules/reporting/services/ReportService.js';
import exportManager from '../../src/modules/reporting/exporters/ExportManager.js';
import reminderEmailService from '../../src/modules/reminders/services/reminderEmailService.js';
import { getTestDatabaseConfig, safeConnectTestDb, safeDisconnectTestDb } from '../helpers/testDbGuard.js';


const testDbConfig = getTestDatabaseConfig();
let hasRealMongo = testDbConfig.canConnect;
const itRealMongo = hasRealMongo ? it : it.skip;

describe('Phase 4D.1 — Core Distributed Lock Engine & Platform Schedulers', () => {

  beforeAll(async () => {
    if (hasRealMongo) {
      const conn = await safeConnectTestDb({ serverSelectionTimeoutMS: 2000 });
      hasRealMongo = conn.connected;
    }
  });

  afterAll(async () => {
    if (hasRealMongo && mongoose.connection.readyState === 1) {
      try {
        await DistributedLock.deleteMany({ _id: { $regex: /^test:/ } });
      } catch {}
      await safeDisconnectTestDb();
    }
  });

  beforeEach(async () => {
    if (hasRealMongo && mongoose.connection.readyState === 1) {
      await DistributedLock.deleteMany({ _id: { $regex: /^test:/ } });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 1. First-Time Lock Initialization & Cold-Start Safety
  // ══════════════════════════════════════════════════════════════════════════
  describe('1. First-time lock initialization', () => {
    itRealMongo('1.1 creates unowned placeholder with epoch lease and acquires lock atomically', async () => {

      const lockKey = 'test:lock:first_time_init';
      const ownerId = 'worker-init-1';

      // Ensure doc does not exist
      await DistributedLock.deleteOne({ _id: lockKey });

      const result = await acquireLock(lockKey, ownerId, 60000, { test: 'cold_start' });
      expect(result.acquired).toBe(true);
      expect(result.lockKey).toBe(lockKey);
      expect(result.owner).toBe(ownerId);
      expect(result.fencingToken).toBe(1);
      expect(result.leaseExpiresAt).toBeDefined();

      const doc = await DistributedLock.findById(lockKey).lean();
      expect(doc).toBeDefined();
      expect(doc._id).toBe(lockKey);
      expect(doc.owner).toBe(ownerId);
      expect(doc.fencingToken).toBe(1);
      expect(doc.metadata).toEqual({ test: 'cold_start' });
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 2. Single Winner Under Concurrent Acquisition
  // ══════════════════════════════════════════════════════════════════════════
  describe('2. Single winner under concurrent acquisition', () => {
    itRealMongo('2.1 allows exactly one winner when multiple workers acquire cold lock simultaneously', async () => {

      const lockKey = 'test:lock:concurrent_contention';
      await DistributedLock.deleteOne({ _id: lockKey });

      const workerCount = 5;
      const workers = Array.from({ length: workerCount }, (_, i) => `worker-concurrent-${i + 1}`);

      const results = await Promise.all(
        workers.map(w => acquireLock(lockKey, w, 60000, { worker: w }))
      );

      const winners = results.filter(r => r.acquired);
      const losers = results.filter(r => !r.acquired);

      expect(winners.length).toBe(1);
      expect(losers.length).toBe(workerCount - 1);
      expect(winners[0].fencingToken).toBe(1);

      losers.forEach(l => {
        expect(l.reason).toBe('HELD');
        expect(l.currentOwner).toBe(winners[0].owner);
      });
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 3. Rejection of a Second Active Owner
  // ══════════════════════════════════════════════════════════════════════════
  describe('3. Rejection of a second active owner', () => {
    itRealMongo('3.1 rejects subsequent acquire while lease remains active', async () => {

      const lockKey = 'test:lock:active_held';
      const res1 = await acquireLock(lockKey, 'worker-first', 60000);
      expect(res1.acquired).toBe(true);

      const res2 = await acquireLock(lockKey, 'worker-second', 60000);
      expect(res2.acquired).toBe(false);
      expect(res2.reason).toBe('HELD');
      expect(res2.currentOwner).toBe('worker-first');
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4. Expired Lease Takeover
  // ══════════════════════════════════════════════════════════════════════════
  describe('4. Expired lease takeover', () => {
    itRealMongo('4.1 allows second worker to acquire when previous lease has expired', async () => {

      const lockKey = 'test:lock:expired_takeover';

      // Seed an expired lock document (lease in the past)
      await DistributedLock.create({
        _id: lockKey,
        owner: 'worker-dead',
        fencingToken: 1,
        leaseExpiresAt: new Date(Date.now() - 5000), // 5 seconds ago
        acquiredAt: new Date(Date.now() - 65000),
        renewedAt: new Date(Date.now() - 65000)
      });

      const res = await acquireLock(lockKey, 'worker-survivor', 60000);
      expect(res.acquired).toBe(true);
      expect(res.owner).toBe('worker-survivor');
      expect(res.fencingToken).toBe(2); // Monotonically incremented

      const doc = await DistributedLock.findById(lockKey).lean();
      expect(doc.owner).toBe('worker-survivor');
      expect(doc.fencingToken).toBe(2);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 5. Heartbeat Renewal
  // ══════════════════════════════════════════════════════════════════════════
  describe('5. Heartbeat renewal', () => {
    itRealMongo('5.1 extends active lease duration with matching owner and fencingToken', async () => {

      const lockKey = 'test:lock:heartbeat_renew';
      const initial = await acquireLock(lockKey, 'worker-renew-1', 30000);
      expect(initial.acquired).toBe(true);

      const renewRes = await renewLock(lockKey, 'worker-renew-1', initial.fencingToken, 60000);
      expect(renewRes.renewed).toBe(true);
      expect(renewRes.fencingToken).toBe(initial.fencingToken);
      expect(new Date(renewRes.leaseExpiresAt).getTime()).toBeGreaterThan(new Date(initial.leaseExpiresAt).getTime());
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 6. Renewal After Expiration Rejected
  // ══════════════════════════════════════════════════════════════════════════
  describe('6. Renewal after expiration rejected', () => {
    itRealMongo('6.1 rejects renewal when lease has already expired on cluster server time', async () => {

      const lockKey = 'test:lock:expired_renewal';

      // Seed already-expired lock
      await DistributedLock.create({
        _id: lockKey,
        owner: 'worker-late',
        fencingToken: 3,
        leaseExpiresAt: new Date(Date.now() - 2000), // expired 2 seconds ago
        acquiredAt: new Date(Date.now() - 60000)
      });

      const renewRes = await renewLock(lockKey, 'worker-late', 3, 60000);
      expect(renewRes.renewed).toBe(false);
      expect(renewRes.reason).toBe('LOST_OR_EXPIRED');
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 7. Stale Owner's Release Rejected
  // ══════════════════════════════════════════════════════════════════════════
  describe('7. Stale owner release rejected', () => {
    itRealMongo('7.1 prevents a stale worker with an outdated fencingToken from releasing a newer worker lock', async () => {

      const lockKey = 'test:lock:stale_release';

      // Seed a lock currently owned by worker-new with fencingToken 5
      await DistributedLock.create({
        _id: lockKey,
        owner: 'worker-new',
        fencingToken: 5,
        leaseExpiresAt: new Date(Date.now() + 60000),
        acquiredAt: new Date()
      });

      // Worker-old (stale owner with fencingToken 4) tries to release
      const relRes = await releaseLock(lockKey, 'worker-old', 4);
      expect(relRes.released).toBe(false);
      expect(relRes.reason).toBe('NOT_OWNER_OR_STALE');

      // Assert worker-new still owns the lock intact
      const doc = await DistributedLock.findById(lockKey).lean();
      expect(doc.owner).toBe('worker-new');
      expect(doc.fencingToken).toBe(5);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 8. Fencing Token Monotonicity
  // ══════════════════════════════════════════════════════════════════════════
  describe('8. Fencing token monotonicity', () => {
    itRealMongo('8.1 strictly increments fencingToken on each sequential takeover and release', async () => {

      const lockKey = 'test:lock:monotonic_tokens';

      // Round 1
      const acq1 = await acquireLock(lockKey, 'worker-1', 60000);
      expect(acq1.fencingToken).toBe(1);
      await releaseLock(lockKey, 'worker-1', acq1.fencingToken);

      // Round 2
      const acq2 = await acquireLock(lockKey, 'worker-2', 60000);
      expect(acq2.fencingToken).toBe(2);
      await releaseLock(lockKey, 'worker-2', acq2.fencingToken);

      // Round 3
      const acq3 = await acquireLock(lockKey, 'worker-3', 60000);
      expect(acq3.fencingToken).toBe(3);
      await releaseLock(lockKey, 'worker-3', acq3.fencingToken);

      expect(acq3.fencingToken).toBeGreaterThan(acq2.fencingToken);
      expect(acq2.fencingToken).toBeGreaterThan(acq1.fencingToken);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 9. Lock Release and Subsequent Reacquisition
  // ══════════════════════════════════════════════════════════════════════════
  describe('9. Lock release and subsequent reacquisition', () => {
    itRealMongo('9.1 sets owner: null and lease: epoch on release, allowing immediate reacquisition', async () => {

      const lockKey = 'test:lock:release_reacq';
      const acq1 = await acquireLock(lockKey, 'worker-rel', 60000);
      expect(acq1.acquired).toBe(true);

      const rel = await releaseLock(lockKey, 'worker-rel', acq1.fencingToken);
      expect(rel.released).toBe(true);

      const docAfterRel = await DistributedLock.findById(lockKey).lean();
      expect(docAfterRel.owner).toBeNull();
      expect(new Date(docAfterRel.leaseExpiresAt).getTime()).toBe(0);

      // Next worker reacquires immediately without waiting for 60s TTL
      const acq2 = await acquireLock(lockKey, 'worker-next', 60000);
      expect(acq2.acquired).toBe(true);
      expect(acq2.owner).toBe('worker-next');
      expect(acq2.fencingToken).toBe(2);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 10. MongoDB Failure Behavior (Fail Closed)
  // ══════════════════════════════════════════════════════════════════════════
  describe('10. MongoDB failure behavior', () => {
    it('10.1 returns DB_DISCONNECTED and fails closed if MongoDB is not connected', async () => {
      const origReadyState = mongoose.connection.readyState;
      Object.defineProperty(mongoose.connection, 'readyState', { value: 0, writable: true, configurable: true });

      try {
        const res = await acquireLock('test:lock:disconnected', 'worker-fail', 60000);
        expect(res.acquired).toBe(false);
        expect(res.reason).toBe('DB_DISCONNECTED');

        const renewRes = await renewLock('test:lock:disconnected', 'worker-fail', 1, 60000);
        expect(renewRes.renewed).toBe(false);
        expect(renewRes.reason).toBe('DB_DISCONNECTED');

        const relRes = await releaseLock('test:lock:disconnected', 'worker-fail', 1);
        expect(relRes.released).toBe(false);
        expect(relRes.reason).toBe('DB_DISCONNECTED');
      } finally {
        Object.defineProperty(mongoose.connection, 'readyState', { value: origReadyState, writable: true, configurable: true });
      }
    });

    it('10.2 validates mandatory parameters strictly', async () => {
      await expect(acquireLock('', 'owner')).rejects.toThrow('acquireLock requires a non-empty string lockKey');
      await expect(acquireLock('key', '')).rejects.toThrow('acquireLock requires a non-empty string ownerId');
      await expect(renewLock('', 'owner', 1)).rejects.toThrow('renewLock requires lockKey, ownerId, and fencingToken');
      await expect(releaseLock('key', '', 1)).rejects.toThrow('releaseLock requires lockKey, ownerId, and fencingToken');
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 11. withDistributedLock Helper & Cooperative AbortController
  // ══════════════════════════════════════════════════════════════════════════
  describe('11. withDistributedLock helper', () => {
    itRealMongo('11.1 executes callback within lock and releases lock cleanly in finally block', async () => {

      const lockKey = 'test:lock:with_lock_helper';
      let executedAction = false;

      const res = await withDistributedLock(lockKey, async ({ abortSignal, fencingToken }) => {
        expect(abortSignal).toBeDefined();
        expect(abortSignal.aborted).toBe(false);
        expect(fencingToken).toBe(1);
        executedAction = true;
        return 'success_payload';
      }, { ttlMs: 10000 });

      expect(res.executed).toBe(true);
      expect(res.result).toBe('success_payload');
      expect(executedAction).toBe(true);

      // Verify lock was released in finally block
      const doc = await DistributedLock.findById(lockKey).lean();
      expect(doc.owner).toBeNull();
    });

    itRealMongo('11.2 skips execution and returns reason: HELD when lock is already held', async () => {

      const lockKey = 'test:lock:with_lock_held';
      await acquireLock(lockKey, 'worker-blocker', 60000);

      let callbackCalled = false;
      const res = await withDistributedLock(lockKey, async () => {
        callbackCalled = true;
      });

      expect(res.executed).toBe(false);
      expect(res.reason).toBe('HELD');
      expect(callbackCalled).toBe(false);
    });

    itRealMongo('11.3 callback aborts when renewal returns false (stolen or expired)', async () => {

      const lockKey = 'test:lock:heartbeat_stolen_abort';
      let observedAbort = false;
      let abortReason = null;

      const res = await withDistributedLock(
        lockKey,
        async ({ abortSignal }) => {
          abortSignal.addEventListener('abort', () => {
            observedAbort = true;
            abortReason = abortSignal.reason?.message;
          });

          // Steal lock while callback is in progress
          await DistributedLock.updateOne(
            { _id: lockKey },
            { $set: { owner: 'worker-usurper', fencingToken: 99, leaseExpiresAt: new Date(Date.now() + 60000) } }
          );

          // Wait for heartbeat interval (60ms) to trigger renewal check
          await new Promise((resolve) => setTimeout(resolve, 150));
          return 'done';
        },
        { ttlMs: 2000, heartbeatIntervalMs: 50 }
      );

      expect(res.executed).toBe(true);
      expect(observedAbort).toBe(true);
      expect(abortReason).toContain('was lost or expired');
    });

    itRealMongo('11.4 callback aborts after configured consecutive DB renewal failures', async () => {

      const lockKey = 'test:lock:consecutive_failure_abort';
      let observedAbort = false;
      let abortReason = null;

      // Mock DistributedLock.findOneAndUpdate to succeed on acquire, then throw on renewal
      const origFindOneAndUpdate = DistributedLock.findOneAndUpdate.bind(DistributedLock);
      let renewalCallCount = 0;

      const spy = jest.spyOn(DistributedLock, 'findOneAndUpdate').mockImplementation((...args) => {
        // If query contains fencingToken or leaseExpiresAt $$NOW gt, it's a renewLock call
        const query = args[0] || {};
        if (query.fencingToken !== undefined) {
          renewalCallCount++;
          throw new Error('MongoNetworkError: connection timed out');
        }
        return origFindOneAndUpdate(...args);
      });

      try {
        const res = await withDistributedLock(
          lockKey,
          async ({ abortSignal }) => {
            abortSignal.addEventListener('abort', () => {
              observedAbort = true;
              abortReason = abortSignal.reason?.message;
            });

            // Wait for 2 consecutive heartbeat failures (each 40ms)
            await new Promise((resolve) => setTimeout(resolve, 180));
            return 'finished';
          },
          { ttlMs: 2000, heartbeatIntervalMs: 40, maxConsecutiveRenewalFailures: 2 }
        );

        expect(res.executed).toBe(true);
        expect(renewalCallCount).toBeGreaterThanOrEqual(2);
        expect(observedAbort).toBe(true);
        expect(abortReason).toContain('renewal failed after 2 consecutive errors');
      } finally {
        spy.mockRestore();
      }
    });

    itRealMongo('11.5 lock is not released by a stale owner upon callback exit', async () => {

      const lockKey = 'test:lock:stale_owner_exit';

      await withDistributedLock(
        lockKey,
        async ({ owner, fencingToken }) => {
          // Simulate a newer worker taking over the lock while this worker was suspended
          await DistributedLock.updateOne(
            { _id: lockKey },
            {
              $set: {
                owner: 'worker-newer-generation',
                fencingToken: fencingToken + 1,
                leaseExpiresAt: new Date(Date.now() + 60000)
              }
            }
          );
          // Callback exits here, triggering finally block with releaseLock
        },
        { ttlMs: 10000, heartbeatIntervalMs: 5000 }
      );

      // Verify newer worker's lock was NOT released
      const doc = await DistributedLock.findById(lockKey).lean();
      expect(doc.owner).toBe('worker-newer-generation');
      expect(new Date(doc.leaseExpiresAt).getTime()).toBeGreaterThan(Date.now());
    });

    itRealMongo('11.6 clears heartbeat timer immediately upon completion', async () => {

      const lockKey = 'test:lock:timer_cleanup';
      const renewSpy = jest.spyOn(DistributedLock, 'findOneAndUpdate');
      const callsBefore = renewSpy.mock.calls.length;

      await withDistributedLock(
        lockKey,
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return 'ok';
        },
        { ttlMs: 5000, heartbeatIntervalMs: 50 }
      );

      const callsAtExit = renewSpy.mock.calls.length;
      // Wait for what would have been another heartbeat interval
      await new Promise((resolve) => setTimeout(resolve, 120));
      const callsAfterWait = renewSpy.mock.calls.length;

      // No new renewal calls should happen after withDistributedLock has completed
      expect(callsAfterWait).toBe(callsAtExit);
      renewSpy.mockRestore();
    });

    itRealMongo('11.7 slow heartbeat renewal does not overlap another renewal (serialized in-flight guard)', async () => {

      const lockKey = 'test:lock:heartbeat_serialization';
      let concurrentRenewals = 0;
      let maxConcurrentObserved = 0;
      const origFindOneAndUpdate = DistributedLock.findOneAndUpdate.bind(DistributedLock);

      const spy = jest.spyOn(DistributedLock, 'findOneAndUpdate').mockImplementation(async (...args) => {
        const query = args[0] || {};
        if (query.fencingToken !== undefined) {
          concurrentRenewals++;
          if (concurrentRenewals > maxConcurrentObserved) {
            maxConcurrentObserved = concurrentRenewals;
          }
          // Artificially delay renewal longer than heartbeat interval (120ms vs 30ms interval)
          await new Promise((r) => setTimeout(r, 120));
          concurrentRenewals--;
        }
        return origFindOneAndUpdate(...args);
      });

      try {
        await withDistributedLock(
          lockKey,
          async () => {
            // Keep callback running across multiple heartbeat intervals (250ms)
            await new Promise((r) => setTimeout(r, 250));
            return 'done';
          },
          { ttlMs: 10000, heartbeatIntervalMs: 30 }
        );

        // Assert that concurrent in-flight renewals never exceeded 1
        expect(maxConcurrentObserved).toBe(1);
      } finally {
        spy.mockRestore();
      }
    });

    itRealMongo('11.8 successful renewal resets consecutive failure count preventing premature abort', async () => {

      const lockKey = 'test:lock:heartbeat_failure_reset';
      const origFindOneAndUpdate = DistributedLock.findOneAndUpdate.bind(DistributedLock);
      let renewalAttempt = 0;
      let observedAbort = false;

      // Behavior sequence:
      // Attempt 1: throw error (failure 1)
      // Attempt 2: succeed (resets failure count to 0)
      // Attempt 3: throw error (failure 1, NOT 2)
      // Attempt 4: succeed (resets failure count to 0)
      const spy = jest.spyOn(DistributedLock, 'findOneAndUpdate').mockImplementation(async (...args) => {
        const query = args[0] || {};
        if (query.fencingToken !== undefined) {
          renewalAttempt++;
          if (renewalAttempt === 1 || renewalAttempt === 3) {
            throw new Error('Temporary MongoDB blip');
          }
        }
        return origFindOneAndUpdate(...args);
      });

      try {
        const res = await withDistributedLock(
          lockKey,
          async ({ abortSignal }) => {
            abortSignal.addEventListener('abort', () => {
              observedAbort = true;
            });

            // Wait across at least 4 heartbeat intervals
            await new Promise((r) => setTimeout(r, 220));
            return 'completed_safely';
          },
          { ttlMs: 10000, heartbeatIntervalMs: 40, maxConsecutiveRenewalFailures: 2 }
        );

        expect(res.executed).toBe(true);
        expect(res.result).toBe('completed_safely');
        expect(renewalAttempt).toBeGreaterThanOrEqual(3);
        // Abort should NOT have fired because failures were isolated by successful renewals
        expect(observedAbort).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 12. Platform SchedulerLock Integration
  // ══════════════════════════════════════════════════════════════════════════
  describe('12. Platform SchedulerLock integration', () => {
    itRealMongo('12.1 acquires, reports isHeld, renews, and releases via MongoDB DistributedLock', async () => {

      const lock = new SchedulerLock('test_scheduler_suite', 60);
      const executionId = 'exec-lock-test-123';

      const acquired = await lock.acquire(executionId);
      expect(acquired).toBe(true);
      expect(lock.isHeld()).toBe(true);

      const ownerInfo = await lock.getOwner();
      expect(ownerInfo).not.toBeNull();
      expect(ownerInfo.schedulerName).toBe('test_scheduler_suite');

      await expect(lock.renew()).resolves.not.toThrow();

      await lock.release();
      expect(lock.isHeld()).toBe(false);

      const reAcquired = await lock.acquire('exec-lock-test-456');
      expect(reAcquired).toBe(true);
      await lock.release();
    });

    itRealMongo('12.2 rejects concurrent acquisition for the same scheduler', async () => {

      const lockA = new SchedulerLock('test_scheduler_double', 60);
      const lockB = new SchedulerLock('test_scheduler_double', 60);

      const acqA = await lockA.acquire('exec-a');
      expect(acqA).toBe(true);

      const acqB = await lockB.acquire('exec-b');
      expect(acqB).toBe(false);

      await lockA.release();
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 13. ScheduledReportScheduler Base-Class Compatibility
  // ══════════════════════════════════════════════════════════════════════════
  describe('13. ScheduledReportScheduler contract compatibility', () => {
    let scheduler;

    beforeEach(() => {
      scheduler = new ScheduledReportScheduler();
    });

    afterEach(async () => {
      await scheduler.stop();
      jest.restoreAllMocks();
    });

    it('13.1 inherits from Scheduler base class', () => {
      expect(scheduler).toBeInstanceOf(Scheduler);
      expect(scheduler.name).toBe('ScheduledReportScheduler');
      expect(scheduler._state).toBe(SchedulerState.IDLE);
    });

    it('13.2 implements _process(metrics, tracingCtx) without throwing _process not implemented', async () => {
      // Mock database queries
      jest.spyOn(SavedReport, 'find').mockReturnValue({
        populate: () => ({
          lean: () => Promise.resolve([])
        })
      });

      const metrics = { processed: 0, created: 0, skipped: 0, permanentFailures: 0 };
      await expect(scheduler._process(metrics, { executionId: 'test-exec' })).resolves.not.toThrow();
      expect(metrics.processed).toBe(0);
    });

    it('13.3 _process iterates report configs, calls exportManager and updates metrics', async () => {
      const mockReport = {
        _id: 'report-123',
        name: 'Monthly Revenue',
        reportType: 'revenue',
        filters: { year: 2026 },
        schedule: { enabled: true, format: 'pdf' },
        createdBy: { _id: 'user-456', email: 'manager@example.com', firstName: 'Alice' }
      };

      jest.spyOn(SavedReport, 'find').mockReturnValue({
        populate: () => ({
          lean: () => Promise.resolve([mockReport])
        })
      });

      jest.spyOn(reportService, 'generateReport').mockResolvedValue({ totalRevenue: 10000 });
      jest.spyOn(exportManager, 'export').mockResolvedValue({ downloadUrl: 'https://cdn.example.com/report.pdf' });
      jest.spyOn(reminderEmailService, 'sendReminderEmail').mockResolvedValue({ success: true });

      const metrics = { processed: 0, created: 0, skipped: 0, permanentFailures: 0 };
      await scheduler._process(metrics, { executionId: 'test-exec' });

      expect(metrics.processed).toBe(1);
      expect(metrics.created).toBe(1);
      expect(reportService.generateReport).toHaveBeenCalledWith('revenue', { year: 2026 }, { user: mockReport.createdBy });
      expect(exportManager.export).toHaveBeenCalledWith('pdf', { totalRevenue: 10000 }, { userId: 'user-456', reportType: 'revenue' });
      expect(reminderEmailService.sendReminderEmail).toHaveBeenCalledWith(expect.objectContaining({
        recipientEmail: 'manager@example.com',
        template: expect.objectContaining({
          subject: '[Scheduled Report] Monthly Revenue'
        })
      }));
    });

    it('13.4 run() delegates to runNow() and executes through the Scheduler base class lifecycle', async () => {
      jest.spyOn(SavedReport, 'find').mockReturnValue({
        populate: () => ({
          lean: () => Promise.resolve([])
        })
      });

      const result = await scheduler.run({ requestedBy: 'test-runner' });
      expect(result).toBeDefined();
      expect(result.trigger).toBe('manual');
      expect(result.requestedBy).toBe('test-runner');
      expect(result.processed).toBe(0);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 14. Bounded Heartbeat Renewal & Operation Tracking (Phase 4D.2A.3)
  // ══════════════════════════════════════════════════════════════════════════
  describe('14. Bounded heartbeat renewal & operation tracking', () => {
    itRealMongo('14.1 client-side timeout fires when database renewal hangs indefinitely', async () => {

      const lockKey = 'test:lock:bounded_hang_timeout';
      let renewalDispatched = false;
      const origFindOneAndUpdate = DistributedLock.findOneAndUpdate.bind(DistributedLock);

      // Hang renewal findOneAndUpdate indefinitely (never resolves)
      const spy = jest.spyOn(DistributedLock, 'findOneAndUpdate').mockImplementation(async (...args) => {
        const query = args[0] || {};
        if (query.fencingToken !== undefined && query.$expr !== undefined) {
          renewalDispatched = true;
          // Never resolve
          return new Promise(() => {});
        }
        return origFindOneAndUpdate(...args);
      });

      try {
        const res = await withDistributedLock(
          lockKey,
          async () => {
            // Heartbeat runs at 30ms, timeout at 60ms
            await new Promise((r) => setTimeout(r, 150));
            return 'finished';
          },
          { ttlMs: 10000, heartbeatIntervalMs: 30, renewalTimeoutMs: 60, cleanupTimeoutMs: 100 }
        );

        expect(renewalDispatched).toBe(true);
        expect(res.executed).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    itRealMongo('14.2 consecutive renewal timeouts trigger cooperative AbortController cancellation', async () => {

      const lockKey = 'test:lock:consecutive_timeout_abort';
      let observedAbort = false;
      let abortError = null;
      const origFindOneAndUpdate = DistributedLock.findOneAndUpdate.bind(DistributedLock);

      // Mock renewal to hang forever
      const spy = jest.spyOn(DistributedLock, 'findOneAndUpdate').mockImplementation(async (...args) => {
        const query = args[0] || {};
        if (query.fencingToken !== undefined && query.$expr !== undefined) {
          return new Promise(() => {});
        }
        return origFindOneAndUpdate(...args);
      });

      try {
        await withDistributedLock(
          lockKey,
          async ({ abortSignal }) => {
            abortSignal.addEventListener('abort', () => {
              observedAbort = true;
              abortError = abortSignal.reason;
            });

            // Wait for 2 consecutive renewal timeouts
            await new Promise((r) => setTimeout(r, 220));
            return 'done';
          },
          { ttlMs: 10000, heartbeatIntervalMs: 30, renewalTimeoutMs: 50, maxConsecutiveRenewalFailures: 2, cleanupTimeoutMs: 100 }
        );

        expect(observedAbort).toBe(true);
        expect(abortError).toBeDefined();
        expect(abortError.message).toMatch(/renewal/i);
      } finally {
        spy.mockRestore();
      }
    });

    itRealMongo('14.3 does not start overlapping renewal while previous renewal is unresolved', async () => {

      const lockKey = 'test:lock:no_overlap_unresolved';
      let renewalCallCount = 0;
      const origFindOneAndUpdate = DistributedLock.findOneAndUpdate.bind(DistributedLock);

      // Stalled renewal that takes 150ms (longer than heartbeat interval 30ms)
      const spy = jest.spyOn(DistributedLock, 'findOneAndUpdate').mockImplementation(async (...args) => {
        const query = args[0] || {};
        if (query.fencingToken !== undefined && query.$expr !== undefined) {
          renewalCallCount++;
          await new Promise((r) => setTimeout(r, 150));
        }
        return origFindOneAndUpdate(...args);
      });

      try {
        await withDistributedLock(
          lockKey,
          async () => {
            // Run across multiple heartbeat ticks
            await new Promise((r) => setTimeout(r, 200));
            return 'done';
          },
          { ttlMs: 10000, heartbeatIntervalMs: 30, renewalTimeoutMs: 250, cleanupTimeoutMs: 200 }
        );

        // While the 150ms renewal was running, the 30ms ticks should NOT have started overlapping renewals
        expect(renewalCallCount).toBe(1);
      } finally {
        spy.mockRestore();
      }
    });

    itRealMongo('14.4 late renewal cannot modify a newer lock generation or expired lease', async () => {

      const lockKey = 'test:lock:late_renewal_protection';

      // 1. Worker A acquires
      const acqA = await acquireLock(lockKey, 'worker-A', 60000);
      expect(acqA.acquired).toBe(true);
      expect(acqA.fencingToken).toBe(1);

      // 2. Simulate lease expiration on the cluster
      await DistributedLock.updateOne(
        { _id: lockKey },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );

      // 3. Worker B acquires expired lock (new generation: fencingToken 2, owner worker-B)
      const acqB = await acquireLock(lockKey, 'worker-B', 60000);
      expect(acqB.acquired).toBe(true);
      expect(acqB.fencingToken).toBe(2);
      expect(acqB.owner).toBe('worker-B');

      // 4. Stale Worker A attempts late renewal with fencingToken 1
      const lateRenewRes = await renewLock(lockKey, 'worker-A', 1, 60000);
      expect(lateRenewRes.renewed).toBe(false);
      expect(lateRenewRes.reason).toBe('LOST_OR_EXPIRED');

      // 5. Assert Worker B's ownership and fencingToken 2 remain completely intact
      const doc = await DistributedLock.findById(lockKey).lean();
      expect(doc.owner).toBe('worker-B');
      expect(doc.fencingToken).toBe(2);
    });

    itRealMongo('14.5 graceful cleanup does not hang indefinitely when renewal is stalled', async () => {

      const lockKey = 'test:lock:cleanup_bound';
      const origFindOneAndUpdate = DistributedLock.findOneAndUpdate.bind(DistributedLock);

      // Renewal hangs forever
      const spy = jest.spyOn(DistributedLock, 'findOneAndUpdate').mockImplementation(async (...args) => {
        const query = args[0] || {};
        if (query.fencingToken !== undefined && query.$expr !== undefined) {
          return new Promise(() => {}); // never resolves
        }
        return origFindOneAndUpdate(...args);
      });

      try {
        const start = Date.now();
        const res = await withDistributedLock(
          lockKey,
          async () => {
            await new Promise((r) => setTimeout(r, 50));
            return 'fast_exit';
          },
          { ttlMs: 10000, heartbeatIntervalMs: 20, renewalTimeoutMs: 40, cleanupTimeoutMs: 100 }
        );

        const duration = Date.now() - start;
        expect(res.executed).toBe(true);
        // Entire execution including cleanup bounded well under 1000ms
        expect(duration).toBeLessThan(1000);
      } finally {
        spy.mockRestore();
      }
    });

    itRealMongo('14.6 successful renewal resets consecutive failure count', async () => {

      const lockKey = 'test:lock:success_resets_failures';
      let renewalCount = 0;
      let observedAbort = false;
      const origFindOneAndUpdate = DistributedLock.findOneAndUpdate.bind(DistributedLock);

      // Sequence: Fail, Succeed, Fail, Succeed
      const spy = jest.spyOn(DistributedLock, 'findOneAndUpdate').mockImplementation(async (...args) => {
        const query = args[0] || {};
        if (query.fencingToken !== undefined && query.$expr !== undefined) {
          renewalCount++;
          if (renewalCount % 2 === 1) {
            throw new Error('Simulated transient DB error');
          }
        }
        return origFindOneAndUpdate(...args);
      });

      try {
        const res = await withDistributedLock(
          lockKey,
          async ({ abortSignal }) => {
            abortSignal.addEventListener('abort', () => {
              observedAbort = true;
            });
            await new Promise((r) => setTimeout(r, 220));
            return 'ok';
          },
          { ttlMs: 10000, heartbeatIntervalMs: 40, maxConsecutiveRenewalFailures: 2 }
        );

        expect(res.executed).toBe(true);
        expect(renewalCount).toBeGreaterThanOrEqual(4);
        expect(observedAbort).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
