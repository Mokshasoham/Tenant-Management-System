import express from 'express';
import mongoose from 'mongoose';
import container from '../platform/container.js';
import schedulerRegistry from '../platform/scheduler/SchedulerRegistry.js';
import { PLATFORM_VERSION, APPLICATION_VERSION, NODE_VERSION, GIT_COMMIT, BUILD_TIME, ENVIRONMENT } from '../platform/version.js';
import getVerificationHealthDiagnostics from '../platform/security/verificationHealthDiagnostic.js';
import { checkLegacyQrCompatibilityStatus } from '../services/propertyQrService.js';
import { sanitizeErrorMessage } from '../config/database.js';
import logger from '../utils/logger.js';

const router = express.Router();

export const getDBHealth = async () => {
  const dbStart = Date.now();
  const readyState = mongoose.connection.readyState;
  const readyStates = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };
  const stateDescription = readyStates[readyState] || 'unknown';

  try {
    if (readyState === 1) {
      if (mongoose.connection.db && typeof mongoose.connection.db.admin === 'function') {
        await mongoose.connection.db.admin().ping();
      }
      const latency = Date.now() - dbStart;
      return {
        status: 'UP',
        latencyMs: latency,
        lastChecked: new Date().toISOString(),
      };
    }
    throw new Error(`Database is not ready: ${stateDescription} (state: ${readyState})`);
  } catch (err) {
    logger.warn(`[Health/Readiness] Database check failed: ${sanitizeErrorMessage(err)}`);
    return {
      status: 'DOWN',
      latencyMs: Date.now() - dbStart,
      lastChecked: new Date().toISOString(),
    };
  }
};

// 1. /live endpoint - Is the process alive? No connections queried. Always 200 OK.
export const handleLiveness = (req, res) => {
  res.status(200).json({
    status: 'UP',
    platformVersion: PLATFORM_VERSION,
    applicationVersion: APPLICATION_VERSION,
    nodeVersion: NODE_VERSION,
    gitCommit: GIT_COMMIT,
    buildTime: BUILD_TIME,
    environment: ENVIRONMENT,
    uptimeSec: process.uptime()
  });
};

router.get(['/live', '/api/live'], handleLiveness);

// Shutdown state tracking for graceful traffic draining
let isShuttingDown = false;

export const setShuttingDown = (val = true) => {
  isShuttingDown = Boolean(val);
};

export const getShuttingDown = () => isShuttingDown;

// 2. /ready endpoint - Verifies external integrations are available
export const handleReadiness = async (req, res) => {
  if (isShuttingDown) {
    return res.status(503).json({
      status: 'DOWN',
      message: 'Server is shutting down',
      platformVersion: PLATFORM_VERSION,
      applicationVersion: APPLICATION_VERSION,
      uptimeSec: process.uptime(),
      components: {
        database: { status: 'DOWN' },
        cache: { status: 'DOWN' },
        storage: { status: 'DOWN' }
      }
    });
  }

  const dbHealth = await getDBHealth();
  
  let cacheHealth = { status: 'UP', latencyMs: 0, lastChecked: new Date().toISOString(), version: PLATFORM_VERSION, details: {} };
  let storageHealth = { status: 'UP', latencyMs: 0, lastChecked: new Date().toISOString(), version: PLATFORM_VERSION, details: {} };

  try {
    const cache = container.resolveCache();
    if (cache && typeof cache.health === 'function') cacheHealth = await cache.health();
  } catch {
    cacheHealth = { status: 'DOWN', latencyMs: 0, lastChecked: new Date().toISOString(), version: PLATFORM_VERSION, details: {} };
  }

  try {
    const storage = container.resolveStorage();
    if (storage && typeof storage.health === 'function') storageHealth = await storage.health();
  } catch {
    storageHealth = { status: 'DOWN', latencyMs: 0, lastChecked: new Date().toISOString(), version: PLATFORM_VERSION, details: {} };
  }

  let qrHealth = { status: 'UP' };
  if (dbHealth.status === 'UP') {
    try {
      const qrStatus = await checkLegacyQrCompatibilityStatus();
      if (qrStatus && qrStatus.hasUnmigratedOverflow) {
        qrHealth = {
          status: 'DOWN',
          compatibilityState: qrStatus.compatibilityState,
          unmigratedLeases: qrStatus.unmigratedLeases,
          fallbackBudget: qrStatus.fallbackBudget,
          overflowCount: qrStatus.overflowCount,
          diagnostic: 'Migration required: unmigrated leases exceed real-time fallback budget. Run batch migration.'
        };
      } else if (qrStatus) {
        qrHealth = {
          status: 'UP',
          compatibilityState: qrStatus.compatibilityState,
          unmigratedLeases: qrStatus.unmigratedLeases,
          fallbackBudget: qrStatus.fallbackBudget
        };
      }
    } catch (qrErr) {
      logger.debug(`[Health/Readiness] QR compatibility check skipped: ${qrErr.message}`);
    }
  }

  let emailHealth = { status: 'UP' };
  try {
    const { getEmailServiceHealth } = await import('../services/emailProvider.js');
    emailHealth = getEmailServiceHealth();
  } catch (emailErr) {
    logger.debug(`[Health/Readiness] Email health check skipped: ${emailErr.message}`);
  }

  const isProduction = (process.env.NODE_ENV || '').toLowerCase() === 'production';
  const isEmailPassing = isProduction ? (emailHealth.status === 'UP') : true;

  const isReady = dbHealth.status === 'UP' && cacheHealth.status === 'UP' && storageHealth.status === 'UP' && qrHealth.status === 'UP' && isEmailPassing;
  const statusCode = isReady ? 200 : 503;

  res.status(statusCode).json({
    status: isReady ? 'UP' : 'DOWN',
    platformVersion: PLATFORM_VERSION,
    applicationVersion: APPLICATION_VERSION,
    uptimeSec: process.uptime(),
    components: {
      database: dbHealth,
      cache: { status: cacheHealth.status === 'UP' ? 'UP' : 'DOWN' },
      storage: { status: storageHealth.status === 'UP' ? 'UP' : 'DOWN' },
      qrCompatibility: qrHealth
    }
  });
};

router.get(['/ready', '/api/ready'], handleReadiness);

// 3. /health endpoint - Full diagnostics summary
export const handleDiagnostics = async (req, res) => {
  const dbHealth = await getDBHealth();
  
  let cacheHealth = { status: 'UP', latencyMs: 0, lastChecked: new Date().toISOString(), version: PLATFORM_VERSION, details: {} };
  let storageHealth = { status: 'UP', latencyMs: 0, lastChecked: new Date().toISOString(), version: PLATFORM_VERSION, details: {} };
  let jobsHealth = { status: 'UP', latencyMs: 0, lastChecked: new Date().toISOString(), version: PLATFORM_VERSION, details: {} };
  let schedulersHealth = { status: 'UP', count: 0, schedulers: [] };
  let emailHealth = { status: 'UP', configured: false, provider: 'none' };

  try {
    const { getEmailServiceHealth } = await import('../services/emailProvider.js');
    emailHealth = getEmailServiceHealth();
  } catch {}

  try {
    const cache = container.resolveCache();
    if (cache && typeof cache.health === 'function') cacheHealth = await cache.health();
  } catch {}

  try {
    const storage = container.resolveStorage();
    if (storage && typeof storage.health === 'function') storageHealth = await storage.health();
  } catch {}

  try {
    const jobs = container.resolveJobs();
    if (jobs && typeof jobs.health === 'function') jobsHealth = await jobs.health();
  } catch {}

  try {
    if (schedulerRegistry && typeof schedulerRegistry.health === 'function') {
      schedulersHealth = await schedulerRegistry.health();
    }
  } catch {}

  const overallStatus = (dbHealth.status === 'UP' && cacheHealth.status === 'UP' && storageHealth.status === 'UP' && schedulersHealth.status === 'UP') ? 'UP' : 'DOWN';

  let storageDiagnostics = { status: storageHealth.status === 'UP' ? 'UP' : 'DOWN' };
  try {
    const { getStorageHealthDiagnostics } = await import('../platform/storage/storageClientFactory.js');
    storageDiagnostics = { ...storageDiagnostics, ...getStorageHealthDiagnostics() };
  } catch {}

  res.status(200).json({
    status: overallStatus,
    platformVersion: PLATFORM_VERSION,
    applicationVersion: APPLICATION_VERSION,
    nodeVersion: NODE_VERSION,
    gitCommit: GIT_COMMIT,
    buildTime: BUILD_TIME,
    environment: ENVIRONMENT,
    uptimeSec: process.uptime(),
    components: {
      database: dbHealth,
      cache: { status: cacheHealth.status === 'UP' ? 'UP' : 'DOWN' },
      storage: storageDiagnostics,
      email: emailHealth,
      jobs: { status: jobsHealth.status === 'UP' ? 'UP' : 'DOWN' },
      schedulers: { status: schedulersHealth.status === 'UP' ? 'UP' : 'DOWN', count: schedulersHealth.count || 0 }
    }
  });
};

router.get(['/health', '/health-check', '/api/health-check'], handleDiagnostics);

// 5. Verification Health Endpoint - Phase 3.6.8 Production Readiness & Phase 4E.3.5 QR Overflow
export const handleVerificationHealth = async (req, res) => {
  const diagnostics = getVerificationHealthDiagnostics();
  try {
    if (mongoose.connection && mongoose.connection.readyState === 1) {
      const qrStatus = await checkLegacyQrCompatibilityStatus();
      if (qrStatus && qrStatus.hasUnmigratedOverflow) {
        diagnostics.overallReadiness = 'NOT_READY';
        diagnostics.status = 'DOWN';
        diagnostics.qrCompatibility = {
          status: 'DOWN',
          compatibilityState: qrStatus.compatibilityState,
          unmigratedLeases: qrStatus.unmigratedLeases,
          fallbackBudget: qrStatus.fallbackBudget,
          overflowCount: qrStatus.overflowCount,
          diagnostic: 'Migration required: unmigrated leases exceed real-time fallback budget. Run batch migration.'
        };
      } else if (qrStatus) {
        diagnostics.qrCompatibility = {
          status: 'UP',
          compatibilityState: qrStatus.compatibilityState,
          unmigratedLeases: qrStatus.unmigratedLeases,
          fallbackBudget: qrStatus.fallbackBudget
        };
      }
    }
  } catch (e) {
    logger.debug('[VerificationHealth] QR status check skipped:', e.message);
  }
  const statusCode = diagnostics.overallReadiness === 'NOT_READY' ? 503 : 200;
  res.status(statusCode).json(diagnostics);
};

router.get('/api/health/verification', handleVerificationHealth);
router.get('/verification-health', handleVerificationHealth);

// 4. /metrics endpoint - Metrics placeholder (Reserved for Prometheus/Grafana)
router.get('/metrics', (req, res) => {
  res.status(200).send(`
# HELP http_requests_total Total number of HTTP requests.
# TYPE http_requests_total counter
http_requests_total{method="GET",handler="/health"} 1
  `);
});

export default router;
