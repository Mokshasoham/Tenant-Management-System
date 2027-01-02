import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { leaseService, paymentService, maintenanceService, notificationService, bookingService, visitService, propertyService, billService, autoPayService, feedbackService } from '../../services/api';
import {
    Building2, CreditCard, Wrench, MessageSquare, CheckCircle2,
    Calendar, Clock, AlertTriangle, FileText, Wallet, Bell,
    Home, Star, Sparkles, ArrowRight, XCircle, RefreshCw, Plus, ChevronDown, ChevronUp,
    ChevronLeft, ChevronRight, X, FileSignature, Heart, Scale, Bookmark, Compass, HelpCircle, ShieldCheck
} from 'lucide-react';
import { cn } from '../../utils/cn';
import { CalendarWidget } from '../../components/dashboard/Widgets';
import UpcomingImportantCard from '../../components/dashboard/UpcomingImportantCard';
import { useLanguage } from '../../context/LanguageContext';
import NextPaymentCard from '../../components/dashboard/NextPaymentCard';
import { calculateNextPaymentDue } from '../../utils/paymentSchedule';

const getStatusStyle = (status) => ({
    active: 'text-emerald-500 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/20',
    expired: 'text-rose-500 dark:text-rose-400 bg-rose-500/10 border-rose-500/20',
    pending: 'text-amber-500 dark:text-amber-400 bg-amber-500/10 border-amber-500/20',
})[status] || 'text-muted-foreground bg-muted border-border';
const STATUS_COLOR = {
    paid: 'text-emerald-600 bg-emerald-500/10 border-emerald-500/20 dark:text-emerald-400',
    pending: 'text-amber-600 bg-amber-500/10 border-amber-500/20 dark:text-amber-400',
    overdue: 'text-rose-600 bg-rose-500/10 border-rose-500/20 dark:text-rose-400',
    partial: 'text-blue-600 bg-blue-500/10 border-blue-500/20 dark:text-blue-400',
};

const STATUS_ICON = {
    paid: CheckCircle2,
    pending: Clock,
    overdue: AlertTriangle,
    partial: CreditCard,
};

const getBookingStatusDisplay = (b) => {
    if (b.status === 'pending') {
        return { label: 'Pending Approval', class: 'bg-amber-500/10 border-amber-500/20 text-amber-500', isPayable: false };
    }
    if (b.status === 'approved' && (b.paymentStatus === 'pending' || b.paymentStatus === 'failed')) {
        return { label: 'Approved – Awaiting Deposit Payment', class: 'bg-indigo-500/10 border-indigo-500/20 text-indigo-500 animate-pulse', isPayable: true };
    }
    if (b.status === 'approved' && b.paymentStatus === 'paid') {
        return { label: 'Deposit Paid – Confirmed', class: 'bg-emerald-500/10 border-emerald-500/20 text-emerald-500', isPayable: false };
    }
    if (b.status === 'active' || b.status === 'completed') {
        return { label: 'Lease Active', class: 'bg-emerald-500/10 border-emerald-500/20 text-emerald-500', isPayable: false };
    }
    if (b.status === 'rejected') {
        return { label: 'Rejected', class: 'bg-rose-500/10 border-rose-500/20 text-rose-500', isPayable: false };
    }
    if (b.status === 'cancelled') {
        return { label: 'Cancelled', class: 'bg-muted border-border text-muted-foreground', isPayable: false };
    }
    return { label: b.status?.toUpperCase() || '—', class: 'bg-blue-500/10 border-blue-500/20 text-blue-500', isPayable: false };
};

function LeaseProgress({ start, end }) {
    const startDate = new Date(start);
    const endDate = new Date(end);
    const now = new Date();
    const total = endDate - startDate;
    const elapsed = now - startDate;
    const pct = Math.max(0, Math.min(100, Math.round((elapsed / total) * 100)));
    const daysLeft = Math.max(0, Math.ceil((endDate - now) / (1000 * 60 * 60 * 24)));
    const monthsLeft = Math.ceil(daysLeft / 30);

    return (
        <div className="space-y-2">
            <div className="flex items-center justify-between text-xs font-bold">
                <span className="text-muted-foreground/60">{new Date(start).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}</span>
                <span className="text-emerald-500 dark:text-emerald-400">{pct}% complete</span>
                <span className="text-muted-foreground/60">{new Date(end).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}</span>
            </div>
            <div className="h-2 rounded-full bg-muted overflow-hidden">
                <motion.div className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-400"
                    initial={{ width: 0 }} animate={{ width: `${pct}%` }}
                    transition={{ delay: 0.5, duration: 1.2, ease: 'easeOut' }} />
            </div>
            <p className="text-[10px] text-muted-foreground/40 text-right">{monthsLeft} month{monthsLeft !== 1 ? 's' : ''} remaining</p>
        </div>
    );
}

function PaymentCountdown({ dueDate, amount, isEstimate, propertyName, onPayRent }) {
    return (
        <NextPaymentCard
            dueDate={dueDate}
            amount={amount}
            isEstimate={isEstimate}
            propertyName={propertyName}
            onPayRent={onPayRent}
        />
    );
}

export default function TenantDashboard({ user, navigate }) {
    const { t, language, formatDate } = useLanguage();
    const [searchQuery, setSearchQuery] = useState('');
    const [lease, setLease] = useState(null);
    const [activeLeases, setActiveLeases] = useState([]);
    const [pastLeases, setPastLeases] = useState([]);
    const [completedStackOpen, setCompletedStackOpen] = useState(false);
    const [bookingsStackOpen, setBookingsStackOpen] = useState(false);
    const [activePaymentIndex, setActivePaymentIndex] = useState(0);
    const [payments, setPayments] = useState([]);
    const [maintenance, setMaintenance] = useState([]);
    const [notifications, setNotifications] = useState([]);
    const [unread, setUnread] = useState(0);
    const [expandedNotifs, setExpandedNotifs] = useState({});
    const [bookings, setBookings] = useState([]);
    const [bookingTotal, setBookingTotal] = useState(0);
    const [autoPays, setAutoPays] = useState([]);
    const [feedbackEligibility, setFeedbackEligibility] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);

    // My Messages calendar states and helper functions
    const [showCalendar, setShowCalendar] = useState(false);
    const [calendarMonth, setCalendarMonth] = useState(new Date());
    const [selectedDate, setSelectedDate] = useState(null);

    const getDaysInMonth = (date) => {
        const year = date.getFullYear();
        const month = date.getMonth();
        return new Date(year, month + 1, 0).getDate();
    };

    const getFirstDayOfMonth = (date) => {
        const year = date.getFullYear();
        const month = date.getMonth();
        return new Date(year, month, 1).getDay();
    };

    const handlePrevMonth = () => {
        setCalendarMonth(prev => new Date(prev.getFullYear(), prev.getMonth() - 1, 1));
    };

    const handleNextMonth = () => {
        setCalendarMonth(prev => new Date(prev.getFullYear(), prev.getMonth() + 1, 1));
    };

    const getLocalDateString = (dateObj) => {
        if (!dateObj) return '';
        const d = new Date(dateObj);
        const year = d.getFullYear();
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    };

    const recordDates = new Set(
        notifications.map(n => getLocalDateString(n.createdAt))
    );

    const formatTimeAgo = (dateStr) => {
        const date = new Date(dateStr);
        const now = new Date();
        const diffMs = now - date;
        const diffMins = Math.floor(diffMs / 60000);
        const diffHours = Math.floor(diffMs / 3600000);
        
        if (diffMins < 1) return 'Just now';
        if (diffMins < 60) return `${diffMins}m ago`;
        if (diffHours < 24) {
            if (date.getDate() === now.getDate()) {
                return `${diffHours}h ago`;
            }
            return 'Yesterday';
        }
        if (diffHours < 48 && date.getDate() === new Date(now - 86400000).getDate()) return 'Yesterday';
        return date.toLocaleDateString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    };

    const displayedNotifications = selectedDate 
        ? notifications.filter(n => getLocalDateString(n.createdAt) === selectedDate)
        : notifications;

    const scrollRef = useRef(null);

    const scrollActiveLeases = (direction) => {
        if (scrollRef.current) {
            const { scrollLeft, clientWidth } = scrollRef.current;
            const scrollTo = direction === 'left' 
                ? scrollLeft - clientWidth 
                : scrollLeft + clientWidth;
            scrollRef.current.scrollTo({ left: scrollTo, behavior: 'smooth' });
        }
    };

    useEffect(() => {
        const fetchAll = async () => {
            try {
                const [leaseRes, payRes, maintRes, notifRes, unreadRes, bookingRes, autoPayRes] = await Promise.allSettled([
                    leaseService.getMyLease(),
                    billService.getMyBills(),
                    maintenanceService.getAllRequests({ limit: 5 }),
                    notificationService.getMyNotifications({ limit: 100 }),
                    notificationService.getUnreadCount(),
                    bookingService.getMyBookings(),
                    autoPayService.getMyAutoPays(),
                ]);

                if (leaseRes.status === 'fulfilled') {
                    const resVal = leaseRes.value || {};
                    setLease(resVal.data || null);
                    setActiveLeases(resVal.activeLeases || (resVal.data ? [resVal.data] : []));
                    setPastLeases(resVal.pastLeases || []);
                }
                if (payRes.status === 'fulfilled') setPayments(payRes.value?.data || []);
                if (maintRes.status === 'fulfilled') setMaintenance(maintRes.value?.data?.data || maintRes.value?.data || []);
                if (notifRes.status === 'fulfilled') setNotifications(notifRes.value?.data?.data || notifRes.value?.data || []);
                if (unreadRes.status === 'fulfilled') setUnread(unreadRes.value?.data?.count || 0);
                if (bookingRes.status === 'fulfilled') {
                    const bData = bookingRes.value?.data || [];
                    setBookings(bData);
                    setBookingTotal(bookingRes.value?.pagination?.total ?? bData.length);
                }
                if (autoPayRes.status === 'fulfilled') setAutoPays(autoPayRes.value?.data?.data || autoPayRes.value?.data || []);
            } catch (e) { setError('Failed to load dashboard'); }
            finally { setLoading(false); }
        };
        fetchAll();
    }, []);

    useEffect(() => {
        if (activeLeases && activeLeases.length > 0 && activeLeases[0]?._id) {
            feedbackService.getEligibility(activeLeases[0]._id)
                .then(res => {
                    if (res?.data?.data) {
                        setFeedbackEligibility(res.data.data);
                    }
                })
                .catch(() => {});
        }
    }, [activeLeases]);

    // Synchronize background read states instantly
    useEffect(() => {
        const handleRead = (e) => {
            const { id } = e.detail;
            setNotifications(prev => prev.map(x => x._id === id ? { ...x, read: true, isRead: true } : x));
            setUnread(c => Math.max(0, c - 1));
        };
        window.addEventListener('notificationMarkedRead', handleRead);
        return () => window.removeEventListener('notificationMarkedRead', handleRead);
    }, []);

    const pendingPayment = payments.find(p => ['pending', 'overdue', 'partially_paid', 'generated'].includes(p.status));
    const paidThisYear = payments.filter(p => p.status === 'paid').length;
    const totalSpend = payments.filter(p => p.status === 'paid').reduce((s, p) => s + (p.amountPaid || p.amount || 0), 0);
    const onTimeRate = payments.length > 0 ? Math.round((payments.filter(p => p.status === 'paid').length / payments.length) * 100) : 100;

    const handleDeleteNotif = async (id) => {
        try {
            await notificationService.deleteNotification(id);
            setNotifications(prev => prev.filter(n => n._id !== id));
            const deletedNotif = notifications.find(n => n._id === id);
            if (deletedNotif && !deletedNotif.read) {
                setUnread(c => Math.max(0, c - 1));
            }
        } catch (err) {
            console.error('Failed to delete notification', err);
        }
    };

    const getActivePaymentsToShow = () => {
        if (!activeLeases || activeLeases.length === 0) return [];
        const activeAutoPayMap = new Set(
            (autoPays || [])
                .filter(ap => ap.status === 'active')
                .map(ap => ap.lease?._id ? ap.lease._id.toString() : (ap.lease ? ap.lease.toString() : ''))
        );

        return activeLeases.map(activeLease => {
            if (!activeLease) return null;
            const now = new Date();
            const endDate = activeLease.endDate ? new Date(activeLease.endDate) : null;
            const isSameDay = endDate && !isNaN(endDate.getTime()) &&
                endDate.getFullYear() === now.getFullYear() &&
                endDate.getMonth() === now.getMonth() &&
                endDate.getDate() === now.getDate();
            const isPastEnd = endDate && !isNaN(endDate.getTime()) ? (endDate < now && !isSameDay) : false;

            if (activeLease.status !== 'active' || isPastEnd || activeLease.isMoveOutFinalized) {
                return null;
            }

            const schedule = calculateNextPaymentDue(activeLease, payments);
            if (!schedule || !schedule.nextPaymentDueAt) return null;
            const leaseIdStr = activeLease._id ? activeLease._id.toString() : '';
            return {
                id: schedule.paymentId || activeLease._id,
                leaseId: activeLease._id ? activeLease._id.toString() : (activeLease.id || ''),
                propertyId: activeLease.property?._id ? activeLease.property._id.toString() : (activeLease.property ? activeLease.property.toString() : ''),
                dueDate: schedule.nextPaymentDueAt,
                amount: schedule.totalDue ?? schedule.amount ?? activeLease.rentAmount,
                rentAmount: schedule.rentAmount ?? activeLease.rentAmount,
                lateFee: schedule.lateFee ?? 0,
                daysLate: schedule.daysLate ?? 0,
                totalDue: schedule.totalDue ?? schedule.amount ?? activeLease.rentAmount,
                lateFeePerDay: schedule.lateFeePerDay ?? (activeLease.lateFeePerDay || 100),
                propertyName: activeLease.property?.name || 'TMS Rental',
                isEstimate: schedule.isEstimate,
                isConfirmed: !schedule.isEstimate,
                isOverdue: schedule.isOverdue || schedule.status === 'overdue',
                isDueToday: schedule.isDueToday || schedule.status === 'due',
                isAutoPayActive: activeAutoPayMap.has(leaseIdStr),
                status: schedule.status
            };
        }).filter(Boolean);
    };

    const activePaymentsToShow = getActivePaymentsToShow();
    const nextEstimatedPayments = activePaymentsToShow.filter(p => p.isEstimate);

    // Two-Finger Trackpad & Touch Swipe Handler Scoped Strictly to Next Payment Card
    const nextPaymentSwipeLockRef = useRef(false);
    const nextPaymentSwipeDeltaRef = useRef({ x: 0, y: 0, lastTime: 0 });
    const nextPaymentTouchStartRef = useRef({ x: 0, y: 0, time: 0 });

    const switchPaymentIndex = (direction) => {
        if (nextPaymentSwipeLockRef.current) return;
        if (!activePaymentsToShow || activePaymentsToShow.length <= 1) return;

        if (direction === 'next') {
            // Swipe Left -> Next Payment
            if (activePaymentIndex < activePaymentsToShow.length - 1) {
                nextPaymentSwipeLockRef.current = true;
                nextPaymentSwipeDeltaRef.current = { x: 0, y: 0, lastTime: 0 };
                setActivePaymentIndex((prev) => prev + 1);
                setTimeout(() => {
                    nextPaymentSwipeLockRef.current = false;
                }, 450);
            }
        } else if (direction === 'prev') {
            // Swipe Right -> Previous Payment
            if (activePaymentIndex > 0) {
                nextPaymentSwipeLockRef.current = true;
                nextPaymentSwipeDeltaRef.current = { x: 0, y: 0, lastTime: 0 };
                setActivePaymentIndex((prev) => prev - 1);
                setTimeout(() => {
                    nextPaymentSwipeLockRef.current = false;
                }, 450);
            }
        }
    };

    const handleNextPaymentWheel = (e) => {
        if (nextPaymentSwipeLockRef.current) return;
        if (!activePaymentsToShow || activePaymentsToShow.length <= 1) return;

        const absX = Math.abs(e.deltaX);
        const absY = Math.abs(e.deltaY);

        // Protect vertical scrolling: if vertical is dominant or horizontal is negligible, return
        if (absY >= absX || absX < 3 || absX < absY * 1.3) {
            return;
        }

        const now = Date.now();
        // Reset if user paused for > 250ms
        if (now - nextPaymentSwipeDeltaRef.current.lastTime > 250) {
            nextPaymentSwipeDeltaRef.current.x = 0;
            nextPaymentSwipeDeltaRef.current.y = 0;
        }
        nextPaymentSwipeDeltaRef.current.lastTime = now;
        nextPaymentSwipeDeltaRef.current.x += e.deltaX;
        nextPaymentSwipeDeltaRef.current.y += e.deltaY;

        // FAST SWIPE (FLICK)
        // Moving fingers Left -> deltaX >= 28 -> Next Payment
        if (e.deltaX >= 28) {
            switchPaymentIndex('next');
            return;
        }
        // Moving fingers Right -> deltaX <= -28 -> Prev Payment
        if (e.deltaX <= -28) {
            switchPaymentIndex('prev');
            return;
        }

        // SLOW SWIPE (ACCUMULATED THRESHOLD)
        const SWIPE_THRESHOLD = 45;
        if (nextPaymentSwipeDeltaRef.current.x >= SWIPE_THRESHOLD) {
            switchPaymentIndex('next');
        } else if (-nextPaymentSwipeDeltaRef.current.x >= SWIPE_THRESHOLD) {
            switchPaymentIndex('prev');
        }
    };

    const handleNextPaymentTouchStart = (e) => {
        if (e.touches && e.touches.length > 0) {
            nextPaymentTouchStartRef.current = {
                x: e.touches[0].clientX,
                y: e.touches[0].clientY,
                time: Date.now()
            };
        }
    };

    const handleNextPaymentTouchEnd = (e) => {
        if (nextPaymentSwipeLockRef.current || !e.changedTouches || e.changedTouches.length === 0) return;
        if (!activePaymentsToShow || activePaymentsToShow.length <= 1) return;

        const diffX = nextPaymentTouchStartRef.current.x - e.changedTouches[0].clientX; // positive = swipe left
        const diffY = nextPaymentTouchStartRef.current.y - e.changedTouches[0].clientY;
        const absX = Math.abs(diffX);
        const absY = Math.abs(diffY);

        if (absY >= absX || absX < 35 || absX < absY * 1.3) return;

        if (diffX > 0) {
            switchPaymentIndex('next');
        } else if (diffX < 0) {
            switchPaymentIndex('prev');
        }
    };

    const trulyActiveLeases = activeLeases.filter(l => new Date(l.endDate) > new Date());
    const completedLeases = [
        ...pastLeases,
        ...activeLeases.filter(l => new Date(l.endDate) <= new Date())
    ];
    const uniqueCompletedLeases = Array.from(new Map(completedLeases.map(l => [l._id, l])).values());

    const pendingTenantBookings = bookings.filter(b => b.status === 'pending');
    const approvedTenantBookings = bookings.filter(b => b.status === 'approved');
    const upcomingMoveIns = bookings.filter(b => b.status === 'approved' && b.paymentStatus === 'paid' && new Date(b.startDate) > new Date());
    const historicalBookings = bookings.filter(b => ['completed', 'rejected', 'cancelled'].includes(b.status));

    if (loading) {
        return (
            <div className="flex items-center justify-center h-64">
                <div className="text-center space-y-3">
                    <div className="w-12 h-12 rounded-full border-2 border-emerald-500/30 border-t-emerald-500 animate-spin mx-auto" />
                    <p className="text-muted-foreground/60 text-sm">{t('dashboard.loading')}</p>
                </div>
            </div>
        );
    }

    const isLeaseExpired = lease && new Date(lease.endDate) < new Date();
    if (isLeaseExpired && lease.leaseDecision === 'pending') {
        return (
            <div className="min-h-[70vh] flex flex-col justify-center items-center px-4 py-8">
                <div className="w-full max-w-xl bg-card border border-border rounded-3xl p-8 text-center space-y-6 shadow-2xl">
                    <div className="mx-auto w-16 h-16 rounded-2xl bg-rose-500/10 flex items-center justify-center border border-rose-500/20">
                        <AlertTriangle className="w-8 h-8 text-rose-500" />
                    </div>
                    <div className="space-y-2">
                        <h1 className="text-2xl font-black text-foreground">Lease Expired</h1>
                        <p className="text-sm text-muted-foreground">
                            Your lease agreement has expired. You must select whether to request a renewal or submit a move-out notice to proceed.
                        </p>
                    </div>
                    <div className="flex flex-col sm:flex-row gap-4 pt-2">
                        <button
                            onClick={() => navigate(lease?._id ? `/lease-renewal?leaseId=${lease._id}` : '/lease-renewal')}
                            className="flex-1 py-3 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl transition-all"
                        >
                            Renew Lease
                        </button>
                        <button
                            onClick={() => navigate(lease?._id ? `/move-out?leaseId=${lease._id}` : '/move-out')}
                            className="flex-1 py-3 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-xl transition-all"
                        >
                            Move Out
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-5 pb-8">
            <style dangerouslySetInnerHTML={{__html: `
                .scrollbar-none::-webkit-scrollbar {
                    display: none;
                }
            `}} />
            {error && (
                <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-400 text-sm">{error}</div>
            )}

            <motion.div initial={{ opacity: 0, y: -20 }} animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
                className="relative overflow-hidden rounded-3xl p-6 md:p-8"
                style={{ background: 'linear-gradient(135deg, #064e3b 0%, #065f46 30%, #059669 60%, #10b981 100%)' }}>
                <div className="absolute -top-20 -right-20 w-60 h-60 rounded-full bg-emerald-400/20 blur-3xl animate-pulse" />
                <div className="relative z-10 flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
                    <div>
                        <div className="flex items-center gap-2 mb-3">
                            <span className="px-3 py-1 rounded-full bg-white/20 backdrop-blur-sm border border-white/20 text-xs font-black text-white uppercase tracking-widest flex items-center gap-1.5">
                                <Sparkles className="w-3 h-3" /> {t('dashboard.residentPortal')}
                            </span>
                        </div>
                        <h1 className="text-4xl md:text-5xl font-black text-white tracking-tight leading-tight">
                            {t('dashboard.welcomeHome')},<br />
                            <span className="text-emerald-200">{user?.firstName}! 🏡</span>
                        </h1>
                    </div>
                    <div className="flex gap-3 flex-shrink-0 flex-wrap">
                        {[
                            { label: t('dashboard.paymentsMade'), value: paidThisYear },
                            { label: t('dashboard.onTimeRate'), value: `${onTimeRate}%` },
                            { label: t('dashboard.totalPaid'), value: `₹${(totalSpend / 1000).toFixed(0)}K` },
                        ].map(s => (
                            <div key={s.label} className="text-center px-4 py-3 rounded-2xl bg-white/10 backdrop-blur-md border border-white/20 min-w-[70px]">
                                <p className="text-xl font-black text-white">{s.value}</p>
                                <p className="text-[9px] font-black text-emerald-200/60 uppercase tracking-widest mt-0.5">{s.label}</p>
                            </div>
                        ))}
                    </div>
                </div>
            </motion.div>



            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                {/* Leases Column (Left 2 columns) */}
                <div className="lg:col-span-2 space-y-4">
                    <div className="flex items-center justify-between px-1">
                        <div className="flex items-center gap-2">
                            <Building2 className="w-5 h-5 text-emerald-500" />
                            <h2 className="text-lg font-black text-foreground tracking-tight">{t('dashboard.myLeaseAgreements', 'My Lease Agreements')}</h2>
                        </div>
                        <span className="px-3 py-1 rounded-full bg-muted border border-border text-[10px] font-black text-muted-foreground uppercase tracking-widest">
                            {t('dashboard.totalLeases', 'Total Leases: {{total}} ({{active}} Active, {{completed}} Completed)', { total: activeLeases.length + pastLeases.length, active: trulyActiveLeases.length, completed: uniqueCompletedLeases.length })}
                        </span>
                    </div>

                    {trulyActiveLeases.length > 0 ? (
                        <div className="relative group/scroll">
                            {/* Left Navigation Arrow */}
                            {trulyActiveLeases.length > 1 && (
                                <motion.button
                                    whileHover={{ scale: 1.1 }}
                                    whileTap={{ scale: 0.9 }}
                                    onClick={() => scrollActiveLeases('left')}
                                    className="absolute left-3 top-1/2 -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-background/80 hover:bg-background border border-border shadow-lg flex items-center justify-center text-foreground backdrop-blur-sm opacity-0 group-hover/scroll:opacity-100 transition-opacity duration-300"
                                >
                                    <ChevronLeft className="w-5 h-5 text-muted-foreground" />
                                </motion.button>
                            )}

                            {/* Right Navigation Arrow */}
                            {trulyActiveLeases.length > 1 && (
                                <motion.button
                                    whileHover={{ scale: 1.1 }}
                                    whileTap={{ scale: 0.9 }}
                                    onClick={() => scrollActiveLeases('right')}
                                    className="absolute right-3 top-1/2 -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-background/80 hover:bg-background border border-border shadow-lg flex items-center justify-center text-foreground backdrop-blur-sm opacity-0 group-hover/scroll:opacity-100 transition-opacity duration-300"
                                >
                                    <ChevronRight className="w-5 h-5 text-muted-foreground" />
                                </motion.button>
                            )}

                            {/* Horizontal Scroll Wrapper */}
                            <div
                                ref={scrollRef}
                                className="flex gap-4 overflow-x-auto snap-x snap-mandatory scrollbar-none pb-2"
                                style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }}
                            >
                                {trulyActiveLeases.map((activeLease) => (
                                    <motion.div
                                        key={activeLease._id}
                                        initial={{ opacity: 0, y: 20 }}
                                        animate={{ opacity: 1, y: 0 }}
                                        className="snap-start shrink-0 w-full rounded-2xl border border-border bg-card/40 backdrop-blur-sm p-6 relative overflow-hidden group flex flex-col justify-between"
                                    >
                                        <div className="absolute top-0 right-0 w-64 h-64 bg-indigo-500/5 dark:bg-indigo-600/10 blur-[80px] -mr-32 -mt-32 rounded-full" />
                                        <div>
                                            <div className="flex items-start justify-between mb-4">
                                                <div>
                                                    <div className="flex items-center gap-2 mb-1.5">
                                                        <div className={cn("w-2 h-2 rounded-full", (activeLease.status === 'pending' && activeLease.signature) ? "bg-indigo-400 animate-pulse" : "bg-emerald-400 animate-pulse")} />
                                                        <span className={cn("text-[10px] font-black uppercase tracking-widest", (activeLease.status === 'pending' && activeLease.signature) ? "text-indigo-400" : "text-emerald-400")}>
                                                            {(activeLease.status === 'pending' && activeLease.signature) ? t('dashboard.upcomingLease', 'Upcoming Lease') : (activeLease.status === 'active' ? t('dashboard.activeLease') : t('dashboard.pendingLease'))} • #{activeLease.leaseNumber || '—'}
                                                        </span>
                                                    </div>
                                                    <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/60 mb-1">{t('dashboard.currentResidence')}</p>
                                                    <h2 
                                                        onClick={() => navigate(`/my-lease?leaseId=${activeLease._id}`, { state: { leaseId: activeLease._id, propertyId: activeLease.property?._id } })}
                                                        className="text-xl font-black text-foreground hover:text-emerald-500 cursor-pointer transition-colors"
                                                    >
                                                        {activeLease?.property?.name || t('dashboard.notAssigned', 'Not Assigned')}
                                                    </h2>
                                                    <p className="text-xs text-muted-foreground mt-1 font-medium flex items-center gap-1.5">
                                                        <span className="w-1.5 h-1.5 rounded-full bg-indigo-500" />
                                                        {activeLease?.property?.address || t('dashboard.propertyDetailsOnceAssigned', 'Property details will appear once assigned')}
                                                    </p>
                                                </div>
                                                <div className="text-right">
                                                    <p className="text-[10px] font-black text-muted-foreground/40 uppercase tracking-widest">{t('dashboard.monthlyRent')}</p>
                                                    <p className="text-2xl font-black text-emerald-500 dark:text-emerald-400">₹{(activeLease.rentAmount || 0).toLocaleString('en-IN')}</p>
                                                </div>
                                            </div>
                                            <LeaseProgress start={activeLease.startDate} end={activeLease.endDate} />
                                            
                                            <div className="grid grid-cols-3 gap-3 mt-4">
                                                {[
                                                    { 
                                                        label: t('common.status', 'Status'), 
                                                        value: (activeLease.status === 'pending' && activeLease.signature) ? t('dashboard.upcomingUpper', 'UPCOMING') : (t('common.' + activeLease.status, activeLease.status?.toUpperCase() || '—')), 
                                                        hl: true,
                                                        isUpcoming: (activeLease.status === 'pending' && activeLease.signature)
                                                    },
                                                    { label: t('lease.startDate', 'Start'), value: new Date(activeLease.startDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) },
                                                    { label: t('lease.endDate', 'Ends'), value: new Date(activeLease.endDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) },
                                                ].map((item) => (
                                                    <div key={item.label} className={cn('p-2.5 rounded-xl text-center', item.hl ? (item.isUpcoming ? 'bg-indigo-500/15 border border-indigo-500/20' : 'bg-emerald-500/15 border border-emerald-500/20') : 'bg-muted border border-border')}>
                                                        <p className="text-[8px] font-black uppercase tracking-widest text-muted-foreground/60 mb-1">{item.label}</p>
                                                        <p className={cn('text-[10px] font-black', item.hl ? (item.isUpcoming ? 'text-indigo-600 dark:text-indigo-300' : 'text-emerald-600 dark:text-emerald-300') : 'text-foreground')}>{item.value}</p>
                                                    </div>
                                                ))}
                                            </div>

                                            {activeLease.leaseDecision && activeLease.leaseDecision !== 'pending' && (
                                                <div className="mt-4 p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 text-xs">
                                                    <p className="font-bold capitalize">Lease Decision: {activeLease.leaseDecision.replace('_', ' ')}</p>
                                                    {activeLease.moveOutStatus && activeLease.moveOutStatus !== 'none' && (
                                                        <p className="mt-1 text-[10px] text-muted-foreground capitalize">Move-out Stage: {activeLease.moveOutStatus.replace('_', ' ')}</p>
                                                    )}
                                                </div>
                                            )}

                                            {activeLease.property?.amenities?.length > 0 && (
                                                <div className="mt-4 pt-3 border-t border-border/60">
                                                    <div className="flex flex-wrap gap-1.5">
                                                        {activeLease.property.amenities.slice(0, 4).map(a => (
                                                             <span key={a} className="px-2 py-0.5 rounded-lg bg-muted border border-border text-[9px] text-muted-foreground capitalize">{a}</span>
                                                        ))}
                                                        {activeLease.property.amenities.length > 4 && (
                                                            <span className="px-2 py-0.5 rounded-lg bg-muted border border-border text-[9px] text-muted-foreground">+{activeLease.property.amenities.length - 4} {t('dashboard.moreAmenities', 'more')}</span>
                                                        )}
                                                    </div>
                                                </div>
                                            )}
                                        </div>

                                        <div className="flex gap-2.5 mt-5 pt-3 border-t border-border/60">
                                            {activeLease.status === 'pending' && !activeLease.signature ? (
                                                <motion.button whileHover={{ scale: 1.02 }} whileTap={{ scale: 0.97 }}
                                                    onClick={() => navigate(`/my-lease?leaseId=${activeLease._id}`, { state: { leaseId: activeLease._id, propertyId: activeLease.property?._id } })}
                                                    className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 text-white font-black text-xs shadow-md hover:opacity-90 transition-all uppercase tracking-wider">
                                                    <FileSignature className="w-3.5 h-3.5" /> {t('dashboard.signLease', 'Sign Lease')}
                                                </motion.button>
                                            ) : (
                                                <>
                                                    <motion.button whileHover={{ scale: 1.02 }} whileTap={{ scale: 0.97 }}
                                                        onClick={() => navigate(`/pay-now?leaseId=${activeLease._id}`, { state: { leaseId: activeLease._id, propertyId: activeLease.property?._id } })}
                                                        disabled={activeLease.status === 'pending'}
                                                        className={cn("flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl text-white font-bold text-xs shadow-md hover:opacity-90 transition-all", activeLease.status === 'pending' ? "bg-muted text-muted-foreground/45 cursor-not-allowed shadow-none" : "bg-gradient-to-r from-emerald-600 to-teal-600")}
                                                    >
                                                        <Wallet className="w-3.5 h-3.5" /> {t('dashboard.payRent')}
                                                    </motion.button>
                                                    <motion.button whileHover={{ scale: 1.02 }} whileTap={{ scale: 0.97 }}
                                                        onClick={() => navigate(`/maintenance?leaseId=${activeLease._id}&propertyId=${activeLease.property?._id || ''}`, {
                                                            state: {
                                                                leaseId: activeLease._id,
                                                                propertyId: activeLease.property?._id,
                                                                lease: activeLease
                                                            }
                                                        })}
                                                        disabled={activeLease.status === 'pending'}
                                                        className={cn("flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl border border-border text-muted-foreground font-bold text-xs hover:bg-muted transition-all", activeLease.status === 'pending' ? "opacity-40 cursor-not-allowed hover:bg-transparent" : "")}
                                                    >
                                                        <Wrench className="w-3.5 h-3.5" /> {t('dashboard.reportIssue')}
                                                    </motion.button>
                                                </>
                                            )}
                                            {activeLease.property?.manager && (
                                                <motion.button whileHover={{ scale: 1.02 }} whileTap={{ scale: 0.97 }}
                                                    onClick={() => navigate('/messages', { state: { recipientId: activeLease.property.manager._id, recipientName: `${activeLease.property.manager.firstName} ${activeLease.property.manager.lastName}` } })}
                                                    className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl border border-border text-muted-foreground font-bold text-xs hover:bg-muted transition-all">
                                                    <MessageSquare className="w-3.5 h-3.5" /> {t('dashboard.chat', 'Chat')}
                                                </motion.button>
                                            )}
                                        </div>
                                    </motion.div>
                                ))}
                            </div>
                        </div>
                    ) : (
                        <div className="space-y-4">
                            {/* Onboarding Quick Action Hub for New Tenants */}
                            <motion.div
                                initial={{ opacity: 0, y: 15 }}
                                animate={{ opacity: 1, y: 0 }}
                                className="rounded-3xl border border-border bg-card/60 backdrop-blur-md p-6 sm:p-8 shadow-xl space-y-6"
                            >
                                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                                    <div className="flex items-center gap-3">
                                        <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center border border-emerald-500/20">
                                            <Sparkles className="w-6 h-6" />
                                        </div>
                                        <div>
                                            <h3 className="text-lg font-black text-foreground">{t('dashboard.welcomeResidentPortal', 'Welcome to Your Resident Portal')}</h3>
                                            <p className="text-xs text-muted-foreground font-medium">{t('dashboard.getStartedSubtitle', 'Get started by discovering your next home or checking your shortlists.')}</p>
                                        </div>
                                    </div>
                                    <button
                                        onClick={() => navigate('/browse')}
                                        className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-emerald-500 via-teal-600 to-emerald-600 text-white text-xs font-black uppercase tracking-wider shadow-lg shadow-emerald-500/25 hover:shadow-emerald-500/40 hover:-translate-y-0.5 transition-all flex items-center gap-2 cursor-pointer"
                                    >
                                        <span>{t('dashboard.exploreProperties', 'Explore Properties')}</span>
                                        <ArrowRight className="w-3.5 h-3.5" />
                                    </button>
                                </div>

                                {/* 4 Action Cards Grid */}
                                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                                    {[
                                        {
                                            title: t('dashboard.exploreProperties', 'Explore Properties'),
                                            desc: t('dashboard.explorePropertiesDesc', 'Discover verified rental apartments and luxury homes'),
                                            icon: Compass,
                                            path: '/browse',
                                            badge: t('dashboard.badgeBrowse', 'Browse'),
                                            color: 'text-emerald-500 bg-emerald-500/10 border-emerald-500/20'
                                        },
                                        {
                                            title: t('dashboard.savedProperties', 'Saved Properties'),
                                            desc: t('dashboard.savedPropertiesDesc', 'View and shortlist your favorite properties'),
                                            icon: Bookmark,
                                            path: '/saved',
                                            badge: t('dashboard.badgeFavorites', 'Favorites'),
                                            color: 'text-rose-500 bg-rose-500/10 border-rose-500/20'
                                        },
                                        {
                                            title: t('dashboard.compareUnits', 'Compare Units'),
                                            desc: t('dashboard.compareUnitsDesc', 'Side-by-side comparison of amenities and pricing'),
                                            icon: Scale,
                                            path: '/compare',
                                            badge: t('dashboard.badgeCompare', 'Compare'),
                                            color: 'text-blue-500 bg-blue-500/10 border-blue-500/20'
                                        },
                                        {
                                            title: t('dashboard.trackBookings', 'Track Bookings'),
                                            desc: t('dashboard.trackBookingsDesc', 'Check status of pending or approved reservations'),
                                            icon: Clock,
                                            path: '/bookings',
                                            badge: t('dashboard.badgeReservations', 'Reservations'),
                                            color: 'text-amber-500 bg-amber-500/10 border-amber-500/20'
                                        },
                                    ].map((action, idx) => {
                                        const Icon = action.icon;
                                        return (
                                            <div
                                                key={idx}
                                                onClick={() => navigate(action.path)}
                                                className="p-4 rounded-2xl border border-border bg-card hover:bg-muted/40 hover:border-emerald-500/30 cursor-pointer transition-all duration-200 group flex flex-col justify-between"
                                            >
                                                <div className="space-y-2.5">
                                                    <div className="flex items-center justify-between">
                                                        <div className={cn("w-8 h-8 rounded-xl flex items-center justify-center border", action.color)}>
                                                            <Icon className="w-4 h-4" />
                                                        </div>
                                                        <span className="text-[9px] font-black uppercase tracking-wider text-muted-foreground/60">
                                                            {action.badge}
                                                        </span>
                                                    </div>
                                                    <h4 className="text-xs font-black text-foreground group-hover:text-emerald-500 transition-colors">
                                                        {action.title}
                                                    </h4>
                                                    <p className="text-[11px] text-muted-foreground leading-tight">
                                                        {action.desc}
                                                    </p>
                                                </div>
                                                <div className="pt-3 mt-2 border-t border-border/40 flex items-center justify-between text-[10px] font-black text-emerald-600 dark:text-emerald-400 group-hover:translate-x-1 transition-transform">
                                                    <span>{t('dashboard.open', 'Open')}</span>
                                                    <ArrowRight className="w-3 h-3" />
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>

                                {/* How TMS Works step guide */}
                                <div className="p-4 rounded-2xl bg-muted/40 border border-border space-y-3">
                                    <span className="text-[9px] font-black uppercase tracking-[0.2em] text-muted-foreground">{t('dashboard.howRentalProcessWorks', 'How TMS Rental Process Works')}</span>
                                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs">
                                        {[
                                            { step: '1', title: t('dashboard.stepFindCompare', 'Find & Compare'), desc: t('dashboard.stepFindCompareDesc', 'Browse verified listings') },
                                            { step: '2', title: t('dashboard.stepReserveBook', 'Reserve & Book'), desc: t('dashboard.stepReserveBookDesc', 'Instant booking requests') },
                                            { step: '3', title: t('dashboard.stepDigitalLease', 'Digital Lease'), desc: t('dashboard.stepDigitalLeaseDesc', 'Secure online signing') },
                                            { step: '4', title: t('dashboard.stepMoveInPay', 'Move In & Pay'), desc: t('dashboard.stepMoveInPayDesc', 'Automated rent & repairs') },
                                        ].map((s, i) => (
                                            <div key={i} className="flex items-start gap-2">
                                                <span className="w-5 h-5 rounded-full bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 text-[10px] font-black flex items-center justify-center shrink-0">
                                                    {s.step}
                                                </span>
                                                <div>
                                                    <p className="font-black text-foreground text-[11px]">{s.title}</p>
                                                    <p className="text-[10px] text-muted-foreground">{s.desc}</p>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            </motion.div>
                        </div>
                    )}

                    {/* Collapsible Completed Leases Stack */}
                    {uniqueCompletedLeases.length > 0 && (
                        <div className="space-y-3 pt-3">
                            <h3 className="text-xs font-black text-muted-foreground/45 uppercase tracking-widest px-1">{t('dashboard.pastCompletedRentals', 'Past & Completed Rentals')}</h3>
                            
                            <div className="relative group">
                                {/* 3D Card Stack visual deck effect when collapsed */}
                                {!completedStackOpen && uniqueCompletedLeases.length > 1 && (
                                    <>
                                        <div className="absolute inset-0 bg-card/25 border border-border/80 rounded-2xl translate-x-1.5 translate-y-1.5 scale-[0.98] blur-[0.5px] transition-transform duration-300 group-hover:translate-x-2 group-hover:translate-y-2 z-0" />
                                        {uniqueCompletedLeases.length > 2 && (
                                            <div className="absolute inset-0 bg-card/10 border border-border/60 rounded-2xl translate-x-3 translate-y-3 scale-[0.96] blur-[1px] transition-transform duration-300 group-hover:translate-x-4 group-hover:translate-y-4 z-0" />
                                        )}
                                    </>
                                )}

                                {/* Main Stack Trigger Card */}
                                <button
                                    onClick={() => setCompletedStackOpen(!completedStackOpen)}
                                    className="relative z-10 w-full bg-card/60 backdrop-blur-md border border-border hover:border-border/80 rounded-2xl p-5 shadow-lg flex items-center justify-between text-left group transition-all duration-300 hover:-translate-y-0.5"
                                >
                                    <div className="flex items-center gap-3">
                                        <div className="w-10 h-10 rounded-xl bg-muted/60 flex items-center justify-center text-muted-foreground/80 group-hover:text-primary group-hover:bg-primary/10 transition-colors">
                                            <FileText className="w-5 h-5" />
                                        </div>
                                        <div>
                                            <h4 className="text-sm font-black text-foreground group-hover:text-primary transition-colors">{t('dashboard.completedLeasesStack', 'Completed Leases Stack')}</h4>
                                            <p className="text-[10px] text-muted-foreground/60 font-bold uppercase tracking-wider mt-0.5">{t('dashboard.expiredOrCompleted', '{{count}} expired or completed lease agreement(s)', { count: uniqueCompletedLeases.length })}</p>
                                        </div>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <span className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/40 bg-muted border border-border/80 px-2 py-0.5 rounded-lg select-none">
                                            {completedStackOpen ? t('dashboard.hide', 'Hide') : t('dashboard.revealStack', 'Reveal Stack')}
                                        </span>
                                        <ChevronDown className={cn("w-4 h-4 text-muted-foreground/60 transition-transform duration-300", completedStackOpen && "rotate-180")} />
                                    </div>
                                </button>
                            </div>

                            {/* Stack expanded items list with smooth motion height transition */}
                            <AnimatePresence>
                                {completedStackOpen && (
                                    <motion.div
                                        initial={{ height: 0, opacity: 0 }}
                                        animate={{ height: 'auto', opacity: 1 }}
                                        exit={{ height: 0, opacity: 0 }}
                                        transition={{ duration: 0.25, ease: 'easeInOut' }}
                                        className="overflow-hidden space-y-3 pt-2"
                                    >
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pl-1">
                                            {uniqueCompletedLeases.map((pastLease) => (
                                                <div
                                                    key={pastLease._id}
                                                    onClick={() => navigate(`/my-lease?leaseId=${pastLease._id}`, { state: { leaseId: pastLease._id, propertyId: pastLease.property?._id } })}
                                                    className="p-4 rounded-xl border border-border bg-muted/20 hover:bg-muted/40 hover:border-border/80 cursor-pointer transition-all flex items-center justify-between gap-4"
                                                >
                                                    <div className="min-w-0">
                                                        <div className="flex items-center gap-1.5 mb-1">
                                                            <span className="text-[8px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full bg-rose-500/10 border border-rose-500/20 text-rose-500">
                                                                {t('dashboard.expired', 'Expired')}
                                                            </span>
                                                            <span className="text-[9px] text-muted-foreground/50 font-bold uppercase tracking-wider">#{pastLease.leaseNumber}</span>
                                                        </div>
                                                        <h4 className="text-sm font-black text-foreground truncate">{pastLease?.property?.name || t('dashboard.previousResidence', 'Previous Residence')}</h4>
                                                        <p className="text-[10px] text-muted-foreground/60 mt-0.5 truncate">{pastLease?.property?.address}</p>
                                                        <p className="text-[9px] text-muted-foreground/45 mt-1 font-bold">
                                                            {new Date(pastLease.startDate).toLocaleDateString()} - {new Date(pastLease.endDate).toLocaleDateString()}
                                                        </p>
                                                    </div>
                                                    <div className="text-right flex-shrink-0">
                                                        <p className="text-[8px] font-black text-muted-foreground/45 uppercase tracking-widest">{t('dashboard.rent', 'Rent')}</p>
                                                        <p className="text-sm font-black text-foreground">₹{(pastLease.rentAmount || 0).toLocaleString('en-IN')}</p>
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    </motion.div>
                                )}
                            </AnimatePresence>
                        </div>
                    )}
                </div>

                {/* Next Payment Countdown Column (Right 1 column) */}
                <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.3 }}
                    className="flex flex-col h-full">
                    {activePaymentsToShow.length > 1 ? (
                        <div
                            className="flex flex-col items-center w-full h-full touch-pan-y"
                            onWheel={handleNextPaymentWheel}
                            onTouchStart={handleNextPaymentTouchStart}
                            onTouchEnd={handleNextPaymentTouchEnd}
                        >
                            {/* Staggered Animating Switcher */}
                            <div className="w-full relative flex-1 min-h-[320px] flex items-center justify-center">
                                <AnimatePresence mode="wait">
                                    <motion.div
                                        key={activePaymentIndex}
                                        initial={{ opacity: 0, x: 25, scale: 0.95 }}
                                        animate={{ opacity: 1, x: 0, scale: 1 }}
                                        exit={{ opacity: 0, x: -25, scale: 0.95 }}
                                        transition={{ duration: 0.25, ease: [0.25, 1, 0.5, 1] }}
                                        className="w-full h-full"
                                    >
                                        <NextPaymentCard
                                            dueDate={activePaymentsToShow[activePaymentIndex].dueDate}
                                            amount={activePaymentsToShow[activePaymentIndex].amount}
                                            rentAmount={activePaymentsToShow[activePaymentIndex].rentAmount}
                                            lateFee={activePaymentsToShow[activePaymentIndex].lateFee}
                                            daysLate={activePaymentsToShow[activePaymentIndex].daysLate}
                                            totalDue={activePaymentsToShow[activePaymentIndex].totalDue}
                                            lateFeePerDay={activePaymentsToShow[activePaymentIndex].lateFeePerDay}
                                            status={activePaymentsToShow[activePaymentIndex].status}
                                            isOverdue={activePaymentsToShow[activePaymentIndex].isOverdue}
                                            isDueToday={activePaymentsToShow[activePaymentIndex].isDueToday}
                                            isEstimate={activePaymentsToShow[activePaymentIndex].isEstimate}
                                            propertyName={activePaymentsToShow[activePaymentIndex].propertyName}
                                            isAutoPayActive={activePaymentsToShow[activePaymentIndex].isAutoPayActive}
                                            onPayRent={() => {
                                                const pmt = activePaymentsToShow[activePaymentIndex];
                                                navigate(`/pay-now?leaseId=${pmt.leaseId}`, { state: { leaseId: pmt.leaseId } });
                                            }}
                                        />
                                    </motion.div>
                                </AnimatePresence>
                            </div>

                            {/* Premium Dot/Pill Selectors */}
                            <div className="flex flex-wrap items-center justify-center gap-2 mt-3 p-2.5 rounded-2xl bg-card/60 border border-border/80 w-full z-25 backdrop-blur-md">
                                {activePaymentsToShow.map((pmt, idx) => (
                                    <motion.button
                                        key={pmt.id}
                                        whileHover={{ scale: 1.05 }}
                                        whileTap={{ scale: 0.95 }}
                                        onClick={() => setActivePaymentIndex(idx)}
                                        className={cn(
                                             "px-3 py-1 rounded-full text-[9px] font-black uppercase tracking-wider transition-all duration-300 border cursor-pointer",
                                            activePaymentIndex === idx
                                                ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-400 font-extrabold shadow-sm"
                                                : "bg-muted/40 border-border/80 text-muted-foreground/60 hover:text-foreground hover:bg-muted"
                                        )}
                                    >
                                        {pmt.propertyName.split(' ')[0]}
                                    </motion.button>
                                ))}
                            </div>
                        </div>
                    ) : activePaymentsToShow.length === 1 ? (
                        <NextPaymentCard 
                            dueDate={activePaymentsToShow[0].dueDate} 
                            amount={activePaymentsToShow[0].amount} 
                            rentAmount={activePaymentsToShow[0].rentAmount}
                            lateFee={activePaymentsToShow[0].lateFee}
                            daysLate={activePaymentsToShow[0].daysLate}
                            totalDue={activePaymentsToShow[0].totalDue}
                            lateFeePerDay={activePaymentsToShow[0].lateFeePerDay}
                            status={activePaymentsToShow[0].status}
                            isOverdue={activePaymentsToShow[0].isOverdue}
                            isDueToday={activePaymentsToShow[0].isDueToday}
                            isEstimate={activePaymentsToShow[0].isEstimate}
                            propertyName={activePaymentsToShow[0].propertyName}
                            isAutoPayActive={activePaymentsToShow[0].isAutoPayActive}
                            onPayRent={() => {
                                const pmt = activePaymentsToShow[0];
                                navigate(`/pay-now?leaseId=${pmt.leaseId}`, { state: { leaseId: pmt.leaseId } });
                            }}
                        />
                    ) : (
                        <NextPaymentCard
                            dueDate={null}
                            amount={undefined}
                        />
                    )}
                </motion.div>
            </div>

            {/* ══ BOOKINGS & DEPOSITS SECTION ══ */}
            {bookings.length > 0 && (
                <div className="space-y-3 pt-3">
                    <h3 className="text-xs font-black text-muted-foreground/45 uppercase tracking-widest px-1">{t('dashboard.bookingRequestsDeposits', 'Booking Requests & Deposits')}</h3>

                    {/* Booking Stats Summary Grid */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
                        <div className="p-4 rounded-2xl bg-card border border-border flex flex-col justify-between shadow-sm">
                            <span className="text-[9px] font-black text-muted-foreground/50 uppercase tracking-widest leading-none mb-2">{t('common.pending', 'Pending')}</span>
                            <span className="text-xl font-black text-amber-500 leading-none">{pendingTenantBookings.length}</span>
                        </div>
                        <div className="p-4 rounded-2xl bg-card border border-border flex flex-col justify-between shadow-sm">
                            <span className="text-[9px] font-black text-muted-foreground/50 uppercase tracking-widest leading-none mb-2">{t('common.approved', 'Approved')}</span>
                            <span className="text-xl font-black text-indigo-500 leading-none">{approvedTenantBookings.length}</span>
                        </div>
                        <div className="p-4 rounded-2xl bg-card border border-border flex flex-col justify-between shadow-sm">
                            <span className="text-[9px] font-black text-muted-foreground/50 uppercase tracking-widest leading-none mb-2">{t('dashboard.upcomingMoveIns', 'Upcoming Move-ins')}</span>
                            <span className="text-xl font-black text-emerald-500 leading-none">{upcomingMoveIns.length}</span>
                        </div>
                        <div className="p-4 rounded-2xl bg-card border border-border flex flex-col justify-between shadow-sm">
                            <span className="text-[9px] font-black text-muted-foreground/50 uppercase tracking-widest leading-none mb-2">{t('dashboard.history', 'History')}</span>
                            <span className="text-xl font-black text-muted-foreground/60 leading-none">{historicalBookings.length}</span>
                        </div>
                    </div>
                    
                    <div className="relative group/stack">
                        {/* 3D Card Stack visual deck effect when collapsed */}
                        {!bookingsStackOpen && bookings.length > 1 && (
                            <>
                                <div className="absolute inset-0 bg-card/25 border border-border/80 rounded-2xl translate-x-1.5 translate-y-1.5 scale-[0.98] blur-[0.5px] transition-transform duration-300 group-hover/stack:translate-x-2 group-hover/stack:translate-y-2 z-0" />
                                {bookings.length > 2 && (
                                    <div className="absolute inset-0 bg-card/10 border border-border/60 rounded-2xl translate-x-3 translate-y-3 scale-[0.96] blur-[1px] transition-transform duration-300 group-hover/stack:translate-x-4 group-hover/stack:translate-y-4 z-0" />
                                )}
                            </>
                        )}

                        {/* Main Stack Trigger Card */}
                        <button
                            onClick={() => setBookingsStackOpen(!bookingsStackOpen)}
                            className="relative z-10 w-full bg-card/60 backdrop-blur-md border border-border hover:border-border/80 rounded-2xl p-5 shadow-lg flex items-center justify-between text-left group transition-all duration-300 hover:-translate-y-0.5"
                        >
                            <div className="flex items-center gap-3">
                                <div className="w-10 h-10 rounded-xl bg-indigo-500/10 dark:bg-indigo-500/20 flex items-center justify-center text-indigo-500 dark:text-indigo-400 group-hover:text-primary transition-colors">
                                    <Calendar className="w-5 h-5" />
                                </div>
                                <div>
                                    <h4 className="text-sm font-black text-foreground">{t('dashboard.activeBookingRequests', 'Active Booking Requests')}</h4>
                                    <p className="text-[10px] text-muted-foreground/60 mt-0.5 uppercase tracking-wider font-bold">
                                        {t('dashboard.requestsInTotal', '{{count}} request(s) in total', { count: bookingTotal || bookings.length })}
                                    </p>
                                </div>
                            </div>
                            <div className="flex items-center gap-3">
                                <span className="text-[10px] font-black uppercase text-muted-foreground/40 hidden sm:inline">
                                    {bookingsStackOpen ? t('dashboard.hideList', 'Hide List') : t('dashboard.revealStack', 'Reveal Stack')}
                                </span>
                                <ChevronDown className={cn("w-4 h-4 text-muted-foreground/60 transition-transform duration-300", bookingsStackOpen && "rotate-180")} />
                            </div>
                        </button>

                        {/* Expanded Content list */}
                        <AnimatePresence>
                            {bookingsStackOpen && (
                                <motion.div
                                    initial={{ height: 0, opacity: 0 }}
                                    animate={{ height: 'auto', opacity: 1 }}
                                    exit={{ height: 0, opacity: 0 }}
                                    transition={{ duration: 0.25, ease: 'easeInOut' }}
                                    className="overflow-hidden space-y-3 pt-3"
                                >
                                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 pl-1">
                                        {bookings.map((b) => {
                                            const statusDisplay = getBookingStatusDisplay(b);
                                            return (
                                                <div
                                                    key={b._id}
                                                    className="relative overflow-hidden p-4 rounded-xl border border-border/50 bg-gradient-to-b from-card/60 to-card/30 backdrop-blur-md hover:border-indigo-500/20 hover:shadow-lg hover:shadow-indigo-500/5 transition-all duration-300 flex flex-col justify-between min-h-[145px] shadow-sm group hover:-translate-y-0.5"
                                                >
                                                    {/* Glowing corner aura */}
                                                    <div className="absolute -top-16 -right-16 w-32 h-32 bg-indigo-500/10 blur-2xl rounded-full group-hover:scale-125 transition-transform duration-500" />
                                                    
                                                    {/* Top Header: Badge + Ref */}
                                                    <div className="flex items-center justify-between mb-2 z-10">
                                                        <span className={cn("px-2 py-0.5 rounded-lg border text-[7.5px] font-black uppercase tracking-wider", statusDisplay.class)}>
                                                            {statusDisplay.label}
                                                        </span>
                                                        <span className="text-[8px] font-bold text-muted-foreground/45 tracking-wider">
                                                            REF: #{b._id.slice(-6).toUpperCase()}
                                                        </span>
                                                    </div>

                                                    {/* Middle: Title & Dates */}
                                                    <div className="mb-3 z-10">
                                                        <h4 className="text-xs font-black text-foreground truncate group-hover:text-indigo-400 transition-colors leading-tight mb-1">{b.property?.name || 'Property Booked'}</h4>
                                                        <p className="text-[9px] text-muted-foreground/60 flex items-center gap-1">
                                                            <Calendar className="w-3 h-3 text-muted-foreground/45" />
                                                            {new Date(b.startDate).toLocaleDateString()} - {new Date(b.endDate).toLocaleDateString()}
                                                        </p>
                                                    </div>

                                                    {/* Bottom: Deposit Amount & Compact Action */}
                                                    <div className="flex items-end justify-between pt-2.5 border-t border-border/40 z-10">
                                                        <div className="flex flex-col">
                                                            <span className="text-[7.5px] font-black text-muted-foreground/50 uppercase tracking-widest leading-none mb-1">{t('dashboard.securityDeposit', 'Security Deposit')}</span>
                                                            <span className="text-xs font-black text-indigo-400 leading-none">
                                                                ₹{(b.depositAmount || b.totalAmount || b.property?.depositAmount || (b.property?.rentAmount ? b.property.rentAmount * 2 : 0) || 0).toLocaleString('en-IN')}
                                                            </span>
                                                        </div>
                                                        {statusDisplay.isPayable ? (
                                                            <button
                                                                onClick={() => navigate(`/bookings/${b._id}`)}
                                                                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-black text-[9px] uppercase tracking-widest shadow-md hover:shadow-indigo-600/15 flex items-center gap-1 active:scale-95 transition-all"
                                                            >
                                                                <Wallet className="w-3 h-3" /> {t('dashboard.payDeposit', 'Pay Deposit')}
                                                            </button>
                                                        ) : (
                                                            <button
                                                                onClick={() => navigate(`/bookings/${b._id}`)}
                                                                className="px-3 py-1.5 rounded-lg border border-border text-muted-foreground/75 font-black text-[9px] uppercase tracking-widest hover:bg-muted active:scale-95 transition-all"
                                                            >
                                                                {t('dashboard.viewDetails', 'View Details')}
                                                            </button>
                                                        )}
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </motion.div>
                            )}
                        </AnimatePresence>
                    </div>
                </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.35 }} className="h-64">
                    <CalendarWidget />
                </motion.div>
                <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.4 }} className="h-64">
                    <UpcomingImportantCard
                        activeLeases={activeLeases}
                        activePaymentsToShow={activePaymentsToShow}
                        payments={payments}
                        maintenance={maintenance}
                        feedbackEligibility={feedbackEligibility}
                        navigate={navigate}
                        loading={loading}
                    />
                </motion.div>

                {/* Monthly Payment Reminders & Upcoming Schedule */}
                <motion.div
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: 0.45, duration: 0.5 }}
                    className="rounded-3xl border border-border bg-card/60 backdrop-blur-md p-5 relative overflow-hidden group shadow-lg flex flex-col h-64"
                >
                    <div className="absolute top-0 right-0 w-32 h-32 bg-emerald-500/5 dark:bg-emerald-600/5 blur-[40px] -mr-16 -mt-16 rounded-full" />
                    
                    <div className="flex items-center gap-2 mb-3 border-b border-border pb-2 flex-shrink-0">
                        <Wallet className="w-4 h-4 text-emerald-500" />
                        <div>
                            <h2 className="text-xs font-black text-foreground tracking-tight">{t('dashboard.paymentScheduleReminders', 'Payment Schedule & Reminders')}</h2>
                            <p className="text-[9px] text-muted-foreground/60 leading-none">{t('dashboard.invoicesSubtitle', 'Your due, overdue & upcoming invoices')}</p>
                        </div>
                    </div>

                    <div className="flex-1 overflow-y-auto space-y-2 pr-1 custom-scrollbar">
                        {/* Unpaid / Active Due Payments */}
                        {payments.filter(p => ['pending', 'overdue', 'partially_paid', 'generated'].includes(p.status)).length > 0 ? (
                            payments.filter(p => ['pending', 'overdue', 'partially_paid', 'generated'].includes(p.status)).map((p) => {
                                const isOverdue = p.status === 'overdue';
                                const isPartial = p.status === 'partially_paid';
                                return (
                                    <div
                                        key={p._id}
                                        className={cn(
                                            "p-2.5 rounded-xl border flex flex-col gap-2 transition-all",
                                            isOverdue
                                                ? "bg-rose-500/5 border-rose-500/25"
                                                : isPartial
                                                    ? "bg-blue-500/5 border-blue-500/25"
                                                    : "bg-amber-500/5 border-amber-500/25"
                                        )}
                                    >
                                        <div className="flex items-start justify-between gap-2">
                                            <div className="min-w-0">
                                                <div className="flex items-center gap-1.5">
                                                    <span className={cn(
                                                        "text-[8px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full border",
                                                        isOverdue
                                                            ? "bg-rose-500/10 border-rose-500/20 text-rose-500"
                                                            : isPartial
                                                                ? "bg-blue-500/10 border-blue-500/20 text-blue-500"
                                                                : "bg-amber-500/10 border-amber-500/20 text-amber-500"
                                                    )}>
                                                        {isOverdue ? t('dashboard.overdue', 'Overdue') : isPartial ? t('payment.partial', 'Partial') : t('dashboard.due', 'Due')}
                                                    </span>
                                                    <span className="text-[8px] font-bold text-muted-foreground/60 uppercase">{p.type}</span>
                                                </div>
                                                <p className="text-xs font-black text-foreground mt-1">
                                                    ₹{(p.amountDue !== undefined ? (p.amountDue - p.amountPaid) : p.amount).toLocaleString('en-IN')} {t('dashboard.pendingLower', 'pending')}
                                                </p>
                                                <p className="text-[9px] text-muted-foreground mt-0.5">
                                                    {t('dashboard.due', 'Due')}: {new Date(p.dueDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}
                                                </p>
                                            </div>
                                            <button
                                                onClick={() => navigate(`/pay-now?billId=${p._id}`)}
                                                className={cn(
                                                    "px-3 py-1.5 rounded-lg text-[9px] font-black uppercase tracking-widest text-white transition-all shadow-md active:scale-95 flex-shrink-0 self-center",
                                                    isOverdue
                                                        ? "bg-rose-600 hover:bg-rose-500"
                                                        : isPartial
                                                            ? "bg-blue-600 hover:bg-blue-500"
                                                            : "bg-emerald-600 hover:bg-emerald-500"
                                                )}
                                            >
                                                {t('dashboard.pay', 'Pay')}
                                            </button>
                                        </div>
                                    </div>
                                );
                            })
                        ) : (
                            /* If no unpaid payments, show caught up reminder */
                            <div className="flex items-center gap-2.5 p-3 rounded-xl border border-emerald-500/10 bg-emerald-500/5 text-emerald-900 dark:text-emerald-100">
                                <CheckCircle2 className="w-4 h-4 text-emerald-500 flex-shrink-0" />
                                <div className="min-w-0">
                                    <p className="text-xs font-black text-foreground">{t('dashboard.allCaughtUp', 'All Caught Up! 🎉')}</p>
                                    <p className="text-[10px] text-muted-foreground/60">{t('dashboard.noPendingPayments', 'No pending payments at this time')}</p>
                                </div>
                            </div>
                        )}

                        {/* Upcoming Monthly Invoice Estimates */}
                        {nextEstimatedPayments.map((est) => (
                            <div key={est.id} className="p-2.5 rounded-xl border border-dashed border-border bg-muted/40 flex flex-col gap-1.5">
                                <div className="flex items-center justify-between">
                                    <span className="text-[8px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full bg-muted border border-border text-muted-foreground/60">
                                        {t('dashboard.upcoming', 'Upcoming')}
                                    </span>
                                    <span className="text-[8px] text-muted-foreground/45 font-bold uppercase truncate max-w-[120px]" title={est.propertyName}>
                                        {est.propertyName}
                                    </span>
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                    <div>
                                        <p className="text-xs font-black text-foreground">
                                            ₹{(est.amount || 0).toLocaleString('en-IN')}
                                        </p>
                                        <p className="text-[9px] text-muted-foreground mt-0.5">
                                            {t('dashboard.est', 'Est')}: {est.dueDate ? new Date(est.dueDate).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—'}
                                        </p>
                                    </div>
                                    <span className="text-[8px] font-black text-muted-foreground/30 uppercase tracking-widest select-none">
                                        {t('dashboard.scheduled', 'Scheduled')}
                                    </span>
                                </div>
                            </div>
                        ))}
                    </div>
                </motion.div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.4 }}
                    className="rounded-2xl border border-border bg-card p-5">
                    <p className="text-sm font-black text-foreground mb-4">{t('dashboard.quickActions')}</p>
                    <div className="grid grid-cols-2 gap-3">
                        {[
                            { label: t('nav.messages'), icon: MessageSquare, path: '/messages', color: 'from-indigo-600 to-violet-600', glow: 'shadow-indigo-500/20' },
                            { label: t('dashboard.reportIssue'), icon: Wrench, path: '/maintenance', color: 'from-amber-600 to-orange-600', glow: 'shadow-amber-500/20' },
                            { label: t('nav.payments'), icon: Wallet, path: '/pay-now', color: 'from-emerald-600 to-teal-600', glow: 'shadow-emerald-500/20' },
                            { label: t('nav.profile') || 'My Profile', icon: FileText, path: '/profile', color: 'from-purple-600 to-pink-600', glow: 'shadow-purple-500/20' },
                        ].map((action) => {
                            const Icon = action.icon;
                            return (
                                <motion.button key={action.label}
                                    whileHover={{ y: -3, scale: 1.03 }} whileTap={{ scale: 0.96 }}
                                    onClick={() => navigate(action.path)}
                                    className={cn('flex flex-col items-center gap-2 p-4 rounded-xl bg-gradient-to-br text-white text-xs font-bold shadow-lg', action.color, action.glow)}>
                                    <Icon className="w-5 h-5" />
                                    <span>{action.label}</span>
                                </motion.button>
                            );
                        })}
                    </div>
                </motion.div>

                <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.45 }}
                    className="rounded-2xl border border-border bg-card p-5">
                    <div className="flex items-center justify-between mb-4">
                        <p className="text-sm font-black text-foreground">{t('dashboard.myRequests')}</p>
                        <button onClick={() => navigate('/maintenance')}
                            className="text-[10px] font-bold text-amber-600 dark:text-amber-400 hover:underline flex items-center gap-1 transition-colors">
                            + {t('dashboard.newRequest')} <ArrowRight className="w-3 h-3" />
                        </button>
                    </div>
                    {maintenance.length === 0 ? (
                        <div className="text-center py-8 text-muted-foreground/30 text-sm">
                            <Wrench className="w-8 h-8 mx-auto mb-2 opacity-30" />
                            {t('dashboard.noRequestsYet')}
                        </div>
                    ) : (
                        <div className="space-y-2.5">
                            {maintenance.slice(0, 4).map((m) => (
                                <div key={m._id} className="flex items-center gap-3 p-2.5 rounded-xl hover:bg-muted transition-colors">
                                    <div className={cn('w-2 h-2 rounded-full flex-shrink-0',
                                        m.status === 'resolved' ? 'bg-emerald-400' : m.status === 'in_progress' ? 'bg-amber-400' : 'bg-rose-400')} />
                                    <div className="flex-1 min-w-0">
                                        <p className="text-xs font-bold text-foreground/80 truncate">{m.title}</p>
                                        <p className="text-[10px] text-muted-foreground/60 capitalize">{m.status?.replace('_', ' ')}</p>
                                    </div>
                                    <span className="text-[9px] text-muted-foreground/40">{new Date(m.createdAt).toLocaleDateString()}</span>
                                </div>
                            ))}
                        </div>
                    )}
                </motion.div>

                <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.5 }}
                    className="rounded-2xl border border-border bg-card p-5 flex flex-col gap-4">
                    <div className="flex items-center justify-between">
                        <p className="text-sm font-black text-foreground flex items-center gap-2">
                            {t('dashboard.recentNotifications', 'Recent Notifications')}
                            {unread > 0 && (
                                <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[9px] font-black">{unread}</span>
                            )}
                        </p>
                        <div className="flex items-center gap-2">
                            <button
                                onClick={() => navigate('/notifications')}
                                className="p-1.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-emerald-400 hover:text-emerald-300 transition-all flex items-center gap-1 text-[10px] font-black cursor-pointer"
                            >
                                {t('dashboard.viewAll', 'View All')}
                                <ArrowRight className="w-3 h-3" />
                            </button>
                            <button
                                onClick={() => setShowCalendar(!showCalendar)}
                                className={cn(
                                    "p-1.5 rounded-xl transition-all flex items-center gap-1.5 text-[10px] font-bold border",
                                    showCalendar 
                                        ? "bg-indigo-500/10 border-indigo-500/30 text-indigo-400" 
                                        : "bg-muted/40 border-border text-muted-foreground/80 hover:text-foreground"
                                )}
                                title="Filter by Date"
                            >
                                <Calendar className="w-3.5 h-3.5" />
                                <span>{t('dashboard.calendar', 'Calendar')}</span>
                            </button>
                        </div>
                    </div>

                    {/* Inline Calendar Drawer */}
                    <AnimatePresence>
                        {showCalendar && (
                            <motion.div
                                initial={{ opacity: 0, height: 0 }}
                                animate={{ opacity: 1, height: 'auto' }}
                                exit={{ opacity: 0, height: 0 }}
                                className="overflow-hidden border border-border/60 bg-muted/20 rounded-xl p-3"
                            >
                                <div className="flex items-center justify-between mb-3">
                                    <span className="text-[11px] font-bold text-foreground">
                                        {calendarMonth.toLocaleString('default', { month: 'long', year: 'numeric' })}
                                    </span>
                                    <div className="flex items-center gap-1">
                                        <button onClick={handlePrevMonth} className="p-1 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-all">
                                            <ChevronLeft className="w-3.5 h-3.5" />
                                        </button>
                                        <button onClick={handleNextMonth} className="p-1 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-all">
                                            <ChevronRight className="w-3.5 h-3.5" />
                                        </button>
                                    </div>
                                </div>

                                <div className="grid grid-cols-7 gap-1 text-center text-[9px] font-bold text-muted-foreground/50 mb-2">
                                    {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map(d => <div key={d}>{d}</div>)}
                                </div>

                                <div className="grid grid-cols-7 gap-1">
                                    {Array.from({ length: getFirstDayOfMonth(calendarMonth) }).map((_, i) => (
                                        <div key={`empty-${i}`} />
                                    ))}
                                    {Array.from({ length: getDaysInMonth(calendarMonth) }).map((_, i) => {
                                        const day = i + 1;
                                        const dayDate = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth(), day);
                                        const dateStr = getLocalDateString(dayDate);
                                        const hasRecords = recordDates.has(dateStr);
                                        const isSelected = selectedDate === dateStr;
                                        const isToday = getLocalDateString(new Date()) === dateStr;

                                        return (
                                            <button
                                                key={day}
                                                onClick={() => setSelectedDate(isSelected ? null : dateStr)}
                                                className={cn(
                                                    "relative flex flex-col items-center justify-center h-7 rounded-lg text-[10px] font-medium transition-all",
                                                    isSelected 
                                                        ? "bg-indigo-600 text-white font-bold shadow-md shadow-indigo-500/25" 
                                                        : isToday
                                                            ? "border border-indigo-500/30 text-indigo-400 font-bold bg-indigo-500/5"
                                                            : "text-foreground/80 hover:bg-muted/70",
                                                    hasRecords && !isSelected && "font-bold text-foreground"
                                                )}
                                            >
                                                <span>{day}</span>
                                                {hasRecords && (
                                                    <span className={cn(
                                                        "absolute bottom-0.5 w-1 h-1 rounded-full",
                                                        isSelected ? "bg-white" : "bg-indigo-500"
                                                    )} />
                                                )}
                                            </button>
                                        );
                                    })}
                                </div>

                                {selectedDate && (
                                    <div className="flex items-center justify-between mt-3 pt-2.5 border-t border-border/40 text-[9px]">
                                        <span className="text-muted-foreground">
                                            {t('dashboard.filtered', 'Filtered')}: <strong className="text-foreground">{new Date(selectedDate + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</strong>
                                        </span>
                                        <button 
                                            onClick={() => setSelectedDate(null)}
                                            className="text-indigo-400 hover:text-indigo-300 font-bold hover:underline"
                                        >
                                            {t('dashboard.showAll', 'Show All')}
                                        </button>
                                    </div>
                                )}
                            </motion.div>
                        )}
                    </AnimatePresence>

                    {/* Stacked Messages Cards List */}
                    {displayedNotifications.length === 0 ? (
                        <div className="text-center py-10 text-muted-foreground/30 text-xs">
                            <MessageSquare className="w-8 h-8 mx-auto mb-2 opacity-30" />
                            {selectedDate ? t('dashboard.noRecordsForDate', 'No records found for this date.') : t('dashboard.noMessagesYet', 'No messages or events yet.')}
                        </div>
                    ) : (
                        <div className="space-y-2.5 max-h-[380px] overflow-y-auto pr-1 custom-scrollbar">
                            {displayedNotifications.slice(0, 15).map((n) => {
                                // Dynamic Event Icon mapping
                                let IconComp = Bell;
                                let iconColorClass = 'text-gray-400 bg-gray-500/10 border-gray-500/20';
                                
                                if (n.type === 'message' || n.relatedModel === 'Message') {
                                    IconComp = MessageSquare;
                                    iconColorClass = 'text-sky-500 bg-sky-500/10 border-sky-500/20';
                                } else if (n.type?.startsWith('payment') || n.relatedModel === 'Payment') {
                                    IconComp = CreditCard;
                                    if (n.type === 'payment_overdue') {
                                        iconColorClass = 'text-rose-500 bg-rose-500/10 border-rose-500/20';
                                    } else if (n.type === 'payment_received') {
                                        iconColorClass = 'text-emerald-500 bg-emerald-500/10 border-emerald-500/20';
                                    } else {
                                        iconColorClass = 'text-amber-500 bg-amber-500/10 border-amber-500/20';
                                    }
                                } else if (n.type?.startsWith('maintenance') || n.relatedModel === 'Maintenance') {
                                    IconComp = Wrench;
                                    iconColorClass = 'text-amber-500 bg-amber-500/10 border-amber-500/20';
                                } else if (n.type?.startsWith('lease') || n.relatedModel === 'Lease') {
                                    IconComp = FileSignature;
                                    iconColorClass = 'text-purple-500 bg-purple-500/10 border-purple-500/20';
                                } else if (n.type === 'booking') {
                                    IconComp = Building2;
                                    iconColorClass = 'text-teal-500 bg-teal-500/10 border-teal-500/20';
                                } else if (n.type === 'success') {
                                    IconComp = CheckCircle2;
                                    iconColorClass = 'text-emerald-500 bg-emerald-500/10 border-emerald-500/20';
                                } else if (n.type === 'alert') {
                                    IconComp = AlertTriangle;
                                    iconColorClass = 'text-rose-500 bg-rose-500/10 border-rose-500/20';
                                }

                                // Priority determination
                                let priorityBadge = null;
                                const lowerTitle = (n.title || '').toLowerCase();
                                const lowerMsg = (n.message || '').toLowerCase();
                                const isHighPriority = n.type === 'payment_overdue' || n.type === 'alert' || lowerTitle.includes('urgent') || lowerTitle.includes('overdue') || lowerTitle.includes('rejected') || lowerMsg.includes('urgent');
                                const isMediumPriority = n.type === 'payment_due' || n.type === 'maintenance_update' || lowerTitle.includes('pending') || lowerTitle.includes('action');
                                
                                if (isHighPriority) {
                                    priorityBadge = <span className="px-1.5 py-0.5 rounded bg-rose-500/10 border border-rose-500/20 text-rose-500 text-[8px] font-black uppercase">High</span>;
                                } else if (isMediumPriority) {
                                    priorityBadge = <span className="px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/20 text-amber-500 text-[8px] font-black uppercase">Medium</span>;
                                }

                                return (
                                    <div 
                                        key={n._id} 
                                        id={`notif-card-${n._id}`}
                                        onClick={() => {
                                            console.log('[TenantDashboard] Notification card clicked:', n);
                                            const target = n.actionUrl || n.redirectUrl || n.link || '/notifications';
                                            navigate(target);
                                        }}
                                        className={cn(
                                            'flex items-start justify-between gap-3 p-3 rounded-xl border border-border transition-all duration-200 cursor-pointer hover:bg-muted/45 relative group/item', 
                                            n.read ? 'bg-card/50 opacity-75' : 'bg-muted/70 shadow-sm border-indigo-500/15'
                                        )}
                                    >
                                        <div className="flex items-start gap-3 flex-1 min-w-0">
                                            {/* Left Icon with color indicator */}
                                            <div className={cn('p-1.5 rounded-lg border flex-shrink-0 mt-0.5', iconColorClass.split(' ').slice(1).join(' '))}>
                                                <IconComp className={cn('w-4 h-4', iconColorClass.split(' ')[0])} />
                                            </div>
                                            
                                            <div className="flex-1 min-w-0">
                                                <div className="flex items-center gap-1.5 flex-wrap">
                                                    <p className="text-xs font-black text-foreground/90 truncate">{n.title}</p>
                                                    {priorityBadge}
                                                    {!n.read && (
                                                        <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 animate-pulse flex-shrink-0" />
                                                    )}
                                                </div>
                                                <motion.p 
                                                    layout
                                                    className={cn(
                                                        "text-[10px] text-muted-foreground mt-0.5 leading-relaxed transition-all duration-300", 
                                                        !expandedNotifs[n._id] && "line-clamp-2"
                                                    )}
                                                >
                                                    {n.message}
                                                </motion.p>
                                                
                                                <div className="flex items-center gap-3 mt-1.5 flex-wrap">
                                                    <p className="text-[9px] text-muted-foreground/50 flex items-center gap-1 font-bold">
                                                        <span>•</span>
                                                        <span>{formatTimeAgo(n.createdAt)}</span>
                                                    </p>
                                                    
                                                    {n.message?.length > 60 && (
                                                        <button
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                setExpandedNotifs(prev => ({ ...prev, [n._id]: !prev[n._id] }));
                                                            }}
                                                            className="text-[9px] font-black text-indigo-500 hover:text-indigo-400 flex items-center gap-0.5 uppercase tracking-wider transition-colors"
                                                        >
                                                            {expandedNotifs[n._id] ? (
                                                                <>{t('dashboard.collapse', 'Collapse')} <ChevronUp className="w-2.5 h-2.5" /></>
                                                            ) : (
                                                                <>{t('dashboard.readMore', 'Read More')} <ChevronDown className="w-2.5 h-2.5" /></>
                                                            )}
                                                        </button>
                                                    )}

                                                    {expandedNotifs[n._id] && (
                                                        <button
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                console.log('[TenantDashboard] View Details clicked:', n);
                                                                const target = n.actionUrl || n.redirectUrl || n.link || '/notifications';
                                                                navigate(target);
                                                            }}
                                                            className="text-[9px] font-black text-emerald-500 hover:text-emerald-400 uppercase tracking-widest transition-colors cursor-pointer"
                                                        >
                                                            View Details
                                                        </button>
                                                    )}
                                                </div>
                                            </div>
                                        </div>

                                        <button
                                            onClick={async (e) => {
                                                e.stopPropagation();
                                                await handleDeleteNotif(n._id);
                                            }}
                                            className="p-1 rounded-lg text-muted-foreground/30 hover:text-rose-500 hover:bg-rose-500/10 opacity-0 group-hover/item:opacity-100 transition-all flex-shrink-0"
                                            title="Dismiss notification"
                                        >
                                            <X className="w-3.5 h-3.5" />
                                        </button>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </motion.div>
            </div>

            {payments.length > 0 && (
                <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.55 }}
                    className="rounded-2xl border border-border bg-card p-5">
                    <div className="flex items-center justify-between mb-5">
                        <p className="text-sm font-black text-foreground">{t('dashboard.paymentHistory')}</p>
                        <button onClick={() => navigate('/payments')}
                            className="text-xs font-bold text-emerald-400 hover:text-emerald-300 flex items-center gap-1 transition-colors">
                            {t('dashboard.viewAll')} <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                    </div>
                    <div className="divide-y divide-border">
                        {payments.slice(0, 6).map((p, i) => {
                            const StatusIcon = STATUS_ICON[p.status] || CreditCard;
                            return (
                                <motion.div key={p._id} initial={{ opacity: 0, x: -10 }} animate={{ opacity: 1, x: 0 }}
                                    transition={{ delay: 0.65 + i * 0.06 }}
                                    className="flex items-center justify-between py-3 hover:bg-muted px-2 -mx-2 rounded-lg transition-colors">
                                    <div className="flex items-center gap-3">
                                        <div className={cn('p-1.5 rounded-lg', STATUS_COLOR[p.status]?.split(' ').slice(1).join(' ') || 'bg-muted')}>
                                            <StatusIcon className={cn('w-3.5 h-3.5', STATUS_COLOR[p.status]?.split(' ')[0] || 'text-muted-foreground')} />
                                        </div>
                                        <div>
                                            <p className="text-sm font-bold text-foreground">{p.property?.name || p.lease?.leaseNumber || 'Payment'}</p>
                                            <p className="text-xs text-muted-foreground/60">{new Date(p.dueDate).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}</p>
                                        </div>
                                    </div>
                                    <div className="text-right">
                                        <p className="text-sm font-black text-foreground">₹{(p.amountPaid || p.amount || 0).toLocaleString()}</p>
                                        <span className={cn('text-[9px] font-black px-2 py-0.5 rounded-full border uppercase', STATUS_COLOR[p.status] || 'text-muted-foreground bg-muted border-border')}>
                                            {p.status}
                                        </span>
                                    </div>
                                </motion.div>
                            );
                        })}
                    </div>
                </motion.div>
            )}
        </div>
    );
}
