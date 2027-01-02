import mongoose from 'mongoose';

const leaseSchema = new mongoose.Schema(
  {
    leaseNumber: {
      type: String,
      unique: true,
      required: true,
    },
    property: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Property',
      required: true,
    },
    tenant: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Tenant',
      required: true,
    },
    booking: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking',
    },
    startDate: {
      type: Date,
      required: [true, 'Start date is required'],
    },
    endDate: {
      type: Date,
      required: [true, 'End date is required'],
    },
    rentAmount: {
      type: Number,
      required: [true, 'Rent amount is required'],
      min: 0,
    },
    depositAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    lateFeePerDay: {
      type: Number,
      default: 100,
      min: 0,
    },
    utilities: {
      water: Boolean,
      electricity: Boolean,
      gas: Boolean,
      internet: Boolean,
    },
    terms: String,
    status: {
      type: String,
      enum: ['active', 'terminated', 'expired', 'pending'],
      default: 'pending',
    },
    leaseDecision: {
      type: String,
      enum: ['pending', 'offer_sent', 'renewal_requested', 'moving_out', 'renewed', 'expired'],
      default: 'pending',
    },
    moveOutStatus: {
      type: String,
      enum: ['none', 'requested', 'inspection_scheduled', 'inspection_completed', 'refund_processing', 'completed'],
      default: 'none',
    },
    moveOutNoticeDate: {
      type: Date,
    },
    expectedMoveOutDate: {
      type: Date,
    },
    moveOutReason: {
      type: String,
    },
    moveOutComments: {
      type: String,
    },
    // ══ LEASE-SPECIFIC MAINTENANCE ACCESS CONTROL ══
    maintenanceEnabled: {
      type: Boolean,
      default: false,
    },
    maintenanceAccessStatus: {
      type: String,
      enum: ['not_selected', 'included', 'locked', 'unlocked'],
      default: 'not_selected',
    },
    maintenancePlan: {
      type: String,
      enum: ['none', 'included', 'paid_unlock'],
      default: 'none',
    },
    maintenanceFee: {
      type: Number,
      default: 0,
    },
    maintenanceTermsAccepted: {
      type: Boolean,
      default: false,
    },
    maintenanceTermsAcceptedAt: Date,
    maintenanceTermsVersion: String,
    maintenanceUnlockedAt: Date,
    maintenanceUnlockPaymentId: String,
    maintenanceUnlockOrderId: String,
    propertyVerificationId: {
      type: String,
      index: true,
    },
    propertyQrToken: {
      type: String,
      index: true,
    },
    propertyQrTokenAliases: [
      {
        type: String,
        index: true,
      },
    ],
    propertyVerificationIdAliases: [
      {
        type: String,
        index: true,
      },
    ],
    renewedFrom: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lease',
    },
    renewedTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lease',
    },
    leaseVersion: {
      type: Number,
      default: 1,
    },
    parentLease: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lease',
    },
    lastReminderSent: Date,
    nextReminderDate: Date,
    sentReminders: [{ type: Number }],
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    documents: [
      {
        fileId: { type: mongoose.Schema.Types.ObjectId, ref: 'FileMetadata' },
        name: String,
        url: String,
        legacyUrl: String,
        uploadedAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    signature: {
      type: String, // base64 representation of drawing/upload or typed text representation
    },
    signatureType: {
      type: String,
      enum: ['draw', 'type', 'upload'],
    },
    signedBy: {
      type: String,
    },
    signedAt: {
      type: Date,
    },
    tenantSignatureIp: {
      type: String,
    },
    managerSignature: {
      type: String, // base64 representation of manager drawing/upload or typed text
    },
    managerSignatureType: {
      type: String,
      enum: ['draw', 'type', 'upload'],
    },
    managerSignedBy: {
      type: String,
    },
    managerSignedAt: {
      type: Date,
    },
    managerSignatureIp: {
      type: String,
    },
    documentGeneration: {
      status: {
        type: String,
        enum: ['pending', 'generating', 'completed', 'failed'],
        default: 'pending',
      },
      lastAttempt: Date,
      completedAt: Date,
      retryCount: {
        type: Number,
        default: 0,
      },
      lastError: String,
    },
  },
  {
    timestamps: true,
  }
);

leaseSchema.pre('validate', async function (next) {
  if (!this.leaseNumber) {
    const count = await mongoose.model('Lease').countDocuments();
    this.leaseNumber = `LEASE-${Date.now()}-${count + 1}`;
  }
  next();
});

leaseSchema.index({ property: 1 });
leaseSchema.index({ tenant: 1 });
leaseSchema.index({ status: 1 });

// Phase 4C.6: Compound index for manager property lease aggregation and status queries
leaseSchema.index({ property: 1, status: 1 });

// Phase 4C.6: Compound index for tenant active lease selection & dashboard hydration (ESR: Equality tenant/status -> Sort createdAt)
leaseSchema.index({ tenant: 1, status: 1, createdAt: -1 });

// Phase 4E.3.5: Compound index for bounded legacy QR fallback lookup and status filtering
leaseSchema.index({ propertyQrToken: 1, status: 1 });

/**
 * Post-delete hook: clean up all lease document files from FileMetadata and storage.
 */
leaseSchema.post('deleteOne', { document: true, query: false }, async function () {
  try {
    const FileMetadata = mongoose.model('FileMetadata');
    const { deleteFileFromStorage } = await import('../services/fileService.js');
    const path = (await import('path')).default;
    const metaMap = new Map();

    if (Array.isArray(this.documents)) {
      for (const doc of this.documents) {
        if (doc?.fileId) {
          // Capture provider metadata BEFORE deletion; deleteFileFromStorage removes metadata only after cloud delete succeeds
          const meta = await FileMetadata.findById(doc.fileId);
          if (meta && meta._id) {
            metaMap.set(String(meta._id), meta);
          }
        }
      }
    }

    // Also include any FileMetadata records where relatedEntity is this lease _id (deduplicated by _id)
    const relatedFiles = await FileMetadata.find({ relatedEntity: this._id, relatedModel: 'Lease' });
    for (const meta of relatedFiles) {
      if (meta && meta._id) {
        metaMap.set(String(meta._id), meta);
      }
    }

    for (const meta of metaMap.values()) {
      try {
        const cleanFilename = meta.key ? path.basename(meta.key) : meta.filename;
        await deleteFileFromStorage(meta.key, cleanFilename, {
          storageProvider: meta.storageProvider,
          storageBucket: meta.storageBucket,
          url: meta.url,
        });
      } catch (fileErr) {
        console.error(
          `[Lease.post(deleteOne)] File cleanup failed (fileId=${meta._id}, provider=${meta.storageProvider || 'unknown'}, bucket=${meta.storageBucket || 'none'}, key=${meta.key}):`,
          fileErr.message
        );
      }
    }
  } catch (err) {
    console.error('[Lease.post(deleteOne)] File cleanup error:', err);
  }
});

export default mongoose.model('Lease', leaseSchema);
