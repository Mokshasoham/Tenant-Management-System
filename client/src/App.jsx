import React, { useEffect, Suspense, lazy } from 'react';
import LoadingSpinner from './components/LoadingSpinner';
import { BrowserRouter as Router, Routes, Route, Navigate, useSearchParams, useNavigate, useLocation } from 'react-router-dom';
import { GoogleOAuthProvider } from '@react-oauth/google';
import { HelmetProvider } from 'react-helmet-async';
import useAuthStore from './context/authStore';
import { ChatProvider } from './context/ChatContext';
import { VerificationProvider } from './context/VerificationContext';

// Pages
const LoginPage = lazy(() => import('./pages/LoginPage'));
const RegisterPage = lazy(() => import('./pages/RegisterPage'));
const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const TenantsPage = lazy(() => import('./pages/TenantsPage'));
const PropertiesPage = lazy(() => import('./pages/PropertiesPage'));
const LeasesPage = lazy(() => import('./pages/LeasesPage'));
const PaymentsPage = lazy(() => import('./pages/PaymentsPage'));
const BillsPage = lazy(() => import('./pages/BillsPage'));
const UsersPage = lazy(() => import('./pages/UsersPage'));
const ProfilePage = lazy(() => import('./pages/ProfilePage'));
const MaintenancePage = lazy(() => import('./pages/MaintenancePage'));
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage'));
const PublicHomePage = lazy(() => import('./pages/public/PublicHomePage'));
const PublicPropertiesPage = lazy(() => import('./pages/public/PublicPropertiesPage'));
const HowItWorksPage = lazy(() => import('./pages/public/HowItWorksPage'));
const FeaturesPage = lazy(() => import('./pages/public/FeaturesPage'));
const ForTenantsPage = lazy(() => import('./pages/public/ForTenantsPage'));
const ForManagersPage = lazy(() => import('./pages/public/ForManagersPage'));
const ResetPasswordPage = lazy(() => import('./pages/ResetPasswordPage'));
const VerifyEmailPage = lazy(() => import('./pages/VerifyEmailPage'));
const MessagesPage = lazy(() => import('./pages/MessagesPage'));
const MyLeasePage = lazy(() => import('./pages/MyLeasePage'));
const PayNowPage = lazy(() => import('./pages/PayNowPage'));
const BrowsePropertiesPage = lazy(() => import('./pages/BrowsePropertiesPage'));
const PropertyDetailsPage = lazy(() => import('./pages/PropertyDetailsPage'));
const ManagerPropertyDetailsPage = lazy(() => import('./pages/ManagerPropertyDetailsPage'));
const BookingStatusPage = lazy(() => import('./pages/BookingStatusPage'));
const SavedPropertiesPage = lazy(() => import('./pages/SavedPropertiesPage'));
const ComparePropertiesPage = lazy(() => import('./pages/ComparePropertiesPage'));
const ReviewsPage = lazy(() => import('./pages/ReviewsPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const LeaseDecisionPage = lazy(() => import('./pages/LeaseDecisionPage'));
const LeaseRenewalPage = lazy(() => import('./pages/LeaseRenewalPage'));
const MoveOutPage = lazy(() => import('./pages/MoveOutPage'));
const ExitFeedbackPage = lazy(() => import('./pages/ExitFeedbackPage'));
const InspectionPage = lazy(() => import('./pages/InspectionPage'));
const DepositSettlementPage = lazy(() => import('./pages/DepositSettlementPage'));
const LeaseHistoryPage = lazy(() => import('./pages/LeaseHistoryPage'));
const RenewalHistoryPage = lazy(() => import('./pages/RenewalHistoryPage'));
const ManagerCampaignDashboardPage = lazy(() => import('./pages/ManagerCampaignDashboardPage'));
const NotificationCenterPage = lazy(() => import('./pages/NotificationCenterPage'));
const TechniciansPage = lazy(() => import('./pages/TechniciansPage'));
const WorkforceSchedulingPage = lazy(() => import('./pages/WorkforceSchedulingPage'));
const ActivateAccountPage = lazy(() => import('./pages/ActivateAccountPage'));
const PublicPropertyVerificationPage = lazy(() => import('./pages/public/PublicPropertyVerificationPage'));
const VerificationComponentGallery = lazy(() => import('./pages/internal/VerificationComponentGallery'));
const ManagerNegotiationsPage = lazy(() => import('./pages/manager/ManagerNegotiationsPage'));
const TenantNegotiationsPage = lazy(() => import('./pages/tenant/TenantNegotiationsPage'));

// Subscription Pages
const TenantSubscriptionPage = lazy(() => import('./pages/tenant/subscription/TenantSubscriptionPage'));
const ManagerSubscriptionPage = lazy(() => import('./pages/manager/subscription/ManagerSubscriptionPage'));
const AdminSubscriptionPage = lazy(() => import('./pages/admin/AdminSubscriptionPage'));


// Manager Verification Portal Pages
const ManagerVerificationPage = lazy(() => import('./pages/manager/ManagerVerificationPage'));
const ManagerVerificationWizard = lazy(() => import('./pages/manager/ManagerVerificationWizard'));
const ManagerVerificationDocuments = lazy(() => import('./pages/manager/ManagerVerificationDocuments'));
const ManagerVerificationTimeline = lazy(() => import('./pages/manager/ManagerVerificationTimeline'));
const ManagerTrustScorePage = lazy(() => import('./pages/manager/ManagerTrustScorePage'));

// Tenant Verification Portal Pages
const TenantVerificationPage = lazy(() => import('./pages/tenant/TenantVerificationPage'));
const TenantVerificationWizard = lazy(() => import('./pages/tenant/TenantVerificationWizard'));
const TenantVerificationDocuments = lazy(() => import('./pages/tenant/TenantVerificationDocuments'));
const TenantVerificationTimeline = lazy(() => import('./pages/tenant/TenantVerificationTimeline'));
const TenantTrustScorePage = lazy(() => import('./pages/tenant/TenantTrustScorePage'));

// Property Verification Portal Pages
const PropertyVerificationPage = lazy(() => import('./pages/property/PropertyVerificationPage'));
const PropertyVerificationWizard = lazy(() => import('./pages/property/PropertyVerificationWizard'));
const PropertyVerificationDocuments = lazy(() => import('./pages/property/PropertyVerificationDocuments'));
const PropertyVerificationTimeline = lazy(() => import('./pages/property/PropertyVerificationTimeline'));
const PropertyTrustScorePage = lazy(() => import('./pages/property/PropertyTrustScorePage'));

// Technician Verification Portal Pages
const TechnicianVerificationPage = lazy(() => import('./pages/technician/TechnicianVerificationPage'));
const TechnicianVerificationWizard = lazy(() => import('./pages/technician/TechnicianVerificationWizard'));
const TechnicianVerificationDocuments = lazy(() => import('./pages/technician/TechnicianVerificationDocuments'));
const TechnicianVerificationTimeline = lazy(() => import('./pages/technician/TechnicianVerificationTimeline'));
const TechnicianTrustScorePage = lazy(() => import('./pages/technician/TechnicianTrustScorePage'));

// Admin Verification Center Pages
const AdminVerificationDashboard = lazy(() => import('./pages/admin/verification/AdminVerificationDashboard'));
const AdminVerificationQueue = lazy(() => import('./pages/admin/verification/AdminVerificationQueue'));
const AdminVerificationDetails = lazy(() => import('./pages/admin/verification/AdminVerificationDetails'));
const AdminVerificationAnalytics = lazy(() => import('./pages/admin/verification/AdminVerificationAnalytics'));
const AdminVerificationSettings = lazy(() => import('./pages/admin/verification/AdminVerificationSettings'));
const AdminVerificationAudit = lazy(() => import('./pages/admin/verification/AdminVerificationAudit'));

// Admin Property Inspection Workspace
const AdminPropertyInspection = lazy(() => import('./pages/admin/property/AdminPropertyInspection'));
const AdminMaintenanceCommandCenter = lazy(() => import('./pages/admin/maintenance/AdminMaintenanceCommandCenter'));

// Admin People & Workforce Spatial Command Center
const AdminPeopleCommandCenter = lazy(() => import('./pages/admin/people/AdminPeopleCommandCenter'));
const AdminTenantDirectory = lazy(() => import('./pages/admin/people/tenants/AdminTenantDirectory'));
const AdminTenantProfile = lazy(() => import('./pages/admin/people/tenants/AdminTenantProfile'));
const AdminManagerDirectory = lazy(() => import('./pages/admin/people/managers/AdminManagerDirectory'));
const AdminManagerProfile = lazy(() => import('./pages/admin/people/managers/AdminManagerProfile'));
const AdminTechnicianDirectory = lazy(() => import('./pages/admin/people/technicians/AdminTechnicianDirectory'));
const AdminTechnicianProfile = lazy(() => import('./pages/admin/people/technicians/AdminTechnicianProfile'));

// Technician Portal Pages & Layout
const TechnicianDashboard = lazy(() => import('./pages/dashboards/TechnicianDashboard'));
const TechnicianJobsPage = lazy(() => import('./pages/TechnicianJobsPage'));
const TechnicianJobDetailPage = lazy(() => import('./pages/TechnicianJobDetailPage'));
const TechnicianSchedulePage = lazy(() => import('./pages/TechnicianSchedulePage'));
const TechnicianProfilePage = lazy(() => import('./pages/TechnicianProfilePage'));
const QRScannerPage = lazy(() => import('./pages/QRScannerPage'));

// Layouts
import DashboardLayout from './layouts/DashboardLayout';
import ErrorBoundary from './components/ErrorBoundary';

const ProtectedRoute = ({ children }) => {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated());
  return isAuthenticated ? children : <Navigate to="/login" />;
};

const TechnicianRoute = ({ children }) => {
  const isTechnician = useAuthStore((state) => state.isTechnician());
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated());
  if (!isAuthenticated) return <Navigate to="/login" />;
  if (!isTechnician) return <Navigate to="/dashboard" />;
  return children;
};

const ManagerRoute = ({ children }) => {
  const isManager = useAuthStore((state) => state.isManager());
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated());
  if (!isAuthenticated) return <Navigate to="/login" />;
  if (!isManager) return <Navigate to="/dashboard" />;
  return children;
};

const AdminRoute = ({ children }) => {
  const isAdmin = useAuthStore((state) => state.isAdmin());
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated());
  if (!isAuthenticated) return <Navigate to="/login" />;
  if (!isAdmin) return <Navigate to="/dashboard" />;
  return children;
};

const SubscriptionRouter = () => {
  const user = useAuthStore((state) => state.user);
  if (user?.role === 'manager' || user?.role === 'admin') {
    return <ManagerSubscriptionPage />;
  }
  return <TenantSubscriptionPage />;
};

const PropertiesRouter = () => {
  const user = useAuthStore((state) => state.user);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated());
  if (isAuthenticated && (user?.role === 'manager' || user?.role === 'admin')) {
    return (
      <ManagerRoute>
        <DashboardLayout>
          <PropertiesPage />
        </DashboardLayout>
      </ManagerRoute>
    );
  }
  return <PublicPropertiesPage />;
};

const PropertyDetailsRouter = () => {
  const user = useAuthStore((state) => state.user);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated());
  if (isAuthenticated && (user?.role === 'manager' || user?.role === 'admin')) {
    return (
      <ManagerRoute>
        <DashboardLayout>
          <ManagerPropertyDetailsPage />
        </DashboardLayout>
      </ManagerRoute>
    );
  }
  return (
    <ProtectedRoute>
      <DashboardLayout>
        <PropertyDetailsPage />
      </DashboardLayout>
    </ProtectedRoute>
  );
};



// Normalizes trailing slashes to canonical clean routes while preserving search & hash
const TrailingSlashNormalizer = () => {
  const location = useLocation();
  if (location.pathname.length > 1 && location.pathname.endsWith('/')) {
    const cleanPath = location.pathname.replace(/\/+$/, '') || '/';
    return <Navigate to={{ pathname: cleanPath, search: location.search, hash: location.hash }} replace />;
  }
  return null;
};

const PaymentRedirectHandler = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  useEffect(() => {
    const bookingId = searchParams.get('bookingId');
    const paymentStatus = searchParams.get('paymentStatus');

    if (bookingId && paymentStatus) {
      console.log(`[PaymentRedirectHandler] Intercepted payment callback redirect: bookingId=${bookingId}, status=${paymentStatus}`);
      // Remove query parameters from url cleanly
      const cleanUrl = window.location.origin + window.location.pathname;
      window.history.replaceState({}, document.title, cleanUrl);

      // Navigate route internally to prevent 404
      navigate(`/bookings/${bookingId}`);
    }
  }, [searchParams, navigate]);

  return null;
};

function App() {
  const initializeAuth = useAuthStore((state) => state.initializeAuth);
  const user = useAuthStore((state) => state.user);

  // Initialize from localStorage ONCE on mount (never during render)
  useEffect(() => {
    initializeAuth();
  }, [initializeAuth]);

  const rawGoogleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID || '416610039857-2deqh9j44nksus08k2jas62cj534267c.apps.googleusercontent.com';
  const googleClientId = String(rawGoogleClientId).replace(/^["']|["']$/g, '').trim();

  return (
    <HelmetProvider>
      <GoogleOAuthProvider clientId={googleClientId}>
        <Router>
          <VerificationProvider>
            <ChatProvider>
              <TrailingSlashNormalizer />
              <PaymentRedirectHandler />
              <ErrorBoundary>
              <Suspense fallback={<LoadingSpinner fullScreen />}>
                <Routes>
                {/* Public Marketing & Discovery Website */}
                <Route path="/" element={<PublicHomePage />} />
                <Route path="/properties" element={<PropertiesRouter />} />
                <Route path="/properties/*" element={<PropertiesRouter />} />
                <Route path="/how-it-works" element={<HowItWorksPage />} />
                <Route path="/features" element={<FeaturesPage />} />
                <Route path="/for-tenants" element={<ForTenantsPage />} />
                <Route path="/for-managers" element={<ForManagersPage />} />

                {/* /public/... Dedicated Aliases */}
                <Route path="/public/properties" element={<PublicPropertiesPage />} />
                <Route path="/public/how-it-works" element={<HowItWorksPage />} />
                <Route path="/public/features" element={<FeaturesPage />} />
                <Route path="/public/for-tenants" element={<ForTenantsPage />} />
                <Route path="/public/for-managers" element={<ForManagersPage />} />

                {/* Authentication - 100% Preserved & Untouched */}
                <Route path="/login" element={<LoginPage />} />
                <Route path="/register" element={<RegisterPage />} />
                <Route path="/reset-password" element={<ResetPasswordPage />} />
                <Route path="/reset-password/:token" element={<ResetPasswordPage />} />
                <Route path="/verify-email/:token" element={<VerifyEmailPage />} />
                <Route path="/activate-account/:token" element={<ActivateAccountPage />} />
                <Route path="/property/verify/:token" element={<PublicPropertyVerificationPage />} />
                <Route path="/verify/property/:token" element={<PublicPropertyVerificationPage />} />
                <Route path="/dev/verification-gallery" element={<VerificationComponentGallery />} />

                {/* Technician Portal Unified TMS Workspace */}
                <Route path="/technician" element={<TechnicianRoute><DashboardLayout><TechnicianDashboard /></DashboardLayout></TechnicianRoute>} />
                <Route path="/technician/dashboard" element={<TechnicianRoute><DashboardLayout><TechnicianDashboard /></DashboardLayout></TechnicianRoute>} />
                <Route path="/technician/jobs" element={<TechnicianRoute><DashboardLayout><TechnicianJobsPage /></DashboardLayout></TechnicianRoute>} />
                <Route path="/technician/jobs/:id" element={<TechnicianRoute><DashboardLayout><TechnicianJobDetailPage /></DashboardLayout></TechnicianRoute>} />
                <Route path="/technician/schedule" element={<TechnicianRoute><DashboardLayout><TechnicianSchedulePage /></DashboardLayout></TechnicianRoute>} />
                <Route path="/technician/qr" element={<TechnicianRoute><DashboardLayout><QRScannerPage /></DashboardLayout></TechnicianRoute>} />
                <Route path="/technician/qr-scanner" element={<TechnicianRoute><DashboardLayout><QRScannerPage /></DashboardLayout></TechnicianRoute>} />
                <Route path="/technician/messages" element={<TechnicianRoute><DashboardLayout><MessagesPage /></DashboardLayout></TechnicianRoute>} />
                <Route path="/technician/notifications" element={<TechnicianRoute><DashboardLayout><NotificationCenterPage /></DashboardLayout></TechnicianRoute>} />
                <Route path="/technician/profile" element={<TechnicianRoute><DashboardLayout><TechnicianProfilePage /></DashboardLayout></TechnicianRoute>} />

                {/* All authenticated */}
                <Route path="/dashboard" element={<ProtectedRoute><DashboardLayout><DashboardPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/dashboard/*" element={<ProtectedRoute><DashboardLayout><DashboardPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/payments" element={<ProtectedRoute><DashboardLayout><PaymentsPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/bills" element={<ProtectedRoute><DashboardLayout><BillsPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/bills/:id" element={<ProtectedRoute><DashboardLayout><BillsPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/maintenance" element={<ProtectedRoute><DashboardLayout><MaintenancePage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/maintenance/:id" element={<ProtectedRoute><DashboardLayout><MaintenancePage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/messages" element={<ProtectedRoute><DashboardLayout><MessagesPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/profile" element={<ProtectedRoute><DashboardLayout><ProfilePage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/my-lease" element={<ProtectedRoute><DashboardLayout><MyLeasePage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/pay-now" element={<ProtectedRoute><DashboardLayout><PayNowPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/browse" element={<ProtectedRoute><DashboardLayout><BrowsePropertiesPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/browse/*" element={<ProtectedRoute><DashboardLayout><BrowsePropertiesPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/manager/properties/:id" element={<ManagerRoute><DashboardLayout><ManagerPropertyDetailsPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/properties/:id" element={<PropertyDetailsRouter />} />
                <Route path="/bookings/:id" element={<ProtectedRoute><DashboardLayout><BookingStatusPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/saved" element={<ProtectedRoute><DashboardLayout><SavedPropertiesPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/compare" element={<ProtectedRoute><DashboardLayout><ComparePropertiesPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/compare/*" element={<ProtectedRoute><DashboardLayout><ComparePropertiesPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/reviews/:propertyId" element={<ProtectedRoute><DashboardLayout><ReviewsPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/settings" element={<ProtectedRoute><DashboardLayout><SettingsPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/lease-decision" element={<ProtectedRoute><DashboardLayout><LeaseDecisionPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/lease-renewal" element={<ProtectedRoute><DashboardLayout><LeaseRenewalPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/move-out" element={<ProtectedRoute><DashboardLayout><MoveOutPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/exit-feedback" element={<ProtectedRoute><DashboardLayout><ExitFeedbackPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/inspection/:id" element={<ProtectedRoute><DashboardLayout><InspectionPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/deposit-settlement/:id" element={<ProtectedRoute><DashboardLayout><DepositSettlementPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/lease-history" element={<ProtectedRoute><DashboardLayout><LeaseHistoryPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/renewal-history" element={<ProtectedRoute><DashboardLayout><RenewalHistoryPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/notifications" element={<ProtectedRoute><DashboardLayout><NotificationCenterPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/tenant/verification" element={<ProtectedRoute><DashboardLayout><TenantVerificationPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/tenant/verification/wizard" element={<ProtectedRoute><DashboardLayout><TenantVerificationWizard /></DashboardLayout></ProtectedRoute>} />
                <Route path="/tenant/verification/documents" element={<ProtectedRoute><DashboardLayout><TenantVerificationDocuments /></DashboardLayout></ProtectedRoute>} />
                <Route path="/tenant/verification/timeline" element={<ProtectedRoute><DashboardLayout><TenantVerificationTimeline /></DashboardLayout></ProtectedRoute>} />
                <Route path="/tenant/trust-score" element={<ProtectedRoute><DashboardLayout><TenantTrustScorePage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/my-negotiations" element={<ProtectedRoute><DashboardLayout><TenantNegotiationsPage /></DashboardLayout></ProtectedRoute>} />

                {/* Subscription Routes */}
                <Route path="/subscription" element={<ProtectedRoute><DashboardLayout><SubscriptionRouter /></DashboardLayout></ProtectedRoute>} />
                <Route path="/tenant/subscription" element={<ProtectedRoute><DashboardLayout><TenantSubscriptionPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/manager/subscription" element={<ManagerRoute><DashboardLayout><ManagerSubscriptionPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/admin/subscriptions" element={<AdminRoute><DashboardLayout><AdminSubscriptionPage /></DashboardLayout></AdminRoute>} />

                {/* Manager + Admin */}
                <Route path="/negotiations" element={<ManagerRoute><DashboardLayout><ManagerNegotiationsPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/manager/negotiations" element={<ManagerRoute><DashboardLayout><ManagerNegotiationsPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/tenants" element={<ManagerRoute><DashboardLayout><TenantsPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/leases" element={<ManagerRoute><DashboardLayout><LeasesPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/technicians" element={<ManagerRoute><DashboardLayout><TechniciansPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/workforce-scheduling" element={<ManagerRoute><DashboardLayout><WorkforceSchedulingPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/analytics" element={<ManagerRoute><DashboardLayout><AnalyticsPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/manager/renewals/dashboard" element={<ManagerRoute><DashboardLayout><ManagerCampaignDashboardPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/manager/lease-renewals/dashboard" element={<ManagerRoute><DashboardLayout><ManagerCampaignDashboardPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/manager/verification" element={<ManagerRoute><DashboardLayout><ManagerVerificationPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/manager/verification/" element={<ManagerRoute><DashboardLayout><ManagerVerificationPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/manager/verification/*" element={<ManagerRoute><DashboardLayout><ManagerVerificationPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/manager/verification/wizard" element={<ManagerRoute><DashboardLayout><ManagerVerificationWizard /></DashboardLayout></ManagerRoute>} />
                <Route path="/manager/verification/documents" element={<ManagerRoute><DashboardLayout><ManagerVerificationDocuments /></DashboardLayout></ManagerRoute>} />
                <Route path="/manager/verification/timeline" element={<ManagerRoute><DashboardLayout><ManagerVerificationTimeline /></DashboardLayout></ManagerRoute>} />
                <Route path="/property/verification" element={<ManagerRoute><DashboardLayout><PropertyVerificationPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/property/verification/" element={<ManagerRoute><DashboardLayout><PropertyVerificationPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/property/verification/*" element={<ManagerRoute><DashboardLayout><PropertyVerificationPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/property-verification" element={<ManagerRoute><DashboardLayout><PropertyVerificationPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/property-verification/*" element={<ManagerRoute><DashboardLayout><PropertyVerificationPage /></DashboardLayout></ManagerRoute>} />
                <Route path="/property/verification/wizard" element={<ManagerRoute><DashboardLayout><PropertyVerificationWizard /></DashboardLayout></ManagerRoute>} />
                <Route path="/property/verification/documents" element={<ManagerRoute><DashboardLayout><PropertyVerificationDocuments /></DashboardLayout></ManagerRoute>} />
                <Route path="/property/verification/timeline" element={<ManagerRoute><DashboardLayout><PropertyVerificationTimeline /></DashboardLayout></ManagerRoute>} />
                <Route path="/property/trust-score" element={<ManagerRoute><DashboardLayout><PropertyTrustScorePage /></DashboardLayout></ManagerRoute>} />

                {/* Technician Verification Portal */}
                <Route path="/technician/verification" element={<ProtectedRoute><DashboardLayout><TechnicianVerificationPage /></DashboardLayout></ProtectedRoute>} />
                <Route path="/technician/verification/wizard" element={<ProtectedRoute><DashboardLayout><TechnicianVerificationWizard /></DashboardLayout></ProtectedRoute>} />
                <Route path="/technician/verification/documents" element={<ProtectedRoute><DashboardLayout><TechnicianVerificationDocuments /></DashboardLayout></ProtectedRoute>} />
                <Route path="/technician/verification/timeline" element={<ProtectedRoute><DashboardLayout><TechnicianVerificationTimeline /></DashboardLayout></ProtectedRoute>} />
                <Route path="/technician/trust-score" element={<ProtectedRoute><DashboardLayout><TechnicianTrustScorePage /></DashboardLayout></ProtectedRoute>} />

                {/* Admin only */}
                <Route path="/users" element={<AdminRoute><DashboardLayout><UsersPage /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/maintenance" element={<AdminRoute><DashboardLayout><AdminMaintenanceCommandCenter /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/people" element={<AdminRoute><DashboardLayout><AdminPeopleCommandCenter /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/people/tenants" element={<AdminRoute><DashboardLayout><AdminTenantDirectory /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/people/tenants/:id" element={<AdminRoute><DashboardLayout><AdminTenantProfile /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/people/managers" element={<AdminRoute><DashboardLayout><AdminManagerDirectory /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/people/managers/:id" element={<AdminRoute><DashboardLayout><AdminManagerProfile /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/people/technicians" element={<AdminRoute><DashboardLayout><AdminTechnicianDirectory /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/people/technicians/:id" element={<AdminRoute><DashboardLayout><AdminTechnicianProfile /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/property-directory" element={<Navigate to="/browse" replace />} />
                <Route path="/admin/property/:propertyId" element={<AdminRoute><DashboardLayout><AdminPropertyInspection /></DashboardLayout></AdminRoute>} />

                {/* Admin Verification Center */}
                <Route path="/admin/verification" element={<AdminRoute><DashboardLayout><AdminVerificationDashboard /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/verification/queue" element={<AdminRoute><DashboardLayout><AdminVerificationQueue /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/verification/analytics" element={<AdminRoute><DashboardLayout><AdminVerificationAnalytics /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/verification/settings" element={<AdminRoute><DashboardLayout><AdminVerificationSettings /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/verification/audit" element={<AdminRoute><DashboardLayout><AdminVerificationAudit /></DashboardLayout></AdminRoute>} />
                <Route path="/admin/verification/:id" element={<AdminRoute><DashboardLayout><AdminVerificationDetails /></DashboardLayout></AdminRoute>} />

                {/* Catch-all fallback */}
                <Route path="*" element={<Navigate to="/dashboard" replace />} />
              </Routes>
                </Suspense>
              </ErrorBoundary>
            </ChatProvider>
          </VerificationProvider>
        </Router>
      </GoogleOAuthProvider>
    </HelmetProvider>
  );
}

export default App;

