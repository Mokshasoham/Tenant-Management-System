/**
 * Authentication Rate Limiters
 *
 * STORAGE LIMITATION: These limiters and single-use 2FA challenge replay cache use
 * in-memory storage (express-rate-limit default MemoryStore + bounded Map).
 * State is local to a single Node process, resets on restart/deploy, and does not coordinate
 * across horizontally scaled instances. Single-instance deployments remain protected; multi-instance
 * deployments require an external shared store (e.g. Redis) to aggregate state globally.
 */
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import logger from '../platform/logging/logger.js';
import { redactSensitiveUrlPath } from '../platform/security/requestContextMiddleware.js';
import { canonicalizeGmailAddress } from '../services/emailProvider.js';
import { verifyTwoFactorChallengeToken } from '../utils/jwt.js';

const SAFE_TWO_FACTOR_USER_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_SPENT_TWO_FACTOR_CHALLENGES = 10000;
const DEFAULT_TWO_FACTOR_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const spentTwoFactorChallenges = new Map();

const pruneSpentTwoFactorChallenges = (now = Date.now()) => {
  for (const [jti, expMs] of spentTwoFactorChallenges.entries()) {
    if (expMs <= now) {
      spentTwoFactorChallenges.delete(jti);
    }
  }
  while (spentTwoFactorChallenges.size >= MAX_SPENT_TWO_FACTOR_CHALLENGES) {
    const oldestKey = spentTwoFactorChallenges.keys().next().value;
    if (!oldestKey) break;
    spentTwoFactorChallenges.delete(oldestKey);
  }
};

export const isTwoFactorChallengeConsumed = (jti) => {
  if (!jti || typeof jti !== 'string') return true;
  const expMs = spentTwoFactorChallenges.get(jti);
  if (!expMs) return false;
  if (expMs <= Date.now()) {
    spentTwoFactorChallenges.delete(jti);
    return false;
  }
  return true;
};

export const consumeTwoFactorChallenge = (jti, expSeconds = null) => {
  if (!jti || typeof jti !== 'string') return false;
  const now = Date.now();
  pruneSpentTwoFactorChallenges(now);
  if (isTwoFactorChallengeConsumed(jti)) {
    return false;
  }
  const expMs = expSeconds ? Number(expSeconds) * 1000 : now + DEFAULT_TWO_FACTOR_CHALLENGE_TTL_MS;
  spentTwoFactorChallenges.set(jti, Math.max(expMs, now + 1000));
  return true;
};

export const resetTwoFactorChallengeReplayStore = () => {
  spentTwoFactorChallenges.clear();
};

const stripIpv4MappedPrefix = (rawIp) => {
  if (!rawIp || typeof rawIp !== 'string') return '';
  const trimmed = rawIp.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
};

/**
 * Normalizes IP addresses consistently (strips IPv6-mapped IPv4 prefixes and
 * collapses IPv6 addresses to a /56 subnet via ipKeyGenerator to prevent subnet-rotation bypass).
 */
export const normalizeClientIp = (rawIp) => {
  const cleaned = stripIpv4MappedPrefix(rawIp);
  if (!cleaned) return 'unknown';
  try {
    return ipKeyGenerator(cleaned, 56) || cleaned;
  } catch {
    return cleaned;
  }
};

/**
 * Extracts normalized client IP resolved safely by Express `trust proxy`.
 */
export const resolveClientIp = (req) => {
  const raw = req?.ip || req?.connection?.remoteAddress || req?.socket?.remoteAddress || '';
  const cleaned = stripIpv4MappedPrefix(raw);
  if (!cleaned) return 'unknown';
  try {
    return ipKeyGenerator(cleaned, 56) || cleaned;
  } catch {
    return cleaned;
  }
};

const sanitizeEmailForKey = (rawEmail) =>
  typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';

/**
 * Computes account-scoped login limiter key (`<ip>:<canonicalEmailKey>`):
 * - Canonicalizes Gmail/Googlemail dot variants symmetrically so dotted/dotless login
 *   attempts share one bucket (preventing dot-permutation bypass and symmetric reset clearing).
 * - Preserves non-Gmail domains and +subaddress tags unchanged.
 */
export const getLoginAccountKey = (req) => {
  const ip = resolveClientIp(req);
  const rawEmail = sanitizeEmailForKey(req?.body?.email);
  const canonicalEmail = rawEmail ? canonicalizeGmailAddress(rawEmail) : '';
  return canonicalEmail ? `${ip}:${canonicalEmail}` : ip;
};

export const sanitizeTwoFactorUserId = (rawUserId) => {
  if (typeof rawUserId !== 'string') return '';
  const trimmed = rawUserId.trim();
  return SAFE_TWO_FACTOR_USER_ID_REGEX.test(trimmed) ? trimmed : '';
};

/**
 * Verifies the signed, purpose-scoped, unexpired, unconsumed 2FA challenge token BEFORE
 * account-scoped 2FA limiters run, preventing unauthenticated callers from locking another
 * user's 2FA account by submitting raw userIds.
 */
export const requireValidTwoFactorChallenge = (req, res, next) => {
  const challengeToken = req?.body?.challengeToken;
  try {
    const decoded = verifyTwoFactorChallengeToken(challengeToken);
    const safeUserId = sanitizeTwoFactorUserId(decoded.userId);
    if (!safeUserId || isTwoFactorChallengeConsumed(decoded.jti)) {
      throw new Error('Invalid or expired 2FA challenge');
    }
    req.twoFactorChallenge = {
      ...decoded,
      userId: safeUserId,
    };
    return next();
  } catch {
    return res.status(401).json({
      success: false,
      code: 'INVALID_OR_EXPIRED_2FA_CHALLENGE',
      message: 'Invalid or expired 2FA verification session. Please sign in again.',
    });
  }
};

/**
 * Computes 2FA limiter key scoped exclusively to verified challenge `<ip>:2fa:<userId>`.
 */
export const getTwoFactorKey = (req) => {
  const ip = resolveClientIp(req);
  const verifiedUserId = sanitizeTwoFactorUserId(req?.twoFactorChallenge?.userId) || 'invalid';
  return `${ip}:2fa:${verifiedUserId}`;
};

/**
 * Computes cross-IP per-account 2FA key (`2fa-acct:<verifiedUserId>`) reachable ONLY
 * with a verified password-authenticated challenge token.
 */
export const getTwoFactorAccountKey = (req) => {
  const verifiedUserId = sanitizeTwoFactorUserId(req?.twoFactorChallenge?.userId);
  return verifiedUserId ? `2fa-acct:${verifiedUserId}` : `2fa-ip:${resolveClientIp(req)}`;
};

const formatRetryDurationLabel = (retryAfterSeconds) => {
  if (retryAfterSeconds < 60) {
    return `${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}`;
  }
  const minutes = Math.ceil(retryAfterSeconds / 60);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
};

/**
 * Standardized 429 handler for authentication rate limiting.
 * Computes exact remaining retry duration and redacts tokens/emails from logs.
 */
const createLimitHandler = (messageBuilder) => (req, res, next, options) => {
  const remainingMs = req.rateLimit?.resetTime
    ? Math.max(1000, new Date(req.rateLimit.resetTime).getTime() - Date.now())
    : options.windowMs;
  const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  const retryAfterMinutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  res.setHeader('Retry-After', retryAfterSeconds);

  const rawRoutePath = req.originalUrl || `${req.baseUrl || ''}${req.path || ''}`;
  const safeRoutePath = redactSensitiveUrlPath(rawRoutePath);
  // Safe logging: ONLY method, redacted route, and IP. Never log req.body or raw reset/verify tokens.
  logger.warn(`[AuthRateLimiter] Rate limit exceeded on ${req.method} ${safeRoutePath} from IP: ${resolveClientIp(req)}`);

  const msg = typeof messageBuilder === 'function'
    ? messageBuilder(retryAfterSeconds, retryAfterMinutes)
    : messageBuilder;

  return res.status(options.statusCode || 429).json({
    success: false,
    status: 429,
    error: 'Too Many Requests',
    code: 'RATE_LIMIT_EXCEEDED',
    message: msg,
    retryAfterSeconds,
    retryAfterMinutes,
  });
};

// Re-enable core validations (keyGeneratorIpFallback, trustProxy, windowMs, creationStack);
// only suppress xForwardedForHeader so direct dev/test requests with custom headers do not throw noisy warnings.
const SAFE_VALIDATION_OPTIONS = { xForwardedForHeader: false };

/**
 * 1a. Primary Login Rate Limiter (Per IP + Canonical Email, Failed Attempts Only)
 * Maximum 5 failed attempts per (IP, account) in 15 minutes.
 * Successful logins (`status < 400`) are NOT counted and reset the counter.
 */
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  skipSuccessfulRequests: true,
  keyGenerator: getLoginAccountKey,
  message: 'Too many login attempts for this account. Please try again after 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: SAFE_VALIDATION_OPTIONS,
  handler: createLimitHandler(
    (retryAfterSeconds) =>
      `Too many login attempts. Please try again in ${formatRetryDurationLabel(retryAfterSeconds)}.`
  ),
});

/**
 * 1b. Secondary Login IP Safety Limiter (Password-Spraying Defense)
 * Maximum 25 failed login attempts per IP across all accounts in 15 minutes.
 */
export const loginIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  skipSuccessfulRequests: true,
  keyGenerator: resolveClientIp,
  message: 'Too many login attempts from this IP. Please try again after 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: SAFE_VALIDATION_OPTIONS,
  handler: createLimitHandler(
    (retryAfterSeconds) =>
      `Too many login attempts from this IP. Please try again in ${formatRetryDurationLabel(retryAfterSeconds)}.`
  ),
});

/**
 * 1c. Dedicated 2FA Verification Rate Limiters
 * Isolated from `/login` and enforced across IP, (IP + verified challenge userId), and verified userId.
 */
export const twoFactorLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  skipSuccessfulRequests: true,
  keyGenerator: getTwoFactorKey,
  message: 'Too many verification attempts. Please try again after 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: SAFE_VALIDATION_OPTIONS,
  handler: createLimitHandler(
    (retryAfterSeconds) =>
      `Too many 2FA verification attempts. Please try again in ${formatRetryDurationLabel(retryAfterSeconds)}.`
  ),
});

export const twoFactorAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  keyGenerator: getTwoFactorAccountKey,
  message: 'Too many verification attempts for this account. Please try again after 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: SAFE_VALIDATION_OPTIONS,
  handler: createLimitHandler(
    (retryAfterSeconds) =>
      `Too many 2FA verification attempts. Please try again in ${formatRetryDurationLabel(retryAfterSeconds)}.`
  ),
});

export const twoFactorIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  skipSuccessfulRequests: true,
  keyGenerator: resolveClientIp,
  message: 'Too many 2FA verification attempts from this IP. Please try again after 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: SAFE_VALIDATION_OPTIONS,
  handler: createLimitHandler(
    (retryAfterSeconds) =>
      `Too many 2FA verification attempts from this IP. Please try again in ${formatRetryDurationLabel(retryAfterSeconds)}.`
  ),
});

/**
 * Clears failed login/2FA attempt counters after a successful authentication or password reset.
 */
export const resetLoginRateLimits = (req, email = null, userId = null) => {
  try {
    const ip = resolveClientIp(req);
    const rawEmail = sanitizeEmailForKey(email) || sanitizeEmailForKey(req?.body?.email);

    if (typeof loginLimiter.resetKey === 'function') {
      if (rawEmail) {
        loginLimiter.resetKey(`${ip}:${rawEmail}`);
        const canonicalEmail = canonicalizeGmailAddress(rawEmail);
        if (canonicalEmail && canonicalEmail !== rawEmail) {
          loginLimiter.resetKey(`${ip}:${canonicalEmail}`);
        }
      }
      loginLimiter.resetKey(ip);
    }

    const safeUserId = userId ? sanitizeTwoFactorUserId(String(userId)) : '';
    if (safeUserId) {
      twoFactorLimiter.resetKey?.(`${ip}:2fa:${safeUserId}`);
      twoFactorAccountLimiter.resetKey?.(`2fa-acct:${safeUserId}`);
    }
  } catch (err) {
    logger.warn(`[AuthRateLimiter] Failed to reset rate limit key cleanly: ${err?.message || err}`);
  }
};

/**
 * 2. Registration Rate Limiter
 * Maximum 3 attempts per IP per hour.
 */
export const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  keyGenerator: resolveClientIp,
  message: 'Too many accounts created from this IP. Please try again after an hour.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: SAFE_VALIDATION_OPTIONS,
  handler: createLimitHandler('Too many accounts created from this IP. Please try again after an hour.'),
});

/**
 * 3. Forgot Password Rate Limiter
 * Independent from login rate limits: maximum 3 requests per IP per 15 minutes.
 */
export const forgotPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3,
  keyGenerator: resolveClientIp,
  message: 'Too many password reset requests from this IP. Please try again after 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: SAFE_VALIDATION_OPTIONS,
  handler: createLimitHandler(
    (retryAfterSeconds) =>
      `Too many password reset requests from this IP. Please try again in ${formatRetryDurationLabel(retryAfterSeconds)}.`
  ),
});

/**
 * 4. Reset Password Rate Limiter
 * Maximum 5 POST attempts per IP in 15 minutes.
 */
export const resetPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: resolveClientIp,
  message: 'Too many password reset attempts from this IP. Please try again after 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: SAFE_VALIDATION_OPTIONS,
  handler: createLimitHandler(
    (retryAfterSeconds) =>
      `Too many password reset attempts from this IP. Please try again in ${formatRetryDurationLabel(retryAfterSeconds)}.`
  ),
});

/**
 * 5. Reset Token Pre-Check Limiter (POST /reset-password/validate & GET /reset-password/:token)
 * Allows SPA route validation without consuming POST reset attempts.
 */
export const resetTokenCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyGenerator: resolveClientIp,
  message: 'Too many password reset link checks from this IP. Please try again after 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: SAFE_VALIDATION_OPTIONS,
  handler: createLimitHandler(
    (retryAfterSeconds) =>
      `Too many reset link verification checks. Please try again in ${formatRetryDurationLabel(retryAfterSeconds)}.`
  ),
});

export default {
  loginLimiter,
  loginIpLimiter,
  twoFactorLimiter,
  twoFactorAccountLimiter,
  twoFactorIpLimiter,
  requireValidTwoFactorChallenge,
  isTwoFactorChallengeConsumed,
  consumeTwoFactorChallenge,
  resetTwoFactorChallengeReplayStore,
  registrationLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
  resetTokenCheckLimiter,
  resetLoginRateLimits,
  resolveClientIp,
  normalizeClientIp,
  getLoginAccountKey,
  getTwoFactorKey,
  getTwoFactorAccountKey,
  sanitizeTwoFactorUserId,
};
