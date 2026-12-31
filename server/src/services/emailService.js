import mongoose from 'mongoose';
import logger from '../utils/logger.js';
import { sendEmailMessage, maskEmailForLog } from './emailProvider.js';
import config from '../config/config.js';

/**
 * The Email Service handles all outgoing communications,
 * such as receipts, late fee alerts, and payout notifications.
 */

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const normalizeHttpBaseUrl = (rawUrl) => {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
};

const resolveApiBaseUrl = () => {
  const candidate =
    process.env.APP_URL
    || process.env.BASE_URL
    || process.env.PUBLIC_API_URL
    || process.env.API_BASE_URL
    || process.env.RENDER_EXTERNAL_URL
    || config.BASE_URL;
  return normalizeHttpBaseUrl(candidate);
};

const resolveFrontendBaseUrl = () => {
  const candidate =
    process.env.FRONTEND_BASE_URL
    || process.env.CLIENT_URL
    || config.FRONTEND_BASE_URL
    || config.CLIENT_URL;
  return normalizeHttpBaseUrl(candidate);
};

const normalizeValidObjectId = (fileId) => {
  if (!fileId) return null;
  if (fileId instanceof mongoose.Types.ObjectId) {
    return fileId.toHexString();
  }
  if (typeof fileId === 'string') {
    const trimmed = fileId.trim();
    return /^[a-fA-F0-9]{24}$/.test(trimmed) ? trimmed : null;
  }
  if (typeof fileId === 'object' && typeof fileId.toHexString === 'function') {
    const hex = fileId.toHexString();
    return /^[a-fA-F0-9]{24}$/.test(hex) ? hex : null;
  }
  return null;
};

const buildSafeDocumentLink = (fileId) => {
  if (!fileId) return null;
  const validId = normalizeValidObjectId(fileId);
  if (!validId) {
    logger.warn('[EmailService] Invalid fileId ignored when building email document link.');
    return null;
  }
  const baseUrl = resolveApiBaseUrl();
  if (!baseUrl) {
    logger.warn('[EmailService] No valid HTTP(S) API base URL configured for email document link.');
    return null;
  }
  return `${baseUrl}/api/files/download/${validId}`;
};

const buildSafeDocumentHtml = (
  fileId,
  linkText = 'View document',
  fallbackText = 'Document unavailable',
  linkStyle = 'display: inline-block; padding: 10px 20px; background: #2563eb; color: #fff; text-decoration: none; border-radius: 5px;'
) => {
  const link = buildSafeDocumentLink(fileId);
  if (link) {
    return `<a href="${escapeHtml(link)}" style="${linkStyle}">${escapeHtml(linkText)}</a>`;
  }
  return `<span style="color: #6b7280;">${escapeHtml(fallbackText)}</span>`;
};

const buildSafeActionLinkHtml = (
  pathSuffix,
  label,
  linkStyle,
  fallbackText = 'Please log in to your TMS dashboard to continue.'
) => {
  const frontendBase = resolveFrontendBaseUrl();
  if (!frontendBase) {
    return `<p style="color: #6b7280;">${escapeHtml(fallbackText)}</p>`;
  }
  return `<a href="${escapeHtml(`${frontendBase}${pathSuffix}`)}" style="${linkStyle}">${escapeHtml(label)}</a>`;
};

/**
 * Sends a transactional email with an optional attachment (e.g. PDF Invoice)
 */
export const sendEmail = async ({ to, subject, html, attachments = [] }) => {
  try {
    return await sendEmailMessage({ to, subject, html, attachments });
  } catch (error) {
    logger.error(`Failed to send email to ${maskEmailForLog(to)}: ${error.message}`);
    return null;
  }
};

/**
 * Pre-defined template for Payment Receipts
 */
export const sendPaymentReceiptEmail = async (user, payment, property, uploadResult = null) => {
  const propertyName = property?.name || 'your property';
  const subject = `Payment Confirmation - ${propertyName}`;
  const validFileId = uploadResult?.fileId ?? null;
  const pdfLink = buildSafeDocumentLink(validFileId);
  const filePath = (typeof uploadResult?.filePath === 'string' && uploadResult.filePath.trim())
    ? uploadResult.filePath.trim()
    : null;
  const paymentType = (payment?.type || 'payment').replace(/_/g, ' ');
  const amountNum = Number(payment?.amount);
  const formattedAmount = Number.isFinite(amountNum) ? amountNum.toLocaleString('en-IN') : '0';
  const receiptSectionHtml = pdfLink
    ? `
      <p>You can download your official receipt using the link below${filePath ? ' (or see attached)' : ''}:</p>
      ${buildSafeDocumentHtml(
        validFileId,
        'Download Receipt (PDF)',
        'Receipt document is currently unavailable.'
      )}
    `
    : filePath
      ? `<p>Your official receipt is attached to this email.</p>`
      : `<p><span style="color: #6b7280;">Receipt document is currently unavailable. Please log in to your dashboard to view your payment history.</span></p>`;

  const html = `
    <div style="font-family: sans-serif; line-height: 1.6; color: #333;">
      <h2 style="color: #2563eb;">Payment Received!</h2>
      <p>Hi ${escapeHtml(user?.firstName || 'there')},</p>
      <p>This is a confirmation that your payment for <strong>${escapeHtml(paymentType)}</strong> has been successfully processed.</p>

      <div style="background: #f3f4f6; padding: 20px; border-radius: 8px; margin: 20px 0;">
        <p style="margin: 0;"><strong>Amount:</strong> INR ${escapeHtml(formattedAmount)}</p>
        <p style="margin: 0;"><strong>Status:</strong> Completed</p>
        <p style="margin: 0;"><strong>Date:</strong> ${escapeHtml(new Date(payment?.paymentDate || Date.now()).toLocaleDateString())}</p>
      </div>

      ${receiptSectionHtml}

      <p style="margin-top: 30px;">Thank you for using our platform.</p>
      <hr style="border: none; border-top: 1px solid #e5e7eb;" />
      <p style="font-size: 12px; color: #6b7280;">This is an automated message. Please do not reply to this email.</p>
    </div>
  `;

  // Only attach verified local filesystem paths; never pass API download routes (causes fs.readFile ENOENT).
  const attachments = [];
  if (filePath) {
    attachments.push({
      filename: `invoice_${payment?._id || 'receipt'}.pdf`,
      path: filePath,
    });
  }

  return sendEmail({
    to: user?.email,
    subject,
    html,
    attachments,
  });
};

/**
 * Notify user of a failed payment attempt
 */
export const sendPaymentFailedEmail = async (user, amount, reason) => {
  const subject = `Action Required: Payment Failed`;
  const amountNum = Number(amount);
  const formattedAmount = Number.isFinite(amountNum) ? amountNum.toLocaleString('en-IN') : '0';
  const html = `
    <div style="font-family: sans-serif; line-height: 1.6; color: #333;">
      <h2 style="color: #e11d48;">Payment Failed</h2>
      <p>Hi ${escapeHtml(user?.firstName || 'there')},</p>
      <p>Unfortunately, your recent payment attempt of <strong>INR ${escapeHtml(formattedAmount)}</strong> has failed.</p>

      <div style="background: #fff1f2; padding: 20px; border-radius: 8px; margin: 20px 0; border: 1px solid #fecdd3;">
        <p style="margin: 0;"><strong>Reason:</strong> ${escapeHtml(reason || 'Transaction declined by bank')}</p>
        <p style="margin: 0;"><strong>Status:</strong> Failed</p>
      </div>

      <p>Please log in to your dashboard to update your payment method and retry the transaction to avoid any service interruptions or late fees.</p>

      ${buildSafeActionLinkHtml(
        '/dashboard',
        'Go to Dashboard',
        'display: inline-block; padding: 10px 20px; background: #e11d48; color: #fff; text-decoration: none; border-radius: 5px;'
      )}

      <p style="margin-top: 30px;">If you believe this is an error, please contact support.</p>
      <hr style="border: none; border-top: 1px solid #e5e7eb;" />
      <p style="font-size: 12px; color: #6b7280;">This is an automated message. Please do not reply.</p>
    </div>
  `;

  return sendEmail({ to: user?.email, subject, html });
};

/**
 * Notify user that a late fee has been applied
 */
export const sendLateFeeAppliedEmail = async (user, payment, property, lateFeeAmount) => {
  const propertyName = property?.name || 'your property';
  const subject = `⚠️ Late Fee Applied - ${propertyName}`;
  const feeNum = Number(lateFeeAmount);
  const amtNum = Number(payment?.amount);
  const formattedFee = Number.isFinite(feeNum) ? feeNum.toLocaleString('en-IN') : '0';
  const formattedAmt = Number.isFinite(amtNum) ? amtNum.toLocaleString('en-IN') : '0';
  const html = `
    <div style="font-family: sans-serif; line-height: 1.6; color: #333;">
      <h2 style="color: #dc2626;">Late Fee Applied</h2>
      <p>Hi ${escapeHtml(user?.firstName || 'there')},</p>
      <p>This is to inform you that a 5% late fee of <strong>INR ${escapeHtml(formattedFee)}</strong> has been applied to your account for overdue rent on <strong>${escapeHtml(propertyName)}</strong>.</p>
      <p>The original rent payment of INR ${escapeHtml(formattedAmt)} was due on ${escapeHtml(new Date(payment?.dueDate || Date.now()).toLocaleDateString())}.</p>
      <p>Please log in to your dashboard to pay the outstanding balance as soon as possible to avoid further penalties.</p>
      ${buildSafeActionLinkHtml(
        '/payments',
        'View Payments',
        'display: inline-block; padding: 10px 20px; background: #dc2626; color: #fff; text-decoration: none; border-radius: 5px;'
      )}
      <p style="margin-top: 30px;">Thank you,</p>
      <p>TMS Management Team</p>
      <hr style="border: none; border-top: 1px solid #e5e7eb;" />
      <p style="font-size: 12px; color: #6b7280;">This is an automated message. Please do not reply.</p>
    </div>
  `;
  return sendEmail({ to: user?.email, subject, html });
};

/**
 * Send rent payment reminder to user
 */
export const sendRentReminderEmail = async (user, payment, property) => {
  const propertyName = property?.name || 'your property';
  const subject = `⏰ Rent Payment Reminder - ${propertyName}`;
  const amtNum = Number(payment?.amount);
  const formattedAmt = Number.isFinite(amtNum) ? amtNum.toLocaleString('en-IN') : '0';
  const html = `
    <div style="font-family: sans-serif; line-height: 1.6; color: #333;">
      <h2 style="color: #2563eb;">Rent Due Soon</h2>
      <p>Hi ${escapeHtml(user?.firstName || 'there')},</p>
      <p>This is a friendly reminder that your rent payment of <strong>INR ${escapeHtml(formattedAmt)}</strong> for <strong>${escapeHtml(propertyName)}</strong> is due on <strong>${escapeHtml(new Date(payment?.dueDate || Date.now()).toLocaleDateString())}</strong>.</p>
      <p>Please log in to your dashboard to make your payment on time.</p>
      ${buildSafeActionLinkHtml(
        '/payments',
        'Pay Rent Now',
        'display: inline-block; padding: 10px 20px; background: #2563eb; color: #fff; text-decoration: none; border-radius: 5px;'
      )}
      <p style="margin-top: 30px;">Thank you,</p>
      <p>TMS Management Team</p>
      <hr style="border: none; border-top: 1px solid #e5e7eb;" />
      <p style="font-size: 12px; color: #6b7280;">This is an automated message. Please do not reply.</p>
    </div>
  `;
  return sendEmail({ to: user?.email, subject, html });
};
