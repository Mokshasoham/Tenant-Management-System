/**
 * server/src/services/distributedLockService.js
 *
 * MongoDB-Backed Distributed Lock Service.
 *
 * Implements cluster-coordinated execution locks using MongoDB 4.2+ aggregation
 * pipeline updates with $$NOW for cluster-time-evaluated leases and monotonic fencing tokens.
 *
 * INVARIANTS:
 * 1. Cluster-time authority: All lease checks and expirations use $$NOW, eliminating container clock skew.
 * 2. Permanent documents: Lock documents are never deleted; released state is owner: null, leaseExpiresAt: epoch.
 * 3. Monotonic fencing tokens: Tokens strictly increment on each new acquisition ($inc: { fencingToken: 1 }).
 * 4. Stale-owner immunity: Renewal and release match BOTH owner and fencingToken.
 * 5. Cold-start safety: Initializes an unowned placeholder with epoch lease, handling E11000 contention.
 * 6. Fail-closed: Disconnection or unconfirmed states refuse lock ownership.
 */

import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import DistributedLock from '../models/DistributedLock.js';
import logger from '../platform/logging/logger.js';

/**
 * Generate a unique owner identifier incorporating instance and execution randomUUID.
 *
 * @param {string} [prefix='instance']
 * @returns {string} Unique owner ID
 */
export function generateOwnerId(prefix = 'instance') {
  const instanceId = process.env.INSTANCE_ID || `pid-${process.pid}-${randomUUID().slice(0, 8)}`;
  return `${prefix}:${instanceId}:${randomUUID()}`;
}

/**
 * Attempt to atomically acquire a named distributed lock.
 *
 * Evaluates lease expiration via cluster timestamp ($$NOW).
 * If the lock document does not exist, creates an unowned placeholder
 * with an epoch lease and atomically retries acquisition.
 *
 * @param {string} lockKey - Unique resource identifier
 * @param {string} ownerId - Unique identifier of the requesting worker
 * @param {number} [ttlMs=60000] - Lease duration in milliseconds
 * @param {object} [metadata={}] - Optional audit/context payload
 * @returns {Promise<{ acquired: boolean, lockKey: string, owner?: string, fencingToken?: number, leaseExpiresAt?: Date, acquiredAt?: Date, reason?: string, currentOwner?: string }>}
 */
export async function acquireLock(lockKey, ownerId, ttlMs = 60000, metadata = {}) {
  if (!lockKey || typeof lockKey !== 'string') {
    throw new Error('[DistributedLock] acquireLock requires a non-empty string lockKey.');
  }
  if (!ownerId || typeof ownerId !== 'string') {
    throw new Error('[DistributedLock] acquireLock requires a non-empty string ownerId.');
  }

  const numericTtl = Math.max(1000, Number(ttlMs) || 60000);

  // Fail closed if MongoDB is disconnected
  if (!mongoose.connection || mongoose.connection.readyState !== 1) {
    logger.error(`[DistributedLock] Cannot acquire lock "${lockKey}": MongoDB is disconnected (readyState: ${mongoose.connection?.readyState}).`);
    return {
      acquired: false,
      reason: 'DB_DISCONNECTED',
      lockKey
    };
  }

  try {
    // 1. Attempt atomic takeover of unowned or expired lock using cluster server time ($$NOW)
    const claimed = await DistributedLock.findOneAndUpdate(
      {
        _id: lockKey,
        $expr: {
          $or: [
            { $eq: ['$owner', null] },
            { $lte: ['$leaseExpiresAt', '$$NOW'] }
          ]
        }
      },
      [
        {
          $set: {
            owner: ownerId,
            leaseExpiresAt: { $add: ['$$NOW', numericTtl] },
            acquiredAt: '$$NOW',
            renewedAt: '$$NOW',
            fencingToken: { $add: [{ $ifNull: ['$fencingToken', 0] }, 1] },
            metadata: metadata || {}
          }
        }
      ],
      { returnDocument: 'after' }
    );

    if (claimed) {
      return {
        acquired: true,
        lockKey,
        owner: claimed.owner,
        fencingToken: claimed.fencingToken,
        leaseExpiresAt: claimed.leaseExpiresAt,
        acquiredAt: claimed.acquiredAt
      };
    }

    // 2. Check if the lock document exists and is actively held by another worker
    const existing = await DistributedLock.findById(lockKey).select('_id owner leaseExpiresAt fencingToken').lean();
    if (existing && existing.owner !== null && existing.leaseExpiresAt && new Date(existing.leaseExpiresAt).getTime() > Date.now()) {
      return {
        acquired: false,
        reason: 'HELD',
        lockKey,
        currentOwner: existing.owner,
        leaseExpiresAt: existing.leaseExpiresAt,
        fencingToken: existing.fencingToken
      };
    }

    // 3. Cold-start initialization: If document does not exist yet, create unowned placeholder
    if (!existing) {
      try {
        await DistributedLock.create({
          _id: lockKey,
          owner: null,
          fencingToken: 0,
          leaseExpiresAt: new Date(0),
          acquiredAt: null,
          renewedAt: null,
          metadata: {}
        });
      } catch (createErr) {
        if (createErr.code === 11000 || (createErr.writeErrors && createErr.writeErrors.some(e => e.code === 11000))) {
          // Expected duplicate key race when another instance created the placeholder simultaneously
        } else {
          logger.error(`[DistributedLock] Genuine MongoDB error during placeholder creation for "${lockKey}":`, createErr.message);
          throw createErr;
        }
      }
    }

    // 4. Retry atomic takeover now that the placeholder document is guaranteed to exist
    const retryClaim = await DistributedLock.findOneAndUpdate(
      {
        _id: lockKey,
        $expr: {
          $or: [
            { $eq: ['$owner', null] },
            { $lte: ['$leaseExpiresAt', '$$NOW'] }
          ]
        }
      },
      [
        {
          $set: {
            owner: ownerId,
            leaseExpiresAt: { $add: ['$$NOW', numericTtl] },
            acquiredAt: '$$NOW',
            renewedAt: '$$NOW',
            fencingToken: { $add: [{ $ifNull: ['$fencingToken', 0] }, 1] },
            metadata: metadata || {}
          }
        }
      ],
      { returnDocument: 'after' }
    );

    if (retryClaim) {
      return {
        acquired: true,
        lockKey,
        owner: retryClaim.owner,
        fencingToken: retryClaim.fencingToken,
        leaseExpiresAt: retryClaim.leaseExpiresAt,
        acquiredAt: retryClaim.acquiredAt
      };
    }

    // Runner-up lost the acquisition race to a peer instance
    const held = await DistributedLock.findById(lockKey).select('_id owner leaseExpiresAt fencingToken').lean();
    return {
      acquired: false,
      reason: 'HELD',
      lockKey,
      currentOwner: held?.owner,
      leaseExpiresAt: held?.leaseExpiresAt,
      fencingToken: held?.fencingToken
    };
  } catch (err) {
    logger.error(`[DistributedLock] Failed to acquire lock "${lockKey}":`, err.message);
    throw err;
  }
}

/**
 * Atomically renew an active lock lease.
 *
 * Strictly matches owner and fencingToken, and asserts that the current lease
 * has not already expired ($expr: { $gt: ['$leaseExpiresAt', '$$NOW'] }).
 * Uses maxTimeMS as a server-side execution bound.
 *
 * @param {string} lockKey
 * @param {string} ownerId
 * @param {number} fencingToken
 * @param {number} [ttlMs=60000]
 * @param {object} [options={}]
 * @param {number} [options.timeoutMs=5000] - Server execution bound (maxTimeMS)
 * @returns {Promise<{ renewed: boolean, lockKey: string, owner?: string, fencingToken?: number, leaseExpiresAt?: Date, renewedAt?: Date, reason?: string }>}
 */
export async function renewLock(lockKey, ownerId, fencingToken, ttlMs = 60000, options = {}) {
  if (!lockKey || !ownerId || fencingToken === undefined || fencingToken === null) {
    throw new Error('[DistributedLock] renewLock requires lockKey, ownerId, and fencingToken.');
  }

  const numericTtl = Math.max(1000, Number(ttlMs) || 60000);
  const timeoutMs = Math.max(100, Number(options.timeoutMs) || 5000);

  if (!mongoose.connection || mongoose.connection.readyState !== 1) {
    return {
      renewed: false,
      reason: 'DB_DISCONNECTED',
      lockKey
    };
  }

  try {
    const renewed = await DistributedLock.findOneAndUpdate(
      {
        _id: lockKey,
        owner: ownerId,
        fencingToken: fencingToken,
        $expr: { $gt: ['$leaseExpiresAt', '$$NOW'] }
      },
      [
        {
          $set: {
            leaseExpiresAt: { $add: ['$$NOW', numericTtl] },
            renewedAt: '$$NOW'
          }
        }
      ],
      { returnDocument: 'after', maxTimeMS: timeoutMs }
    );

    if (renewed) {
      return {
        renewed: true,
        lockKey,
        owner: renewed.owner,
        fencingToken: renewed.fencingToken,
        leaseExpiresAt: renewed.leaseExpiresAt,
        renewedAt: renewed.renewedAt
      };
    }

    return {
      renewed: false,
      reason: 'LOST_OR_EXPIRED',
      lockKey
    };
  } catch (err) {
    logger.error(`[DistributedLock] Error renewing lock "${lockKey}":`, err.message);
    throw err;
  }
}

/**
 * Execute a promise bounded by a tracked client-side timer.
 * Automatically clears timer upon promise settlement and prevents unhandled rejections.
 *
 * @param {Promise} promise
 * @param {number} timeoutMs
 * @param {string} timeoutMessage
 * @returns {Promise}
 */
function raceWithTrackedTimeout(promise, timeoutMs, timeoutMessage) {
  let timer = null;
  let settled = false;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        const err = new Error(timeoutMessage);
        err.code = 'ETIMEDOUT';
        reject(err);
      }
    }, timeoutMs);
    if (timer?.unref) timer.unref();
  });

  return Promise.race([
    promise.then(
      (val) => {
        settled = true;
        if (timer) clearTimeout(timer);
        return val;
      },
      (err) => {
        settled = true;
        if (timer) clearTimeout(timer);
        throw err;
      }
    ),
    timeoutPromise
  ]);
}

/**
 * Atomically release a distributed lock.
 *
 * Strictly matches owner and fencingToken to prevent stale workers from releasing
 * locks stolen or acquired by newer workers. Sets owner: null and leaseExpiresAt: epoch.
 * NEVER deletes the document, preserving fencingToken continuity.
 * Uses maxTimeMS and client timeout to guarantee bounded execution.
 *
 * @param {string} lockKey
 * @param {string} ownerId
 * @param {number} fencingToken
 * @param {object} [options={}]
 * @param {number} [options.timeoutMs=5000] - Server and client execution bound
 * @returns {Promise<{ released: boolean, lockKey: string, fencingToken?: number, reason?: string }>}
 */
export async function releaseLock(lockKey, ownerId, fencingToken, options = {}) {
  if (!lockKey || !ownerId || fencingToken === undefined || fencingToken === null) {
    throw new Error('[DistributedLock] releaseLock requires lockKey, ownerId, and fencingToken.');
  }

  if (!mongoose.connection || mongoose.connection.readyState !== 1) {
    return {
      released: false,
      reason: 'DB_DISCONNECTED',
      lockKey
    };
  }

  const timeoutMs = Math.max(100, Number(options.timeoutMs) || 5000);

  try {
    const query = DistributedLock.findOneAndUpdate(
      {
        _id: lockKey,
        owner: ownerId,
        fencingToken: fencingToken
      },
      [
        {
          $set: {
            owner: null,
            leaseExpiresAt: new Date(0) // Epoch date: immediately available for waiting workers
          }
        }
      ],
      { returnDocument: 'after', maxTimeMS: timeoutMs }
    );

    const released = await raceWithTrackedTimeout(
      query,
      timeoutMs,
      `[DistributedLock] releaseLock timed out after ${timeoutMs}ms`
    );

    if (released) {
      return {
        released: true,
        lockKey,
        fencingToken: released.fencingToken
      };
    }

    return {
      released: false,
      reason: 'NOT_OWNER_OR_STALE',
      lockKey
    };
  } catch (err) {
    logger.error(`[DistributedLock] Error releasing lock "${lockKey}":`, err.message);
    throw err;
  }
}

/**
 * Execute an async callback under distributed lock protection with automatic heartbeat
 * renewal and cooperative AbortController cancellation.
 *
 * @param {string} lockKey - Unique resource lock identifier
 * @param {Function} callback - Async function: async ({ abortSignal, fencingToken, lockKey, owner }) => any
 * @param {object} [options={}]
 * @param {number} [options.ttlMs=60000] - Lock lease duration in ms
 * @param {number} [options.heartbeatIntervalMs] - Heartbeat frequency (default: ttlMs / 4)
 * @param {number} [options.renewalTimeoutMs] - Per-renewal timeout bound
 * @param {number} [options.cleanupTimeoutMs=5000] - Maximum wait time for in-flight ops on cleanup
 * @param {number} [options.maxConsecutiveRenewalFailures=2] - Abort threshold for consecutive renewal failures
 * @param {string} [options.ownerId] - Optional custom owner ID
 * @param {object} [options.metadata] - Optional context metadata
 * @returns {Promise<{ executed: boolean, result?: any, fencingToken?: number, reason?: string, lock?: object, error?: any }>}
 */
export async function withDistributedLock(lockKey, callback, options = {}) {
  const ttlMs = Math.max(1000, Number(options.ttlMs) || 60000);
  const heartbeatIntervalMs = options.heartbeatIntervalMs || Math.max(500, Math.floor(ttlMs / 4));
  const renewalTimeoutMs = options.renewalTimeoutMs || Math.min(5000, Math.max(200, Math.floor(heartbeatIntervalMs * 0.8)));
  const cleanupTimeoutMs = Math.max(100, Number(options.cleanupTimeoutMs) || 5000);
  const maxConsecutiveRenewalFailures = Math.max(1, Number(options.maxConsecutiveRenewalFailures) || 2);
  const ownerId = options.ownerId || generateOwnerId();
  const metadata = options.metadata || {};

  let lockRes;
  try {
    lockRes = await acquireLock(lockKey, ownerId, ttlMs, metadata);
  } catch (err) {
    logger.error(`[DistributedLock] Exception acquiring lock "${lockKey}":`, err.message);
    return {
      executed: false,
      reason: 'ACQUISITION_ERROR',
      error: err,
      lockKey
    };
  }

  if (!lockRes.acquired) {
    logger.warn(`[DistributedLock] Could not acquire lock "${lockKey}": reason=${lockRes.reason}`);
    return {
      executed: false,
      reason: lockRes.reason || 'HELD',
      lock: lockRes
    };
  }

  const abortController = new AbortController();
  let heartbeatTimer = null;
  let isExecuting = true;
  let consecutiveRenewalFailures = 0;

  // Track the underlying database operation client-side
  let trackedRenewalPromise = null;
  let trackedRenewalSettled = true;
  let previousRenewalTimedOut = false;

  const startHeartbeat = () => {
    heartbeatTimer = setInterval(async () => {
      if (!isExecuting) return;

      // Invariant: Do not start another renewal while an earlier renewal remains unresolved.
      if (trackedRenewalPromise && !trackedRenewalSettled) {
        if (previousRenewalTimedOut) {
          // The previous renewal already exceeded renewalTimeoutMs and is STILL hanging in driver
          consecutiveRenewalFailures++;
          logger.warn(
            `[DistributedLock] Skipping heartbeat for "${lockKey}": stalled renewal remains unresolved in MongoDB driver (${consecutiveRenewalFailures}/${maxConsecutiveRenewalFailures}).`
          );
          if (consecutiveRenewalFailures >= maxConsecutiveRenewalFailures && !abortController.signal.aborted) {
            logger.warn(`[DistributedLock] Heartbeat failed for "${lockKey}" after ${consecutiveRenewalFailures} consecutive stalled checks. Aborting execution.`);
            abortController.abort(new Error(`Distributed lock "${lockKey}" renewal stalled; previous operation remained unresolved.`));
            if (heartbeatTimer) {
              clearInterval(heartbeatTimer);
              heartbeatTimer = null;
            }
          }
        }
        // If previous renewal has NOT timed out yet, it is still within its legitimate renewal execution window
        return;
      }

      // Tracked bounded renewal operation
      let timeoutFired = false;

      // 1. Dispatch DB call with server-side maxTimeMS bound
      const dbPromise = renewLock(lockKey, ownerId, lockRes.fencingToken, ttlMs, { timeoutMs: renewalTimeoutMs });
      trackedRenewalPromise = dbPromise;
      trackedRenewalSettled = false;
      previousRenewalTimedOut = false;

      // 2. Track genuine settlement of underlying database operation
      dbPromise
        .then(() => {
          trackedRenewalSettled = true;
          previousRenewalTimedOut = false;
          if (timeoutFired) {
            logger.info(`[DistributedLock] Stalled DB renewal for "${lockKey}" eventually resolved on server.`);
          }
        })
        .catch((err) => {
          trackedRenewalSettled = true;
          previousRenewalTimedOut = false;
          if (timeoutFired) {
            logger.debug(`[DistributedLock] Stalled DB renewal for "${lockKey}" eventually settled with error: ${err.message}`);
          }
        });

      try {
        const renewRes = await raceWithTrackedTimeout(
          dbPromise,
          renewalTimeoutMs,
          `[DistributedLock] Heartbeat renewal timed out after ${renewalTimeoutMs}ms`
        );

        if (!isExecuting) return;

        if (!renewRes.renewed) {
          logger.warn(`[DistributedLock] Heartbeat failed for "${lockKey}": ${renewRes.reason}. Aborting execution.`);
          abortController.abort(new Error(`Distributed lock "${lockKey}" was lost or expired.`));
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
        } else {
          // Successful renewal resets consecutive failure count
          consecutiveRenewalFailures = 0;
        }
      } catch (err) {
        if (!isExecuting) return;
        if (err.code === 'ETIMEDOUT') {
          timeoutFired = true;
          previousRenewalTimedOut = true;
        }
        consecutiveRenewalFailures++;
        logger.error(
          `[DistributedLock] Heartbeat renewal failure for "${lockKey}" (${consecutiveRenewalFailures}/${maxConsecutiveRenewalFailures}): ${err.message}`
        );
        if (consecutiveRenewalFailures >= maxConsecutiveRenewalFailures && !abortController.signal.aborted) {
          logger.warn(`[DistributedLock] Heartbeat failed for "${lockKey}" after ${consecutiveRenewalFailures} consecutive errors. Aborting execution.`);
          abortController.abort(
            new Error(`Distributed lock "${lockKey}" renewal failed after ${consecutiveRenewalFailures} consecutive errors: ${err.message}`)
          );
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
        }
      }
    }, heartbeatIntervalMs);

    if (heartbeatTimer && heartbeatTimer.unref) heartbeatTimer.unref();
  };

  startHeartbeat();

  try {
    const result = await callback({
      abortSignal: abortController.signal,
      fencingToken: lockRes.fencingToken,
      lockKey,
      owner: ownerId
    });
    return {
      executed: true,
      result,
      fencingToken: lockRes.fencingToken
    };
  } finally {
    isExecuting = false;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    // Bounded await for any unresolved in-flight renewal during cleanup:
    if (trackedRenewalPromise && !trackedRenewalSettled) {
      try {
        await raceWithTrackedTimeout(
          trackedRenewalPromise,
          cleanupTimeoutMs,
          'CLEANUP_AWAIT_TIMEOUT'
        );
      } catch (cleanupWaitErr) {
        logger.warn(
          `[DistributedLock] Cleanup proceeded without waiting further for unresolved renewal on "${lockKey}" (bounded at ${cleanupTimeoutMs}ms): ${cleanupWaitErr.message}`
        );
      }
    }

    // Bounded releaseLock
    try {
      await releaseLock(lockKey, ownerId, lockRes.fencingToken, { timeoutMs: cleanupTimeoutMs });
    } catch (releaseErr) {
      logger.error(`[DistributedLock] Error releasing lock "${lockKey}" in cleanup:`, releaseErr.message);
    }
  }
}
