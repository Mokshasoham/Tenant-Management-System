import { describe, it, expect } from 'vitest';
import {
  isStagingEnvironment,
  validateStagingUrl,
  resolveApiBaseUrl,
  resolveSocketUrl,
  resolveMediaBaseUrl,
  PRODUCTION_BACKEND_HOST,
  PRODUCTION_API_URL,
} from '../envConfig.js';

describe('client envConfig utility', () => {
  describe('isStagingEnvironment', () => {
    it('detects staging when VITE_APP_ENV is staging', () => {
      expect(isStagingEnvironment({ VITE_APP_ENV: 'staging' }, '')).toBe(true);
      expect(isStagingEnvironment({ VITE_APP_ENV: 'STAGING' }, '')).toBe(true);
    });

    it('detects staging when MODE is staging', () => {
      expect(isStagingEnvironment({ MODE: 'staging' }, '')).toBe(true);
    });

    it('detects staging from hostname substrings', () => {
      expect(isStagingEnvironment({}, 'staging-app.example.com')).toBe(true);
      expect(isStagingEnvironment({}, 'staging.tenantms.com')).toBe(true);
    });

    it('returns false for production and local environments', () => {
      expect(isStagingEnvironment({}, 'localhost')).toBe(false);
      expect(isStagingEnvironment({}, '127.0.0.1')).toBe(false);
      expect(isStagingEnvironment({ MODE: 'production' }, 'app.tenantms.com')).toBe(false);
    });
  });

  describe('validateStagingUrl', () => {
    it('accepts valid staging URLs', () => {
      const valid = 'https://staging-api.example.com/api';
      expect(validateStagingUrl(valid)).toBe(valid);
    });

    it('throws error when staging URL is missing or empty', () => {
      expect(() => validateStagingUrl('')).toThrow(/requires an explicit/);
      expect(() => validateStagingUrl(null)).toThrow(/requires an explicit/);
    });

    it('throws StagingSafetyError when URL points to production backend host', () => {
      const dangerous = `https://${PRODUCTION_BACKEND_HOST}/api`;
      expect(() => validateStagingUrl(dangerous)).toThrow(/Unsafe staging configuration/);
    });

    it('throws error when URL has invalid protocol or is malformed', () => {
      expect(() => validateStagingUrl('ftp://staging-api.example.com')).toThrow(/Invalid protocol/);
      expect(() => validateStagingUrl('not-a-valid-url')).toThrow(/Malformed staging/);
    });
  });

  describe('resolveApiBaseUrl', () => {
    it('uses explicit validated URL in staging context', () => {
      const stagingUrl = 'https://staging-backend.example.com/api';
      const resolved = resolveApiBaseUrl({
        env: { VITE_APP_ENV: 'staging', VITE_API_BASE_URL: stagingUrl },
        hostname: 'staging.example.com',
      });
      expect(resolved).toBe('https://staging-backend.example.com/api');
    });

    it('fails closed in staging when VITE_API_BASE_URL is omitted', () => {
      expect(() =>
        resolveApiBaseUrl({
          env: { VITE_APP_ENV: 'staging' },
          hostname: 'staging.example.com',
        })
      ).toThrow(/requires an explicit VITE_API_BASE_URL/);
    });

    it('defaults to localhost:5000/api in local development when unconfigured', () => {
      const resolved = resolveApiBaseUrl({
        env: {},
        hostname: 'localhost',
      });
      expect(resolved).toBe('http://localhost:5000/api');
    });

    it('uses configured VITE_API_BASE_URL in local development', () => {
      const resolved = resolveApiBaseUrl({
        env: { VITE_API_BASE_URL: 'http://localhost:8080/api/' },
        hostname: 'localhost',
      });
      expect(resolved).toBe('http://localhost:8080/api');
    });

    it('falls back to PRODUCTION_API_URL for production web clients when unconfigured', () => {
      const resolved = resolveApiBaseUrl({
        env: {},
        hostname: 'app.example.com',
      });
      expect(resolved).toBe(PRODUCTION_API_URL);
    });
  });

  describe('resolveSocketUrl and resolveMediaBaseUrl', () => {
    it('strips /api suffix from base URL for socket connections', () => {
      const socketUrl = resolveSocketUrl({
        env: {},
        hostname: 'localhost',
      });
      expect(socketUrl).toBe('http://localhost:5000');
    });

    it('strips /api suffix from base URL for media storage references', () => {
      const mediaUrl = resolveMediaBaseUrl({
        env: {},
        hostname: 'localhost',
      });
      expect(mediaUrl).toBe('http://localhost:5000');
    });
  });
});
