import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { CheckCircle2, XCircle, Loader2, Shield, CreditCard, AlertTriangle, IndianRupee, FlaskConical } from 'lucide-react';
import { bookingService } from '../services/api';
import { useNavigate } from 'react-router-dom';

const loadRazorpayScript = () => {
    return new Promise((resolve) => {
        if (window.Razorpay) {
            resolve(true);
            return;
        }
        const script = document.createElement('script');
        script.src = 'https://checkout.razorpay.com/v1/checkout.js';
        script.async = true;
        script.onload = () => resolve(true);
        script.onerror = () => resolve(false);
        document.body.appendChild(script);
    });
};

/**
 * RazorpayPayment — drop-in Razorpay booking + payment flow component
 *
 * Props:
 *   property   — property object { _id, name, rentAmount, ... }
 *   onClose    — callback when the modal is dismissed
 *   onSuccess  — callback(bookingId) after payment verified
 */
export default function RazorpayPayment({ bookingId, property, onClose, onSuccess }) {
    const navigate = useNavigate();
    const [step, setStep] = useState('confirm'); // confirm | mock_confirm | paying | success | error
    const [isMockSubmitting, setIsMockSubmitting] = useState(false);
    const [mockOrderInfo, setMockOrderInfo] = useState(null);
    const [errorMsg, setErrorMsg] = useState('');
    const [feeBreakdown, setFeeBreakdown] = useState(null);
    const securityDeposit = property.depositAmount || (property.rentAmount * 2) || 1000;

    useEffect(() => {
        // Fetch real server-calculated platform fee breakdown preview
        (async () => {
            try {
                let hasMaint = false;
                const validBookingId = (typeof bookingId === 'object' && bookingId !== null) ? (bookingId._id || bookingId.id) : bookingId;
                if (validBookingId) {
                    try {
                        const bRes = await bookingService.getBookingById(validBookingId);
                        const bData = bRes?.data?.data || bRes?.data || bRes;
                        if (bData && bData.maintenanceSelected) hasMaint = true;
                    } catch (_) {}
                }

                const { platformService } = await import('../services/api');
                const res = await platformService.getFeePreview(securityDeposit, hasMaint);
                const raw = res?.data || res;
                if (raw) setFeeBreakdown(raw);
            } catch (_) {
                // Fallback default estimate if network unavailable
                setFeeBreakdown({
                    rentAmount: securityDeposit,
                    maintenanceFee: 0,
                    platformFee: Math.round(securityDeposit * 0.01),
                    platformFeePercentage: 1,
                    taxAmount: 0,
                    totalPayable: securityDeposit + Math.round(securityDeposit * 0.01)
                });
            }
        })();
    }, [securityDeposit, bookingId]);

    const totalPayable = feeBreakdown?.totalPayable || (securityDeposit + Math.round(securityDeposit * 0.01));

    const handlePayNow = async () => {
        setStep('paying');
        const validBookingId = (typeof bookingId === 'object' && bookingId !== null) ? (bookingId._id || bookingId.id) : bookingId;
        console.log('[RazorpayPayment] handlePayNow initiated with bookingId:', validBookingId);
        try {
            // 1) Create Razorpay order on backend for booking
            console.log('[RazorpayPayment] Calling createRazorpayOrder...');
            const res = await bookingService.createRazorpayOrder({ bookingId: validBookingId });
            console.log('[RazorpayPayment] createRazorpayOrder response:', res);

            const orderData = res.data?.data || res.data || res;
            const targetBookingId = orderData.bookingId || validBookingId;
            const orderId = orderData.razorpayOrderId || orderData.orderId;
            const isMockOrder = Boolean(orderData.isMock);

            console.log('[RazorpayPayment] Parsed order details:', {
                orderId,
                targetBookingId,
                amount: orderData.amount,
                isMockOrder,
                keyId: orderData.keyId
            });

            if (!orderId) {
                throw new Error('Razorpay order ID was not returned by the server.');
            }

            // Staging / Mock Payment Mode: NEVER load checkout.js, NEVER call new window.Razorpay
            if (isMockOrder) {
                console.log('[RazorpayPayment] Authoritative isMock signal detected. Bypassing Razorpay SDK.');
                setMockOrderInfo({
                    bookingId: targetBookingId,
                    razorpayOrderId: orderId,
                    orderId: orderId,
                    amount: orderData.amount,
                    currency: orderData.currency || 'INR'
                });
                setStep('mock_confirm');
                return;
            }

            // Live Razorpay Flow (isMock === false)
            console.log('[RazorpayPayment] Instantiating Razorpay checkout...');
            const loaded = await loadRazorpayScript();
            if (!loaded || !window.Razorpay) {
                console.error('[RazorpayPayment] window.Razorpay SDK not loaded!');
                setErrorMsg('Razorpay SDK failed to load. Please try again.');
                setStep('error');
                return;
            }

            const gatewayKey = orderData.keyId || import.meta.env.VITE_RAZORPAY_KEY_ID;
            if (!gatewayKey) {
                console.error('[RazorpayPayment] Missing payment gateway key configuration.');
                setErrorMsg('Payment gateway configuration is missing.');
                setStep('error');
                return;
            }

            const rzp = new window.Razorpay({
                key: gatewayKey,
                amount: orderData.amount,
                currency: orderData.currency || 'INR',
                order_id: orderId,
                name: 'TMS Platform',
                description: `Security deposit for ${property.name}`,
                theme: { color: '#6366f1' },
                handler: async (response) => {
                    console.log('[RazorpayPayment] Razorpay handler success callback:', response);
                    // 3) Verify payment on backend
                    try {
                        const verifyRes = await bookingService.verifyRazorpayPayment({
                            razorpayOrderId: response.razorpay_order_id,
                            razorpayPaymentId: response.razorpay_payment_id,
                            razorpaySignature: response.razorpay_signature,
                            bookingId: targetBookingId
                        });
                        console.log('[RazorpayPayment] Real verification response:', verifyRes);
                        setStep('success');
                        if (onSuccess) onSuccess(targetBookingId);
                    } catch (err) {
                        console.error('[RazorpayPayment] Real verification error:', err);
                        const errMsg = err?.response?.data?.message || err?.message || 'Payment verification failed. Please contact support.';
                        setErrorMsg(errMsg);
                        setStep('error');
                    }
                },
                modal: {
                    ondismiss: () => {
                        console.log('[RazorpayPayment] Razorpay modal dismissed by user');
                        setStep('confirm');
                    },
                },
            });
            console.log('[RazorpayPayment] Opening Razorpay checkout...');
            rzp.open();
        } catch (err) {
            console.error('[RazorpayPayment] handlePayNow parent catch error:', err);
            const errMsg = err?.response?.data?.message || err?.message || 'Failed to create payment order. Please try again.';
            setErrorMsg(errMsg);
            setStep('error');
        }
    };

    const handleSimulateMockPayment = async () => {
        if (isMockSubmitting) return;
        setIsMockSubmitting(true);
        const validBookingId = (typeof bookingId === 'object' && bookingId !== null) ? (bookingId._id || bookingId.id) : bookingId;
        const targetBookingId = mockOrderInfo?.bookingId || validBookingId;
        const targetOrderId = mockOrderInfo?.razorpayOrderId || mockOrderInfo?.orderId;
        console.log('[RazorpayPayment] Simulating mock payment for booking:', targetBookingId, 'orderId:', targetOrderId);
        try {
            const mockRes = await bookingService.processMockPayment({
                bookingId: targetBookingId,
                razorpayOrderId: targetOrderId
            });
            console.log('[RazorpayPayment] Mock payment response:', mockRes);
            setStep('success');
            if (onSuccess) {
                onSuccess(targetBookingId);
            }
        } catch (err) {
            console.error('[RazorpayPayment] Mock payment simulation error:', err);
            const errMsg = err?.response?.data?.message || err?.message || 'Mock payment simulation failed. Please try again.';
            setErrorMsg(errMsg);
            setStep('error');
        } finally {
            setIsMockSubmitting(false);
        }
    };

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            style={{ background: 'rgba(0,0,0,0.7)', backdropFilter: 'blur(8px)' }}
            onClick={(e) => { if (e.target === e.currentTarget) onClose?.(); }}
        >
            <motion.div
                initial={{ opacity: 0, scale: 0.92, y: 20 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.92, y: 20 }}
                className="w-full max-w-md rounded-3xl overflow-hidden shadow-2xl"
                style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)' }}
            >
                {/* Header */}
                <div
                    className="px-7 py-6 flex items-center gap-3"
                    style={{ background: 'linear-gradient(135deg, rgba(99,102,241,0.25), rgba(139,92,246,0.15))', borderBottom: '1px solid var(--border-color)' }}
                >
                    <div className="w-11 h-11 rounded-2xl flex items-center justify-center" style={{ background: '#6366f1' }}>
                        <CreditCard className="w-5 h-5 text-white" />
                    </div>
                    <div>
                        <h2 className="text-xl font-black" style={{ color: 'var(--text-primary)' }}>Book this Property</h2>
                        <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>{property.name}</p>
                    </div>
                </div>

                <div className="px-7 py-6">
                    <AnimatePresence mode="wait">

                        {/* ── CONFIRM STEP ── */}
                        {step === 'confirm' && (
                            <motion.div key="confirm" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="space-y-5">
                                {/* Breakdown */}
                                <div className="rounded-2xl p-5 space-y-3" style={{ background: 'var(--bg-page)', border: '1px solid var(--border-color)' }}>
                                    <p className="text-xs font-black uppercase tracking-widest mb-4" style={{ color: 'var(--text-muted)' }}>Payment Breakdown</p>
                                    
                                    <div className="flex items-center justify-between text-sm">
                                        <span style={{ color: 'var(--text-secondary)' }}>Deposit / Rent</span>
                                        <span className="font-bold" style={{ color: 'var(--text-primary)' }}>₹{securityDeposit.toLocaleString('en-IN')}</span>
                                    </div>

                                    {(feeBreakdown?.maintenanceFee > 0) && (
                                        <div className="flex items-center justify-between text-sm">
                                            <span style={{ color: 'var(--text-secondary)' }}>Maintenance &amp; Repairs</span>
                                            <span className="font-bold text-indigo-400">₹{feeBreakdown.maintenanceFee.toLocaleString('en-IN')}</span>
                                        </div>
                                    )}

                                    <div className="flex items-center justify-between text-sm">
                                        <span style={{ color: 'var(--text-secondary)' }}>
                                            TMS Platform Fee ({feeBreakdown?.platformFeePercentage || 1}%)
                                        </span>
                                        <span className="font-bold text-indigo-400">
                                            ₹{(feeBreakdown?.platformFee || Math.round(securityDeposit * 0.01)).toLocaleString('en-IN')}
                                        </span>
                                    </div>

                                    {(feeBreakdown?.taxAmount > 0) && (
                                        <div className="flex items-center justify-between text-sm">
                                            <span style={{ color: 'var(--text-secondary)' }}>Applicable Tax</span>
                                            <span className="font-bold" style={{ color: 'var(--text-primary)' }}>₹{feeBreakdown.taxAmount.toLocaleString('en-IN')}</span>
                                        </div>
                                    )}

                                    <div className="pt-3 flex items-center justify-between" style={{ borderTop: '1px solid var(--border-color)' }}>
                                        <span className="font-black text-sm" style={{ color: 'var(--text-primary)' }}>Total Payable</span>
                                        <span className="text-xl font-black" style={{ color: '#6366f1' }}>
                                            ₹{totalPayable.toLocaleString('en-IN')}
                                        </span>
                                    </div>
                                </div>

                                {/* Escrow notice */}
                                <div className="flex items-start gap-3 p-4 rounded-2xl" style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.2)' }}>
                                    <Shield className="w-5 h-5 text-emerald-400 flex-shrink-0 mt-0.5" />
                                    <div>
                                        <p className="text-sm font-bold text-emerald-400">Escrow Protected</p>
                                        <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                                            Your payment is held in secure escrow until the manager approves your booking. If rejected, you'll receive a full refund.
                                        </p>
                                    </div>
                                </div>

                                {/* Razorpay badge */}
                                <div className="flex items-center justify-center gap-2 py-2 opacity-50">
                                    <IndianRupee className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
                                    <span className="text-xs font-bold" style={{ color: 'var(--text-muted)' }}>Powered by Razorpay · 256-bit SSL Encrypted</span>
                                </div>

                                {/* Action buttons */}
                                <div className="flex gap-3 pt-1">
                                    <button
                                        onClick={onClose}
                                        className="flex-1 py-3.5 rounded-2xl font-bold text-sm transition-all"
                                        style={{ background: 'var(--bg-page)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}
                                    >
                                        Cancel
                                    </button>
                                    <motion.button
                                        whileHover={{ scale: 1.02 }}
                                        whileTap={{ scale: 0.98 }}
                                        onClick={() => handlePayNow()}
                                        className="flex-1 py-3.5 rounded-2xl font-black text-sm text-white shadow-lg transition-all"
                                        style={{ background: 'linear-gradient(135deg, #6366f1, #8b5cf6)', boxShadow: '0 4px 20px rgba(99,102,241,0.4)' }}
                                    >
                                        Pay Security Deposit
                                    </motion.button>
                                </div>
                            </motion.div>
                        )}

                        {/* ── MOCK CONFIRM / SIMULATION STEP ── */}
                        {step === 'mock_confirm' && (
                            <motion.div key="mock_confirm" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="space-y-5">
                                {/* Staging / Mock Indicator Badge */}
                                <div className="flex items-center justify-between p-3 rounded-2xl" style={{ background: 'rgba(245, 158, 11, 0.1)', border: '1px solid rgba(245, 158, 11, 0.3)' }}>
                                    <div className="flex items-center gap-2">
                                        <FlaskConical className="w-4 h-4 text-amber-400" />
                                        <span className="text-xs font-black uppercase tracking-wider text-amber-400">Staging / Mock Payment Mode</span>
                                    </div>
                                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300">SANDBOX</span>
                                </div>

                                {/* Mock Order Details Card */}
                                <div className="rounded-2xl p-5 space-y-3" style={{ background: 'var(--bg-page)', border: '1px solid var(--border-color)' }}>
                                    <p className="text-xs font-black uppercase tracking-widest mb-3" style={{ color: 'var(--text-muted)' }}>Mock Order Details</p>

                                    <div className="flex items-center justify-between text-sm">
                                        <span style={{ color: 'var(--text-secondary)' }}>Property</span>
                                        <span className="font-bold truncate max-w-[200px]" style={{ color: 'var(--text-primary)' }}>{property.name}</span>
                                    </div>

                                    <div className="flex items-center justify-between text-sm">
                                        <span style={{ color: 'var(--text-secondary)' }}>Order ID</span>
                                        <span className="font-mono text-xs font-bold text-indigo-400 truncate max-w-[200px]">{mockOrderInfo?.razorpayOrderId}</span>
                                    </div>

                                    <div className="flex items-center justify-between text-sm">
                                        <span style={{ color: 'var(--text-secondary)' }}>Total Amount</span>
                                        <span className="font-bold" style={{ color: 'var(--text-primary)' }}>₹{totalPayable.toLocaleString('en-IN')}</span>
                                    </div>

                                    <div className="pt-3 flex items-center justify-between" style={{ borderTop: '1px solid var(--border-color)' }}>
                                        <span className="font-black text-sm" style={{ color: 'var(--text-primary)' }}>Payable via Simulation</span>
                                        <span className="text-xl font-black text-amber-400">₹{totalPayable.toLocaleString('en-IN')}</span>
                                    </div>
                                </div>

                                {/* Staging Notice */}
                                <div className="flex items-start gap-3 p-4 rounded-2xl" style={{ background: 'rgba(99,102,241,0.08)', border: '1px solid rgba(99,102,241,0.2)' }}>
                                    <Shield className="w-5 h-5 text-indigo-400 flex-shrink-0 mt-0.5" />
                                    <div>
                                        <p className="text-sm font-bold text-indigo-400">Isolated Staging Transaction</p>
                                        <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                                            Mock payment simulation is enabled. No real funds, cards, or external Razorpay network calls will be made.
                                        </p>
                                    </div>
                                </div>

                                {/* Action buttons */}
                                <div className="flex gap-3 pt-1">
                                    <button
                                        onClick={onClose}
                                        disabled={isMockSubmitting}
                                        className="flex-1 py-3.5 rounded-2xl font-bold text-sm transition-all disabled:opacity-50"
                                        style={{ background: 'var(--bg-page)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}
                                    >
                                        Cancel
                                    </button>
                                    <motion.button
                                        whileHover={!isMockSubmitting ? { scale: 1.02 } : {}}
                                        whileTap={!isMockSubmitting ? { scale: 0.98 } : {}}
                                        onClick={handleSimulateMockPayment}
                                        disabled={isMockSubmitting}
                                        className="flex-1 py-3.5 rounded-2xl font-black text-sm text-white shadow-lg transition-all flex items-center justify-center gap-2 disabled:opacity-50"
                                        style={{ background: 'linear-gradient(135deg, #f59e0b, #d97706)', boxShadow: '0 4px 20px rgba(245,158,11,0.4)' }}
                                    >
                                        {isMockSubmitting ? (
                                            <>
                                                <Loader2 className="w-4 h-4 animate-spin text-white" />
                                                <span>Processing Mock...</span>
                                            </>
                                        ) : (
                                            <span>Simulate Mock Payment</span>
                                        )}
                                    </motion.button>
                                </div>
                            </motion.div>
                        )}

                        {/* ── PAYING STEP ── */}
                        {step === 'paying' && (
                            <motion.div key="paying" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                                className="flex flex-col items-center py-10 gap-5">
                                <div className="relative">
                                    <div className="w-20 h-20 rounded-full flex items-center justify-center" style={{ background: 'rgba(99,102,241,0.15)' }}>
                                        <Loader2 className="w-10 h-10 text-indigo-400 animate-spin" />
                                    </div>
                                </div>
                                <div className="text-center">
                                    <p className="font-black text-lg mb-1" style={{ color: 'var(--text-primary)' }}>Initializing Payment...</p>
                                    <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>Preparing secure payment order...</p>
                                </div>
                            </motion.div>
                        )}

                        {/* ── SUCCESS STEP ── */}
                        {step === 'success' && (
                            <motion.div key="success" initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }}
                                className="flex flex-col items-center py-8 gap-5 text-center">
                                <motion.div
                                    initial={{ scale: 0 }}
                                    animate={{ scale: 1 }}
                                    transition={{ type: 'spring', stiffness: 200, damping: 15, delay: 0.1 }}
                                    className="w-24 h-24 rounded-full flex items-center justify-center"
                                    style={{ background: 'rgba(16,185,129,0.15)' }}
                                >
                                    <CheckCircle2 className="w-12 h-12 text-emerald-400" />
                                </motion.div>
                                <div>
                                    <p className="font-black text-2xl mb-2" style={{ color: 'var(--text-primary)' }}>Payment Successful!</p>
                                    <p style={{ color: 'var(--text-secondary)' }} className="text-sm mb-2">
                                        Your booking is now under <strong>escrow review</strong>.
                                    </p>
                                    <p style={{ color: 'var(--text-muted)' }} className="text-xs">
                                        The manager will approve within 24–48 hours. You'll receive an email confirmation.
                                    </p>
                                </div>
                                <motion.button
                                    whileHover={{ scale: 1.02 }}
                                    onClick={() => bookingId ? navigate(`/bookings/${bookingId}`) : onClose?.()}
                                    className="px-8 py-3.5 rounded-2xl font-black text-white text-sm"
                                    style={{ background: 'linear-gradient(135deg, #10b981, #059669)', boxShadow: '0 4px 20px rgba(16,185,129,0.3)' }}
                                >
                                    Track Booking →
                                </motion.button>
                            </motion.div>
                        )}

                        {/* ── ERROR STEP ── */}
                        {step === 'error' && (
                            <motion.div key="error" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                                className="flex flex-col items-center py-8 gap-5 text-center">
                                <div className="w-20 h-20 rounded-full flex items-center justify-center" style={{ background: 'rgba(239,68,68,0.15)' }}>
                                    <XCircle className="w-10 h-10 text-red-400" />
                                </div>
                                <div>
                                    <p className="font-black text-xl mb-2" style={{ color: 'var(--text-primary)' }}>Payment Failed</p>
                                    <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>{errorMsg}</p>
                                </div>
                                <div className="flex gap-3 w-full">
                                    <button
                                        onClick={onClose}
                                        className="flex-1 py-3 rounded-2xl font-bold text-sm"
                                        style={{ background: 'var(--bg-page)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}
                                    >
                                        Close
                                    </button>
                                    <button
                                        onClick={() => setStep('confirm')}
                                        className="flex-1 py-3 rounded-2xl font-black text-white text-sm"
                                        style={{ background: '#ef4444' }}
                                    >
                                        Try Again
                                    </button>
                                </div>
                            </motion.div>
                        )}

                    </AnimatePresence>
                </div>
            </motion.div>
        </div>
    );
}
