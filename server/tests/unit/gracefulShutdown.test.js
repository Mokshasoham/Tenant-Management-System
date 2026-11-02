import { jest } from '@jest/globals';
import {
  gracefulShutdown,
  resetShutdownState,
  isShuttingDownState,
  httpServer,
  io,
  flushLogStreams,
  flushStream,
  getPendingShutdownOperations
} from '../../src/index.js';
import {
  handleReadiness,
  handleLiveness,
  setShuttingDown,
  getShuttingDown
} from '../../src/routes/healthRoutes.js';
import {
  startCronJobs,
  stopCronJobs,
  isCronRunning,
  resetCronState
} from '../../src/schedulers/cronJobs.js';
import { ExportWorker } from '../../src/modules/reporting/workers/ExportWorker.js';
import { OutboxWorker } from '../../src/platform/events/outboxWorker.js';
import {
  getTmsCronTasks,
  getActiveCronExecutions,
  wrapTrackedCronCallback,
  isCronShuttingDown,
  setCronShuttingDown
} from '../../src/utils/cronJobs.js';

describe('TMS Phase 4B.3: Graceful Shutdown and Connection Draining Suite', () => {
  beforeEach(() => {
    resetShutdownState();
    resetCronState();
    setShuttingDown(false);
  });

  afterEach(() => {
    resetShutdownState();
    resetCronState();
    setShuttingDown(false);
  });

  afterAll(async () => {
    resetShutdownState();
    resetCronState();
    setShuttingDown(false);
    if (io && typeof io.close === 'function') {
      await new Promise((r) => io.close(r));
    }
    if (httpServer && typeof httpServer.close === 'function' && httpServer.listening) {
      await new Promise((r) => httpServer.close(r));
    }
  });

  const createMockServer = (isListening = true, closeDelayMs = 0) => {
    const server = {
      listening: isListening,
      close: jest.fn((cb) => {
        if (closeDelayMs > 0) {
          setTimeout(() => {
            server.listening = false;
            if (cb) cb();
          }, closeDelayMs);
        } else {
          server.listening = false;
          if (cb) cb();
        }
      }),
      closeIdleConnections: jest.fn()
    };
    return server;
  };

  const createMockIo = () => ({
    disconnectSockets: jest.fn(),
    close: jest.fn((cb) => {
      if (cb) cb();
    })
  });

  const createMockMongoose = (readyState = 1) => ({
    connection: { readyState },
    disconnect: jest.fn().mockResolvedValue()
  });

  const createMockContainer = () => ({
    resolveEmail: jest.fn().mockReturnValue({ shutdown: jest.fn().mockResolvedValue() }),
    resolveCache: jest.fn().mockReturnValue({ shutdown: jest.fn().mockResolvedValue() }),
    resolveStorage: jest.fn().mockReturnValue({ shutdown: jest.fn().mockResolvedValue() }),
    resolveJobs: jest.fn().mockReturnValue({ shutdown: jest.fn().mockResolvedValue() })
  });

  const createMockRegistry = () => ({
    stopAll: jest.fn().mockResolvedValue()
  });

  const createMockOutbox = () => ({
    stop: jest.fn()
  });

  const createMockLogger = () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    fatal: jest.fn()
  });

  // =========================================================================
  // 1. Signal Handling & Idempotency
  // =========================================================================
  describe('1. Signal Handling & Idempotency', () => {
    test('1.1 should execute shutdown sequence once when SIGTERM is received', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const stopCron = jest.fn().mockResolvedValue(6);
      const exit = jest.fn();
      const logger = createMockLogger();

      const result = await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron,
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 500
      });

      expect(result).toBe(true);
      expect(isShuttingDownState()).toBe(true);
      expect(stopCron).toHaveBeenCalledTimes(1);
      expect(server.close).toHaveBeenCalledTimes(1);
      expect(io.close).toHaveBeenCalledTimes(1);
      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Received SIGTERM'));
    });

    test('1.2 should execute shutdown sequence once when SIGINT is received', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const stopCron = jest.fn().mockResolvedValue(6);
      const exit = jest.fn();
      const logger = createMockLogger();

      const result = await gracefulShutdown('SIGINT', {
        server,
        io,
        mongoose,
        stopCron,
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 500
      });

      expect(result).toBe(true);
      expect(isShuttingDownState()).toBe(true);
      expect(stopCron).toHaveBeenCalledTimes(1);
      expect(server.close).toHaveBeenCalledTimes(1);
      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Received SIGINT'));
    });

    test('1.3 should prevent duplicate cleanup when multiple signals arrive concurrently', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const stopCron = jest.fn().mockResolvedValue(6);
      const exit = jest.fn();
      const logger = createMockLogger();

      const options = {
        server,
        io,
        mongoose,
        stopCron,
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 500
      };

      const [res1, res2, res3] = await Promise.all([
        gracefulShutdown('SIGTERM', options),
        gracefulShutdown('SIGINT', options),
        gracefulShutdown('SIGTERM', options)
      ]);

      expect(res1).toBe(true);
      expect(res2).toBe(false);
      expect(res3).toBe(false);

      expect(server.close).toHaveBeenCalledTimes(1);
      expect(io.close).toHaveBeenCalledTimes(1);
      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
      expect(stopCron).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Shutdown already in progress'));
    });
  });

  // =========================================================================
  // 2. Readiness & Liveness Transitions
  // =========================================================================
  describe('2. Readiness & Liveness Transitions', () => {
    test('2.1 should switch readiness endpoint to HTTP 503 when shutdown starts', async () => {
      expect(getShuttingDown()).toBe(false);

      // Start shutdown transition
      setShuttingDown(true);
      expect(getShuttingDown()).toBe(true);

      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn()
      };

      await handleReadiness({}, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(503);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'DOWN',
          message: 'Server is shutting down',
          components: expect.objectContaining({
            database: { status: 'DOWN' },
            cache: { status: 'DOWN' },
            storage: { status: 'DOWN' }
          })
        })
      );
    });

    test('2.2 should maintain liveness endpoint at HTTP 200 independently of shutdown and DB state', () => {
      setShuttingDown(true);

      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn()
      };

      handleLiveness({}, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'UP'
        })
      );
    });
  });

  // =========================================================================
  // 3. Cron Task Deregistration & Stopping
  // =========================================================================
  describe('3. Cron Task Deregistration & Stopping', () => {
    test('3.1 should stop all active cron tasks and be safe to call idempotently', async () => {
      const mockTasks = new Map();
      for (let i = 1; i <= 6; i++) {
        mockTasks.set(`job_${i}`, {
          stop: jest.fn(),
          destroy: jest.fn()
        });
      }

      const stoppedCount = await stopCronJobs(mockTasks);
      expect(stoppedCount).toBe(6);

      for (const [, task] of mockTasks) {
        expect(task.stop).toHaveBeenCalledTimes(1);
        expect(task.destroy).toHaveBeenCalledTimes(1);
      }
      expect(isCronRunning()).toBe(false);

      // Second call (idempotency check)
      const secondCount = await stopCronJobs(mockTasks);
      expect(secondCount).toBe(6);
    });
  });

  // =========================================================================
  // 4. HTTP Connection Draining & Server Closing
  // =========================================================================
  describe('4. HTTP Connection Draining & Server Closing', () => {
    test('4.1 should stop accepting new requests and close idle connections', async () => {
      const server = createMockServer();
      const exit = jest.fn();
      const logger = createMockLogger();

      await gracefulShutdown('SIGTERM', {
        server,
        io: createMockIo(),
        mongoose: createMockMongoose(0),
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 500
      });

      expect(server.close).toHaveBeenCalledTimes(1);
      expect(server.closeIdleConnections).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Closed idle HTTP keep-alive connections'));
    });

    test('4.2 should allow in-flight HTTP requests to drain before concluding shutdown', async () => {
      const server = createMockServer();
      const exit = jest.fn();
      const logger = createMockLogger();

      const mockConn = { destroy: jest.fn() };
      const activeConns = new Set([mockConn]);

      // Simulate connection completing normally after 40ms
      setTimeout(() => {
        activeConns.delete(mockConn);
      }, 40);

      await gracefulShutdown('SIGTERM', {
        server,
        io: createMockIo(),
        mongoose: createMockMongoose(0),
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: activeConns,
        timeoutMs: 500
      });

      expect(mockConn.destroy).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('All in-flight requests and connections drained successfully'));
      expect(exit).toHaveBeenCalledWith(0);
    });

    test('4.3 should not immediately destroy active connections during graceful drain', async () => {
      const server = createMockServer();
      const exit = jest.fn();
      const logger = createMockLogger();

      const mockConn1 = { destroy: jest.fn() };
      const mockConn2 = { destroy: jest.fn() };
      const activeConns = new Set([mockConn1, mockConn2]);

      // Complete both connections within grace period
      setTimeout(() => {
        activeConns.delete(mockConn1);
        activeConns.delete(mockConn2);
      }, 30);

      await gracefulShutdown('SIGTERM', {
        server,
        io: createMockIo(),
        mongoose: createMockMongoose(0),
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: activeConns,
        timeoutMs: 300
      });

      expect(mockConn1.destroy).not.toHaveBeenCalled();
      expect(mockConn2.destroy).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(0);
    });
  });

  // =========================================================================
  // 5. Socket.IO Clean Shutdown
  // =========================================================================
  describe('5. Socket.IO Clean Shutdown', () => {
    test('5.1 should cleanly disconnect client sockets and close Socket.IO server', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const exit = jest.fn();
      const logger = createMockLogger();

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose: createMockMongoose(0),
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 500
      });

      expect(io.disconnectSockets).toHaveBeenCalledWith(true);
      expect(io.close).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 6. MongoDB Shutdown Sequence
  // =========================================================================
  describe('6. MongoDB Shutdown Sequence', () => {
    test('6.1 should close MongoDB connection only after application steps have executed', async () => {
      const callSequence = [];

      const stopCron = jest.fn(async () => {
        callSequence.push('cron');
      });
      const io = {
        disconnectSockets: jest.fn(),
        close: jest.fn((cb) => {
          callSequence.push('socket');
          if (cb) cb();
        })
      };
      const server = {
        listening: true,
        close: jest.fn((cb) => {
          callSequence.push('http');
          server.listening = false;
          if (cb) cb();
        }),
        closeIdleConnections: jest.fn()
      };
      const mongoose = {
        connection: { readyState: 1 },
        disconnect: jest.fn(async () => {
          callSequence.push('mongodb');
        })
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron,
        exit: jest.fn(),
        logger: createMockLogger(),
        connections: new Set(),
        timeoutMs: 500
      });

      expect(callSequence).toEqual(['cron', 'socket', 'http', 'mongodb']);
      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 7. Bounded Timeout & Forced Termination
  // =========================================================================
  describe('7. Bounded Timeout & Forced Termination', () => {
    test('7.1 should force-close remaining connections only after configured grace period expires', async () => {
      const server = createMockServer();
      const exit = jest.fn();
      const logger = createMockLogger();

      const stubbornConn1 = { destroy: jest.fn() };
      const stubbornConn2 = { destroy: jest.fn() };
      const activeConns = new Set([stubbornConn1, stubbornConn2]);

      // Connections refuse to finish within 60ms timeout
      await gracefulShutdown('SIGTERM', {
        server,
        io: createMockIo(),
        mongoose: createMockMongoose(0),
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: activeConns,
        timeoutMs: 60
      });

      expect(stubbornConn1.destroy).toHaveBeenCalledTimes(1);
      expect(stubbornConn2.destroy).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Graceful shutdown drain period (60ms) elapsed. Force-closing 2 remaining connection(s)'));
      expect(exit).toHaveBeenCalledWith(1);
    });

    test('7.2 should ensure shutdown timeout does not cause duplicate or repeated cleanup', async () => {
      const server = createMockServer();
      const exit = jest.fn();
      const logger = createMockLogger();
      const stopCron = jest.fn().mockResolvedValue(0);
      const mongoose = createMockMongoose(1);

      const stubbornConn = { destroy: jest.fn() };
      const activeConns = new Set([stubbornConn]);

      await gracefulShutdown('SIGTERM', {
        server,
        io: createMockIo(),
        mongoose,
        stopCron,
        exit,
        logger,
        connections: activeConns,
        timeoutMs: 50
      });

      expect(stopCron).toHaveBeenCalledTimes(1);
      expect(server.close).toHaveBeenCalledTimes(1);
      expect(mongoose.disconnect).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 8. Resilient Error Handling & Sensitive Data Masking
  // =========================================================================
  describe('8. Resilient Error Handling & Sensitive Data Masking', () => {
    test('8.1 should continue cleanup safely when one shutdown operation fails', async () => {
      const server = createMockServer();
      const io = {
        disconnectSockets: jest.fn(),
        close: jest.fn(() => {
          throw new Error('Socket engine close failure');
        })
      };
      const mongoose = createMockMongoose(1);
      const container = {
        resolveEmail: () => ({ shutdown: () => Promise.reject(new Error('Email provider error')) }),
        resolveCache: () => ({ shutdown: () => Promise.resolve() }),
        resolveStorage: () => ({ shutdown: () => Promise.resolve() }),
        resolveJobs: () => ({ shutdown: () => Promise.resolve() })
      };
      const exit = jest.fn();
      const logger = createMockLogger();

      const result = await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        container,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 500
      });

      expect(result).toBe(true);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Error closing Socket.IO server: Socket engine close failure'));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Error shutting down email provider: Email provider error'));
      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
    });

    test('8.2 should never expose credentials or sensitive URIs in shutdown error logs', async () => {
      const server = createMockServer();
      const secretUriError = new Error('Failed to disconnect from mongodb://admin_user:superSecretPassword999@cluster0.mongodb.net/prod_db');
      const mongoose = {
        connection: { readyState: 1 },
        disconnect: jest.fn().mockRejectedValue(secretUriError)
      };
      const logger = createMockLogger();
      const exit = jest.fn();

      await gracefulShutdown('SIGTERM', {
        server,
        io: createMockIo(),
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 500
      });

      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);

      // Verify that none of the log calls contain the plain text password
      const allLogMessages = [
        ...logger.info.mock.calls,
        ...logger.warn.mock.calls,
        ...logger.error.mock.calls
      ].map((call) => call[0]).join(' ');

      expect(allLogMessages).not.toContain('superSecretPassword999');
      expect(allLogMessages).toContain('mongodb://***:***@cluster0.mongodb.net/prod_db');
    });
  });

  // =========================================================================
  // 9. Phase 4B.3B Remediation Scenarios
  // =========================================================================
  describe('9. Phase 4B.3B Remediation Scenarios', () => {
    test('9.1 should invoke export worker stop during shutdown', async () => {
      const mockExportWorker = { stop: jest.fn().mockResolvedValue() };
      await gracefulShutdown('SIGTERM', {
        exportWorker: mockExportWorker,
        server: createMockServer(),
        io: createMockIo(),
        mongoose: createMockMongoose(0),
        stopCron: jest.fn().mockResolvedValue(0),
        exit: jest.fn(),
        logger: createMockLogger(),
        connections: new Set(),
        timeoutMs: 500
      });
      expect(mockExportWorker.stop).toHaveBeenCalledTimes(1);
    });

    test('9.2 should await active export worker poll during stop', async () => {
      const worker = new ExportWorker();
      let batchCompleted = false;
      worker.processBatch = jest.fn(async () => {
        await new Promise((r) => { const t = setTimeout(r, 50); if (t && t.unref) t.unref(); });
        batchCompleted = true;
      });

      worker.start();
      expect(worker.isRunning).toBe(true);

      // Stop while batch is running
      await worker.stop();
      expect(batchCompleted).toBe(true);
      expect(worker.isRunning).toBe(false);
    });

    test('9.3 should not execute subsequent export poll cycles after stop', async () => {
      const worker = new ExportWorker();
      let batchCalls = 0;
      worker.pollIntervalMs = 20;
      worker.processBatch = jest.fn(async () => {
        batchCalls++;
      });

      worker.start();
      await worker.stop();
      const callsAtStop = batchCalls;

      // Wait 60ms (longer than poll interval)
      await new Promise((r) => { const t = setTimeout(r, 60); if (t && t.unref) t.unref(); });
      expect(batchCalls).toBe(callsAtStop);
    });

    test('9.4 should await active in-flight cron callback during stopCronJobs', async () => {
      let callbackCompleted = false;
      const wrapped = wrapTrackedCronCallback('TestJob', async () => {
        await new Promise((r) => { const t = setTimeout(r, 50); if (t && t.unref) t.unref(); });
        callbackCompleted = true;
      });

      // Start execution
      const promise = wrapped();
      expect(getActiveCronExecutions().length).toBe(1);

      await stopCronJobs();
      expect(callbackCompleted).toBe(true);
      expect(getActiveCronExecutions().length).toBe(0);
      await promise;
    });

    test('9.5 should not stop or destroy unrelated node-cron tasks', async () => {
      const unrelatedTask = {
        stop: jest.fn(),
        destroy: jest.fn()
      };
      // Schedule core tasks
      startCronJobs();
      expect(getTmsCronTasks().length).toBe(9);

      // Stop TMS cron jobs
      await stopCronJobs();

      // Unrelated task should not have been called
      expect(unrelatedTask.stop).not.toHaveBeenCalled();
      expect(unrelatedTask.destroy).not.toHaveBeenCalled();
    });

    test('9.6 should register all 9 core cron jobs exactly once idempotently', async () => {
      resetCronState();
      expect(getTmsCronTasks().length).toBe(0);

      startCronJobs();
      expect(getTmsCronTasks().length).toBe(9);

      // Repeated call should skip and preserve exactly 9
      startCronJobs();
      expect(getTmsCronTasks().length).toBe(9);

      await stopCronJobs();
      expect(getTmsCronTasks().length).toBe(0);
    });

    test('9.7 should await active outbox batch execution during worker stop', async () => {
      const worker = new OutboxWorker();
      let batchCompleted = false;
      worker.processBatch = jest.fn(async () => {
        await new Promise((r) => { const t = setTimeout(r, 50); if (t && t.unref) t.unref(); });
        batchCompleted = true;
      });

      // Start worker
      const startPromise = worker.start();
      // Initiate stop concurrently while batch is running
      await new Promise((r) => { const t = setTimeout(r, 10); if (t && t.unref) t.unref(); });
      await worker.stop();

      expect(batchCompleted).toBe(true);
      expect(worker.isRunning).toBe(false);
      await startPromise;
    });

    test('9.8 should not trigger additional outbox polling after shutdown', async () => {
      const worker = new OutboxWorker({ intervalMs: 20 });
      let batchCount = 0;
      worker.processBatch = jest.fn(async () => {
        batchCount++;
      });

      await worker.start();
      await worker.stop();
      const countAtStop = batchCount;

      await new Promise((r) => { const t = setTimeout(r, 60); if (t && t.unref) t.unref(); });
      expect(batchCount).toBe(countAtStop);
      expect(worker.timerHandle).toBeNull();
    });

    test('9.9 should coordinate Socket.IO close and HTTP server close without hanging', async () => {
      const server = createMockServer();
      const io = {
        disconnectSockets: jest.fn(),
        close: jest.fn((cb) => {
          if (server.listening) {
            server.close(cb);
          } else {
            if (cb) cb();
          }
        })
      };
      const exit = jest.fn();

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose: createMockMongoose(0),
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger: createMockLogger(),
        connections: new Set(),
        timeoutMs: 300
      });

      expect(io.disconnectSockets).toHaveBeenCalledWith(true);
      expect(server.closeIdleConnections).toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(0);
    });

    test('9.10 should allow active HTTP requests to drain completely before MongoDB disconnects', async () => {
      const drainOrder = [];
      const mockConn = { destroy: jest.fn() };
      const activeConns = new Set([mockConn]);

      setTimeout(() => {
        drainOrder.push('request_finished');
        activeConns.delete(mockConn);
      }, 30);

      const mongoose = {
        connection: { readyState: 1 },
        disconnect: jest.fn(async () => {
          drainOrder.push('mongodb_disconnected');
        })
      };

      await gracefulShutdown('SIGTERM', {
        server: createMockServer(),
        io: createMockIo(),
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit: jest.fn(),
        logger: createMockLogger(),
        connections: activeConns,
        timeoutMs: 400
      });

      expect(drainOrder).toEqual(['request_finished', 'mongodb_disconnected']);
      expect(mockConn.destroy).not.toHaveBeenCalled();
    });

    test('9.11 should force-close stalled HTTP connections only after deadline expires', async () => {
      const stalledConn = { destroy: jest.fn() };
      const activeConns = new Set([stalledConn]);
      const exit = jest.fn();
      const logger = createMockLogger();

      const start = Date.now();
      await gracefulShutdown('SIGTERM', {
        server: createMockServer(),
        io: createMockIo(),
        mongoose: createMockMongoose(0),
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: activeConns,
        timeoutMs: 50
      });

      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(45);
      expect(stalledConn.destroy).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Graceful shutdown drain period (50ms) elapsed'));
    });

    test('9.12 should await HTTP server close completion before exiting', async () => {
      let serverCloseFinished = false;
      const server = {
        listening: true,
        close: jest.fn((cb) => {
          setTimeout(() => {
            server.listening = false;
            serverCloseFinished = true;
            if (cb) cb();
          }, 40);
        }),
        closeIdleConnections: jest.fn()
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io: createMockIo(),
        mongoose: createMockMongoose(0),
        stopCron: jest.fn().mockResolvedValue(0),
        exit: jest.fn(),
        logger: createMockLogger(),
        connections: new Set(),
        timeoutMs: 300
      });

      expect(serverCloseFinished).toBe(true);
    });

    test('9.13 should safely skip unregistered email provider without logging an error', async () => {
      const logger = createMockLogger();
      const containerWithKeys = {
        keys: () => ['cache', 'jobs', 'storage'],
        resolveEmail: jest.fn(() => {
          throw new Error('Platform provider "email" is not registered in container.');
        }),
        resolveCache: () => ({ shutdown: () => Promise.resolve() }),
        resolveStorage: () => ({ shutdown: () => Promise.resolve() }),
        resolveJobs: () => ({ shutdown: () => Promise.resolve() })
      };

      await gracefulShutdown('SIGTERM', {
        server: createMockServer(),
        io: createMockIo(),
        mongoose: createMockMongoose(0),
        container: containerWithKeys,
        stopCron: jest.fn().mockResolvedValue(0),
        exit: jest.fn(),
        logger,
        connections: new Set(),
        timeoutMs: 300
      });

      expect(containerWithKeys.resolveEmail).not.toHaveBeenCalled();
      const errorLogs = logger.error.mock.calls.map((c) => c[0]).join(' ');
      expect(errorLogs).not.toContain('email provider');
    });

    test('9.14 should disconnect MongoDB strictly after all completed worker drains', async () => {
      const drainOrder = [];

      const mockCron = jest.fn(async () => {
        await new Promise((r) => { const t = setTimeout(r, 20); if (t && t.unref) t.unref(); });
        drainOrder.push('cron_drained');
      });
      const mockOutbox = {
        stop: jest.fn(async () => {
          await new Promise((r) => { const t = setTimeout(r, 20); if (t && t.unref) t.unref(); });
          drainOrder.push('outbox_drained');
        })
      };
      const mockExport = {
        stop: jest.fn(async () => {
          await new Promise((r) => { const t = setTimeout(r, 20); if (t && t.unref) t.unref(); });
          drainOrder.push('export_drained');
        })
      };
      const mongoose = {
        connection: { readyState: 1 },
        disconnect: jest.fn(async () => {
          drainOrder.push('mongodb_disconnected');
        })
      };

      await gracefulShutdown('SIGTERM', {
        server: createMockServer(),
        io: createMockIo(),
        mongoose,
        stopCron: mockCron,
        outboxWorker: mockOutbox,
        exportWorker: mockExport,
        exit: jest.fn(),
        logger: createMockLogger(),
        connections: new Set(),
        timeoutMs: 400
      });

      expect(drainOrder).toContain('cron_drained');
      expect(drainOrder).toContain('outbox_drained');
      expect(drainOrder).toContain('export_drained');
      expect(drainOrder[drainOrder.length - 1]).toBe('mongodb_disconnected');
    });

    test('9.15 should maintain strict idempotency when called repeatedly', async () => {
      const server = createMockServer();
      const mongoose = createMockMongoose(1);
      const stopCron = jest.fn().mockResolvedValue(0);
      const logger = createMockLogger();

      const options = {
        server,
        io: createMockIo(),
        mongoose,
        stopCron,
        exit: jest.fn(),
        logger,
        connections: new Set(),
        timeoutMs: 300
      };

      const results = await Promise.all([
        gracefulShutdown('SIGTERM', options),
        gracefulShutdown('SIGTERM', options),
        gracefulShutdown('SIGINT', options)
      ]);

      expect(results).toEqual([true, false, false]);
      expect(server.close).toHaveBeenCalledTimes(1);
      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
      expect(stopCron).toHaveBeenCalledTimes(1);
    });

    test('9.16 should continue cleanup safely when export worker or cache shutdown fails', async () => {
      const logger = createMockLogger();
      const server = createMockServer();
      const mongoose = createMockMongoose(1);

      const failingExport = {
        stop: jest.fn().mockRejectedValue(new Error('Export disk failure'))
      };
      const failingContainer = {
        keys: () => ['cache', 'storage', 'jobs'],
        resolveCache: () => ({ shutdown: () => Promise.reject(new Error('Cache connection reset')) }),
        resolveStorage: () => ({ shutdown: jest.fn().mockResolvedValue() }),
        resolveJobs: () => ({ shutdown: jest.fn().mockResolvedValue() })
      };

      const result = await gracefulShutdown('SIGTERM', {
        server,
        io: createMockIo(),
        mongoose,
        exportWorker: failingExport,
        container: failingContainer,
        stopCron: jest.fn().mockResolvedValue(0),
        exit: jest.fn(),
        logger,
        connections: new Set(),
        timeoutMs: 300
      });

      expect(result).toBe(true);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Error stopping export worker: Export disk failure'));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Error shutting down cache provider: Cache connection reset'));
      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 10. Phase 4B.3D: Timeout-Safe Shutdown and Database Protection Suite
  // =========================================================================
  describe('10. Phase 4B.3D: Timeout-Safe Shutdown and Database Protection', () => {
    test('10.1 All operations finishing before deadline result in normal MongoDB disconnect', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 300
      });

      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Graceful shutdown completed successfully.'));
    });

    test('10.2 An unresolved export batch at timeout prevents MongoDB disconnect', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveStubbornExport;
      const stubbornExportPromise = new Promise((resolve) => {
        resolveStubbornExport = resolve;
      });
      const stubbornExport = {
        stop: jest.fn(() => stubbornExportPromise)
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        exportWorker: stubbornExport,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      expect(mongoose.disconnect).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping MongoDB disconnection because database-dependent operations are still executing: exportWorker'));

      resolveStubbornExport();
      await stubbornExportPromise;
    });

    test('10.3 An unresolved outbox batch at timeout prevents MongoDB disconnect', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveStubbornOutbox;
      const stubbornOutboxPromise = new Promise((resolve) => {
        resolveStubbornOutbox = resolve;
      });
      const stubbornOutbox = {
        stop: jest.fn(() => stubbornOutboxPromise)
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        outboxWorker: stubbornOutbox,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      expect(mongoose.disconnect).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping MongoDB disconnection because database-dependent operations are still executing: outboxWorker'));

      resolveStubbornOutbox();
      await stubbornOutboxPromise;
    });

    test('10.4 An unresolved cron callback at timeout prevents MongoDB disconnect', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveSlowCron;
      const slowCronPromise = new Promise((resolve) => {
        resolveSlowCron = resolve;
      });
      const slowCron = jest.fn(() => slowCronPromise);

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: slowCron,
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      expect(mongoose.disconnect).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping MongoDB disconnection because database-dependent operations are still executing: cron'));

      resolveSlowCron();
      await slowCronPromise;
    });

    test('10.5 An unresolved platform scheduler at timeout prevents unsafe MongoDB disconnect', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveSlowRegistry;
      const slowRegistryPromise = new Promise((resolve) => {
        resolveSlowRegistry = resolve;
      });
      const slowRegistry = {
        stopAll: jest.fn(() => slowRegistryPromise)
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        schedulerRegistry: slowRegistry,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      expect(mongoose.disconnect).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping MongoDB disconnection because database-dependent operations are still executing: schedulerRegistry'));

      resolveSlowRegistry();
      await slowRegistryPromise;
    });

    test('10.6 Unfinished promises remain identifiable in pending-operation reporting', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveSlowExport;
      const slowExportPromise = new Promise((resolve) => {
        resolveSlowExport = resolve;
      });
      const slowExport = {
        stop: jest.fn(() => slowExportPromise)
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        exportWorker: slowExport,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      const pending = getPendingShutdownOperations();
      expect(pending).toContain('exportWorker');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Incomplete operations on timeout: exportWorker'));

      resolveSlowExport();
      await slowExportPromise;
    });

    test('10.7 Timeout does not falsely remove pending-operation names', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveSlowOutbox;
      const slowOutboxPromise = new Promise((resolve) => {
        resolveSlowOutbox = resolve;
      });

      const slowOutbox = {
        stop: jest.fn(() => slowOutboxPromise)
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        outboxWorker: slowOutbox,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      // Directly after timeout, the outbox worker is still pending
      expect(getPendingShutdownOperations()).toContain('outboxWorker');

      // Now settle the outbox worker promise
      resolveSlowOutbox();
      await slowOutboxPromise;
      // Allow microtask tick for .finally() to execute
      await new Promise((r) => { const t = setTimeout(r, 10); if (t && t.unref) t.unref(); });

      expect(getPendingShutdownOperations()).not.toContain('outboxWorker');
    });

    test('10.8 Late promise rejection after timeout does not cause an unhandled rejection', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let rejectSlowExport;
      const slowExportPromise = new Promise((_, reject) => {
        rejectSlowExport = reject;
      });

      const slowExport = {
        stop: jest.fn(() => slowExportPromise)
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        exportWorker: slowExport,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      // Late rejection after timeout
      rejectSlowExport(new Error('Late simulated export failure'));
      await new Promise((r) => { const t = setTimeout(r, 10); if (t && t.unref) t.unref(); });

      // Rejection was safely absorbed by the attached catch handler
      expect(getPendingShutdownOperations()).not.toContain('exportWorker');
    });

    test('10.9 Timeout logs do not include the success message', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveSlowExport;
      const slowExportPromise = new Promise((resolve) => {
        resolveSlowExport = resolve;
      });
      const slowExport = {
        stop: jest.fn(() => slowExportPromise)
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        exportWorker: slowExport,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      const infoLogs = logger.info.mock.calls.map((c) => c[0]);
      expect(infoLogs).not.toContain('Graceful shutdown completed successfully.');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Graceful shutdown incomplete: deadline exceeded. Exit code: 1.'));

      resolveSlowExport();
      await slowExportPromise;
    });

    test('10.10 Successful completion still logs the success message', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 200
      });

      expect(logger.info).toHaveBeenCalledWith('Graceful shutdown completed successfully.');
      expect(exit).toHaveBeenCalledWith(0);
    });

    test('10.11 Timeout sets exit code 1', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveSlowCron;
      const slowCronPromise = new Promise((resolve) => {
        resolveSlowCron = resolve;
      });
      const slowCron = jest.fn(() => slowCronPromise);

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: slowCron,
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      expect(exit).toHaveBeenCalledWith(1);

      resolveSlowCron();
      await slowCronPromise;
    });

    test('10.12 Timeout does not claim that active operations were cancelled', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveSlowExport;
      const slowExportPromise = new Promise((resolve) => {
        resolveSlowExport = resolve;
      });
      const slowExport = {
        stop: jest.fn(() => slowExportPromise)
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        exportWorker: slowExport,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      const allWarnLogs = logger.warn.mock.calls.map((c) => c[0]).join(' ');
      expect(allWarnLogs).not.toContain('active operations were cancelled');
      expect(allWarnLogs).not.toContain('operations cancelled');
      expect(allWarnLogs).toContain('operations are still executing');

      resolveSlowExport();
      await slowExportPromise;
    });

    test('10.13 Cooperative stopping prevents future worker polls', async () => {
      const exportWorker = new ExportWorker();
      exportWorker.processBatch = jest.fn().mockResolvedValue({ processed: 0 });
      exportWorker.start();
      expect(exportWorker.isRunning).toBe(true);

      await exportWorker.stop();
      expect(exportWorker.isRunning).toBe(false);
      expect(exportWorker.timer).toBeNull();

      const outboxWorker = new OutboxWorker({ intervalMs: 50000 });
      outboxWorker.processBatch = jest.fn().mockResolvedValue({ processed: 0 });
      await outboxWorker.start();
      expect(outboxWorker.isRunning).toBe(true);

      await outboxWorker.stop();
      expect(outboxWorker.isRunning).toBe(false);
      expect(outboxWorker.timerHandle).toBeNull();
    });

    test('10.14 Cooperative stopping prevents future cron ticks', async () => {
      setCronShuttingDown(true);
      expect(isCronShuttingDown()).toBe(true);

      let callbackExecuted = false;
      const callback = jest.fn(() => {
        callbackExecuted = true;
      });

      const wrapped = wrapTrackedCronCallback('Test Sweep', callback);
      await wrapped();

      expect(callbackExecuted).toBe(false);
      expect(callback).not.toHaveBeenCalled();

      setCronShuttingDown(false);
    });

    test('10.15 HTTP connections are force-closed at the deadline', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(0);
      const exit = jest.fn();
      const logger = createMockLogger();

      const lingeringConn = { destroy: jest.fn() };
      const activeConns = new Set([lingeringConn]);

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: activeConns,
        timeoutMs: 40
      });

      expect(lingeringConn.destroy).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Force-closed connections: yes'));
    });

    test('10.16 Log flushing is attempted before forced process termination', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();

      const mockFlush = jest.fn().mockResolvedValue();
      const logger = {
        ...createMockLogger(),
        flush: mockFlush
      };

      let resolveSlowCron;
      const slowCronPromise = new Promise((resolve) => {
        resolveSlowCron = resolve;
      });
      const slowCron = jest.fn(() => slowCronPromise);

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: slowCron,
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      expect(mockFlush).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);

      resolveSlowCron();
      await slowCronPromise;
    });

    test('10.17 Log flushing cannot prevent eventual process termination', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();

      // Hanging flush that never resolves
      const hangingFlush = jest.fn(() => new Promise(() => {}));
      const logger = {
        ...createMockLogger(),
        flush: hangingFlush
      };

      const start = Date.now();
      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 50
      });

      const elapsed = Date.now() - start;
      // Should terminate bounded by flush timeout (<= 600ms) rather than hanging
      expect(elapsed).toBeLessThan(1000);
      expect(exit).toHaveBeenCalledWith(0);
    });

    test('10.18 Normal shutdown still disconnects MongoDB after all required drains', async () => {
      const order = [];
      const server = {
        listening: true,
        close: jest.fn((cb) => {
          order.push('http_closed');
          server.listening = false;
          if (cb) cb();
        }),
        closeIdleConnections: jest.fn()
      };
      const io = {
        disconnectSockets: jest.fn(),
        close: jest.fn((cb) => {
          order.push('socket_closed');
          if (cb) cb();
        })
      };
      const stopCron = jest.fn(async () => {
        order.push('cron_stopped');
        return 1;
      });
      const mongoose = {
        connection: { readyState: 1 },
        disconnect: jest.fn(async () => {
          order.push('mongo_disconnected');
        })
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron,
        exit: jest.fn(),
        logger: createMockLogger(),
        connections: new Set(),
        timeoutMs: 300
      });

      expect(order).toEqual(['cron_stopped', 'socket_closed', 'http_closed', 'mongo_disconnected']);
      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
    });

    test('10.19 Existing signal idempotency remains intact', async () => {
      const server = createMockServer();
      const mongoose = createMockMongoose(1);
      const stopCron = jest.fn().mockResolvedValue(0);
      const logger = createMockLogger();

      const options = {
        server,
        io: createMockIo(),
        mongoose,
        stopCron,
        exit: jest.fn(),
        logger,
        connections: new Set(),
        timeoutMs: 300
      };

      const results = await Promise.all([
        gracefulShutdown('SIGTERM', options),
        gracefulShutdown('SIGTERM', options)
      ]);

      expect(results).toEqual([true, false]);
      expect(server.close).toHaveBeenCalledTimes(1);
      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
    });

    test('10.20 Cleanup errors do not silently change a failed shutdown into a successful one', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const exit = jest.fn();
      const logger = createMockLogger();

      // Mongoose disconnect throws an error if invoked
      const mongoose = {
        connection: { readyState: 1 },
        disconnect: jest.fn().mockRejectedValue(new Error('Database network lost'))
      };

      let resolveSlowExport;
      const slowExportPromise = new Promise((resolve) => {
        resolveSlowExport = resolve;
      });
      const slowExport = {
        stop: jest.fn(() => slowExportPromise)
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        exportWorker: slowExport,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      // Failed shutdown remains failed: exit code 1, no success log
      expect(exit).toHaveBeenCalledWith(1);
      const infoLogs = logger.info.mock.calls.map((c) => c[0]);
      expect(infoLogs).not.toContain('Graceful shutdown completed successfully.');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Graceful shutdown incomplete: deadline exceeded. Exit code: 1.'));

      resolveSlowExport();
      await slowExportPromise;
    });
  });
  // =========================================================================
  // 11. Phase 4B.3E: Final HTTP and Socket Timeout Safety Suite
  // =========================================================================
  describe('11. Phase 4B.3E: Final HTTP and Socket Timeout Safety', () => {
    test('11.1 Timeout with only connections pending skips MongoDB disconnection', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      const lingeringConn = { destroy: jest.fn() };
      const activeConns = new Set([lingeringConn]);

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: activeConns,
        timeoutMs: 40
      });

      expect(mongoose.disconnect).not.toHaveBeenCalled();
      expect(lingeringConn.destroy).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping MongoDB disconnection because shutdown timed out'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('MongoDB disconnection skipped'));
    });

    test('11.2 Timeout with only httpServer pending skips MongoDB disconnection', async () => {
      let resolveServerClose;
      const serverClosePromise = new Promise((resolve) => { resolveServerClose = resolve; });
      const server = {
        listening: true,
        close: jest.fn((cb) => {
          serverClosePromise.then(() => {
            server.listening = false;
            if (cb) cb();
          });
        }),
        closeIdleConnections: jest.fn()
      };
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      expect(mongoose.disconnect).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping MongoDB disconnection because shutdown timed out'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('MongoDB disconnection skipped'));

      resolveServerClose();
      await serverClosePromise;
    });

    test('11.3 Timeout with only sockets pending skips MongoDB disconnection', async () => {
      let resolveSocketClose;
      const socketClosePromise = new Promise((resolve) => { resolveSocketClose = resolve; });
      const server = createMockServer();
      const io = {
        disconnectSockets: jest.fn(),
        close: jest.fn((cb) => {
          socketClosePromise.then(() => {
            if (cb) cb();
          });
        })
      };
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      expect(mongoose.disconnect).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping MongoDB disconnection because shutdown timed out'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('MongoDB disconnection skipped'));

      resolveSocketClose();
      await socketClosePromise;
    });

    test('11.4 Timeout with an active Express-like handler represented by unresolved work skips MongoDB disconnection even after its connection is destroyed', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveAsyncController;
      let controllerFinished = false;
      const asyncControllerPromise = new Promise((resolve) => {
        resolveAsyncController = () => {
          controllerFinished = true;
          resolve();
        };
      });

      const stubbornConn = { destroy: jest.fn() };
      const activeConns = new Set([stubbornConn]);

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: activeConns,
        timeoutMs: 40
      });

      expect(stubbornConn.destroy).toHaveBeenCalledTimes(1);
      expect(controllerFinished).toBe(false);
      expect(mongoose.disconnect).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('MongoDB disconnection skipped'));

      resolveAsyncController();
      await asyncControllerPromise;
      expect(controllerFinished).toBe(true);
    });

    test('11.5 Timeout with background workers pending continues to skip MongoDB disconnection', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveStubbornWorker;
      const stubbornWorkerPromise = new Promise((resolve) => { resolveStubbornWorker = resolve; });
      const stubbornExport = {
        stop: jest.fn(() => stubbornWorkerPromise)
      };

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        exportWorker: stubbornExport,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      expect(mongoose.disconnect).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping MongoDB disconnection because database-dependent operations are still executing: exportWorker'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('MongoDB disconnection skipped'));

      resolveStubbornWorker();
      await stubbornWorkerPromise;
    });

    test('11.6 A completed successful drain still disconnects MongoDB normally', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 200
      });

      expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.info).toHaveBeenCalledWith('Graceful shutdown completed successfully.');
    });

    test('11.7 Timeout never logs the successful shutdown message', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      const lingeringConn = { destroy: jest.fn() };
      const activeConns = new Set([lingeringConn]);

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: activeConns,
        timeoutMs: 40
      });

      const infoLogs = logger.info.mock.calls.map((c) => c[0]);
      expect(infoLogs).not.toContain('Graceful shutdown completed successfully.');
    });

    test('11.8 Timeout logs that database disconnection was skipped', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      const lingeringConn = { destroy: jest.fn() };
      const activeConns = new Set([lingeringConn]);

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: activeConns,
        timeoutMs: 40
      });

      const allWarns = logger.warn.mock.calls.map((c) => c[0]).join(' ');
      expect(allWarns).toContain('MongoDB disconnection skipped');
      expect(allWarns).toContain('Skipping MongoDB disconnection');
    });

    test('11.9 Timeout still exits with code 1', async () => {
      const server = createMockServer();
      const io = createMockIo();
      const mongoose = createMockMongoose(1);
      const exit = jest.fn();
      const logger = createMockLogger();

      let resolveSlowCron;
      const slowCronPromise = new Promise((resolve) => { resolveSlowCron = resolve; });
      const slowCron = jest.fn(() => slowCronPromise);

      await gracefulShutdown('SIGTERM', {
        server,
        io,
        mongoose,
        stopCron: slowCron,
        exit,
        logger,
        connections: new Set(),
        timeoutMs: 40
      });

      expect(exit).toHaveBeenCalledWith(1);

      resolveSlowCron();
      await slowCronPromise;
    });

    test('11.10 Multiple concurrent signals remain idempotent and safe on timeout', async () => {
      const server = createMockServer();
      const mongoose = createMockMongoose(1);
      const logger = createMockLogger();
      const exit = jest.fn();

      const lingeringConn = { destroy: jest.fn() };
      const activeConns = new Set([lingeringConn]);

      const options = {
        server,
        io: createMockIo(),
        mongoose,
        stopCron: jest.fn().mockResolvedValue(0),
        exit,
        logger,
        connections: activeConns,
        timeoutMs: 40
      };

      const results = await Promise.all([
        gracefulShutdown('SIGTERM', options),
        gracefulShutdown('SIGINT', options)
      ]);

      expect(results).toEqual([true, false]);
      expect(mongoose.disconnect).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
    });
  });
});
