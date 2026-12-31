import mongoose from 'mongoose';

const paymentSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['rent', 'security_deposit', 'late_fee', 'subscription', 'commission', 'refund', 'payout', 'maintenance_unlock'],
      default: 'rent'
    },
    // References - Made optional since some payments (like subscriptions or payouts) 
    // don't have a lease or tenant, they just have an owner.
    lease: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lease',
    },
    tenant: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Tenant',
    },
    property: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Property',
    },
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    amount: {
      type: Number,
      required: [true, 'Amount is required'],
      min: 0,
    },
    amountPaid: {
      type: Number,
      default: 0,
      min: 0,
    },
    commissionAmount: {
      type: Number,
      default: 0,
    },
    netAmount: {
      type: Number,
      default: 0,
    },
    // Platform Revenue & Breakdown extensions
    rentAmount: {
      type: Number,
    },
    platformFee: {
      type: Number,
      default: 0,
    },
    platformFeePercentage: {
      type: Number,
    },
    taxAmount: {
      type: Number,
      default: 0,
    },
    totalAmount: {
      type: Number,
    },
    currency: {
      type: String,
      default: 'INR',
    },
    feePayer: {
      type: String,
      default: 'tenant',
    },
    managerGrossAmount: {
      type: Number,
    },
    managerCommission: {
      type: Number,
      default: 0,
    },
    managerNetAmount: {
      type: Number,
    },
    platformRevenue: {
      type: Number,
      default: 0,
    },
    providerFee: {
      type: Number,
      default: 0,
    },
    providerTax: {
      type: Number,
      default: 0,
    },
    razorpayOrderId: String,
    razorpaySignature: String,
    providerStatus: String,
    transaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PaymentTransaction',
    },
    paymentDate: Date,
    dueDate: {
      type: Date,
    },
    status: {
      type: String,
      enum: ['pending', 'partially_paid', 'paid', 'overdue', 'cancelled'],
      default: 'pending',
    },
    paymentMethod: {
      type: String,
      enum: ['cash', 'check', 'transfer', 'card', 'other'],
    },
    reference: String,
    stripePaymentIntentId: String,
    razorpayPaymentId: String,
    invoiceUrl: String,
    fileId: { type: mongoose.Schema.Types.ObjectId, ref: 'FileMetadata' },
    legacyUrl: String,
    notes: String,
    lateFeeApplied: {
      type: Boolean,
      default: false
    },
    lateFee: {
      type: Number,
      default: 0,
      min: 0,
    },
    lateFeePerDay: {
      type: Number,
      default: 100,
      min: 0,
    },
    daysLate: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalDue: {
      type: Number,
    },
    paymentPeriodStart: Date,
    paymentPeriodEnd: Date,
    paidAt: Date,
    receipts: [
      {
        amount: Number,
        date: Date,
        method: String,
        reference: String,
      },
    ],
    bill: { type: mongoose.Schema.Types.ObjectId, ref: 'Bill' },
    isMock: {
      type: Boolean,
      default: false,
    },
    sideEffects: {
      invoice: {
        status: {
          type: String,
          enum: ['PENDING', 'STAGED', 'COMMITTED', 'COMMIT_INDETERMINATE', 'FAILED'],
          default: 'PENDING',
        },
        fileId: { type: mongoose.Schema.Types.ObjectId, ref: 'FileMetadata' },
        key: String,
        leaseVersion: { type: Number, default: 1 },
        attempt: { type: Number, default: 0 },
        updatedAt: Date,
        lastError: String,
      },
      email: {
        status: {
          type: String,
          enum: ['PENDING', 'SENT', 'FAILED'],
          default: 'PENDING',
        },
        sentAt: Date,
        lastError: String,
      },
    },
  },
  {
    timestamps: true,
  }
);

paymentSchema.index({ lease: 1 });
paymentSchema.index({ tenant: 1 });
paymentSchema.index({ owner: 1 });
paymentSchema.index({ status: 1 });
paymentSchema.index({ dueDate: 1 });

// Phase 4C.6: Compound index for payment collection analytics & manager payment reports (ESR: Equality property -> Range dueDate)
paymentSchema.index({ property: 1, dueDate: 1 });

// Phase 4C.6: Compound index for lease payment status aggregation (outstanding balance, overdue count)
paymentSchema.index({ lease: 1, status: 1 });

// Phase 4C.6: Compound index for tenant payment history & status filtering
paymentSchema.index({ tenant: 1, status: 1 });

/**
 * Post-delete hook: clean up invoice FileMetadata records and storage when a payment is deleted.
 */
paymentSchema.post('deleteOne', { document: true, query: false }, async function () {
  try {
    const FileMetadata = mongoose.model('FileMetadata');
    const { deleteFileFromStorage } = await import('../services/fileService.js');
    const path = (await import('path')).default;
    const seenIds = new Set();

    // Find all FileMetadata records related to this payment (invoice PDFs)
    const relatedFiles = await FileMetadata.find({ relatedEntity: this._id, relatedModel: 'Payment' });
    for (const meta of relatedFiles) {
      if (!meta || !meta._id) continue;
      const idKey = String(meta._id);
      if (seenIds.has(idKey)) continue;
      seenIds.add(idKey);

      try {
        const cleanFilename = meta.key ? path.basename(meta.key) : meta.filename;
        await deleteFileFromStorage(meta.key, cleanFilename, {
          storageProvider: meta.storageProvider,
          storageBucket: meta.storageBucket,
          url: meta.url,
        });
      } catch (fileErr) {
        console.error(
          `[Payment.post(deleteOne)] File cleanup failed (fileId=${meta._id}, provider=${meta.storageProvider || 'unknown'}, bucket=${meta.storageBucket || 'none'}, key=${meta.key}):`,
          fileErr.message
        );
      }
    }
  } catch (err) {
    console.error('[Payment.post(deleteOne)] File cleanup error:', err);
  }
});

export default mongoose.model('Payment', paymentSchema);

