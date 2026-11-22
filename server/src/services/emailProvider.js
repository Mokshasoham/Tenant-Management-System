import { Resend } from 'resend';
import config from '../config/config.js';
import logger from '../utils/logger.js';
import fs from 'fs/promises';

const isDev = config.NODE_ENV === 'development';
let resendClient = null;

/**
 * Resets the cached Resend client instance (useful for testing)
 */
export const resetResendClient = () => {
  resendClient = null;
};

/**
 * Returns structured health diagnostic information for email service
 */
export const getEmailServiceHealth = () => {
  const apiKey = process.env.RESEND_API_KEY || config.RESEND_API_KEY;
  const nodeEnv = (process.env.NODE_ENV || config.NODE_ENV || '').toLowerCase();
  const isProduction = nodeEnv === 'production';

  if (!apiKey) {
    return {
      status: isProduction ? 'DOWN' : 'SIMULATION',
      configured: false,
      provider: 'none',
      isProduction,
      message: isProduction
        ? 'RESEND_API_KEY is missing in production.'
        : 'Operating in email simulation mode (development/test).'
    };
  }

  return {
    status: 'UP',
    configured: true,
    provider: 'resend',
    isProduction,
    message: 'Resend API client is configured.'
  };
};

/**
 * Lazy initialization of the Resend SDK Client to avoid crashing at module import time
 */
const getResendClient = () => {
  if (resendClient) return resendClient;
  const apiKey = process.env.RESEND_API_KEY || config.RESEND_API_KEY;

  if (!apiKey) {
    const nodeEnv = (process.env.NODE_ENV || config.NODE_ENV || '').toLowerCase();
    if (nodeEnv !== 'production') {
      logger.warn('Email Service: RESEND_API_KEY is not defined. Operating in EMAIL SIMULATION mode.');
    } else {
      logger.error('Email Service: RESEND_API_KEY is not configured in production environment.');
    }
    return null;
  }

  try {
    resendClient = new Resend(apiKey);
    return resendClient;
  } catch (err) {
    logger.error('Failed to initialize Resend client:', err);
    return null;
  }
};

/**
 * Explicit email service verification called during server startup bootstrap
 */
export const verifyEmailConfiguration = () => {
  const apiKey = process.env.RESEND_API_KEY || config.RESEND_API_KEY;
  const nodeEnv = (process.env.NODE_ENV || config.NODE_ENV || '').toLowerCase();
  if (!apiKey) {
    if (nodeEnv === 'production') {
      logger.error('CRITICAL: Email Service: RESEND_API_KEY is missing in production. Transactional email delivery will fail closed.');
    } else {
      logger.warn('Email Service: RESEND_API_KEY is missing. Operating in EMAIL SIMULATION mode.');
    }
  } else {
    logger.info('Email Service: Resend API has been configured successfully.');
  }
};

/**
 * Sends an email using the Resend SDK.
 * Handles dynamic conversion of local file paths to raw Buffers.
 */
export const sendEmailMessage = async ({ to, subject, html, text, attachments = [] }) => {
  const fromAddress = config.EMAIL_FROM;
  const replyToAddress = config.EMAIL_REPLY_TO;
  const client = getResendClient();

  const nodeEnv = (process.env.NODE_ENV || config.NODE_ENV || '').toLowerCase();
  const isProduction = nodeEnv === 'production';
  const isSimulationPermitted = !isProduction || process.env.ALLOW_EMAIL_SIMULATION === 'true';

  // In production, refuse to simulate success if provider is unconfigured
  if (!client) {
    if (!isSimulationPermitted) {
      const errMsg = 'Email delivery failed: RESEND_API_KEY is not configured in production environment. Transactional email refused.';
      logger.error(`[EmailProvider] ${errMsg}`);
      throw new Error(errMsg);
    }

    logger.warn(`RESEND_API_KEY is missing. Simulating email transmission to ${to}:`);
    console.log(`\n--- EMAIL TRANSMISSION SIMULATION ---`);
    console.log(`To      : ${to}`);
    console.log(`From    : ${fromAddress}`);
    console.log(`Subject : ${subject}`);
    if (text) console.log(`Text    : ${text}`);
    if (html) console.log(`HTML    : ${html}`);
    console.log(`-------------------------------------\n`);
    return { id: 'simulated-email-id', simulated: true };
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

    logger.info(`Sending email to ${to} via Resend...`);
    const emailPayload = {
      from: `TMS Platform <${fromAddress}>`,
      to: Array.isArray(to) ? to : [to],
      replyTo: replyToAddress,
      subject,
    };

    if (html) emailPayload.html = html;
    if (text) emailPayload.text = text;
    if (processedAttachments.length > 0) emailPayload.attachments = processedAttachments;

    const response = await client.emails.send(emailPayload);

    // Verify error format of the installed Resend SDK version dynamically
    if (response.error) {
      logger.error(`Resend SDK returned an error while sending to ${to}:`, {
        message: response.error.message,
        name: response.error.name,
        statusCode: response.error.statusCode,
      });
      throw new Error(response.error.message || 'Resend SDK email delivery failed.');
    }

    const messageId = response.data?.id;
    logger.info(`Email sent successfully via Resend. Message ID: ${messageId}`);
    return response.data;
  } catch (error) {
    logger.error(`Error sending email to ${to} via Resend:`, error);
    throw error;
  }
};
