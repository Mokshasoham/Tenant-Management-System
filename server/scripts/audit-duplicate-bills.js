import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const mongoUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/tenant-management-system';

/**
 * Sanitizes MongoDB connection URI for console output.
 */
function sanitizeUri(uri) {
  return uri.replace(/(mongodb(?:\+srv)?:\/\/)[^/\s'"]*@/gi, '$1***:***@');
}

/**
 * Audit Existing Bill Documents for Duplicate Records Across Leases and Billing Periods.
 * 
 * STRICTLY READ-ONLY: Never updates, deletes, or mutates any records.
 */
async function auditDuplicateBills() {
  console.log('='.repeat(70));
  console.log('TMS READ-ONLY HISTORICAL DUPLICATE BILL AUDIT (Phase 4D.2B)');
  console.log('='.repeat(70));
  console.log(`Connecting to: ${sanitizeUri(mongoUri)}`);

  try {
    await mongoose.connect(mongoUri);
    console.log('Connected to MongoDB successfully.\n');

    const db = mongoose.connection.db;
    const billsCollection = db.collection('bills');

    const totalBills = await billsCollection.countDocuments();
    const totalRentBills = await billsCollection.countDocuments({ type: 'rent' });
    console.log(`Total Bills in collection: ${totalBills}`);
    console.log(`Total Rent Bills: ${totalRentBills}\n`);

    // 1. Inspect existing indexes on bills collection
    console.log('--- INDEX STATUS INSPECTION ---');
    const indexes = await billsCollection.indexes();
    const compoundUniqueIndex = indexes.find(idx => 
      idx.key && idx.key.lease === 1 && idx.key.type === 1 && idx.key.billingPeriodStart === 1
    );

    if (compoundUniqueIndex) {
      console.log(`[FOUND] Compound index: "${compoundUniqueIndex.name}"`);
      console.log(`  - Unique: ${Boolean(compoundUniqueIndex.unique)}`);
      console.log(`  - Partial Filter: ${JSON.stringify(compoundUniqueIndex.partialFilterExpression || {})}`);
    } else {
      console.log('[NOT FOUND] Compound unique index { lease: 1, type: 1, billingPeriodStart: 1 } is NOT yet provisioned on this collection.');
    }
    console.log('-------------------------------\n');

    // 2. Aggregate duplicate recurring bills by (lease, type, billingPeriodStart)
    console.log('--- SCANNING FOR DUPLICATE RECURRING BILLS ---');
    const recurringTypes = ['rent', 'electricity', 'water', 'maintenance', 'parking', 'internet'];

    const duplicateClusters = await billsCollection.aggregate([
      {
        $match: {
          lease: { $exists: true, $ne: null },
          billingPeriodStart: { $exists: true, $ne: null },
          type: { $in: recurringTypes }
        }
      },
      {
        $group: {
          _id: {
            lease: '$lease',
            type: '$type',
            billingPeriodStart: '$billingPeriodStart'
          },
          count: { $sum: 1 },
          bills: {
            $push: {
              id: '$_id',
              billNumber: '$billNumber',
              status: '$status',
              amountDue: '$amountDue',
              payment: '$payment',
              createdAt: '$createdAt'
            }
          }
        }
      },
      {
        $match: {
          count: { $gt: 1 }
        }
      },
      {
        $sort: { count: -1, '_id.billingPeriodStart': -1 }
      }
    ]).toArray();

    if (duplicateClusters.length === 0) {
      console.log('✓ Zero duplicate bill clusters detected across all recurring types.');
      console.log('✓ Collection integrity confirmed for unique compound index provisioning.\n');
    } else {
      console.warn(`⚠️ WARNING: Detected ${duplicateClusters.length} duplicate bill cluster(s)!`);
      let totalDuplicateDocs = 0;

      duplicateClusters.forEach((cluster, idx) => {
        const excessCount = cluster.count - 1;
        totalDuplicateDocs += excessCount;
        console.log(`\nCluster #${idx + 1}:`);
        console.log(`  Lease ID:             ${cluster._id.lease}`);
        console.log(`  Type:                 ${cluster._id.type}`);
        console.log(`  Billing Period Start: ${cluster._id.billingPeriodStart.toISOString()}`);
        console.log(`  Total Copies:         ${cluster.count} (${excessCount} duplicate document(s))`);
        console.log('  Documents:');
        cluster.bills.forEach((b, bIdx) => {
          console.log(`    [${bIdx + 1}] ID: ${b.id} | Bill#: ${b.billNumber} | Status: ${b.status} | Amount: ₹${b.amountDue} | Payment: ${b.payment || 'None'} | Created: ${b.createdAt?.toISOString?.() || b.createdAt}`);
        });
      });

      console.log('\n' + '='.repeat(70));
      console.log('OPERATIONAL REMEDIATION GUIDANCE:');
      console.log(`Total duplicate documents requiring resolution: ${totalDuplicateDocs}`);
      console.log('To safely provision unique index in production:');
      console.log('1. For each cluster above, identify the authoritative bill (prefer paid or sent over draft/cancelled).');
      console.log('2. Archive, void, or remove redundant duplicate documents.');
      console.log('3. Ensure unlinked shadow payments are cleaned up or reconciled.');
      console.log('4. Once duplicates are resolved, provision unique index via:');
      console.log('   db.bills.createIndex(');
      console.log('     { lease: 1, type: 1, billingPeriodStart: 1 },');
      console.log('     { unique: true, partialFilterExpression: { type: { $in: ["rent", "electricity", "water", "maintenance", "parking", "internet"] } } }');
      console.log('   );');
      console.log('='.repeat(70));
    }

    // 3. Scan for duplicate billNumber values across entire collection
    console.log('\n--- SCANNING FOR DUPLICATE BILL NUMBERS ---');
    const duplicateBillNumbers = await billsCollection.aggregate([
      {
        $match: {
          billNumber: { $exists: true, $ne: null }
        }
      },
      {
        $group: {
          _id: '$billNumber',
          count: { $sum: 1 },
          ids: { $push: '$_id' }
        }
      },
      {
        $match: {
          count: { $gt: 1 }
        }
      }
    ]).toArray();

    if (duplicateBillNumbers.length === 0) {
      console.log('✓ Zero duplicate billNumber values detected across all bills.');
    } else {
      console.warn(`⚠️ WARNING: Detected ${duplicateBillNumbers.length} duplicate billNumber collisions:`);
      duplicateBillNumbers.forEach((d) => {
        console.warn(`  Bill Number "${d._id}": ${d.count} occurrences (IDs: ${d.ids.join(', ')})`);
      });
    }

  } catch (err) {
    console.error('Audit execution error:', err);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    console.log('\nDisconnected from MongoDB. Audit complete.');
  }
}

auditDuplicateBills();
