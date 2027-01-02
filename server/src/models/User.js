import mongoose from 'mongoose';
import { STANDARD_EMAIL_FORMAT_REGEX } from '../services/emailProvider.js';

const userSchema = new mongoose.Schema(
  {
    firstName: {
      type: String,
      required: [true, 'First name is required'],
      trim: true,
      minlength: [2, 'First name must be at least 2 characters'],
    },
    lastName: {
      type: String,
      required: [true, 'Last name is required'],
      trim: true,
      minlength: [2, 'Last name must be at least 2 characters'],
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [STANDARD_EMAIL_FORMAT_REGEX, 'Invalid email format'],
    },
    password: {
      type: String,
      required: [true, 'Password is required'],
      minlength: 8,
      select: false,
    },
    phone: {
      type: String,
      trim: true,
    },
    role: {
      type: String,
      enum: ['super_admin', 'admin', 'manager', 'tenant', 'technician', 'user'],
      default: 'tenant',
    },
    isSuperAdmin: {
      type: Boolean,
      default: false,
    },
    technicianProfile: {
      employeeId: { type: String },
      employmentStatus: { type: String, enum: ['active', 'on_leave', 'suspended', 'inactive'], default: 'active' },
      employmentType: { type: String, enum: ['full_time', 'part_time', 'contract', 'contractor', 'vendor'], default: 'full_time' },
      joiningDate: { type: Date },
      yearsOfExperience: { type: Number, default: 0 },
      maxCapacity: { type: Number, default: 5 },
      skills: [{
        name: String,
        level: { type: String, enum: ['beginner', 'intermediate', 'expert'], default: 'intermediate' },
        stars: { type: Number, min: 1, max: 5, default: 4 },
        yearsExperience: { type: Number, default: 3 },
        lastUsedDate: Date,
        linkedCertification: String
      }],
      certifications: [{
        title: String,
        issuer: String,
        expiryDate: Date,
        certificateUrl: String,
        status: { type: String, enum: ['valid', 'expiring_soon', 'expired', 'pending'], default: 'valid' }
      }],
      documents: [{
        type: { type: String, enum: ['id_card', 'license', 'police_verification', 'insurance', 'training_certificate', 'other'] },
        filename: String,
        url: String,
        uploadedAt: { type: Date, default: Date.now }
      }],
      availabilityStatus: {
        type: String,
        enum: ['available', 'working', 'travelling', 'break', 'meeting', 'emergency_call', 'on_leave', 'training', 'off_duty', 'free', 'busy', 'offline', 'online'],
        default: 'available'
      },
      liveStatus: {
        type: String,
        enum: ['online', 'offline', 'travelling', 'working', 'break', 'off_duty', 'emergency', 'emergency_call', 'available', 'free', 'busy'],
        default: 'offline'
      },
      shift: { type: String, enum: ['morning', 'afternoon', 'night', 'custom'], default: 'morning' },
      workingDays: [{ type: String, enum: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] }],
      workingHours: { start: { type: String, default: '09:00' }, end: { type: String, default: '17:00' } },
      territory: {
        assignedBuildings: [String],
        assignedProperties: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Property' }],
        preferredZone: String,
        travelRadiusKm: { type: Number, default: 25 }
      },
      activityTimeline: [{
        title: String,
        time: { type: Date, default: Date.now },
        type: String
      }],
      rating: { type: Number, default: 5.0 },
      firstTimeFixRate: { type: Number, default: 95 },
      reopenedTickets: { type: Number, default: 0 },
      verificationStatus: {
        type: String,
        enum: ['PENDING_INVITATION', 'INVITED', 'ACTIVE', 'SUSPENDED', 'DISABLED'],
        default: 'PENDING_INVITATION'
      },
      managerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      invitationSentAt: Date,
      activatedAt: Date,
      lastLoginAt: Date,
      invitationToken: { type: String, select: false },
      invitationExpires: { type: Date, select: false },
      invitationTokenExpires: { type: Date, select: false },
      deviceId: String,
      devicePlatform: { type: String, enum: ['ios', 'android', 'web', null], default: null },
      lastKnownLocation: String,
      fcmToken: String,
      pushNotificationEnabled: { type: Boolean, default: false },
      onlineStatus: { type: String, enum: ['online', 'offline', 'unknown'], default: 'unknown' },
      currentLatitude: Number,
      currentLongitude: Number,
      batteryLevel: Number
    },
    avatar: {
      type: String,
      default: null,
    },
    tokenVersion: {
      type: Number,
      default: 0,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    isTest: {
      type: Boolean,
      default: false,
      index: true,
    },
    isInternal: {
      type: Boolean,
      default: false,
      index: true,
    },
    lastLogin: {
      type: Date,
      default: null,
    },
    isOnline: {
      type: Boolean,
      default: false,
    },
    lastSeen: {
      type: Date,
      default: Date.now,
    },
    twoFactorEnabled: {
      type: Boolean,
      default: false,
    },
    properties: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Property',
      },
    ],
    isEmailVerified: {
      type: Boolean,
      default: false,
    },
    emailVerificationToken: { type: String, select: false },
    emailVerificationExpires: { type: Date, select: false },
    googleId: {
      type: String,
      default: null,
      index: true,
    },
    twoFactorSecret: { type: String, select: false },
    stripeAccountId: {
      type: String,
      default: null,
      index: true,
    },
    stripeAccountStatus: {
      type: String,
      default: 'unconfigured',
    },
    kycStatus: {
      type: String,
      enum: ['unverified', 'pending', 'approved', 'rejected'],
      default: 'unverified',
    },
    kycDocuments: [{
      type: String,
    }],
    kycFileIds: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FileMetadata'
    }],
    kycLegacyUrls: [{
      type: String,
    }],
    passwordResetToken: { type: String, select: false },
    passwordResetExpires: { type: Date, select: false },
    // Profile V2.0 Extended & Versioning Fields (100% Backward Compatible)
    avatarVersion: { type: Number, default: 1 },
    avatarUpdatedAt: { type: Date, default: null },
    preferredName: { type: String, default: '' },
    gender: { type: String, default: '' },
    dob: { type: String, default: '' },
    occupation: { type: String, default: '' },
    nationality: { type: String, default: '' },
    secondaryEmail: { type: String, default: '' },
    alternatePhone: { type: String, default: '' },
    isPhoneVerified: { type: Boolean, default: false },
    emergencyContact: {
      name: { type: String, default: '' },
      phone: { type: String, default: '' },
      relationship: { type: String, default: '' }
    },
    address: {
      currentAddress: { type: String, default: '' },
      permanentAddress: { type: String, default: '' },
      country: { type: String, default: '' },
      state: { type: String, default: '' },
      city: { type: String, default: '' },
      postalCode: { type: String, default: '' }
    },
    // Verification & Trust Platform Fields (Phase 3.5 — 100% Backward Compatible)
    currentTrustScore: { type: Number, default: 0 },
    verificationBadge: { type: Boolean, default: false },
    verificationStatus: {
      type: String,
      enum: ['unverified', 'pending', 'under_review', 'approved', 'rejected', 'expired'],
      default: 'unverified',
    },
    emailVerificationStatus: {
      type: String,
      enum: ['unverified', 'pending', 'verified'],
      default: 'unverified',
    },
    phoneVerificationStatus: {
      type: String,
      enum: ['unverified', 'pending', 'verified'],
      default: 'unverified',
    },
    identityVerificationStatus: {
      type: String,
      enum: ['unverified', 'pending', 'verified', 'rejected'],
      default: 'unverified',
    },
    verificationSubmittedAt: { type: Date, default: null },
    verificationApprovedAt: { type: Date, default: null },
    verificationRejectedAt: { type: Date, default: null },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    verificationRemarks: { type: String, default: '' },
    profileCompletion: { type: Number, default: 0 },
    notificationPreferences: {
      verification: {
        email: { type: Boolean, default: true },
        sms: { type: Boolean, default: false },
        push: { type: Boolean, default: true },
        inApp: { type: Boolean, default: true },
      },
      expiryReminders: {
        email: { type: Boolean, default: true },
        sms: { type: Boolean, default: false },
        push: { type: Boolean, default: true },
        inApp: { type: Boolean, default: true },
        daysBeforeExpiry: { type: Number, default: 30 },
      },
      trustScore: {
        email: { type: Boolean, default: false },
        push: { type: Boolean, default: true },
        inApp: { type: Boolean, default: true },
      },
    },
    preferences: {
      theme: {
        type: String,
        enum: ['light', 'dark'],
        default: 'light',
      },
    },
  },
  {
    timestamps: true,
  }
);

// Sanitize sensitive authentication tokens and secrets on serialization
const sanitizeUserSerialization = (doc, ret) => {
  if (ret) {
    delete ret.password;
    delete ret.twoFactorSecret;
    delete ret.passwordResetToken;
    delete ret.passwordResetExpires;
    delete ret.emailVerificationToken;
    delete ret.emailVerificationExpires;
    if (ret.technicianProfile) {
      delete ret.technicianProfile.invitationToken;
      delete ret.technicianProfile.invitationExpires;
      delete ret.technicianProfile.invitationTokenExpires;
    }
  }
  return ret;
};

userSchema.set('toJSON', { transform: sanitizeUserSerialization });
userSchema.set('toObject', { transform: sanitizeUserSerialization });


// Index for fast queries
userSchema.index({ email: 1 });
userSchema.index({ role: 1 });

/**
 * Post-delete hook: clean up KYC documents, avatar files, and audit records when a user is deleted.
 */
userSchema.post('deleteOne', { document: true, query: false }, async function () {
  try {
    const FileMetadata = mongoose.model('FileMetadata');
    const ProfileAudit = mongoose.model('ProfileAudit');
    const { deleteFileFromStorage } = await import('../services/fileService.js');
    const path = (await import('path')).default;
    const seenIds = new Set();

    // Restrict strictly to user-owned files (never delete shared property media, leases, or invoices uploaded by this user)
    const relatedFiles = await FileMetadata.find({
      $or: [
        { relatedEntity: this._id, relatedModel: 'User' },
        { uploader: this._id, category: { $in: ['kyc', 'avatars'] } },
      ]
    });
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
          `[User.post(deleteOne)] File cleanup failed (fileId=${meta._id}, provider=${meta.storageProvider || 'unknown'}, bucket=${meta.storageBucket || 'none'}, key=${meta.key}):`,
          fileErr.message
        );
      }
    }

    // Clean up ProfileAudit logs for this user
    await ProfileAudit.deleteMany({ userId: this._id });
  } catch (err) {
    console.error('[User.post(deleteOne)] File & Audit cleanup error:', err);
  }
});

export default mongoose.model('User', userSchema);

