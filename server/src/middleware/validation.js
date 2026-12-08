import { body, query, validationResult } from 'express-validator';

export const validationMiddleware = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      success: false,
      message: 'Validation failed',
      errors: errors.array().map(err => ({
        field: err.path || err.param,
        message: err.msg,
      })),
    });
  }
  next();
};

const trimLowerEmail = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value);

export const validateUserRegistration = [
  body('firstName')
    .trim()
    .notEmpty().withMessage('First name is required')
    .isLength({ min: 2 }).withMessage('First name must be at least 2 characters'),
  body('lastName')
    .trim()
    .notEmpty().withMessage('Last name is required')
    .isLength({ min: 2 }).withMessage('Last name must be at least 2 characters'),
  body('email')
    .trim()
    .isEmail().withMessage('Invalid email address')
    .customSanitizer(trimLowerEmail),
  body('password')
    .notEmpty().withMessage('Password is required')
    .isLength({ min: 8 }).withMessage('Password must be at least 8 characters')
    .matches(/(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])/)
    .withMessage('Password must contain uppercase, lowercase, number, and special character'),
  body('role')
    .optional()
    .isIn(['tenant', 'manager'])
    .withMessage('Role must be either tenant or manager'),
];

export const validateUserLogin = [
  body('email')
    .trim()
    .isEmail().withMessage('Invalid email address')
    .customSanitizer(trimLowerEmail),
  body('password')
    .notEmpty().withMessage('Password is required'),
];

export const validateForgotPassword = [
  body('email')
    .trim()
    .isEmail().withMessage('Invalid email address')
    .customSanitizer(trimLowerEmail),
];

export const validateResetPassword = [
  body('password')
    .notEmpty().withMessage('Password is required')
    .isLength({ min: 8 }).withMessage('Password must be at least 8 characters')
    .matches(/(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])/)
    .withMessage('Password must contain uppercase, lowercase, number, and special character'),
];

export const validateTenantCreation = [
  body('name')
    .trim()
    .notEmpty().withMessage('Tenant name is required')
    .isLength({ min: 2 }).withMessage('Tenant name must be at least 2 characters'),
  body('email')
    .trim()
    .isEmail().withMessage('Invalid email address')
    .normalizeEmail(),
  body('phone')
    .trim()
    .matches(/^\+?[0-9\s\-()]{10,}$/).withMessage('Invalid phone number'),
  body('address')
    .trim()
    .notEmpty().withMessage('Address is required'),
];

export const validatePropertyCreation = [
  body('name')
    .trim()
    .notEmpty().withMessage('Property name is required'),
  body('address')
    .trim()
    .notEmpty().withMessage('Address is required'),
  body('type')
    .trim()
    .toLowerCase()
    .isIn(['apartment', 'house', 'commercial', 'land', 'room', 'villa', 'studio', 'hostel', 'pg', 'shop']).withMessage('Invalid property type'),
  body('location.lat')
    .optional({ nullable: true })
    .isFloat({ min: -90, max: 90 }).withMessage('Latitude must be a valid number between -90 and 90'),
  body('location.lng')
    .optional({ nullable: true })
    .isFloat({ min: -180, max: 180 }).withMessage('Longitude must be a valid number between -180 and 180'),
  body('publishStatus')
    .optional()
    .custom((value, { req }) => {
      if (value === 'published') {
        const lat = req.body?.location?.lat;
        const lng = req.body?.location?.lng;
        if (lat === undefined || lat === null || lng === undefined || lng === null) {
          throw new Error('Valid geographic coordinates (latitude and longitude) are required to publish a property');
        }
        const nLat = Number(lat);
        const nLng = Number(lng);
        if (isNaN(nLat) || isNaN(nLng) || nLat < -90 || nLat > 90 || nLng < -180 || nLng > 180) {
          throw new Error('Valid latitude (-90 to 90) and longitude (-180 to 180) are required to publish a property');
        }
      }
      return true;
    }),
];

export const validatePaginationQuery = [
  query('page')
    .optional()
    .isInt({ min: 1 }).withMessage('Page must be a positive integer'),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 }).withMessage('Limit must be between 1 and 100'),
];
