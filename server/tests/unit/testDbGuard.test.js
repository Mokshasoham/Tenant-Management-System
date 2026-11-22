/**
 * server/tests/unit/testDbGuard.test.js
 *
 * Unit tests verifying Test Database Isolation & Contamination Prevention Guard
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  sanitizeMongoUri,
  extractAndValidateDatabaseName,
  isTestWriteOptedIn,
  getTestDatabaseConfig
} from '../helpers/testDbGuard.js';

describe('TMS Phase 4D.2B.4 — Test Database Guard Contracts', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.TEST_MONGODB_URI;
    delete process.env.ALLOW_TEST_WRITES;
    delete process.env.TEST_ALLOW_WRITES;
    delete process.env.TMS_UNIT_ONLY;
    // Set a decoy MONGODB_URI to guarantee fallback NEVER occurs
    process.env.MONGODB_URI = 'mongodb+srv://admin:supersecret@cluster0.prod.mongodb.net/tenant-management-system';
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  describe('1. URI Sanitization & Credential Masking', () => {
    it('1.1 masks credentials in standard mongodb:// URIs', () => {
      const sanitized = sanitizeMongoUri('mongodb://testuser:supersecretpass@localhost:27017/tms_test');
      expect(sanitized).toBe('mongodb://***:***@localhost:27017/tms_test');
      expect(sanitized).not.toContain('testuser');
      expect(sanitized).not.toContain('supersecretpass');
    });

    it('1.2 masks credentials in mongodb+srv:// URIs', () => {
      const sanitized = sanitizeMongoUri('mongodb+srv://clusteradmin:p%40ssw0rd@atlas.cluster.mongodb.net/tms_test?retryWrites=true');
      expect(sanitized).toBe('mongodb+srv://***:***@atlas.cluster.mongodb.net/tms_test?retryWrites=true');
      expect(sanitized).not.toContain('clusteradmin');
      expect(sanitized).not.toContain('p%40ssw0rd');
    });

    it('1.3 leaves URIs without credentials intact', () => {
      const sanitized = sanitizeMongoUri('mongodb://127.0.0.1:27017/tms_test');
      expect(sanitized).toBe('mongodb://127.0.0.1:27017/tms_test');
    });

    it('1.4 returns placeholder on empty or invalid input', () => {
      expect(sanitizeMongoUri(null)).toBe('[EMPTY_OR_INVALID_URI]');
      expect(sanitizeMongoUri('')).toBe('[EMPTY_OR_INVALID_URI]');
    });
  });

  describe('2. Dedicated Database Name Verification (_test suffix)', () => {
    it('2.1 approves databases ending with _test (case-insensitive)', () => {
      expect(extractAndValidateDatabaseName('mongodb://localhost:27017/tms_test').valid).toBe(true);
      expect(extractAndValidateDatabaseName('mongodb://localhost:27017/tms_TEST').valid).toBe(true);
      expect(extractAndValidateDatabaseName('mongodb://localhost:27017/my_app_unit_test').valid).toBe(true);
      expect(extractAndValidateDatabaseName('mongodb://localhost:27017/tms_test?replicaSet=rs0').valid).toBe(true);
    });

    it('2.2 rejects databases not ending in _test', () => {
      const sharedDb = extractAndValidateDatabaseName('mongodb://localhost:27017/tenant-management-system');
      expect(sharedDb.valid).toBe(false);
      expect(sharedDb.reason).toContain("does not end in '_test'");

      const prodDb = extractAndValidateDatabaseName('mongodb://localhost:27017/tms_production');
      expect(prodDb.valid).toBe(false);

      const testInMiddle = extractAndValidateDatabaseName('mongodb://localhost:27017/test_tms');
      expect(testInMiddle.valid).toBe(false);
    });

    it('2.3 rejects URIs missing a database name', () => {
      const missingDb = extractAndValidateDatabaseName('mongodb://localhost:27017/');
      expect(missingDb.valid).toBe(false);
      expect(missingDb.reason).toContain('missing');
    });
  });

  describe('3. Production Fallback Prevention & Opt-In Enforcement', () => {
    it('3.1 refuses to connect and does NOT fallback to MONGODB_URI when TEST_MONGODB_URI is unset', () => {
      expect(process.env.MONGODB_URI).toBeDefined();
      expect(process.env.TEST_MONGODB_URI).toBeUndefined();

      const config = getTestDatabaseConfig();
      expect(config.canConnect).toBe(false);
      expect(config.uri).toBeNull();
      expect(config.reason).toContain('TEST_MONGODB_URI is not set');
    });

    it('3.2 fails closed when TEST_MONGODB_URI points to a non-test database', () => {
      process.env.TEST_MONGODB_URI = 'mongodb://localhost:27017/tenant-management-system';
      process.env.ALLOW_TEST_WRITES = 'true';

      const config = getTestDatabaseConfig();
      expect(config.canConnect).toBe(false);
      expect(config.reason).toContain("does not end in '_test'");
    });

    it('3.3 fails closed when explicit write opt-in is missing', () => {
      process.env.TEST_MONGODB_URI = 'mongodb://localhost:27017/tms_test';
      delete process.env.ALLOW_TEST_WRITES;

      const config = getTestDatabaseConfig();
      expect(config.canConnect).toBe(false);
      expect(config.optedIn).toBe(false);
      expect(config.reason).toContain('Explicit test write opt-in missing');
    });

    it('3.4 approves connection only when TEST_MONGODB_URI ends in _test AND ALLOW_TEST_WRITES=true', () => {
      process.env.TEST_MONGODB_URI = 'mongodb://localhost:27017/tms_test';
      process.env.ALLOW_TEST_WRITES = 'true';

      const config = getTestDatabaseConfig();
      expect(config.canConnect).toBe(true);
      expect(config.dbName).toBe('tms_test');
      expect(config.optedIn).toBe(true);
      expect(config.sanitizedUri).toBe('mongodb://localhost:27017/tms_test');
    });

    it('3.5 enforces unit test isolation when TMS_UNIT_ONLY=true even if TEST_MONGODB_URI and ALLOW_TEST_WRITES are set', () => {
      process.env.TEST_MONGODB_URI = 'mongodb://localhost:27017/tms_test';
      process.env.ALLOW_TEST_WRITES = 'true';
      process.env.TMS_UNIT_ONLY = 'true';

      const config = getTestDatabaseConfig();
      expect(config.canConnect).toBe(false);
      expect(config.uri).toBeNull();
      expect(config.reason).toContain('TMS_UNIT_ONLY=true');
    });
  });
});
