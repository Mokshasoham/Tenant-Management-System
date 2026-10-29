/**
 * TMS Phase C — Step 17: Bundle Splitting & Lazy-Loaded Route Contracts Suite
 *
 * Verifies:
 * 1. Every lazy import target in App.jsx resolves to an existing file on disk.
 * 2. Active page components are lazy-loaded rather than retained as eager page imports.
 * 3. Confirmed dead imports (LandingPage and TechnicianLayout) are completely removed.
 * 4. Outer Suspense boundary with fullScreen LoadingSpinner wraps the Routes in App.jsx.
 * 5. Inner Suspense boundary with inline LoadingSpinner wraps children in DashboardLayout while preserving ErrorBoundary.
 * 6. Key authorization guards, route routers, handlers, and path mappings remain intact.
 */

import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Locate frontend paths relative to server/tests/unit
const repoRoot = path.resolve(__dirname, '../../../');
const appJsxPath = path.resolve(repoRoot, 'client/src/App.jsx');
const dashboardLayoutPath = path.resolve(repoRoot, 'client/src/layouts/DashboardLayout.jsx');
const clientSrcDir = path.resolve(repoRoot, 'client/src');

describe('TMS Phase C — Step 17: Frontend Bundle Splitting Contracts', () => {
  const appContent = fs.readFileSync(appJsxPath, 'utf8');
  const dashboardContent = fs.readFileSync(dashboardLayoutPath, 'utf8');

  describe('App.jsx Lazy Loading & Dead Code Elimination', () => {
    it('verifies all page imports use React.lazy dynamic import pattern', () => {
      // Find any eager imports from ./pages/...
      const eagerPageImportRegex = /^import\s+([A-Za-z0-9_]+|\{[^}]+\})\s+from\s+['"]\.\/pages\/[^'"]+['"];?/gm;
      const eagerMatches = [];
      let m;
      while ((m = eagerPageImportRegex.exec(appContent)) !== null) {
        eagerMatches.push(m[0]);
      }

      expect(eagerMatches).toEqual([]);
    });

    it('verifies confirmed dead imports LandingPage and TechnicianLayout are removed', () => {
      // LandingPage should not be imported (neither eagerly nor lazily)
      const landingPageImport = /import\s+LandingPage\s+from|const\s+LandingPage\s*=\s*lazy/.test(appContent);
      expect(landingPageImport).toBe(false);

      // TechnicianLayout should not be imported in App.jsx
      const technicianLayoutImport = /import\s+TechnicianLayout\s+from|const\s+TechnicianLayout\s*=\s*lazy/.test(appContent);
      expect(technicianLayoutImport).toBe(false);
    });

    it('verifies every lazy import target in App.jsx resolves to an existing file on disk', () => {
      const lazyImportRegex = /const\s+([A-Za-z0-9_]+)\s*=\s*lazy\(\(\)\s*=>\s*import\(['"]([^'"]+)['"]\)\);?/g;
      const lazyImports = [];
      let match;
      while ((match = lazyImportRegex.exec(appContent)) !== null) {
        lazyImports.push({ componentName: match[1], importPath: match[2] });
      }

      // Must have code-split the vast majority of application pages (>80 components)
      expect(lazyImports.length).toBeGreaterThan(80);

      const missingFiles = [];
      for (const item of lazyImports) {
        const relativeTarget = item.importPath.startsWith('./')
          ? item.importPath.slice(2)
          : item.importPath;

        const candidates = [
          path.resolve(clientSrcDir, `${relativeTarget}.jsx`),
          path.resolve(clientSrcDir, `${relativeTarget}.js`),
          path.resolve(clientSrcDir, relativeTarget, 'index.jsx'),
          path.resolve(clientSrcDir, relativeTarget, 'index.js'),
        ];

        const fileExists = candidates.some((cand) => fs.existsSync(cand));
        if (!fileExists) {
          missingFiles.push({ ...item, tried: candidates });
        }
      }

      expect(missingFiles).toEqual([]);
    });

    it('verifies Suspense and lazy are imported from react and LoadingSpinner is imported in App.jsx', () => {
      const hasReactImports = /import\s+React,\s*\{[^}]*\bSuspense\b[^}]*\blazy\b[^}]*\}\s+from\s+['"]react['"]/.test(appContent);
      expect(hasReactImports).toBe(true);

      const hasLoadingSpinnerImport = /import\s+LoadingSpinner\s+from\s+['"]\.\/components\/LoadingSpinner['"]/.test(appContent);
      expect(hasLoadingSpinnerImport).toBe(true);
    });

    it('verifies outer Suspense boundary with fullScreen LoadingSpinner wraps the Routes', () => {
      // Verify Suspense opening with fullScreen LoadingSpinner
      const suspenseBoundaryRegex = /<Suspense\s+fallback=\{<LoadingSpinner\s+fullScreen\s*\/>\}>\s*<Routes>/;
      expect(suspenseBoundaryRegex.test(appContent)).toBe(true);

      // Verify Suspense closing after Routes
      const suspenseCloseRegex = /<\/Routes>\s*<\/Suspense>/;
      expect(suspenseCloseRegex.test(appContent)).toBe(true);
    });
  });

  describe('DashboardLayout.jsx Inner Suspense & ErrorBoundary Integration', () => {
    it('verifies Suspense is imported from react and LoadingSpinner is imported in DashboardLayout.jsx', () => {
      const hasSuspenseImport = /import\s+React,\s*\{[^}]*\bSuspense\b[^}]*\}\s+from\s+['"]react['"]/.test(dashboardContent);
      expect(hasSuspenseImport).toBe(true);

      const hasSpinnerImport = /import\s+LoadingSpinner\s+from\s+['"]\.\.\/components\/LoadingSpinner['"]/.test(dashboardContent);
      expect(hasSpinnerImport).toBe(true);
    });

    it('verifies children are wrapped in inner Suspense within ErrorBoundary', () => {
      // Must preserve ErrorBoundary and nest Suspense inside it with LoadingSpinner fallback
      const nestedSuspenseRegex = /<ErrorBoundary>\s*<Suspense\s+fallback=\{<LoadingSpinner\s*\/>\}>\s*\{children\}\s*<\/Suspense>\s*<\/ErrorBoundary>/;
      expect(nestedSuspenseRegex.test(dashboardContent)).toBe(true);
    });

    it('verifies layout shell (Sidebar and Navbar) remains outside Suspense content', () => {
      // Navbar and Sidebar must be rendered before main content and outside the Suspense boundary
      const sidebarIdx = dashboardContent.indexOf('<Sidebar');
      const navbarIdx = dashboardContent.indexOf('<Navbar');
      const suspenseIdx = dashboardContent.indexOf('<Suspense');

      expect(sidebarIdx).toBeGreaterThan(0);
      expect(navbarIdx).toBeGreaterThan(sidebarIdx);
      expect(suspenseIdx).toBeGreaterThan(navbarIdx);
    });
  });

  describe('Route Integrity and Authorization Guard Preservations', () => {
    it('verifies all critical role guards remain intact in App.jsx', () => {
      // ProtectedRoute
      expect(appContent).toMatch(/const\s+ProtectedRoute\s*=\s*\(\{ children \}\)\s*=>/);
      expect(appContent).toMatch(/state\.isAuthenticated\(\)/);

      // TechnicianRoute
      expect(appContent).toMatch(/const\s+TechnicianRoute\s*=\s*\(\{ children \}\)\s*=>/);
      expect(appContent).toMatch(/state\.isTechnician\(\)/);

      // ManagerRoute
      expect(appContent).toMatch(/const\s+ManagerRoute\s*=\s*\(\{ children \}\)\s*=>/);
      expect(appContent).toMatch(/state\.isManager\(\)/);

      // AdminRoute
      expect(appContent).toMatch(/const\s+AdminRoute\s*=\s*\(\{ children \}\)\s*=>/);
      expect(appContent).toMatch(/state\.isAdmin\(\)/);
    });

    it('verifies conditional routers (PropertiesRouter, PropertyDetailsRouter, SubscriptionRouter) are preserved', () => {
      expect(appContent).toMatch(/const\s+PropertiesRouter\s*=\s*\(\)\s*=>/);
      expect(appContent).toMatch(/const\s+PropertyDetailsRouter\s*=\s*\(\)\s*=>/);
      expect(appContent).toMatch(/const\s+SubscriptionRouter\s*=\s*\(\)\s*=>/);
    });

    it('verifies payment redirect handler and trailing slash normalizer remain preserved', () => {
      expect(appContent).toMatch(/const\s+TrailingSlashNormalizer\s*=\s*\(\)\s*=>/);
      expect(appContent).toMatch(/const\s+PaymentRedirectHandler\s*=\s*\(\)\s*=>/);
    });

    it('verifies key public and authenticated route paths are present in Routes', () => {
      const requiredPaths = [
        '/',
        '/properties',
        '/how-it-works',
        '/features',
        '/for-tenants',
        '/for-managers',
        '/login',
        '/register',
        '/reset-password/:token',
        '/verify-email/:token',
        '/activate-account/:token',
        '/dashboard',
        '/payments',
        '/bills',
        '/maintenance',
        '/messages',
        '/profile',
        '/my-lease',
        '/browse',
        '/technician',
        '/technician/jobs',
        '/technician/qr',
        '/users',
        '/admin/maintenance',
        '/admin/people',
        '/admin/verification',
      ];

      for (const p of requiredPaths) {
        const pathRegex = new RegExp(`path=["']${p.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&')}["']`);
        expect(pathRegex.test(appContent)).toBe(true);
      }
    });
  });
});
