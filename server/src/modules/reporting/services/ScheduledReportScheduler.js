/**
 * server/src/modules/reporting/services/ScheduledReportScheduler.js
 *
 * Scheduled Report Execution Engine.
 * Registered with SchedulerRegistry to automatically generate scheduled reports,
 * export them via ExportManager, and deliver via ReminderEmailService.
 */

import { Scheduler } from '../../../platform/scheduler/Scheduler.js';
import reportService from './ReportService.js';
import exportManager from '../exporters/ExportManager.js';
import reminderEmailService from '../../reminders/services/reminderEmailService.js';
import SavedReport from '../models/SavedReport.js';
import logger from '../../../platform/logging/logger.js';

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
          if (typeof reminderEmailService.sendEmail === 'function') {
            await reminderEmailService.sendEmail({
              to: reportConfig.createdBy.email,
              subject: `[Scheduled Report] ${reportConfig.name}`,
              body: `<p>Hello ${reportConfig.createdBy.firstName || 'User'},</p><p>Your scheduled report <strong>${reportConfig.name}</strong> is attached and ready for download.</p><p><a href="${exportResult.downloadUrl}">Download ${format.toUpperCase()} Report</a></p>`,
              templateId: 'scheduled_report'
            });
          } else if (typeof reminderEmailService.sendReminderEmail === 'function') {
            await reminderEmailService.sendReminderEmail({
              recipientEmail: reportConfig.createdBy.email,
              template: {
                subject: `[Scheduled Report] ${reportConfig.name}`,
                body: `<p>Hello ${reportConfig.createdBy.firstName || 'User'},</p><p>Your scheduled report <strong>${reportConfig.name}</strong> is attached and ready for download.</p><p><a href="${exportResult.downloadUrl}">Download ${format.toUpperCase()} Report</a></p>`
              },
              payload: { reportName: reportConfig.name, downloadUrl: exportResult.downloadUrl }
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
