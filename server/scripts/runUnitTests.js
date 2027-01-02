/**
 * server/scripts/runUnitTests.js
 *
 * Cross-platform bootstrap runner for TMS Unit Tests.
 *
 * Guarantees that unit tests run completely database-independent,
 * even when TEST_MONGODB_URI or ALLOW_TEST_WRITES are set in the parent shell.
 */

import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(__dirname, '..');

// Clone environment and strictly strip any test database URIs or write permissions
const env = { ...process.env };
delete env.TEST_MONGODB_URI;
delete env.ALLOW_TEST_WRITES;
delete env.TEST_ALLOW_WRITES;
// Set isolated dummy/test-only defaults so clean checkouts and CI never require .env or allow ambient URIs
env.MONGODB_URI = 'mongodb://127.0.0.1:27017/tms_unit_dummy_no_connect';
env.JWT_SECRET = 'unit_test_only_jwt_secret_key_never_use_in_production_12345';
env.EMAIL_ENABLED = 'false';
env.NODE_ENV = 'test';
env.TMS_UNIT_ONLY = 'true';

const unitTestSuites = [
  'tests/unit/routePrecedence.test.js',
  'tests/unit/bookingAuthorization.test.js',
  'tests/unit/startupSafety.test.js',
  'tests/unit/fileUrlSecurity.test.js',
  'tests/unit/fileStorageSafety.test.js',
  'tests/unit/authSecurity.test.js',
  'tests/unit/networkSecurity.test.js',
  'tests/unit/stagingSafety.test.js',
  'tests/unit/subscriptionPaymentSecurity.test.js',
  'tests/unit/propertyMediaMemorySafety.test.js',
  'tests/unit/propertyPublishingIntegrity.test.js',
  'tests/unit/bundleSplittingContracts.test.js',
  'tests/unit/databaseLogging.test.js',
  'tests/unit/healthReadiness.test.js',
  'tests/unit/gracefulShutdown.test.js',
  'tests/unit/paginationSecurity.test.js',
  'tests/unit/recommendationMemorySafety.test.js',
  'tests/unit/chatCursorPagination.test.js',
  'tests/unit/analyticsAggregation.test.js',
  'tests/unit/compoundIndexContracts.test.js',
  'tests/unit/testDbGuard.test.js',
  'tests/unit/distributedLock.test.js',
  'tests/unit/cronDistributedCoordination.test.js',
  'tests/unit/billingIdempotency.test.js',
  'tests/unit/networkEgressGuard.test.js',
  'tests/unit/criticalAuthorizationRemediation.test.js',
  'tests/unit/highSeverityAuthorizationRemediation.test.js',
  'tests/unit/phase4e4AuthorizationRemediation.test.js',
  'tests/unit/phase4e5MediumSeverityAuthorization.test.js',
  'tests/unit/phase4e6LowSeverityAuthorization.test.js',
  'tests/unit/phase4f2ProductionSafetyRemediation.test.js',
  'tests/unit/mockPaymentIntegration.test.js',
  'tests/unit/futureLeasePdfGeneration.test.js',
  'tests/unit/generateLeasePdfAuthorization.test.js',
  'tests/unit/leaseReadAuthorization.test.js',
  'tests/unit/stagingMongoFileStorage.test.js',
  'tests/unit/passwordResetAndRateLimit.test.js',
  'tests/unit/hybridStorage.test.js'
];

const passthroughArgs = process.argv.slice(2);

const jestArgs = [
  '--experimental-vm-modules',
  path.join('node_modules', 'jest', 'bin', 'jest.js'),
  '--coverage=false',
  ...unitTestSuites,
  ...passthroughArgs,
  '--forceExit'
];

const child = spawn(process.execPath, jestArgs, {
  cwd: serverDir,
  env,
  stdio: 'inherit'
});

child.on('exit', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
