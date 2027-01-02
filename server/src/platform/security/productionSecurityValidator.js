import config from '../../config/config.js';
import logger from '../logging/logger.js';

const WEAK_JWT_SECRETS = [
  'your_super_secret_jwt_key_change_in_production_12345',
  'secret',
  'jwtsecret',
  '123456',
  'default',
  'password',
  'change_me',
  'admin',
];

const WEAK_ENCRYPTION_KEYS = [
  'default_encryption_key',
  'secret_key_12345',
  '00000000000000000000000000000000',
  '12345678901234567890123456789012',
  'change_this_encryption_key_32bytes',
];

export const validateProductionSecurityConfig = () => {
  const nodeEnv = (process.env.NODE_ENV || '').toLowerCase();
  const appEnv = (process.env.APP_ENV || nodeEnv).toLowerCase();
  if (nodeEnv !== 'production' || appEnv === 'staging') {
    // Non-production or staging environments continue to work normally
    return true;
  }

  const errors = [];

  // 1. JWT Secret Validation
  const jwtSecret = process.env.JWT_SECRET || config.JWT_SECRET;
  if (!jwtSecret) {
    errors.push('JWT_SECRET: Environment variable is missing in production.');
  } else if (WEAK_JWT_SECRETS.includes(jwtSecret.toLowerCase()) || jwtSecret.length < 16) {
    errors.push('JWT_SECRET: Production JWT secret is weak or using a default placeholder.');
  }

  // 2. Encryption Key Validation — warn only, not fatal (app uses JWT_SECRET for all auth operations)
  const encryptionKey = process.env.TOKEN_SECRET || process.env.ENCRYPTION_KEY;
  if (!encryptionKey) {
    logger.warn('[ProductionSecurityValidator] TOKEN_SECRET/ENCRYPTION_KEY not set. Non-critical for this app — JWT_SECRET is used for auth.');
  } else if (WEAK_ENCRYPTION_KEYS.includes(encryptionKey.toLowerCase()) || encryptionKey.length < 32) {
    logger.warn('[ProductionSecurityValidator] TOKEN_SECRET/ENCRYPTION_KEY is weak. Consider using a stronger key.');
  }

  // 3. Demo / Mock Mode Rejection in Production
  if (process.env.DEMO_MODE === 'true' || config.DEMO_MODE === true) {
    errors.push('DEMO_MODE: DEMO_MODE must not be set to true in production environment.');
  }

  // 4. Property QR Pepper Validation in Production
  const qrPepper = process.env.PROPERTY_QR_PEPPER;
  if (!qrPepper) {
    errors.push('PROPERTY_QR_PEPPER: Environment variable is missing in production. A dedicated high-entropy secret (minimum 32 characters) is required for Property QR pass generation.');
  } else if (
    qrPepper === 'TMS_SECURE_PROP_KEY_V1' ||
    qrPepper.length < 32 ||
    WEAK_ENCRYPTION_KEYS.includes(qrPepper.toLowerCase()) ||
    WEAK_JWT_SECRETS.includes(qrPepper.toLowerCase())
  ) {
    errors.push('PROPERTY_QR_PEPPER: Production QR pepper is weak, using legacy placeholder constant, or shorter than 32 characters.');
  }

  // 5. Real Verification Feature Provider Credential Checks when Enabled in Production
  const checkFeature = (flagName, credsConfigured, categoryName) => {
    if (process.env[flagName] === 'true' && !credsConfigured) {
      errors.push(`${categoryName}: Feature is enabled (${flagName}=true) but production provider API credentials/URL are missing or invalid.`);
    }
  };

  checkFeature(
    'REAL_IDENTITY_VERIFICATION',
    Boolean(process.env.IDENTITY_PROVIDER_API_KEY && process.env.IDENTITY_PROVIDER_URL),
    'IDENTITY_PROVIDER'
  );
  checkFeature(
    'REAL_PROPERTY_VERIFICATION',
    Boolean(process.env.PROPERTY_PROVIDER_API_KEY && process.env.PROPERTY_PROVIDER_URL),
    'PROPERTY_PROVIDER'
  );
  checkFeature(
    'REAL_DIGILOCKER_VERIFICATION',
    Boolean(config.DIGILOCKER_CLIENT_ID && config.DIGILOCKER_CLIENT_SECRET && config.DIGILOCKER_REDIRECT_URI),
    'DIGILOCKER_PROVIDER'
  );
  checkFeature(
    'REAL_AADHAAR_VERIFICATION',
    Boolean(config.AADHAAR_PROVIDER_API_KEY && config.AADHAAR_PROVIDER_URL),
    'AADHAAR_PROVIDER'
  );
  checkFeature(
    'REAL_PAN_VERIFICATION',
    Boolean(config.PAN_PROVIDER_API_KEY && config.PAN_PROVIDER_URL),
    'PAN_PROVIDER'
  );
  checkFeature(
    'REAL_GST_VERIFICATION',
    Boolean(config.GST_PROVIDER_API_KEY && config.GST_PROVIDER_URL),
    'GST_PROVIDER'
  );
  checkFeature(
    'REAL_FACIAL_VERIFICATION',
    Boolean(config.FACIAL_PROVIDER_API_KEY && config.FACIAL_PROVIDER_URL),
    'FACIAL_PROVIDER'
  );
  checkFeature(
    'REAL_VIDEO_KYC_VERIFICATION',
    Boolean(config.VIDEO_KYC_PROVIDER_API_KEY && config.VIDEO_KYC_PROVIDER_URL),
    'VIDEO_KYC_PROVIDER'
  );
  checkFeature(
    'REAL_FRAUD_DETECTION',
    Boolean(config.FRAUD_PROVIDER_API_KEY && config.FRAUD_PROVIDER_URL),
    'FRAUD_PROVIDER'
  );
  checkFeature(
    'REAL_SANCTION_SCREENING',
    Boolean(config.SANCTION_PROVIDER_API_KEY && config.SANCTION_PROVIDER_URL),
    'SANCTION_PROVIDER'
  );

  // 6. Transactional Email Provider Validation in Production
  const resendApiKey = process.env.RESEND_API_KEY || config.RESEND_API_KEY;
  if (!resendApiKey) {
    errors.push('RESEND_API_KEY: Environment variable is missing in production. Transactional email delivery requires an active provider key.');
  }
  if ((process.env.RESEND_ALLOW_SANDBOX_SENDER || '').trim().toLowerCase() === 'true') {
    errors.push('RESEND_ALLOW_SANDBOX_SENDER: Resend sandbox sender mode is strictly forbidden in production.');
  }

  // 7. Persistent Private Storage Validation in Production
  if (process.env.STORAGE_ALLOW_LOCAL === 'true') {
    errors.push('STORAGE_ALLOW_LOCAL: Local disk storage override is strictly forbidden in production. S3 persistent storage is required.');
  }
  if ((process.env.STAGING_ALLOW_MONGO_STORAGE || '').trim().toLowerCase() === 'true') {
    errors.push('STAGING_ALLOW_MONGO_STORAGE: Staging MongoDB binary storage fallback is strictly forbidden in production.');
  }
  const s3Bucket = process.env.AWS_S3_BUCKET_NAME || process.env.S3_BUCKET_NAME;
  if (!s3Bucket) {
    errors.push('AWS_S3_BUCKET_NAME: S3 bucket name is missing in production. Persistent cloud storage is required.');
  }
  const s3AccessKey = process.env.AWS_ACCESS_KEY_ID;
  const s3SecretKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (!s3AccessKey || !s3SecretKey) {
    errors.push('AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY: AWS S3 credentials are missing in production.');
  }

  if (errors.length > 0) {
    const errorMessage = `PRODUCTION SECURITY VALIDATION FAILED:\n- ${errors.join('\n- ')}`;
    logger.error(`[ProductionSecurityValidator] ${errorMessage}`);
    throw new Error(errorMessage);
  }

  logger.info('[ProductionSecurityValidator] Production security configuration validated successfully.');
  return true;
};

export default validateProductionSecurityConfig;
