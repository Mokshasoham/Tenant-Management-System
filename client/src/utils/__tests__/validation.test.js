import { describe, it, expect } from 'vitest';
import {
  userSchema,
  loginSchema,
  propertySchema,
} from '../validation.js';

describe('client validation schemas', () => {
  describe('loginSchema', () => {
    it('validates correct email and password credentials', () => {
      const valid = {
        email: 'tenant@example.com',
        password: 'SecurePassword123!',
      };
      const result = loginSchema.safeParse(valid);
      expect(result.success).toBe(true);
    });

    it('rejects invalid email formats', () => {
      const invalid = {
        email: 'not-an-email',
        password: 'SecurePassword123!',
      };
      const result = loginSchema.safeParse(invalid);
      expect(result.success).toBe(false);
      expect(result.error.issues[0].message).toContain('Invalid email');
    });

    it('rejects empty passwords', () => {
      const invalid = {
        email: 'tenant@example.com',
        password: '',
      };
      const result = loginSchema.safeParse(invalid);
      expect(result.success).toBe(false);
    });
  });

  describe('userSchema', () => {
    it('validates a compliant user registration payload', () => {
      const valid = {
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane.doe@example.com',
        password: 'Password123!',
      };
      const result = userSchema.safeParse(valid);
      expect(result.success).toBe(true);
    });

    it('rejects passwords without special characters', () => {
      const invalid = {
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane.doe@example.com',
        password: 'Password123',
      };
      const result = userSchema.safeParse(invalid);
      expect(result.success).toBe(false);
    });

    it('rejects passwords shorter than 8 characters', () => {
      const invalid = {
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane.doe@example.com',
        password: 'P1!',
      };
      const result = userSchema.safeParse(invalid);
      expect(result.success).toBe(false);
    });
  });

  describe('propertySchema', () => {
    it('validates a correct property configuration', () => {
      const valid = {
        name: 'Sunset Apartments',
        address: '123 Ocean Drive',
        type: 'apartment',
        squareFeet: 850,
        rentAmount: 2200,
      };
      const result = propertySchema.safeParse(valid);
      expect(result.success).toBe(true);
    });

    it('rejects non-positive square footage or rent amounts', () => {
      const invalid = {
        name: 'Sunset Apartments',
        address: '123 Ocean Drive',
        type: 'apartment',
        squareFeet: -100,
        rentAmount: 0,
      };
      const result = propertySchema.safeParse(invalid);
      expect(result.success).toBe(false);
    });

    it('rejects invalid property types', () => {
      const invalid = {
        name: 'Sunset Apartments',
        address: '123 Ocean Drive',
        type: 'spaceship',
        squareFeet: 500,
        rentAmount: 1000,
      };
      const result = propertySchema.safeParse(invalid);
      expect(result.success).toBe(false);
    });
  });
});
