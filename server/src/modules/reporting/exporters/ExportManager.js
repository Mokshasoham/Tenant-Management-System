/**
 * server/src/modules/reporting/exporters/ExportManager.js
 *
 * Universal Export Engine Facade.
 * Orchestrates Exporters, Storage Provider uploads, Configurable Signed URL expiration (REPORT_EXPORT_TTL),
 * and ReportAudit execution tracking.
 */

import path from 'path';
import pdfExporter from './PdfExporter.js';
import csvExporter from './CsvExporter.js';
import excelExporter from './ExcelExporter.js';
import { uploadFileBuffer, deleteFileFromStorage } from '../../../services/fileService.js';
import FileMetadata from '../../../models/FileMetadata.js';
import ReportAudit from '../models/ReportAudit.js';
import ExportJob from '../models/ExportJob.js';
import logger from '../../../platform/logging/logger.js';

const DEFAULT_REPORT_EXPORT_TTL_SECONDS = 86400;

const resolveExportExpiresAt = (context = {}) => {
  if (context.expiresAt !== undefined && context.expiresAt !== null) {
    const parsedDate = context.expiresAt instanceof Date ? context.expiresAt : new Date(context.expiresAt);
    if (Number.isNaN(parsedDate.getTime())) {
      throw new Error('INVALID_EXPIRES_AT: expiresAt must be a valid date.');
    }
    return parsedDate;
  }

  if (context.ttlSeconds !== undefined && context.ttlSeconds !== null) {
    const parsedTtl = Number(context.ttlSeconds);
    if (!Number.isFinite(parsedTtl) || parsedTtl <= 0) {
      throw new Error('INVALID_TTL: ttlSeconds must be a positive number.');
    }
    return new Date(Date.now() + parsedTtl * 1000);
  }

  const parsedEnv = Number.parseInt(process.env.REPORT_EXPORT_TTL || String(DEFAULT_REPORT_EXPORT_TTL_SECONDS), 10);
  const ttlSeconds = Number.isFinite(parsedEnv) && parsedEnv > 0 ? parsedEnv : DEFAULT_REPORT_EXPORT_TTL_SECONDS;
  return new Date(Date.now() + ttlSeconds * 1000);
};

const markMatchingExportJobsExpired = async (fileId) => {
  if (!fileId) return 0;
  try {
    const result = await ExportJob.updateMany(
      { downloadUrl: `/api/files/download/${fileId}`, status: { $ne: 'expired' } },
      { $set: { status: 'expired' } }
    );
    return result?.modifiedCount || 0;
  } catch (err) {
    logger.warn(`[ExportManager] Failed to mark ExportJob expired for fileId ${fileId}: ${err.message}`);
    return 0;
  }
};

export class ExportManager {
  constructor() {
    this.exporters = new Map();
    this.registerExporter('pdf', pdfExporter);
    this.registerExporter('csv', csvExporter);
    this.registerExporter('excel', excelExporter);
    this.registerExporter('xlsx', excelExporter);
  }

  /**
   * Registers a new pluggable exporter instance.
   * @param {string} format - Dot-notated format name (e.g. 'pdf', 'csv', 'excel', 'ppt')
   * @param {Object} exporterInstance - Class instance extending BaseExporter
   */
  registerExporter(format, exporterInstance) {
    this.exporters.set(format.toLowerCase(), exporterInstance);
    logger.debug(`[ExportManager] Registered exporter for format: ${format}`);
  }

  /**
   * Generates export binary, uploads to StorageProvider, persists enforceable expiresAt,
   * and records a ReportAudit entry.
   *
   * @param {string} format - 'pdf' | 'csv' | 'excel' | 'xlsx'
   * @param {Object} reportDTO - Standardized DTO from ReportService
   * @param {Object} context - { userId, reportType, filters, ipAddress, expiresAt, ttlSeconds }
   * @returns {Promise<Object>} { success, format, downloadUrl, fileId, fileKey, expiresAt, fileSizeBytes, durationMs }
   */
  async export(format, reportDTO, context = {}) {
    const startTime = Date.now();
    const normalizedFormat = (format || 'pdf').toLowerCase();
    const auditExportFormat = normalizedFormat === 'excel' ? 'xlsx' : normalizedFormat;
    const exporter = this.exporters.get(normalizedFormat);

    if (!exporter) {
      throw new Error(`UNSUPPORTED_FORMAT: Exporter for format '${format}' is not registered.`);
    }

    try {
      // 1. Resolve enforceable expiry timestamp
      const expiresAtDate = resolveExportExpiresAt(context);
      const expiresAt = expiresAtDate.toISOString();

      // 2. Generate Binary Buffer
      const buffer = await exporter.export(reportDTO, { title: reportDTO.meta?.title });
      const fileSizeBytes = Buffer.isBuffer(buffer) ? buffer.length : Buffer.from(buffer).length;

      // 3. Upload to Storage Provider with persisted expiresAt
      const filename = `${context.reportType || 'report'}_${Date.now()}.${normalizedFormat}`;
      const mimeType = normalizedFormat === 'pdf'
        ? 'application/pdf'
        : normalizedFormat === 'csv'
          ? 'text/csv'
          : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

      const fileBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      const fileRecord = await uploadFileBuffer({
        buffer: fileBuffer,
        filename,
        mimeType,
        category: 'reports',
        uploaderId: context.userId || null,
        expiresAt: expiresAtDate,
      });

      // 4. Canonical auth-gated download URL
      const signedUrl = fileRecord.url || `/api/files/download/${fileRecord._id}`;
      const durationMs = Date.now() - startTime;

      // 5. Record Report Audit Log asynchronously
      if (context.userId) {
        ReportAudit.create({
          requestedBy: context.userId,
          reportType: context.reportType || 'custom',
          exportFormat: auditExportFormat,
          fileId: fileRecord._id,
          expiresAt: expiresAtDate,
          cleanupStatus: 'active',
          filters: context.filters || {},
          executionTimeMs: durationMs,
          recordCount: reportDTO.table?.rows?.length || reportDTO.tables?.[0]?.rows?.length || 0,
          status: 'success'
        }).catch((err) => logger.warn('[ExportManager] Failed to record audit:', err.message));
      }

      logger.info(`[ExportManager] Successfully exported ${context.reportType || 'report'} to ${normalizedFormat} (${fileSizeBytes} bytes, ${durationMs}ms)`);

      return {
        success: true,
        format: normalizedFormat,
        downloadUrl: signedUrl,
        fileId: fileRecord._id,
        fileKey: fileRecord.key || filename,
        expiresAt,
        fileSizeBytes,
        durationMs
      };
    } catch (err) {
      const durationMs = Date.now() - startTime;
      if (context.userId) {
        ReportAudit.create({
          requestedBy: context.userId,
          reportType: context.reportType || 'custom',
          exportFormat: auditExportFormat,
          filters: context.filters || {},
          executionTimeMs: durationMs,
          status: 'failed',
          errorMessage: err.message
        }).catch(() => {});
      }
      throw err;
    }
  }

  /**
   * Safely cleans up expired report exports across their exact owning storage provider.
   * Never uses forceMetadataCleanup — cloud deletion failures preserve metadata and mark cleanup_failed.
   * Also sweeps orphaned expired FileMetadata records (category: 'reports') lacking a ReportAudit row.
   */
  async cleanupExpiredExports(now = new Date()) {
    const cutoff = now instanceof Date ? now : new Date(now);
    const summary = {
      processedAudits: 0,
      cleanedAudits: 0,
      failedAudits: 0,
      processedOrphans: 0,
      cleanedOrphans: 0,
      failedOrphans: 0,
      expiredJobsUpdated: 0,
    };

    const handledFileIds = new Set();

    const expiredAudits = await ReportAudit.find({
      fileId: { $ne: null },
      expiresAt: { $ne: null, $lte: cutoff },
      cleanupStatus: 'active',
    });

    for (const report of expiredAudits) {
      summary.processedAudits += 1;
      handledFileIds.add(String(report.fileId));

      try {
        const fileRecord = await FileMetadata.findById(report.fileId);
        if (fileRecord) {
          // Guard against deleting a file whose expiry was extended past the cutoff
          if (fileRecord.expiresAt && new Date(fileRecord.expiresAt).getTime() > cutoff.getTime()) {
            continue;
          }

          await deleteFileFromStorage(
            fileRecord.key,
            path.basename(fileRecord.key || fileRecord.filename || ''),
            {
              storageProvider: fileRecord.storageProvider,
              storageBucket: fileRecord.storageBucket,
              url: fileRecord.url,
            }
          );
        }

        summary.expiredJobsUpdated += await markMatchingExportJobsExpired(report.fileId);
        report.cleanupStatus = 'cleaned';
        report.cleanupError = null;
        await report.save();
        summary.cleanedAudits += 1;
      } catch (err) {
        logger.error(`[ExportManager Cleanup] Failed to clean expired ReportAudit ${report._id} (fileId=${report.fileId}): ${err.message}`);
        report.cleanupStatus = 'cleanup_failed';
        report.cleanupError = err.message;
        await report.save();
        summary.failedAudits += 1;
      }
    }

    const orphanFilter = {
      category: 'reports',
      expiresAt: { $ne: null, $lte: cutoff },
      ...(handledFileIds.size > 0 ? { _id: { $nin: Array.from(handledFileIds) } } : {}),
    };

    const orphanFiles = await FileMetadata.find(orphanFilter);
    for (const fileRecord of orphanFiles) {
      summary.processedOrphans += 1;
      try {
        await deleteFileFromStorage(
          fileRecord.key,
          path.basename(fileRecord.key || fileRecord.filename || ''),
          {
            storageProvider: fileRecord.storageProvider,
            storageBucket: fileRecord.storageBucket,
            url: fileRecord.url,
          }
        );
        summary.expiredJobsUpdated += await markMatchingExportJobsExpired(fileRecord._id);
        summary.cleanedOrphans += 1;
      } catch (err) {
        logger.error(`[ExportManager Cleanup] Failed to clean orphaned expired report FileMetadata ${fileRecord._id}: ${err.message}`);
        summary.failedOrphans += 1;
      }
    }

    return summary;
  }
}

const exportManagerSingleton = new ExportManager();
export const cleanupExpiredExports = (...args) => exportManagerSingleton.cleanupExpiredExports(...args);
export default exportManagerSingleton;
