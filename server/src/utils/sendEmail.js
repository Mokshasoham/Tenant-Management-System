import { sendEmailMessage } from '../services/emailProvider.js';

const sendEmail = async (options) => {
  return sendEmailMessage({
    to: options.email,
    subject: options.subject,
    text: options.message,
    ...(options.html ? { html: options.html } : {}),
  });
};

export default sendEmail;
