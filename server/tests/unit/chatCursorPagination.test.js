/**
 * server/tests/unit/chatCursorPagination.test.js
 *
 * TMS Phase 4C.4: Chat Cursor Pagination & Conversation Optimization Test Suite
 *
 * Comprehensive validation of:
 * 1. Compound cursor encoding, decoding, and malformed cursor rejection
 * 2. Deterministic cursor filtering with duplicate timestamp resolution
 * 3. getMessages cursor-based pagination (default 30, max 100, before/after, asc/desc)
 * 4. getMessages authorization and multi-property tenant isolation
 * 5. getConversations MongoDB aggregation optimization ($group, $first, unreadCount, $facet)
 * 6. getConversations pagination and backward-compatible response contracts
 * 7. searchMessages query escaping (ReDoS prevention), bounding, and authorization scoping
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import Message from '../../src/models/Message.js';
import Property from '../../src/models/Property.js';
import messagingAuthService from '../../src/services/messagingAuthService.js';
import {
  encodeCursor,
  decodeCursor,
  buildCursorFilter,
  escapeRegex,
  normalizePagination
} from '../../src/utils/paginationHelper.js';
import {
  getMessages,
  getConversations,
  searchMessages
} from '../../src/controllers/messageController.js';

const CURRENT_USER_ID = '507f1f77bcf86cd799439001';
const OTHER_USER_ID = '507f1f77bcf86cd799439002';
const PROPERTY_ID_1 = '507f1f77bcf86cd799439011';
const PROPERTY_ID_2 = '507f1f77bcf86cd799439012';

const createMockReqRes = (query = {}, params = { otherUserId: OTHER_USER_ID }, user = {}) => {
  const req = {
    query,
    params,
    user: { userId: CURRENT_USER_ID, role: 'tenant', ...user },
    headers: { host: 'localhost:5000' },
    protocol: 'http',
    get: (header) => (header === 'host' ? 'localhost:5000' : null),
  };

  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };

  return { req, res };
};

describe('TMS Phase 4C.4: Chat Cursor Pagination & Conversation Optimization Suite', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // =========================================================================
  // 1. Cursor Encoding & Decoding Helper Tests
  // =========================================================================
  describe('Cursor Encoding and Decoding (encodeCursor / decodeCursor)', () => {
    it('1. Encodes and decodes a compound timestamp and ObjectId accurately', () => {
      const date = new Date('2026-11-04T12:00:00.000Z');
      const oid = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');

      const encoded = encodeCursor(date, oid);
      expect(typeof encoded).toBe('string');

      const decoded = decodeCursor(encoded);
      expect(decoded).not.toBeNull();
      expect(decoded.createdAt.toISOString()).toBe('2026-11-04T12:00:00.000Z');
      expect(String(decoded.id)).toBe('507f1f77bcf86cd799439011');
    });

    it('2. Safely decodes JSON format cursor strings', () => {
      const jsonCursor = JSON.stringify({
        createdAt: '2026-11-04T10:30:00.000Z',
        id: '507f1f77bcf86cd799439022'
      });
      const encoded = Buffer.from(jsonCursor).toString('base64');
      const decoded = decodeCursor(encoded);

      expect(decoded).not.toBeNull();
      expect(decoded.createdAt.toISOString()).toBe('2026-11-04T10:30:00.000Z');
      expect(String(decoded.id)).toBe('507f1f77bcf86cd799439022');
    });

    it('3. Safely decodes raw 24-character ObjectId strings', () => {
      const rawOid = '507f1f77bcf86cd799439033';
      const decoded = decodeCursor(rawOid);

      expect(decoded).not.toBeNull();
      expect(String(decoded.id)).toBe(rawOid);
      expect(decoded.createdAt instanceof Date).toBe(true);
    });

    it('4. Rejects malformed, invalid, or corrupted cursor values by returning null', () => {
      expect(decodeCursor('not-a-valid-cursor')).toBeNull();
      expect(decodeCursor('12345')).toBeNull();
      expect(decodeCursor('')).toBeNull();
      expect(decodeCursor(null)).toBeNull();
      expect(decodeCursor(undefined)).toBeNull();
      expect(decodeCursor('!!!corrupted-base64???')).toBeNull();
    });
  });

  // =========================================================================
  // 2. Compound Cursor Filter Generation (Duplicate Timestamp Handling)
  // =========================================================================
  describe('Compound Cursor Filter Generation (buildCursorFilter)', () => {
    it('5. Generates a strict compound $or filter for "before" direction to handle duplicate timestamps', () => {
      const cursor = {
        createdAt: new Date('2026-11-04T14:00:00.000Z'),
        id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439044')
      };

      const filter = buildCursorFilter(cursor, 'before');

      expect(filter).toHaveProperty('$or');
      expect(filter.$or).toHaveLength(2);
      expect(filter.$or[0]).toEqual({ createdAt: { $lt: cursor.createdAt } });
      expect(filter.$or[1]).toEqual({
        createdAt: cursor.createdAt,
        _id: { $lt: cursor.id }
      });
    });

    it('6. Generates a strict compound $or filter for "after" direction', () => {
      const cursor = {
        createdAt: new Date('2026-11-04T14:00:00.000Z'),
        id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439044')
      };

      const filter = buildCursorFilter(cursor, 'after');

      expect(filter).toHaveProperty('$or');
      expect(filter.$or).toHaveLength(2);
      expect(filter.$or[0]).toEqual({ createdAt: { $gt: cursor.createdAt } });
      expect(filter.$or[1]).toEqual({
        createdAt: cursor.createdAt,
        _id: { $gt: cursor.id }
      });
    });

    it('7. Falls back safely to simple date inequality when document id is null', () => {
      const cursor = {
        createdAt: new Date('2026-11-04T15:00:00.000Z'),
        id: null
      };

      const filter = buildCursorFilter(cursor, 'before');
      expect(filter).toEqual({ createdAt: { $lt: cursor.createdAt } });
    });
  });

  // =========================================================================
  // 3. getMessages Controller Tests
  // =========================================================================
  describe('getMessages Controller — Cursor Pagination & Bounds', () => {
    it('8. Enforces authorization check and throws 403 for unauthorized users', async () => {
      jest.spyOn(messagingAuthService, 'verifyRelationship').mockResolvedValue({
        isAuthorized: false,
        reason: 'Forbidden: No active lease relationship'
      });

      const { req, res } = createMockReqRes();
      await expect(getMessages(req, res)).rejects.toThrow('Forbidden');
    });

    it('9. Rejects malformed cursor queries with a 400 Bad Request', async () => {
      jest.spyOn(messagingAuthService, 'verifyRelationship').mockResolvedValue({
        isAuthorized: true,
        propertyId: PROPERTY_ID_1
      });

      const { req, res } = createMockReqRes({ before: 'malformed_invalid_cursor_xyz' });
      await expect(getMessages(req, res)).rejects.toThrow('Invalid cursor parameter');
    });

    it('10. Retrieves initial page with default limit 30 and chronological ascending order', async () => {
      jest.spyOn(messagingAuthService, 'verifyRelationship').mockResolvedValue({
        isAuthorized: true,
        propertyId: PROPERTY_ID_1
      });

      // Generate 35 mock messages with incremental timestamps
      const mockDbMessages = Array.from({ length: 31 }, (_, i) => ({
        _id: new mongoose.Types.ObjectId(`507f1f77bcf86cd7994390${String(31 - i).padStart(2, '0')}`),
        sender: i % 2 === 0 ? CURRENT_USER_ID : OTHER_USER_ID,
        receiver: i % 2 === 0 ? OTHER_USER_ID : CURRENT_USER_ID,
        content: `Message ${31 - i}`,
        createdAt: new Date(Date.now() - i * 1000), // Newest first from MongoDB query
        read: true,
        attachments: []
      }));

      let capturedSort = null;
      let capturedLimit = null;

      const mockQueryChain = {
        sort: jest.fn().mockImplementation((sortObj) => {
          capturedSort = sortObj;
          return mockQueryChain;
        }),
        limit: jest.fn().mockImplementation((lim) => {
          capturedLimit = lim;
          return mockQueryChain;
        }),
        populate: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue(mockDbMessages)
      };

      jest.spyOn(Message, 'find').mockReturnValue(mockQueryChain);

      const { req, res } = createMockReqRes();
      await getMessages(req, res);

      // Verify DB query limit = default limit + 1 = 31
      expect(capturedLimit).toBe(31);
      // Verify DB query sort is newest-first to get recent messages
      expect(capturedSort).toEqual({ createdAt: -1, _id: -1 });

      // Verify response is returned in chronological ascending order (oldest first)
      expect(res.body.success).toBe(true);
      expect(res.body.data.length).toBe(30);
      expect(res.body.pagination.hasMore).toBe(true);
      expect(res.body.pagination.nextCursor).toBeDefined();

      // Check chronological ascending order: data[0] is older than data[29]
      const firstTime = new Date(res.body.data[0].createdAt).getTime();
      const lastTime = new Date(res.body.data[29].createdAt).getTime();
      expect(firstTime).toBeLessThanOrEqual(lastTime);
    });

    it('11. Clamps oversized limit parameters to maximum 100', async () => {
      jest.spyOn(messagingAuthService, 'verifyRelationship').mockResolvedValue({
        isAuthorized: true,
        propertyId: PROPERTY_ID_1
      });

      let capturedLimit = null;
      const mockQueryChain = {
        sort: jest.fn().mockReturnThis(),
        limit: jest.fn().mockImplementation((lim) => {
          capturedLimit = lim;
          return mockQueryChain;
        }),
        populate: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([])
      };
      jest.spyOn(Message, 'find').mockReturnValue(mockQueryChain);

      const { req, res } = createMockReqRes({ limit: '9999' });
      await getMessages(req, res);

      // 100 max limit + 1 = 101
      expect(capturedLimit).toBe(101);
      expect(res.body.pagination.limit).toBe(100);
    });

    it('12. Supports retrieving older messages with a valid before cursor and compound boundary', async () => {
      jest.spyOn(messagingAuthService, 'verifyRelationship').mockResolvedValue({
        isAuthorized: true,
        propertyId: PROPERTY_ID_1
      });

      const cursorDate = new Date('2026-11-04T10:00:00.000Z');
      const cursorId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439055');
      const validCursor = encodeCursor(cursorDate, cursorId);

      let capturedFilter = null;
      const mockQueryChain = {
        sort: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        populate: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([
          {
            _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439054'),
            sender: CURRENT_USER_ID,
            receiver: OTHER_USER_ID,
            content: 'Older message',
            createdAt: new Date('2026-11-04T09:59:59.000Z'),
            attachments: []
          }
        ])
      };

      jest.spyOn(Message, 'find').mockImplementation((filter) => {
        capturedFilter = filter;
        return mockQueryChain;
      });

      const { req, res } = createMockReqRes({ before: validCursor, limit: '10' });
      await getMessages(req, res);

      expect(capturedFilter).toBeDefined();
      expect(capturedFilter).toHaveProperty('$and');
      // Must contain compound cursor condition
      const cursorPart = capturedFilter.$and.find((p) => p.$or);
      expect(cursorPart).toBeDefined();
      expect(cursorPart.$or[1]).toEqual({
        createdAt: cursorDate,
        _id: { $lt: cursorId }
      });

      expect(res.body.data.length).toBe(1);
      expect(res.body.pagination.hasMore).toBe(false);
    });

    it('13. Scopes messages to active lease property for non-admin users', async () => {
      jest.spyOn(messagingAuthService, 'verifyRelationship').mockResolvedValue({
        isAuthorized: true,
        propertyId: PROPERTY_ID_1
      });

      let capturedFilter = null;
      jest.spyOn(Message, 'find').mockImplementation((filter) => {
        capturedFilter = filter;
        return {
          sort: jest.fn().mockReturnThis(),
          limit: jest.fn().mockReturnThis(),
          populate: jest.fn().mockReturnThis(),
          lean: jest.fn().mockResolvedValue([])
        };
      });

      const { req, res } = createMockReqRes({}, { otherUserId: OTHER_USER_ID }, { role: 'tenant' });
      await getMessages(req, res);

      expect(capturedFilter.property).toBe(PROPERTY_ID_1);
    });
  });

  // =========================================================================
  // 4. getConversations Aggregation Optimization Tests
  // =========================================================================
  describe('getConversations — MongoDB Aggregation Optimization', () => {
    it('14. Returns empty array immediately if user has zero authorized partners', async () => {
      jest.spyOn(messagingAuthService, 'getAuthorizedPartners').mockResolvedValue([]);

      const { req, res } = createMockReqRes();
      await getConversations(req, res);

      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual([]);
      expect(res.body.pagination.total).toBe(0);
    });

    it('15. Groups messages via aggregation, picks latest message, and computes unreadCount', async () => {
      const authorizedPartners = [
        {
          _id: new mongoose.Types.ObjectId(OTHER_USER_ID),
          firstName: 'Ananya',
          lastName: 'Sharma',
          email: 'ananya@example.com',
          role: 'manager',
          avatar: '/avatars/ananya.jpg',
          propertyId: new mongoose.Types.ObjectId(PROPERTY_ID_1),
          propertyName: 'Azure Palms',
          activePropertyIds: [PROPERTY_ID_1],
          bookingStatus: 'Active Lease'
        }
      ];

      jest.spyOn(messagingAuthService, 'getAuthorizedPartners').mockResolvedValue(authorizedPartners);

      let capturedPipeline = null;
      const mockFacetResult = [
        {
          metadata: [{ total: 1 }],
          data: [
            {
              _id: OTHER_USER_ID,
              lastMessage: {
                _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439088'),
                sender: OTHER_USER_ID,
                receiver: CURRENT_USER_ID,
                content: 'Rent receipt generated',
                read: false,
                property: new mongoose.Types.ObjectId(PROPERTY_ID_1),
                createdAt: new Date('2026-11-04T12:00:00.000Z'),
                attachments: []
              },
              unreadCount: 3
            }
          ]
        }
      ];

      jest.spyOn(Message, 'aggregate').mockImplementation((pipeline) => {
        capturedPipeline = pipeline;
        return Promise.resolve(mockFacetResult);
      });

      jest.spyOn(Property, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            { _id: PROPERTY_ID_1, name: 'Azure Palms', title: 'Azure Palms' }
          ])
        })
      });

      const { req, res } = createMockReqRes({ page: '1', limit: '20' });
      await getConversations(req, res);

      // Verify aggregation pipeline structure
      expect(capturedPipeline).not.toBeNull();
      expect(capturedPipeline[0]).toHaveProperty('$match');
      expect(capturedPipeline[1]).toHaveProperty('$project');
      expect(capturedPipeline[2]).toHaveProperty('$sort');
      expect(capturedPipeline[3]).toHaveProperty('$group');
      expect(capturedPipeline[3].$group).toHaveProperty('unreadCount');
      expect(capturedPipeline[5]).toHaveProperty('$facet');

      // Verify returned contract
      expect(res.body.success).toBe(true);
      expect(res.body.data.length).toBe(1);
      expect(res.body.data[0].unreadCount).toBe(3);
      expect(res.body.data[0].user.firstName).toBe('Ananya');
      expect(res.body.data[0].bookingStatus).toBe('Active Lease');
      expect(res.body.data[0].lastMessage.content).toBe('Rent receipt generated');
      expect(res.body.pagination.total).toBe(1);
    });

    it('16. Applies pagination with database-level skip and limit in $facet stage', async () => {
      const authorizedPartners = [
        {
          _id: new mongoose.Types.ObjectId(OTHER_USER_ID),
          firstName: 'Ravi',
          lastName: 'Kumar',
          role: 'manager'
        }
      ];

      jest.spyOn(messagingAuthService, 'getAuthorizedPartners').mockResolvedValue(authorizedPartners);

      let capturedPipeline = null;
      jest.spyOn(Message, 'aggregate').mockImplementation((pipeline) => {
        capturedPipeline = pipeline;
        return Promise.resolve([{ metadata: [{ total: 50 }], data: [] }]);
      });
      jest.spyOn(Property, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) })
      });

      const { req, res } = createMockReqRes({ page: '2', limit: '15' });
      await getConversations(req, res);

      const facetStage = capturedPipeline.find((s) => s.$facet);
      expect(facetStage).toBeDefined();
      expect(facetStage.$facet.data).toEqual([
        { $skip: 15 }, // (page 2 - 1) * 15 = 15
        { $limit: 15 }
      ]);
      expect(res.body.pagination.page).toBe(2);
      expect(res.body.pagination.limit).toBe(15);
      expect(res.body.pagination.total).toBe(50);
      expect(res.body.pagination.pages).toBe(4);
    });
  });

  // =========================================================================
  // 5. searchMessages Query Bounds & Escaping Tests
  // =========================================================================
  describe('searchMessages — Escaping, Bounds & Authorization', () => {
    it('17. Rejects missing or whitespace-only search query with 400', async () => {
      const { req, res } = createMockReqRes({ query: '   ' });
      await expect(searchMessages(req, res)).rejects.toThrow('Search query is required');
    });

    it('18. Escapes regex special characters to prevent ReDoS and injection', async () => {
      jest.spyOn(messagingAuthService, 'getAuthorizedPartners').mockResolvedValue([
        { _id: new mongoose.Types.ObjectId(OTHER_USER_ID) }
      ]);

      let capturedFilter = null;
      jest.spyOn(Message, 'countDocuments').mockResolvedValue(0);
      jest.spyOn(Message, 'find').mockImplementation((filter) => {
        capturedFilter = filter;
        return {
          sort: jest.fn().mockReturnThis(),
          skip: jest.fn().mockReturnThis(),
          limit: jest.fn().mockReturnThis(),
          populate: jest.fn().mockReturnThis(),
          lean: jest.fn().mockResolvedValue([])
        };
      });

      const maliciousQuery = '.*+?^${}()|[]\\test';
      const { req, res } = createMockReqRes({ query: maliciousQuery });
      await searchMessages(req, res);

      expect(capturedFilter).toBeDefined();
      const contentPart = capturedFilter.$and.find((p) => p.content);
      expect(contentPart).toBeDefined();
      expect(contentPart.content.$regex).toBe('\\.\\*\\+\\?\\^\\$\\{\\}\\(\\)\\|\\[\\]\\\\test');
    });

    it('19. Bounds search query with database-side skip and limit (clamped to max 50)', async () => {
      jest.spyOn(messagingAuthService, 'getAuthorizedPartners').mockResolvedValue([
        { _id: new mongoose.Types.ObjectId(OTHER_USER_ID) }
      ]);

      let capturedLimit = null;
      let capturedSkip = null;

      jest.spyOn(Message, 'countDocuments').mockResolvedValue(100);
      jest.spyOn(Message, 'find').mockImplementation(() => ({
        sort: jest.fn().mockReturnThis(),
        skip: jest.fn().mockImplementation((s) => {
          capturedSkip = s;
          return {
            limit: jest.fn().mockImplementation((l) => {
              capturedLimit = l;
              return {
                populate: jest.fn().mockReturnThis(),
                lean: jest.fn().mockResolvedValue([])
              };
            })
          };
        })
      }));

      const { req, res } = createMockReqRes({ query: 'invoice', page: '3', limit: '200' });
      await searchMessages(req, res);

      // Max limit is 50, page 3 skip is (3 - 1) * 50 = 100
      expect(capturedLimit).toBe(50);
      expect(capturedSkip).toBe(100);
      expect(res.body.pagination.limit).toBe(50);
      expect(res.body.pagination.total).toBe(100);
      expect(res.body.pagination.pages).toBe(2);
    });

    it('20. Restricts search strictly to authorized active partners for non-admins', async () => {
      const authorizedPartners = [
        {
          _id: new mongoose.Types.ObjectId(OTHER_USER_ID),
          activePropertyIds: [PROPERTY_ID_1]
        }
      ];

      jest.spyOn(messagingAuthService, 'getAuthorizedPartners').mockResolvedValue(authorizedPartners);

      let capturedFilter = null;
      jest.spyOn(Message, 'countDocuments').mockResolvedValue(0);
      jest.spyOn(Message, 'find').mockImplementation((filter) => {
        capturedFilter = filter;
        return {
          sort: jest.fn().mockReturnThis(),
          skip: jest.fn().mockReturnThis(),
          limit: jest.fn().mockReturnThis(),
          populate: jest.fn().mockReturnThis(),
          lean: jest.fn().mockResolvedValue([])
        };
      });

      const { req, res } = createMockReqRes({ query: 'maintenance' }, {}, { role: 'tenant' });
      await searchMessages(req, res);

      expect(capturedFilter).toBeDefined();
      // Verifies participants are strictly restricted to partnerIds
      const participantPart = capturedFilter.$and.find((p) => p.$or);
      expect(participantPart.$or[0].receiver.$in).toContainEqual(authorizedPartners[0]._id);
      // Verifies property isolation is added
      const propPart = capturedFilter.$and.find((p) => p.property);
      expect(propPart.property.$in).toContain(PROPERTY_ID_1);
    });
  });
});
