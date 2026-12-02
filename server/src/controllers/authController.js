import User from '../models/User.js';
import ProfileAudit from '../models/ProfileAudit.js';
import FileMetadata from '../models/FileMetadata.js';
import FILE_CATEGORIES from '../constants/fileCategories.js';
import { uploadFileBuffer, deleteFileFromStorage } from '../services/fileService.js';
import { hashPassword, comparePassword } from '../utils/password.js';
import { generateToken } from '../utils/jwt.js';
import { disconnectUserSockets } from '../socket/socketEmitter.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import logger from '../utils/logger.js';
import crypto from 'crypto';
import mongoose from 'mongoose';
import path from 'path';
import sendEmail from '../utils/sendEmail.js';
import { OAuth2Client } from 'google-auth-library';
import config from '../config/config.js';
import speakeasy from 'speakeasy';
import qrcode from 'qrcode';

const client = new OAuth2Client(config.GOOGLE_CLIENT_ID);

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

  if (userObj.kycFileIds && userObj.kycFileIds.length > 0) {
    userObj.kycDocuments = userObj.kycFileIds.map(fileId => `${protocol}://${host}/api/files/download/${fileId}`);
  } else if (userObj.kycDocuments && userObj.kycDocuments.length > 0) {
    userObj.kycDocuments = userObj.kycDocuments.map(doc => {
      if (doc && !doc.startsWith('http')) {
        return `${protocol}://${host}/${doc.startsWith('/') ? '' : '/'}${doc}`;
      }
      return doc;
    });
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

  // Check if user already exists using a normalized email address.
  const existingUser = await User.findOne({ email: normalizedEmail });
  if (existingUser) {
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

export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    throw new AppError('Please provide both email and password', 400);
  }

  const normalizedEmail = email.trim().toLowerCase();

  // Find user and include password
  const user = await User.findOne({ email: normalizedEmail }).select('+password');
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
    return res.status(200).json({
      success: true,
      message: '2FA required',
      data: {
        requires2FA: true,
        userId: user._id,
      },
    });
  }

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
  if (!previousAvatar || typeof previousAvatar !== 'string') return;

  try {
    if (previousAvatar.includes('/api/files/download/')) {
      const rawFileId = previousAvatar.split('/api/files/download/')[1]?.split('?')[0]?.trim();
      if (rawFileId && mongoose.Types.ObjectId.isValid(rawFileId)) {
        const meta = await FileMetadata.findOne({
          _id: rawFileId,
          uploader: userId,
          category: FILE_CATEGORIES.AVATARS
        });
        if (meta?.key) {
          await deleteFileFromStorage(meta.key, path.basename(meta.key));
        }
        return;
      }
    }

    if (previousAvatar.includes('/api/files/access/')) {
      const rawName = previousAvatar.split('/api/files/access/')[1]?.split('?')[0]?.trim();
      const cleanName = rawName ? path.basename(rawName) : null;
      if (!cleanName || cleanName === '.' || cleanName === '..') return;

      const key = `avatars/${cleanName}`;
      const existingMeta = await FileMetadata.findOne({
        $or: [{ key }, { url: `/api/files/access/${cleanName}` }]
      });
      if (existingMeta && existingMeta.uploader && String(existingMeta.uploader) !== String(userId)) {
        return;
      }
      await deleteFileFromStorage(key, cleanName);
    }
  } catch (delErr) {
    logger.warn(`Failed to delete previous avatar storage file: ${delErr.message}`);
  }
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
      await deleteFileFromStorage(uploadResult.key, cleanUploadName);
    }
    throw new AppError('Failed to update profile avatar. Upload rolled back.', 500);
  }

  // Clean up previous storage file ONLY AFTER successful database update
  if (previousAvatar && previousAvatar !== uploadResult.url) {
    await cleanupPreviousAvatar(previousAvatar, req.user.userId);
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
  await cleanupPreviousAvatar(previousAvatar, req.user.userId);

  const user = await User.findByIdAndUpdate(
    req.user.userId,
    { avatar: null },
    { new: true }
  );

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

export const forgotPassword = asyncHandler(async (req, res, next) => {
  const { email } = req.body;

  // Generic public response ensuring zero account enumeration
  const genericResponse = {
    success: true,
    message: 'If an account exists for that email, password-reset instructions will be sent.',
  };

  if (!email || typeof email !== 'string') {
    return res.status(200).json(genericResponse);
  }

  const normalizedEmail = email.trim().toLowerCase();

  // 1) Get user based on POSTed email
  const user = await User.findOne({ email: normalizedEmail });
  if (!user) {
    logger.info('[Auth] Password reset requested for non-existent email');
    return res.status(200).json(genericResponse);
  }

  // 2) Generate the random reset token
  const resetToken = crypto.randomBytes(32).toString('hex');

  // 3) Hash token and set to resetPasswordToken field
  user.passwordResetToken = crypto
    .createHash('sha256')
    .update(resetToken)
    .digest('hex');

  // 4) Set expires (10 minutes)
  user.passwordResetExpires = Date.now() + 10 * 60 * 1000;

  await user.save({ validateBeforeSave: false });

  // 5) Send it via email (Non-blocking simulation)
  const clientOrigin = (req.get('origin') || config.FRONTEND_BASE_URL || config.CLIENT_URL || 'http://localhost:5173').replace(/\/$/, '');
  const resetURL = `${clientOrigin}/reset-password/${resetToken}`;
  const message = `Forgot your password? Click the link below to reset it:\n\n${resetURL}\n\nIf you didn't forget your password, please ignore this email!`;

  if (process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'test') {
    console.log(`\n--- PASSWORD RESET SIMULATION --- \nURL: ${resetURL}\nTOKEN: ${resetToken}\n---------------------------------\n`);
  }
  logger.info(`Password reset link generated for ${user.email}`);

  try {
    await sendEmail({
      email: user.email,
      subject: 'Your password reset token (valid for 10 min)',
      message,
    });
  } catch (err) {
    logger.error(`Password reset email failed for ${user.email}:`, err.message || err);
    user.passwordResetToken = undefined;
    user.passwordResetExpires = undefined;
    await user.save({ validateBeforeSave: false }).catch(() => {});
  }

  // Return identical generic response
  return res.status(200).json(genericResponse);
});

export const resetPassword = asyncHandler(async (req, res) => {
  const { token } = req.params;
  const { password } = req.body;

  // 1) Get user based on the token
  const hashedToken = crypto
    .createHash('sha256')
    .update(token)
    .digest('hex');

  const resetQuery = User.findOne({
    passwordResetToken: hashedToken,
    passwordResetExpires: { $gt: Date.now() },
  });
  const user = typeof resetQuery?.select === 'function'
    ? await resetQuery.select('+passwordResetToken +passwordResetExpires')
    : await resetQuery;

  // 2) If token has not expired, and there is user, set the new password
  if (!user) {
    throw new AppError('Token is invalid or has expired', 400);
  }

  const hashedPassword = await hashPassword(password);

  // Concurrency-safe atomic token consumption & tokenVersion increment
  // If document has _id, atomically claim token so concurrent submissions cannot double-consume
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
    // Fallback for mock environments without _id (e.g. legacy test stubs)
    user.password = hashedPassword;
    user.passwordResetToken = undefined;
    user.passwordResetExpires = undefined;
    if (typeof user.save === 'function') {
      await user.save();
    }
  }

  disconnectUserSockets((user._id || user.id || user.userId)?.toString());

  // 3) Log in user (optional, here we'll just send success)
  logger.info(`Password successfully reset for user: ${user.email}`);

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

  let user = await User.findOne({ email: normalizedEmail }).select('+password');

  if (user) {
    // Existing user: preserve existing account & role, attach googleId if missing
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
  const { userId, token } = req.body;

  const userQuery = User.findById(userId);
  const user = typeof userQuery?.select === 'function'
    ? await userQuery.select('+twoFactorSecret')
    : await userQuery;
  if (!user || !user.twoFactorEnabled) {
    throw new AppError('Invalid request', 400);
  }

  const verified = speakeasy.totp.verify({
    secret: user.twoFactorSecret,
    encoding: 'base32',
    token: token,
  });

  if (!verified) {
    throw new AppError('Invalid 2FA code', 400);
  }

  user.lastLogin = new Date();
  await user.save();

  const authToken = generateToken(user._id, user.role, user.tokenVersion || 0);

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
