/**
 * server/tests/unit/databaseLogging.test.js
 *
 * TMS Phase 4B.1: MongoDB Credential Logging Protection Test Suite
 *
 * Verifies:
 * 1. Static Contract: Raw MONGODB_URI is never referenced in log calls in database.js.
 * 2. Safe Startup Message: Normal informational message 'Connecting to MongoDB...' is emitted.
 * 3. Credential Redaction: Synthetic usernames, passwords, and full URIs never appear in info/warn/error logs.
 * 4. Connection Behavior: Mongoose connection options and connection workflows are preserved.
 * 5. Error Sanitization: Connection failure and runtime error handlers redact credentials before logging.
 * 6. Unit Tests for sanitizeErrorMessage: Comprehensive edge-case handling for URI masking.
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import logger from '../../src/utils/logger.js';
import config from '../../src/config/config.js';
import connectDB, { sanitizeErrorMessage } from '../../src/config/database.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const databaseJsPath = path.resolve(__dirname, '../../src/config/database.js');

describe('TMS Phase 4B.1: MongoDB Credential Logging Protection Suite', () => {
  const SYNTHETIC_USER = 'syntheticAdminUser';
  const SYNTHETIC_PASS = 'SuperSecretP@ssword!2026#';
  const SYNTHETIC_URI = `mongodb+srv://${encodeURIComponent(SYNTHETIC_USER)}:${encodeURIComponent(SYNTHETIC_PASS)}@cluster0.synthetic-test.mongodb.net/testdb?retryWrites=true&w=majority`;

  let origMongoUri;
  let origNodeEnv;
  let loggerInfoSpy;
  let loggerWarnSpy;
  let loggerErrorSpy;
  let mongooseConnectSpy;
  let processExitSpy;

  beforeEach(() => {
    origMongoUri = config.MONGODB_URI;
    origNodeEnv = config.NODE_ENV;

    // Set synthetic credentials in config for testing
    config.MONGODB_URI = SYNTHETIC_URI;
    config.NODE_ENV = 'test';

    loggerInfoSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});
    loggerWarnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    loggerErrorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    processExitSpy = jest.spyOn(process, 'exit').mockImplementation((code) => code);
  });

  afterEach(() => {
    config.MONGODB_URI = origMongoUri;
    config.NODE_ENV = origNodeEnv;
    mongoose.connection.removeAllListeners();
    jest.restoreAllMocks();
  });

  // =========================================================================
  // Section 1: Static Code Contract Verification
  // =========================================================================
  describe('1. Static Code Analysis & Log Audit', () => {
    it('1.1 should verify database.js does NOT log config.MONGODB_URI or raw connection strings', () => {
      const content = fs.readFileSync(databaseJsPath, 'utf8');

      // Ensure config.MONGODB_URI is not embedded in any template literal or logging statement
      expect(content).not.toMatch(/logger\.\w+\([^)]*config\.MONGODB_URI/);
      expect(content).not.toMatch(/console\.\w+\([^)]*config\.MONGODB_URI/);
      expect(content).not.toContain('Connecting to MongoDB at');
    });

    it('1.2 should verify database.js uses safe informational startup message', () => {
      const content = fs.readFileSync(databaseJsPath, 'utf8');

      expect(content).toContain("logger.info('Connecting to MongoDB...');");
      expect(content).toContain("logger.info('MongoDB connected successfully');");
    });

    it('1.3 should verify database.js applies sanitizeErrorMessage to error logging', () => {
      const content = fs.readFileSync(databaseJsPath, 'utf8');

      expect(content).toContain("logger.error('MongoDB connection failed:', sanitizeErrorMessage(err));");
      expect(content).toContain("logger.error('MongoDB connection error:', sanitizeErrorMessage(err));");
    });
  });

  // =========================================================================
  // Section 2: Runtime Connection Logging Safety (Synthetic Credentials)
  // =========================================================================
  describe('2. Runtime Connection Logging with Synthetic Credentials', () => {
    it('2.1 should never log synthetic username, password, or full URI on successful connection', async () => {
      mongooseConnectSpy = jest.spyOn(mongoose, 'connect').mockResolvedValue(mongoose);

      const result = await connectDB();

      expect(result).toBe(mongoose);
      expect(mongooseConnectSpy).toHaveBeenCalledTimes(1);

      // Verify startup message is the safe static string
      expect(loggerInfoSpy).toHaveBeenCalledWith('Connecting to MongoDB...');
      expect(loggerInfoSpy).toHaveBeenCalledWith('MongoDB connected successfully');

      // Collect all logged strings and objects across all log levels
      const allLoggedContent = [
        ...loggerInfoSpy.mock.calls.flat(),
        ...loggerWarnSpy.mock.calls.flat(),
        ...loggerErrorSpy.mock.calls.flat(),
      ].map((item) => (typeof item === 'object' ? JSON.stringify(item) : String(item))).join(' ');

      // Strict assertions: sensitive synthetic credentials must NEVER appear anywhere in logs
      expect(allLoggedContent).not.toContain(SYNTHETIC_USER);
      expect(allLoggedContent).not.toContain(SYNTHETIC_PASS);
      expect(allLoggedContent).not.toContain(encodeURIComponent(SYNTHETIC_PASS));
      expect(allLoggedContent).not.toContain(SYNTHETIC_URI);
    });

    it('2.2 should preserve existing Mongoose connection options and configuration parameters', async () => {
      mongooseConnectSpy = jest.spyOn(mongoose, 'connect').mockResolvedValue(mongoose);

      await connectDB();

      expect(mongooseConnectSpy).toHaveBeenCalledWith(
        SYNTHETIC_URI,
        expect.objectContaining({
          useNewUrlParser: true,
          useUnifiedTopology: true,
          serverSelectionTimeoutMS: 5000,
          socketTimeoutMS: 45000,
        })
      );
    });

    it('2.3 should never expose credentials when connection throws an error containing connection string', async () => {
      // Simulate MongoDB driver error that includes the connection string in error message
      const driverErrorWithCredentials = new Error(
        `MongoParseError: Invalid connection string: "${SYNTHETIC_URI}". Could not parse authority.`
      );
      mongooseConnectSpy = jest.spyOn(mongoose, 'connect').mockRejectedValue(driverErrorWithCredentials);

      await connectDB();

      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(loggerErrorSpy).toHaveBeenCalledWith('MongoDB connection failed:', expect.any(String));

      // Collect all logged error calls
      const allLoggedErrors = loggerErrorSpy.mock.calls.flat()
        .map((item) => (typeof item === 'object' ? JSON.stringify(item) : String(item)))
        .join(' ');

      // Credentials must be masked in the error log
      expect(allLoggedErrors).not.toContain(SYNTHETIC_USER);
      expect(allLoggedErrors).not.toContain(SYNTHETIC_PASS);
      expect(allLoggedErrors).not.toContain(encodeURIComponent(SYNTHETIC_PASS));
      expect(allLoggedErrors).toContain('mongodb+srv://***:***@cluster0.synthetic-test.mongodb.net');
    });

    it('2.4 should handle standard network connection errors without credential exposure', async () => {
      const networkError = new Error('connect ECONNREFUSED 127.0.0.1:27017');
      mongooseConnectSpy = jest.spyOn(mongoose, 'connect').mockRejectedValue(networkError);

      await connectDB();

      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        'MongoDB connection failed:',
        'connect ECONNREFUSED 127.0.0.1:27017'
      );
    });
  });

  // =========================================================================
  // Section 3: Connection Event Listeners
  // =========================================================================
  describe('3. Connection Event Handlers Safety', () => {
    it('3.1 should sanitize credentials in runtime connection error events', async () => {
      mongooseConnectSpy = jest.spyOn(mongoose, 'connect').mockResolvedValue(mongoose);

      await connectDB();

      // Emit error event with synthetic credentials embedded in error
      const eventError = new Error(`Connection pool reset on uri: mongodb://${SYNTHETIC_USER}:${SYNTHETIC_PASS}@db.internal:27017/app`);
      mongoose.connection.emit('error', eventError);

      const loggedCalls = loggerErrorSpy.mock.calls.flat()
        .map((item) => (typeof item === 'object' ? JSON.stringify(item) : String(item)))
        .join(' ');

      expect(loggedCalls).not.toContain(SYNTHETIC_USER);
      expect(loggedCalls).not.toContain(SYNTHETIC_PASS);
      expect(loggedCalls).toContain('mongodb://***:***@db.internal:27017/app');
    });

    it('3.2 should log disconnected events safely without sensitive data', async () => {
      mongooseConnectSpy = jest.spyOn(mongoose, 'connect').mockResolvedValue(mongoose);

      await connectDB();

      mongoose.connection.emit('disconnected');

      expect(loggerWarnSpy).toHaveBeenCalledWith('MongoDB disconnected');
    });
  });

  // =========================================================================
  // Section 4: sanitizeErrorMessage Unit Tests
  // =========================================================================
  describe('4. sanitizeErrorMessage Function Unit Tests', () => {
    it('4.1 should mask username and password in standard mongodb:// URIs', () => {
      const input = 'Failed to connect: mongodb://dbAdmin:SuperSecretPassword123@10.0.0.5:27017/tms_production';
      const output = sanitizeErrorMessage(input);

      expect(output).toBe('Failed to connect: mongodb://***:***@10.0.0.5:27017/tms_production');
      expect(output).not.toContain('dbAdmin');
      expect(output).not.toContain('SuperSecretPassword123');
    });

    it('4.2 should mask username and password in mongodb+srv:// cluster URIs', () => {
      const input = 'MongoServerSelectionError: connection timed out for mongodb+srv://clusterMaster:P%40ssw0rd!@cluster0.prod.mongodb.net/test?authSource=admin';
      const output = sanitizeErrorMessage(input);

      expect(output).toBe('MongoServerSelectionError: connection timed out for mongodb+srv://***:***@cluster0.prod.mongodb.net/test?authSource=admin');
      expect(output).not.toContain('clusterMaster');
      expect(output).not.toContain('P%40ssw0rd!');
    });

    it('4.3 should mask quoted and bracketed URIs in driver error strings', () => {
      const input = 'Invalid URI "mongodb+srv://svc_account:SecretKey99@host.net/db" specified.';
      const output = sanitizeErrorMessage(input);

      expect(output).toBe('Invalid URI "mongodb+srv://***:***@host.net/db" specified.');
      expect(output).not.toContain('svc_account');
      expect(output).not.toContain('SecretKey99');
    });

    it('4.4 should leave connection strings without credentials unchanged', () => {
      const input = 'Connecting to mongodb://localhost:27017/tenant-management-system';
      const output = sanitizeErrorMessage(input);

      expect(output).toBe('Connecting to mongodb://localhost:27017/tenant-management-system');
    });

    it('4.5 should handle Error objects, empty strings, null, and undefined safely', () => {
      const errObj = new Error('mongodb://user:pass@host:27017/db connection dropped');
      expect(sanitizeErrorMessage(errObj)).toBe('mongodb://***:***@host:27017/db connection dropped');

      expect(sanitizeErrorMessage('')).toBe('');
      expect(sanitizeErrorMessage(null)).toBe('');
      expect(sanitizeErrorMessage(undefined)).toBe('');
    });

    it('4.6 should mask credentials even if password contains unencoded special characters like @', () => {
      const input = 'Connection failure: mongodb://user:p@ssword!@mongodb-host:27017/prod_db';
      const output = sanitizeErrorMessage(input);

      expect(output).toBe('Connection failure: mongodb://***:***@mongodb-host:27017/prod_db');
      expect(output).not.toContain('p@ssword!');
      expect(output).not.toContain('user');
    });
  });
});
