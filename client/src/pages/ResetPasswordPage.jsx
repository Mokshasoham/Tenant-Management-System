import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { motion } from 'framer-motion';
import { CheckCircle2, ArrowRight, Building2, AlertTriangle, Loader2, ArrowLeft, RefreshCw } from 'lucide-react';
import { Card, Button, Input } from '../components/PremiumUI';
import PageTransition from '../components/PageTransition';
import PublicNavbar from '../components/PublicNavbar';
import useAuthStore from '../context/authStore';
import { useLanguage } from '../context/LanguageContext';

const BACKGROUND_URL = "https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?q=80&w=2070&auto=format&fit=crop";

export default function ResetPasswordPage() {
    const { t } = useLanguage();
    const { token: paramToken } = useParams();
    const navigate = useNavigate();
    const { register, handleSubmit, watch, formState: { errors } } = useForm();
    const [capturedToken, setCapturedToken] = useState(() =>
        typeof paramToken === 'string' ? paramToken.trim() : ''
    );
    const [linkState, setLinkState] = useState('validating'); // 'validating' | 'valid' | 'invalid'
    const [invalidReason, setInvalidReason] = useState('');
    const [transientWarning, setTransientWarning] = useState('');
    const [isSubmitted, setIsSubmitted] = useState(false);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState('');
    const isSubmittingRef = useRef(false);
    const validatedTokenRef = useRef(null);
    const isMountedRef = useRef(true);
    const resetPassword = useAuthStore((state) => state.resetPassword);
    const validateResetToken = useAuthStore((state) => state.validateResetToken);

    const password = watch('password');
    const normalizedParamToken = typeof paramToken === 'string' ? paramToken.trim() : '';

    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
        };
    }, []);

    // Capture incoming route token in memory and immediately scrub it from browser URL/history
    useEffect(() => {
        if (normalizedParamToken && normalizedParamToken !== capturedToken) {
            setCapturedToken(normalizedParamToken);
        }
        if (
            normalizedParamToken &&
            typeof window !== 'undefined' &&
            typeof window.history?.replaceState === 'function' &&
            window.location?.pathname?.startsWith('/reset-password/')
        ) {
            window.history.replaceState(null, document.title, '/reset-password');
        }
    }, [normalizedParamToken, capturedToken]);

    const runTokenValidation = useCallback(async (tokenToVerify, forceRetry = false) => {
        if (!tokenToVerify) {
            setLinkState('invalid');
            setInvalidReason('This password reset link is incomplete or invalid.');
            return;
        }

        if (!forceRetry && validatedTokenRef.current === tokenToVerify) {
            return;
        }
        validatedTokenRef.current = tokenToVerify;

        if (typeof validateResetToken !== 'function') {
            setTransientWarning('');
            setLinkState('valid');
            return;
        }

        setLinkState('validating');
        setTransientWarning('');
        try {
            await validateResetToken(tokenToVerify);
            if (!isMountedRef.current) return;
            setTransientWarning('');
            setLinkState('valid');
        } catch (err) {
            if (!isMountedRef.current) return;
            const status = err?.status || err?.response?.status;
            if (status === 400 || status === 404 || err?.code === 'INVALID_OR_EXPIRED_TOKEN') {
                setTransientWarning('');
                setLinkState('invalid');
                setInvalidReason(
                    err?.message ||
                    'This password reset link is invalid, has expired, or has already been used.'
                );
            } else {
                // Allow retry of transient pre-check failure while keeping form usable
                validatedTokenRef.current = null;
                setTransientWarning(
                    'We could not pre-verify your reset link right now due to a temporary connection issue. You can retry verification or submit your new password directly.'
                );
                setLinkState('valid');
            }
        }
    }, [validateResetToken]);

    useEffect(() => {
        runTokenValidation(capturedToken, false);
    }, [capturedToken, runTokenValidation]);

    const handleRetryValidation = () => {
        runTokenValidation(capturedToken, true);
    };

    const onSubmit = async (data) => {
        if (isSubmittingRef.current || isLoading || linkState !== 'valid' || !capturedToken) {
            return;
        }
        isSubmittingRef.current = true;
        setIsLoading(true);
        setError('');
        try {
            await resetPassword(capturedToken, data.password);
            setTransientWarning('');
            setIsSubmitted(true);
        } catch (err) {
            const status = err?.status || err?.response?.status;
            const msg = err?.message || 'Failed to reset password. Link may be invalid or expired.';
            if (status === 400 && msg.toLowerCase().includes('token')) {
                setTransientWarning('');
                setLinkState('invalid');
                setInvalidReason('This password reset link is invalid, has expired, or has already been used.');
            } else {
                setError(msg);
            }
        } finally {
            isSubmittingRef.current = false;
            setIsLoading(false);
        }
    };

    return (
        <PageTransition>
            <div className="min-h-screen bg-background flex flex-col pt-20 relative overflow-hidden">
                <PublicNavbar />

                {/* Background Image */}
                <div className="absolute inset-0 z-0">
                    <img
                        src={BACKGROUND_URL}
                        alt="TMS Background"
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                    />
                    <div className="absolute inset-0 bg-black/60 backdrop-blur-[4px]" />
                </div>

                <div className="flex-1 flex items-center justify-center p-6 relative z-10">
                    <div className="w-full max-w-lg relative">
                        {/* Logo Section */}
                        <motion.div
                            initial={{ opacity: 0, y: -20 }}
                            animate={{ opacity: 1, y: 0 }}
                            className="flex flex-col items-center mb-10"
                        >
                            <div className="w-16 h-16 rounded-2xl bg-primary flex items-center justify-center shadow-2xl shadow-primary/30 mb-4">
                                <Building2 className="w-10 h-10 text-white" />
                            </div>
                            <h1 className="text-4xl font-black tracking-tighter text-white drop-shadow-lg">TMS</h1>
                            <p className="text-white/80 font-medium mt-1">Tenant Management System</p>
                        </motion.div>

                        <Card className="p-10 border-white/20 shadow-2xl">
                            {isSubmitted ? (
                                <div className="text-center py-4">
                                    <div className="w-20 h-20 rounded-full bg-green-500/20 flex items-center justify-center text-green-500 mx-auto mb-6">
                                        <CheckCircle2 className="w-12 h-12" />
                                    </div>
                                    <h2 className="text-3xl font-black mb-4 text-foreground">{t('auth.passwordResetSuccessTitle', 'Password Reset!')}</h2>
                                    <p className="text-muted-foreground mb-10 font-medium text-lg">
                                        {t('auth.passwordResetSuccessDesc', 'Your password has been successfully updated. You can now securely log in to your account.')}
                                    </p>
                                    <Button
                                        type="button"
                                        onClick={() => navigate('/login')}
                                        className="w-full py-5 text-xl font-black"
                                    >
                                        {t('auth.goToLogin', 'Go to Login')}
                                    </Button>
                                </div>
                            ) : linkState === 'validating' ? (
                                <div className="text-center py-8 flex flex-col items-center">
                                    <Loader2 className="w-12 h-12 animate-spin text-primary mb-4" />
                                    <h2 className="text-2xl font-black text-foreground mb-2">Verifying Reset Link</h2>
                                    <p className="text-muted-foreground font-medium text-sm">
                                        Please wait while we verify your password reset link...
                                    </p>
                                </div>
                            ) : linkState === 'invalid' ? (
                                <div className="text-center py-4">
                                    <div className="w-16 h-16 rounded-full bg-rose-500/15 flex items-center justify-center text-rose-500 mx-auto mb-6">
                                        <AlertTriangle className="w-9 h-9" />
                                    </div>
                                    <h2 className="text-2xl font-black mb-3 text-foreground">Reset Link Unavailable</h2>
                                    <p className="text-muted-foreground mb-8 font-medium text-sm leading-relaxed">
                                        {invalidReason || 'This password reset link is invalid, has expired, or has already been used.'}
                                    </p>
                                    <div className="space-y-3">
                                        <Button
                                            type="button"
                                            onClick={() => navigate('/login?forgotPassword=1')}
                                            className="w-full py-4 text-base font-black"
                                        >
                                            Request New Reset Link
                                        </Button>
                                        <button
                                            type="button"
                                            onClick={() => navigate('/login')}
                                            className="w-full py-3 rounded-xl text-sm font-bold text-muted-foreground hover:text-foreground transition-colors flex items-center justify-center gap-2 cursor-pointer"
                                        >
                                            <ArrowLeft className="w-4 h-4" />
                                            <span>{t('auth.backToLogin', 'Back to Sign In')}</span>
                                        </button>
                                    </div>
                                </div>
                            ) : (
                                <>
                                    <h2 className="text-3xl font-black text-foreground mb-2">{t('auth.resetPassword', 'Reset Password')}</h2>
                                    <p className="text-muted-foreground mb-8 font-medium">{t('auth.enterNewPasswordDesc', 'Please enter your new password below.')}</p>

                                    {transientWarning && (
                                        <div role="status" className="bg-amber-500/10 border border-amber-500/25 text-amber-700 dark:text-amber-300 px-4 py-3 rounded-xl mb-6 text-xs font-semibold flex flex-col gap-2">
                                            <span>{transientWarning}</span>
                                            <button
                                                type="button"
                                                onClick={handleRetryValidation}
                                                className="inline-flex items-center gap-1.5 font-bold underline w-fit cursor-pointer"
                                            >
                                                <RefreshCw className="w-3.5 h-3.5" />
                                                <span>Retry verification</span>
                                            </button>
                                        </div>
                                    )}

                                    {error && (
                                        <div role="alert" className="bg-destructive/10 border border-destructive/20 text-destructive px-4 py-3 rounded-xl mb-8 text-sm font-semibold">
                                            {error}
                                        </div>
                                    )}

                                    <form onSubmit={handleSubmit(onSubmit)} className="space-y-6" noValidate aria-busy={isLoading}>
                                        <Input
                                            label={t('auth.newPassword', 'New Password')}
                                            type="password"
                                            disabled={isLoading}
                                            placeholder="••••••••"
                                            error={errors.password?.message}
                                            {...register('password', {
                                                required: 'Password is required',
                                                minLength: { value: 8, message: 'At least 8 characters' },
                                                pattern: {
                                                    value: /(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])/,
                                                    message: 'Must include uppercase, lowercase, number, and special character (@$!%*?&)',
                                                },
                                            })}
                                        />

                                        <Input
                                            label={t('auth.confirmNewPassword', 'Confirm New Password')}
                                            type="password"
                                            disabled={isLoading}
                                            placeholder="••••••••"
                                            error={errors.confirmPassword?.message}
                                            {...register('confirmPassword', {
                                                required: 'Please confirm your password',
                                                validate: (value) => value === password || 'Passwords do not match',
                                            })}
                                        />

                                        <Button
                                            type="submit"
                                            disabled={isLoading}
                                            className="w-full py-4 text-lg flex items-center justify-center gap-2"
                                        >
                                            {isLoading ? (
                                                <>
                                                    <Loader2 className="w-5 h-5 animate-spin" />
                                                    <span>{t('auth.updatingPassword', 'Updating Password...')}</span>
                                                </>
                                            ) : (
                                                <>
                                                    <span>{t('auth.resetPassword', 'Reset Password')}</span>
                                                    <ArrowRight className="w-5 h-5" />
                                                </>
                                            )}
                                        </Button>

                                        <button
                                            type="button"
                                            onClick={() => navigate('/login')}
                                            disabled={isLoading}
                                            className="w-full py-2 text-sm font-bold text-muted-foreground hover:text-foreground transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40"
                                        >
                                            <ArrowLeft className="w-4 h-4" />
                                            <span>{t('auth.backToLogin', 'Back to Sign In')}</span>
                                        </button>
                                    </form>
                                </>
                            )}
                        </Card>
                    </div>
                </div>
            </div>
        </PageTransition>
    );
}
