import { getTestDatabaseConfig, safeConnectTestDb, safeDisconnectTestDb } from '../tests/helpers/testDbGuard.js';

async function testGuard() {
  process.env.TEST_MONGODB_URI = 'mongodb://127.0.0.1:27018/tms_test?replicaSet=rsTest&directConnection=true';
  process.env.ALLOW_TEST_WRITES = 'true';

  const cfg = getTestDatabaseConfig();
  console.log('Config check:');
  console.log('  canConnect:', cfg.canConnect);
  console.log('  dbName:', cfg.dbName);
  console.log('  sanitizedUri:', cfg.sanitizedUri);

  const conn = await safeConnectTestDb();
  console.log('Connection check:');
  console.log('  connected:', conn.connected);
  console.log('  isReplicaSet:', conn.isReplicaSet);
  console.log('  dbName:', conn.dbName);

  await safeDisconnectTestDb();
}

testGuard().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
