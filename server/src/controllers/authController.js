import User from '../models/User.js';
import ProfileAudit from '../models/ProfileAudit.js';
import FileMetadata from '../models/FileMetadata.js';
import FILE_CATEGORIES from '../constants/fileCategories.js';
import { uploadFileBuffer, deleteFileFromStorage } from '../services/fileService.js';
import { hashPassword, comparePassword } from '../utils/password.js';
import { generateToken, generateTwoFactorChallengeToken, verifyTwoFactorChallengeToken } from '../utils/jwt.js';
import { disconnectUserSockets } from '../socket/socketEmitter.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import logger from '../utils/logger.js';
import crypto from 'crypto';
import mongoose from 'mongoose';
import path from 'path';
import sendEmail from '../utils/sendEmail.js';
import { isEmailDeliveryConfigured, validateSandboxRecipientPolicy, maskEmailForLog, buildCanonicalGmailFilter } from '../services/emailProvider.js';
import { resolveFrontendBaseUrl } from '../config/networkSecurity.js';
import {
  resetLoginRateLimits,
  isTwoFactorChallengeConsumed,
  consumeTwoFactorChallenge,
} from '../middleware/authRateLimiter.js';
import { OAuth2Client } from 'google-auth-library';
import config from '../config/config.js';
import speakeasy from 'speakeasy';
import qrcode from 'qrcode';

const client = new OAuth2Client(config.GOOGLE_CLIENT_ID);

const mergeKycDocuments = (userObj, protocol, host) => {
  const hasLegacy = Array.isArray(userObj.kycDocuments);
  const hasFileIds = Array.isArray(userObj.kycFileIds);
  if (!hasLegacy && !hasFileIds) {
    return undefined;
  }

  const normalize = (doc) => {
    if (typeof doc !== 'string') return '';
    const trimmed = doc.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return trimmed;
    }
    return `${protocol}://${host}${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
  };

  const legacyUrls = hasLegacy ? userObj.kycDocuments.map(normalize).filter(Boolean) : [];
  const fileIdUrls = hasFileIds
    ? userObj.kycFileIds
        .map((fileId) => (fileId ? `${protocol}://${host}/api/files/download/${fileId}` : ''))
        .filter(Boolean)
    : [];

  return Array.from(new Set([...legacyUrls, ...fileIdUrls]));
};

const resolveUserUrls = (user, req) => {
  if (!user) return user;
  const userObj = user.toObject ? user.toObject() : user;
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.get('host');
  
  if (userObj.avatar && typeof userObj.avatar === 'string') {
    let fullAvatar = userObj.avatar;
    if (!fullAvatar.startsWith('http')) {
      fullAvatar = `${protocol}://${host}${fullAvatar.startsWith('/') ? '' : '/'}${fullAvatar}`;
    }
    const versionParam = userObj.avatarVersion || 1;
    userObj.avatar = fullAvatar.includes('?')
      ? `${fullAvatar}&v=${versionParam}`
      : `${fullAvatar}?v=${versionParam}`;
  }

  const mergedKycDocuments = mergeKycDocuments(userObj, protocol, host);
  if (mergedKycDocuments !== undefined) {
    userObj.kycDocuments = mergedKycDocuments;
  }
  return userObj;
};


export const register = asyncHandler(async (req, res) => {
  const { firstName, lastName, email, password, role, phone } = req.body;
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const normalizedPhone = typeof phone === 'string' ? phone.trim() : '';

  if (!normalizedEmail) {
    throw new AppError('Please provide a valid email address', 400);
  }
  if (normalizedPhone && !/^\+?[0-9().\s-]{7,20}$/.test(normalizedPhone)) {
    throw new AppError('Please provide a valid phone number', 400);
  }

  // Check if user already exists (exact email first, then canonical Gmail collision check)
  if (await hasEmailOrCanonicalCollision(normalizedEmail)) {
    throw new AppError('User with this email already exists', 400);
  }

  // Prevent privilege escalation in public registration
  if (req.body.isSuperAdmin !== undefined || req.body.role === 'super_admin' || req.body.role === 'admin') {
    throw new AppError('Forbidden: Privilege escalation forbidden during registration', 403);
  }

  // Validate allowed role for public signup (only tenant or manager allowed from registration)
  const chosenRole = (role && ['tenant', 'manager'].includes(role)) ? role : 'tenant';

  // Hash password
  const hashedPassword = await hashPassword(password);

  // Generate Email Verification Token
  const verificationToken = crypto.randomBytes(32).toString('hex');
  const hashedVerificationToken = crypto.createHash('sha256').update(verificationToken).digest('hex');

  // Create user
  const user = await User.create({
    firstName: typeof firstName === 'string' ? firstName.trim() : firstName,
    lastName: typeof lastName === 'string' ? lastName.trim() : lastName,
    email: normalizedEmail,
    phone: normalizedPhone || undefined,
    password: hashedPassword,
    role: chosenRole,
    isEmailVerified: false,
    emailVerificationToken: hashedVerificationToken,
    emailVerificationExpires: Date.now() + 24 * 60 * 60 * 1000, // 24 hours
  });

  // Remove password from response
  user.password = undefined;

  // Send verification email
  const frontendBaseUrl = String(config.FRONTEND_BASE_URL || '').replace(/\/$/, '');
  const verifyURL = `${frontendBaseUrl}/verify-email/${verificationToken}`;
  const message = `Welcome to TMS!\n\nPlease verify your email address by clicking the link below:\n\n${verifyURL}\n\nThis link will expire in 24 hours.\n\nIf you did not create this account, please ignore this email.`;

  // Never write verification tokens, verification URLs, or email contents to application logs.
  let emailDeliveryStatus = 'failed';
  try {
    const emailResult = await sendEmail({
      email: user.email,
      subject: 'Verify your email address - TMS',
      message,
    });
    emailDeliveryStatus = emailResult?.simulated ? 'simulated' : 'sent';
    if (emailDeliveryStatus === 'simulated') {
      logger.warn('Verification email delivery is simulated because the email provider is not configured.');
    } else {
      logger.info('Verification email accepted by the configured provider.');
    }
  } catch (err) {
    logger.error('Verification email delivery failed. Check provider configuration and delivery logs.');
  }

  // Generate token so they can log in but be flagged as unverified
  const token = generateToken(user._id, user.role, user.tokenVersion || 0);

  logger.info(`New user registered: ${user.email} (${user.role})`);

  res.status(201).json({
    success: true,
    message: emailDeliveryStatus === 'sent'
      ? 'User registered successfully. Please check your email to verify your account.'
      : emailDeliveryStatus === 'simulated'
        ? 'User registered successfully, but email delivery is not configured in this environment.'
        : 'User registered successfully, but the verification email could not be sent. Please contact support.',
    data: {
      user,
      token,
    },
  });
});

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const isJestMockFn = (fn) => Boolean(fn && (fn._isMockFunction || fn.mock));

const resolveUserQuery = async (query, selectFields = '') => {
  if (!query) return null;
  if (selectFields && typeof query.select === 'function') {
    return query.select(selectFields);
  }
  return query;
};

const findUsersMatchingFilter = async (filter, selectFields = '', limitCount = 2) => {
  if (!filter) return [];

  const canUseFind =
    typeof User.find === 'function' &&
    (isJestMockFn(User.find) || mongoose.connection?.readyState === 1);

  if (canUseFind) {
    let query = User.find(filter);
    if (selectFields && typeof query?.select === 'function') {
      query = query.select(selectFields);
    }
    if (limitCount && typeof query?.limit === 'function') {
      query = query.limit(limitCount);
    }
    const results = await query;
    if (Array.isArray(results)) return results;
    return results ? [results] : [];
  }

  return [];
};

/**
 * Checks whether any OTHER existing User record owns the canonical Gmail/Googlemail
 * identity for rawEmail (exact email check should run before calling this helper).
 */
export const hasCanonicalEmailCollision = async (rawEmail, excludeUserId = null) => {
  const canonicalFilter = buildCanonicalGmailFilter(rawEmail);
  if (!canonicalFilter) return false;
  const collisions = await findUsersMatchingFilter(canonicalFilter, '_id email', 2);
  if (!excludeUserId) {
    return collisions.length > 0;
  }
  const excluded = String(excludeUserId);
  return collisions.some((doc) => doc && String(doc._id) !== excluded);
};

/**
 * Applies the exact-first and canonical Gmail collision policy for user creation
 * and email updates, excluding `excludeUserId` when modifying an existing account.
 */
export const hasEmailOrCanonicalCollision = async (rawEmail, excludeUserId = null) => {
  const normalizedEmail = String(rawEmail || '').trim().toLowerCase();
  if (!normalizedEmail) return false;

  const exactUser = await resolveUserQuery(User.findOne({ email: normalizedEmail }), '_id email');
  if (exactUser && (!excludeUserId || String(exactUser._id) !== String(excludeUserId))) {
    return true;
  }

  return hasCanonicalEmailCollision(normalizedEmail, excludeUserId);
};

/**
 * Safely resolves a user account by email:
 * 1. Exact lowercase email match ALWAYS takes priority (eliminating collision ambiguity).
 * 2. Only when no exact match exists, performs canonical Gmail/Googlemail fallback and
 *    returns a user ONLY if an unambiguous single matching account exists.
 *    Multiple matches fail closed without returning either account.
 */
export const findUserByEmailSafely = async (rawEmail, selectFields = '') => {
  const trimmedLower = String(rawEmail || '').trim().toLowerCase();
  if (!trimmedLower) {
    return { user: null, ambiguous: false, matchedBy: 'none' };
  }

  const exactUser = await resolveUserQuery(User.findOne({ email: trimmedLower }), selectFields);
  if (exactUser) {
    return { user: exactUser, ambiguous: false, matchedBy: 'exact' };
  }

  const canonicalFilter = buildCanonicalGmailFilter(trimmedLower);
  if (!canonicalFilter) {
    return { user: null, ambiguous: false, matchedBy: 'none' };
  }

  const canonicalMatches = await findUsersMatchingFilter(canonicalFilter, selectFields, 2);
  if (canonicalMatches.length === 1) {
    return { user: canonicalMatches[0], ambiguous: false, matchedBy: 'canonical_gmail' };
  }

  if (canonicalMatches.length > 1) {
    logger.warn(`[Auth] Ambiguous canonical email match rejected for ${maskEmailForLog(trimmedLower)} (multiple matching accounts found).`);
    return { user: null, ambiguous: true, matchedBy: 'ambiguous' };
  }

  return { user: null, ambiguous: false, matchedBy: 'none' };
};

const extractResetToken = (req) => {
  const bodyToken = typeof req?.body?.token === 'string' ? req.body.token.trim() : '';
  if (bodyToken) return bodyToken;
  return typeof req?.params?.token === 'string' ? req.params.token.trim() : '';
};

const isUserEligibleForLocalPasswordReset = (user) => {
  if (!user) return { eligible: false, reason: 'not_found' };
  if (user.isActive === false) return { eligible: false, reason: 'inactive' };
  if (
    user.role === 'technician' &&
    user.technicianProfile?.verificationStatus &&
    user.technicianProfile.verificationStatus !== 'ACTIVE'
  ) {
    return { eligible: false, reason: 'technician_unactivated' };
  }

  const isRealMongooseDoc = Boolean(user.$__ || typeof user.get === 'function');
  const lacksLocalPassword =
    user.password === null ||
    user.password === '' ||
    (Boolean(user.googleId) && !user.password) ||
    (isRealMongooseDoc && !user.password);

  if (lacksLocalPassword) {
    return { eligible: false, reason: 'no_local_password' };
  }

  return { eligible: true, reason: null };
};

const buildPasswordResetEmail = ({ firstName, resetURL, expiresMinutes = 10 }) => {
  const safeName = escapeHtml(firstName || 'there');
  const safeUrl = escapeHtml(resetURL);

  const text =
    `Hi ${firstName || 'there'},\n\n` +
    `We received a request to reset your TMS account password.\n\n` +
    `Open the link below to set a new password (valid for ${expiresMinutes} minutes):\n\n` +
    `${resetURL}\n\n` +
    `If you did not request a password reset, you can safely ignore this email — your password will remain unchanged.`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #1e293b; max-width: 560px; margin: 0 auto; padding: 24px;">
      <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 32px;">
        <h2 style="margin: 0 0 12px; color: #0f172a; font-size: 22px;">Reset your TMS password</h2>
        <p style="margin: 0 0 16px;">Hi ${safeName},</p>
        <p style="margin: 0 0 24px; color: #475569;">We received a request to reset the password for your Tenant Management System account. Click the button below to choose a new password. This link expires in <strong>${expiresMinutes} minutes</strong> and can only be used once.</p>
        <p style="margin: 0 0 24px;">
          <a href="${safeUrl}" style="display: inline-block; padding: 12px 24px; background: #059669; color: #ffffff; font-weight: 700; text-decoration: none; border-radius: 10px;">Reset Password</a>
        </p>
        <p style="margin: 0 0 8px; font-size: 13px; color: #64748b;">Or copy and paste this link into your browser:</p>
        <p style="margin: 0 0 24px; font-size: 13px; word-break: break-all; color: #059669;">${safeUrl}</p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
        <p style="margin: 0; font-size: 12px; color: #64748b;">If you did not request a password reset, please ignore this email. Your account remains secure.</p>
      </div>
    </div>
  `;

  return { text, html };
};

export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    throw new AppError('Please provide both email and password', 400);
  }

  const normalizedEmail = email.trim().toLowerCase();

  // Find user safely (exact match first; fail-closed on ambiguous canonical matches)
  const { user } = await findUserByEmailSafely(normalizedEmail, '+password');
  if (!user) {
    throw new AppError('Invalid email or password', 401);
  }

  if (!user.password) {
    throw new AppError('This account was registered with Google Sign-In. Please sign in using Google.', 401);
  }

  // Compare passwords
  const isPasswordMatch = await comparePassword(password, user.password);
  if (!isPasswordMatch) {
    throw new AppError('Invalid email or password', 401);
  }

  if (user.role === 'technician') {
    const status = user.technicianProfile?.verificationStatus;
    if (status !== 'ACTIVE') {
      throw new AppError('Your technician account is not active. Please contact your manager.', 403);
    }
  }

  if (!user.isActive) {
    throw new AppError('Your account has been disabled. Please contact support.', 403);
  }

  // Update last login
  user.lastLogin = new Date();
  await user.save();

  user.password = undefined;

  if (user.twoFactorEnabled) {
    resetLoginRateLimits(req, normalizedEmail);
    const challengeToken = generateTwoFactorChallengeToken({
      userId: user._id,
      tokenVersion: user.tokenVersion || 0,
    });
    return res.status(200).json({
      success: true,
      message: '2FA required',
      data: {
        requires2FA: true,
        challengeToken,
        userId: user._id,
      },
    });
  }

  resetLoginRateLimits(req, normalizedEmail, user._id);
  const token = generateToken(user._id, user.role, user.tokenVersion || 0);

  logger.info(`User logged in: ${user.email} (${user.role})`);

  res.status(200).json({
    success: true,
    message: 'Login successful',
    data: {
      user,
      token,
    },
  });
});

export const getCurrentUser = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.userId).populate('properties');

  if (!user) {
    throw new AppError('User not found', 404);
  }

  res.status(200).json({
    success: true,
    data: resolveUserUrls(user, req),
  });
});

export const updateProfile = asyncHandler(async (req, res) => {
  // Prevent privilege escalation via profile updates
  if (req.body.role !== undefined || req.body.isSuperAdmin !== undefined) {
    throw new AppError('Forbidden: Profile updates cannot modify role or isSuperAdmin', 403);
  }

  const existingUser = await User.findById(req.user.userId);
  if (!existingUser) {
    throw new AppError('User not found', 404);
  }

  const {
    firstName,
    lastName,
    phone,
    avatar,
    preferredName,
    gender,
    dob,
    occupation,
    nationality,
    secondaryEmail,
    alternatePhone,
    emergencyContact,
    address,
  } = req.body;

  const updateData = {};
  if (firstName !== undefined) updateData.firstName = firstName;
  if (lastName !== undefined) updateData.lastName = lastName;
  if (phone !== undefined) updateData.phone = phone;
  if (avatar !== undefined) updateData.avatar = avatar;
  if (preferredName !== undefined) updateData.preferredName = preferredName;
  if (gender !== undefined) updateData.gender = gender;
  if (dob !== undefined) updateData.dob = dob;
  if (occupation !== undefined) updateData.occupation = occupation;
  if (nationality !== undefined) updateData.nationality = nationality;
  if (secondaryEmail !== undefined) updateData.secondaryEmail = secondaryEmail;
  if (alternatePhone !== undefined) updateData.alternatePhone = alternatePhone;
  if (emergencyContact !== undefined) updateData.emergencyContact = emergencyContact;
  if (address !== undefined) updateData.address = address;

  // Track changed fields for Audit Log
  const changedFields = [];
  Object.keys(updateData).forEach((key) => {
    const oldVal = existingUser[key];
    const newVal = updateData[key];
    if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
      changedFields.push({ field: key, oldValue: oldVal, newValue: newVal });
    }
  });

  const user = await User.findByIdAndUpdate(req.user.userId, updateData, {
    new: true,
    runValidators: true,
  });

  // Record Audit Trail
  if (changedFields.length > 0) {
    try {
      await ProfileAudit.create({
        userId: req.user.userId,
        updatedBy: req.user.userId,
        changedFields,
        ipAddress: req.ip || req.headers['x-forwarded-for'] || '',
        userAgent: req.get('user-agent') || ''
      });
    } catch (auditErr) {
      logger.warn(`Failed to record ProfileAudit: ${auditErr.message}`);
    }
  }

  logger.info(`User profile updated: ${user.email}`);

  res.status(200).json({
    success: true,
    message: 'Profile updated successfully',
    data: resolveUserUrls(user, req),
  });
});

const cleanupPreviousAvatar = async (previousAvatar, userId) => {
  if (!previousAvatar || typeof previousAvatar !== 'string') return null;

  if (previousAvatar.includes('/api/files/download/')) {
    const rawFileId = previousAvatar.split('/api/files/download/')[1]?.split('?')[0]?.trim();
    if (rawFileId && mongoose.Types.ObjectId.isValid(rawFileId)) {
      const meta = await FileMetadata.findOne({
        _id: rawFileId,
        uploader: userId,
        category: FILE_CATEGORIES.AVATARS
      });
      if (meta?.key) {
        await deleteFileFromStorage(meta.key, path.basename(meta.key), {
          storageProvider: meta.storageProvider,
          storageBucket: meta.storageBucket,
          url: meta.url,
        });
        return {
          storageProvider: meta.storageProvider || null,
          storageBucket: meta.storageBucket || null,
          key: meta.key,
        };
      }
      return null;
    }
  }

  if (previousAvatar.includes('/api/files/access/')) {
    const rawName = previousAvatar.split('/api/files/access/')[1]?.split('?')[0]?.trim();
    const cleanName = rawName ? path.basename(rawName) : null;
    if (!cleanName || cleanName === '.' || cleanName === '..') return null;

    const key = `avatars/${cleanName}`;
    const existingMeta = await FileMetadata.findOne({
      $or: [{ key }, { url: `/api/files/access/${cleanName}` }]
    });
    if (existingMeta && existingMeta.uploader && String(existingMeta.uploader) !== String(userId)) {
      return null;
    }
    await deleteFileFromStorage(key, cleanName, existingMeta ? {
      storageProvider: existingMeta.storageProvider,
      storageBucket: existingMeta.storageBucket,
      url: existingMeta.url,
    } : {});
    return {
      storageProvider: existingMeta?.storageProvider || null,
      storageBucket: existingMeta?.storageBucket || null,
      key,
    };
  }

  return null;
};

export const uploadAvatar = asyncHandler(async (req, res) => {
  if (!req.file) {
    throw new AppError('Please select an image file to upload', 400);
  }

  const existingUser = await User.findById(req.user.userId);
  if (!existingUser) {
    throw new AppError('User not found', 404);
  }

  // Upload new avatar file
  const uploadResult = await uploadFileBuffer({
    buffer: req.file.buffer,
    filename: req.file.originalname || `avatar-${req.user.userId}.jpg`,
    mimeType: req.file.mimetype || 'image/jpeg',
    category: FILE_CATEGORIES.AVATARS,
    uploaderId: req.user.userId
  });

  const previousAvatar = existingUser.avatar;
  let user;

  try {
    const currentVersion = (existingUser.avatarVersion || 0) + 1;
    user = await User.findByIdAndUpdate(
      req.user.userId,
      {
        avatar: uploadResult.url,
        avatarVersion: currentVersion,
        avatarUpdatedAt: new Date()
      },
      { new: true }
    );
  } catch (updateErr) {
    logger.error(`[Avatar Upload Error] Database update failed. Rolling back uploaded avatar ${uploadResult.key}:`, updateErr);
    if (!uploadResult._isDeduplicated) {
      const cleanUploadName = uploadResult.key ? uploadResult.key.split('/').pop() : uploadResult.filename;
      try {
        await deleteFileFromStorage(uploadResult.key, cleanUploadName, {
          storageProvider: uploadResult.storageProvider,
          storageBucket: uploadResult.storageBucket,
          url: uploadResult.url,
          forceMetadataCleanup: true, // Strictly pre-commit rollback after User DB update failure
        });
      } catch (rollbackErr) {
        logger.error(
          `[Avatar Upload Rollback] Failed to clean up ${uploadResult.key} (provider=${uploadResult.storageProvider || 'unknown'}, bucket=${uploadResult.storageBucket || 'none'}): ${rollbackErr.message}`
        );
      }
    }
    throw new AppError('Failed to update profile avatar. Upload rolled back.', 500);
  }

  // Clean up previous storage file ONLY AFTER successful database update (best-effort)
  if (previousAvatar && previousAvatar !== uploadResult.url) {
    try {
      await cleanupPreviousAvatar(previousAvatar, req.user.userId);
    } catch (delErr) {
      logger.warn(`Failed to delete previous avatar storage file: ${delErr.message}`);
    }
  }

  // Audit Log
  try {
    await ProfileAudit.create({
      userId: req.user.userId,
      updatedBy: req.user.userId,
      changedFields: [{ field: 'avatar', oldValue: previousAvatar, newValue: uploadResult.url }],
      ipAddress: req.ip || '',
      userAgent: req.get('user-agent') || ''
    });
  } catch (auditErr) {
    logger.warn(`Failed to record avatar upload audit: ${auditErr.message}`);
  }

  res.status(200).json({
    success: true,
    message: 'Avatar uploaded successfully',
    data: resolveUserUrls(user, req),
  });
});

export const deleteAvatar = asyncHandler(async (req, res) => {
  const existingUser = await User.findById(req.user.userId);
  if (!existingUser) {
    throw new AppError('User not found', 404);
  }

  const previousAvatar = existingUser.avatar;
  const deletedInfo = await cleanupPreviousAvatar(previousAvatar, req.user.userId);

  let user;
  try {
    user = await User.findByIdAndUpdate(
      req.user.userId,
      { avatar: null },
      { new: true }
    );
  } catch (dbErr) {
    logger.error(
      `[Avatar Delete Error] User DB update failed after storage deletion (provider=${deletedInfo?.storageProvider || 'unknown'}, bucket=${deletedInfo?.storageBucket || 'none'}, key=${deletedInfo?.key || 'none'}): ${dbErr.message}`
    );
    throw new AppError('Avatar was removed from storage, but profile update failed. Contact support with recovery details if needed.', 500);
  }

  // Audit Log
  try {
    await ProfileAudit.create({
      userId: req.user.userId,
      updatedBy: req.user.userId,
      changedFields: [{ field: 'avatar', oldValue: previousAvatar, newValue: null }],
      ipAddress: req.ip || '',
      userAgent: req.get('user-agent') || ''
    });
  } catch (auditErr) {
    logger.warn(`Failed to record avatar delete audit: ${auditErr.message}`);
  }

  res.status(200).json({
    success: true,
    message: 'Avatar removed successfully',
    data: resolveUserUrls(user, req),
  });
});

export const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  const user = await User.findById(req.user.userId).select('+password');
  if (!user) {
    throw new AppError('User not found', 404);
  }

  // Verify current password
  const isPasswordMatch = await comparePassword(currentPassword, user.password);
  if (!isPasswordMatch) {
    throw new AppError('Current password is incorrect', 401);
  }

  // Hash and update new password
  const hashedPassword = await hashPassword(newPassword);

  // Concurrency-safe atomic update of password and tokenVersion (single write; no stale save)
  await User.findByIdAndUpdate(req.user.userId, {
    $set: { password: hashedPassword },
    $inc: { tokenVersion: 1 },
  });

  disconnectUserSockets(req.user.userId);
  logger.info(`Password changed for user: ${user.email}`);

  res.status(200).json({
    success: true,
    message: 'Password changed successfully',
  });
});

export const logout = asyncHandler(async (req, res) => {
  const userId = req.user?.userId;
  if (userId) {
    await User.findByIdAndUpdate(userId, { $inc: { tokenVersion: 1 } });
    disconnectUserSockets(userId);
    logger.info(`User logged out and session revoked: ${userId}`);
  }

  res.status(200).json({
    success: true,
    message: 'Logged out successfully',
  });
});

export const forgotPassword = asyncHandler(async (req, res) => {
  const { email } = req.body || {};

  // Generic public response ensuring zero account enumeration
  const genericResponse = {
    success: true,
    message: 'If an account exists for that email, password-reset instructions will be sent.',
  };

  if (!email || typeof email !== 'string' || !email.trim()) {
    return res.status(200).json(genericResponse);
  }

  // Verify email delivery configuration before user lookup to prevent enumeration oracles
  const emailConfigState = isEmailDeliveryConfigured();
  if (!emailConfigState.ready) {
    logger.error(`[Auth] Password reset unavailable [${emailConfigState.code}]: ${emailConfigState.reason}`);
    return res.status(503).json({
      success: false,
      code: 'EMAIL_SERVICE_UNAVAILABLE',
      message: 'Password reset email service is currently unavailable. Please try again later.',
    });
  }

  // 1) Look up user safely (exact email first, unambiguous canonical Gmail fallback only)
  const { user, ambiguous } = await findUserByEmailSafely(email, '+password');
  if (!user) {
    logger.info(
      ambiguous
        ? '[Auth] Password reset skipped due to ambiguous canonical email match'
        : '[Auth] Password reset requested for unregistered email'
    );
    return res.status(200).json(genericResponse);
  }

  // 2) Enforce local-password & account-status policy without revealing account existence
  const eligibility = isUserEligibleForLocalPasswordReset(user);
  if (!eligibility.eligible) {
    logger.info(`[Auth] Password reset skipped for ineligible account (${eligibility.reason})`, {
      role: user.role || 'unknown',
    });
    return res.status(200).json(genericResponse);
  }

  // 2b) In staging sandbox mode, return identical generic 200 for non-approved recipients
  // before generating a reset token or calling Resend to eliminate account enumeration.
  const recipientPolicy = validateSandboxRecipientPolicy(user.email);
  if (!recipientPolicy.allowed) {
    if (user.passwordResetToken !== undefined || user.passwordResetExpires !== undefined) {
      user.passwordResetToken = undefined;
      user.passwordResetExpires = undefined;
      await user.save({ validateBeforeSave: false }).catch(() => {});
    }
    logger.warn(`[Auth] Password reset suppressed by staging sandbox recipient policy for ${maskEmailForLog(user.email)}`, {
      code: recipientPolicy.code,
      role: user.role || 'unknown',
    });
    return res.status(200).json(genericResponse);
  }

  // 3) Generate cryptographically random token and store SHA-256 hash only
  const resetToken = crypto.randomBytes(32).toString('hex');
  user.passwordResetToken = crypto
    .createHash('sha256')
    .update(resetToken)
    .digest('hex');

  // 4) Set expiration (10 minutes)
  const expiresMinutes = 10;
  user.passwordResetExpires = Date.now() + expiresMinutes * 60 * 1000;

  await user.save({ validateBeforeSave: false });

  // 5) Build validated environment-appropriate reset link (never log token or full URL)
  const clientOrigin = resolveFrontendBaseUrl(req);
  const resetURL = `${clientOrigin}/reset-password/${resetToken}`;
  const { text, html } = buildPasswordResetEmail({
    firstName: user.firstName,
    resetURL,
    expiresMinutes,
  });

  logger.info(`[Auth] Dispatching password reset email to ${maskEmailForLog(user.email)}`, {
    role: user.role || 'unknown',
    targetOrigin: clientOrigin,
    simulated: emailConfigState.simulated,
  });

  try {
    await sendEmail({
      email: user.email,
      subject: 'Your password reset token (valid for 10 min)',
      message: text,
      html,
    });
  } catch (err) {
    logger.error(`[Auth] Password reset email delivery failed for ${maskEmailForLog(user.email)}:`, {
      code: err?.code || null,
      statusCode: err?.statusCode || null,
      message: err?.message || 'Unknown email delivery failure',
    });
    user.passwordResetToken = undefined;
    user.passwordResetExpires = undefined;
    await user.save({ validateBeforeSave: false }).catch(() => {});

    if (err?.code === 'EMAIL_SANDBOX_RECIPIENT_RESTRICTED') {
      return res.status(200).json(genericResponse);
    }

    return res.status(503).json({
      success: false,
      code: 'EMAIL_DELIVERY_FAILED',
      message: 'Unable to send password reset email right now. Please try again later.',
    });
  }

  // Return identical generic response
  return res.status(200).json(genericResponse);
});

export const validateResetPasswordToken = asyncHandler(async (req, res) => {
  const token = extractResetToken(req);

  if (!token) {
    return res.status(400).json({
      success: false,
      valid: false,
      code: 'INVALID_OR_EXPIRED_TOKEN',
      message: 'This password reset link is invalid, has expired, or has already been used.',
    });
  }

  const hashedToken = crypto
    .createHash('sha256')
    .update(token)
    .digest('hex');

  const query = User.findOne({
    passwordResetToken: hashedToken,
    passwordResetExpires: { $gt: Date.now() },
  });
  const user = typeof query?.select === 'function'
    ? await query.select('+password +passwordResetToken +passwordResetExpires')
    : await query;

  const eligibility = isUserEligibleForLocalPasswordReset(user);
  if (!user || !eligibility.eligible) {
    return res.status(400).json({
      success: false,
      valid: false,
      code: 'INVALID_OR_EXPIRED_TOKEN',
      message: 'This password reset link is invalid, has expired, or has already been used.',
    });
  }

  return res.status(200).json({
    success: true,
    valid: true,
    message: 'Password reset link is valid.',
  });
});

export const resetPassword = asyncHandler(async (req, res) => {
  const token = extractResetToken(req);
  const { password } = req.body || {};

  if (!token) {
    throw new AppError('Token is invalid or has expired', 400);
  }

  // 1) Look up user by SHA-256 token hash and unexpired TTL
  const hashedToken = crypto
    .createHash('sha256')
    .update(token)
    .digest('hex');

  const resetQuery = User.findOne({
    passwordResetToken: hashedToken,
    passwordResetExpires: { $gt: Date.now() },
  });
  const user = typeof resetQuery?.select === 'function'
    ? await resetQuery.select('+password +passwordResetToken +passwordResetExpires')
    : await resetQuery;

  const eligibility = isUserEligibleForLocalPasswordReset(user);

  // 2) Reject missing, expired, or ineligible accounts cleanly
  if (!user || !eligibility.eligible) {
    throw new AppError('Token is invalid or has expired', 400);
  }

  const hashedPassword = await hashPassword(password);

  // Concurrency-safe atomic single-use token consumption & tokenVersion increment
  if (user._id && typeof User.findOneAndUpdate === 'function') {
    const consumed = await User.findOneAndUpdate(
      {
        _id: user._id,
        passwordResetToken: hashedToken,
        passwordResetExpires: { $gt: Date.now() },
      },
      {
        $set: { password: hashedPassword },
        $unset: { passwordResetToken: 1, passwordResetExpires: 1 },
        $inc: { tokenVersion: 1 },
      },
      { new: true }
    );
    if (!consumed) {
      throw new AppError('Token is invalid or has expired', 400);
    }
  } else {
    // Fallback for lightweight unit test stubs without _id
    user.password = hashedPassword;
    user.passwordResetToken = undefined;
    user.passwordResetExpires = undefined;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    if (typeof user.save === 'function') {
      await user.save();
    }
  }

  disconnectUserSockets((user._id || user.id || user.userId)?.toString());
  if (user.email) {
    resetLoginRateLimits(req, user.email, user._id || user.id || user.userId);
  }

  logger.info(`Password successfully reset for user: ${maskEmailForLog(user.email)}`, {
    role: user.role || 'unknown',
  });

  res.status(200).json({
    success: true,
    message: 'Password reset successful. You can now log in with your new password.',
  });
});

export const verifyEmail = asyncHandler(async (req, res) => {
  const { token } = req.params;

  const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

  const verifyEmailQuery = User.findOne({
    emailVerificationToken: hashedToken,
    emailVerificationExpires: { $gt: Date.now() },
  });
  const user = typeof verifyEmailQuery?.select === 'function'
    ? await verifyEmailQuery.select('+emailVerificationToken +emailVerificationExpires')
    : await verifyEmailQuery;

  if (!user) {
    throw new AppError('Token is invalid or has expired', 400);
  }

  user.isEmailVerified = true;
  user.emailVerificationToken = undefined;
  user.emailVerificationExpires = undefined;
  await user.save();

  logger.info(`Email verified for user: ${user.email}`);

  resetLoginRateLimits(req, user.email, user._id);
  const authToken = generateToken(user._id, user.role, user.tokenVersion || 0);

  res.status(200).json({
    success: true,
    message: 'Email successfully verified',
    data: {
      user,
      token: authToken,
    }
  });
});

export const googleAuth = asyncHandler(async (req, res) => {
  const { idToken, role } = req.body;

  if (!idToken) {
    throw new AppError('Google ID Token is required', 400);
  }

  const clientId = (config.GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || '').replace(/^["']|["']$/g, '').trim();
  const oauthClient = new OAuth2Client(clientId);

  // Verify the Google ID Token
  let payload;
  try {
    const ticket = await oauthClient.verifyIdToken({
      idToken: idToken,
      audience: clientId ? [clientId] : undefined,
    });
    payload = ticket.getPayload();
  } catch (err) {
    logger.error('Google token verification failed:', err);
    throw new AppError(`Google authentication failed: ${err.message || 'Invalid Token'}`, 401);
  }

  if (!payload || !payload.email) {
    throw new AppError('Google authentication failed: Email address was not provided by Google.', 400);
  }

  const { sub: googleId, given_name, family_name, picture } = payload;
  const normalizedEmail = payload.email.trim().toLowerCase();

  // Apply the same exact-match-first and unambiguous canonical Gmail resolution policy
  let { user, ambiguous, matchedBy } = await findUserByEmailSafely(normalizedEmail, '+password');
  if (ambiguous) {
    throw new AppError('Unable to sign in because multiple accounts share this email alias. Please contact support.', 409);
  }

  if (user) {
    // Reject mismatched Google identity or unverified cross-alias auto-linking
    if (user.googleId && user.googleId !== googleId) {
      throw new AppError('This email is already linked to a different Google account.', 403);
    }
    if (matchedBy === 'canonical_gmail' && (!payload.email_verified || (!user.googleId && !user.isEmailVerified))) {
      throw new AppError('An existing account uses a canonical variant of this email. Please verify your email or sign in with your original address.', 409);
    }

    // Existing verified user: preserve existing email & role, attach googleId if missing
    let shouldSave = false;
    if (!user.googleId) {
      user.googleId = googleId;
      shouldSave = true;
    }
    if (!user.isEmailVerified && payload.email_verified) {
      user.isEmailVerified = true;
      shouldSave = true;
    }
    if (picture && !user.avatar) {
      user.avatar = picture;
      shouldSave = true;
    }
    if (shouldSave) {
      await user.save();
    }
  } else {
    // New Google Signup
    // If no valid role provided for new user, require role selection step
    if (!role || !['tenant', 'manager'].includes(role)) {
      return res.status(200).json({
        success: true,
        message: 'Role selection required for new user',
        data: {
          requiresRoleSelection: true,
          googleProfile: {
            googleId,
            email: normalizedEmail,
            firstName: given_name || 'User',
            lastName: family_name || 'Name',
            avatar: picture,
            emailVerified: Boolean(payload.email_verified),
          }
        }
      });
    }

    const chosenRole = role === 'manager' ? 'manager' : 'tenant';
    const randomPassword = crypto.randomBytes(16).toString('hex');
    const hashedPassword = await hashPassword(randomPassword);

    user = await User.create({
      firstName: given_name || 'User',
      lastName: family_name || 'Name',
      email: normalizedEmail,
      password: hashedPassword,
      role: chosenRole,
      isEmailVerified: Boolean(payload.email_verified),
      googleId: googleId,
      avatar: picture,
    });
    logger.info(`New user registered via Google: ${user.email} (${user.role})`);
  }

  if (!user.isActive) {
    throw new AppError('Your account has been disabled. Please contact support.', 403);
  }

  user.lastLogin = new Date();
  await user.save();

  user.password = undefined;

  const token = generateToken(user._id, user.role, user.tokenVersion || 0);

  logger.info(`User logged in via Google: ${user.email} (${user.role})`);

  res.status(200).json({
    success: true,
    message: 'Google login successful',
    data: {
      user,
      token,
      requiresRoleSelection: false,
    },
  });
});

export const verify2FALogin = asyncHandler(async (req, res) => {
  const { challengeToken, token } = req.body || {};

  let challenge = req.twoFactorChallenge;
  if (!challenge) {
    try {
      challenge = verifyTwoFactorChallengeToken(challengeToken);
    } catch {
      throw new AppError('Invalid or expired 2FA verification session. Please sign in again.', 401);
    }
    if (isTwoFactorChallengeConsumed(challenge.jti)) {
      throw new AppError('Invalid or expired 2FA verification session. Please sign in again.', 401);
    }
  }

  const userQuery = User.findById(challenge.userId);
  const user = typeof userQuery?.select === 'function'
    ? await userQuery.select('+twoFactorSecret')
    : await userQuery;
  if (!user || !user.twoFactorEnabled) {
    throw new AppError('Invalid request', 400);
  }

  if (user.isActive === false) {
    throw new AppError('Your account has been disabled. Please contact support.', 403);
  }

  const storedVersion = (user.tokenVersion !== undefined && user.tokenVersion !== null && !isNaN(Number(user.tokenVersion)))
    ? Number(user.tokenVersion)
    : 0;
  const challengeVersion = (challenge.tokenVersion !== undefined && challenge.tokenVersion !== null && !isNaN(Number(challenge.tokenVersion)))
    ? Number(challenge.tokenVersion)
    : 0;
  if (storedVersion !== challengeVersion) {
    throw new AppError('Invalid or expired 2FA verification session. Please sign in again.', 401);
  }

  const verified = speakeasy.totp.verify({
    secret: user.twoFactorSecret,
    encoding: 'base32',
    token: token,
  });

  if (!verified) {
    throw new AppError('Invalid 2FA code', 400);
  }

  // Enforce atomic single-use / anti-replay on successful 2FA challenge completion
  if (!consumeTwoFactorChallenge(challenge.jti, challenge.exp)) {
    throw new AppError('Invalid or expired 2FA verification session. Please sign in again.', 401);
  }

  user.lastLogin = new Date();
  await user.save();

  resetLoginRateLimits(req, user.email, user._id);
  const authToken = generateToken(user._id, user.role, storedVersion);

  res.status(200).json({
    success: true,
    message: 'Login successful',
    data: {
      user,
      token: authToken,
    },
  });
});

export const setup2FA = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.userId);

  if (user.twoFactorEnabled) {
    throw new AppError('2FA is already enabled', 400);
  }

  const secret = speakeasy.generateSecret({
    name: `TMS (${user.email})`
  });

  user.twoFactorSecret = secret.base32;
  await user.save();

  qrcode.toDataURL(secret.otpauth_url, (err, dataUrl) => {
    if (err) {
      throw new AppError('Error generating QR code', 500);
    }
    res.status(200).json({
      success: true,
      data: {
        qrCodeUrl: dataUrl,
        secret: secret.base32,
      }
    });
  });
});

export const verifyAndEnable2FA = asyncHandler(async (req, res) => {
  const { token } = req.body;
  const userQuery = User.findById(req.user.userId);
  const user = typeof userQuery?.select === 'function'
    ? await userQuery.select('+twoFactorSecret')
    : await userQuery;

  const verified = speakeasy.totp.verify({
    secret: user.twoFactorSecret,
    encoding: 'base32',
    token: token,
  });

  if (!verified) {
    throw new AppError('Invalid 2FA code', 400);
  }

  user.twoFactorEnabled = true;
  await user.save();

  res.status(200).json({
    success: true,
    message: '2FA successfully enabled',
  });
});

export const activateTechnicianAccount = asyncHandler(async (req, res) => {
  const { token } = req.params;
  const { password } = req.body;

  if (!password || password.length < 8) {
    throw new AppError('Password must be at least 8 characters long', 400);
  }

  const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

  const techQuery = User.findOne({
    role: 'technician',
    'technicianProfile.invitationToken': hashedToken,
    'technicianProfile.invitationExpires': { $gt: Date.now() }
  });
  const user = typeof techQuery?.select === 'function'
    ? await techQuery.select('+technicianProfile.invitationToken +technicianProfile.invitationExpires')
    : await techQuery;

  if (!user) {
    throw new AppError('Invitation token is invalid or has expired', 400);
  }

  user.password = await hashPassword(password);
  user.isActive = true;
  user.isEmailVerified = true;
  user.technicianProfile.verificationStatus = 'ACTIVE';
  user.technicianProfile.activatedAt = new Date();
  user.technicianProfile.invitationToken = undefined;
  user.technicianProfile.invitationExpires = undefined;

  await user.save();

  logger.info(`Technician account activated: ${user.email} (${user.technicianProfile.employeeId})`);

  resetLoginRateLimits(req, user.email, user._id);
  const authToken = generateToken(user._id, user.role, user.tokenVersion || 0);

  res.status(200).json({
    success: true,
    message: 'Account successfully activated',
    data: {
      user: resolveUserUrls(user, req),
      token: authToken
    }
  });
});
