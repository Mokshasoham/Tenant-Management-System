/**
 * server/tests/unit/startupSafety.test.js
 *
 * Verifies that ordinary server bootstrap in server/src/index.js does NOT execute
 * automatic database mutations (seedVerificationDefaults), while preserving
 * verification default definitions and explicit maintenance script capabilities.
 */

import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const serverDir = path.resolve(__dirname, '../../');
const indexJsPath = path.resolve(serverDir, 'src/index.js');
const seedScriptPath = path.resolve(serverDir, 'scripts/seed_verification_defaults.js');
const verificationSeedPath = path.resolve(serverDir, 'src/utils/verificationSeed.js');

describe('TMS Server Startup Safety Suite: No Bootstrap Database Mutation', () => {
  it('1. should verify server/src/index.js does NOT invoke seedVerificationDefaults on startup', () => {
    const indexContent = fs.readFileSync(indexJsPath, 'utf8');

    // Ensure seedVerificationDefaults is not called during startup
    expect(indexContent).not.toMatch(/await\s+seedVerificationDefaults\(\)/);
    expect(indexContent).not.toMatch(/seedVerificationDefaults/);
  });

  it('2. should verify server/src/index.js does not import verificationSeed.js during bootstrap', () => {
    const indexContent = fs.readFileSync(indexJsPath, 'utf8');

    expect(indexContent).not.toContain('./utils/verificationSeed.js');
    expect(indexContent).not.toContain('../utils/verificationSeed.js');
  });

  it('3. should verify dedicated maintenance seed script exists and is configured for intentional manual use', () => {
    expect(fs.existsSync(seedScriptPath)).toBe(true);

    const scriptContent = fs.readFileSync(seedScriptPath, 'utf8');

    // Must import the seed function and db connector
    expect(scriptContent).toContain("import { seedVerificationDefaults } from '../src/utils/verificationSeed.js';");
    expect(scriptContent).toContain("import connectDB from '../src/config/db.js';");

    // Must export runVerificationSeed
    expect(scriptContent).toMatch(/export\s+async\s+function\s+runVerificationSeed/);

    // Must contain CLI guard to prevent side effects on module import
    expect(scriptContent).toContain('isDirectCli');
  });

  it('4. should verify verification default templates and workflows remain defined and intact', async () => {
    expect(fs.existsSync(verificationSeedPath)).toBe(true);

    const { DEFAULT_DOCUMENT_TEMPLATES, DEFAULT_WORKFLOWS, seedVerificationDefaults } = await import(
      '../../src/utils/verificationSeed.js'
    );

    expect(typeof seedVerificationDefaults).toBe('function');
    expect(Array.isArray(DEFAULT_DOCUMENT_TEMPLATES)).toBe(true);
    expect(DEFAULT_DOCUMENT_TEMPLATES.length).toBeGreaterThan(0);

    // Verify key templates are present
    const docTypes = DEFAULT_DOCUMENT_TEMPLATES.map((t) => t.documentType);
    expect(docTypes).toContain('AADHAAR');
    expect(docTypes).toContain('PAN');
    expect(docTypes).toContain('PASSPORT');

    expect(Array.isArray(DEFAULT_WORKFLOWS)).toBe(true);
    expect(DEFAULT_WORKFLOWS.length).toBeGreaterThan(0);
    const workflowTypes = DEFAULT_WORKFLOWS.map((w) => w.workflowType);
    expect(workflowTypes).toContain('TENANT');
    expect(workflowTypes).toContain('TECHNICIAN');
    expect(workflowTypes).toContain('PROPERTY');
  });
});
