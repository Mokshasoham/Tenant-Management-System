/**
 * TMS Mobile UI Responsiveness & Narrow Screen Overflow Contract Tests
 *
 * Verifies:
 * 1. Property Card Titles: line-clamp-2, break-words, and responsive font scaling across tenant, manager, and admin cards.
 * 2. Very Narrow Screens (<380px, 320px-375px): Mobile info drawers, trays, and modals adopt responsive padding
 *    (e.g., p-4 sm:p-6) and viewport width clamps (e.g., max-w-[calc(100vw-24px)]) to prevent horizontal blowout.
 * 3. Responsive consistency between tenant-facing, manager-facing, and admin-facing views.
 */

import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';

describe('TMS Mobile UI Responsiveness & Narrow Screen Contracts', () => {
  const propertyCardPath = path.resolve('../client/src/components/property/PropertyCard.jsx');
  const propertiesPagePath = path.resolve('../client/src/pages/PropertiesPage.jsx');
  const tenantCompactCardPath = path.resolve('../client/src/components/property/TenantCompactCard.jsx');
  const propertyGridViewPath = path.resolve('../client/src/pages/admin/directory/components/PropertyGridView.jsx');
  const propertyDetailsPagePath = path.resolve('../client/src/pages/PropertyDetailsPage.jsx');
  const rentalHistoryDrawerPath = path.resolve('../client/src/components/lease/RentalHistoryDrawer.jsx');
  const managerMaintenanceDrawerPath = path.resolve('../client/src/pages/manager/maintenance/components/ManagerMaintenanceDrawer.jsx');

  const propertyCardCode = fs.readFileSync(propertyCardPath, 'utf8');
  const propertiesPageCode = fs.readFileSync(propertiesPagePath, 'utf8');
  const tenantCompactCardCode = fs.readFileSync(tenantCompactCardPath, 'utf8');
  const propertyGridViewCode = fs.readFileSync(propertyGridViewPath, 'utf8');
  const propertyDetailsCode = fs.readFileSync(propertyDetailsPagePath, 'utf8');
  const rentalHistoryDrawerCode = fs.readFileSync(rentalHistoryDrawerPath, 'utf8');
  const managerMaintenanceDrawerCode = fs.readFileSync(managerMaintenanceDrawerPath, 'utf8');

  describe('1. Property Card Title Wrapping & Responsive Sizing', () => {
    it('1.1 should enforce line-clamp-2, break-words, and responsive sizing on standard PropertyCard', () => {
      expect(propertyCardCode).toContain('line-clamp-2');
      expect(propertyCardCode).toContain('break-words');
      expect(propertyCardCode).toContain('text-base sm:text-lg font-black');
    });

    it('1.2 should enforce line-clamp-2 and break-words on CompactCard', () => {
      expect(propertyCardCode).toContain('font-black text-xs sm:text-sm text-foreground line-clamp-2 break-words');
    });

    it('1.3 should enforce line-clamp-2, break-words, and responsive sizing on ManagerPropertyCard', () => {
      expect(propertiesPageCode).toContain('line-clamp-2');
      expect(propertiesPageCode).toContain('break-words');
      expect(propertiesPageCode).toContain('text-base sm:text-lg md:text-xl font-bold');
    });

    it('1.4 should enforce line-clamp-2 and break-words on TenantCompactCard', () => {
      expect(tenantCompactCardCode).toContain('font-black text-xs sm:text-sm text-foreground line-clamp-2 break-words');
    });

    it('1.5 should enforce line-clamp-2 and break-words on Admin PropertyGridView', () => {
      expect(propertyGridViewCode).toContain('line-clamp-2');
      expect(propertyGridViewCode).toContain('break-words');
      expect(propertyGridViewCode).toContain('text-xs sm:text-sm');
    });
  });

  describe('2. Narrow Screen (<380px) Mobile Drawer & Tray Layout Guards', () => {
    it('2.1 should use responsive padding p-4 sm:p-6 in PropertyDetailsPage Info Drawer to avoid 48px padding loss on 320px screens', () => {
      expect(propertyDetailsCode).toContain('w-full max-w-lg h-full bg-card border-l border-border p-4 sm:p-6 flex flex-col');
    });

    it('2.2 should clamp Info Drawer title to 2 lines with break-words instead of aggressive single-line truncation', () => {
      expect(propertyDetailsCode).toContain('text-base sm:text-xl font-black text-foreground line-clamp-2 break-words leading-snug');
    });

    it('2.3 should enforce break-words on address display in Info Drawer to prevent unspaced tokens overflowing horizontally', () => {
      expect(propertyDetailsCode).toContain('font-bold text-foreground block mt-0.5 break-words');
    });

    it('2.4 should constrain Floating Compare Tray with max-w-[calc(100vw-24px)] to avoid screen blowout on 320px screens', () => {
      expect(propertyDetailsCode).toContain('max-w-[calc(100vw-24px)]');
      expect(propertyDetailsCode).toContain('px-3 sm:px-6 py-2 sm:py-3');
    });

    it('2.5 should constrain Floating Toast notification with max-w-[calc(100vw-32px)]', () => {
      expect(propertyDetailsCode).toContain('max-w-[calc(100vw-32px)]');
    });

    it('2.6 should scale main hero property title responsively from text-2xl on mobile to text-4xl on desktop', () => {
      expect(propertyDetailsCode).toContain('text-2xl sm:text-3xl lg:text-4xl font-black text-foreground break-words');
    });

    it('2.7 should scale Booking Card padding responsively p-4 sm:p-7 xl:p-8', () => {
      expect(propertyDetailsCode).toContain('p-4 sm:p-7 xl:p-8 rounded-3xl sm:rounded-[2.5rem]');
    });
  });

  describe('3. Lease Journey & Operations Drawer Mobile Responsiveness', () => {
    it('3.1 should remove fixed left gap pl-4 on mobile screens for RentalHistoryDrawer (pl-0 sm:pl-10)', () => {
      expect(rentalHistoryDrawerCode).toContain('pl-0 sm:pl-10 pointer-events-none');
    });

    it('3.2 should use responsive padding p-4 sm:p-6 in RentalHistoryDrawer body and header', () => {
      expect(rentalHistoryDrawerCode).toContain('px-4 sm:px-6 py-3.5 sm:py-5 border-b');
      expect(rentalHistoryDrawerCode).toContain('p-4 sm:p-6 space-y-4 sm:space-y-6');
    });

    it('3.3 should enforce line-clamp-2 and break-words on property stay titles in RentalHistoryDrawer', () => {
      expect(rentalHistoryDrawerCode).toContain('line-clamp-2 break-words leading-snug');
    });

    it('3.4 should use responsive padding p-4 sm:p-6 and line-clamp-2 in ManagerMaintenanceDrawer', () => {
      expect(managerMaintenanceDrawerCode).toContain('p-4 sm:p-6 space-y-4 sm:space-y-6');
      expect(managerMaintenanceDrawerCode).toContain('line-clamp-2 break-words leading-snug');
      expect(managerMaintenanceDrawerCode).toContain('break-words');
    });
  });
});
