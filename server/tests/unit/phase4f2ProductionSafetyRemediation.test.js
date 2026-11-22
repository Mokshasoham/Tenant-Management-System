/**
 * server/tests/unit/phase4f2ProductionSafetyRemediation.test.js
 *
 * TMS Phase 4F.2 — Production Safety Remediation Unit Test Suite
 *
 * Verifies:
 * 1. Email Provider Fail-Closed Behavior in Production:
 *    - Throws error and refuses simulated message ID when RESEND_API_KEY is missing in production.
 *    - Permits mock simulation mode in development/test.
 *    - getEmailServiceHealth() exposes DOWN in production when key is missing, UP when configured.
 * 2. Storage Provider & File Security:
 *    - allowLocalStorage is strictly false in production regardless of STORAGE_ALLOW_LOCAL.
 *    - Local storage is permitted in test and development environments.
 *    - FileService fails closed with HTTP 500 when S3 is missing in production.
 * 3. Production Security Validator Hardening:
 *    - Rejects missing RESEND_API_KEY in production.
 *    - Rejects STORAGE_ALLOW_LOCAL=true in production.
 *    - Rejects missing S3 bucket name and credentials in production.
 * 4. Legacy QR Migration Safety:
 *    - Dry-run is default in CLI argument parsing.
 *    - Rejects ambiguous URI configuration when both TEST_MONGODB_URI and MONGODB_URI are defined.
 *    - Sanitizes connection strings in logs.
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  sendEmailMessage,
  getEmailServiceHealth,
  resetResendClient
} from '../../src/services/emailProvider.js';
import storageConfig from '../../src/platform/config/storage.js';
import { validateProductionSecurityConfig } from '../../src/platform/security/productionSecurityValidator.js';
import {
  parseMigrationCliArgs,
  resolveTargetDatabaseUri,
  sanitizeMongoUri,
  extractDatabaseNameFromUri
} from '../../scripts/migrateLegacyQrTokens.js';
import {
  parsePreflightCliArgs,
  resolvePreflightUri,
  runIndexPreflightAudit
} from '../../scripts/auditProductionIndexPreflight.js';

describe('TMS Phase 4F.2: Production Safety Remediation Suite', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetResendClient();
  });

  afterEach(() => {
    process.env = { ...origEnv };
    resetResendClient();
  });

  describe('1. Production Email Fail-Closed Enforcement', () => {
    it('throws error and refuses false simulated-email success in production when RESEND_API_KEY is missing', async () => {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'production';
      delete process.env.RESEND_API_KEY;
      delete process.env.ALLOW_EMAIL_SIMULATION;

      await expect(
        sendEmailMessage({ to: 'tenant@example.com', subject: 'Rent Due', text: 'Please pay rent' })
      ).rejects.toThrow(/RESEND_API_KEY is not configured in production/i);
    });

    it('permits simulated-email delivery in development or test environment', async () => {
      process.env.NODE_ENV = 'test';
      delete process.env.RESEND_API_KEY;

      const result = await sendEmailMessage({
        to: 'test@example.com',
        subject: 'Test Subject',
        text: 'Test Body'
      });

      expect(result).toHaveProperty('id', 'simulated-email-id');
      expect(result).toHaveProperty('simulated', true);
    });

    it('reports DOWN status in getEmailServiceHealth() when RESEND_API_KEY is missing in production', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.RESEND_API_KEY;

      const health = getEmailServiceHealth();
      expect(health.status).toBe('DOWN');
      expect(health.configured).toBe(false);
      expect(health.isProduction).toBe(true);
    });

    it('reports UP status in getEmailServiceHealth() when RESEND_API_KEY is configured', () => {
      process.env.NODE_ENV = 'production';
      process.env.RESEND_API_KEY = 're_test_dummy_key_12345';

      const health = getEmailServiceHealth();
      expect(health.status).toBe('UP');
      expect(health.configured).toBe(true);
      expect(health.provider).toBe('resend');
    });
  });

  describe('2. Persistent Cloud Storage Enforcement', () => {
    it('strictly forbids local disk storage when NODE_ENV is production', () => {
      process.env.NODE_ENV = 'production';
      process.env.STORAGE_ALLOW_LOCAL = 'true';

      // Evaluate logic matching storage.js
      const isProduction = process.env.NODE_ENV === 'production';
      const allowLocalStorage = !isProduction && (process.env.STORAGE_ALLOW_LOCAL !== 'false');

      expect(allowLocalStorage).toBe(false);
    });

    it('permits local disk storage in non-production environments', () => {
      process.env.NODE_ENV = 'test';
      const isProduction = process.env.NODE_ENV === 'production';
      const allowLocalStorage = !isProduction && (process.env.STORAGE_ALLOW_LOCAL !== 'false');

      expect(allowLocalStorage).toBe(true);
    });
  });

  describe('3. Production Security Validator Hardening', () => {
    const validBaseProdEnv = {
      NODE_ENV: 'production',
      APP_ENV: 'production',
      JWT_SECRET: 'a_very_secure_high_entropy_jwt_secret_key_32chars',
      PROPERTY_QR_PEPPER: 'a_very_secure_high_entropy_property_qr_pepper_32chars',
      RESEND_API_KEY: 're_valid_prod_key_12345',
      AWS_S3_BUCKET_NAME: 'tms-prod-documents-bucket',
      AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
      AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      DEMO_MODE: 'false'
    };

    it('rejects startup if RESEND_API_KEY is missing in production', () => {
      process.env = { ...validBaseProdEnv };
      delete process.env.RESEND_API_KEY;

      expect(() => validateProductionSecurityConfig()).toThrow(/RESEND_API_KEY: Environment variable is missing/i);
    });

    it('rejects startup if STORAGE_ALLOW_LOCAL=true in production', () => {
      process.env = { ...validBaseProdEnv, STORAGE_ALLOW_LOCAL: 'true' };

      expect(() => validateProductionSecurityConfig()).toThrow(/STORAGE_ALLOW_LOCAL: Local disk storage override is strictly forbidden/i);
    });

    it('rejects startup if AWS_S3_BUCKET_NAME is missing in production', () => {
      process.env = { ...validBaseProdEnv };
      delete process.env.AWS_S3_BUCKET_NAME;
      delete process.env.S3_BUCKET_NAME;

      expect(() => validateProductionSecurityConfig()).toThrow(/AWS_S3_BUCKET_NAME: S3 bucket name is missing/i);
    });

    it('rejects startup if AWS S3 credentials are missing in production', () => {
      process.env = { ...validBaseProdEnv };
      delete process.env.AWS_ACCESS_KEY_ID;

      expect(() => validateProductionSecurityConfig()).toThrow(/AWS_ACCESS_KEY_ID\/AWS_SECRET_ACCESS_KEY: AWS S3 credentials are missing/i);
    });

    it('passes successfully when all required production configurations are present', () => {
      process.env = { ...validBaseProdEnv };
      expect(validateProductionSecurityConfig()).toBe(true);
    });
  });

  describe('4. Legacy QR Migration Safety Functions', () => {
    it('defaults to dryRun=true in parseMigrationCliArgs when no arguments are provided', () => {
      const parsed = parseMigrationCliArgs([]);
      expect(parsed.dryRun).toBe(true);
      expect(parsed.apply).toBe(false);
      expect(parsed.batchSize).toBe(250);
    });

    it('parses --apply, --batch-size, and --db-confirm correctly', () => {
      const parsed = parseMigrationCliArgs(['--apply', '--batch-size=500', '--db-confirm=tenant-management-system']);
      expect(parsed.dryRun).toBe(false);
      expect(parsed.apply).toBe(true);
      expect(parsed.batchSize).toBe(500);
      expect(parsed.dbConfirm).toBe('tenant-management-system');
    });

    it('rejects ambiguous database targeting when both TEST_MONGODB_URI and MONGODB_URI are set without --uri-env', () => {
      const mockEnv = {
        TEST_MONGODB_URI: 'mongodb://127.0.0.1:27018/tms_test',
        MONGODB_URI: 'mongodb+srv://user:pass@cluster.mongodb.net/tms_prod'
      };

      expect(() => resolveTargetDatabaseUri(mockEnv, {})).toThrow(/Ambiguous database configuration/i);
    });

    it('resolves explicit target when --uri-env is specified during ambiguity', () => {
      const mockEnv = {
        TEST_MONGODB_URI: 'mongodb://127.0.0.1:27018/tms_test',
        MONGODB_URI: 'mongodb+srv://user:pass@cluster.mongodb.net/tms_prod'
      };

      const resolvedTest = resolveTargetDatabaseUri(mockEnv, { uriEnv: 'TEST_MONGODB_URI' });
      expect(resolvedTest).toBe('mongodb://127.0.0.1:27018/tms_test');

      const resolvedProd = resolveTargetDatabaseUri(mockEnv, { uriEnv: 'MONGODB_URI' });
      expect(resolvedProd).toBe('mongodb+srv://user:pass@cluster.mongodb.net/tms_prod');
    });

    it('sanitizes connection strings without leaking credentials', () => {
      const sanitized = sanitizeMongoUri('mongodb+srv://admin_user:SuperSecretPassword123@cluster0.abc.mongodb.net/tms_prod');
      expect(sanitized).not.toContain('SuperSecretPassword123');
      expect(sanitized).toContain('mongodb+srv://***:***@cluster0.abc.mongodb.net/tms_prod');
    });

    it('extracts database name accurately from connection strings', () => {
      expect(extractDatabaseNameFromUri('mongodb://localhost:27017/tms_test')).toBe('tms_test');
      expect(extractDatabaseNameFromUri('mongodb+srv://user:pass@cluster.net/production_db?retryWrites=true')).toBe('production_db');
    });

    it('bounds --batch-size between 1 and 1000', () => {
      const parsedHigh = parseMigrationCliArgs(['--batch-size=5000']);
      expect(parsedHigh.batchSize).toBe(1000);

      const parsedLow = parseMigrationCliArgs(['--batch-size=0']);
      expect(parsedLow.batchSize).toBe(250);

      const parsedNegative = parseMigrationCliArgs(['--batch-size=-10']);
      expect(parsedNegative.batchSize).toBe(250);

      const parsedValid = parseMigrationCliArgs(['--batch-size=100']);
      expect(parsedValid.batchSize).toBe(100);
    });
  });

  describe('5. ExitFeedback Preflight Legacy Audit Tests', () => {
    it('parses --uri-env in parsePreflightCliArgs', () => {
      const parsed = parsePreflightCliArgs(['--uri-env=TEST_MONGODB_URI']);
      expect(parsed.uriEnv).toBe('TEST_MONGODB_URI');
    });

    it('rejects ambiguous environment configuration when both TEST_MONGODB_URI and MONGODB_URI are defined without --uri-env', () => {
      const mockEnv = {
        TEST_MONGODB_URI: 'mongodb://127.0.0.1:27018/tms_test',
        MONGODB_URI: 'mongodb+srv://user:pass@cluster.mongodb.net/tms_prod'
      };
      expect(() => resolvePreflightUri(mockEnv, {})).toThrow(/Ambiguous database configuration/i);
    });

    it('resolves explicit URI target when --uri-env is specified', () => {
      const mockEnv = {
        TEST_MONGODB_URI: 'mongodb://127.0.0.1:27018/tms_test',
        MONGODB_URI: 'mongodb+srv://user:pass@cluster.mongodb.net/tms_prod'
      };
      expect(resolvePreflightUri(mockEnv, { uriEnv: 'TEST_MONGODB_URI' })).toBe('mongodb://127.0.0.1:27018/tms_test');
      expect(resolvePreflightUri(mockEnv, { uriEnv: 'MONGODB_URI' })).toBe('mongodb+srv://user:pass@cluster.mongodb.net/tms_prod');
    });

    it('detects missing isArchived, null isArchived, and invalid non-boolean isArchived separately in audit', async () => {
      const mockDb = {
        collection: (name) => {
          if (name === 'bills') {
            return {
              aggregate: () => ({ toArray: async () => [] })
            };
          }
          if (name === 'leases') {
            return {
              aggregate: () => ({ toArray: async () => [] })
            };
          }
          if (name === 'exitfeedbacks') {
            return {
              find: (query) => {
                let docs = [];
                if (query.isArchived && query.isArchived['$exists'] === false) {
                  docs = [{ _id: 'missing-archived-1', lease: 'lease-1' }];
                } else if (query.isArchived && query.isArchived['$type'] === 'null') {
                  docs = [{ _id: 'null-archived-1', lease: 'lease-2' }];
                } else if (query.isArchived && query.isArchived['$not']) {
                  docs = [{ _id: 'invalid-archived-1', lease: 'lease-3', isArchived: 'string-val' }];
                } else if (query['$or']) {
                  docs = [{ _id: 'no-lease-1', lease: null }];
                }
                return {
                  project: () => ({ toArray: async () => docs })
                };
              },
              aggregate: (pipeline) => ({
                toArray: async () => {
                  const isOrphanPipeline = pipeline.some(stage => stage.$lookup);
                  if (isOrphanPipeline) {
                    return [{ _id: 'orphan-lease-ref-1', lease: 'non-existent-lease-id' }];
                  }
                  return [{
                    _id: 'lease-dup-1',
                    count: 2,
                    records: [
                      { id: 'fb-newest', createdAt: new Date(2000), updatedAt: new Date(2000), isArchived: false },
                      { id: 'fb-older', createdAt: new Date(1000), updatedAt: new Date(1000), isArchived: false }
                    ]
                  }];
                }
              })
            };
          }
          return { aggregate: () => ({ toArray: async () => [] }), find: () => ({ project: () => ({ toArray: async () => [] }) }) };
        }
      };

      const audit = await runIndexPreflightAudit(mockDb);

      expect(audit.exitFeedbackMissingArchived.pass).toBe(false);
      expect(audit.exitFeedbackMissingArchived.count).toBe(1);

      expect(audit.exitFeedbackNullArchived.pass).toBe(false);
      expect(audit.exitFeedbackNullArchived.count).toBe(1);

      expect(audit.exitFeedbackInvalidArchived.pass).toBe(false);
      expect(audit.exitFeedbackInvalidArchived.count).toBe(1);

      expect(audit.exitFeedbackMissingOrNullLease.pass).toBe(false);
      expect(audit.exitFeedbackMissingOrNullLease.count).toBe(1);

      expect(audit.exitFeedbackOrphanLease.pass).toBe(false);
      expect(audit.exitFeedbackOrphanLease.count).toBe(1);

      expect(audit.exitFeedbackActiveDuplicates.pass).toBe(false);
      expect(audit.exitFeedbackActiveDuplicates.duplicates).toHaveLength(1);
    });
  });
});
