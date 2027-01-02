import mongoose from 'mongoose';

const messageSchema = new mongoose.Schema(
    {
        sender: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        receiver: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        content: {
            type: String,
            required: [true, 'Message content is required'],
            trim: true,
        },
        read: {
            type: Boolean,
            default: false,
        },
        property: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Property',
        },
        booking: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Booking',
        },
        attachments: [
            {
                fileId: { type: mongoose.Schema.Types.ObjectId, ref: 'FileMetadata' },
                url: String,
                legacyUrl: String,
                fileType: String,
                fileName: String,
            }
        ],
        readAt: {
            type: Date,
            default: null,
        },
        isDeleted: {
            type: Boolean,
            default: false,
        },
        deletedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
        }
    },
    {
        timestamps: true,
    }
);

// Phase 4C.6: Compound indexes for bidirectional cursor pagination & conversation queries (ESR: sender/receiver, isDeleted -> createdAt, _id)
messageSchema.index({ sender: 1, receiver: 1, isDeleted: 1, createdAt: -1, _id: -1 });
messageSchema.index({ receiver: 1, sender: 1, isDeleted: 1, createdAt: -1, _id: -1 });

// Phase 4C.6: Compound index for unread count aggregation and mark-as-read batch updates
messageSchema.index({ receiver: 1, read: 1, sender: 1 });

/**
 * Post-delete hook: clean up FileMetadata records and S3/DB storage for all attachments.
 * Triggered when a message document is hard-deleted (deleteOne / findOneAndDelete).
 */
messageSchema.post('deleteOne', { document: true, query: false }, async function () {
    if (this.attachments && this.attachments.length > 0) {
        try {
            const FileMetadata = mongoose.model('FileMetadata');
            const { deleteFileFromStorage } = await import('../services/fileService.js');
            const path = (await import('path')).default;
            const seenIds = new Set();

            for (const att of this.attachments) {
                if (!att?.fileId) continue;
                try {
                    // Capture provider metadata BEFORE deletion; deleteFileFromStorage preserves metadata on cloud failure
                    const meta = await FileMetadata.findById(att.fileId);
                    if (!meta || !meta._id) continue;
                    const idKey = String(meta._id);
                    if (seenIds.has(idKey)) continue;
                    seenIds.add(idKey);

                    const cleanFilename = meta.key ? path.basename(meta.key) : meta.filename;
                    await deleteFileFromStorage(meta.key, cleanFilename, {
                        storageProvider: meta.storageProvider,
                        storageBucket: meta.storageBucket,
                        url: meta.url,
                    });
                } catch (fileErr) {
                    console.error(`[Message.post(deleteOne)] File cleanup failed for fileId=${att.fileId}:`, fileErr.message);
                }
            }
        } catch (err) {
            console.error('[Message.post(deleteOne)] File cleanup error:', err);
        }
    }
});

export default mongoose.model('Message', messageSchema);

