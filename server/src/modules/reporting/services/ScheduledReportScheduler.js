/**
 * server/src/modules/reporting/services/ScheduledReportScheduler.js
 *
 * Scheduled Report Execution Engine.
 * Registered with SchedulerRegistry to automatically generate scheduled reports,
 * export them via ExportManager, and deliver via ReminderEmailService.
 */

import mongoose from 'mongoose';
import { Scheduler } from '../../../platform/scheduler/Scheduler.js';
import reportService from './ReportService.js';
import exportManager from '../exporters/ExportManager.js';
import reminderEmailService from '../../reminders/services/reminderEmailService.js';
import SavedReport from '../models/SavedReport.js';
import config from '../../../config/config.js';
import logger from '../../../platform/logging/logger.js';

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const normalizeValidObjectId = (fileId) => {
  if (!fileId) return null;
  if (fileId instanceof mongoose.Types.ObjectId) return fileId.toHexString();
  if (typeof fileId === 'string') {
    const trimmed = fileId.trim();
    return /^[a-fA-F0-9]{24}$/.test(trimmed) ? trimmed : null;
  }
  if (typeof fileId === 'object' && typeof fileId.toHexString === 'function') {
    const hex = fileId.toHexString();
    return /^[a-fA-F0-9]{24}$/.test(hex) ? hex : null;
  }
  return null;
};

const resolveApiBaseUrl = () => {
  const candidate =
    process.env.APP_URL
    || process.env.BASE_URL
    || process.env.PUBLIC_API_URL
    || process.env.API_BASE_URL
    || process.env.RENDER_EXTERNAL_URL
    || config.BASE_URL;
  if (!candidate || typeof candidate !== 'string') return null;
  try {
    const parsed = new URL(candidate.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
};

const buildSafeReportDownloadLink = (exportResult) => {
  const validId = normalizeValidObjectId(exportResult?.fileId);
  if (!validId) return null;
  const apiBase = resolveApiBaseUrl();
  if (!apiBase) return null;
  return `${apiBase}/api/files/download/${validId}`;
};

export class ScheduledReportScheduler extends Scheduler {
  constructor() {
    super({
      name: 'ScheduledReportScheduler',
      tickMs: 3600000 // 1 hour scan
    });
  }

  /**
   * Subclasses override _process(metrics, tracingCtx) to implement the actual work.
   * Called by Scheduler._execute() within the distributed lock lifecycle.
   *
   * @param {object} [metrics] - Mutable counters: processed, created, skipped, permanentFailures
   * @param {object} [tracingCtx] - Tracing context: executionId, batchId, trigger
   */
  async _process(metrics = {}, tracingCtx = {}) {
    logger.info('[ScheduledReportScheduler] Scanning for scheduled report executions...', tracingCtx);

    // Find saved reports configured for scheduled email delivery
    const scheduledReports = await SavedReport.find({
      'schedule.enabled': true
    }).populate('createdBy', 'email firstName lastName').lean();

    if (!scheduledReports || scheduledReports.length === 0) return;

    metrics.processed = (metrics.processed || 0) + scheduledReports.length;

    for (const reportConfig of scheduledReports) {
      try {
        const reportDTO = await reportService.generateReport(
          reportConfig.reportType,
          reportConfig.filters || {},
          { user: reportConfig.createdBy }
        );

        const format = reportConfig.schedule?.format || 'pdf';
        const exportResult = await exportManager.export(format, reportDTO, {
          userId: reportConfig.createdBy?._id,
          reportType: reportConfig.reportType
        });

        if (reportConfig.createdBy?.email) {
          const safeReportLink = buildSafeReportDownloadLink(exportResult);
          const safeFirstName = escapeHtml(reportConfig.createdBy.firstName || 'User');
          const safeReportName = escapeHtml(reportConfig.name || 'Scheduled Report');
          const safeFormatLabel = escapeHtml(String(format).toUpperCase());
          const downloadHtml = safeReportLink
            ? `<p><a href="${escapeHtml(safeReportLink)}">Download ${safeFormatLabel} Report</a></p>`
            : `<p><span style="color: #6b7280;">Report download link is currently unavailable. Please log in to your dashboard to view reports.</span></p>`;
          const emailBody = `<p>Hello ${safeFirstName},</p><p>Your scheduled report <strong>${safeReportName}</strong> is ready.</p>${downloadHtml}`;

          if (typeof reminderEmailService.sendEmail === 'function') {
            await reminderEmailService.sendEmail({
              to: reportConfig.createdBy.email,
              subject: `[Scheduled Report] ${reportConfig.name}`,
              body: emailBody,
              templateId: 'scheduled_report'
            });
          } else if (typeof reminderEmailService.sendReminderEmail === 'function') {
            await reminderEmailService.sendReminderEmail({
              recipientEmail: reportConfig.createdBy.email,
              template: {
                subject: `[Scheduled Report] ${reportConfig.name}`,
                body: emailBody
              },
              payload: { reportName: reportConfig.name, downloadUrl: safeReportLink || null }
            });
          }

          logger.info(`[ScheduledReportScheduler] Delivered scheduled report '${reportConfig.name}' to ${reportConfig.createdBy.email}`);
          metrics.created = (metrics.created || 0) + 1;
        } else {
          metrics.skipped = (metrics.skipped || 0) + 1;
        }
      } catch (err) {
        logger.error(`[ScheduledReportScheduler] Error running scheduled report '${reportConfig._id}':`, err);
        metrics.permanentFailures = (metrics.permanentFailures || 0) + 1;
      }
    }
  }

  /**
   * Executes scheduled report delivery scan.
   * Preserves backward compatibility for callers and tests invoking .run() directly.
   * Delegates to this.runNow() so distributed lock, metrics, and tracing are fully engaged.
   *
   * @param {object} [context]
   * @returns {Promise<object>} Execution metrics snapshot
   */
  async run(context = {}) {
    return await this.runNow(context);
  }
}

const scheduledReportSchedulerSingleton = new ScheduledReportScheduler();
export default scheduledReportSchedulerSingleton;
