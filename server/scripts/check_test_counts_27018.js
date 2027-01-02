import mongoose from 'mongoose';

async function checkCounts() {
  const uri = 'mongodb://127.0.0.1:27018/tms_test?replicaSet=rsTest&directConnection=true';
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 3000 });

  const collections = [
    'bills',
    'payments',
    'counters',
    'leases',
    'tenants',
    'properties',
    'users',
    'notifications',
    'distributedlocks'
  ];

  console.log('=== COLLECTION COUNTS ON tms_test (port 27018) ===');
  for (const collName of collections) {
    try {
      const count = await mongoose.connection.db.collection(collName).countDocuments({});
      console.log(`  ${collName.padEnd(18)}: ${count}`);
    } catch (e) {
      console.log(`  ${collName.padEnd(18)}: 0 (collection does not exist)`);
    }
  }

  await mongoose.disconnect();
}

checkCounts().catch(err => {
  console.error('Check error:', err);
  process.exit(1);
});
