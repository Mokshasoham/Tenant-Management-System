import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import http from 'node:http';
import express from 'express';
import mongoose from 'mongoose';

// Mock PDF rendering and file storage side-effects so we test the real
// Express route middleware + leaseController + leaseLifecycleService + leaseDocumentService pipeline.
const mockRenderOnePageLeaseBuffer = jest.fn(async () =>
  Buffer.from('%PDF-1.4\n%Authorized Lease PDF\n')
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
const { default: FileMetadata } = await import('../../src/models/FileMetadata.js');
const { default: Notification } = await import('../../src/models/Notification.js');
const { default: leaseRoutes } = await import('../../src/routes/leaseRoutes.js');
const { generateLeasePDF } = await import('../../src/controllers/leaseController.js');
const { leaseLifecycleService, hasRequiredLeaseSignatures } = await import(
  '../../src/modules/lease-engine/leaseLifecycleService.js'
);
const { generateToken } = await import('../../src/utils/jwt.js');
const { errorHandler } = await import('../../src/utils/errorHandling.js');

const createMockRes = () => ({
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
});

const mockSelectableThenable = (value) => ({
  select: jest.fn().mockReturnValue({
    lean: jest.fn().mockResolvedValue(value),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  }),
  lean: jest.fn().mockResolvedValue(value),
  then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
});

const mockLeaseFindByIdQuery = (leaseDoc) => ({
  populate: jest.fn().mockReturnValue({
    populate: jest.fn().mockResolvedValue(leaseDoc),
  }),
  then: (resolve, reject) => Promise.resolve(leaseDoc).then(resolve, reject),
});

const requestEndpoint = (server, { method = 'POST', path, headers = {}, body }) =>
  new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null });
          } catch {
            resolve({ status: res.statusCode, body: raw });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

describe('POST /api/leases/:id/generate-pdf Authorization & Signature Enforcement', () => {
  const originalEnv = process.env;

  const tenantAUserId = new mongoose.Types.ObjectId();
  const tenantADocId = new mongoose.Types.ObjectId();
  const tenantBUserId = new mongoose.Types.ObjectId();
  const tenantBDocId = new mongoose.Types.ObjectId();
  const assignedManagerId = new mongoose.Types.ObjectId();
  const propertyOwnerId = new mongoose.Types.ObjectId();
  const rivalManagerId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const superAdminId = new mongoose.Types.ObjectId();
  const technicianId = new mongoose.Types.ObjectId();
  const propertyId = new mongoose.Types.ObjectId();
  const leaseId = new mongoose.Types.ObjectId();

  const buildSignedLease = (overrides = {}) => ({
    _id: leaseId,
    leaseNumber: 'LEASE-AUTH-PDF-1',
    property: {
      _id: propertyId,
      name: 'Skyline Residency',
      address: '42 Residency Road',
      city: 'Bengaluru',
      zipCode: '560001',
      manager: { _id: assignedManagerId, firstName: 'Priya', lastName: 'Nair', email: 'manager@example.com' },
      owner: propertyOwnerId,
      toString() {
        return propertyId.toString();
      },
    },
    tenant: {
      _id: tenantADocId,
      firstName: 'Aarav',
      lastName: 'Sharma',
      email: 'tenanta@example.com',
      phone: '9876543210',
      toString() {
        return tenantADocId.toString();
      },
    },
    createdBy: assignedManagerId,
    startDate: new Date(Date.now() + 7 * 86400000),
    endDate: new Date(Date.now() + 187 * 86400000),
    rentAmount: 28000,
    depositAmount: 56000,
    status: 'pending',
    signature: 'data:image/png;base64,validTenantSignature',
    signatureType: 'draw',
    signedBy: 'Aarav Sharma',
    signedAt: new Date(Date.now() - 3600000),
    managerSignature: 'data:image/png;base64,validManagerSignature',
    managerSignatureType: 'draw',
    managerSignedBy: 'Priya Nair',
    managerSignedAt: new Date(Date.now() - 1800000),
    documents: [],
    documentGeneration: { status: 'completed' },
    save: jest.fn().mockResolvedValue(true),
    ...overrides,
  });

  beforeEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('rejects unauthenticated controller invocations and Express HTTP requests without a token (401)', async () => {
    // 1. Direct controller call without req.user
    await expect(
      generateLeasePDF({ params: { id: leaseId.toString() }, body: {}, headers: {} }, createMockRes())
    ).rejects.toMatchObject({ statusCode: 401 });

    // 2. Real Express route pipeline without Authorization header
    const app = express();
    app.use(express.json());
    app.use('/api/leases', leaseRoutes);
    app.use(errorHandler);
    const server = app.listen(0);

    try {
      const response = await requestEndpoint(server, {
        path: `/api/leases/${leaseId.toString()}/generate-pdf`,
        body: {},
      });
      expect(response.status).toBe(401);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects missing tenant signature, placeholder mock signatures, and missing manager counter-signature with 400', async () => {
    const dispatchSpy = jest.spyOn(leaseLifecycleService, 'dispatch');
    const adminReq = (targetLease) => ({
      params: { id: targetLease._id.toString() },
      body: { forceRegenerate: true },
      user: { userId: adminId.toString(), role: 'admin', isSuperAdmin: false },
      headers: {},
    });

    // Missing tenant signature
    const missingTenantSigLease = buildSignedLease({
      signature: null,
      signedBy: null,
      signedAt: null,
    });
    jest.spyOn(Lease, 'findById').mockImplementation(() => mockLeaseFindByIdQuery(missingTenantSigLease));
    await expect(generateLeasePDF(adminReq(missingTenantSigLease), createMockRes())).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('Both tenant signature and manager counter-signature are required'),
    });

    // Reject placeholder mock signature strings if ever persisted
    expect(
      hasRequiredLeaseSignatures(
        buildSignedLease({ signature: 'data:image/png;base64,mock_signature' })
      )
    ).toBe(false);
    expect(
      hasRequiredLeaseSignatures(
        buildSignedLease({ signature: 'MOCK-SIGNATURE-BASE64' })
      )
    ).toBe(false);

    // Missing manager counter-signature (even if lease status was active)
    const missingManagerSigLease = buildSignedLease({
      status: 'active',
      managerSignature: null,
      managerSignedBy: null,
      managerSignedAt: null,
    });
    jest.spyOn(Lease, 'findById').mockImplementation(() => mockLeaseFindByIdQuery(missingManagerSigLease));
    await expect(generateLeasePDF(adminReq(missingManagerSigLease), createMockRes())).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('Both tenant signature and manager counter-signature are required'),
    });

    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it('rejects unrelated tenant, rival manager, and technician roles with 403 before PDF generation or signature leak', async () => {
    // Even if unsigned or signed, unauthorized callers MUST get 403 Forbidden (not 400/200)
    const signedLease = buildSignedLease({ managerSignature: null, managerSignedAt: null });
    jest.spyOn(Lease, 'findById').mockImplementation(() => mockLeaseFindByIdQuery(signedLease));
    const dispatchSpy = jest.spyOn(leaseLifecycleService, 'dispatch');

    // 1. Foreign Tenant B
    jest.spyOn(User, 'findById').mockReturnValue(
      mockSelectableThenable({ _id: tenantBUserId, email: 'tenantb@example.com' })
    );
    jest.spyOn(Tenant, 'find').mockResolvedValue([{ _id: tenantBDocId, email: 'tenantb@example.com' }]);
    await expect(
      generateLeasePDF(
        {
          params: { id: leaseId.toString() },
          body: {},
          user: { userId: tenantBUserId.toString(), role: 'tenant' },
          headers: {},
        },
        createMockRes()
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // 2. Unrelated / Rival Manager B (neither assigned manager nor property owner)
    jest.spyOn(Property, 'findById').mockResolvedValue({
      _id: propertyId,
      manager: assignedManagerId,
      owner: propertyOwnerId,
    });
    await expect(
      generateLeasePDF(
        {
          params: { id: leaseId.toString() },
          body: {},
          user: { userId: rivalManagerId.toString(), role: 'manager' },
          headers: {},
        },
        createMockRes()
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // 3. Technician role rejected cleanly with 403 both directly and through route middleware
    await expect(
      generateLeasePDF(
        {
          params: { id: leaseId.toString() },
          body: {},
          user: { userId: technicianId.toString(), role: 'technician' },
          headers: {},
        },
        createMockRes()
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    const app = express();
    app.use(express.json());
    app.use('/api/leases', leaseRoutes);
    app.use(errorHandler);
    const server = app.listen(0);
    try {
      jest.spyOn(User, 'findById').mockReturnValue(
        mockSelectableThenable({
          _id: technicianId,
          role: 'technician',
          isSuperAdmin: false,
          isActive: true,
          tokenVersion: 0,
          email: 'tech@example.com',
        })
      );
      const techToken = generateToken(technicianId.toString(), 'technician', 0);
      const techResp = await requestEndpoint(server, {
        path: `/api/leases/${leaseId.toString()}/generate-pdf`,
        headers: { Authorization: `Bearer ${techToken}` },
        body: {},
      });
      expect(techResp.status).toBe(403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it('permits owning tenant, assigned manager, property owner-manager, admin, and super_admin on fully signed leases and preserves PDF idempotency', async () => {
    const fileId1 = new mongoose.Types.ObjectId();
    const fileId2 = new mongoose.Types.ObjectId();
    const leaseDoc = buildSignedLease({
      property: {
        _id: propertyId,
        name: 'Skyline Residency',
        address: '42 Residency Road',
        city: 'Bengaluru',
        zipCode: '560001',
        manager: { _id: assignedManagerId, firstName: 'Priya', lastName: 'Nair', email: 'manager@example.com' },
        owner: propertyOwnerId,
        toString() {
          return propertyId.toString();
        },
      },
      tenant: {
        _id: tenantADocId,
        firstName: 'Aarav',
        lastName: 'Sharma',
        email: 'tenanta@example.com',
        phone: '9876543210',
        toString() {
          return tenantADocId.toString();
        },
      },
    });

    let activeFileRecord = null;
    let uploadCallSeq = 0;

    jest.spyOn(Lease, 'findById').mockImplementation(() => mockLeaseFindByIdQuery(leaseDoc));
    jest.spyOn(Property, 'findById').mockResolvedValue({
      _id: propertyId,
      manager: assignedManagerId,
      owner: propertyOwnerId,
    });
    jest.spyOn(Tenant, 'find').mockResolvedValue([{ _id: tenantADocId, email: 'tenanta@example.com' }]);
    jest.spyOn(Tenant, 'findById').mockResolvedValue(leaseDoc.tenant);
    jest.spyOn(FileMetadata, 'findOne').mockImplementation(async () => activeFileRecord);
    jest.spyOn(FileMetadata, 'countDocuments').mockImplementation(async () => uploadCallSeq);
    jest.spyOn(FileMetadata, 'updateMany').mockResolvedValue({ modifiedCount: 1 });
    jest.spyOn(Notification, 'create').mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    jest.spyOn(User, 'findOne').mockResolvedValue({ _id: tenantAUserId, email: 'tenanta@example.com' });

    mockUploadFileBuffer.mockImplementation(async ({ filename }) => {
      uploadCallSeq += 1;
      const newFileId = uploadCallSeq === 1 ? fileId1 : fileId2;
      const record = {
        _id: newFileId,
        url: `/api/files/download/${newFileId}`,
        filename,
        documentVersion: `v${uploadCallSeq}.0`,
        templateVersion: 'EnterpriseLease_v1.0',
        sha256: `sha_${uploadCallSeq}`,
        status: 'active',
        save: jest.fn().mockImplementation(async () => {
          activeFileRecord = record;
          return record;
        }),
      };
      return record;
    });

    // 1. Owning Tenant generates initial PDF via full real Express + controller + lifecycle pipeline
    jest.spyOn(User, 'findById').mockImplementation(() =>
      mockSelectableThenable({
        _id: tenantAUserId,
        email: 'tenanta@example.com',
        role: 'tenant',
        isSuperAdmin: false,
        isActive: true,
        tokenVersion: 0,
        firstName: 'Aarav',
        lastName: 'Sharma',
      })
    );
    const app = express();
    app.use(express.json());
    app.use('/api/leases', leaseRoutes);
    app.use(errorHandler);
    const server = app.listen(0);

    try {
      const tenantToken = generateToken(tenantAUserId.toString(), 'tenant', 0);
      const tenantHttpRes = await requestEndpoint(server, {
        path: `/api/leases/${leaseId.toString()}/generate-pdf`,
        headers: { Authorization: `Bearer ${tenantToken}` },
        body: { forceRegenerate: false },
      });

      expect(tenantHttpRes.status).toBe(200);
      expect(tenantHttpRes.body.success).toBe(true);
      expect(tenantHttpRes.body.data.pdf.fileId).toBe(fileId1.toString());
      expect(tenantHttpRes.body.data.pdf.isExisting).toBe(false);
      expect(mockRenderOnePageLeaseBuffer).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // 2. Assigned Manager calls with forceRegenerate: false -> idempotent, reuses existing PDF without regenerating
    const mgrIdempRes = createMockRes();
    await generateLeasePDF(
      {
        params: { id: leaseId.toString() },
        body: { forceRegenerate: false },
        user: { userId: assignedManagerId.toString(), role: 'manager', firstName: 'Priya', lastName: 'Nair' },
        headers: {},
      },
      mgrIdempRes
    );
    expect(mgrIdempRes.statusCode).toBe(200);
    expect(mgrIdempRes.body.data.pdf.fileId).toEqual(fileId1);
    expect(mgrIdempRes.body.data.pdf.isExisting).toBe(true);
    expect(mockRenderOnePageLeaseBuffer).toHaveBeenCalledTimes(1);

    // 3. Property owner with manager role succeeds and regenerates (forceRegenerate defaults to true)
    const ownerRes = createMockRes();
    await generateLeasePDF(
      {
        params: { id: leaseId.toString() },
        body: {},
        user: { userId: propertyOwnerId.toString(), role: 'manager', firstName: 'Owner', lastName: 'User' },
        headers: {},
      },
      ownerRes
    );
    expect(ownerRes.statusCode).toBe(200);
    expect(ownerRes.body.data.pdf.fileId).toEqual(fileId2);
    expect(ownerRes.body.data.pdf.isExisting).toBe(false);
    expect(mockRenderOnePageLeaseBuffer).toHaveBeenCalledTimes(2);

    // 4. Admin and Super-Admin succeed per existing admin policy (testing idempotent reuse)
    const adminRes = createMockRes();
    await generateLeasePDF(
      {
        params: { id: leaseId.toString() },
        body: { forceRegenerate: false },
        user: { userId: adminId.toString(), role: 'admin', isSuperAdmin: false },
        headers: {},
      },
      adminRes
    );
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.body.data.pdf.isExisting).toBe(true);

    const superAdminRes = createMockRes();
    await generateLeasePDF(
      {
        params: { id: leaseId.toString() },
        body: { forceRegenerate: false },
        user: { userId: superAdminId.toString(), role: 'super_admin', isSuperAdmin: true },
        headers: {},
      },
      superAdminRes
    );
    expect(superAdminRes.statusCode).toBe(200);
    expect(superAdminRes.body.data.pdf.isExisting).toBe(true);
    expect(mockRenderOnePageLeaseBuffer).toHaveBeenCalledTimes(2);
  });
});
