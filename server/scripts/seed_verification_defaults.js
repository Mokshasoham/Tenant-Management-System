/**
 * server/scripts/seed_verification_defaults.js
 *
 * Dedicated, explicitly-invoked administrative maintenance script to seed default
 * verification templates and workflows into MongoDB.
 *
 * Usage:
 *   node scripts/seed_verification_defaults.js
 *
 * Must NEVER be invoked automatically during ordinary application server startup.
 */

import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '..', '.env') });

import connectDB from '../src/config/db.js';
import { seedVerificationDefaults } from '../src/utils/verificationSeed.js';
import logger from '../src/platform/logging/logger.js';

export async function runVerificationSeed() {
  try {
    logger.info('[Maintenance] Connecting to MongoDB to seed verification defaults...');
    await connectDB();
    const result = await seedVerificationDefaults();
    logger.info(`[Maintenance] Verification defaults seeded successfully: ${JSON.stringify(result)}`);
    await mongoose.disconnect();
    logger.info('[Maintenance] Disconnected from MongoDB.');
    return result;
  } catch (err) {
    logger.error('[Maintenance] Verification default seeding failed:', err);
    throw err;
  }
}

// Execute when invoked directly from CLI
const isDirectCli = process.argv[1] && (
  process.argv[1].endsWith('seed_verification_defaults.js') ||
  process.argv[1].endsWith('seed_verification_defaults')
);

if (isDirectCli) {
  runVerificationSeed()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}
