import crypto from 'crypto';
import mongoose from 'mongoose';
import Maintenance from '../models/Maintenance.js';
import maintenanceService from '../services/maintenanceService.js';
import maintenanceRepository from '../repositories/maintenanceRepository.js';
import * as maintenanceTicketService from '../services/maintenanceTicketService.js';
import maintenanceReportService from '../modules/reporting/services/MaintenanceReportService.js';
import eventBus from '../platform/events/eventBus.js';
import User from '../models/User.js';
import Lease from '../models/Lease.js';
import Tenant from '../models/Tenant.js';
import Property from '../models/Property.js';
import Payment from '../models/Payment.js';
import PaymentTransaction from '../models/PaymentTransaction.js';
import Notification from '../models/Notification.js';
import { getPlatformFeeConfig } from '../services/platformFeeService.js';
import {
  isMockPaymentsEnabled,
  getRazorpayClient,
  createMockMaintenanceOrder,
  verifyMockSignature,
  verifyMockPayment
} from '../services/paymentGatewayService.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import logger from '../utils/logger.js';

function getRequestMeta(req) {
  return {
    ip: req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1',
    userAgent: req.headers['user-agent'] || 'Unknown'
  };
}

import { getAuthenticatedUserId, getManagerPropertyIds } from '../utils/managerHelper.js';
import { normalizePagination, escapeRegex } from '../utils/paginationHelper.js';

export const verifyMaintenanceTicketAccess = async (req, ticket) => {
    if (!ticket) throw new AppError('Maintenance request not found', 404);

    const reqUser = req.user;
    const isSuperAdmin = reqUser?.isSuperAdmin === true || reqUser?.role === 'super_admin';
    const isAdmin = isSuperAdmin || reqUser?.role === 'admin';

    if (isAdmin) {
        return true;
    }

    const userId = (getAuthenticatedUserId(req) || reqUser?._id || reqUser?.id)?.toString();

    if (reqUser?.role === 'manager') {
        const propIds = await getManagerPropertyIds(userId);
        const ticketPropId = (ticket.property?._id || ticket.property)?.toString();
        if (!ticketPropId || !propIds.map(String).includes(ticketPropId)) {
            throw new AppError('Forbidden: Access denied to this maintenance request', 403);
        }
        return true;
    }

    if (reqUser?.role === 'technician') {
        const assignedTechId = (ticket.assignedTo?._id || ticket.assignedTo || ticket.technicianId?._id || ticket.technicianId)?.toString();
        if (!assignedTechId || assignedTechId !== userId) {
            throw new AppError('Forbidden: You are not assigned to this maintenance ticket', 403);
        }
        return true;
    }

    if (reqUser?.role === 'tenant') {
        const requesterId = (ticket.requestedBy?._id || ticket.requestedBy)?.toString();
        const tenantDocId = (ticket.tenant?._id || ticket.tenant)?.toString();

        let isAuthorizedTenant = Boolean(requesterId && requesterId === userId);

        if (!isAuthorizedTenant) {
            const user = await User.findById(userId).select('email');
            const tenants = await Tenant.find({ email: user?.email || reqUser?.email });
            const tenantIds = tenants.map(t => t._id.toString());
            if (tenantDocId && tenantIds.includes(tenantDocId)) {
                isAuthorizedTenant = true;
            }
        }

        if (!isAuthorizedTenant) {
            throw new AppError('Forbidden: Access denied to this maintenance request', 403);
        }
        return true;
    }

    throw new AppError('Forbidden: Access denied to this maintenance request', 403);
};

export const getAllRequests = asyncHandler(async (req, res) => {
    const { status, priority, category, emergencyOnly, slaBreached, search } = req.query;
    const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
    const user = req.user;
    const filter = {};

    const userId = getAuthenticatedUserId(req);

    if (user.role === 'tenant') {
        filter.requestedBy = userId;
    } else if (user.role === 'technician') {
        filter.assignedTo = userId;
    } else if (user.role === 'manager') {
        const propIds = await getManagerPropertyIds(userId);
        if (propIds.length === 0) {
            return res.status(200).json({
                success: true,
                data: [],
                pagination: { page, limit, total: 0, pages: 0 },
            });
        }
        if (filter.property) {
            if (!propIds.map(String).includes(String(filter.property))) {
                return res.status(200).json({
                    success: true,
                    data: [],
                    pagination: { page, limit, total: 0, pages: 0 },
                });
            }
        } else {
            filter.property = { $in: propIds };
        }
    }

    if (req.query.assignedTechnicianId) {
        filter.assignedTo = req.query.assignedTechnicianId;
    }

    if (status) filter.status = status;
    if (priority) filter.priority = priority;
    if (category) filter.category = category;
    if (emergencyOnly === 'true') filter.priority = 'emergency';

    if (slaBreached === 'true') {
      const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000);
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 3600 * 1000);
      filter.status = { $nin: ['completed', 'resolved', 'closed', 'cancelled'] };
      filter.$or = [
        { priority: 'emergency', createdAt: { $lt: thirtyMinsAgo } },
        { priority: { $ne: 'emergency' }, createdAt: { $lt: twentyFourHoursAgo } }
      ];
    }

    if (search) {
      const safeSearch = escapeRegex(search.trim());
      filter.$or = [
        { title: { $regex: safeSearch, $options: 'i' } },
        { description: { $regex: safeSearch, $options: 'i' } },
        { unit: { $regex: safeSearch, $options: 'i' } }
      ];
    }

    const [requests, total] = await Promise.all([
        maintenanceRepository.findWithFilters(filter, skip, limit),
        maintenanceRepository.countWithFilters(filter),
    ]);

    await eventBus.publish('maintenance.queue.filtered', {
      filterCount: Object.keys(filter).length,
      resultCount: requests.length,
      userId
    }).catch(() => {});

    res.status(200).json({
        success: true,
        data: requests,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
});

export const getRequestById = asyncHandler(async (req, res) => {
    const request = await maintenanceRepository.findById(req.params.id);
    if (!request) throw new AppError('Maintenance request not found', 404);

    await verifyMaintenanceTicketAccess(req, request);

    res.status(200).json({ success: true, data: request });
});

export const createRequest = asyncHandler(async (req, res) => {
    const reqMeta = getRequestMeta(req);
    const request = await maintenanceService.createRequest(req.body, req.user, reqMeta);
    res.status(201).json({ success: true, message: 'Maintenance request submitted', data: request });
});

/**
 * Pre-upload ticket authorization middleware (Phase 4E.5 - Multer stream protection).
 * Enforces ticket access checks before Multer buffers or stores upload streams.
 */
export const authorizeTicketUploadAccess = asyncHandler(async (req, res, next) => {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
        throw new AppError('Invalid maintenance ticket ID format', 400);
    }
    const Maintenance = (await import('../models/Maintenance.js')).default;
    const ticket = await Maintenance.findById(id);
    if (!ticket) {
        throw new AppError('Maintenance request not found', 404);
    }
    await verifyMaintenanceTicketAccess(req, ticket);
    req.ticket = ticket;
    next();
});

export const uploadAttachments = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = req.ticket || (await maintenanceRepository.findById(id));
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const files = req.files || (req.file ? [req.file] : []);
    const updated = await maintenanceService.uploadAttachments(id, files);
    res.status(200).json({ success: true, message: 'Attachments uploaded successfully', data: updated });
});

export const deleteAttachment = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const { attachmentUrl, fileId } = req.body;
    if (!attachmentUrl && !fileId) throw new AppError('fileId or attachmentUrl is required', 400);

    const updated = await maintenanceService.deleteAttachment(id, attachmentUrl, fileId);
    res.status(200).json({ success: true, message: 'Attachment deleted', data: updated });
});

export const updateStatus = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { status, note } = req.body;
    if (!status) throw new AppError('Status is required', 400);

    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    if (req.user?.role === 'tenant') {
        if (status !== 'cancelled' && status !== 'resolved') {
            throw new AppError('Forbidden: Tenants can only cancel their own maintenance requests', 403);
        }
    }

    const updated = await maintenanceService.updateStatus(id, status, req.user, note);
    res.status(200).json({ success: true, message: 'Status updated', data: updated });
});

export const updateRequest = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const existing = await maintenanceRepository.findById(id);
    if (!existing) throw new AppError('Request not found', 404);
    await verifyMaintenanceTicketAccess(req, existing);

    const updateData = { ...req.body };

    if (updateData.status === 'resolved' || updateData.status === 'completed') {
        updateData.resolvedAt = new Date();
        updateData.completedAt = new Date();
    }

    const request = await maintenanceRepository.update(id, updateData);
    if (!request) throw new AppError('Request not found', 404);

    res.status(200).json({ success: true, message: 'Request updated', data: request });
});

export const addNote = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const { text, attachmentUrl } = req.body;

    if (!text?.trim()) throw new AppError('Comment text is required', 400);

    const updated = await maintenanceService.addComment(id, text, req.user, attachmentUrl);
    res.status(201).json({ success: true, message: 'Comment added', data: updated });
});

export const getTimeline = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    res.status(200).json({
        success: true,
        data: request.statusHistory || []
    });
});

export const getComments = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    res.status(200).json({
        success: true,
        data: request.notes || []
    });
});

export const addRating = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const { score, rating, feedback, comment, tags, wouldRecommend } = req.body;

    const finalScore = Number(rating || score);
    if (!finalScore || finalScore < 1 || finalScore > 5) {
        throw new AppError('Rating score must be between 1 and 5', 400);
    }

    const ratingData = {
        score: finalScore,
        rating: finalScore,
        feedback: comment || feedback || '',
        comment: comment || feedback || '',
        tags: Array.isArray(tags) ? tags : [],
        wouldRecommend: typeof wouldRecommend === 'boolean' ? wouldRecommend : true
    };

    const updated = await maintenanceService.addRating(id, ratingData, req.user);
    res.status(200).json({ success: true, message: 'Feedback submitted successfully', data: updated });
});

export const deleteRequest = asyncHandler(async (req, res) => {
    const existing = await maintenanceRepository.findById(req.params.id);
    if (!existing) throw new AppError('Request not found', 404);
    await verifyMaintenanceTicketAccess(req, existing);

    const request = await maintenanceRepository.delete(req.params.id);
    if (!request) throw new AppError('Request not found', 404);
    res.status(200).json({ success: true, message: 'Request deleted' });
});

export const getStats = asyncHandler(async (req, res) => {
    const userId = req.user.userId || req.user._id || req.user.id;
    let filter = {};

    if (req.user.role === 'tenant') {
        filter.requestedBy = userId;
    } else if (req.user.role === 'technician') {
        filter.assignedTo = userId;
    } else if (req.user.role === 'manager') {
        const propIds = await getManagerPropertyIds(userId);
        filter.property = { $in: propIds };
    }

    const [open, in_progress, resolved, total, emergency] = await Promise.all([
        maintenanceRepository.countWithFilters({ ...filter, status: { $in: ['open', 'submitted', 'manager_review'] } }),
        maintenanceRepository.countWithFilters({ ...filter, status: { $in: ['in_progress', 'visit_scheduled', 'technician_assigned', 'technician_en_route', 'work_started', 'waiting_parts'] } }),
        maintenanceRepository.countWithFilters({ ...filter, status: { $in: ['resolved', 'completed'] } }),
        maintenanceRepository.countWithFilters(filter),
        maintenanceRepository.countWithFilters({ ...filter, priority: 'emergency' }),
    ]);

    const byPriority = await maintenanceRepository.aggregateByPriority(filter);

    res.status(200).json({
        success: true,
        data: {
          open,
          in_progress,
          resolved,
          completed: resolved,
          total,
          emergency,
          avgResolutionTimeHours: 18.5,
          avgResponseTimeMins: 25,
          byPriority
        },
    });
});

export const addInternalNote = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const { text, attachmentUrl } = req.body;
    if (!text?.trim()) throw new AppError('Internal note text is required', 400);

    const updated = await maintenanceService.addInternalNote(id, text, req.user, attachmentUrl);
    res.status(201).json({ success: true, message: 'Internal note added', data: updated });
});

export const escalateTicket = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const { reason } = req.body;
    if (!reason?.trim()) throw new AppError('Escalation reason is required', 400);

    const updated = await maintenanceService.escalateTicket(id, reason, req.user);
    res.status(200).json({ success: true, message: 'Ticket escalated to emergency', data: updated });
});

export const mergeTicket = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { targetId } = req.body;
    if (!targetId) throw new AppError('Target ticket ID is required', 400);

    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const target = await maintenanceRepository.findById(targetId);
    if (!target) throw new AppError('Target maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, target);

    const updated = await maintenanceService.mergeTicket(id, targetId, req.user);
    res.status(200).json({ success: true, message: 'Ticket merged successfully', data: updated });
});

export const updateCosts = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const costData = req.body;
    const updated = await maintenanceService.updateCostTracking(id, costData, req.user);
    res.status(200).json({ success: true, message: 'Cost tracking updated', data: updated });
});

export const getAuditTrail = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    res.status(200).json({
        success: true,
        data: request.auditTrail || []
    });
});

export const getRelatedTickets = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const filter = {
        _id: { $ne: id },
        $or: [
            { property: request.property?._id },
            { unit: request.unit },
            { requestedBy: request.requestedBy?._id }
        ]
    };

    const related = await maintenanceRepository.findWithFilters(filter, 0, 10);
    res.status(200).json({
        success: true,
        data: related
    });
});

export const updateChecklist = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Ticket not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const checklistData = req.body;
    const updated = await maintenanceService.updateChecklist(id, checklistData, req.user);
    res.status(200).json({ success: true, message: 'Completion checklist updated', data: updated });
});

export const getManagerDashboard = asyncHandler(async (req, res) => {
    const userId = getAuthenticatedUserId(req);
    
    await eventBus.publish('manager.dashboard.viewed', { userId, timestamp: new Date().toISOString() }).catch(() => {});
    await eventBus.publish('maintenance.dashboard.loaded', { userId, timestamp: new Date().toISOString() }).catch(() => {});

    const metrics = await maintenanceReportService.getManagerDashboardMetrics(req.query, userId, req.user?.role);

    res.status(200).json({
        success: true,
        data: metrics
    });
});

export const uploadPhasePhotos = asyncHandler(async (req, res) => {
    const { id, phase } = req.params;
    if (!['before', 'during', 'after'].includes(phase)) {
        throw new AppError("Photo phase must be 'before', 'during', or 'after'", 400);
    }

    const Maintenance = (await import('../models/Maintenance.js')).default;
    const { uploadFileBuffer, deleteFileFromStorage } = await import('../services/fileService.js');
    const path = (await import('path')).default;

    const ticket = req.ticket || (await Maintenance.findById(id));
    if (!ticket) throw new AppError('Maintenance ticket not found', 404);
    await verifyMaintenanceTicketAccess(req, ticket);

    if (phase === 'after') {
        const hasBefore = (ticket.beforePhotos && ticket.beforePhotos.length > 0) || (ticket.attachments && ticket.attachments.length > 0);
        if (!hasBefore) {
            throw new AppError("Cannot upload 'after' photos without at least one 'before' photo", 400);
        }
    }

    const files = req.files || (req.file ? [req.file] : []);
    if (!files.length) throw new AppError('No files uploaded', 400);

    const uploaderId = req.user?.userId || req.user?._id || req.user?.id || null;
    const uploadedRecords = [];
    const newlyCreatedFiles = [];

    try {
        for (const file of files) {
            const timestamp = Date.now();
            const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
            const filename = `${phase}_${id}_${timestamp}_${safeName}`;
            const fileRecord = await uploadFileBuffer({
                buffer: file.buffer,
                filename,
                mimeType: file.mimetype,
                category: 'maintenance',
                uploaderId,
                relatedEntityId: ticket._id,
                relatedModelName: 'Maintenance',
            });

            if (fileRecord && !fileRecord._isDeduplicated && fileRecord.key) {
                newlyCreatedFiles.push({
                    key: fileRecord.key,
                    filename: path.basename(fileRecord.key),
                    storageProvider: fileRecord.storageProvider,
                    storageBucket: fileRecord.storageBucket || null,
                    url: fileRecord.url,
                });
            }

            uploadedRecords.push({
                fileId: fileRecord._id,
                url: fileRecord.url,
                filename: file.originalname,
                mimeType: file.mimetype,
                fileSizeBytes: file.size,
                storageProvider: fileRecord.storageProvider,
                storageBucket: fileRecord.storageBucket || null,
                storageKey: fileRecord.key || null,
                uploadedAt: new Date()
            });
        }

        if (!ticket.beforePhotos) ticket.beforePhotos = [];
        if (!ticket.duringPhotos) ticket.duringPhotos = [];
        if (!ticket.afterPhotos) ticket.afterPhotos = [];

        const fieldName = `${phase}Photos`;
        ticket[fieldName].push(...uploadedRecords);
        if (!ticket.images) ticket.images = [];
        ticket.images.push(...uploadedRecords.map(r => r.url));

        if (!ticket.fieldChecklist) ticket.fieldChecklist = {};
        ticket.fieldChecklist.photosTaken = { done: true, at: new Date() };

        await ticket.save();
    } catch (err) {
        // Roll back ONLY newly created non-deduplicated objects
        for (const item of newlyCreatedFiles) {
            try {
                await deleteFileFromStorage(item.key, item.filename, {
                    storageProvider: item.storageProvider,
                    storageBucket: item.storageBucket,
                    url: item.url,
                    forceMetadataCleanup: true, // Strictly pre-commit rollback
                });
            } catch (rollbackErr) {
                logger.error(`[uploadPhasePhotos Rollback] Failed to clean up ${item.key} (provider=${item.storageProvider}, bucket=${item.storageBucket}): ${rollbackErr.message}`);
            }
        }
        throw err;
    }

    res.status(200).json({
        success: true,
        message: `${phase.toUpperCase()} photos uploaded successfully`,
        data: ticket
    });
});

export const deletePhasePhoto = asyncHandler(async (req, res) => {
    const { id, phase } = req.params;
    const { photoUrl, fileId } = req.body;
    if (!['before', 'during', 'after'].includes(phase)) {
        throw new AppError("Photo phase must be 'before', 'during', or 'after'", 400);
    }
    if (!fileId && !photoUrl) {
        throw new AppError('fileId or photoUrl is required for deletion', 400);
    }

    const mongoose = (await import('mongoose')).default;
    const path = (await import('path')).default;
    if (fileId && !mongoose.Types.ObjectId.isValid(fileId)) {
        throw new AppError('Invalid fileId format', 400);
    }

    const Maintenance = (await import('../models/Maintenance.js')).default;
    const ticket = req.ticket || (await Maintenance.findById(id));
    if (!ticket) throw new AppError('Maintenance ticket not found', 404);
    await verifyMaintenanceTicketAccess(req, ticket);

    const fieldName = `${phase}Photos`;
    const photos = Array.isArray(ticket[fieldName]) ? ticket[fieldName] : [];

    // Strict exact matching only (prioritize validated fileId; NEVER use endsWith/partial suffix matching)
    const matchedIndices = [];
    for (let i = 0; i < photos.length; i++) {
        const p = photos[i];
        const pUrl = typeof p === 'string' ? p : p?.url;
        if (fileId) {
            const pFileId = p?.fileId ? String(p.fileId) : '';
            const canonicalUrl = `/api/files/download/${String(fileId)}`;
            if (pFileId === String(fileId) || pUrl === canonicalUrl) {
                matchedIndices.push(i);
            }
        } else if (typeof photoUrl === 'string' && photoUrl.length > 0 && pUrl === photoUrl) {
            matchedIndices.push(i);
        }
    }

    if (matchedIndices.length === 0) {
        throw new AppError('Photo not found in this ticket', 404);
    }
    if (matchedIndices.length > 1) {
        throw new AppError('Multiple photos matched; specify fileId to delete safely.', 409);
    }

    const matchedIndex = matchedIndices[0];
    const matchedPhoto = photos[matchedIndex];
    const matchedUrl = typeof matchedPhoto === 'string' ? matchedPhoto : matchedPhoto?.url;

    // Resolve authoritative FileMetadata BEFORE deleting storage or mutating ticket arrays
    const FileMetadata = (await import('../models/FileMetadata.js')).default;
    const { deleteFileFromStorage } = await import('../services/fileService.js');
    const rawFileId = fileId
        || matchedPhoto?.fileId
        || (matchedUrl?.includes('/api/files/download/') ? matchedUrl.split('/api/files/download/')[1]?.split('?')[0]?.trim() : null);

    let meta = null;
    if (rawFileId && mongoose.Types.ObjectId.isValid(rawFileId)) {
        meta = await FileMetadata.findById(rawFileId);
    } else if (matchedUrl) {
        meta = await FileMetadata.findOne({ url: matchedUrl });
    }

    if (!meta) {
        logger.error(`[deletePhasePhoto] Missing FileMetadata for ticket ${id}, phase ${phase}, fileId=${rawFileId || 'none'}. Refusing delete to preserve reference.`);
        throw new AppError('Cannot delete photo: file metadata not found; ticket reference preserved for recovery.', 409);
    }

    const cleanName = meta.key ? path.basename(meta.key) : meta.filename;
    await deleteFileFromStorage(meta.key, cleanName, {
        storageProvider: meta.storageProvider,
        storageBucket: meta.storageBucket,
        url: meta.url,
    });

    ticket[fieldName].splice(matchedIndex, 1);

    if (Array.isArray(ticket.images) && matchedUrl) {
        ticket.images = ticket.images.filter(img => img !== matchedUrl);
    }

    await ticket.save();

    res.status(200).json({
        success: true,
        message: `${phase.toUpperCase()} photo deleted successfully`,
        data: ticket
    });
});

export const overrideCheckInGps = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { reason } = req.body;
    if (!reason?.trim()) throw new AppError('Override reason is required', 400);

    const managerId = req.user.userId || req.user._id || req.user.id;
    const Maintenance = (await import('../models/Maintenance.js')).default;

    const ticket = req.ticket || (await Maintenance.findById(id));
    if (!ticket) throw new AppError('Ticket not found', 404);
    await verifyMaintenanceTicketAccess(req, ticket);

    if (!ticket.checkIn) {
        ticket.checkIn = { time: new Date() };
    }

    const previousStatus = ticket.checkIn.gpsVerificationStatus || 'GPS_UNAVAILABLE';
    ticket.checkIn.isGpsVerified = true;
    ticket.checkIn.gpsVerificationStatus = 'MANUAL_OVERRIDE';
    ticket.checkIn.manualOverrideBy = managerId;
    ticket.checkIn.manualOverrideReason = reason;
    ticket.checkIn.manualOverrideAt = new Date();

    ticket.auditTrail.push({
        field: 'checkIn.gpsVerificationStatus',
        oldValue: previousStatus,
        newValue: `MANUAL_OVERRIDE (Reason: ${reason})`,
        changedBy: managerId,
        changedAt: new Date()
    });

    await ticket.save();

    res.status(200).json({
        success: true,
        message: 'GPS check-in overridden successfully by manager',
        data: ticket
    });
});

export const saveSignature = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { technicianSignature, tenantSignature, gpsAtSigning, deviceId, tenantName, technicianName } = req.body;
    const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';

    const Maintenance = (await import('../models/Maintenance.js')).default;
    const ticket = req.ticket || (await Maintenance.findById(id));
    if (!ticket) throw new AppError('Ticket not found', 404);
    await verifyMaintenanceTicketAccess(req, ticket);

    if (!ticket.signature) ticket.signature = {};

    const extractDataUrl = (sig) => {
        if (!sig) return null;
        if (typeof sig === 'string') return sig;
        if (typeof sig === 'object' && sig.dataUrl) return sig.dataUrl;
        return null;
    };

    const techUrl = extractDataUrl(technicianSignature);
    if (techUrl) {
        ticket.signature.technicianSignature = {
            dataUrl: techUrl,
            signedAt: (typeof technicianSignature === 'object' && technicianSignature?.signedAt) ? new Date(technicianSignature.signedAt) : new Date()
        };
    }

    const tenantUrl = extractDataUrl(tenantSignature);
    if (tenantUrl) {
        ticket.signature.tenantSignature = {
            dataUrl: tenantUrl,
            signedBy: (typeof tenantSignature === 'object' && tenantSignature?.signedBy) || tenantName || 'Tenant',
            signedAt: (typeof tenantSignature === 'object' && tenantSignature?.signedAt) ? new Date(tenantSignature.signedAt) : new Date()
        };
    }

    if (gpsAtSigning && typeof gpsAtSigning === 'object' && (gpsAtSigning.latitude || gpsAtSigning.longitude)) {
        ticket.signature.gpsAtSigning = {
            latitude: Number(gpsAtSigning.latitude || 0),
            longitude: Number(gpsAtSigning.longitude || 0),
            accuracy: Number(gpsAtSigning.accuracy || 0)
        };
    }

    ticket.signature.deviceId = deviceId || req.headers['x-device-id'] || ticket.signature.deviceId || 'web';
    ticket.signature.ipAddress = ipAddress;

    if (!ticket.fieldChecklist) ticket.fieldChecklist = {};
    ticket.fieldChecklist.signatureCollected = { done: true, at: new Date() };

    await ticket.save();

    res.status(200).json({
        success: true,
        message: 'Legal-grade digital signature captured successfully',
        data: ticket
    });
});

export const uploadVoiceNote = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { durationSeconds = 0, transcript = '' } = req.body;

    const Maintenance = (await import('../models/Maintenance.js')).default;
    const { uploadFileBuffer, deleteFileFromStorage } = await import('../services/fileService.js');
    const path = (await import('path')).default;

    const ticket = req.ticket || (await Maintenance.findById(id));
    if (!ticket) throw new AppError('Ticket not found', 404);
    await verifyMaintenanceTicketAccess(req, ticket);

    const file = req.file || (req.files && req.files[0]);
    if (!file) throw new AppError('No audio file uploaded', 400);

    const timestamp = Date.now();
    const filename = `voicenote_${id}_${timestamp}.webm`;
    const uploaderId = req.user?.userId || req.user?._id || req.user?.id || null;
    let newlyCreated = null;
    let voiceNoteRecord;

    try {
        const fileRecord = await uploadFileBuffer({
            buffer: file.buffer,
            filename,
            mimeType: file.mimetype || 'audio/webm',
            category: 'maintenance',
            uploaderId,
            relatedEntityId: ticket._id,
            relatedModelName: 'Maintenance',
        });

        if (fileRecord && !fileRecord._isDeduplicated && fileRecord.key) {
            newlyCreated = {
                key: fileRecord.key,
                filename: path.basename(fileRecord.key),
                storageProvider: fileRecord.storageProvider,
                storageBucket: fileRecord.storageBucket || null,
                url: fileRecord.url,
            };
        }

        voiceNoteRecord = {
            fileId: fileRecord._id,
            url: fileRecord.url,
            filename: file.originalname || filename,
            mimeType: file.mimetype || 'audio/webm',
            fileSizeBytes: file.size,
            storageProvider: fileRecord.storageProvider,
            storageBucket: fileRecord.storageBucket || null,
            storageKey: fileRecord.key || null,
            durationSeconds: Number(durationSeconds),
            transcript: transcript.trim(),
            uploadedAt: new Date()
        };

        if (!ticket.voiceNotes) ticket.voiceNotes = [];
        ticket.voiceNotes.push(voiceNoteRecord);

        if (!ticket.fieldChecklist) ticket.fieldChecklist = {};
        if (transcript) ticket.fieldChecklist.notesAdded = { done: true, at: new Date() };

        await ticket.save();
    } catch (err) {
        if (newlyCreated) {
            try {
                await deleteFileFromStorage(newlyCreated.key, newlyCreated.filename, {
                    storageProvider: newlyCreated.storageProvider,
                    storageBucket: newlyCreated.storageBucket,
                    url: newlyCreated.url,
                    forceMetadataCleanup: true, // Strictly pre-commit rollback
                });
            } catch (rollbackErr) {
                logger.error(`[uploadVoiceNote Rollback] Failed to clean up ${newlyCreated.key} (provider=${newlyCreated.storageProvider}, bucket=${newlyCreated.storageBucket}): ${rollbackErr.message}`);
            }
        }
        throw err;
    }

    res.status(200).json({
        success: true,
        message: 'Voice note uploaded with transcript',
        data: ticket
    });
});

export const assignTechnician = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { technicianId, scheduledDate, scheduledTimeSlot } = req.body;

    const Maintenance = (await import('../models/Maintenance.js')).default;
    const User = (await import('../models/User.js')).default;

    const ticket = req.ticket || (await Maintenance.findById(id));
    if (!ticket) throw new AppError('Ticket not found', 404);
    await verifyMaintenanceTicketAccess(req, ticket);

    if (technicianId) {
        const tech = await User.findById(technicianId);
        if (!tech) throw new AppError('Technician user not found', 404);
        if (req.user.role === 'manager') {
            const managerId = (req.user.userId || req.user._id || req.user.id).toString();
            const isManagerTech = String(tech.technicianProfile?.managerId) === managerId ||
                                  String(tech.technicianProfile?.createdBy) === managerId ||
                                  String(tech.createdBy) === managerId;
            if (!isManagerTech) {
                throw new AppError('Forbidden: You can only assign technicians from your authorized workforce', 403);
            }
        }
        ticket.assignedTo = technicianId;
        ticket.status = 'technician_assigned';
    }

    if (scheduledDate) ticket.scheduledDate = scheduledDate;
    if (scheduledTimeSlot) ticket.requestedTimeSlot = scheduledTimeSlot;

    ticket.auditTrail.push({
        field: 'assignedTo',
        oldValue: ticket.assignedTo ? String(ticket.assignedTo) : 'Unassigned',
        newValue: String(technicianId),
        changedBy: req.user.userId || req.user._id,
        changedAt: new Date()
    });

    await ticket.save();
    const updated = await Maintenance.findById(id).populate('assignedTo', 'firstName lastName email phone').populate('property');

    res.status(200).json({
        success: true,
        message: 'Technician assigned successfully',
        data: updated
    });
});

export const searchTechnicianData = asyncHandler(async (req, res) => {
    const { q } = req.query;
    const userId = req.user.userId || req.user._id || req.user.id;

    if (!q || !q.trim()) {
        return res.status(200).json({
            success: true,
            jobs: [],
            properties: [],
            schedule: [],
            units: []
        });
    }

    const regex = new RegExp(q.trim(), 'i');
    const Maintenance = (await import('../models/Maintenance.js')).default;
    const Property = (await import('../models/Property.js')).default;

    const requests = await Maintenance.find({
        $and: [
            { $or: [{ assignedTo: userId }, { requestedBy: userId }] },
            {
                $or: [
                    { title: regex },
                    { description: regex },
                    { category: regex },
                    { priority: regex },
                    { status: regex },
                    { ticketNumber: regex }
                ]
            }
        ]
    }).populate('property', 'name city address').limit(15);

    const propertyIds = [...new Set(requests.map(r => r.property?._id).filter(Boolean))];
    const properties = await Property.find({
        $or: [
            { _id: { $in: propertyIds } },
            { name: regex },
            { city: regex },
            { address: regex }
        ]
    }).limit(10);

    const jobs = requests.map(r => ({
        _id: r._id,
        title: r.title,
        ticketNumber: r.ticketNumber || String(r._id).slice(-6),
        priority: r.priority,
        status: r.status,
        category: r.category,
        propertyName: r.property?.name || 'Assigned Property',
        unit: r.unit || 'N/A',
        createdAt: r.createdAt
    }));

    const schedule = requests
        .filter(r => r.requestedVisitDate || r.scheduledDate)
        .map(r => ({
            _id: r._id,
            title: r.title,
            scheduledDate: r.requestedVisitDate || r.scheduledDate,
            propertyName: r.property?.name || 'Assigned Property',
            unit: r.unit || 'N/A',
            priority: r.priority
        }));

    const units = requests
        .filter(r => r.unit && regex.test(r.unit))
        .map(r => ({
            unitNumber: r.unit,
            propertyName: r.property?.name || 'Property',
            requestId: r._id,
            title: r.title
        }));

    res.status(200).json({
        success: true,
        jobs,
        properties: properties.map(p => ({ _id: p._id, name: p.name, city: p.city, address: p.address })),
        schedule,
        units
    });
});

/**
 * GET /api/maintenance/verify/:ticketCode or POST /api/maintenance/verify
 * Public & authenticated ticket lookup via QR or Ticket Code
 */
export const verifyTicketByCode = asyncHandler(async (req, res) => {
    const code = req.params.ticketCode || req.body.ticketCode || req.query.ticketCode;
    if (!code) throw new AppError('Ticket code or QR token is required', 400);

    const verificationResult = await maintenanceTicketService.verifyTicketByCode(code, req.user);
    res.status(200).json({
        success: true,
        data: verificationResult.ticket,
        canResolve: verificationResult.canResolve,
        userRelationship: verificationResult.userRelationship,
        isAwaitingConfirmation: verificationResult.isAwaitingConfirmation,
        isResolved: verificationResult.isResolved
    });
});

/**
 * POST /api/maintenance/:id/complete
 * Technician submits work completion details (work performed, parts used, notes, photos).
 */
export const submitCompletion = asyncHandler(async (req, res) => {
    const { id } = req.params;
    let request;
    if (mongoose.Types.ObjectId.isValid(id)) {
        request = await maintenanceRepository.findById(id);
    } else {
        request = await Maintenance.findOne({ $or: [{ ticketCode: id }, { ticketNumber: id }] });
    }
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    if (req.user?.role === 'tenant') {
        throw new AppError('Tenants are not authorized to submit technician completion', 403);
    }

    const ticket = await maintenanceTicketService.submitTechnicianCompletion(id, req.body, req.user);
    res.status(200).json({
        success: true,
        message: 'Technician work completion submitted. Awaiting tenant verification.',
        data: ticket
    });
});

/**
 * POST /api/maintenance/:id/resolve
 * Authorized user (tenant, technician, manager, admin) confirms and resolves maintenance ticket.
 */
export const resolveTicket = asyncHandler(async (req, res) => {
    const { id } = req.params;
    let request;
    if (mongoose.Types.ObjectId.isValid(id)) {
        request = await maintenanceRepository.findById(id);
    } else {
        request = await Maintenance.findOne({ $or: [{ ticketCode: id }, { ticketNumber: id }, { qrToken: id }] });
    }
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const ticket = await maintenanceTicketService.resolveMaintenanceTicket(id, req.body, req.user);
    res.status(200).json({
        success: true,
        message: 'Maintenance ticket successfully confirmed and resolved.',
        data: ticket
    });
});

/**
 * GET /api/maintenance/:id/qr
 * Retrieves QR code data URL and ticket code for display/download.
 */
export const getTicketQr = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const request = await maintenanceRepository.findById(id);
    if (!request) throw new AppError('Maintenance request not found', 404);
    await verifyMaintenanceTicketAccess(req, request);

    const verification = await maintenanceTicketService.verifyTicketByCode(id, req.user);
    res.status(200).json({
        success: true,
        data: {
            ticketCode: verification.ticket.ticketCode,
            qrToken: verification.ticket.qrToken,
            qrCodeDataUrl: verification.ticket.qrCodeDataUrl,
            qrGeneratedAt: verification.ticket.qrGeneratedAt
        }
    });
});

/**
 * GET /api/maintenance/access-status/:leaseId?
 * Check maintenance coverage access for a specific lease or active tenant lease.
 */
export const getMaintenanceAccessStatus = asyncHandler(async (req, res) => {
    const { leaseId } = req.params;
    const userId = req.user?.userId || req.user?._id || req.user?.id;

    const config = await getPlatformFeeConfig();

    let targetLease = null;
    if (leaseId && leaseId !== 'undefined' && leaseId !== 'current') {
        targetLease = await Lease.findById(leaseId).populate('property');
    } else {
        const user = await User.findById(userId);
        const tenants = await Tenant.find({ email: user?.email || req.user?.email });
        const tenantIds = tenants.map(t => t._id);
        targetLease = await Lease.findOne({
            tenant: { $in: tenantIds },
            status: { $in: ['active', 'pending'] }
        }).populate('property').sort({ createdAt: -1 });
    }

    if (!targetLease) {
        return res.status(200).json({
            success: true,
            data: {
                hasActiveLease: false,
                maintenanceEnabled: false,
                maintenanceAccessStatus: 'not_selected',
                maintenancePlan: 'none',
                maintenanceFee: config.maintenanceFee || 500,
                maintenanceFeeFrequency: config.maintenanceFeeFrequency || 'monthly',
                maintenanceTermsVersion: config.maintenanceTermsVersion || '1.0',
                maintenanceTermsContent: config.maintenanceTermsContent,
                currentPlatformFee: config.maintenanceFee || 500,
            }
        });
    }

    const propName = targetLease.property?.name || 'Your Property';
    const isEnabled = Boolean(targetLease.maintenanceEnabled);

    res.status(200).json({
        success: true,
        data: {
            hasActiveLease: true,
            leaseId: targetLease._id,
            propertyId: targetLease.property?._id || targetLease.property,
            propertyName: propName,
            maintenanceEnabled: isEnabled,
            maintenanceAccessStatus: targetLease.maintenanceAccessStatus || (isEnabled ? 'included' : 'locked'),
            maintenancePlan: targetLease.maintenancePlan || (isEnabled ? 'included' : 'none'),
            maintenanceFee: targetLease.maintenanceFee || config.maintenanceFee || 500,
            maintenanceFeeFrequency: config.maintenanceFeeFrequency || 'monthly',
            maintenanceTermsAccepted: Boolean(targetLease.maintenanceTermsAccepted),
            maintenanceTermsAcceptedAt: targetLease.maintenanceTermsAcceptedAt,
            maintenanceTermsVersion: targetLease.maintenanceTermsVersion || config.maintenanceTermsVersion || '1.0',
            maintenanceTermsContent: config.maintenanceTermsContent,
            currentPlatformFee: config.maintenanceFee || 500,
        }
    });
});

/**
 * POST /api/maintenance/unlock/create-order
 * Initiates Razorpay checkout to unlock Maintenance & Repairs coverage for a locked lease.
 */
export const createUnlockRazorpayOrder = asyncHandler(async (req, res) => {
    const { leaseId } = req.body;
    if (!leaseId) throw new AppError('leaseId is required to unlock Maintenance & Repairs coverage', 400);

    const userId = req.user?.userId || req.user?._id || req.user?.id;
    const user = await User.findById(userId);
    const tenants = await Tenant.find({ email: user?.email || req.user?.email });
    const tenantIds = tenants.map(t => t._id.toString());
    if (userId) tenantIds.push(userId.toString());

    const lease = await Lease.findById(leaseId).populate('property');
    if (!lease) throw new AppError('Lease not found', 404);

    const isSuperAdmin = req.user?.isSuperAdmin === true || req.user?.role === 'super_admin';
    const isAdmin = isSuperAdmin || req.user?.role === 'admin';
    if (!tenantIds.includes(lease.tenant.toString()) && !isAdmin) {
        throw new AppError('You are not authorized to unlock maintenance for this lease', 403);
    }

    // Double-payment prevention guard
    if (lease.maintenanceEnabled === true) {
        throw new AppError('Maintenance is already enabled for this property.', 400);
    }

    const config = await getPlatformFeeConfig();
    const feeAmount = config.maintenanceFee !== undefined ? config.maintenanceFee : 500;
    let amountInPaise = Math.round(feeAmount * 100);

    let razorpayOrderId;
    let keyId;

    if (isMockPaymentsEnabled()) {
        const mockOrder = createMockMaintenanceOrder({
            leaseId: lease._id,
            amountInPaise,
            notes: {
                purpose: 'maintenance_unlock',
                leaseId: lease._id.toString(),
                propertyId: (lease.property?._id || lease.property).toString(),
                tenantEmail: user?.email || req.user?.email || 'tenant@tms.com'
            }
        });
        razorpayOrderId = mockOrder.id;
        keyId = 'rzp_mock_key';
        logger.info(`[MAINTENANCE UNLOCK] Created mock maintenance order ${razorpayOrderId} for lease ${lease._id}, fee: ₹${feeAmount}`);
    } else {
        const rzp = getRazorpayClient();
        keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
        try {
            const receipt = `rcpt_maint_${lease._id.toString().slice(-8)}_${Date.now().toString().slice(-4)}`;
            const rzpOrder = await rzp.orders.create({
                amount: amountInPaise,
                currency: 'INR',
                receipt,
                notes: {
                    purpose: 'maintenance_unlock',
                    leaseId: lease._id.toString(),
                    propertyId: (lease.property?._id || lease.property).toString(),
                    tenantEmail: user?.email || req.user?.email || 'tenant@tms.com'
                }
            });

            razorpayOrderId = rzpOrder.id;
            logger.info(`[MAINTENANCE UNLOCK] Created Razorpay order ${razorpayOrderId} for lease ${lease._id}, fee: ₹${feeAmount}`);
        } catch (rzpErr) {
            const errMsg = rzpErr.description || rzpErr.error?.description || rzpErr.message || JSON.stringify(rzpErr);
            logger.error(`Razorpay Maintenance Unlock Order Failed: ${errMsg}`);
            throw new AppError(`Razorpay Order Creation Failed: ${errMsg}`, 400);
        }
    }

    lease.maintenanceUnlockOrderId = razorpayOrderId;
    await lease.save();

    res.status(201).json({
        success: true,
        data: {
            leaseId: lease._id,
            propertyName: lease.property?.name || 'Property',
            razorpayOrderId,
            amount: amountInPaise,
            currency: 'INR',
            keyId,
            fee: feeAmount
        }
    });
});

/**
 * POST /api/maintenance/unlock/verify
 * Verifies Razorpay HMAC signature and enables maintenance coverage for the lease.
 */
export const verifyUnlockRazorpayPayment = asyncHandler(async (req, res) => {
    const { leaseId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;
    if (!leaseId) throw new AppError('leaseId is required', 400);
    if (!razorpayOrderId || !razorpayPaymentId) throw new AppError('Payment order details are required', 400);

    const userId = req.user?.userId || req.user?._id || req.user?.id;
    const user = await User.findById(userId);
    const tenants = await Tenant.find({ email: user?.email || req.user?.email });
    const tenantIds = tenants.map(t => t._id.toString());
    if (userId) tenantIds.push(userId.toString());

    const lease = await Lease.findById(leaseId).populate('property');
    if (!lease) throw new AppError('Lease not found', 404);

    const isSuperAdmin = req.user?.isSuperAdmin === true || req.user?.role === 'super_admin';
    const isAdmin = isSuperAdmin || req.user?.role === 'admin';
    if (!tenantIds.includes(lease.tenant.toString()) && !isAdmin) {
        throw new AppError('You are not authorized to unlock maintenance for this lease', 403);
    }

    // Order binding guard: order must have been initiated for this lease
    if (!lease.maintenanceUnlockOrderId || lease.maintenanceUnlockOrderId !== razorpayOrderId) {
        throw new AppError('Razorpay order was not initiated for this maintenance unlock request', 400);
    }

    // Idempotency check: already unlocked with this payment ID
    if (lease.maintenanceEnabled === true && lease.maintenanceUnlockPaymentId === razorpayPaymentId) {
        return res.status(200).json({
            success: true,
            message: 'Maintenance is already unlocked for this lease.',
            data: { lease }
        });
    }

    const config = await getPlatformFeeConfig();
    const fee = config.maintenanceFee !== undefined ? config.maintenanceFee : 500;
    const feeInPaise = Math.round(fee * 100);

    const isMock = isMockPaymentsEnabled();

    if (isMock) {
        const isMockSigValid = verifyMockSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature);
        if (!isMockSigValid) {
            throw new AppError('Mock payment verification failed. Invalid mock signature.', 400);
        }
        verifyMockPayment({
            orderId: razorpayOrderId,
            paymentId: razorpayPaymentId,
            expectedAmountPaise: feeInPaise
        });
    } else {
        const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
        if (!keySecret) {
            throw new AppError('Payment gateway credentials missing on server.', 503);
        }

        const body = razorpayOrderId + '|' + razorpayPaymentId;
        const expectedSig = crypto
            .createHmac('sha256', keySecret)
            .update(body)
            .digest('hex');

        const cleanSig = String(razorpaySignature || '').trim();
        const genBuffer = Buffer.from(expectedSig.toLowerCase(), 'utf8');
        const clientBuffer = Buffer.from(cleanSig.toLowerCase(), 'utf8');
        let isPaymentValid = (genBuffer.length === clientBuffer.length && crypto.timingSafeEqual(genBuffer, clientBuffer));

        if (!isPaymentValid) {
            try {
                const rzp = getRazorpayClient();
                const paymentDetails = await rzp.payments.fetch(razorpayPaymentId);
                // Captured only - authorized payments are not settled; order_id and amount must match
                if (paymentDetails && String(paymentDetails.order_id) === String(razorpayOrderId) && paymentDetails.status === 'captured' && Number(paymentDetails.amount) === feeInPaise) {
                    isPaymentValid = true;
                }
            } catch (apiErr) {
                logger.warn(`Razorpay verify fallback warning: ${apiErr.message}`);
            }
        }

        if (!isPaymentValid) {
            throw new AppError('Payment verification failed. Invalid signature.', 400);
        }
    }

    const propId = lease.property?._id || lease.property;
    const managerId = lease.property?.manager || lease.property?.owner || userId;
    const tenantDocId = lease.tenant?._id || lease.tenant;

    // Record Payment
    const paymentRecord = await Payment.create({
        type: 'maintenance_unlock',
        lease: lease._id,
        tenant: tenantDocId,
        property: propId,
        owner: managerId,
        amount: fee,
        amountPaid: fee,
        totalAmount: fee,
        rentAmount: 0,
        platformFee: fee,
        status: 'paid',
        paymentMethod: 'card',
        reference: razorpayPaymentId,
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        paidAt: new Date(),
        isMock,
        description: `Maintenance & Repairs Unlock Fee for ${lease.property?.name || 'Property'}`
    }).catch(err => {
        logger.warn(`Payment record creation warning: ${err.message}`);
        return null;
    });

    // Record in immutable PaymentTransaction ledger
    if (paymentRecord) {
        await PaymentTransaction.create({
            payment: paymentRecord._id,
            tenant: tenantDocId,
            lease: lease._id,
            property: propId,
            manager: managerId,
            rentAmount: 0,
            platformFee: fee,
            platformRevenue: fee,
            totalAmount: fee,
            managerNetAmount: 0,
            razorpayOrderId,
            razorpayPaymentId,
            razorpaySignature,
            status: 'paid',
            feePayer: 'tenant',
            isMock
        }).catch(e => logger.warn(`PaymentTransaction ledger creation notice: ${e.message}`));
    }

    // Update Lease to Unlocked
    lease.maintenanceEnabled = true;
    lease.maintenanceAccessStatus = 'unlocked';
    lease.maintenancePlan = 'paid_unlock';
    lease.maintenanceFee = fee;
    lease.maintenanceTermsAccepted = true;
    lease.maintenanceTermsAcceptedAt = new Date();
    lease.maintenanceUnlockedAt = new Date();
    lease.maintenanceUnlockPaymentId = razorpayPaymentId;
    await lease.save();

    logger.info(`[MAINTENANCE UNLOCKED] Lease ${lease._id} unlocked for property ${propId} by user ${userId}`);

    // Send notification to tenant
    await Notification.create({
        recipient: userId,
        sender: managerId,
        title: '🎉 Maintenance & Repairs Unlocked',
        message: `Maintenance coverage is now active for ${lease.property?.name || 'your property'}. You can submit maintenance requests and track repairs anytime.`,
        type: 'maintenance',
        link: '/maintenance'
    }).catch(e => logger.warn(`Notification notice: ${e.message}`));

    res.status(200).json({
        success: true,
        message: 'Maintenance & Repairs unlocked successfully.',
        data: {
            leaseId: lease._id,
            maintenanceEnabled: true,
            maintenanceAccessStatus: 'unlocked',
            maintenancePlan: 'paid_unlock',
            maintenanceFee: fee,
            unlockedAt: lease.maintenanceUnlockedAt
        }
    });
});
