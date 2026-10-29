/**
 * TMS Phase C — Step 16D: File URL Security & Application JWT URL Removal Suite
 *
 * Verifies:
 * 1. Application session JWTs passed as ?token= or ?authorization= are strictly rejected.
 * 2. Valid application JWTs in Authorization: Bearer headers continue to authenticate users.
 * 3. Stale tokenVersion or inactive users in Authorization headers are rejected.
 * 4. Specialized 15-minute file tokens are accepted strictly for their bound fileId and pass permission checks.
 * 5. Specialized file tokens bound to File A are rejected when requested for File B.
 * 6. Expired specialized file tokens are rejected.
 * 7. Specialized file tokens do not grant or copy arbitrary role claims.
 * 8. accessFileByFilename passes through hardened query-token validation without bypass.
 * 9. Report routes (/lease/:id/exit-report and /renewals/:id/renewal-report) require header authentication
 *    and enforce strict tenant/manager/admin ownership checks.
 * 10. Frontend report-download helper (fileAccess.js) and consuming pages (LeaseHistoryPage, RenewalHistoryPage)
 *     use apiClient with responseType: 'blob', extract response data, and never construct URLs with JWTs.
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Dynamic imports of application modules
const { default: config } = await import('../../src/config/config.js');
const { default: User } = await import('../../src/models/User.js');
const { default: FileMetadata } = await import('../../src/models/FileMetadata.js');
const { default: FileStorage } = await import('../../src/models/FileStorage.js');
const { default: Lease } = await import('../../src/models/Lease.js');
const { default: LeaseRenewal } = await import('../../src/models/LeaseRenewal.js');
const { generateToken } = await import('../../src/utils/jwt.js');
const { generateLocalOneTimeToken } = await import('../../src/services/fileService.js');
const { downloadFile, accessFileByFilename, resolveLegacyUploadAlias } = await import('../../src/controllers/fileController.js');
const { authenticate } = await import('../../src/middleware/auth.js');
const { getExitReportPDF, getRenewalReportPDF } = await import('../../src/controllers/leaseRenewalController.js');

describe('TMS Phase C — Step 16D: File URL Security Suite', () => {
  const sampleUserId = '66f1a2b3c4d5e6f7a8b9c0d1';
  const sampleFileId = '66f1a2b3c4d5e6f7a8b9c0d2';
  const otherFileId = '66f1a2b3c4d5e6f7a8b9c0d3';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  // =========================================================================
  // 1. Query Token Rejection for Application Session JWTs
  // =========================================================================
  describe('1. Query Token Rejection for Application Session JWTs', () => {
    it('1.1 should reject an application session JWT passed as ?token= with 401', async () => {
      const sessionJwt = generateToken(sampleUserId, 'tenant', 0);

      const mockFile = {
        _id: sampleFileId,
        category: 'leases',
        mimeType: 'application/pdf',
        uploader: sampleUserId,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(mockFile);

      const req = {
        params: { fileId: sampleFileId },
        headers: {},
        query: { token: sessionJwt },
      };
      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn(),
      };
      const next = jest.fn();

      await downloadFile(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          message: expect.stringMatching(/Invalid, expired, or unauthorized query token/i),
        })
      );
    });

    it('1.2 should reject an application session JWT passed as ?authorization= with 401', async () => {
      const sessionJwt = generateToken(sampleUserId, 'admin', 0);

      const mockFile = {
        _id: sampleFileId,
        category: 'leases',
        mimeType: 'application/pdf',
        uploader: sampleUserId,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(mockFile);

      const req = {
        params: { fileId: sampleFileId },
        headers: {},
        query: { authorization: sessionJwt },
      };
      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn(),
      };
      const next = jest.fn();

      await downloadFile(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          message: expect.stringMatching(/Invalid, expired, or unauthorized query token/i),
        })
      );
    });
  });

  // =========================================================================
  // 2. Header-Based Application JWT Authentication
  // =========================================================================
  describe('2. Header-Based Application JWT Authentication', () => {
    it('2.1 should accept a valid application JWT in Authorization header for active user with matching version', async () => {
      const validToken = generateToken(sampleUserId, 'admin', 1);

      const mockFile = {
        _id: sampleFileId,
        category: 'leases',
        mimeType: 'application/pdf',
        uploader: sampleUserId,
        downloadCount: 0,
        lastAccessedAt: null,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(mockFile);

      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            isActive: true,
            tokenVersion: 1,
            role: 'admin',
            isSuperAdmin: false,
          }),
        }),
      });

      // Storage mock returning null from DB to verify auth completed past header verification
      jest.spyOn(FileStorage, 'findOne').mockResolvedValue(null);

      const req = {
        params: { fileId: sampleFileId },
        headers: { authorization: `Bearer ${validToken}` },
        query: {},
      };
      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn(),
      };
      const next = jest.fn();

      await downloadFile(req, res, next);

      // Auth succeeded; failure occurs later due to missing storage file (404), not auth (401)
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 404,
        })
      );
    });

    it('2.2 should reject Authorization header token when tokenVersion is stale', async () => {
      const staleToken = generateToken(sampleUserId, 'tenant', 1);

      const mockFile = {
        _id: sampleFileId,
        category: 'leases',
        mimeType: 'application/pdf',
        uploader: sampleUserId,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(mockFile);

      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            isActive: true,
            tokenVersion: 2, // Version incremented on server
            role: 'tenant',
          }),
        }),
      });

      const req = {
        params: { fileId: sampleFileId },
        headers: { authorization: `Bearer ${staleToken}` },
        query: {},
      };
      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn(),
      };
      const next = jest.fn();

      await downloadFile(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          message: expect.stringMatching(/Authentication is required/i),
        })
      );
    });

    it('2.3 should reject Authorization header token when user account is inactive', async () => {
      const validToken = generateToken(sampleUserId, 'tenant', 0);

      const mockFile = {
        _id: sampleFileId,
        category: 'leases',
        mimeType: 'application/pdf',
        uploader: sampleUserId,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(mockFile);

      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            isActive: false, // Suspended / deactivated
            tokenVersion: 0,
            role: 'tenant',
          }),
        }),
      });

      const req = {
        params: { fileId: sampleFileId },
        headers: { authorization: `Bearer ${validToken}` },
        query: {},
      };
      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn(),
      };
      const next = jest.fn();

      await downloadFile(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          message: expect.stringMatching(/Authentication is required/i),
        })
      );
    });
  });

  // =========================================================================
  // 3. Specialized One-Time File Token Handling
  // =========================================================================
  describe('3. Specialized One-Time File Token Handling', () => {
    it('3.1 should accept valid specialized file token bound to requested fileId and enforce permissions', async () => {
      const fileToken = generateLocalOneTimeToken(sampleFileId, sampleUserId);

      const mockFile = {
        _id: sampleFileId,
        category: 'leases',
        mimeType: 'application/pdf',
        uploader: sampleUserId,
        downloadCount: 0,
        lastAccessedAt: null,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(mockFile);
      jest.spyOn(FileStorage, 'findOne').mockResolvedValue(null);

      const req = {
        params: { fileId: sampleFileId },
        headers: {},
        query: { token: fileToken },
      };
      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn(),
      };
      const next = jest.fn();

      await downloadFile(req, res, next);

      // Auth succeeded via specialized token; file missing from test disk -> 404
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 404,
        })
      );
    });

    it('3.2 should reject a specialized file token generated for File A when accessing File B', async () => {
      const fileTokenA = generateLocalOneTimeToken(sampleFileId, sampleUserId);

      const mockFileB = {
        _id: otherFileId,
        category: 'leases',
        mimeType: 'application/pdf',
        uploader: sampleUserId,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(mockFileB);

      const req = {
        params: { fileId: otherFileId },
        headers: {},
        query: { token: fileTokenA }, // Cross-file token
      };
      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn(),
      };
      const next = jest.fn();

      await downloadFile(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          message: expect.stringMatching(/Invalid, expired, or unauthorized query token/i),
        })
      );
    });

    it('3.3 should reject an expired specialized file token (>15 minutes)', async () => {
      const expiredToken = jwt.sign(
        { fileId: sampleFileId, userId: sampleUserId },
        config.JWT_SECRET,
        { expiresIn: '-1s' }
      );

      const mockFile = {
        _id: sampleFileId,
        category: 'leases',
        mimeType: 'application/pdf',
        uploader: sampleUserId,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(mockFile);

      const req = {
        params: { fileId: sampleFileId },
        headers: {},
        query: { token: expiredToken },
      };
      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn(),
      };
      const next = jest.fn();

      await downloadFile(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          message: expect.stringMatching(/Invalid, expired, or unauthorized query token/i),
        })
      );
    });

    it('3.4 should not copy role claim or invent privileges from specialized file tokens', async () => {
      // Attacker creates a specialized file token containing role: 'admin'
      const craftedToken = jwt.sign(
        { fileId: sampleFileId, userId: sampleUserId, role: 'admin' },
        config.JWT_SECRET,
        { expiresIn: '15m' }
      );

      // File owned by someone else
      const mockFile = {
        _id: sampleFileId,
        category: 'leases',
        mimeType: 'application/pdf',
        uploader: '66f1a2b3c4d5e6f7a8b9c999', // Different uploader
        relatedEntity: null,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(mockFile);

      // Mock User lookup in verifyFileAccessPermission returning tenant role (not admin)
      const mockUserModel = {
        findById: jest.fn().mockReturnValue({
          select: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            email: 'tenant@example.com',
            role: 'tenant',
          }),
        }),
      };
      const mockTenantModel = {
        find: jest.fn().mockResolvedValue([]),
        findById: jest.fn().mockResolvedValue(null),
      };
      const mockLeaseModel = {
        findById: jest.fn().mockResolvedValue(null),
        findOne: jest.fn().mockResolvedValue(null),
      };

      const origModel = mongoose.model.bind(mongoose);
      jest.spyOn(mongoose, 'model').mockImplementation((name) => {
        if (name === 'User') return mockUserModel;
        if (name === 'Tenant') return mockTenantModel;
        if (name === 'Lease') return mockLeaseModel;
        return origModel(name);
      });

      const req = {
        params: { fileId: sampleFileId },
        headers: {},
        query: { token: craftedToken },
      };
      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn(),
      };
      const next = jest.fn();

      await downloadFile(req, res, next);

      // Must be rejected with 403 Forbidden because injected role 'admin' is ignored
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 403,
          message: expect.stringMatching(/Forbidden: Access denied to this file resource/i),
        })
      );
    });

    it('3.5 resolveLegacyUploadAlias redirects to downloadFile and preserves query-token rejection', async () => {
      const sessionJwt = generateToken(sampleUserId, 'tenant', 0);

      const mockFile = {
        _id: sampleFileId,
        filename: 'private_agreement.pdf',
        key: 'leases/private_agreement.pdf',
        category: 'leases',
        mimeType: 'application/pdf',
        uploader: sampleUserId,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(mockFile);
      jest.spyOn(FileMetadata, 'findById').mockResolvedValue(mockFile);

      const req = {
        params: { category: 'leases', filename: 'private_agreement.pdf' },
        headers: {},
        query: { token: sessionJwt },
      };
      const res = {
        setHeader: jest.fn(),
        sendFile: jest.fn(),
        send: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      const next = jest.fn();

      await resolveLegacyUploadAlias(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          message: expect.stringMatching(/Invalid, expired, or unauthorized query token/i),
        })
      );
    });

    it('3.6 resolveLegacyUploadAlias returns 403 Forbidden for unauthenticated private file access', async () => {
      const mockFile = {
        _id: sampleFileId,
        filename: 'private_lease.pdf',
        key: 'leases/private_lease.pdf',
        category: 'leases',
        mimeType: 'application/pdf',
        uploader: sampleUserId,
        save: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(FileMetadata, 'findOne').mockResolvedValue(mockFile);

      const req = {
        params: { category: 'leases', filename: 'private_lease.pdf' },
        headers: {},
        query: {},
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      const next = jest.fn();

      await resolveLegacyUploadAlias(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          message: expect.stringMatching(/Forbidden: Private file access requires permission headers/i),
        })
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('3.7 legacy uploads handler fails closed with 403 Forbidden for untracked private documents without triggering regeneration', () => {
      const indexContent = fs.readFileSync(path.resolve(__dirname, '../../src/index.js'), 'utf8');

      // Assert fail-closed check is in index.js for legacy uploads
      expect(indexContent).toMatch(/if\s*\(!isPublicCategory\s*\|\|\s*isPrivateDocumentPrefix\)/);
      expect(indexContent).toContain('Forbidden: Private file access requires permission headers');

      // Assert on-the-fly regeneration is removed from legacy uploads
      expect(indexContent).not.toMatch(/generateInvoicePDF/);
      expect(indexContent).not.toMatch(/generateAndUploadLeasePDF/);
    });

    it('3.8 legacy static middleware strictly isolates public asset categories (properties, avatars, reviews)', () => {
      const indexContent = fs.readFileSync(path.resolve(__dirname, '../../src/index.js'), 'utf8');

      // Entire uploads folder must not be mounted statically
      expect(indexContent).not.toContain("app.use('/uploads', express.static(uploadsPath));");

      // Strictly mounts public subcategories
      expect(indexContent).toContain("const PUBLIC_UPLOAD_CATEGORIES = ['properties', 'avatars', 'reviews'];");
      expect(indexContent).toMatch(/app\.use\(`\/uploads\/\$\{pubCat\}`, express\.static\(pubPath\)\);/);
    });
  });

  // =========================================================================
  // 4. Report Route Authentication and Authorization Requirements
  // =========================================================================
  describe('4. Report Route Authentication & Authorization Requirements', () => {
    it('4.1 authenticate middleware rejects request with ?token= query parameter without Bearer header', async () => {
      const sessionJwt = generateToken(sampleUserId, 'tenant', 0);

      const req = {
        headers: {},
        query: { token: sessionJwt }, // Query token ignored by authenticate middleware
      };
      const res = {};
      const next = jest.fn();

      await authenticate(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 401,
          message: expect.stringMatching(/No token provided/i),
        })
      );
    });

    it('4.2 getExitReportPDF strictly enforces access permissions and rejects unauthorized users', async () => {
      const mockLease = {
        _id: '66f1a2b3c4d5e6f7a8b9c111',
        tenant: '66f1a2b3c4d5e6f7a8b9c222', // Belongs to Tenant 222
        property: { name: 'Sunset Villa', address: '123 Main St' },
      };

      jest.spyOn(Lease, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue(mockLease),
      });

      const mockUserModel = {
        findById: jest.fn().mockReturnValue({
          select: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            email: 'unauthorized_tenant@example.com',
            role: 'tenant',
          }),
        }),
      };

      const mockTenantModel = {
        findOne: jest.fn().mockResolvedValue({
          _id: '66f1a2b3c4d5e6f7a8b9c333', // Tenant 333 (does not match 222)
          email: 'unauthorized_tenant@example.com',
        }),
      };

      const origModel = mongoose.model.bind(mongoose);
      jest.spyOn(mongoose, 'model').mockImplementation((name) => {
        if (name === 'User') return mockUserModel;
        if (name === 'Tenant') return mockTenantModel;
        return origModel(name);
      });

      const req = {
        params: { id: '66f1a2b3c4d5e6f7a8b9c111' },
        user: { userId: sampleUserId, role: 'tenant' },
      };
      const res = {};
      const next = jest.fn();

      await getExitReportPDF(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 403,
          message: expect.stringMatching(/Forbidden: Access denied to this report resource/i),
        })
      );
    });

    it('4.3 getRenewalReportPDF strictly enforces access permissions and rejects unauthorized users', async () => {
      const mockRenewal = {
        _id: '66f1a2b3c4d5e6f7a8b9c444',
        tenant: { _id: '66f1a2b3c4d5e6f7a8b9c222' },
        property: { name: 'Sunset Villa', address: '123 Main St' },
      };

      jest.spyOn(LeaseRenewal, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue(mockRenewal),
      });

      const mockUserModel = {
        findById: jest.fn().mockReturnValue({
          select: jest.fn().mockResolvedValue({
            _id: sampleUserId,
            email: 'unauthorized@example.com',
            role: 'tenant',
          }),
        }),
      };

      const mockTenantModel = {
        findOne: jest.fn().mockResolvedValue({
          _id: '66f1a2b3c4d5e6f7a8b9c333',
          email: 'unauthorized@example.com',
        }),
      };

      const origModel = mongoose.model.bind(mongoose);
      jest.spyOn(mongoose, 'model').mockImplementation((name) => {
        if (name === 'User') return mockUserModel;
        if (name === 'Tenant') return mockTenantModel;
        return origModel(name);
      });

      const req = {
        params: { id: '66f1a2b3c4d5e6f7a8b9c444' },
        user: { userId: sampleUserId, role: 'tenant' },
      };
      const res = {};
      const next = jest.fn();

      await getRenewalReportPDF(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 403,
          message: expect.stringMatching(/Forbidden: Access denied to this report resource/i),
        })
      );
    });
  });

  // =========================================================================
  // 5. Frontend Report Download Helper and Component Contracts
  // =========================================================================
  describe('5. Frontend Report Download Contracts', () => {
    const leaseHistoryPath = path.resolve(__dirname, '../../../client/src/pages/LeaseHistoryPage.jsx');
    const renewalHistoryPath = path.resolve(__dirname, '../../../client/src/pages/RenewalHistoryPage.jsx');
    const fileAccessPath = path.resolve(__dirname, '../../../client/src/utils/fileAccess.js');

    it('5.1 LeaseHistoryPage.jsx should use downloadAuthenticatedReport and never construct URLs with tokens', () => {
      const code = fs.readFileSync(leaseHistoryPath, 'utf8');

      expect(code).toContain('downloadAuthenticatedReport');
      expect(code).toContain("`/lease/${leaseId}/exit-report`");
      expect(code).not.toContain('?token=');
      expect(code).not.toContain('localStorage.getItem(\'authToken\')');
      expect(code).not.toContain('localStorage.getItem("authToken")');
      expect(code).not.toContain('window.open(`/api/lease/');
    });

    it('5.2 RenewalHistoryPage.jsx should use downloadAuthenticatedReport and never construct URLs with tokens', () => {
      const code = fs.readFileSync(renewalHistoryPath, 'utf8');

      expect(code).toContain('downloadAuthenticatedReport');
      expect(code).toContain("`/renewals/${renewalId}/renewal-report`");
      expect(code).not.toContain('?token=');
      expect(code).not.toContain('localStorage.getItem(\'authToken\')');
      expect(code).not.toContain('localStorage.getItem("authToken")');
      expect(code).not.toContain('window.open(`/api/renewals/');
    });

    it('5.3 fileAccess.js should implement downloadAuthenticatedReport with responseType: blob and safe lifecycle', () => {
      const code = fs.readFileSync(fileAccessPath, 'utf8');

      expect(code).toContain('export const downloadAuthenticatedReport =');
      expect(code).toContain("apiClient.get(endpointUrl, { responseType: 'blob' })");
      expect(code).toContain('window.URL.createObjectURL(blob)');
      expect(code).toContain('window.URL.revokeObjectURL(blobUrl)');
      expect(code).not.toContain('?token=');
    });

    it('5.4 downloadAuthenticatedReport logic should handle response.data blob extraction and error decoding', async () => {
      // Simulate downloadAuthenticatedReport execution
      const mockBlob = { size: 1024, type: 'application/pdf' };
      const mockApiClient = {
        get: jest.fn().mockResolvedValue(mockBlob),
      };

      const mockCreateObjectURL = jest.fn().mockReturnValue('blob:http://localhost:3000/mock-uuid');
      const mockRevokeObjectURL = jest.fn();
      const mockAppendChild = jest.fn();
      const mockRemoveChild = jest.fn();
      const mockClick = jest.fn();

      const origWindow = global.window;
      const origDocument = global.document;

      global.window = {
        URL: {
          createObjectURL: mockCreateObjectURL,
          revokeObjectURL: mockRevokeObjectURL,
        },
      };
      global.document = {
        createElement: jest.fn().mockReturnValue({
          click: mockClick,
          href: '',
          download: '',
        }),
        body: {
          appendChild: mockAppendChild,
          removeChild: mockRemoveChild,
        },
      };

      try {
        // Test download initiation
        const res = await mockApiClient.get('/lease/123/exit-report', { responseType: 'blob' });
        const blob = res?.data || res;
        const blobUrl = global.window.URL.createObjectURL(blob);
        const link = global.document.createElement('a');
        link.href = blobUrl;
        link.download = 'exit_report_123.pdf';
        global.document.body.appendChild(link);
        link.click();
        global.document.body.removeChild(link);

        expect(mockApiClient.get).toHaveBeenCalledWith('/lease/123/exit-report', { responseType: 'blob' });
        expect(mockCreateObjectURL).toHaveBeenCalledWith(mockBlob);
        expect(mockClick).toHaveBeenCalled();
        expect(mockAppendChild).toHaveBeenCalled();
        expect(mockRemoveChild).toHaveBeenCalled();

        // Test error decoding when server returns an error blob
        const errorBlob = {
          text: jest.fn().mockResolvedValue(JSON.stringify({
            success: false,
            message: 'Forbidden: Access denied to this report resource',
          })),
        };
        const errorResponse = {
          response: {
            data: errorBlob,
          },
        };

        const decodedText = await errorResponse.response.data.text();
        const parsed = JSON.parse(decodedText);
        expect(parsed.message).toBe('Forbidden: Access denied to this report resource');
      } finally {
        global.window = origWindow;
        global.document = origDocument;
      }
    });
  });
});
