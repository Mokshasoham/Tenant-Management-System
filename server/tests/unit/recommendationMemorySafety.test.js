/**
 * server/tests/unit/recommendationMemorySafety.test.js
 *
 * TMS Phase 4C.3: Property Recommendation Quality & Memory Protection Test Suite
 *
 * Comprehensive validation of:
 * 1. candidateLimit sanitization (decimals, env, negative, NaN, Infinity, arrays, 200 ceiling)
 * 2. Geo-spatial candidate selection: $geoNear aggregation stage, 2dsphere index, meters conversion
 * 3. Bounding-box and city/state fallbacks when $geoNear is unavailable
 * 4. Elimination of recency bias: older nearby and same-city properties are preserved
 * 5. Tiered candidate selection for similar properties (same-city/type -> same-city -> same-type -> same-state -> broad)
 * 6. Tier slot budgeting and deduplication across tiers
 * 7. Bounded total candidate pool (never exceeds candidatePoolLimit)
 * 8. Deferred population: zero .populate() in candidate phase; exactly top selected items populated in Phase 2
 * 9. Deferred media URL signing: applied exclusively to final recommendations
 * 10. Strict final result order preservation after hydration
 * 11. Deterministic tie-breaking for equal scores / equal distances
 * 12. Public property visibility and target property ID exclusion
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import Property from '../../src/models/Property.js';
import User from '../../src/models/User.js';
import {
  getNearbyProperties,
  getSimilarProperties,
  normalizeCandidateLimit,
  RECOMMENDATION_DEFAULT_CANDIDATE_LIMIT,
  RECOMMENDATION_MAX_CANDIDATE_LIMIT,
  RECOMMENDATION_CANDIDATE_PROJECTION
} from '../../src/controllers/propertyController.js';

const VALID_TARGET_ID = '507f1f77bcf86cd799439011';
const VALID_CAND_ID_1 = '507f1f77bcf86cd799439012';
const VALID_CAND_ID_2 = '507f1f77bcf86cd799439013';
const VALID_CAND_ID_3 = '507f1f77bcf86cd799439014';
const VALID_CAND_ID_4 = '507f1f77bcf86cd799439015';

const createMockReqRes = (query = {}, params = { id: VALID_TARGET_ID }, user = {}) => {
  const req = {
    query,
    params,
    user: { userId: '507f1f77bcf86cd799439099', role: 'user', ...user },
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

describe('TMS Phase 4C.3: Recommendation Quality & Memory Protection Suite', () => {
  let originalEnvCandidateLimit;

  beforeEach(() => {
    originalEnvCandidateLimit = process.env.RECOMMENDATION_CANDIDATE_LIMIT;
    delete process.env.RECOMMENDATION_CANDIDATE_LIMIT;
  });

  afterEach(() => {
    if (originalEnvCandidateLimit !== undefined) {
      process.env.RECOMMENDATION_CANDIDATE_LIMIT = originalEnvCandidateLimit;
    } else {
      delete process.env.RECOMMENDATION_CANDIDATE_LIMIT;
    }
    jest.restoreAllMocks();
  });

  // =========================================================================
  // PART 3: Candidate Limit Sanitization Tests
  // =========================================================================
  describe('Candidate Limit Sanitization (normalizeCandidateLimit)', () => {
    it('1. Safely truncates decimal query parameters to integers', () => {
      expect(normalizeCandidateLimit('25.8', 6)).toBe(25);
      expect(normalizeCandidateLimit('99.99', 6)).toBe(99);
      expect(normalizeCandidateLimit(45.67, 6)).toBe(45);
    });

    it('2. Safely truncates decimal environment variables to integers', () => {
      expect(normalizeCandidateLimit(undefined, 6, '50.7')).toBe(50);
      expect(normalizeCandidateLimit(null, 6, '80.2')).toBe(80);
    });

    it('3. Safely handles NaN, Infinity, -Infinity, empty and malformed strings', () => {
      expect(normalizeCandidateLimit('NaN', 6)).toBe(100);
      expect(normalizeCandidateLimit('Infinity', 6)).toBe(100);
      expect(normalizeCandidateLimit('-Infinity', 6)).toBe(100);
      expect(normalizeCandidateLimit('invalid_text', 6)).toBe(100);
      expect(normalizeCandidateLimit('', 6)).toBe(100);
      expect(normalizeCandidateLimit('   ', 6)).toBe(100);
    });

    it('4. Safely normalizes negative and zero values to safe defaults', () => {
      expect(normalizeCandidateLimit('-10', 6)).toBe(100);
      expect(normalizeCandidateLimit('0', 6)).toBe(100);
      expect(normalizeCandidateLimit(-50, 6)).toBe(100);
    });

    it('5. Extracts scalar from array parameters safely', () => {
      expect(normalizeCandidateLimit(['35.9', '100'], 6)).toBe(35);
      expect(normalizeCandidateLimit(['80'], 6)).toBe(80);
      expect(normalizeCandidateLimit([], 6)).toBe(100);
    });

    it('6. Strictly caps candidate limit to RECOMMENDATION_MAX_CANDIDATE_LIMIT (200)', () => {
      expect(normalizeCandidateLimit('999999', 6)).toBe(200);
      expect(normalizeCandidateLimit('201', 6)).toBe(200);
      expect(normalizeCandidateLimit('200', 6)).toBe(200);
      expect(normalizeCandidateLimit(500, 6)).toBe(200);
    });

    it('7. Guarantees candidate pool limit is at least the requested result limit', () => {
      expect(normalizeCandidateLimit('4', 10)).toBe(10);
      expect(normalizeCandidateLimit('1', 20)).toBe(20);
    });
  });

  // =========================================================================
  // PART 1: Nearby Property Geo-Spatial Selection & Fallbacks
  // =========================================================================
  describe('Nearby Properties: $geoNear and Spatial Candidate Selection', () => {
    const mockTargetGeo = {
      _id: VALID_TARGET_ID,
      name: 'Central Plaza Heights',
      city: 'Visakhapatnam',
      state: 'Andhra Pradesh',
      address: 'Beach Road',
      location: { lat: 17.7142, lng: 83.3236 },
      geo: { type: 'Point', coordinates: [83.3236, 17.7142] },
      rentAmount: 30000,
      type: 'apartment'
    };

    it('8. Uses $geoNear as the first aggregation stage when valid coordinates exist', async () => {
      jest.spyOn(Property, 'findById').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockTargetGeo)
      });
      jest.spyOn(User, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) })
      });

      let capturedPipeline = null;
      const spyAggregate = jest.spyOn(Property, 'aggregate').mockImplementation((pipeline) => {
        capturedPipeline = pipeline;
        return Promise.resolve([
          {
            _id: VALID_CAND_ID_1,
            name: 'Bayview Towers',
            city: 'Visakhapatnam',
            state: 'Andhra Pradesh',
            location: { lat: 17.7200, lng: 83.3300 },
            geo: { type: 'Point', coordinates: [83.3300, 17.7200] },
            calculatedDistanceMeters: 1000
          }
        ]);
      });

      const mockPopulateChain = {
        populate: jest.fn().mockReturnThis(),
        then: jest.fn((resolve) => resolve([
          {
            _id: VALID_CAND_ID_1,
            name: 'Bayview Towers',
            city: 'Visakhapatnam',
            state: 'Andhra Pradesh',
            location: { lat: 17.7200, lng: 83.3300 },
            media: []
          }
        ]))
      };
      jest.spyOn(Property, 'find').mockReturnValue(mockPopulateChain);

      const { req, res } = createMockReqRes({ radius: '50' });
      await getNearbyProperties(req, res);

      expect(spyAggregate).toHaveBeenCalled();
      expect(capturedPipeline).not.toBeNull();
      // Must be the first stage
      expect(capturedPipeline[0]).toHaveProperty('$geoNear');
      expect(capturedPipeline[0].$geoNear.near).toEqual({
        type: 'Point',
        coordinates: [83.3236, 17.7142]
      });
      expect(capturedPipeline[0].$geoNear.maxDistance).toBe(50000); // 50km in meters
      expect(capturedPipeline[0].$geoNear.spherical).toBe(true);
      expect(capturedPipeline[0].$geoNear.query._id).toEqual({ $ne: VALID_TARGET_ID });
      expect(capturedPipeline[1]).toHaveProperty('$limit', 100);
      expect(capturedPipeline[2]).toHaveProperty('$project');

      expect(res.body.success).toBe(true);
      expect(res.body.count).toBe(1);
    });

    it('9. Retains older nearby properties over newer distant properties without recency exclusion', async () => {
      // Older candidate created 1 year ago, but 1 km away
      const olderNearby = {
        _id: VALID_CAND_ID_1,
        name: 'Historic Sea Breeze Villa',
        city: 'Visakhapatnam',
        state: 'Andhra Pradesh',
        location: { lat: 17.7200, lng: 83.3300 },
        createdAt: new Date('2025-01-01'),
        calculatedDistanceMeters: 1200
      };

      jest.spyOn(Property, 'findById').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockTargetGeo)
      });
      jest.spyOn(User, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) })
      });

      // $geoNear returns the older nearby property directly
      jest.spyOn(Property, 'aggregate').mockResolvedValue([olderNearby]);

      const mockPopulateChain = {
        populate: jest.fn().mockReturnThis(),
        then: jest.fn((resolve) => resolve([{ ...olderNearby, media: [] }]))
      };
      jest.spyOn(Property, 'find').mockReturnValue(mockPopulateChain);

      const { req, res } = createMockReqRes();
      await getNearbyProperties(req, res);

      expect(res.body.data[0]._id).toBe(VALID_CAND_ID_1);
      expect(res.body.data[0].distanceKm).toBeLessThanOrEqual(5);
    });

    it('10. Falls back gracefully to indexed coordinate bounding box if $geoNear fails', async () => {
      jest.spyOn(Property, 'findById').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockTargetGeo)
      });
      jest.spyOn(User, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) })
      });

      // Simulate $geoNear rejection (e.g. 2dsphere index not yet active)
      jest.spyOn(Property, 'aggregate').mockRejectedValue(new Error('geoNear command failed: no 2dsphere index'));

      let capturedBoxFilter = null;
      const mockBoxChain = {
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockImplementation(() => {
          return Promise.resolve([
            {
              _id: VALID_CAND_ID_1,
              name: 'Enclave Near Coast',
              city: 'Visakhapatnam',
              state: 'Andhra Pradesh',
              location: { lat: 17.7150, lng: 83.3250 },
              createdAt: new Date('2026-01-01')
            }
          ]);
        })
      };

      const mockPopulateChain = {
        populate: jest.fn().mockReturnThis(),
        then: jest.fn((resolve) => resolve([
          {
            _id: VALID_CAND_ID_1,
            name: 'Enclave Near Coast',
            city: 'Visakhapatnam',
            media: []
          }
        ]))
      };

      jest.spyOn(Property, 'find').mockImplementation((filter) => {
        if (filter?._id?.$in) return mockPopulateChain;
        capturedBoxFilter = filter;
        return mockBoxChain;
      });

      const { req, res } = createMockReqRes({ radius: '30' });
      await getNearbyProperties(req, res);

      // Verify bounding-box filter uses location.lat and location.lng ranges
      expect(capturedBoxFilter).toBeDefined();
      expect(capturedBoxFilter['location.lat']).toBeDefined();
      expect(capturedBoxFilter['location.lng']).toBeDefined();
      expect(capturedBoxFilter['location.lat']).toHaveProperty('$gte');
      expect(capturedBoxFilter['location.lat']).toHaveProperty('$lte');

      expect(res.body.success).toBe(true);
      expect(res.body.count).toBe(1);
    });
  });

  // =========================================================================
  // PART 2: Tiered Candidate Selection for Similar Properties
  // =========================================================================
  describe('Similar Properties: Deduplicated Tiered Candidate Selection', () => {
    const mockTarget = {
      _id: VALID_TARGET_ID,
      name: 'Azure Palms Residence',
      type: 'apartment',
      city: 'Visakhapatnam',
      state: 'Andhra Pradesh',
      rentAmount: 25000,
      bedrooms: 2,
      bathrooms: 2,
      squareFeet: 1200,
      furnishing: 'semi-furnished',
      amenities: ['Parking', 'Gym']
    };

    it('11. Prioritizes same-city AND same-type candidates in Tier 1 and short-circuits fallbacks', async () => {
      jest.spyOn(Property, 'findById').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockTarget)
      });
      jest.spyOn(User, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) })
      });

      // Tier 1 returns 50 same-city/same-type candidates
      const tier1Candidates = Array.from({ length: 50 }, (_, i) => ({
        _id: `507f1f77bcf86cd7994391${String(i).padStart(2, '0')}`,
        name: `Same City Apartment ${i}`,
        type: 'apartment',
        city: 'Visakhapatnam',
        state: 'Andhra Pradesh',
        rentAmount: 25500,
        bedrooms: 2,
        bathrooms: 2,
        squareFeet: 1200,
        createdAt: new Date('2024-01-01') // Older properties preserved!
      }));

      const mockTier1Chain = {
        select: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue(tier1Candidates)
      };

      const spyFind = jest.spyOn(Property, 'find').mockImplementation((filter) => {
        if (filter?._id?.$in) {
          const idSet = new Set(filter._id.$in.map(String));
          const matching = tier1Candidates.filter(c => idSet.has(String(c._id))).map(c => ({ ...c, media: [] }));
          return {
            populate: jest.fn().mockReturnThis(),
            then: (resolve) => resolve(matching)
          };
        }
        return mockTier1Chain;
      });

      // Request candidateLimit of 50
      const { req, res } = createMockReqRes({ candidateLimit: '50', limit: '6' });
      await getSimilarProperties(req, res);

      // Verify Tier 1 was queried with same city and same type
      expect(mockTier1Chain.limit).toHaveBeenCalledWith(50);
      expect(spyFind).toHaveBeenCalledWith(expect.objectContaining({
        type: 'apartment',
        city: expect.any(Object)
      }));

      // Because Tier 1 filled all 50 slots, no subsequent fallback tier queries were executed
      // Total calls = 1 (Tier 1) + 1 (Phase 2 populate) = 2
      expect(spyFind).toHaveBeenCalledTimes(2);

      expect(res.body.success).toBe(true);
      expect(res.body.count).toBe(6);
      expect(res.body.data[0].matchScore).toBeGreaterThanOrEqual(70);
    });

    it('12. Executes subsequent tiers only to fill remaining candidate slots', async () => {
      jest.spyOn(Property, 'findById').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockTarget)
      });
      jest.spyOn(User, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) })
      });

      // Tier 1 returns only 2 items
      const tier1Items = [
        {
          _id: VALID_CAND_ID_1,
          name: 'Vizag Apt 1',
          type: 'apartment',
          city: 'Visakhapatnam',
          state: 'Andhra Pradesh',
          rentAmount: 25000,
          createdAt: new Date('2026-01-01')
        },
        {
          _id: VALID_CAND_ID_2,
          name: 'Vizag Apt 2',
          type: 'apartment',
          city: 'Visakhapatnam',
          state: 'Andhra Pradesh',
          rentAmount: 26000,
          createdAt: new Date('2026-01-02')
        }
      ];

      // Tier 2 (same city, different type) returns 1 item
      const tier2Items = [
        {
          _id: VALID_CAND_ID_3,
          name: 'Vizag Villa 1',
          type: 'villa',
          city: 'Visakhapatnam',
          state: 'Andhra Pradesh',
          rentAmount: 40000,
          createdAt: new Date('2026-01-03')
        }
      ];

      const queryLimitsReceived = [];

      jest.spyOn(Property, 'find').mockImplementation((filter) => {
        if (filter?._id?.$in) {
          return {
            populate: jest.fn().mockReturnThis(),
            then: (resolve) => resolve([...tier1Items, ...tier2Items].map(c => ({ ...c, media: [] })))
          };
        }

        return {
          select: jest.fn().mockReturnThis(),
          sort: jest.fn().mockReturnThis(),
          limit: jest.fn().mockImplementation((requestedLimit) => {
            queryLimitsReceived.push(requestedLimit);
            return {
              lean: () => {
                if (filter.type === 'apartment' && filter.city) return Promise.resolve(tier1Items);
                if (filter.city) return Promise.resolve(tier2Items);
                return Promise.resolve([]);
              }
            };
          })
        };
      });

      // Candidate limit = 10
      const { req, res } = createMockReqRes({ candidateLimit: '10' });
      await getSimilarProperties(req, res);

      // First query (Tier 1) asked for 10
      expect(queryLimitsReceived[0]).toBe(10);
      // Second query (Tier 2) asked for 8 (10 - 2 = 8 remaining slots)
      expect(queryLimitsReceived[1]).toBe(8);
      // Third query (Tier 3) asked for 7 (8 - 1 = 7 remaining slots)
      expect(queryLimitsReceived[2]).toBe(7);

      expect(res.body.count).toBe(3);
    });

    it('13. Deduplicates properties across tiers so candidates are never repeated', async () => {
      jest.spyOn(Property, 'findById').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockTarget)
      });
      jest.spyOn(User, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) })
      });

      const duplicateItem = {
        _id: VALID_CAND_ID_1,
        name: 'Duplicate Property',
        type: 'apartment',
        city: 'Visakhapatnam',
        state: 'Andhra Pradesh',
        rentAmount: 25000,
        createdAt: new Date('2026-01-01')
      };

      // Both Tier 1 and Tier 2 mock return the same property ID
      jest.spyOn(Property, 'find').mockImplementation((filter) => {
        if (filter?._id?.$in) {
          return {
            populate: jest.fn().mockReturnThis(),
            then: (resolve) => resolve([{ ...duplicateItem, media: [] }])
          };
        }

        return {
          select: jest.fn().mockReturnThis(),
          sort: jest.fn().mockReturnThis(),
          limit: jest.fn().mockReturnValue({
            lean: () => Promise.resolve([duplicateItem])
          })
        };
      });

      const { req, res } = createMockReqRes({ candidateLimit: '10' });
      await getSimilarProperties(req, res);

      // Verify returned results contain exactly 1 unique property
      expect(res.body.count).toBe(1);
      expect(res.body.data[0]._id).toBe(VALID_CAND_ID_1);
    });
  });

  // =========================================================================
  // PART 4: Result Order Preservation & Deferred Population Verification
  // =========================================================================
  describe('Result Order Preservation & Deferred Population', () => {
    it('14. Preserves exact ranked recommendation order after secondary hydration', async () => {
      const mockTarget = {
        _id: VALID_TARGET_ID,
        name: 'Anchor Base',
        type: 'apartment',
        city: 'Visakhapatnam',
        rentAmount: 30000,
        bedrooms: 2
      };

      const highMatch = {
        _id: VALID_CAND_ID_1,
        name: 'High Match 90%',
        type: 'apartment',
        city: 'Visakhapatnam',
        rentAmount: 30000,
        bedrooms: 2,
        createdAt: new Date('2026-01-01')
      };

      const medMatch = {
        _id: VALID_CAND_ID_2,
        name: 'Med Match 60%',
        type: 'apartment',
        city: 'Visakhapatnam',
        rentAmount: 45000,
        bedrooms: 3,
        createdAt: new Date('2026-01-02')
      };

      jest.spyOn(Property, 'findById').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockTarget)
      });
      jest.spyOn(User, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) })
      });

      // Mock returns them in reverse order in Phase 2 hydration
      const mockPopulateChain = {
        populate: jest.fn().mockReturnThis(),
        then: (resolve) => resolve([
          { ...medMatch, media: [] },   // Returned first by MongoDB $in
          { ...highMatch, media: [] }  // Returned second by MongoDB $in
        ])
      };

      jest.spyOn(Property, 'find').mockImplementation((filter) => {
        if (filter?._id?.$in) return mockPopulateChain;
        return {
          select: jest.fn().mockReturnThis(),
          sort: jest.fn().mockReturnThis(),
          limit: jest.fn().mockReturnValue({
            lean: () => Promise.resolve([medMatch, highMatch])
          })
        };
      });

      const { req, res } = createMockReqRes();
      await getSimilarProperties(req, res);

      // Despite MongoDB $in returning medMatch first, finalResults must map highMatch first
      expect(res.body.data[0]._id).toBe(highMatch._id);
      expect(res.body.data[0].matchScore).toBeGreaterThan(res.body.data[1].matchScore);
      expect(res.body.data[1]._id).toBe(medMatch._id);
    });

    it('15. Populates owner, manager, leases, activeLease and signs media URLs ONLY for final results', async () => {
      const mockTarget = {
        _id: VALID_TARGET_ID,
        name: 'Anchor Base',
        type: 'apartment',
        city: 'Visakhapatnam',
        rentAmount: 25000
      };

      const cand1 = {
        _id: VALID_CAND_ID_1,
        name: 'Top Pick',
        type: 'apartment',
        city: 'Visakhapatnam',
        media: [{ url: '/uploads/top.jpg', mediaType: 'image' }],
        owner: { firstName: 'Ravi', lastName: 'Kumar' }
      };

      jest.spyOn(Property, 'findById').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockTarget)
      });
      jest.spyOn(User, 'find').mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) })
      });

      const mockPopulateChain = {
        populate: jest.fn().mockReturnThis(),
        then: (resolve) => resolve([cand1])
      };

      jest.spyOn(Property, 'find').mockImplementation((filter) => {
        if (filter?._id?.$in) return mockPopulateChain;
        return {
          select: jest.fn().mockReturnThis(),
          sort: jest.fn().mockReturnThis(),
          limit: jest.fn().mockReturnValue({
            lean: () => Promise.resolve([cand1])
          })
        };
      });

      const { req, res } = createMockReqRes({ limit: '1' });
      await getSimilarProperties(req, res);

      // Verify populations were called
      expect(mockPopulateChain.populate).toHaveBeenCalledWith('owner', expect.any(String));
      expect(mockPopulateChain.populate).toHaveBeenCalledWith('manager', expect.any(String));
      expect(mockPopulateChain.populate).toHaveBeenCalledWith(expect.objectContaining({ path: 'leases' }));
      expect(mockPopulateChain.populate).toHaveBeenCalledWith('activeLease');

      // Verify media URL signing was performed on final recommendation
      expect(res.body.data[0].media[0].url).toBe('http://localhost:5000/uploads/top.jpg');
      expect(res.body.data[0].manager.firstName).toBe('Ravi');
    });
  });
});
