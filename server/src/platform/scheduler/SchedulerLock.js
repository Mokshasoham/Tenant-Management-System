/**
 * src/platform/scheduler/SchedulerLock.js
 *
 * Distributed execution lock backed by the MongoDB DistributedLock service.
 *
 * Features:
 *   1. Cluster-coordinated execution: Prevents overlapping executions across multiple Render/cloud instances.
 *   2. Cluster-time authority: Auto-expires using MongoDB server time ($$NOW).
 *   3. Ownership & linearizability tracking (instanceId, executionId, fencingToken, acquiredAt, leaseExpiresAt).
 *   4. Active Heartbeat Renewal: Extends lock lease while long batch jobs are actively executing.
 *   5. Stale-worker safety: Release and renewal verify both owner and fencingToken.
 *   6. Fallback/compatibility: Seamless memory fallback for unit tests when MongoDB is not connected.
 */

import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { acquireLock, renewLock, releaseLock } from '../../services/distributedLockService.js';
import DistributedLock from '../../models/DistributedLock.js';
import cacheProvider from '../cache/cacheProvider.js';
import logger from '../logging/logger.js';

export const INSTANCE_ID = process.env.INSTANCE_ID || `instance-${process.pid}-${randomUUID().slice(0, 8)}`;

export class SchedulerLock {
  /**
   * @param {string} schedulerName - Used as part of the lock resource key
   * @param {number} [ttlSeconds=120] - Lock TTL; auto-released if process crashes
   */
  constructor(schedulerName, ttlSeconds = 120) {
    this.schedulerName = schedulerName;
    this.key = `scheduler:lock:${schedulerName}`;
    this.ttlSeconds = ttlSeconds;
    this._held = false;
    this._currentExecutionId = null;
    this._heartbeatHandle = null;
    this._fencingToken = null;
    this._ownerId = null;
  }

  /**
   * Attempt to acquire the lock.
   *
   * In connected MongoDB environments, uses atomic MongoDB aggregation pipeline updates ($$NOW).
   * In disconnected unit-test environments, preserves memory cacheProvider fallback.
   *
   * @param {string} executionId - The ID of the execution requesting the lock
   * @returns {Promise<boolean>}
   */
  async acquire(executionId) {
    const ownerId = `${INSTANCE_ID}:${executionId}`;
    const ttlMs = this.ttlSeconds * 1000;
    const isMongoConnected = Boolean(mongoose.connection && mongoose.connection.readyState === 1);

    if (isMongoConnected) {
      try {
        const result = await acquireLock(this.key, ownerId, ttlMs, {
          schedulerName: this.schedulerName,
          executionId
        });

        if (result.acquired) {
          this._held = true;
          this._currentExecutionId = executionId;
          this._ownerId = ownerId;
          this._fencingToken = result.fencingToken;
          logger.info(`[SchedulerLock] Acquired distributed lock for "${this.key}" (token: ${this._fencingToken})`);
          return true;
        }

        logger.warn(`[SchedulerLock] Distributed lock "${this.key}" is already held.`, {
          currentOwner: result.currentOwner,
          fencingToken: result.fencingToken,
          leaseExpiresAt: result.leaseExpiresAt
        });
        return false;
      } catch (err) {
        logger.error(`[SchedulerLock] Distributed lock acquisition error for "${this.key}":`, err.message);
        return false; // Fail closed
      }
    }

    // In unit-test environments where MongoDB is not connected, preserve memory cache behavior
    if (process.env.NODE_ENV === 'test') {
      const existing = await cacheProvider.get(this.key);
      if (existing) {
        logger.warn(`[SchedulerLock] Lock "${this.key}" is already held.`, {
          heldBy: existing.executionId,
          instanceId: existing.instanceId,
          lockedAt: existing.lockedAt
        });
        return false;
      }

      const now = new Date();
      const expiresAt = new Date(now.getTime() + this.ttlSeconds * 1000).toISOString();

      const lockValue = {
        lockKey: this.key,
        schedulerName: this.schedulerName,
        instanceId: INSTANCE_ID,
        executionId,
        acquiredAt: now.toISOString(),
        expiresAt
      };

      await cacheProvider.set(this.key, lockValue, this.ttlSeconds);

      this._held = true;
      this._currentExecutionId = executionId;
      this._ownerId = ownerId;
      this._fencingToken = 1;
      return true;
    }

    // In production/staging without MongoDB: fail closed
    logger.error(`[SchedulerLock] Cannot acquire lock "${this.key}": MongoDB is disconnected (readyState: ${mongoose.connection?.readyState}).`);
    return false;
  }

  /**
   * Renew the lock TTL to prevent expiry during long-running executions.
   */
  async renew() {
    if (!this._held || !this._currentExecutionId) return;
    const ttlMs = this.ttlSeconds * 1000;
    const isMongoConnected = Boolean(mongoose.connection && mongoose.connection.readyState === 1);

    if (isMongoConnected && this._ownerId && this._fencingToken !== null) {
      try {
        const result = await renewLock(this.key, this._ownerId, this._fencingToken, ttlMs);
        if (!result.renewed) {
          logger.warn(`[SchedulerLock] Heartbeat failed for "${this.key}": lock lost or expired.`);
          this._held = false;
          this.stopHeartbeat();
        } else {
          logger.debug(`[SchedulerLock] Renewed distributed lock lease for "${this.key}" (token: ${this._fencingToken})`);
        }
      } catch (err) {
        logger.error(`[SchedulerLock] Error renewing distributed lock for "${this.key}":`, err.message);
      }
      return;
    }

    if (process.env.NODE_ENV === 'test') {
      const now = new Date();
      const expiresAt = new Date(now.getTime() + this.ttlSeconds * 1000).toISOString();

      await cacheProvider.set(
        this.key,
        {
          lockKey: this.key,
          schedulerName: this.schedulerName,
          instanceId: INSTANCE_ID,
          executionId: this._currentExecutionId,
          acquiredAt: now.toISOString(),
          expiresAt
        },
        this.ttlSeconds
      );
      logger.debug(`[SchedulerLock] Heartbeat renewed lock TTL for "${this.key}"`);
    }
  }

  /**
   * Start a periodic heartbeat to maintain lock ownership during long tasks.
   * @param {number} [intervalMs=15000] - Heartbeat frequency
   */
  startHeartbeat(intervalMs = 15000) {
    if (this._heartbeatHandle) return;
    this._heartbeatHandle = setInterval(() => {
      this.renew().catch(err => {
        logger.warn(`[SchedulerLock] Heartbeat failed for "${this.key}":`, err.message);
      });
    }, intervalMs);
    if (this._heartbeatHandle.unref) this._heartbeatHandle.unref();
  }

  /**
   * Stop the active lock heartbeat.
   */
  stopHeartbeat() {
    if (this._heartbeatHandle) {
      clearInterval(this._heartbeatHandle);
      this._heartbeatHandle = null;
    }
  }

  /**
   * Release the lock.
   * @returns {Promise<void>}
   */
  async release() {
    this.stopHeartbeat();

    if (!this._held) return;

    const isMongoConnected = Boolean(mongoose.connection && mongoose.connection.readyState === 1);

    if (isMongoConnected && this._ownerId && this._fencingToken !== null) {
      try {
        await releaseLock(this.key, this._ownerId, this._fencingToken);
      } catch (err) {
        logger.error(`[SchedulerLock] Error releasing distributed lock for "${this.key}":`, err.message);
      }
    } else if (process.env.NODE_ENV === 'test') {
      await cacheProvider.del(this.key);
    }

    this._held = false;
    this._currentExecutionId = null;
    this._ownerId = null;
    this._fencingToken = null;
  }

  /**
   * Check if this lock instance currently holds the lock.
   * @returns {boolean}
   */
  isHeld() {
    return this._held;
  }

  /**
   * Get current lock owner information.
   * @returns {Promise<object|null>}
   */
  async getOwner() {
    const isMongoConnected = Boolean(mongoose.connection && mongoose.connection.readyState === 1);

    if (isMongoConnected) {
      try {
        const doc = await DistributedLock.findById(this.key).lean();
        if (doc && doc.owner) {
          return {
            lockKey: this.key,
            schedulerName: this.schedulerName,
            instanceId: doc.owner,
            executionId: doc.metadata?.executionId || doc.owner,
            fencingToken: doc.fencingToken,
            acquiredAt: doc.acquiredAt,
            expiresAt: doc.leaseExpiresAt
          };
        }
        return null;
      } catch (err) {
        logger.error(`[SchedulerLock] Error getting owner for "${this.key}":`, err.message);
        return null;
      }
    }

    return await cacheProvider.get(this.key);
  }
}
