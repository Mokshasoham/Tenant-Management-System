/**
 * server/src/modules/reporting/controllers/reportingController.js
 *
 * REST Controller for Reporting Bounded Context.
 * Handles generation requests, preset management, export operations, and background jobs.
 */

import asyncHandler from 'express-async-handler';
import reportService from '../services/ReportService.js';
import savedReportRepository from '../repositories/savedReportRepository.js';
import exportManager from '../exporters/ExportManager.js';
import exportQueue from '../queue/exportQueue.js';
import ExportJob from '../models/ExportJob.js';

const getUserId = (req) => req.user?.userId || req.user?._id || req.user?.id || null;

/**
 * POST /api/v1/reports/generate
 * Generates an AI-Ready DTO report for specified type and filters.
 */
export const generateReport = asyncHandler(async (req, res) => {
  const { reportType, filters = {}, format = 'json' } = req.body;

  if (!reportType) {
    return res.status(400).json({
      success: false,
      error: { code: 'INVALID_INPUT', message: 'reportType string is required.' }
    });
  }

  const userId = getUserId(req);
  const userRole = req.user?.role || null;
  const report = await reportService.generateReport(reportType, filters, userId, userRole, format);

  res.status(200).json(report);
});

/**
 * POST /api/v1/reports/export
 * Synchronously generates and exports a report in specified format (pdf, csv, excel).
 */
export const exportReportSync = asyncHandler(async (req, res) => {
  const { reportType, filters = {}, format = 'pdf' } = req.body;

  if (!reportType) {
    return res.status(400).json({
      success: false,
      error: { code: 'INVALID_INPUT', message: 'reportType is required for export.' }
    });
  }

  const userId = getUserId(req);
  const userRole = req.user?.role || null;
  const ipAddress = req.ip || req.socket.remoteAddress;

  // 1. Generate Report DTO
  const reportDTO = await reportService.generateReport(reportType, filters, userId, userRole, 'json');

  // 2. Export via ExportManager facade
  const result = await exportManager.export(format, reportDTO, {
    userId,
    reportType,
    filters,
    ipAddress
  });

  res.status(200).json(result);
});

/**
 * POST /api/v1/reports/export/jobs
 * Enqueues an asynchronous background export job.
 */
export const createExportJob = asyncHandler(async (req, res) => {
  const { reportType, filters = {}, format = 'pdf' } = req.body;
  const userId = getUserId(req);
  const userRole = req.user?.role || null;

  if (!reportType) {
    return res.status(400).json({
      success: false,
      error: { code: 'INVALID_INPUT', message: 'reportType is required.' }
    });
  }

  const job = await exportQueue.createJob(userId, reportType, format, filters, userRole);

  res.status(202).json({
    success: true,
    message: 'Export job queued successfully.',
    data: job
  });
});

/**
 * GET /api/v1/reports/export/jobs/:id
 * Polls progress and status of a background export job with strict user isolation.
 */
export const getExportJobStatus = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const { id } = req.params;
  const userRole = req.user?.role;
  const isGlobalAdmin = userRole === 'admin' || userRole === 'super_admin' || req.user?.isSuperAdmin === true;

  const job = await ExportJob.findById(id).lean();
  if (!job) {
    return res.status(404).json({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Export job not found.' }
    });
  }

  // Cross-user isolation: Only the job creator or a global admin can view/poll this export job
  if (!isGlobalAdmin && job.userId?.toString() !== userId?.toString()) {
    return res.status(403).json({
      success: false,
      error: { code: 'FORBIDDEN', message: 'You are not authorized to access this export job.' }
    });
  }

  res.status(200).json({
    success: true,
    data: job
  });
});

/**
 * GET /api/v1/reports/export/jobs/:id/download or /api/v1/reports/export/:id/download
 * Downloads or retrieves the export artifact with strict user isolation.
 */
export const downloadExportJobArtifact = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const { id } = req.params;
  const userRole = req.user?.role;
  const isGlobalAdmin = userRole === 'admin' || userRole === 'super_admin' || req.user?.isSuperAdmin === true;

  const job = await ExportJob.findById(id).lean();
  if (!job) {
    return res.status(404).json({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Export job not found.' }
    });
  }

  // Cross-user isolation: Only the job creator or a global admin can download this export
  if (!isGlobalAdmin && job.userId?.toString() !== userId?.toString()) {
    return res.status(403).json({
      success: false,
      error: { code: 'FORBIDDEN', message: 'You are not authorized to download this export artifact.' }
    });
  }

  const isExpired = job.status === 'expired'
    || (job.expiresAt && Date.now() >= new Date(job.expiresAt).getTime());
  if (isExpired) {
    return res.status(410).json({
      success: false,
      error: { code: 'EXPORT_EXPIRED', message: 'Export has expired and is no longer available for download.' }
    });
  }

  if (job.status !== 'completed' || !job.downloadUrl) {
    return res.status(400).json({
      success: false,
      error: { code: 'JOB_NOT_COMPLETED', message: 'Export artifact is not ready or has failed.' }
    });
  }

  res.status(200).json({
    success: true,
    data: {
      jobId: job._id,
      downloadUrl: job.downloadUrl,
      format: job.format,
      fileSizeBytes: job.fileSizeBytes
    }
  });
});

/**
 * GET /api/v1/reports/saved
 * Retrieves saved report presets and favorites for current user.
 */
export const getSavedReports = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const saved = await savedReportRepository.findByUser(userId);

  res.status(200).json({
    success: true,
    message: 'Saved reports retrieved.',
    data: saved
  });
});

/**
 * POST /api/v1/reports/saved
 * Saves a new report preset.
 */
export const createSavedReport = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const { name, description, reportType, filters, isFavorite } = req.body;

  if (!name || !reportType) {
    return res.status(400).json({
      success: false,
      error: { code: 'INVALID_INPUT', message: 'name and reportType are required.' }
    });
  }

  const saved = await savedReportRepository.create({
    name,
    description,
    reportType,
    filters,
    isFavorite: !!isFavorite,
    createdBy: userId
  });

  res.status(201).json({
    success: true,
    message: 'Report configuration saved successfully.',
    data: saved
  });
});

/**
 * POST /api/v1/reports/saved/:id/favorite
 * Toggles user favorite state for a saved report preset.
 */
export const toggleFavoriteReport = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const { id } = req.params;

  const updated = await savedReportRepository.toggleFavorite(id, userId);
  if (!updated) {
    return res.status(404).json({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Saved report not found.' }
    });
  }

  res.status(200).json({
    success: true,
    message: 'Report favorite state toggled.',
    data: updated
  });
});

/**
 * DELETE /api/v1/reports/saved/:id
 * Deletes a saved report preset.
 */
export const deleteSavedReport = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const { id } = req.params;

  await savedReportRepository.delete(id, userId);

  res.status(200).json({
    success: true,
    message: 'Saved report configuration deleted.'
  });
});

export default {
  generateReport,
  exportReportSync,
  createExportJob,
  getExportJobStatus,
  downloadExportJobArtifact,
  getSavedReports,
  createSavedReport,
  toggleFavoriteReport,
  deleteSavedReport
};
