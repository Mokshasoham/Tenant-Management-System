import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import QRScannerPage from '../QRScannerPage.jsx';
import { propertyService, technicianPortalService, maintenanceService } from '../../services/api';

vi.mock('../../context/ThemeContext', () => ({
  useTheme: () => ({ theme: 'dark', setTheme: vi.fn() }),
}));

vi.mock('../../services/api', () => ({
  propertyService: {
    verifyPropertyPublic: vi.fn(),
  },
  technicianPortalService: {
    lookupPropertyByQR: vi.fn(),
  },
  maintenanceService: {
    verifyTicket: vi.fn(),
    submitCompletion: vi.fn(),
  },
}));

describe('QRScannerPage Component — Gate Pass Scanner Security', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const renderScanner = () => {
    return render(
      <MemoryRouter>
        <QRScannerPage />
      </MemoryRouter>
    );
  };

  it('1. Valid active property pass displays verified state and property details', async () => {
    propertyService.verifyPropertyPublic.mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          verificationId: 'TMS-PROP-VALID1',
          propertyName: 'Skyline Heights',
          location: '500 High St, Metropolis',
          leaseStatus: 'active',
          isValid: true,
          maintenanceEnabled: true,
          maintenancePlan: 'Comprehensive',
          verifiedAt: '2026-11-13T10:00:00.000Z',
        },
      },
    });

    renderScanner();

    const input = screen.getByPlaceholderText('e.g. QR-A101-AC-01');
    const button = screen.getByText('Lookup Asset History');

    fireEvent.change(input, { target: { value: 'TMS-PROP-VALID1' } });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText('PROPERTY VERIFIED')).toBeDefined();
    });

    expect(screen.getByText('Skyline Heights')).toBeDefined();
    expect(screen.getByText(/500 High St, Metropolis/)).toBeDefined();
    expect(screen.queryByText(/ACCESS REJECTED/i)).toBeNull();
  });

  it('2. Expired pass triggers decision gate rejection and blocks access', async () => {
    propertyService.verifyPropertyPublic.mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          verificationId: 'TMS-PROP-EXP123',
          propertyName: 'Old Timber Towers',
          location: '600 Old Rd, Metropolis',
          leaseStatus: 'expired',
          isValid: false,
          maintenanceEnabled: false,
        },
      },
    });

    renderScanner();

    const input = screen.getByPlaceholderText('e.g. QR-A101-AC-01');
    const button = screen.getByText('Lookup Asset History');

    fireEvent.change(input, { target: { value: 'TMS-PROP-EXP123' } });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText(/ACCESS REJECTED: Gate pass for Old Timber Towers is expired or invalid/i)).toBeDefined();
    });

    // Confirms pass is NOT displayed as verified
    expect(screen.queryByText('PROPERTY VERIFIED')).toBeNull();
  });

  it('3. Terminated pass triggers decision gate rejection and blocks access', async () => {
    propertyService.verifyPropertyPublic.mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          verificationId: 'TMS-PROP-TERM99',
          propertyName: 'Terminated Estates',
          location: '700 Term St, Metropolis',
          leaseStatus: 'terminated',
          isValid: false,
          maintenanceEnabled: false,
        },
      },
    });

    renderScanner();

    const input = screen.getByPlaceholderText('e.g. QR-A101-AC-01');
    const button = screen.getByText('Lookup Asset History');

    fireEvent.change(input, { target: { value: 'TMS-PROP-TERM99' } });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText(/ACCESS REJECTED: Gate pass for Terminated Estates is expired or invalid/i)).toBeDefined();
    });

    expect(screen.queryByText('PROPERTY VERIFIED')).toBeNull();
  });

  it('4. Invalid QR responses clear success-related asset data and do not continue successful scan path', async () => {
    // First lookup a valid asset
    technicianPortalService.lookupPropertyByQR.mockResolvedValueOnce({
      data: {
        assetName: 'Air Conditioner Unit 1',
        warrantyStatus: 'ACTIVE',
        property: 'Building A, Unit 101',
      },
    });

    renderScanner();

    const input = screen.getByPlaceholderText('e.g. QR-A101-AC-01');
    const button = screen.getByText('Lookup Asset History');

    fireEvent.change(input, { target: { value: 'QR-A101-AC-01' } });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText('Air Conditioner Unit 1')).toBeDefined();
    });

    // Now scan an invalid/expired property QR code
    propertyService.verifyPropertyPublic.mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          verificationId: 'TMS-PROP-EXPIRED',
          propertyName: 'Expired Villa',
          isValid: false,
          leaseStatus: 'expired',
        },
      },
    });

    fireEvent.change(input, { target: { value: 'TMS-PROP-EXPIRED' } });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText(/ACCESS REJECTED/i)).toBeDefined();
    });

    // Confirms previous valid asset data was cleared and not retained
    expect(screen.queryByText('Air Conditioner Unit 1')).toBeNull();
    expect(screen.queryByText('PROPERTY VERIFIED')).toBeNull();
  });

  it('5. Discloses zero resident personal information (PII) across scanner results', async () => {
    propertyService.verifyPropertyPublic.mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          verificationId: 'TMS-PROP-ACTIVE88',
          propertyName: 'Privacy Ridge',
          location: '800 Ridge Way',
          isValid: true,
          leaseStatus: 'active',
          maintenanceEnabled: true,
        },
      },
    });

    const { container } = renderScanner();

    const input = screen.getByPlaceholderText('e.g. QR-A101-AC-01');
    const button = screen.getByText('Lookup Asset History');

    fireEvent.change(input, { target: { value: 'TMS-PROP-ACTIVE88' } });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText('PROPERTY VERIFIED')).toBeDefined();
    });

    const text = container.textContent.toLowerCase();
    expect(text).not.toContain('alice');
    expect(text).not.toContain('bob');
    expect(text).not.toContain('@example.com');
    expect(text).not.toContain('phone');
    expect(text).not.toContain('rentamount');
    expect(text).not.toContain('deposit');
  });
});
