import { logContextStore } from '../logging/logContext.js';
import logger from '../logging/logger.js';

const SENSITIVE_TOKEN_PATH_REGEX =
  /(\/(?:reset-password|verify-email|activate-account|activate-technician))\/(.+)$/i;
const SENSITIVE_TOKEN_QUERY_REGEX =
  /([?&](?:token|resetToken|verificationToken|invitationToken)=)([^&#]*)/gi;

/**
 * Redacts single-use authentication/activation/verification tokens from URL paths
 * and query parameters before writing request, error, or rate-limit logs.
 * Normalizes repeated slashes for log-redaction safety without changing Express routing.
 */
export const redactSensitiveUrlPath = (rawUrl) => {
  if (!rawUrl || typeof rawUrl !== 'string') return '';

  const fragmentIndex = rawUrl.indexOf('#');
  const withoutHash = fragmentIndex >= 0 ? rawUrl.slice(0, fragmentIndex) : rawUrl;
  const hashPart = fragmentIndex >= 0 ? rawUrl.slice(fragmentIndex) : '';

  const queryIndex = withoutHash.indexOf('?');
  const rawPath = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const rawQuery = queryIndex >= 0 ? withoutHash.slice(queryIndex) : '';

  const normalizedPath = rawPath.replace(/\/{2,}/g, '/');

  const redactedPath = normalizedPath.replace(SENSITIVE_TOKEN_PATH_REGEX, (match, prefix, rest) => {
    if (prefix.toLowerCase() === '/reset-password' && /^validate\/?$/i.test(rest)) {
      return `${prefix}/${rest}`;
    }
    return `${prefix}/[REDACTED]`;
  });

  const redactedQuery = rawQuery.replace(SENSITIVE_TOKEN_QUERY_REGEX, '$1[REDACTED]');
  return `${redactedPath}${redactedQuery}${hashPart}`;
};

/**
 * Middleware managing request-level context tracing.
 * Captures request IDs, execution times, and user roles dynamically.
 */
export const requestContextMiddleware = (req, res, next) => {
  const start = Date.now();
  const requestId = req.headers['x-request-id'] || `req-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const correlationId = req.headers['x-correlation-id'] || requestId;

  // Propagate to headers
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('X-Correlation-Id', correlationId);

  req.requestId = requestId;
  req.correlationId = correlationId;

  const rawPath = req.originalUrl || req.path || '';
  const normalizedForModule = rawPath.replace(/\/{2,}/g, '/');
  const safePath = redactSensitiveUrlPath(rawPath);

  // Extract route module for domain segment tracking
  let routeModule = 'system';
  if (normalizedForModule.startsWith('/api/v1/lease-renewals')) {
    routeModule = 'lease-renewal';
  } else if (normalizedForModule.startsWith('/api/auth')) {
    routeModule = 'auth';
  } else if (normalizedForModule.startsWith('/api/payments')) {
    routeModule = 'payments';
  }

  const contextData = {
    requestId,
    correlationId,
    userId: req.user?.userId || 'anonymous',
    organizationId: req.user?.organizationId || null,
    module: routeModule,
    action: req.method,
    tenantRole: req.user?.role || null,
    environment: process.env.NODE_ENV || 'development',
    requestStartTime: start
  };

  logContextStore.run(contextData, () => {
    res.on('finish', () => {
      const duration = Date.now() - start;
      
      // Request performance logging levels: Warning >500ms, Error >2000ms
      if (duration > 2000) {
        logger.error(`SLOW REQUEST ERROR: ${req.method} ${safePath} - Completed with status ${res.statusCode} in ${duration}ms`);
      } else if (duration > 500) {
        logger.warn(`SLOW REQUEST WARNING: ${req.method} ${safePath} - Completed with status ${res.statusCode} in ${duration}ms`);
      } else {
        logger.info(`HttpRequest: ${req.method} ${safePath} - ${res.statusCode}`);
      }
    });

    next();
  });
};
