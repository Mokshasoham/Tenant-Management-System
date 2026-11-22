/**
 * server/src/modules/reporting/workers/ExportWorker.js
 *
 * Background Worker for Asynchronous Export Processing.
 * Reuses platform worker architecture, emits EventBus telemetry events,
 * calls ExportManager, and updates ExportJob progress.
 */

import exportQueue from '../queue/exportQueue.js';
import exportManager from '../exporters/ExportManager.js';
import reportService from '../services/ReportService.js';
import User from '../../../models/User.js';
import eventBus from '../../../platform/events/eventBus.js';
import logger from '../../../platform/logging/logger.js';
import { AppError } from '../../../utils/errorHandling.js';
import { getManagerPropertyIds } from '../../../utils/managerHelper.js';

export class ExportWorker {
  constructor() {
    this.isRunning = false;
    this.batchSize = 5;
    this.pollIntervalMs = 5000;
    this.timer = null;
    this.currentBatchPromise = null;
  }

  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    logger.info('[ExportWorker] Background Export Worker started.');
    this._poll();
  }

  async stop() {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.currentBatchPromise) {
      try {
        await this.currentBatchPromise;
      } catch (err) {
        logger.error('[ExportWorker] Error awaiting active batch during stop:', err);
      }
    }
    logger.info('[ExportWorker] Background Export Worker stopped.');
  }

  async _poll() {
    if (!this.isRunning) return;
    try {
      this.currentBatchPromise = this.processBatch();
      await this.currentBatchPromise;
    } catch (err) {
      logger.error('[ExportWorker] Processing error:', err);
    } finally {
      this.currentBatchPromise = null;
      if (this.isRunning) {
        this.timer = setTimeout(() => this._poll(), this.pollIntervalMs);
      }
    }
  }

  async processBatch() {
    const jobs = await exportQueue.fetchPendingJobs(this.batchSize);
    if (!jobs || jobs.length === 0) return;

    logger.info(`[ExportWorker] Processing batch of ${jobs.length} export jobs...`);

    for (const job of jobs) {
      if (!this.isRunning) {
        logger.info('[ExportWorker] Shutdown requested: stopping further export jobs at safe boundary.');
        break;
      }
      await this.processJob(job);
    }
  }

  async processJob(job) {
    const jobId = job._id.toString();
    try {
      // 1. Update status to processing (30% progress) & emit export.started
      await exportQueue.updateProgress(jobId, 30, 'processing', { attempts: job.attempts + 1 });
      await eventBus.publish('export.started', { jobId, userId: job.userId, reportType: job.reportType, format: job.format });

      // 2. Strict Live Authorization Verification: Reload user and verify active status and current role
      const user = await User.findById(job.userId).select('role isActive tokenVersion isSuperAdmin');
      if (!user || user.isActive === false) {
        throw new AppError('User account is inactive, disabled, or deleted', 403);
      }

      const currentRole = user.role;
      if (currentRole === 'tenant' || currentRole === 'technician' || !['admin', 'super_admin', 'manager'].includes(currentRole)) {
        throw new AppError(`Current user role '${currentRole}' is not authorized to generate or export reports`, 403);
      }

      // If manager, verify current property assignments
      if (currentRole === 'manager') {
        const currentPropIds = await getManagerPropertyIds(user._id);
        if (!currentPropIds || currentPropIds.length === 0) {
          throw new AppError('Forbidden: Manager has no assigned properties', 403);
        }
        if (job.filters?.propertyId && !currentPropIds.map(String).includes(String(job.filters.propertyId))) {
          throw new AppError('Forbidden: Manager no longer has access to requested property', 403);
        }
      }

      // 3. Generate Report DTO via ReportService (50% progress) using live role
      const reportDTO = await reportService.generateReport(job.reportType, job.filters, job.userId, currentRole);
      await exportQueue.updateProgress(jobId, 50, 'processing');
      await eventBus.publish('export.progress', { jobId, progress: 50 });

      // 4. Export via ExportManager facade (80% progress)
      const result = await exportManager.export(job.format, reportDTO, {
        userId: job.userId,
        reportType: job.reportType,
        filters: job.filters
      });
      await exportQueue.updateProgress(jobId, 80, 'processing');
      await eventBus.publish('export.progress', { jobId, progress: 80 });

      // 5. Complete job (100% progress) & emit export.completed
      await exportQueue.updateProgress(jobId, 100, 'completed', {
        downloadUrl: result.downloadUrl,
        fileSizeBytes: result.fileSizeBytes,
        expiresAt: result.expiresAt
      });
      await eventBus.publish('export.completed', {
        jobId,
        userId: job.userId,
        downloadUrl: result.downloadUrl,
        fileSizeBytes: result.fileSizeBytes
      });

      logger.info(`[ExportWorker] Successfully completed ExportJob '${jobId}' (${result.format})`);
    } catch (err) {
      logger.error(`[ExportWorker] Job '${jobId}' failed:`, err.message);

      const isAuthError = err.statusCode === 403 || err.message?.includes('Forbidden') || err.message?.includes('not authorized') || err.message?.includes('inactive') || err.message?.includes('disabled') || err.message?.includes('no assigned properties');
      const isMaxAttempts = isAuthError || (job.attempts + 1 >= job.maxAttempts);
      const nextStatus = isMaxAttempts ? 'failed' : 'pending';

      await exportQueue.updateProgress(jobId, job.progress, nextStatus, { error: err.message });
      await eventBus.publish('export.failed', { jobId, userId: job.userId, error: err.message, final: isMaxAttempts });
    }
  }
}

const exportWorkerSingleton = new ExportWorker();
export default exportWorkerSingleton;
