/**
 * server/src/modules/reminders/providers/ResendProvider.js
 *
 * Production Email Driver using Resend API SDK with timeout guard and structured telemetry.
 */

import { Resend } from 'resend';
import { IEmailProvider, createDeliveryResult } from './IEmailProvider.js';
import config from '../../../config/config.js';
import logger from '../../../platform/logging/logger.js';
import { validateEmailSenderConfig, validateSandboxRecipientPolicy, maskEmailForLog } from '../../../services/emailProvider.js';

const DEFAULT_TIMEOUT_MS = 15000; // 15s timeout for Resend API calls

export class ResendProvider extends IEmailProvider {
  constructor(options = {}) {
    super('resend');
    this.hasCustomApiKey = options.apiKey !== undefined;
    this.hasCustomFromAddress = options.fromAddress !== undefined;
    this.hasCustomReplyTo = options.replyToAddress !== undefined;
    this.apiKey = options.apiKey !== undefined
      ? options.apiKey
      : (process.env.RESEND_API_KEY !== undefined ? process.env.RESEND_API_KEY : config.RESEND_API_KEY);
    this.fromAddress = options.fromAddress !== undefined
      ? options.fromAddress
      : (process.env.EMAIL_FROM !== undefined ? process.env.EMAIL_FROM : (config.EMAIL_FROM || ''));
    this.replyToAddress = options.replyToAddress !== undefined
      ? options.replyToAddress
      : (process.env.EMAIL_REPLY_TO !== undefined ? process.env.EMAIL_REPLY_TO : (config.EMAIL_REPLY_TO || ''));
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;

    this.cachedApiKey = this.apiKey || null;
    this.client = this.apiKey ? new Resend(this.apiKey) : null;
  }

  getClient() {
    const activeApiKey = this.hasCustomApiKey
      ? this.apiKey
      : (process.env.RESEND_API_KEY !== undefined ? process.env.RESEND_API_KEY : config.RESEND_API_KEY);
    const trimmedKey = typeof activeApiKey === 'string' ? activeApiKey.trim() : '';
    if (!trimmedKey) {
      return { client: null, apiKey: '' };
    }
    if (!this.client || this.cachedApiKey !== trimmedKey) {
      this.client = new Resend(trimmedKey);
      this.cachedApiKey = trimmedKey;
    }
    return { client: this.client, apiKey: trimmedKey };
  }

  async send(options = {}) {
    const startTime = Date.now();
    const { to, subject, html, text, attachments = [], metadata = {} } = options;

    const { client, apiKey } = this.getClient();
    if (!client || !apiKey) {
      return createDeliveryResult({
        success: false,
        provider: this.name,
        latencyMs: Date.now() - startTime,
        error: {
          code: 'MISSING_CONFIG',
          message: 'Resend API key is not configured in the environment.'
        }
      });
    }

    const fromValue = this.hasCustomFromAddress
      ? this.fromAddress
      : (process.env.EMAIL_FROM !== undefined ? process.env.EMAIL_FROM : (config.EMAIL_FROM || ''));
    const replyToValue = this.hasCustomReplyTo
      ? this.replyToAddress
      : (process.env.EMAIL_REPLY_TO !== undefined ? process.env.EMAIL_REPLY_TO : (config.EMAIL_REPLY_TO || ''));

    const senderCheck = validateEmailSenderConfig({
      from: fromValue,
      replyTo: replyToValue,
      nodeEnv: process.env.NODE_ENV,
      appEnv: process.env.APP_ENV,
    });
    if (!senderCheck.valid) {
      return createDeliveryResult({
        success: false,
        provider: this.name,
        latencyMs: Date.now() - startTime,
        error: {
          code: senderCheck.code,
          message: senderCheck.reason
        }
      });
    }

    const recipientCheck = validateSandboxRecipientPolicy(to, {
      from: fromValue,
      nodeEnv: process.env.NODE_ENV,
      appEnv: process.env.APP_ENV,
    });
    if (!recipientCheck.allowed) {
      logger.warn(`[ResendProvider] Blocked outbound email to ${maskEmailForLog(to)} [${recipientCheck.code}]`);
      return createDeliveryResult({
        success: false,
        provider: this.name,
        latencyMs: Date.now() - startTime,
        error: {
          code: recipientCheck.code,
          message: recipientCheck.reason
        }
      });
    }

    const recipientArr = Array.isArray(to) ? to : [to];
    const outboundRecipients = recipientCheck.sandboxMode && recipientCheck.normalizedRecipients?.length
      ? recipientCheck.normalizedRecipients
      : recipientArr;
    const maskedRecipients = maskEmailForLog(outboundRecipients);

    const payload = {
      from: senderCheck.fromHeader,
      to: outboundRecipients,
      subject,
      ...(senderCheck.replyTo && { replyTo: senderCheck.replyTo }),
      ...(html && { html }),
      ...(text && { text }),
      ...(attachments.length > 0 && { attachments }),
      headers: {
        'X-Reminder-Id': metadata.reminderId || '',
        'X-Correlation-Id': metadata.correlationId || metadata.requestId || ''
      }
    };

    logger.info(`[ResendProvider] Sending email to ${maskedRecipients}`, {
      subject,
      attachmentCount: attachments.length,
      correlationId: metadata.correlationId || metadata.reminderId || null
    });

    let timeoutId;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`Resend provider request timed out after ${this.timeoutMs}ms`));
        }, this.timeoutMs);
      });

      const response = await Promise.race([
        client.emails.send(payload),
        timeoutPromise
      ]);

      clearTimeout(timeoutId);

      const latencyMs = Date.now() - startTime;

      if (!response || response.error) {
        const apiErr = response?.error || {};
        logger.error(`[ResendProvider] Resend API error sending to ${maskedRecipients}:`, apiErr.message || 'Unknown error');
        return createDeliveryResult({
          success: false,
          provider: this.name,
          latencyMs,
          error: {
            code: apiErr.name || 'RESEND_API_ERROR',
            message: apiErr.message || 'Resend delivery failed'
          }
        });
      }

      const messageId = response.data?.id;
      if (!messageId) {
        logger.error(`[ResendProvider] Missing Resend delivery message ID sending to ${maskedRecipients}`);
        return createDeliveryResult({
          success: false,
          provider: this.name,
          latencyMs,
          error: {
            code: 'RESEND_INVALID_RESPONSE',
            message: 'Resend SDK did not return a delivery message ID.'
          }
        });
      }
      logger.info(`[ResendProvider] Successfully sent email via Resend. ID: ${messageId} (${latencyMs}ms)`);

      return createDeliveryResult({
        success: true,
        provider: this.name,
        providerMessageId: messageId,
        latencyMs,
        error: null
      });
    } catch (err) {
      if (timeoutId) clearTimeout(timeoutId);
      const latencyMs = Date.now() - startTime;
      const isTimeout = err.message?.includes('timed out');
      logger.error(`[ResendProvider] Delivery failed to ${maskedRecipients}:`, err.message);

      return createDeliveryResult({
        success: false,
        provider: this.name,
        latencyMs,
        error: {
          code: isTimeout ? 'PROVIDER_TIMEOUT' : 'DELIVERY_FAILED',
          message: err.message
        }
      });
    }
  }

  async verify() {
    if (!this.apiKey) {
      return {
        ready: false,
        provider: this.name,
        message: 'RESEND_API_KEY configuration is missing.'
      };
    }

    const fromValue = this.hasCustomFromAddress
      ? this.fromAddress
      : (process.env.EMAIL_FROM !== undefined ? process.env.EMAIL_FROM : (config.EMAIL_FROM || ''));
    const replyToValue = this.hasCustomReplyTo
      ? this.replyToAddress
      : (process.env.EMAIL_REPLY_TO !== undefined ? process.env.EMAIL_REPLY_TO : (config.EMAIL_REPLY_TO || ''));

    const senderCheck = validateEmailSenderConfig({
      from: fromValue,
      replyTo: replyToValue,
      nodeEnv: process.env.NODE_ENV,
      appEnv: process.env.APP_ENV,
    });
    if (!senderCheck.valid) {
      return {
        ready: false,
        provider: this.name,
        message: senderCheck.reason,
      };
    }

    return {
      ready: true,
      provider: this.name,
      message: senderCheck.sandboxMode
        ? 'Resend API configured in staging sandbox mode with recipient allowlist.'
        : 'Resend API key and verified sender are configured.',
    };
  }
}

export default ResendProvider;
