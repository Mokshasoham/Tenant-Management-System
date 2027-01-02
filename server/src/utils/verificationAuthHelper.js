import mongoose from 'mongoose';
import { AppError } from './errorHandling.js';
import { getManagerPropertyIds } from './managerHelper.js';

/**
 * Authoritative Entity Verification Access Validator (Phase 4E.5 - VULN-4E-09 & VULN-4E-10).
 *
 * Enforces role boundaries and relational access rules:
 * - Admin / Super-Admin: full administrative oversight.
 * - Manager: only properties they manage/own, or tenants associated with those properties / managedBy.
 * - Tenant: only their own verification records (matching user ID or Tenant document).
 * - Technician / User / Other roles: strictly denied access to verification histories.
 *
 * @param {Object} req - Express request object (must contain req.user)
 * @param {string} entityType - Entity type ('PROPERTY', 'TENANT', 'MANAGER', 'TECHNICIAN', etc.)
 * @param {string|mongoose.Types.ObjectId} entityId - Target entity ID
 * @returns {Promise<boolean>} True if authorized, throws AppError(403/401) otherwise.
 */
export const verifyEntityVerificationAccess = async (req, entityType, entityId) => {
  const user = req?.user;
  if (!user) {
    throw new AppError('Unauthorized access', 401);
  }

  const requesterId = (user.userId || user._id || user.id || '').toString();
  const isSuper = user.role === 'super_admin' || user.isSuperAdmin === true;
  const isSystem = user.role === 'system' || user.isInternal === true;
  const isAdmin = isSuper || isSystem || user.role === 'admin';

  // 1. Admin, super_admin, and trusted internal system: intended administrative access
  if (isAdmin) {
    return true;
  }

  const normType = String(entityType || '').toUpperCase();
  const entityIdStr = entityId ? entityId.toString() : '';

  // 2. Technicians, regular users, etc.: deny access
  if (user.role === 'technician' || user.role === 'user') {
    throw new AppError('Forbidden: Access denied to verification history', 403);
  }

  // 3. Tenant role: can only access their own verification records
  if (user.role === 'tenant') {
    if (normType !== 'TENANT') {
      throw new AppError('Forbidden: Access denied to this verification record', 403);
    }

    // Direct user ID match
    if (entityIdStr === requesterId) {
      return true;
    }

    // Check if entityId matches a Tenant document belonging to this authenticated user's email
    if (mongoose.Types.ObjectId.isValid(entityIdStr)) {
      const Tenant = (await import('../models/Tenant.js')).default;
      const isOwnTenant = await Tenant.exists({
        _id: entityId,
        email: user.email,
      });

      if (isOwnTenant) {
        return true;
      }
    }

    throw new AppError('Forbidden: You can only access your own verification records', 403);
  }

  // 4. Manager role: only properties they manage/own, or tenants associated with their properties
  if (user.role === 'manager') {
    if (normType === 'PROPERTY') {
      if (!mongoose.Types.ObjectId.isValid(entityIdStr)) {
        throw new AppError('Invalid property ID format', 400);
      }
      const Property = (await import('../models/Property.js')).default;
      const isValidOid = mongoose.Types.ObjectId.isValid(requesterId);
      const managerIds = [requesterId, isValidOid ? new mongoose.Types.ObjectId(requesterId) : null].filter(Boolean);

      const isAuthorizedProperty = await Property.exists({
        _id: entityId,
        isDeleted: false,
        $or: [
          { manager: { $in: managerIds } },
          { owner: { $in: managerIds } }
        ]
      });

      if (!isAuthorizedProperty) {
        throw new AppError('Forbidden: Access denied to this property verification', 403);
      }
      return true;
    }

    if (normType === 'TENANT') {
      if (!mongoose.Types.ObjectId.isValid(entityIdStr)) {
        throw new AppError('Invalid tenant ID format', 400);
      }
      const Tenant = (await import('../models/Tenant.js')).default;
      const Lease = (await import('../models/Lease.js')).default;
      const User = (await import('../models/User.js')).default;

      // Check 1: Tenant document directly managed by this manager
      const isDirectlyManagedTenant = await Tenant.exists({
        _id: entityId,
        managedBy: requesterId
      });
      if (isDirectlyManagedTenant) return true;

      // Check 2: Tenant document has a lease on manager's properties
      const propIds = await getManagerPropertyIds(requesterId);
      if (propIds && propIds.length > 0) {
        const hasLeaseAsTenantDoc = await Lease.exists({
          property: { $in: propIds },
          tenant: entityId
        });
        if (hasLeaseAsTenantDoc) return true;

        // Check 3: entityId may be a User document (role: tenant)
        const targetUser = await User.findById(entityId).select('email role').lean();
        if (targetUser?.email) {
          const tenantDocs = await Tenant.find({ email: targetUser.email }).select('_id managedBy').lean();
          if (tenantDocs.some(t => t.managedBy?.toString() === requesterId)) {
            return true;
          }
          const tenantDocIds = tenantDocs.map(t => t._id);
          if (tenantDocIds.length > 0) {
            const hasLeaseAsUser = await Lease.exists({
              property: { $in: propIds },
              tenant: { $in: tenantDocIds }
            });
            if (hasLeaseAsUser) return true;
          }
        }
      }

      throw new AppError('Forbidden: Access denied to this tenant verification', 403);
    }

    if (normType === 'MANAGER') {
      if (entityIdStr === requesterId) {
        return true;
      }
      throw new AppError('Forbidden: Access denied to this manager verification', 403);
    }

    // Self check for other entity types
    if (entityIdStr === requesterId) {
      return true;
    }

    throw new AppError('Forbidden: Access denied to this verification record', 403);
  }

  // Any other role: fail closed
  throw new AppError('Forbidden: Access denied to verification history', 403);
};
