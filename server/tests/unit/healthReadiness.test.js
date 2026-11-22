/**
 * server/tests/unit/healthReadiness.test.js
 *
 * TMS Phase 4B.2 & Phase 4B.2A: Health and Readiness Endpoint Reliability & Hardening Suite
 *
 * Tests:
 * 1. Liveness Endpoint (/api/health):
 *    - Returns HTTP 200 while MongoDB is disconnected (readyState === 0).
 *    - Process liveness does not require DB connectivity or execute DB queries.
 *    - Response fields (success, status, message, timestamp, uptime) preserved.
 *    - Zero credentials, tokens, connection strings, or sensitive internals exposed.
 * 2. Readiness Endpoint (/api/ready and /ready):
 *    - Returns HTTP 503 when Mongoose connection state is disconnected (0).
 *    - Returns HTTP 503 when Mongoose connection state is connecting (2).
 *    - Returns HTTP 503 when Mongoose connection state is disconnecting (3).
 *    - Returns HTTP 200 when Mongoose connection state is connected (1) and dependencies pass.
 *    - Returns HTTP 503 when platform dependency (e.g., storage or cache) is DOWN.
 *    - Returns HTTP 503 when ping() throws an error despite readyState === 1.
 *    - Preserves response structure: status, platformVersion, applicationVersion, uptimeSec, components.
 * 3. Route Registration & Alias Compatibility:
 *    - /api/ready and /ready alias compatibility.
 *    - /api/live and /live alias compatibility.
 *    - /health, /health-check, and /api/health-check alias compatibility.
 *    - Diagnostics endpoint structure preservation.
 * 4. Information Hardening (Phase 4B.2A):
 *    - Connected readiness response does NOT expose database name (e.g. tms_staging).
 *    - Connected readiness response does NOT expose Mongoose/MongoDB version.
 *    - Disconnected readiness response does NOT expose raw driver error messages.
 *    - Public responses NEVER leak connection strings, hostnames, usernames, passwords, tokens, or stack traces.
 *    - Server-side logging retains sanitized diagnostic details via logger.warn.
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import container from '../../src/platform/container.js';
import logger from '../../src/utils/logger.js';
import healthRoutes, {
  getDBHealth,
  handleLiveness,
  handleReadiness,
  handleDiagnostics,
  handleVerificationHealth,
  setShuttingDown,
} from '../../src/routes/healthRoutes.js';
import Lease from '../../src/models/Lease.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const indexJsPath = path.resolve(__dirname, '../../src/index.js');
const healthRoutesJsPath = path.resolve(__dirname, '../../src/routes/healthRoutes.js');

describe('TMS Phase 4B.2 & 4B.2A: Health & Readiness Reliability and Hardening Suite', () => {
  let origReadyState;
  let origDb;
  let origConnectionName;
  let loggerWarnSpy;

  const createMockReq = (url = '/', method = 'GET') => ({
    url,
    method,
    headers: {},
  });

  const createMockRes = () => {
    const res = {
      statusCode: 200,
      body: null,
      status: jest.fn().mockImplementation((code) => {
        res.statusCode = code;
        return res;
      }),
      json: jest.fn().mockImplementation((data) => {
        res.body = data;
        return res;
      }),
      send: jest.fn().mockImplementation((data) => {
        res.body = data;
        return res;
      }),
    };
    return res;
  };

  beforeEach(() => {
    origReadyState = mongoose.connection.readyState;
    origDb = mongoose.connection.db;
    origConnectionName = mongoose.connection.name;

    // Reset container cache and storage with default mock UP status
    jest.spyOn(container, 'resolveCache').mockReturnValue({
      health: jest.fn().mockResolvedValue({ status: 'UP', latencyMs: 1 }),
    });
    jest.spyOn(container, 'resolveStorage').mockReturnValue({
      health: jest.fn().mockResolvedValue({ status: 'UP', latencyMs: 1, details: { basePath: '/var/secret/storage' } }),
    });

    loggerWarnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    Object.defineProperty(mongoose.connection, 'readyState', {
      value: origReadyState,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(mongoose.connection, 'db', {
      value: origDb,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(mongoose.connection, 'name', {
      value: origConnectionName,
      writable: true,
      configurable: true,
    });
    jest.restoreAllMocks();
  });

  // =========================================================================
  // Section 1: Liveness Endpoint (/api/health)
  // =========================================================================
  describe('1. Liveness Endpoint (/api/health)', () => {
    it('1.1 should return HTTP 200 when MongoDB is disconnected (readyState === 0)', async () => {
      // Simulate MongoDB completely disconnected
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 0,
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/api/health');
      const res = createMockRes();

      // Invoke liveness handler directly
      handleLiveness(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body).toBeDefined();
      expect(res.body.status).toBe('UP');
      expect(res.body.uptimeSec).toBeGreaterThanOrEqual(0);
      expect(res.body.platformVersion).toBeDefined();
    });

    it('1.2 should verify server/src/index.js /api/health endpoint returns HTTP 200 without DB dependency', () => {
      const indexContent = fs.readFileSync(indexJsPath, 'utf8');

      // Verify the route is registered and returns success/status/message/timestamp
      expect(indexContent).toMatch(/app\.get\(['"]\/api\/health['"]/);
      expect(indexContent).toContain("status: 'healthy'");
      expect(indexContent).toContain("message: 'Server is running'");
      expect(indexContent).toContain('uptime: process.uptime()');

      // Crucial: Must NOT require database or await mongoose in /api/health
      const healthRouteBlock = indexContent.slice(
        indexContent.indexOf("app.get('/api/health'"),
        indexContent.indexOf("app.get('/api/health'") + 300
      );
      expect(healthRouteBlock).not.toMatch(/await\s+mongoose/);
      expect(healthRouteBlock).not.toMatch(/getDBHealth/);
      expect(healthRouteBlock).not.toMatch(/connectDB/);
    });

    it('1.3 should not leak credentials or sensitive internals in liveness response', () => {
      const req = createMockReq('/api/health');
      const res = createMockRes();

      handleLiveness(req, res);

      const jsonStr = JSON.stringify(res.body);
      expect(jsonStr).not.toContain('mongodb');
      expect(jsonStr).not.toContain('password');
      expect(jsonStr).not.toContain('secret');
      expect(jsonStr).not.toContain('URI');
    });
  });

  // =========================================================================
  // Section 2: Readiness Endpoint (/api/ready and /ready)
  // =========================================================================
  describe('2. Readiness Endpoint Dependency Evaluation', () => {
    it('2.1 should return HTTP 503 when Mongoose connection state is disconnected (0)', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 0,
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.body.status).toBe('DOWN');
      expect(res.body.components.database.status).toBe('DOWN');
      expect(res.body.components.database.lastChecked).toBeDefined();
    });

    it('2.2 should return HTTP 503 when Mongoose connection state is connecting (2)', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 2,
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.body.status).toBe('DOWN');
      expect(res.body.components.database.status).toBe('DOWN');
    });

    it('2.3 should return HTTP 503 when Mongoose connection state is disconnecting (3)', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 3,
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.body.status).toBe('DOWN');
      expect(res.body.components.database.status).toBe('DOWN');
    });

    it('2.4 should return HTTP 200 when MongoDB is connected (1) and dependencies pass', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 1,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'name', {
        value: 'tms_staging',
        writable: true,
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'db', {
        value: {
          admin: () => ({
            ping: jest.fn().mockResolvedValue({ ok: 1 }),
          }),
        },
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.status).toBe('UP');
      expect(res.body.components.database.status).toBe('UP');
      expect(res.body.components.cache.status).toBe('UP');
      expect(res.body.components.storage.status).toBe('UP');
    });

    it('2.5 should return HTTP 503 when MongoDB is connected (1) but a platform dependency fails', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 1,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'db', {
        value: { admin: () => ({ ping: jest.fn().mockResolvedValue({ ok: 1 }) }) },
        writable: true,
        configurable: true,
      });

      // Storage failure
      jest.spyOn(container, 'resolveStorage').mockReturnValue({
        health: jest.fn().mockResolvedValue({ status: 'DOWN', latencyMs: 50 }),
      });

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.body.status).toBe('DOWN');
      expect(res.body.components.database.status).toBe('UP');
      expect(res.body.components.storage.status).toBe('DOWN');
    });

    it('2.6 should return HTTP 503 when ping() throws an error despite readyState === 1', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 1,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'db', {
        value: {
          admin: () => ({
            ping: jest.fn().mockRejectedValue(new Error('Topology is closed')),
          }),
        },
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.body.status).toBe('DOWN');
      expect(res.body.components.database.status).toBe('DOWN');
    });

    it('2.7 should return HTTP 503 when application is shutting down', async () => {
      setShuttingDown(true);
      try {
        const req = createMockReq('/api/ready');
        const res = createMockRes();

        await handleReadiness(req, res);

        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.body.status).toBe('DOWN');
        expect(res.body.message).toBe('Server is shutting down');
        expect(res.body.components.database.status).toBe('DOWN');
        expect(res.body.components.cache.status).toBe('DOWN');
        expect(res.body.components.storage.status).toBe('DOWN');
      } finally {
        setShuttingDown(false);
      }
    });

    it('2.8 should return HTTP 503 and report DOWN when unmigrated leases exceed fallback budget', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, writable: true, configurable: true });
      Object.defineProperty(mongoose.connection, 'db', {
        value: { admin: () => ({ ping: jest.fn().mockResolvedValue({ ok: 1 }) }) },
        writable: true,
        configurable: true,
      });

      // Mock overflow status via Lease.countDocuments (2500 total, 1500 unmigrated > 1000 budget)
      const countSpy = jest.spyOn(Lease, 'countDocuments');
      countSpy
        .mockResolvedValueOnce(2500)
        .mockResolvedValueOnce(1500);

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.body.status).toBe('DOWN');
      expect(res.body.components.qrCompatibility).toBeDefined();
      expect(res.body.components.qrCompatibility.status).toBe('DOWN');
      expect(res.body.components.qrCompatibility.compatibilityState).toBe('MIGRATION_REQUIRED_OVERFLOW_RISK');
      expect(res.body.components.qrCompatibility.unmigratedLeases).toBe(1500);
      expect(res.body.components.qrCompatibility.overflowCount).toBe(500);
      expect(res.body.components.qrCompatibility.diagnostic).toContain('Migration required');

      // Crucial: Must NEVER report FULLY_COMPATIBLE during overflow
      expect(res.body.components.qrCompatibility.compatibilityState).not.toBe('FULLY_MIGRATED');
      expect(res.body.components.qrCompatibility.isFullyCompatible).toBeUndefined();

      // Zero token/secret or resident PII exposure (no actual token hex, pepper, passwords or tenant identity)
      const bodyJson = JSON.stringify(res.body);
      expect(bodyJson).not.toMatch(/secret|pepper|password|tenant|email|phone/i);

      countSpy.mockRestore();
    });

    it('2.9 should recover readiness to HTTP 200 when all leases are migrated', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, writable: true, configurable: true });
      Object.defineProperty(mongoose.connection, 'db', {
        value: { admin: () => ({ ping: jest.fn().mockResolvedValue({ ok: 1 }) }) },
        writable: true,
        configurable: true,
      });

      // Mock fully migrated status (2500 total, 0 unmigrated)
      const countSpy = jest.spyOn(Lease, 'countDocuments');
      countSpy
        .mockResolvedValueOnce(2500)
        .mockResolvedValueOnce(0);

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.status).toBe('UP');
      expect(res.body.components.qrCompatibility).toBeDefined();
      expect(res.body.components.qrCompatibility.status).toBe('UP');
      expect(res.body.components.qrCompatibility.compatibilityState).toBe('FULLY_MIGRATED');
      expect(res.body.components.qrCompatibility.unmigratedLeases).toBe(0);

      countSpy.mockRestore();
    });

    it('2.10 should verify /api/health/verification reports NOT_READY (HTTP 503) during QR overflow', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, writable: true, configurable: true });

      const countSpy = jest.spyOn(Lease, 'countDocuments');
      countSpy
        .mockResolvedValueOnce(2000)
        .mockResolvedValueOnce(1200);

      const req = createMockReq('/api/health/verification');
      const res = createMockRes();

      await handleVerificationHealth(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.body.overallReadiness).toBe('NOT_READY');
      expect(res.body.status).toBe('DOWN');
      expect(res.body.qrCompatibility.status).toBe('DOWN');
      expect(res.body.qrCompatibility.compatibilityState).toBe('MIGRATION_REQUIRED_OVERFLOW_RISK');

      countSpy.mockRestore();
    });

    it('2.11 should ensure process liveness remains available (HTTP 200) regardless of QR migration status', () => {
      const req = createMockReq('/api/health');
      const res = createMockRes();

      handleLiveness(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body.status).toBe('UP');
    });
  });

  // =========================================================================
  // Section 3: Router Configuration & Alias Compatibility
  // =========================================================================
  describe('3. Route Registration & Alias Compatibility', () => {
    it('3.1 should register /ready and /api/ready on healthRoutes router', () => {
      const routes = healthRoutes.stack
        .filter((layer) => layer.route)
        .map((layer) => layer.route.path);

      const hasReady = routes.some((p) => (Array.isArray(p) ? p.includes('/ready') : p === '/ready'));
      const hasApiReady = routes.some((p) => (Array.isArray(p) ? p.includes('/api/ready') : p === '/api/ready'));

      expect(hasReady).toBe(true);
      expect(hasApiReady).toBe(true);
    });

    it('3.2 should register /live and /api/live on healthRoutes router', () => {
      const routes = healthRoutes.stack
        .filter((layer) => layer.route)
        .map((layer) => layer.route.path);

      const hasLive = routes.some((p) => (Array.isArray(p) ? p.includes('/live') : p === '/live'));
      const hasApiLive = routes.some((p) => (Array.isArray(p) ? p.includes('/api/live') : p === '/api/live'));

      expect(hasLive).toBe(true);
      expect(hasApiLive).toBe(true);
    });

    it('3.3 should register /health, /health-check, and /api/health-check on healthRoutes router', () => {
      const routes = healthRoutes.stack
        .filter((layer) => layer.route)
        .map((layer) => layer.route.path);

      const hasHealth = routes.some((p) => (Array.isArray(p) ? p.includes('/health') : p === '/health'));
      const hasHealthCheck = routes.some((p) => (Array.isArray(p) ? p.includes('/health-check') : p === '/health-check'));
      const hasApiHealthCheck = routes.some((p) => (Array.isArray(p) ? p.includes('/api/health-check') : p === '/api/health-check'));

      expect(hasHealth).toBe(true);
      expect(hasHealthCheck).toBe(true);
      expect(hasApiHealthCheck).toBe(true);
    });

    it('3.4 should preserve existing response structure on handleDiagnostics (/health)', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 1,
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/health');
      const res = createMockRes();

      await handleDiagnostics(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.body).toHaveProperty('status');
      expect(res.body).toHaveProperty('platformVersion');
      expect(res.body).toHaveProperty('applicationVersion');
      expect(res.body).toHaveProperty('nodeVersion');
      expect(res.body).toHaveProperty('gitCommit');
      expect(res.body).toHaveProperty('uptimeSec');
      expect(res.body).toHaveProperty('components');
      expect(res.body.components).toHaveProperty('database');
      expect(res.body.components).toHaveProperty('cache');
      expect(res.body.components).toHaveProperty('storage');
      expect(res.body.components).toHaveProperty('jobs');
      expect(res.body.components).toHaveProperty('schedulers');
    });
  });

  // =========================================================================
  // Section 4: Public Response Information Hardening (Phase 4B.2A)
  // =========================================================================
  describe('4. Public Response Information Hardening', () => {
    it('4.1 should NOT expose database name in connected readiness response', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 1,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'name', {
        value: 'sensitive_internal_tms_db_name',
        writable: true,
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'db', {
        value: {
          admin: () => ({ ping: jest.fn().mockResolvedValue({ ok: 1 }) }),
        },
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      const jsonStr = JSON.stringify(res.body);

      // Must NOT expose databaseName or the actual internal database name
      expect(res.body.components.database).not.toHaveProperty('details');
      expect(res.body.components.database).not.toHaveProperty('databaseName');
      expect(jsonStr).not.toContain('sensitive_internal_tms_db_name');
    });

    it('4.2 should NOT expose MongoDB / Mongoose version in connected readiness response', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 1,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'db', {
        value: {
          admin: () => ({ ping: jest.fn().mockResolvedValue({ ok: 1 }) }),
        },
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      // Component must not expose version
      expect(res.body.components.database).not.toHaveProperty('version');
      expect(res.body.components.cache).not.toHaveProperty('version');
      expect(res.body.components.storage).not.toHaveProperty('version');
    });

    it('4.3 should NOT expose raw driver error messages in disconnected readiness response', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 0,
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      const jsonStr = JSON.stringify(res.body);

      // Must not expose internal error message or state internals in public body
      expect(res.body.components.database).not.toHaveProperty('details');
      expect(res.body.components.database).not.toHaveProperty('error');
      expect(jsonStr).not.toContain('Database is not ready: disconnected (state: 0)');
    });

    it('4.4 should NOT expose local filesystem storage paths in readiness or diagnostics responses', async () => {
      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 1,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'db', {
        value: {
          admin: () => ({ ping: jest.fn().mockResolvedValue({ ok: 1 }) }),
        },
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      const jsonStr = JSON.stringify(res.body);

      // basePath from storage provider must be omitted from public response
      expect(jsonStr).not.toContain('/var/secret/storage');
      expect(jsonStr).not.toContain('basePath');
    });

    it('4.5 should sanitize synthetic credentials and log server-side while omitting from public response', async () => {
      const syntheticUser = 'secretDBUser';
      const syntheticPass = 'TopSecretP@ssword123#';
      const syntheticUri = `mongodb+srv://${encodeURIComponent(syntheticUser)}:${encodeURIComponent(syntheticPass)}@cluster0.fake.mongodb.net/tms_db`;

      Object.defineProperty(mongoose.connection, 'readyState', {
        value: 1,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'db', {
        value: {
          admin: () => ({
            ping: jest.fn().mockRejectedValue(
              new Error(`Failed to ping admin at ${syntheticUri}: Internal cluster timeout.`)
            ),
          }),
        },
        writable: true,
        configurable: true,
      });

      const req = createMockReq('/api/ready');
      const res = createMockRes();

      await handleReadiness(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      const jsonResponse = JSON.stringify(res.body);

      // Public response must never contain credentials, URI, hostname, or raw driver error
      expect(jsonResponse).not.toContain(syntheticUser);
      expect(jsonResponse).not.toContain(syntheticPass);
      expect(jsonResponse).not.toContain(encodeURIComponent(syntheticPass));
      expect(jsonResponse).not.toContain('cluster0.fake.mongodb.net');
      expect(jsonResponse).not.toContain('Internal cluster timeout');

      // Server-side logger received the sanitized log
      expect(loggerWarnSpy).toHaveBeenCalledTimes(1);
      const loggedWarning = loggerWarnSpy.mock.calls[0][0];
      expect(loggedWarning).not.toContain(syntheticUser);
      expect(loggedWarning).not.toContain(syntheticPass);
      expect(loggedWarning).toContain('mongodb+srv://***:***@cluster0.fake.mongodb.net/tms_db');
    });
  });
});
