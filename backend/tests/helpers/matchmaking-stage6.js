import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { FoundationError } from '../../src/matchmaking/validation.js';
import {
  STAGE6_LIMITS,
  summarizeLatencyMs
} from './matchmaking-live.js';

export const EXPECTED_ACK_CODES = Object.freeze(new Set([
  'SKIP_COOLDOWN',
  'OWNERSHIP_CONFLICT',
  'ALREADY_MATCHED',
  'QUEUE_FULL',
  'RATE_LIMIT_EXCEEDED',
  'BUSY',
  'BLOCK_NOT_PERMITTED',
  'BLOCK_LIMIT_REACHED',
  'REPORT_NOT_PERMITTED'
]));

export function classifyAckOutcome(ack) {
  if (ack?.ok === true) {
    return {
      ok: true,
      kind: 'success',
      unexpected: false,
      code: ack.code || 'OK'
    };
  }
  const code = typeof ack?.code === 'string' && ack.code
    ? ack.code
    : (typeof ack?.error === 'string' && ack.error ? ack.error : 'UNKNOWN_FAILURE');
  if (typeof ack?.code === 'string' && EXPECTED_ACK_CODES.has(ack.code)) {
    return {
      ok: true,
      kind: 'expected_rejection',
      unexpected: false,
      code: ack.code
    };
  }
  return {
    ok: false,
    kind: 'unexpected_failure',
    unexpected: true,
    code
  };
}

/**
 * Enforces Step 1.7B Plan §E live Stage 6 abort thresholds across 10-second windows:
 * safety invariants, RSS bounds, 1-core CPU %, event-loop p95 delay, unexpected
 * failure rate (>2% at >=50 outcomes), >=5 DB timeouts/min, 3 slow 10s SQL p95 windows,
 * and 600s elapsed ceiling. Missing SQL windows preserve counter without resetting.
 */
export class Stage6AbortMonitor {
  constructor(limits = STAGE6_LIMITS) {
    this.limits = limits;
    this.slowSqlWindows = 0;
    this.windowsChecked = 0;
    this.lastAbortReason = null;
    this.lastSnapshot = null;
  }

  evaluate({
    nowMs = Date.now(),
    invariant = true,
    rssBytes = process.memoryUsage().rss,
    baselineRssBytes = null,
    cpuPercent = 0,
    loopP95Ms = 0,
    timeoutTimestamps = [],
    sqlWindowDurationsMs = null,
    windowDurationMs = this.limits.slowSqlWindowMs,
    windowCompleted = true,
    totalOutcomes = 0,
    unexpectedOutcomes = 0,
    elapsedMs = 0,
    workloadCeilingMs = this.limits.workloadDeadlineMs
  } = {}) {
    const timeoutsLastMinute = Array.isArray(timeoutTimestamps)
      ? timeoutTimestamps.filter(t => Number.isFinite(t) && t > nowMs - 60_000 && t <= nowMs).length
      : 0;

    let windowSqlP95Ms = null;
    const isQualifyingWindow = Boolean(
      windowCompleted &&
      Number.isFinite(windowDurationMs) &&
      windowDurationMs >= this.limits.slowSqlWindowMs
    );
    if (isQualifyingWindow && Array.isArray(sqlWindowDurationsMs) && sqlWindowDurationsMs.length > 0) {
      windowSqlP95Ms = summarizeLatencyMs(sqlWindowDurationsMs).p95;
      this.slowSqlWindows = windowSqlP95Ms > this.limits.slowSqlP95ThresholdMs
        ? this.slowSqlWindows + 1
        : 0;
    }

    const unexpectedRate = totalOutcomes > 0 ? unexpectedOutcomes / totalOutcomes : 0;
    this.windowsChecked++;
    this.lastSnapshot = {
      atMs: nowMs,
      rssBytes,
      baselineRssBytes,
      cpuPercent: Math.round((cpuPercent || 0) * 100) / 100,
      loopP95Ms: Math.round((loopP95Ms || 0) * 100) / 100,
      timeoutsLastMinute,
      windowSqlP95Ms,
      slowSqlWindows: this.slowSqlWindows,
      totalOutcomes,
      unexpectedOutcomes,
      unexpectedRate: Math.round(unexpectedRate * 10000) / 10000,
      elapsedMs: Math.round((elapsedMs || 0) * 100) / 100
    };

    let reason = null;
    if (!invariant) reason = 'STAGE6_ABORT_SAFETY_INVARIANT';
    else if (Number.isFinite(rssBytes) && rssBytes > this.limits.maxRssBytes) reason = 'STAGE6_ABORT_RSS_ABSOLUTE';
    else if (baselineRssBytes !== null && Number.isFinite(rssBytes) && (rssBytes - baselineRssBytes) > this.limits.maxRssGrowthBytes) reason = 'STAGE6_ABORT_RSS_GROWTH';
    else if (Number.isFinite(cpuPercent) && cpuPercent > this.limits.maxCpuPercent) reason = 'STAGE6_ABORT_CPU_LIMIT';
    else if (Number.isFinite(loopP95Ms) && loopP95Ms > this.limits.maxEventLoopP95Ms) reason = 'STAGE6_ABORT_EVENT_LOOP_DELAY';
    else if (totalOutcomes >= this.limits.minOutcomesForRateCheck && unexpectedRate > this.limits.maxUnexpectedOutcomeRate) reason = 'STAGE6_ABORT_UNEXPECTED_ERROR_RATE';
    else if (timeoutsLastMinute >= this.limits.maxTimeoutRatePerMin) reason = 'STAGE6_ABORT_DB_TIMEOUTS';
    else if (this.slowSqlWindows >= this.limits.maxSlowSqlWindows) reason = 'STAGE6_ABORT_SLOW_SQL_WINDOWS';
    else if (elapsedMs >= workloadCeilingMs) reason = 'STAGE6_ABORT_ELAPSED_DEADLINE';

    if (reason) this.lastAbortReason = reason;
    return reason;
  }
}

/**
 * Shared Stage 6 bounded 10-synthetic-student validation suite (`MM-PERF-001`):
 * ramp (<=10/s) -> 30s warmup -> 60s steady state -> 30s churn -> exact cleanup.
 * Virtual `clock` and `sampleOverrides` are prohibited when live TiDB mode is enabled.
 */
export async function runStage6Validation(h, options = {}) {
  const isLiveMode = process.env.CHATZY_MATCHMAKING_LIVE === '1' && process.env.CHATZY_MATCHMAKING_STAGE6_LIVE === '1';
  if (isLiveMode && (options.clock || options.sampleOverrides || options.injectFault || options.afterChurn)) {
    throw new FoundationError('STAGE6_CONFIGURATION_INVALID', 500);
  }
  if (h.stage !== 'stage6' || h.users.length < 1 || h.users.length > STAGE6_LIMITS.maxUsers) {
    throw new FoundationError('STAGE6_CONFIGURATION_INVALID', 500);
  }

  const realClock = {
    now: () => Date.now(),
    wait: ms => new Promise(resolve => {
      const t = setTimeout(resolve, Math.max(0, ms));
      t?.unref?.();
    })
  };
  const clock = options.clock || realClock;
  if (typeof clock.now !== 'function' || typeof clock.wait !== 'function') {
    throw new FoundationError('STAGE6_CONFIGURATION_INVALID', 500);
  }

  const rampIntervalMs = options.rampIntervalMs ?? (options.clock ? 110 : 1500);
  if (!Number.isFinite(rampIntervalMs) || rampIntervalMs < 100 || (1000 / rampIntervalMs) > STAGE6_LIMITS.maxRampPerSecond) {
    throw new FoundationError('STAGE6_CONFIGURATION_INVALID', 500);
  }

  const monitor = options.monitor || new Stage6AbortMonitor(STAGE6_LIMITS);
  const elHistogram = monitorEventLoopDelay({ resolution: 10 });
  elHistogram.enable();

  const isVirtualClock = Boolean(options.clock);
  const runStartClockMs = clock.now();
  let lastCpuUsage = process.cpuUsage();
  let lastCpuAtMs = performance.now();
  let windowStartClockMs = runStartClockMs;
  let lastCpuPercent = 0;
  let lastLoopP95Ms = 0;
  let windowStartSampleIndex = 0;
  let baselineRssBytes = null;
  let totalOutcomes = 0;
  let succeededOutcomes = 0;
  let expectedRejectionOutcomes = 0;
  let unexpectedOutcomes = 0;
  const expectedRejectionCodes = {};
  const unexpectedFailureCodes = {};
  const phaseDurationsMs = { ramp: 0, warmup: 0, steady: 0, churn: 0 };
  const activeClients = new Array(h.users.length).fill(null);
  let completedMonitorWindows = 0;

  const recordOutcome = classification => {
    totalOutcomes++;
    if (classification?.kind === 'success') {
      succeededOutcomes++;
      return;
    }
    if (classification?.kind === 'expected_rejection') {
      expectedRejectionOutcomes++;
      expectedRejectionCodes[classification.code] = (expectedRejectionCodes[classification.code] || 0) + 1;
      return;
    }
    if (classification === true) {
      succeededOutcomes++;
      return;
    }
    const failCode = typeof classification?.code === 'string' && classification.code
      ? classification.code
      : 'UNKNOWN_FAILURE';
    unexpectedOutcomes++;
    unexpectedFailureCodes[failCode] = (unexpectedFailureCodes[failCode] || 0) + 1;
  };

  const checkAbortWindow = (phaseName, { advanceMs = 0 } = {}) => {
    const nowMs = clock.now();
    const windowDurationMs = nowMs - windowStartClockMs;
    const wallNowMs = performance.now();
    const wallDeltaMs = wallNowMs - lastCpuAtMs;
    const windowCompleted = windowDurationMs >= STAGE6_LIMITS.slowSqlWindowMs;

    let windowSamples = null;
    if (windowCompleted) {
      const samples = h.sqlTimingSamples();
      windowSamples = samples.slice(windowStartSampleIndex).map(s => s.durationMs);
      windowStartSampleIndex = samples.length;
      windowStartClockMs = nowMs;
      completedMonitorWindows++;

      const cpuDelta = process.cpuUsage(lastCpuUsage);
      const denominatorMs = isVirtualClock
        ? Math.max(1, wallDeltaMs, windowDurationMs)
        : Math.max(1, wallDeltaMs);
      lastCpuPercent = ((cpuDelta.user + cpuDelta.system) / 1000 / denominatorMs) * 100;
      lastLoopP95Ms = Number.isFinite(elHistogram.percentile(95)) ? elHistogram.percentile(95) / 1e6 : 0;
      lastCpuUsage = process.cpuUsage();
      lastCpuAtMs = wallNowMs;
      elHistogram.reset();
    }

    const override = typeof options.sampleOverrides === 'function'
      ? options.sampleOverrides({
          phase: phaseName,
          windowsChecked: monitor.windowsChecked,
          completedWindows: completedMonitorWindows,
          windowCompleted,
          windowDurationMs,
          nowMs,
          elapsedMs: nowMs - runStartClockMs
        })
      : null;

    let invariant = true;
    try {
      h.assertInvariants();
    } catch {
      invariant = false;
    }

    const reason = monitor.evaluate({
      nowMs: override?.nowMs ?? nowMs,
      invariant: override?.invariant ?? invariant,
      rssBytes: override?.rssBytes ?? process.memoryUsage().rss,
      baselineRssBytes: override?.baselineRssBytes !== undefined ? override.baselineRssBytes : baselineRssBytes,
      cpuPercent: override?.cpuPercent ?? lastCpuPercent,
      loopP95Ms: override?.loopP95Ms ?? lastLoopP95Ms,
      timeoutTimestamps: override?.timeoutTimestamps ?? h.timeoutEvents().map(e => e.wallAt ?? e.at),
      sqlWindowDurationsMs: override?.sqlWindowDurationsMs !== undefined ? override.sqlWindowDurationsMs : windowSamples,
      windowDurationMs: override?.windowDurationMs ?? windowDurationMs,
      windowCompleted: override?.windowCompleted ?? windowCompleted,
      totalOutcomes: override?.totalOutcomes ?? totalOutcomes,
      unexpectedOutcomes: override?.unexpectedOutcomes ?? unexpectedOutcomes,
      elapsedMs: override?.elapsedMs ?? (nowMs - runStartClockMs + advanceMs)
    });
    if (reason) {
      throw new FoundationError(reason, 503, { phase: phaseName, snapshot: monitor.lastSnapshot });
    }
  };

  const advancePhaseWithMonitors = async (phaseName, targetMs, scheduledActions = []) => {
    const startMs = clock.now();
    const sorted = [...scheduledActions].sort((a, b) => a.atOffsetMs - b.atOffsetMs);
    let cursor = 0;
    let actionIdx = 0;
    while (cursor < targetMs) {
      const nextActionAt = actionIdx < sorted.length ? sorted[actionIdx].atOffsetMs : targetMs;
      const elapsedInOpenWindow = Math.max(0, clock.now() - windowStartClockMs);
      const msToNextWindow = Math.max(0, STAGE6_LIMITS.slowSqlWindowMs - elapsedInOpenWindow);
      const nextMonitorAt = cursor + msToNextWindow;
      const nextStop = Math.min(targetMs, nextActionAt, nextMonitorAt);
      if (nextStop > cursor) {
        await clock.wait(nextStop - cursor);
        cursor = nextStop;
      }
      while (actionIdx < sorted.length && cursor >= sorted[actionIdx].atOffsetMs) {
        await sorted[actionIdx].fn();
        actionIdx++;
      }
      if (clock.now() - windowStartClockMs >= STAGE6_LIMITS.slowSqlWindowMs) {
        checkAbortWindow(phaseName);
      }
    }
    phaseDurationsMs[phaseName] = Math.max(targetMs, clock.now() - startMs);
  };

  const emitChecked = async (clientIndex, event, payload = {}, timeoutMs = 12000) => {
    const conn = activeClients[clientIndex];
    if (!conn) throw new FoundationError('STAGE6_CLIENT_DISCONNECTED', 500);
    const ack = await h.emitAck(conn, event, payload, timeoutMs);
    const outcome = classifyAckOutcome(ack);
    recordOutcome(outcome);
    if (
      totalOutcomes >= STAGE6_LIMITS.minOutcomesForRateCheck &&
      (unexpectedOutcomes / totalOutcomes) > STAGE6_LIMITS.maxUnexpectedOutcomeRate
    ) {
      checkAbortWindow('outcome-rate');
    }
    return { ...ack, outcomeKind: outcome.kind };
  };

  const cancelIfSearchActive = async (clientIndex, joinAck) => {
    const searchId = joinAck?.snapshot?.search?.searchId;
    if (joinAck?.ok && searchId) {
      await emitChecked(clientIndex, 'match:cancel', { searchId }).catch(() => {});
    }
  };

  const pairMatchAndConfirm = async (idxA, idxB, label, { leaveWith = idxA, skipWith = null } = {}) => {
    const connA = activeClients[idxA];
    const connB = activeClients[idxB];
    const aFrom = connA.packets.length;
    const bFrom = connB.packets.length;
    const joinA = await emitChecked(idxA, 'match:join');
    if (!joinA.ok) {
      checkAbortWindow(`${label}-joinA`);
      return { matched: false, matchId: null };
    }
    const joinB = await emitChecked(idxB, 'match:join');
    if (!joinB.ok) {
      await cancelIfSearchActive(idxA, joinA);
      checkAbortWindow(`${label}-joinB`);
      return { matched: false, matchId: null };
    }

    const [foundA, foundB] = await Promise.all([
      h.waitForPacket(connA, p => p.event === 'match:found', 15000, aFrom, `${label}-foundA`),
      h.waitForPacket(connB, p => p.event === 'match:found', 15000, bFrom, `${label}-foundB`)
    ]);
    const matchId = foundA.payload.matchId;
    assert.equal(foundB.payload.matchId, matchId);
    recordOutcome(true);
    await h.waitUntil(() => h.runtime.engine.state.proof(matchId)?.persisted === true, 12000, 15, `${label}-published`);
    recordOutcome(true);

    if (skipWith !== null) {
      const skipAck = await emitChecked(skipWith, 'match:skip', { matchId });
      if (!skipAck.ok) {
        const fallbackLeave = skipWith === idxA ? idxB : idxA;
        await emitChecked(fallbackLeave, 'match:leave', { searchId: null, matchId });
        await h.waitUntil(() => !h.runtime.engine.state.active(matchId), 8000, 15, `${label}-fallback-left`);
        checkAbortWindow(`${label}-skip-fallback`);
        return { matched: true, skipped: false, matchId };
      }
      return { matched: true, skipped: true, matchId };
    }
    if (leaveWith !== null) {
      const leaveAck = await emitChecked(leaveWith, 'match:leave', { searchId: null, matchId });
      if (leaveAck.ok) {
        await h.waitUntil(() => !h.runtime.engine.state.active(matchId), 8000, 15, `${label}-left`);
        recordOutcome(true);
      } else {
        const partnerIdx = leaveWith === idxA ? idxB : idxA;
        await emitChecked(partnerIdx, 'match:leave', { searchId: null, matchId });
        await h.waitUntil(() => !h.runtime.engine.state.active(matchId), 8000, 15, `${label}-partner-left`);
      }
    }
    return { matched: true, skipped: false, matchId };
  };

  try {
    await h.seed();
    const started = await h.runtime.start();
    assert.equal(started.ready, true);
    assert.equal(started.availability, 'READY');
    await h.warmupPreparedStatements();

    // 1. Ramp phase (<= 10 users/sec, paced cleanly for admission limits)
    const rampStart = clock.now();
    for (let i = 0; i < h.users.length; i++) {
      if (i > 0) await clock.wait(rampIntervalMs);
      const conn = await h.connect({ tok: h.token(i, 0), timeoutMs: 12000, label: `stage6-u${i}` });
      recordOutcome(conn.ok ? { kind: 'success', code: 'CONNECT_OK' } : { kind: 'unexpected_failure', code: conn.diagnostic?.rejectionReason || 'CONNECT_FAILED' });
      assert.equal(conn.ok, true);
      activeClients[i] = conn;
      checkAbortWindow('ramp');
    }
    phaseDurationsMs.ramp = Math.max((h.users.length - 1) * rampIntervalMs, clock.now() - rampStart);

    // 2. Warmup phase (exact 30s)
    await advancePhaseWithMonitors('warmup', STAGE6_LIMITS.warmupMs, [
      {
        atOffsetMs: 5_000,
        fn: async () => {
          await pairMatchAndConfirm(0, 1, 'warmup-pair');
          const j2 = await emitChecked(2, 'match:join');
          if (j2.ok) {
            await emitChecked(2, 'match:cancel', { searchId: j2.snapshot.search.searchId });
          }
        }
      },
      {
        atOffsetMs: 29_500,
        fn: async () => {
          baselineRssBytes = process.memoryUsage().rss;
        }
      }
    ]);
    if (baselineRssBytes === null) baselineRssBytes = process.memoryUsage().rss;

    // 3. Steady-state phase (exact 60s) with cohorts, block exclusion, and optional fault hook
    let activeSteadyMatchId = null;
    await advancePhaseWithMonitors('steady', STAGE6_LIMITS.steadyMs, [
      {
        atOffsetMs: 5_000,
        fn: async () => {
          await pairMatchAndConfirm(3, 4, 'steady-pair-1');
        }
      },
      {
        atOffsetMs: 20_000,
        fn: async () => {
          const blockPair = await pairMatchAndConfirm(5, 6, 'steady-block-pair', { leaveWith: null });
          if (blockPair.matched) {
            activeSteadyMatchId = blockPair.matchId;
            const blk = await emitChecked(6, 'safety:block', { matchId: activeSteadyMatchId });
            if (blk.ok) {
              await h.waitUntil(() => !h.runtime.engine.state.active(activeSteadyMatchId), 8000, 15, 'steady-block-ended');
              recordOutcome(true);
            } else {
              await emitChecked(5, 'match:leave', { searchId: null, matchId: activeSteadyMatchId }).catch(() => {});
              await h.waitUntil(() => !h.runtime.engine.state.active(activeSteadyMatchId), 8000, 15, 'steady-block-cleanup');
            }
          }
          if (typeof options.injectFault === 'function') {
            await options.injectFault({ h, checkAbortWindow, emitChecked, activeClients });
          }
        }
      },
      {
        atOffsetMs: 35_000,
        fn: async () => {
          // Verify blocked pair stays QUEUED (zero illegal blocked match) and cancels cleanly.
          const b5 = await emitChecked(5, 'match:join');
          const b6 = await emitChecked(6, 'match:join');
          if (b5.ok && b6.ok) {
            await h.runtime.engine.step();
            assert.equal(h.runtime.engine.gauges().matches, 0);
            recordOutcome(true);
          }
          await cancelIfSearchActive(5, b5);
          await cancelIfSearchActive(6, b6);
        }
      },
      {
        atOffsetMs: 50_000,
        fn: async () => {
          await pairMatchAndConfirm(7, 8, 'steady-pair-2');
          const j9 = await emitChecked(9, 'match:join');
          await cancelIfSearchActive(9, j9);
        }
      }
    ]);

    // 4. Churn phase (exact 30s): skip, abrupt disconnect, reconnect, queued disconnect
    await advancePhaseWithMonitors('churn', STAGE6_LIMITS.churnMs, [
      {
        atOffsetMs: 5_000,
        fn: async () => {
          const skipRes = await pairMatchAndConfirm(0, 1, 'churn-skip-pair', { leaveWith: null, skipWith: 0 });
          if (skipRes.matched && skipRes.skipped) {
            const skipMatchId = skipRes.matchId;
            const rematchFrom0 = activeClients[0].packets.length;
            const rematchFrom2 = activeClients[2].packets.length;
            const m2 = await emitChecked(2, 'match:join');
            if (m2.ok) {
              const [rematch0, rematch2] = await Promise.all([
                h.waitForPacket(
                  activeClients[0],
                  p => p.event === 'match:found' && p.payload?.matchId !== skipMatchId,
                  15000,
                  rematchFrom0,
                  'churn-rematch-0'
                ),
                h.waitForPacket(
                  activeClients[2],
                  p => p.event === 'match:found' && p.payload?.matchId !== skipMatchId,
                  15000,
                  rematchFrom2,
                  'churn-rematch-2'
                )
              ]);
              const curMatchId = rematch0?.payload?.matchId;
              assert.ok(curMatchId);
              assert.equal(rematch2?.payload?.matchId, curMatchId);
              await h.waitUntil(() => h.runtime.engine.gauges().matches === 1, 8000, 15, 'churn-rematch-active');
              recordOutcome(true);
              await h.waitUntil(() => h.runtime.engine.state.proof(curMatchId)?.persisted === true, 12000, 15, 'churn-rematch-pub');
              const leaveRematch = await emitChecked(2, 'match:leave', { searchId: null, matchId: curMatchId });
              if (!leaveRematch.ok) {
                await emitChecked(0, 'match:leave', { searchId: null, matchId: curMatchId });
              }
              await h.waitUntil(() => h.runtime.engine.gauges().matches === 0, 8000, 15, 'churn-rematch-left');
              recordOutcome(true);
            } else {
              const search0 = h.runtime.engine.state.connection(`sock:${activeClients[0].client.id}`)?.search?.searchId;
              if (search0) {
                await emitChecked(0, 'match:cancel', { searchId: search0 }).catch(() => {});
              }
            }
          }
        }
      },
      {
        atOffsetMs: 18_000,
        fn: async () => {
          const j9c = await emitChecked(9, 'match:join');
          activeClients[9].client.disconnect();
          activeClients[9] = null;
          if (j9c.ok) {
            await h.waitUntil(() => h.runtime.engine.gauges().queued === 0, 8000, 15, 'churn-queued-disc');
            recordOutcome(true);
          }

          activeClients[1].client.disconnect();
          const re1 = await h.connect({ tok: h.token(1, 0), timeoutMs: 12000, label: 'stage6-u1-reconn' });
          recordOutcome(re1.ok ? { kind: 'success', code: 'CONNECT_OK' } : { kind: 'unexpected_failure', code: re1.diagnostic?.rejectionReason || 'CONNECT_FAILED' });
          assert.equal(re1.ok, true);
          activeClients[1] = re1;
        }
      }
    ]);

    if (typeof options.afterChurn === 'function') {
      await options.afterChurn({ h, checkAbortWindow, emitChecked, activeClients });
    }

    checkAbortWindow('final');
    h.assertInvariants();
    assert.equal(h.runtime.rooms.gauges().rooms, 0);
    assert.equal(h.runtime.engine.gauges().matches, 0);
    assert.equal(h.runtime.engine.gauges().queued, 0);
    assert.equal(h.runtime.coordinator.gauges().pendingOps, 0);
    assert.equal(h.runtime.fences.recoveryGauges().unknown, 0);
    assert.ok(h.writerStats().peakConcurrentWriters <= STAGE6_LIMITS.maxConcurrentWriters);

    const receipt = await h.cleanup();
    return {
      ...receipt,
      stage6Summary: {
        users: h.users.length,
        rampIntervalMs,
        phaseDurationsMs,
        baselineRssBytes,
        outcomes: {
          total: totalOutcomes,
          succeeded: succeededOutcomes,
          expectedRejections: expectedRejectionOutcomes,
          unexpected: unexpectedOutcomes,
          expectedCodes: expectedRejectionCodes,
          unexpectedCodes: unexpectedFailureCodes
        },
        abortMonitor: {
          windowsChecked: monitor.windowsChecked,
          completedWindows: completedMonitorWindows,
          slowSqlWindows: monitor.slowSqlWindows,
          lastAbortReason: monitor.lastAbortReason,
          lastSnapshot: monitor.lastSnapshot
        }
      }
    };
  } catch (error) {
    await h.cleanup().catch(() => {});
    throw error;
  } finally {
    try { elHistogram.disable(); } catch {}
    for (const c of activeClients) {
      try { c?.client?.disconnect?.(); } catch {}
    }
  }
}
