import rateLimit from 'express-rate-limit';
import logger from '../platform/logging/logger.js';

/**
 * Standardized 429 handler for authentication rate limiting.
 * Avoids logging credentials, tokens, or sensitive payload data.
 */
const createLimitHandler = (defaultMessage) => (req, res, next, options) => {
  const retryAfterSeconds = Math.ceil(options.windowMs / 1000);
  res.setHeader('Retry-After', retryAfterSeconds);

  // Safe logging: ONLY method, route, and IP. Never log req.body (passwords, tokens, emails).
  logger.warn(`[AuthRateLimiter] Rate limit exceeded on ${req.method} ${req.baseUrl || ''}${req.path} from IP: ${req.ip || 'unknown'}`);

  const msg = typeof options.message === 'string' && options.message !== 'Too many requests, please try again later.'
    ? options.message
    : defaultMessage;

  return res.status(options.statusCode || 429).json({
    success: false,
    status: 429,
    error: 'Too Many Requests',
    code: 'RATE_LIMIT_EXCEEDED',
    message: msg,
    retryAfterSeconds,
  });
};

/**
 * 1. Login Rate Limiter
 * Maximum 5 attempts per IP in 15 minutes.
 */
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many login attempts from this IP. Please try again after 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: { default: false },
  handler: createLimitHandler('Too many login attempts from this IP. Please try again after 15 minutes.'),
});

/**
 * 2. Registration Rate Limiter
 * Maximum 3 attempts per IP per hour.
 */
export const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  message: 'Too many accounts created from this IP. Please try again after an hour.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: { default: false },
  handler: createLimitHandler('Too many accounts created from this IP. Please try again after an hour.'),
});

/**
 * 3. Forgot Password Rate Limiter
 * Maximum 3 attempts per IP per hour.
 */
export const forgotPasswordLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  message: 'Too many password reset requests from this IP. Please try again after an hour.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: { default: false },
  handler: createLimitHandler('Too many password reset requests from this IP. Please try again after an hour.'),
});

/**
 * 4. Reset Password Rate Limiter
 * Maximum 5 attempts per IP in 15 minutes.
 */
export const resetPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many password reset attempts from this IP. Please try again after 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: { default: false },
  handler: createLimitHandler('Too many password reset attempts from this IP. Please try again after 15 minutes.'),
});

export default {
  loginLimiter,
  registrationLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
};
