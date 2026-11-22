/**
 * server/src/modules/reporting/routes/v1ReportingRoutes.js
 *
 * Express V1 Router for Reporting Bounded Context.
 * Mounted at /api/v1/reports.
 */

import express from 'express';
import { authenticate as protect, managerOrAdmin } from '../../../middleware/auth.js';
import {
  generateReport,
  exportReportSync,
  createExportJob,
  getExportJobStatus,
  downloadExportJobArtifact,
  getSavedReports,
  createSavedReport,
  toggleFavoriteReport,
  deleteSavedReport
} from '../controllers/reportingController.js';

const router = express.Router();

// Apply JWT Authentication Guard and strict Manager/Admin authorization
router.use(protect);
router.use(managerOrAdmin);

// Report Generation & Direct Sync Export
router.post('/generate', generateReport);
router.post('/export', exportReportSync);

// Background Export Jobs
router.post('/export/jobs', createExportJob);
router.get('/export/jobs/:id', getExportJobStatus);
router.get('/export/jobs/:id/download', downloadExportJobArtifact);
router.get('/export/:id/download', downloadExportJobArtifact);

// Saved Report Presets & Favorites
router.get('/saved', getSavedReports);
router.post('/saved', createSavedReport);
router.post('/saved/:id/favorite', toggleFavoriteReport);
router.delete('/saved/:id', deleteSavedReport);

export default router;
