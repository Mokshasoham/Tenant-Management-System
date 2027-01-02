import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import {
    Building2, Users, Wrench, CreditCard, Plus, ArrowUpRight,
    BarChart3, CalendarDays, CheckCircle2, Clock, XCircle,
    Activity, Check, FileText, UserCheck, RefreshCw, AlertTriangle, Eye, Download, Search, Bell, X
} from 'lucide-react';
import { cn } from '../../utils/cn';
import { bookingService, visitService, maintenanceService, analyticsService, technicianService, leaseService } from '../../services/api';
import { CalendarWidget, WorldClockWidget } from '../../components/dashboard/Widgets';
import PayoutsSection from '../../components/dashboard/PayoutsSection';
import ReportingHubTab from '../../components/dashboard/ReportingHubTab';
import useAuthStore from '../../context/authStore';
import { useLanguage } from '../../context/LanguageContext';
import { getLocalizedStatus } from '../../utils/statusLocalization';

function useCounter(end, duration = 2000) {
    const [count, setCount] = useState(0);
    useEffect(() => {
        if (!end) return;
        let startTime = null;
        const step = (timestamp) => {
            if (!startTime) startTime = timestamp;
            const progress = Math.min((timestamp - startTime) / duration, 1);
            const eased = 1 - Math.pow(1 - progress, 3);
            setCount(Math.floor(eased * end));
            if (progress < 1) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    }, [end, duration]);
    return count;
}

// Ring progress chart
function RingChart({ percentage, color, size = 100 }) {
    const { t } = useLanguage();
    const RADIUS = 38;
    const CIRCUM = 2 * Math.PI * RADIUS;
    const dash = (percentage / 100) * CIRCUM;

    return (
        <div className="relative flex items-center justify-center" style={{ width: size, height: size }}>
            <svg width={size} height={size} viewBox="0 0 100 100" className="-rotate-90">
                <circle
                    cx="50"
                    cy="50"
                    r={RADIUS}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="8"
                    className="text-muted/20"
                />
                <motion.circle
                    cx="50"
                    cy="50"
                    r={RADIUS}
                    fill="none"
                    stroke={color}
                    strokeWidth="8"
                    strokeLinecap="round"
                    strokeDasharray={`0 ${CIRCUM}`}
                    animate={{ strokeDasharray: `${dash} ${CIRCUM - dash}` }}
                    transition={{ duration: 1.2, ease: 'easeOut' }}
                />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
                <span className="text-xl font-black text-foreground">{percentage}%</span>
                <span className="text-[8px] text-muted-foreground uppercase font-black tracking-wider">{t('dashboard.occupied', 'Occupied')}</span>
            </div>
        </div>
    );
}

const MONTH_FULL_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

// Interactive Monthly Collections Bar Chart Component
function BarChartComp({ data, color }) {
    const rawValues = Array.isArray(data)
        ? data.map((item) => (typeof item === 'number' ? item : item?.amount ?? item?.total ?? 0))
        : new Array(12).fill(0);

    const values = rawValues.length === 12
        ? rawValues
        : [...rawValues, ...new Array(Math.max(0, 12 - rawValues.length)).fill(0)].slice(0, 12);

    const max = Math.max(...values, 1);

    return (
        <div className="flex items-end gap-1.5 h-28 pt-4">
            {values.map((v, i) => {
                const heightPct = v > 0 ? Math.max((v / max) * 100, 8) : 0;
                return (
                    <div key={i} className="flex-1 flex flex-col items-center gap-1 group relative">
                        {/* Hover Tooltip */}
                        <div className="absolute -top-10 left-1/2 -translate-x-1/2 opacity-0 group-hover:opacity-100 transition-all duration-200 pointer-events-none z-30 flex flex-col items-center whitespace-nowrap shadow-2xl">
                            <div className="px-2.5 py-1 rounded-lg bg-popover/95 backdrop-blur-md border border-border shadow-xl text-[10px] font-bold text-foreground">
                                <span className="text-muted-foreground mr-1">{MONTH_FULL_NAMES[i]}:</span>
                                <span className={v > 0 ? "text-emerald-400 font-black" : "text-muted-foreground"}>
                                    ₹{Number(v).toLocaleString('en-IN')}
                                </span>
                            </div>
                            <div className="w-1.5 h-1.5 bg-border rotate-45 -mt-1" />
                        </div>

                        {/* Bar Slot */}
                        <div className="w-full bg-muted/30 hover:bg-muted/60 rounded-md relative overflow-hidden h-24 flex items-end transition-colors cursor-pointer">
                            <motion.div
                                initial={{ height: 0 }}
                                animate={{ height: `${heightPct}%` }}
                                transition={{ delay: i * 0.03, duration: 0.5, ease: 'easeOut' }}
                                className={cn(
                                    "w-full rounded-md transition-all",
                                    v > 0
                                        ? "bg-gradient-to-t from-blue-600 to-indigo-400 group-hover:from-blue-500 group-hover:to-indigo-300 shadow-sm"
                                        : "bg-transparent"
                                )}
                            />
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

function ManagerStatCard({ card }) {
    const count = useCounter(card.value);
    const Icon = card.icon;

    return (
        <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: card.delay, duration: 0.4 }}
            className="p-5 rounded-2xl border border-border bg-card/40 backdrop-blur-sm relative overflow-hidden group hover:border-blue-500/30 transition-all shadow-sm"
        >
            <div className="flex items-center justify-between mb-3">
                <div className={cn('p-2.5 rounded-xl', card.color)}>
                    <Icon className="w-5 h-5 text-white dark:text-foreground" />
                </div>
                {card.trend && (
                    <span className="text-xs font-bold text-emerald-400">
                        {card.trend}
                    </span>
                )}
            </div>
            <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/60 mb-1">{card.title}</p>
            <p className="text-3xl font-black text-foreground tabular-nums">
                {card.title.toLowerCase().includes('payment') || card.title.toLowerCase().includes('revenue') 
                    ? `₹${count.toLocaleString('en-IN')}` 
                    : count}
            </p>
        </motion.div>
    );
}

function ActionCenterPreviewDrawer({ tab, previews, stats, onClose, navigate, onRefresh, fetchRenewals }) {
    const { t } = useLanguage();
    const [actionLoadingId, setActionLoadingId] = useState(null);
    const [actionMessage, setActionMessage] = useState(null);

    const handleApprove = async (item) => {
        const renewalId = item.id;
        setActionLoadingId(renewalId);
        setActionMessage(null);
        try {
            await leaseService.approveRenewal(renewalId);
            setActionMessage({ type: 'success', text: `Renewal for ${item.tenant?.name || 'tenant'} approved successfully!` });
            if (typeof onRefresh === 'function') onRefresh();
            if (typeof fetchRenewals === 'function') fetchRenewals();
        } catch (e) {
            setActionMessage({ type: 'error', text: e.response?.data?.message || 'Failed to approve renewal request.' });
        } finally {
            setActionLoadingId(null);
        }
    };

    const handleReject = async (item) => {
        const renewalId = item.id;
        const reason = window.prompt(`Reason for declining renewal for ${item.tenant?.name || 'tenant'}:`);
        if (!reason || !reason.trim()) return;

        setActionLoadingId(renewalId);
        setActionMessage(null);
        try {
            await leaseService.rejectRenewal(renewalId, reason.trim());
            setActionMessage({ type: 'success', text: `Renewal for ${item.tenant?.name || 'tenant'} rejected.` });
            if (typeof onRefresh === 'function') onRefresh();
            if (typeof fetchRenewals === 'function') fetchRenewals();
        } catch (e) {
            setActionMessage({ type: 'error', text: e.response?.data?.message || 'Failed to reject renewal request.' });
        } finally {
            setActionLoadingId(null);
        }
    };

    const tabConfig = {
        renewals: {
            title: t('manager.pendingRenewals', 'Pending Renewal Requests'),
            count: stats?.pendingRenewalRequests ?? 0,
            countLabel: t('manager.pendingDecision', 'pending decision'),
            color: 'text-indigo-400',
            bg: 'bg-indigo-500/10',
            border: 'border-indigo-500/30',
            icon: RefreshCw,
            previewKey: 'renewalRequests',
            viewAllUrl: '/leases?tab=renewals',
            emptyText: t('manager.noPendingRenewalsRequiringDecision', 'No pending renewal requests requiring decision right now.')
        },
        moveouts: {
            title: t('manager.pendingMoveOuts', 'Pending Move-Out Notices & Inspections'),
            count: stats?.pendingMoveOutRequests ?? 0,
            countLabel: t('manager.activeInLifecycle', 'active in lifecycle'),
            color: 'text-amber-500 dark:text-amber-400',
            bg: 'bg-amber-500/10',
            border: 'border-amber-500/30',
            icon: Clock,
            previewKey: 'moveOutRequests',
            viewAllUrl: '/leases?tab=moveouts',
            emptyText: t('manager.noPendingMoveOuts', 'No pending move-out notices recorded.')
        },
        expiring: {
            title: t('manager.leasesExpiring7Days', 'Leases Expiring Within 7 Days'),
            count: stats?.leasesExpiringWithin7Days ?? 0,
            countLabel: t('manager.expiringSoon', 'expiring soon'),
            color: 'text-orange-500 dark:text-orange-400',
            bg: 'bg-orange-500/10',
            border: 'border-orange-500/30',
            icon: AlertTriangle,
            previewKey: 'expiringSoon',
            viewAllUrl: '/leases?filter=expiring_soon',
            emptyText: t('manager.noExpiringLeasesNext7Days', 'No active leases expiring within the next 7 days.')
        },
        expired: {
            title: t('manager.expiredLeases', 'Expired Leases'),
            count: stats?.expiredLeases ?? 0,
            countLabel: t('manager.pastTerm', 'past term'),
            color: 'text-slate-400',
            bg: 'bg-slate-500/10',
            border: 'border-slate-500/30',
            icon: XCircle,
            previewKey: 'expiredLeases',
            viewAllUrl: '/leases?status=expired',
            emptyText: t('manager.noExpiredLeases', 'No expired leases found.')
        },
        dues: {
            title: t('manager.outstandingDuesExpired', 'Outstanding Dues on Expired Leases'),
            count: `₹${(stats?.outstandingPaymentsOnExpiredLeasesAmount ?? 0).toLocaleString('en-IN')}`,
            countLabel: `${stats?.outstandingPaymentsOnExpiredLeasesCount ?? 0} ${t('manager.leasesCount', 'leases')}`,
            color: 'text-rose-500 dark:text-rose-400',
            bg: 'bg-rose-500/10',
            border: 'border-rose-500/30',
            icon: CreditCard,
            previewKey: 'expiredDues',
            viewAllUrl: '/leases?filter=unpaid_expired',
            emptyText: t('manager.zeroUnpaidDuesExpired', 'Zero unpaid dues on expired leases. All expired lease accounts are fully settled!')
        }
    };

    const current = tabConfig[tab] || tabConfig.renewals;
    const items = previews?.[tab] || previews?.[current.previewKey] || [];
    const Icon = current.icon;

    return (
        <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.3 }}
            className={cn(
                "mt-4 rounded-xl border p-4 sm:p-5 transition-all overflow-hidden",
                current.border,
                "bg-card/70 backdrop-blur-md shadow-inner"
            )}
        >
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-border/60">
                <div className="flex items-center gap-2.5">
                    <div className={cn("p-2 rounded-lg", current.bg, current.color)}>
                        <Icon className="w-4 h-4" />
                    </div>
                    <div>
                        <div className="flex items-center gap-2">
                            <h4 className="text-sm font-black text-foreground">{current.title}</h4>
                            <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full", current.bg, current.color)}>
                                {current.count} {current.countLabel}
                            </span>
                        </div>
                        <p className="text-[11px] text-muted-foreground mt-0.5">
                            {t('manager.showingActionableScoped', 'Showing top actionable records scoped to your managed properties')}
                        </p>
                    </div>
                </div>

                <div className="flex items-center gap-2 self-end sm:self-auto">
                    <button
                        onClick={() => navigate(current.viewAllUrl)}
                        className="text-xs font-bold text-primary hover:underline flex items-center gap-1 px-2.5 py-1 rounded-lg bg-primary/10 hover:bg-primary/20 transition-all cursor-pointer"
                    >
                        <span>{t('manager.viewAllInLeases', 'View All in Leases')}</span>
                        <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                    <button
                        onClick={onClose}
                        className="p-1 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-all cursor-pointer"
                        title={t('common.closePreview', 'Close preview')}
                    >
                        <X className="w-4 h-4" />
                    </button>
                </div>
            </div>

            {/* Action feedback message */}
            {actionMessage && (
                <div className={cn(
                    "my-3 p-2.5 rounded-lg text-xs font-medium flex items-center justify-between",
                    actionMessage.type === 'success' ? "bg-emerald-500/10 text-emerald-500 border border-emerald-500/20" : "bg-rose-500/10 text-rose-500 border border-rose-500/20"
                )}>
                    <span>{actionMessage.text}</span>
                    <button onClick={() => setActionMessage(null)} className="text-[10px] opacity-70 hover:opacity-100 font-bold ml-2 cursor-pointer">{t('common.dismiss', 'Dismiss')}</button>
                </div>
            )}

            {/* Records List */}
            <div className="mt-3 space-y-2.5">
                {items.length === 0 ? (
                    <div className="py-6 text-center text-xs text-muted-foreground bg-muted/20 rounded-lg border border-border/50">
                        <CheckCircle2 className="w-6 h-6 mx-auto mb-1.5 opacity-50 text-emerald-500" />
                        <p>{current.emptyText}</p>
                    </div>
                ) : (
                    items.map((item, idx) => (
                        <div
                            key={item.id || idx}
                            className="p-3.5 rounded-xl border border-border/80 bg-background/60 hover:bg-background/90 transition-all flex flex-col md:flex-row md:items-center justify-between gap-3 shadow-xs"
                        >
                            <div className="space-y-1 min-w-0">
                                <div className="flex items-center gap-2 flex-wrap">
                                    <span className="font-bold text-xs text-foreground truncate max-w-[200px]">
                                        {item.tenant?.name || 'Tenant'}
                                    </span>
                                    {item.tenant?.email && (
                                        <span className="text-[10px] text-muted-foreground/80 truncate max-w-[180px]">
                                            ({item.tenant.email})
                                        </span>
                                    )}
                                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                                        {item.leaseNumber || 'Lease'}
                                    </span>
                                    {item.status && (
                                        <span className={cn(
                                            "text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full",
                                            item.status === 'requested' || item.status === 'pending' || item.status === 'under_review' ? "bg-amber-500/10 text-amber-500" :
                                            item.status === 'inspection_scheduled' ? "bg-blue-500/10 text-blue-500" :
                                            item.status === 'inspection_completed' ? "bg-purple-500/10 text-purple-500" :
                                            item.status === 'expiring_soon' ? "bg-orange-500/10 text-orange-500" :
                                            item.status === 'expired' ? "bg-slate-500/10 text-slate-400" :
                                            "bg-muted text-muted-foreground"
                                        )}>
                                            {item.status.replace(/_/g, ' ')}
                                        </span>
                                    )}
                                </div>

                                <div className="flex items-center gap-2 text-[11px] text-muted-foreground flex-wrap">
                                    <span className="font-medium text-foreground/80">{item.property?.name || 'Property'}</span>
                                    {item.property?.address && <span className="text-[10px] opacity-75">· {item.property.address}</span>}
                                    {item.currentRent ? <span>· {t('common.rent', 'Rent')}: ₹{Number(item.currentRent).toLocaleString('en-IN')}{t('common.perMonth', '/mo')}</span> : null}
                                </div>

                                {/* Dynamic category specific details */}
                                {tab === 'renewals' && (
                                    <div className="text-[11px] text-indigo-400 flex items-center gap-2 flex-wrap">
                                        <span>{t('lease.duration', 'Duration')}: <strong>{item.requestedDuration || t('lease.standardDuration', 'Standard')}</strong></span>
                                        {item.proposedRent && (
                                            <span>· {t('lease.proposed', 'Proposed')}: <strong>₹{Number(item.proposedRent).toLocaleString('en-IN')}{t('common.perMonth', '/mo')}</strong></span>
                                        )}
                                        {item.requestedStartDate && (
                                            <span>· {t('lease.start', 'Start')}: <strong>{new Date(item.requestedStartDate).toLocaleDateString()}</strong></span>
                                        )}
                                    </div>
                                )}

                                {tab === 'moveouts' && (
                                    <div className="text-[11px] text-amber-500/90 dark:text-amber-400 flex items-center gap-2 flex-wrap">
                                        <span>{t('lease.departure', 'Departure')}: <strong>{item.expectedDepartureDate ? new Date(item.expectedDepartureDate).toLocaleDateString() : t('common.pending', 'Pending')}</strong></span>
                                        {item.reason && <span>· {t('lease.reason', 'Reason')}: {item.reason}</span>}
                                        {item.comments && <span className="italic text-muted-foreground/80 truncate max-w-xs">"{item.comments}"</span>}
                                    </div>
                                )}

                                {tab === 'expiring' && (
                                    <div className="text-[11px] text-orange-500/90 dark:text-orange-400 flex items-center gap-2">
                                        <span className="font-bold bg-orange-500/10 px-2 py-0.5 rounded text-[10px]">
                                            {item.daysLeft !== undefined ? t('manager.daysRemaining', '{{count}} days remaining', { count: item.daysLeft }) : t('manager.expiringSoon', 'Expiring soon')}
                                        </span>
                                        <span>{t('lease.endDate', 'End Date')}: <strong>{item.endDate ? new Date(item.endDate).toLocaleDateString() : '—'}</strong></span>
                                    </div>
                                )}

                                {tab === 'expired' && (
                                    <div className="text-[11px] text-muted-foreground flex items-center gap-2">
                                        <span>{t('lease.expiredOn', 'Expired on')}: <strong>{item.endDate ? new Date(item.endDate).toLocaleDateString() : '—'}</strong></span>
                                        {item.startDate && <span>({t('lease.termStarted', 'Term started {{date}}', { date: new Date(item.startDate).toLocaleDateString() })})</span>}
                                    </div>
                                )}

                                {tab === 'dues' && (
                                    <div className="text-[11px] text-rose-500 font-bold flex items-center gap-2">
                                        <span>{t('lease.unpaidBalance', 'Unpaid Balance')}: ₹{(item.totalDue ?? item.totalUnpaid ?? 0).toLocaleString('en-IN')}</span>
                                        {(item.oldestDueDate || item.dueDate) && <span className="text-muted-foreground font-normal">· {t('lease.due', 'Due')}: {new Date(item.oldestDueDate || item.dueDate).toLocaleDateString()}</span>}
                                    </div>
                                )}
                            </div>

                            {/* Actions */}
                            <div className="flex items-center gap-2 shrink-0 self-end md:self-center">
                                {tab === 'renewals' && (
                                    <>
                                        <button
                                            disabled={actionLoadingId === item.id}
                                            onClick={() => handleApprove(item)}
                                            className="px-2.5 py-1 text-xs font-bold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-all disabled:opacity-50 cursor-pointer shadow-xs"
                                        >
                                            {actionLoadingId === item.id ? t('common.processing', 'Processing...') : t('common.approve', 'Approve')}
                                        </button>
                                        <button
                                            disabled={actionLoadingId === item.id}
                                            onClick={() => handleReject(item)}
                                            className="px-2.5 py-1 text-xs font-bold rounded-lg bg-rose-600/80 hover:bg-rose-600 text-white transition-all disabled:opacity-50 cursor-pointer shadow-xs"
                                        >
                                            {t('common.decline', 'Decline')}
                                        </button>
                                    </>
                                )}

                                <button
                                    onClick={() => navigate(item.actionUrl || current.viewAllUrl)}
                                    className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-muted hover:bg-muted/80 text-foreground transition-all flex items-center gap-1 cursor-pointer"
                                >
                                    <span>{t('common.details', 'Details')}</span>
                                    <ArrowUpRight className="w-3 h-3" />
                                </button>
                            </div>
                        </div>
                    ))
                )}
            </div>
        </motion.div>
    );
}

export default function ManagerDashboard({ stats, loading, navigate, onRefresh, error }) {
    const { t, formatDate, formatNumber, formatCurrency } = useLanguage();
    const user = useAuthStore((state) => state.user);
    const currentUserId = user?.userId || user?._id || user?.id;

    const [view, setView] = useState('overview');
    const [bookings, setBookings] = useState([]);
    const [bookingCounts, setBookingCounts] = useState(null);
    const [bookingLoading, setBookingLoading] = useState(true);
    const [bookingTab, setBookingTab] = useState('pending');
    const [renewals, setRenewals] = useState([]);
    const [maintenanceList, setMaintenanceList] = useState([]);
    const [revenueMonths, setRevenueMonths] = useState([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const [activeActionCenterTab, setActiveActionCenterTab] = useState(null);
    const [actionLoadingId, setActionLoadingId] = useState(null);

    const occupied = stats?.occupiedProperties || 0;
    const vacant = stats?.availableProperties || 0;
    const total = occupied + vacant;
    const pct = total > 0 ? Math.round((occupied / total) * 100) : 0;

    const [searchParams] = useSearchParams();
    const [visits, setVisits] = useState([]);
    const [visitsLoading, setVisitsLoading] = useState(true);
    const [visitTab, setVisitTab] = useState('pending');

    useEffect(() => {
        const tabParam = searchParams.get('visitTab');
        const mainTab = searchParams.get('tab');
        if (['pending', 'approved', 'completed'].includes(tabParam)) {
            setVisitTab(tabParam);
        }
        if (mainTab === 'visits' || tabParam) {
            const timer = setTimeout(() => {
                const el = document.getElementById('property-visits');
                if (el) {
                    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
            }, 350);
            return () => clearTimeout(timer);
        }
    }, [searchParams]);

    const [reschedulingId, setReschedulingId] = useState(null);
    const [reschedDate, setReschedDate] = useState('');
    const [reschedSlot, setReschedSlot] = useState('10:00 AM - 11:00 AM');
    const [reschedNote, setReschedNote] = useState('');
    const [reschedSubmitting, setReschedSubmitting] = useState(false);

    const fetchRenewals = useCallback(async () => {
        try {
            const res = await leaseService.getRenewalRequests();
            setRenewals(res.data?.data || res.data || []);
        } catch (e) {
            console.error('Error fetching renewals:', e);
        }
    }, []);

    useEffect(() => {
        if (!currentUserId) return;

        const fetchBookings = async () => {
            try {
                const res = await bookingService.getManagerBookings({ limit: 100 });
                setBookings(res.data || []);
                const serverCounts = res.counts || res.data?.counts;
                if (serverCounts) setBookingCounts(serverCounts);
            } catch (e) {
                console.error(e);
            } finally {
                setBookingLoading(false);
            }
        };

        const fetchVisits = async () => {
            try {
                const res = await visitService.getManagerVisits();
                setVisits(res.data || []);
            } catch (e) {
                console.error(e);
            } finally {
                setVisitsLoading(false);
            }
        };

        const fetchMaintenance = async () => {
            try {
                const res = await maintenanceService.getAllRequests({ limit: 5 });
                const list = res?.data?.data || res?.data || [];
                setMaintenanceList(Array.isArray(list) ? list : []);
            } catch (e) {
                console.error('Error fetching maintenance tickets:', e);
            }
        };

        const fetchRevenue = async () => {
            try {
                const res = await analyticsService.getRevenue(12);
                const list = res?.data?.monthlyCollections || res?.data?.data || res?.data || [];
                const monthShorts = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
                if (Array.isArray(list) && list.length > 0) {
                    const monthsData = new Array(12).fill(0);
                    list.forEach((item, idx) => {
                        let m = item._id?.month;
                        if (!m && item.month) {
                            const foundIdx = monthShorts.indexOf(item.month);
                            if (foundIdx !== -1) m = foundIdx + 1;
                        }
                        if (!m) m = idx + 1;

                        const val = item.amount !== undefined ? item.amount : (item.total !== undefined ? item.total : 0);
                        if (m >= 1 && m <= 12) {
                            monthsData[m - 1] = Number(val) || 0;
                        }
                    });
                    setRevenueMonths(monthsData);
                } else {
                    setRevenueMonths([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
                }
            } catch (e) {
                console.error('Error fetching revenue analytics:', e);
                setRevenueMonths([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            }
        };

        fetchBookings();
        fetchVisits();
        fetchRenewals();
        fetchMaintenance();
        fetchRevenue();
    }, [currentUserId, fetchRenewals]);

    const handleUpdateBooking = async (id, status, reason = '') => {
        try {
            await bookingService.updateBookingStatus(id, { status, rejectionReason: reason });
            setBookings(prev => prev.map(b => b._id === id ? { ...b, status } : b));
        } catch (e) {
            console.error(e);
            const errorMsg = e.response?.data?.message || e.message || 'Unknown error';
            alert(`Failed to ${status} booking: ${errorMsg}`);
        }
    };

    const handleUpdateVisit = async (id, status, visitDate = null, timeSlot = '') => {
        try {
            const body = { status };
            if (visitDate) body.visitDate = visitDate;
            if (timeSlot) body.timeSlot = timeSlot;

            const res = await visitService.updateVisitStatus(id, body);
            const updated = res.data?.data || res.data;
            setVisits(prev => prev.map(v => v._id === id ? updated : v));
        } catch (e) {
            console.error(e);
            const errorMsg = e.response?.data?.message || e.message || 'Unknown error';
            alert(`Failed to update visit request: ${errorMsg}`);
        }
    };

    const handleProposeReschedule = async (id) => {
        if (!reschedDate) {
            alert('Please select a proposed date for rescheduling.');
            return;
        }
        if (!reschedSlot) {
            alert('Please select a proposed time slot.');
            return;
        }
        setReschedSubmitting(true);
        try {
            const res = await visitService.proposeReschedule(id, {
                visitDate: reschedDate,
                timeSlot: reschedSlot,
                note: reschedNote
            });
            const updated = res.data?.data || res.data;
            setVisits(prev => prev.map(v => v._id === id ? updated : v));
            setReschedulingId(null);
            setReschedNote('');
        } catch (e) {
            console.error(e);
            const errorMsg = e.response?.data?.message || e.message || 'Unknown error';
            alert(`Failed to propose reschedule: ${errorMsg}`);
        } finally {
            setReschedSubmitting(false);
        }
    };

    const pendingBookings = bookings.filter(b => b.status === 'pending');
    const approvedBookings = bookings.filter(b => b.status === 'approved' && (b.paymentStatus === 'pending' || b.paymentStatus === 'failed'));
    const paidBookings = bookings.filter(b => b.status === 'approved' && b.paymentStatus === 'paid');
    const completedBookings = bookings.filter(b => b.status === 'completed' || b.status === 'active');
    const rejectedBookings = bookings.filter(b => b.status === 'rejected');
    const cancelledBookings = bookings.filter(b => b.status === 'cancelled');

    const pendingCount = bookingCounts?.pending ?? pendingBookings.length;
    const approvedCount = bookingCounts?.approved ?? approvedBookings.length;
    const paidCount = bookingCounts?.paid ?? paidBookings.length;
    const completedCount = bookingCounts?.completed ?? completedBookings.length;
    const rejectedCount = bookingCounts?.rejected ?? rejectedBookings.length;
    const cancelledCount = bookingCounts?.cancelled ?? cancelledBookings.length;

    const pendingVisits = visits.filter(v => v.status === 'pending' || v.status === 'reschedule_pending');
    const approvedVisits = visits.filter(v => v.status === 'approved' && !v.isExpired);
    const completedVisits = visits.filter(v => v.status === 'completed' || v.status === 'rejected' || (v.status === 'approved' && v.isExpired));

    const statCards = [
        { title: t('dashboard.managedUnits', 'Managed Units'), value: stats?.totalProperties || 0, icon: Building2, trend: stats?.totalProperties > 0 ? `+${stats.totalProperties}` : '', color: 'bg-blue-500', delay: 0 },
        { title: t('dashboard.activeTenants', 'Active Tenants'), value: stats?.totalTenants || 0, icon: Users, trend: stats?.totalTenants > 0 ? `+${stats.totalTenants}` : '', color: 'bg-cyan-500', delay: 0.1 },
        { title: t('dashboard.bookingRequests', 'Booking Requests'), value: pendingCount, icon: CalendarDays, trend: pendingCount > 0 ? '↑ New' : '', color: 'bg-indigo-500', delay: 0.2 },
        { title: t('dashboard.pendingPayments', 'Pending Payments'), value: stats?.pendingPayments || 0, icon: CreditCard, color: 'bg-rose-500', delay: 0.3 },
    ];

    const getPriorityStyle = (priority) => ({
        emergency: 'text-rose-500 bg-rose-500/10 border-rose-500/20 dark:text-rose-400',
        high: 'text-amber-600 bg-amber-500/10 border-amber-500/20 dark:text-amber-400',
        medium: 'text-blue-600 bg-blue-500/10 border-blue-500/20 dark:text-blue-400',
        low: 'text-muted-foreground bg-muted border-border',
    }[priority] || '');

    const getStatusStyle = (status) => ({
        open: 'text-amber-500 dark:text-amber-400',
        in_progress: 'text-blue-500 dark:text-blue-400',
        resolved: 'text-emerald-500 dark:text-emerald-400',
    }[status] || '');

    const getStatusLabel = (status) => ({
        open: t('maintenance.statusOpen', 'Open'),
        in_progress: t('maintenance.statusInProgress', 'In Progress'),
        resolved: t('maintenance.statusResolved', 'Resolved'),
    }[status] || status);

    return (
        <div className="space-y-6 pb-8">
            {/* Header */}
            <motion.div
                initial={{ opacity: 0, y: -20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.5 }}
                className="flex items-center justify-between"
            >
                <div>
                    <div className="flex items-center gap-2 mb-1">
                        <div className="w-1.5 h-6 rounded-full bg-gradient-to-b from-blue-400 to-cyan-600" />
                        <p className="text-[10px] font-black uppercase tracking-[0.25em] text-blue-500/80 dark:text-blue-400">
                            {t('dashboard.propertyOperations', 'Property Operations')}
                        </p>
                    </div>
                    <h1 className="text-4xl font-black text-foreground tracking-tight">
                        {t('dashboard.operationsHub', 'Operations Hub')} <span className="text-blue-500/80 dark:text-blue-400">🏢</span>
                    </h1>
                    <p className="text-muted-foreground mt-1 font-medium">
                        {t('dashboard.operationsHubSubtitle', 'Manage properties, tenants & maintenance')}
                    </p>
                </div>
                <div className="hidden md:flex gap-2">
                    <button
                        onClick={() => navigate('/tenants')}
                        className="flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-500/5 border border-blue-500/20 text-blue-600 dark:text-blue-300 text-sm font-bold hover:bg-blue-500/10 transition-all cursor-pointer"
                    >
                        <Users className="w-4 h-4" /> {t('nav.tenants', 'Tenants')}
                    </button>
                    <button
                        onClick={() => navigate('/properties')}
                        className="flex items-center gap-2 px-4 py-2 rounded-xl bg-gradient-to-r from-blue-600 to-cyan-600 text-white text-sm font-bold hover:opacity-90 transition-all shadow-lg cursor-pointer"
                    >
                        <Plus className="w-4 h-4" /> {t('property.addProperty', 'Add Property')}
                    </button>
                </div>
            </motion.div>

            {/* Navigation Tabs */}
            <div className="flex items-center gap-1 p-1 rounded-2xl bg-muted/50 border border-border w-fit">
                <button
                    onClick={() => setView('overview')}
                    className={cn(
                        "px-6 py-2 rounded-xl text-xs font-black transition-all",
                        view === 'overview' ? "bg-white text-blue-600 shadow-sm dark:bg-card dark:text-blue-400" : "text-muted-foreground hover:text-foreground"
                    )}
                >
                    {t('dashboard.overview', 'OVERVIEW')}
                </button>
                <button
                    onClick={() => setView('maintenance')}
                    className={cn(
                        "px-6 py-2 rounded-xl text-xs font-black transition-all flex items-center gap-1.5",
                        view === 'maintenance' ? "bg-white text-amber-600 shadow-sm dark:bg-card dark:text-amber-400" : "text-muted-foreground hover:text-foreground"
                    )}
                >
                    <Wrench className="w-3.5 h-3.5" /> {t('dashboard.maintenanceQueue', 'MAINTENANCE QUEUE')}
                </button>
                <button
                    onClick={() => setView('financials')}
                    className={cn(
                        "px-6 py-2 rounded-xl text-xs font-black transition-all",
                        view === 'financials' ? "bg-white text-blue-600 shadow-sm dark:bg-card dark:text-blue-400" : "text-muted-foreground hover:text-foreground"
                    )}
                >
                    {t('dashboard.financials', 'FINANCIALS & PAYOUTS')}
                </button>
                <button
                    onClick={() => setView('reporting')}
                    className={cn(
                        "px-6 py-2 rounded-xl text-xs font-black transition-all",
                        view === 'reporting' ? "bg-white text-blue-600 shadow-sm dark:bg-card dark:text-blue-400" : "text-muted-foreground hover:text-foreground"
                    )}
                >
                    {t('dashboard.reportingHub', 'REPORTING HUB')}
                </button>
            </div>

            {view === 'overview' ? (
                <>
                    {/* Brand-new Manager Portfolio Setup / Empty State Banner */}
                    {(!stats?.totalProperties || stats.totalProperties === 0) && !loading && (
                        <motion.div
                            initial={{ opacity: 0, y: -10 }}
                            animate={{ opacity: 1, y: 0 }}
                            className="p-6 rounded-2xl border border-blue-500/30 bg-gradient-to-r from-blue-500/10 via-card to-card flex flex-col md:flex-row items-start md:items-center justify-between gap-4 shadow-sm"
                        >
                            <div>
                                <div className="flex items-center gap-2 mb-1">
                                    <span className="text-xs font-black uppercase tracking-wider text-blue-500 bg-blue-500/10 px-2.5 py-0.5 rounded-full">{t('dashboard.gettingStarted', 'Getting Started')}</span>
                                </div>
                                <h2 className="text-xl font-black text-foreground">{t('dashboard.welcomeManagerHub', 'Welcome to your Property Operations Hub 👋')}</h2>
                                <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
                                    {t('dashboard.welcomeManagerHubDesc', 'You currently have 0 managed properties. Add your first property to start receiving tenant bookings, managing leases, tracking rent collections in ₹ (INR), and resolving maintenance requests.')}
                                </p>
                            </div>
                            <button
                                onClick={() => navigate('/properties')}
                                className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-blue-600 to-cyan-600 hover:opacity-95 text-white font-bold text-xs uppercase tracking-wider flex items-center gap-2 shadow-lg transition-all shrink-0 cursor-pointer"
                            >
                                <Plus className="w-4 h-4" /> {t('dashboard.addFirstProperty', 'Add Your First Property')}
                            </button>
                        </motion.div>
                    )}

                    {/* Stat Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                {statCards.map((card) => (
                    <ManagerStatCard key={card.title} card={card} />
                ))}
            </div>

            {/* Tenancy & Lease Action Center */}
            <motion.div
                initial={{ opacity: 0, y: 15 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.35, duration: 0.45 }}
                className="p-5 rounded-2xl border border-border/80 bg-gradient-to-r from-card/60 via-card/40 to-card/60 backdrop-blur-md shadow-sm space-y-4"
            >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-border/60 pb-3">
                    <div className="flex items-center gap-2.5">
                        <div className="p-2 rounded-xl bg-blue-500/10 text-blue-500 border border-blue-500/20">
                            <Activity className="w-4 h-4" />
                        </div>
                        <div>
                            <h3 className="text-sm font-black tracking-wide text-foreground uppercase">
                                {t('dashboard.tenancyActionCenter', 'Tenancy & Lease Action Center')}
                            </h3>
                            <p className="text-xs text-muted-foreground">
                                {t('dashboard.tenancyActionCenterDesc', 'Real-time lifecycle queue: renewals, move-outs, upcoming expiries & unpaid dues')}
                            </p>
                        </div>
                    </div>
                    <button
                        onClick={() => navigate('/leases')}
                        className="text-xs font-bold text-blue-500 hover:text-blue-400 flex items-center gap-1 transition-colors self-start sm:self-auto cursor-pointer"
                    >
                        <span>{t('dashboard.viewAllLeases', 'View All Leases')}</span>
                        <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                </div>

                {stats?.actionCenterContractMismatch && (
                    <div className="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-amber-500 text-xs">
                        <AlertTriangle className="w-4 h-4 shrink-0" />
                        <span>{t('manager.actionCenterBackendSyncPending', 'Production backend sync pending: Operational Action Center fields are not yet returned by the server.')}</span>
                    </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                    {/* 1. Pending Renewal Requests */}
                    <div
                        onClick={() => setActiveActionCenterTab(prev => prev === 'renewals' ? null : 'renewals')}
                        className={cn(
                            "p-4 rounded-xl border transition-all cursor-pointer group flex flex-col justify-between shadow-xs",
                            activeActionCenterTab === 'renewals'
                                ? "border-indigo-500 ring-2 ring-indigo-500/50 bg-indigo-500/15"
                                : "border-indigo-500/20 bg-indigo-500/5 hover:bg-indigo-500/10 hover:border-indigo-500/40"
                        )}
                    >
                        <div className="flex items-center justify-between mb-2">
                            <span className="text-[10px] font-black uppercase tracking-wider text-indigo-400">{t('dashboard.renewalRequests', 'Renewal Requests')}</span>
                            <div className="p-1.5 rounded-lg bg-indigo-500/10 text-indigo-400 group-hover:scale-110 transition-transform">
                                <RefreshCw className="w-3.5 h-3.5" />
                            </div>
                        </div>
                        <div className="flex items-baseline justify-between mt-1">
                            <span className="text-2xl font-black text-foreground tabular-nums">
                                {stats?.pendingRenewalRequests != null ? stats.pendingRenewalRequests : '—'}
                            </span>
                            <button
                                onClick={(e) => {
                                    e.stopPropagation();
                                    navigate('/leases?tab=renewals');
                                }}
                                className="text-[10px] font-bold text-indigo-400 flex items-center gap-0.5 hover:underline cursor-pointer"
                            >
                                {t('dashboard.reviewAction', 'Review')} <ArrowUpRight className="w-3 h-3" />
                            </button>
                        </div>
                        <p className="text-[11px] text-muted-foreground mt-1">
                            {activeActionCenterTab === 'renewals' ? '▲ ' + t('dashboard.hidePreview', 'Hide preview') : '▼ ' + t('dashboard.awaitingDecision', 'Awaiting decision')}
                        </p>
                    </div>

                    {/* 2. Pending Move-Out Notices */}
                    <div
                        onClick={() => setActiveActionCenterTab(prev => prev === 'moveouts' ? null : 'moveouts')}
                        className={cn(
                            "p-4 rounded-xl border transition-all cursor-pointer group flex flex-col justify-between shadow-xs",
                            activeActionCenterTab === 'moveouts'
                                ? "border-amber-500 ring-2 ring-amber-500/50 bg-amber-500/15"
                                : "border-amber-500/20 bg-amber-500/5 hover:bg-amber-500/10 hover:border-amber-500/40"
                        )}
                    >
                        <div className="flex items-center justify-between mb-2">
                            <span className="text-[10px] font-black uppercase tracking-wider text-amber-500 dark:text-amber-400">{t('dashboard.moveOutNotices', 'Move-Out Notices')}</span>
                            <div className="p-1.5 rounded-lg bg-amber-500/10 text-amber-500 dark:text-amber-400 group-hover:scale-110 transition-transform">
                                <Clock className="w-3.5 h-3.5" />
                            </div>
                        </div>
                        <div className="flex items-baseline justify-between mt-1">
                            <span className="text-2xl font-black text-foreground tabular-nums">
                                {stats?.pendingMoveOutRequests != null ? stats.pendingMoveOutRequests : '—'}
                            </span>
                            <button
                                onClick={(e) => {
                                    e.stopPropagation();
                                    navigate('/leases?tab=moveouts');
                                }}
                                className="text-[10px] font-bold text-amber-500 dark:text-amber-400 flex items-center gap-0.5 hover:underline cursor-pointer"
                            >
                                {t('dashboard.inspectAction', 'Inspect')} <ArrowUpRight className="w-3 h-3" />
                            </button>
                        </div>
                        <p className="text-[11px] text-muted-foreground mt-1">
                            {activeActionCenterTab === 'moveouts' ? '▲ ' + t('dashboard.hidePreview', 'Hide preview') : '▼ ' + t('dashboard.activeInspections', 'Active inspections')}
                        </p>
                    </div>

                    {/* 3. Leases Expiring Within 7 Days */}
                    <div
                        onClick={() => setActiveActionCenterTab(prev => prev === 'expiring' ? null : 'expiring')}
                        className={cn(
                            "p-4 rounded-xl border transition-all cursor-pointer group flex flex-col justify-between shadow-xs",
                            activeActionCenterTab === 'expiring'
                                ? "border-orange-500 ring-2 ring-orange-500/50 bg-orange-500/15"
                                : "border-orange-500/20 bg-orange-500/5 hover:bg-orange-500/10 hover:border-orange-500/40"
                        )}
                    >
                        <div className="flex items-center justify-between mb-2">
                            <span className="text-[10px] font-black uppercase tracking-wider text-orange-500 dark:text-orange-400">{t('dashboard.expiringIn7Days', 'Expiring in 7 Days')}</span>
                            <div className="p-1.5 rounded-lg bg-orange-500/10 text-orange-500 dark:text-orange-400 group-hover:scale-110 transition-transform">
                                <AlertTriangle className="w-3.5 h-3.5" />
                            </div>
                        </div>
                        <div className="flex items-baseline justify-between mt-1">
                            <span className="text-2xl font-black text-foreground tabular-nums">
                                {stats?.leasesExpiringWithin7Days != null ? stats.leasesExpiringWithin7Days : '—'}
                            </span>
                            <button
                                onClick={(e) => {
                                    e.stopPropagation();
                                    navigate('/leases?filter=expiring_soon');
                                }}
                                className="text-[10px] font-bold text-orange-500 dark:text-orange-400 flex items-center gap-0.5 hover:underline cursor-pointer"
                            >
                                {t('dashboard.filterAction', 'Filter')} <ArrowUpRight className="w-3 h-3" />
                            </button>
                        </div>
                        <p className="text-[11px] text-muted-foreground mt-1">
                            {activeActionCenterTab === 'expiring' ? '▲ ' + t('dashboard.hidePreview', 'Hide preview') : '▼ ' + t('dashboard.windowClosing', 'Window closing')}
                        </p>
                    </div>

                    {/* 4. Expired Leases */}
                    <div
                        onClick={() => setActiveActionCenterTab(prev => prev === 'expired' ? null : 'expired')}
                        className={cn(
                            "p-4 rounded-xl border transition-all cursor-pointer group flex flex-col justify-between shadow-xs",
                            activeActionCenterTab === 'expired'
                                ? "border-slate-400 ring-2 ring-slate-400/50 bg-slate-500/15"
                                : "border-slate-500/20 bg-slate-500/5 hover:bg-slate-500/10 hover:border-slate-500/40"
                        )}
                    >
                        <div className="flex items-center justify-between mb-2">
                            <span className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">{t('dashboard.expiredLeases', 'Expired Leases')}</span>
                            <div className="p-1.5 rounded-lg bg-slate-500/10 text-slate-500 dark:text-slate-400 group-hover:scale-110 transition-transform">
                                <XCircle className="w-3.5 h-3.5" />
                            </div>
                        </div>
                        <div className="flex items-baseline justify-between mt-1">
                            <span className="text-2xl font-black text-foreground tabular-nums">
                                {stats?.expiredLeases != null ? stats.expiredLeases : '—'}
                            </span>
                            <button
                                onClick={(e) => {
                                    e.stopPropagation();
                                    navigate('/leases?status=expired');
                                }}
                                className="text-[10px] font-bold text-slate-500 dark:text-slate-400 flex items-center gap-0.5 hover:underline cursor-pointer"
                            >
                                {t('dashboard.viewAction', 'View')} <ArrowUpRight className="w-3 h-3" />
                            </button>
                        </div>
                        <p className="text-[11px] text-muted-foreground mt-1">
                            {activeActionCenterTab === 'expired' ? '▲ ' + t('dashboard.hidePreview', 'Hide preview') : '▼ ' + t('dashboard.pastContracts', 'Past contracts')}
                        </p>
                    </div>

                    {/* 5. Outstanding Dues on Expired Leases */}
                    <div
                        onClick={() => setActiveActionCenterTab(prev => prev === 'dues' ? null : 'dues')}
                        className={cn(
                            "p-4 rounded-xl border transition-all cursor-pointer group flex flex-col justify-between shadow-xs",
                            activeActionCenterTab === 'dues'
                                ? "border-rose-500 ring-2 ring-rose-500/50 bg-rose-500/15"
                                : "border-rose-500/20 bg-rose-500/5 hover:bg-rose-500/10 hover:border-rose-500/40"
                        )}
                    >
                        <div className="flex items-center justify-between mb-2">
                            <span className="text-[10px] font-black uppercase tracking-wider text-rose-500 dark:text-rose-400">{t('dashboard.expiredLeaseDues', 'Expired Lease Dues')}</span>
                            <div className="p-1.5 rounded-lg bg-rose-500/10 text-rose-500 dark:text-rose-400 group-hover:scale-110 transition-transform">
                                <CreditCard className="w-3.5 h-3.5" />
                            </div>
                        </div>
                        <div className="flex items-baseline justify-between mt-1">
                            <span className="text-xl font-black text-rose-500 dark:text-rose-400 tabular-nums">
                                {stats?.outstandingPaymentsOnExpiredLeasesAmount != null
                                    ? `₹${stats.outstandingPaymentsOnExpiredLeasesAmount.toLocaleString('en-IN')}`
                                    : '—'}
                            </span>
                            <button
                                onClick={(e) => {
                                    e.stopPropagation();
                                    navigate('/leases?filter=unpaid_expired');
                                }}
                                className="text-[10px] font-bold text-rose-500 dark:text-rose-400 flex items-center gap-0.5 hover:underline cursor-pointer"
                            >
                                {stats?.outstandingPaymentsOnExpiredLeasesCount != null
                                    ? `${stats.outstandingPaymentsOnExpiredLeasesCount} ${stats.outstandingPaymentsOnExpiredLeasesCount === 1 ? 'lease' : 'leases'}`
                                    : '—'} <ArrowUpRight className="w-3 h-3" />
                            </button>
                        </div>
                        <p className="text-[11px] text-muted-foreground mt-1">
                            {activeActionCenterTab === 'dues' ? '▲ ' + t('dashboard.hidePreview', 'Hide preview') : '▼ ' + t('dashboard.unsettled', 'Unpaid rent balances')}
                        </p>
                    </div>
                </div>

                {/* Interactive Action Center Preview Drawer */}
                <AnimatePresence>
                    {activeActionCenterTab && (
                        <ActionCenterPreviewDrawer
                            tab={activeActionCenterTab}
                            previews={stats?.previews}
                            stats={stats}
                            onClose={() => setActiveActionCenterTab(null)}
                            navigate={navigate}
                            onRefresh={onRefresh}
                            fetchRenewals={fetchRenewals}
                        />
                    )}
                </AnimatePresence>
            </motion.div>

            {/* Charts + Occupancy */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                {/* Revenue Chart */}
                <motion.div
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: 0.4, duration: 0.5 }}
                    className="lg:col-span-2 rounded-2xl border border-border bg-card/40 backdrop-blur-sm p-5"
                >
                    <div className="flex items-center justify-between mb-4">
                        <div>
                            <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/60">{t('dashboard.monthlyCollections', 'Monthly Collections')}</p>
                            <p className="text-2xl font-black text-foreground">
                                ₹{Number(stats?.totalRevenue || revenueMonths.reduce((a, b) => a + b, 0) || 0).toLocaleString('en-IN')}
                            </p>
                        </div>
                        <div className="p-2 rounded-xl bg-blue-500/20">
                            <BarChart3 className="w-5 h-5 text-blue-400" />
                        </div>
                    </div>
                    <BarChartComp data={revenueMonths} />
                    <div className="flex gap-0.5 mt-2">
                        {['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'].map((m, i) => (
                            <span
                                key={i}
                                className={cn(
                                    "flex-1 text-center text-[9px] transition-colors",
                                    revenueMonths[i] > 0
                                        ? "text-blue-500 dark:text-blue-400 font-black"
                                        : "text-muted-foreground/40 font-bold"
                                )}
                            >
                                {m}
                            </span>
                        ))}
                    </div>
                </motion.div>

                {/* Occupancy Ring */}
                <motion.div
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: 0.5, duration: 0.5 }}
                    className="rounded-2xl border border-border bg-card/40 backdrop-blur-sm p-5 flex flex-col"
                >
                    <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/60 mb-4">{t('dashboard.unitOccupancy', 'Unit Occupancy')}</p>
                    <div className="flex flex-col items-center gap-4 flex-1 justify-center">
                        <RingChart percentage={pct} color="#3b82f6" size={120} />
                        <div className="grid grid-cols-2 gap-3 w-full">
                            <div className="text-center p-3 rounded-xl bg-blue-500/5 border border-blue-500/10 dark:bg-blue-500/10">
                                <p className="text-lg font-black text-foreground">{occupied}</p>
                                <p className="text-[9px] text-blue-500/80 dark:text-blue-300/60 font-black uppercase">{t('dashboard.occupied', 'Occupied')}</p>
                            </div>
                            <div className="text-center p-3 rounded-xl bg-muted border border-border">
                                <p className="text-lg font-black text-foreground">{vacant}</p>
                                <p className="text-[9px] text-muted-foreground font-black uppercase">{t('dashboard.vacant', 'Vacant')}</p>
                            </div>
                        </div>
                    </div>
                </motion.div>
            </div>

            {/* Widgets Row */}
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.55 }} className="h-64 lg:col-span-1">
                    <CalendarWidget />
                </motion.div>
                <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.6 }} className="h-64 lg:col-span-1">
                    <WorldClockWidget />
                </motion.div>
            </div>

            {/* Booking Requests */}
            {/* Booking Requests & Deposits */}
            {bookings.length > 0 && (
                <motion.div
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: 0.55, duration: 0.5 }}
                    className="rounded-2xl border border-border bg-card/40 backdrop-blur-sm p-5"
                >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-5 border-b border-border pb-4">
                        <div className="flex items-center gap-2">
                            <div className="p-2 rounded-xl bg-indigo-500/10 dark:bg-indigo-500/20">
                                <CalendarDays className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
                            </div>
                            <p className="text-sm font-black text-foreground">{t('manager.bookingRequestsDeposits', 'Booking Requests & Deposits')}</p>
                        </div>
                        <div className="flex gap-1.5 p-1 rounded-xl bg-muted/65 w-fit self-start sm:self-auto overflow-x-auto scrollbar-none">
                            {[
                                { id: 'pending', label: t('common.pending', 'Pending'), count: pendingCount },
                                { id: 'approved', label: t('manager.awaitingDeposit', 'Awaiting Deposit'), count: approvedCount },
                                { id: 'paid', label: t('manager.depositPaid', 'Deposit Paid'), count: paidCount },
                                { id: 'completed', label: t('common.completed', 'Completed'), count: completedCount },
                                { id: 'rejected', label: t('common.rejected', 'Rejected'), count: rejectedCount },
                                { id: 'cancelled', label: t('common.cancelled', 'Cancelled'), count: cancelledCount }
                            ].map(tab => (
                                <button
                                    key={tab.id}
                                    onClick={() => setBookingTab(tab.id)}
                                    className={cn(
                                        "px-3 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all flex items-center gap-1.5 whitespace-nowrap",
                                        bookingTab === tab.id
                                            ? "bg-card text-foreground shadow-sm"
                                            : "text-muted-foreground/60 hover:text-foreground"
                                    )}
                                >
                                    {tab.label}
                                    {tab.count > 0 && (
                                        <span className={cn(
                                            "px-1.5 py-0.5 rounded-full text-[8px] font-black",
                                            bookingTab === tab.id ? "bg-indigo-600 text-white" : "bg-muted-foreground/20 text-muted-foreground"
                                        )}>
                                            {tab.count}
                                        </span>
                                    )}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        {bookingTab === 'pending' && (
                            pendingBookings.length === 0 ? (
                                <div className="col-span-full text-center py-8 text-muted-foreground/30 text-sm">
                                    {t('manager.noPendingBookingRequests', 'No pending booking requests.')}
                                </div>
                            ) : (
                                pendingBookings.map((b, i) => (
                                    <motion.div
                                        key={b._id}
                                        initial={{ opacity: 0, x: -20 }}
                                        animate={{ opacity: 1, x: 0 }}
                                        transition={{ delay: i * 0.05 }}
                                        className="p-4 rounded-xl bg-white/3 border border-white/5 hover:bg-white/5 transition-all"
                                    >
                                        <div className="flex items-start justify-between mb-3">
                                            <div className="flex items-center gap-3">
                                                <div className="w-10 h-10 rounded-full bg-indigo-500/10 dark:bg-indigo-500/20 flex items-center justify-center text-indigo-500 dark:text-indigo-400 font-black text-xs">
                                                    {b.user?.firstName?.[0]}{b.user?.lastName?.[0]}
                                                </div>
                                                <div>
                                                    <p className="text-sm font-bold text-foreground">{b.user?.firstName} {b.user?.lastName}</p>
                                                    <p className="text-[10px] text-muted-foreground truncate max-w-[150px]">{b.property?.name}</p>
                                                </div>
                                            </div>
                                            <div className="text-right">
                                                <p className="text-xs font-black text-indigo-500 dark:text-indigo-400">
                                                    {b.totalAmount === 0 ? t('common.freeUpper', 'FREE') : `₹${b.totalAmount?.toLocaleString('en-IN')}`}
                                                </p>
                                                <p className="text-[9px] text-muted-foreground uppercase font-bold">
                                                    {getLocalizedStatus('booking', b.paymentStatus || 'pending', t, b.paymentStatus || 'Pending')}
                                                </p>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <button
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    handleUpdateBooking(b._id, 'approved');
                                                }}
                                                className="flex-1 py-2 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-[10px] font-black hover:bg-emerald-500 hover:text-white transition-all cursor-pointer"
                                            >
                                                {t('common.approveUpper', 'APPROVE')}
                                            </button>
                                            <button
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    handleUpdateBooking(b._id, 'rejected', 'Property already booked');
                                                }}
                                                className="flex-1 py-2 rounded-lg bg-rose-500/10 border border-rose-500/20 text-rose-400 text-[10px] font-black hover:bg-rose-500 hover:text-white transition-all cursor-pointer"
                                            >
                                                {t('common.declineUpper', 'DECLINE')}
                                            </button>
                                            <button
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    navigate(`/bookings/${b._id}`);
                                                }}
                                                title={t('common.viewDetails', 'View Details')}
                                                className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-muted-foreground hover:text-foreground flex items-center justify-center transition-all cursor-pointer shrink-0"
                                            >
                                                <ArrowUpRight className="w-3.5 h-3.5" />
                                            </button>
                                        </div>
                                    </motion.div>
                                ))
                            )
                        )}

                        {bookingTab === 'approved' && (
                            approvedBookings.length === 0 ? (
                                <div className="col-span-full text-center py-8 text-muted-foreground/30 text-sm">
                                    {t('manager.noBookingsAwaitingDeposit', 'No bookings awaiting deposit payment.')}
                                </div>
                            ) : (
                                approvedBookings.map((b, i) => (
                                    <motion.div
                                        key={b._id}
                                        initial={{ opacity: 0, x: -20 }}
                                        animate={{ opacity: 1, x: 0 }}
                                        transition={{ delay: i * 0.05 }}
                                        className="p-4 rounded-xl bg-white/3 border border-white/5 hover:bg-white/5 transition-all"
                                    >
                                        <div className="flex items-start justify-between">
                                            <div className="flex items-center gap-3">
                                                <div className="w-10 h-10 rounded-full bg-amber-500/10 dark:bg-amber-500/20 flex items-center justify-center text-amber-500 dark:text-amber-400 font-black text-xs">
                                                    {b.user?.firstName?.[0]}{b.user?.lastName?.[0]}
                                                </div>
                                                <div>
                                                    <p className="text-sm font-bold text-foreground">{b.user?.firstName} {b.user?.lastName}</p>
                                                    <p className="text-[10px] text-muted-foreground truncate max-w-[150px]">{b.property?.name}</p>
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-2.5">
                                                <div className="text-right">
                                                    <span className="px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/20 text-amber-500 text-[8px] font-black uppercase tracking-wider block mb-1">
                                                        {t('manager.awaitingDeposit', 'Awaiting Deposit')}
                                                    </span>
                                                    <p className="text-xs font-black text-indigo-500 dark:text-indigo-400">
                                                        ₹{b.totalAmount?.toLocaleString('en-IN')}
                                                    </p>
                                                </div>
                                                <button
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        navigate(`/bookings/${b._id}`);
                                                    }}
                                                    title={t('common.viewDetails', 'View Details')}
                                                    className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-muted-foreground hover:text-foreground flex items-center justify-center transition-all cursor-pointer shrink-0"
                                                >
                                                    <ArrowUpRight className="w-3.5 h-3.5" />
                                                </button>
                                            </div>
                                        </div>
                                    </motion.div>
                                ))
                            )
                        )}

                        {bookingTab === 'paid' && (
                            paidBookings.length === 0 ? (
                                <div className="col-span-full text-center py-8 text-muted-foreground/30 text-sm">
                                    {t('manager.noBookingsWithPaidDeposit', 'No bookings with paid deposit.')}
                                </div>
                            ) : (
                                paidBookings.map((b, i) => (
                                    <motion.div
                                        key={b._id}
                                        initial={{ opacity: 0, x: -20 }}
                                        animate={{ opacity: 1, x: 0 }}
                                        transition={{ delay: i * 0.05 }}
                                        className="p-4 rounded-xl bg-white/3 border border-white/5 hover:bg-white/5 transition-all"
                                    >
                                        <div className="flex items-start justify-between">
                                            <div className="flex items-center gap-3">
                                                <div className="w-10 h-10 rounded-full bg-emerald-500/10 dark:bg-emerald-500/20 flex items-center justify-center text-emerald-500 dark:text-emerald-400 font-black text-xs">
                                                    {b.user?.firstName?.[0]}{b.user?.lastName?.[0]}
                                                </div>
                                                <div>
                                                    <p className="text-sm font-bold text-foreground">{b.user?.firstName} {b.user?.lastName}</p>
                                                    <p className="text-[10px] text-muted-foreground truncate max-w-[150px]">{b.property?.name}</p>
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-2.5">
                                                <div className="text-right">
                                                    <span className="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/20 text-emerald-500 text-[8px] font-black uppercase tracking-wider block mb-1">
                                                        {t('manager.depositPaid', 'Deposit Paid')}
                                                    </span>
                                                    <p className="text-xs font-black text-indigo-500 dark:text-indigo-400">
                                                        ₹{b.totalAmount?.toLocaleString('en-IN')}
                                                    </p>
                                                </div>
                                                <button
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        navigate(`/bookings/${b._id}`);
                                                    }}
                                                    title={t('common.viewDetails', 'View Details')}
                                                    className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-muted-foreground hover:text-foreground flex items-center justify-center transition-all cursor-pointer shrink-0"
                                                >
                                                    <ArrowUpRight className="w-3.5 h-3.5" />
                                                </button>
                                            </div>
                                        </div>
                                    </motion.div>
                                ))
                            )
                        )}

                        {bookingTab === 'completed' && (
                            completedBookings.length === 0 ? (
                                <div className="col-span-full text-center py-8 text-muted-foreground/30 text-sm">
                                    {t('manager.noCompletedBookings', 'No completed/active bookings.')}
                                </div>
                            ) : (
                                completedBookings.map((b, i) => (
                                    <motion.div
                                        key={b._id}
                                        initial={{ opacity: 0, x: -20 }}
                                        animate={{ opacity: 1, x: 0 }}
                                        transition={{ delay: i * 0.05 }}
                                        className="p-4 rounded-xl bg-white/3 border border-white/5 hover:bg-white/5 transition-all"
                                    >
                                        <div className="flex items-start justify-between">
                                            <div className="flex items-center gap-3">
                                                <div className="w-10 h-10 rounded-full bg-blue-500/10 dark:bg-blue-500/20 flex items-center justify-center text-blue-500 dark:text-blue-400 font-black text-xs">
                                                    {b.user?.firstName?.[0]}{b.user?.lastName?.[0]}
                                                </div>
                                                <div>
                                                    <p className="text-sm font-bold text-foreground">{b.user?.firstName} {b.user?.lastName}</p>
                                                    <p className="text-[10px] text-muted-foreground truncate max-w-[150px]">{b.property?.name}</p>
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-2.5">
                                                <div className="text-right">
                                                    <span className="px-2 py-0.5 rounded bg-blue-500/10 border border-blue-500/20 text-blue-500 text-[8px] font-black uppercase tracking-wider block mb-1">
                                                        {t('common.completed', 'Completed')}
                                                    </span>
                                                    <p className="text-xs font-black text-indigo-500 dark:text-indigo-400">
                                                        ₹{b.totalAmount?.toLocaleString('en-IN')}
                                                    </p>
                                                </div>
                                                <button
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        navigate(`/bookings/${b._id}`);
                                                    }}
                                                    title={t('common.viewDetails', 'View Details')}
                                                    className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-muted-foreground hover:text-foreground flex items-center justify-center transition-all cursor-pointer shrink-0"
                                                >
                                                    <ArrowUpRight className="w-3.5 h-3.5" />
                                                </button>
                                            </div>
                                        </div>
                                    </motion.div>
                                ))
                            )
                        )}

                        {bookingTab === 'rejected' && (
                            rejectedBookings.length === 0 ? (
                                <div className="col-span-full text-center py-8 text-muted-foreground/30 text-sm">
                                    {t('manager.noRejectedBookings', 'No rejected bookings.')}
                                </div>
                            ) : (
                                rejectedBookings.map((b, i) => (
                                    <motion.div
                                        key={b._id}
                                        initial={{ opacity: 0, x: -20 }}
                                        animate={{ opacity: 1, x: 0 }}
                                        transition={{ delay: i * 0.05 }}
                                        className="p-4 rounded-xl bg-white/3 border border-white/5 hover:bg-white/5 transition-all"
                                    >
                                        <div className="flex items-start justify-between">
                                            <div className="flex items-center gap-3">
                                                <div className="w-10 h-10 rounded-full bg-rose-500/10 dark:bg-rose-500/20 flex items-center justify-center text-rose-500 dark:text-rose-400 font-black text-xs">
                                                    {b.user?.firstName?.[0]}{b.user?.lastName?.[0]}
                                                </div>
                                                <div>
                                                    <p className="text-sm font-bold text-foreground">{b.user?.firstName} {b.user?.lastName}</p>
                                                    <p className="text-[10px] text-muted-foreground truncate max-w-[150px]">{b.property?.name}</p>
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-2.5">
                                                <div className="text-right">
                                                    <span className="px-2 py-0.5 rounded bg-rose-500/10 border border-rose-500/20 text-rose-500 text-[8px] font-black uppercase tracking-wider block mb-1">
                                                        {t('common.rejected', 'Rejected')}
                                                    </span>
                                                    <p className="text-[9px] text-muted-foreground truncate max-w-[150px] font-bold text-right text-rose-400">
                                                        {b.rejectionReason || t('common.noReason', 'No reason')}
                                                    </p>
                                                </div>
                                                <button
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        navigate(`/bookings/${b._id}`);
                                                    }}
                                                    title={t('common.viewDetails', 'View Details')}
                                                    className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-muted-foreground hover:text-foreground flex items-center justify-center transition-all cursor-pointer shrink-0"
                                                >
                                                    <ArrowUpRight className="w-3.5 h-3.5" />
                                                </button>
                                            </div>
                                        </div>
                                    </motion.div>
                                ))
                            )
                        )}

                        {bookingTab === 'cancelled' && (
                            cancelledBookings.length === 0 ? (
                                <div className="col-span-full text-center py-8 text-muted-foreground/30 text-sm">
                                    {t('manager.noCancelledBookings', 'No cancelled bookings.')}
                                </div>
                            ) : (
                                cancelledBookings.map((b, i) => (
                                    <motion.div
                                        key={b._id}
                                        initial={{ opacity: 0, x: -20 }}
                                        animate={{ opacity: 1, x: 0 }}
                                        transition={{ delay: i * 0.05 }}
                                        className="p-4 rounded-xl bg-white/3 border border-white/5 hover:bg-white/5 transition-all"
                                    >
                                        <div className="flex items-start justify-between">
                                            <div className="flex items-center gap-3">
                                                <div className="w-10 h-10 rounded-full bg-gray-500/10 dark:bg-gray-500/20 flex items-center justify-center text-gray-500 dark:text-gray-400 font-black text-xs">
                                                    {b.user?.firstName?.[0]}{b.user?.lastName?.[0]}
                                                </div>
                                                <div>
                                                    <p className="text-sm font-bold text-foreground">{b.user?.firstName} {b.user?.lastName}</p>
                                                    <p className="text-[10px] text-muted-foreground truncate max-w-[150px]">{b.property?.name}</p>
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-2.5">
                                                <div className="text-right">
                                                    <span className="px-2 py-0.5 rounded bg-gray-500/10 border border-gray-500/20 text-gray-500 text-[8px] font-black uppercase tracking-wider block mb-1">
                                                        {t('common.cancelled', 'Cancelled')}
                                                    </span>
                                                    <p className="text-[9px] text-muted-foreground truncate max-w-[150px] font-bold text-right text-muted-foreground/60">
                                                        {b.cancellationReason || t('common.noReason', 'No reason')}
                                                    </p>
                                                </div>
                                                <button
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        navigate(`/bookings/${b._id}`);
                                                    }}
                                                    title={t('common.viewDetails', 'View Details')}
                                                    className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-muted-foreground hover:text-foreground flex items-center justify-center transition-all cursor-pointer shrink-0"
                                                >
                                                    <ArrowUpRight className="w-3.5 h-3.5" />
                                                </button>
                                            </div>
                                        </div>
                                    </motion.div>
                                ))
                            )
                        )}
                    </div>
                </motion.div>
            )}
            {/* Lease Renewals Section */}
            {renewals.length > 0 && (
                <motion.div
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: 0.56, duration: 0.5 }}
                    className="rounded-2xl border border-border bg-card/40 backdrop-blur-sm p-5 space-y-4 mb-6"
                >
                    <div className="flex items-center gap-2 border-b border-border pb-4">
                        <div className="p-2 rounded-xl bg-indigo-500/10 dark:bg-indigo-500/20">
                            <CalendarDays className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />
                        </div>
                        <p className="text-sm font-black text-foreground">{t('manager.leaseRenewalsOffers', 'Lease Renewals & Offers')}</p>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        {renewals.map((r) => (
                            <div key={r._id} className="p-4 rounded-xl border border-border bg-muted/20 flex flex-col justify-between gap-3">
                                <div className="flex justify-between items-start">
                                    <div>
                                        <p className="text-sm font-bold text-foreground">{r.tenant?.firstName} {r.tenant?.lastName}</p>
                                        <p className="text-xs text-muted-foreground">{r.property?.name}</p>
                                        <p className="text-[10px] text-muted-foreground mt-1">
                                            {t('manager.proposedPeriod', 'Proposed Period:')} {new Date(r.requestedStartDate).toLocaleDateString()} - {new Date(r.requestedEndDate).toLocaleDateString()}
                                        </p>
                                    </div>
                                    <span className={cn(
                                        "px-2 py-0.5 rounded text-[8px] font-black uppercase tracking-wider",
                                        r.status === 'pending' ? 'bg-amber-500/10 text-amber-500' :
                                        r.status === 'approved' ? 'bg-emerald-500/10 text-emerald-500' :
                                        'bg-rose-500/10 text-rose-500'
                                    )}>
                                        {getLocalizedStatus('lease', r.status, t, r.status)}
                                    </span>
                                </div>

                                <div className="flex gap-2">
                                    {r.status === 'pending' && (
                                        <>
                                            <button
                                                disabled={actionLoadingId === r._id}
                                                onClick={async () => {
                                                    try {
                                                        setActionLoadingId(r._id);
                                                        await leaseService.approveRenewal(r._id);
                                                        alert('Renewal approved successfully!');
                                                        if (typeof onRefresh === 'function') onRefresh();
                                                        fetchRenewals();
                                                    } catch (e) {
                                                        alert(e.response?.data?.message || 'Failed to approve renewal');
                                                    } finally {
                                                        setActionLoadingId(null);
                                                    }
                                                }}
                                                className="flex-1 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-lg transition-all disabled:opacity-50 cursor-pointer"
                                            >
                                                {actionLoadingId === r._id ? 'Approving...' : 'Approve'}
                                            </button>
                                            <button
                                                disabled={actionLoadingId === r._id}
                                                onClick={async () => {
                                                    const reason = prompt('Reason for rejection:');
                                                    if (!reason || !reason.trim()) return;
                                                    try {
                                                        setActionLoadingId(r._id);
                                                        await leaseService.rejectRenewal(r._id, reason.trim());
                                                        alert('Renewal rejected.');
                                                        if (typeof onRefresh === 'function') onRefresh();
                                                        fetchRenewals();
                                                    } catch (e) {
                                                        alert(e.response?.data?.message || 'Failed to reject renewal');
                                                    } finally {
                                                        setActionLoadingId(null);
                                                    }
                                                }}
                                                className="flex-1 py-1.5 bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs rounded-lg transition-all disabled:opacity-50 cursor-pointer"
                                            >
                                                {actionLoadingId === r._id ? 'Rejecting...' : 'Reject'}
                                            </button>
                                        </>
                                    )}
                                </div>
                            </div>
                        ))}
                    </div>
                </motion.div>
            )}

            {/* Property Visit Requests */}
            {(visitsLoading || visits.length > 0 || searchParams.get('tab') === 'visits') && (
                <motion.div
                    id="property-visits"
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: 0.58, duration: 0.5 }}
                    className="rounded-2xl border border-border bg-card/40 backdrop-blur-sm p-5 space-y-4"
                >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-border pb-4">
                        <div className="flex items-center gap-2">
                            <div className="p-2 rounded-xl bg-blue-500/10 dark:bg-blue-500/20">
                                <CalendarDays className="w-4 h-4 text-blue-500 dark:text-blue-400" />
                            </div>
                            <p className="text-sm font-black text-foreground">{t('dashboard.inspectionVisits', 'Property Inspection Visits')}</p>
                        </div>
                        <div className="flex gap-1.5 p-1 rounded-xl bg-muted/65 w-fit self-start sm:self-auto">
                            {[
                                { id: 'pending', label: t('dashboard.pendingRequests', 'Pending Requests'), count: pendingVisits.length },
                                { id: 'approved', label: t('dashboard.scheduledVisits', 'Scheduled Visits'), count: approvedVisits.length },
                                { id: 'completed', label: t('dashboard.pastAndFeedback', 'Past & Feedback'), count: completedVisits.length }
                            ].map(tab => (
                                <button
                                    key={tab.id}
                                    onClick={() => setVisitTab(tab.id)}
                                    className={cn(
                                        "px-3 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all flex items-center gap-1.5",
                                        visitTab === tab.id
                                            ? "bg-card text-foreground shadow-sm"
                                            : "text-muted-foreground/60 hover:text-foreground"
                                    )}
                                >
                                    {tab.label}
                                    {tab.count > 0 && (
                                        <span className="px-1.5 py-0.5 rounded-full bg-indigo-500/10 text-indigo-400 text-[8px] font-bold">
                                            {tab.count}
                                        </span>
                                    )}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div className="space-y-3">
                        {visitTab === 'pending' && (
                            pendingVisits.length === 0 ? (
                                <p className="text-xs text-muted-foreground text-center py-8">{t('dashboard.noPendingVisits', 'No pending property visit requests.')}</p>
                            ) : (
                                pendingVisits.map(v => (
                                    <div key={v._id} id={`visit-${v._id}`} className={cn("p-4 rounded-xl bg-white/3 border border-white/5 space-y-3", searchParams.get('visitId') === v._id && "ring-2 ring-indigo-500 border-indigo-500/80 bg-indigo-500/10")}>
                                        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                                            <div>
                                                <div className="flex items-center gap-2">
                                                    <h4 className="text-sm font-bold text-foreground">{v.property?.name}</h4>
                                                    {v.status === 'reschedule_pending' && (
                                                        <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-400 text-[8px] font-black uppercase tracking-wider">
                                                            {t('manager.awaitingTenantConfirmation', 'Awaiting Tenant Confirmation')}
                                                        </span>
                                                    )}
                                                    {v.status === 'pending' && v.isExpired && (
                                                        <span className="px-2 py-0.5 rounded bg-rose-500/15 border border-rose-500/30 text-rose-400 text-[8px] font-black uppercase tracking-wider">
                                                            {t('manager.slotExpired', 'Slot Expired')}
                                                        </span>
                                                    )}
                                                </div>
                                                <p className="text-xs text-muted-foreground">{v.property?.address}</p>
                                                <p className="text-xs text-indigo-400 mt-1 font-semibold">
                                                    {t('manager.requestedDate', 'Requested Date:')} {new Date(v.visitDate).toLocaleDateString()} {t('common.at', 'at')} {v.timeSlot}
                                                </p>
                                                {v.status === 'reschedule_pending' && v.rescheduledSlot && (
                                                    <p className="text-xs text-amber-300/90 font-medium mt-0.5">
                                                        {t('manager.proposedNewSlot', 'Proposed New Slot:')} {new Date(v.rescheduledSlot.visitDate).toLocaleDateString()} {t('common.at', 'at')} {v.rescheduledSlot.timeSlot}
                                                    </p>
                                                )}
                                                <p className="text-[10px] text-muted-foreground mt-0.5">
                                                    {t('common.tenant', 'Tenant:')} {v.tenant?.firstName} {v.tenant?.lastName} ({v.tenant?.email})
                                                </p>
                                            </div>
                                            <div className="flex flex-wrap gap-2">
                                                {v.status === 'reschedule_pending' ? (
                                                    <>
                                                        <button
                                                            onClick={() => {
                                                                setReschedulingId(v._id);
                                                                setReschedDate(v.rescheduledSlot?.visitDate ? new Date(v.rescheduledSlot.visitDate).toISOString().split('T')[0] : '');
                                                                setReschedSlot(v.rescheduledSlot?.timeSlot || '10:00 AM - 11:00 AM');
                                                                setReschedNote(v.rescheduledSlot?.note || '');
                                                            }}
                                                            className="px-2.5 py-1 rounded bg-blue-500 text-white text-[10px] font-black uppercase hover:bg-blue-600 transition-all"
                                                        >
                                                            {t('manager.proposeDifferentTime', 'Propose Different Time')}
                                                        </button>
                                                        <button
                                                            onClick={() => handleUpdateVisit(v._id, 'rejected')}
                                                            className="px-2.5 py-1 rounded bg-rose-500 text-white text-[10px] font-black uppercase hover:bg-rose-600 transition-all"
                                                        >
                                                            {t('common.reject', 'Reject')}
                                                        </button>
                                                    </>
                                                ) : v.isExpired ? (
                                                    <>
                                                        <button
                                                            disabled
                                                            title={t('manager.cannotApproveExpiredSlot', 'Cannot approve an expired visit slot. Please propose a new time.')}
                                                            className="px-2.5 py-1 rounded bg-muted text-muted-foreground/50 text-[10px] font-black uppercase cursor-not-allowed border border-white/5"
                                                        >
                                                            {t('manager.approveExpired', 'Approve (Expired)')}
                                                        </button>
                                                        <button
                                                            onClick={() => {
                                                                setReschedulingId(v._id);
                                                                setReschedDate('');
                                                                setReschedSlot('10:00 AM - 11:00 AM');
                                                                setReschedNote('Requested slot has expired; proposing new time.');
                                                            }}
                                                            className="px-2.5 py-1 rounded bg-indigo-600 text-white text-[10px] font-black uppercase hover:bg-indigo-500 transition-all shadow-md"
                                                        >
                                                            {t('manager.proposeNewTime', 'Propose New Time')}
                                                        </button>
                                                        <button
                                                            onClick={() => handleUpdateVisit(v._id, 'rejected')}
                                                            className="px-2.5 py-1 rounded bg-rose-500 text-white text-[10px] font-black uppercase hover:bg-rose-600 transition-all"
                                                        >
                                                            {t('common.reject', 'Reject')}
                                                        </button>
                                                    </>
                                                ) : (
                                                    <>
                                                        <button
                                                            onClick={() => handleUpdateVisit(v._id, 'approved')}
                                                            className="px-2.5 py-1 rounded bg-emerald-500 text-white text-[10px] font-black uppercase hover:bg-emerald-600 transition-all"
                                                        >
                                                            {t('common.approve', 'Approve')}
                                                        </button>
                                                        <button
                                                            onClick={() => handleUpdateVisit(v._id, 'rejected')}
                                                            className="px-2.5 py-1 rounded bg-rose-500 text-white text-[10px] font-black uppercase hover:bg-rose-600 transition-all"
                                                        >
                                                            {t('common.reject', 'Reject')}
                                                        </button>
                                                        <button
                                                            onClick={() => {
                                                                setReschedulingId(v._id);
                                                                setReschedDate(v.visitDate ? new Date(v.visitDate).toISOString().split('T')[0] : '');
                                                                setReschedSlot(v.timeSlot || '10:00 AM - 11:00 AM');
                                                                setReschedNote('');
                                                            }}
                                                            className="px-2.5 py-1 rounded bg-blue-500 text-white text-[10px] font-black uppercase hover:bg-blue-600 transition-all"
                                                        >
                                                            {t('manager.reschedule', 'Reschedule')}
                                                        </button>
                                                    </>
                                                )}
                                            </div>
                                        </div>

                                        {reschedulingId === v._id && (
                                            <div className="p-3 rounded-lg bg-white/5 border border-white/10 space-y-3 mt-2">
                                                <p className="text-[10px] font-black uppercase tracking-wider text-white/80">{t('manager.proposeNewVisitTimeTitle', 'Propose New Visit Time to Tenant')}</p>
                                                <div className="flex flex-wrap gap-3">
                                                    <div className="flex-1 min-w-[120px]">
                                                        <label className="text-[9px] text-white/50 block mb-1">{t('manager.proposedDate', 'Proposed Date')}</label>
                                                        <input
                                                            type="date"
                                                            value={reschedDate}
                                                            min={new Date().toISOString().split('T')[0]}
                                                            onChange={(e) => setReschedDate(e.target.value)}
                                                            className="w-full bg-black/40 border border-white/10 rounded p-1.5 text-xs text-white"
                                                        />
                                                    </div>
                                                    <div className="flex-1 min-w-[150px]">
                                                        <label className="text-[9px] text-white/50 block mb-1">{t('manager.timeSlot', 'Time Slot')}</label>
                                                        <select
                                                            value={reschedSlot}
                                                            onChange={(e) => setReschedSlot(e.target.value)}
                                                            className="w-full bg-black border border-white/10 rounded p-1.5 text-xs text-white"
                                                        >
                                                            {['09:00 AM - 10:00 AM', '10:00 AM - 11:00 AM', '11:00 AM - 12:00 PM', '02:00 PM - 03:00 PM', '04:00 PM - 05:00 PM', '05:00 PM - 06:00 PM'].map(slot => (
                                                                <option key={slot} value={slot}>{slot}</option>
                                                            ))}
                                                        </select>
                                                    </div>
                                                    <div className="w-full">
                                                        <label className="text-[9px] text-white/50 block mb-1">{t('manager.noteToTenantOptional', 'Note to Tenant (Optional)')}</label>
                                                        <input
                                                            type="text"
                                                            value={reschedNote}
                                                            placeholder={t('manager.placeholderRescheduleReason', 'Reason for reschedule or instructions...')}
                                                            onChange={(e) => setReschedNote(e.target.value)}
                                                            className="w-full bg-black/40 border border-white/10 rounded p-1.5 text-xs text-white"
                                                        />
                                                    </div>
                                                </div>
                                                <div className="flex justify-end gap-2">
                                                    <button
                                                        type="button"
                                                        onClick={() => setReschedulingId(null)}
                                                        className="px-2 py-1 rounded bg-white/10 text-white text-[9px] font-bold uppercase hover:bg-white/20 transition-all"
                                                    >
                                                        {t('common.cancel', 'Cancel')}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        disabled={reschedSubmitting}
                                                        onClick={() => handleProposeReschedule(v._id)}
                                                        className="px-2.5 py-1 rounded bg-indigo-600 text-white text-[9px] font-black uppercase hover:bg-indigo-500 transition-all disabled:opacity-50"
                                                    >
                                                        {reschedSubmitting ? t('manager.sendingProposal', 'Sending Proposal...') : t('manager.sendRescheduleProposal', 'Send Reschedule Proposal')}
                                                    </button>
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                ))
                            )
                        )}

                        {visitTab === 'approved' && (
                            approvedVisits.length === 0 ? (
                                <p className="text-xs text-muted-foreground text-center py-8">{t('manager.noScheduledVisits', 'No scheduled inspection visits.')}</p>
                            ) : (
                                approvedVisits.map(v => {
                                    const slotHasStarted = v.slotStartTime ? new Date() >= new Date(v.slotStartTime) : true;
                                    return (
                                        <div key={v._id} id={`visit-${v._id}`} className={cn("p-4 rounded-xl bg-white/3 border border-white/5 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3", searchParams.get('visitId') === v._id && "ring-2 ring-indigo-500 border-indigo-500/80 bg-indigo-500/10")}>
                                            <div>
                                                <h4 className="text-sm font-bold text-foreground">{v.property?.name}</h4>
                                                <p className="text-xs text-muted-foreground">{v.property?.address}</p>
                                                <p className="text-xs text-emerald-400 mt-1 font-semibold">
                                                    {t('manager.scheduled', 'Scheduled:')} {new Date(v.visitDate).toLocaleDateString()} {t('common.at', 'at')} {v.timeSlot}
                                                </p>
                                                <p className="text-[10px] text-muted-foreground mt-0.5">
                                                    {t('common.tenant', 'Tenant:')} {v.tenant?.firstName} {v.tenant?.lastName} ({v.tenant?.email})
                                                </p>
                                            </div>
                                            {slotHasStarted ? (
                                                <button
                                                    onClick={() => handleUpdateVisit(v._id, 'completed')}
                                                    className="px-3 py-1.5 rounded bg-indigo-600 hover:bg-indigo-500 text-white text-[10px] font-black uppercase transition-all"
                                                >
                                                    {t('manager.markCompleted', 'Mark Completed')}
                                                </button>
                                            ) : (
                                                <button
                                                    disabled
                                                    title={t('manager.cannotMarkCompletedBeforeSlot', 'Cannot mark completed before the scheduled visit slot starts')}
                                                    className="px-3 py-1.5 rounded bg-muted text-muted-foreground/50 text-[10px] font-black uppercase cursor-not-allowed border border-white/5"
                                                >
                                                    {t('manager.slotPending', 'Slot Pending')}
                                                </button>
                                            )}
                                        </div>
                                    );
                                })
                            )
                        )}

                        {visitTab === 'completed' && (
                            completedVisits.length === 0 ? (
                                <p className="text-xs text-muted-foreground text-center py-8">{t('manager.noPastVisits', 'No past inspection visits.')}</p>
                            ) : (
                                completedVisits.map(v => {
                                    const isExpiredApproved = v.status === 'approved' && v.isExpired;
                                    return (
                                        <div key={v._id} id={`visit-${v._id}`} className={cn("p-4 rounded-xl bg-white/3 border border-white/5 space-y-2", searchParams.get('visitId') === v._id && "ring-2 ring-indigo-500 border-indigo-500/80 bg-indigo-500/10")}>
                                            <div className="flex justify-between items-start">
                                                <div>
                                                    <h4 className="text-sm font-bold text-foreground">{v.property?.name}</h4>
                                                    <p className="text-xs text-muted-foreground">{v.property?.address}</p>
                                                    {isExpiredApproved ? (
                                                        <p className="text-xs text-rose-400 mt-1 font-semibold">
                                                            {t('manager.scheduled', 'Scheduled:')} {new Date(v.visitDate).toLocaleDateString()} {t('common.at', 'at')} {v.timeSlot} {t('manager.expiredMissed', '(Expired / Missed)')}
                                                        </p>
                                                    ) : (
                                                        <p className="text-xs text-muted-foreground mt-1">
                                                            {t('manager.visitDate', 'Visit Date:')} {new Date(v.visitDate).toLocaleDateString()} {t('common.at', 'at')} {v.timeSlot}
                                                        </p>
                                                    )}
                                                    <p className="text-[10px] text-muted-foreground mt-0.5">
                                                        {t('common.tenant', 'Tenant:')} {v.tenant?.firstName} {v.tenant?.lastName}
                                                    </p>
                                                </div>
                                                <span className={cn(
                                                    "px-2 py-0.5 rounded text-[8px] font-black uppercase tracking-wider",
                                                    v.status === 'completed' && "bg-emerald-500/10 border border-emerald-500/20 text-emerald-500",
                                                    v.status === 'rejected' && "bg-rose-500/10 border border-rose-500/20 text-rose-500",
                                                    isExpiredApproved && "bg-rose-500/10 border border-rose-500/20 text-rose-400"
                                                )}>
                                                    {isExpiredApproved ? t('manager.expiredMissedNoParens', 'Expired / Missed') : getLocalizedStatus('visit', v.status, t, v.status)}
                                                </span>
                                            </div>

                                        {v.feedback && v.feedback.rating ? (
                                            <div className="p-3 rounded-lg bg-black/40 border border-white/5 text-[11px] space-y-1.5">
                                                <div className="flex justify-between items-center">
                                                    <span className="font-bold text-indigo-400">{t('manager.feedback', 'Feedback:')} {v.feedback.rating} ⭐️</span>
                                                    <span className="text-[9px] text-muted-foreground">{t('manager.recommend', 'Recommend:')} {v.feedback.recommend ? '✅ ' + t('common.yes', 'Yes') : '❌ ' + t('common.no', 'No')}</span>
                                                </div>
                                                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[9px] text-muted-foreground pt-1 border-t border-white/5">
                                                    <span>{t('manager.condition', 'Condition:')} {v.feedback.propertyCondition}/5</span>
                                                    <span>{t('manager.manager', 'Manager:')} {v.feedback.managerExperience}/5</span>
                                                    <span>{t('manager.cleanliness', 'Cleanliness:')} {v.feedback.cleanliness}/5</span>
                                                    <span>{t('manager.location', 'Location:')} {v.feedback.locationSatisfaction}/5</span>
                                                </div>
                                                {v.feedback.comments && (
                                                    <p className="text-white/70 italic mt-1 font-medium bg-white/2 p-2 rounded">
                                                        "{v.feedback.comments}"
                                                    </p>
                                                )}
                                            </div>
                                        ) : (
                                            v.status === 'completed' && (
                                                <p className="text-[10px] text-muted-foreground italic">{t('manager.awaitingTenantReview', 'Awaiting tenant review submission...')}</p>
                                            )
                                        )}
                                        {v.notInterested && (
                                            <span className="px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/30 text-[9px] font-bold inline-block">
                                                {t('manager.notInterestedPostVisit', 'Not Interested post-visit')}
                                            </span>
                                        )}
                                    </div>
                                );
                            })
                        )
                        )}
                    </div>
                </motion.div>
            )}

            {/* Maintenance Tickets */}
            <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.6, duration: 0.5 }}
                className="rounded-2xl border border-border bg-card/40 backdrop-blur-sm p-5"
            >
                <div className="flex items-center justify-between mb-5">
                    <div className="flex items-center gap-2">
                        <div className="p-2 rounded-xl bg-amber-500/10 dark:bg-amber-500/20">
                            <Wrench className="w-4 h-4 text-amber-500 dark:text-amber-400" />
                        </div>
                        <p className="text-sm font-black text-foreground">{t('dashboard.maintenanceTickets', 'Maintenance Tickets')}</p>
                    </div>
                    <button
                        onClick={() => navigate('/maintenance')}
                        className="text-xs font-bold text-blue-400 hover:text-blue-300 transition-colors flex items-center gap-1"
                    >
                        <span>{t('common.viewAll', 'View All')}</span> <ArrowUpRight className="w-3 h-3" />
                    </button>
                </div>
                <div className="space-y-2">
                    {maintenanceList.length === 0 ? (
                        <div className="text-center py-8 text-muted-foreground/50 text-xs font-medium">
                            {t('dashboard.noMaintenanceTicketsYet', 'No maintenance tickets reported yet.')}
                        </div>
                    ) : (
                        maintenanceList.map((ticket, i) => (
                            <motion.div
                                key={ticket._id || ticket.id || i}
                                initial={{ opacity: 0, x: -20 }}
                                animate={{ opacity: 1, x: 0 }}
                                transition={{ delay: 0.8 + i * 0.08 }}
                                className="flex items-center justify-between p-3 rounded-xl bg-white/3 hover:bg-white/5 border border-transparent hover:border-white/5 transition-all cursor-pointer group"
                                onClick={() => navigate('/maintenance', { state: { searchId: ticket._id } })}
                            >
                                <div className="flex items-center gap-3">
                                    <div className={cn('px-1.5 py-0.5 rounded-md border text-[9px] font-black uppercase', getPriorityStyle(ticket.priority))}>
                                        {ticket.priority === 'emergency' ? '⚡ URGENT' : (ticket.priority || 'medium')}
                                    </div>
                                    <div>
                                        <p className="text-sm font-bold text-foreground/80 group-hover:text-foreground transition-colors">{ticket.title || 'Maintenance Request'}</p>
                                        <p className="text-[10px] text-muted-foreground">{ticket.ticketNumber || String(ticket._id).substring(0, 8)} • {ticket.createdAt ? new Date(ticket.createdAt).toLocaleDateString() : 'Recent'}</p>
                                    </div>
                                </div>
                                <span className={cn('text-xs font-bold', getStatusStyle(ticket.status))}>
                                    {getStatusLabel(ticket.status || 'open')}
                                </span>
                            </motion.div>
                        ))
                    )}
                </div>
            </motion.div>

            {/* Quick Actions */}
            <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.8, duration: 0.5 }}
                className="grid grid-cols-2 md:grid-cols-4 gap-3"
            >
                {[
                    { label: t('dashboard.viewPayments', 'View Payments'), icon: CreditCard, path: '/payments', color: 'from-blue-600 to-blue-700' },
                    { label: t('dashboard.viewLeases', 'View Leases'), icon: CalendarDays, path: '/leases', color: 'from-cyan-600 to-cyan-700' },
                    { label: t('dashboard.allTenants', 'All Tenants'), icon: Users, path: '/tenants', color: 'from-sky-600 to-sky-700' },
                    { label: t('nav.properties', 'Properties'), icon: Building2, path: '/properties', color: 'from-indigo-600 to-indigo-700' },
                ].map((action, i) => {
                    const Icon = action.icon;
                    return (
                        <motion.button
                            key={action.label}
                            whileHover={{ y: -4, scale: 1.02 }}
                            whileTap={{ scale: 0.97 }}
                            onClick={() => navigate(action.path)}
                            className={cn('flex flex-col items-center gap-2 p-4 rounded-2xl bg-gradient-to-br text-white font-bold text-sm shadow-lg transition-all', action.color)}
                        >
                            <Icon className="w-5 h-5" />
                            {action.label}
                        </motion.button>
                    );
                })}
            </motion.div>
                </>
             ) : view === 'maintenance' ? (
 <motion.div initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.4 }}>
 <ManagerMaintenanceView navigate={navigate} />
 </motion.div>
) : view === 'financials' ? (
                <motion.div
                    initial={{ opacity: 0, x: 20 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ duration: 0.4 }}
                >
                    <PayoutsSection />
                </motion.div>
            ) : (
                <motion.div
                    initial={{ opacity: 0, x: 20 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ duration: 0.4 }}
                >
                    <ReportingHubTab />
                </motion.div>
            )}
        </div>
    );
}

function SLACountdown({ createdAt, priority, status }) {
    const [timeLeft, setTimeLeft] = useState('');
    const [isBreached, setIsBreached] = useState(false);

    useEffect(() => {
        if (status === 'completed' || status === 'resolved' || status === 'closed' || status === 'cancelled') {
            setTimeLeft('Resolved');
            setIsBreached(false);
            return;
        }

        const slaMinutes = priority === 'emergency' ? 30 : priority === 'high' ? 120 : priority === 'medium' ? 480 : 1440;
        const targetTime = new Date(createdAt || Date.now()).getTime() + slaMinutes * 60000;

        const updateTimer = () => {
            const diff = targetTime - Date.now();
            if (diff <= 0) {
                const overdueMins = Math.abs(Math.floor(diff / 60000));
                setTimeLeft(`Overdue ${overdueMins}m`);
                setIsBreached(true);
            } else {
                const mins = Math.floor(diff / 60000);
                const secs = Math.floor((diff % 60000) / 1000);
                setTimeLeft(`${mins}m ${secs}s`);
                setIsBreached(false);
            }
        };

        updateTimer();
        const timer = setInterval(updateTimer, 1000);
        return () => clearInterval(timer);
    }, [createdAt, priority, status]);

    return (
        <span className={cn(
            "px-2 py-0.5 rounded-full text-[10px] font-black font-mono tracking-wider flex items-center gap-1 w-fit",
            isBreached ? "bg-rose-500/10 text-rose-500 border border-rose-500/20 animate-pulse" : "bg-amber-500/10 text-amber-500 border border-amber-500/20"
        )}>
            <Clock className="w-3 h-3" /> {timeLeft}
        </span>
    );
}

function AnimatedCardTimeline({ status }) {
    const { t } = useLanguage();
    const stageMap = {
        open: 1, submitted: 1, manager_review: 1,
        technician_assigned: 2, visit_scheduled: 2,
        technician_en_route: 3, work_started: 3, waiting_parts: 3, in_progress: 3,
        completed: 4, resolved: 4, closed: 4, cancelled: 0
    };

    const currentStage = stageMap[status] || 1;
    const isCancelled = status === 'cancelled';
    const pct = isCancelled ? 100 : currentStage === 1 ? 25 : currentStage === 2 ? 50 : currentStage === 3 ? 75 : 100;

    const stages = [
        { num: 1, label: t('maintenance.stageSubmitted', 'Submitted'), icon: FileText },
        { num: 2, label: t('maintenance.stageAssigned', 'Assigned'), icon: UserCheck },
        { num: 3, label: t('maintenance.stageInWork', 'In Work'), icon: Wrench },
        { num: 4, label: t('maintenance.stageResolved', 'Resolved'), icon: CheckCircle2 }
    ];

    return (
        <div className="space-y-2 py-1.5 bg-muted/20 p-2.5 rounded-2xl border border-border/40">
            <div className="flex items-center justify-between text-[10px] font-bold">
                <span className="text-muted-foreground/80 uppercase tracking-widest text-[9px] flex items-center gap-1">
                    <Activity className="w-3 h-3 text-amber-500 animate-spin" /> {t('manager.liveStatusTimeline', 'Live Status Timeline')}
                </span>
                <span className="font-mono text-amber-500 font-extrabold">{pct}% {t('common.progress', 'Progress')}</span>
            </div>

            <div className="relative w-full h-2 rounded-full bg-muted/60 overflow-hidden p-0.5 border border-border/40">
                <motion.div 
                    initial={{ width: '0%' }}
                    animate={{ width: `${pct}%` }}
                    transition={{ duration: 0.8, ease: "easeOut" }}
                    className={cn(
                        "h-full rounded-full transition-all shadow-sm",
                        isCancelled
                            ? "bg-rose-500"
                            : "bg-gradient-to-r from-blue-500 via-amber-500 to-emerald-500"
                    )}
                />
            </div>

            <div className="grid grid-cols-4 gap-1 pt-1">
                {stages.map((st) => {
                    const Icon = st.icon;
                    const isDone = currentStage > st.num;
                    const isActive = currentStage === st.num && !isCancelled;

                    return (
                        <div key={st.num} className="flex flex-col items-center gap-1 text-center">
                            <motion.div
                                animate={isActive ? { scale: [1, 1.15, 1] } : { scale: 1 }}
                                transition={isActive ? { repeat: Infinity, duration: 2 } : {}}
                                className={cn(
                                    "w-6 h-6 rounded-full border flex items-center justify-center transition-all text-[10px]",
                                    isDone
                                        ? "bg-emerald-500 text-white border-emerald-400 shadow-md shadow-emerald-500/20"
                                        : isActive
                                        ? "bg-amber-500 text-white border-amber-300 ring-4 ring-amber-500/20 shadow-lg shadow-amber-500/30 font-black"
                                        : "bg-muted/40 text-muted-foreground/50 border-border"
                                )}
                            >
                                {isDone ? <Check className="w-3.5 h-3.5 stroke-[3]" /> : <Icon className="w-3 h-3" />}
                            </motion.div>
                            <span className={cn(
                                "text-[9px] font-extrabold tracking-tight truncate w-full",
                                isActive ? "text-amber-500 font-black" : isDone ? "text-foreground font-bold" : "text-muted-foreground/40"
                            )}>
                                {st.label}
                            </span>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

function ManagerMaintenanceView({ navigate }) {
    const { t } = useLanguage();
    const [metrics, setMetrics] = useState(null);
    const [queue, setQueue] = useState([]);
    const [emergencies, setEmergencies] = useState([]);
    const [loading, setLoading] = useState(true);
    const [autoRefreshInterval, setAutoRefreshInterval] = useState(30);
    const [refreshing, setRefreshing] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [filters, setFilters] = useState({
        status: '',
        priority: '',
        category: '',
        emergencyOnly: false,
        slaBreached: false
    });
    const [savedPreset, setSavedPreset] = useState('');
    const [selectedIds, setSelectedIds] = useState(new Set());
    const [bulkStatus, setBulkStatus] = useState('');
    const [bulkTech, setBulkTech] = useState('');
    const [previewTicket, setPreviewTicket] = useState(null);
    const [assigningTicket, setAssigningTicket] = useState(null);
    const [availableTechs, setAvailableTechs] = useState([]);

    const fetchDashboardData = useCallback(async () => {
        setRefreshing(true);
        try {
            const [mRes, qRes, emgRes, tRes] = await Promise.all([
                maintenanceService.getManagerDashboard(filters),
                maintenanceService.getAllRequests({ ...filters, search: searchQuery, limit: 100 }),
                maintenanceService.getAllRequests({ emergencyOnly: true, limit: 10 }),
                technicianService.getAllTechnicians().catch(() => ({ data: [] }))
            ]);
            setMetrics(mRes?.data || mRes);
            setQueue(qRes?.data?.data || qRes?.data || []);
            setEmergencies(emgRes?.data?.data || emgRes?.data || []);
            const tList = tRes?.data || tRes || [];
            setAvailableTechs(Array.isArray(tList) ? tList : []);
        } catch (err) {
            console.error('Failed to load Manager Maintenance Dashboard:', err);
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    }, [filters, searchQuery]);

    const inboxMessages = emergencies.slice(0, 4).map(emg => ({
        id: emg._id,
        title: `🚨 Emergency: ${emg.title}`,
        text: `Unit ${emg.unit || 'N/A'} - ${emg.category || 'General'}`,
        time: emg.createdAt ? new Date(emg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Recent',
        icon: '🚨'
    }));

    useEffect(() => {
        fetchDashboardData();
    }, [fetchDashboardData]);

    useEffect(() => {
        if (autoRefreshInterval <= 0) return;
        const timer = setInterval(() => fetchDashboardData(), autoRefreshInterval * 1000);
        return () => clearInterval(timer);
    }, [autoRefreshInterval, fetchDashboardData]);

    // 3. Saved Queue Filters Presets
    const handleApplyPreset = (presetKey) => {
        setSavedPreset(presetKey);
        if (presetKey === 'emergency') setFilters({ status: '', priority: 'emergency', category: '', emergencyOnly: true, slaBreached: false });
        else if (presetKey === 'sla') setFilters({ status: '', priority: '', category: '', emergencyOnly: false, slaBreached: true });
        else if (presetKey === 'waiting_parts') setFilters({ status: 'waiting_parts', priority: '', category: '', emergencyOnly: false, slaBreached: false });
        else if (presetKey === 'high_priority') setFilters({ status: '', priority: 'high', category: '', emergencyOnly: false, slaBreached: false });
        else if (presetKey === 'unassigned') setFilters({ status: 'open', priority: '', category: '', emergencyOnly: false, slaBreached: false });
        else setFilters({ status: '', priority: '', category: '', emergencyOnly: false, slaBreached: false });
    };

    const toggleSelectAll = () => {
        if (selectedIds.size === queue.length) setSelectedIds(new Set());
        else setSelectedIds(new Set(queue.map(q => q._id)));
    };

    const toggleSelectOne = (id) => {
        const next = new Set(selectedIds);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        setSelectedIds(next);
    };

    // 6. Extended Bulk Operations
    const handleBulkStatusChange = async (targetStatus) => {
        if (!targetStatus || selectedIds.size === 0) return;
        try {
            await Promise.all(Array.from(selectedIds).map(id => maintenanceService.updateStatus(id, targetStatus, 'Bulk Status Action')));
            setSelectedIds(new Set());
            setBulkStatus('');
            fetchDashboardData();
        } catch (err) {
            console.error('Bulk status update error:', err);
        }
    };

    const handleBulkAssign = async (techId) => {
        if (!techId || selectedIds.size === 0) return;
        try {
            await Promise.all(Array.from(selectedIds).map(id => maintenanceService.updateRequest(id, { assignedTo: techId, status: 'technician_assigned' })));
            setSelectedIds(new Set());
            setBulkTech('');
            fetchDashboardData();
        } catch (err) {
            console.error('Bulk assign error:', err);
        }
    };

    // 11. Queue Export Function
    const handleExportQueue = (format) => {
        alert(`Exporting current filtered queue (${queue.length} tickets) to ${format.toUpperCase()}...`);
    };

    const kpis = metrics?.kpis || {
        totalRequests: 0, open: 0, inProgress: 0, emergency: 0, slaBreached: 0,
        completedToday: 0, avgResponseTimeMins: 22, avgResolutionTimeHours: 18.5,
        technicianUtilizationPercent: 84, customerSatisfactionScore: 4.8
    };

    const priorityRowStyle = (priority) => ({
        emergency: 'bg-rose-500/10 hover:bg-rose-500/15 border-l-4 border-l-rose-500 text-rose-300',
        high: 'bg-orange-500/5 hover:bg-orange-500/10 border-l-4 border-l-orange-500 text-orange-300',
        medium: 'bg-amber-500/5 hover:bg-amber-500/10 border-l-4 border-l-amber-500 text-amber-300',
        low: 'bg-emerald-500/5 hover:bg-emerald-500/10 border-l-4 border-l-emerald-500 text-emerald-300'
    }[priority] || 'hover:bg-muted/30');

    return (
        <div className="space-y-6">
            {/* Header Toolbar */}
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 bg-card/60 backdrop-blur-md border border-border p-4 rounded-3xl shadow-sm">
                <div>
                    <span className="text-[10px] font-black uppercase tracking-widest text-amber-500 bg-amber-500/10 px-2.5 py-1 rounded-full border border-amber-500/20">
                        {t('maintenance.enterpriseCommand', 'Enterprise Operations Command')}
                    </span>
                    <h2 className="text-xl font-black text-foreground mt-1">{t('maintenance.managerDashboardTitle', 'Manager Maintenance Dashboard & Queue')}</h2>
                </div>

                <div className="flex items-center gap-3">
                    <div className="flex items-center gap-1.5 bg-muted/60 border border-border p-1 rounded-xl text-xs font-bold">
                        <span className="text-[10px] uppercase font-black text-muted-foreground px-2">{t('common.refreshLabel', 'Refresh:')}</span>
                        {[30, 60, 0].map(s => (
                            <button key={s} onClick={() => setAutoRefreshInterval(s)}
                                className={cn('px-2.5 py-1 rounded-lg transition-all text-xs font-black',
                                    autoRefreshInterval === s ? 'bg-amber-500 text-white shadow-sm' : 'text-muted-foreground hover:text-foreground'
                                 )}>
                                {s === 0 ? t('common.off', 'Off') : `${s}s`}
                            </button>
                        ))}
                    </div>

                    <button onClick={fetchDashboardData} disabled={refreshing}
                        className="p-2.5 rounded-xl border border-border bg-card text-foreground hover:bg-muted transition-all font-bold text-xs flex items-center gap-1.5 shadow-sm">
                        <RefreshCw className={cn("w-4 h-4 text-amber-500", refreshing && "animate-spin")} />
                        {t('maintenance.manualSync', 'Manual Sync')}
                    </button>
                </div>
            </div>

            {/* 1. Live Emergency Panel (High Priority - Always Pinned at Top) */}
            <div className="p-5 rounded-3xl border border-rose-500/40 bg-gradient-to-r from-rose-950/40 via-card to-card space-y-3 shadow-lg">
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                        <div className="p-2 rounded-xl bg-rose-500/20 text-rose-400 animate-bounce">
                            <AlertTriangle className="w-5 h-5" />
                        </div>
                        <div>
                            <h3 className="text-sm font-black text-rose-400 uppercase tracking-wider flex items-center gap-2">
                                🚨 {t('maintenance.liveEmergencyQueue', 'Live Emergency Queue')} ({emergencies.length})
                            </h3>
                            <p className="text-[10px] text-muted-foreground">{t('maintenance.emergencyQueueDesc', 'High-priority critical repairs requiring immediate dispatch')}</p>
                        </div>
                    </div>
                    <span className="text-[10px] font-black uppercase text-rose-400 bg-rose-500/10 px-3 py-1 rounded-full border border-rose-500/20">
                        {t('maintenance.emergencySla', '30-Min Emergency SLA')}
                    </span>
                </div>

                {emergencies.length > 0 ? (
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                        {emergencies.slice(0, 3).map(emg => (
                            <div key={emg._id} className="p-3.5 rounded-2xl border border-rose-500/30 bg-rose-500/5 space-y-2 flex flex-col justify-between">
                                <div>
                                    <div className="flex items-center justify-between">
                                        <span className="font-mono text-[10px] font-bold text-rose-400">#{String(emg._id).substring(0, 8)}</span>
                                        <SLACountdown createdAt={emg.createdAt} priority="emergency" status={emg.status} />
                                    </div>
                                    <h4 className="text-xs font-black text-foreground mt-1 truncate">{emg.title}</h4>
                                    <p className="text-[10px] text-muted-foreground">📍 {t('common.apt', 'Apt')} {emg.unit || 'A-402'} • {emg.property?.name || 'Main Property'}</p>
                                </div>
                                <div className="pt-2 border-t border-rose-500/20 flex items-center justify-between gap-1">
                                    <button onClick={() => setAssigningTicket(emg)} className="px-2.5 py-1 rounded-lg bg-rose-600 text-white font-black text-[10px] hover:bg-rose-500 transition-all flex items-center gap-1">
                                        <UserCheck className="w-3 h-3" /> {t('technician.assign', 'Assign')}
                                    </button>
                                    <button onClick={() => setPreviewTicket(emg)} className="px-2.5 py-1 rounded-lg bg-card border border-border text-foreground font-bold text-[10px] hover:bg-muted transition-all flex items-center gap-1">
                                        <Eye className="w-3 h-3" /> {t('common.view', 'View')}
                                    </button>
                                </div>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className="p-4 text-center text-xs font-bold text-emerald-400 bg-emerald-500/5 border border-emerald-500/20 rounded-2xl">
                        {t('manager.noActiveEmergencyTickets', '✓ No active emergency tickets in queue')}
                    </div>
                )}
            </div>

            {/* 10. Manager Operational Inbox & 4. Queue Density KPI Cards */}
            <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
                {/* 4. Queue Density KPI Cards (Spans 3 cols) */}
                <div className="lg:col-span-3 grid grid-cols-2 sm:grid-cols-5 gap-3">
                    {[
                        { label: t('maintenance.kpiTotalRequests', 'Total Requests'), val: kpis.totalRequests, color: 'text-foreground', spark: '↑12%', pct: 100, bar: 'bg-blue-500' },
                        { label: t('maintenance.kpiOpen', 'Open'), val: kpis.open, color: 'text-rose-500', spark: '↑5%', pct: 40, bar: 'bg-rose-500' },
                        { label: t('maintenance.kpiInProgress', 'In Progress'), val: kpis.inProgress, color: 'text-amber-500', spark: '↓8%', pct: 60, bar: 'bg-amber-500' },
                        { label: t('maintenance.kpiEmergency', 'Emergency'), val: kpis.emergency, color: 'text-rose-600 font-black animate-pulse', spark: '🚨 Live', pct: 20, bar: 'bg-rose-600' },
                        { label: t('maintenance.kpiSlaBreached', 'SLA Breached'), val: kpis.slaBreached, color: 'text-orange-500', spark: '↑2%', pct: 15, bar: 'bg-orange-500' },
                        { label: t('maintenance.kpiCompletedToday', 'Completed Today'), val: kpis.completedToday, color: 'text-emerald-400', spark: '↑15%', pct: 80, bar: 'bg-emerald-500' },
                        { label: t('maintenance.kpiAvgResponse', 'Avg Response'), val: `${kpis.avgResponseTimeMins}m`, color: 'text-blue-400', spark: '< 30m', pct: 75, bar: 'bg-blue-400' },
                        { label: t('maintenance.kpiAvgResolution', 'Avg Resolution'), val: `${kpis.avgResolutionTimeHours}h`, color: '< 24h', pct: 85, bar: 'bg-purple-400' },
                        { label: t('maintenance.kpiTechUtilization', 'Tech Utilization'), val: `${kpis.technicianUtilizationPercent}%`, color: 'text-cyan-400', spark: '84%', pct: 84, bar: 'bg-cyan-400' },
                        { label: t('maintenance.kpiCustomerCsat', 'Customer CSAT'), val: `★ ${kpis.customerSatisfactionScore}`, color: 'text-amber-400', spark: '96%', pct: 96, bar: 'bg-amber-400' },
                    ].map(kpi => (
                        <div key={kpi.label} className="p-3.5 rounded-2xl border border-border bg-card shadow-sm space-y-2">
                            <div className="flex justify-between items-center text-[9px] font-black uppercase text-muted-foreground/60">
                                <span>{kpi.label}</span>
                                <span className="text-emerald-400 font-mono">{kpi.spark}</span>
                            </div>
                            <p className={cn("text-2xl font-black tabular-nums", kpi.color)}>{kpi.val}</p>
                            {/* Queue Density Bar */}
                            <div className="w-full h-1.5 rounded-full bg-muted overflow-hidden">
                                <div className={cn("h-full rounded-full", kpi.bar)} style={{ width: `${kpi.pct}%` }} />
                            </div>
                        </div>
                    ))}
                </div>

                {/* 10. Manager Operational Inbox (Spans 1 col) */}
                <div className="p-4 rounded-3xl border border-border bg-card shadow-sm space-y-3 flex flex-col justify-between">
                    <div className="flex items-center justify-between">
                        <span className="text-xs font-black uppercase tracking-wider text-primary flex items-center gap-1.5">
                            <Bell className="w-4 h-4 text-amber-500" /> {t('manager.operationalInbox', 'Manager Operational Inbox')}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-500 text-[9px] font-black">{inboxMessages.length}</span>
                    </div>

                    <div className="space-y-2 flex-1 overflow-y-auto max-h-48 pr-1">
                        {inboxMessages.map(msg => (
                            <div key={msg.id} className="p-2.5 rounded-xl border border-border/60 bg-muted/20 space-y-0.5">
                                <div className="flex items-center justify-between text-[10px]">
                                    <span className="font-bold text-foreground">{msg.icon} {msg.title}</span>
                                    <span className="text-muted-foreground/60 font-mono">{msg.time}</span>
                                </div>
                                <p className="text-[10px] text-muted-foreground line-clamp-1">{msg.text}</p>
                            </div>
                        ))}
                    </div>
                </div>
            </div>

            {/* 3. Saved Queue Filters Bar */}
            <div className="p-3 rounded-2xl border border-border bg-card/60 backdrop-blur-md flex items-center gap-2 overflow-x-auto">
                <span className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/60 shrink-0 px-2">{t('manager.oneClickPresets', '1-Click Presets:')}</span>
                {[
                    { id: 'emergency', label: '🚨 ' + t('maintenance.presetEmergencies', 'My Emergencies'), class: 'bg-rose-500/10 text-rose-400 border-rose-500/20' },
                    { id: 'sla', label: '⏰ ' + t('maintenance.presetSlaBreached', 'SLA Breached'), class: 'bg-orange-500/10 text-orange-400 border-orange-500/20' },
                    { id: 'waiting_parts', label: '📦 ' + t('maintenance.presetWaitingParts', 'Waiting Parts'), class: 'bg-amber-500/10 text-amber-400 border-amber-500/20' },
                    { id: 'high_priority', label: '⚡ ' + t('maintenance.presetHighPriority', 'High Priority'), class: 'bg-purple-500/10 text-purple-400 border-purple-500/20' },
                    { id: 'unassigned', label: '📋 ' + t('maintenance.presetOpenUnassigned', 'Open Unassigned'), class: 'bg-blue-500/10 text-blue-400 border-blue-500/20' },
                    { id: 'reset', label: '↺ ' + t('maintenance.presetAllTickets', 'All Tickets'), class: 'bg-muted text-muted-foreground border-border' },
                ].map(preset => (
                    <button key={preset.id} onClick={() => handleApplyPreset(preset.id)}
                        className={cn("px-3 py-1.5 rounded-xl border text-xs font-bold whitespace-nowrap transition-all", preset.class)}>
                        {preset.label}
                    </button>
                ))}
            </div>

            {/* 9. Sticky Filters & 5. Enterprise Queue Table */}
            <div className="rounded-3xl border border-border bg-card/60 backdrop-blur-md shadow-sm overflow-hidden space-y-4 p-5">
                {/* 9. Sticky Filters Bar */}
                <div className="sticky top-0 z-20 backdrop-blur-md bg-card/90 py-3 border-b border-border/40 flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
                    <div className="relative flex-1 min-w-[240px]">
                        <Search className="w-4 h-4 absolute left-3 top-3 text-muted-foreground/40" />
                        <input
                            value={searchQuery}
                            onChange={e => setSearchQuery(e.target.value)}
                            placeholder={t('manager.searchTicketPlaceholder', 'Search by Ticket ID, Title, Unit...')}
                            className="w-full pl-9 pr-4 py-2 rounded-xl bg-muted/50 border border-border text-foreground text-xs font-semibold placeholder-muted-foreground/40 focus:outline-none focus:border-amber-500/50"
                        />
                    </div>

                    {/* 11. Queue Export Actions */}
                    <div className="flex items-center gap-2 flex-wrap">
                        <button onClick={() => handleExportQueue('pdf')} className="px-3 py-1.5 rounded-xl border border-border bg-muted/40 text-foreground text-xs font-bold hover:bg-muted transition-all flex items-center gap-1">
                            <Download className="w-3.5 h-3.5 text-rose-400" /> {t('common.exportPdf', 'Export PDF')}
                        </button>
                        <button onClick={() => handleExportQueue('xlsx')} className="px-3 py-1.5 rounded-xl border border-border bg-muted/40 text-foreground text-xs font-bold hover:bg-muted transition-all flex items-center gap-1">
                            <Download className="w-3.5 h-3.5 text-emerald-400" /> {t('common.excel', 'Excel')}
                        </button>
                        <button onClick={() => handleExportQueue('csv')} className="px-3 py-1.5 rounded-xl border border-border bg-muted/40 text-foreground text-xs font-bold hover:bg-muted transition-all flex items-center gap-1">
                            <Download className="w-3.5 h-3.5 text-blue-400" /> CSV
                        </button>
                    </div>
                </div>

                {/* 8. Queue Statistics Summary Row */}
                <div className="p-3 rounded-2xl bg-muted/30 border border-border/60 flex items-center justify-between text-xs font-bold text-foreground">
                    <div className="flex items-center gap-4">
                        <span>{t('common.totalLabel', 'Total:')} <span className="font-mono text-primary">{queue.length} {t('common.tickets', 'Tickets')}</span></span>
                        <span>{t('common.filteredLabel', 'Filtered:')} <span className="font-mono text-amber-500">{queue.length}</span></span>
                        <span>{t('common.selectedLabel', 'Selected:')} <span className="font-mono text-blue-400">{selectedIds.size}</span></span>
                    </div>
                    {selectedIds.size > 0 && (
                        <div className="flex items-center gap-2">
                            <button onClick={() => handleBulkStatusChange('completed')} className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-bold text-[10px]">
                                {t('manager.bulkResolve', 'Bulk Resolve')}
                            </button>
                            <button onClick={() => handleBulkStatusChange('cancelled')} className="px-2.5 py-1 rounded-lg bg-rose-600 text-white font-bold text-[10px]">
                                {t('manager.bulkCancel', 'Bulk Cancel')}
                            </button>
                        </div>
                    )}
                </div>

                {/* Desktop Queue Table (Hidden on Mobile) & 13. Priority Row Colors */}
                <div className="hidden md:block overflow-x-auto border border-border rounded-2xl">
                    <table className="w-full text-left border-collapse">
                        <thead>
                            <tr className="border-b border-border bg-muted/40 text-[9px] font-black uppercase tracking-widest text-muted-foreground/60 select-none">
                                <th className="p-3 w-10 text-center">
                                    <input type="checkbox" checked={selectedIds.size === queue.length && queue.length > 0} onChange={toggleSelectAll} className="rounded border-border bg-card" />
                                </th>
                                <th className="p-3">{t('maintenance.ticketId', 'Ticket ID')}</th>
                                <th className="p-3">{t('maintenance.issueTitle', 'Issue Title')}</th>
                                <th className="p-3">{t('common.tenant', 'Tenant')}</th>
                                <th className="p-3">{t('maintenance.priority', 'Priority')}</th>
                                <th className="p-3">{t('maintenance.liveSlaCountdown', 'Live SLA Countdown')}</th>
                                <th className="p-3">{t('maintenance.technicianAvailability', 'Technician Availability')}</th>
                                <th className="p-3 text-right">{t('common.actions', 'Actions')}</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-border/60 text-xs font-medium">
                            {queue.map(ticket => (
                                <tr key={ticket._id} className={cn("transition-all", priorityRowStyle(ticket.priority))}>
                                    <td className="p-3 text-center">
                                        <input type="checkbox" checked={selectedIds.has(ticket._id)} onChange={() => toggleSelectOne(ticket._id)} className="rounded border-border bg-card" />
                                    </td>
                                    <td className="p-3 font-mono font-bold text-foreground">#{String(ticket._id).substring(0, 8)}</td>
                                    <td className="p-3 font-bold text-foreground max-w-[200px] truncate">{ticket.title}</td>
                                    <td className="p-3 text-muted-foreground">{ticket.requestedBy?.firstName} {ticket.requestedBy?.lastName}</td>
                                    <td className="p-3">
                                        <span className="px-2 py-0.5 rounded-md border text-[9px] font-black capitalize bg-card border-border">
                                            {getLocalizedStatus(ticket.priority, t, 'priority')}
                                        </span>
                                    </td>
                                    <td className="p-3">
                                        <SLACountdown createdAt={ticket.createdAt} priority={ticket.priority} status={ticket.status} />
                                    </td>
                                    {/* 5. Technician Availability Pill */}
                                    <td className="p-3">
                                        {ticket.assignedTo ? (
                                            <span className="px-2 py-1 rounded-xl bg-card border border-border text-[10px] font-bold text-foreground flex items-center gap-1.5 w-fit">
                                                <span className="w-2 h-2 rounded-full bg-emerald-400" />
                                                {ticket.assignedTo.firstName} {t('technician.assignedLoadSummary', '({{count}} Jobs • 74%)', { count: 2 })}
                                            </span>
                                        ) : (
                                            <button onClick={() => setAssigningTicket(ticket)} className="text-[10px] font-bold text-amber-500 hover:underline">
                                                {t('technician.assignTech', '+ Assign Tech')}
                                            </button>
                                        )}
                                    </td>
                                    {/* 12. Quick Ticket Preview Action */}
                                    <td className="p-3 text-right space-x-1">
                                        <button onClick={() => setPreviewTicket(ticket)} className="p-1.5 rounded-lg bg-card border border-border text-muted-foreground hover:text-foreground">
                                            <Eye className="w-3.5 h-3.5" />
                                        </button>
                                        <button onClick={() => navigate('/maintenance', { state: { searchId: ticket._id } })} className="px-2.5 py-1 rounded-lg bg-primary/10 text-primary font-bold text-[10px]">
                                            {t('manager.inspect', 'Inspect')}
                                        </button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>

                {/* 7. Better Queue Cards (Mobile View - Rendered on Mobile) */}
                <div className="block md:hidden space-y-3">
                    {queue.map(ticket => (
                        <div key={ticket._id} className={cn("p-4 rounded-2xl border space-y-2", priorityRowStyle(ticket.priority))}>
                            <div className="flex justify-between items-start">
                                <span className="font-mono text-xs font-bold text-foreground">#{String(ticket._id).substring(0, 8)}</span>
                                <SLACountdown createdAt={ticket.createdAt} priority={ticket.priority} status={ticket.status} />
                            </div>
                            <h4 className="text-sm font-black text-foreground">{ticket.title}</h4>
                            <p className="text-xs text-muted-foreground">{t('common.tenant', 'Tenant')}: {ticket.requestedBy?.firstName} {ticket.requestedBy?.lastName} • {t('common.apt', 'Apt')} {ticket.unit || 'N/A'}</p>
                            
                            <AnimatedCardTimeline status={ticket.status} />

                            <div className="pt-2 flex items-center justify-between border-t border-border/40">
                                <span className="text-[10px] font-bold text-foreground">{t('technician.techPrefix', 'Tech:')} {ticket.assignedTo?.firstName || t('technician.unassigned', 'Unassigned')}</span>
                                <button onClick={() => setPreviewTicket(ticket)} className="px-3 py-1.5 rounded-xl bg-primary text-primary-foreground font-bold text-xs">
                                    {t('common.preview', 'Preview')}
                                </button>
                            </div>
                        </div>
                    ))}
                </div>
            </div>

            {/* 12. Quick Ticket Preview Modal */}
            <AnimatePresence>
                {previewTicket && (
                    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                        className="fixed inset-0 bg-black/80 backdrop-blur-md z-50 flex items-center justify-center p-4"
                        onClick={e => e.target === e.currentTarget && setPreviewTicket(null)}>
                        <motion.div initial={{ scale: 0.95 }} animate={{ scale: 1 }} className="w-full max-w-lg rounded-3xl border border-border bg-card p-6 space-y-4 shadow-2xl">
                            <div className="flex items-center justify-between border-b border-border pb-3">
                                <div>
                                    <span className="font-mono text-xs font-bold text-muted-foreground">#{String(previewTicket._id).substring(0, 8)}</span>
                                    <h3 className="text-base font-black text-foreground">{previewTicket.title}</h3>
                                </div>
                                <button onClick={() => setPreviewTicket(null)} className="p-2 text-muted-foreground hover:text-foreground"><X className="w-4 h-4" /></button>
                            </div>
                            <div className="space-y-2 text-xs">
                                <p><span className="font-bold text-muted-foreground">{t('common.tenant', 'Tenant:')}</span> {previewTicket.requestedBy?.firstName} {previewTicket.requestedBy?.lastName}</p>
                                <p><span className="font-bold text-muted-foreground">{t('common.description', 'Description:')}</span> {previewTicket.description}</p>
                                <AnimatedCardTimeline status={previewTicket.status} />
                            </div>
                            <div className="pt-3 border-t border-border flex gap-2">
                                <button onClick={() => setPreviewTicket(null)} className="flex-1 py-2.5 rounded-xl border border-border text-xs font-bold">{t('common.close', 'Close')}</button>
                                <button onClick={() => { setPreviewTicket(null); navigate('/maintenance', { state: { searchId: previewTicket._id } }); }} className="flex-1 py-2.5 rounded-xl bg-blue-600 text-white text-xs font-bold">{t('common.fullDetails', 'Full Details')}</button>
                            </div>
                        </motion.div>
                    </motion.div>
                )}

                {/* 14. Smart Assignment Suggestions Modal */}
                {assigningTicket && (
                    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                        className="fixed inset-0 bg-black/80 backdrop-blur-md z-50 flex items-center justify-center p-4"
                        onClick={e => e.target === e.currentTarget && setAssigningTicket(null)}>
                        <motion.div initial={{ scale: 0.95 }} animate={{ scale: 1 }} className="w-full max-w-md rounded-3xl border border-border bg-card p-6 space-y-4 shadow-2xl">
                            <div className="flex items-center justify-between border-b border-border pb-3">
                                <div>
                                    <span className="text-[10px] font-black uppercase text-amber-500">{t('technician.smartTechDispatch', 'Smart Tech Dispatch')}</span>
                                    <h3 className="text-base font-black text-foreground">{t('technician.assignSpecialistFor', 'Assign Specialist for')} #{String(assigningTicket._id).substring(0, 8)}</h3>
                                </div>
                                <button onClick={() => setAssigningTicket(null)} className="p-2 text-muted-foreground hover:text-foreground"><X className="w-4 h-4" /></button>
                            </div>

                            <div className="space-y-2">
                                {availableTechs.length === 0 ? (
                                    <div className="text-center py-6 text-muted-foreground/60 text-xs">
                                        {t('technician.noRegisteredTechsFound', 'No registered technicians found for your properties. Go to Workforce to invite technicians.')}
                                    </div>
                                ) : (
                                    availableTechs.map(tech => (
                                        <div key={tech._id || tech.id} className="p-3.5 rounded-2xl border border-border bg-muted/20 flex items-center justify-between">
                                            <div>
                                                <h4 className="text-xs font-black text-foreground">{tech.firstName} {tech.lastName} <span className="text-amber-400 font-bold">★ {tech.technicianProfile?.rating || '5.0'}</span></h4>
                                                <p className="text-[10px] text-muted-foreground">{tech.technicianProfile?.specialties?.join(', ') || t('technician.generalMaintenance', 'General Maintenance')} {t('common.statusColon', '• Status:')} {getLocalizedStatus('technician', tech.technicianProfile?.availabilityStatus || 'available', t, tech.technicianProfile?.availabilityStatus || 'Available')}</p>
                                            </div>
                                            <button onClick={async () => {
                                                await maintenanceService.updateRequest(assigningTicket._id, { assignedTo: tech._id || tech.id, status: 'technician_assigned' });
                                                setAssigningTicket(null);
                                                fetchDashboardData();
                                            }} className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white font-bold text-xs hover:bg-emerald-500 transition-all cursor-pointer">
                                                {t('technician.assign', 'Assign')}
                                            </button>
                                        </div>
                                    ))
                                )}
                            </div>
                        </motion.div>
                    </motion.div>
                )}
            </AnimatePresence>
        </div>
    );
}
