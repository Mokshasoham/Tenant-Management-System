import {
    startCronJobs as executeCoreCronJobs,
    stopCoreCronJobs,
    getTmsCronTasks,
    getActiveCronExecutions,
    resetTmsCronState
} from '../utils/cronJobs.js';
import logger from '../utils/logger.js';

let cronRunning = false;

/**
 * Start and register all recurring background cron jobs.
 * Preserves core scheduling logic and prevents duplicate registration.
 */
export const startCronJobs = () => {
    if (cronRunning) {
        logger.warn('[CRON] Schedulers already running. Skipping duplicate startup.');
        return;
    }
    try {
        executeCoreCronJobs();
        cronRunning = true;
        logger.info('[CRON] Schedulers initialized and started successfully.');
    } catch (err) {
        logger.error(`[CRON] Failed to start schedulers: ${err.message}`);
        throw err;
    }
};

/**
 * Stop and deregister all running TMS core cron jobs.
 * Safe to call multiple times (idempotent).
 *
 * @param {Map|Array|null} [tasksOverride] Optional tasks collection for deterministic unit testing
 * @returns {Promise<number>} Count of tasks stopped
 */
export const stopCronJobs = async (tasksOverride = null) => {
    logger.info('[CRON] Stopping TMS core cron tasks...');
    let stoppedCount = 0;

    try {
        stoppedCount = await stopCoreCronJobs(tasksOverride);
        cronRunning = false;
        logger.info(`[CRON] Successfully stopped ${stoppedCount} scheduled cron task(s).`);
    } catch (err) {
        logger.error(`[CRON] Error stopping cron tasks: ${err.message}`);
    }

    return stoppedCount;
};

/**
 * Check if cron jobs are currently marked as running.
 * @returns {boolean}
 */
export const isCronRunning = () => cronRunning;

/**
 * Reset cron running state for testing isolation.
 */
export const resetCronState = () => {
    cronRunning = false;
    resetTmsCronState();
};

export { getTmsCronTasks, getActiveCronExecutions };

export default {
    startCronJobs,
    stopCronJobs,
    isCronRunning,
    resetCronState,
    getTmsCronTasks,
    getActiveCronExecutions
};
