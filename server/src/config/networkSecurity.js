/**
 * server/src/config/networkSecurity.js
 *
 * Network and HTTP Security Hardening for Tenant Management System.
 * Enforces:
 * 1. Strict production CORS origin policy (explicitly approved origins only, zero wildcards).
 * 2. Safe reverse-proxy trust configuration for Express app.set('trust proxy', ...).
 */

import logger from '../utils/logger.js';
import config from './config.js';

/**
 * Verified legitimate production web frontend origin.
 * Deployed AWS Amplify application: https://main.d1fq6q7ihzuzlq.amplifyapp.com
 */
export const VERIFIED_PRODUCTION_ORIGINS = Object.freeze([
  'https://main.d1fq6q7ihzuzlq.amplifyapp.com',
]);

/**
 * Verified staging web frontend origin.
 * Deployed Cloudflare Pages staging application: https://tenant-management-staging.pages.dev
 */
export const VERIFIED_STAGING_ORIGINS = Object.freeze([
  'https://tenant-management-staging.pages.dev',
]);

const normalizeHttpOrigin = (candidate) => {
  if (!candidate || typeof candidate !== 'string') return '';
  try {
    const parsed = new URL(candidate.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return '';
    }
    return parsed.origin.replace(/\/+$/, '');
  } catch {
    return '';
  }
};

const isLocalOrigin = (origin) =>
  origin.startsWith('http://localhost:') ||
  origin.startsWith('http://127.0.0.1:') ||
  origin === 'http://localhost' ||
  origin === 'http://127.0.0.1';

/**
 * Resolves a safe, non-spoofable frontend base URL for transactional email links
 * (password reset, email verification) with strict staging/production isolation.
 *
 * @param {Object} [req] - Express request (optional)
 * @param {Object} [options] - Optional overrides for environment testing
 * @returns {string} Canonical frontend origin without trailing slash
 */
export function resolveFrontendBaseUrl(req = null, options = {}) {
  const nodeEnv = (options.nodeEnv ?? process.env.NODE_ENV ?? config.NODE_ENV ?? '').toLowerCase();
  const appEnv = (options.appEnv ?? process.env.APP_ENV ?? config.APP_ENV ?? nodeEnv).toLowerCase();
  const isProduction = nodeEnv === 'production';
  const isStaging = appEnv === 'staging';

  const configuredOrigins = options.configuredOrigins !== undefined
    ? options.configuredOrigins
    : (process.env.CORS_ORIGIN !== undefined ? process.env.CORS_ORIGIN : config.CORS_ORIGIN);
  const corsOrigins = parseConfiguredOrigins(configuredOrigins)
    .map(normalizeHttpOrigin)
    .filter(Boolean);

  const rawFrontendEnv = options.frontendBaseUrl !== undefined
    ? options.frontendBaseUrl
    : (process.env.FRONTEND_BASE_URL || process.env.CLIENT_URL || '');
  const explicitFrontend = normalizeHttpOrigin(rawFrontendEnv);
  const requestOrigin = req && typeof req.get === 'function'
    ? normalizeHttpOrigin(req.get('origin'))
    : '';

  if (isStaging) {
    const isSafeStagingOrigin = (origin) =>
      Boolean(origin) &&
      !isLocalOrigin(origin) &&
      !VERIFIED_PRODUCTION_ORIGINS.includes(origin);

    if (isSafeStagingOrigin(explicitFrontend)) {
      return explicitFrontend;
    }

    if (
      isSafeStagingOrigin(requestOrigin) &&
      (corsOrigins.includes(requestOrigin) || VERIFIED_STAGING_ORIGINS.includes(requestOrigin))
    ) {
      return requestOrigin;
    }

    const stagingCorsOrigin = corsOrigins.find(isSafeStagingOrigin);
    if (stagingCorsOrigin) {
      return stagingCorsOrigin;
    }

    return VERIFIED_STAGING_ORIGINS[0];
  }

  if (isProduction) {
    if (explicitFrontend && !isLocalOrigin(explicitFrontend)) {
      return explicitFrontend;
    }

    if (
      requestOrigin &&
      !isLocalOrigin(requestOrigin) &&
      isOriginAllowed(requestOrigin, { nodeEnv, configuredOrigins })
    ) {
      return requestOrigin;
    }

    const prodCorsOrigin = corsOrigins.find((o) => !isLocalOrigin(o));
    if (prodCorsOrigin) {
      return prodCorsOrigin;
    }

    return VERIFIED_PRODUCTION_ORIGINS[0];
  }

  if (explicitFrontend) {
    return explicitFrontend;
  }

  if (requestOrigin && isOriginAllowed(requestOrigin, { nodeEnv, configuredOrigins })) {
    return requestOrigin;
  }

  return normalizeHttpOrigin(config.FRONTEND_BASE_URL || config.CLIENT_URL) || 'http://localhost:5173';
}

/**
 * Standard local development origins for client Vite / React development servers.
 */
export const LOCAL_DEV_ORIGINS = Object.freeze([
  'http://localhost:5173',
  'http://localhost:3000',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:3000',
]);

/**
 * Parses configured CORS origins from a string or array into normalized origin strings.
 *
 * @param {string|string[]|undefined} configuredOrigins - Raw CORS_ORIGIN value (e.g. single URL or comma-separated URLs).
 * @returns {string[]} Array of trimmed, lowercased origin URLs without trailing slashes.
 */
export function parseConfiguredOrigins(configuredOrigins) {
  if (!configuredOrigins) return [];

  const rawList = Array.isArray(configuredOrigins)
    ? configuredOrigins
    : String(configuredOrigins).split(',');

  return rawList
    .map((item) => (typeof item === 'string' ? item.trim().replace(/\/+$/, '') : ''))
    .filter(Boolean);
}

/**
 * Resolves the complete set of permitted origins for a given environment.
 *
 * In production (`nodeEnv === 'production'`), ONLY explicitly approved origins are permitted:
 * - Legitimate verified production origins (VERIFIED_PRODUCTION_ORIGINS)
 * - Explicitly configured origins from CORS_ORIGIN
 * Wildcard matches (such as *.amplifyapp.com) are STRICTLY FORBIDDEN.
 *
 * In development/test (`nodeEnv !== 'production'`), local development origins and configured origins are permitted.
 *
 * @param {Object} [options]
 * @param {string} [options.nodeEnv=process.env.NODE_ENV] - Active NODE_ENV.
 * @param {string|string[]} [options.configuredOrigins=config.CORS_ORIGIN] - Configured origins.
 * @returns {string[]} Normalized list of allowed origin strings.
 */
export function getAllowedOrigins({
  nodeEnv = process.env.NODE_ENV,
  configuredOrigins = config.CORS_ORIGIN,
} = {}) {
  const customOrigins = parseConfiguredOrigins(configuredOrigins);

  if (nodeEnv === 'production') {
    // In production, strictly allow verified production origins and explicitly configured origins.
    return Array.from(new Set([...VERIFIED_PRODUCTION_ORIGINS, ...customOrigins]));
  }

  // In non-production (development, test), include local dev origins
  return Array.from(
    new Set([...LOCAL_DEV_ORIGINS, ...VERIFIED_PRODUCTION_ORIGINS, ...customOrigins])
  );
}

/**
 * Determines whether a given request origin is authorized.
 *
 * Rules:
 * 1. Requests without an Origin header (null or undefined) return true (same-origin, curl, server-to-server, mobile).
 * 2. In production, origin must match an explicitly allowed origin in getAllowedOrigins().
 *    Wildcard endings (such as `*.amplifyapp.com`) or suffix text (such as `evil-amplifyapp.com`) are rejected.
 * 3. In non-production, origin matches allowed origins OR starts with http://localhost: / http://127.0.0.1:.
 *
 * @param {string|null|undefined} origin - The incoming Origin request header.
 * @param {Object} [options]
 * @param {string} [options.nodeEnv=process.env.NODE_ENV]
 * @param {string|string[]} [options.configuredOrigins=config.CORS_ORIGIN]
 * @returns {boolean} True if the origin is authorized, false otherwise.
 */
export function isOriginAllowed(origin, options = {}) {
  // Requests without an Origin header are legitimate non-browser/same-origin/server-to-server calls
  if (!origin || typeof origin !== 'string') {
    return true;
  }

  const normalizedOrigin = origin.trim().replace(/\/+$/, '');
  const allowed = getAllowedOrigins(options);

  if (allowed.includes(normalizedOrigin)) {
    return true;
  }

  const nodeEnv = options.nodeEnv || process.env.NODE_ENV;
  if (nodeEnv !== 'production') {
    // Permissive for local dev ports
    if (
      normalizedOrigin.startsWith('http://localhost:') ||
      normalizedOrigin.startsWith('http://127.0.0.1:')
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Standard Express CORS origin delegate callback function.
 * Invokes callback with (null, true) if allowed, or (null, false) if rejected.
 * Calling callback(null, false) omits Access-Control-Allow-Origin and
 * Access-Control-Allow-Credentials headers without crashing Express with an uncaught error.
 *
 * @param {string|undefined} origin - Incoming Origin header.
 * @param {Function} callback - Express CORS callback (err, allow).
 * @param {Object} [options] - Optional override parameters for testing.
 */
export function corsOriginDelegate(origin, callback, options = {}) {
  if (isOriginAllowed(origin, options)) {
    return callback(null, true);
  }
  return callback(null, false);
}

/**
 * Supported trust proxy keyword tokens recognized by Express.
 */
const TRUSTED_KEYWORDS = Object.freeze(['loopback', 'linklocal', 'uniquelocal']);

/**
 * Basic IP / CIDR validation regex (IPv4, IPv6, and CIDR subnets).
 */
const IP_OR_CIDR_REGEX = /^(?:(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?|[a-fA-F0-9:]+(?:\/\d{1,3})?)$/;

/**
 * Parses and validates the TRUST_PROXY configuration value for Express app.set('trust proxy', ...).
 *
 * Requirements:
 * - If unset / empty:
 *   - Non-production: returns false (safe default; direct socket address).
 *   - Production: returns false and logs a warning that TRUST_PROXY must be configured for the deployment topology.
 * - If boolean false or 'false': returns false.
 * - If boolean true or 'true': throws an explicit Error (unconditional trust permits forwarded-header spoofing).
 * - If numeric string: validates as non-negative integer (e.g. 1 for Render reverse proxy, 2 for Cloudflare + Render).
 * - If keyword ('loopback', 'linklocal', 'uniquelocal'): returns the keyword string.
 * - If IP or comma-separated IP/CIDR list: validates and returns the list of subnets/IPs.
 * - All invalid, negative, or contradictory values throw a descriptive Error.
 *
 * @param {string|number|boolean|undefined} value - Raw TRUST_PROXY environment variable value.
 * @param {string} [nodeEnv=process.env.NODE_ENV] - Active NODE_ENV.
 * @returns {boolean|number|string|string[]} Validated value to pass to app.set('trust proxy', ...).
 * @throws {Error} If configuration value is invalid or insecure.
 */
export function parseTrustProxy(value, nodeEnv = process.env.NODE_ENV) {
  // 1. Unset or empty value
  if (value === undefined || value === null || value === '') {
    if (nodeEnv === 'production') {
      logger.warn(
        '[NetworkSecurity] TRUST_PROXY is not configured in production. Defaulting to false (untrusted forwarded headers). ' +
        'Behind a reverse proxy (e.g. Render, AWS ALB, Cloudflare), set TRUST_PROXY to the expected hop count (e.g. 1) or trusted subnet list.'
      );
    }
    return false;
  }

  // 2. Boolean false / 'false'
  if (value === false || value === 'false') {
    return false;
  }

  // 3. Insecure unconditional trust: true / 'true'
  if (value === true || value === 'true') {
    throw new Error(
      'Insecure TRUST_PROXY configuration: "true" unconditionally trusts all X-Forwarded-For headers and permits IP spoofing. ' +
      'Specify an explicit non-negative integer hop count (e.g. 1 for a single reverse proxy like Render) or a trusted IP/CIDR list.'
    );
  }

  // 4. Numeric hop count (e.g. 0, 1, 2)
  if (typeof value === 'number' || (typeof value === 'string' && /^-?\d+$/.test(value.trim()))) {
    const num = Number(value);
    if (!Number.isInteger(num) || num < 0 || Object.is(num, -0)) {
      throw new Error(
        `Invalid TRUST_PROXY configuration: "${value}". Hop count must be a non-negative integer (e.g. 0, 1, 2).`
      );
    }
    return num;
  }

  // 5. String keyword or IP/CIDR list
  if (typeof value === 'string') {
    const trimmed = value.trim();

    if (TRUSTED_KEYWORDS.includes(trimmed.toLowerCase())) {
      return trimmed.toLowerCase();
    }

    const segments = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    if (segments.length === 0) {
      return false;
    }

    for (const segment of segments) {
      if (!IP_OR_CIDR_REGEX.test(segment) && !TRUSTED_KEYWORDS.includes(segment.toLowerCase())) {
        throw new Error(
          `Invalid TRUST_PROXY configuration: "${value}". Segment "${segment}" is not a valid IP address, CIDR range, or keyword.`
        );
      }
    }

    return segments.length === 1 ? segments[0] : segments;
  }

  throw new Error(`Invalid TRUST_PROXY configuration type: ${typeof value}. Expected non-negative integer, boolean false, or valid IP/CIDR string.`);
}

/**
 * Resolves the Express `trust proxy` setting for the active process environment.
 * Automatically configures single-hop trust ('1') on Render runtimes (`RENDER=true`) when
 * TRUST_PROXY is unset, preventing proxy IP pooling without enabling unconditional `true` trust.
 */
export function resolveTrustProxySetting(env = process.env) {
  const explicit = env?.TRUST_PROXY;
  if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
    return parseTrustProxy(explicit, env?.NODE_ENV);
  }

  if (String(env?.RENDER || '').trim().toLowerCase() === 'true') {
    logger.info('[NetworkSecurity] TRUST_PROXY unset on Render runtime; automatically configuring single-hop proxy trust (1).');
    return parseTrustProxy('1', env?.NODE_ENV);
  }

  return parseTrustProxy(explicit, env?.NODE_ENV);
}
