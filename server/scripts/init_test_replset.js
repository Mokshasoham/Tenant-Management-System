import mongoose from 'mongoose';

async function initReplSet() {
  const uri = 'mongodb://127.0.0.1:27018/admin?directConnection=true';
  console.log('Connecting to', uri);
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });

  const adminDb = mongoose.connection.db.admin();

  try {
    const status = await adminDb.command({ replSetGetStatus: 1 });
    console.log('Replica set already initialized:', status.set);
  } catch (err) {
    console.log('Initiating replica set rsTest...');
    const initRes = await adminDb.command({
      replSetInitiate: {
        _id: 'rsTest',
        members: [{ _id: 0, host: '127.0.0.1:27018' }]
      }
    });
    console.log('Initiate result:', initRes);
  }

  // Wait for primary election
  console.log('Waiting for primary election...');
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 1000));
    const hello = await adminDb.command({ hello: 1 });
    if (hello.isWritablePrimary) {
      console.log('Successfully elected primary! Topology confirmed:');
      console.log('  setName:', hello.setName);
      console.log('  isWritablePrimary:', hello.isWritablePrimary);
      console.log('  hosts:', hello.hosts);
      break;
    }
    console.log(`Waiting... step ${i+1}`);
  }

  await mongoose.disconnect();
}

initReplSet().catch(err => {
  console.error('ReplSet init error:', err);
  process.exit(1);
});
