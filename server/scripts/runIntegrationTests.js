/**
 * server/scripts/runIntegrationTests.js
 *
 * Cross-platform bootstrap runner for TMS Integration Tests.
 *
 * Enforces:
 * 1. Explicit TEST_MONGODB_URI targeting a database name ending in '_test'.
 * 2. Explicit write opt-in (ALLOW_TEST_WRITES=true).
 * 3. Stripping of any ambient MONGODB_URI to prevent production/staging fallback.
 */

import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { extractAndValidateDatabaseName, sanitizeMongoUri } from '../tests/helpers/testDbGuard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(__dirname, '..');

const rawUri = process.env.TEST_MONGODB_URI;

if (!rawUri || rawUri.trim().length === 0) {
  console.error('\n❌ [FAIL-CLOSED] Integration test runner rejected execution:');
  console.error('   TEST_MONGODB_URI is not set. Integration tests require an explicit dedicated test database.');
  console.error('   Example: TEST_MONGODB_URI=mongodb://127.0.0.1:27017/tms_test\n');
  process.exit(1);
}

const sanitized = sanitizeMongoUri(rawUri);
const validation = extractAndValidateDatabaseName(rawUri);

if (!validation.valid) {
  console.error('\n❌ [FAIL-CLOSED] Integration test runner rejected connection:');
  console.error(`   Target URI: ${sanitized}`);
  console.error(`   Reason: ${validation.reason}\n`);
  process.exit(1);
}

const allowWrites = process.env.ALLOW_TEST_WRITES || process.env.TEST_ALLOW_WRITES;
if (allowWrites !== 'true' && allowWrites !== '1') {
  console.error('\n❌ [FAIL-CLOSED] Integration test runner rejected execution:');
  console.error('   ALLOW_TEST_WRITES=true is required for integration tests performing database operations.');
  console.error('   Target test database: ' + validation.dbName);
  console.error('   Example: ALLOW_TEST_WRITES=true\n');
  process.exit(1);
}

// Clone environment and strictly strip any ambient production database URI
const env = { ...process.env };
delete env.MONGODB_URI;
delete env.TMS_UNIT_ONLY;
env.NODE_ENV = 'test';

const integrationTestSuites = [
  'tests/unit/distributedLock.test.js',
  'tests/unit/cronDistributedCoordination.test.js',
  'tests/unit/billingIdempotency.test.js',
  'tests/integration/criticalAuthorizationIntegration.test.js',
  'tests/integration/highSeverityAuthorizationIntegration.test.js',
  'tests/integration/phase4e4AuthorizationIntegration.test.js',
  'tests/integration/phase4e5AuthorizationIntegration.test.js',
  'tests/integration/phase4e6AuthorizationIntegration.test.js'
];

const passthroughArgs = process.argv.slice(2);

const jestArgs = [
  '--experimental-vm-modules',
  path.join('node_modules', 'jest', 'bin', 'jest.js'),
  '--coverage=false',
  '--runInBand',
  ...integrationTestSuites,
  ...passthroughArgs,
  '--forceExit'
];

console.log(`\n🚀 Launching TMS Integration Suite on test database: ${validation.dbName}`);
console.log(`   Connection: ${sanitized}\n`);

const child = spawn(process.execPath, jestArgs, {
  cwd: serverDir,
  env,
  stdio: 'inherit'
});

child.on('exit', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
