import mongoose from 'mongoose';
import User from '../models/User.js';
import Property from '../models/Property.js';
import Maintenance from '../models/Maintenance.js';
import Tenant from '../models/Tenant.js';
import Lease from '../models/Lease.js';
import { getManagerPropertyIds } from '../utils/managerHelper.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import { normalizePagination, escapeRegex } from '../utils/paginationHelper.js';
import { hashPassword } from '../utils/password.js';
import logger from '../utils/logger.js';
import path from 'path';
import { uploadFileBuffer, deleteFileFromStorage } from '../services/fileService.js';
import { disconnectUserSockets } from '../socket/socketEmitter.js';
import { isValidEmailAddress } from '../services/emailProvider.js';
import { hasEmailOrCanonicalCollision } from './authController.js';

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
  const protocol = req?.headers?.['x-forwarded-proto'] || req?.protocol || 'http';
  const host = req?.get ? req.get('host') : (req?.headers?.host || 'localhost');
  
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

export const getAllUsers = asyncHandler(async (req, res) => {
  const { role, search } = req.query;
  const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 10, maxLimit: 100 });

  const filter = {};
  if (role) filter.role = role;
  if (search) {
    const safeSearch = escapeRegex(search.trim());
    filter.$or = [
      { firstName: { $regex: safeSearch, $options: 'i' } },
      { lastName: { $regex: safeSearch, $options: 'i' } },
      { email: { $regex: safeSearch, $options: 'i' } },
    ];
  }

  const users = await User.find(filter)
    .skip(skip)
    .limit(limit)
    .select('-password');

  const total = await User.countDocuments(filter);

  res.status(200).json({
    success: true,
    data: users.map(u => resolveUserUrls(u, req)),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
});

const sanitizeUserProfileDTO = (user, reqUser = null) => {
  const raw = user.toObject ? user.toObject() : { ...user };

  let safeTechProfile = undefined;
  if (raw.technicianProfile) {
    safeTechProfile = {
      skills: raw.technicianProfile.skills || [],
      hourlyRate: raw.technicianProfile.hourlyRate,
      liveStatus: raw.technicianProfile.liveStatus,
      rating: raw.technicianProfile.rating,
      totalJobsCompleted: raw.technicianProfile.totalJobsCompleted,
      serviceAreas: raw.technicianProfile.serviceAreas,
      bio: raw.technicianProfile.bio,
      isAvailable: raw.technicianProfile.isAvailable,
      emergencyAvailable: raw.technicianProfile.emergencyAvailable,
      managerId: raw.technicianProfile.managerId,
    };
  }

  // Determine KYC data authorization: Only Self or Admin can view raw document URLs / file IDs
  const requesterId = (reqUser?.userId || reqUser?._id || reqUser?.id || '').toString();
  const targetId = (raw._id || raw.id || '').toString();
  const isSelf = Boolean(requesterId && targetId && requesterId === targetId);
  const isAdmin = Boolean(reqUser?.role === 'admin' || reqUser?.role === 'super_admin' || reqUser?.isSuperAdmin === true);
  const canAccessKycDocs = isSelf || isAdmin;

  const safeDto = {
    _id: raw._id,
    id: raw._id ? raw._id.toString() : raw.id,
    firstName: raw.firstName,
    lastName: raw.lastName,
    email: raw.email,
    phone: raw.phone,
    role: raw.role,
    isActive: raw.isActive,
    isVerified: raw.isVerified,
    twoFactorEnabled: raw.twoFactorEnabled,
    avatar: raw.avatar,
    avatarVersion: raw.avatarVersion,
    properties: raw.properties,
    preferences: raw.preferences,
    technicianProfile: safeTechProfile,
    kycStatus: raw.kycStatus,
    kycVerifiedAt: raw.kycVerifiedAt,
    // KYC Document references only for Self or Admin; omitted for third parties (Managers, etc.)
    kycDocuments: canAccessKycDocs ? raw.kycDocuments : undefined,
    kycFileIds: canAccessKycDocs ? raw.kycFileIds : undefined,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };

  delete safeDto.password;
  delete safeDto.passwordResetToken;
  delete safeDto.passwordResetExpires;
  delete safeDto.twoFactorSecret;
  delete safeDto.emailVerificationToken;
  delete safeDto.emailVerificationExpires;
  delete safeDto.tokenVersion;

  if (!canAccessKycDocs) {
    delete safeDto.kycDocuments;
    delete safeDto.kycFileIds;
    delete safeDto.kycLegacyUrls;
  }

  return safeDto;
};

export const getUserById = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!id || !mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError('User not found', 404);
  }

  const query = User.findById(id);
  const user = (query && typeof query.populate === 'function')
    ? await query.populate('properties')
    : await query;

  if (!user) {
    throw new AppError('User not found', 404);
  }

  const requesterId = (req.user?.userId || req.user?._id || req.user?.id || '').toString();
  const requesterRole = req.user?.role;
  const isSuperAdmin = req.user?.isSuperAdmin === true || requesterRole === 'super_admin';
  const isAdmin = isSuperAdmin || requesterRole === 'admin';
  const targetId = (user._id || user.id || '').toString();
  const isSelf = Boolean(requesterId && targetId && requesterId === targetId);

  if (!isSelf && !isAdmin) {
    if (requesterRole === 'manager') {
      const targetRole = (user.role || '').toLowerCase();
      const isValidRequesterOid = mongoose.Types.ObjectId.isValid(requesterId);
      const managerIds = [requesterId, isValidRequesterOid ? new mongoose.Types.ObjectId(requesterId) : null].filter(Boolean);
      const managerPropIds = await getManagerPropertyIds(requesterId);

      if (targetRole === 'technician') {
        const isDirectManager = Boolean(
          (user.technicianProfile?.managerId && managerIds.some(m => m.toString() === user.technicianProfile.managerId.toString())) ||
          (user.technicianProfile?.createdBy && managerIds.some(m => m.toString() === user.technicianProfile.createdBy.toString())) ||
          (user.createdBy && managerIds.some(m => m.toString() === user.createdBy.toString()))
        );

        let hasAssignedMaintenance = false;
        if (!isDirectManager && managerPropIds && managerPropIds.length > 0) {
          const maintenanceDoc = await Maintenance.findOne({
            assignedTo: user._id,
            property: { $in: managerPropIds }
          }).select('_id');
          if (maintenanceDoc) hasAssignedMaintenance = true;
        }

        if (!isDirectManager && !hasAssignedMaintenance) {
          throw new AppError('Forbidden: Access denied to this user profile', 403);
        }
      } else if (targetRole === 'tenant' || targetRole === 'user') {
        const tenantDoc = await Tenant.findOne({
          $or: [
            { email: user.email ? user.email.toLowerCase() : '---' },
            { user: user._id }
          ],
          managedBy: { $in: managerIds }
        }).select('_id');

        let hasLeaseOnManagerProperty = false;
        if (!tenantDoc && managerPropIds && managerPropIds.length > 0) {
          const leaseDoc = await Lease.findOne({
            $or: [
              { tenant: user._id },
              ...(tenantDoc ? [{ tenant: tenantDoc._id }] : [])
            ],
            property: { $in: managerPropIds }
          }).select('_id');
          if (leaseDoc) hasLeaseOnManagerProperty = true;
        }

        let isAuthorizedPartner = false;
        if (!tenantDoc && !hasLeaseOnManagerProperty) {
          try {
            const { default: messagingAuthService } = await import('../services/messagingAuthService.js');
            const partners = await messagingAuthService.getAuthorizedPartners(requesterId, 'manager');
            if (partners.some(p => (p._id && p._id.toString() === user._id.toString()) || (p.id && p.id.toString() === user._id.toString()))) {
              isAuthorizedPartner = true;
            }
          } catch (_) {}
        }

        if (!tenantDoc && !hasLeaseOnManagerProperty && !isAuthorizedPartner) {
          throw new AppError('Forbidden: Access denied to this user profile', 403);
        }
      } else {
        throw new AppError('Forbidden: Access denied to this user profile', 403);
      }
    } else {
      throw new AppError('Forbidden: Access denied to this user profile', 403);
    }
  }

  const safeData = sanitizeUserProfileDTO(user, req.user);
  res.status(200).json({
    success: true,
    data: resolveUserUrls(safeData, req),
  });
});

export const createUser = asyncHandler(async (req, res) => {
  const { firstName, lastName, email, password, phone, role } = req.body;

  // Protect super_admin creation
  const isCallerSuperAdmin = req.user && (req.user.role === 'super_admin' || req.user.isSuperAdmin === true);
  if (role === 'super_admin' || req.body.isSuperAdmin === true) {
    if (!isCallerSuperAdmin) {
      throw new AppError('Forbidden: Only Super Administrators can grant super_admin role or isSuperAdmin privilege', 403);
    }
  }

  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!normalizedEmail || !isValidEmailAddress(normalizedEmail)) {
    throw new AppError('Please provide a valid email address', 400);
  }

  // Check if user already exists (exact email first, then canonical Gmail collision check)
  if (await hasEmailOrCanonicalCollision(normalizedEmail)) {
    throw new AppError('User with this email already exists', 400);
  }

  // Hash password
  const hashedPassword = await hashPassword(password);

  const user = await User.create({
    firstName,
    lastName,
    email: normalizedEmail,
    password: hashedPassword,
    phone,
    role: role || 'user',
    isSuperAdmin: (isCallerSuperAdmin && req.body.isSuperAdmin === true) ? true : false,
  });

  user.password = undefined;

  logger.info(`New user created by admin: ${user.email}`);

  res.status(201).json({
    success: true,
    message: 'User created successfully',
    data: resolveUserUrls(user, req),
  });
});

export const updateUser = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const updateData = { ...req.body };

  // Don't allow direct password update through this endpoint
  delete updateData.password;

  // Protect super_admin privilege against unauthorized mass-assignment
  const isCallerSuperAdmin = req.user && (req.user.role === 'super_admin' || req.user.isSuperAdmin === true);

  if (updateData.role === 'super_admin' || updateData.isSuperAdmin !== undefined) {
    if (!isCallerSuperAdmin) {
      throw new AppError('Forbidden: Only Super Administrators can grant or modify super_admin role or isSuperAdmin privilege', 403);
    }
  }

  const targetUser = await User.findById(id);
  if (!targetUser) {
    throw new AppError('User not found', 404);
  }

  // Non-super-admins cannot alter accounts that hold super_admin privilege
  const isTargetSuperAdmin = targetUser.role === 'super_admin' || targetUser.isSuperAdmin === true;
  if (isTargetSuperAdmin && !isCallerSuperAdmin) {
    throw new AppError('Forbidden: Cannot modify an account with Super Administrator privileges', 403);
  }

  // Ensure non-super-admins cannot alter roles or isSuperAdmin
  if (!isCallerSuperAdmin) {
    delete updateData.isSuperAdmin;
    if (updateData.role && updateData.role !== targetUser.role) {
      throw new AppError('Forbidden: Only Super Administrators can alter user roles in updateUser', 403);
    }
  }

  // Validate email updates and reject exact or canonical Gmail collisions with other users
  if (Object.prototype.hasOwnProperty.call(req.body, 'email') || updateData.email !== undefined) {
    const normalizedEmail = typeof updateData.email === 'string' ? updateData.email.trim().toLowerCase() : '';
    if (!normalizedEmail || !isValidEmailAddress(normalizedEmail)) {
      throw new AppError('Please provide a valid email address', 400);
    }
    const targetId = targetUser._id || id;
    if (await hasEmailOrCanonicalCollision(normalizedEmail, targetId)) {
      throw new AppError('User with this email already exists', 400);
    }
    updateData.email = normalizedEmail;
  }

  const roleChanged = updateData.role && updateData.role !== targetUser.role;
  const statusChanged = updateData.isActive !== undefined && updateData.isActive !== targetUser.isActive;
  const superAdminChanged = updateData.isSuperAdmin !== undefined && updateData.isSuperAdmin !== targetUser.isSuperAdmin;

  // Ensure demoting from super_admin explicitly clears isSuperAdmin
  if (updateData.role && updateData.role !== 'super_admin') {
    updateData.isSuperAdmin = false;
  }

  if (roleChanged || statusChanged || superAdminChanged) {
    updateData.$inc = { ...(updateData.$inc || {}), tokenVersion: 1 };
    disconnectUserSockets(id);
  }

  const user = await User.findByIdAndUpdate(id, updateData, {
    new: true,
    runValidators: true,
  }).select('-password');

  logger.info(`User updated: ${user.email}`);

  res.status(200).json({
    success: true,
    message: 'User updated successfully',
    data: resolveUserUrls(user, req),
  });
});

export const deleteUser = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const user = await User.findById(id);

  if (!user) {
    throw new AppError('User not found', 404);
  }

  await User.findByIdAndUpdate(id, { $set: { isActive: false }, $inc: { tokenVersion: 1 } });
  await user.deleteOne();
  disconnectUserSockets(id);

  logger.info(`User deleted: ${user.email}`);

  res.status(200).json({
    success: true,
    message: 'User deleted successfully',
  });
});

export const assignRole = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { role } = req.body;

  const isCallerSuperAdmin = req.user && (req.user.role === 'super_admin' || req.user.isSuperAdmin === true);

  if (role === 'super_admin') {
    if (!isCallerSuperAdmin) {
      throw new AppError('Forbidden: Only Super Administrators can assign the super_admin role', 403);
    }
  } else if (!['admin', 'manager', 'user', 'technician', 'tenant'].includes(role)) {
    throw new AppError('Invalid role', 400);
  }

  const targetUser = await User.findById(id);
  if (!targetUser) {
    throw new AppError('User not found', 404);
  }

  const isTargetSuperAdmin = targetUser.role === 'super_admin' || targetUser.isSuperAdmin === true;
  if (isTargetSuperAdmin && !isCallerSuperAdmin) {
    throw new AppError('Forbidden: Cannot modify roles for Super Administrator accounts', 403);
  }

  const roleChanged = targetUser.role !== role;
  const updateOps = { role };
  if (role !== 'super_admin') {
    updateOps.isSuperAdmin = false;
  }
  if (roleChanged) {
    updateOps.$inc = { tokenVersion: 1 };
  }

  const updatedUser = await User.findByIdAndUpdate(id, updateOps, { new: true, runValidators: true });

  if (roleChanged) {
    disconnectUserSockets((updatedUser?._id || id)?.toString());
  }

  logger.info(`Role changed for user ${updatedUser?.email || targetUser.email}: ${role}`);

  res.status(200).json({
    success: true,
    message: 'Role assigned successfully',
    data: updatedUser || targetUser,
  });
});

export const toggleUserStatus = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const user = await User.findById(id);
  if (!user) {
    throw new AppError('User not found', 404);
  }

  const newStatus = !user.isActive;

  const updatedUser = await User.findByIdAndUpdate(
    id,
    {
      $set: { isActive: newStatus },
      $inc: { tokenVersion: 1 },
    },
    { new: true, runValidators: true }
  );

  disconnectUserSockets((updatedUser?._id || user._id || id)?.toString());

  logger.info(`User status toggled: ${updatedUser?.email || user.email} - ${newStatus ? 'Active' : 'Inactive'}`);

  res.status(200).json({
    success: true,
    message: `User ${newStatus ? 'activated' : 'deactivated'} successfully`,
    data: updatedUser || user,
  });
});

export const getDashboardStats = asyncHandler(async (req, res) => {
  const totalUsers = await User.countDocuments();
  const adminCount = await User.countDocuments({ role: 'admin' });
  const managerCount = await User.countDocuments({ role: 'manager' });
  const userCount = await User.countDocuments({ role: 'user' });
  const activeUsers = await User.countDocuments({ isActive: true });

  res.status(200).json({
    success: true,
    data: {
      totalUsers,
      adminCount,
      managerCount,
      userCount,
      activeUsers,
    },
  });
});

export const uploadKycDocuments = asyncHandler(async (req, res) => {
  if (!req.files || req.files.length === 0) {
    throw new AppError('No documents uploaded', 400);
  }

  const user = await User.findById(req.user.userId || req.user._id);
  if (!user) {
    throw new AppError('User not found', 404);
  }

  const fileRecords = [];
  const newlyCreatedFiles = [];

  try {
    for (const file of req.files) {
      const record = await uploadFileBuffer({
        buffer: file.buffer,
        filename: file.originalname,
        mimeType: file.mimetype,
        category: 'kyc',
        uploaderId: req.user.userId || req.user._id,
        relatedEntityId: user._id,
        relatedModelName: 'User'
      });
      if (record && !record._isDeduplicated && record.key) {
        newlyCreatedFiles.push({
          key: record.key,
          filename: path.basename(record.key),
          storageProvider: record.storageProvider,
          storageBucket: record.storageBucket || null,
          url: record.url,
        });
      }
      fileRecords.push(record);
    }

    const fileUrls = fileRecords.map(r => r.url).filter(Boolean);
    const newFileIds = fileRecords.map(r => r._id).filter(Boolean);
    const existingDocs = Array.isArray(user.kycDocuments) ? user.kycDocuments.filter(Boolean) : [];
    const existingIds = Array.isArray(user.kycFileIds) ? user.kycFileIds.filter(Boolean) : [];
    user.kycDocuments = Array.from(new Set([...existingDocs, ...fileUrls]));
    const seenIds = new Set();
    user.kycFileIds = [...existingIds, ...newFileIds].filter((id) => {
      const key = String(id);
      if (seenIds.has(key)) return false;
      seenIds.add(key);
      return true;
    });
    user.kycStatus = 'pending';
    await user.save();
  } catch (err) {
    for (const item of newlyCreatedFiles) {
      try {
        await deleteFileFromStorage(item.key, item.filename, {
          storageProvider: item.storageProvider,
          storageBucket: item.storageBucket,
          url: item.url,
          forceMetadataCleanup: true, // Strictly pre-commit upload rollback
        });
      } catch (rollbackErr) {
        logger.error(
          `[uploadKycDocuments Rollback] Failed to clean up ${item.key} (provider=${item.storageProvider || 'unknown'}, bucket=${item.storageBucket || 'none'}): ${rollbackErr.message}`
        );
      }
    }
    throw err;
  }

  logger.info(`KYC documents uploaded for user: ${user.email}`);

  res.status(200).json({
    success: true,
    message: 'KYC documents uploaded successfully. They are pending review.',
    data: {
      kycStatus: user.kycStatus,
      kycDocuments: resolveUserUrls(user, req).kycDocuments,
    }
  });
});

export const getPeopleSummary = asyncHandler(async (req, res) => {
  const [
    tenantTotal,
    tenantActive,
    managerTotal,
    managerActive,
    techTotal,
    techActive,
    techOnJob,
    propertyTotal,
    propertyActive,
    attentionTotal,
  ] = await Promise.all([
    User.countDocuments({ role: { $in: ['tenant', 'user'] } }),
    User.countDocuments({ role: { $in: ['tenant', 'user'] }, isActive: true }),
    User.countDocuments({ role: 'manager' }),
    User.countDocuments({ role: 'manager', isActive: true }),
    User.countDocuments({ role: 'technician' }),
    User.countDocuments({ role: 'technician', isActive: true }),
    User.countDocuments({ role: 'technician', 'technicianProfile.liveStatus': { $in: ['working', 'busy', 'emergency_call'] } }),
    Property.countDocuments({}),
    Property.countDocuments({ isAvailable: { $ne: false } }),
    Maintenance.countDocuments({ status: { $in: ['open', 'submitted', 'in_progress', 'pending'] } }),
  ]);

  res.status(200).json({
    success: true,
    data: {
      tenants: { total: tenantTotal, active: tenantActive, inactive: Math.max(0, tenantTotal - tenantActive) },
      managers: { total: managerTotal, active: managerActive, inactive: Math.max(0, managerTotal - managerActive) },
      technicians: { total: techTotal, active: techActive, available: Math.max(0, techActive - techOnJob), onJob: techOnJob },
      properties: { total: propertyTotal, active: propertyActive },
      attention: { total: attentionTotal },
    },
  });
});

export const getPeopleMapData = asyncHandler(async (req, res) => {
  const properties = await Property.find({}).populate('manager', 'firstName lastName email phone').populate('owner', 'firstName lastName');
  const users = await User.find({}).select('-password');
  const maintenance = await Maintenance.find({ status: { $in: ['open', 'in_progress', 'submitted'] } }).populate('property');

  const markers = [];

  // Real Property Markers (Only if valid location exists)
  properties.forEach((p) => {
    if (p.location && typeof p.location.lat === 'number' && typeof p.location.lng === 'number') {
      markers.push({
        id: `prop-${p._id}`,
        type: 'property',
        name: p.name,
        lat: p.location.lat,
        lng: p.location.lng,
        city: p.city || 'Location N/A',
        address: p.address,
        raw: p,
      });
    }
  });

  // Real User Markers (Technicians with GPS coordinates or assigned property)
  users.forEach((u) => {
    if (u.role === 'technician' && u.technicianProfile?.currentLatitude && u.technicianProfile?.currentLongitude) {
      markers.push({
        id: `tech-${u._id}`,
        type: 'technician',
        name: `${u.firstName} ${u.lastName}`,
        lat: u.technicianProfile.currentLatitude,
        lng: u.technicianProfile.currentLongitude,
        specialty: u.technicianProfile?.skills?.[0]?.name || 'General Field Tech',
        raw: u,
      });
    }
  });

  // Real Risk Markers (Urgent Maintenance Tickets on Properties with Lat/Lng)
  maintenance.forEach((m) => {
    if (m.priority === 'emergency' || m.priority === 'urgent' || m.priority === 'high') {
      if (m.property && m.property.location && typeof m.property.location.lat === 'number' && typeof m.property.location.lng === 'number') {
        markers.push({
          id: `risk-${m._id}`,
          type: 'risk',
          name: `⚠️ ${m.title || 'High Priority Maintenance'}`,
          lat: m.property.location.lat,
          lng: m.property.location.lng,
          propertyName: m.property.name,
          raw: m,
        });
      }
    }
  });

  res.status(200).json({
    success: true,
    data: {
      markers,
      count: markers.length,
    },
  });
});

export const getPeople = asyncHandler(async (req, res) => {
  const { role, search, status, city, sort = '-createdAt' } = req.query;
  const { page: p, limit: l, skip } = normalizePagination(req.query, { defaultLimit: 25, maxLimit: 100 });

  const filter = {};

  if (req.user && req.user.role === 'manager') {
    const managerId = req.user.userId || req.user._id || req.user.id;
    const isValidOid = mongoose.Types.ObjectId.isValid(String(managerId));
    const managerIds = [managerId, isValidOid ? new mongoose.Types.ObjectId(String(managerId)) : null].filter(Boolean);

    // Get manager's technicians
    const techQuery = User.find({
      role: { $in: ['technician', 'Technician'] },
      $or: [
        { 'technicianProfile.managerId': { $in: managerIds } },
        { 'technicianProfile.createdBy': { $in: managerIds } },
        { createdBy: { $in: managerIds } }
      ]
    }).select('_id');
    const techs = (techQuery && typeof techQuery.lean === 'function')
      ? await techQuery.lean()
      : (typeof techQuery?.then === 'function' ? await techQuery : []);
    const techIds = techs.map(t => t._id);

    // Get manager's booked/leased tenants
    const { default: messagingAuthService } = await import('../services/messagingAuthService.js');
    const partners = await messagingAuthService.getAuthorizedPartners(managerId, 'manager');
    const tenantUserIds = partners.map(p => p._id);

    const allowedUserIds = [...techIds, ...tenantUserIds];
    if (allowedUserIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: [],
        pagination: { page: 1, limit: parseInt(limit) || 25, total: 0, totalPages: 1 }
      });
    }

    filter._id = { $in: allowedUserIds };
  }

  if (role) {
    const roleLower = String(role).toLowerCase();
    if (roleLower === 'tenant' || roleLower === 'user') {
      filter.role = { $in: ['tenant', 'user', 'Tenant', 'User'] };
    } else if (roleLower === 'manager') {
      filter.role = { $in: ['manager', 'Manager'] };
    } else if (roleLower === 'technician') {
      filter.role = { $in: ['technician', 'Technician'] };
    } else {
      filter.role = role;
    }
  }

  if (status === 'active') filter.isActive = true;
  if (status === 'inactive') filter.isActive = false;

  if (search) {
    const safeSearch = escapeRegex(search.trim());
    const searchRegex = { $regex: safeSearch, $options: 'i' };
    filter.$or = [
      { firstName: searchRegex },
      { lastName: searchRegex },
      { email: searchRegex },
    ];
  }


  const users = await User.find(filter)
    .sort(sort)
    .skip(skip)
    .limit(l)
    .select('-password');

  const total = await User.countDocuments(filter);

  res.status(200).json({
    success: true,
    data: users.map((u) => resolveUserUrls(sanitizeUserProfileDTO(u, req.user), req)),
    pagination: {
      page: p,
      limit: l,
      total,
      totalPages: Math.ceil(total / l) || 1,
    },
  });
});

export const getUsers = getPeople;

export const getAvailableTechnicians = asyncHandler(async (req, res) => {
  const query = {
    role: { $in: ['technician', 'Technician'] },
    isActive: { $ne: false }
  };

  if (req.user && req.user.role === 'manager') {
    const managerId = req.user.userId || req.user._id || req.user.id;
    let managerOid = null;
    if (mongoose.Types.ObjectId.isValid(String(managerId))) {
      managerOid = new mongoose.Types.ObjectId(String(managerId));
    }
    const managerIds = [managerId, managerOid].filter(Boolean);
    query.$or = [
      { 'technicianProfile.managerId': { $in: managerIds } },
      { 'technicianProfile.createdBy': { $in: managerIds } },
      { createdBy: { $in: managerIds } }
    ];
  }

  const technicians = await User.find(query).select('-password');

  const techIds = technicians.map(t => t._id);

  const activeStatuses = [
    'assigned',
    'technician_assigned',
    'visit_scheduled',
    'technician_en_route',
    'work_started',
    'in_progress',
    'waiting_parts'
  ];

  const activeJobsCounts = await Maintenance.aggregate([
    {
      $match: {
        assignedTo: { $in: techIds },
        status: { $in: activeStatuses }
      }
    },
    {
      $group: {
        _id: '$assignedTo',
        activeCount: { $sum: 1 }
      }
    }
  ]);

  const jobsMap = {};
  activeJobsCounts.forEach(item => {
    jobsMap[String(item._id)] = item.activeCount;
  });

  const formattedTechnicians = technicians.map(t => {
    const userObj = resolveUserUrls(t, req);
    const activeJobs = jobsMap[String(t._id)] || 0;
    const specialty = t.technicianProfile?.skills?.[0]?.name || 'Field Technician';
    const isWorking = t.technicianProfile?.liveStatus === 'working' || t.technicianProfile?.liveStatus === 'busy';

    return {
      _id: t._id,
      id: t._id,
      firstName: t.firstName,
      lastName: t.lastName,
      name: `${t.firstName || ''} ${t.lastName || ''}`.trim() || 'Technician',
      email: t.email,
      phone: t.phone || 'Not available',
      role: t.role || 'technician',
      specialty: specialty,
      status: activeJobs > 0 || isWorking ? 'busy' : 'available',
      availabilityLabel: activeJobs > 0 ? 'On Job' : 'Available',
      activeJobs: activeJobs,
      avatar: userObj.avatar || null
    };
  });
  res.status(200).json({
    success: true,
    data: formattedTechnicians
  });
});

// User Preferences (Authenticated Self-Ownership)
export const getUserPreferences = asyncHandler(async (req, res) => {
  const userId = req.user?.userId || req.user?._id;
  if (!userId) {
    throw new AppError('Authentication required', 401);
  }

  const user = await User.findById(userId).select('preferences');
  if (!user) {
    throw new AppError('User not found', 404);
  }

  res.status(200).json({
    success: true,
    data: {
      theme: user.preferences?.theme || 'light',
    },
  });
});

export const updateUserPreferences = asyncHandler(async (req, res) => {
  const userId = req.user?.userId || req.user?._id;
  if (!userId) {
    throw new AppError('Authentication required', 401);
  }

  const { theme } = req.body;
  if (!theme || !['light', 'dark'].includes(theme)) {
    throw new AppError("Invalid theme preference. Allowed values are 'light' or 'dark'", 400);
  }

  // Derive target exclusively from authenticated user - completely ignore any req.body.userId or params
  const user = await User.findById(userId);
  if (!user) {
    throw new AppError('User not found', 404);
  }

  if (!user.preferences) {
    user.preferences = {};
  }
  user.preferences.theme = theme;
  await user.save();

  logger.info(`[UserPreferences] Updated theme for userId=${userId} (${user.email}) to ${theme}`);

  res.status(200).json({
    success: true,
    message: 'User preferences updated successfully',
    data: {
      theme: user.preferences.theme,
    },
  });
});




