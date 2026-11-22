import mongoose from 'mongoose';
import { shouldAutoIndex, getDatabaseOptions } from '../../src/config/database.js';
import Property from '../../src/models/Property.js';
import Message from '../../src/models/Message.js';
import Payment from '../../src/models/Payment.js';
import Lease from '../../src/models/Lease.js';
import Review from '../../src/models/Review.js';
import Maintenance from '../../src/models/Maintenance.js';
import Tenant from '../../src/models/Tenant.js';

describe('TMS Phase 4C.6: Mongoose Compound Index Declarations & Auto-Index Safety Contracts', () => {

  describe('Part 1: Database Connection Configuration & Auto-Index Safety', () => {
    it('1.1 — shouldAutoIndex strictly returns false for production environment', () => {
      expect(shouldAutoIndex('production', 'production')).toBe(false);
      expect(shouldAutoIndex('production', 'development')).toBe(false);
      expect(shouldAutoIndex('development', 'production')).toBe(false);
    });

    it('1.2 — shouldAutoIndex strictly returns false for staging environment', () => {
      expect(shouldAutoIndex('staging', 'staging')).toBe(false);
      expect(shouldAutoIndex('staging', 'development')).toBe(false);
      expect(shouldAutoIndex('development', 'staging')).toBe(false);
    });

    it('1.3 — shouldAutoIndex strictly returns false for test environment', () => {
      expect(shouldAutoIndex('test', 'test')).toBe(false);
      expect(shouldAutoIndex('test', 'development')).toBe(false);
      expect(shouldAutoIndex('development', 'test')).toBe(false);
    });

    it('1.4 — shouldAutoIndex defaults to false for ambiguous, empty, or undefined environments', () => {
      expect(shouldAutoIndex(undefined, undefined)).toBe(false);
      expect(shouldAutoIndex('', '')).toBe(false);
      expect(shouldAutoIndex('unknown', 'unknown')).toBe(false);
      expect(shouldAutoIndex('preview', 'preview')).toBe(false);
    });

    it('1.5 — shouldAutoIndex returns true ONLY in explicit local development environment', () => {
      expect(shouldAutoIndex('development', 'development')).toBe(true);
      expect(shouldAutoIndex('development', undefined)).toBe(true);
      expect(shouldAutoIndex('development', '')).toBe(true);
    });

    it('1.6 — getDatabaseOptions reflects autoIndex policy in connection options', () => {
      const prodOpts = getDatabaseOptions('production', 'production');
      expect(prodOpts.autoIndex).toBe(false);

      const stagingOpts = getDatabaseOptions('staging', 'staging');
      expect(stagingOpts.autoIndex).toBe(false);

      const testOpts = getDatabaseOptions('test', 'test');
      expect(testOpts.autoIndex).toBe(false);

      const devOpts = getDatabaseOptions('development', 'development');
      expect(devOpts.autoIndex).toBe(true);
    });
  });

  describe('Part 2: Message Schema Compound Index Contracts', () => {
    const indexes = Message.schema.indexes();

    const findIndex = (fields) => {
      const targetStr = JSON.stringify(fields);
      return indexes.find(([spec]) => JSON.stringify(spec) === targetStr);
    };

    it('2.1 — declares compound index for forward cursor pagination (ESR: sender/receiver, isDeleted -> createdAt, _id)', () => {
      const expected = { sender: 1, receiver: 1, isDeleted: 1, createdAt: -1, _id: -1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('2.2 — declares compound index for reverse cursor pagination (ESR: receiver/sender, isDeleted -> createdAt, _id)', () => {
      const expected = { receiver: 1, sender: 1, isDeleted: 1, createdAt: -1, _id: -1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('2.3 — declares compound index for unread message aggregation and mark-as-read batch updates', () => {
      const expected = { receiver: 1, read: 1, sender: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('2.4 — contains zero duplicate index declarations', () => {
      const specs = indexes.map(([spec]) => JSON.stringify(spec));
      const uniqueSpecs = new Set(specs);
      expect(specs.length).toBe(uniqueSpecs.size);
    });

    it('2.5 — none of the compound message indexes are configured as unique', () => {
      indexes.forEach(([spec, opts]) => {
        expect(opts?.unique).toBeFalsy();
      });
    });
  });

  describe('Part 3: Payment Schema Compound Index Contracts', () => {
    const indexes = Payment.schema.indexes();

    const findIndex = (fields) => {
      const targetStr = JSON.stringify(fields);
      return indexes.find(([spec]) => JSON.stringify(spec) === targetStr);
    };

    it('3.1 — declares compound index for collection analytics respecting ESR (Equality property -> Range dueDate)', () => {
      const expected = { property: 1, dueDate: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
      const keys = Object.keys(idx[0]);
      expect(keys[0]).toBe('property');
      expect(keys[1]).toBe('dueDate');
    });

    it('3.2 — declares compound index for lease unpaid payment status aggregation', () => {
      const expected = { lease: 1, status: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('3.3 — declares compound index for tenant payment history & status filtering', () => {
      const expected = { tenant: 1, status: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('3.4 — contains zero duplicate index declarations and no unintended unique indexes', () => {
      const specs = indexes.map(([spec]) => JSON.stringify(spec));
      const uniqueSpecs = new Set(specs);
      expect(specs.length).toBe(uniqueSpecs.size);

      indexes.forEach(([spec, opts]) => {
        expect(opts?.unique).toBeFalsy();
      });
    });
  });

  describe('Part 4: Lease Schema Compound Index Contracts', () => {
    const indexes = Lease.schema.indexes();

    const findIndex = (fields) => {
      const targetStr = JSON.stringify(fields);
      return indexes.find(([spec]) => JSON.stringify(spec) === targetStr);
    };

    it('4.1 — declares compound index for manager property lease aggregation and status queries', () => {
      const expected = { property: 1, status: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('4.2 — declares compound index for tenant active lease selection & dashboard hydration (ESR: tenant, status -> createdAt)', () => {
      const expected = { tenant: 1, status: 1, createdAt: -1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
      const keys = Object.keys(idx[0]);
      expect(keys).toEqual(['tenant', 'status', 'createdAt']);
    });

    it('4.3 — preserves unique index on leaseNumber', () => {
      const leaseNumIdx = findIndex({ leaseNumber: 1 });
      expect(leaseNumIdx).toBeDefined();
      expect(leaseNumIdx[1]?.unique).toBe(true);
    });

    it('4.4 — contains zero duplicate index declarations and no unintended additional unique indexes', () => {
      const specs = indexes.map(([spec]) => JSON.stringify(spec));
      const uniqueSpecs = new Set(specs);
      expect(specs.length).toBe(uniqueSpecs.size);

      const uniqueIndexes = indexes.filter(([spec, opts]) => opts?.unique === true);
      expect(uniqueIndexes.length).toBe(1);
      expect(uniqueIndexes[0][0]).toEqual({ leaseNumber: 1 });
    });

    it('4.5 — declares compound index for legacy QR fallback lookup and status filtering (propertyQrToken, status)', () => {
      const expected = { propertyQrToken: 1, status: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
      expect(idx[1]?.unique).toBeFalsy();
    });
  });

  describe('Part 5: Review Schema Compound Index Contracts', () => {
    const indexes = Review.schema.indexes();

    const findIndex = (fields) => {
      const targetStr = JSON.stringify(fields);
      return indexes.find(([spec]) => JSON.stringify(spec) === targetStr);
    };

    it('5.1 — declares covered compound index for syncPropertyRating review aggregation', () => {
      const expected = { property: 1, rating: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('5.2 — declares compound index for duplicate review checks without unique constraint', () => {
      const expected = { property: 1, author: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
      expect(idx[1]?.unique).toBeFalsy();
    });

    it('5.3 — declares compound index for property reviews recency sorting', () => {
      const expected = { property: 1, createdAt: -1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('5.4 — contains zero duplicate index declarations and zero unique indexes', () => {
      const specs = indexes.map(([spec]) => JSON.stringify(spec));
      const uniqueSpecs = new Set(specs);
      expect(specs.length).toBe(uniqueSpecs.size);

      indexes.forEach(([spec, opts]) => {
        expect(opts?.unique).toBeFalsy();
      });
    });
  });

  describe('Part 6: Maintenance Schema Compound Index Contracts', () => {
    const indexes = Maintenance.schema.indexes();

    const findIndex = (fields) => {
      const targetStr = JSON.stringify(fields);
      return indexes.find(([spec]) => JSON.stringify(spec) === targetStr);
    };

    it('6.1 — declares compound index for manager property maintenance status counts', () => {
      const expected = { property: 1, status: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('6.2 — declares compound index for tenant maintenance status counts', () => {
      const expected = { requestedBy: 1, status: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('6.3 — declares compound index for tenant recent maintenance request listing', () => {
      const expected = { requestedBy: 1, createdAt: -1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('6.4 — preserves sparse unique index on ticketCode and sparse token indexes', () => {
      const ticketCodeIdx = findIndex({ ticketCode: 1 });
      expect(ticketCodeIdx).toBeDefined();
      expect(ticketCodeIdx[1]?.unique).toBe(true);
      expect(ticketCodeIdx[1]?.sparse).toBe(true);

      const qrTokenIdx = findIndex({ qrToken: 1 });
      expect(qrTokenIdx).toBeDefined();
      expect(qrTokenIdx[1]?.sparse).toBe(true);
    });

    it('6.5 — contains zero duplicate index declarations', () => {
      const specs = indexes.map(([spec]) => JSON.stringify(spec));
      const uniqueSpecs = new Set(specs);
      expect(specs.length).toBe(uniqueSpecs.size);
    });
  });

  describe('Part 7: Property Schema Compound Index Contracts', () => {
    const indexes = Property.schema.indexes();

    const findIndex = (fields) => {
      const targetStr = JSON.stringify(fields);
      return indexes.find(([spec]) => JSON.stringify(spec) === targetStr);
    };

    it('7.1 — preserves existing 2dsphere index on geo field', () => {
      const expected = { geo: '2dsphere' };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('7.2 — declares compound index for manager occupancy analytics and status filtering', () => {
      const expected = { manager: 1, status: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('7.3 — declares compound index for owner occupancy analytics and status filtering', () => {
      const expected = { owner: 1, status: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('7.4 — declares compound index for public catalog queries and recommendation candidate selection (visibility & recency)', () => {
      const expected = { publishStatus: 1, isDeleted: 1, createdAt: -1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('7.5 — verified that redundant publishStatus duplicate index declaration has been eliminated', () => {
      const publishStatusSpecs = indexes.filter(([spec]) => JSON.stringify(spec) === JSON.stringify({ publishStatus: 1 }));
      expect(publishStatusSpecs.length).toBe(1);
    });

    it('7.6 — preserves unique index on slug with no unintended additional unique indexes', () => {
      const slugIdx = findIndex({ slug: 1 });
      expect(slugIdx).toBeDefined();
      expect(slugIdx[1]?.unique).toBe(true);

      const uniqueIndexes = indexes.filter(([spec, opts]) => opts?.unique === true);
      expect(uniqueIndexes.length).toBe(1);
      expect(uniqueIndexes[0][0]).toEqual({ slug: 1 });
    });
  });

  describe('Part 8: Tenant Schema Compound Index Contracts', () => {
    const indexes = Tenant.schema.indexes();

    const findIndex = (fields) => {
      const targetStr = JSON.stringify(fields);
      return indexes.find(([spec]) => JSON.stringify(spec) === targetStr);
    };

    it('8.1 — declares compound index for manager tenant queries and active tenant counts', () => {
      const expected = { managedBy: 1, status: 1 };
      const idx = findIndex(expected);
      expect(idx).toBeDefined();
      expect(idx[0]).toEqual(expected);
    });

    it('8.2 — preserves sparse unique index on idNumber', () => {
      const idNumIdx = findIndex({ idNumber: 1 });
      expect(idNumIdx).toBeDefined();
      expect(idNumIdx[1]?.unique).toBe(true);
      expect(idNumIdx[1]?.sparse).toBe(true);
    });

    it('8.3 — contains zero duplicate index declarations and no unintended additional unique indexes', () => {
      const specs = indexes.map(([spec]) => JSON.stringify(spec));
      const uniqueSpecs = new Set(specs);
      expect(specs.length).toBe(uniqueSpecs.size);

      const uniqueIndexes = indexes.filter(([spec, opts]) => opts?.unique === true);
      expect(uniqueIndexes.length).toBe(1);
      expect(uniqueIndexes[0][0]).toEqual({ idNumber: 1 });
    });
  });

});
