import React from 'react';
import fs from 'fs';
import path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import ForgotPasswordModal from '../ForgotPasswordModal.jsx';
import ResetPasswordPage from '../../pages/ResetPasswordPage.jsx';
import LoginPage from '../../pages/LoginPage.jsx';
import useAuthStore from '../../context/authStore.js';
import { LanguageProvider } from '../../context/LanguageContext.jsx';

const mockAuthService = vi.hoisted(() => ({
  register: vi.fn(),
  login: vi.fn(),
  getCurrentUser: vi.fn(),
  updateProfile: vi.fn(),
  changePassword: vi.fn(),
  logout: vi.fn(),
  forgotPassword: vi.fn(),
  validateResetToken: vi.fn(),
  resetPassword: vi.fn(),
  verifyEmail: vi.fn(),
  googleAuth: vi.fn(),
  verify2FALogin: vi.fn(),
  setup2FA: vi.fn(),
  verifyAndEnable2FA: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  authService: mockAuthService,
}));

vi.mock('../../services/apiClient', () => ({
  default: {
    get: vi.fn(() => Promise.resolve({ data: { status: 'UP' } })),
    post: vi.fn(),
  },
}));

vi.mock('../PublicNavbar', () => ({
  default: () => <nav data-testid="public-navbar" />,
}));

vi.mock('../GoogleSignInButton', () => ({
  default: ({ text }) => <button type="button">{text || 'Continue with Google'}</button>,
}));

vi.mock('../PageTransition', () => ({
  default: ({ children }) => <div>{children}</div>,
}));

const renderWithProviders = (ui, initialEntries = ['/login']) =>
  render(
    <LanguageProvider>
      <MemoryRouter initialEntries={initialEntries}>{ui}</MemoryRouter>
    </LanguageProvider>
  );

describe('Password Reset & Login Rate Limiting UI Workflows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  describe('ForgotPasswordModal', () => {
    it('shows loading state, prevents duplicate submissions, and renders non-enumerating success with Back to Sign In', async () => {
      let resolveRequest;
      mockAuthService.forgotPassword.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRequest = resolve;
          })
      );

      const onClose = vi.fn();
      renderWithProviders(<ForgotPasswordModal isOpen={true} onClose={onClose} />);

      const emailInput = screen.getByPlaceholderText('name@example.com');
      fireEvent.change(emailInput, { target: { value: 'tenant@staging-tms.org' } });

      const submitBtn = screen.getByRole('button', { name: /send reset link/i });
      fireEvent.click(submitBtn);

      await waitFor(() => {
        expect(screen.getByText('Sending Reset Link...')).toBeDefined();
      });
      expect(submitBtn.disabled).toBe(true);
      expect(emailInput.disabled).toBe(true);

      // Attempt duplicate click while in flight
      fireEvent.click(submitBtn);
      expect(mockAuthService.forgotPassword).toHaveBeenCalledTimes(1);
      expect(mockAuthService.forgotPassword).toHaveBeenCalledWith({ email: 'tenant@staging-tms.org' });

      resolveRequest({
        success: true,
        message: 'If an account exists for that email, password-reset instructions will be sent.',
      });

      await waitFor(() => {
        expect(screen.getByText('Check Your Email')).toBeDefined();
      });
      expect(
        screen.getByText('If an account exists for that email, password-reset instructions will be sent.')
      ).toBeDefined();
      expect(screen.queryByText(/registered email address to receive reset instructions/i)).toBeNull();

      const backBtn = screen.getByRole('button', { name: /back to sign in/i });
      fireEvent.click(backBtn);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('renders safe error message when email service is unavailable (503) without showing false success', async () => {
      const serviceErr = new Error('Password reset email service is currently unavailable. Please try again later.');
      serviceErr.status = 503;
      serviceErr.data = { code: 'EMAIL_SERVICE_UNAVAILABLE' };
      mockAuthService.forgotPassword.mockRejectedValueOnce(serviceErr);

      renderWithProviders(<ForgotPasswordModal isOpen={true} onClose={vi.fn()} />);

      fireEvent.change(screen.getByPlaceholderText('name@example.com'), {
        target: { value: 'manager@staging-tms.org' },
      });
      fireEvent.click(screen.getByRole('button', { name: /send reset link/i }));

      await waitFor(() => {
        expect(screen.getByRole('alert')).toBeDefined();
      });
      expect(
        screen.getByText('Password reset email service is currently unavailable. Please try again later.')
      ).toBeDefined();
      expect(screen.queryByText('Check Your Email')).toBeNull();
    });
  });

  describe('ResetPasswordPage', () => {
    it('handles expired, invalid, and already-used reset links cleanly with recovery actions', async () => {
      const invalidErr = new Error('This password reset link is invalid, has expired, or has already been used.');
      invalidErr.status = 400;
      invalidErr.data = { code: 'INVALID_OR_EXPIRED_TOKEN' };
      mockAuthService.validateResetToken.mockRejectedValueOnce(invalidErr);

      renderWithProviders(
        <Routes>
          <Route path="/reset-password/:token" element={<ResetPasswordPage />} />
          <Route path="/login" element={<div data-testid="login-route" />} />
        </Routes>,
        ['/reset-password/expired-or-used-token']
      );

      await waitFor(() => {
        expect(screen.getByText('Reset Link Unavailable')).toBeDefined();
      });
      expect(
        screen.getByText('This password reset link is invalid, has expired, or has already been used.')
      ).toBeDefined();
      expect(screen.getByRole('button', { name: /request new reset link/i })).toBeDefined();
      expect(screen.getByRole('button', { name: /back to sign in/i })).toBeDefined();
    });

    it('validates active link and completes password reset with clear success screen', async () => {
      mockAuthService.validateResetToken.mockResolvedValueOnce({ success: true, valid: true });
      mockAuthService.resetPassword.mockResolvedValueOnce({
        success: true,
        message: 'Password reset successful. You can now log in with your new password.',
      });

      renderWithProviders(
        <Routes>
          <Route path="/reset-password/:token" element={<ResetPasswordPage />} />
          <Route path="/login" element={<div data-testid="login-route" />} />
        </Routes>,
        ['/reset-password/validtoken64chars']
      );

      const passwordInputs = await waitFor(() => screen.getAllByPlaceholderText('••••••••'));
      expect(passwordInputs.length).toBe(2);

      fireEvent.change(passwordInputs[0], { target: { value: 'StrongPass@123' } });
      fireEvent.change(passwordInputs[1], { target: { value: 'StrongPass@123' } });

      fireEvent.click(screen.getByRole('button', { name: /^reset password$/i }));

      await waitFor(() => {
        expect(screen.getByText('Password Reset!')).toBeDefined();
      });
      expect(mockAuthService.resetPassword).toHaveBeenCalledWith('validtoken64chars', {
        password: 'StrongPass@123',
      });
      expect(screen.getByRole('button', { name: /go to login/i })).toBeDefined();
    });

    it('scrubs reset token from browser history and includes frontend no-referrer meta tag', async () => {
      const htmlPath = path.resolve(process.cwd(), 'index.html');
      const indexHtml = fs.readFileSync(htmlPath, 'utf8');
      expect(indexHtml).toMatch(/<meta\s+name="referrer"\s+content="no-referrer"\s*\/?>/i);

      window.history.pushState({}, '', '/reset-password/secretBrowserHistoryToken');
      mockAuthService.validateResetToken.mockResolvedValueOnce({ success: true, valid: true });

      renderWithProviders(
        <Routes>
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/reset-password/:token" element={<ResetPasswordPage />} />
        </Routes>,
        ['/reset-password/secretBrowserHistoryToken']
      );

      await waitFor(() => {
        expect(screen.getAllByPlaceholderText('••••••••').length).toBe(2);
      });
      expect(window.location.pathname).toBe('/reset-password');
    });

    it('surfaces transient pre-check failure warning and allows retry before submitting', async () => {
      const transientErr = new Error('Temporarily unavailable');
      transientErr.status = 503;
      mockAuthService.validateResetToken
        .mockRejectedValueOnce(transientErr)
        .mockResolvedValueOnce({ success: true, valid: true });

      renderWithProviders(
        <Routes>
          <Route path="/reset-password/:token" element={<ResetPasswordPage />} />
        </Routes>,
        ['/reset-password/transientToken123']
      );

      await waitFor(() => {
        expect(screen.getByRole('status')).toBeDefined();
      });
      const retryBtn = screen.getByRole('button', { name: /retry verification/i });
      fireEvent.click(retryBtn);

      await waitFor(() => {
        expect(mockAuthService.validateResetToken).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('status')).toBeNull();
      });
    });
  });

  describe('LoginPage 429 Retry & Independent Password Reset Access', () => {
    it('displays rate-limit retry countdown, ticks down live, and keeps Forgot Password modal accessible', async () => {
      vi.useFakeTimers();
      try {
        const rateLimitErr = new Error('Too many login attempts. Please try again in 5 minutes.');
        rateLimitErr.status = 429;
        rateLimitErr.data = {
          code: 'RATE_LIMIT_EXCEEDED',
          retryAfterSeconds: 65,
        };
        mockAuthService.login.mockRejectedValueOnce(rateLimitErr);

        renderWithProviders(<LoginPage />);

        fireEvent.change(screen.getByPlaceholderText('name@example.com'), {
          target: { value: 'admin@staging-tms.org' },
        });
        fireEvent.change(screen.getByPlaceholderText('••••••••'), {
          target: { value: 'WrongPass@123' },
        });
        fireEvent.click(screen.getByRole('button', { name: /^sign in$/i }));

        await act(async () => {
          await Promise.resolve();
        });
        expect(screen.getByRole('alert')).toBeDefined();
        expect(screen.getByText('Too many login attempts. Please try again in 5 minutes.')).toBeDefined();
        expect(screen.getByText(/Retry available in 1m 05s/)).toBeDefined();

        act(() => {
          vi.advanceTimersByTime(6000);
        });
        expect(screen.getByText(/Retry available in 59s/)).toBeDefined();

        // Forgot Password modal remains independently usable during login lockout
        fireEvent.click(screen.getByRole('button', { name: /reset password instead/i }));
        expect(screen.getByRole('dialog')).toBeDefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('extracts detailed validation field error message cleanly via authStore', async () => {
      const validationErr = new Error('Validation failed');
      validationErr.status = 400;
      validationErr.data = {
        message: 'Validation failed',
        errors: [{ field: 'password', message: 'Password must contain uppercase, lowercase, number, and special character' }],
      };
      mockAuthService.resetPassword.mockRejectedValueOnce(validationErr);

      await expect(
        useAuthStore.getState().resetPassword('tok123', 'weak')
      ).rejects.toThrow(/uppercase, lowercase, number, and special character/i);
    });
  });

  describe('LoginPage 2FA Signed Challenge Flow (M3)', () => {
    it('submits signed challengeToken (not raw userId) on 2FA verification', async () => {
      mockAuthService.login.mockResolvedValueOnce({
        success: true,
        requires2FA: true,
        data: {
          requires2FA: true,
          challengeToken: 'signed.challenge.jwt.token',
          userId: '65f000000000000000000008',
        },
      });
      mockAuthService.verify2FALogin.mockResolvedValueOnce({
        success: true,
        token: 'session.jwt.token',
        data: {
          token: 'session.jwt.token',
          user: { _id: '65f000000000000000000008', role: 'manager', email: 'twofa@staging-tms.org' },
        },
      });

      const { container } = renderWithProviders(<LoginPage />);

      fireEvent.change(screen.getByPlaceholderText('name@example.com'), {
        target: { value: 'twofa@staging-tms.org' },
      });
      fireEvent.change(screen.getByPlaceholderText('••••••••'), {
        target: { value: 'ManagerPass@123' },
      });
      fireEvent.click(screen.getByRole('button', { name: /^sign in$/i }));

      const otpInput = await waitFor(() => screen.getByPlaceholderText('123456'));
      fireEvent.change(otpInput, { target: { value: '654321' } });
      fireEvent.submit(container.querySelector('form'));

      await waitFor(() => {
        expect(mockAuthService.verify2FALogin).toHaveBeenCalledTimes(1);
        expect(mockAuthService.verify2FALogin).toHaveBeenCalledWith({
          challengeToken: 'signed.challenge.jwt.token',
          token: '654321',
        });
      });
    });

    it('resets back to credential login when 2FA challenge expires or is invalid (401)', async () => {
      mockAuthService.login.mockResolvedValueOnce({
        success: true,
        requires2FA: true,
        data: {
          requires2FA: true,
          challengeToken: 'expired.challenge.jwt',
          userId: '65f000000000000000000008',
        },
      });
      const expiredErr = new Error('Your two-factor login session has expired. Please sign in again.');
      expiredErr.status = 401;
      expiredErr.code = 'INVALID_OR_EXPIRED_2FA_CHALLENGE';
      expiredErr.data = { code: 'INVALID_OR_EXPIRED_2FA_CHALLENGE' };
      mockAuthService.verify2FALogin.mockRejectedValueOnce(expiredErr);

      const { container } = renderWithProviders(<LoginPage />);

      fireEvent.change(screen.getByPlaceholderText('name@example.com'), {
        target: { value: 'twofa@staging-tms.org' },
      });
      fireEvent.change(screen.getByPlaceholderText('••••••••'), {
        target: { value: 'ManagerPass@123' },
      });
      fireEvent.click(screen.getByRole('button', { name: /^sign in$/i }));

      const otpInput = await waitFor(() => screen.getByPlaceholderText('123456'));
      fireEvent.change(otpInput, { target: { value: '123456' } });
      fireEvent.submit(container.querySelector('form'));

      await waitFor(() => {
        expect(screen.getByPlaceholderText('name@example.com')).toBeDefined();
        expect(screen.getByRole('alert')).toBeDefined();
        expect(screen.getByText(/two-factor login session has expired/i)).toBeDefined();
      });
    });
  });
});
