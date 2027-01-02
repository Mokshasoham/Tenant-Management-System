import Property from '../models/Property.js';
import PropertyVisit from '../models/PropertyVisit.js';
import Booking from '../models/Booking.js';
import Lease from '../models/Lease.js';
import Tenant from '../models/Tenant.js';
import Offer from '../models/Offer.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import logger from '../utils/logger.js';
import sharp from 'sharp';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { uploadFileBuffer, deleteFileFromStorage } from '../services/fileService.js';
import { cleanupRequestTempDir } from '../middleware/uploadMiddleware.js';
import { isSlotExpired } from '../utils/visitTimeHelper.js';

export const validateAndReconcileNegotiation = (negotiation, rentAmount) => {
  if (!negotiation) return undefined;
  const enabled = Boolean(negotiation.enabled);
  if (!enabled) {
    return {
      enabled: false,
      availability: negotiation.availability || 'all',
      maxDiscountPercentage: 10,
      minAcceptableRent: undefined,
      offerValidityHours: 48,
      maxRounds: 5
    };
  }

  const rent = Number(rentAmount) || 0;
  let maxDiscount = Number(negotiation.maxDiscountPercentage);
  if (isNaN(maxDiscount) || maxDiscount < 0) maxDiscount = 10;
  if (maxDiscount > 100) maxDiscount = 100;

  let minRent = negotiation.minAcceptableRent !== undefined && negotiation.minAcceptableRent !== null && negotiation.minAcceptableRent !== ''
    ? Number(negotiation.minAcceptableRent)
    : undefined;

  const floorFromDiscount = rent > 0 ? Math.round(rent * (1 - maxDiscount / 100)) : 0;

  // Reconcile consistency (Adjustment #1):
  // If minRent is provided, ensure it does not contradict maxDiscountPercentage
  if (minRent !== undefined) {
    if (minRent > rent) {
      minRent = rent;
    }
    if (minRent < floorFromDiscount) {
      // Conflicting low minimum: enforce floor dictated by maxDiscountPercentage
      minRent = floorFromDiscount;
    } else {
      maxDiscount = rent > 0 ? Math.round(((rent - minRent) / rent) * 100) : 0;
    }
  } else if (rent > 0) {
    minRent = floorFromDiscount;
  }

  const offerValidityHours = Number(negotiation.offerValidityHours) || 48;
  const maxRounds = Number(negotiation.maxRounds) || 5;

  return {
    enabled: true,
    availability: ['all', 'visit_requested'].includes(negotiation.availability) ? negotiation.availability : 'all',
    maxDiscountPercentage: maxDiscount,
    minAcceptableRent: minRent,
    offerValidityHours: Math.max(1, offerValidityHours),
    maxRounds: Math.max(1, Math.min(20, maxRounds))
  };
};

export const resolvePropertyUrls = (property, req) => {
  if (!property) return property;
  const propObj = property.toObject ? property.toObject() : property;
  const protocol = req.headers?.['x-forwarded-proto'] || req.protocol || 'https';
  const host = (typeof req.get === 'function' ? req.get('host') : req.headers?.host) || 'localhost:5000';
  const baseUrl = `${protocol}://${host}`;

  const cleanUrl = (rawUrl, fileId = null) => {
    if (!rawUrl && !fileId) return rawUrl;
    if (fileId) {
      return `${baseUrl}/api/files/download/${fileId}`;
    }
    let u = String(rawUrl).trim();

    // Normalize any double slashes in paths (except http:// or https://)
    u = u.replace(/([^:])\/+/g, '$1/');

    // Rewrite legacy localhost, 127.0.0.1, or onrender domain prefixes to relative paths
    if (u.includes('localhost:') || u.includes('127.0.0.1:') || u.includes('onrender.com')) {
      u = u.replace(/^https?:\/\/[^\/]+/, '');
    }

    // If it's a 3rd-party external HTTP/HTTPS URL (e.g. S3, Cloudinary), return as-is
    if (u.startsWith('http://') || u.startsWith('https://')) {
      return u;
    }

    // Strip leading slashes to prevent double slashes //
    const pathWithoutLeadingSlash = u.replace(/^\/+/, '');
    return `${baseUrl}/${pathWithoutLeadingSlash}`;
  };

  if (propObj.media && propObj.media.length > 0) {
    propObj.media = propObj.media.map(item => {
      item.url = cleanUrl(item.url, item.fileId);
      return item;
    });
  }

  // If propObj.images is empty or missing, synchronize from propObj.media
  if ((!propObj.images || propObj.images.length === 0) && propObj.media && propObj.media.length > 0) {
    propObj.images = propObj.media
      .filter(m => m.mediaType === 'image' || !m.mediaType)
      .map(m => m.url)
      .filter(Boolean);
  }

  if (propObj.images && propObj.images.length > 0) {
    propObj.images = propObj.images.map((img, i) => {
      const matchingMedia = propObj.media?.[i];
      const fileId = matchingMedia?.fileId;
      return cleanUrl(img, fileId);
    });
  }

  if (propObj.videos && propObj.videos.length > 0) {
    propObj.videos = propObj.videos.map((vid, i) => {
      const matchingMedia = propObj.media?.find(m => m.mediaType === 'video');
      const fileId = matchingMedia?.fileId;
      return cleanUrl(vid, fileId);
    });
  }

  return propObj;
};

import { getAuthenticatedUserId, isManagerPropertyOwner } from '../utils/managerHelper.js';
import { isTenantRole, getAuthenticatedTenant } from '../utils/tenantHelper.js';
import { getPublicPropertyFilter, isPropertyPubliclyVisible } from '../utils/propertyVisibility.js';
import { extractPropertyCoords, getProximityDetails, calculateSimilarityScore } from '../utils/propertyDiscovery.js';
import { normalizePagination, escapeRegex, normalizeSort, normalizeCandidateLimit } from '../utils/paginationHelper.js';

export { normalizeCandidateLimit };

/**
 * Context-aware property response sanitization DTO.
 *
 * Security Policy:
 * 1. Admin/Super Admin: full property and tenant management details.
 * 2. Property Owner/Manager: full property management details for their assigned property.
 * 3. Active Tenant of this property: permitted to see their own active lease details, but NOT other tenants' leases or history.
 * 4. Public Guest, Unrelated Tenant, or Rival Manager:
 *    - Strips `currentTenant` completely (no resident names, phone numbers, emails, PII).
 *    - Strips `leases` completely (no private lease history, agreements, or terms).
 *    - Sanitizes `activeLease` to public availability metadata ONLY ({ status: 'active', endDate: ... }),
 *      ensuring booking calculators can derive availability dates without disclosing tenant identities, rent amounts, documents, or signatures.
 *
 * @param {Object} propertyObj - Resolved property object
 * @param {Object} req - Express request
 * @returns {Object} Sanitized property DTO
 */
export const sanitizePropertyDTO = (propertyObj, req) => {
  if (!propertyObj) return propertyObj;
  const dto = { ...propertyObj };

  const reqUser = req?.user;
  const requesterId = getAuthenticatedUserId(req);

  const isAdmin = Boolean(
    reqUser && (reqUser.role === 'admin' || reqUser.role === 'super_admin' || reqUser.isSuperAdmin === true)
  );

  const ownerId = String(dto.owner?._id || dto.owner || '');
  const managerId = String(dto.manager?._id || dto.manager || '');
  const isOwnerOrManager = Boolean(
    requesterId && (ownerId === String(requesterId) || managerId === String(requesterId))
  );

  // If Admin or the authorized Property Owner/Manager, permit management fields
  if (isAdmin || isOwnerOrManager) {
    return dto;
  }

  // Check if requester is the active tenant for this property
  let isCurrentTenant = false;
  if (requesterId && dto.activeLease) {
    const alTenant = dto.activeLease.tenant;
    const alTenantId = String(alTenant?._id || alTenant || '');
    const alTenantUserId = String(alTenant?.user?._id || alTenant?.user || '');
    const reqEmail = reqUser?.email ? String(reqUser.email).trim().toLowerCase() : '';
    const tenantEmail = alTenant?.email ? String(alTenant.email).trim().toLowerCase() : '';

    if (
      (alTenantId && alTenantId === String(requesterId)) ||
      (alTenantUserId && alTenantUserId === String(requesterId)) ||
      (reqEmail && tenantEmail && reqEmail === tenantEmail)
    ) {
      isCurrentTenant = true;
    }
  }

  // If requester is the authentic tenant of the active lease:
  if (isCurrentTenant) {
    // Retain their own activeLease, but strip other tenants' leases and historical records
    delete dto.leases;
    if (dto.currentTenant) {
      delete dto.currentTenant;
    }
    return dto;
  }

  // Public visitor, third-party tenant, or rival manager:
  // Strictly minimize and strip private tenant/lease data
  delete dto.currentTenant;
  delete dto.leases;

  if (dto.activeLease) {
    // Preserve ONLY availability metadata for prospective booking calculators
    dto.activeLease = {
      status: dto.activeLease.status || 'active',
      endDate: dto.activeLease.endDate || null,
    };
  }

  return dto;
};

export const RECOMMENDATION_DEFAULT_CANDIDATE_LIMIT = 100;
export const RECOMMENDATION_MAX_CANDIDATE_LIMIT = 200;
export const RECOMMENDATION_CANDIDATE_PROJECTION = '_id name type city state address location geo rentAmount bedrooms bathrooms squareFeet builtUpArea furnishing amenities createdAt';

const ALLOWED_PROPERTY_SORT_FIELDS = ['createdAt', 'rentAmount', 'bedrooms', 'bathrooms', 'squareFeet', 'name', 'rating', 'updatedAt'];

export const getAllProperties = asyncHandler(async (req, res) => {
  const {
    page = 1,
    limit = 10,
    search,
    type,
    status,
    owner,
    city,
    state,
    minPrice,
    maxPrice,
    bedrooms,
    bathrooms,
    furnishing,
    amenities,
    savedOnly,
    scope,
    isPublic,
    sortBy = 'createdAt',
    sortOrder = 'desc',
    // Bounding box (map viewport) geo search
    north,
    south,
    east,
    west,
  } = req.query;

  let filter = {};
  const userId = getAuthenticatedUserId(req);

  const isManagerPortal = req.user?.role === 'manager' && scope !== 'public' && isPublic !== 'true';
  const isSuper = req.user?.role === 'super_admin' || req.user?.isSuperAdmin === true;
  const isAdmin = (isSuper || req.user?.role === 'admin') && scope !== 'public' && isPublic !== 'true';

  if (isManagerPortal) {
    // Managers see only their own properties in manager portal
    filter.$or = [{ owner: userId }, { manager: userId }];
    if (status) {
      filter.status = status;
    }
  } else if (isAdmin) {
    if (owner) filter.owner = owner;
    if (status) filter.status = status;
  } else {
    // ══════════════════════════════════════════════════════════════════════════
    // PUBLIC / TENANT DISCOVERY VISIBILITY
    // ══════════════════════════════════════════════════════════════════════════
    filter = await getPublicPropertyFilter(status ? { status } : {});
  }

  if (type) {
    const t = type.toLowerCase().trim();
    if (t === 'apartment' || t === 'apt') {
      filter.type = { $in: ['apartment', 'flat', 'studio'] };
    } else if (t === 'house') {
      filter.type = { $in: ['house', 'villa'] };
    } else if (t === 'commercial') {
      filter.type = { $in: ['commercial', 'shop'] };
    } else if (t === 'land') {
      filter.type = { $in: ['land', 'plot'] };
    } else {
      filter.type = t;
    }
  }
  if (city) filter.city = { $regex: escapeRegex(city.trim()), $options: 'i' };
  if (state) filter.state = { $regex: escapeRegex(state.trim()), $options: 'i' };

  if (minPrice || maxPrice) {
    filter.rentAmount = filter.rentAmount || {};
    if (minPrice) filter.rentAmount.$gte = Number(minPrice);
    if (maxPrice) filter.rentAmount.$lte = Number(maxPrice);
  }

  if (bedrooms) filter.bedrooms = { $gte: Number(bedrooms) };
  if (bathrooms) filter.bathrooms = { $gte: Number(bathrooms) };
  if (furnishing) filter.furnishing = furnishing;
  if (amenities) {
    const amenArr = amenities.split(',').map(a => a.trim());
    filter.amenities = { $all: amenArr };
  }
  if (savedOnly === 'true' && req.user?.userId) {
    filter.savedBy = req.user.userId;
  }

  // ── Geo bounding box filter (map viewport search) ──
  if (north && south && east && west) {
    filter['location.lat'] = { $gte: Number(south), $lte: Number(north) };
    filter['location.lng'] = { $gte: Number(west), $lte: Number(east) };
  }

  if (search) {
    const safeSearch = escapeRegex(search.trim());
    const searchOrParts = [
      { name: { $regex: safeSearch, $options: 'i' } },
      { address: { $regex: safeSearch, $options: 'i' } },
      { city: { $regex: safeSearch, $options: 'i' } },
      { state: { $regex: safeSearch, $options: 'i' } },
    ];
    if (filter.$or) {
      filter.$and = [{ $or: filter.$or }, { $or: searchOrParts }];
      delete filter.$or;
    } else {
      filter.$or = searchOrParts;
    }
  }

  const { sortObj } = normalizeSort(sortBy, sortOrder, ALLOWED_PROPERTY_SORT_FIELDS, 'createdAt', 'desc');
  const { page: resolvedPage, limit: resolvedLimit, skip } = normalizePagination(req.query, { defaultLimit: 10, maxLimit: 100 });




  const properties = await Property.find(filter)
    .sort(sortObj)
    .skip(skip)
    .limit(resolvedLimit)
    .populate('owner', 'firstName lastName email phone avatar role isTest isInternal')
    .populate('manager', 'firstName lastName email phone avatar role isTest isInternal')
    .populate('currentTenant', 'firstName lastName email')
    .populate({
      path: 'leases',
      select: 'status endDate',
      match: { status: 'active' }
    })
    .populate('activeLease');

  const total = await Property.countDocuments(filter);

  const resolvedProperties = properties.map(p => {
    const resolved = resolvePropertyUrls(p, req);
    if (!resolved.manager && resolved.owner) {
      resolved.manager = resolved.owner;
    }
    return sanitizePropertyDTO(resolved, req);
  });

  res.status(200).json({
    success: true,
    data: resolvedProperties,
    pagination: {
      page: resolvedPage,
      limit: resolvedLimit,
      total,
      pages: Math.ceil(total / resolvedLimit),
    },
  });
});

// POST / DELETE /api/properties/:id/save — toggle or set save/unsave
export const saveProperty = asyncHandler(async (req, res) => {
  const property = await Property.findById(req.params.id);
  if (!property) throw new AppError('Property not found', 404);

  const userId = req.user.userId;
  const isSaved = property.savedBy.some(id => String(id) === String(userId));

  if (req.method === 'DELETE' || req.body?.action === 'unsave') {
    if (isSaved) {
      property.savedBy.pull(userId);
      await property.save();
    }
    return res.status(200).json({ success: true, saved: false, propertyId: property._id });
  }

  if (req.body?.action === 'save') {
    if (!isSaved) {
      property.savedBy.push(userId);
      await property.save();
    }
    return res.status(200).json({ success: true, saved: true, propertyId: property._id });
  }

  // Toggle behavior
  if (isSaved) {
    property.savedBy.pull(userId);
  } else {
    property.savedBy.push(userId);
  }
  await property.save();

  const finalSaved = property.savedBy.some(id => String(id) === String(userId));
  res.status(200).json({ success: true, saved: finalSaved, propertyId: property._id });
});

// GET /api/properties/:id/availability
export const getAvailability = asyncHandler(async (req, res) => {
  const property = await Property.findById(req.params.id).select('bookedDates rentAmount');
  if (!property) throw new AppError('Property not found', 404);
  res.status(200).json({ success: true, data: property.bookedDates });
});

export const getPropertyById = asyncHandler(async (req, res) => {
  const property = await Property.findById(req.params.id)
    .populate('owner', 'firstName lastName email phone avatar role isTest isInternal')
    .populate('manager', 'firstName lastName email phone avatar role isTest isInternal')
    .populate('currentTenant')
    .populate({
      path: 'leases',
      populate: [
        { path: 'tenant', select: 'firstName lastName email' },
        { path: 'createdBy', select: 'firstName lastName' },
      ],
    })
    .populate({
      path: 'activeLease',
      populate: [
        { path: 'tenant', select: 'firstName lastName email phone' }
      ]
    });

  if (!property) {
    throw new AppError('Property not found', 404);
  }

  // Authoritative Active Lease Validation for the requested property:
  // Ensure activeLease belongs to this property, has status === 'active', has not expired, and has a valid tenant.
  const now = new Date();
  let authoritativeActiveLease = null;

  if (property.activeLease) {
    const isMatchingProp = String(property.activeLease.property?._id || property.activeLease.property) === String(property._id);
    const isActiveStatus = property.activeLease.status === 'active';
    const isNotExpired = property.activeLease.endDate && new Date(property.activeLease.endDate) > now;
    const hasValidTenant = Boolean(property.activeLease.tenant);

    if (isMatchingProp && isActiveStatus && isNotExpired && hasValidTenant) {
      authoritativeActiveLease = property.activeLease;
    }
  }

  // If virtual was null or failed authoritative checks, perform a strictly scoped query
  if (!authoritativeActiveLease) {
    const directLease = await Lease.findOne({
      property: property._id,
      status: 'active',
      endDate: { $gt: now }
    })
      .sort({ startDate: -1 })
      .populate('tenant', 'firstName lastName email phone');

    if (directLease && directLease.tenant) {
      authoritativeActiveLease = directLease;
    }
  }

  // Tenant / Public guest visibility validation
  const requesterId = getAuthenticatedUserId(req);
  const isSuper = req.user?.role === 'super_admin' || req.user?.isSuperAdmin === true;
  const isManagerOrAdmin = isSuper || req.user?.role === 'admin' ||
    (requesterId && (
      String(property.owner?._id || property.owner) === String(requesterId) ||
      String(property.manager?._id || property.manager) === String(requesterId)
    ));

  if (!isManagerOrAdmin) {
    if (!isPropertyPubliclyVisible(property)) {
      throw new AppError('Property not found or is not currently available', 404);
    }
  }

  const resolved = resolvePropertyUrls(property, req);
  resolved.activeLease = authoritativeActiveLease
    ? (authoritativeActiveLease.toObject ? authoritativeActiveLease.toObject() : authoritativeActiveLease)
    : null;

  // Authoritative Property -> Manager resolution:
  // If property.manager is null or unpopulated, resolve from the property's owner/creator
  if (!resolved.manager && resolved.owner) {
    resolved.manager = resolved.owner;
  }

  // If not manager/admin, sanitize negotiation internal thresholds and attach privateDeal & eligibility
  if (!isManagerOrAdmin) {
    if (resolved.negotiation) {
      resolved.negotiation = {
        enabled: Boolean(resolved.negotiation.enabled),
        availability: resolved.negotiation.availability || 'all',
        offerValidityHours: resolved.negotiation.offerValidityHours || 48,
        maxRounds: resolved.negotiation.maxRounds || 5,
      };
    } else {
      resolved.negotiation = { enabled: false, availability: 'all', offerValidityHours: 48, maxRounds: 5 };
    }

    // Check if requester has an active, accepted, unexpired private deal
    if (requesterId) {
      const activeDeal = await Offer.findOne({
        property: property._id,
        fromUser: requesterId,
        status: 'accepted',
        expiresAt: { $gt: new Date() },
      })
        .populate('booking', '_id status rejectionReason updatedAt')
        .sort({ createdAt: -1 })
        .select('_id dealNumber agreedRent status expiresAt leasePeriod moveInDate startDate endDate agreedStartDate agreedEndDate maintenanceIncluded maintenanceAmount booking');

      const isBookingRejected = Boolean(activeDeal?.booking && activeDeal.booking.status === 'rejected');

      if (activeDeal && !isBookingRejected) {
        const isMaint = Boolean(activeDeal.maintenanceIncluded);
        const maintAmt = isMaint ? (activeDeal.maintenanceAmount || 0) : 0;
        resolved.privateDeal = {
          id: activeDeal._id,
          _id: activeDeal._id,
          dealNumber: activeDeal.dealNumber,
          agreedRent: activeDeal.agreedRent,
          status: 'ACCEPTED',
          expiresAt: activeDeal.expiresAt,
          leasePeriod: activeDeal.leasePeriod,
          moveInDate: activeDeal.moveInDate,
          startDate: activeDeal.agreedStartDate || activeDeal.startDate,
          endDate: activeDeal.agreedEndDate || activeDeal.endDate,
          agreedStartDate: activeDeal.agreedStartDate || activeDeal.startDate,
          agreedEndDate: activeDeal.agreedEndDate || activeDeal.endDate,
          maintenanceIncluded: isMaint,
          maintenanceAmount: maintAmt,
          totalMonthlyAmount: (activeDeal.agreedRent || 0) + maintAmt,
          booking: activeDeal.booking ? {
            _id: activeDeal.booking._id,
            status: activeDeal.booking.status,
          } : null,
        };
      } else {
        if (activeDeal && isBookingRejected) {
          // Auto-heal offer to expired in DB
          activeDeal.status = 'expired';
          activeDeal.expiredAt = activeDeal.booking?.updatedAt || new Date();
          activeDeal.expirationReason = 'booking_rejected_by_manager';
          await Offer.updateOne(
            { _id: activeDeal._id },
            {
              $set: {
                status: 'expired',
                expiredAt: activeDeal.expiredAt,
                expirationReason: activeDeal.expirationReason,
              },
            }
          );
        }
        resolved.privateDeal = null;
      }

      // Check tenant negotiation eligibility
      if (!resolved.negotiation.enabled) {
        resolved.negotiationEligibility = { eligible: false, isEligible: false, reason: 'disabled' };
      } else if (resolved.negotiation.availability === 'visit_requested') {
        const approvedVisit = await PropertyVisit.findOne({
          property: property._id,
          tenant: requesterId,
          status: { $in: ['approved', 'completed'] },
        });
        if (approvedVisit) {
          resolved.negotiationEligibility = { eligible: true, isEligible: true, reason: 'approved_visit' };
        } else {
          resolved.negotiationEligibility = { eligible: false, isEligible: false, reason: 'visit_required' };
        }
      } else {
        resolved.negotiationEligibility = { eligible: true, isEligible: true, reason: 'all_tenants' };
      }
    } else {
      resolved.negotiationEligibility = { eligible: false, isEligible: false, reason: 'unauthenticated' };
    }
  }

  res.status(200).json({
    success: true,
    data: sanitizePropertyDTO(resolved, req),
  });
});

export const createProperty = asyncHandler(async (req, res) => {
  const userId = getAuthenticatedUserId(req);
  if (!userId) {
    throw new AppError('Authentication required', 401);
  }
  const userRole = req.user.role || 'manager';

  // ══ MANAGER SUBSCRIPTION PROPERTY CAPACITY GUARD ══
  if (userId && userRole !== 'admin') {
    const { checkSubscriptionLimit } = await import('../services/subscriptionService.js');
    await checkSubscriptionLimit(userId, 'manager', 'create_property');
  }

  const {
    name, address, city, state, zipCode, country, type, bedrooms, bathrooms, squareFeet, rentAmount, depositAmount, amenities, manager, description, bookingType, publishStatus, location, seo, openGraph, virtualTourUrl,
    bhk, floor, totalFloors, furnishing, balcony, parking, garden, builtUpArea,
    commercialArea, frontage, washroom, electricity, suitableFor,
    totalBeds, roomType, occupancyCapacity, genderPreference, foodAvailability, acAvailable, roomSharing, bathroomType, facilities, commonFacilities, typeDetails,
    negotiation
  } = req.body;

  let reconciledLocation = undefined;
  let geo = undefined;
  if (location && location.lat !== undefined && location.lat !== null && location.lng !== undefined && location.lng !== null) {
    const latNum = Number(location.lat);
    const lngNum = Number(location.lng);
    if (!isNaN(latNum) && !isNaN(lngNum) && latNum >= -90 && latNum <= 90 && lngNum >= -180 && lngNum <= 180) {
      reconciledLocation = { lat: latNum, lng: lngNum };
      geo = {
        type: 'Point',
        coordinates: [lngNum, latNum]
      };
    }
  }

  if (publishStatus === 'published' && !reconciledLocation) {
    throw new AppError('Valid geographic coordinates (latitude and longitude) are required to publish a property.', 400);
  }

  const reconciledNegotiation = validateAndReconcileNegotiation(negotiation, rentAmount);

  const property = await Property.create({
    name, address, city, state, zipCode, country, type, bedrooms, bathrooms, squareFeet, rentAmount, depositAmount, amenities, owner: userId, manager: manager || userId, description, status: 'available', publishStatus, bookingType, location: reconciledLocation || location, geo, seo, openGraph, virtualTourUrl,
    bhk, floor, totalFloors, furnishing, balcony, parking, garden, builtUpArea,
    commercialArea, frontage, washroom, electricity, suitableFor,
    totalBeds, roomType, occupancyCapacity, genderPreference, foodAvailability, acAvailable, roomSharing, bathroomType, facilities, commonFacilities, typeDetails,
    negotiation: reconciledNegotiation
  });

  logger.info(`New property created: ${property.name}`);

  const populatedProperty = await Property.findById(property._id)
    .populate('owner', 'firstName lastName email phone avatar role')
    .populate('manager', 'firstName lastName email phone avatar role');

  const resolved = resolvePropertyUrls(populatedProperty, req);
  if (!resolved.manager && resolved.owner) {
    resolved.manager = resolved.owner;
  }

  res.status(201).json({
    success: true,
    message: 'Property created successfully',
    data: resolved,
  });
});

export const updateProperty = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = getAuthenticatedUserId(req);
  const { manager, location, negotiation, ...rest } = req.body;

  const existing = await Property.findById(id);
  if (!existing) {
    throw new AppError('Property not found', 404);
  }

  if (req.user?.role !== 'admin' && existing.owner?.toString() !== userId?.toString() && existing.manager?.toString() !== userId?.toString()) {
    throw new AppError('Forbidden: You do not have permission to update this property', 403);
  }

  // Use the spread payload but sanitize manager ID & sync geo coordinates
  const updateData = { ...rest };
  if (manager) updateData.manager = manager;
  if (location && location.lat !== undefined && location.lat !== null && location.lng !== undefined && location.lng !== null) {
    const latNum = Number(location.lat);
    const lngNum = Number(location.lng);
    if (!isNaN(latNum) && !isNaN(lngNum) && latNum >= -90 && latNum <= 90 && lngNum >= -180 && lngNum <= 180) {
      updateData.location = { lat: latNum, lng: lngNum };
      updateData.geo = {
        type: 'Point',
        coordinates: [lngNum, latNum]
      };
    } else {
      throw new AppError('Invalid coordinates provided. Latitude must be between -90 and 90, Longitude between -180 and 180.', 400);
    }
  } else if (rest.publishStatus === 'published') {
    const effLat = updateData.location?.lat ?? existing.location?.lat;
    const effLng = updateData.location?.lng ?? existing.location?.lng;
    if (effLat === undefined || effLng === undefined || isNaN(Number(effLat)) || isNaN(Number(effLng))) {
      throw new AppError('Valid geographic coordinates are required before publishing this property.', 400);
    }
  }

  if (negotiation !== undefined) {
    const effectiveRent = rest.rentAmount || existing.rentAmount;
    updateData.negotiation = validateAndReconcileNegotiation(negotiation, effectiveRent);
  }

  const property = await Property.findByIdAndUpdate(id, updateData, {
    new: true,
    runValidators: true,
  })
    .populate('owner', 'firstName lastName')
    .populate('manager', 'firstName lastName');

  logger.info(`Property updated: ${property.name}`);

  res.status(200).json({
    success: true,
    message: 'Property updated successfully',
    data: resolvePropertyUrls(property, req),
  });
});

export const deleteProperty = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = getAuthenticatedUserId(req);

  const property = await Property.findById(id);

  if (!property) {
    throw new AppError('Property not found', 404);
  }

  if (req.user?.role !== 'admin' && property.owner?.toString() !== userId && property.manager?.toString() !== userId) {
    throw new AppError('Forbidden: You do not have permission to delete this property', 403);
  }

  await property.deleteOne();

  logger.info(`Property deleted: ${property.name}`);

  res.status(200).json({
    success: true,
    message: 'Property deleted successfully',
  });
});

export const changePropertyStatus = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  const userId = getAuthenticatedUserId(req);

  if (!['available', 'occupied', 'maintenance', 'rented'].includes(status)) {
    throw new AppError('Invalid status', 400);
  }

  const property = await Property.findById(id);
  if (!property) {
    throw new AppError('Property not found', 404);
  }

  if (req.user?.role !== 'admin' && property.owner?.toString() !== userId && property.manager?.toString() !== userId) {
    throw new AppError('Forbidden: You do not have permission to modify this property status', 403);
  }

  property.status = status;
  await property.save();

  logger.info(`Property status changed: ${property.name} - ${status}`);

  res.status(200).json({
    success: true,
    message: 'Property status updated successfully',
    data: property,
  });
});

export const getPropertyStats = asyncHandler(async (req, res) => {
  const userId = getAuthenticatedUserId(req);
  let filter = {};
  if (req.user?.role !== 'admin') {
    filter.$or = [{ owner: userId }, { manager: userId }];
  }

  const totalProperties = await Property.countDocuments(filter);
  const availableProperties = await Property.countDocuments({
    ...filter,
    status: 'available',
  });
  const occupiedProperties = await Property.countDocuments({
    ...filter,
    status: 'occupied',
  });
  const maintenanceProperties = await Property.countDocuments({
    ...filter,
    status: 'maintenance',
  });

  const avgRent = await Property.aggregate([
    { $match: filter },
    { $group: { _id: null, avgRent: { $avg: '$rentAmount' } } },
  ]);

  res.status(200).json({
    success: true,
    data: {
      totalProperties,
      availableProperties,
      occupiedProperties,
      maintenanceProperties,
      avgRent: avgRent[0]?.avgRent || 0,
    },
  });
});

const MAX_IMAGE_PIXELS = 40 * 1000 * 1000; // 40 Megapixels (~8000x5000), bounds uncompressed RGBA decoding memory to ~160MB

const VIDEO_EXT_MAP = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-msvideo': 'avi',
  'video/avi': 'avi'
};

const computeFileSha256 = (filePath) => {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', (err) => reject(err));
  });
};

export const uploadPropertyMedia = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = getAuthenticatedUserId(req);

  if (!userId) {
    throw new AppError('Authentication required', 401);
  }

  const property = await Property.findById(id);

  if (!property) {
    throw new AppError('Property not found', 404);
  }

  const isOwner = property.owner && property.owner.toString() === userId.toString();
  const isManager = property.manager && property.manager.toString() === userId.toString();
  const isSuper = req.user?.role === 'super_admin' || req.user?.isSuperAdmin === true;
  const isAdmin = isSuper || req.user?.role === 'admin';

  if (!isAdmin && !isOwner && !isManager) {
    throw new AppError('Unauthorized: You do not have permission to upload media for this property', 403);
  }

  if (!req.files || req.files.length === 0) {
    throw new AppError('No files uploaded', 400);
  }

  const reqTempFiles = [];
  const newlyCreatedFiles = [];
  const mediaUrls = [];

  try {
    // Process files sequentially to maintain bounded, deterministic memory usage
    for (let i = 0; i < req.files.length; i++) {
      const file = req.files[i];
      if (file.path) {
        reqTempFiles.push(file.path);
      }

      let mimeType = file.mimetype || 'application/octet-stream';
      const isVideo = mimeType.startsWith('video/');
      let ext;
      let sha256;
      let uploadResult;

      if (!isVideo) {
        mimeType = 'image/webp';
        ext = 'webp';

        if (file.path) {
          // Sharp disk-to-disk conversion: transform without buffering full bitmap in memory
          const convertedDir = req.uploadTempDir || path.dirname(file.path);
          const transformedPath = path.join(convertedDir, `transformed-${Date.now()}-${i}-${crypto.randomBytes(8).toString('hex')}.webp`);
          reqTempFiles.push(transformedPath);

          try {
            await sharp(file.path, { limitInputPixels: MAX_IMAGE_PIXELS })
              .resize({ width: 1920, withoutEnlargement: true })
              .webp({ quality: 80 })
              .toFile(transformedPath);
          } catch (sharpErr) {
            if (sharpErr.message && (sharpErr.message.includes('pixel limit') || sharpErr.message.includes('Input image exceeds pixel limit'))) {
              throw new AppError('Image dimensions exceed maximum supported resolution (40 Megapixels)', 400);
            }
            throw new AppError(`Image processing failed: ${sharpErr.message}`, 400);
          }

          sha256 = await computeFileSha256(transformedPath);
          const filename = `property-${id}-${sha256.substring(0, 16)}.${ext}`;

          uploadResult = await uploadFileBuffer({
            filePath: transformedPath,
            filename,
            mimeType,
            category: 'properties',
            uploaderId: userId,
            relatedEntityId: property._id,
            relatedModelName: 'Property'
          });

          if (uploadResult && !uploadResult._isDeduplicated) {
            newlyCreatedFiles.push({
              key: uploadResult.key,
              fileId: uploadResult._id,
              storageProvider: uploadResult.storageProvider,
              storageBucket: uploadResult.storageBucket,
              url: uploadResult.url,
            });
          }
        } else if (file.buffer) {
          // Fallback compatibility for unit-test fixtures providing in-memory buffers
          let processedBuffer;
          try {
            processedBuffer = await sharp(file.buffer, { limitInputPixels: MAX_IMAGE_PIXELS })
              .resize({ width: 1920, withoutEnlargement: true })
              .webp({ quality: 80 })
              .toBuffer();
          } catch (sharpErr) {
            if (sharpErr.message && (sharpErr.message.includes('pixel limit') || sharpErr.message.includes('Input image exceeds pixel limit'))) {
              throw new AppError('Image dimensions exceed maximum supported resolution (40 Megapixels)', 400);
            }
            throw new AppError(`Image processing failed: ${sharpErr.message}`, 400);
          }

          sha256 = crypto.createHash('sha256').update(processedBuffer).digest('hex');
          const filename = `property-${id}-${sha256.substring(0, 16)}.${ext}`;

          uploadResult = await uploadFileBuffer({
            buffer: processedBuffer,
            filename,
            mimeType,
            category: 'properties',
            uploaderId: userId,
            relatedEntityId: property._id,
            relatedModelName: 'Property'
          });

          if (uploadResult && !uploadResult._isDeduplicated) {
            newlyCreatedFiles.push({
              key: uploadResult.key,
              fileId: uploadResult._id,
              storageProvider: uploadResult.storageProvider,
              storageBucket: uploadResult.storageBucket,
              url: uploadResult.url,
            });
          }
        } else {
          throw new AppError('Invalid file: neither file path nor buffer is present', 400);
        }
      } else {
        // Video file: stream hash and stream upload; never load full video into a Buffer
        const rawExt = file.originalname && file.originalname.includes('.')
          ? file.originalname.split('.').pop().toLowerCase()
          : '';
        ext = VIDEO_EXT_MAP[mimeType] || (/^[a-z0-9]+$/i.test(rawExt) ? rawExt : 'mp4');

        if (file.path) {
          sha256 = await computeFileSha256(file.path);
          const filename = `property-${id}-${sha256.substring(0, 16)}.${ext}`;

          uploadResult = await uploadFileBuffer({
            filePath: file.path,
            filename,
            mimeType,
            category: 'properties',
            uploaderId: userId,
            relatedEntityId: property._id,
            relatedModelName: 'Property'
          });

          if (uploadResult && !uploadResult._isDeduplicated) {
            newlyCreatedFiles.push({
              key: uploadResult.key,
              fileId: uploadResult._id,
              storageProvider: uploadResult.storageProvider,
              storageBucket: uploadResult.storageBucket,
              url: uploadResult.url,
            });
          }
        } else if (file.buffer) {
          sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
          const filename = `property-${id}-${sha256.substring(0, 16)}.${ext}`;

          uploadResult = await uploadFileBuffer({
            buffer: file.buffer,
            filename,
            mimeType,
            category: 'properties',
            uploaderId: userId,
            relatedEntityId: property._id,
            relatedModelName: 'Property'
          });

          if (uploadResult && !uploadResult._isDeduplicated) {
            newlyCreatedFiles.push({
              key: uploadResult.key,
              fileId: uploadResult._id,
              storageProvider: uploadResult.storageProvider,
              storageBucket: uploadResult.storageBucket,
              url: uploadResult.url,
            });
          }
        } else {
          throw new AppError('Invalid file: neither file path nor buffer is present', 400);
        }
      }

      mediaUrls.push({
        fileId: uploadResult._id,
        url: uploadResult.url,
        mediaType: isVideo ? 'video' : 'image',
        key: uploadResult.key
      });
    }

    // Robust deduplication against existing media on the property
    const existingMedia = property.media || [];
    const seenIdentifiers = new Set();
    existingMedia.forEach((m) => {
      if (m.key) seenIdentifiers.add(m.key);
      if (m.fileId) seenIdentifiers.add(m.fileId.toString());
      if (m.url) seenIdentifiers.add(m.url);
    });

    const uniqueNewMedia = [];
    for (const item of mediaUrls) {
      const hasKey = item.key && seenIdentifiers.has(item.key);
      const hasFileId = item.fileId && seenIdentifiers.has(item.fileId.toString());
      const hasUrl = item.url && seenIdentifiers.has(item.url);

      if (!hasKey && !hasFileId && !hasUrl) {
        uniqueNewMedia.push(item);
        if (item.key) seenIdentifiers.add(item.key);
        if (item.fileId) seenIdentifiers.add(item.fileId.toString());
        if (item.url) seenIdentifiers.add(item.url);
      }
    }

    property.media = [...existingMedia, ...uniqueNewMedia];

    // Synchronize legacy images and videos arrays (deduplicated)
    const imageUrls = property.media.filter(m => m.mediaType === 'image').map(m => m.url);
    const videoUrls = property.media.filter(m => m.mediaType === 'video').map(m => m.url);
    property.images = Array.from(new Set(imageUrls.filter(Boolean)));
    property.videos = Array.from(new Set(videoUrls.filter(Boolean)));

    await property.save();

    logger.info(`Property media uploaded for: ${property.name}`);

    res.status(200).json({
      success: true,
      message: 'Media uploaded successfully',
      data: resolvePropertyUrls(property, req).media,
    });
  } catch (err) {
    // Failure rollback: remove only storage objects created exclusively by this request
    for (const item of newlyCreatedFiles) {
      try {
        if (item.key) {
          await deleteFileFromStorage(item.key, path.basename(item.key), {
            storageProvider: item.storageProvider,
            storageBucket: item.storageBucket,
            url: item.url,
            forceMetadataCleanup: true, // Strictly pre-commit upload rollback
          });
        }
      } catch (rollbackErr) {
        logger.error(
          `[uploadPropertyMedia Rollback] Failed to clean up file ${item.key} (provider=${item.storageProvider || 'unknown'}, bucket=${item.storageBucket || 'none'}): ${rollbackErr.message}`
        );
      }
    }
    throw err;
  } finally {
    // Guaranteed cleanup: remove any temporary files and the per-request staging directory
    for (const tempPath of reqTempFiles) {
      try {
        if (fs.existsSync(tempPath)) {
          await fs.promises.unlink(tempPath);
        }
      } catch (_) {}
    }
    await cleanupRequestTempDir(req);
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// GET /api/properties/:id/nearby-properties
// Authoritative Geographic Proximity Discovery
// ══════════════════════════════════════════════════════════════════════════════
export const getNearbyProperties = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const limit = Math.min(20, Math.max(1, Math.floor(Number(req.query.limit)) || 6));
  const maxRadiusKm = Number(req.query.radius) || 50;

  // Bounded candidate pool limit (strictly sanitized positive integer, default 100, max 200)
  const candidatePoolLimit = normalizeCandidateLimit(req.query.candidateLimit, limit);

  const target = await Property.findById(id).lean();
  if (!target) {
    throw new AppError('Property not found', 404);
  }

  const targetCoords = extractPropertyCoords(target);

  // Apply authoritative public property visibility filter excluding target property
  const publicFilter = await getPublicPropertyFilter({ _id: { $ne: target._id } });

  const candidates = [];
  const seenIds = new Set([String(target._id)]);

  const hasValidCoords = Boolean(
    targetCoords &&
    typeof targetCoords.lat === 'number' &&
    typeof targetCoords.lng === 'number' &&
    Number.isFinite(targetCoords.lat) &&
    Number.isFinite(targetCoords.lng) &&
    Math.abs(targetCoords.lat) <= 90 &&
    Math.abs(targetCoords.lng) <= 180
  );

  let geoNearSucceeded = false;

  // Strategy 1: Prefer MongoDB $geoNear when valid coordinates and 2dsphere index are available
  if (hasValidCoords && typeof Property.aggregate === 'function') {
    try {
      const maxRadiusMeters = maxRadiusKm * 1000;
      const geoNearResults = await Property.aggregate([
        {
          $geoNear: {
            near: {
              type: 'Point',
              coordinates: [Number(targetCoords.lng), Number(targetCoords.lat)],
            },
            distanceField: 'calculatedDistanceMeters',
            maxDistance: maxRadiusMeters,
            query: publicFilter,
            spherical: true,
          },
        },
        { $limit: candidatePoolLimit },
        {
          $project: {
            _id: 1,
            name: 1,
            type: 1,
            city: 1,
            state: 1,
            address: 1,
            location: 1,
            geo: 1,
            rentAmount: 1,
            bedrooms: 1,
            bathrooms: 1,
            squareFeet: 1,
            builtUpArea: 1,
            furnishing: 1,
            amenities: 1,
            createdAt: 1,
            calculatedDistanceMeters: 1,
          },
        },
      ]);

      if (Array.isArray(geoNearResults) && geoNearResults.length > 0) {
        geoNearSucceeded = true;
        for (const p of geoNearResults) {
          if (!seenIds.has(String(p._id))) {
            seenIds.add(String(p._id));
            candidates.push(p);
          }
        }
      }
    } catch (geoErr) {
      // If $geoNear fails (e.g. mock test environment without 2dsphere index), fall through to fallback
    }
  }

  // Fallback behavior: If coordinates are missing or invalid, or if 2dsphere aggregation fails at runtime, or if the aggregation returns 0 candidates
  if (!geoNearSucceeded) {
    // Strategy 2: Indexed coordinate bounding-box fallback if valid coordinates exist
    if (candidates.length === 0 && hasValidCoords) {
      const latDelta = maxRadiusKm / 111.0;
      const cosLat = Math.cos((targetCoords.lat * Math.PI) / 180.0);
      const lngDelta = maxRadiusKm / (111.0 * (Math.abs(cosLat) > 0.01 ? Math.abs(cosLat) : 1));

      const boxFilter = {
        ...publicFilter,
        _id: { $nin: Array.from(seenIds) },
        'location.lat': { $gte: targetCoords.lat - latDelta, $lte: targetCoords.lat + latDelta },
        'location.lng': { $gte: targetCoords.lng - lngDelta, $lte: targetCoords.lng + lngDelta },
      };

      const boxCandidates = await Property.find(boxFilter)
        .select(RECOMMENDATION_CANDIDATE_PROJECTION)
        .limit(candidatePoolLimit)
        .lean();

      for (const p of boxCandidates) {
        if (!seenIds.has(String(p._id))) {
          seenIds.add(String(p._id));
          candidates.push(p);
        }
      }
    }

    // Strategy 3: City-level indexed fallback if still 0 candidates
    const targetCity = target.city?.trim();
    if (candidates.length === 0 && targetCity) {
      const cityFilter = {
        ...publicFilter,
        _id: { $nin: Array.from(seenIds) },
        city: { $regex: `^${escapeRegex(targetCity)}$`, $options: 'i' },
      };

      const cityCandidates = await Property.find(cityFilter)
        .select(RECOMMENDATION_CANDIDATE_PROJECTION)
        .limit(candidatePoolLimit)
        .lean();

      for (const p of cityCandidates) {
        if (!seenIds.has(String(p._id))) {
          seenIds.add(String(p._id));
          candidates.push(p);
        }
      }
    }

    // Strategy 4: State-level fallback if still 0 candidates
    const targetState = target.state?.trim();
    if (candidates.length === 0 && targetState) {
      const stateFilter = {
        ...publicFilter,
        _id: { $nin: Array.from(seenIds) },
        state: { $regex: `^${escapeRegex(targetState)}$`, $options: 'i' },
      };

      const stateCandidates = await Property.find(stateFilter)
        .select(RECOMMENDATION_CANDIDATE_PROJECTION)
        .limit(candidatePoolLimit)
        .lean();

      for (const p of stateCandidates) {
        if (!seenIds.has(String(p._id))) {
          seenIds.add(String(p._id));
          candidates.push(p);
        }
      }
    }

    // Strategy 5: Broad public-property fallback if still 0 candidates
    if (candidates.length === 0) {
      const broadFilter = {
        ...publicFilter,
        _id: { $nin: Array.from(seenIds) },
      };

      const broadCandidates = await Property.find(broadFilter)
        .select(RECOMMENDATION_CANDIDATE_PROJECTION)
        .sort({ createdAt: -1, _id: -1 })
        .limit(candidatePoolLimit)
        .lean();

      for (const p of broadCandidates) {
        if (!seenIds.has(String(p._id))) {
          seenIds.add(String(p._id));
          candidates.push(p);
        }
      }
    }
  }

  // Compute proximity for each candidate without population or URL signing
  const withProximity = candidates.map(cand => {
    const prox = getProximityDetails(target, cand);
    return {
      cand,
      distanceKm: prox.distanceKm,
      distanceText: prox.distanceText,
      proximityBadge: prox.proximityBadge,
      scope: prox.scope,
      hasPreciseDistance: prox.hasPreciseDistance,
      coords: prox.coords
    };
  });

  // Deterministic sorting strategy:
  // 1. Properties with precise distance (ascending distance)
  // 2. Properties in the same city (fallback)
  // 3. Properties in the same state
  // 4. Deterministic tie-breakers: recency, then _id
  const targetCityLower = (target.city || '').trim().toLowerCase();
  const targetStateLower = (target.state || '').trim().toLowerCase();

  withProximity.sort((a, b) => {
    if (a.distanceKm !== null && b.distanceKm !== null) {
      const diff = a.distanceKm - b.distanceKm;
      if (Math.abs(diff) > 0.001) return diff;
    } else if (a.distanceKm !== null) {
      return -1;
    } else if (b.distanceKm !== null) {
      return 1;
    }

    // Check same city
    const aCityLower = (a.cand.city || '').trim().toLowerCase();
    const bCityLower = (b.cand.city || '').trim().toLowerCase();
    const aSameCity = Boolean(targetCityLower && aCityLower && targetCityLower === aCityLower);
    const bSameCity = Boolean(targetCityLower && bCityLower && targetCityLower === bCityLower);
    if (aSameCity && !bSameCity) return -1;
    if (!aSameCity && bSameCity) return 1;

    // Check same state
    const aStateLower = (a.cand.state || '').trim().toLowerCase();
    const bStateLower = (b.cand.state || '').trim().toLowerCase();
    const aSameState = Boolean(targetStateLower && aStateLower && targetStateLower === aStateLower);
    const bSameState = Boolean(targetStateLower && bStateLower && targetStateLower === bStateLower);
    if (aSameState && !bSameState) return -1;
    if (!aSameState && bSameState) return 1;

    // Deterministic tie-breaker 1: recency
    const aTime = a.cand.createdAt ? new Date(a.cand.createdAt).getTime() : 0;
    const bTime = b.cand.createdAt ? new Date(b.cand.createdAt).getTime() : 0;
    if (bTime !== aTime) return bTime - aTime;

    // Deterministic tie-breaker 2: _id string comparison
    return String(b.cand._id).localeCompare(String(a.cand._id));
  });

  // Filter out candidates that are absurdly far away (> maxRadiusKm) if precise distance is known
  const topSelected = withProximity.filter(item => {
    if (item.distanceKm !== null) {
      return item.distanceKm <= maxRadiusKm;
    }
    return true;
  }).slice(0, limit);

  // Phase 2: Deferred population and URL signing for final selected recommendations ONLY
  let finalResults = [];
  if (topSelected.length > 0) {
    const selectedIds = topSelected.map(item => item.cand._id);
    const populatedDocs = await Property.find({ _id: { $in: selectedIds } })
      .populate('owner', 'firstName lastName email phone avatar role isTest isInternal')
      .populate('manager', 'firstName lastName email phone avatar role isTest isInternal')
      .populate({
        path: 'leases',
        select: 'status endDate',
        match: { status: 'active' }
      })
      .populate('activeLease');

    const docMap = new Map(populatedDocs.map(doc => [String(doc._id), doc]));

    finalResults = topSelected.map(item => {
      const fullDoc = docMap.get(String(item.cand._id));
      if (!fullDoc) return null;
      const resolved = resolvePropertyUrls(fullDoc, req);
      if (!resolved.manager && resolved.owner) {
        resolved.manager = resolved.owner;
      }
      return {
        ...sanitizePropertyDTO(resolved, req),
        distanceKm: item.distanceKm,
        distanceText: item.distanceText,
        proximityBadge: item.proximityBadge,
        scope: item.scope,
        hasPreciseDistance: item.hasPreciseDistance,
        location: fullDoc.location || (item.coords ? { lat: item.coords.lat, lng: item.coords.lng } : null)
      };
    }).filter(Boolean);
  }

  let scopeLabel = `Homes near ${target.name}`;
  if (finalResults.length > 0) {
    if (finalResults[0].distanceKm !== null && finalResults[0].distanceKm <= 5) {
      scopeLabel = 'Homes within 5 km';
    } else if (target.city) {
      scopeLabel = `Homes in ${target.city}`;
    }
  }

  res.status(200).json({
    success: true,
    target: {
      id: target._id,
      name: target.name,
      city: target.city,
      address: target.address,
      location: target.location || targetCoords,
      rentAmount: target.rentAmount,
      type: target.type
    },
    count: finalResults.length,
    scopeLabel,
    data: finalResults,
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// GET /api/properties/:id/similar
// Multi-Signal Algorithmic Recommendation Engine
// ══════════════════════════════════════════════════════════════════════════════
export const getSimilarProperties = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const limit = Math.min(20, Math.max(1, Math.floor(Number(req.query.limit)) || 6));

  // Bounded candidate pool limit (strictly sanitized positive integer, default 100, max 200)
  const candidatePoolLimit = normalizeCandidateLimit(req.query.candidateLimit, limit);

  const target = await Property.findById(id).lean();
  if (!target) {
    throw new AppError('Property not found', 404);
  }

  // Apply authoritative public property visibility filter excluding target property
  const publicFilter = await getPublicPropertyFilter({ _id: { $ne: target._id } });

  const candidates = [];
  const seenIds = new Set([String(target._id)]);
  const targetCity = target.city?.trim();
  const targetState = target.state?.trim();
  const targetType = target.type;
  const targetRent = Number(target.rentAmount) || 0;

  // Tier 1: Same city AND same property type (highest similarity signal)
  let remainingSlots = candidatePoolLimit - candidates.length;
  if (remainingSlots > 0 && targetCity && targetType) {
    const tier1Filter = {
      ...publicFilter,
      _id: { $nin: Array.from(seenIds) },
      city: { $regex: `^${escapeRegex(targetCity)}$`, $options: 'i' },
      type: targetType,
    };
    const tier1 = await Property.find(tier1Filter)
      .select(RECOMMENDATION_CANDIDATE_PROJECTION)
      .limit(remainingSlots)
      .lean();

    for (const p of tier1) {
      if (!seenIds.has(String(p._id))) {
        seenIds.add(String(p._id));
        candidates.push(p);
      }
    }
  }

  // Tier 2: Same city (different type)
  remainingSlots = candidatePoolLimit - candidates.length;
  if (remainingSlots > 0 && targetCity) {
    const tier2Filter = {
      ...publicFilter,
      _id: { $nin: Array.from(seenIds) },
      city: { $regex: `^${escapeRegex(targetCity)}$`, $options: 'i' },
    };
    const tier2 = await Property.find(tier2Filter)
      .select(RECOMMENDATION_CANDIDATE_PROJECTION)
      .limit(remainingSlots)
      .lean();

    for (const p of tier2) {
      if (!seenIds.has(String(p._id))) {
        seenIds.add(String(p._id));
        candidates.push(p);
      }
    }
  }

  // Tier 3: Same property type with reasonable rent range (+-50%) across other regions
  remainingSlots = candidatePoolLimit - candidates.length;
  if (remainingSlots > 0 && targetType) {
    const tier3Filter = {
      ...publicFilter,
      _id: { $nin: Array.from(seenIds) },
      type: targetType,
    };
    if (targetRent > 0) {
      tier3Filter.rentAmount = {
        $gte: Math.max(0, Math.floor(targetRent * 0.5)),
        $lte: Math.ceil(targetRent * 1.5),
      };
    }
    const tier3 = await Property.find(tier3Filter)
      .select(RECOMMENDATION_CANDIDATE_PROJECTION)
      .limit(remainingSlots)
      .lean();

    for (const p of tier3) {
      if (!seenIds.has(String(p._id))) {
        seenIds.add(String(p._id));
        candidates.push(p);
      }
    }
  }

  // Tier 4: Same state
  remainingSlots = candidatePoolLimit - candidates.length;
  if (remainingSlots > 0 && targetState) {
    const tier4Filter = {
      ...publicFilter,
      _id: { $nin: Array.from(seenIds) },
      state: { $regex: `^${escapeRegex(targetState)}$`, $options: 'i' },
    };
    const tier4 = await Property.find(tier4Filter)
      .select(RECOMMENDATION_CANDIDATE_PROJECTION)
      .limit(remainingSlots)
      .lean();

    for (const p of tier4) {
      if (!seenIds.has(String(p._id))) {
        seenIds.add(String(p._id));
        candidates.push(p);
      }
    }
  }

  // Tier 5: Existing broad public-property fallback when insufficient candidates exist
  remainingSlots = candidatePoolLimit - candidates.length;
  if (remainingSlots > 0) {
    const tier5Filter = {
      ...publicFilter,
      _id: { $nin: Array.from(seenIds) },
    };
    const tier5 = await Property.find(tier5Filter)
      .select(RECOMMENDATION_CANDIDATE_PROJECTION)
      .sort({ createdAt: -1, _id: -1 })
      .limit(remainingSlots)
      .lean();

    for (const p of tier5) {
      if (!seenIds.has(String(p._id))) {
        seenIds.add(String(p._id));
        candidates.push(p);
      }
    }
  }

  // Compute similarity score for each candidate without population or URL signing
  const scoredCandidates = candidates.map(cand => {
    const { score, matchReasons } = calculateSimilarityScore(target, cand);
    return {
      cand,
      matchScore: score,
      matchPercentage: `${score}%`,
      matchReasons
    };
  });

  // Deterministic sorting strategy:
  // 1. Match score descending
  // 2. Tie-breaker 1: rent difference relative to target (closer rent wins)
  // 3. Tie-breaker 2: recency (newer property first)
  // 4. Tie-breaker 3: deterministic string comparison of _id
  const tRent = Number(target.rentAmount || 0);

  scoredCandidates.sort((a, b) => {
    if (b.matchScore !== a.matchScore) {
      return b.matchScore - a.matchScore;
    }
    // Tie-breaker 1: rent proximity
    if (tRent > 0) {
      const aRentDiff = Math.abs(Number(a.cand.rentAmount || 0) - tRent);
      const bRentDiff = Math.abs(Number(b.cand.rentAmount || 0) - tRent);
      if (aRentDiff !== bRentDiff) {
        return aRentDiff - bRentDiff;
      }
    }
    // Tie-breaker 2: recency
    const aTime = a.cand.createdAt ? new Date(a.cand.createdAt).getTime() : 0;
    const bTime = b.cand.createdAt ? new Date(b.cand.createdAt).getTime() : 0;
    if (bTime !== aTime) {
      return bTime - aTime;
    }
    // Tie-breaker 3: _id string comparison
    return String(b.cand._id).localeCompare(String(a.cand._id));
  });

  const topMatches = scoredCandidates.slice(0, limit);

  // Phase 2: Deferred population and URL signing for final selected recommendations ONLY
  let finalResults = [];
  if (topMatches.length > 0) {
    const selectedIds = topMatches.map(m => m.cand._id);
    const populatedDocs = await Property.find({ _id: { $in: selectedIds } })
      .populate('owner', 'firstName lastName email phone avatar role isTest isInternal')
      .populate('manager', 'firstName lastName email phone avatar role isTest isInternal')
      .populate({
        path: 'leases',
        select: 'status endDate',
        match: { status: 'active' }
      })
      .populate('activeLease');

    const docMap = new Map(populatedDocs.map(doc => [String(doc._id), doc]));

    finalResults = topMatches.map(m => {
      const fullDoc = docMap.get(String(m.cand._id));
      if (!fullDoc) return null;
      const resolved = resolvePropertyUrls(fullDoc, req);
      if (!resolved.manager && resolved.owner) {
        resolved.manager = resolved.owner;
      }
      return {
        ...sanitizePropertyDTO(resolved, req),
        matchScore: m.matchScore,
        matchPercentage: m.matchPercentage,
        matchReasons: m.matchReasons
      };
    }).filter(Boolean);
  }

  res.status(200).json({
    success: true,
    targetId: target._id,
    count: finalResults.length,
    data: finalResults,
  });
});

// GET /api/properties/public-verify/:token (Public unauthenticated verification)
export const verifyPropertyByToken = asyncHandler(async (req, res) => {
  const { token } = req.params;
  const { verifyPropertyPublic } = await import('../services/propertyQrService.js');
  const data = await verifyPropertyPublic(token);
  if (!data) {
    throw new AppError('Property verification record not found or invalid verification token', 404);
  }
  res.status(200).json({ success: true, data });
});

// GET /api/properties/:id/qr-pass (Authenticated property QR pass)
export const getPropertyQrPass = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { leaseId } = req.query;

  const userId = getAuthenticatedUserId(req);
  if (!userId) {
    throw new AppError('Authentication required', 401);
  }

  const property = await Property.findById(id);
  if (!property) {
    throw new AppError('Property not found', 404);
  }

  const reqUser = req.user;
  const isSuperAdmin = reqUser?.isSuperAdmin === true || reqUser?.role === 'super_admin';
  const isAdmin = isSuperAdmin || reqUser?.role === 'admin';
  const isManagerRole = reqUser?.role === 'manager';
  const isTenant = isTenantRole(reqUser);

  const now = new Date();
  let targetLease = null;

  if (isAdmin) {
    if (leaseId) {
      targetLease = await Lease.findOne({
        _id: leaseId,
        property: property._id,
        status: 'active',
        endDate: { $gt: now },
      });
    } else {
      targetLease = await Lease.findOne({
        property: property._id,
        status: 'active',
        endDate: { $gt: now },
      }).sort({ startDate: -1 });
    }
    if (!targetLease) {
      throw new AppError('No active lease found for this property', 404);
    }
  } else if (isManagerRole) {
    const isOwnerOrMgr = (await isManagerPropertyOwner(property._id, userId)) ||
      String(property.owner?._id || property.owner) === String(userId) ||
      String(property.manager?._id || property.manager) === String(userId);

    if (!isOwnerOrMgr) {
      throw new AppError('Forbidden: You are not authorized to generate a gate pass for this property', 403);
    }

    if (leaseId) {
      targetLease = await Lease.findOne({
        _id: leaseId,
        property: property._id,
        status: 'active',
        endDate: { $gt: now },
      });
    } else {
      targetLease = await Lease.findOne({
        property: property._id,
        status: 'active',
        endDate: { $gt: now },
      }).sort({ startDate: -1 });
    }
    if (!targetLease) {
      throw new AppError('No active lease found for this property', 404);
    }
  } else if (isTenant) {
    const { tenant } = await getAuthenticatedTenant(req);
    if (!tenant) {
      throw new AppError('Forbidden: Active tenant record required to request gate pass', 403);
    }

    if (leaseId) {
      targetLease = await Lease.findOne({
        _id: leaseId,
        property: property._id,
        tenant: tenant._id,
        status: 'active',
        endDate: { $gt: now },
      });
      if (!targetLease) {
        throw new AppError('Forbidden: You do not have an active lease for this property', 403);
      }
    } else {
      targetLease = await Lease.findOne({
        property: property._id,
        tenant: tenant._id,
        status: 'active',
        endDate: { $gt: now },
      }).sort({ startDate: -1 });
      if (!targetLease) {
        throw new AppError('Forbidden: You do not have an active lease for this property', 403);
      }
    }
  } else {
    throw new AppError('Forbidden: You are not authorized to generate gate passes', 403);
  }

  const { getOrCreatePropertyQr } = await import('../services/propertyQrService.js');
  const host = typeof req.get === 'function' ? req.get('host') : (req.headers?.host || 'localhost:5000');
  const origin = req.headers?.origin || `${req.protocol || 'http'}://${host}`;
  const qrData = await getOrCreatePropertyQr(targetLease._id, origin);
  res.status(200).json({ success: true, data: qrData });
});

// GET /api/properties/:id/navigation (Secure, approval-gated navigation endpoint)
export const getPropertyNavigation = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const property = await Property.findById(id);
  if (!property) {
    throw new AppError('Property not found', 404);
  }

  // If unauthenticated, access is strictly locked
  if (!req.user || !req.user.userId) {
    return res.status(403).json({
      success: false,
      authorized: false,
      status: 'locked',
      message: 'Directions locked. Please log in and request a visit or book this property to unlock navigation.'
    });
  }

  const userId = req.user.userId;
  const userRole = req.user.role;

  // Manager / Admin / Owner Access Override
  const isManagerOrOwner =
    userRole === 'admin' ||
    userRole === 'super_admin' ||
    req.user?.isSuperAdmin === true ||
    userRole === 'manager' ||
    (property.manager && String(property.manager) === String(userId)) ||
    (property.owner && String(property.owner) === String(userId));

  let isAuthorized = isManagerOrOwner;
  let reason = isManagerOrOwner ? 'manager_access' : null;
  let approvedDate = null;
  let timeSlot = null;

  if (!isAuthorized) {
    // 1. Check for Approved Visit Request (must not be expired)
    const approvedVisits = await PropertyVisit.find({
      property: property._id,
      tenant: userId,
      status: 'approved'
    }).sort({ updatedAt: -1 });

    const activeVisit = approvedVisits.find(v => !isSlotExpired({
      slotStartTime: v.slotStartTime,
      visitDate: v.visitDate,
      timeSlot: v.timeSlot,
      timezone: v.timezone
    }));

    if (activeVisit) {
      isAuthorized = true;
      reason = 'visit_approved';
      approvedDate = activeVisit.visitDate;
      timeSlot = activeVisit.timeSlot;
    }
  }

  if (!isAuthorized) {
    // 2. Check for Approved or Confirmed Booking
    const approvedBooking = await Booking.findOne({
      property: property._id,
      user: userId,
      $or: [
        { status: { $in: ['approved', 'confirmed', 'active'] } },
        { paymentStatus: 'paid' }
      ]
    }).sort({ updatedAt: -1 });

    if (approvedBooking) {
      isAuthorized = true;
      reason = 'booking_approved';
      approvedDate = approvedBooking.startDate;
    }
  }

  if (!isAuthorized) {
    // 3. Check for Active / Approved Lease
    const tenantDoc = await Tenant.findOne({ user: userId });
    const tenantIds = [userId, tenantDoc?._id].filter(Boolean);

    const approvedLease = await Lease.findOne({
      property: property._id,
      $or: [
        { tenant: { $in: tenantIds } },
        { user: { $in: tenantIds } }
      ],
      status: { $in: ['active', 'signed', 'pending_payment'] }
    }).sort({ updatedAt: -1 });

    if (approvedLease) {
      isAuthorized = true;
      reason = 'lease_active';
      approvedDate = approvedLease.startDate;
    }
  }

  if (!isAuthorized) {
    // Determine detailed lock status for tenant guidance
    const [pendingVisit, pendingBooking, rejectedVisit, rejectedBooking] = await Promise.all([
      PropertyVisit.findOne({ property: property._id, tenant: userId, status: 'pending' }).sort({ updatedAt: -1 }),
      Booking.findOne({ property: property._id, user: userId, status: 'pending' }).sort({ updatedAt: -1 }),
      PropertyVisit.findOne({ property: property._id, tenant: userId, status: 'rejected' }).sort({ updatedAt: -1 }),
      Booking.findOne({ property: property._id, user: userId, status: 'rejected' }).sort({ updatedAt: -1 })
    ]);

    let lockStatus = 'locked';
    let lockMessage = 'Directions locked. Request a visit or book this property to unlock navigation.';

    if (pendingVisit || pendingBooking) {
      lockStatus = 'pending_approval';
      lockMessage = 'Awaiting Manager Approval. Navigation will be unlocked once your request is approved.';
    } else if (rejectedVisit || rejectedBooking) {
      lockStatus = 'rejected';
      lockMessage = 'Your visit or booking request was not approved. Navigation remains restricted.';
    }

    return res.status(403).json({
      success: false,
      authorized: false,
      status: lockStatus,
      message: lockMessage
    });
  }

  // Tenant is legitimately authorized — extract real stored property location
  let lat = property.location?.lat;
  let lng = property.location?.lng;

  // Fallback to geo Point coordinates [lng, lat]
  if ((!lat || !lng || isNaN(lat) || isNaN(lng)) && Array.isArray(property.geo?.coordinates) && property.geo.coordinates.length >= 2) {
    lng = property.geo.coordinates[0];
    lat = property.geo.coordinates[1];
  }

  const hasValidCoords = lat !== undefined && lat !== null && lng !== undefined && lng !== null && !isNaN(Number(lat)) && !isNaN(Number(lng));
  const fullAddress = [property.address, property.city, property.state, property.zipCode].filter(Boolean).join(', ');

  let destinationUrl = null;
  if (hasValidCoords) {
    destinationUrl = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
  } else if (fullAddress) {
    destinationUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(fullAddress)}`;
  }

  let label = 'Navigation Unlocked';
  if (reason === 'visit_approved') {
    label = 'Visit Approved • Navigation Available';
  } else if (reason === 'booking_approved') {
    label = 'Booking Approved • Navigation Available';
  } else if (reason === 'lease_active') {
    label = 'Lease Active • Navigation Available';
  } else if (reason === 'manager_access') {
    label = 'Manager Access • Navigation Available';
  }

  res.status(200).json({
    success: true,
    authorized: true,
    status: 'unlocked',
    reason,
    label,
    data: {
      hasLocation: Boolean(destinationUrl),
      lat: hasValidCoords ? Number(lat) : null,
      lng: hasValidCoords ? Number(lng) : null,
      address: property.address,
      city: property.city,
      state: property.state,
      zipCode: property.zipCode,
      fullAddress,
      destinationUrl,
      approvedDate,
      timeSlot
    }
  });
});

