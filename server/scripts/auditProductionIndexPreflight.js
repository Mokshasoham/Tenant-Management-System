/**
 * server/scripts/auditProductionIndexPreflight.js
 *
 * Strictly READ-ONLY preflight audit script to verify data integrity
 * and uniqueness constraints before creating production MongoDB indexes.
 *
 * Verifies:
 * 1. bills: Uniqueness of `billNumber` (preserving known orphan bills).
 * 2. bills: Uniqueness of compound recurring key `{ lease, type, billingPeriodStart }`
 *    using exact model partial filter: type in ['rent', 'electricity', 'water', 'maintenance', 'parking', 'internet'].
 * 3. leases: Uniqueness of `leaseNumber`.
 * 4. exitfeedbacks:
 *    - Missing `isArchived` fields ({ isArchived: { $exists: false } }).
 *    - Explicit null `isArchived` fields ({ isArchived: { $type: 'null' } }).
 *    - Invalid non-boolean `isArchived` values ({ isArchived: { $exists: true, $ne: null, $not: { $type: 'bool' } } }).
 *    - Missing or null lease references ({ $or: [{ lease: { $exists: false } }, { lease: null }] }).
 *    - Invalid or orphan lease references (foreign lease ID not present in `leases` collection).
 *    - Multiple active feedback documents for the same valid lease ({ isArchived: false })
 *      ordered deterministically by createdAt DESC, updatedAt DESC, _id DESC.
 *
 * Safety Invariants:
 * - Strictly READ-ONLY: performs zero writes, zero deletions, zero modifications.
 * - Handles ambiguous environment configurations via --uri-env.
 * - Masks credentials in logs.
 *
 * Usage:
 *   node server/scripts/auditProductionIndexPreflight.js [--uri-env=TEST_MONGODB_URI|MONGODB_URI]
 */

import mongoose from 'mongoose';

export function sanitizeMongoUri(uri) {
  if (!uri) return '';
  return uri.replace(/(mongodb(?:\+srv)?:\/\/)[^/\s'"]*@/gi, '$1***:***@');
}

export function extractDatabaseName(uri) {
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

export function parsePreflightCliArgs(argv = process.argv.slice(2)) {
  let uriEnv = null;
  for (const arg of argv) {
    if (arg.startsWith('--uri-env=')) {
      uriEnv = arg.split('=')[1]?.trim();
    }
  }
  return { uriEnv };
}

export function resolvePreflightUri(env = process.env, options = {}) {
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
 * Runs read-only uniqueness and data integrity audit.
 */
export async function runIndexPreflightAudit(db) {
  const results = {
    billsUniqueBillNumber: { pass: true, duplicates: [] },
    billsRecurringComposite: { pass: true, duplicates: [] },
    leasesUniqueLeaseNumber: { pass: true, duplicates: [] },
    exitFeedbackMissingArchived: { pass: true, count: 0, sample: [] },
    exitFeedbackNullArchived: { pass: true, count: 0, sample: [] },
    exitFeedbackInvalidArchived: { pass: true, count: 0, sample: [] },
    exitFeedbackMissingOrNullLease: { pass: true, count: 0, sample: [] },
    exitFeedbackOrphanLease: { pass: true, count: 0, sample: [] },
    exitFeedbackActiveDuplicates: { pass: true, duplicates: [] },
    // Backward compatibility aliases
    exitFeedbackLegacyUnnormalized: { pass: true, count: 0, sample: [] },
    exitFeedbackOrphans: { pass: true, count: 0, sample: [] }
  };

  // 1. bills.billNumber duplicates
  const billNumberDups = await db.collection('bills').aggregate([
    { $match: { billNumber: { $exists: true, $ne: null } } },
    { $group: { _id: '$billNumber', count: { $sum: 1 }, docs: { $push: '$_id' } } },
    { $match: { count: { $gt: 1 } } }
  ]).toArray();

  if (billNumberDups.length > 0) {
    results.billsUniqueBillNumber.pass = false;
    results.billsUniqueBillNumber.duplicates = billNumberDups;
  }

  // 2. bills recurring composite key: { lease, type, billingPeriodStart }
  // Uses exact partialFilterExpression from Bill model:
  // type in ['rent', 'electricity', 'water', 'maintenance', 'parking', 'internet']
  const recurringTypes = ['rent', 'electricity', 'water', 'maintenance', 'parking', 'internet'];
  const recurringDups = await db.collection('bills').aggregate([
    {
      $match: {
        type: { $in: recurringTypes },
        lease: { $exists: true, $ne: null },
        billingPeriodStart: { $exists: true, $ne: null }
      }
    },
    {
      $group: {
        _id: { lease: '$lease', type: '$type', billingPeriodStart: '$billingPeriodStart' },
        count: { $sum: 1 },
        docs: { $push: '$_id' }
      }
    },
    { $match: { count: { $gt: 1 } } }
  ]).toArray();

  if (recurringDups.length > 0) {
    results.billsRecurringComposite.pass = false;
    results.billsRecurringComposite.duplicates = recurringDups;
  }

  // 3. leases.leaseNumber duplicates
  const leaseNumberDups = await db.collection('leases').aggregate([
    { $match: { leaseNumber: { $exists: true, $ne: null } } },
    { $group: { _id: '$leaseNumber', count: { $sum: 1 }, docs: { $push: '$_id' } } },
    { $match: { count: { $gt: 1 } } }
  ]).toArray();

  if (leaseNumberDups.length > 0) {
    results.leasesUniqueLeaseNumber.pass = false;
    results.leasesUniqueLeaseNumber.duplicates = leaseNumberDups;
  }

  // 4. ExitFeedback checks
  // 4.1 Missing isArchived field
  const missingArchived = await db.collection('exitfeedbacks').find({
    isArchived: { $exists: false }
  }).project({ _id: 1, lease: 1, createdAt: 1 }).toArray();

  if (missingArchived.length > 0) {
    results.exitFeedbackMissingArchived.pass = false;
    results.exitFeedbackMissingArchived.count = missingArchived.length;
    results.exitFeedbackMissingArchived.sample = missingArchived.slice(0, 5);
  }

  // 4.2 Explicit null isArchived field
  const nullArchived = await db.collection('exitfeedbacks').find({
    isArchived: { $type: 'null' }
  }).project({ _id: 1, lease: 1, createdAt: 1 }).toArray();

  if (nullArchived.length > 0) {
    results.exitFeedbackNullArchived.pass = false;
    results.exitFeedbackNullArchived.count = nullArchived.length;
    results.exitFeedbackNullArchived.sample = nullArchived.slice(0, 5);
  }

  // 4.3 Invalid non-boolean isArchived value
  const invalidArchived = await db.collection('exitfeedbacks').find({
    isArchived: { $exists: true, $ne: null, $not: { $type: 'bool' } }
  }).project({ _id: 1, lease: 1, isArchived: 1, createdAt: 1 }).toArray();

  if (invalidArchived.length > 0) {
    results.exitFeedbackInvalidArchived.pass = false;
    results.exitFeedbackInvalidArchived.count = invalidArchived.length;
    results.exitFeedbackInvalidArchived.sample = invalidArchived.slice(0, 5);
  }

  // Aggregate total legacy unnormalized for backward compatibility
  const totalUnnormalized = missingArchived.length + nullArchived.length + invalidArchived.length;
  if (totalUnnormalized > 0) {
    results.exitFeedbackLegacyUnnormalized.pass = false;
    results.exitFeedbackLegacyUnnormalized.count = totalUnnormalized;
    results.exitFeedbackLegacyUnnormalized.sample = [
      ...missingArchived.slice(0, 2),
      ...nullArchived.slice(0, 2),
      ...invalidArchived.slice(0, 2)
    ].slice(0, 5);
  }

  // 4.4 Missing or null lease reference
  const missingOrNullLease = await db.collection('exitfeedbacks').find({
    $or: [{ lease: { $exists: false } }, { lease: null }]
  }).project({ _id: 1, createdAt: 1, tenant: 1 }).toArray();

  if (missingOrNullLease.length > 0) {
    results.exitFeedbackMissingOrNullLease.pass = false;
    results.exitFeedbackMissingOrNullLease.count = missingOrNullLease.length;
    results.exitFeedbackMissingOrNullLease.sample = missingOrNullLease.slice(0, 5);
  }

  // 4.5 Invalid or orphan lease reference (foreign lease ID not present in leases collection)
  const orphanLeaseRefs = await db.collection('exitfeedbacks').aggregate([
    { $match: { lease: { $exists: true, $ne: null } } },
    {
      $lookup: {
        from: 'leases',
        localField: 'lease',
        foreignField: '_id',
        as: 'matchedLease'
      }
    },
    { $match: { matchedLease: { $size: 0 } } },
    { $project: { _id: 1, lease: 1, createdAt: 1, tenant: 1 } }
  ]).toArray();

  if (orphanLeaseRefs.length > 0) {
    results.exitFeedbackOrphanLease.pass = false;
    results.exitFeedbackOrphanLease.count = orphanLeaseRefs.length;
    results.exitFeedbackOrphanLease.sample = orphanLeaseRefs.slice(0, 5);
  }

  // Aggregate total orphan feedbacks for backward compatibility
  const totalOrphans = missingOrNullLease.length + orphanLeaseRefs.length;
  if (totalOrphans > 0) {
    results.exitFeedbackOrphans.pass = false;
    results.exitFeedbackOrphans.count = totalOrphans;
    results.exitFeedbackOrphans.sample = [
      ...missingOrNullLease.slice(0, 3),
      ...orphanLeaseRefs.slice(0, 3)
    ].slice(0, 5);
  }

  // 4.6 Duplicate active feedback per lease ({ isArchived: false }) with deterministic sorting
  const activeFeedbackDups = await db.collection('exitfeedbacks').aggregate([
    {
      $match: {
        lease: { $exists: true, $ne: null },
        isArchived: false
      }
    },
    // Deterministic sort: latest createdAt, then latest updatedAt, then latest _id
    {
      $sort: {
        createdAt: -1,
        updatedAt: -1,
        _id: -1
      }
    },
    {
      $group: {
        _id: '$lease',
        count: { $sum: 1 },
        records: {
          $push: {
            id: '$_id',
            createdAt: '$createdAt',
            updatedAt: '$updatedAt',
            isArchived: '$isArchived'
          }
        }
      }
    },
    { $match: { count: { $gt: 1 } } }
  ]).toArray();

  if (activeFeedbackDups.length > 0) {
    results.exitFeedbackActiveDuplicates.pass = false;
    results.exitFeedbackActiveDuplicates.duplicates = activeFeedbackDups;
  }

  return results;
}

// CLI entry point
if (process.argv[1] && process.argv[1].endsWith('auditProductionIndexPreflight.js')) {
  try {
    const args = parsePreflightCliArgs();
    const uri = resolvePreflightUri(process.env, args);
    const sanitized = sanitizeMongoUri(uri);
    const dbName = extractDatabaseName(uri);
    console.log(`[Preflight Audit] Connecting to: ${sanitized} (database: "${dbName}")...`);

    mongoose.connect(uri)
      .then(async () => {
        console.log('[Preflight Audit] Connected. Executing read-only uniqueness analysis...');
        const audit = await runIndexPreflightAudit(mongoose.connection.db);

        console.log('\n========================================================');
        console.log('       MONGODB INDEX PREFLIGHT AUDIT REPORT');
        console.log('========================================================');

        console.log(`1. bills.billNumber uniqueness: ${audit.billsUniqueBillNumber.pass ? '✓ PASS' : '✗ FAIL (Duplicates found: ' + audit.billsUniqueBillNumber.duplicates.length + ')'}`);
        console.log(`2. bills recurring composite key: ${audit.billsRecurringComposite.pass ? '✓ PASS' : '✗ FAIL (Duplicates found: ' + audit.billsRecurringComposite.duplicates.length + ')'}`);
        console.log(`3. leases.leaseNumber uniqueness: ${audit.leasesUniqueLeaseNumber.pass ? '✓ PASS' : '✗ FAIL (Duplicates found: ' + audit.leasesUniqueLeaseNumber.duplicates.length + ')'}`);
        console.log(`4. exitfeedbacks missing isArchived: ${audit.exitFeedbackMissingArchived.pass ? '✓ PASS (0 missing)' : '✗ ATTENTION (Missing count: ' + audit.exitFeedbackMissingArchived.count + ')'}`);
        console.log(`5. exitfeedbacks null isArchived: ${audit.exitFeedbackNullArchived.pass ? '✓ PASS (0 null)' : '✗ ATTENTION (Null count: ' + audit.exitFeedbackNullArchived.count + ')'}`);
        console.log(`6. exitfeedbacks invalid isArchived: ${audit.exitFeedbackInvalidArchived.pass ? '✓ PASS (0 invalid)' : '✗ ATTENTION (Invalid count: ' + audit.exitFeedbackInvalidArchived.count + ')'}`);
        console.log(`7. exitfeedbacks missing/null lease: ${audit.exitFeedbackMissingOrNullLease.pass ? '✓ PASS (0 missing/null)' : '✗ FAIL (Count: ' + audit.exitFeedbackMissingOrNullLease.count + ')'}`);
        console.log(`8. exitfeedbacks orphan lease refs: ${audit.exitFeedbackOrphanLease.pass ? '✓ PASS (0 orphan refs)' : '✗ FAIL (Orphan refs: ' + audit.exitFeedbackOrphanLease.count + ')'}`);
        console.log(`9. exitfeedbacks active duplicates: ${audit.exitFeedbackActiveDuplicates.pass ? '✓ PASS (0 duplicates)' : '✗ FAIL (Duplicate leases: ' + audit.exitFeedbackActiveDuplicates.duplicates.length + ')'}`);
        console.log('========================================================\n');

        const allClear = audit.billsUniqueBillNumber.pass &&
                         audit.billsRecurringComposite.pass &&
                         audit.leasesUniqueLeaseNumber.pass &&
                         audit.exitFeedbackMissingOrNullLease.pass &&
                         audit.exitFeedbackOrphanLease.pass &&
                         audit.exitFeedbackActiveDuplicates.pass;

        await mongoose.disconnect();
        if (!allClear) {
          console.error('❌ Preflight audit identified uniqueness conflicts. Index creation must NOT proceed until resolved.');
          process.exit(1);
        } else {
          console.log('✓ All uniqueness constraints satisfied. Database is safe for index creation.');
          process.exit(0);
        }
      })
      .catch((err) => {
        console.error('❌ Audit execution failed:', err.message);
        process.exit(1);
      });
  } catch (err) {
    console.error(`\n❌ [CONFIGURATION ERROR] ${err.message}\n`);
    process.exit(1);
  }
}
