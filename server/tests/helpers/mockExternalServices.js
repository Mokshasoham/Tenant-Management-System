/**
 * server/tests/helpers/mockExternalServices.js
 *
 * TMS Phase 4D.2B.5 / 4D.2B.5.1 — External Side-Effect Isolation & Egress Guard
 *
 * Guarantees tests never transmit live emails, SMS, webhooks,
 * Razorpay/Stripe requests, S3 uploads, or unmanaged disk files.
 * Enforces an explicit outbound HTTP/HTTPS/fetch network egress guard
 * with a loopback allowlist (localhost, 127.0.0.1, ::1, 0.0.0.0).
 */

import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import fs from 'fs';
import http from 'http';
import https from 'https';
import { EventEmitter } from 'events';
import config from '../../src/config/config.js';
import EventService from '../../src/services/eventService.js';
import Notification from '../../src/models/Notification.js';
import FileMetadata from '../../src/models/FileMetadata.js';
import productionAlertService from '../../src/platform/security/productionAlertService.js';

// Saved original configurations for clean restoration
let origResendKey;
let origAwsKey;
let origAwsSecret;
let origAwsBucket;
let origRazorpayKey;
let origRazorpaySecret;
let origRazorpayWebhookSecret;
let origStripeKey;
let origStripeWebhookSecret;
let origStripeConnectWebhookSecret;
let origStripePayoutWebhookSecret;
let origSmtpUser;
let origSmtpPass;
let origSmtpHost;
let origTwilioSid;
let origTwilioToken;
let origTwilioPhone;
let origMsg91Key;
let origAlertWebhookUrl;
let origConfigAlertWebhookUrl;
let origInstanceWebhookUrl;

// Saved originals for network transports
let origFetch = null;
let origHttpRequest = null;
let origHttpGet = null;
let origHttpsRequest = null;
let origHttpsGet = null;
let isGuardInstalled = false;

const activeSpies = [];
let activeBlockedRequests = [];

export const LOOPBACK_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1'
]);

export function isLoopback(hostname) {
  if (!hostname) return true; // Node defaults empty host to localhost
  const cleanHost = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return LOOPBACK_HOSTS.has(cleanHost) || cleanHost.endsWith('.localhost');
}

function extractHostAndPort(hostStr) {
  if (!hostStr) return { host: '', port: '' };
  // Check for IPv6 bracket notation e.g. [::1]:8080 or [::1]
  if (hostStr.startsWith('[')) {
    const closeBracketIdx = hostStr.indexOf(']');
    if (closeBracketIdx !== -1) {
      const host = hostStr.substring(0, closeBracketIdx + 1);
      let port = '';
      if (hostStr.length > closeBracketIdx + 1 && hostStr[closeBracketIdx + 1] === ':') {
        port = hostStr.substring(closeBracketIdx + 2);
      }
      return { host, port };
    }
  }
  const colons = hostStr.split(':');
  // If multiple colons without brackets, it's a bare IPv6 address (e.g. "::1")
  if (colons.length > 2) {
    return { host: hostStr, port: '' };
  }
  // Standard host:port e.g. localhost:3000 or 127.0.0.1:3000
  if (colons.length === 2) {
    return { host: colons[0], port: colons[1] };
  }
  return { host: hostStr, port: '' };
}

export function parseTarget(urlOrOptions, maybeOptions) {
  let hostname = '';
  let port = '';
  let protocol = '';
  let path = '';

  if (typeof urlOrOptions === 'string') {
    try {
      const parsed = new URL(urlOrOptions);
      hostname = parsed.hostname;
      port = parsed.port;
      protocol = parsed.protocol;
      path = parsed.pathname + parsed.search;
    } catch {
      const extracted = extractHostAndPort(urlOrOptions);
      hostname = extracted.host;
      port = extracted.port;
    }
  } else if (urlOrOptions instanceof URL) {
    hostname = urlOrOptions.hostname;
    port = urlOrOptions.port;
    protocol = urlOrOptions.protocol;
    path = urlOrOptions.pathname + urlOrOptions.search;
  } else if (urlOrOptions && typeof urlOrOptions === 'object') {
    if (urlOrOptions.hostname) {
      const extracted = extractHostAndPort(urlOrOptions.hostname);
      hostname = extracted.host;
      port = urlOrOptions.port || extracted.port || '';
    } else if (urlOrOptions.host) {
      const extracted = extractHostAndPort(urlOrOptions.host);
      hostname = extracted.host;
      port = urlOrOptions.port || extracted.port || '';
    } else {
      port = urlOrOptions.port || '';
    }
    protocol = urlOrOptions.protocol || '';
    path = urlOrOptions.path || '/';
  }

  if (maybeOptions && typeof maybeOptions === 'object') {
    if (maybeOptions.hostname) {
      const extracted = extractHostAndPort(maybeOptions.hostname);
      hostname = extracted.host;
      if (maybeOptions.port || extracted.port) port = maybeOptions.port || extracted.port;
    } else if (maybeOptions.host) {
      const extracted = extractHostAndPort(maybeOptions.host);
      hostname = extracted.host;
      if (maybeOptions.port || extracted.port) port = maybeOptions.port || extracted.port;
    }
    if (maybeOptions.port) port = maybeOptions.port;
    if (maybeOptions.path) path = maybeOptions.path;
    if (maybeOptions.protocol) protocol = maybeOptions.protocol;
  }

  if (!hostname && typeof urlOrOptions === 'object' && !(urlOrOptions instanceof URL)) {
    hostname = 'localhost';
  }

  return { hostname: (hostname || '').toLowerCase(), port: String(port || ''), protocol, path };
}

export class BlockedClientRequest extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.destroyed = false;
    this.aborted = false;
    this.headersSent = false;
    this.writable = true;

    const hostLabel = options.hostname || 'unknown';
    const portLabel = options.port ? `:${options.port}` : '';
    const pathLabel = options.path || '';
    const protoLabel = options.protocol || 'http:';
    const errMsg = `Outbound network egress blocked in test environment: ${protoLabel}//${hostLabel}${portLabel}${pathLabel}`;
    const err = new Error(errMsg);
    err.code = 'ENETWORK_BLOCKED';

    process.nextTick(() => {
      if (!this.destroyed && !this.aborted) {
        this.emit('error', err);
      }
    });
  }

  write(...args) {
    if (typeof args[args.length - 1] === 'function') {
      process.nextTick(args[args.length - 1]);
    }
    return true;
  }

  end(...args) {
    if (typeof args[0] === 'function') {
      process.nextTick(args[0]);
    } else if (typeof args[1] === 'function') {
      process.nextTick(args[1]);
    }
    return this;
  }

  abort() {
    this.aborted = true;
    this.emit('abort');
    return this;
  }

  destroy(err) {
    if (this.destroyed) return this;
    this.destroyed = true;
    if (err) {
      process.nextTick(() => this.emit('error', err));
    } else {
      this.emit('close');
    }
    return this;
  }

  setTimeout(ms, cb) {
    if (cb) setTimeout(cb, ms);
    return this;
  }

  setHeader() { return this; }
  getHeader() { return undefined; }
  getHeaders() { return {}; }
  getHeaderNames() { return []; }
  hasHeader() { return false; }
  removeHeader() { return this; }
  flushHeaders() { return this; }
  setNoDelay() { return this; }
  setSocketKeepAlive() { return this; }
  cork() { return this; }
  uncork() { return this; }
}

/**
 * Installs explicit network egress guard on fetch, http.request, and https.request.
 * Requests outside the loopback allowlist (localhost, 127.0.0.1, ::1, 0.0.0.0)
 * are rejected with ENETWORK_BLOCKED and recorded in the tracking array.
 *
 * @param {Array} [trackingArray] Optional array to record blocked requests
 */
export function installNetworkEgressGuard(trackingArray = null) {
  if (isGuardInstalled) {
    if (trackingArray) activeBlockedRequests = trackingArray;
    return;
  }

  activeBlockedRequests = trackingArray || [];
  origFetch = globalThis.fetch;
  origHttpRequest = http.request;
  origHttpGet = http.get;
  origHttpsRequest = https.request;
  origHttpsGet = https.get;

  // 1. Intercept globalThis.fetch
  globalThis.fetch = async (input, init) => {
    let urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input?.url || '';
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      parsed = null;
    }
    const hostname = (parsed ? parsed.hostname : '').toLowerCase();

    if (isLoopback(hostname)) {
      return origFetch.call(globalThis, input, init);
    }

    const blockedEntry = {
      type: 'fetch',
      url: urlStr,
      method: (init?.method || 'GET').toUpperCase(),
      hostname,
      timestamp: new Date()
    };
    activeBlockedRequests.push(blockedEntry);

    const err = new TypeError(`Outbound network egress blocked in test environment: ${urlStr}`);
    err.code = 'ENETWORK_BLOCKED';
    throw err;
  };

  // 2. Intercept http.request and http.get
  http.request = function (...args) {
    const target = parseTarget(args[0], args[1]);
    if (isLoopback(target.hostname)) {
      return origHttpRequest.apply(http, args);
    }

    const blockedEntry = {
      type: 'http',
      ...target,
      timestamp: new Date()
    };
    activeBlockedRequests.push(blockedEntry);

    return new BlockedClientRequest({ protocol: 'http:', ...target });
  };

  http.get = function (...args) {
    const req = http.request(...args);
    req.end();
    return req;
  };

  // 3. Intercept https.request and https.get
  https.request = function (...args) {
    const target = parseTarget(args[0], args[1]);
    if (isLoopback(target.hostname)) {
      return origHttpsRequest.apply(https, args);
    }

    const blockedEntry = {
      type: 'https',
      ...target,
      timestamp: new Date()
    };
    activeBlockedRequests.push(blockedEntry);

    return new BlockedClientRequest({ protocol: 'https:', ...target });
  };

  https.get = function (...args) {
    const req = https.request(...args);
    req.end();
    return req;
  };

  isGuardInstalled = true;
}

/**
 * Uninstalls network egress guard and restores native transports.
 */
export function uninstallNetworkEgressGuard() {
  if (!isGuardInstalled) return;

  if (origFetch) {
    globalThis.fetch = origFetch;
    origFetch = null;
  }
  if (origHttpRequest) {
    http.request = origHttpRequest;
    origHttpRequest = null;
  }
  if (origHttpGet) {
    http.get = origHttpGet;
    origHttpGet = null;
  }
  if (origHttpsRequest) {
    https.request = origHttpsRequest;
    origHttpsRequest = null;
  }
  if (origHttpsGet) {
    https.get = origHttpsGet;
    origHttpsGet = null;
  }

  isGuardInstalled = false;
  activeBlockedRequests = [];
}

/**
 * Returns whether the network egress guard is currently installed.
 */
export function isNetworkEgressGuardInstalled() {
  return isGuardInstalled;
}

/**
 * Returns current array of blocked network egress attempts.
 */
export function getBlockedRequests() {
  return activeBlockedRequests;
}

/**
 * Installs deterministic test guards and stubs for all external side effects.
 *
 * @returns {object} Dispatched side-effect tracking structures
 */
export function setupExternalServiceMocks() {
  const publishedEvents = [];
  const createdNotifications = [];
  const interceptedFiles = [];
  const interceptedWebhooks = [];
  const blockedRequests = [];

  // 1. Install explicit network egress guard
  installNetworkEgressGuard(blockedRequests);

  // 2. Strip all live third-party API credentials for the duration of the test
  origResendKey = config.RESEND_API_KEY;
  config.RESEND_API_KEY = '';
  delete process.env.RESEND_API_KEY;

  origSmtpUser = process.env.SMTP_USER;
  origSmtpPass = process.env.SMTP_PASS;
  origSmtpHost = process.env.SMTP_HOST;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.SMTP_HOST;

  origAwsKey = process.env.AWS_ACCESS_KEY_ID;
  origAwsSecret = process.env.AWS_SECRET_ACCESS_KEY;
  origAwsBucket = process.env.AWS_S3_BUCKET_NAME;
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.AWS_S3_BUCKET_NAME;

  origRazorpayKey = config.RAZORPAY_KEY_ID;
  origRazorpaySecret = config.RAZORPAY_KEY_SECRET;
  origRazorpayWebhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  config.RAZORPAY_KEY_ID = '';
  config.RAZORPAY_KEY_SECRET = '';
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  delete process.env.RAZORPAY_WEBHOOK_SECRET;

  origStripeKey = process.env.STRIPE_SECRET_KEY;
  origStripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  origStripeConnectWebhookSecret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  origStripePayoutWebhookSecret = process.env.STRIPE_PAYOUT_WEBHOOK_SECRET;
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  delete process.env.STRIPE_PAYOUT_WEBHOOK_SECRET;

  origTwilioSid = process.env.TWILIO_ACCOUNT_SID;
  origTwilioToken = process.env.TWILIO_AUTH_TOKEN;
  origTwilioPhone = process.env.TWILIO_PHONE_NUMBER;
  delete process.env.TWILIO_ACCOUNT_SID;
  delete process.env.TWILIO_AUTH_TOKEN;
  delete process.env.TWILIO_PHONE_NUMBER;

  origMsg91Key = process.env.MSG91_AUTH_KEY;
  delete process.env.MSG91_AUTH_KEY;

  // 3. Webhook protection: strip webhook URLs and spy on ProductionAlertService._sendWebhook
  origAlertWebhookUrl = process.env.SECURITY_ALERT_WEBHOOK_URL;
  origConfigAlertWebhookUrl = config.SECURITY_ALERT_WEBHOOK_URL;
  origInstanceWebhookUrl = productionAlertService.webhookUrl;
  delete process.env.SECURITY_ALERT_WEBHOOK_URL;
  if (config.SECURITY_ALERT_WEBHOOK_URL !== undefined) {
    config.SECURITY_ALERT_WEBHOOK_URL = '';
  }
  productionAlertService.webhookUrl = null;

  const webhookSpy = jest.spyOn(productionAlertService, '_sendWebhook').mockImplementation(async (alertEvent) => {
    interceptedWebhooks.push(alertEvent);
    return undefined;
  });
  activeSpies.push(webhookSpy);

  // 4. Platform Event Service Mock (in-memory tracking)
  const publishSpy = jest.spyOn(EventService, 'publish').mockImplementation(async (eventType, payload) => {
    const event = { _id: new mongoose.Types.ObjectId(), eventType, payload, timestamp: new Date() };
    publishedEvents.push(event);
    return event;
  });
  activeSpies.push(publishSpy);

  // 5. Notification creation mock (in-memory tracking)
  const notificationSpy = jest.spyOn(Notification, 'create').mockImplementation(async (data) => {
    const doc = {
      _id: new mongoose.Types.ObjectId(),
      ...data,
      createdAt: new Date(),
      save: jest.fn().mockResolvedValue(true)
    };
    createdNotifications.push(doc);
    return doc;
  });
  activeSpies.push(notificationSpy);

  // 6. FileMetadata creation mock (in-memory tracking, zero DB write)
  const fileMetadataSpy = jest.spyOn(FileMetadata, 'create').mockImplementation(async (data) => {
    const fileDoc = {
      _id: new mongoose.Types.ObjectId(),
      ...data,
      url: `/api/files/download/mock-${Date.now()}`,
      createdAt: new Date(),
      save: jest.fn().mockResolvedValue(true)
    };
    interceptedFiles.push(fileDoc);
    return fileDoc;
  });
  activeSpies.push(fileMetadataSpy);

  // 7. Intercept fs.promises.writeFile to prevent unmanaged invoice PDF disk writes
  const origWriteFile = fs.promises.writeFile;
  const writeFileSpy = jest.spyOn(fs.promises, 'writeFile').mockImplementation(async (filePath, data, ...rest) => {
    if (typeof filePath === 'string' && (filePath.includes('invoices') || filePath.includes('uploads'))) {
      interceptedFiles.push({ path: filePath, size: data ? data.length : 0 });
      return undefined;
    }
    return origWriteFile.call(fs.promises, filePath, data, ...rest);
  });
  activeSpies.push(writeFileSpy);

  return {
    publishedEvents,
    createdNotifications,
    interceptedFiles,
    interceptedWebhooks,
    blockedRequests,
    spies: {
      publishSpy,
      notificationSpy,
      fileMetadataSpy,
      writeFileSpy,
      webhookSpy
    }
  };
}

/**
 * Restores original configuration, network transports, and spies.
 */
export function restoreExternalServiceMocks() {
  while (activeSpies.length > 0) {
    const spy = activeSpies.pop();
    if (spy && typeof spy.mockRestore === 'function') {
      spy.mockRestore();
    }
  }

  // Restore credentials
  if (origResendKey !== undefined) config.RESEND_API_KEY = origResendKey;
  if (origSmtpUser !== undefined) process.env.SMTP_USER = origSmtpUser;
  if (origSmtpPass !== undefined) process.env.SMTP_PASS = origSmtpPass;
  if (origSmtpHost !== undefined) process.env.SMTP_HOST = origSmtpHost;
  if (origAwsKey !== undefined) process.env.AWS_ACCESS_KEY_ID = origAwsKey;
  if (origAwsSecret !== undefined) process.env.AWS_SECRET_ACCESS_KEY = origAwsSecret;
  if (origAwsBucket !== undefined) process.env.AWS_S3_BUCKET_NAME = origAwsBucket;
  if (origRazorpayKey !== undefined) config.RAZORPAY_KEY_ID = origRazorpayKey;
  if (origRazorpaySecret !== undefined) config.RAZORPAY_KEY_SECRET = origRazorpaySecret;
  if (origRazorpayWebhookSecret !== undefined) process.env.RAZORPAY_WEBHOOK_SECRET = origRazorpayWebhookSecret;
  if (origStripeKey !== undefined) process.env.STRIPE_SECRET_KEY = origStripeKey;
  if (origStripeWebhookSecret !== undefined) process.env.STRIPE_WEBHOOK_SECRET = origStripeWebhookSecret;
  if (origStripeConnectWebhookSecret !== undefined) process.env.STRIPE_CONNECT_WEBHOOK_SECRET = origStripeConnectWebhookSecret;
  if (origStripePayoutWebhookSecret !== undefined) process.env.STRIPE_PAYOUT_WEBHOOK_SECRET = origStripePayoutWebhookSecret;
  if (origTwilioSid !== undefined) process.env.TWILIO_ACCOUNT_SID = origTwilioSid;
  if (origTwilioToken !== undefined) process.env.TWILIO_AUTH_TOKEN = origTwilioToken;
  if (origTwilioPhone !== undefined) process.env.TWILIO_PHONE_NUMBER = origTwilioPhone;
  if (origMsg91Key !== undefined) process.env.MSG91_AUTH_KEY = origMsg91Key;

  // Restore webhook configuration
  if (origAlertWebhookUrl !== undefined) process.env.SECURITY_ALERT_WEBHOOK_URL = origAlertWebhookUrl;
  if (origConfigAlertWebhookUrl !== undefined) config.SECURITY_ALERT_WEBHOOK_URL = origConfigAlertWebhookUrl;
  if (origInstanceWebhookUrl !== undefined) productionAlertService.webhookUrl = origInstanceWebhookUrl;

  // Uninstall network egress guard
  uninstallNetworkEgressGuard();
}
