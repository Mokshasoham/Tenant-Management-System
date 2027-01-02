import express from 'express';
import * as authController from '../controllers/authController.js';
import { authenticate } from '../middleware/auth.js';
import { uploadAvatar } from '../middleware/uploadMiddleware.js';
import { validationMiddleware, validateUserRegistration, validateUserLogin, validateForgotPassword, validateResetPassword } from '../middleware/validation.js';
import {
  loginLimiter,
  loginIpLimiter,
  twoFactorLimiter,
  twoFactorAccountLimiter,
  twoFactorIpLimiter,
  requireValidTwoFactorChallenge,
  registrationLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
  resetTokenCheckLimiter,
} from '../middleware/authRateLimiter.js';

const router = express.Router();

router.post('/register', registrationLimiter, validateUserRegistration, validationMiddleware, authController.register);
router.post('/login', loginLimiter, loginIpLimiter, validateUserLogin, validationMiddleware, authController.login);
router.post('/google', authController.googleAuth);
router.post('/forgot-password', forgotPasswordLimiter, validateForgotPassword, validationMiddleware, authController.forgotPassword);
// Prefer POST body endpoints so reset tokens do not traverse URLs; keep :token routes for compatibility
router.post('/reset-password/validate', resetTokenCheckLimiter, authController.validateResetPasswordToken);
router.post('/reset-password', resetPasswordLimiter, validateResetPassword, validationMiddleware, authController.resetPassword);
router.get('/reset-password/:token', resetTokenCheckLimiter, authController.validateResetPasswordToken);
router.post('/reset-password/:token', resetPasswordLimiter, validateResetPassword, validationMiddleware, authController.resetPassword);
router.get('/verify-email/:token', authController.verifyEmail);
router.post('/activate-technician/:token', authController.activateTechnicianAccount);


// Protected routes
router.get('/profile', authenticate, authController.getCurrentUser);
router.put('/profile', authenticate, authController.updateProfile);
router.post('/avatar', authenticate, uploadAvatar.single('avatar'), authController.uploadAvatar);
router.delete('/avatar', authenticate, authController.deleteAvatar);
router.post('/change-password', authenticate, authController.changePassword);
router.post('/logout', authenticate, authController.logout);

// 2FA Routes (verify IP flood limit & signed single-use challenge BEFORE account-scoped throttling)
router.post('/login/2fa', twoFactorIpLimiter, requireValidTwoFactorChallenge, twoFactorLimiter, twoFactorAccountLimiter, authController.verify2FALogin);
router.post('/2fa/setup', authenticate, authController.setup2FA);
router.post('/2fa/verify', authenticate, authController.verifyAndEnable2FA);

export default router;
