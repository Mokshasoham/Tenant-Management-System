import React, { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate, useLocation, useSearchParams } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { propertyService, bookingService, visitService, offerService } from '../services/api';
import { Helmet } from 'react-helmet-async';
import useAuthStore from '../context/authStore';
import {
    MapPin, IndianRupee, Bed, Bath, Square,
    ArrowLeft, Shield, CheckCircle2, Star,
    Calendar, User, Home, Building2, Zap,
    Wifi, Car, Droplets, Wind, Info, MessageSquare,
    ChevronLeft, ChevronRight, ArrowRight, Wallet, Hammer, Video, XCircle, AlertTriangle,
    Loader2, X, ShieldCheck, Check, Maximize2, Minimize2,
    Edit2, Trash2, Users, Wrench, Phone, Mail, Scale, Heart,
    Lock, Navigation, Compass, ExternalLink, Clock, Store, Utensils, Handshake, Sparkles
} from 'lucide-react';
import { cn } from '../utils/cn';
import { getDisplayStatus, resolveMediaUrl, DEFAULT_PLACEHOLDER_SVG } from '../utils/propertyHelper';
import RazorpayPayment from '../components/RazorpayPayment';
import PropertyModal from '../components/PropertyModal';
import MaintenanceTermsModal from '../components/MaintenanceTermsModal';
import TenantLeaseLimitModal from '../components/subscription/TenantLeaseLimitModal';
import NearbyPlacesSection from '../components/property/NearbyPlacesSection';
import TopNearbyPlacesCTA from '../components/property/TopNearbyPlacesCTA';
import NearbyPropertiesSection from '../components/property/NearbyPropertiesSection';
import SimilarPropertiesSection from '../components/property/SimilarPropertiesSection';
import TenantRatingsAndReviews from '../components/property/TenantRatingsAndReviews';
import { calculateLeaseDuration, formatDateRange, formatDateSingle } from '../utils/dateDurationHelper';
import { useLanguage } from '../context/LanguageContext';



import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

const AMENITY_ICONS = {
    'Parking': Car,
    'Wifi': Wifi,
    'Pool': Droplets,
    'Gym': Shield,
    'Laundry': Wind,
    'AC': Zap,
    'Furnished': Home,
    'Maintenance': Hammer
};

function PropertyDetailMap({ location, name, address, city }) {
    const mapRef = React.useRef(null);
    const mapInstanceRef = React.useRef(null);

    React.useEffect(() => {
        if (!location || !location.lat || !location.lng) return;
        const lat = Number(location.lat);
        const lng = Number(location.lng);
        if (isNaN(lat) || isNaN(lng)) return;

        // Clean up previous instance if exists
        if (mapInstanceRef.current) {
            try {
                mapInstanceRef.current.remove();
            } catch (e) {
                // Ignore cleanup errors
            }
            mapInstanceRef.current = null;
        }

        if (!mapRef.current) return;

        // Reset Leaflet internal container tracking ID
        if (mapRef.current._leaflet_id) {
            delete mapRef.current._leaflet_id;
        }

        try {
            const map = L.map(mapRef.current, {
                scrollWheelZoom: false
            }).setView([lat, lng], 14);

            L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
                attribution: '&copy; OpenStreetMap contributors'
            }).addTo(map);

            L.marker([lat, lng]).addTo(map)
                .bindPopup(`<b>${name || 'Property'}</b><br/>${address || ''}, ${city || ''}`);

            mapInstanceRef.current = map;
        } catch (err) {
            console.warn('Map initialization skipped:', err);
        }

        return () => {
            if (mapInstanceRef.current) {
                try {
                    mapInstanceRef.current.remove();
                } catch (e) {
                    // Ignore cleanup errors
                }
                mapInstanceRef.current = null;
            }
        };
    }, [location?.lat, location?.lng, name, address, city]);

    if (!location || !location.lat || !location.lng) {
        return (
            <div className="p-8 rounded-3xl bg-muted/40 border border-dashed border-border text-center text-xs text-muted-foreground font-bold">
                📍 Location Map Unavailable
            </div>
        );
    }

    return (
        <div className="h-64 rounded-3xl overflow-hidden border border-border shadow-inner relative z-0">
            <div ref={mapRef} className="w-full h-full" />
        </div>
    );
}

export default function PropertyDetailsPage() {
    const { t, formatCurrency, formatDate } = useLanguage();
    const { id } = useParams();
    const navigate = useNavigate();
    const location = useLocation();
    const user = useAuthStore((state) => state.user);
    const isManager = ['manager', 'admin'].includes(user?.role);
    const [showEditModal, setShowEditModal] = useState(false);

    const [property, setProperty] = useState(null);
    const [similarProperties, setSimilarProperties] = useState([]);
    const [loading, setLoading] = useState(true);
    const [activeImage, setActiveImage] = useState(0);
    const [galleryDirection, setGalleryDirection] = useState(0);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [mediaLoadErrors, setMediaLoadErrors] = useState({});

    const galleryHeroRef = useRef(null);
    const lightboxHeroRef = useRef(null);
    const thumbnailItemRefs = useRef({});
    const fsThumbnailRefs = useRef({});
    const touchStartX = useRef(null);
    const touchStartY = useRef(null);
    const wheelDeltaAccumulator = useRef(0);
    const isWheelCoolingDown = useRef(false);
    const wheelTimeoutRef = useRef(null);

    // Save & Info state
    const [isSaved, setIsSaved] = useState(false);
    const [savingState, setSavingState] = useState(false);
    const [savedPropertyIds, setSavedPropertyIds] = useState(new Set());
    const [compareList, setCompareList] = useState([]);
    const comparePropertyIds = React.useMemo(() => new Set(compareList.map(p => String(p._id || p.id))), [compareList]);
    const [toastMessage, setToastMessage] = useState(null);
    const [showInfoDrawer, setShowInfoDrawer] = useState(false);

    const [existingBooking, setExistingBooking] = useState(null);
    const [bookingLoading, setBookingLoading] = useState(false);
    const [showRazorpay, setShowRazorpay] = useState(false);
    const [bookingSuccess, setBookingSuccess] = useState(false);
    const [bookingError, setBookingError] = useState('');

    // Maintenance Add-On Selection & Terms State
    const [includeMaintenance, setIncludeMaintenance] = useState(false);
    const [maintenanceTermsAccepted, setMaintenanceTermsAccepted] = useState(false);
    const [showMaintenanceTermsModal, setShowMaintenanceTermsModal] = useState(false);
    const [showLeaseLimitModal, setShowLeaseLimitModal] = useState(false);
    const [maintenanceConfig, setMaintenanceConfig] = useState({ fee: 500, frequency: 'monthly', version: '1.0' });

    // Approval-Gated Navigation State
    const [navStatus, setNavStatus] = useState({
        loading: true,
        authorized: false,
        status: 'locked',
        reason: null,
        label: 'Directions Locked',
        message: 'Request a visit or book this property to unlock navigation.',
        data: null
    });

    const fetchNavigationStatus = React.useCallback(async (propId) => {
        if (!propId) return;
        const activeUser = useAuthStore.getState().user;
        if (!activeUser) {
            setNavStatus({
                loading: false,
                authorized: false,
                status: 'locked',
                reason: null,
                label: 'Directions Locked',
                message: 'Request a visit or book this property to unlock navigation.',
                data: null
            });
            return;
        }

        try {
            setNavStatus(prev => ({ ...prev, loading: true }));
            const res = await propertyService.getPropertyNavigation(propId);
            const resData = res?.data || res;
            if (resData?.authorized) {
                setNavStatus({
                    loading: false,
                    authorized: true,
                    status: 'unlocked',
                    reason: resData.reason,
                    label: resData.label || 'Navigation Available',
                    message: 'Your request is approved. Live turn-by-turn directions are available.',
                    data: resData.data
                });
            } else {
                setNavStatus({
                    loading: false,
                    authorized: false,
                    status: resData?.status || 'locked',
                    reason: null,
                    label: resData?.status === 'pending_approval' ? 'Awaiting Manager Approval' : (resData?.status === 'rejected' ? 'Navigation Unavailable' : 'Directions Locked'),
                    message: resData?.message || 'Request a visit or book this property to unlock navigation.',
                    data: null
                });
            }
        } catch (err) {
            const errData = err.response?.data;
            const lockStatus = errData?.status || 'locked';
            const lockLabel = lockStatus === 'pending_approval' ? 'Awaiting Manager Approval' : (lockStatus === 'rejected' ? 'Navigation Unavailable' : 'Directions Locked');
            setNavStatus({
                loading: false,
                authorized: false,
                status: lockStatus,
                reason: null,
                label: lockLabel,
                message: errData?.message || 'Request a visit or book this property to unlock navigation.',
                data: null
            });
        }
    }, []);

    useEffect(() => {
        (async () => {
            try {
                const { platformService } = await import('../services/api');
                const res = await platformService.getPublicConfig();
                const data = res?.data || res;
                if (data) {
                    setMaintenanceConfig({
                        fee: data.maintenanceFee !== undefined ? data.maintenanceFee : 500,
                        frequency: data.maintenanceFeeFrequency || 'monthly',
                        version: data.maintenanceTermsVersion || '1.0'
                    });
                }
            } catch (e) {
                // fallback defaults
            }
        })();
    }, []);

    const [searchParams] = useSearchParams();
    const [activeBookingTab, setActiveBookingTab] = useState(
        (location.state?.activeBookingTab) ||
        (new URLSearchParams(window.location.search).get('action') === 'visit' ? 'visit' : 'book')
    );

    useEffect(() => {
        if (searchParams.get('action') === 'visit' || searchParams.get('tab') === 'visit') {
            setActiveBookingTab('visit');
            const timer = setTimeout(() => {
                const card = document.getElementById('booking-card');
                if (card) {
                    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
            }, 350);
            return () => clearTimeout(timer);
        }
    }, [searchParams]);
    const [visitDate, setVisitDate] = useState(new Date().toISOString().split('T')[0]);
    const [visitSlot, setVisitSlot] = useState('10:00 AM - 11:00 AM');
    const [visitLoading, setVisitLoading] = useState(false);
    const [visitSuccess, setVisitSuccess] = useState(false);
    const [visitError, setVisitError] = useState('');
    const [existingVisit, setExistingVisit] = useState(null);
    const [rescheduleResponding, setRescheduleResponding] = useState(false);
    const [rescheduleResponseError, setRescheduleResponseError] = useState('');

    const isSlotInPastForDate = (dateStr, slotStr) => {
        if (!dateStr || !slotStr) return false;
        const now = new Date();
        const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        if (dateStr < todayStr) return true;
        if (dateStr > todayStr) return false;
        const startPart = slotStr.split('-')[0]?.trim();
        if (!startPart) return false;
        const [time, meridiem] = startPart.split(' ');
        let [hours, minutes] = time.split(':').map(Number);
        if (meridiem === 'PM' && hours !== 12) hours += 12;
        if (meridiem === 'AM' && hours === 12) hours = 0;
        const slotDate = new Date();
        slotDate.setHours(hours, minutes, 0, 0);
        return now.getTime() >= slotDate.getTime();
    };

    // Private Rent Negotiation States
    const [showNegotiationModal, setShowNegotiationModal] = useState(Boolean(location.state?.openNegotiation));
    const [offerRent, setOfferRent] = useState('');
    const [offerStartDate, setOfferStartDate] = useState('');
    const [offerEndDate, setOfferEndDate] = useState('');
    const [offerMessage, setOfferMessage] = useState('');
    const [offerLoading, setOfferLoading] = useState(false);
    const [offerSuccess, setOfferSuccess] = useState(false);
    const [offerError, setOfferError] = useState('');

    useEffect(() => {
        if (location.state?.openNegotiation) {
            setShowNegotiationModal(true);
        }
    }, [location.state]);

    const handleProposeOffer = async (e) => {
        e.preventDefault();
        if (!user) {
            navigate('/login', { state: { from: `/properties/${id}` } });
            return;
        }
        const rentNum = Number(offerRent);
        if (!rentNum || rentNum <= 0) {
            setOfferError('Please enter a valid monthly offer amount.');
            return;
        }
        if (!offerStartDate || !offerEndDate) {
            setOfferError('Please select both start date and end date for the lease period.');
            return;
        }
        if (new Date(offerEndDate) <= new Date(offerStartDate)) {
            setOfferError('Lease end date must be after the start date.');
            return;
        }
        setOfferLoading(true);
        setOfferError('');
        try {
            const dur = calculateLeaseDuration(offerStartDate, offerEndDate);
            await offerService.createOffer({
                propertyId: id,
                offerAmount: rentNum,
                startDate: offerStartDate,
                endDate: offerEndDate,
                leasePeriod: dur?.text || '12 months',
                message: offerMessage,
                maintenanceIncluded: Boolean(includeMaintenance)
            });
            setOfferSuccess(true);
            setTimeout(() => {
                setShowNegotiationModal(false);
                setOfferSuccess(false);
                fetchProperty();
            }, 1200);
        } catch (err) {
            const errMsg = err?.response?.data?.message || err?.message || err?.error?.message || 'Failed to submit offer.';
            setOfferError(errMsg);
        } finally {
            setOfferLoading(false);
        }
    };

    // Feedback review states
    const [feedbackRating, setFeedbackRating] = useState(5);
    const [feedbackCondition, setFeedbackCondition] = useState(5);
    const [feedbackManager, setFeedbackManager] = useState(5);
    const [feedbackCleanliness, setFeedbackCleanliness] = useState(5);
    const [feedbackLocation, setFeedbackLocation] = useState(5);
    const [feedbackComments, setFeedbackComments] = useState('');
    const [feedbackRecommend, setFeedbackRecommend] = useState(true);
    const [feedbackSubmitting, setFeedbackSubmitting] = useState(false);

    const getLocalFormattedDate = (d) => {
        const year = d.getFullYear();
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    };

    // Initialize date locks with 7-day lead time rule
    const getSevenDaysOutStr = () => {
        const d = new Date();
        d.setDate(d.getDate() + 7);
        return getLocalFormattedDate(d);
    };
    const getOneMonthSevenDaysOutStr = () => {
        const d = new Date();
        d.setDate(d.getDate() + 7);
        d.setMonth(d.getMonth() + 1);
        return getLocalFormattedDate(d);
    };

    const [startDate, setStartDate] = useState(getSevenDaysOutStr());
    const [endDate, setEndDate] = useState(getOneMonthSevenDaysOutStr());

    // Keyboard Escape listener for closing Info Drawer
    useEffect(() => {
        const handleKeyDown = (e) => {
            if (e.key === 'Escape') setShowInfoDrawer(false);
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, []);

    const fetchProperty = React.useCallback(async () => {
        try {
            const res = await propertyService.getPropertyById(id);
            const prop = res.data;
            setProperty(prop);

            // Initial saved state from MongoDB for all saved properties
            const activeUser = useAuthStore.getState().user;
            if (activeUser) {
                try {
                    const savedRes = await propertyService.getAllProperties({ savedOnly: true, limit: 100 });
                    const savedList = savedRes?.data?.data || savedRes?.data || [];
                    if (Array.isArray(savedList)) {
                        const savedSet = new Set(savedList.map(p => String(p._id || p.id)));
                        if (prop?._id && savedSet.has(String(prop._id))) {
                            setIsSaved(true);
                        } else if (prop) {
                            const userId = activeUser._id || activeUser.id;
                            const savedInProp = Array.isArray(prop.savedBy) && prop.savedBy.some(sId => String(sId._id || sId) === String(userId));
                            if (savedInProp) {
                                savedSet.add(String(prop._id));
                                setIsSaved(true);
                            }
                        }
                        setSavedPropertyIds(savedSet);
                    }
                } catch (err) {
                    console.log('Failed to fetch saved properties set:', err);
                }
            }

            if (prop?.privateDeal) {
                const dealStart = prop.privateDeal.agreedStartDate || prop.privateDeal.startDate;
                const dealEnd = prop.privateDeal.agreedEndDate || prop.privateDeal.endDate;
                if (dealStart) setStartDate(typeof dealStart === 'string' ? dealStart.split('T')[0] : getLocalFormattedDate(new Date(dealStart)));
                if (dealEnd) setEndDate(typeof dealEnd === 'string' ? dealEnd.split('T')[0] : getLocalFormattedDate(new Date(dealEnd)));
                setIncludeMaintenance(Boolean(prop.privateDeal.maintenanceIncluded));
                if (prop.privateDeal.maintenanceIncluded) {
                    setMaintenanceTermsAccepted(true);
                }
            } else {
                const activeLease = prop?.leases?.find(l => l && l.status === 'active');
                if (activeLease && new Date(activeLease.endDate) > new Date()) {
                    let nextAvail = new Date(new Date(activeLease.endDate).getTime() + 24 * 60 * 60 * 1000);
                    const sevenDaysOut = new Date();
                    sevenDaysOut.setDate(sevenDaysOut.getDate() + 7);
                    if (nextAvail < sevenDaysOut) {
                        nextAvail = sevenDaysOut;
                    }
                    setStartDate(getLocalFormattedDate(nextAvail));
                    const end = new Date(nextAvail);
                    end.setMonth(end.getMonth() + 1);
                    setEndDate(getLocalFormattedDate(end));
                }
            }

            // Fetch similar properties
            const similarRes = await propertyService.getSimilarProperties(id);
            setSimilarProperties(similarRes.data);

            // Check for existing booking — compare as strings to handle both ObjectId and plain string forms
            try {
                const myBookings = await bookingService.getMyBookings({ propertyId: id, limit: 100 });
                const current = myBookings.data.find(b => {
                    const propId = String(b.property?._id || b.property || '');
                    const matchesProp = propId === String(id);
                    // Match pending or approved bookings that haven't been paid yet
                    const isEligible = (b.status === 'pending' || b.status === 'approved') && b.paymentStatus !== 'paid';
                    return matchesProp && isEligible;
                });
                console.log('[PropertyDetails] existingBooking lookup result:', current ? { _id: current._id, status: current.status, paymentStatus: current.paymentStatus } : 'none');
                setExistingBooking(current || null);
            } catch (err) {
                console.log('User not logged in or failed to fetch bookings:', err?.message || err);
            }

            // Check for existing visit request
            try {
                const myVisitsRes = await visitService.getMyVisits();
                const visitsList = Array.isArray(myVisitsRes.data?.data)
                    ? myVisitsRes.data.data
                    : (Array.isArray(myVisitsRes.data) ? myVisitsRes.data : []);
                const matchingVisits = visitsList
                    .filter(v => (v.property?._id || v.property) === id)
                    .sort((a, b) => new Date(b.createdAt || b.visitDate) - new Date(a.createdAt || a.visitDate));

                const activeVisit = matchingVisits.find(v => ['pending', 'reschedule_pending'].includes(v.status) || (v.status === 'approved' && !v.isExpired))
                    || matchingVisits.find(v => v.status === 'approved' && v.isExpired)
                    || matchingVisits.find(v => v.status === 'completed' && (!v.feedback || !v.feedback.submittedAt))
                    || null;

                setExistingVisit(activeVisit);
            } catch (err) {
                console.log('User not logged in or failed to fetch visits');
            }
        } catch (e) {
            console.error(e);
        } finally {
            setLoading(false);
        }
    }, [id]);

    useEffect(() => {
        fetchProperty();
    }, [fetchProperty]);

    useEffect(() => {
        if (id) {
            fetchNavigationStatus(id);
        }
    }, [id, existingBooking, existingVisit, fetchNavigationStatus]);

    const inFlightSavesRef = useRef(new Set());

    const handleToggleSave = async () => {
        if (!user) {
            navigate('/login', { state: { from: `/properties/${id}` } });
            return;
        }
        const strId = String(id);
        if (inFlightSavesRef.current.has(strId)) return;
        inFlightSavesRef.current.add(strId);

        const wasSaved = isSaved || savedPropertyIds.has(strId);
        const willBeSaved = !wasSaved;

        // Instant optimistic toggle
        setIsSaved(willBeSaved);
        setSavedPropertyIds(prev => {
            const next = new Set(prev);
            if (willBeSaved) next.add(strId);
            else next.delete(strId);
            return next;
        });

        setToastMessage({
            type: 'success',
            text: willBeSaved ? '★ Property saved to your favorites' : '☆ Property removed from saved properties'
        });

        try {
            const res = await propertyService.saveProperty(strId);
            const serverSaved = res.data?.saved;
            if (typeof serverSaved === 'boolean' && serverSaved !== willBeSaved) {
                setIsSaved(serverSaved);
                setSavedPropertyIds(prev => {
                    const next = new Set(prev);
                    if (serverSaved) next.add(strId);
                    else next.delete(strId);
                    return next;
                });
            }
        } catch (err) {
            console.error('Save property error:', err);
            // Rollback on error
            setIsSaved(wasSaved);
            setSavedPropertyIds(prev => {
                const next = new Set(prev);
                if (wasSaved) next.add(strId);
                else next.delete(strId);
                return next;
            });
            setToastMessage({
                type: 'error',
                text: 'Unable to save property. Please try again.'
            });
        } finally {
            inFlightSavesRef.current.delete(strId);
            setTimeout(() => setToastMessage(null), 3000);
        }
    };

    const handleSaveItem = async (propId) => {
        if (!propId) return;
        const strId = String(propId);

        const activeUser = useAuthStore.getState().user;
        if (!activeUser) {
            navigate('/login', { state: { from: `/properties/${id}` } });
            return;
        }

        // Deduplicate in-flight clicks on the same card
        if (inFlightSavesRef.current.has(strId)) return;
        inFlightSavesRef.current.add(strId);

        const wasSaved = savedPropertyIds.has(strId);
        const willBeSaved = !wasSaved;

        // 1. Instant optimistic update
        setSavedPropertyIds(prev => {
            const next = new Set(prev);
            if (willBeSaved) next.add(strId);
            else next.delete(strId);
            return next;
        });

        if (strId === String(id)) {
            setIsSaved(willBeSaved);
        }

        setToastMessage({
            type: 'success',
            text: willBeSaved ? '★ Property saved to your favorites' : '☆ Property removed from saved properties'
        });

        try {
            // 2. Persist to MongoDB through propertyService
            const res = await propertyService.saveProperty(strId);
            const serverSaved = res?.data?.saved;
            if (typeof serverSaved === 'boolean' && serverSaved !== willBeSaved) {
                setSavedPropertyIds(prev => {
                    const next = new Set(prev);
                    if (serverSaved) next.add(strId);
                    else next.delete(strId);
                    return next;
                });
                if (strId === String(id)) {
                    setIsSaved(serverSaved);
                }
            }
        } catch (err) {
            console.error('Save item error:', err);
            // 3. Rollback on failure
            setSavedPropertyIds(prev => {
                const next = new Set(prev);
                if (wasSaved) next.add(strId);
                else next.delete(strId);
                return next;
            });
            if (strId === String(id)) {
                setIsSaved(wasSaved);
            }
            setToastMessage({
                type: 'error',
                text: 'Unable to update saved property. Please try again.'
            });
        } finally {
            inFlightSavesRef.current.delete(strId);
            setTimeout(() => setToastMessage(null), 3000);
        }
    };

    const handleToggleCompare = (prop) => {
        if (!prop?._id) return;
        const propId = String(prop._id || prop.id);
        setCompareList(prev => {
            const exists = prev.some(p => String(p._id || p.id) === propId);
            if (exists) {
                setToastMessage({ type: 'info', text: `Removed ${prop.name} from comparison` });
                return prev.filter(p => String(p._id || p.id) !== propId);
            }
            if (prev.length >= 4) {
                setToastMessage({ type: 'error', text: 'You can compare up to 4 properties' });
                return prev;
            }
            setToastMessage({ type: 'success', text: `Added ${prop.name} to comparison` });
            return [...prev, prop];
        });
        setTimeout(() => setToastMessage(null), 3000);
    };

    const handleChat = () => {
        // Navigate to messages with context
        navigate('/messages', {
            state: {
                recipientId: property.manager?._id,
                recipientName: property.manager?.firstName + ' ' + property.manager?.lastName,
                subject: `Inquiry about ${property.name}`
            }
        });
    };

    const handleBooking = async () => {
        if (!user) {
            navigate('/login', { state: { from: `/properties/${id}` } });
            return;
        }

        setBookingLoading(true);
        setBookingError('');
        try {
            const isDealMaint = property.privateDeal ? Boolean(property.privateDeal.maintenanceIncluded) : includeMaintenance;
            const termsAccepted = isDealMaint ? (property.privateDeal ? true : maintenanceTermsAccepted) : false;
            // apiClient already unwraps response.data, so res is the backend JSON body directly
            const res = await bookingService.requestBooking({
                propertyId: id,
                startDate,
                endDate,
                totalAmount: property.privateDeal?.agreedRent || property.rentAmount || 0,
                offerId: property.privateDeal?._id,
                includeMaintenance: isDealMaint,
                maintenanceIncluded: isDealMaint,
                maintenanceTermsAccepted: termsAccepted
            });
            // res = { success: true, data: booking }
            const createdBooking = res.data;
            console.log('[handleBooking] New booking request created:', createdBooking?._id, 'status:', createdBooking?.status);
            setBookingSuccess(true);
            setExistingBooking(createdBooking);
            // Free/demo bookings activate immediately; standard bookings require manager approval before payment
            fetchProperty();
        } catch (err) {
            // err from apiClient is already response.data (the backend error object)
            const statusCode = err?.statusCode || err?.error?.statusCode;
            const errMsg = err?.message || err?.error?.message || '';
            console.error('[handleBooking] error:', statusCode, errMsg);

            // 403 / Subscription limit reached
            if (statusCode === 403 && (errMsg.includes('SUBSCRIPTION_LIMIT_REACHED') || errMsg.includes('limit') || errMsg.includes('subscription') || errMsg.includes('lease'))) {
                setShowLeaseLimitModal(true);
                setBookingError('You have reached the maximum active lease limit on your current Resident plan. Please upgrade to continue.');
                return;
            }

            // 409 = existing pending/approved booking exists — find it and display state
            if (statusCode === 409 || errMsg.includes('already booked') || errMsg.includes('pending request')) {
                try {
                    const myBookings = await bookingService.getMyBookings({ propertyId: id, limit: 100 });
                    const existing = myBookings.data.find(b => {
                        const propId = String(b.property?._id || b.property || '');
                        const matchesProp = propId === String(id);
                        const isEligible = (b.status === 'pending' || b.status === 'approved') && b.paymentStatus !== 'paid';
                        return matchesProp && isEligible;
                    });
                    if (existing) {
                        console.log('[handleBooking] Found existing booking:', existing._id, 'status:', existing.status);
                        setExistingBooking(existing);
                        return;
                    }
                } catch (fetchErr) {
                    console.error('[handleBooking] Failed to re-fetch bookings:', fetchErr);
                }
            }

            setBookingError(errMsg || 'Failed to submit booking request. Please try again.');
        } finally {
            setBookingLoading(false);
        }
    };

    // Gallery media extraction
    const allMedia = property?.media || [];
    const rawVideos = property?.videos?.length ? property.videos : allMedia.filter(m => m.mediaType === 'video').map(m => m.url);
    const rawImages = property?.images?.length ? property.images : allMedia.filter(m => m.mediaType === 'image').map(m => m.url);

    const videos = rawVideos.map(resolveMediaUrl).filter(Boolean);
    const images = rawImages.map(resolveMediaUrl).filter(Boolean);

    const mediaList = [
        ...images.map((url, i) => ({ type: 'image', url, id: `img-${i}`, index: i })),
        ...videos.map((url, i) => ({ type: 'video', url, id: `vid-${i}`, index: images.length + i }))
    ];
    const totalMediaCount = mediaList.length;
    const activeMediaItem = mediaList[activeImage] || mediaList[0];

    const gallerySlideVariants = {
        enter: (dir) => ({
            x: dir > 0 ? '100%' : dir < 0 ? '-100%' : '0%',
            opacity: 0,
            scale: 0.98,
        }),
        center: {
            x: 0,
            opacity: 1,
            scale: 1,
            transition: {
                x: { type: 'spring', stiffness: 350, damping: 35 },
                opacity: { duration: 0.25 },
                scale: { duration: 0.25 }
            }
        },
        exit: (dir) => ({
            x: dir > 0 ? '-100%' : dir < 0 ? '100%' : '0%',
            opacity: 0,
            scale: 0.98,
            transition: {
                x: { type: 'spring', stiffness: 350, damping: 35 },
                opacity: { duration: 0.2 },
                scale: { duration: 0.2 }
            }
        })
    };

    const handleNextMedia = (e) => {
        if (e) e.stopPropagation();
        if (totalMediaCount <= 1) return;
        if (activeImage < totalMediaCount - 1) {
            setGalleryDirection(1);
            setActiveImage(prev => prev + 1);
        }
    };

    const handlePrevMedia = (e) => {
        if (e) e.stopPropagation();
        if (totalMediaCount <= 1) return;
        if (activeImage > 0) {
            setGalleryDirection(-1);
            setActiveImage(prev => prev - 1);
        }
    };

    const handleTouchStart = (e) => {
        touchStartX.current = e.touches[0].clientX;
        touchStartY.current = e.touches[0].clientY;
    };

    const handleTouchEnd = (e) => {
        if (touchStartX.current === null || touchStartY.current === null) return;
        const deltaX = e.changedTouches[0].clientX - touchStartX.current;
        const deltaY = e.changedTouches[0].clientY - touchStartY.current;
        if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > 40) {
            if (deltaX < 0) {
                handleNextMedia();
            } else {
                handlePrevMedia();
            }
        }
        touchStartX.current = null;
        touchStartY.current = null;
    };

    // Auto-scroll active thumbnail into view
    useEffect(() => {
        const el = thumbnailItemRefs.current[activeImage];
        if (el && typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({
                behavior: 'smooth',
                block: 'nearest',
                inline: 'center'
            });
        }
        const fsEl = fsThumbnailRefs.current[activeImage];
        if (fsEl && typeof fsEl.scrollIntoView === 'function') {
            fsEl.scrollIntoView({
                behavior: 'smooth',
                block: 'nearest',
                inline: 'center'
            });
        }
    }, [activeImage]);

    // Trackpad horizontal swipe / wheel gesture on main hero gallery
    useEffect(() => {
        const heroEl = galleryHeroRef.current;
        if (!heroEl) return;

        const handleWheel = (e) => {
            // Allow vertical scrolling to continue smoothly
            if (Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
                return;
            }

            // Dominant horizontal trackpad gesture
            if (e.cancelable) {
                e.preventDefault();
            }

            if (isWheelCoolingDown.current) return;

            wheelDeltaAccumulator.current += e.deltaX;

            if (wheelTimeoutRef.current) {
                clearTimeout(wheelTimeoutRef.current);
            }
            wheelTimeoutRef.current = setTimeout(() => {
                wheelDeltaAccumulator.current = 0;
            }, 150);

            const SWIPE_THRESHOLD = 50;

            if (wheelDeltaAccumulator.current >= SWIPE_THRESHOLD) {
                // Swipe LEFT -> NEXT
                wheelDeltaAccumulator.current = 0;
                isWheelCoolingDown.current = true;
                handleNextMedia();
                setTimeout(() => {
                    isWheelCoolingDown.current = false;
                }, 400);
            } else if (wheelDeltaAccumulator.current <= -SWIPE_THRESHOLD) {
                // Swipe RIGHT -> PREV
                wheelDeltaAccumulator.current = 0;
                isWheelCoolingDown.current = true;
                handlePrevMedia();
                setTimeout(() => {
                    isWheelCoolingDown.current = false;
                }, 400);
            }
        };

        heroEl.addEventListener('wheel', handleWheel, { passive: false });
        return () => {
            heroEl.removeEventListener('wheel', handleWheel);
            if (wheelTimeoutRef.current) clearTimeout(wheelTimeoutRef.current);
        };
    }, [activeImage, totalMediaCount]);

    // Trackpad horizontal swipe on fullscreen lightbox
    useEffect(() => {
        if (!isFullscreen) return;
        const fsEl = lightboxHeroRef.current;
        if (!fsEl) return;

        const handleWheel = (e) => {
            if (Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
                return;
            }

            if (e.cancelable) {
                e.preventDefault();
            }

            if (isWheelCoolingDown.current) return;

            wheelDeltaAccumulator.current += e.deltaX;

            if (wheelTimeoutRef.current) {
                clearTimeout(wheelTimeoutRef.current);
            }
            wheelTimeoutRef.current = setTimeout(() => {
                wheelDeltaAccumulator.current = 0;
            }, 150);

            const SWIPE_THRESHOLD = 50;

            if (wheelDeltaAccumulator.current >= SWIPE_THRESHOLD) {
                wheelDeltaAccumulator.current = 0;
                isWheelCoolingDown.current = true;
                handleNextMedia();
                setTimeout(() => {
                    isWheelCoolingDown.current = false;
                }, 400);
            } else if (wheelDeltaAccumulator.current <= -SWIPE_THRESHOLD) {
                wheelDeltaAccumulator.current = 0;
                isWheelCoolingDown.current = true;
                handlePrevMedia();
                setTimeout(() => {
                    isWheelCoolingDown.current = false;
                }, 400);
            }
        };

        fsEl.addEventListener('wheel', handleWheel, { passive: false });
        return () => {
            fsEl.removeEventListener('wheel', handleWheel);
        };
    }, [isFullscreen, activeImage, totalMediaCount]);

    // Keyboard Arrow navigation & Escape listener
    useEffect(() => {
        const handleKeyDown = (e) => {
            if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
            if (e.key === 'ArrowLeft') {
                handlePrevMedia();
            } else if (e.key === 'ArrowRight') {
                handleNextMedia();
            } else if (e.key === 'Escape' && isFullscreen) {
                setIsFullscreen(false);
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [activeImage, totalMediaCount, isFullscreen]);

    const handleExploreNearbyClick = () => {
        window.dispatchEvent(new CustomEvent('open-nearby-places'));
        const target = document.getElementById('explore-nearby-places');
        if (target) {
            target.scrollIntoView({ behavior: 'smooth', block: 'start' });
            target.classList.add('ring-1', 'ring-emerald-500/40');
            setTimeout(() => {
                target.classList.remove('ring-1', 'ring-emerald-500/40');
            }, 1200);
        }
    };

    if (loading) return (
        <div className="flex items-center justify-center min-h-[60vh]">
            <div className="w-12 h-12 border-4 border-primary/20 border-t-primary rounded-full animate-spin" />
        </div>
    );

    if (!property) return (
        <div className="max-w-md mx-auto my-20 p-8 rounded-[2.5rem] bg-card/60 backdrop-blur-sm border border-border/80 text-center space-y-5 shadow-2xl">
            <div className="w-16 h-16 rounded-3xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center mx-auto text-rose-400">
                <AlertTriangle className="w-8 h-8" />
            </div>
            <h2 className="text-xl font-black text-foreground">{t('properties.recordNoLongerAvailable', 'This record is no longer available')}</h2>
            <p className="text-xs text-muted-foreground leading-relaxed">
                {t('properties.propertyNotFoundDesc', 'The property you are trying to view does not exist or has been removed.')}
            </p>
            <div className="flex gap-3 justify-center pt-2">
                <button
                    onClick={() => navigate('/browse')}
                    className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-black uppercase tracking-wider transition-all"
                >
                    {t('properties.viewListings', 'View Listings')}
                </button>
                <button
                    onClick={() => navigate('/dashboard')}
                    className="px-4 py-2.5 rounded-xl bg-white/5 border border-white/10 text-foreground text-xs font-black uppercase tracking-wider transition-all hover:bg-white/10"
                >
                    {t('properties.dashboard', 'Dashboard')}
                </button>
            </div>
        </div>
    );

    const activeLease = property?.activeLease || property?.leases?.find(l => l && l.status === 'active');
    const sevenDaysOut = new Date();
    sevenDaysOut.setDate(sevenDaysOut.getDate() + 7);
    const minAvailableDate = activeLease && new Date(activeLease.endDate) > sevenDaysOut
        ? getLocalFormattedDate(new Date(new Date(activeLease.endDate).getTime() + 24 * 60 * 60 * 1000))
        : getLocalFormattedDate(sevenDaysOut);

    const displayStatus = getDisplayStatus(property);
    const isSoldOut = displayStatus === 'Sold Out';
    const isUnderMaintenance = displayStatus === 'Under Maintenance';
    const isNotBookable = isSoldOut || isUnderMaintenance;

    return (
        <div className="space-y-8 pb-20">
            <Helmet>
                <title>{property.seo?.title || property.name} - Tenant Management</title>
                <meta name="description" content={property.seo?.description || property.description?.substring(0, 160)} />
                <meta name="keywords" content={property.seo?.keywords || property.tags?.join(', ')} />
                {/* OpenGraph */}
                <meta property="og:title" content={property.openGraph?.title || property.name} />
                <meta property="og:description" content={property.openGraph?.description || property.description?.substring(0, 160)} />
                <meta property="og:image" content={property.openGraph?.image || property.images?.[0]} />
                <meta property="og:type" content="website" />
            </Helmet>

            {/* Nav & Back */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                    <button
                        onClick={() => navigate(isManager ? '/properties' : '/browse')}
                        className="group flex items-center gap-2 px-4 py-2 rounded-xl bg-muted border border-border text-muted-foreground hover:text-foreground transition-all font-bold shadow-sm cursor-pointer"
                    >
                        <ArrowLeft className="w-4 h-4 group-hover:-translate-x-1 transition-transform" />
                        {isManager ? t('properties.backToProperties', '← Back to Properties') : t('properties.backToListings', 'Back to listings')}
                    </button>
                    {isManager && (
                        <div className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/20 text-emerald-600 dark:text-emerald-400 text-xs font-black uppercase tracking-wider">
                            <ShieldCheck className="w-3.5 h-3.5" />
                            {t('properties.propertyOperations', 'Property Operations')}
                        </div>
                    )}
                </div>

                <div className="flex items-center gap-3">
                    {isManager ? (
                        <>
                            <button
                                onClick={() => setShowEditModal(true)}
                                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs uppercase tracking-wider transition-all shadow-md shadow-emerald-500/20 active:scale-95 cursor-pointer"
                            >
                                <Edit2 className="w-3.5 h-3.5" />
                                {t('properties.editProperty', 'Edit Property')}
                            </button>
                            <button
                                onClick={async () => {
                                    if (!window.confirm(t('properties.deleteConfirm', 'Are you sure you want to delete this property? This action cannot be undone.'))) return;
                                    try {
                                        await propertyService.deleteProperty(id);
                                        navigate('/properties');
                                    } catch (err) {
                                        console.error('Delete error:', err);
                                        alert(t('properties.failedToDelete', 'Failed to delete property'));
                                    }
                                }}
                                className="p-2.5 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-500 border border-rose-500/20 transition-all text-xs font-bold active:scale-95 cursor-pointer"
                                title={t('properties.deleteProperty', 'Delete Property')}
                            >
                                <Trash2 className="w-4 h-4" />
                            </button>
                        </>
                    ) : (
                        <button
                            onClick={handleToggleSave}
                            disabled={savingState}
                            className={cn(
                                "p-2.5 rounded-xl border transition-all shadow-sm flex items-center justify-center cursor-pointer active:scale-95",
                                savingState && "opacity-70 cursor-wait",
                                isSaved
                                    ? "bg-amber-500/10 border-amber-500/30 text-amber-500 hover:bg-amber-500/20 shadow-amber-500/10"
                                    : "bg-muted border-border text-muted-foreground hover:text-foreground hover:border-amber-500/40"
                            )}
                            title={isSaved ? t('properties.removeFromSaved', 'Remove from saved properties') : t('properties.saveProperty', 'Save property')}
                        >
                            {savingState ? (
                                <Loader2 className="w-5 h-5 animate-spin text-amber-500" />
                            ) : (
                                <Star className={cn("w-5 h-5 transition-transform hover:scale-110", isSaved && "fill-amber-400 text-amber-400")} />
                            )}
                        </button>
                    )}
                    <button
                        onClick={() => setShowInfoDrawer(true)}
                        className="p-2.5 rounded-xl bg-muted border border-border text-muted-foreground hover:text-foreground hover:border-indigo-500/40 transition-all shadow-sm cursor-pointer active:scale-95"
                        title={t('properties.viewDetailedInfo', 'View detailed property information')}
                    >
                        <Info className="w-5 h-5 text-indigo-400" />
                    </button>
                </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
                {/* Left Column: Media & Specs */}
                <div className="lg:col-span-2 space-y-8">
                    {/* Image & Video Gallery */}
                    <div className="space-y-4">
                        {/* Main Hero Container */}
                        <div
                            ref={galleryHeroRef}
                            className="aspect-video rounded-[2.5rem] bg-slate-950 border border-border overflow-hidden relative shadow-2xl shadow-primary/5 transition-colors group select-none touch-pan-y"
                            onTouchStart={handleTouchStart}
                            onTouchEnd={handleTouchEnd}
                        >
                            {/* Animated Media Transition Stage */}
                            <div className="w-full h-full relative overflow-hidden">
                                <AnimatePresence initial={false} custom={galleryDirection} mode="popLayout">
                                    {activeMediaItem ? (
                                        <motion.div
                                            key={activeMediaItem.id}
                                            custom={galleryDirection}
                                            variants={gallerySlideVariants}
                                            initial="enter"
                                            animate="center"
                                            exit="exit"
                                            className="w-full h-full absolute inset-0 cursor-pointer flex items-center justify-center bg-black"
                                            onClick={() => {
                                                if (activeMediaItem.type !== 'video') {
                                                    setIsFullscreen(true);
                                                }
                                            }}
                                        >
                                            {activeMediaItem.type === 'video' ? (
                                                <div className="w-full h-full bg-black flex items-center justify-center" onClick={(e) => e.stopPropagation()}>
                                                    <video controls autoPlay className="w-full h-full object-contain bg-black">
                                                        <source src={activeMediaItem.url} />
                                                        {t('properties.videoNotSupported', 'Your browser does not support html video player.')}
                                                    </video>
                                                </div>
                                            ) : (
                                                <img
                                                    src={activeMediaItem.url}
                                                    className="w-full h-full object-cover"
                                                    alt={property.name}
                                                    onError={(e) => {
                                                        e.target.onerror = null;
                                                        e.target.src = DEFAULT_PLACEHOLDER_SVG;
                                                        setMediaLoadErrors(p => ({ ...p, [activeMediaItem.url]: true }));
                                                    }}
                                                />
                                            )}
                                        </motion.div>
                                    ) : (
                                        <div className="w-full h-full flex flex-col items-center justify-center bg-slate-900 text-slate-400 gap-3 p-6">
                                            <Building2 className="w-16 h-16 text-slate-600" />
                                            <span className="text-xs font-black uppercase tracking-widest text-slate-400">{t('properties.mediaUnavailable', 'Media Content Unavailable')}</span>
                                        </div>
                                    )}
                                </AnimatePresence>
                            </div>

                            {/* Ambient Gradient Overlays for Controls */}
                            <div className="absolute inset-0 pointer-events-none bg-gradient-to-t from-black/50 via-transparent to-black/30" />

                            {/* Navigation Arrows */}
                            {totalMediaCount > 1 && (
                                <>
                                    <button
                                        type="button"
                                        aria-label={t('properties.prevImage', 'Previous image')}
                                        onClick={handlePrevMedia}
                                        disabled={activeImage === 0}
                                        className={cn(
                                            "absolute left-4 top-1/2 -translate-y-1/2 z-20 w-11 h-11 rounded-full flex items-center justify-center transition-all duration-200 backdrop-blur-md shadow-2xl",
                                            "bg-black/50 hover:bg-black/80 text-white border border-white/20 hover:border-white/40 hover:scale-105 active:scale-95",
                                            activeImage === 0 ? "opacity-30 cursor-not-allowed pointer-events-none" : "opacity-90 hover:opacity-100 cursor-pointer"
                                        )}
                                    >
                                        <ChevronLeft className="w-6 h-6" />
                                    </button>

                                    <button
                                        type="button"
                                        aria-label={t('properties.nextImage', 'Next image')}
                                        onClick={handleNextMedia}
                                        disabled={activeImage === totalMediaCount - 1}
                                        className={cn(
                                            "absolute right-4 top-1/2 -translate-y-1/2 z-20 w-11 h-11 rounded-full flex items-center justify-center transition-all duration-200 backdrop-blur-md shadow-2xl",
                                            "bg-black/50 hover:bg-black/80 text-white border border-white/20 hover:border-white/40 hover:scale-105 active:scale-95",
                                            activeImage === totalMediaCount - 1 ? "opacity-30 cursor-not-allowed pointer-events-none" : "opacity-90 hover:opacity-100 cursor-pointer"
                                        )}
                                    >
                                        <ChevronRight className="w-6 h-6" />
                                    </button>
                                </>
                            )}

                            {/* Top-Right Fullscreen Expand Button */}
                            {activeMediaItem && activeMediaItem.type !== 'video' && (
                                <button
                                    type="button"
                                    aria-label={t('properties.viewFullscreen', 'View Fullscreen')}
                                    onClick={(e) => { e.stopPropagation(); setIsFullscreen(true); }}
                                    className="absolute top-4 right-4 z-20 p-2.5 rounded-2xl bg-black/50 hover:bg-black/80 text-white border border-white/20 hover:border-white/40 backdrop-blur-md transition-all duration-200 hover:scale-105 active:scale-95 shadow-xl cursor-pointer"
                                >
                                    <Maximize2 className="w-4 h-4" />
                                </button>
                            )}

                            {/* Bottom-Right Glass Counter Pill */}
                            {totalMediaCount > 0 && (
                                <div className="absolute bottom-4 right-4 z-20 px-3.5 py-1.5 rounded-full bg-black/60 backdrop-blur-md border border-white/15 text-white text-[11px] font-black tracking-widest shadow-2xl flex items-center gap-1.5 pointer-events-none">
                                    <span>{String(activeImage + 1).padStart(2, '0')}</span>
                                    <span className="opacity-40">/</span>
                                    <span className="opacity-70">{String(totalMediaCount).padStart(2, '0')}</span>
                                </div>
                            )}
                        </div>

                        {/* Horizontal Thumbnails Carousel */}
                        <div className="flex gap-3 overflow-x-auto pb-2 pt-1 scroll-smooth select-none">
                            {mediaList.map((item, i) => (
                                <button
                                    key={item.id}
                                    ref={el => { thumbnailItemRefs.current[i] = el; }}
                                    type="button"
                                    aria-label={t('properties.selectMediaN', 'Select media {n}', { n: i + 1 })}
                                    onClick={() => {
                                        setGalleryDirection(i > activeImage ? 1 : -1);
                                        setActiveImage(i);
                                    }}
                                    className={cn(
                                        "w-20 h-20 rounded-2xl flex-shrink-0 border-2 transition-all duration-200 p-0.5 overflow-hidden cursor-pointer relative",
                                        activeImage === i
                                            ? "border-primary ring-2 ring-primary/40 scale-[1.04] shadow-lg shadow-primary/20 opacity-100 z-10"
                                            : "border-border/60 shadow-sm opacity-70 hover:opacity-100 hover:scale-[1.02]"
                                    )}
                                >
                                    {item.type === 'video' ? (
                                        <div className="w-full h-full flex flex-col items-center justify-center bg-slate-900 text-primary rounded-xl">
                                            <Video className="w-6 h-6 animate-pulse" />
                                            <span className="text-[7px] font-black uppercase tracking-widest text-white mt-0.5">{t('properties.video', 'Video')}</span>
                                        </div>
                                    ) : (
                                        <img
                                            src={item.url}
                                            loading="lazy"
                                            className="w-full h-full object-cover rounded-xl"
                                            alt=""
                                            onError={(e) => {
                                                e.target.onerror = null;
                                                e.target.src = DEFAULT_PLACEHOLDER_SVG;
                                            }}
                                        />
                                    )}
                                </button>
                            ))}

                            {property.virtualTourUrl && (
                                <a
                                    href={property.virtualTourUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="w-20 h-20 rounded-2xl flex-shrink-0 border-2 border-emerald-500/30 border-dashed flex flex-col items-center justify-center p-2 text-emerald-400 bg-emerald-500/5 hover:bg-emerald-500/10 transition-all gap-1 shadow-sm hover:scale-[1.02]"
                                >
                                    <Video className="w-5 h-5" />
                                    <span className="text-[8px] font-black uppercase text-center leading-tight">{t('properties.tour3D', '3D Tour')}</span>
                                </a>
                            )}
                        </div>
                    </div>

                    {/* Property Intel */}
                    <div className="p-4 sm:p-6 lg:p-8 rounded-3xl sm:rounded-[2.5rem] bg-card border border-border shadow-sm space-y-6 sm:space-y-8 transition-colors">
                        <div className="flex flex-wrap items-start justify-between gap-4 sm:gap-6">
                            <div className="space-y-2 min-w-0 flex-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                    <span className="px-3 py-1 rounded-full bg-blue-500/20 text-blue-400 text-[10px] font-black uppercase tracking-widest">
                                        {t(`properties.type_${property.type?.toLowerCase()}`, property.type)}
                                    </span>
                                    {displayStatus && (
                                        <span className={cn(
                                            "flex items-center gap-1 text-[10px] font-black uppercase tracking-widest px-3 py-1 rounded-full border",
                                            displayStatus === 'Available' ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-400" :
                                            displayStatus.startsWith('Available from') ? "bg-indigo-500/10 border-indigo-500/20 text-indigo-400" :
                                            displayStatus === 'Under Maintenance' ? "bg-amber-500/10 border-amber-500/20 text-amber-400" :
                                            "bg-rose-500/10 border-rose-500/20 text-rose-400"
                                        )}>
                                            {displayStatus === 'Available'
                                                ? t('properties.statusAvailable', 'Available')
                                                : displayStatus.startsWith('Available from')
                                                    ? `${t('properties.statusAvailableFrom', 'Available from')} ${displayStatus.replace('Available from ', '')}`
                                                    : displayStatus === 'Under Maintenance'
                                                        ? t('properties.statusMaintenance', 'Under Maintenance')
                                                        : t('properties.statusOccupied', displayStatus)}
                                        </span>
                                    )}
                                    {property.rentAmount < 20000 && (
                                        <span className="px-3 py-1 rounded-full bg-emerald-500/20 text-emerald-500 dark:text-emerald-400 text-[9px] font-black uppercase tracking-widest border border-emerald-500/20">
                                            <Zap className="w-3 h-3" /> {t('properties.bestValue', 'Best Value')}
                                        </span>
                                    )}
                                </div>
                                <h1 className="text-2xl sm:text-3xl lg:text-4xl font-black text-foreground break-words leading-tight">{property.name}</h1>
                                <p className="text-muted-foreground flex items-center gap-2 text-xs sm:text-base break-words flex-wrap">
                                    <MapPin className="w-4 h-4 text-rose-500 shrink-0" /> <span>{property.city}, {property.address}</span>
                                </p>
                                {(() => {
                                    const reviewCount = property?.verifiedReviewCount !== undefined ? property.verifiedReviewCount : (property?.reviewCount || 0);
                                    const rating = Number(property?.rating || 0);
                                    const hasReviews = reviewCount > 0 && rating > 0;
                                    return (
                                        <div className="flex items-center gap-2 pt-1">
                                            {hasReviews ? (
                                                <a
                                                    href="#tenant-ratings-and-reviews"
                                                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/20 text-xs font-bold text-amber-500 transition-colors"
                                                >
                                                    <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
                                                    <span>{rating.toFixed(1)}</span>
                                                    <span className="text-muted-foreground font-normal">
                                                        · {reviewCount} {reviewCount === 1 ? t('properties.verifiedReview', 'verified review') : t('properties.verifiedReviews', 'verified reviews')}
                                                    </span>
                                                </a>
                                            ) : (
                                                <span className="text-xs text-muted-foreground/60 font-medium">
                                                    {t('properties.noVerifiedReviewsYet', 'No verified reviews yet')}
                                                </span>
                                            )}
                                        </div>
                                    );
                                })()}
                            </div>

                            <div className="text-right">
                                {property.privateDeal ? (
                                    <>
                                        <div className="flex items-center justify-end gap-2 mb-1">
                                            <span className="line-through text-muted-foreground text-sm font-semibold">
                                                ₹{property.rentAmount?.toLocaleString('en-IN')}
                                            </span>
                                            <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-500 text-[9px] font-black uppercase tracking-widest border border-emerald-500/30 flex items-center gap-1">
                                                <Sparkles className="w-3 h-3" /> {t('properties.specialDeal', 'Special Deal')}
                                            </span>
                                        </div>
                                        <p className="text-4xl font-black text-emerald-500">
                                            ₹{property.privateDeal.agreedRent?.toLocaleString('en-IN')}
                                        </p>
                                        <p className="text-muted-foreground/50 text-[10px] font-black uppercase tracking-widest">
                                            {t('properties.privateRate', 'Private Rate')} • + ₹{property.depositAmount?.toLocaleString('en-IN')} {t('properties.deposit', 'Deposit')}
                                        </p>
                                    </>
                                ) : (
                                    <>
                                        <p className="text-4xl font-black text-foreground">₹{property.rentAmount?.toLocaleString('en-IN')}</p>
                                        <p className="text-muted-foreground/40 text-[10px] font-black uppercase tracking-widest">{t('properties.perMonth', 'Per Month')} + ₹{property.depositAmount?.toLocaleString('en-IN')} {t('properties.deposit', 'Deposit')}</p>
                                        <div className="mt-1 flex justify-end">
                                            {property.negotiation?.enabled ? (
                                                <span className="inline-flex items-center gap-1 text-[10px] font-black uppercase tracking-wider text-emerald-500 bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20">
                                                    <Handshake className="w-3 h-3" /> {t('properties.priceNegotiable', 'Price Negotiable')}
                                                </span>
                                            ) : (
                                                <span className="inline-flex items-center gap-1 text-[10px] font-black uppercase tracking-wider text-muted-foreground/60 bg-muted px-2 py-0.5 rounded-full border border-border">
                                                    {t('properties.fixedPrice', 'Fixed Price')}
                                                </span>
                                            )}
                                        </div>
                                    </>
                                )}
                            </div>
                        </div>

                        {/* Top Explore Nearby Places CTA */}
                        <TopNearbyPlacesCTA onExploreClick={handleExploreNearbyClick} />

                        {/* Quick Specs */}
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                            {(property.type === 'commercial' || property.type === 'shop' ? [
                                { label: t('properties.specCommercialArea', 'Commercial Area'), value: `${property.commercialArea || property.squareFeet || '—'} sqft`, icon: Square, color: 'text-amber-500', bg: 'bg-amber-500/10' },
                                { label: t('properties.specFloorLevel', 'Floor Level'), value: property.floor !== undefined ? `${t('properties.floor', 'Floor')} ${property.floor}` : t('properties.groundFloor', 'Ground Floor'), icon: Building2, color: 'text-blue-500', bg: 'bg-blue-500/10' },
                                { label: t('properties.specFrontage', 'Frontage'), value: property.frontage || t('properties.valStandardFrontage', 'Standard Frontage'), icon: Store, color: 'text-emerald-500', bg: 'bg-emerald-500/10' },
                                { label: t('properties.specElectricity', 'Electricity / Power'), value: property.electricity || t('properties.valCommercialPower', 'Commercial Power'), icon: Zap, color: 'text-rose-500', bg: 'bg-rose-500/10' }
                            ] : property.type === 'hostel' ? [
                                { label: t('properties.specTotalBeds', 'Total Beds'), value: property.totalBeds ? `${property.totalBeds} ${t('properties.beds', 'Beds')}` : `${property.bedrooms || '—'} ${t('properties.rooms', 'Rooms')}`, icon: Bed, color: 'text-purple-500', bg: 'bg-purple-500/10' },
                                { label: t('properties.specRoomType', 'Room Type'), value: property.roomType || t('properties.valHostelLiving', 'Hostel Living'), icon: Users, color: 'text-indigo-500', bg: 'bg-indigo-500/10' },
                                { label: t('properties.specGender', 'Gender'), value: property.genderPreference ? `${property.genderPreference.toUpperCase()}` : t('properties.coEd', 'Co-ed'), icon: ShieldCheck, color: 'text-emerald-500', bg: 'bg-emerald-500/10' },
                                { label: t('properties.specFoodMess', 'Food / Mess'), value: property.foodAvailability || t('properties.statusAvailable', 'Available'), icon: Utensils, color: 'text-amber-500', bg: 'bg-amber-500/10' }
                            ] : property.type === 'pg' ? [
                                { label: t('properties.specSharingBasis', 'Sharing Basis'), value: property.sharingCapacity ? `${property.sharingCapacity} ${t('properties.sharing', 'Sharing')}` : (property.roomType || t('properties.pgUnit', 'PG Unit')), icon: Users, color: 'text-rose-500', bg: 'bg-rose-500/10' },
                                { label: t('properties.specBathroom', 'Bathroom'), value: property.bathroomType || t('properties.valAttachedBath', 'Attached Bath'), icon: Bath, color: 'text-emerald-500', bg: 'bg-emerald-500/10' },
                                { label: t('properties.specGender', 'Gender'), value: property.genderPreference ? `${property.genderPreference.toUpperCase()}` : t('properties.any', 'Any'), icon: ShieldCheck, color: 'text-blue-500', bg: 'bg-blue-500/10' },
                                { label: t('properties.specFoodMeals', 'Food & Meals'), value: property.foodAvailability || t('properties.included', 'Included'), icon: Utensils, color: 'text-amber-500', bg: 'bg-amber-500/10' }
                            ] : [
                                { label: t('properties.specBedrooms', 'Bedrooms'), value: property.bhk || (property.bedrooms ? `${property.bedrooms} ${t('properties.bed', 'Bed')}` : '—'), icon: Bed, color: 'text-primary', bg: 'bg-primary/10' },
                                { label: t('properties.specBathrooms', 'Bathrooms'), value: property.bathrooms ? `${property.bathrooms} ${t('properties.bath', 'Bath')}` : '—', icon: Bath, color: 'text-emerald-500', bg: 'bg-emerald-500/10' },
                                { label: t('properties.specSquareFt', 'Square Ft'), value: property.squareFeet || property.builtUpArea ? `${property.squareFeet || property.builtUpArea} sqft` : '—', icon: Square, color: 'text-amber-500', bg: 'bg-amber-500/10' },
                                { label: t('properties.specSecurity', 'Security'), value: t('properties.valSecurity247', '24/7 Verified'), icon: Shield, color: 'text-rose-500', bg: 'bg-rose-500/10' }
                            ]).map((spec, i) => (
                                <div key={i} className="p-4 rounded-3xl bg-muted border border-border/50 space-y-1">
                                    <spec.icon className={cn("w-5 h-5", spec.color)} />
                                    <p className="text-foreground font-black capitalize truncate">{spec.value}</p>
                                    <p className="text-[10px] text-muted-foreground/40 font-black uppercase tracking-widest">{spec.label}</p>
                                </div>
                            ))}
                        </div>

                        {/* Description */}
                        <div className="space-y-4">
                            <h3 className="text-xl font-black text-foreground">{t('properties.description', 'Description')}</h3>
                            <p className="text-muted-foreground leading-relaxed text-sm">
                                {property.description || t('properties.defaultDescription', "This stunning property offers modern living in a prime location. Well-maintained with all essential amenities, it's perfect for those seeking comfort and style.")}
                            </p>
                        </div>

                        {/* Calendar Dates */}
                        {property.bookedDates?.length > 0 && (
                            <div className="space-y-4">
                                <h3 className="text-xl font-black text-foreground flex items-center gap-2"><Calendar className="w-5 h-5 text-primary"/> {t('properties.availabilityCalendar', 'Availability Calendar')}</h3>
                                <div className="flex flex-wrap gap-2">
                                    {property.bookedDates.map((block, idx) => (
                                        <div key={idx} className="px-3 py-1.5 rounded-lg border border-rose-500/20 bg-rose-500/5 text-rose-500 text-xs font-bold flex flex-col gap-0.5">
                                            <span className="text-[9px] uppercase tracking-widest opacity-60">{t('properties.booked', 'Booked')}</span>
                                            {new Date(block.startDate).toLocaleDateString()} - {new Date(block.endDate).toLocaleDateString()}
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* Amenities */}
                        <div className="space-y-4">
                            <h3 className="text-xl font-black text-foreground">{t('properties.amenities', 'Amenities')}</h3>
                            <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                                {(property.amenities?.length ? property.amenities : ['Parking', 'Wifi', 'Gym', 'Laundry']).map(am => {
                                    const Icon = AMENITY_ICONS[am] || CheckCircle2;
                                    return (
                                        <div key={am} className="flex items-center gap-3 p-3 rounded-2xl bg-muted border border-border/50">
                                            <div className="p-2 rounded-xl bg-card shadow-inner">
                                                <Icon className="w-4 h-4 text-primary" />
                                            </div>
                                            <span className="text-xs font-black text-muted-foreground/70">{t(`properties.amenity_${am.toLowerCase().replace(/\s+/g, '_')}`, am)}</span>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>

                        {/* Property Location & Interactive Map */}
                        <div className="space-y-4 pt-4 border-t border-border/60">
                            <div className="flex items-center justify-between">
                                <h3 className="text-xl font-black text-foreground flex items-center gap-2">
                                    <MapPin className="w-5 h-5 text-rose-500" /> {t('properties.propertyLocation', 'Property Location')}
                                </h3>
                                <span className="text-xs font-bold text-muted-foreground/70">{property.city}, {property.country || 'India'}</span>
                            </div>
                            <PropertyDetailMap location={property.location} name={property.name} address={property.address} city={property.city} />

                            {/* Access-Controlled Navigation Action Card */}
                            <div className={cn(
                                "p-5 rounded-3xl border transition-all duration-300 shadow-sm flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4",
                                navStatus.authorized
                                    ? "bg-emerald-500/5 dark:bg-emerald-950/20 border-emerald-500/30 shadow-emerald-950/10"
                                    : navStatus.status === 'pending_approval'
                                        ? "bg-amber-500/5 dark:bg-amber-950/20 border-amber-500/30"
                                        : navStatus.status === 'rejected'
                                            ? "bg-rose-500/5 dark:bg-rose-950/20 border-rose-500/30"
                                            : "bg-muted/40 border-border/80"
                            )}>
                                <div className="flex items-start sm:items-center gap-3.5">
                                    <div className={cn(
                                        "w-11 h-11 rounded-2xl flex items-center justify-center text-lg shrink-0 shadow-inner",
                                        navStatus.authorized
                                            ? "bg-emerald-500/10 text-emerald-500 border border-emerald-500/30"
                                            : navStatus.status === 'pending_approval'
                                                ? "bg-amber-500/10 text-amber-500 border border-amber-500/30"
                                                : navStatus.status === 'rejected'
                                                    ? "bg-rose-500/10 text-rose-500 border border-rose-500/30"
                                                    : "bg-muted text-muted-foreground border border-border"
                                    )}>
                                        {navStatus.authorized ? (
                                            <Compass className="w-5 h-5 text-emerald-500" />
                                        ) : navStatus.status === 'pending_approval' ? (
                                            <Clock className="w-5 h-5 text-amber-500" />
                                        ) : navStatus.status === 'rejected' ? (
                                            <XCircle className="w-5 h-5 text-rose-500" />
                                        ) : (
                                            <Lock className="w-5 h-5 text-muted-foreground/80" />
                                        )}
                                    </div>

                                    <div className="space-y-1">
                                        <div className="flex items-center gap-2 flex-wrap">
                                            <span className="text-xs font-black text-foreground uppercase tracking-wider">
                                                {t('properties.accessControlledNavigation', 'Access-Controlled Navigation')}
                                            </span>
                                            <span className={cn(
                                                "px-2.5 py-0.5 rounded-full text-[9px] font-black uppercase tracking-widest border",
                                                navStatus.authorized
                                                    ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                                                    : navStatus.status === 'pending_approval'
                                                        ? "bg-amber-500/15 border-amber-500/30 text-amber-600 dark:text-amber-400"
                                                        : navStatus.status === 'rejected'
                                                            ? "bg-rose-500/15 border-rose-500/30 text-rose-600 dark:text-rose-400"
                                                            : "bg-muted border-border text-muted-foreground"
                                            )}>
                                                {navStatus.authorized ? t('properties.navUnlocked', '✓ Navigation Unlocked') : (
                                                    navStatus.status === 'pending_approval' ? t('properties.navAwaitingApproval', '⏳ Awaiting Approval') : (
                                                        navStatus.status === 'rejected' ? t('properties.navRestricted', '🔒 Restricted') : t('properties.navLocked', '🔒 Locked')
                                                    )
                                                )}
                                            </span>
                                        </div>

                                        <p className="text-xs text-muted-foreground font-medium max-w-md leading-relaxed">
                                            {navStatus.authorized
                                                ? `${navStatus.label || t('properties.navAvailable', 'Navigation Available')} • ${t('properties.navLiveDirectionsReady', 'Live driving directions and turn-by-turn navigation are ready.')}`
                                                : (navStatus.status === 'pending_approval'
                                                    ? t('properties.navAwaitingApprovalDesc', 'Your visit request is under review. Navigation unlocks once approved.')
                                                    : (navStatus.status === 'rejected'
                                                        ? t('properties.navRejectedDesc', 'Navigation access is not available for this property.')
                                                        : t('properties.navLockedDesc', 'Request a visit or book this property to unlock navigation.')))}
                                        </p>
                                    </div>
                                </div>

                                {/* Action Button */}
                                {navStatus.authorized ? (
                                    <button
                                        type="button"
                                        disabled={!navStatus.data?.hasLocation || !navStatus.data?.destinationUrl}
                                        onClick={() => {
                                            if (navStatus.data?.destinationUrl) {
                                                window.open(navStatus.data.destinationUrl, '_blank', 'noopener,noreferrer');
                                            }
                                        }}
                                        className="w-full sm:w-auto px-5 py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 shadow-lg shadow-emerald-950/20 hover:scale-[1.02] active:scale-[0.98] transition-all cursor-pointer shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
                                    >
                                        <Navigation className="w-4 h-4" />
                                        <span>{t('properties.getDirections', 'Get Directions')}</span>
                                        <ExternalLink className="w-3.5 h-3.5 opacity-80" />
                                    </button>
                                ) : (
                                    <button
                                        type="button"
                                        disabled
                                        className="w-full sm:w-auto px-5 py-3 rounded-2xl bg-muted/60 border border-border/80 text-muted-foreground/60 font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 cursor-not-allowed shrink-0"
                                        title={navStatus.message || t('properties.navLockedDesc', 'Request a visit or book this property to unlock navigation.')}
                                    >
                                        <Lock className="w-4 h-4" />
                                        <span>{navStatus.label || t('properties.directionsLocked', 'Directions Locked')}</span>
                                    </button>
                                )}
                            </div>
                        </div>

                        {/* Explore Nearby Places Section */}
                        <NearbyPlacesSection property={property} />
                    </div>

                    {/* Verified Tenant Ratings & Reviews Section */}
                    <TenantRatingsAndReviews property={property} propertyId={id} />
                </div>

                {/* Right Column: Manager Operations vs Tenant Booking */}
                {isManager ? (
                    /* ═══════════════════════════════════════════════════════════
                       MANAGER PROPERTY OPERATIONS PANEL (NO TENANT BOOKING CTA)
                       ═══════════════════════════════════════════════════════════ */
                    <div className="space-y-6">
                        {/* Card 1: Property Management & Unit Operations */}
                        <div className="p-7 rounded-[2.25rem] bg-card border border-border shadow-xl space-y-6">
                            <div className="flex items-center justify-between">
                                <div className="space-y-1">
                                    <span className="text-[10px] font-black uppercase tracking-[0.25em] text-emerald-500 flex items-center gap-1.5">
                                        <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                                        {t('properties.propertyManagement', 'Property Management')}
                                    </span>
                                    <h3 className="text-xl font-black text-foreground">{t('properties.unitOperations', 'Unit Operations')}</h3>
                                </div>
                                <span className={cn(
                                    "px-3 py-1 text-xs font-black rounded-full border uppercase tracking-wider shadow-sm",
                                    displayStatus === 'Available' ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-600 dark:text-emerald-400" :
                                    displayStatus?.startsWith('Available from') ? "bg-indigo-500/10 border-indigo-500/30 text-indigo-500" :
                                    displayStatus === 'Under Maintenance' ? "bg-amber-500/10 border-amber-500/30 text-amber-500" :
                                    "bg-amber-600/10 border-amber-500/30 text-amber-500"
                                )}>
                                    {displayStatus === 'Available' ? t('properties.statusAvailable', 'Available') : displayStatus}
                                </span>
                            </div>

                                    {/* Financial Highlights */}
                                    <div className="grid grid-cols-2 gap-3">
                                        <div className="p-4 rounded-2xl bg-muted/60 border border-border/60">
                                            <p className="text-[10px] font-black text-muted-foreground/60 uppercase tracking-widest mb-1">{t('properties.monthlyRent', 'Monthly Rent')}</p>
                                            <p className="text-xl font-black text-foreground">₹{(property.rentAmount || 0).toLocaleString('en-IN')}<span className="text-xs font-normal text-muted-foreground/50">/{t('properties.mo', 'mo')}</span></p>
                                        </div>
                                        <div className="p-4 rounded-2xl bg-muted/60 border border-border/60">
                                            <p className="text-[10px] font-black text-muted-foreground/60 uppercase tracking-widest mb-1">{t('properties.securityDeposit', 'Security Deposit')}</p>
                                            <p className="text-xl font-black text-foreground">₹{(property.depositAmount || 0).toLocaleString('en-IN')}</p>
                                        </div>
                                    </div>

                                    {/* Property Details Meta Box */}
                                    <div className="p-3.5 rounded-2xl bg-muted/40 border border-border/50 space-y-2 text-xs">
                                        <div className="flex items-center justify-between">
                                            <span className="text-muted-foreground/70 font-semibold">{t('properties.propertyId', 'Property ID')}</span>
                                            <span className="font-mono font-bold text-foreground bg-muted px-2 py-0.5 rounded-lg border border-border/60 text-[11px]">
                                                {property._id}
                                            </span>
                                        </div>
                                        <div className="flex items-center justify-between">
                                            <span className="text-muted-foreground/70 font-semibold">{t('properties.propertyType', 'Property Type')}</span>
                                            <span className="font-bold text-foreground capitalize">{t(`properties.type_${property.type?.toLowerCase()}`, property.type || 'Apartment')}</span>
                                        </div>
                                        <div className="flex items-center justify-between">
                                            <span className="text-muted-foreground/70 font-semibold">{t('properties.managedBy', 'Managed By')}</span>
                                            <span className="font-bold text-foreground">{property.manager?.firstName ? `${property.manager.firstName} ${property.manager?.lastName || ''}`.trim() : t('properties.managerNotAssigned', 'Manager not assigned')}</span>
                                        </div>
                                    </div>

                                    <div className="h-px bg-border/60 my-2" />

                                    {/* Current Tenancy Section */}
                                    <div className="space-y-3">
                                        <div className="flex items-center justify-between">
                                            <p className="text-[11px] font-black uppercase tracking-widest text-muted-foreground">{t('properties.currentTenancy', 'Current Tenancy')}</p>
                                            {activeLease ? (
                                                <span className="px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 text-[9px] font-black uppercase">
                                                    {t('properties.activeLease', 'Active Lease')}
                                                </span>
                                            ) : (
                                                <span className="px-2 py-0.5 rounded-md bg-muted text-muted-foreground border border-border text-[9px] font-black uppercase">
                                                    {t('properties.vacantReady', 'Vacant / Ready')}
                                                </span>
                                            )}
                                        </div>

                                        {activeLease ? (
                                            <div className="p-4 rounded-2xl bg-emerald-500/5 border border-emerald-500/20 space-y-3">
                                                <div className="flex items-center gap-3">
                                                    <div className="w-10 h-10 rounded-xl bg-emerald-500/20 text-emerald-500 font-black flex items-center justify-center text-sm">
                                                        {activeLease.tenant?.firstName?.[0] || 'T'}
                                                    </div>
                                                    <div className="min-w-0">
                                                        <p className="font-black text-sm text-foreground truncate">
                                                            {activeLease.tenant?.firstName ? `${activeLease.tenant.firstName} ${activeLease.tenant?.lastName || ''}`.trim() : t('properties.activeTenant', 'Active Tenant')}
                                                        </p>
                                                        <p className="text-[11px] text-muted-foreground font-medium truncate">
                                                            {activeLease.tenant?.email || 'tenant@tms.com'}
                                                        </p>
                                                    </div>
                                                </div>
                                                <div className="grid grid-cols-2 gap-2 text-[11px] pt-1">
                                                    <div>
                                                        <span className="text-muted-foreground/70 block font-semibold">{t('properties.leaseStart', 'Lease Start')}</span>
                                                        <span className="font-bold text-foreground">{new Date(activeLease.startDate).toLocaleDateString()}</span>
                                                    </div>
                                                    <div>
                                                        <span className="text-muted-foreground/70 block font-semibold">{t('properties.leaseEnd', 'Lease End')}</span>
                                                        <span className="font-bold text-foreground">{new Date(activeLease.endDate).toLocaleDateString()}</span>
                                                    </div>
                                                </div>
                                                <button
                                                    type="button"
                                                    onClick={() => navigate('/leases')}
                                                    className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black uppercase tracking-wider transition-all shadow-sm cursor-pointer"
                                                >
                                                    {t('properties.viewLeaseAgreement', 'View Lease Agreement →')}
                                                </button>
                                            </div>
                                        ) : (
                                            <div className="p-4 rounded-2xl bg-muted/40 border border-border/60 text-center space-y-2">
                                                <p className="text-xs font-bold text-foreground">{t('properties.noActiveTenant', 'No Active Tenant')}</p>
                                                <p className="text-[11px] text-muted-foreground max-w-xs mx-auto">
                                                    {t('properties.availableOnResidentPortal', 'This property is currently available on the resident portal.')}
                                                </p>
                                                <button
                                                    type="button"
                                                    onClick={() => navigate('/tenants')}
                                                    className="px-4 py-2 rounded-xl bg-muted border border-border text-foreground hover:text-emerald-500 text-xs font-bold transition-colors cursor-pointer"
                                                >
                                                    {t('properties.viewProspectiveTenants', 'View Prospective Tenants →')}
                                                </button>
                                            </div>
                                        )}
                                    </div>

                                    <div className="h-px bg-border/60 my-2" />

                                    {/* Manager Quick Actions */}
                                    <div className="space-y-2.5">
                                        <p className="text-[11px] font-black uppercase tracking-widest text-muted-foreground">{t('properties.managerActions', 'Manager Actions')}</p>
                                        <button
                                            type="button"
                                            onClick={() => setShowEditModal(true)}
                                            className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-black text-xs uppercase tracking-wider transition-all shadow-lg shadow-emerald-500/20 active:scale-[0.99] flex items-center justify-center gap-2 cursor-pointer"
                                        >
                                            <Edit2 className="w-4 h-4" />
                                            {t('properties.editPropertyDetails', 'Edit Property Details')}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => navigate('/leases')}
                                            className="w-full py-3 rounded-2xl bg-muted border border-border hover:border-emerald-500/30 text-foreground font-bold text-xs uppercase tracking-wider transition-all flex items-center justify-center gap-2 cursor-pointer"
                                        >
                                            <Users className="w-4 h-4 text-emerald-500" />
                                            {t('properties.manageLeasesTenancies', 'Manage Leases & Tenancies')}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => navigate('/maintenance')}
                                            className="w-full py-3 rounded-2xl bg-muted border border-border hover:border-amber-500/30 text-foreground font-bold text-xs uppercase tracking-wider transition-all flex items-center justify-center gap-2 cursor-pointer"
                                        >
                                            <Wrench className="w-4 h-4 text-amber-500" />
                                            {t('properties.viewMaintenanceWorkOrders', 'View Maintenance Work Orders')}
                                        </button>
                                    </div>
                                </div>

                                {/* Card 2: Financial & Yield Overview */}
                                <div className="p-6 rounded-[2.25rem] bg-card border border-border shadow-sm space-y-4">
                                    <div className="flex items-center justify-between">
                                        <span className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/70 flex items-center gap-1.5">
                                            <IndianRupee className="w-3.5 h-3.5 text-emerald-500" />
                                            {t('properties.financialOverview', 'Financial Overview')}
                                        </span>
                                        <span className="text-[10px] font-black text-emerald-500 uppercase">{t('properties.annualYield', 'Annual Yield')}</span>
                                    </div>
                                    <div className="space-y-3">
                                        <div className="flex items-center justify-between text-xs">
                                            <span className="text-muted-foreground font-semibold">{t('properties.monthlyRentRoll', 'Monthly Rent Roll')}</span>
                                            <span className="font-bold text-foreground">₹{(property.rentAmount || 0).toLocaleString('en-IN')}</span>
                                        </div>
                                        <div className="flex items-center justify-between text-xs">
                                            <span className="text-muted-foreground font-semibold">{t('properties.securityDepositEscrow', 'Security Deposit Escrow')}</span>
                                            <span className="font-bold text-foreground">₹{(property.depositAmount || 0).toLocaleString('en-IN')}</span>
                                        </div>
                                        <div className="flex items-center justify-between text-xs">
                                            <span className="text-muted-foreground font-semibold">{t('properties.projectedAnnualRevenue', 'Projected Annual Revenue')}</span>
                                            <span className="font-bold text-emerald-600 dark:text-emerald-400 font-mono">₹{((property.rentAmount || 0) * 12).toLocaleString('en-IN')}</span>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        ) : (
                            /* ═══════════════════════════════════════════════════════════
                               TENANT BOOKING & RESERVATION EXPERIENCE (PRESERVED)
                               ═══════════════════════════════════════════════════════════ */
                            <div className="space-y-8">
                                {/* Booking Card */}
                                <div id="booking-card" className="sticky top-8 p-4 sm:p-7 xl:p-8 rounded-3xl sm:rounded-[2.5rem] bg-gradient-to-br from-indigo-600 to-blue-700 dark:from-indigo-900 dark:to-blue-950 shadow-2xl shadow-primary/20 border border-white/10 space-y-4 sm:space-y-6 min-w-0">
                                    <div>
                                        <h3 className="text-xl sm:text-2xl font-black text-white break-words">
                                            {property.bookingType === 'free' ? t('properties.requestDemoBooking', 'Request Demo Booking') : t('properties.bookThisPlace', 'Book this place')}
                                        </h3>
                                        <p className="text-white/60 text-[10px] font-black uppercase tracking-wider">
                                            {property.bookingType === 'free' ? t('properties.noPaymentRequiredInstant', 'No payment required • Instant request') : t('properties.fastApprovalSecurePayments', 'Fast approval • Secure payments')}
                                        </p>
                                    </div>

                                    {/* Option Tab Selector */}
                                    <div className="grid grid-cols-2 p-1 bg-white/5 rounded-xl border border-white/10">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setActiveBookingTab('book');
                                                setVisitError('');
                                            }}
                                            className={cn(
                                                "py-2 text-[10px] uppercase tracking-wider font-black rounded-lg transition-all",
                                                activeBookingTab === 'book' ? "bg-white text-indigo-900 shadow-sm" : "text-white/60 hover:text-white"
                                            )}
                                        >
                                            {t('properties.proceedToBook', 'Proceed to Book')}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setActiveBookingTab('visit');
                                                setVisitError('');
                                            }}
                                            className={cn(
                                                "py-2 text-[10px] uppercase tracking-wider font-black rounded-lg transition-all",
                                                activeBookingTab === 'visit' ? "bg-white text-indigo-900 shadow-sm" : "text-white/60 hover:text-white"
                                            )}
                                        >
                                            {t('properties.requestVisit', 'Request Visit')}
                                        </button>
                                    </div>

                                    {activeBookingTab === 'book' ? (
                                        <>
                                            {property.bookingType === 'free' ? (
                                                <div className="p-4 rounded-2xl bg-white/10 border border-white/10 backdrop-blur-md">
                                                    <p className="text-sm font-black text-white text-center">
                                                        {t('properties.availableFor', 'Available for')} <br />
                                                        <span className="text-emerald-300 text-lg uppercase tracking-widest">{t('properties.freeDemoBooking', 'Free Demo Booking')}</span>
                                                    </p>
                                                </div>
                                            ) : (
                                                <div className="space-y-3">
                                                    <div className="p-4 rounded-2xl bg-white/10 border border-white/10 backdrop-blur-md">
                                                        <p className="text-[10px] font-black text-white/40 uppercase tracking-widest mb-1">{t('properties.monthlyCost', 'Monthly Cost')}</p>
                                                        <div className="flex items-baseline justify-between">
                                                            <p className="text-2xl font-black text-white">₹{property.rentAmount?.toLocaleString('en-IN')}</p>
                                                            <p className="text-xs text-white/60 font-medium">+{t('properties.utilities', 'utilities')}</p>
                                                        </div>
                                                    </div>
                                                    <div className="p-4 rounded-2xl bg-white/10 border border-white/10 backdrop-blur-md">
                                                        <p className="text-[10px] font-black text-white/40 uppercase tracking-widest mb-1">{t('properties.totalDeposit', 'Total Deposit')}</p>
                                                        <p className="text-xl font-black text-white">₹{property.depositAmount?.toLocaleString('en-IN')}</p>
                                                    </div>
                                                </div>
                                            )}

                                            {/* Booking Schedule Selector */}
                                            <div className="space-y-2 min-w-0">
                                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 sm:gap-3 w-full min-w-0">
                                                    <div className="w-full min-w-0 space-y-1">
                                                        <div className="flex items-center justify-between pl-1">
                                                            <label className="text-[10px] font-black text-white/40 uppercase tracking-widest truncate">{t('properties.startDate', 'Start Date')}</label>
                                                            {property.privateDeal && (
                                                                <span className="text-[9px] font-bold text-emerald-400 flex items-center gap-1 shrink-0">
                                                                    <Lock className="w-2.5 h-2.5" /> {t('properties.locked', 'Locked')}
                                                                </span>
                                                            )}
                                                        </div>
                                                        <input
                                                            type="date"
                                                            value={startDate}
                                                            onChange={(e) => setStartDate(e.target.value)}
                                                            min={minAvailableDate}
                                                            disabled={isNotBookable || Boolean(property.privateDeal)}
                                                            className="w-full min-w-0 box-border px-2.5 sm:px-3 py-2.5 sm:py-3 rounded-2xl bg-white/5 border border-white/10 text-white font-bold hover:bg-white/10 focus:outline-none focus:ring-2 focus:ring-white/20 transition-all text-xs sm:text-sm disabled:opacity-60 disabled:cursor-not-allowed"
                                                            style={{ colorScheme: 'dark' }}
                                                        />
                                                    </div>
                                                    <div className="w-full min-w-0 space-y-1">
                                                        <div className="flex items-center justify-between pl-1">
                                                            <label className="text-[10px] font-black text-white/40 uppercase tracking-widest truncate">{t('properties.endDate', 'End Date')}</label>
                                                            {property.privateDeal && (
                                                                <span className="text-[9px] font-bold text-emerald-400 flex items-center gap-1 shrink-0">
                                                                    <Lock className="w-2.5 h-2.5" /> {t('properties.locked', 'Locked')}
                                                                </span>
                                                            )}
                                                        </div>
                                                        <input
                                                            type="date"
                                                            value={endDate}
                                                            onChange={(e) => setEndDate(e.target.value)}
                                                            min={startDate}
                                                            disabled={isNotBookable || Boolean(property.privateDeal)}
                                                            className="w-full min-w-0 box-border px-2.5 sm:px-3 py-2.5 sm:py-3 rounded-2xl bg-white/5 border border-white/10 text-white font-bold hover:bg-white/10 focus:outline-none focus:ring-2 focus:ring-white/20 transition-all text-xs sm:text-sm disabled:opacity-60 disabled:cursor-not-allowed"
                                                            style={{ colorScheme: 'dark' }}
                                                        />
                                                    </div>
                                                </div>
                                                {property.privateDeal && (
                                                    <p className="text-[10px] text-emerald-300/80 pl-1 font-semibold flex items-center gap-1">
                                                        <Lock className="w-3 h-3 text-emerald-400 shrink-0" />
                                                        <span>{t('properties.leasePeriodLockedAgreement', 'Lease period locked by your accepted private agreement ({duration})', { duration: calculateLeaseDuration(startDate, endDate)?.text || '' })}</span>
                                                    </p>
                                                )}
                                            </div>

                                            {/* ══ OPTIONAL MAINTENANCE & REPAIRS ADD-ON ══ */}
                                            {property.bookingType !== 'free' && (
                                                <div className="p-4 rounded-2xl bg-white/5 border border-white/10 space-y-3">
                                                    <div className="flex items-start gap-3">
                                                        <input
                                                            type="checkbox"
                                                            id="include-maintenance-checkbox"
                                                            checked={property.privateDeal ? Boolean(property.privateDeal.maintenanceIncluded) : includeMaintenance}
                                                            disabled={Boolean(property.privateDeal)}
                                                            onChange={(e) => {
                                                                if (property.privateDeal) return;
                                                                if (e.target.checked) {
                                                                    if (!maintenanceTermsAccepted) {
                                                                        setShowMaintenanceTermsModal(true);
                                                                    } else {
                                                                        setIncludeMaintenance(true);
                                                                    }
                                                                } else {
                                                                    setIncludeMaintenance(false);
                                                                }
                                                            }}
                                                            className={cn(
                                                                "mt-1 w-4 h-4 rounded border-white/20 bg-white/5 text-primary focus:ring-white/30",
                                                                property.privateDeal ? "cursor-not-allowed opacity-80" : "cursor-pointer"
                                                            )}
                                                        />
                                                        <div>
                                                            <div className="flex items-center gap-2">
                                                                <label htmlFor="include-maintenance-checkbox" className={cn("text-xs font-black text-white select-none", property.privateDeal ? "cursor-not-allowed" : "cursor-pointer")}>
                                                                    {t('properties.includeMaintenanceRepairs', 'Include Maintenance & Repairs')}
                                                                </label>
                                                                {property.privateDeal && (
                                                                    <span className="text-[10px] text-emerald-400 font-bold bg-emerald-500/10 px-1.5 py-0.5 rounded border border-emerald-500/20 flex items-center gap-1">
                                                                        <Lock className="w-2.5 h-2.5" /> {t('properties.lockedByDeal', 'Locked by deal')}
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <p className="text-[11px] text-white/60 mt-0.5 leading-snug">
                                                                {t('properties.maintenanceAddonDesc', 'Get access to maintenance requests, technician support, repair tracking and maintenance history.')}
                                                            </p>
                                                        </div>
                                                    </div>

                                                    <div className="flex items-center justify-between pt-2 border-t border-white/10 text-[11px]">
                                                        <button
                                                            type="button"
                                                            onClick={() => setShowMaintenanceTermsModal(true)}
                                                            className="text-cyan-400 hover:text-cyan-300 font-bold underline cursor-pointer"
                                                        >
                                                            {t('properties.readTermsConditions', 'Read Terms & Conditions')}
                                                        </button>
                                                        <span className="font-mono font-bold text-white/90">
                                                            +₹{property.privateDeal?.maintenanceIncluded ? (property.privateDeal.maintenanceAmount || maintenanceConfig.fee) : maintenanceConfig.fee} / {maintenanceConfig.frequency === 'monthly' ? t('properties.mo', 'mo') : maintenanceConfig.frequency}
                                                        </span>
                                                    </div>
                                                </div>
                                            )}

                                            {/* Live Pricing Breakdown */}
                                            {(property.privateDeal ? property.privateDeal.maintenanceIncluded : includeMaintenance) && property.bookingType !== 'free' && (
                                                <div className="p-3.5 rounded-2xl bg-indigo-950/30 border border-indigo-500/20 space-y-1.5 text-xs">
                                                    <div className="flex justify-between text-white/70">
                                                        <span>{t('properties.monthlyRent', 'Monthly Rent')}</span>
                                                        <span className="font-mono text-white">
                                                            ₹{(property.privateDeal?.agreedRent || property.rentAmount)?.toLocaleString('en-IN')}
                                                        </span>
                                                    </div>
                                                    <div className="flex justify-between text-indigo-300 font-medium">
                                                        <span>{t('properties.maintenanceAndRepairs', 'Maintenance & Repairs')}</span>
                                                        <span className="font-mono font-bold">
                                                            +₹{(property.privateDeal?.maintenanceIncluded ? (property.privateDeal.maintenanceAmount || maintenanceConfig.fee) : maintenanceConfig.fee)?.toLocaleString('en-IN')}
                                                        </span>
                                                    </div>
                                                    <div className="flex justify-between text-white font-bold pt-1.5 border-t border-white/10">
                                                        <span>{t('properties.totalMonthlyAmount', 'Total Monthly Amount')}</span>
                                                        <span className="font-mono text-indigo-400">
                                                            ₹{(((property.privateDeal?.agreedRent || property.rentAmount) || 0) + (property.privateDeal?.maintenanceIncluded ? (property.privateDeal.maintenanceAmount || maintenanceConfig.fee) : maintenanceConfig.fee))?.toLocaleString('en-IN')}
                                                        </span>
                                                    </div>
                                                </div>
                                            )}

                                            {/* Warnings and messages */}
                                            {isNotBookable && (
                                                <div className="p-3 bg-white/10 border border-white/10 rounded-xl flex items-center gap-2 text-white">
                                                    <AlertTriangle className="w-4 h-4 text-amber-300" />
                                                    <span className="text-xs font-bold">{displayStatus} - {t('properties.notAcceptingBookings', 'currently not accepting new bookings.')}</span>
                                                </div>
                                            )}

                                            {bookingError && (
                                                <div className="p-3 bg-rose-500/20 border border-rose-500/40 rounded-xl flex items-center gap-2 text-white text-xs">
                                                    <XCircle className="w-4 h-4 text-rose-300 flex-shrink-0" />
                                                    <span>{bookingError}</span>
                                                </div>
                                            )}

                                            {bookingSuccess ? (
                                                <div className="p-4 rounded-2xl bg-emerald-500/20 border border-emerald-500/40 text-center space-y-2">
                                                    <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
                                                    <p className="text-sm font-black text-white">{t('properties.bookingRequestSubmitted', 'Booking Request Submitted!')}</p>
                                                    <p className="text-xs text-white/70">{t('properties.bookingRequestSentDesc', 'Your request has been sent to the property manager. You will be notified once approved.')}</p>
                                                    <button
                                                        type="button"
                                                        onClick={() => navigate('/dashboard')}
                                                        className="w-full mt-2 py-2.5 rounded-xl font-black bg-white/20 hover:bg-white/30 text-white transition-all text-xs uppercase tracking-wider"
                                                    >
                                                        {t('properties.viewInDashboard', 'View in Dashboard')}
                                                    </button>
                                                </div>
                                            ) : existingBooking ? (
                                                existingBooking.status === 'approved' && existingBooking.paymentStatus !== 'paid' ? (
                                                    <div className="p-4 rounded-2xl bg-indigo-500/20 border border-indigo-500/40 text-center space-y-2">
                                                        <CheckCircle2 className="w-8 h-8 text-indigo-400 mx-auto" />
                                                        <p className="text-sm font-black text-white">{t('properties.bookingApproved', 'Booking Approved!')}</p>
                                                        <p className="text-xs text-white/70">{t('properties.bookingApprovedDesc', 'Manager approved your request. Complete deposit payment to activate your lease.')}</p>
                                                        <button
                                                            type="button"
                                                            onClick={() => setShowRazorpay(true)}
                                                            className="w-full py-3 rounded-xl font-black bg-indigo-600 hover:bg-indigo-500 text-white shadow-lg shadow-indigo-600/30 transition-all text-xs uppercase tracking-wider"
                                                        >
                                                            {t('properties.payDepositNowAmount', 'Pay ₹{amount} Deposit Now', { amount: (existingBooking.depositAmount || existingBooking.totalAmount)?.toLocaleString('en-IN') })}
                                                        </button>
                                                    </div>
                                                ) : existingBooking.paymentStatus === 'paid' ? (
                                                    <div className="p-4 rounded-2xl bg-emerald-500/20 border border-emerald-500/40 text-center space-y-2">
                                                        <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
                                                        <p className="text-sm font-black text-white">{t('properties.leaseActiveConfirmed', 'Lease Active & Confirmed')}</p>
                                                        <p className="text-xs text-white/70">{t('properties.leaseActiveDesc', 'Your lease agreement is active for this property.')}</p>
                                                        <button
                                                            type="button"
                                                            onClick={() => navigate('/my-lease')}
                                                            className="w-full py-3 rounded-xl font-black bg-emerald-600 hover:bg-emerald-500 text-white shadow-lg transition-all text-xs uppercase tracking-wider"
                                                        >
                                                            {t('properties.viewMyLeaseAgreement', 'View My Lease Agreement')}
                                                        </button>
                                                    </div>
                                                ) : (
                                                    <div className="p-4 rounded-2xl bg-amber-500/20 border border-amber-500/40 text-center space-y-2">
                                                        <Clock className="w-8 h-8 text-amber-400 mx-auto" />
                                                        <p className="text-sm font-black text-white">{t('properties.pendingManagerApproval', 'Pending Manager Approval')}</p>
                                                        <p className="text-xs text-white/70">{t('properties.bookingPendingReviewDesc', 'Your booking request is being reviewed by the property manager. Payment will be enabled once approved.')}</p>
                                                        <button
                                                            type="button"
                                                            onClick={() => navigate(`/bookings/${existingBooking._id}`)}
                                                            className="w-full py-2.5 rounded-xl font-black bg-white/20 hover:bg-white/30 text-white transition-all text-xs uppercase tracking-wider"
                                                        >
                                                            {t('properties.viewRequestStatus', 'View Request Status')}
                                                        </button>
                                                    </div>
                                                )
                                            ) : (
                                                <div className="space-y-3">
                                                    {property.privateDeal && (
                                                        <div className="p-4 rounded-2xl bg-emerald-500/20 border border-emerald-500/40 text-white space-y-2.5">
                                                            <div className="flex items-center justify-between">
                                                                <span className="text-[10px] font-black uppercase tracking-widest text-emerald-300 flex items-center gap-1.5">
                                                                    <Sparkles className="w-3.5 h-3.5" /> {t('properties.approvedPrivateDeal', 'Approved Private Deal')}
                                                                </span>
                                                                <span className="text-[10px] font-mono font-bold text-emerald-200 bg-emerald-500/30 px-2 py-0.5 rounded-full border border-emerald-500/40">
                                                                    {property.privateDeal.dealNumber}
                                                                </span>
                                                            </div>
                                                            <div className="flex items-baseline justify-between">
                                                                <span className="text-xs text-white/70">{t('properties.exclusiveRent', 'Exclusive Rent:')}</span>
                                                                <span className="text-2xl font-black text-emerald-300 font-mono">
                                                                    ₹{property.privateDeal.agreedRent?.toLocaleString('en-IN')}
                                                                    <span className="text-xs font-normal text-white/60">/{t('properties.mo', 'mo')}</span>
                                                                </span>
                                                            </div>
                                                            <div className="p-2.5 rounded-xl bg-black/20 border border-white/10 text-xs space-y-1.5">
                                                                <div className="flex items-center justify-between text-xs">
                                                                    <span className="text-[10px] font-bold text-emerald-200/80 uppercase tracking-wider">{t('properties.maintenanceAndRepairs', 'Maintenance & Repairs')}:</span>
                                                                    <span className={cn(
                                                                        "font-mono text-xs font-bold",
                                                                        property.privateDeal.maintenanceIncluded ? "text-cyan-300" : "text-white/40"
                                                                    )}>
                                                                        {property.privateDeal.maintenanceIncluded
                                                                            ? `${t('properties.included', 'Included')} (+₹${(property.privateDeal.maintenanceAmount || maintenanceConfig.fee).toLocaleString('en-IN')}/${t('properties.mo', 'mo')})`
                                                                            : t('properties.notIncluded', 'Not Included')}
                                                                    </span>
                                                                </div>
                                                                <div className="flex items-center justify-between text-xs pt-1 border-t border-white/10">
                                                                    <span className="text-[10px] font-bold text-white uppercase tracking-wider">{t('properties.totalMonthlyAmount', 'Total Monthly Amount')}:</span>
                                                                    <span className="font-mono text-sm font-black text-emerald-300">
                                                                        ₹{((property.privateDeal.agreedRent || 0) + (property.privateDeal.maintenanceIncluded ? (property.privateDeal.maintenanceAmount || maintenanceConfig.fee) : 0)).toLocaleString('en-IN')}/{t('properties.mo', 'mo')}
                                                                    </span>
                                                                </div>
                                                                <div className="pt-1 border-t border-white/10">
                                                                    <span className="text-[10px] font-bold text-emerald-200/80 uppercase tracking-wider block">{t('properties.agreedLeasePeriod', 'Agreed Lease Period')}:</span>
                                                                    <div className="font-bold text-white flex items-center justify-between pt-0.5">
                                                                        <span>{formatDateRange(property.privateDeal.agreedStartDate || property.privateDeal.startDate, property.privateDeal.agreedEndDate || property.privateDeal.endDate)}</span>
                                                                    </div>
                                                                    {calculateLeaseDuration(property.privateDeal.agreedStartDate || property.privateDeal.startDate, property.privateDeal.agreedEndDate || property.privateDeal.endDate)?.text && (
                                                                        <span className="text-[10px] font-mono text-emerald-300 block">
                                                                            {calculateLeaseDuration(property.privateDeal.agreedStartDate || property.privateDeal.startDate, property.privateDeal.agreedEndDate || property.privateDeal.endDate).text}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            </div>
                                                            <p className="text-[10px] text-white/75 leading-relaxed italic">
                                                                🔒 {t('properties.privateDealLockedNotice', 'This price, maintenance coverage, and lease period are locked for your booking until {date}.', { date: new Date(property.privateDeal.expiresAt).toLocaleDateString() })}
                                                            </p>
                                                        </div>
                                                    )}

                                                    <button
                                                        type="button"
                                                        disabled={bookingLoading || isNotBookable}
                                                        onClick={handleBooking}
                                                        className="w-full py-4 rounded-2xl font-black flex items-center justify-center gap-2 bg-white text-primary hover:scale-[1.02] active:scale-[0.98] transition-all shadow-xl shadow-black/10 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                                    >
                                                        <Wallet className="w-5 h-5 text-primary" />
                                                        {bookingLoading
                                                            ? t('properties.processingBooking', 'Processing Booking...')
                                                            : property.bookingType === 'free'
                                                            ? t('properties.submitFreeBooking', 'Submit Free Booking')
                                                            : property.privateDeal
                                                            ? `${t('properties.proceedToBookAt', 'Proceed to Book at')} ₹${property.privateDeal.agreedRent?.toLocaleString('en-IN')}`
                                                            : t('properties.proceedToBook', 'Proceed to Book')}
                                                    </button>

                                                    {!property.privateDeal && user?.role !== 'manager' && (
                                                        <>
                                                            {property.negotiation?.enabled ? (
                                                                property.negotiationEligibility?.eligible ? (
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => {
                                                                            setOfferRent(String(Math.round((property.rentAmount || 0) * 0.95)));
                                                                            setOfferStartDate(startDate || getSevenDaysOutStr());
                                                                            setOfferEndDate(endDate || getOneMonthSevenDaysOutStr());
                                                                            setShowNegotiationModal(true);
                                                                        }}
                                                                        className="w-full py-3 rounded-2xl font-bold flex items-center justify-center gap-2 bg-white/10 hover:bg-white/20 text-white transition-all text-xs border border-white/20 uppercase tracking-wider"
                                                                    >
                                                                        <Handshake className="w-4 h-4 text-emerald-400" />
                                                                        {t('properties.negotiateRentOffer', 'Negotiate Rent / Make an Offer')}
                                                                    </button>
                                                                ) : property.negotiationEligibility?.reason === 'active_negotiation_exists' ? (
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => navigate('/my-negotiations')}
                                                                        className="w-full py-3 rounded-2xl font-bold flex items-center justify-center gap-2 bg-blue-500/20 hover:bg-blue-500/30 text-blue-300 transition-all text-xs border border-blue-500/40 uppercase tracking-wider"
                                                                    >
                                                                        <Clock className="w-4 h-4 text-blue-400" />
                                                                        {t('properties.activeDealInProgress', 'Active Deal in Progress → View Offer')}
                                                                    </button>
                                                                ) : property.negotiationEligibility?.reason === 'requires_visit' ? (
                                                                    <div className="p-3 rounded-xl bg-white/5 border border-white/10 text-white/70 text-xs flex items-center gap-2">
                                                                        <Info className="w-4 h-4 text-blue-400 shrink-0" />
                                                                        <span>{t('properties.negotiationUnlockedAfterVisit', 'Rent negotiation is unlocked after requesting a visit.')}</span>
                                                                    </div>
                                                                ) : null
                                                            ) : (
                                                                <div className="text-center py-1">
                                                                    <span className="text-[10px] font-black uppercase tracking-widest text-white/40">
                                                                        {t('properties.fixedListingPrice', 'Fixed Listing Price')}
                                                                    </span>
                                                                </div>
                                                            )}
                                                        </>
                                                    )}
                                                </div>
                                            )}
                                        </>
                                    ) : (
                                        /* Visit Request Form */
                                        <div className="space-y-4">
                                            {!existingVisit ? (
                                                <>
                                                    <div className="space-y-1">
                                                        <label className="text-[10px] font-black text-white/40 uppercase tracking-widest pl-1">{t('properties.preferredVisitDate', 'Preferred Visit Date')}</label>
                                                        <input
                                                            type="date"
                                                            value={visitDate}
                                                            onChange={(e) => setVisitDate(e.target.value)}
                                                            min={new Date().toISOString().split('T')[0]}
                                                            className="w-full min-w-0 box-border px-4 py-3.5 rounded-2xl bg-white/5 border border-white/10 text-white font-black hover:bg-white/10 focus:outline-none focus:ring-2 focus:ring-white/20 transition-all text-sm"
                                                            style={{ colorScheme: 'dark' }}
                                                        />
                                                    </div>

                                                    <div className="space-y-1">
                                                        <label className="text-[10px] font-black text-white/40 uppercase tracking-widest pl-1">{t('properties.preferredTimeSlot', 'Preferred Time Slot')}</label>
                                                        <select
                                                            value={visitSlot}
                                                            onChange={(e) => setVisitSlot(e.target.value)}
                                                            className="w-full min-w-0 box-border px-4 py-3.5 rounded-2xl bg-white/5 border border-white/10 text-white font-black hover:bg-white/10 focus:outline-none focus:ring-2 focus:ring-white/20 transition-all text-sm appearance-none cursor-pointer"
                                                            style={{ colorScheme: 'dark' }}
                                                        >
                                                            {['09:00 AM - 10:00 AM', '10:00 AM - 11:00 AM', '11:00 AM - 12:00 PM', '02:00 PM - 03:00 PM', '04:00 PM - 05:00 PM', '05:00 PM - 06:00 PM'].map(slot => {
                                                                const isPast = isSlotInPastForDate(visitDate, slot);
                                                                return (
                                                                    <option key={slot} value={slot} disabled={isPast} className={cn("bg-slate-900 text-white font-bold", isPast && "text-white/30 italic")}>
                                                                        {slot} {isPast ? `(${t('properties.passed', 'Passed')})` : ''}
                                                                    </option>
                                                                );
                                                            })}
                                                        </select>
                                                    </div>

                                                    {visitError && (
                                                        <div className="p-3 bg-rose-500/20 border border-rose-500/40 rounded-xl flex items-center gap-2 text-white text-xs">
                                                            <XCircle className="w-4 h-4 text-rose-300 flex-shrink-0" />
                                                            <span>{visitError}</span>
                                                        </div>
                                                    )}

                                                    <button
                                                        type="button"
                                                        disabled={visitLoading}
                                                        onClick={async () => {
                                                            if (!user) {
                                                                navigate('/login', { state: { from: `/properties/${id}`, activeBookingTab: 'visit' } });
                                                                return;
                                                            }
                                                            if (!visitDate) {
                                                                setVisitError(t('properties.selectVisitDateError', 'Please select a preferred visit date.'));
                                                                return;
                                                            }
                                                            if (isSlotInPastForDate(visitDate, visitSlot)) {
                                                                setVisitError(t('properties.slotPassedError', 'Selected date and time slot has already passed. Please select an upcoming slot.'));
                                                                return;
                                                            }
                                                            setVisitLoading(true);
                                                            setVisitSuccess(false);
                                                            setVisitError('');
                                                            try {
                                                                const res = await visitService.requestVisit({
                                                                    propertyId: id,
                                                                    visitDate,
                                                                    timeSlot: visitSlot
                                                                });
                                                                setVisitSuccess(true);
                                                                setExistingVisit(res.data?.data || res.data);
                                                            } catch (err) {
                                                                setVisitError(err.response?.data?.message || t('properties.failedSubmitVisitError', 'Failed to submit visit request. Please try again.'));
                                                            } finally {
                                                                setVisitLoading(false);
                                                            }
                                                        }}
                                                        className="w-full py-4 rounded-2xl font-black flex items-center justify-center gap-2 bg-white text-primary hover:scale-[1.02] active:scale-[0.98] transition-all shadow-xl shadow-black/10 disabled:opacity-50 cursor-pointer"
                                                    >
                                                        <Calendar className="w-5 h-5 text-primary" />
                                                        {visitLoading ? t('properties.sendingRequestToManager', 'Sending request to manager...') : t('properties.requestPropertyVisit', 'Request Property Visit')}
                                                    </button>
                                                </>
                                            ) : (
                                                /* Handle existing visit statuses */
                                                <div className="space-y-4">
                                                    {visitSuccess && (
                                                        <div className="p-3 bg-emerald-500/20 border border-emerald-500/40 rounded-xl flex items-center gap-2 text-white text-xs">
                                                            <CheckCircle2 className="w-4 h-4 text-emerald-300 flex-shrink-0" />
                                                            <span>{t('properties.visitRequestSubmittedSuccess', 'Visit request submitted successfully! Pending manager review.')}</span>
                                                        </div>
                                                    )}
                                                    <div className="p-4 rounded-2xl bg-white/10 border border-white/10 backdrop-blur-md space-y-2">
                                                        <div className="flex justify-between items-center">
                                                            <p className="text-xs font-black uppercase tracking-wider text-white/80">{t('properties.visitRequestDetails', 'Visit Request Details')}</p>
                                                            <span className={cn(
                                                                "px-2 py-0.5 rounded text-[8px] font-black uppercase tracking-wider",
                                                                existingVisit.status === 'approved' && !existingVisit.isExpired && "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30",
                                                                existingVisit.status === 'approved' && existingVisit.isExpired && "bg-rose-500/20 text-rose-300 border border-rose-500/30",
                                                                existingVisit.status === 'pending' && !existingVisit.isExpired && "bg-amber-500/20 text-amber-300 border border-amber-500/30",
                                                                existingVisit.status === 'pending' && existingVisit.isExpired && "bg-rose-500/20 text-rose-300 border border-rose-500/30",
                                                                existingVisit.status === 'reschedule_pending' && "bg-indigo-500/20 text-indigo-300 border border-indigo-500/30",
                                                                existingVisit.status === 'completed' && "bg-blue-500/20 text-blue-300 border border-blue-500/30",
                                                                (existingVisit.status === 'rejected' || existingVisit.status === 'cancelled') && "bg-rose-500/20 text-rose-300 border border-rose-500/30"
                                                            )}>
                                                                {existingVisit.status === 'reschedule_pending'
                                                                    ? t('properties.rescheduleProposed', 'Reschedule Proposed')
                                                                    : (existingVisit.status === 'approved' && existingVisit.isExpired
                                                                        ? t('properties.slotExpired', 'Slot Expired')
                                                                        : (existingVisit.status === 'pending' && existingVisit.isExpired
                                                                            ? t('properties.slotExpired', 'Slot Expired')
                                                                            : existingVisit.status))}
                                                            </span>
                                                        </div>
                                                        <p className="text-xs text-white/70">
                                                            {t('properties.scheduledDate', 'Scheduled Date:')} <span className="font-bold text-white">{new Date(existingVisit.visitDate).toLocaleDateString()}</span>
                                                        </p>
                                                        <p className="text-xs text-white/70">
                                                            {t('properties.timeSlot', 'Time Slot:')} <span className="font-bold text-white">{existingVisit.timeSlot}</span>
                                                        </p>
                                                    </div>

                                                    {existingVisit.status === 'reschedule_pending' && (
                                                        <div className="p-4 rounded-2xl bg-indigo-500/10 border border-indigo-500/30 backdrop-blur-md space-y-3">
                                                            <div className="flex justify-between items-center">
                                                                <p className="text-xs font-black uppercase tracking-wider text-indigo-300">{t('properties.newSlotProposed', 'New Slot Proposed')}</p>
                                                                <span className="px-2 py-0.5 rounded text-[8px] font-black uppercase tracking-wider bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                                                                    {t('properties.actionRequired', 'Action Required')}
                                                                </span>
                                                            </div>
                                                            <p className="text-xs text-white/80">
                                                                {t('properties.managerProposedNewSlot', 'The manager proposed a new time slot for your property visit:')}
                                                            </p>
                                                            <div className="bg-black/40 p-3 rounded-xl border border-white/10 space-y-1">
                                                                <p className="text-xs text-white/70">
                                                                    {t('properties.proposedDate', 'Proposed Date:')} <span className="font-bold text-indigo-300">{existingVisit.rescheduledSlot?.visitDate ? new Date(existingVisit.rescheduledSlot.visitDate).toLocaleDateString() : 'N/A'}</span>
                                                                </p>
                                                                <p className="text-xs text-white/70">
                                                                    {t('properties.proposedSlot', 'Proposed Slot:')} <span className="font-bold text-indigo-300">{existingVisit.rescheduledSlot?.timeSlot || 'N/A'}</span>
                                                                </p>
                                                                {existingVisit.rescheduledSlot?.note && (
                                                                    <p className="text-xs text-white/60 italic pt-1 border-t border-white/10 mt-1">
                                                                        {t('properties.note', 'Note:')} "{existingVisit.rescheduledSlot.note}"
                                                                    </p>
                                                                )}
                                                            </div>

                                                            {rescheduleResponseError && (
                                                                <div className="p-2.5 bg-rose-500/20 border border-rose-500/40 rounded-xl text-rose-300 text-xs">
                                                                    {rescheduleResponseError}
                                                                </div>
                                                            )}

                                                            <div className="flex gap-2 pt-1">
                                                                <button
                                                                    type="button"
                                                                    disabled={rescheduleResponding}
                                                                    onClick={async () => {
                                                                        setRescheduleResponding(true);
                                                                        setRescheduleResponseError('');
                                                                        try {
                                                                            const res = await visitService.respondReschedule(existingVisit._id, { action: 'accept' });
                                                                            setExistingVisit(res.data?.data || res.data);
                                                                        } catch (err) {
                                                                            setRescheduleResponseError(err.response?.data?.message || t('properties.failedAcceptReschedule', 'Failed to accept reschedule proposal.'));
                                                                        } finally {
                                                                            setRescheduleResponding(false);
                                                                        }
                                                                    }}
                                                                    className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black uppercase tracking-wider transition-all disabled:opacity-50"
                                                                >
                                                                    {rescheduleResponding ? t('properties.confirming', 'Confirming...') : t('properties.acceptNewTime', 'Accept New Time')}
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    disabled={rescheduleResponding}
                                                                    onClick={async () => {
                                                                        setRescheduleResponding(true);
                                                                        setRescheduleResponseError('');
                                                                        try {
                                                                            await visitService.respondReschedule(existingVisit._id, { action: 'decline' });
                                                                            setExistingVisit(null);
                                                                        } catch (err) {
                                                                            setRescheduleResponseError(err.response?.data?.message || t('properties.failedDeclineReschedule', 'Failed to decline reschedule proposal.'));
                                                                        } finally {
                                                                            setRescheduleResponding(false);
                                                                        }
                                                                    }}
                                                                    className="flex-1 py-2.5 rounded-xl bg-rose-600/80 hover:bg-rose-600 text-white text-xs font-black uppercase tracking-wider transition-all disabled:opacity-50"
                                                                >
                                                                    {rescheduleResponding ? t('properties.declining', 'Declining...') : t('properties.decline', 'Decline')}
                                                                </button>
                                                            </div>
                                                        </div>
                                                    )}

                                                    {existingVisit.status === 'pending' && (
                                                        existingVisit.isExpired ? (
                                                            <div className="space-y-2">
                                                                <p className="text-[11px] text-center text-rose-300 italic">
                                                                    {t('properties.visitSlotPassedUnconfirmed', 'The requested visit slot has passed without manager confirmation. You can request a new visit slot.')}
                                                                </p>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => setExistingVisit(null)}
                                                                    className="w-full py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-all"
                                                                >
                                                                    {t('properties.requestNewVisitSlot', 'Request a New Visit Slot')}
                                                                </button>
                                                            </div>
                                                        ) : (
                                                            <p className="text-[10px] text-center text-white/60 italic">
                                                                {t('properties.visitPendingReviewDesc', 'Visit is pending manager review. You will be notified once approved or rescheduled.')}
                                                            </p>
                                                        )
                                                    )}

                                                    {existingVisit.status === 'approved' && (
                                                        existingVisit.isExpired ? (
                                                            <div className="space-y-2">
                                                                <p className="text-[11px] text-center text-rose-300 italic">
                                                                    {t('properties.visitScheduledTimePassed', 'The scheduled time for this visit has already passed.')}
                                                                </p>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => setExistingVisit(null)}
                                                                    className="w-full py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-all"
                                                                >
                                                                    {t('properties.requestNewVisitSlot', 'Request a New Visit Slot')}
                                                                </button>
                                                            </div>
                                                        ) : (
                                                            <p className="text-[10px] text-center text-white/60 italic">
                                                                {t('properties.visitScheduledMeetManager', 'Visit is scheduled! You can meet the manager at the property on the scheduled slot.')}
                                                            </p>
                                                        )
                                                    )}

                                                    {(existingVisit.status === 'rejected' || existingVisit.status === 'cancelled') && (
                                                        <div className="space-y-2">
                                                            <p className="text-[11px] text-center text-white/60 italic">
                                                                {t('properties.visitStatusPastDesc', 'This visit was {status}. You may request a new visit if interested.', { status: existingVisit.status })}
                                                            </p>
                                                            <button
                                                                type="button"
                                                                onClick={() => setExistingVisit(null)}
                                                                className="w-full py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-all"
                                                            >
                                                                {t('properties.requestAnotherVisit', 'Request Another Visit')}
                                                            </button>
                                                        </div>
                                                    )}

                                                    {existingVisit.status === 'completed' && (
                                                        (!existingVisit.feedback || !existingVisit.feedback.submittedAt) ? (
                                                            <div className="p-4 rounded-2xl bg-white/10 border border-white/10 backdrop-blur-md space-y-4 text-xs">
                                                                <div className="border-b border-white/10 pb-2">
                                                                    <p className="font-black text-indigo-300 uppercase tracking-wider text-[10px]">{t('properties.mandatoryVisitReview', 'Mandatory Visit Review')}</p>
                                                                    <p className="text-[9px] text-white/60">{t('properties.mandatoryVisitReviewDesc', 'Please share your experience to complete the visit request.')}</p>
                                                                </div>

                                                                <div className="space-y-3">
                                                                    {[
                                                                        { label: t('properties.overallExperience', 'Overall Experience'), val: feedbackRating, setVal: setFeedbackRating },
                                                                        { label: t('properties.propertyCondition', 'Property Condition'), val: feedbackCondition, setVal: setFeedbackCondition },
                                                                        { label: t('properties.managerExperience', 'Manager Experience'), val: feedbackManager, setVal: setFeedbackManager },
                                                                        { label: t('properties.cleanliness', 'Cleanliness'), val: feedbackCleanliness, setVal: setFeedbackCleanliness },
                                                                        { label: t('properties.locationSatisfaction', 'Location Satisfaction'), val: feedbackLocation, setVal: setFeedbackLocation }
                                                                    ].map(item => (
                                                                        <div key={item.label} className="flex justify-between items-center">
                                                                            <span className="text-[10px] font-bold text-white/80">{item.label}</span>
                                                                            <div className="flex gap-1">
                                                                                {[1, 2, 3, 4, 5].map(star => (
                                                                                    <button
                                                                                        type="button"
                                                                                        key={star}
                                                                                        onClick={() => item.setVal(star)}
                                                                                        className="focus:outline-none"
                                                                                    >
                                                                                        <Star className={cn(
                                                                                            "w-3.5 h-3.5 transition-colors",
                                                                                            star <= item.val ? "text-amber-400 fill-amber-400" : "text-white/20"
                                                                                        )} />
                                                                                    </button>
                                                                                ))}
                                                                            </div>
                                                                        </div>
                                                                    ))}
                                                                </div>

                                                                <div className="space-y-1">
                                                                    <label className="text-[9px] font-black uppercase text-white/40">{t('properties.commentsSuggestions', 'Comments & Suggestions')}</label>
                                                                    <textarea
                                                                        rows={3}
                                                                        value={feedbackComments}
                                                                        onChange={(e) => setFeedbackComments(e.target.value)}
                                                                        placeholder={t('properties.describeVisitExperience', 'Describe the visit experience...')}
                                                                        className="w-full p-2.5 rounded-xl bg-black border border-white/10 text-white text-xs focus:outline-none focus:ring-1 focus:ring-indigo-500"
                                                                    />
                                                                </div>

                                                                <div className="flex justify-between items-center bg-white/5 p-2 rounded-xl border border-white/5">
                                                                    <span className="text-[10px] font-bold text-white/80">{t('properties.wouldYouRecommend', 'Would you recommend this property?')}</span>
                                                                    <div className="flex gap-1.5">
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => setFeedbackRecommend(true)}
                                                                            className={cn(
                                                                                "px-2.5 py-1 rounded-lg text-[9px] font-black uppercase tracking-wider transition-all",
                                                                                feedbackRecommend ? "bg-emerald-500 text-white" : "bg-white/5 text-white/60"
                                                                            )}
                                                                        >
                                                                            {t('common.yes', 'Yes')}
                                                                        </button>
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => setFeedbackRecommend(false)}
                                                                            className={cn(
                                                                                "px-2.5 py-1 rounded-lg text-[9px] font-black uppercase tracking-wider transition-all",
                                                                                !feedbackRecommend ? "bg-rose-500 text-white" : "bg-white/5 text-white/60"
                                                                            )}
                                                                        >
                                                                            {t('common.no', 'No')}
                                                                        </button>
                                                                    </div>
                                                                </div>

                                                                <button
                                                                    type="button"
                                                                    disabled={feedbackSubmitting}
                                                                    onClick={async () => {
                                                                        setFeedbackSubmitting(true);
                                                                        try {
                                                                            const res = await visitService.submitFeedback(existingVisit._id, {
                                                                                rating: feedbackRating,
                                                                                propertyCondition: feedbackCondition,
                                                                                managerExperience: feedbackManager,
                                                                                cleanliness: feedbackCleanliness,
                                                                                locationSatisfaction: feedbackLocation,
                                                                                comments: feedbackComments,
                                                                                recommend: feedbackRecommend
                                                                            });
                                                                            setExistingVisit(res.data);
                                                                        } catch (err) {
                                                                            alert(t('properties.failedSubmitFeedback', 'Failed to submit feedback. Please try again.'));
                                                                        } finally {
                                                                            setFeedbackSubmitting(false);
                                                                        }
                                                                    }}
                                                                    className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-black uppercase tracking-wider transition-all disabled:opacity-50"
                                                                >
                                                                    {feedbackSubmitting ? t('properties.submittingReview', 'Submitting Review...') : t('properties.submitReviewCompleteVisit', 'Submit Review & Complete Visit')}
                                                                </button>
                                                            </div>
                                                        ) : (
                                                            existingVisit.notInterested ? (
                                                                <div className="p-4 rounded-2xl bg-white/5 border border-white/10 text-center space-y-1">
                                                                    <p className="text-xs font-bold text-white/80">{t('properties.workflowClosed', 'Workflow Closed')}</p>
                                                                    <p className="text-[10px] text-white/50">{t('properties.workflowClosedDesc', 'You have marked this property as not interested. Thank you for your feedback!')}</p>
                                                                </div>
                                                            ) : (
                                                                <div className="p-4 rounded-2xl bg-white/10 border border-white/10 backdrop-blur-md space-y-3">
                                                                    <p className="text-xs font-bold text-center text-indigo-300">{t('properties.visitReviewSubmitted', 'Visit Review Submitted!')}</p>
                                                                    <p className="text-[10px] text-center text-white/60">{t('properties.interestedInBooking', 'Are you interested in proceeding to book this property?')}</p>
                                                                    
                                                                    <div className="flex gap-2">
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => setActiveBookingTab('book')}
                                                                            className="flex-1 py-2.5 rounded-xl bg-white text-primary text-xs font-black uppercase hover:scale-[1.02] active:scale-[0.98] transition-all"
                                                                        >
                                                                            {t('properties.proceedToBook', 'Proceed to Book')}
                                                                        </button>
                                                                        <button
                                                                            type="button"
                                                                            onClick={async () => {
                                                                                try {
                                                                                    const res = await visitService.setNotInterested(existingVisit._id);
                                                                                    setExistingVisit(res.data);
                                                                                } catch (err) {
                                                                                    alert(t('properties.failedUpdateStatus', 'Failed to update status. Please try again.'));
                                                                                }
                                                                            }}
                                                                            className="flex-1 py-2.5 rounded-xl bg-rose-500 text-white text-xs font-black uppercase hover:scale-[1.02] active:scale-[0.98] transition-all"
                                                                        >
                                                                            {t('properties.notInterested', 'Not Interested')}
                                                                        </button>
                                                                    </div>
                                                                </div>
                                                            )
                                                        )
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    <p className="text-center text-[10px] text-white/40 font-bold uppercase tracking-[0.2em]">
                                        {property.bookingType === 'free' ? t('properties.noCreditCardNeeded', 'No Credit Card Needed') : t('properties.secureTransaction100', '100% Secure Transaction')}
                                    </p>
                                </div>

                        {/* ═══════════════════════════════════════════════════════════
                            PREMIUM PROPERTY MANAGER CONTACT & RELATIONSHIP SECTION
                            ═══════════════════════════════════════════════════════════ */}
                        {(() => {
                            const mgr = property.manager;
                            const managerName = mgr?.name || (mgr?.firstName ? `${mgr.firstName} ${mgr?.lastName || ''}`.trim() : null);
                            const hasManager = Boolean(mgr && (managerName || mgr.email || mgr.phone || mgr.phoneNumber));
                            const managerInitials = (mgr?.firstName?.[0] || mgr?.name?.[0] || 'M') + (mgr?.lastName?.[0] || '');

                            const hasActiveBooking = Boolean(
                                existingBooking && (
                                    existingBooking.status === 'active' ||
                                    existingBooking.status === 'confirmed' ||
                                    existingBooking.status === 'approved' ||
                                    existingBooking.paymentStatus === 'paid'
                                )
                            );
                            const hasActiveLeaseOnProp = Boolean(activeLease);
                            const isChatAvailable = Boolean(hasManager && mgr?._id && (hasActiveBooking || hasActiveLeaseOnProp));

                            return (
                                <div className="p-7 sm:p-8 rounded-[2.25rem] bg-card border border-border shadow-lg space-y-6">
                                    {/* Card Header Tag */}
                                    <div className="flex items-center justify-between">
                                        <span className="text-[10px] font-black uppercase tracking-[0.25em] text-primary flex items-center gap-1.5">
                                            <span className="w-2 h-2 rounded-full bg-primary animate-pulse" />
                                            {t('properties.propertyManager', 'Property Manager')}
                                        </span>
                                        {hasManager ? (
                                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/20 text-emerald-600 dark:text-emerald-400 text-[10px] font-black uppercase tracking-wider">
                                                <ShieldCheck className="w-3 h-3" /> {t('properties.assignedManager', 'Assigned Manager')}
                                            </span>
                                        ) : (
                                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-muted border border-border text-muted-foreground text-[10px] font-bold uppercase tracking-wider">
                                                {t('properties.unassigned', 'Unassigned')}
                                            </span>
                                        )}
                                    </div>

                                    {/* Manager Profile Row */}
                                    <div className="flex items-center gap-4">
                                        {mgr?.avatar ? (
                                            <img
                                                src={mgr.avatar}
                                                alt={managerName || 'Manager'}
                                                className="w-14 h-14 rounded-2xl object-cover border border-border shadow-md"
                                                onError={(e) => {
                                                    e.target.onerror = null;
                                                    e.target.src = DEFAULT_PLACEHOLDER_SVG;
                                                }}
                                            />
                                        ) : (
                                            <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-emerald-600 to-teal-700 dark:from-emerald-500 dark:to-cyan-600 flex items-center justify-center text-xl font-black text-white shadow-lg shadow-emerald-500/20">
                                                {hasManager ? managerInitials.toUpperCase() : '?'}
                                            </div>
                                        )}
                                        <div className="space-y-0.5 min-w-0 flex-1">
                                            <h3 className="text-base sm:text-lg font-black text-foreground truncate">
                                                {hasManager ? managerName || mgr.email : t('properties.managerNotAssigned', 'Manager not assigned')}
                                            </h3>
                                            <p className="text-xs text-muted-foreground font-medium">
                                                {hasManager ? t('properties.dedicatedPropertyManager', 'Dedicated Property Manager') : t('properties.noManagerAssigned', 'No manager currently assigned')}
                                            </p>
                                        </div>
                                    </div>

                                    {/* Contact Details List */}
                                    {hasManager ? (
                                        <div className="space-y-2.5 pt-1">
                                            {/* Phone Row */}
                                            <div className="flex items-center justify-between p-3 rounded-2xl bg-muted/40 border border-border/60 text-xs">
                                                <div className="flex items-center gap-2.5 min-w-0">
                                                    <div className="w-7 h-7 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                                                        <Phone className="w-3.5 h-3.5" />
                                                    </div>
                                                    <span className="font-bold text-foreground truncate">
                                                        {mgr.phone || mgr.phoneNumber || t('properties.phoneNotAvailable', 'Phone not available')}
                                                    </span>
                                                </div>
                                                {(mgr.phone || mgr.phoneNumber) && (
                                                    <a
                                                        href={`tel:${mgr.phone || mgr.phoneNumber}`}
                                                        className="px-3 py-1.5 rounded-xl bg-primary/10 hover:bg-primary text-primary hover:text-primary-foreground font-black text-[11px] uppercase tracking-wider transition-colors shrink-0"
                                                    >
                                                        {t('properties.call', 'Call')}
                                                    </a>
                                                )}
                                            </div>

                                            {/* Email Row */}
                                            <div className="flex items-center justify-between p-3 rounded-2xl bg-muted/40 border border-border/60 text-xs">
                                                <div className="flex items-center gap-2.5 min-w-0">
                                                    <div className="w-7 h-7 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                                                        <Mail className="w-3.5 h-3.5" />
                                                    </div>
                                                    <span className="font-bold text-foreground truncate">
                                                        {mgr.email || t('properties.emailNotAvailable', 'Email not available')}
                                                    </span>
                                                </div>
                                                {mgr.email && (
                                                    <a
                                                        href={`mailto:${mgr.email}`}
                                                        className="px-3 py-1.5 rounded-xl bg-primary/10 hover:bg-primary text-primary hover:text-primary-foreground font-black text-[11px] uppercase tracking-wider transition-colors shrink-0"
                                                    >
                                                        {t('properties.email', 'Email')}
                                                    </a>
                                                )}
                                            </div>

                                            {/* Quick Contact Action Buttons */}
                                            <div className="grid grid-cols-2 gap-2.5 pt-1">
                                                {(mgr.phone || mgr.phoneNumber) ? (
                                                    <a
                                                        href={`tel:${mgr.phone || mgr.phoneNumber}`}
                                                        className="py-2.5 px-3 rounded-xl bg-muted hover:bg-primary/10 border border-border hover:border-primary/30 text-foreground hover:text-primary font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 transition-all cursor-pointer"
                                                    >
                                                        <Phone className="w-3.5 h-3.5 text-primary" />
                                                        <span>{t('properties.callManager', 'Call Manager')}</span>
                                                    </a>
                                                ) : (
                                                    <button
                                                        disabled
                                                        className="py-2.5 px-3 rounded-xl bg-muted/40 border border-border/40 text-muted-foreground/50 font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 cursor-not-allowed"
                                                    >
                                                        <Phone className="w-3.5 h-3.5" />
                                                        <span>{t('properties.noPhone', 'No Phone')}</span>
                                                    </button>
                                                )}

                                                {mgr.email ? (
                                                    <a
                                                        href={`mailto:${mgr.email}`}
                                                        className="py-2.5 px-3 rounded-xl bg-muted hover:bg-primary/10 border border-border hover:border-primary/30 text-foreground hover:text-primary font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 transition-all cursor-pointer"
                                                    >
                                                        <Mail className="w-3.5 h-3.5 text-primary" />
                                                        <span>{t('properties.emailManager', 'Email Manager')}</span>
                                                    </a>
                                                ) : (
                                                    <button
                                                        disabled
                                                        className="py-2.5 px-3 rounded-xl bg-muted/40 border border-border/40 text-muted-foreground/50 font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 cursor-not-allowed"
                                                    >
                                                        <Mail className="w-3.5 h-3.5" />
                                                        <span>{t('properties.noEmail', 'No Email')}</span>
                                                    </button>
                                                )}
                                            </div>
                                        </div>
                                    ) : (
                                        <div className="p-4 rounded-2xl bg-muted/30 border border-dashed border-border text-center">
                                            <p className="text-xs text-muted-foreground font-medium">
                                                {t('properties.noManagerAssignedDesc', 'No manager is currently assigned to this property.')}
                                            </p>
                                        </div>
                                    )}

                                    {/* Chat Relationship Guard */}
                                    <div className="pt-2 border-t border-border/60">
                                        {isChatAvailable ? (
                                            <button
                                                onClick={handleChat}
                                                className="w-full py-3.5 rounded-2xl bg-primary text-primary-foreground font-black hover:opacity-90 transition-all text-xs uppercase tracking-widest flex items-center justify-center gap-2 cursor-pointer shadow-lg"
                                            >
                                                <MessageSquare className="w-4 h-4" /> {t('properties.chatWithManager', 'Chat with Manager')}
                                            </button>
                                        ) : (
                                            <div className="space-y-1.5 text-center">
                                                <button
                                                    disabled
                                                    className="w-full py-3.5 rounded-2xl bg-muted/50 border border-border text-muted-foreground/60 font-black text-xs uppercase tracking-widest flex items-center justify-center gap-2 cursor-not-allowed"
                                                >
                                                    <MessageSquare className="w-4 h-4 text-muted-foreground/40" /> {t('properties.chatAvailableAfterBooking', 'Chat available after booking')}
                                                </button>
                                                <p className="text-[10px] text-muted-foreground font-medium">
                                                    {t('properties.chatAvailableDesc', 'Chat becomes available once you have an approved booking or active lease for this property.')}
                                                </p>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            );
                        })()}

                        {/* Social Proof */}
                        <div className="p-6 rounded-[2.5rem] bg-card border border-border shadow-sm space-y-4">
                            <div className="flex items-center gap-3">
                                <div className="flex -space-x-2">
                                    {[1, 2, 3].map(i => (
                                        <div key={i} className="w-8 h-8 rounded-full border-2 border-background bg-gradient-to-br from-primary to-indigo-600 flex items-center justify-center text-[10px] font-black text-white shadow-lg">
                                            {['JD', 'SK', 'AL'][i - 1]}
                                        </div>
                                    ))}
                                </div>
                                <p className="text-xs font-black text-muted-foreground/60 uppercase tracking-widest">
                                    <span className="text-primary">{t('properties.othersViewedToday', '{count} others viewed today', { count: 12 })}</span>
                                </p>
                            </div>
                            <div className="p-3 rounded-xl bg-primary/5 border border-primary/10">
                                <p className="text-[10px] text-primary font-black uppercase tracking-[0.2em] flex items-center gap-2">
                                    <Zap className="w-3 h-3" /> {t('properties.highDemandProperty', 'High Demand Property')}
                                </p>
                            </div>
                        </div>
                    </div>
                )}
            </div>

            {/* ══ FEATURE 1: NEARBY / AROUND THIS LOCATION ══ */}
            {property && (
                <NearbyPropertiesSection
                    property={property}
                    onSaveProperty={handleSaveItem}
                    savedPropertyIds={savedPropertyIds}
                    onToggleCompare={handleToggleCompare}
                    comparePropertyIds={comparePropertyIds}
                />
            )}

            {/* ══ FEATURE 2: SIMILAR PROPERTIES (PERSONALIZED RECOMMENDATIONS) ══ */}
            {property && (
                <SimilarPropertiesSection
                    property={property}
                    onSaveProperty={handleSaveItem}
                    savedPropertyIds={savedPropertyIds}
                    onToggleCompare={handleToggleCompare}
                    comparePropertyIds={comparePropertyIds}
                />
            )}

            {/* ══ FLOATING TOAST NOTIFICATION ══ */}
            <AnimatePresence>
                {toastMessage && (
                    <motion.div
                        initial={{ opacity: 0, y: -20, scale: 0.95 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: -20, scale: 0.95 }}
                        className={cn(
                            "fixed top-6 left-1/2 -translate-x-1/2 z-[110] max-w-[calc(100vw-32px)] px-4 sm:px-6 py-2.5 sm:py-3 rounded-full text-xs font-black shadow-2xl backdrop-blur-md flex items-center gap-2 border text-center",
                            toastMessage.type === 'error'
                                ? "bg-rose-500/95 text-white border-rose-400/40 shadow-rose-500/20"
                                : "bg-slate-950/95 text-emerald-400 border-emerald-500/40 shadow-emerald-950/40"
                        )}
                    >
                        <span className="truncate">{toastMessage.text}</span>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* ══ FLOATING COMPARE TRAY ══ */}
            <AnimatePresence>
                {compareList.length > 0 && (
                    <motion.div
                        initial={{ y: 80, opacity: 0 }}
                        animate={{ y: 0, opacity: 1 }}
                        exit={{ y: 80, opacity: 0 }}
                        className="fixed bottom-6 sm:bottom-8 left-1/2 -translate-x-1/2 z-[100] max-w-[calc(100vw-24px)] w-max flex items-center gap-2 sm:gap-4 px-3 sm:px-6 py-2 sm:py-3 rounded-[1.75rem] bg-slate-950/95 text-white shadow-2xl shadow-emerald-950/60 border border-emerald-500/40 backdrop-blur-md"
                    >
                        <Scale className="w-4 h-4 sm:w-5 sm:h-5 text-emerald-400 flex-shrink-0" />
                        <span className="text-white font-black text-[11px] sm:text-xs truncate max-w-[110px] xs:max-w-[140px] sm:max-w-none">
                            {compareList.length} {compareList.length > 1 ? t('properties.propertiesSelected', 'properties selected') : t('properties.propertySelected', 'property selected')}
                        </span>
                        <button
                            type="button"
                            onClick={() => navigate('/compare', { state: { compareList } })}
                            className="px-2.5 sm:px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-[10px] sm:text-xs uppercase tracking-wider transition-all shadow-md cursor-pointer shrink-0"
                        >
                            {t('properties.compareNow', 'Compare Now →')}
                        </button>
                        <button
                            type="button"
                            onClick={() => setCompareList([])}
                            className="p-1 sm:p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-all cursor-pointer shrink-0"
                        >
                            <X className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                        </button>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* ══ PROPERTY INFORMATION DRAWER / MODAL ══ */}
            <AnimatePresence>
                {showInfoDrawer && (
                    <div 
                        className="fixed inset-0 z-[100] flex justify-end bg-black/60 backdrop-blur-sm transition-opacity"
                        onClick={() => setShowInfoDrawer(false)}
                    >
                        <motion.div
                            initial={{ x: '100%' }}
                            animate={{ x: 0 }}
                            exit={{ x: '100%' }}
                            transition={{ type: 'spring', damping: 25, stiffness: 220 }}
                            className="w-full max-w-lg h-full bg-card border-l border-border p-4 sm:p-6 flex flex-col justify-between shadow-2xl overflow-y-auto"
                            onClick={(e) => e.stopPropagation()}
                        >
                            <div className="space-y-4 sm:space-y-6">
                                {/* Drawer Header */}
                                <div className="flex items-center justify-between pb-3 sm:pb-4 border-b border-border gap-2">
                                    <div className="space-y-1 min-w-0 flex-1 pr-2">
                                        <span className="text-[10px] font-black uppercase tracking-[0.25em] text-indigo-400">
                                            {t('properties.propertyInformation', 'Property Information')}
                                        </span>
                                        <h2 className="text-base sm:text-xl font-black text-foreground line-clamp-2 break-words leading-snug">
                                            {property.name}
                                        </h2>
                                    </div>
                                    <button
                                        onClick={() => setShowInfoDrawer(false)}
                                        className="p-2 rounded-xl text-muted-foreground hover:text-foreground hover:bg-muted transition-all cursor-pointer shrink-0"
                                    >
                                        <X className="w-5 h-5" />
                                    </button>
                                </div>

                                {/* Section 1: Basic Information */}
                                <div className="space-y-2.5 sm:space-y-3">
                                    <h3 className="text-xs font-black uppercase tracking-wider text-muted-foreground">{t('properties.basicInformation', 'Basic Information')}</h3>
                                    <div className="grid grid-cols-2 gap-2 sm:gap-3 text-xs">
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.propertyName', 'Property Name')}</span>
                                            <span className="font-bold text-foreground truncate block mt-0.5">{property.name || t('properties.notAvailable', 'Not available')}</span>
                                        </div>
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.propertyId', 'Property ID')}</span>
                                            <span className="font-bold text-indigo-400 truncate block mt-0.5 font-mono text-[10px] sm:text-xs">
                                                PROP-{property._id?.substring(property._id.length - 6).toUpperCase() || 'N/A'}
                                            </span>
                                        </div>
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.propertyType', 'Property Type')}</span>
                                            <span className="font-bold text-foreground capitalize block mt-0.5 truncate">{property.type || t('properties.notAvailable', 'Not available')}</span>
                                        </div>
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.availability', 'Availability')}</span>
                                            <span className="font-bold text-emerald-400 capitalize block mt-0.5 truncate">{property.status || t('properties.statusAvailable', 'Available')}</span>
                                        </div>
                                    </div>

                                    {/* Verification Status Banner */}
                                    <div className={cn(
                                        "p-3 sm:p-3.5 rounded-2xl border flex items-center gap-2.5 sm:gap-3 text-xs font-bold shadow-sm",
                                        (property.verificationStatus === 'verified' || property.verifiedBadge)
                                            ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-400"
                                            : "bg-amber-500/10 border-amber-500/30 text-amber-400"
                                    )}>
                                        <ShieldCheck className="w-5 h-5 flex-shrink-0" />
                                        <div className="min-w-0">
                                            <p className="font-black truncate">
                                                {(property.verificationStatus === 'verified' || property.verifiedBadge) ? t('properties.verifiedProperty', '✓ Verified Property') : t('properties.pendingVerification', 'Pending Verification')}
                                            </p>
                                            <p className="text-[10px] opacity-80 font-normal mt-0.5 break-words">
                                                {(property.verificationStatus === 'verified' || property.verifiedBadge) ? t('properties.verifiedByAuditDesc', 'Verified by TMS Audit & Safety Standards') : t('properties.undergoingVerificationDesc', 'Property is undergoing background verification')}
                                            </p>
                                        </div>
                                    </div>
                                </div>

                                {/* Section 2: Location */}
                                <div className="space-y-2.5 sm:space-y-3">
                                    <h3 className="text-xs font-black uppercase tracking-wider text-muted-foreground">{t('properties.locationAndCoordinates', 'Location & Coordinates')}</h3>
                                    <div className="space-y-2 text-xs">
                                        <div className="p-2.5 sm:p-3.5 rounded-2xl bg-muted/50 border border-border/60 flex items-start gap-2 sm:gap-2.5 min-w-0">
                                            <MapPin className="w-4 h-4 text-rose-500 mt-0.5 flex-shrink-0" />
                                            <div className="min-w-0">
                                                <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.fullAddress', 'Full Address')}</span>
                                                <span className="font-bold text-foreground block mt-0.5 break-words">
                                                    {property.address || t('properties.notAvailable', 'Not available')}{property.city ? `, ${property.city}` : ''} {property.state || ''} {property.zipCode || ''}
                                                </span>
                                            </div>
                                        </div>
                                        <div className="grid grid-cols-2 gap-2 sm:gap-3">
                                            <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                                <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.city', 'City')}</span>
                                                <span className="font-bold text-foreground block mt-0.5 truncate">{property.city || t('properties.notAvailable', 'Not available')}</span>
                                            </div>
                                            <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                                <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.geoCoordinates', 'Geo Coordinates')}</span>
                                                <span className="font-bold text-foreground font-mono text-[10px] sm:text-[11px] block mt-0.5 truncate">
                                                    {property.location?.lat && property.location?.lng 
                                                        ? `${property.location.lat.toFixed(4)}, ${property.location.lng.toFixed(4)}`
                                                        : t('properties.notAvailable', 'Not available')}
                                                </span>
                                            </div>
                                        </div>
                                    </div>
                                </div>

                                {/* Section 3: Financials & Specifications */}
                                <div className="space-y-2.5 sm:space-y-3">
                                    <h3 className="text-xs font-black uppercase tracking-wider text-muted-foreground font-bold">{t('properties.specsAndPricing', 'Specs & Pricing')}</h3>
                                    <div className="grid grid-cols-2 gap-2 sm:gap-3 text-xs">
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.monthlyRent', 'Monthly Rent')}</span>
                                            <span className="font-black text-emerald-400 text-xs sm:text-sm block mt-0.5 truncate">
                                                {formatCurrency(property.rentAmount)}
                                            </span>
                                        </div>
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.securityDeposit', 'Security Deposit')}</span>
                                            <span className="font-black text-foreground text-xs sm:text-sm block mt-0.5 truncate">
                                                {formatCurrency(property.depositAmount)}
                                            </span>
                                        </div>
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.specBedrooms', 'Bedrooms')}</span>
                                            <span className="font-bold text-foreground block mt-0.5 truncate">{property.bedrooms ? `${property.bedrooms} ${t('properties.bed', 'Bed')}` : t('properties.notAvailable', 'Not available')}</span>
                                        </div>
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.specBathrooms', 'Bathrooms')}</span>
                                            <span className="font-bold text-foreground block mt-0.5 truncate">{property.bathrooms ? `${property.bathrooms} ${t('properties.bath', 'Bath')}` : t('properties.notAvailable', 'Not available')}</span>
                                        </div>
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.areaSqFt', 'Area (SqFt)')}</span>
                                            <span className="font-bold text-foreground block mt-0.5 truncate">{property.squareFeet ? `${property.squareFeet} ${t('properties.sqft', 'sqft')}` : t('properties.notAvailable', 'Not available')}</span>
                                        </div>
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.furnishing', 'Furnishing')}</span>
                                            <span className="font-bold text-foreground capitalize block mt-0.5 truncate">{property.furnishing || t('properties.notAvailable', 'Not available')}</span>
                                        </div>
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.floor', 'Floor')}</span>
                                            <span className="font-bold text-foreground block mt-0.5 truncate">
                                                {property.floor ? `${t('properties.floorPrefix', 'Floor')} ${property.floor}${property.totalFloors ? ` ${t('properties.ofTotalFloors', 'of')} ${property.totalFloors}` : ''}` : t('properties.notAvailable', 'Not available')}
                                            </span>
                                        </div>
                                        <div className="p-2.5 sm:p-3 rounded-2xl bg-muted/50 border border-border/60 min-w-0">
                                            <span className="text-muted-foreground block text-[10px] font-bold">{t('properties.bookingType', 'Booking Type')}</span>
                                            <span className="font-bold text-foreground uppercase block mt-0.5 truncate">{property.bookingType || t('properties.paid', 'Paid')}</span>
                                        </div>
                                    </div>
                                </div>

                                {/* Section 4: Amenities */}
                                <div className="space-y-2.5 sm:space-y-3">
                                    <h3 className="text-xs font-black uppercase tracking-wider text-muted-foreground">{t('properties.amenities', 'Amenities')}</h3>
                                    {property.amenities && property.amenities.length > 0 ? (
                                        <div className="flex flex-wrap gap-1.5 sm:gap-2">
                                            {property.amenities.map((am, i) => (
                                                <span key={i} className="px-2.5 sm:px-3 py-1 sm:py-1.5 rounded-xl bg-muted border border-border text-[11px] sm:text-xs font-bold text-foreground flex items-center gap-1.5">
                                                    <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" /> <span className="break-words">{am}</span>
                                                </span>
                                            ))}
                                        </div>
                                    ) : (
                                        <p className="text-xs text-muted-foreground italic">{t('properties.notAvailable', 'Not available')}</p>
                                    )}
                                </div>

                                {/* Section 5: Property Rules & Policies */}
                                <div className="space-y-2.5 sm:space-y-3">
                                    <h3 className="text-xs font-black uppercase tracking-wider text-muted-foreground">{t('properties.policiesAndRules', 'Policies & Rules')}</h3>
                                    <div className="p-3 sm:p-4 rounded-2xl bg-muted/50 border border-border/60 space-y-2 text-xs">
                                        <div className="flex justify-between items-center py-1 border-b border-border/40 gap-2">
                                            <span className="text-muted-foreground min-w-0">{t('properties.cancellationPolicy', 'Cancellation Policy')}</span>
                                            <span className="font-bold text-foreground uppercase shrink-0 text-right">{property.cancellationPolicy || 'Flexible'}</span>
                                        </div>
                                        <div className="flex justify-between items-center py-1 border-b border-border/40 gap-2">
                                            <span className="text-muted-foreground min-w-0">{t('properties.minimumRentDuration', 'Minimum Rent Duration')}</span>
                                            <span className="font-bold text-foreground shrink-0 text-right">{property.minRentDuration || 1} {property.minRentDurationUnit || 'months'}</span>
                                        </div>
                                        <div className="flex justify-between items-center py-1 gap-2">
                                            <span className="text-muted-foreground min-w-0">{t('properties.visitorSafetyRules', 'Visitor & Safety Rules')}</span>
                                            <span className="font-bold text-foreground shrink-0 text-right">{t('properties.standardAgreementApplies', 'Standard Tenant Agreement Applies')}</span>
                                        </div>
                                    </div>
                                </div>
                            </div>

                            {/* Drawer Footer */}
                            <div className="pt-4 sm:pt-6 border-t border-border mt-4 sm:mt-6">
                                <button
                                    onClick={() => setShowInfoDrawer(false)}
                                    className="w-full py-3 sm:py-3.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-extrabold text-xs uppercase tracking-wider transition-all cursor-pointer shadow-lg shadow-indigo-600/20"
                                >
                                    {t('properties.closeInformation', 'Close Information')}
                                </button>
                            </div>
                        </motion.div>
                    </div>
                )}
            </AnimatePresence>

            {/* Fullscreen Lightbox Modal */}
            <AnimatePresence>
                {isFullscreen && (
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="fixed inset-0 z-[999] bg-black/95 backdrop-blur-2xl flex flex-col justify-between p-4 sm:p-8 select-none"
                        onTouchStart={handleTouchStart}
                        onTouchEnd={handleTouchEnd}
                    >
                        {/* Lightbox Top Header */}
                        <div className="flex items-center justify-between text-white z-20">
                            <div className="flex items-center gap-3">
                                <span className="text-sm font-black text-white/90 truncate max-w-[200px] sm:max-w-md">{property.name}</span>
                                {totalMediaCount > 0 && (
                                    <span className="px-3 py-1 rounded-full bg-white/10 text-[11px] font-black tracking-widest border border-white/15">
                                        {String(activeImage + 1).padStart(2, '0')} / {String(totalMediaCount).padStart(2, '0')}
                                    </span>
                                )}
                            </div>
                            <button
                                type="button"
                                aria-label={t('properties.closeFullscreen', 'Close fullscreen')}
                                onClick={() => setIsFullscreen(false)}
                                className="p-3 rounded-full bg-white/10 hover:bg-white/20 text-white border border-white/20 transition-all hover:scale-105 active:scale-95 shadow-2xl flex items-center gap-2 cursor-pointer"
                            >
                                <span className="text-[10px] font-bold uppercase tracking-wider hidden sm:inline text-white/70">ESC</span>
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        {/* Lightbox Center Media Stage */}
                        <div ref={lightboxHeroRef} className="flex-1 relative flex items-center justify-center my-4 overflow-hidden touch-pan-y">
                            <AnimatePresence initial={false} custom={galleryDirection} mode="popLayout">
                                {activeMediaItem && (
                                    <motion.div
                                        key={`fs-${activeMediaItem.id}`}
                                        custom={galleryDirection}
                                        variants={gallerySlideVariants}
                                        initial="enter"
                                        animate="center"
                                        exit="exit"
                                        className="max-w-5xl max-h-[70vh] w-full h-full flex items-center justify-center relative"
                                    >
                                        {activeMediaItem.type === 'video' ? (
                                            <video controls autoPlay className="max-w-full max-h-[70vh] rounded-2xl shadow-2xl bg-black">
                                                <source src={activeMediaItem.url} />
                                                {t('properties.videoNotSupported', 'Your browser does not support html video player.')}
                                            </video>
                                        ) : (
                                            <img
                                                src={activeMediaItem.url}
                                                className="max-w-full max-h-[70vh] object-contain rounded-2xl shadow-2xl"
                                                alt={property.name}
                                                onError={(e) => {
                                                    e.target.onerror = null;
                                                    e.target.src = DEFAULT_PLACEHOLDER_SVG;
                                                }}
                                            />
                                        )}
                                    </motion.div>
                                )}
                            </AnimatePresence>

                            {/* Lightbox Navigation Arrows */}
                            {totalMediaCount > 1 && (
                                <>
                                    <button
                                        type="button"
                                        aria-label={t('properties.prevImage', 'Previous image')}
                                        onClick={handlePrevMedia}
                                        disabled={activeImage === 0}
                                        className={cn(
                                            "absolute left-2 sm:left-6 top-1/2 -translate-y-1/2 z-30 w-12 h-12 rounded-full flex items-center justify-center transition-all duration-200 backdrop-blur-md shadow-2xl",
                                            "bg-white/10 hover:bg-white/25 text-white border border-white/20 hover:border-white/40 hover:scale-105 active:scale-95",
                                            activeImage === 0 ? "opacity-30 cursor-not-allowed pointer-events-none" : "opacity-90 hover:opacity-100 cursor-pointer"
                                        )}
                                    >
                                        <ChevronLeft className="w-7 h-7" />
                                    </button>

                                    <button
                                        type="button"
                                        aria-label={t('properties.nextImage', 'Next image')}
                                        onClick={handleNextMedia}
                                        disabled={activeImage === totalMediaCount - 1}
                                        className={cn(
                                            "absolute right-2 sm:right-6 top-1/2 -translate-y-1/2 z-30 w-12 h-12 rounded-full flex items-center justify-center transition-all duration-200 backdrop-blur-md shadow-2xl",
                                            "bg-white/10 hover:bg-white/25 text-white border border-white/20 hover:border-white/40 hover:scale-105 active:scale-95",
                                            activeImage === totalMediaCount - 1 ? "opacity-30 cursor-not-allowed pointer-events-none" : "opacity-90 hover:opacity-100 cursor-pointer"
                                        )}
                                    >
                                        <ChevronRight className="w-7 h-7" />
                                    </button>
                                </>
                            )}
                        </div>

                        {/* Lightbox Bottom Thumbnails Strip */}
                        <div className="flex gap-2.5 overflow-x-auto justify-center pb-2 pt-1 scroll-smooth select-none z-20">
                            {mediaList.map((item, i) => (
                                <button
                                    key={`fs-thumb-${item.id}`}
                                    ref={el => { fsThumbnailRefs.current[i] = el; }}
                                    type="button"
                                    aria-label={t('properties.selectMediaN', 'Select media {n}', { n: i + 1 })}
                                    onClick={() => {
                                        setGalleryDirection(i > activeImage ? 1 : -1);
                                        setActiveImage(i);
                                    }}
                                    className={cn(
                                        "w-16 h-16 rounded-xl flex-shrink-0 border-2 transition-all duration-200 p-0.5 overflow-hidden cursor-pointer relative",
                                        activeImage === i
                                            ? "border-primary ring-2 ring-primary/40 scale-105 shadow-xl opacity-100"
                                            : "border-white/20 opacity-50 hover:opacity-90 hover:scale-100"
                                    )}
                                >
                                    {item.type === 'video' ? (
                                        <div className="w-full h-full flex items-center justify-center bg-slate-900 text-primary rounded-lg">
                                            <Video className="w-4 h-4 animate-pulse" />
                                        </div>
                                    ) : (
                                        <img
                                            src={item.url}
                                            className="w-full h-full object-cover rounded-lg"
                                            alt=""
                                            onError={(e) => {
                                                e.target.onerror = null;
                                                e.target.src = DEFAULT_PLACEHOLDER_SVG;
                                            }}
                                        />
                                    )}
                                </button>
                            ))}
                        </div>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* ══ ADD / EDIT PROPERTY MODAL FOR MANAGERS ══ */}
            <AnimatePresence>
                {showEditModal && (
                    <PropertyModal
                        property={property}
                        onClose={() => setShowEditModal(false)}
                        onSave={() => {
                            setShowEditModal(false);
                            fetchProperty();
                        }}
                    />
                )}
            </AnimatePresence>

            {/* ══ MAINTENANCE TERMS & CONDITIONS MODAL ══ */}
            <MaintenanceTermsModal
                isOpen={showMaintenanceTermsModal}
                onClose={() => setShowMaintenanceTermsModal(false)}
                onAccept={() => {
                    setMaintenanceTermsAccepted(true);
                    setIncludeMaintenance(true);
                }}
                fee={maintenanceConfig.fee}
                version={maintenanceConfig.version}
            />

            {/* ══ RAZORPAY PAYMENT MODAL FOR TENANTS ══ */}
            {showRazorpay && existingBooking && (
                <RazorpayPayment
                    bookingId={existingBooking._id || existingBooking.id}
                    property={property}
                    onClose={() => setShowRazorpay(false)}
                    onSuccess={() => {
                        setShowRazorpay(false);
                        fetchProperty();
                        navigate('/dashboard');
                    }}
                />
            )}

            {/* ══ TENANT LEASE LIMIT REACHED MODAL ══ */}
            <TenantLeaseLimitModal
                isOpen={showLeaseLimitModal}
                onClose={() => setShowLeaseLimitModal(false)}
            />

            {/* ══ TENANT PRIVATE RENT OFFER MODAL ══ */}
            <AnimatePresence>
                {showNegotiationModal && (
                    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
                        <motion.div
                            initial={{ opacity: 0, scale: 0.95, y: 20 }}
                            animate={{ opacity: 1, scale: 1, y: 0 }}
                            exit={{ opacity: 0, scale: 0.95, y: 20 }}
                            className="bg-card w-full max-w-lg rounded-3xl border border-border p-6 shadow-2xl space-y-5 overflow-hidden relative"
                        >
                            <button
                                onClick={() => {
                                    setShowNegotiationModal(false);
                                    setOfferError('');
                                }}
                                className="absolute top-5 right-5 p-2 rounded-full hover:bg-muted text-muted-foreground hover:text-foreground transition-all"
                            >
                                <X className="w-5 h-5" />
                            </button>

                            <div className="flex items-center gap-3">
                                <div className="w-10 h-10 rounded-2xl bg-emerald-500/10 text-emerald-500 flex items-center justify-center border border-emerald-500/20">
                                    <Handshake className="w-5 h-5" />
                                </div>
                                <div>
                                    <h3 className="text-lg font-black text-foreground">{t('properties.proposePrivateRentOffer', 'Propose Private Rent Offer')}</h3>
                                    <p className="text-xs text-muted-foreground">{property.name} • {t('properties.listedAt', 'Listed at')} {formatCurrency(property.rentAmount)}/{t('properties.perMonthShort', 'mo')}</p>
                                </div>
                            </div>

                            {offerSuccess ? (
                                <div className="p-6 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-center space-y-2">
                                    <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
                                    <p className="font-bold text-foreground">{t('properties.offerSubmittedSuccess', 'Offer Submitted Successfully!')}</p>
                                    <p className="text-xs text-muted-foreground">{t('properties.offerSubmittedDesc', 'The property manager has been notified. You can track this deal in your offers dashboard.')}</p>
                                </div>
                            ) : (
                                <form onSubmit={handleProposeOffer} className="space-y-4">
                                    <div className="p-3.5 rounded-2xl bg-muted/40 border border-border/80 flex items-center justify-between text-xs">
                                        <span className="text-muted-foreground">{t('properties.officialListedRent', 'Official Listed Rent:')}</span>
                                        <span className="font-black text-foreground font-mono">{formatCurrency(property.rentAmount)}/{t('properties.perMonthShort', 'mo')}</span>
                                    </div>

                                    <div className="space-y-1.5">
                                        <label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                                            {t('properties.yourProposedRent', 'Your Proposed Rent (₹ / Month) *')}
                                        </label>
                                        <input
                                            type="number"
                                            required
                                            min="1000"
                                            max={property.rentAmount}
                                            value={offerRent}
                                            onChange={(e) => setOfferRent(e.target.value)}
                                            placeholder="e.g. 23000"
                                            className="w-full px-4 py-3.5 rounded-2xl bg-muted/60 border border-border text-foreground font-black text-sm focus:outline-none focus:border-emerald-500 transition-all font-mono"
                                        />
                                        {offerRent && Number(offerRent) < property.rentAmount && (
                                            <p className="text-[11px] text-emerald-500 font-bold pl-1">
                                                {t('properties.proposedDiscount', 'Proposed discount:')} {formatCurrency(property.rentAmount - Number(offerRent))} ({Math.round(((property.rentAmount - Number(offerRent)) / property.rentAmount) * 100)}% {t('properties.off', 'off')})
                                            </p>
                                        )}
                                    </div>

                                    <div className="space-y-2 p-3.5 rounded-2xl bg-muted/40 border border-border/80">
                                        <div className="flex items-center justify-between">
                                            <label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                                                {t('properties.leasePeriodLabel', 'Lease Period (Start Date → End Date) *')}
                                            </label>
                                            {calculateLeaseDuration(offerStartDate, offerEndDate)?.text && (
                                                <span className="text-[10px] font-mono font-bold text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20">
                                                    {calculateLeaseDuration(offerStartDate, offerEndDate).text}
                                                </span>
                                            )}
                                        </div>
                                        <div className="grid grid-cols-2 gap-3 items-center">
                                            <div className="space-y-1">
                                                <span className="text-[9px] font-black text-muted-foreground/70 uppercase pl-1">{t('properties.startDate', 'Start Date')}</span>
                                                <input
                                                    type="date"
                                                    required
                                                    value={offerStartDate}
                                                    onChange={(e) => setOfferStartDate(e.target.value)}
                                                    min={minAvailableDate}
                                                    className="w-full px-3 py-2.5 rounded-2xl bg-card border border-border text-foreground text-xs font-bold focus:outline-none focus:border-emerald-500"
                                                    style={{ colorScheme: 'dark' }}
                                                />
                                            </div>
                                            <div className="space-y-1">
                                                <span className="text-[9px] font-black text-muted-foreground/70 uppercase pl-1">{t('properties.endDate', 'End Date')}</span>
                                                <input
                                                    type="date"
                                                    required
                                                    value={offerEndDate}
                                                    onChange={(e) => setOfferEndDate(e.target.value)}
                                                    min={offerStartDate || minAvailableDate}
                                                    className="w-full px-3 py-2.5 rounded-2xl bg-card border border-border text-foreground text-xs font-bold focus:outline-none focus:border-emerald-500"
                                                    style={{ colorScheme: 'dark' }}
                                                />
                                            </div>
                                        </div>
                                        {offerStartDate && offerEndDate && (
                                            <div className="pt-1 text-center">
                                                <span className="text-[11px] font-mono font-black text-emerald-400">
                                                    {formatDateRange(offerStartDate, offerEndDate)}
                                                </span>
                                            </div>
                                        )}
                                    </div>

                                    <div className="space-y-1.5">
                                        <label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                                            {t('properties.noteContextManager', 'Note / Context for Manager')}
                                        </label>
                                        <textarea
                                            rows={3}
                                            value={offerMessage}
                                            onChange={(e) => setOfferMessage(e.target.value)}
                                            placeholder={t('properties.offerPlaceholder', 'Introduce yourself, desired move-in timeline, or any payment preference...')}
                                            className="w-full px-4 py-3 rounded-2xl bg-muted/60 border border-border text-foreground text-xs font-medium focus:outline-none focus:border-emerald-500 resize-none"
                                        />
                                    </div>

                                    {property.bookingType !== 'free' && (
                                        <div className="p-3.5 rounded-2xl bg-muted/40 border border-border/80 space-y-2">
                                            <div className="flex items-start gap-3">
                                                <input
                                                    type="checkbox"
                                                    id="modal-include-maintenance-checkbox"
                                                    checked={includeMaintenance}
                                                    onChange={(e) => {
                                                        if (e.target.checked) {
                                                            if (!maintenanceTermsAccepted) {
                                                                 setShowMaintenanceTermsModal(true);
                                                            } else {
                                                                setIncludeMaintenance(true);
                                                            }
                                                        } else {
                                                            setIncludeMaintenance(false);
                                                        }
                                                    }}
                                                    className="mt-1 w-4 h-4 rounded border-border bg-card text-emerald-500 focus:ring-emerald-500 cursor-pointer"
                                                />
                                                <div>
                                                    <label htmlFor="modal-include-maintenance-checkbox" className="text-xs font-bold text-foreground cursor-pointer select-none">
                                                        {t('properties.includeMaintenanceRepairs', 'Include Maintenance & Repairs')} (+{formatCurrency(maintenanceConfig.fee)}/{t('properties.perMonthShort', 'mo')})
                                                    </label>
                                                    <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
                                                        {t('properties.accessPriorityRepairsDesc', 'Access to priority repairs, technician support, and tracking.')}
                                                    </p>
                                                </div>
                                            </div>
                                            {includeMaintenance && (
                                                <div className="pt-2 border-t border-border/50 flex justify-between text-xs">
                                                    <span className="text-muted-foreground">{t('properties.totalProposedMonthly', 'Total Proposed Monthly:')}</span>
                                                    <span className="font-mono font-bold text-emerald-400">
                                                        {formatCurrency((Number(offerRent) || 0) + (maintenanceConfig.fee || 500))}/{t('properties.perMonthShort', 'mo')}
                                                    </span>
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/20 text-blue-400 text-[11px] leading-relaxed flex items-start gap-2">
                                        <Info className="w-4 h-4 shrink-0 mt-0.5" />
                                        <span>
                                            🔒 <strong>{t('properties.privateAndConfidential', 'Private & Confidential:')}</strong> {t('properties.privateOfferDesc', 'Your offer is visible only to the property manager. If accepted, you will have a limited window to lock and book this property at your exclusive rate.')}
                                        </span>
                                    </div>

                                    {offerError && (
                                        <div className="p-3 bg-rose-500/20 border border-rose-500/30 rounded-xl text-rose-300 text-xs flex items-center gap-2">
                                            <XCircle className="w-4 h-4 shrink-0" />
                                            <span>{offerError}</span>
                                        </div>
                                    )}

                                    <div className="flex gap-3 pt-2">
                                        <button
                                            type="button"
                                            onClick={() => setShowNegotiationModal(false)}
                                            className="w-1/3 py-3 rounded-2xl font-bold bg-muted hover:bg-muted/80 text-foreground transition-all text-xs"
                                        >
                                            {t('common.cancel', 'Cancel')}
                                        </button>
                                        <button
                                            type="submit"
                                            disabled={offerLoading || !offerRent}
                                            className="w-2/3 py-3 rounded-2xl font-black bg-emerald-500 hover:bg-emerald-600 active:scale-95 text-white transition-all text-xs uppercase tracking-wider flex items-center justify-center gap-2 disabled:opacity-50"
                                        >
                                            {offerLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Handshake className="w-4 h-4" />}
                                            {t('properties.submitPrivateOffer', 'Submit Private Offer')}
                                        </button>
                                    </div>
                                </form>
                            )}
                        </motion.div>
                    </div>
                )}
            </AnimatePresence>
        </div>
    );
}

