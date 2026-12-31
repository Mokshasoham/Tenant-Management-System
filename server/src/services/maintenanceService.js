/**
 * server/src/services/maintenanceService.js
 *
 * Enterprise Service Layer for Maintenance Management Context.
 * Reuses existing StorageProvider, EventBus, Reminder Queue, and Notification Engine.
 */

import mongoose from 'mongoose';
import maintenanceRepository from '../repositories/maintenanceRepository.js';
import path from 'path';
import FileMetadata from '../models/FileMetadata.js';
import { uploadFileBuffer, deleteFileFromStorage } from './fileService.js';
import eventBus from '../platform/events/eventBus.js';
import reminderQueue from '../modules/reminders/queue/reminderQueue.js';
import NotificationService from './NotificationService.js';
import Tenant from '../models/Tenant.js';
import Lease from '../models/Lease.js';
import User from '../models/User.js';
import logger from '../platform/logging/logger.js';
import { AppError } from '../utils/errorHandling.js';
import { generateUniqueTicketCode, generateQrData } from './maintenanceTicketService.js';

export class MaintenanceService {
  /**
   * Validates Maintenance Request payload.
   */
  validateRequest(data) {
    const errors = [];
    if (!data.title || !data.title.trim()) errors.push('Title is required');
    if (!data.description || !data.description.trim()) errors.push('Description is required');
    if (!data.category) errors.push('Category is required');
    if (!data.priority) errors.push('Priority is required');
    return {
      isValid: errors.length === 0,
      errors
    };
  }

  /**
   * Publishes domain events to EventBus.
   */
  async publishEvents(eventType, payload) {
    try {
      await eventBus.publish(eventType, payload);
    } catch (err) {
      logger.error(`[MaintenanceService] Failed to publish event ${eventType}:`, err);
    }
  }

  /**
   * Creates a new Enterprise Maintenance Request.
   */
  async createRequest(data, userContext, reqMeta = {}) {
    const validation = this.validateRequest(data);
    if (!validation.isValid) {
      throw new AppError(`Validation Failed: ${validation.errors.join('; ')}`, 400);
    }

    const userId = userContext.userId || userContext._id || userContext.id;
    const userRole = userContext.role;

    // Strict Tenant Ownership & Lease Association Guard
    if (userRole === 'tenant' && mongoose.connection?.readyState === 1) {
      try {
        const user = await User.findById(userId);
        const tenantRecords = await Tenant.find({ email: user?.email || userContext.email });
        const tenantIds = tenantRecords.map(t => t._id.toString());
        if (userId) tenantIds.push(userId.toString());
        if (user?._id) tenantIds.push(user._id.toString());

        const targetLeaseId = data.lease || data.leaseId;
        if (targetLeaseId) {
          const lease = await Lease.findById(targetLeaseId);
          if (!lease) {
            throw new AppError('Selected lease not found', 404);
          }
          if (tenantIds.length > 0 && !tenantIds.includes(lease.tenant.toString())) {
            throw new AppError('You are not authorized to submit maintenance requests for this lease', 403);
          }
          data.lease = lease._id;
          data.property = lease.property;
          data.tenant = lease.tenant;
        } else {
          const activeLeases = await Lease.find({
            tenant: { $in: tenantIds },
            status: { $in: ['active', 'pending'] }
          }).sort({ createdAt: -1 });

          if (activeLeases.length === 1) {
            data.lease = activeLeases[0]._id;
            if (!data.property) data.property = activeLeases[0].property;
            if (!data.tenant) data.tenant = activeLeases[0].tenant;
          } else if (data.property) {
            const matchingLease = activeLeases.find(l => l.property.toString() === data.property.toString());
            if (matchingLease) {
              data.lease = matchingLease._id;
              data.tenant = matchingLease.tenant;
            }
          }
        }

        // Enforce lease-specific maintenance coverage
        if (data.lease) {
          const leaseDoc = await Lease.findById(data.lease);
          if (leaseDoc && leaseDoc.maintenanceEnabled === false) {
            const err = new AppError('Maintenance & Repairs is not enabled for this property.', 403);
            err.code = 'MAINTENANCE_LOCKED';
            err.canUnlock = true;
            err.leaseId = leaseDoc._id;
            throw err;
          }
        }
      } catch (guardErr) {
        if (guardErr.statusCode || guardErr.code === 'MAINTENANCE_LOCKED') {
          throw guardErr;
        }
        logger.warn(`[MaintenanceService] Non-fatal tenant guard check issue: ${guardErr.message}`);
      }
    }

    // 1. Generate Unique Ticket Code and QR Data
    const ticketCode = data.ticketCode || (await generateUniqueTicketCode().catch(() => null)) || `TMS-MNT-${Date.now()}`;
    const qrData = await generateQrData(ticketCode).catch(() => ({ qrToken: null, qrCodeDataUrl: null, qrGeneratedAt: null }));

    const requestData = {
      ...data,
      requestedBy: userId,
      status: 'open',
      ticketCode,
      ticketNumber: ticketCode,
      qrToken: qrData.qrToken,
      qrCodeDataUrl: qrData.qrCodeDataUrl,
      qrGeneratedAt: qrData.qrGeneratedAt || new Date(),
      completionStatus: 'pending',
      submissionSource: data.submissionSource || 'web',
      createdFromIP: reqMeta.ip || '127.0.0.1',
      deviceInfo: reqMeta.userAgent || 'Web Client',
      auditLog: [{
        action: 'REQUEST_CREATED',
        userId,
        userName: userContext.name || userContext.email || 'Tenant Requester',
        userRole: userRole || 'tenant',
        timestamp: new Date(),
        notes: `Maintenance ticket "${data.title}" submitted. Ticket ID: ${ticketCode}`,
        method: 'web_portal'
      }]
    };

    const request = await maintenanceRepository.create(requestData);

    const isEmergency = data.priority === 'emergency';
    const eventName = isEmergency ? 'maintenance.emergency.created' : 'maintenance.created';

    // 2. Publish Domain Events via EventBus
    await this.publishEvents(eventName, {
      ticketId: request._id,
      title: request.title,
      category: request.category,
      priority: request.priority,
      requestedBy: userId,
      propertyId: request.property,
      timestamp: new Date().toISOString()
    });

    if (request.requestedVisitDate || request.requestedTimeSlot) {
      await this.publishEvents('maintenance.visit.requested', {
        ticketId: request._id,
        requestedVisitDate: request.requestedVisitDate,
        requestedTimeSlot: request.requestedTimeSlot
      });
    }

    // 3. Create SLA Reminders via Reminder Engine
    const slaMinutes = isEmergency ? 30 : 1440; // 30 mins vs 24 hours
    const scheduledFor = new Date(Date.now() + slaMinutes * 60 * 1000).toISOString();

    await reminderQueue.enqueueReminder({
      idempotencyKey: `maint_sla_${request._id}_${Date.now()}`,
      recipientId: userId,
      recipientType: 'User',
      recipientEmail: userContext.email || 'tenant@system.com',
      channel: 'email',
      templateId: 'maintenance_sla_alert',
      scheduledFor,
      entityType: 'Maintenance',
      entityId: request._id.toString(),
      metadata: {
        ticketId: request._id,
        title: request.title,
        priority: request.priority,
        slaMinutes
      }
    }).catch(err => logger.warn('[MaintenanceService] Reminder enqueue warning:', err.message));

    // 4. Send Notifications to Tenant & Managers via Notification Engine
    const managers = await User.find({ role: { $in: ['manager', 'admin'] }, isActive: true }, '_id email').lean();

    for (const m of managers) {
      if (m._id.toString() !== userId.toString()) {
        await NotificationService.notify({
          recipient: m._id,
          category: 'maintenance',
          event: isEmergency ? 'emergency_created' : 'created',
          title: isEmergency ? '🚨 EMERGENCY Maintenance Request' : 'New Maintenance Request',
          description: `Request "${request.title}" (${request.priority.toUpperCase()}) submitted.`,
          sourceModule: 'maintenance',
          entityType: 'Maintenance',
          entityId: request._id,
          priority: isEmergency ? 'high' : 'medium'
        }).catch(err => logger.warn('[MaintenanceService] Notification send error:', err.message));
      }
    }

    return request;
  }

  /**
   * Updates Maintenance Ticket status and handles lifecycle side effects.
   */
  async updateStatus(ticketId, newStatus, userContext, note = '') {
    const userId = userContext.userId || userContext._id || userContext.id;
    const request = await maintenanceRepository.findById(ticketId);
    if (!request) throw new AppError('Maintenance request not found', 404);

    const oldStatus = request.status;

    // --- Module 3: Backend Completion Guard ---
    if (['completed', 'resolved'].includes(newStatus) && userContext.role === 'technician') {
      const missingRequirements = [];

      if (!request.checkIn?.time) {
        missingRequirements.push('Check-in record (GPS check-in required)');
      }
      if (!request.checkOut?.time) {
        missingRequirements.push('Check-out record (On-site work completed check-out required)');
      }
      const hasBefore = (request.beforePhotos && request.beforePhotos.length > 0) || (request.attachments && request.attachments.length > 0);
      if (!hasBefore) {
        missingRequirements.push('At least 1 Before photo');
      }
      if (!request.afterPhotos || request.afterPhotos.length === 0) {
        missingRequirements.push('At least 1 After photo');
      }
      const hasSignature = request.signature?.technicianSignature?.dataUrl || request.signature?.tenantSignature?.dataUrl;
      if (!hasSignature) {
        missingRequirements.push('Digital signature (Technician or Tenant signature required)');
      }

      if (missingRequirements.length > 0) {
        throw new AppError(
          `Cannot complete ticket. Missing required steps:\n• ${missingRequirements.join('\n• ')}`,
          400
        );
      }
    }

    // Update status and push statusHistory entry
    const updated = await maintenanceRepository.addStatusHistory(ticketId, newStatus, userId, note);

    if (['completed', 'resolved'].includes(newStatus)) {
      updated.completedAt = new Date();
      updated.resolvedAt = new Date();
      if (request.createdAt) {
        updated.actualResolutionTimeMinutes = Math.round((Date.now() - new Date(request.createdAt).getTime()) / (1000 * 60));
      }
      await updated.save();

      // Publish completion event
      await this.publishEvents('maintenance.completed', {
        ticketId,
        completedAt: updated.completedAt,
        resolutionMinutes: updated.actualResolutionTimeMinutes
      });

      // Request tenant feedback
      await this.publishEvents('maintenance.feedback.requested', {
        ticketId,
        tenantId: request.requestedBy
      });
    } else if (newStatus === 'cancelled') {
      await this.publishEvents('maintenance.cancelled', { ticketId, cancelledBy: userId });
    }

    // Cancel old pending SLA reminders for this ticket upon status transition
    await reminderQueue.cancelByEntity('Maintenance', ticketId.toString(), `Status updated from ${oldStatus} to ${newStatus}`).catch(() => {});

    // Publish lifecycle events
    await this.publishEvents('maintenance.status.changed', {
      ticketId,
      oldStatus,
      newStatus,
      changedBy: userId
    });

    await this.publishEvents('maintenance.timeline.updated', {
      ticketId,
      status: newStatus,
      timestamp: new Date().toISOString()
    });

    // Send notifications to Tenant
    if (request.requestedBy) {
      const recipientId = request.requestedBy._id || request.requestedBy;
      await NotificationService.notify({
        recipient: recipientId,
        category: 'maintenance',
        event: 'status_updated',
        title: `Maintenance Request ${newStatus.replace('_', ' ').toUpperCase()}`,
        description: `Your ticket "${request.title}" status changed to ${newStatus.replace('_', ' ')}.`,
        sourceModule: 'maintenance',
        entityType: 'Maintenance',
        entityId: ticketId,
        priority: 'medium'
      }).catch(err => logger.warn('[MaintenanceService] Status notification error:', err.message));
    }

    return updated;
  }

  /**
   * Adds a comment/note to a maintenance ticket.
   */
  async addComment(ticketId, text, userContext, attachmentUrl = null) {
    const userId = userContext.userId || userContext._id || userContext.id;
    const updated = await maintenanceRepository.addComment(ticketId, text, userId, attachmentUrl);

    await this.publishEvents('maintenance.comment.created', {
      ticketId,
      commentBy: userId,
      hasAttachment: !!attachmentUrl
    });

    return updated;
  }

  /**
   * Adds a private internal note (Manager <-> Technician only).
   */
  async addInternalNote(ticketId, text, userContext, attachmentUrl = null) {
    const userId = userContext.userId || userContext._id || userContext.id;
    const updated = await maintenanceRepository.addInternalNote(ticketId, text, userId, attachmentUrl);

    await this.publishEvents('maintenance.internal_note.created', {
      ticketId,
      addedBy: userId
    });

    return updated;
  }

  /**
   * Updates cost tracking & expenses for a work order.
   */
  async updateCostTracking(ticketId, costData, userContext) {
    const userId = userContext.userId || userContext._id || userContext.id;
    const updated = await maintenanceRepository.updateCostTracking(ticketId, costData);

    await maintenanceRepository.addAuditLog(ticketId, 'costTracking', 'Previous Costs', `Est: ₹${costData.estimated}, Act: ₹${costData.actual}`, userId);
    await this.publishEvents('maintenance.cost.updated', { ticketId, costData, updatedBy: userId });

    return updated;
  }

  /**
   * Escalates a maintenance ticket to Emergency priority.
   */
  async escalateTicket(ticketId, reason, userContext) {
    const userId = userContext.userId || userContext._id || userContext.id;
    const updated = await maintenanceRepository.escalateTicket(ticketId, reason);

    await maintenanceRepository.addAuditLog(ticketId, 'isEscalated', 'false', `Escalated: ${reason}`, userId);
    await this.publishEvents('maintenance.escalated', { ticketId, reason, escalatedBy: userId });

    return updated;
  }

  /**
   * Merges a duplicate ticket into a primary ticket.
   */
  async mergeTicket(ticketId, targetId, userContext) {
    const userId = userContext.userId || userContext._id || userContext.id;
    const updated = await maintenanceRepository.mergeTicket(ticketId, targetId);

    await maintenanceRepository.addAuditLog(ticketId, 'mergedInto', 'none', targetId, userId);
    await this.publishEvents('maintenance.merged', { ticketId, targetId, mergedBy: userId });

    return updated;
  }

  /**
   * Updates completion checklist before closing ticket.
   */
  async updateChecklist(ticketId, checklistData, userContext) {
    const userId = userContext.userId || userContext._id || userContext.id;
    const request = await maintenanceRepository.findById(ticketId);
    if (!request) throw new AppError('Ticket not found', 404);

    request.completionChecklist = { ...request.completionChecklist, ...checklistData };
    await request.save();

    await maintenanceRepository.addAuditLog(ticketId, 'completionChecklist', 'Pending', JSON.stringify(checklistData), userId);
    return request;
  }

  /**
   * Submits tenant rating & feedback for a completed/resolved maintenance ticket.
   */
  async addRating(ticketId, ratingData, userContext) {
    const request = await maintenanceRepository.findById(ticketId);
    if (!request) throw new AppError('Maintenance request not found', 404);

    const userId = userContext?.userId || userContext?._id || userContext?.id;

    // Rule 1: Verification that user is tenant who requested it (or admin/manager override)
    if (userContext?.role === 'tenant' && String(request.requestedBy?._id || request.requestedBy) !== String(userId)) {
      throw new AppError('Only the tenant who created this maintenance request can submit feedback.', 403);
    }

    // Rule 2: Request status must be resolved or completed
    const allowedStatuses = ['resolved', 'completed', 'closed'];
    if (!allowedStatuses.includes(request.status)) {
      throw new AppError('Feedback can only be submitted for completed or resolved maintenance requests.', 400);
    }

    // Rule 3: Check duplicate feedback
    if (request.rating?.score || request.rating?.rating) {
      throw new AppError('Feedback has already been submitted for this maintenance request.', 400);
    }

    // Rule 4: Verify assigned technician exists
    if (!request.assignedTo) {
      throw new AppError('Cannot submit feedback for a ticket with no assigned technician.', 400);
    }

    const updated = await maintenanceRepository.addRating(ticketId, {
      ...ratingData,
      submittedBy: userId
    });

    await this.publishEvents('maintenance.feedback.submitted', {
      ticketId,
      score: ratingData.rating || ratingData.score,
      feedback: ratingData.comment || ratingData.feedback,
      technicianId: request.assignedTo._id || request.assignedTo
    });

    return updated;
  }

  /**
   * Uploads and attaches files to a maintenance request.
   */
  async uploadAttachments(ticketId, files = []) {
    const request = await maintenanceRepository.findById(ticketId);
    if (!request) throw new AppError('Maintenance request not found', 404);

    if (!files || files.length === 0) {
      throw new AppError('No files uploaded', 400);
    }

    if ((request.attachments?.length || 0) + files.length > 10) {
      throw new AppError('Maximum 10 attachments allowed per maintenance request', 400);
    }

    // Validate sizes before uploading any file
    for (const file of files) {
      if (file.size > 20 * 1024 * 1024) {
        throw new AppError(`File '${file.originalname}' exceeds 20MB limit`, 400);
      }
    }

    // Atomic batching: upload all first -> track newly created -> append each -> rollback new on any failure
    const uploadedRecords = [];
    const newlyCreatedFiles = [];

    try {
      for (const file of files) {
        const filename = `maint_${ticketId}_${Date.now()}_${file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_')}`;
        const uploadResult = await uploadFileBuffer({
          buffer: file.buffer,
          filename,
          mimeType: file.mimetype,
          category: 'maintenance',
          uploaderId: request.requestedBy || null,
          relatedEntityId: request._id || ticketId,
          relatedModelName: 'Maintenance',
        });

        if (uploadResult && !uploadResult._isDeduplicated && uploadResult.key) {
          newlyCreatedFiles.push({
            key: uploadResult.key,
            filename: path.basename(uploadResult.key),
            storageProvider: uploadResult.storageProvider,
            storageBucket: uploadResult.storageBucket || null,
            url: uploadResult.url,
          });
        }

        uploadedRecords.push({
          fileId: uploadResult._id,
          url: uploadResult.url,
          filename: file.originalname,
          mimeType: file.mimetype,
          fileSizeBytes: file.size,
          storageProvider: uploadResult.storageProvider,
          storageBucket: uploadResult.storageBucket || null,
          storageKey: uploadResult.key || null,
          uploadedAt: new Date()
        });
      }

      for (const attachmentData of uploadedRecords) {
        await maintenanceRepository.appendAttachment(ticketId, attachmentData);
      }
    } catch (err) {
      for (const item of newlyCreatedFiles) {
        try {
          await deleteFileFromStorage(item.key, item.filename, {
            storageProvider: item.storageProvider,
            storageBucket: item.storageBucket,
            url: item.url,
            forceMetadataCleanup: true, // Strictly pre-commit rollback
          });
        } catch (rollbackErr) {
          logger.error(`[MaintenanceService Rollback] Failed to clean up ${item.key} (provider=${item.storageProvider}, bucket=${item.storageBucket}): ${rollbackErr.message}`);
        }
      }
      throw err;
    }

    await this.publishEvents('maintenance.attachment.uploaded', {
      ticketId,
      fileCount: uploadedRecords.length,
      timestamp: new Date().toISOString()
    });

    return await maintenanceRepository.findById(ticketId);
  }

  /**
   * Deletes an attachment from a maintenance request using exact fileId or canonical URL match.
   * Fails closed (409) when FileMetadata is missing; never silently swallows deletion errors.
   */
  async deleteAttachment(ticketId, attachmentUrl, fileId = null) {
    if (!fileId && !attachmentUrl) {
      throw new AppError('fileId or attachmentUrl is required', 400);
    }
    if (fileId && !mongoose.Types.ObjectId.isValid(fileId)) {
      throw new AppError('Invalid fileId format', 400);
    }

    const request = await maintenanceRepository.findById(ticketId);
    if (!request) throw new AppError('Maintenance request not found', 404);

    const attachments = Array.isArray(request.attachments) ? request.attachments : [];
    const matched = attachments.filter((a) => {
      if (fileId) {
        const aFileId = a?.fileId ? String(a.fileId) : '';
        const canonicalUrl = `/api/files/download/${String(fileId)}`;
        return aFileId === String(fileId) || a?.url === canonicalUrl;
      }
      return typeof attachmentUrl === 'string' && attachmentUrl.length > 0 && a?.url === attachmentUrl;
    });

    if (matched.length === 0) {
      throw new AppError('Attachment not found in this ticket', 404);
    }
    if (matched.length > 1) {
      throw new AppError('Multiple attachments matched; specify fileId to delete safely.', 409);
    }

    const attachment = matched[0];
    const rawFileId = fileId
      || attachment.fileId
      || (attachment.url?.includes('/api/files/download/')
        ? attachment.url.split('/api/files/download/')[1]?.split('?')[0]?.trim()
        : null);

    let meta = null;
    if (rawFileId && mongoose.Types.ObjectId.isValid(rawFileId)) {
      meta = await FileMetadata.findById(rawFileId);
    } else if (attachment.url) {
      meta = await FileMetadata.findOne({ url: attachment.url });
    }

    if (!meta) {
      logger.error(`[MaintenanceService] Missing FileMetadata for ticket ${ticketId}, fileId=${rawFileId || 'none'}. Refusing delete to preserve attachment reference.`);
      throw new AppError('Cannot delete attachment: file metadata not found; ticket reference preserved for recovery.', 409);
    }

    const cleanName = meta.key ? path.basename(meta.key) : meta.filename;
    // Propagate cloud delete failures so attachment reference and metadata stay intact
    await deleteFileFromStorage(meta.key, cleanName, {
      storageProvider: meta.storageProvider,
      storageBucket: meta.storageBucket,
      url: meta.url,
    });

    return await maintenanceRepository.deleteAttachment(ticketId, attachment.url);
  }

  /**
   * Schedules a visit for a maintenance ticket.
   */
  async scheduleVisit(ticketId, visitDate, timeSlot) {
    const request = await maintenanceRepository.update(ticketId, {
      requestedVisitDate: visitDate,
      requestedTimeSlot: timeSlot,
      scheduledDate: visitDate,
      scheduledSlot: timeSlot,
      status: 'visit_scheduled'
    });

    await this.publishEvents('maintenance.visit.requested', {
      ticketId,
      visitDate,
      timeSlot
    });

    return request;
  }
}

const maintenanceServiceSingleton = new MaintenanceService();
export default maintenanceServiceSingleton;
