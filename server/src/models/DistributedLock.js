/**
 * server/src/models/DistributedLock.js
 *
 * Mongoose Schema for MongoDB-Backed Distributed Locks.
 *
 * INVARIANTS:
 * 1. Permanent lock documents: lock documents are NEVER deleted by TTL index or application code.
 * 2. String resource identifier as _id (e.g. 'scheduler:lock:CampaignCreationScheduler').
 * 3. Monotonically increasing fencing tokens (fencingToken) incremented on each acquisition.
 * 4. Lease expiration evaluated via database cluster timestamp ($$NOW), not local node clocks.
 * 5. Released state represented by owner: null and leaseExpiresAt: epoch (1970-01-01).
 */

import mongoose from 'mongoose';

const distributedLockSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
      description: 'Unique resource lock identifier',
    },
    owner: {
      type: String,
      default: null,
      description: 'Active lock owner identifier (e.g. instance-id:execution-id)',
    },
    fencingToken: {
      type: Number,
      default: 0,
      min: 0,
      description: 'Monotonically increasing linearizability token',
    },
    leaseExpiresAt: {
      type: Date,
      default: () => new Date(0),
      index: true,
      description: 'Lease expiration timestamp evaluated against $$NOW',
    },
    acquiredAt: {
      type: Date,
      default: null,
    },
    renewedAt: {
      type: Date,
      default: null,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: () => ({}),
    },
  },
  {
    timestamps: true,
    collection: 'distributed_locks',
  }
);

// STRICT ARCHITECTURAL INVARIANT:
// Do NOT add a TTL deletion index (expireAfterSeconds).
// Deleting lock documents destroys monotonic fencing tokens and induces split-brain race conditions.

const DistributedLock = mongoose.models.DistributedLock || mongoose.model('DistributedLock', distributedLockSchema);
export default DistributedLock;
