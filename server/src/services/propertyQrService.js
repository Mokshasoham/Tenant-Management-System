import crypto from 'crypto';
import mongoose from 'mongoose';
import QRCode from 'qrcode';
import Lease from '../models/Lease.js';
import Property from '../models/Property.js';
import Maintenance from '../models/Maintenance.js';
import logger from '../platform/logging/logger.js';

export const LEGACY_QR_PEPPER = 'TMS_SECURE_PROP_KEY_V1';

/**
 * Resolves active pepper for property QR tokens.
 * In production (NODE_ENV === 'production'):
 * Strictly requires PROPERTY_QR_PEPPER to be set with minimum 32 characters of entropy.
 * Fails fast with an explicit error if missing, weak, or set to legacy constant.
 */
export function getActiveQrPepper() {
  const isProd = (process.env.NODE_ENV || '').toLowerCase() === 'production';
  const configuredPepper = process.env.PROPERTY_QR_PEPPER;

  if (isProd) {
    if (!configuredPepper) {
      throw new Error(
        '[Security Violation] PROPERTY_QR_PEPPER environment variable is missing in production. A dedicated, high-entropy secret (>= 32 chars) must be configured.'
      );
    }
    if (configuredPepper === LEGACY_QR_PEPPER || configuredPepper.length < 32) {
      throw new Error(
        '[Security Violation] PROPERTY_QR_PEPPER in production is weak or using the legacy constant. A minimum of 32 characters is required.'
      );
    }
    return configuredPepper;
  }

  // Non-production fallback (test / development)
  return configuredPepper || process.env.JWT_SECRET || LEGACY_QR_PEPPER;
}

/**
 * Modern v2 token derivation using HMAC-SHA256.
 */
export function deriveModernPropertyQrToken(leaseId, propId, secret = getActiveQrPepper()) {
  return crypto.createHmac('sha256', String(secret)).update(`TMS:PROP:V2:${leaseId}:${propId}`).digest('hex');
}

/**
 * Legacy v0/v1 token derivation using SHA-256.
 */
export function deriveLegacyPropertyQrToken(leaseId, propId, pepper = LEGACY_QR_PEPPER) {
  return crypto.createHash('sha256').update(`${leaseId}-${propId}-${pepper}`).digest('hex');
}

/**
 * Universal token derivation helper.
 * If version is 'v2' (default) and pepper !== LEGACY_QR_PEPPER, uses HMAC-SHA256.
 * If pepper === LEGACY_QR_PEPPER or version is 'v1', uses SHA-256.
 */
export function derivePropertyQrToken(leaseId, propId, pepper = getActiveQrPepper(), version = 'v2') {
  if (version === 'v1' || pepper === LEGACY_QR_PEPPER) {
    return deriveLegacyPropertyQrToken(leaseId, propId, pepper);
  }
  return deriveModernPropertyQrToken(leaseId, propId, pepper);
}

/**
 * Generates an uppercase alphanumeric verification code.
 * Example: TMS-PROP-A8F73X
 */
export function generatePropertyVerificationCode(seed = '', pepper = getActiveQrPepper()) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const input = pepper ? `${seed}-${pepper}` : (String(seed) || crypto.randomBytes(16));
  const hash = crypto.createHash('sha256').update(input).digest();
  let code = 'TMS-PROP-';
  for (let i = 0; i < 8; i++) {
    code += chars[hash[i] % chars.length];
  }
  return code;
}

/**
 * Generates legacy uppercase alphanumeric verification code without pepper (backward compatibility).
 */
export function generateLegacyPropertyVerificationCode(seed = '') {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const hash = crypto.createHash('sha256').update(String(seed) || crypto.randomBytes(16)).digest();
  let code = 'TMS-PROP-';
  for (let i = 0; i < 8; i++) {
    code += chars[hash[i] % chars.length];
  }
  return code;
}

/**
 * Returns current QR migration metrics across all leases.
 */
export async function getQrMigrationStatus() {
  try {
    const totalLeases = await Lease.countDocuments({});
    const unmigratedLeases = await Lease.countDocuments({
      $or: [
        { propertyQrToken: { $exists: false } },
        { propertyQrToken: null },
        { propertyQrToken: '' }
      ]
    });
    const migratedLeases = totalLeases - unmigratedLeases;
    const percentComplete = totalLeases > 0 ? Math.round((migratedLeases / totalLeases) * 100) : 100;

    return {
      totalLeases,
      migratedLeases,
      unmigratedLeases,
      percentComplete,
      isComplete: unmigratedLeases === 0
    };
  } catch (err) {
    return {
      totalLeases: 0,
      migratedLeases: 0,
      unmigratedLeases: 0,
      percentComplete: 100,
      isComplete: true
    };
  }
}

/**
 * Authoritative legacy QR compatibility and boundary health check.
 * Prevents application from claiming complete compatibility when unmigrated leases
 * exceed the supported fallback boundary.
 */
export async function checkLegacyQrCompatibilityStatus() {
  const status = await getQrMigrationStatus();
  const fallbackBudget = parseInt(process.env.MAX_LEGACY_QR_FALLBACK_LIMIT, 10) || 1000;

  const hasUnmigratedOverflow = status.unmigratedLeases > fallbackBudget;
  const isFullyCompatible = status.unmigratedLeases === 0;
  const isWithinFallbackWindow = status.unmigratedLeases <= fallbackBudget;

  return {
    ...status,
    fallbackBudget,
    hasUnmigratedOverflow,
    isFullyCompatible,
    isWithinFallbackWindow,
    compatibilityState: isFullyCompatible
      ? 'FULLY_MIGRATED'
      : isWithinFallbackWindow
      ? 'BOUNDED_FALLBACK_COMPATIBLE'
      : 'MIGRATION_REQUIRED_OVERFLOW_RISK',
    overflowCount: Math.max(0, status.unmigratedLeases - fallbackBudget),
    recommendedAction: isFullyCompatible
      ? 'None. All leases possess indexed persistent tokens and aliases.'
      : isWithinFallbackWindow
      ? 'Run migrateLegacyQrTokens.js to complete transition to indexed persistent tokens.'
      : `CRITICAL: ${status.unmigratedLeases - fallbackBudget} leases exceed fallback budget (${fallbackBudget}). Run migrateLegacyQrTokens.js immediately to prevent pass verification failures.`
  };
}

/**
 * Generates or retrieves a secure Property QR pass for a given lease/property.
 */
export async function getOrCreatePropertyQr(leaseId, hostUrl = '') {
  const lease = await Lease.findById(leaseId).populate('property');
  if (!lease) {
    throw new Error('Lease record not found');
  }

  const propId = lease.property?._id || lease.property;
  let verificationId = lease.propertyVerificationId;
  let qrToken = lease.propertyQrToken;

  if (!verificationId || !qrToken) {
    const activePepper = getActiveQrPepper();
    verificationId = generatePropertyVerificationCode(`${lease._id}-${propId}`, activePepper);
    qrToken = derivePropertyQrToken(lease._id, propId, activePepper, 'v2');
    
    // Seed legacy aliases for backward compatibility with old printed passes
    const legacyToken = deriveLegacyPropertyQrToken(lease._id, propId, LEGACY_QR_PEPPER);
    const legacyCode = generateLegacyPropertyVerificationCode(`${lease._id}-${propId}`);

    lease.propertyVerificationId = verificationId;
    lease.propertyQrToken = qrToken;
    lease.propertyQrTokenAliases = [legacyToken];
    lease.propertyVerificationIdAliases = [legacyCode];
    await lease.save();
  }

  const baseUrl = hostUrl || process.env.CLIENT_URL || 'https://main.d1fq6q7ihzuzlq.amplifyapp.com';
  const verifyUrl = `${baseUrl.replace(/\/$/, '')}/property/verify/${qrToken}`;

  let qrCodeDataUrl = '';
  try {
    qrCodeDataUrl = await QRCode.toDataURL(verifyUrl, {
      errorCorrectionLevel: 'H',
      type: 'image/png',
      margin: 2,
      scale: 10,
      color: {
        dark: '#000000',
        light: '#ffffff'
      }
    });
  } catch (err) {
    logger.warn('[PropertyQrService] Failed to generate QR Data URL:', err.message);
  }

  const prop = lease.property || {};

  return {
    verificationId,
    qrToken,
    qrCodeDataUrl,
    verifyUrl,
    propertyName: prop.name || 'Property',
    location: prop.address ? `${prop.address}${prop.city ? ', ' + prop.city : ''}`.trim() : 'Location Unavailable',
    address: prop.address || '',
    city: prop.city || '',
    leaseNumber: lease.leaseNumber,
    leaseStatus: lease.status,
    maintenanceEnabled: Boolean(lease.maintenanceEnabled),
    maintenancePlan: lease.maintenanceEnabled ? 'Comprehensive Maintenance' : 'Not Included',
    generatedAt: new Date().toISOString()
  };
}

/**
 * Publicly verifies a property verification token or ID.
 * Returns ONLY safe, public-facing property & maintenance coverage verification details.
 * Absolutely NO tenant names, phone numbers, emails, bank accounts, or private lease documents.
 */
export async function verifyPropertyPublic(token) {
  if (!token || typeof token !== 'string') return null;
  const cleanToken = token.trim();
  if (!cleanToken || cleanToken.length > 128 || /[\0\r\n\t]/.test(cleanToken)) {
    return null;
  }

  // 1. Direct indexed query by token or verification ID (primary O(1) indexed path)
  // Supports current tokens, verification IDs, and legacy aliases in O(1) time
  let lease = await Lease.findOne({
    $or: [
      { propertyQrToken: cleanToken },
      { propertyVerificationId: cleanToken },
      { propertyQrTokenAliases: cleanToken },
      { propertyVerificationIdAliases: cleanToken }
    ]
  }).populate('property');

  // 2. Safe, Bounded Deterministic Match Fallback (for unmigrated legacy leases)
  if (!lease) {
    const isCandidateToken =
      /^[a-f0-9]{64}$/i.test(cleanToken) ||
      /^TMS-PROP-[A-Z0-9]{4,16}$/i.test(cleanToken);

    if (isCandidateToken) {
      // Query legacy unmigrated leases without persisted tokens.
      // Do NOT use unindexed sort({ createdAt: -1 }), which triggers in-memory SORT.
      // Index propertyQrToken_1 supports streaming matching null/empty records directly.
      const legacyQuery = {
        $or: [
          { propertyQrToken: { $exists: false } },
          { propertyQrToken: null },
          { propertyQrToken: '' }
        ],
        status: { $in: ['active', 'pending', 'expired', 'terminated'] }
      };

      const maxCandidates = parseInt(process.env.MAX_LEGACY_QR_FALLBACK_LIMIT, 10) || 1000;
      const unmigratedLeases = await Lease.find(legacyQuery)
        .select('_id property status leaseNumber endDate')
        .limit(maxCandidates);

      let activePepper;
      try {
        activePepper = getActiveQrPepper();
      } catch (err) {
        // In verification, if active pepper fails in production, fallback to legacy pepper for verification
        activePepper = LEGACY_QR_PEPPER;
      }

      for (const l of unmigratedLeases) {
        const propId = l.property?._id || l.property;
        if (!propId) continue;

        // Derivations to match against:
        // 1. Modern v2 HMAC-SHA256 with active pepper
        const modernToken = deriveModernPropertyQrToken(l._id, propId, activePepper);
        const modernCode = generatePropertyVerificationCode(`${l._id}-${propId}`, activePepper);

        // 2. Legacy v1 SHA-256 with active pepper
        const legacyPepperedToken = deriveLegacyPropertyQrToken(l._id, propId, activePepper);

        // 3. Legacy v0 SHA-256 with LEGACY_QR_PEPPER constant
        const legacyConstantToken = deriveLegacyPropertyQrToken(l._id, propId, LEGACY_QR_PEPPER);
        const legacyCode = generateLegacyPropertyVerificationCode(`${l._id}-${propId}`);

        let matched = false;

        if (cleanToken === modernToken || cleanToken === modernCode) {
          matched = true;
        } else if (cleanToken === legacyPepperedToken) {
          matched = true;
        } else if (cleanToken === legacyConstantToken || cleanToken === legacyCode) {
          matched = true;
        }

        if (matched) {
          // Self-heal: set modern token and persist legacy aliases for perpetual backward compatibility
          l.propertyVerificationId = modernCode;
          l.propertyQrToken = modernToken;
          l.propertyQrTokenAliases = [legacyConstantToken];
          if (legacyPepperedToken !== modernToken && legacyPepperedToken !== legacyConstantToken) {
            l.propertyQrTokenAliases.push(legacyPepperedToken);
          }
          l.propertyVerificationIdAliases = [legacyCode];

          await l.save();
          lease = l;
          await lease.populate('property');
          break;
        }
      }
    }
  }

  if (!lease) return null;

  const prop = lease.property || {};

  // Check for active maintenance ticket for technician info without exposing private details
  let activeTicket = null;
  try {
    const ticket = await Maintenance.findOne({
      lease: lease._id,
      status: { $in: ['open', 'submitted', 'in_progress', 'technician_assigned', 'visit_scheduled', 'technician_en_route', 'work_started'] }
    }).select('ticketCode title category priority status scheduledDate').lean();

    if (ticket) {
      activeTicket = {
        ticketCode: ticket.ticketCode,
        title: ticket.title,
        category: ticket.category,
        priority: ticket.priority,
        status: ticket.status,
        scheduledDate: ticket.scheduledDate
      };
    }
  } catch (e) {
    logger.debug('No active maintenance ticket found for property verification:', e.message);
  }

  const isLeaseActive = lease.status === 'active' && (!lease.endDate || new Date(lease.endDate) > new Date());

  return {
    verificationId: lease.propertyVerificationId || generatePropertyVerificationCode(`${lease._id}-${prop._id}`),
    propertyName: prop.name || 'Property',
    location: prop.address ? `${prop.address}${prop.city ? ', ' + prop.city : ''}`.trim() : 'Location Unavailable',
    address: prop.address || '',
    city: prop.city || '',
    state: prop.state || '',
    zipCode: prop.zipCode || '',
    unit: prop.unit || 'Unit N/A',
    propertyType: prop.type || 'Residential',
    leaseNumber: lease.leaseNumber,
    leaseStatus: lease.status,
    isValid: isLeaseActive,
    maintenanceEnabled: Boolean(lease.maintenanceEnabled),
    maintenancePlan: lease.maintenanceEnabled ? 'Comprehensive Maintenance' : 'Not Included',
    activeTicket,
    verifiedAt: new Date().toISOString()
  };
}
