import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import PublicPropertyVerificationPage from '../PublicPropertyVerificationPage.jsx';
import { propertyService } from '../../../services/api';

vi.mock('../../../services/api', () => ({
  propertyService: {
    verifyPropertyPublic: vi.fn(),
  },
}));

describe('PublicPropertyVerificationPage Component', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const renderComponentWithToken = (token) => {
    return render(
      <MemoryRouter initialEntries={[`/property/verify/${token}`]}>
        <Routes>
          <Route path="/property/verify/:token" element={<PublicPropertyVerificationPage />} />
        </Routes>
      </MemoryRouter>
    );
  };

  it('1. Displays verified state with green badge and property name for valid active pass', async () => {
    propertyService.verifyPropertyPublic.mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          verificationId: 'TMS-PROP-ACTIVE1',
          propertyName: 'Emerald Heights Villa',
          location: '100 Green St, Metropolis',
          leaseStatus: 'active',
          isValid: true,
          maintenanceEnabled: true,
          maintenancePlan: 'Comprehensive Maintenance',
          verifiedAt: '2026-11-13T10:00:00.000Z',
        },
      },
    });

    renderComponentWithToken('valid-active-token');

    await waitFor(() => {
      expect(screen.getByText('VERIFIED')).toBeDefined();
    });

    expect(screen.getByText('Property Verification')).toBeDefined();
    expect(screen.getByText('Emerald Heights Villa')).toBeDefined();
    expect(screen.getByText('100 Green St, Metropolis')).toBeDefined();
    expect(screen.getAllByText(/active/i).length).toBeGreaterThan(0);
    expect(screen.queryByText('ACCESS REJECTED')).toBeNull();
  });

  it('2. Displays ACCESS REJECTED state when pass lease is expired (isValid: false)', async () => {
    propertyService.verifyPropertyPublic.mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          verificationId: 'TMS-PROP-EXP1',
          propertyName: 'Old Town Residency',
          location: '200 Old Road, Metropolis',
          leaseStatus: 'expired',
          isValid: false,
          maintenanceEnabled: false,
          verifiedAt: '2026-11-13T10:00:00.000Z',
        },
      },
    });

    renderComponentWithToken('expired-token-123');

    await waitFor(() => {
      expect(screen.getByText('ACCESS REJECTED')).toBeDefined();
    });

    expect(screen.getByText('Pass Rejected')).toBeDefined();
    expect(screen.getByText('Gate Access Denied — Pass Not Valid')).toBeDefined();
    expect(screen.getByText(/expired \(REJECTED\)/i)).toBeDefined();
    expect(screen.queryByText('VERIFIED')).toBeNull();
  });

  it('3. Displays ACCESS REJECTED state when pass lease is terminated (isValid: false)', async () => {
    propertyService.verifyPropertyPublic.mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          verificationId: 'TMS-PROP-TERM1',
          propertyName: 'Terminated Complex',
          location: '300 Terminated St, Metropolis',
          leaseStatus: 'terminated',
          isValid: false,
          maintenanceEnabled: false,
          verifiedAt: '2026-11-13T10:00:00.000Z',
        },
      },
    });

    renderComponentWithToken('terminated-token-456');

    await waitFor(() => {
      expect(screen.getByText('ACCESS REJECTED')).toBeDefined();
    });

    expect(screen.getByText('Pass Rejected')).toBeDefined();
    expect(screen.getByText('Gate Access Denied — Pass Not Valid')).toBeDefined();
    expect(screen.getByText(/terminated \(REJECTED\)/i)).toBeDefined();
  });

  it('4. Rejects unknown or forged tokens with Verification Failed and does NOT fabricate demo property', async () => {
    propertyService.verifyPropertyPublic.mockRejectedValueOnce(new Error('Record not found'));

    renderComponentWithToken('TMS-PROP-FORGED999');

    await waitFor(() => {
      expect(screen.getByText('Verification Failed')).toBeDefined();
    });

    expect(screen.getByText('Unable to verify this QR code. Pass record was not found, revoked, or invalid.')).toBeDefined();
    // Confirms demo residence is completely eliminated
    expect(screen.queryByText('Verified Residence')).toBeNull();
    expect(screen.queryByText('VERIFIED')).toBeNull();
    // Confirms rejection badge is presented
    expect(screen.getByText('ACCESS REJECTED')).toBeDefined();
  });

  it('5. Discloses zero resident personal information (PII) or banking details', async () => {
    propertyService.verifyPropertyPublic.mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          verificationId: 'TMS-PROP-ACTIVE1',
          propertyName: 'Secure Residence',
          location: '400 Privacy Way, Metropolis',
          leaseStatus: 'active',
          isValid: true,
          maintenanceEnabled: true,
          verifiedAt: '2026-11-13T10:00:00.000Z',
        },
      },
    });

    const { container } = renderComponentWithToken('valid-token');

    await waitFor(() => {
      expect(screen.getByText('Secure Residence')).toBeDefined();
    });

    const pageText = container.textContent.toLowerCase();
    expect(pageText).not.toContain('alice');
    expect(pageText).not.toContain('@example.com');
    expect(pageText).not.toContain('phone');
    expect(pageText).not.toContain('rentamount');
    expect(pageText).not.toContain('deposit');
    expect(pageText).not.toContain('bank');
    expect(pageText).not.toContain('account');
  });
});
