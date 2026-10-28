import jwt from 'jsonwebtoken';
import config from '../config/config.js';

export const generateToken = (userId, role, tokenVersion = 0) => {
  const versionNum = (tokenVersion !== undefined && tokenVersion !== null && !isNaN(Number(tokenVersion)))
    ? Number(tokenVersion)
    : 0;

  return jwt.sign(
    { userId, role, tokenVersion: versionNum },
    config.JWT_SECRET,
    { expiresIn: config.JWT_EXPIRE }
  );
};

export const verifyToken = (token) => {
  try {
    return jwt.verify(token, config.JWT_SECRET);
  } catch (err) {
    throw new Error('Invalid or expired token');
  }
};

export const decodeToken = (token) => {
  return jwt.decode(token);
};
