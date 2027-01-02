import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';

// Mock only PDF binary rendering and S3/file upload side-effects so we test the
// real leaseController -> leaseLifecycleService -> leaseDocumentService pipeline.
const mockRenderOnePageLeaseBuffer = jest.fn(async () =>
  Buffer.from('%PDF-1.4\n%Mock Enterprise Lease PDF\n')
);
const mockUploadFileBuffer = jest.fn();

jest.unstable_mockModule('../../src/services/pdfService.js', () => ({
  renderOnePageLeaseBuffer: mockRenderOnePageLeaseBuffer,
  generateAndUploadLeasePDF: jest.fn(),
  generateInvoicePDF: jest.fn(),
  buildInvoiceViewModel: jest.fn(),
}));

jest.unstable_mockModule('../../src/services/fileService.js', () => ({
  uploadFileBuffer: mockUploadFileBuffer,
  deleteFileFromStorage: jest.fn().mockResolvedValue(true),
  generateSecureS3Url: jest.fn().mockResolvedValue('http://mock/url'),
  generateLocalOneTimeToken: jest.fn().mockReturnValue('mock_token'),
  verifyLocalOneTimeToken: jest.fn().mockReturnValue(true),
  verifyFileAccessPermission: jest.fn().mockResolvedValue(true),
  computeFileSha256: jest.fn().mockReturnValue('mock_sha256'),
  getS3Client: jest.fn(),
  setS3Client: jest.fn(),
  resetS3Client: jest.fn(),
}));

const { default: Lease } = await import('../../src/models/Lease.js');
const { default: Property } = await import('../../src/models/Property.js');
const { default: Tenant } = await import('../../src/models/Tenant.js');
const { default: User } = await import('../../src/models/User.js');
const { default: Booking } = await import('../../src/models/Booking.js');
const { default: Payment } = await import('../../src/models/Payment.js');
const { default: DepositSettlement } = await import('../../src/models/DepositSettlement.js');
const { default: FileMetadata } = await import('../../src/models/FileMetadata.js');
const { default: Notification } = await import('../../src/models/Notification.js');
const { leaseLifecycleService, hasRequiredLeaseSignatures } = await import(
  '../../src/modules/lease-engine/leaseLifecycleService.js'
);
const { signLease, managerSignLease, getMyLease } = await import(
  '../../src/controllers/leaseController.js'
);

const createMockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  return res;
};

describe('Future-Dated Lease Signing & PDF Generation Lifecycle', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('hasRequiredLeaseSignatures returns true only when both tenant and manager signatures are complete', () => {
    const base = {
      signature: 'data:image/png;base64,tenantSig',
      signedBy: 'Aarav Sharma',
      signedAt: new Date(),
    };
    expect(hasRequiredLeaseSignatures(null)).toBe(false);
    expect(hasRequiredLeaseSignatures({ ...base })).toBe(false);
    expect(
      hasRequiredLeaseSignatures({
        ...base,
        managerSignature: 'data:image/png;base64,mgrSig',
        managerSignedAt: new Date(),
      })
    ).toBe(true);
  });

  it('preserves KYC validation in signLease and rejects unsigned profile/KYC tenants cleanly', async () => {
    const leaseId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const tenantId = new mongoose.Types.ObjectId();
    const propertyId = new mongoose.Types.ObjectId();

    const mockLease = {
      _id: leaseId,
      leaseNumber: 'LEASE-KYC-01',
      property: propertyId,
      tenant: tenantId,
      status: 'pending',
      startDate: new Date(Date.now() + 7 * 86400000),
      endDate: new Date(Date.now() + 187 * 86400000),
      save: jest.fn(),
    };

    jest.spyOn(Lease, 'findById').mockResolvedValue(mockLease);
    jest.spyOn(User, 'findById').mockReturnValue({
      select: jest.fn().mockResolvedValue({
        _id: userId,
        email: 'tenant@example.com',
        firstName: 'Aarav',
        lastName: 'Sharma',
        phone: '9876543210',
        kycDocuments: [],
      }),
    });
    jest.spyOn(Tenant, 'find').mockResolvedValue([{ _id: tenantId, email: 'tenant@example.com' }]);
    jest.spyOn(Booking, 'findOne').mockReturnValue({
      sort: jest.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId(), paymentStatus: 'paid', status: 'approved' }),
    });

    const req = {
      params: { id: leaseId.toString() },
      body: { signature: 'data:image/png;base64,tenantSig', signatureType: 'draw', signedBy: 'Aarav Sharma' },
      user: { userId: userId.toString(), role: 'tenant' },
      headers: {},
    };

    await expect(signLease(req, createMockRes())).rejects.toThrow(/identity document \(KYC\)/i);
    expect(mockLease.signature).toBeUndefined();
    expect(mockLease.save).not.toHaveBeenCalled();
  });

  it('does not generate PDF at signLease before manager counter-signature (future or immediate lease)', async () => {
    const dispatchSpy = jest.spyOn(leaseLifecycleService, 'dispatch').mockResolvedValue(null);

    for (const startOffsetDays of [7, -1]) {
      dispatchSpy.mockClear();
      const leaseId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const tenantId = new mongoose.Types.ObjectId();
      const propertyId = new mongoose.Types.ObjectId();

      const mockLease = {
        _id: leaseId,
        leaseNumber: `LEASE-TENANT-${startOffsetDays}`,
        property: propertyId,
        tenant: tenantId,
        createdBy: new mongoose.Types.ObjectId(),
        status: 'pending',
        startDate: new Date(Date.now() + startOffsetDays * 86400000),
        endDate: new Date(Date.now() + 180 * 86400000),
        save: jest.fn().mockResolvedValue(true),
      };

      jest.spyOn(Lease, 'findById').mockResolvedValue(mockLease);
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({
          _id: userId,
          email: 'tenant@example.com',
          firstName: 'Aarav',
          lastName: 'Sharma',
          phone: '9876543210',
          kycDocuments: [{ type: 'aadhaar', url: '/uploads/kyc.png' }],
        }),
      });
      jest.spyOn(Tenant, 'find').mockResolvedValue([{ _id: tenantId, email: 'tenant@example.com' }]);
      jest.spyOn(Booking, 'findOne').mockReturnValue({
        sort: jest.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          paymentStatus: 'paid',
          status: 'approved',
          timeline: [],
          save: jest.fn().mockResolvedValue(true),
        }),
      });
      jest.spyOn(Tenant, 'findById').mockResolvedValue(null);
      jest.spyOn(Property, 'findByIdAndUpdate').mockResolvedValue(true);

      const res = createMockRes();
      await signLease(
        {
          params: { id: leaseId.toString() },
          body: { signature: 'data:image/png;base64,tenantSig', signatureType: 'draw', signedBy: 'Aarav Sharma' },
          user: { userId: userId.toString(), role: 'tenant' },
          ip: '127.0.0.1',
          headers: {},
        },
        res
      );

      expect(res.statusCode).toBe(200);
      expect(mockLease.signature).toBe('data:image/png;base64,tenantSig');
      if (startOffsetDays > 0) {
        expect(mockLease.status).toBe('pending');
      } else {
        expect(mockLease.status).toBe('active');
      }
      expect(dispatchSpy).not.toHaveBeenCalled();
    }
  });

  it('dispatches LEASE_SIGNED for a future-dated lease on managerSignLease without prematurely activating it', async () => {
    const leaseId = new mongoose.Types.ObjectId();
    const propertyId = new mongoose.Types.ObjectId();
    const managerId = new mongoose.Types.ObjectId();
    const tenantId = new mongoose.Types.ObjectId();

    const mockLease = {
      _id: leaseId,
      leaseNumber: 'LEASE-FUTURE-SIGN-1',
      property: propertyId,
      tenant: tenantId,
      startDate: new Date(Date.now() + 10 * 86400000),
      endDate: new Date(Date.now() + 190 * 86400000),
      status: 'pending',
      signature: 'data:image/png;base64,tenantSig',
      signedBy: 'Aarav Sharma',
      signedAt: new Date(),
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Lease, 'findById').mockResolvedValue(mockLease);
    jest.spyOn(Property, 'findById').mockResolvedValue({
      _id: propertyId,
      manager: managerId,
      owner: managerId,
    });
    const propertyUpdateSpy = jest.spyOn(Property, 'findByIdAndUpdate').mockResolvedValue(true);
    jest.spyOn(Tenant, 'findById').mockResolvedValue(null);

    const dispatchSpy = jest
      .spyOn(leaseLifecycleService, 'dispatch')
      .mockResolvedValue({ fileId: new mongoose.Types.ObjectId(), version: 'v1.0', isExisting: false });

    const res = createMockRes();
    await managerSignLease(
      {
        params: { id: leaseId.toString() },
        body: { signature: 'data:image/png;base64,mgrSig', signatureType: 'draw', signedBy: 'Manager Priya' },
        user: { userId: managerId.toString(), role: 'manager', firstName: 'Priya', lastName: 'Nair' },
        ip: '127.0.0.1',
        headers: {},
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(mockLease.status).toBe('pending');
    expect(propertyUpdateSpy).not.toHaveBeenCalled();
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(dispatchSpy).toHaveBeenCalledWith('LEASE_SIGNED', {
      leaseId: mockLease._id,
      user: expect.objectContaining({ userId: managerId.toString() }),
    });
  });

  it('rejects LEASE_SIGNED PDF generation when signatures are incomplete, then generates once after dual sign and skips duplicate PDF on later LEASE_ACTIVATED', async () => {
    const leaseId = new mongoose.Types.ObjectId();
    const propertyId = new mongoose.Types.ObjectId();
    const tenantId = new mongoose.Types.ObjectId();
    const tenantUserId = new mongoose.Types.ObjectId();
    const managerId = new mongoose.Types.ObjectId();
    const generatedFileId = new mongoose.Types.ObjectId();

    const leaseState = {
      _id: leaseId,
      leaseNumber: 'LEASE-FUTURE-PIPELINE-1',
      property: {
        _id: propertyId,
        name: 'Future Horizon Apartments',
        address: '101 MG Road',
        city: 'Bengaluru',
        zipCode: '560001',
        manager: { _id: managerId, firstName: 'Priya', lastName: 'Nair', email: 'mgr@example.com' },
      },
      tenant: {
        _id: tenantId,
        firstName: 'Aarav',
        lastName: 'Sharma',
        email: 'aarav@example.com',
        phone: '9876543210',
      },
      createdBy: managerId,
      startDate: new Date(Date.now() + 14 * 86400000),
      endDate: new Date(Date.now() + 194 * 86400000),
      rentAmount: 25000,
      depositAmount: 50000,
      status: 'pending',
      signature: 'data:image/png;base64,tenantSig',
      signedBy: 'Aarav Sharma',
      signedAt: new Date(),
      managerSignature: null,
      managerSignedAt: null,
      documents: [],
      documentGeneration: { status: 'pending' },
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Lease, 'findById').mockImplementation(() => ({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockResolvedValue(leaseState),
      }),
      then: (resolve) => Promise.resolve(leaseState).then(resolve),
    }));

    // 1. Before manager counter-signature: LEASE_SIGNED refuses to generate PDF
    const earlyResult = await leaseLifecycleService.dispatch('LEASE_SIGNED', {
      leaseId,
      user: { _id: managerId },
    });
    expect(earlyResult).toBeNull();
    expect(mockRenderOnePageLeaseBuffer).not.toHaveBeenCalled();
    expect(mockUploadFileBuffer).not.toHaveBeenCalled();
    expect(leaseState.documentGeneration.status).toBe('pending');

    // 2. Manager counter-signs; future lease stays pending, LEASE_SIGNED generates v1.0 once
    leaseState.managerSignature = 'data:image/png;base64,mgrSig';
    leaseState.managerSignedBy = 'Priya Nair';
    leaseState.managerSignedAt = new Date();

    let storedActiveDoc = null;
    jest.spyOn(FileMetadata, 'findOne').mockImplementation(async () => storedActiveDoc);
    jest.spyOn(FileMetadata, 'countDocuments').mockResolvedValue(0);
    jest.spyOn(FileMetadata, 'updateMany').mockResolvedValue({ modifiedCount: 0 });
    jest.spyOn(User, 'findOne').mockResolvedValue({
      _id: tenantUserId,
      firstName: 'Aarav',
      lastName: 'Sharma',
      email: 'aarav@example.com',
    });
    jest.spyOn(Tenant, 'findById').mockResolvedValue(leaseState.tenant);
    const notifSpy = jest.spyOn(Notification, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId() });

    mockUploadFileBuffer.mockImplementationOnce(async ({ filename }) => {
      const record = {
        _id: generatedFileId,
        url: `/api/files/download/${generatedFileId}`,
        filename,
        documentVersion: 'v1.0',
        templateVersion: 'EnterpriseLease_v1.0',
        sha256: 'abc123',
        status: 'active',
        save: jest.fn().mockImplementation(async () => {
          storedActiveDoc = record;
          return record;
        }),
      };
      return record;
    });

    const signedPdf = await leaseLifecycleService.dispatch('LEASE_SIGNED', {
      leaseId,
      user: { _id: managerId, firstName: 'Priya', lastName: 'Nair' },
    });

    expect(signedPdf).toEqual(
      expect.objectContaining({
        fileId: generatedFileId,
        version: 'v1.0',
        isExisting: false,
      })
    );
    expect(mockRenderOnePageLeaseBuffer).toHaveBeenCalledTimes(1);
    expect(mockUploadFileBuffer).toHaveBeenCalledTimes(1);
    expect(leaseState.status).toBe('pending');
    expect(leaseState.documentGeneration.status).toBe('completed');
    expect(leaseState.documents).toHaveLength(1);
    expect(notifSpy).toHaveBeenCalledTimes(1);

    // 3. When startDate later arrives and LEASE_ACTIVATED fires: idempotent, zero duplicate PDF or notification
    leaseState.status = 'active';
    const activationPdf = await leaseLifecycleService.dispatch('LEASE_ACTIVATED', {
      leaseId,
    });

    expect(activationPdf).toEqual(
      expect.objectContaining({
        fileId: generatedFileId,
        isExisting: true,
      })
    );
    expect(mockRenderOnePageLeaseBuffer).toHaveBeenCalledTimes(1);
    expect(mockUploadFileBuffer).toHaveBeenCalledTimes(1);
    expect(FileMetadata.updateMany).toHaveBeenCalledTimes(1);
    expect(leaseState.documents).toHaveLength(1);
    expect(notifSpy).toHaveBeenCalledTimes(1);
  });

  it('getMyLease lazy activation avoids re-dispatching LEASE_ACTIVATED when PDF is already completed, and recovers if failed', async () => {
    const userId = new mongoose.Types.ObjectId();
    const tenantId = new mongoose.Types.ObjectId();
    const propertyId = new mongoose.Types.ObjectId();

    const makeLazyLease = (docGenStatus) => ({
      _id: new mongoose.Types.ObjectId(),
      leaseNumber: `LEASE-LAZY-${docGenStatus}`,
      property: { _id: propertyId, name: 'Horizon Heights', images: [] },
      tenant: { _id: tenantId, firstName: 'Aarav', lastName: 'Sharma', email: 'aarav@example.com' },
      status: 'pending',
      startDate: new Date(Date.now() - 3600000),
      endDate: new Date(Date.now() + 180 * 86400000),
      rentAmount: 20000,
      signature: 'data:image/png;base64,tenantSig',
      signedBy: 'Aarav Sharma',
      signedAt: new Date(Date.now() - 86400000),
      managerSignature: 'data:image/png;base64,mgrSig',
      managerSignedBy: 'Manager Priya',
      managerSignedAt: new Date(Date.now() - 43200000),
      documentGeneration: { status: docGenStatus },
      documents: [],
      save: jest.fn().mockResolvedValue(true),
    });

    jest.spyOn(User, 'findById').mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: userId, email: 'aarav@example.com', role: 'tenant' }),
    });
    jest.spyOn(Tenant, 'find').mockResolvedValue([{ _id: tenantId, email: 'aarav@example.com' }]);
    jest.spyOn(Payment, 'find').mockReturnValue({
      sort: jest.fn().mockResolvedValue([]),
    });
    jest.spyOn(DepositSettlement, 'find').mockReturnValue({
      sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });

    const dispatchSpy = jest.spyOn(leaseLifecycleService, 'dispatch').mockResolvedValue(null);

    // Case A: Already completed during future-dated signing -> no duplicate dispatch
    const completedLease = makeLazyLease('completed');
    const createLeaseFindChain = (docs) => ({
      sort: jest.fn().mockReturnValue({
        limit: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockReturnValue({
              populate: jest.fn().mockReturnValue({
                populate: jest.fn().mockResolvedValue(docs),
              }),
            }),
          }),
        }),
      }),
    });

    jest.spyOn(Lease, 'find').mockReturnValue(createLeaseFindChain([completedLease]));
    await getMyLease({ user: { userId: userId.toString(), role: 'tenant' }, headers: {} }, createMockRes());
    await new Promise((r) => setImmediate(r));
    expect(completedLease.status).toBe('active');
    expect(dispatchSpy).not.toHaveBeenCalled();

    // Case B: Previously failed PDF generation -> recovers by dispatching LEASE_ACTIVATED on activation
    const failedLease = makeLazyLease('failed');
    jest.spyOn(Lease, 'find').mockReturnValue(createLeaseFindChain([failedLease]));
    await getMyLease({ user: { userId: userId.toString(), role: 'tenant' }, headers: {} }, createMockRes());
    await new Promise((r) => setImmediate(r));
    expect(failedLease.status).toBe('active');
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(dispatchSpy).toHaveBeenCalledWith('LEASE_ACTIVATED', {
      leaseId: failedLease._id,
      user: expect.objectContaining({ _id: userId }),
    });
  });
});
