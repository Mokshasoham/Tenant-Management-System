import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import RentalHistoryDrawer from '../RentalHistoryDrawer.jsx';
import { leaseService } from '../../../services/api';
import { downloadAuthenticatedReport } from '../../../utils/fileAccess';

vi.mock('../../../context/LanguageContext', () => ({
  useLanguage: () => ({
    t: (_key, fallback) => fallback,
    formatCurrency: (val) => `INR ${val}`,
    formatDate: (val) => String(val || ''),
  }),
}));

vi.mock('../../../utils/propertyHelper', () => ({
  resolveMediaUrl: (u) => u || '',
}));

vi.mock('../../../services/api', () => ({
  leaseService: {
    getMyLeaseHistory: vi.fn(),
    generateLeasePdf: vi.fn(),
  },
}));

vi.mock('../../../utils/fileAccess', () => ({
  downloadAuthenticatedReport: vi.fn(),
}));

const LEASE_ID = '65a1b2c3d4e5f60708090111';
const FILE_ID = '65a1b2c3d4e5f60708090222';

const baseLease = {
  _id: LEASE_ID,
  leaseNumber: 'LEASE-HIST-101',
  status: 'expired',
  rentAmount: 25000,
  depositAmount: 50000,
  startDate: '2025-01-01T00:00:00.000Z',
  endDate: '2025-12-31T00:00:00.000Z',
  property: {
    _id: '65a1b2c3d4e5f60708090333',
    name: 'Gardenia Heights',
    type: 'apartment',
    address: '12 Park Ave',
    city: 'Pune',
  },
  documents: [],
};

describe('RentalHistoryDrawer — Authenticated PDF Download', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('uses authenticated POST generateLeasePdf + header-authenticated blob download when no PDF fileId exists yet, with zero token URL anchors', async () => {
    leaseService.getMyLeaseHistory.mockResolvedValueOnce({ data: [baseLease], propertiesCount: 1 });
    let resolveGenerate;
    leaseService.generateLeasePdf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGenerate = resolve;
        })
    );
    downloadAuthenticatedReport.mockResolvedValueOnce(true);

    const { container } = render(<RentalHistoryDrawer open={true} onClose={vi.fn()} />);

    fireEvent.click(await screen.findByText('View Details'));

    const ctaButton = (await screen.findByText('Download Signed Agreement (PDF)')).closest('button');
    expect(ctaButton).toBeTruthy();
    // Verify no insecure GET anchor links exist for generate-pdf or token query URLs
    expect(container.querySelector('a[href*="generate-pdf"]')).toBeNull();
    expect(container.querySelector('a[href*="token="]')).toBeNull();

    fireEvent.click(ctaButton);

    // Loading state disabled feedback while request is in flight
    await screen.findByText('Preparing Agreement PDF...');
    expect(ctaButton.disabled).toBe(true);

    resolveGenerate({
      success: true,
      data: {
        pdf: { fileId: FILE_ID, isExisting: false },
        lease: {
          ...baseLease,
          documents: [{ fileId: FILE_ID, name: 'lease.pdf', url: `/api/files/download/${FILE_ID}` }],
        },
      },
    });

    await waitFor(() => {
      expect(leaseService.generateLeasePdf).toHaveBeenCalledWith(LEASE_ID, { forceRegenerate: false });
      expect(downloadAuthenticatedReport).toHaveBeenCalledWith(
        `/files/download/${FILE_ID}?download=true`,
        'Lease_LEASE-HIST-101.pdf'
      );
      expect(ctaButton.disabled).toBe(false);
    });
  });

  it('downloads existing attached PDF directly via downloadAuthenticatedReport without re-generating', async () => {
    const leaseWithDoc = {
      ...baseLease,
      documents: [{ fileId: FILE_ID, url: `https://api.example.test/api/files/download/${FILE_ID}` }],
    };
    leaseService.getMyLeaseHistory.mockResolvedValueOnce({ data: [leaseWithDoc], propertiesCount: 1 });
    downloadAuthenticatedReport.mockResolvedValueOnce(true);

    render(<RentalHistoryDrawer open={true} onClose={vi.fn()} />);

    fireEvent.click(await screen.findByText('View Details'));
    fireEvent.click((await screen.findByText('PDF')).closest('button'));

    await waitFor(() => {
      expect(leaseService.generateLeasePdf).not.toHaveBeenCalled();
      expect(downloadAuthenticatedReport).toHaveBeenCalledWith(
        `/files/download/${FILE_ID}?download=true`,
        'Lease_LEASE-HIST-101.pdf'
      );
    });
  });

  it('surfaces inline error feedback when unauthorized or unsigned PDF download fails', async () => {
    leaseService.getMyLeaseHistory.mockResolvedValueOnce({ data: [baseLease], propertiesCount: 1 });
    leaseService.generateLeasePdf.mockRejectedValueOnce(
      new Error('Both tenant signature and manager counter-signature are required before generating a lease PDF.')
    );

    render(<RentalHistoryDrawer open={true} onClose={vi.fn()} />);

    fireEvent.click(await screen.findByText('View Details'));
    fireEvent.click((await screen.findByText('Download Signed Agreement (PDF)')).closest('button'));

    const alertEl = await screen.findByRole('alert');
    expect(alertEl.textContent).toContain('Both tenant signature and manager counter-signature are required');
    expect(downloadAuthenticatedReport).not.toHaveBeenCalled();
  });
});
