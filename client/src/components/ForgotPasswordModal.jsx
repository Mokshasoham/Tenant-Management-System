import React from 'react';
import { useForm } from 'react-hook-form';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Mail, Send, CheckCircle2, Loader2, ArrowLeft } from 'lucide-react';
import { Input } from './PremiumUI';
import useAuthStore from '../context/authStore';
import { useLanguage } from '../context/LanguageContext';

const formatSafeForgotError = (err) => {
  const status = err?.status || err?.response?.status;
  const rawMessage = err?.message || err?.response?.data?.message || '';
  const retrySec = err?.retryAfterSeconds || err?.data?.retryAfterSeconds;

  if (status === 429) {
    if (retrySec) {
      const mins = Math.ceil(retrySec / 60);
      return `Too many password reset requests. Please try again in ${mins} minute${mins === 1 ? '' : 's'}.`;
    }
    return rawMessage || 'Too many password reset requests. Please try again shortly.';
  }

  if (status === 503 || err?.code === 'EMAIL_SERVICE_UNAVAILABLE' || err?.code === 'EMAIL_DELIVERY_FAILED') {
    return rawMessage || 'Password reset email service is currently unavailable. Please try again later.';
  }

  if (rawMessage.includes('timeout of') || rawMessage.includes('Network Error')) {
    return 'Unable to reach the server right now. Please try again in a moment.';
  }

  return rawMessage || 'Unable to process your request right now. Please try again.';
};

export default function ForgotPasswordModal({ isOpen, onClose }) {
    const { t } = useLanguage();
    const { register, handleSubmit, formState: { errors }, reset } = useForm();
    const [isSubmitted, setIsSubmitted] = React.useState(false);
    const [submittedMessage, setSubmittedMessage] = React.useState('');
    const [isLoading, setIsLoading] = React.useState(false);
    const [error, setError] = React.useState('');
    const isSubmittingRef = React.useRef(false);
    const forgotPassword = useAuthStore((state) => state.forgotPassword);

    React.useEffect(() => {
        if (!isOpen) {
            isSubmittingRef.current = false;
            setIsLoading(false);
            setIsSubmitted(false);
            setSubmittedMessage('');
            setError('');
            reset();
        }
    }, [isOpen, reset]);

    const onSubmit = async (data) => {
        if (isSubmittingRef.current || isLoading) {
            return;
        }
        isSubmittingRef.current = true;
        setIsLoading(true);
        setError('');
        try {
            const response = await forgotPassword(data.email.trim());
            setSubmittedMessage(
                response?.message ||
                'If an account exists for that email, password-reset instructions will be sent.'
            );
            setIsSubmitted(true);
        } catch (err) {
            setError(formatSafeForgotError(err));
        } finally {
            isSubmittingRef.current = false;
            setIsLoading(false);
        }
    };

    const handleClose = () => {
        if (isLoading) return;
        reset();
        setIsSubmitted(false);
        setSubmittedMessage('');
        setError('');
        onClose();
    };

    return (
        <AnimatePresence>
            {isOpen && (
                <div className="fixed inset-0 z-[60] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="forgot-password-heading">
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        onClick={handleClose}
                        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
                    />

                    <motion.div
                        initial={{ opacity: 0, scale: 0.9, y: 20 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.9, y: 20 }}
                        className="w-full max-w-md relative z-10"
                    >
                        <div className="p-8 rounded-3xl bg-white dark:bg-[#0B1424] border border-slate-200 dark:border-white/15 shadow-2xl overflow-hidden relative text-left transition-colors duration-300">
                            <button
                                type="button"
                                onClick={handleClose}
                                disabled={isLoading}
                                className="absolute top-4 right-4 p-2 text-slate-400 hover:text-slate-700 dark:text-slate-400 dark:hover:text-white transition-colors cursor-pointer disabled:opacity-40"
                                aria-label="Close modal"
                            >
                                <X className="w-5 h-5" />
                            </button>

                            {!isSubmitted ? (
                                <>
                                    <div className="w-12 h-12 rounded-2xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mb-6">
                                        <Mail className="w-6 h-6" />
                                    </div>

                                    <h2 id="forgot-password-heading" className="text-2xl font-black mb-2 text-slate-900 dark:text-white">
                                        {t('auth.forgotPasswordHeading', 'Forgot Password?')}
                                    </h2>
                                    <p className="text-slate-600 dark:text-slate-400 mb-6 font-medium text-xs leading-relaxed">
                                        {t('auth.resetPasswordDesc', 'Enter your registered email address to receive reset instructions')}
                                    </p>

                                    {error && (
                                        <div role="alert" className="bg-rose-500/10 border border-rose-500/25 text-rose-600 dark:text-rose-300 px-4 py-3 rounded-2xl mb-6 text-xs font-bold">
                                            {error}
                                        </div>
                                    )}

                                    <form onSubmit={handleSubmit(onSubmit)} className="space-y-5" noValidate aria-busy={isLoading}>
                                        <Input
                                            label={t('auth.email', 'Email Address')}
                                            type="email"
                                            disabled={isLoading}
                                            placeholder={t('auth.emailPlaceholder', 'you@example.com')}
                                            error={errors.email?.message}
                                            {...register('email', {
                                                required: t('errors.requiredField', 'Email is required'),
                                                pattern: {
                                                    value: /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i,
                                                    message: t('errors.invalidEmail', 'Invalid email address'),
                                                },
                                            })}
                                        />

                                        <button
                                            type="submit"
                                            disabled={isLoading}
                                            className="w-full py-3.5 rounded-2xl text-xs font-black uppercase tracking-wider text-white bg-gradient-to-r from-emerald-500 via-teal-600 to-emerald-600 shadow-xl shadow-emerald-500/25 hover:shadow-emerald-500/40 hover:-translate-y-0.5 active:scale-95 transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:transform-none"
                                        >
                                            {isLoading ? (
                                                <>
                                                    <Loader2 className="w-4 h-4 animate-spin" />
                                                    <span>Sending Reset Link...</span>
                                                </>
                                            ) : (
                                                <>
                                                    <span>{t('auth.sendResetLink', 'Send Reset Link')}</span>
                                                    <Send className="w-4 h-4" />
                                                </>
                                            )}
                                        </button>

                                        <button
                                            type="button"
                                            onClick={handleClose}
                                            disabled={isLoading}
                                            className="w-full py-2.5 rounded-xl text-xs font-bold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
                                        >
                                            <ArrowLeft className="w-3.5 h-3.5" />
                                            <span>{t('auth.backToLogin', 'Back to Sign In')}</span>
                                        </button>
                                    </form>
                                </>
                            ) : (
                                <div className="text-center py-4">
                                    <div className="w-16 h-16 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto mb-6">
                                        <CheckCircle2 className="w-10 h-10" />
                                    </div>
                                    <h2 id="forgot-password-heading" className="text-2xl font-black mb-3 text-slate-900 dark:text-white">
                                        Check Your Email
                                    </h2>
                                    <p className="text-slate-600 dark:text-slate-400 mb-3 font-medium text-xs leading-relaxed">
                                        {submittedMessage}
                                    </p>
                                    <p className="text-slate-500 dark:text-slate-400 mb-8 text-[11px] leading-relaxed">
                                        If you have a local password account with us, your reset link will arrive shortly and remain valid for 10 minutes. Check your spam folder if you do not see it.
                                    </p>
                                    <button
                                        type="button"
                                        onClick={handleClose}
                                        className="w-full py-3.5 rounded-2xl text-xs font-black uppercase tracking-wider text-white bg-gradient-to-r from-emerald-500 via-teal-600 to-emerald-600 shadow-xl shadow-emerald-500/25 hover:shadow-emerald-500/40 cursor-pointer"
                                    >
                                        {t('auth.backToLogin', 'Back to Sign In')}
                                    </button>
                                </div>
                            )}
                        </div>
                    </motion.div>
                </div>
            )}
        </AnimatePresence>
    );
}
