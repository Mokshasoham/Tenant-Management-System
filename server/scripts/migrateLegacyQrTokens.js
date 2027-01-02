/**
 * server/scripts/migrateLegacyQrTokens.js
 *
 * Resumable, batched migration script to backfill legacy leases with
 * persistent, indexed propertyVerificationId and propertyQrToken.
 *
 * Safety Invariants:
 * 1. Dry-run by default. Explicit `--apply` flag required to persist writes.
 * 2. Unambiguous database targeting: Rejects execution if both TEST_MONGODB_URI
 *    and MONGODB_URI are defined without explicit `--uri-env` selection.
 * 3. Required database confirmation: Applying writes requires `--db-confirm=<dbName>`.
 * 4. Zero credentials in stdout/logs: Connection strings sanitized.
 * 5. Batch-oriented and idempotent: Safely resumable after interruption.
 *
 * Usage (CLI):
 *   # Dry run (default):
 *   node server/scripts/migrateLegacyQrTokens.js [--batch-size=250]
 *
 *   # Apply writes with explicit confirmation:
 *   node server/scripts/migrateLegacyQrTokens.js --apply --db-confirm=<dbName> [--batch-size=250]
 */

import mongoose from 'mongoose';
import Lease from '../src/models/Lease.js';
import {
  getActiveQrPepper,
  deriveModernPropertyQrToken,
  deriveLegacyPropertyQrToken,
  generatePropertyVerificationCode,
  generateLegacyPropertyVerificationCode,
  getQrMigrationStatus,
  LEGACY_QR_PEPPER
} from '../src/services/propertyQrService.js';
import logger from '../src/platform/logging/logger.js';

/**
 * Sanitizes MongoDB connection URIs for safe logging.
 */
export function sanitizeMongoUri(uri) {
  if (!uri) return '';
  return uri.replace(/(mongodb(?:\+srv)?:\/\/)[^/\s'"]*@/gi, '$1***:***@');
}

/**
 * Extracts database name from MongoDB connection string.
 */
export function extractDatabaseNameFromUri(uri) {
  if (!uri || typeof uri !== 'string') return '';
  try {
    const clean = uri.split('?')[0];
    const lastSlash = clean.lastIndexOf('/');
    if (lastSlash !== -1 && lastSlash < clean.length - 1) {
      return clean.substring(lastSlash + 1);
    }
  } catch (_) {}
  return '';
}

/**
 * Parses CLI arguments.
 */
export function parseMigrationCliArgs(argv = process.argv.slice(2)) {
  let batchSize = 250;
  let dryRun = true; // Default is dry-run
  let apply = false;
  let dbConfirm = null;
  let maxBatches = null;
  let uriEnv = null;

  for (const arg of argv) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--apply') {
      apply = true;
      dryRun = false;
    } else if (arg.startsWith('--batch-size=')) {
      const val = parseInt(arg.split('=')[1], 10);
      if (!isNaN(val) && val > 0) {
        batchSize = Math.min(Math.max(val, 1), 1000); // Bounded between 1 and 1000
      }
    } else if (arg.startsWith('--max-batches=')) {
      const val = parseInt(arg.split('=')[1], 10);
      if (!isNaN(val) && val > 0) maxBatches = val;
    } else if (arg.startsWith('--db-confirm=')) {
      dbConfirm = arg.split('=')[1]?.trim();
    } else if (arg.startsWith('--uri-env=')) {
      uriEnv = arg.split('=')[1]?.trim();
    }
  }

  return { batchSize, dryRun, apply, dbConfirm, maxBatches, uriEnv };
}

/**
 * Resolves target database URI with strict ambiguity prevention.
 */
export function resolveTargetDatabaseUri(env = process.env, options = {}) {
  const testUri = env.TEST_MONGODB_URI?.trim();
  const prodUri = env.MONGODB_URI?.trim();

  if (testUri && prodUri && testUri !== prodUri) {
    if (!options.uriEnv) {
      throw new Error(
        'Ambiguous database configuration: Both TEST_MONGODB_URI and MONGODB_URI are set in environment. ' +
        'Specify --uri-env=TEST_MONGODB_URI or --uri-env=MONGODB_URI explicitly to select the intended target.'
      );
    }
    if (options.uriEnv === 'TEST_MONGODB_URI') return testUri;
    if (options.uriEnv === 'MONGODB_URI') return prodUri;
    throw new Error(`Invalid --uri-env specified: "${options.uriEnv}". Must be TEST_MONGODB_URI or MONGODB_URI.`);
  }

  const targetUri = options.uriEnv
    ? (options.uriEnv === 'TEST_MONGODB_URI' ? testUri : prodUri)
    : (prodUri || testUri);

  if (!targetUri) {
    throw new Error('No MongoDB URI found. Set MONGODB_URI or TEST_MONGODB_URI.');
  }

  return targetUri;
}

/**
 * Executes a batched, resumable migration of legacy unmigrated leases.
 */
export async function migrateLegacyQrTokens({
  batchSize = 250,
  maxBatches = null,
  dryRun = false,
  logFn = console.log
} = {}) {
  const pepper = getActiveQrPepper();
  const unmigratedQuery = {
    $or: [
      { propertyQrToken: { $exists: false } },
      { propertyQrToken: null },
      { propertyQrToken: '' }
    ]
  };

  const initialStatus = await getQrMigrationStatus();
  logFn(`[QR-Migration] Initial Status: Total: ${initialStatus.totalLeases}, Migrated: ${initialStatus.migratedLeases}, Unmigrated: ${initialStatus.unmigratedLeases} (${initialStatus.percentComplete}%) Mode: ${dryRun ? 'DRY-RUN (No writes)' : 'APPLY (Active writes)'}`);

  if (initialStatus.unmigratedLeases === 0) {
    logFn('[QR-Migration] All leases already migrated. No work required.');
    return { ...initialStatus, processedBatches: 0, updatedCount: 0, dryRun };
  }

  let processedBatches = 0;
  let totalUpdated = 0;
  let lastId = null;

  while (true) {
    if (maxBatches && processedBatches >= maxBatches) {
      logFn(`[QR-Migration] Reached maxBatches limit (${maxBatches}). Halting batch processing.`);
      break;
    }

    const currentQuery = { ...unmigratedQuery };
    if (lastId) {
      currentQuery._id = { $gt: lastId };
    }

    const batch = await Lease.find(currentQuery)
      .sort({ _id: 1 })
      .select('_id property')
      .limit(batchSize)
      .lean();

    if (!batch || batch.length === 0) {
      logFn('[QR-Migration] No more unmigrated leases found.');
      break;
    }

    lastId = batch[batch.length - 1]._id;

    const bulkOps = [];
    for (const l of batch) {
      const propId = l.property?._id || l.property;
      if (!propId) continue;

      const code = generatePropertyVerificationCode(`${l._id}-${propId}`, pepper);
      const modernToken = deriveModernPropertyQrToken(l._id, propId, pepper);
      const legacyToken = deriveLegacyPropertyQrToken(l._id, propId, LEGACY_QR_PEPPER);
      const legacyCode = generateLegacyPropertyVerificationCode(`${l._id}-${propId}`);

      bulkOps.push({
        updateOne: {
          filter: { _id: l._id },
          update: {
            $set: {
              propertyVerificationId: code,
              propertyQrToken: modernToken,
              propertyQrTokenAliases: [legacyToken],
              propertyVerificationIdAliases: [legacyCode]
            }
          }
        }
      });
    }

    if (!dryRun && bulkOps.length > 0) {
      const res = await Lease.bulkWrite(bulkOps, { ordered: false });
      totalUpdated += (res.modifiedCount || res.nModified || 0);
    } else if (dryRun) {
      totalUpdated += bulkOps.length;
    }

    processedBatches++;
    logFn(`[QR-Migration] Batch ${processedBatches}: processed ${batch.length} leases (accumulated ${totalUpdated} leases)${dryRun ? ' [DRY RUN]' : ''}`);

    if (batch.length < batchSize) {
      break;
    }
  }

  const finalStatus = await getQrMigrationStatus();
  logFn(`[QR-Migration] Final Status: Migrated: ${finalStatus.migratedLeases}, Unmigrated: ${finalStatus.unmigratedLeases} (${finalStatus.percentComplete}%)`);

  return {
    ...finalStatus,
    processedBatches,
    updatedCount: totalUpdated,
    dryRun
  };
}

// CLI entry point
if (process.argv[1] && process.argv[1].endsWith('migrateLegacyQrTokens.js')) {
  try {
    const args = parseMigrationCliArgs();
    const targetUri = resolveTargetDatabaseUri(process.env, args);
    const targetDbName = extractDatabaseNameFromUri(targetUri);
    const sanitized = sanitizeMongoUri(targetUri);

    console.log(`[QR-Migration] Target: ${sanitized} (database: "${targetDbName}")`);

    if (args.apply) {
      if (!args.dbConfirm || args.dbConfirm !== targetDbName) {
        console.error(
          `\n❌ [SAFETY ABORT] Explicit confirmation required to apply writes.\n` +
          `   Expected: --db-confirm=${targetDbName}\n` +
          `   Received: ${args.dbConfirm ? `--db-confirm=${args.dbConfirm}` : 'None'}\n`
        );
        process.exit(1);
      }
      console.log(`[QR-Migration] Safety confirmation verified for database: "${targetDbName}". Applying writes.`);
    } else {
      console.log('[QR-Migration] Running in DRY-RUN mode (read-only preflight). Pass --apply to persist.');
    }

    mongoose.connect(targetUri)
      .then(async () => {
        console.log('[QR-Migration] Connected to database. Starting execution...');
        await migrateLegacyQrTokens({
          batchSize: args.batchSize,
          maxBatches: args.maxBatches,
          dryRun: args.dryRun
        });
        await mongoose.disconnect();
        console.log('[QR-Migration] Execution finished successfully.');
      })
      .catch((err) => {
        console.error('[QR-Migration] Execution error:', err.message);
        process.exit(1);
      });
  } catch (err) {
    console.error(`\n❌ [CONFIGURATION ERROR] ${err.message}\n`);
    process.exit(1);
  }
}
