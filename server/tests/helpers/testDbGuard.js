/**
 * server/tests/helpers/testDbGuard.js
 *
 * TMS Phase 4D.2B.4 — Test Database Isolation & Data Contamination Prevention Guard
 *
 * Strict Guardrails:
 * 1. Never falls back to application MONGODB_URI.
 * 2. Requires explicit TEST_MONGODB_URI for database-backed tests.
 * 3. Requires database name to strictly end in '_test' (case-insensitive).
 * 4. Requires explicit opt-in (ALLOW_TEST_WRITES=true) for tests that perform database writes.
 * 5. Fails closed if the database cannot be verified as a dedicated test database.
 * 6. Never logs or leaks MongoDB credentials or full connection strings.
 */

import mongoose from 'mongoose';

/**
 * Sanitizes a MongoDB connection URI to mask credentials.
 * E.g. mongodb://user:pass@host:27017/db -> mongodb://***:***@host:27017/db
 *
 * @param {string} rawUri
 * @returns {string} Sanitized URI safe for logs and error messages
 */
export function sanitizeMongoUri(rawUri) {
  if (!rawUri || typeof rawUri !== 'string') {
    return '[EMPTY_OR_INVALID_URI]';
  }

  try {
    // Regex-based sanitization that handles mongodb:// and mongodb+srv://
    return rawUri.replace(
      /^(mongodb(?:\+srv)?:\/\/)([^:@\s]+):([^@\s]+)@/i,
      '$1***:***@'
    );
  } catch {
    return '[REDACTED_URI]';
  }
}

/**
 * Extracts and validates the database name from a MongoDB URI.
 *
 * @param {string} rawUri
 * @returns {{ valid: boolean, dbName: string|null, reason?: string }}
 */
export function extractAndValidateDatabaseName(rawUri) {
  if (!rawUri || typeof rawUri !== 'string') {
    return { valid: false, dbName: null, reason: 'URI is missing or not a string' };
  }

  try {
    // Standard MongoDB URI pattern: mongodb(+srv)://[creds@]host[:port]/database[?options]
    // Or host1,host2/database
    const match = rawUri.match(/^(?:mongodb(?:\+srv)?:\/\/[^/]+)\/([^?/\s]+)/i);
    const dbName = match ? match[1] : null;

    if (!dbName || dbName.trim().length === 0) {
      return {
        valid: false,
        dbName: null,
        reason: 'Database name is missing in connection URI'
      };
    }

    if (!/_test$/i.test(dbName)) {
      return {
        valid: false,
        dbName,
        reason: `Database name '${dbName}' does not end in '_test'. Refusing connection to prevent shared or production database contamination.`
      };
    }

    return { valid: true, dbName };
  } catch (err) {
    return { valid: false, dbName: null, reason: `URI parsing error: ${err.message}` };
  }
}

/**
 * Checks whether the test environment has explicitly opted into database writes.
 * Requires ALLOW_TEST_WRITES=true (or TEST_ALLOW_WRITES=true).
 *
 * @returns {boolean}
 */
export function isTestWriteOptedIn() {
  const allowWrites = process.env.ALLOW_TEST_WRITES || process.env.TEST_ALLOW_WRITES;
  return allowWrites === 'true' || allowWrites === '1';
}

/**
 * Validates whether the environment is safe to establish a test database connection.
 * Returns an inspection verdict without connecting.
 *
 * @returns {{
 *   canConnect: boolean,
 *   uri: string|null,
 *   sanitizedUri: string,
 *   dbName: string|null,
 *   optedIn: boolean,
 *   reason?: string
 * }}
 */
export function getTestDatabaseConfig() {
  if (process.env.TMS_UNIT_ONLY === 'true') {
    return {
      canConnect: false,
      uri: null,
      sanitizedUri: '[UNIT_MODE_NO_DB]',
      dbName: null,
      optedIn: false,
      reason: 'Unit test mode active (TMS_UNIT_ONLY=true). Database connection disabled to ensure unit test independence.'
    };
  }

  const rawUri = process.env.TEST_MONGODB_URI;

  if (!rawUri || rawUri.trim().length === 0) {
    return {
      canConnect: false,
      uri: null,
      sanitizedUri: '[NOT_CONFIGURED]',
      dbName: null,
      optedIn: false,
      reason: 'TEST_MONGODB_URI is not set. Tests requiring a live database will be skipped.'
    };
  }

  const sanitizedUri = sanitizeMongoUri(rawUri);
  const dbValidation = extractAndValidateDatabaseName(rawUri);

  if (!dbValidation.valid) {
    return {
      canConnect: false,
      uri: null,
      sanitizedUri,
      dbName: dbValidation.dbName,
      optedIn: false,
      reason: dbValidation.reason
    };
  }

  const optedIn = isTestWriteOptedIn();
  if (!optedIn) {
    return {
      canConnect: false,
      uri: null,
      sanitizedUri,
      dbName: dbValidation.dbName,
      optedIn: false,
      reason: 'Explicit test write opt-in missing. Set ALLOW_TEST_WRITES=true to enable integration tests.'
    };
  }

  return {
    canConnect: true,
    uri: rawUri,
    sanitizedUri,
    dbName: dbValidation.dbName,
    optedIn: true
  };
}

/**
 * Safely establishes a connection to the dedicated test database.
 * Fails closed if the URI is not verified as a safe dedicated test database.
 *
 * @param {object} [options]
 * @returns {Promise<{
 *   connected: boolean,
 *   isReplicaSet: boolean,
 *   dbName: string|null,
 *   sanitizedUri: string,
 *   error?: string
 * }>}
 */
export async function safeConnectTestDb(options = {}) {
  const config = getTestDatabaseConfig();

  if (!config.canConnect) {
    return {
      connected: false,
      isReplicaSet: false,
      dbName: config.dbName,
      sanitizedUri: config.sanitizedUri,
      error: config.reason
    };
  }

  try {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect(config.uri, {
        serverSelectionTimeoutMS: options.serverSelectionTimeoutMS || 3000,
        ...options
      });
    }

    const connected = mongoose.connection.readyState === 1;
    let isReplicaSet = false;

    if (connected) {
      try {
        const adminDb = mongoose.connection.db.admin();
        const hello = await adminDb.command({ hello: 1 });
        isReplicaSet = Boolean(hello.setName || hello.isreplicaset);
      } catch {
        isReplicaSet = false;
      }
    }

    return {
      connected,
      isReplicaSet,
      dbName: config.dbName,
      sanitizedUri: config.sanitizedUri
    };
  } catch (err) {
    return {
      connected: false,
      isReplicaSet: false,
      dbName: config.dbName,
      sanitizedUri: config.sanitizedUri,
      error: `Connection failed to ${config.sanitizedUri}: ${err.message}`
    };
  }
}

/**
 * Safely disconnects from the test database.
 */
export async function safeDisconnectTestDb() {
  try {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  } catch (err) {
    // Ignore teardown disconnect errors
  }
}
