import { safeErrorCode } from '../http-errors.js';

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_BATCH_LIMIT = 25;
const DEFAULT_ESCALATION_LIMIT = 25;

function validateBoundedInt(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function addErrorCode(set, error) {
  const code = safeErrorCode(error);
  if (set.size < 16) set.add(code);
  return code;
}

/**
 * Create a bounded, non-overlapping background retention & escalation worker backed by
 * MatchmakingRepository and its protected DatabaseAdmission background lane.
 * Never imports side effects, executes timers automatically on module load, or logs PII.
 */
export function createRetentionWorker({
  repository,
  intervalMs = DEFAULT_INTERVAL_MS,
  batchLimit = DEFAULT_BATCH_LIMIT,
  escalationLimit = DEFAULT_ESCALATION_LIMIT,
  runOnStart = false,
  isDraining = () => false,
  now = () => (typeof repository?.monotonicNow === 'function' ? repository.monotonicNow() : performance.now()),
  timers = repository?.timers ?? { setTimeout, clearTimeout },
  logger = console
} = {}) {
  if (!repository
    || typeof repository.retentionCandidates !== 'function'
    || typeof repository.escalationCandidates !== 'function'
    || typeof repository.purgeRetention !== 'function'
    || typeof repository.otpRetentionCandidates !== 'function'
    || typeof repository.purgeExpiredOtps !== 'function'
    || typeof repository.sessionRetentionCandidates !== 'function'
    || typeof repository.purgeExpiredSessions !== 'function') {
    throw new Error('createRetentionWorker requires a complete MatchmakingRepository.');
  }
  if (typeof isDraining !== 'function' || typeof now !== 'function') {
    throw new Error('createRetentionWorker requires callable clock and draining guards.');
  }
  if (!timers || typeof timers.setTimeout !== 'function' || typeof timers.clearTimeout !== 'function') {
    throw new Error('createRetentionWorker requires setTimeout and clearTimeout timers.');
  }

  const cleanIntervalMs = validateBoundedInt(intervalMs, 'intervalMs', 50, 24 * 60 * 60 * 1000);
  const cleanBatchLimit = validateBoundedInt(batchLimit, 'batchLimit', 1, 100);
  const cleanEscalationLimit = validateBoundedInt(escalationLimit, 'escalationLimit', 1, 100);

  let started = false;
  let closed = false;
  let timerHandle = null;
  let activePromise = null;
  let totalRuns = 0;
  let totalSkipped = 0;
  let totalDeletedReports = 0;
  let totalDeletedMatches = 0;
  let totalDeletedOtps = 0;
  let totalDeletedSessions = 0;
  let totalFailures = 0;
  let lastRunAt = null;
  let lastSummary = null;

  const shouldStop = () => closed || Boolean(isDraining());

  function clearScheduledTimer() {
    if (timerHandle !== null) {
      timers.clearTimeout(timerHandle);
      timerHandle = null;
    }
  }

  function scheduleNext() {
    if (!started || shouldStop() || timerHandle !== null) return;
    timerHandle = timers.setTimeout(() => {
      timerHandle = null;
      if (!started || shouldStop()) return;
      void runOnce({ trigger: 'scheduled' }).finally(() => {
        if (started && !shouldStop()) scheduleNext();
      });
    }, cleanIntervalMs);
    timerHandle?.unref?.();
  }

  async function purgeIndividually(ids, execFn, resultKey, errorCodes) {
    let deleted = 0;
    let failed = 0;
    let abortedForShutdown = false;
    for (const id of ids) {
      if (shouldStop()) {
        abortedForShutdown = true;
        break;
      }
      try {
        const res = await execFn(id);
        deleted += Number(res?.[resultKey] ?? 0);
      } catch (error) {
        failed++;
        addErrorCode(errorCodes, error);
      }
    }
    return { deleted, failed, abortedForShutdown };
  }

  async function runOnce({ trigger = 'manual' } = {}) {
    if (shouldStop()) {
      totalSkipped++;
      return Object.freeze({
        ran: false,
        skipped: true,
        reason: 'shutdown',
        trigger,
        abortedForShutdown: true,
        deletedReports: 0,
        deletedMatches: 0,
        deletedOtps: 0,
        deletedSessions: 0,
        escalations: { checked: false, overdueCount: 0, retentionReviewRequiredCount: 0 },
        failedOperations: 0,
        errorCodes: Object.freeze([])
      });
    }
    if (activePromise) {
      totalSkipped++;
      return Object.freeze({
        ran: false,
        skipped: true,
        reason: 'already_running',
        trigger,
        abortedForShutdown: false,
        deletedReports: 0,
        deletedMatches: 0,
        deletedOtps: 0,
        deletedSessions: 0,
        escalations: { checked: false, overdueCount: 0, retentionReviewRequiredCount: 0 },
        failedOperations: 0,
        errorCodes: Object.freeze([])
      });
    }

    const work = (async () => {
      const startedAt = now();
      const errorCodes = new Set();
      let deletedReports = 0;
      let deletedMatches = 0;
      let deletedOtps = 0;
      let deletedSessions = 0;
      let failedOperations = 0;
      let abortedForShutdown = false;
      const escalations = {
        checked: false,
        overdueCount: 0,
        retentionReviewRequiredCount: 0
      };

      // 1. Matches and terminal user_reports retention (30d matches / 90d resolved or dismissed reports).
      if (!shouldStop()) {
        try {
          const candidates = await repository.retentionCandidates(cleanBatchLimit);
          if (!shouldStop()) {
            const reportStep = await purgeIndividually(
              candidates.reportIds || [],
              reportId => repository.purgeRetention({ reportIds: [reportId], matchIds: [] }),
              'deletedReports',
              errorCodes
            );
            deletedReports += reportStep.deleted;
            failedOperations += reportStep.failed;
            if (reportStep.abortedForShutdown) abortedForShutdown = true;
          } else {
            abortedForShutdown = true;
          }
          if (!shouldStop()) {
            const matchStep = await purgeIndividually(
              candidates.matchIds || [],
              matchId => repository.purgeRetention({ reportIds: [], matchIds: [matchId] }),
              'deletedMatches',
              errorCodes
            );
            deletedMatches += matchStep.deleted;
            failedOperations += matchStep.failed;
            if (matchStep.abortedForShutdown) abortedForShutdown = true;
          } else {
            abortedForShutdown = true;
          }
        } catch (error) {
          failedOperations++;
          addErrorCode(errorCodes, error);
        }
      } else {
        abortedForShutdown = true;
      }

      // 2. Expired verification OTPs whose code expiry and rate-limit window/cooldown have passed.
      if (!abortedForShutdown && !shouldStop()) {
        try {
          const emails = await repository.otpRetentionCandidates(cleanBatchLimit);
          if (!shouldStop()) {
            const otpStep = await purgeIndividually(
              emails,
              email => repository.purgeExpiredOtps({ emails: [email] }),
              'deletedOtps',
              errorCodes
            );
            deletedOtps += otpStep.deleted;
            failedOperations += otpStep.failed;
            if (otpStep.abortedForShutdown) abortedForShutdown = true;
          } else {
            abortedForShutdown = true;
          }
        } catch (error) {
          failedOperations++;
          addErrorCode(errorCodes, error);
        }
      }

      // 3. Expired auth_sessions (includes revoked sessions once expires_at <= now via idx_auth_sessions_expiry).
      if (!abortedForShutdown && !shouldStop()) {
        try {
          const sessionIds = await repository.sessionRetentionCandidates(cleanBatchLimit);
          if (!shouldStop()) {
            const sessStep = await purgeIndividually(
              sessionIds,
              sessionId => repository.purgeExpiredSessions({ sessionIds: [sessionId] }),
              'deletedSessions',
              errorCodes
            );
            deletedSessions += sessStep.deleted;
            failedOperations += sessStep.failed;
            if (sessStep.abortedForShutdown) abortedForShutdown = true;
          } else {
            abortedForShutdown = true;
          }
        } catch (error) {
          failedOperations++;
          addErrorCode(errorCodes, error);
        }
      }

      // 4. Bounded moderation escalation projection (counts only; never logs report IDs, actors, or categories).
      if (!abortedForShutdown && !shouldStop()) {
        try {
          const items = await repository.escalationCandidates(cleanEscalationLimit);
          escalations.checked = true;
          for (const item of items) {
            if (item?.escalation === 'RETENTION_REVIEW_REQUIRED') escalations.retentionReviewRequiredCount++;
            else escalations.overdueCount++;
          }
        } catch (error) {
          failedOperations++;
          addErrorCode(errorCodes, error);
        }
      }

      totalRuns++;
      totalDeletedReports += deletedReports;
      totalDeletedMatches += deletedMatches;
      totalDeletedOtps += deletedOtps;
      totalDeletedSessions += deletedSessions;
      totalFailures += failedOperations;
      lastRunAt = startedAt;

      const summary = Object.freeze({
        ran: true,
        skipped: false,
        reason: null,
        trigger,
        abortedForShutdown,
        durationMs: Math.max(0, now() - startedAt),
        deletedReports,
        deletedMatches,
        deletedOtps,
        deletedSessions,
        escalations: Object.freeze({ ...escalations }),
        failedOperations,
        errorCodes: Object.freeze([...errorCodes])
      });
      lastSummary = summary;

      // Structured non-PII logging: strictly numeric counters and allowlisted safe codes only.
      if (failedOperations > 0) {
        logger?.warn?.('Retention cleanup cycle completed with errors', {
          trigger,
          deletedReports,
          deletedMatches,
          deletedOtps,
          deletedSessions,
          failedOperations,
          errorCodes: summary.errorCodes
        });
      } else if (
        deletedReports > 0 || deletedMatches > 0 || deletedOtps > 0 || deletedSessions > 0
        || escalations.overdueCount > 0 || escalations.retentionReviewRequiredCount > 0
      ) {
        logger?.info?.('Retention cleanup cycle completed', {
          trigger,
          deletedReports,
          deletedMatches,
          deletedOtps,
          deletedSessions,
          overdueEscalations: escalations.overdueCount,
          retentionReviewRequired: escalations.retentionReviewRequiredCount
        });
      }

      return summary;
    })();

    activePromise = work;
    try {
      return await work;
    } finally {
      if (activePromise === work) activePromise = null;
    }
  }

  function start() {
    if (shouldStop()) return false;
    if (started) return true;
    started = true;
    if (runOnStart) {
      void runOnce({ trigger: 'startup' }).finally(() => {
        if (started && !shouldStop()) scheduleNext();
      });
    } else {
      scheduleNext();
    }
    return true;
  }

  function beginShutdown() {
    closed = true;
    started = false;
    clearScheduledTimer();
  }

  async function shutdown({ deadline = now() + 5000 } = {}) {
    beginShutdown();
    if (!activePromise) {
      return Object.freeze({ drained: true, timedOut: false, running: false });
    }
    const remaining = Math.max(0, deadline - now());
    if (remaining <= 0) {
      return Object.freeze({ drained: !activePromise, timedOut: Boolean(activePromise), running: Boolean(activePromise) });
    }
    let settled = false;
    let timer = null;
    const tracked = activePromise.then(() => { settled = true; return false; }, () => { settled = true; return false; });
    const timed = new Promise(resolve => {
      timer = timers.setTimeout(() => {
        resolve(!settled);
      }, remaining);
      timer?.unref?.();
    });
    const timedOut = await Promise.race([tracked, timed]).finally(() => {
      if (timer !== null) timers.clearTimeout(timer);
    });
    return Object.freeze({
      drained: !activePromise,
      timedOut: Boolean(timedOut && activePromise),
      running: Boolean(activePromise)
    });
  }

  function gauges() {
    return {
      started,
      closed,
      timerActive: Number(timerHandle !== null),
      running: Number(activePromise !== null),
      runs: totalRuns,
      skipped: totalSkipped,
      deletedReports: totalDeletedReports,
      deletedMatches: totalDeletedMatches,
      deletedOtps: totalDeletedOtps,
      deletedSessions: totalDeletedSessions,
      failures: totalFailures,
      lastRunAt
    };
  }

  return Object.freeze({
    start,
    runOnce,
    beginShutdown,
    shutdown,
    gauges,
    lastSummary: () => lastSummary
  });
}
