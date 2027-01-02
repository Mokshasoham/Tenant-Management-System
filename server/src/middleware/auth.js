import { verifyToken } from '../utils/jwt.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import User from '../models/User.js';
import logger from '../platform/logging/logger.js';

export { verifyToken };

export const authenticate = asyncHandler(async (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];

  if (!token) {
    throw new AppError('No token provided. Please login', 401);
  }

  let decoded;
  try {
    decoded = verifyToken(token);
  } catch (err) {
    throw new AppError(err.message, 401);
  }

  if (!decoded || !decoded.userId) {
    throw new AppError('Invalid token payload', 401);
  }

  let user;
  try {
    user = await User.findById(decoded.userId)
      .select('tokenVersion isActive role isSuperAdmin email firstName lastName')
      .lean();
  } catch (dbErr) {
    logger.error(`[Auth] Database lookup error in authenticate: ${dbErr.message}`);
    throw new AppError('Authentication service temporarily unavailable', 503);
  }

  if (!user) {
    throw new AppError('User not found. Please login again', 401);
  }

  if (!user.isActive) {
    throw new AppError('Account has been deactivated. Please contact support.', 401);
  }

  // Normalize stored tokenVersion (defaults to 0 if missing/null/undefined on older documents)
  const storedVersion = (user.tokenVersion !== undefined && user.tokenVersion !== null && !isNaN(Number(user.tokenVersion)))
    ? Number(user.tokenVersion)
    : 0;

  // Normalize incoming tokenVersion claim
  // Missing claim defaults to 0 for backward-compatible legacy acceptance
  // Malformed non-numeric claim fails validation
  let claimVersion = 0;
  if (decoded.tokenVersion !== undefined && decoded.tokenVersion !== null) {
    const parsed = Number(decoded.tokenVersion);
    if (isNaN(parsed)) {
      throw new AppError('Session invalidated: Malformed token version claim', 401);
    }
    claimVersion = parsed;
  }

  if (claimVersion !== storedVersion) {
    throw new AppError('Session has expired or was revoked. Please login again.', 401);
  }

  // Authoritative current role and super-admin privileges from database
  const isSuper = Boolean(user.role === 'super_admin' || user.isSuperAdmin === true);

  req.user = {
    ...decoded,
    userId: user._id.toString(),
    _id: user._id,
    id: user._id.toString(),
    role: user.role,
    isSuperAdmin: isSuper,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
  };

  next();
});

export const optionalAuthenticate = asyncHandler(async (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];

  if (token) {
    try {
      const decoded = verifyToken(token);
      if (decoded && decoded.userId) {
        const user = await User.findById(decoded.userId)
          .select('tokenVersion isActive role isSuperAdmin email firstName lastName')
          .lean();

        if (user && user.isActive) {
          const storedVersion = (user.tokenVersion !== undefined && user.tokenVersion !== null && !isNaN(Number(user.tokenVersion)))
            ? Number(user.tokenVersion)
            : 0;

          let claimVersion = 0;
          let isValidClaim = true;
          if (decoded.tokenVersion !== undefined && decoded.tokenVersion !== null) {
            const parsed = Number(decoded.tokenVersion);
            if (isNaN(parsed)) isValidClaim = false;
            else claimVersion = parsed;
          }

          if (isValidClaim && claimVersion === storedVersion) {
            const isSuper = Boolean(user.role === 'super_admin' || user.isSuperAdmin === true);
            req.user = {
              ...decoded,
              userId: user._id.toString(),
              _id: user._id,
              id: user._id.toString(),
              role: user.role,
              isSuperAdmin: isSuper,
              email: user.email,
              firstName: user.firstName,
              lastName: user.lastName,
            };
          } else {
            req.user = null;
          }
        } else {
          req.user = null;
        }
      } else {
        req.user = null;
      }
    } catch (err) {
      req.user = null;
    }
  } else {
    req.user = null;
  }
  next();
});

export const authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      throw new AppError('Unauthorized access', 401);
    }

    const userRole = req.user.role;
    const isSuper = userRole === 'super_admin' || req.user.isSuperAdmin === true;

    // A user matches if their role is explicitly listed,
    // OR if they possess super_admin privileges and 'admin' is in the allowed roles.
    const hasRole = roles.includes(userRole) || (isSuper && roles.includes('admin'));

    if (!hasRole) {
      throw new AppError(
        `User role '${userRole}' is not authorized to access this resource`,
        403
      );
    }

    next();
  };
};

export const adminOnly = authorize('admin', 'super_admin');
export const managerOrAdmin = authorize('manager', 'admin', 'super_admin');
export const superAdminOnly = (req, res, next) => {
  if (!req.user) {
    throw new AppError('Unauthorized access', 401);
  }
  const isSuper = req.user.role === 'super_admin' || req.user.isSuperAdmin === true;
  if (!isSuper) {
    throw new AppError('Forbidden: Requires Super Administrator privileges', 403);
  }
  next();
};
export const authorizeRoles = authorize;
export const protect = authenticate;
