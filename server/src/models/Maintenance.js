import mongoose from 'mongoose';

const noteSchema = new mongoose.Schema({
    text: { type: String, required: true },
    addedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    addedAt: { type: Date, default: Date.now },
    attachmentUrl: { type: String },
});

const attachmentSchema = new mongoose.Schema({
    url: { type: String, required: true },
    fileId: { type: mongoose.Schema.Types.ObjectId, ref: 'FileMetadata' },
    filename: { type: String, required: true },
    mimeType: { type: String },
    fileSizeBytes: { type: Number },
    storageProvider: { type: String, enum: ['mongodb', 'r2', 's3', 'local'] },
    storageBucket: { type: String, default: null },
    storageKey: { type: String, default: null },
    uploadedAt: { type: Date, default: Date.now },
});

const statusHistorySchema = new mongoose.Schema({
    status: { type: String, required: true },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    changedAt: { type: Date, default: Date.now },
    note: { type: String },
});

const ratingSchema = new mongoose.Schema({
    score: { type: Number, min: 1, max: 5 },
    rating: { type: Number, min: 1, max: 5 },
    feedback: { type: String, maxlength: 500 },
    comment: { type: String, maxlength: 500 },
    tags: [{ type: String }],
    wouldRecommend: { type: Boolean, default: true },
    submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    ratedAt: { type: Date, default: Date.now },
    submittedAt: { type: Date, default: Date.now },
});

const auditTrailSchema = new mongoose.Schema({
    field: { type: String, required: true },
    oldValue: { type: String },
    newValue: { type: String },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    changedAt: { type: Date, default: Date.now },
});

const invoiceSchema = new mongoose.Schema({
    title: { type: String, required: true },
    amount: { type: Number, required: true },
    fileUrl: { type: String },
    date: { type: Date, default: Date.now },
});

const maintenanceSchema = new mongoose.Schema(
    {
        title: {
            type: String,
            required: [true, 'Title is required'],
            trim: true,
        },
        description: {
            type: String,
            required: [true, 'Description is required'],
        },
        category: {
            type: String,
            enum: ['plumbing', 'electrical', 'hvac', 'appliance', 'structural', 'pest', 'cleaning', 'other'],
            default: 'other',
        },
        priority: {
            type: String,
            enum: ['low', 'medium', 'high', 'emergency'],
            default: 'medium',
        },
        status: {
            type: String,
            enum: ['open', 'submitted', 'manager_review', 'technician_assigned', 'assigned', 'visit_scheduled', 'technician_en_route', 'work_started', 'waiting_parts', 'in_progress', 'completed_by_technician', 'awaiting_tenant_confirmation', 'completed', 'resolved', 'closed', 'cancelled'],
            default: 'open',
        },
        ticketCode: {
            type: String,
            unique: true,
            sparse: true,
            index: true,
            trim: true,
        },
        ticketNumber: {
            type: String,
            sparse: true,
            index: true,
            trim: true,
        },
        qrToken: {
            type: String,
            sparse: true,
            index: true,
        },
        qrGeneratedAt: Date,
        qrCodeDataUrl: String,
        completionStatus: {
            type: String,
            enum: ['pending', 'in_progress', 'completed_by_technician', 'awaiting_tenant_confirmation', 'resolved'],
            default: 'pending',
        },
        technicianId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
        },
        technicianName: String,
        technicianCompletedAt: Date,
        completionStartedAt: Date,
        completionDetails: {
            workPerformed: { type: String },
            partsUsed: { type: String },
            completionNotes: { type: String },
            completionPhotos: [{ type: String }],
            completedAt: { type: Date },
        },
        tenantResolvedAt: Date,
        resolvedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
        },
        resolutionMethod: {
            type: String,
            enum: ['qr', 'ticket_id', 'manual', 'direct'],
        },
        auditLog: [{
            action: { type: String, required: true },
            userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            userName: { type: String },
            userRole: { type: String },
            timestamp: { type: Date, default: Date.now },
            notes: { type: String },
            method: { type: String },
            metadata: { type: mongoose.Schema.Types.Mixed },
        }],
        property: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Property',
        },
        lease: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Lease',
        },
        unit: {
            type: String,
            trim: true,
        },
        room: {
            type: String,
            trim: true,
        },
        locationDescription: {
            type: String,
            trim: true,
        },
        tenant: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Tenant',
        },
        requestedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        assignedTo: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
        },
        contactPreference: {
            type: String,
            enum: ['phone', 'email', 'sms', 'whatsapp'],
            default: 'email',
        },
        allowPropertyAccess: {
            type: Boolean,
            default: false,
        },
        requestedVisitDate: Date,
        requestedTimeSlot: {
            type: String,
            enum: ['morning', 'afternoon', 'evening'],
        },
        scheduledDate: Date,
        scheduledSlot: {
            type: String,
            enum: ['morning', 'afternoon', 'evening'],
        },
        images: [String],
        attachments: [attachmentSchema],
        beforePhotos: [attachmentSchema],
        duringPhotos: [attachmentSchema],
        afterPhotos: [attachmentSchema],
        completionChecklist: {
            workCompleted: { type: Boolean, default: false },
            photosUploaded: { type: Boolean, default: false },
            materialsRecorded: { type: Boolean, default: false },
            costEntered: { type: Boolean, default: false },
            tenantNotified: { type: Boolean, default: false },
            ratingRequested: { type: Boolean, default: false }
        },

        // --- Phase 3.3.4.2: Field Operations ---
        checkIn: {
            time: { type: Date },
            latitude: { type: Number },
            longitude: { type: Number },
            accuracy: { type: Number },                 // GPS accuracy in meters
            propertyLatitude: { type: Number },         // property's known GPS lat
            propertyLongitude: { type: Number },        // property's known GPS lng
            distanceFromProperty: { type: Number },     // calculated distance in meters
            allowedRadiusMeters: { type: Number, default: 100 },
            isGpsVerified: { type: Boolean, default: false },
            gpsVerificationStatus: {
                type: String,
                enum: ['VERIFIED', 'OUTSIDE_RADIUS', 'GPS_UNAVAILABLE', 'MANUAL_OVERRIDE'],
                default: 'GPS_UNAVAILABLE'
            },
            manualOverrideBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            manualOverrideReason: { type: String },
            manualOverrideAt: { type: Date }
        },
        checkOut: {
            time: { type: Date },
            latitude: { type: Number },
            longitude: { type: Number },
            durationMinutes: { type: Number }
        },
        signature: {
            technicianSignature: {
                dataUrl: { type: String },
                signedAt: { type: Date }
            },
            tenantSignature: {
                dataUrl: { type: String },
                signedBy: { type: String },
                signedAt: { type: Date }
            },
            gpsAtSigning: {
                latitude: { type: Number },
                longitude: { type: Number },
                accuracy: { type: Number }
            },
            deviceId: { type: String },
            ipAddress: { type: String }
        },
        partsUsed: [{
            name: { type: String, required: true },
            quantity: { type: Number, default: 1 },
            unitCost: { type: Number, default: 0 },
            totalCost: { type: Number },
            partNumber: { type: String },
            category: {
                type: String,
                enum: ['pipe', 'valve', 'filter', 'motor', 'electrical', 'hardware', 'other'],
                default: 'other'
            }
        }],
        voiceNotes: [{
            url: { type: String, required: true },
            fileId: { type: mongoose.Schema.Types.ObjectId, ref: 'FileMetadata' },
            filename: { type: String },
            mimeType: { type: String },
            fileSizeBytes: { type: Number },
            storageProvider: { type: String, enum: ['mongodb', 'r2', 's3', 'local'] },
            storageBucket: { type: String, default: null },
            storageKey: { type: String, default: null },
            durationSeconds: { type: Number, default: 0 },
            transcript: { type: String, default: '' },
            uploadedAt: { type: Date, default: Date.now }
        }],
        qrScannedAt: { type: Date },
        fieldChecklist: {
            arrived: { done: { type: Boolean, default: false }, at: { type: Date } },
            inspected: { done: { type: Boolean, default: false }, at: { type: Date } },
            partsRecorded: { done: { type: Boolean, default: false }, at: { type: Date } },
            repairCompleted: { done: { type: Boolean, default: false }, at: { type: Date } },
            photosTaken: { done: { type: Boolean, default: false }, at: { type: Date } },
            signatureCollected: { done: { type: Boolean, default: false }, at: { type: Date } },
            notesAdded: { done: { type: Boolean, default: false }, at: { type: Date } },
            jobCompleted: { done: { type: Boolean, default: false }, at: { type: Date } }
        },
        technicianETA: {
            estimatedMinutes: { type: Number },
            distanceKm: { type: Number },
            updatedAt: { type: Date }
        },

        notes: [noteSchema],
        internalNotes: [noteSchema],
        statusHistory: [statusHistorySchema],
        auditTrail: [auditTrailSchema],
        rating: ratingSchema,
        completionNotes: String,
        actualResolutionTimeMinutes: Number,
        estimatedResolutionTime: String,
        estimatedCost: {
            type: Number,
            min: 0,
        },
        actualCost: {
            type: Number,
            min: 0,
        },
        costTracking: {
            estimated: { type: Number, default: 0 },
            actual: { type: Number, default: 0 },
            materials: { type: Number, default: 0 },
            labor: { type: Number, default: 0 },
            vendorCost: { type: Number, default: 0 },
            invoices: [invoiceSchema],
        },
        isEscalated: { type: Boolean, default: false },
        escalationReason: String,
        mergedInto: { type: mongoose.Schema.Types.ObjectId, ref: 'Maintenance' },
        submissionSource: {
            type: String,
            default: 'web',
        },
        deviceInfo: String,
        createdFromIP: String,
        resolvedAt: Date,
        completedAt: Date,
    },
    {
        timestamps: true,
    }
);

maintenanceSchema.index({ requestedBy: 1 });
maintenanceSchema.index({ property: 1 });
maintenanceSchema.index({ status: 1 });
maintenanceSchema.index({ priority: 1 });

// Phase 4C.6: Compound index for manager property maintenance status count queries
maintenanceSchema.index({ property: 1, status: 1 });

// Phase 4C.6: Compound index for tenant maintenance status count queries
maintenanceSchema.index({ requestedBy: 1, status: 1 });

// Phase 4C.6: Compound index for tenant recent maintenance request listing sorted by recency
maintenanceSchema.index({ requestedBy: 1, createdAt: -1 });

/**
 * Post-delete hook: clean up all maintenance photos, attachments, and voice notes from storage and FileMetadata.
 * Mirrors Lease, Message, Payment, Property, and User deleteOne hooks; captures provider info before deletion.
 */
maintenanceSchema.post('deleteOne', { document: true, query: false }, async function () {
    try {
        const FileMetadata = mongoose.model('FileMetadata');
        const { deleteFileFromStorage } = await import('../services/fileService.js');
        const path = (await import('path')).default;
        const metaMap = new Map();

        const embeddedItems = [
            ...(Array.isArray(this.attachments) ? this.attachments : []),
            ...(Array.isArray(this.beforePhotos) ? this.beforePhotos : []),
            ...(Array.isArray(this.duringPhotos) ? this.duringPhotos : []),
            ...(Array.isArray(this.afterPhotos) ? this.afterPhotos : []),
            ...(Array.isArray(this.voiceNotes) ? this.voiceNotes : []),
        ];

        for (const item of embeddedItems) {
            if (item?.fileId && mongoose.Types.ObjectId.isValid(item.fileId)) {
                const meta = await FileMetadata.findById(item.fileId);
                if (meta && meta._id) {
                    metaMap.set(String(meta._id), meta);
                }
            }
        }

        const relatedFiles = await FileMetadata.find({ relatedEntity: this._id, relatedModel: 'Maintenance' });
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
                console.error(`[Maintenance.post(deleteOne)] File cleanup failed for key ${meta.key}:`, fileErr.message);
            }
        }
    } catch (err) {
        console.error('[Maintenance.post(deleteOne)] File cleanup error:', err);
    }
});

export default mongoose.model('Maintenance', maintenanceSchema);
