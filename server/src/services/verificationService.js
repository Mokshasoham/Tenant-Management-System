import mongoose from 'mongoose';
import verificationRepository from '../repositories/verificationRepository.js';
import trustScoreService from './trustScoreService.js';
import identityVerificationService from './identityVerificationService.js';
import propertyVerificationService from './propertyVerificationService.js';
import digilockerService from './digilockerService.js';
import facialVerificationService from './facialVerificationService.js';
import videoKycService from './videoKycService.js';
import fraudDetectionService from './fraudDetectionService.js';
import sanctionScreeningService from './sanctionScreeningService.js';
import evidenceFusionService from './evidenceFusionService.js';
import complianceLedgerService from './complianceLedgerService.js';
import Counter from '../models/Counter.js';
import User from '../models/User.js';
import Property from '../models/Property.js';
import config from '../config/config.js';
import logger from '../platform/logging/logger.js';
import eventBus from '../platform/events/eventBus.js';
import { EventTypes } from '../platform/events/eventTypes.js';
import { AppError } from '../utils/errorHandling.js';
import { verifyEntityVerificationAccess } from '../utils/verificationAuthHelper.js';

export class VerificationService {
  // ── Number Generator ─────────────────────────────────────────────

  async generateVerificationNumber() {
    const year = new Date().getFullYear();
    const key = `verification_${year}`;

    const counter = await Counter.findOneAndUpdate(
      { _id: key },
      { $inc: { seq: 1 } },
      { upsert: true, new: true }
    );

    const padded = String(counter.seq).padStart(6, '0');
    return `VRF-${year}-${padded}`;
  }

  // ── 1. Initiate Verification ─────────────────────────────────────

  async initiateVerification(entityType, entityId, requesterId) {
    // 1. Check if an active latest version already exists
    const existing = await verificationRepository.findLatestByEntity(entityType, entityId);
    if (existing && ['SUBMITTED', 'DOCUMENTS_UPLOADED', 'AUTO_REVIEW', 'MANAGER_REVIEW', 'ADMIN_REVIEW'].includes(existing.status)) {
      return existing; // Return active in-progress verification
    }

    // 2. Load workflow configuration
    const workflow = await verificationRepository.findWorkflowByType(entityType);
    if (!workflow) {
      throw new AppError(`No active verification workflow found for entity type '${entityType}'`, 400);
    }

    // 3. Build document requirements from workflow steps & templates
    const initialDocuments = [];
    for (const step of workflow.steps || []) {
      if (step.isEnabled && step.documentTypes?.length > 0) {
        for (const docType of step.documentTypes) {
          const template = await verificationRepository.findDocumentTemplate(docType);
          initialDocuments.push({
            templateId: template?._id || null,
            documentType: docType,
            label: template?.label || docType,
            isRequired: step.isRequired,
            reviewStatus: 'PENDING',
            renewalStatus: 'NOT_APPLICABLE',
          });
        }
      }
    }

    const entityModel = entityType === 'PROPERTY' ? 'Property' : 'User';

    const verificationData = {
      entityType,
      entityId,
      entityModel,
      workflowId: workflow._id,
      engineVersion: config.ENGINE_VERSION || 'demo-v1',
      status: 'DRAFT',
      currentStep: workflow.steps?.[0]?.stepKey || 'email',
      completedSteps: [],
      reviewLevels: {
        currentLevel: workflow.levelsRequired?.[0] || 1,
        levelsRequired: workflow.levelsRequired || [1, 3],
      },
      documents: initialDocuments,
      sla: {
        slaHours: workflow.slaConfig?.targetHours || 48,
        slaStatus: 'NOT_STARTED',
        isOverdue: false,
      },
      timeline: [
        {
          event: 'DRAFT_CREATED',
          performedBy: requesterId,
          performedAt: new Date(),
          note: `Verification initiated for ${entityType}`,
        },
      ],
      isDemoVerification: config.DEMO_MODE || false,
    };

    const newVerification = await verificationRepository.createVerification(verificationData);
    logger.info(`[VerificationService] Initiated verification for ${entityType}:${entityId} [ID: ${newVerification._id}]`);
    return newVerification;
  }

  // ── 2. Submit Verification ───────────────────────────────────────

  async submitVerification(verificationId, requesterId) {
    const verification = await verificationRepository.findById(verificationId);
    if (!verification) {
      throw new AppError('Verification document not found', 404);
    }

    if (verification.status !== 'DRAFT' && verification.status !== 'DOCUMENTS_UPLOADED') {
      throw new AppError(`Cannot submit verification in '${verification.status}' status`, 400);
    }

    const now = new Date();
    const vrfNumber = verification.verificationNumber || (await this.generateVerificationNumber());
    const targetHours = verification.sla?.slaHours || 48;
    const targetReviewAt = new Date(now.getTime() + targetHours * 60 * 60 * 1000);

    const updateData = {
      verificationNumber: vrfNumber,
      status: 'SUBMITTED',
      submittedAt: now,
      'sla.submittedAt': now,
      'sla.targetReviewAt': targetReviewAt,
      'sla.slaStatus': 'ON_TIME',
      'sla.isOverdue': false,
    };

    const updated = await verificationRepository.updateVerification(verificationId, updateData);

    await verificationRepository.addTimelineEvent(verificationId, {
      event: 'SUBMITTED',
      performedBy: requesterId,
      performedAt: now,
      note: `Verification submitted under ${vrfNumber}`,
    });

    // Run Fraud Evaluation & Auto-Review Level 1
    await this.evaluateRisk(verificationId);
    await this.runAutoReview(verificationId);

    // Publish domain event
    await eventBus.publish(EventTypes.VERIFICATION.SUBMITTED, {
      verificationId: updated._id,
      verificationNumber: vrfNumber,
      entityType: updated.entityType,
      entityId: updated.entityId,
    });

    return await verificationRepository.findById(verificationId);
  }

  // ── 3. Upload Verification Document ─────────────────────────────

  async uploadVerificationDocument(verificationId, documentType, fileData, requesterId) {
    const verification = await verificationRepository.findById(verificationId);
    if (!verification) {
      throw new AppError('Verification record not found', 404);
    }

    const docIndex = verification.documents.findIndex((d) => d.documentType === documentType);
    const template = await verificationRepository.findDocumentTemplate(documentType);

    let expiryDate = null;
    if (template?.hasExpiry && template?.defaultValidityMonths) {
      expiryDate = new Date();
      expiryDate.setMonth(expiryDate.getMonth() + template.defaultValidityMonths);
    }

    const updatedDoc = {
      templateId: template?._id || null,
      documentType,
      label: template?.label || documentType,
      isRequired: docIndex >= 0 ? verification.documents[docIndex].isRequired : true,
      fileId: fileData.fileId || null,
      filename: fileData.filename,
      url: fileData.url,
      uploadedAt: new Date(),
      expiryDate,
      renewalStatus: expiryDate ? 'VALID' : 'NOT_APPLICABLE',
      daysRemaining: expiryDate ? Math.ceil((expiryDate - new Date()) / (1000 * 60 * 60 * 24)) : null,
      reviewStatus: 'PENDING',
    };

    if (docIndex >= 0) {
      verification.documents[docIndex] = updatedDoc;
    } else {
      verification.documents.push(updatedDoc);
    }

    if (verification.status === 'DRAFT') {
      verification.status = 'DOCUMENTS_UPLOADED';
    }

    verification.timeline.push({
      event: 'DOCUMENTS_UPLOADED',
      performedBy: requesterId,
      performedAt: new Date(),
      note: `Document '${template?.label || documentType}' uploaded`,
    });

    await verification.save();

    await eventBus.publish(EventTypes.VERIFICATION.DOCUMENTS_UPLOADED, {
      verificationId,
      documentType,
      entityId: verification.entityId,
    });

    return verification;
  }

  // ── 4. Resubmit Verification (Versioning) ───────────────────────

  async resubmitVerification(previousVerificationId, requesterId, newDocumentUploads = []) {
    const previous = await verificationRepository.findById(previousVerificationId);
    if (!previous) {
      throw new AppError('Previous verification record not found', 404);
    }

    if (previous.status !== 'REJECTED') {
      throw new AppError('Only rejected verifications can be resubmitted', 400);
    }

    // Mark previous version as non-latest
    await verificationRepository.updateVerification(previousVerificationId, { isLatestVersion: false });

    // Create new version
    const newVersionData = {
      verificationNumber: previous.verificationNumber, // Retain VRF Number across versions
      entityType: previous.entityType,
      entityId: previous.entityId,
      entityModel: previous.entityModel,
      workflowId: previous.workflowId,
      engineVersion: previous.engineVersion,
      submissionVersion: previous.submissionVersion + 1,
      previousVersionId: previous._id,
      isLatestVersion: true,
      status: 'SUBMITTED',
      currentStep: previous.currentStep,
      completedSteps: previous.completedSteps,
      reviewLevels: {
        currentLevel: previous.reviewLevels?.levelsRequired?.[0] || 1,
        levelsRequired: previous.reviewLevels?.levelsRequired || [1, 3],
      },
      documents: previous.documents.map((d) => ({
        ...d.toObject(),
        reviewStatus: 'PENDING',
        rejectionReason: '',
      })),
      sla: {
        submittedAt: new Date(),
        targetReviewAt: new Date(Date.now() + (previous.sla?.slaHours || 48) * 60 * 60 * 1000),
        slaHours: previous.sla?.slaHours || 48,
        slaStatus: 'ON_TIME',
        isOverdue: false,
      },
      timeline: [
        {
          event: 'RESUBMITTED',
          performedBy: requesterId,
          performedAt: new Date(),
          note: `Resubmitted as Version ${previous.submissionVersion + 1}`,
        },
      ],
      isDemoVerification: config.DEMO_MODE || false,
    };

    const newVersion = await verificationRepository.createVerification(newVersionData);
    await this.evaluateRisk(newVersion._id);
    await this.runAutoReview(newVersion._id);

    return await verificationRepository.findById(newVersion._id);
  }

  // ── 5. Fraud Engine Evaluation ──────────────────────────────────

  async evaluateRisk(verificationId) {
    const verification = await verificationRepository.findById(verificationId);
    if (!verification) return;

    let riskScore = 0;
    const riskFlags = {
      duplicateIdentity: false,
      duplicatePhone: false,
      duplicateEmail: false,
      duplicateProperty: false,
      documentExpired: false,
      documentTampered: false,
      suspiciousPattern: false,
    };

    // Rule 1: Document Expiry Check
    const hasExpiredDoc = verification.documents?.some(
      (d) => d.expiryDate && new Date(d.expiryDate) < new Date()
    );
    if (hasExpiredDoc) {
      riskFlags.documentExpired = true;
      riskScore += 15;
    }

    // Rule 2: Duplicate Phone Check (User level)
    if (verification.entityModel === 'User') {
      const user = await User.findById(verification.entityId);
      if (user?.phone) {
        const dupPhone = await User.countDocuments({
          _id: { $ne: user._id },
          phone: user.phone,
        });
        if (dupPhone > 0) {
          riskFlags.duplicatePhone = true;
          riskScore += 25;
        }
      }
    }

    const manualReviewRequired = riskScore >= (config.RISK_THRESHOLD || 40) || riskFlags.duplicatePhone;

    await verificationRepository.updateVerification(verificationId, {
      riskScore,
      riskFlags,
      manualReviewRequired,
      riskEvaluatedAt: new Date(),
    });

    if (manualReviewRequired) {
      await verificationRepository.addTimelineEvent(verificationId, {
        event: 'FLAG_RAISED',
        performedBy: null,
        performedAt: new Date(),
        note: `High risk score (${riskScore}) detected. Manual review flagged.`,
      });

      await eventBus.publish(EventTypes.VERIFICATION.FLAG_RAISED, {
        verificationId,
        riskScore,
        riskFlags,
      });
    }
  }

  // ── 6. Multi-Level Review Progression ────────────────────────────

  async runAutoReview(verificationId) {
    const verification = await verificationRepository.findById(verificationId);
    if (!verification) return;

    const allRequiredUploaded = verification.documents
      .filter((d) => d.isRequired)
      .every((d) => d.url || d.fileId);

    const autoPassed = allRequiredUploaded && verification.riskScore < (config.RISK_THRESHOLD || 40);

    const level1Status = autoPassed ? 'PASSED' : 'FAILED';
    const nextLevel = autoPassed ? (verification.reviewLevels?.levelsRequired?.includes(2) ? 2 : 3) : 1;
    const nextStatus = autoPassed ? (nextLevel === 2 ? 'MANAGER_REVIEW' : 'ADMIN_REVIEW') : 'AUTO_REVIEW';

    await verificationRepository.updateVerification(verificationId, {
      'reviewLevels.level1.status': level1Status,
      'reviewLevels.level1.reviewedAt': new Date(),
      'reviewLevels.level1.remarks': autoPassed ? 'Automated checks passed' : 'Automated checks flagged requirements',
      'reviewLevels.currentLevel': nextLevel,
      status: nextStatus,
    });

    await verificationRepository.addTimelineEvent(verificationId, {
      event: autoPassed ? 'AUTO_REVIEW_PASSED' : 'AUTO_REVIEW_FAILED',
      performedBy: null,
      performedAt: new Date(),
      note: autoPassed ? 'Level 1 auto-review passed' : 'Level 1 auto-review flagged issues',
    });

    await eventBus.publish(
      autoPassed ? EventTypes.VERIFICATION.AUTO_REVIEW_PASSED : EventTypes.VERIFICATION.AUTO_REVIEW_FAILED,
      { verificationId }
    );
  }

  async managerReview(verificationId, managerId, decision, remarks = '') {
    const verification = await verificationRepository.findById(verificationId);
    if (!verification) throw new AppError('Verification record not found', 404);

    const isPassed = decision === 'APPROVE';
    const level2Status = isPassed ? 'PASSED' : 'FAILED';
    const nextStatus = isPassed ? 'ADMIN_REVIEW' : 'REJECTED';

    await verificationRepository.updateVerification(verificationId, {
      'reviewLevels.level2.status': level2Status,
      'reviewLevels.level2.reviewedBy': managerId,
      'reviewLevels.level2.reviewedAt': new Date(),
      'reviewLevels.level2.remarks': remarks,
      'reviewLevels.currentLevel': isPassed ? 3 : 2,
      status: nextStatus,
    });

    await verificationRepository.addTimelineEvent(verificationId, {
      event: isPassed ? 'MANAGER_REVIEW_PASSED' : 'MANAGER_REVIEW_FAILED',
      performedBy: managerId,
      performedAt: new Date(),
      note: `Manager review ${decision.toLowerCase()}: ${remarks}`,
    });

    return await verificationRepository.findById(verificationId);
  }

  async adminApprove(verificationId, adminId, remarks = '') {
    const verification = await verificationRepository.findById(verificationId);
    if (!verification) throw new AppError('Verification record not found', 404);

    const now = new Date();

    await verificationRepository.updateVerification(verificationId, {
      status: 'APPROVED',
      verifiedBy: adminId,
      verifiedAt: now,
      badgeIssuedAt: now,
      verificationRemarks: remarks,
      'reviewLevels.level3.status': 'PASSED',
      'reviewLevels.level3.reviewedBy': adminId,
      'reviewLevels.level3.reviewedAt': now,
      'reviewLevels.level3.remarks': remarks,
      'sla.completedAt': now,
    });

    // Update entity DB status
    if (verification.entityModel === 'Property') {
      await Property.findByIdAndUpdate(verification.entityId, {
        $set: {
          verificationStatus: 'verified',
          verificationApprovedAt: now,
          verifiedBy: adminId,
          verifiedBadge: true,
        },
      });
    } else {
      await User.findByIdAndUpdate(verification.entityId, {
        $set: {
          verificationStatus: 'approved',
          kycStatus: 'approved',
          verificationApprovedAt: now,
          verifiedBy: adminId,
          verificationBadge: true,
        },
      });
    }

    await verificationRepository.addTimelineEvent(verificationId, {
      event: 'APPROVED',
      performedBy: adminId,
      performedAt: now,
      note: `Verification approved by admin: ${remarks}`,
    });

    await verificationRepository.addTimelineEvent(verificationId, {
      event: 'BADGE_ISSUED',
      performedBy: adminId,
      performedAt: now,
      note: 'Verification badge awarded',
    });

    // Update Trust Score
    await trustScoreService.updateTrustScore({
      entityType: verification.entityType,
      entityId: verification.entityId,
      verification,
      reason: 'VERIFICATION_APPROVED',
      triggeredBy: adminId,
      note: remarks,
    });

    await eventBus.publish(EventTypes.VERIFICATION.APPROVED, {
      verificationId,
      entityType: verification.entityType,
      entityId: verification.entityId,
    });

    return await verificationRepository.findById(verificationId);
  }

  async adminReject(verificationId, adminId, remarks = '') {
    const verification = await verificationRepository.findById(verificationId);
    if (!verification) throw new AppError('Verification record not found', 404);

    const now = new Date();

    await verificationRepository.updateVerification(verificationId, {
      status: 'REJECTED',
      verifiedBy: adminId,
      rejectedAt: now,
      verificationRemarks: remarks,
      'reviewLevels.level3.status': 'FAILED',
      'reviewLevels.level3.reviewedBy': adminId,
      'reviewLevels.level3.reviewedAt': now,
      'reviewLevels.level3.remarks': remarks,
      'sla.completedAt': now,
    });

    // Update entity DB status
    if (verification.entityModel === 'Property') {
      await Property.findByIdAndUpdate(verification.entityId, {
        $set: {
          verificationStatus: 'rejected',
          verificationRemarks: remarks,
          verifiedBadge: false,
        },
      });
    } else {
      await User.findByIdAndUpdate(verification.entityId, {
        $set: {
          verificationStatus: 'rejected',
          kycStatus: 'rejected',
          verificationRemarks: remarks,
          verificationBadge: false,
        },
      });
    }

    await verificationRepository.addTimelineEvent(verificationId, {
      event: 'REJECTED',
      performedBy: adminId,
      performedAt: now,
      note: `Verification rejected: ${remarks}`,
    });

    await trustScoreService.updateTrustScore({
      entityType: verification.entityType,
      entityId: verification.entityId,
      verification,
      reason: 'VERIFICATION_REJECTED',
      triggeredBy: adminId,
      note: remarks,
    });

    await eventBus.publish(EventTypes.VERIFICATION.REJECTED, {
      verificationId,
      entityType: verification.entityType,
      entityId: verification.entityId,
      remarks,
    });

    return await verificationRepository.findById(verificationId);
  }

  // ── 7. SLA Recomputation ─────────────────────────────────────────

  recomputeSlaStatus(verification) {
    const { submittedAt, targetReviewAt, slaHours } = verification.sla || {};
    if (!submittedAt) return 'NOT_STARTED';

    const now = Date.now();
    const target = new Date(targetReviewAt).getTime();
    const elapsed = now - new Date(submittedAt).getTime();
    const totalMs = (slaHours || 48) * 3600 * 1000;
    const percentElapsed = (elapsed / totalMs) * 100;

    if (now > target) return 'OVERDUE';
    if (percentElapsed >= 80) return 'AT_RISK';
    return 'ON_TIME';
  }

  // ── 8. VerificationWidgetService (Dashboard Payload Composers) ────

  async getTenantWidget(userId) {
    const verification = await verificationRepository.findLatestByEntity('TENANT', userId);
    const user = await User.findById(userId);
    const history = await trustScoreService.getTrustHistory('TENANT', userId);

    const completed = verification?.completedSteps?.length || 0;
    const total = verification?.workflowId?.steps?.length || 4;

    const isUserApproved = user?.verificationStatus === 'approved' || user?.verificationStatus === 'verified';
    const status = verification ? verification.status : (isUserApproved ? 'APPROVED' : 'UNVERIFIED');

    return {
      trustScore: user?.currentTrustScore || verification?.trustScore || 0,
      trustDelta: history?.[0]?.delta || 0,
      verificationStatus: status,
      verificationBadge: user?.verificationBadge || (verification?.status === 'APPROVED') || false,
      stepsCompleted: completed,
      stepsTotal: total,
      nextStep: verification?.currentStep || 'email',
      completionPercent: verification?.status === 'APPROVED' ? 100 : (Math.round((completed / total) * 100) || 0),
      timeline: verification?.timeline?.slice(-5) || [],
    };
  }

  async getManagerWidget(managerId) {
    const verification = await verificationRepository.findLatestByEntity('MANAGER', managerId);
    const manager = await User.findById(managerId);

    const teamCount = await User.countDocuments({ 'technicianProfile.managerId': managerId });
    const teamVerified = await User.countDocuments({
      'technicianProfile.managerId': managerId,
      verificationStatus: 'approved',
    });

    const propertyCount = await Property.countDocuments({ $or: [{ manager: managerId }, { owner: managerId }] });
    const propertyVerified = await Property.countDocuments({ $or: [{ manager: managerId }, { owner: managerId }], verificationStatus: 'verified' });

    return {
      managerVerification: {
        trustScore: manager?.currentTrustScore || 0,
        status: verification?.status || 'UNVERIFIED',
        verificationBadge: manager?.verificationBadge || false,
      },
      teamVerification: {
        total: teamCount,
        verified: teamVerified,
        percentVerified: teamCount > 0 ? Math.round((teamVerified / teamCount) * 100) : 0,
      },
      propertyVerification: {
        total: propertyCount,
        verified: propertyVerified,
        percentVerified: propertyCount > 0 ? Math.round((propertyVerified / propertyCount) * 100) : 0,
      },
    };
  }

  async getTechnicianWidget(technicianId) {
    const verification = await verificationRepository.findLatestByEntity('TECHNICIAN', technicianId);
    const tech = await User.findById(technicianId);

    return {
      verificationStatus: verification?.status || 'UNVERIFIED',
      trustScore: tech?.currentTrustScore || 0,
      verificationBadge: tech?.verificationBadge || false,
      licenseStatus: 'VALID',
      policeVerificationStatus: 'VALID',
      completionPercent: verification?.status === 'APPROVED' ? 100 : 0,
    };
  }

  async getPropertyWidget(propertyId) {
    if (!propertyId || !mongoose.Types.ObjectId.isValid(String(propertyId))) {
      return {
        trustScore: 0,
        trustDelta: 0,
        verificationStatus: 'UNVERIFIED',
        verificationBadge: 'UNVERIFIED',
        stepsCompleted: 0,
        stepsTotal: 4,
        nextStep: 'ownership',
        completionPercent: 0,
        timeline: [],
      };
    }
    const verification = await verificationRepository.findLatestByEntity('PROPERTY', propertyId);
    const property = await Property.findById(propertyId);
    const history = await trustScoreService.getTrustHistory('PROPERTY', propertyId);

    const completed = verification?.completedSteps?.length || 0;
    const total = verification?.workflowId?.steps?.length || 4;

    return {
      trustScore: property?.currentTrustScore || verification?.trustScore || 0,
      trustDelta: history?.[0]?.delta || 0,
      verificationStatus: verification?.status || (property?.verificationStatus === 'verified' ? 'APPROVED' : 'UNVERIFIED'),
      verificationBadge: property?.verificationBadge || (property?.verificationStatus === 'verified' ? 'GOLD_PROPERTY' : 'UNVERIFIED'),
      stepsCompleted: completed,
      stepsTotal: total,
      nextStep: verification?.currentStep || 'ownership',
      completionPercent: total > 0 ? Math.round((completed / total) * 100) : 0,
      timeline: verification?.timeline?.slice(-5) || [],
    };
  }

  async getAdminWidget() {
    return await verificationRepository.getAdminStatsAggregates();
  }

  async getWidgetData(profile, entityId = null) {
    switch (profile.toUpperCase()) {
      case 'TENANT':
        return await this.getTenantWidget(entityId);
      case 'MANAGER':
        return await this.getManagerWidget(entityId);
      case 'PROPERTY':
        return await this.getPropertyWidget(entityId);
      case 'TECHNICIAN':
        return await this.getTechnicianWidget(entityId);
      case 'ADMIN':
        return await this.getAdminWidget();
      default:
        throw new AppError(`Unknown widget profile '${profile}'`, 400);
    }
  }

  // ── Service Wrappers for Controller Delegation ─────────────────────

  async getVerificationById(id) {
    const doc = await verificationRepository.findById(id);
    if (!doc) {
      throw new AppError('Verification record not found', 404);
    }
    return doc;
  }

  async getPendingQueue(options = {}) {
    return await verificationRepository.findPendingQueue(options);
  }

  async getLatestByEntity(entityType, entityId, caller = null) {
    if (!entityId || !mongoose.Types.ObjectId.isValid(String(entityId))) {
      return null;
    }
    if (!caller) {
      throw new AppError('Caller context is required to access entity verification data', 403);
    }
    const isInternal = caller.isInternal === true || caller.role === 'system';
    if (!isInternal) {
      await verifyEntityVerificationAccess({ user: caller }, entityType, entityId);
    }
    return await verificationRepository.findLatestByEntity(entityType, entityId);
  }

  async getHistoryByEntity(entityType, entityId, caller = null) {
    if (!caller) {
      throw new AppError('Caller context is required to access entity verification data', 403);
    }
    const isInternal = caller.isInternal === true || caller.role === 'system';
    if (!isInternal) {
      await verifyEntityVerificationAccess({ user: caller }, entityType, entityId);
    }
    return await verificationRepository.findHistoryByEntity(entityType, entityId);
  }

  async getTrustHistory(entityType, entityId) {
    return await trustScoreService.getTrustHistory(entityType, entityId);
  }

  async getDocumentTemplates() {
    return await verificationRepository.findAllDocumentTemplates();
  }

  async getWorkflows() {
    return await verificationRepository.findAllWorkflows();
  }

  async updateDraft(verificationId, updateData, requesterId) {
    const verification = await verificationRepository.findById(verificationId);
    if (!verification) {
      throw new AppError('Verification record not found', 404);
    }
    if (verification.status !== 'DRAFT' && verification.status !== 'DOCUMENTS_UPLOADED') {
      throw new AppError(`Cannot update verification in '${verification.status}' status`, 400);
    }
    return await verificationRepository.updateVerification(verificationId, updateData);
  }

  // ── Phase 3.6.1 Identity Verification Delegation ───────────────

  async startIdentityVerification(entityType, entityId, requesterId) {
    return await identityVerificationService.verifyIdentity(
      (await this.initiateVerification(entityType, entityId, requesterId))._id,
      {},
      requesterId
    );
  }

  async verifyIdentity(verificationId, payload, requesterId) {
    return await identityVerificationService.verifyIdentity(verificationId, payload, requesterId);
  }

  async getIdentityStatus(verificationId) {
    return await identityVerificationService.getIdentityStatus(verificationId);
  }

  async retryIdentityVerification(verificationId, payload, requesterId) {
    return await identityVerificationService.verifyIdentity(verificationId, payload, requesterId);
  }

  async unlockIdentity(verificationId, adminUserId, note) {
    return await identityVerificationService.unlockIdentityVerification(verificationId, adminUserId, note);
  }

  // ── Phase 3.6.2 Property Verification Delegation ───────────────

  async startPropertyVerification(entityType, entityId, requesterId) {
    return await propertyVerificationService.verifyProperty(
      (await this.initiateVerification(entityType, entityId, requesterId))._id,
      {},
      requesterId
    );
  }

  async verifyProperty(verificationId, payload, requesterId) {
    return await propertyVerificationService.verifyProperty(verificationId, payload, requesterId);
  }

  async getPropertyStatus(verificationId) {
    return await propertyVerificationService.getPropertyStatus(verificationId);
  }

  async retryPropertyVerification(verificationId, payload, requesterId) {
    return await propertyVerificationService.verifyProperty(verificationId, payload, requesterId);
  }

  async unlockProperty(verificationId, adminUserId, note) {
    return await propertyVerificationService.unlockPropertyVerification(verificationId, adminUserId, note);
  }

  // ── Phase 3.6.3 DigiLocker Integration Delegation ───────────────

  async getDigiLockerConnectUrl(verificationId, requesterId) {
    return await digilockerService.getConnectUrl(verificationId, requesterId);
  }

  async handleDigiLockerCallback(code, state, requesterId) {
    return await digilockerService.handleCallback(code, state, requesterId);
  }

  async getDigiLockerStatus(verificationId) {
    return await digilockerService.getStatus(verificationId);
  }

  async listDigiLockerDocuments(verificationId) {
    return await digilockerService.listDocuments(verificationId);
  }

  async importDigiLockerDocument(verificationId, payload, requesterId) {
    return await digilockerService.importDocument(verificationId, payload, requesterId);
  }

  async disconnectDigiLocker(verificationId, requesterId) {
    return await digilockerService.disconnect(verificationId, requesterId);
  }

  // ── Phase 3.6.4 Facial Verification Delegation ───────────────

  async grantBiometricConsent(verificationId, requesterId, ipAddress) {
    return await facialVerificationService.grantConsent(verificationId, requesterId, ipAddress);
  }

  async revokeBiometricConsent(verificationId, requesterId) {
    return await facialVerificationService.revokeConsent(verificationId, requesterId);
  }

  async verifyFacialBiometrics(verificationId, payload, requesterId) {
    return await facialVerificationService.verifyFacialBiometrics(verificationId, payload, requesterId);
  }

  async getFacialStatus(verificationId) {
    return await facialVerificationService.getStatus(verificationId);
  }

  async retryFacialVerification(verificationId, payload, requesterId) {
    return await facialVerificationService.verifyFacialBiometrics(verificationId, payload, requesterId);
  }

  async unlockFacialVerification(verificationId, adminUserId, note) {
    return await facialVerificationService.unlockFacialVerification(verificationId, adminUserId, note);
  }

  // ── Phase 3.6.5 Video KYC Verification Delegation ────────────

  async grantVideoKycConsent(verificationId, permissions, requesterId, ipAddress) {
    return await videoKycService.grantConsent(verificationId, permissions, requesterId, ipAddress);
  }

  async revokeVideoKycConsent(verificationId, requesterId) {
    return await videoKycService.revokeConsent(verificationId, requesterId);
  }

  async createVideoKycSession(verificationId, metadata, requesterId, userRole) {
    return await videoKycService.createSession(verificationId, metadata, requesterId, userRole);
  }

  async assignVideoKycAgent(verificationId, agentId, agentName, assignedById, actorRole) {
    return await videoKycService.assignAgent(verificationId, agentId, agentName, assignedById, actorRole);
  }

  async submitVideoKycEvaluation(verificationId, evaluationData, agentId, agentRole) {
    return await videoKycService.submitEvaluation(verificationId, evaluationData, agentId, agentRole);
  }

  async getVideoKycStatus(verificationId, userRole) {
    return await videoKycService.getStatus(verificationId, userRole);
  }

  async unlockVideoKyc(verificationId, adminUserId, note) {
    return await videoKycService.unlockVideoKyc(verificationId, adminUserId, note);
  }

  // ── Phase 3.6.6 Fraud Detection Engine Methods ──────────────

  async evaluateVerificationFraud(verificationId, requesterId, options = {}, idempotencyKey = null) {
    return await fraudDetectionService.evaluateVerificationFraud(verificationId, requesterId, options, idempotencyKey);
  }

  async confirmFraud(verificationId, reviewerId, notes = '', actorRole = 'manager', idempotencyKey = null) {
    return await fraudDetectionService.confirmFraud(verificationId, reviewerId, notes, actorRole, idempotencyKey);
  }

  async dismissFraud(verificationId, reviewerId, notes = '', actorRole = 'manager', idempotencyKey = null) {
    return await fraudDetectionService.dismissFraud(verificationId, reviewerId, notes, actorRole, idempotencyKey);
  }

  async getFraudStatus(verificationId, userRole = 'tenant') {
    return await fraudDetectionService.getFraudStatus(verificationId, userRole);
  }

  async unlockFraudDetection(verificationId, adminUserId, note = '') {
    return await fraudDetectionService.unlockFraudDetection(verificationId, adminUserId, note);
  }

  // ── Phase 3.6.7 Global Sanctions, PEP & Adverse Media Screening Methods ──

  async screenSanction(verificationId, requesterUser = {}, options = {}) {
    return await sanctionScreeningService.screenEntity(verificationId, requesterUser, options);
  }

  async getSanctionStatus(verificationId, requesterUser = {}) {
    return await sanctionScreeningService.getSanctionStatus(verificationId, requesterUser);
  }

  async confirmSanctionMatch(verificationId, requesterUser = {}, payload = {}, idempotencyKey = '') {
    return await sanctionScreeningService.confirmSanctionMatch(verificationId, requesterUser, payload, idempotencyKey);
  }

  async dismissSanctionMatch(verificationId, requesterUser = {}, payload = {}, idempotencyKey = '') {
    return await sanctionScreeningService.dismissSanctionMatch(verificationId, requesterUser, payload, idempotencyKey);
  }

  async unlockSanctionScreening(verificationId, requesterUser = {}, payload = {}, idempotencyKey = '') {
    return await sanctionScreeningService.unlockSanctionScreening(verificationId, requesterUser, payload, idempotencyKey);
  }

  // ── Phase 3.6.8 Multi-Engine Evidence Fusion Services ───────────────────

  async synthesizeEvidence(verificationId, requesterUser = {}, options = {}) {
    return await evidenceFusionService.synthesizeEvidence(verificationId, requesterUser, options);
  }

  async getFusionStatus(verificationId, requesterUser = {}) {
    return await evidenceFusionService.getFusionStatus(verificationId, requesterUser);
  }

  async confirmFusionRecommendation(verificationId, requesterUser = {}, payload = {}, idempotencyKey = '') {
    return await evidenceFusionService.confirmFusionRecommendation(verificationId, requesterUser, payload, idempotencyKey);
  }

  async overrideFusionRecommendation(verificationId, requesterUser = {}, payload = {}, idempotencyKey = '') {
    return await evidenceFusionService.overrideFusionRecommendation(verificationId, requesterUser, payload, idempotencyKey);
  }

  async unlockFusion(verificationId, requesterUser = {}, payload = {}, idempotencyKey = '') {
    return await evidenceFusionService.unlockFusion(verificationId, requesterUser, payload, idempotencyKey);
  }

  // ── Phase 3.6.9 Compliance Ledger & Regulatory Audit Methods ───────────

  async getComplianceLedger(verificationId, requesterUser = {}) {
    return await complianceLedgerService.getAuditHistory(verificationId, requesterUser);
  }

  async verifyLedgerIntegrity(verificationId) {
    return await complianceLedgerService.verifyLedgerIntegrity(verificationId);
  }

  async triggerRecertification(verificationId, requesterUser = {}, decision = 'APPROVE', notes = '') {
    return await complianceLedgerService.recertifyVerification(verificationId, decision, requesterUser, notes);
  }

  async downloadCompliancePackage(verificationId, requesterUser = {}, options = {}) {
    return await complianceLedgerService.generateCompliancePackage(verificationId, requesterUser, options);
  }

  // ── Scheduled Maintenance Sweep ──────────────────────────────

  async runVerificationMaintenanceJobs(options = {}) {
    if (this._isMaintenanceRunning) {
      logger.warn('[VerificationService] Scheduled maintenance job is already running, skipping overlapping execution.');
      return { skipped: true, reason: 'OVERLAPPING_EXECUTION' };
    }

    const { abortSignal, isShuttingDown } = options;
    const shouldHalt = () => Boolean(
      abortSignal?.aborted || (typeof isShuttingDown === 'function' ? isShuttingDown() : isShuttingDown)
    );

    if (shouldHalt()) {
      logger.warn('[VerificationService] Maintenance sweep skipped before starting due to abort signal or shutdown.');
      return { skipped: true, reason: abortSignal?.aborted ? 'ABORTED' : 'SHUTTING_DOWN' };
    }

    this._isMaintenanceRunning = true;
    try {
      logger.info('[VerificationService] Starting daily verification maintenance sweep...');

      let abandonedRes = null;
      let videoKycPurgeRes = null;
      let facialPurgeRes = null;
      let fraudPurgeRes = null;
      let sanctionMonitoringRes = null;
      let sanctionPurgeRes = null;
      let fusionPurgeRes = null;
      let recertificationRes = null;
      let haltedEarly = false;

      // Step 1: Reconcile abandoned Video KYC sessions
      abandonedRes = await videoKycService.reconcileAbandonedSessions();

      // Safe step boundary
      if (shouldHalt()) {
        haltedEarly = true;
      } else {
        // Step 2: Purge expired Video KYC metadata
        videoKycPurgeRes = await videoKycService.purgeExpiredVideoKYCMetadata();
      }

      // Safe step boundary
      if (!haltedEarly && shouldHalt()) {
        haltedEarly = true;
      } else if (!haltedEarly) {
        // Step 3: Purge expired Biometric metadata
        facialPurgeRes = await facialVerificationService.purgeExpiredBiometricMetadata();
      }

      // Safe step boundary
      if (!haltedEarly && shouldHalt()) {
        haltedEarly = true;
      } else if (!haltedEarly) {
        // Step 4: Purge expired Fraud metadata
        fraudPurgeRes = await fraudDetectionService.purgeExpiredFraudMetadata();
      }

      // Safe step boundary
      if (!haltedEarly && shouldHalt()) {
        haltedEarly = true;
      } else if (!haltedEarly) {
        // Step 5: Run continuous sanction screening
        sanctionMonitoringRes = await sanctionScreeningService.runContinuousMonitoring(options);
      }

      // Safe step boundary
      if (!haltedEarly && shouldHalt()) {
        haltedEarly = true;
      } else if (!haltedEarly) {
        // Step 6: Purge expired sanction metadata
        sanctionPurgeRes = await sanctionScreeningService.purgeExpiredSanctionMetadata(options);
      }

      // Safe step boundary
      if (!haltedEarly && shouldHalt()) {
        haltedEarly = true;
      } else if (!haltedEarly) {
        // Step 7: Purge expired fusion metadata
        fusionPurgeRes = await evidenceFusionService.purgeExpiredFusionMetadata(options);
      }

      // Safe step boundary
      if (!haltedEarly && shouldHalt()) {
        haltedEarly = true;
      } else if (!haltedEarly) {
        // Step 8: Trigger recertification sweep
        recertificationRes = await complianceLedgerService.triggerRecertificationSweep(options);
      }

      if (haltedEarly) {
        logger.warn('[VerificationService] Verification maintenance sweep halted at safe boundary due to cancellation or shutdown.');
      } else {
        logger.info('[VerificationService] Completed verification maintenance sweep safely.');
      }

      return {
        success: true,
        aborted: haltedEarly,
        abandonedSessionsReconciled: abandonedRes?.modifiedCount || 0,
        videoKycMetadataPurged: videoKycPurgeRes?.modifiedCount || 0,
        facialMetadataPurged: facialPurgeRes?.modifiedCount || 0,
        fraudMetadataPurged: fraudPurgeRes?.modifiedCount || 0,
        sanctionMonitoring: sanctionMonitoringRes?.status || 'COMPLETED',
        sanctionMetadataPurged: sanctionPurgeRes?.purgedCount ?? sanctionPurgeRes ?? 0,
        fusionMetadataPurged: fusionPurgeRes?.purgedCount ?? fusionPurgeRes ?? 0,
        recertificationSweep: recertificationRes || {},
      };
    } catch (err) {
      logger.error(`[VerificationService] Maintenance sweep error: ${err.message}`);
      throw err;
    } finally {
      this._isMaintenanceRunning = false;
    }
  }
}

export default new VerificationService();
