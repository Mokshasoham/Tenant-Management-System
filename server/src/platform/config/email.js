export default {
  apiKey: process.env.RESEND_API_KEY,
  from: (process.env.EMAIL_FROM || '').trim(),
  replyTo: (process.env.EMAIL_REPLY_TO || '').trim(),
  allowSandboxSender: (process.env.RESEND_ALLOW_SANDBOX_SENDER || '').trim().toLowerCase() === 'true',
  testRecipientEmail: (process.env.RESEND_TEST_RECIPIENT_EMAIL || '').trim().toLowerCase(),
  smtp: {
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
};
