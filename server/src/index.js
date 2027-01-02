const bootStart = Date.now();
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import helmet from 'helmet';
import { createServer } from 'http';
import fs from 'fs';
import mongoose from 'mongoose';
import connectDB, { sanitizeErrorMessage } from './config/database.js';
import config from './config/config.js';
import { corsOriginDelegate, parseTrustProxy, resolveTrustProxySetting } from './config/networkSecurity.js';
import logger from './utils/logger.js';
import { requestLogger, securityHeaders } from './middleware/common.js';
import { errorHandler, notFoundHandler } from './utils/errorHandling.js';
import { startCronJobs, stopCronJobs } from './schedulers/cronJobs.js';
import socketHandler, { closeSocketServer } from './socket/socketHandler.js';

// Routes
import authRoutes from './routes/authRoutes.js';
import userRoutes from './routes/userRoutes.js';
import tenantRoutes from './routes/tenantRoutes.js';
import propertyRoutes from './routes/propertyRoutes.js';
import leaseRoutes from './routes/leaseRoutes.js';
import leaseRenewalRoutes from './routes/leaseRenewalRoutes.js';
import paymentRoutes from './routes/paymentRoutes.js';
import autoPayRoutes from './routes/autoPayRoutes.js';
import messageRoutes from './routes/messageRoutes.js';
import maintenanceRoutes from './routes/maintenanceRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';
import v1NotificationRoutes from './routes/v1NotificationRoutes.js';
import analyticsRoutes from './routes/analyticsRoutes.js';
import bookingRoutes from './routes/bookingRoutes.js';
import reviewRoutes from './routes/reviewRoutes.js';
import feedbackRoutes from './routes/feedbackRoutes.js';
import offerRoutes from './routes/offerRoutes.js';
import stripeRoutes from './routes/stripeRoutes.js';
import stripeConnectRoutes from './routes/stripeConnectRoutes.js';
import subscriptionRoutes from './routes/subscriptionRoutes.js';
import payoutRoutes from './routes/payoutRoutes.js';
import propertyVisitRoutes from './routes/propertyVisitRoutes.js';
import fileRoutes from './routes/fileRoutes.js';
import billRoutes from './routes/billRoutes.js';
import technicianRoutes from './routes/technicianRoutes.js';
import workforceSchedulingRoutes from './routes/workforceSchedulingRoutes.js';
import assignmentRoutes from './routes/assignmentRoutes.js';
import leaseRenewalV1Routes from './modules/lease-renewal/routes.js';
import verificationRoutes from './routes/verificationRoutes.js';
import platformRoutes from './routes/platformRoutes.js';
import { handleStripeWebhook } from './controllers/stripeController.js';
import { handleStripeConnectWebhook } from './controllers/stripeConnectController.js';
import { resolveLegacyUploadAlias } from './controllers/fileController.js';
import { verifyEmailConfiguration } from './services/emailProvider.js';

// Platform Hardening Imports
import { validateEnv } from './platform/config/index.js';
import container from './platform/container.js';
import cacheProvider from './platform/cache/cacheProvider.js';
import jobDispatcher from './platform/jobs/jobDispatcher.js';
import storageProvider from './platform/storage/storageProvider.js';
import healthRoutes, { setShuttingDown } from './routes/healthRoutes.js';
import schedulerRoutes from './routes/schedulerRoutes.js';
import helmetConfig from './platform/security/helmetConfig.js';
import { registerLeaseRenewalSchedulers } from './modules/lease-renewal/schedulers/index.js';
import { subscribeNotificationListeners } from './modules/lease-renewal/notifications/notificationEventRegistry.js';
import v1ReminderRoutes from './routes/v1ReminderRoutes.js';
import v1ReportingRoutes from './modules/reporting/routes/v1ReportingRoutes.js';
import v1OperationsRoutes from './modules/operations/routes/v1OperationsRoutes.js';
import v1TelemetryRoutes from './routes/v1TelemetryRoutes.js';
import v1DashboardLayoutRoutes from './routes/v1DashboardLayoutRoutes.js';
import v1DashboardTemplateRoutes from './routes/v1DashboardTemplateRoutes.js';
import telemetryMiddleware from './platform/telemetry/telemetryMiddleware.js';
import exportWorker from './modules/reporting/workers/ExportWorker.js';
import scheduledReportScheduler from './modules/reporting/services/ScheduledReportScheduler.js';
import reminderEventSubscriber from './modules/reminders/events/reminderEventSubscriber.js';
import outboxWorker from './platform/events/outboxWorker.js';
import schedulerRegistry from './platform/scheduler/SchedulerRegistry.js';

const app = express();

// Reverse-Proxy Trust Configuration
const trustProxySetting = resolveTrustProxySetting(process.env);
app.set('trust proxy', trustProxySetting);

// Server Startup Lifecycle Pipeline
try {
  // 1. Validate Environment
  validateEnv();
  logger.info('Environment validation passed.');

  // 2. Register Providers
  container.register('cache', cacheProvider);
  container.register('jobs', jobDispatcher);
  container.register('storage', storageProvider);

  // 3. Initialize Providers
  await cacheProvider.initialize();
  await jobDispatcher.initialize();
  await storageProvider.initialize();

  // 4. Connect to database
  if (process.env.NODE_ENV !== 'test') {
    await connectDB();
    logger.info('Database connected successfully.');
  }



  // 5. Register all schedulers & notification event listeners
  if (process.env.NODE_ENV !== 'test') {
    registerLeaseRenewalSchedulers();
    subscribeNotificationListeners();
    reminderEventSubscriber.subscribe();
    outboxWorker.start();
    logger.info('Schedulers, outbox worker, and notification event listeners registered.');
  }

  // 6. Freeze Container (make read-only)
  Object.freeze(container);
  logger.info('Platform dependency container frozen.');

  // Verify Email API configuration
  verifyEmailConfiguration();
} catch (err) {
  logger.error(`CRITICAL BOOTSTRAP FAILURE: Server startup aborted. ${sanitizeErrorMessage(err)}`);
  process.exit(1);
}

// Middleware
app.use(helmetConfig);
app.use(compression());
app.use(cors({
  origin: (origin, callback) => corsOriginDelegate(origin, callback),
  credentials: true,
}));

// Stripe Webhook MUST be processed before express.json() parses the body!
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);
app.post('/api/stripe-connect/webhook', express.raw({ type: 'application/json' }), handleStripeConnectWebhook);

// Razorpay Webhook MUST preserve exact raw request bytes before express.json() parses the body!
app.use('/api/payments/webhook', express.raw({ type: '*/*' }), (req, res, next) => {
  if (Buffer.isBuffer(req.body) && req.body.length > 0) {
    req.rawBody = req.body;
  } else {
    req.rawBody = null;
  }
  next();
});

app.use(express.json({
  limit: '16mb',
  verify: (req, res, buf) => {
    if (!req.rawBody) {
      req.rawBody = buf;
    }
  }
}));
app.use(express.urlencoded({ limit: '16mb', extended: true }));

// Custom middleware
app.use(requestLogger);
app.use(telemetryMiddleware);
app.use(securityHeaders);

// DEPRECATED: /uploads alias — routes through centralized File Service for backward compatibility
// New uploads use /api/files/download/:fileId or /api/files/signed-url/:fileId
const uploadsPath = path.join(__dirname, '..', 'uploads');

// Centralized File Access & Legacy Uploads Alias Handling
app.get(/^\/+(?:uploads)\/+(properties|leases|invoices|chat|kyc|avatars|maintenance)\/+(.+)$/i, async (req, res, next) => {
  const category = req.params[0];
  const filename = req.params[1];
  
  req.params.category = category;
  req.params.filename = filename;

  return resolveLegacyUploadAlias(req, res, async () => {
    const PUBLIC_CATEGORIES = ['properties', 'reviews', 'avatars'];
    const isPublicCategory = PUBLIC_CATEGORIES.includes(category);
    const isPrivateDocumentPrefix = filename.startsWith('invoice_') || filename.startsWith('lease_');

    // Strict Fail-Closed Security: Private documents not tracked in FileMetadata must never be
    // served, dynamically regenerated, or leaked to unauthenticated callers via the legacy alias.
    if (!isPublicCategory || isPrivateDocumentPrefix) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Private file access requires permission headers or temporary signed tokens'
      });
    }

    // Public legacy asset fallback — strictly scoped to public categories with path containment
    const cleanFilename = path.basename(filename);
    const safeCategory = path.basename(category);
    let filePath;
    try {
      filePath = path.join(uploadsPath, safeCategory, cleanFilename);
      const relative = path.relative(uploadsPath, filePath);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        return res.status(400).json({ success: false, message: 'Invalid file path' });
      }
    } catch {
      return res.status(400).json({ success: false, message: 'Invalid file path' });
    }

    if (fs.existsSync(filePath)) {
      logger.info(`[Legacy Uploads Alias] Serving public asset from disk: ${filePath}`);
      return res.sendFile(filePath);
    }

    // Try MongoDB FileStorage binary backup strictly for public assets
    try {
      const FileStorage = mongoose.model('FileStorage');
      const storedFile = await FileStorage.findOne({ filename: cleanFilename });
      if (storedFile && PUBLIC_CATEGORIES.includes(storedFile.category || category)) {
        res.setHeader('Content-Type', storedFile.mimeType || 'application/octet-stream');
        return res.send(storedFile.data);
      }
    } catch (err) {
      logger.error(`[Legacy Uploads Alias] DB FileStorage lookup error for ${cleanFilename}:`, err);
    }

    return res.status(404).json({ success: false, message: 'File not found' });
  });
});

// Legacy static fallback strictly for public assets (properties, avatars, reviews)
// Never mount the entire uploads folder as static to prevent exposure of private folders
const PUBLIC_UPLOAD_CATEGORIES = ['properties', 'avatars', 'reviews'];
PUBLIC_UPLOAD_CATEGORIES.forEach((pubCat) => {
  const pubPath = path.join(uploadsPath, pubCat);
  if (fs.existsSync(pubPath)) {
    app.use(`/uploads/${pubCat}`, express.static(pubPath));
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.status(200).json({
    success: true,
    status: 'healthy',
    message: 'Server is running',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/', healthRoutes);
app.use('/api/tenants', tenantRoutes);
app.use('/api/properties', propertyRoutes);
app.use('/api/leases', leaseRoutes);
app.use('/api', leaseRenewalRoutes);
app.use('/api/v1/lease-renewals', leaseRenewalV1Routes);
app.use('/api/payments', paymentRoutes);
app.use('/api/autopay', autoPayRoutes);
app.use('/api/bills', billRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/maintenance', maintenanceRoutes);
app.use('/api/technicians', technicianRoutes);
app.use('/api/workforce', workforceSchedulingRoutes);
app.use('/api/v1/assignments', assignmentRoutes);
app.use('/api/assignments', assignmentRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/v1/notifications', v1NotificationRoutes);
app.use('/api/v1/reminders', v1ReminderRoutes);
app.use('/api/reminders', v1ReminderRoutes);
app.use('/api/v1/reports', v1ReportingRoutes);
app.use('/api/v1/reporting', v1ReportingRoutes);
app.use('/api/reports', v1ReportingRoutes);
app.use('/api/reporting', v1ReportingRoutes);
app.use('/api/v1/operations', v1OperationsRoutes);
app.use('/api/operations', v1OperationsRoutes);
app.use('/api/v1/telemetry', v1TelemetryRoutes);
app.use('/api/telemetry', v1TelemetryRoutes);
app.use('/api/v1/dashboard-layouts', v1DashboardLayoutRoutes);
app.use('/api/v1/dashboard-templates', v1DashboardTemplateRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/bookings', bookingRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/offers', offerRoutes);
app.use('/api/visits', propertyVisitRoutes);
app.use('/api/files', fileRoutes);
app.use('/api/verifications', verificationRoutes);
app.use('/api/verification', verificationRoutes);

// General auth-protected Stripe routes
app.use('/api/stripe', stripeRoutes);
app.use('/api/stripe-connect', stripeConnectRoutes);
app.use('/api/subscriptions', subscriptionRoutes);
app.use('/api/payouts', payoutRoutes);
app.use('/api/platform', platformRoutes);
app.use('/api/v1/schedulers', schedulerRoutes);

// 404 handler
app.use(notFoundHandler);

// Error handling middleware
app.use(errorHandler);

// Start Cron Workers & Platform Schedulers
if (process.env.NODE_ENV !== 'test') {
  startCronJobs();
  schedulerRegistry.register(scheduledReportScheduler);
  await schedulerRegistry.startAll();
  exportWorker.start();
  logger.info('Platform schedulers and background workers started.');
}

const httpServer = createServer(app);

// Initialize Socket.io
const io = socketHandler(httpServer);

const PORT = config.PORT || 5000;

// Track active connections for graceful socket closing
const activeConnections = new Set();
httpServer.on('connection', (conn) => {
  activeConnections.add(conn);
  conn.on('close', () => {
    activeConnections.delete(conn);
  });
});

if (process.env.NODE_ENV !== 'test') {
  httpServer.listen(PORT, async () => {
  const startupTime = ((Date.now() - bootStart) / 1000).toFixed(2);

  // Dynamic status check details
  const dbStatus = mongoose.connection.readyState === 1 ? '✓ Connected' : '✗ Disconnected';
  
  let cacheStatus = '✓ Ready';
  try { if (!container.resolveCache()) cacheStatus = '✗ Unavailable'; } catch { cacheStatus = '✗ Unavailable'; }

  let storageStatus = '✓ Ready';
  try { if (!container.resolveStorage()) storageStatus = '✗ Unavailable'; } catch { storageStatus = '✗ Unavailable'; }

  let emailStatus = '✓ Ready';
  try { if (!container.resolveEmail()) emailStatus = '✗ Unavailable'; } catch { emailStatus = '✗ Unavailable'; }

  let jobsStatus = '✓ Ready';
  try { if (!container.resolveJobs()) jobsStatus = '✗ Unavailable'; } catch { jobsStatus = '✗ Unavailable'; }

  // Expose versions
  const { PLATFORM_VERSION, APPLICATION_VERSION, NODE_VERSION, GIT_COMMIT } = await import('./platform/version.js');

  console.log(`
=========================================================
  Tenant Management SaaS Platform

  Application Version : ${APPLICATION_VERSION}
  Platform Version    : ${PLATFORM_VERSION}
  Environment         : ${config.APP_ENV || config.NODE_ENV}
  Node                : ${NODE_VERSION}
  Git Commit          : ${GIT_COMMIT}

  MongoDB             ${dbStatus}
  Cache               ${cacheStatus}
  Storage             ${storageStatus}
  Email               ${emailStatus}
  Jobs                ${jobsStatus}
  Events              ✓ Ready

  API                 Listening on port :${PORT}
  Startup Time        :${startupTime}s
=========================================================
  `);
});
}

// Stream and Log Flushing Utilities
export const flushStream = (stream, timeoutMs = 250) => {
  return new Promise((resolve) => {
    if (!stream || typeof stream.write !== 'function') {
      return resolve();
    }
    let finished = false;
    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        resolve();
      }
    }, timeoutMs);
    if (timer && timer.unref) timer.unref();

    try {
      if (typeof stream.uncork === 'function') {
        stream.uncork();
      }
      stream.write('', () => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          resolve();
        }
      });
    } catch {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        resolve();
      }
    }
  });
};

export const flushLogStreams = async (targetLogger = null, maxTimeoutMs = 500) => {
  try {
    if (targetLogger && typeof targetLogger.flush === 'function') {
      await Promise.race([
        Promise.resolve(targetLogger.flush()),
        new Promise((r) => setTimeout(r, maxTimeoutMs))
      ]);
    }
  } catch {}

  try {
    const streamTimeout = Math.min(250, maxTimeoutMs);
    await Promise.all([
      flushStream(process.stdout, streamTimeout),
      flushStream(process.stderr, streamTimeout)
    ]);
  } catch {}
};

// Idempotent Graceful Shutdown Sequence
let shuttingDown = false;
let activePendingOperations = null;

export const isShuttingDownState = () => shuttingDown;

export const getPendingShutdownOperations = () => {
  return activePendingOperations ? Array.from(activePendingOperations) : [];
};

export const resetShutdownState = () => {
  shuttingDown = false;
  activePendingOperations = null;
  setShuttingDown(false);
};

export const gracefulShutdown = async (signal = 'SIGTERM', options = {}) => {
  const targetLogger = options.logger || logger;
  const safeMsg = (err) => (sanitizeErrorMessage ? sanitizeErrorMessage(err) : (err?.message || String(err)));

  if (shuttingDown) {
    targetLogger.warn('Shutdown already in progress. Ignoring duplicate signal: ' + signal);
    return false;
  }
  shuttingDown = true;

  targetLogger.info('Received ' + signal + '. Starting graceful shutdown...');

  // Dependency injection for testability
  const targetServer = options.server !== undefined ? options.server : httpServer;
  const targetIo = options.io !== undefined ? options.io : io;
  const targetConnections = options.connections !== undefined ? options.connections : activeConnections;
  const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : parseInt(process.env.SHUTDOWN_TIMEOUT_MS || '10000', 10);
  const exitFn = options.exit || process.exit;
  const targetMongoose = options.mongoose || mongoose;
  const targetContainer = options.container || container;
  const targetRegistry = options.schedulerRegistry || schedulerRegistry;
  const targetOutbox = options.outboxWorker || outboxWorker;
  const targetExportWorker = options.exportWorker !== undefined ? options.exportWorker : exportWorker;
  const stopCronFn = options.stopCron || stopCronJobs;
  const setShuttingDownFn = options.setShuttingDown || setShuttingDown;

  // 1. Transition readiness state immediately so load balancers cease routing traffic
  try {
    setShuttingDownFn(true);
    targetLogger.info('Readiness state transitioned to DOWN (HTTP 503).');
  } catch (err) {
    targetLogger.error('Error transitioning readiness state: ' + safeMsg(err));
  }

  // 2. Stop scheduled cron jobs from triggering new executions and track in-flight runs
  const stopCronPromise = (async () => {
    try {
      const res = await stopCronFn();
      targetLogger.info('Scheduled cron jobs stopped successfully.');
      return res;
    } catch (err) {
      targetLogger.error('Error stopping cron jobs: ' + safeMsg(err));
      throw err;
    }
  })();

  // 3. Stop platform schedulers, outbox worker, and export worker
  const stopRegistryPromise = (async () => {
    try {
      if (targetRegistry && typeof targetRegistry.stopAll === 'function') {
        await targetRegistry.stopAll();
        targetLogger.info('Scheduler registry stopped.');
      }
    } catch (err) {
      targetLogger.error('Error stopping scheduler registry: ' + safeMsg(err));
      throw err;
    }
  })();

  const stopOutboxPromise = (async () => {
    try {
      if (targetOutbox && typeof targetOutbox.stop === 'function') {
        await targetOutbox.stop();
        targetLogger.info('Outbox worker stopped.');
      }
    } catch (err) {
      targetLogger.error('Error stopping outbox worker: ' + safeMsg(err));
      throw err;
    }
  })();

  const stopExportPromise = (async () => {
    try {
      if (targetExportWorker && typeof targetExportWorker.stop === 'function') {
        await targetExportWorker.stop();
        targetLogger.info('Export worker stopped.');
      }
    } catch (err) {
      targetLogger.error('Error stopping export worker: ' + safeMsg(err));
      throw err;
    }
  })();

  // 4. Disconnect and close Socket.IO cleanly
  const socketClosePromise = (async () => {
    try {
      if (targetIo) {
        await closeSocketServer(targetIo, targetLogger);
      }
    } catch (err) {
      targetLogger.error('Error closing Socket.IO server: ' + safeMsg(err));
      throw err;
    }
  })();

  // 5. Stop accepting new HTTP requests and close idle connections
  let serverClosePromise = Promise.resolve();
  if (targetServer && typeof targetServer.close === 'function') {
    serverClosePromise = new Promise((resolve) => {
      if (!targetServer.listening && targetServer.listening !== undefined) {
        return resolve();
      }
      targetServer.close((err) => {
        if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') {
          targetLogger.error('Error closing HTTP server: ' + safeMsg(err));
        } else {
          targetLogger.info('HTTP server closed. No longer accepting new connections.');
        }
        resolve();
      });
    });
  }

  // Close idle keep-alive connections (Node 18.2+) without interrupting in-flight requests
  if (targetServer && typeof targetServer.closeIdleConnections === 'function') {
    try {
      targetServer.closeIdleConnections();
      targetLogger.info('Closed idle HTTP keep-alive connections.');
    } catch (err) {
      targetLogger.warn('Warning closing idle connections: ' + safeMsg(err));
    }
  }

  // 6. Bounded drain period for in-flight requests, background workers, and schedulers
  let timedOut = false;
  let timeoutTimer = null;
  let checkInterval = null;

  const connectionDrainPromise = new Promise((resolve) => {
    if (!targetConnections || targetConnections.size === 0) {
      return resolve('drained');
    }

    checkInterval = setInterval(() => {
      if (!targetConnections || targetConnections.size === 0) {
        if (checkInterval) clearInterval(checkInterval);
        resolve('drained');
      }
    }, 20);
    if (checkInterval && checkInterval.unref) checkInterval.unref();
  });

  const timeoutPromise = new Promise((resolve) => {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      resolve('timeout');
    }, timeoutMs);
    if (timeoutTimer && timeoutTimer.unref) timeoutTimer.unref();
  });

  const pendingOperations = new Set([
    'cron',
    'schedulerRegistry',
    'outboxWorker',
    'exportWorker',
    'socketIo',
    'httpServer',
    'httpConnections'
  ]);
  activePendingOperations = pendingOperations;

  // Attach catch and finally handlers so late rejections do not trigger unhandledRejection
  // and operations are only removed once their underlying promise settles.
  stopCronPromise.catch(() => {}).finally(() => pendingOperations.delete('cron'));
  stopRegistryPromise.catch(() => {}).finally(() => pendingOperations.delete('schedulerRegistry'));
  stopOutboxPromise.catch(() => {}).finally(() => pendingOperations.delete('outboxWorker'));
  stopExportPromise.catch(() => {}).finally(() => pendingOperations.delete('exportWorker'));
  socketClosePromise.catch(() => {}).finally(() => pendingOperations.delete('socketIo'));
  serverClosePromise.catch(() => {}).finally(() => pendingOperations.delete('httpServer'));
  connectionDrainPromise.catch(() => {}).finally(() => pendingOperations.delete('httpConnections'));

  const allDrainsPromise = Promise.all([
    stopCronPromise.catch(() => {}),
    stopRegistryPromise.catch(() => {}),
    stopOutboxPromise.catch(() => {}),
    stopExportPromise.catch(() => {}),
    socketClosePromise.catch(() => {}),
    serverClosePromise.catch(() => {}),
    connectionDrainPromise.catch(() => {})
  ]);

  const drainResult = await Promise.race([allDrainsPromise, timeoutPromise]);
  if (checkInterval) clearInterval(checkInterval);
  if (timeoutTimer) clearTimeout(timeoutTimer);

  const DB_DEPENDENT_WORKERS = new Set(['cron', 'schedulerRegistry', 'outboxWorker', 'exportWorker']);

  // Outcome 2: Shared deadline expired before all operations settled
  if (drainResult === 'timeout' || timedOut) {
    timedOut = true;
    const snapshotPending = Array.from(pendingOperations);
    const remainingCount = targetConnections ? targetConnections.size : 0;
    targetLogger.warn(
      'Graceful shutdown drain period (' + timeoutMs + 'ms) elapsed. Force-closing ' + remainingCount + ' remaining connection(s).'
    );
    if (snapshotPending.length > 0) {
      targetLogger.warn('Incomplete operations on timeout: ' + snapshotPending.join(', '));
    }

    let forceClosedConnections = false;
    if (targetConnections && remainingCount > 0) {
      forceClosedConnections = true;
      for (const conn of targetConnections) {
        try {
          if (conn && typeof conn.destroy === 'function') {
            conn.destroy();
          }
        } catch {}
      }
    }
    targetLogger.warn('Graceful shutdown incomplete: grace period expired before all active operations finished.');

    // Check if any database-dependent background operation remains unresolved
    const pendingDbOps = snapshotPending.filter((op) => DB_DEPENDENT_WORKERS.has(op));
    const mongoDisconnectionSkipped = true;

    if (pendingDbOps.length > 0) {
      targetLogger.warn(
        'Skipping MongoDB disconnection because database-dependent operations are still executing: ' +
          pendingDbOps.join(', ')
      );
    } else {
      targetLogger.warn(
        'Skipping MongoDB disconnection because shutdown timed out and active handlers or connections may still be executing: ' +
          (snapshotPending.length > 0 ? snapshotPending.join(', ') : 'unknown')
      );
    }

    // Outcome 2 logging: Never log success on timeout path
    targetLogger.warn('Graceful shutdown incomplete: deadline exceeded. MongoDB disconnection skipped.');
    targetLogger.warn(
      `Graceful shutdown incomplete: deadline exceeded. Exit code: 1. ` +
        `Pending operations: ${snapshotPending.length > 0 ? snapshotPending.join(', ') : 'none'}. ` +
        `Force-closed connections: ${forceClosedConnections ? 'yes' : 'no'}. ` +
        `MongoDB disconnection skipped: yes.`
    );

    // Bounded log flushing before forced process termination
    await flushLogStreams(targetLogger, 500);

    if (typeof exitFn === 'function') {
      exitFn(1);
    }
    return true;
  }

  // Outcome 1: All operations drained successfully before deadline
  targetLogger.info('All in-flight requests and connections drained successfully.');

  // 7. Shutdown platform providers in sequence
  try {
    let shouldResolveEmail = true;
    if (targetContainer && targetContainer.keys && typeof targetContainer.keys === 'function') {
      shouldResolveEmail = targetContainer.keys().includes('email');
    }
    if (shouldResolveEmail && targetContainer && typeof targetContainer.resolveEmail === 'function') {
      try {
        const email = targetContainer.resolveEmail();
        if (email && typeof email.shutdown === 'function') await email.shutdown();
      } catch (resolveErr) {
        if (!resolveErr.message || !resolveErr.message.includes('not registered')) {
          throw resolveErr;
        }
      }
    }
  } catch (err) {
    targetLogger.error('Error shutting down email provider: ' + safeMsg(err));
  }

  try {
    const cache = targetContainer && targetContainer.resolveCache ? targetContainer.resolveCache() : null;
    if (cache && typeof cache.shutdown === 'function') await cache.shutdown();
  } catch (err) {
    targetLogger.error('Error shutting down cache provider: ' + safeMsg(err));
  }

  try {
    const storage = targetContainer && targetContainer.resolveStorage ? targetContainer.resolveStorage() : null;
    if (storage && typeof storage.shutdown === 'function') await storage.shutdown();
  } catch (err) {
    targetLogger.error('Error shutting down storage provider: ' + safeMsg(err));
  }

  try {
    const jobs = targetContainer && targetContainer.resolveJobs ? targetContainer.resolveJobs() : null;
    if (jobs && typeof jobs.shutdown === 'function') await jobs.shutdown();
  } catch (err) {
    targetLogger.error('Error shutting down jobs provider: ' + safeMsg(err));
  }

  // 8. Disconnect from database (MongoDB) safely
  try {
    if (targetMongoose && targetMongoose.connection && targetMongoose.connection.readyState !== 0) {
      await targetMongoose.disconnect();
      targetLogger.info('Database connection closed safely.');
    }
  } catch (err) {
    targetLogger.error('Error closing database connection: ' + safeMsg(err));
  }

  targetLogger.info('Graceful shutdown completed successfully.');

  // Bounded log flushing before normal exit
  await flushLogStreams(targetLogger, 250);

  if (typeof exitFn === 'function') {
    exitFn(0);
  }
  return true;
};

if (process.env.NODE_ENV !== 'test') {
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  process.on('unhandledRejection', (err) => {
    logger.error('Unhandled Rejection: ' + (err.message || err));
    process.exit(1);
  });

  process.on('uncaughtException', (err) => {
    logger.error('Uncaught Exception: ' + (err.message || err));
    process.exit(1);
  });
}

export { httpServer, io, activeConnections };
export default app;
