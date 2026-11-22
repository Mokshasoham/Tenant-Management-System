import mongoose from 'mongoose';

/**
 * server/src/utils/paginationHelper.js
 *
 * Centralized pagination, sorting, query sanitization, and cursor utilities.
 * Protects MongoDB and Node.js memory against unbounded queries,
 * negative/invalid inputs, integer overflow, and regex injection.
 */

const DEFAULT_MAX_PAGE = 10000;
const DEFAULT_MAX_OFFSET = 100000;
const DEFAULT_MAX_LIMIT = 100;

/**
 * Safely extracts a scalar value if input is an array or object.
 * @param {any} val
 * @returns {any}
 */
const toScalar = (val) => {
  if (Array.isArray(val)) {
    return val.length > 0 ? val[0] : undefined;
  }
  return val;
};

/**
 * Normalizes pagination parameters (page, limit, skip) with strict bounds.
 *
 * @param {Object} [query={}] - Express req.query object or pagination input
 * @param {Object} [options={}] - Configuration options
 * @param {number} [options.defaultPage=1] - Default page if missing or invalid
 * @param {number} [options.defaultLimit=10] - Default limit if missing or invalid
 * @param {number} [options.maxLimit=100] - Hard upper ceiling for limit
 * @param {number} [options.maxPage=10000] - Hard upper ceiling for page before falling back
 * @param {number} [options.maxOffset=100000] - Hard practical upper ceiling for skip offset
 * @returns {{ page: number, limit: number, skip: number }}
 */
export const normalizePagination = (query = {}, options = {}) => {
  const defaultPage = Math.max(1, Math.floor(Number(options.defaultPage) || 1));
  const defaultLimit = Math.max(1, Math.floor(Number(options.defaultLimit) || 10));
  const maxLimit = Math.max(1, Math.floor(Number(options.maxLimit) || DEFAULT_MAX_LIMIT));
  const maxPage = Math.max(1, Math.floor(Number(options.maxPage) || DEFAULT_MAX_PAGE));
  const maxOffset = Math.max(0, Math.floor(Number(options.maxOffset) || DEFAULT_MAX_OFFSET));

  // --- Limit Resolution ---
  const rawLimit = toScalar(query?.limit);
  let limit = defaultLimit;

  if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
    const parsedLimit = Number(rawLimit);
    if (Number.isFinite(parsedLimit) && parsedLimit >= 1) {
      const truncated = Math.floor(parsedLimit);
      limit = Math.min(maxLimit, Math.max(1, truncated));
    } else {
      // Negative, zero, decimal < 1, NaN, or non-numeric strings fallback to defaultLimit
      limit = defaultLimit;
    }
  }

  // --- Page Resolution ---
  const rawPage = toScalar(query?.page);
  let page = defaultPage;

  if (rawPage !== undefined && rawPage !== null && rawPage !== '') {
    const parsedPage = Number(rawPage);
    // Boundary check: must be finite, >= 1, and <= maxPage
    if (Number.isFinite(parsedPage) && parsedPage >= 1 && parsedPage <= maxPage) {
      page = Math.floor(parsedPage);
    } else {
      // Negative, zero, decimal < 1, NaN, non-numeric strings, or oversized (> maxPage) fallback to defaultPage
      page = defaultPage;
    }
  }

  // --- Skip Resolution ---
  const rawSkip = toScalar(query?.skip);
  let skip = 0;

  if (rawSkip !== undefined && rawSkip !== null && rawSkip !== '') {
    const parsedSkip = Number(rawSkip);
    // Explicit skip must be finite, non-negative, and <= maxOffset
    if (Number.isFinite(parsedSkip) && parsedSkip >= 0 && parsedSkip <= maxOffset) {
      skip = Math.floor(parsedSkip);
    } else {
      // Out of bounds, malformed, negative, or oversized skip falls back to (page - 1) * limit
      const calculated = (page - 1) * limit;
      skip = calculated <= maxOffset ? calculated : 0;
    }
  } else {
    // Standard calculation with practical offset guard
    const calculated = (page - 1) * limit;
    if (Number.isSafeInteger(calculated) && calculated >= 0 && calculated <= maxOffset) {
      skip = calculated;
    } else {
      // If calculated skip exceeds maxOffset or overflows, safely reset to defaultPage and skip 0 to maintain consistency
      page = defaultPage;
      skip = 0;
    }
  }

  return { page, limit, skip };
};

/**
 * Escapes special regular expression metacharacters in user-supplied search strings.
 * Prevents regex injection and ReDoS vulnerabilities in MongoDB queries.
 *
 * @param {string} str - Raw user input string
 * @returns {string} Escaped string safe for new RegExp() or { $regex: ... }
 */
export const escapeRegex = (str) => {
  if (typeof str !== 'string') return '';
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

/**
 * Validates and normalizes sort parameters against an allowed whitelist of fields.
 * Prevents unindexed in-memory sort buffer crashes in MongoDB.
 *
 * @param {string} sortBy - Requested sort field name
 * @param {string|number} sortOrder - Requested sort order ('asc', 'desc', '1', '-1')
 * @param {string[]} allowedSortFields - Whitelist of permitted sort field names
 * @param {string} [defaultSort='createdAt'] - Fallback sort field
 * @param {string} [defaultOrder='desc'] - Fallback sort order
 * @returns {{ sortBy: string, sortOrder: 'asc'|'desc', sortObj: Record<string, 1|-1> }}
 */
export const normalizeSort = (
  sortBy,
  sortOrder,
  allowedSortFields = [],
  defaultSort = 'createdAt',
  defaultOrder = 'desc'
) => {
  const cleanSortBy = typeof sortBy === 'string' ? sortBy.trim() : '';
  const finalSortBy = allowedSortFields.includes(cleanSortBy) ? cleanSortBy : defaultSort;

  const rawOrder = String(sortOrder || '').toLowerCase().trim();
  let finalSortOrder = defaultOrder === 'asc' ? 'asc' : 'desc';

  if (rawOrder === 'asc' || rawOrder === '1') {
    finalSortOrder = 'asc';
  } else if (rawOrder === 'desc' || rawOrder === '-1') {
    finalSortOrder = 'desc';
  }

  const sortDirection = finalSortOrder === 'asc' ? 1 : -1;

  return {
    sortBy: finalSortBy,
    sortOrder: finalSortOrder,
    sortObj: { [finalSortBy]: sortDirection }
  };
};

/**
 * Normalizes recommendation candidate pool limits with strict integer bounds.
 *
 * @param {any} rawQueryLimit - Express query candidateLimit parameter
 * @param {number} [resultLimit=6] - Requested result output limit
 * @param {any} [envLimit] - process.env.RECOMMENDATION_CANDIDATE_LIMIT
 * @returns {number} Safe integer between resultLimit and 200
 */
export const normalizeCandidateLimit = (
  rawQueryLimit,
  resultLimit = 6,
  envLimit = process.env.RECOMMENDATION_CANDIDATE_LIMIT
) => {
  const DEFAULT_CANDIDATE_LIMIT = 100;
  const MAX_CANDIDATE_LIMIT = 200;

  const resolvedResultLimit = Math.min(20, Math.max(1, Math.floor(Number(resultLimit)) || 6));

  const parseSafePositiveInt = (val) => {
    const scalar = toScalar(val);
    if (scalar === null || scalar === undefined || scalar === '') return null;
    const num = Number(scalar);
    if (!Number.isFinite(num)) return null;
    const intVal = Math.floor(num);
    return intVal > 0 ? intVal : null;
  };

  const queryLimit = parseSafePositiveInt(rawQueryLimit);
  const parsedEnvLimit = parseSafePositiveInt(envLimit);

  const chosenLimit = queryLimit || parsedEnvLimit || DEFAULT_CANDIDATE_LIMIT;

  return Math.min(MAX_CANDIDATE_LIMIT, Math.max(resolvedResultLimit, chosenLimit));
};

/**
 * Encodes a compound timestamp and document ID into an opaque URL-safe base64 cursor.
 *
 * @param {Date|string|number} createdAt - Creation timestamp
 * @param {mongoose.Types.ObjectId|string} id - Document ObjectId
 * @returns {string|null}
 */
export const encodeCursor = (createdAt, id) => {
  if (!createdAt || !id) return null;
  const iso = createdAt instanceof Date ? createdAt.toISOString() : new Date(createdAt).toISOString();
  if (iso === 'Invalid Date') return null;
  const strId = String(id);
  const payload = `${iso}|${strId}`;
  return Buffer.from(payload, 'utf8').toString('base64url');
};

/**
 * Decodes and validates a raw cursor string into a compound { createdAt, id } tuple.
 * Returns null if the cursor is malformed, invalid, or empty.
 *
 * @param {any} rawCursor - Base64 encoded or string cursor
 * @returns {{ createdAt: Date, id: mongoose.Types.ObjectId|null }|null}
 */
export const decodeCursor = (rawCursor) => {
  if (!rawCursor) return null;
  const scalar = toScalar(rawCursor);
  if (typeof scalar !== 'string' || !scalar.trim()) return null;

  const trimmed = scalar.trim();
  let decodedStr = trimmed;

  // Try base64 / base64url decoding
  try {
    const buff = Buffer.from(trimmed, 'base64');
    const utf8 = buff.toString('utf8');
    if (utf8.includes('|') || utf8.includes('{')) {
      decodedStr = utf8;
    }
  } catch (e) {
    // Keep decodedStr as trimmed
  }

  // 1. JSON format: {"createdAt":"...","id":"..."}
  if (decodedStr.startsWith('{') && decodedStr.endsWith('}')) {
    try {
      const parsed = JSON.parse(decodedStr);
      const cDate = new Date(parsed.createdAt);
      const cId = parsed.id || parsed._id;
      if (Number.isFinite(cDate.getTime()) && cId && mongoose.Types.ObjectId.isValid(String(cId))) {
        return {
          createdAt: cDate,
          id: new mongoose.Types.ObjectId(String(cId))
        };
      }
    } catch (e) {
      return null;
    }
  }

  // 2. Pipe format: "2026-11-04T12:00:00.000Z|507f1f77bcf86cd799439011"
  if (decodedStr.includes('|')) {
    const parts = decodedStr.split('|');
    if (parts.length === 2) {
      const [isoStr, idStr] = parts;
      const cDate = new Date(isoStr);
      if (Number.isFinite(cDate.getTime()) && idStr && mongoose.Types.ObjectId.isValid(idStr.trim())) {
        return {
          createdAt: cDate,
          id: new mongoose.Types.ObjectId(idStr.trim())
        };
      }
    }
    return null;
  }

  // 3. Raw 24-char ObjectId
  if (mongoose.Types.ObjectId.isValid(trimmed) && trimmed.length === 24) {
    const oid = new mongoose.Types.ObjectId(trimmed);
    return {
      createdAt: oid.getTimestamp(),
      id: oid
    };
  }

  // 4. ISO Date string alone
  const dateOnly = new Date(trimmed);
  if (Number.isFinite(dateOnly.getTime()) && trimmed.includes('T')) {
    return {
      createdAt: dateOnly,
      id: null
    };
  }

  return null;
};

/**
 * Builds a strict compound cursor query filter that guarantees deterministic pagination
 * even when consecutive documents share identical timestamps.
 *
 * @param {{ createdAt: Date, id: mongoose.Types.ObjectId|null }} cursor
 * @param {'before'|'after'} [direction='before']
 * @returns {Object} MongoDB query filter object
 */
export const buildCursorFilter = (cursor, direction = 'before') => {
  if (!cursor || !(cursor.createdAt instanceof Date) || !Number.isFinite(cursor.createdAt.getTime())) {
    return {};
  }

  if (direction === 'before') {
    if (cursor.id) {
      return {
        $or: [
          { createdAt: { $lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, _id: { $lt: cursor.id } }
        ]
      };
    }
    return { createdAt: { $lt: cursor.createdAt } };
  }

  if (direction === 'after') {
    if (cursor.id) {
      return {
        $or: [
          { createdAt: { $gt: cursor.createdAt } },
          { createdAt: cursor.createdAt, _id: { $gt: cursor.id } }
        ]
      };
    }
    return { createdAt: { $gt: cursor.createdAt } };
  }

  return {};
};

export default {
  normalizePagination,
  escapeRegex,
  normalizeSort,
  normalizeCandidateLimit,
  encodeCursor,
  decodeCursor,
  buildCursorFilter
};
