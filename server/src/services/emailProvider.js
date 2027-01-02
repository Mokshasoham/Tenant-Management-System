import { Resend } from 'resend';
import config from '../config/config.js';
import logger from '../utils/logger.js';
import fs from 'fs/promises';

let resendClient = null;
let resendClientApiKey = null;

const EMAIL_FORMAT_REGEX = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export const STANDARD_EMAIL_FORMAT_REGEX =
  /^[a-zA-Z0-9]+(?:[._+-][a-zA-Z0-9]+)*@(?:[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*\.)+[a-zA-Z]{2,}$/;

export const isValidEmailAddress = (rawEmail) => {
  if (typeof rawEmail !== 'string') return false;
  const trimmed = rawEmail.trim();
  if (!trimmed || trimmed.length > 254) return false;
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0 || atIdx > 64) return false;
  return STANDARD_EMAIL_FORMAT_REGEX.test(trimmed);
};

const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  'yourdomain.com',
  'localhost',
  'invalid',
]);

export const parseEmailAddressSpec = (rawValue, { strictTld = true } = {}) => {
  if (typeof rawValue !== 'string') {
    return { valid: false, email: '', raw: '' };
  }

  // Reject CRLF, NUL, other ASCII control characters, and multi-recipient delimiters upfront
  if (/[\x00-\x1f\x7f,;]/.test(rawValue)) {
    return { valid: false, email: '', raw: '' };
  }

  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { valid: false, email: '', raw: '' };
  }

  const firstLt = trimmed.indexOf('<');
  const lastLt = trimmed.lastIndexOf('<');
  const firstGt = trimmed.indexOf('>');
  const lastGt = trimmed.lastIndexOf('>');

  let email = trimmed;
  if (firstLt !== -1 || firstGt !== -1) {
    // Require a single balanced <email> segment terminating the address specification
    if (
      firstLt === -1 ||
      firstGt === -1 ||
      firstLt !== lastLt ||
      firstGt !== lastGt ||
      firstGt !== trimmed.length - 1 ||
      firstGt <= firstLt + 1
    ) {
      return { valid: false, email: '', raw: '' };
    }

    const displayName = trimmed.slice(0, firstLt).trim();
    // Prevent spoofed email addresses inside display-name text (e.g. "evil@a.com <ok@b.com>")
    if (displayName.includes('@')) {
      return { valid: false, email: '', raw: '' };
    }

    email = trimmed.slice(firstLt + 1, firstGt).trim();
  }

  if (!email || /\s/.test(email)) {
    return { valid: false, email: '', raw: '' };
  }

  const validEmail = strictTld ? isValidEmailAddress(email) : EMAIL_FORMAT_REGEX.test(email);
  if (!validEmail) {
    return { valid: false, email: '', raw: '' };
  }

  return {
    valid: true,
    email: email.toLowerCase(),
    raw: trimmed,
  };
};

/**
 * Extracts raw email address from either "email@domain" or "Display Name <email@domain>".
 */
export const extractEmailAddress = (rawValue) => {
  if (!rawValue || typeof rawValue !== 'string') return '';
  const parsed = parseEmailAddressSpec(rawValue, { strictTld: false });
  if (parsed.valid) {
    return parsed.email;
  }
  const trimmed = rawValue.trim();
  if (!trimmed) return '';
  const match = trimmed.match(/<([^<>]+)>/);
  return (match ? match[1] : trimmed).trim();
};

/**
 * Formats the outgoing From header without double-wrapping existing display names.
 */
export const formatFromAddress = (rawFrom) => {
  const trimmed = typeof rawFrom === 'string' ? rawFrom.trim() : '';
  if (!trimmed) return '';
  if (/<[^<>]+>/.test(trimmed)) {
    return trimmed;
  }
  return `TMS Platform <${trimmed}>`;
};

const maskEmailToken = (token) => {
  const clean = String(token ?? '').trim();
  const firstAt = clean.indexOf('@');
  const lastAt = clean.lastIndexOf('@');
  if (firstAt <= 1 || firstAt !== lastAt) return '***';
  return `${clean.slice(0, 2)}***${clean.slice(firstAt)}`;
};

const maskSingleEmail = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw) return '***';
  const emailMatches = raw.match(/[^\s,;<>()[\]"'`\r\n]+@[^\s,;<>()[\]"'`\r\n]+/g);
  if (emailMatches && emailMatches.length > 0) {
    return emailMatches.map(maskEmailToken).join(', ');
  }
  return '***';
};

/**
 * Masks email addresses in logs so recipient PII is minimized while retaining diagnostics.
 */
export const maskEmailForLog = (rawEmail) => {
  if (!rawEmail) return 'unknown';
  const items = (Array.isArray(rawEmail) ? rawEmail : [rawEmail])
    .flatMap((item) => String(item ?? '').split(/[,;]+/))
    .map((part) => part.trim())
    .filter(Boolean);

  if (items.length === 0) return 'unknown';
  return items.map(maskSingleEmail).join(', ');
};

/**
 * Normalizes Gmail/Googlemail addresses by stripping dots in the local part and
 * unifying googlemail.com -> gmail.com while preserving +subaddress tags and
 * leaving all non-Gmail domains exact lowercase.
 */
export const canonicalizeGmailAddress = (rawEmail) => {
  const trimmedLower = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  const atIdx = trimmedLower.lastIndexOf('@');
  if (atIdx <= 0) return trimmedLower;

  const local = trimmedLower.slice(0, atIdx);
  const domain = trimmedLower.slice(atIdx + 1);
  if (domain !== 'gmail.com' && domain !== 'googlemail.com') {
    return trimmedLower;
  }

  return `${local.replace(/\./g, '')}@gmail.com`;
};

/**
 * Builds a deterministic, ReDoS-safe MongoDB filter matching dot variants across
 * gmail.com and googlemail.com for an email address (returns null for non-Gmail).
 */
export const buildCanonicalGmailFilter = (rawEmail) => {
  const trimmedLower = String(rawEmail || '').trim().toLowerCase();
  const atIdx = trimmedLower.lastIndexOf('@');
  if (atIdx <= 0) return null;

  const local = trimmedLower.slice(0, atIdx);
  const domain = trimmedLower.slice(atIdx + 1);
  if (domain !== 'gmail.com' && domain !== 'googlemail.com') {
    return null;
  }

  const dotlessLocal = local.replace(/\./g, '');
  if (dotlessLocal && dotlessLocal.length <= 64 && /^[a-z0-9+_-]+$/.test(dotlessLocal)) {
    const dotFlexibleLocal = Array.from(dotlessLocal)
      .map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\.?');
    return {
      email: {
        $regex: new RegExp(`^${dotFlexibleLocal}@(?:gmail|googlemail)\\.com$`),
      },
    };
  }

  const candidates = Array.from(new Set([
    trimmedLower,
    `${local}@gmail.com`,
    `${local}@googlemail.com`,
    `${dotlessLocal}@gmail.com`,
    `${dotlessLocal}@googlemail.com`,
  ]));
  return { email: { $in: candidates } };
};

export const getEmailRuntimeEnv = (options = {}) => {
  const nodeEnv = String(options.nodeEnv ?? process.env.NODE_ENV ?? config.NODE_ENV ?? '').trim().toLowerCase();
  const rawExplicitAppEnv = options.appEnv !== undefined ? options.appEnv : process.env.APP_ENV;
  const explicitAppEnv = typeof rawExplicitAppEnv === 'string' ? rawExplicitAppEnv.trim().toLowerCase() : '';
  const appEnv = String(options.appEnv ?? process.env.APP_ENV ?? config.APP_ENV ?? nodeEnv).trim().toLowerCase();
  const isStrictEnv = nodeEnv === 'production' || appEnv === 'staging';
  const isExplicitStaging = explicitAppEnv === 'staging';
  return { nodeEnv, appEnv, explicitAppEnv, isStrictEnv, isExplicitStaging };
};

/**
 * Evaluates whether staging-only Resend sandbox testing mode is explicitly opted in.
 * Fail-closed: strictly requires positive identification APP_ENV=staging AND
 * RESEND_ALLOW_SANDBOX_SENDER=true. Never enabled in production or uncertain environments.
 */
export const getStagingResendSandboxState = (options = {}) => {
  const { nodeEnv, explicitAppEnv, isExplicitStaging } = getEmailRuntimeEnv(options);
  const rawFlag =
    options.allowSandboxSender !== undefined
      ? options.allowSandboxSender
      : process.env.RESEND_ALLOW_SANDBOX_SENDER;
  const sandboxFlagRequested = String(rawFlag ?? '').trim().toLowerCase() === 'true';

  if (!isExplicitStaging || explicitAppEnv === 'production' || !sandboxFlagRequested) {
    return {
      enabled: false,
      isExplicitStaging,
      sandboxFlagRequested,
      blockedByEnv: sandboxFlagRequested && (!isExplicitStaging || explicitAppEnv === 'production' || nodeEnv === 'production'),
      valid: true,
      code: 'SANDBOX_DISABLED',
      reason: null,
      approvedRecipient: '',
    };
  }

  const rawTestRecipient =
    options.testRecipientEmail !== undefined
      ? options.testRecipientEmail
      : process.env.RESEND_TEST_RECIPIENT_EMAIL;
  const normalizedRecipient =
    typeof rawTestRecipient === 'string' ? rawTestRecipient.trim().toLowerCase() : '';

  if (!normalizedRecipient || !isValidEmailAddress(normalizedRecipient)) {
    return {
      enabled: true,
      isExplicitStaging: true,
      sandboxFlagRequested: true,
      blockedByEnv: false,
      valid: false,
      code: 'EMAIL_SANDBOX_RECIPIENT_MISSING',
      reason:
        'RESEND_TEST_RECIPIENT_EMAIL must be configured with a valid approved Resend recipient email when RESEND_ALLOW_SANDBOX_SENDER=true in staging.',
      approvedRecipient: '',
    };
  }

  return {
    enabled: true,
    isExplicitStaging: true,
    sandboxFlagRequested: true,
    blockedByEnv: false,
    valid: true,
    code: 'OK',
    reason: null,
    approvedRecipient: normalizedRecipient,
  };
};

/**
 * Enforces exact normalized recipient allowlisting whenever staging sandbox mode
 * (or onboarding@resend.dev sandbox sender) is active. Never logs or discloses the allowlisted email.
 */
export const validateSandboxRecipientPolicy = (to, options = {}) => {
  const sandboxState = getStagingResendSandboxState(options);
  const rawFrom =
    options.from !== undefined
      ? options.from
      : (process.env.EMAIL_FROM !== undefined ? process.env.EMAIL_FROM : config.EMAIL_FROM);
  const fromEmail = extractEmailAddress(rawFrom).toLowerCase();
  const usesResendSandboxSender = fromEmail === 'onboarding@resend.dev' || fromEmail.endsWith('@resend.dev');

  if (!sandboxState.enabled && !usesResendSandboxSender) {
    return { allowed: true, sandboxMode: false, code: 'OK', reason: null };
  }

  if (!sandboxState.enabled) {
    return {
      allowed: false,
      sandboxMode: false,
      code: 'EMAIL_SENDER_UNVERIFIED',
      statusCode: 503,
      reason:
        'EMAIL_FROM cannot use Resend sandbox sender (onboarding@resend.dev) unless RESEND_ALLOW_SANDBOX_SENDER=true in an explicitly identified staging environment.',
    };
  }

  if (!sandboxState.valid) {
    return {
      allowed: false,
      sandboxMode: true,
      code: sandboxState.code,
      statusCode: 503,
      reason: sandboxState.reason,
    };
  }

  const rawRecipients = Array.isArray(to) ? to : [to];
  if (rawRecipients.length === 0) {
    return {
      allowed: false,
      sandboxMode: true,
      code: 'EMAIL_SANDBOX_RECIPIENT_RESTRICTED',
      statusCode: 503,
      reason: 'Outbound email in staging sandbox mode requires an approved test recipient.',
      normalizedRecipients: [],
    };
  }

  const normalizedRecipients = [];
  for (const entry of rawRecipients) {
    const parsedEntry = parseEmailAddressSpec(entry, { strictTld: true });
    if (!parsedEntry.valid || parsedEntry.email !== sandboxState.approvedRecipient) {
      return {
        allowed: false,
        sandboxMode: true,
        code: 'EMAIL_SANDBOX_RECIPIENT_RESTRICTED',
        statusCode: 503,
        reason: 'Outbound email in staging sandbox mode is restricted to the configured approved test recipient.',
        normalizedRecipients: [],
      };
    }
    normalizedRecipients.push(parsedEntry.email);
  }

  return {
    allowed: true,
    sandboxMode: true,
    code: 'OK',
    reason: null,
    normalizedRecipients,
  };
};

const getResendApiKey = () => {
  const raw = process.env.RESEND_API_KEY !== undefined ? process.env.RESEND_API_KEY : config.RESEND_API_KEY;
  return typeof raw === 'string' ? raw.trim() : '';
};

/**
 * Validates configured sender (EMAIL_FROM) and optional reply-to (EMAIL_REPLY_TO).
 */
export const validateEmailSenderConfig = (options = {}) => {
  const sandboxState = getStagingResendSandboxState(options);

  const rawFrom = options.from !== undefined
    ? options.from
    : (process.env.EMAIL_FROM !== undefined ? process.env.EMAIL_FROM : config.EMAIL_FROM);
  const parsedFrom = parseEmailAddressSpec(rawFrom, { strictTld: false });
  const fromEmail = parsedFrom.valid ? parsedFrom.email : extractEmailAddress(rawFrom);

  const rawReplyTo = options.replyTo !== undefined
    ? options.replyTo
    : (process.env.EMAIL_REPLY_TO !== undefined ? process.env.EMAIL_REPLY_TO : config.EMAIL_REPLY_TO);
  const parsedReplyTo = parseEmailAddressSpec(rawReplyTo, { strictTld: false });
  const replyToEmail = parsedReplyTo.valid ? parsedReplyTo.email : '';
  const replyToDomain = replyToEmail.includes('@') ? replyToEmail.split('@')[1].toLowerCase() : '';
  const validReplyTo =
    parsedReplyTo.valid &&
    replyToEmail &&
    !PLACEHOLDER_EMAIL_DOMAINS.has(replyToDomain)
      ? (/<[^<>]+>/.test(parsedReplyTo.raw) ? parsedReplyTo.raw : replyToEmail)
      : null;

  if (!rawFrom || !String(rawFrom).trim()) {
    return {
      valid: false,
      code: 'EMAIL_SENDER_MISSING',
      reason: 'EMAIL_FROM is not configured. A valid sender email from a verified Resend domain is required.',
      fromHeader: '',
      fromEmail: '',
      domain: '',
      replyTo: validReplyTo,
      sandboxMode: sandboxState.enabled,
    };
  }

  if (!parsedFrom.valid) {
    return {
      valid: false,
      code: 'EMAIL_SENDER_INVALID',
      reason: 'EMAIL_FROM is not a valid email address.',
      fromHeader: '',
      fromEmail,
      domain: '',
      replyTo: validReplyTo,
      sandboxMode: sandboxState.enabled,
    };
  }

  const domain = fromEmail.split('@')[1].toLowerCase();

  if (PLACEHOLDER_EMAIL_DOMAINS.has(domain)) {
    return {
      valid: false,
      code: 'EMAIL_SENDER_PLACEHOLDER',
      reason: `EMAIL_FROM uses placeholder domain "${domain}". Configure a verified sender domain.`,
      fromHeader: '',
      fromEmail,
      domain,
      replyTo: validReplyTo,
      sandboxMode: sandboxState.enabled,
    };
  }

  const isExactSandboxSender = fromEmail.toLowerCase() === 'onboarding@resend.dev';
  if (domain === 'resend.dev') {
    if (!isExactSandboxSender || !sandboxState.enabled) {
      return {
        valid: false,
        code: 'EMAIL_SENDER_UNVERIFIED',
        reason:
          'EMAIL_FROM cannot use Resend sandbox sender (onboarding@resend.dev) unless RESEND_ALLOW_SANDBOX_SENDER=true in an explicitly identified staging environment. Configure a verified Resend sender domain.',
        fromHeader: '',
        fromEmail,
        domain,
        replyTo: validReplyTo,
        sandboxMode: false,
      };
    }
  }

  if (sandboxState.enabled && !sandboxState.valid) {
    return {
      valid: false,
      code: sandboxState.code,
      reason: sandboxState.reason,
      fromHeader: '',
      fromEmail,
      domain,
      replyTo: validReplyTo,
      sandboxMode: true,
    };
  }

  return {
    valid: true,
    code: 'OK',
    reason: null,
    fromHeader: formatFromAddress(String(rawFrom).trim()),
    fromEmail,
    domain,
    replyTo: validReplyTo,
    sandboxMode: sandboxState.enabled,
  };
};

/**
 * Checks whether transactional email delivery can run in the active environment.
 */
export const isEmailDeliveryConfigured = (options = {}) => {
  const apiKey = getResendApiKey();
  const { nodeEnv, appEnv, isStrictEnv } = getEmailRuntimeEnv(options);
  const isSimulationPermitted = !isStrictEnv || process.env.ALLOW_EMAIL_SIMULATION === 'true';

  if (!apiKey) {
    if (!isSimulationPermitted) {
      return {
        ready: false,
        simulated: false,
        code: 'EMAIL_PROVIDER_MISSING',
        reason: 'Email delivery failed: RESEND_API_KEY is not configured in production environment. Transactional email refused.',
      };
    }
    return { ready: true, simulated: true, code: 'SIMULATION', reason: null };
  }

  const senderCheck = validateEmailSenderConfig(options);
  if (!senderCheck.valid) {
    return {
      ready: false,
      simulated: false,
      code: senderCheck.code,
      reason: senderCheck.reason,
      sandboxMode: Boolean(senderCheck.sandboxMode),
    };
  }

  return {
    ready: true,
    simulated: false,
    code: 'OK',
    reason: null,
    sandboxMode: Boolean(senderCheck.sandboxMode),
  };
};

/**
 * Resets the cached Resend client instance (useful for testing)
 */
export const resetResendClient = () => {
  resendClient = null;
  resendClientApiKey = null;
};

/**
 * Returns structured health diagnostic information for email service
 */
export const getEmailServiceHealth = (options = {}) => {
  const apiKey = getResendApiKey();
  const { nodeEnv, appEnv, isStrictEnv } = getEmailRuntimeEnv(options);

  if (!apiKey) {
    return {
      status: isStrictEnv ? 'DOWN' : 'SIMULATION',
      configured: false,
      senderConfigured: false,
      provider: 'none',
      isProduction: isStrictEnv,
      appEnv,
      message: isStrictEnv
        ? 'RESEND_API_KEY is missing in staging/production.'
        : 'Operating in email simulation mode (development/test).'
    };
  }

  const senderCheck = validateEmailSenderConfig(options);

  return {
    status: 'UP',
    configured: true,
    senderConfigured: senderCheck.valid,
    senderCode: senderCheck.code,
    senderDomain: senderCheck.domain || null,
    sandboxMode: Boolean(senderCheck.sandboxMode),
    replyToConfigured: Boolean(senderCheck.replyTo),
    provider: 'resend',
    isProduction: isStrictEnv,
    appEnv,
    message: senderCheck.valid
      ? (senderCheck.sandboxMode
          ? 'Resend API client configured in staging sandbox mode with test-recipient allowlist.'
          : 'Resend API client and verified sender are configured.')
      : `Resend API client is configured, but sender configuration requires attention: ${senderCheck.reason}`
  };
};

/**
 * Lazy initialization of the Resend SDK Client to avoid crashing at module import time
 */
const getResendClient = () => {
  const apiKey = getResendApiKey();

  if (!apiKey) {
    const { isStrictEnv } = getEmailRuntimeEnv();
    if (!isStrictEnv) {
      logger.warn('Email Service: RESEND_API_KEY is not defined. Operating in EMAIL SIMULATION mode.');
    } else {
      logger.error('Email Service: RESEND_API_KEY is not configured in production environment.');
    }
    return null;
  }

  if (resendClient && resendClientApiKey === apiKey) {
    return resendClient;
  }

  try {
    resendClient = new Resend(apiKey);
    resendClientApiKey = apiKey;
    return resendClient;
  } catch (err) {
    logger.error('Failed to initialize Resend client:', { message: err?.message || 'Unknown error' });
    return null;
  }
};

/**
 * Explicit email service verification called during server startup bootstrap
 */
export const verifyEmailConfiguration = () => {
  const apiKey = getResendApiKey();
  const { nodeEnv, appEnv, isStrictEnv } = getEmailRuntimeEnv();
  if (!apiKey) {
    if (isStrictEnv) {
      logger.error('CRITICAL: Email Service: RESEND_API_KEY is missing in production/staging. Transactional email delivery will fail closed.');
    } else {
      logger.warn('Email Service: RESEND_API_KEY is missing. Operating in EMAIL SIMULATION mode.');
    }
    return;
  }

  const senderCheck = validateEmailSenderConfig({ nodeEnv, appEnv: process.env.APP_ENV });
  if (!senderCheck.valid) {
    logger.error(`Email Service configuration error [${senderCheck.code}]: ${senderCheck.reason}`);
    return;
  }

  logger.info(
    senderCheck.sandboxMode
      ? `Email Service: Resend API configured in staging sandbox mode (${senderCheck.domain}) with restricted recipient allowlist.`
      : `Email Service: Resend API and sender (${senderCheck.domain}) configured successfully.`
  );
};

/**
 * Sends an email using the Resend SDK.
 * Handles dynamic conversion of local file paths to raw Buffers.
 */
export const sendEmailMessage = async ({ to, subject, html, text, attachments = [] }) => {
  const client = getResendClient();
  const { nodeEnv, appEnv, isStrictEnv } = getEmailRuntimeEnv();
  const isSimulationPermitted = !isStrictEnv || process.env.ALLOW_EMAIL_SIMULATION === 'true';

  // In production or staging, refuse to simulate success if provider is unconfigured
  if (!client) {
    if (!isSimulationPermitted) {
      const err = new Error('Email delivery failed: RESEND_API_KEY is not configured in production environment. Transactional email refused.');
      err.code = 'EMAIL_PROVIDER_MISSING';
      err.statusCode = 503;
      logger.error(`[EmailProvider] ${err.message}`);
      throw err;
    }

    // Recipient addresses, verification links, and message bodies can contain sensitive data.
    // In simulation mode, log only the absence of configuration and never log message content.
    logger.warn('Email delivery skipped: RESEND_API_KEY is not configured; recipient and content omitted from logs.');
    return { id: 'simulated-email-id', simulated: true };
  }

  const senderCheck = validateEmailSenderConfig();
  if (!senderCheck.valid) {
    const err = new Error(`Email sender configuration error: ${senderCheck.reason}`);
    err.code = senderCheck.code;
    err.statusCode = 503;
    logger.error(`[EmailProvider] ${err.message}`);
    throw err;
  }

  const recipientCheck = validateSandboxRecipientPolicy(to);
  if (!recipientCheck.allowed) {
    const recipientErr = new Error(recipientCheck.reason);
    recipientErr.code = recipientCheck.code;
    recipientErr.statusCode = recipientCheck.statusCode || 503;
    logger.error(`[EmailProvider] Blocked outbound email to ${maskEmailForLog(to)} [${recipientCheck.code}]: ${recipientCheck.reason}`);
    throw recipientErr;
  }

  try {
    // Process attachments: Read local files as Buffers or pass URL paths
    const processedAttachments = await Promise.all(
      attachments.map(async (att) => {
        if (att.path && (att.path.startsWith('http://') || att.path.startsWith('https://'))) {
          return {
            filename: att.filename,
            path: att.path,
          };
        } else if (att.path) {
          const fileBuffer = await fs.readFile(att.path);
          return {
            filename: att.filename,
            content: fileBuffer, // Resend Node SDK accepts raw Buffers
          };
        } else if (att.content) {
          return {
            filename: att.filename,
            content: att.content,
          };
        }
        return att;
      })
    );

    const outboundRecipients = recipientCheck.sandboxMode && recipientCheck.normalizedRecipients?.length
      ? recipientCheck.normalizedRecipients
      : (Array.isArray(to) ? to : [to]);

    const maskedRecipient = maskEmailForLog(outboundRecipients);
    logger.info(`Sending email to ${maskedRecipient} via Resend from domain ${senderCheck.domain}...`);
    const emailPayload = {
      from: senderCheck.fromHeader,
      to: outboundRecipients,
      subject,
    };

    if (senderCheck.replyTo) {
      emailPayload.replyTo = senderCheck.replyTo;
    }
    if (html) emailPayload.html = html;
    if (text) emailPayload.text = text;
    if (processedAttachments.length > 0) emailPayload.attachments = processedAttachments;

    const response = await client.emails.send(emailPayload);

    // Verify error format of the installed Resend SDK version dynamically
    if (!response || response.error) {
      const apiErr = response?.error || {};
      logger.error(`Resend SDK returned an error while sending to ${maskedRecipient}:`, {
        message: apiErr.message || 'Empty response from Resend',
        name: apiErr.name || 'RESEND_API_ERROR',
        statusCode: apiErr.statusCode || 502,
      });
      const deliveryErr = new Error(apiErr.message || 'Resend SDK email delivery failed.');
      deliveryErr.code = apiErr.name || 'RESEND_API_ERROR';
      deliveryErr.statusCode = apiErr.statusCode || 502;
      throw deliveryErr;
    }

    const messageId = response.data?.id;
    if (!messageId) {
      const missingIdErr = new Error('Resend SDK did not return a delivery message ID.');
      missingIdErr.code = 'RESEND_INVALID_RESPONSE';
      missingIdErr.statusCode = 502;
      throw missingIdErr;
    }

    logger.info(`Email sent successfully via Resend. Message ID: ${messageId}`);
    return response.data;
  } catch (error) {
    logger.error(`Error sending email to ${maskEmailForLog(to)} via Resend:`, {
      name: error?.name || 'Error',
      code: error?.code || null,
      statusCode: error?.statusCode || null,
      message: error?.message || 'Unknown email delivery error',
    });
    throw error;
  }
};
