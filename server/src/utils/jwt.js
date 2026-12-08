import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import config from '../config/config.js';

const TWO_FACTOR_CHALLENGE_PURPOSE = '2fa_login';
const TWO_FACTOR_CHALLENGE_DOMAIN = 'tms-2fa-login-challenge-v1';

const getJwtSecret = () => process.env.JWT_SECRET || config.JWT_SECRET;

const getTwoFactorChallengeSecret = () =>
  crypto
    .createHmac('sha256', String(getJwtSecret()))
    .update(TWO_FACTOR_CHALLENGE_DOMAIN)
    .digest('hex');

export const generateToken = (userId, role, tokenVersion = 0) => {
  const versionNum = (tokenVersion !== undefined && tokenVersion !== null && !isNaN(Number(tokenVersion)))
    ? Number(tokenVersion)
    : 0;

  return jwt.sign(
    { userId, role, tokenVersion: versionNum },
    getJwtSecret(),
    { expiresIn: config.JWT_EXPIRE }
  );
};

export const verifyToken = (token) => {
  try {
    const decoded = jwt.verify(token, getJwtSecret());
    if (decoded?.purpose) {
      throw new Error('Purpose-scoped token cannot be used as session access token');
    }
    return decoded;
  } catch (err) {
    throw new Error('Invalid or expired token');
  }
};

/**
 * Generates a short-lived, domain-separated, single-use challenge token for 2FA step-up.
 */
export const generateTwoFactorChallengeToken = ({
  userId,
  tokenVersion = 0,
  expiresIn = '5m',
  jti = null,
} = {}) => {
  const challengeId = jti || crypto.randomBytes(16).toString('hex');
  const versionNum = (tokenVersion !== undefined && tokenVersion !== null && !isNaN(Number(tokenVersion)))
    ? Number(tokenVersion)
    : 0;

  return jwt.sign(
    {
      userId: String(userId),
      purpose: TWO_FACTOR_CHALLENGE_PURPOSE,
      jti: challengeId,
      tokenVersion: versionNum,
    },
    getTwoFactorChallengeSecret(),
    { expiresIn }
  );
};

/**
 * Verifies signature, expiry, purpose claim, and identity fields of a 2FA login challenge.
 */
export const verifyTwoFactorChallengeToken = (challengeToken) => {
  if (typeof challengeToken !== 'string' || !challengeToken.trim()) {
    throw new Error('Invalid or expired 2FA challenge');
  }

  const decoded = jwt.verify(challengeToken.trim(), getTwoFactorChallengeSecret());
  if (
    !decoded ||
    decoded.purpose !== TWO_FACTOR_CHALLENGE_PURPOSE ||
    typeof decoded.userId !== 'string' ||
    !decoded.userId.trim() ||
    typeof decoded.jti !== 'string' ||
    decoded.jti.length < 8
  ) {
    throw new Error('Invalid or expired 2FA challenge');
  }

  return decoded;
};

export const decodeToken = (token) => {
  return jwt.decode(token);
};
