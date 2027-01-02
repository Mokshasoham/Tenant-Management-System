/**
 * server/tests/unit/routePrecedence.test.js
 *
 * Verifies that literal /stats routes in propertyRoutes.js and leaseRoutes.js
 * are registered before parameterized /:id routes, preventing route shadowing and
 * CastError exceptions.
 */

import { describe, it, expect, afterAll } from '@jest/globals';
import mongoose from 'mongoose';
import propertyRoutes from '../../src/routes/propertyRoutes.js';
import leaseRoutes from '../../src/routes/leaseRoutes.js';

describe('TMS Route Precedence Suite: /stats vs /:id', () => {
  afterAll(async () => {
    await mongoose.disconnect();
  });
  describe('1. Property Routes Route Precedence', () => {
    it('1.1 should register GET /stats before GET /:id in propertyRoutes stack', () => {
      const routes = propertyRoutes.stack
        .filter((layer) => layer.route)
        .map((layer) => ({
          path: layer.route.path,
          methods: Object.keys(layer.route.methods),
        }));

      const statsIndex = routes.findIndex(
        (r) => r.path === '/stats' && r.methods.includes('get')
      );
      const idIndex = routes.findIndex(
        (r) => r.path === '/:id' && r.methods.includes('get')
      );

      expect(statsIndex).toBeGreaterThanOrEqual(0);
      expect(idIndex).toBeGreaterThanOrEqual(0);
      expect(statsIndex).toBeLessThan(idIndex);
    });

    it('1.2 should route literal /stats to statistics handler rather than parametric /:id handler', () => {
      const statsLayer = propertyRoutes.stack.find(
        (l) => l.route && l.route.path === '/stats'
      );
      const idLayer = propertyRoutes.stack.find(
        (l) => l.route && l.route.path === '/:id'
      );

      expect(statsLayer).toBeDefined();
      expect(idLayer).toBeDefined();

      const matchedLayers = propertyRoutes.stack.filter(
        (l) => l.route && l.match('/stats')
      );
      expect(matchedLayers.length).toBeGreaterThan(0);
      expect(matchedLayers[0].route.path).toBe('/stats');
    });
  });

  describe('2. Lease Routes Route Precedence', () => {
    it('2.1 should register GET /stats before GET /:id in leaseRoutes stack', () => {
      const routes = leaseRoutes.stack
        .filter((layer) => layer.route)
        .map((layer) => ({
          path: layer.route.path,
          methods: Object.keys(layer.route.methods),
        }));

      const statsIndex = routes.findIndex(
        (r) => r.path === '/stats' && r.methods.includes('get')
      );
      const idIndex = routes.findIndex(
        (r) => r.path === '/:id' && r.methods.includes('get')
      );

      expect(statsIndex).toBeGreaterThanOrEqual(0);
      expect(idIndex).toBeGreaterThanOrEqual(0);
      expect(statsIndex).toBeLessThan(idIndex);
    });

    it('2.2 should route literal /stats to lease stats handler rather than parametric /:id handler', () => {
      const statsLayer = leaseRoutes.stack.find(
        (l) => l.route && l.route.path === '/stats'
      );
      const idLayer = leaseRoutes.stack.find(
        (l) => l.route && l.route.path === '/:id'
      );

      expect(statsLayer).toBeDefined();
      expect(idLayer).toBeDefined();

      const matchedLayers = leaseRoutes.stack.filter(
        (l) => l.route && l.match('/stats')
      );
      expect(matchedLayers.length).toBeGreaterThan(0);
      expect(matchedLayers[0].route.path).toBe('/stats');
    });
  });
});
