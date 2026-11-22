import mongoose from 'mongoose';
import config from './config.js';
import logger from '../utils/logger.js';

/**
 * Strips user credentials (username, password, auth tokens) from connection strings and error messages.
 * Matches mongodb:// and mongodb+srv:// connection schemes containing user credentials before '@'.
 *
 * @param {string|Error} err - The error object or string to sanitize
 * @returns {string} Sanitized string with credentials redacted
 */
export const sanitizeErrorMessage = (err) => {
  if (!err) return '';
  const message = typeof err === 'string' ? err : (err.message || String(err));
  return message.replace(/(mongodb(?:\+srv)?:\/\/)[^/\s'"]*@/gi, '$1***:***@');
};

/**
 * Determines whether Mongoose should automatically build indexes in the current environment.
 * Strict Phase 4C.6 Production-Safety Policy:
 * - Automatic index creation is enabled ONLY in explicit local development.
 * - Automatic index creation is strictly disabled in staging, production, and test environments.
 * - Defaults to disabled when the environment is ambiguous or undefined.
 *
 * @param {string} [nodeEnv=process.env.NODE_ENV]
 * @param {string} [appEnv=process.env.APP_ENV]
 * @returns {boolean} True if auto-indexing is permitted; false otherwise.
 */
export const shouldAutoIndex = (nodeEnv = process.env.NODE_ENV, appEnv = process.env.APP_ENV) => {
  const normNode = (nodeEnv || '').trim().toLowerCase();
  const normApp = (appEnv || '').trim().toLowerCase();

  // Explicitly disabled in staging, production, and test environments
  if (['production', 'staging', 'test'].includes(normNode) ||
      ['production', 'staging', 'test'].includes(normApp)) {
    return false;
  }

  // Automatic index creation only permitted in explicit development environment
  if (normNode === 'development') {
    return normApp === 'development' || !normApp;
  }

  // Safe default: disabled for any empty, ambiguous, or unrecognized environment
  return false;
};

/**
 * Returns standard MongoDB connection options with explicit autoIndex configuration.
 *
 * @param {string} [nodeEnv=config.NODE_ENV]
 * @param {string} [appEnv=config.APP_ENV]
 * @returns {object} Mongoose connection options
 */
export const getDatabaseOptions = (nodeEnv = config.NODE_ENV, appEnv = config.APP_ENV) => ({
  useNewUrlParser: true,
  useUnifiedTopology: true,
  serverSelectionTimeoutMS: 5000,
  socketTimeoutMS: 45000,
  autoIndex: shouldAutoIndex(nodeEnv, appEnv),
});

const connectDB = async () => {
  try {
    const dbOptions = getDatabaseOptions();
    logger.info('Connecting to MongoDB...');

    mongoose.set('autoIndex', dbOptions.autoIndex);
    await mongoose.connect(config.MONGODB_URI, dbOptions);

    logger.info('MongoDB connected successfully');

    // Enforce MongoDB Replica Set transaction support in production
    if (config.NODE_ENV === 'production' || process.env.NODE_ENV === 'production') {
      try {
        await verifyClusterTransactionCapability(mongoose);
        logger.info('Production MongoDB Replica Set transaction capability verified successfully (write, read, commit, and cleanup verified).');
      } catch (err) {
        logger.error(`CRITICAL: Production MongoDB transaction-support probe failed: ${sanitizeErrorMessage(err)}. A MongoDB Replica Set is strictly required in production. Refusing startup.`);
        process.exit(1);
      }
    }

    // Connection events
    mongoose.connection.on('disconnected', () => {
      logger.warn('MongoDB disconnected');
    });

    mongoose.connection.on('error', (err) => {
      logger.error('MongoDB connection error:', sanitizeErrorMessage(err));
    });

    return mongoose;
  } catch (err) {
    logger.error('MongoDB connection failed:', sanitizeErrorMessage(err));
    process.exit(1);
  }
};

/**
 * Verifies that the connected MongoDB deployment genuinely supports multi-document ACID transactions.
 * Exercises real write, read, and commit operations on an ephemeral system probe collection,
 * guarantees best-effort cleanup in a finally block without masking primary errors,
 * and throws an error if transactions are unsupported or uncommitted.
 */
export const verifyClusterTransactionCapability = async (mongooseInstance = mongoose) => {
  const probeCollectionName = '__tms_cluster_capabilities';
  const db = mongooseInstance.connection.db;

  // 1. Ensure probe collection exists prior to starting transaction (MongoDB 4.0/4.2+ compatible)
  await db.createCollection(probeCollectionName).catch((createErr) => {
    if (createErr.code !== 48 && !createErr.message?.includes('already exists')) {
      throw createErr;
    }
  });

  const probeCollection = db.collection(probeCollectionName);
  const probeId = new mongooseInstance.Types.ObjectId();
  const probeTimestamp = new Date();

  let session = null;
  let transactionCommitted = false;
  let primaryError = null;

  try {
    session = await mongooseInstance.startSession();

    await session.withTransaction(async () => {
      // Real transactional write
      await probeCollection.insertOne(
        { _id: probeId, probe: 'tx_capability_verification', timestamp: probeTimestamp },
        { session }
      );

      // Real transactional read within session
      const inTxDoc = await probeCollection.findOne(
        { _id: probeId },
        { session }
      );

      if (!inTxDoc) {
        throw new Error('Transaction capability probe read returned null inside transaction session.');
      }
    });

    transactionCommitted = true;

    // 2. Verify transactional durability outside the session
    const committedDoc = await probeCollection.findOne({ _id: probeId });
    if (!transactionCommitted || !committedDoc) {
      throw new Error('Transaction capability probe was not durable after transaction commit.');
    }

    return true;
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    if (session) {
      await session.endSession().catch((sessionErr) => {
        logger.warn(`[Cluster Capability Probe] Session end warning: ${sessionErr.message}`);
      });
    }

    // 3. Best-effort cleanup strictly isolated to this unique probe document
    try {
      await probeCollection.deleteOne({ _id: probeId });
    } catch (cleanupErr) {
      logger.warn(`[Cluster Capability Probe] Failed to delete probe document ${probeId}: ${cleanupErr.message}`);
      // If no primary error occurred, a cleanup failure MUST fail the capability check to prevent false positives
      if (!primaryError) {
        throw new Error(`Transaction capability check failed during probe cleanup: ${cleanupErr.message}`);
      }
      // If primaryError already exists, do not mask it; allow the primary error to propagate
    }
  }
};

export default connectDB;
