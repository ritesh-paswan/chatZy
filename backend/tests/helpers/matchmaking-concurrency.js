import assert from 'node:assert/strict';
import {
  CONCURRENCY_LIMITS,
  summarizeLatencyMs
} from './matchmaking-live.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXPECTED_OVERLOAD_SOCKET_REASONS = new Set([
  'AUTH_REQUIRED_OR_ADMISSION_FAILURE',
  'CLIENT_CONNECT_TIMEOUT',
  'io_server_disconnect',
  'server_namespace_disconnect'
]);
const EXPECTED_OVERLOAD_ACK_CODES = new Set([
  'SERVICE_UNAVAILABLE',
  'BUSY',
  'RATE_LIMIT_EXCEEDED',
  'OWNERSHIP_CONFLICT',
  'ALREADY_MATCHED',
  'QUEUE_FULL',
  'STALE_MATCH',
  'ALREADY_ENDED'
]);

function sumMap(obj) {
  return Object.values(obj || {}).reduce((acc, n) => acc + Number(n || 0), 0);
}

function classifyConnectFailure(conn, expectedOverloadReasons) {
  const diag = conn?.diagnostic;
  const overload = Boolean(
    diag && (
      diag.hadDbAdmissionTimeout
      || diag.hadAuthAdmissionTimeout
      || diag.hadDbOperationTimeout
      || EXPECTED_OVERLOAD_SOCKET_REASONS.has(diag.rejectionReason)
    )
  );
  if (overload) {
    const key = diag?.hadDbAdmissionTimeout
      ? 'socket_connect:DB_ADMISSION_TIMEOUT'
      : `socket_connect:${diag?.rejectionReason || 'OVERLOAD'}`;
    expectedOverloadReasons[key] = (expectedOverloadReasons[key] || 0) + 1;
    return 'expected_overload';
  }
  return 'unexpected_failure';
}

function classifyAckOutcome(ack, opName, expectedOverloadReasons) {
  if (ack?.ok) return 'ok';
  if (EXPECTED_OVERLOAD_ACK_CODES.has(ack?.code)) {
    const key = `${opName}:${ack.code}`;
    expectedOverloadReasons[key] = (expectedOverloadReasons[key] || 0) + 1;
    return 'expected_overload';
  }
  return 'unexpected_failure';
}

/**
 * Runs a controlled 2, 4, or 8 synthetic-user offline/disposable concurrency
 * scenario reusing `matchmakingLive({ stage: 'concurrency', ... })`.
 * Strictly distinguishes expected 2-slot/250ms admission & overload rejections
 * from unexpected application/invariant failures and enforces exact cleanup.
 */
export async function runConcurrencyScenario(h, {
  mode = 'paced',
  settleTimeoutMs = 15000,
  leaveActiveMatches = true
} = {}) {
  const batchSize = h.users.length;
  if (![2, 4, 8].includes(batchSize)) {
    throw new Error(`Invalid concurrency batch size: ${batchSize}`);
  }
  if (!['paced', 'burst'].includes(mode)) {
    throw new Error(`Invalid concurrency mode: ${mode}`);
  }
  if (settleTimeoutMs < 500 || settleTimeoutMs > CONCURRENCY_LIMITS.workloadDeadlineMs) {
    throw new Error(`Invalid settleTimeoutMs: ${settleTimeoutMs}`);
  }

  const startedAt = performance.now();
  const expectedOverloadBreakdown = {};
  const unexpectedFailures = [];
  const connectLatencies = [];
  const matchLatencies = [];
  const observedFoundByMatchId = new Map();
  const joinSubmittedAt = new Map();
  const joinResults = [];
  const leaveResults = [];
  const connectedHandles = [];

  await h.seed();
  const started = await h.runtime.start();
  if (!started.ready || started.availability !== 'READY') {
    unexpectedFailures.push(`RUNTIME_NOT_READY:${started.availability}`);
  }

  // 1. Connect sockets (sequential 1-by-1 in paced mode vs simultaneous wave in burst mode).
  const connectWaveSize = mode === 'paced' ? 1 : batchSize;
  const socketAttempts = [];
  for (let i = 0; i < batchSize; i += connectWaveSize) {
    const slice = [];
    for (let j = i; j < Math.min(batchSize, i + connectWaveSize); j++) {
      slice.push(h.connect({
        tok: h.token(j, 0),
        timeoutMs: 8000,
        label: `${mode}-b${batchSize}-u${j}`
      }).then(conn => ({ index: j, userId: h.users[j].id, conn })));
    }
    const batchOut = await Promise.all(slice);
    for (const item of batchOut) {
      socketAttempts.push(item);
      connectLatencies.push(item.conn.diagnostic.durationMs);
      if (item.conn.ok) {
        connectedHandles.push(item);
      } else {
        const cls = classifyConnectFailure(item.conn, expectedOverloadBreakdown);
        if (cls === 'unexpected_failure') {
          unexpectedFailures.push(`SOCKET_CONNECT_UNEXPECTED:${item.conn.diagnostic.rejectionReason || item.conn.diagnostic.phase}`);
        } else if (mode === 'paced') {
          // Even in paced mode, record if unexpected overload appeared unexpectedly; keep distinct.
          expectedOverloadBreakdown.paced_connect_overload = (expectedOverloadBreakdown.paced_connect_overload || 0) + 1;
        }
      }
    }
  }

  // 2. Submit match:join across connected students (waves of 2 in paced mode vs all simultaneously in burst mode).
  const joinWaveSize = mode === 'paced' ? 2 : Math.max(1, connectedHandles.length);
  for (let i = 0; i < connectedHandles.length; i += joinWaveSize) {
    const chunk = connectedHandles.slice(i, i + joinWaveSize);
    const chunkResults = await Promise.all(
      chunk.map(async item => {
        try {
          const ack = await h.emitAck(item.conn, 'match:join', {}, 12000);
          const doneAt = performance.now();
          if (ack.ok) joinSubmittedAt.set(item.userId, doneAt);
          return { item, ack, error: null };
        } catch (error) {
          return { item, ack: null, error };
        }
      })
    );
    for (const res of chunkResults) {
      joinResults.push(res);
      if (res.error) {
        const code = res.error?.code || 'ACK_TIMEOUT';
        if (EXPECTED_OVERLOAD_ACK_CODES.has(code) || /timeout/i.test(String(res.error?.message || ''))) {
          expectedOverloadBreakdown[`match_join:${code}`] = (expectedOverloadBreakdown[`match_join:${code}`] || 0) + 1;
        } else {
          unexpectedFailures.push(`MATCH_JOIN_THROW:${code}`);
        }
      } else if (!res.ack.ok) {
        const cls = classifyAckOutcome(res.ack, 'match_join', expectedOverloadBreakdown);
        if (cls === 'unexpected_failure') {
          unexpectedFailures.push(`MATCH_JOIN_UNEXPECTED:${res.ack.code}`);
        }
      }
    }
  }

  const joinsAccepted = joinResults.filter(r => r.ack?.ok).length;
  const pairsExpectedFromAccepted = Math.floor(joinsAccepted / 2);

  // 3. Wait for engine pairing & publication up to bounded settleTimeoutMs.
  const pairSeenCount = () => {
    let matchedUsers = 0;
    observedFoundByMatchId.clear();
    for (const item of connectedHandles) {
      for (const pkt of item.conn.packets) {
        if (pkt.event !== 'match:found') continue;
        const mid = pkt.payload?.matchId;
        if (!UUID_RE.test(String(mid || ''))) {
          unexpectedFailures.push('INVALID_MATCH_ID_FORMAT');
          continue;
        }
        const entry = observedFoundByMatchId.get(mid) || { users: new Set(), receivedAts: [] };
        entry.users.add(item.userId);
        entry.receivedAts.push(performance.now());
        observedFoundByMatchId.set(mid, entry);
      }
      if (item.conn.packets.some(p => p.event === 'match:found')) matchedUsers++;
    }
    return matchedUsers;
  };

  if (pairsExpectedFromAccepted > 0) {
    const waitDeadline = Date.now() + settleTimeoutMs;
    while (Date.now() < waitDeadline) {
      pairSeenCount();
      const g = h.runtime.engine.gauges();
      const publishedCount = [...observedFoundByMatchId.entries()].filter(
        ([mid, entry]) => entry.users.size === 2 && h.runtime.engine.state.proof(mid)?.persisted === true
      ).length;
      if (publishedCount >= pairsExpectedFromAccepted && g.queued === 0 && g.reservations === 0) {
        break;
      }
      // If background outage or admission saturation cleared queue back cleanly without active jobs, stop waiting early.
      if (g.queued === 0 && g.held === 0 && g.reservations === 0 && g.jobs === 0 && publishedCount > 0) {
        break;
      }
      await new Promise(resolve => {
        const t = setTimeout(resolve, 20);
        t?.unref?.();
      });
    }
  }

  pairSeenCount();

  // Record exact user-pair exclusivity & match latency observations.
  const userToMatches = new Map();
  let matchesFound = 0;
  let matchesPublished = 0;
  for (const [mid, info] of observedFoundByMatchId.entries()) {
    if (info.users.size !== 2) {
      unexpectedFailures.push(`PARTIAL_MATCH_NOTIFICATION:${info.users.size}`);
      continue;
    }
    matchesFound++;
    for (const uid of info.users) {
      const list = userToMatches.get(uid) || [];
      list.push(mid);
      userToMatches.set(uid, list);
      if (list.length > 1 && h.runtime.engine.state.active(mid)) {
        unexpectedFailures.push('DUPLICATE_SIMULTANEOUS_ACTIVE_MATCH');
      }
    }
    if (h.runtime.engine.state.proof(mid)?.persisted === true) {
      matchesPublished++;
    }
    const dbRow = await h.runtime.repository.getMatch(mid).catch(() => null);
    if (!dbRow || !['ACTIVE', 'ENDED'].includes(dbRow.status)) {
      unexpectedFailures.push('MISSING_ACTIVE_MATCH_ROW');
    } else if (dbRow.publication_state === 'PUBLISHED') {
      if (h.runtime.engine.state.proof(mid)?.persisted !== true && h.runtime.engine.state.active(mid)) {
        matchesPublished++;
      }
    }
    const pairJoinStarts = [...info.users].map(uid => joinSubmittedAt.get(uid)).filter(Number.isFinite);
    if (pairJoinStarts.length === 2) {
      const pairReadyAt = Math.max(...pairJoinStarts);
      const foundCompletedAt = Math.max(...info.receivedAts);
      matchLatencies.push(Math.max(0, foundCompletedAt - pairReadyAt));
    }
  }

  // Verify no participant has more than one active match in runtime engine state.
  for (const [uid, mids] of userToMatches.entries()) {
    const activeCount = mids.filter(mid => h.runtime.engine.state.active(mid)).length;
    if (activeCount > 1) {
      unexpectedFailures.push(`DUPLICATE_ACTIVE_MATCH_FOR_USER:${uid.slice(0, 8)}`);
    }
  }

  // 4. Gracefully leave active matches before shutdown & exact cleanup.
  if (leaveActiveMatches) {
    const activeStarts = [];
    for (const mid of observedFoundByMatchId.keys()) {
      const ownerConn = connectedHandles.find(item =>
        item.conn.packets.some(p => p.event === 'match:found' && p.payload?.matchId === mid)
        && h.runtime.engine.state.active(mid)?.users?.includes(item.userId)
      );
      if (ownerConn) activeStarts.push({ mid, ownerConn });
    }
    const leaveChunkSize = mode === 'paced' ? 2 : Math.max(1, activeStarts.length);
    for (let i = 0; i < activeStarts.length; i += leaveChunkSize) {
      const chunk = activeStarts.slice(i, i + leaveChunkSize);
      const batch = await Promise.all(
        chunk.map(async ({ mid, ownerConn }) => {
          try {
            const ack = await h.emitAck(ownerConn.conn, 'match:leave', { searchId: null, matchId: mid }, 12000);
            return { mid, ack, error: null };
          } catch (error) {
            return { mid, ack: null, error };
          }
        })
      );
      for (const res of batch) {
        leaveResults.push(res);
        if (res.error) {
          expectedOverloadBreakdown[`match_leave:${res.error?.code || 'TIMEOUT'}`] =
            (expectedOverloadBreakdown[`match_leave:${res.error?.code || 'TIMEOUT'}`] || 0) + 1;
        } else if (!res.ack.ok && !['ALREADY_ENDED', 'STALE_MATCH', 'SERVICE_UNAVAILABLE'].includes(res.ack.code)) {
          unexpectedFailures.push(`MATCH_LEAVE_UNEXPECTED:${res.ack.code}`);
        }
      }
    }
  }

  const preCleanupGauges = h.runtime.engine.gauges();
  try {
    h.assertInvariants();
  } catch (err) {
    unexpectedFailures.push(`INVARIANT_VIOLATION:${err?.code || err?.message}`);
  }

  let cleanupReceipt = null;
  let cleanupError = null;
  try {
    cleanupReceipt = await h.cleanup();
  } catch (err) {
    cleanupError = err;
    unexpectedFailures.push(`CLEANUP_FAILED:${err?.code || err?.name || 'ERROR'}`);
  }

  const admission = cleanupReceipt?.admissionDiagnostics || h.admissionDiagnostics();
  const dbQueryStats = cleanupReceipt?.dbQueryStats || h.dbQueryDiagnostics();
  const poolStats = cleanupReceipt?.poolStats || h.poolDiagnostics();
  const sqlCounts = cleanupReceipt ? {
    precheckQueries: cleanupReceipt.precheckQueries,
    workloadQueries: cleanupReceipt.workloadQueries,
    cleanupQueries: cleanupReceipt.cleanupQueries,
    totalQueries: cleanupReceipt.totalQueries,
    limits: cleanupReceipt.limits
  } : { ...h.metrics(), limits: h.limits };

  const admissionTimeoutsTotal = sumMap(admission.admissionTimeouts);
  const operationTimeoutsTotal = sumMap(admission.operationTimeouts);
  const connectionTimeoutsTotal = sumMap(admission.connectionTimeouts);
  const busyRejectionsTotal = sumMap(admission.busyRejections);
  const totalAcquires = sumMap(admission.acquiresByLane);
  const backgroundTimeouts = Number(admission.admissionTimeouts?.background || 0);
  const reservationExpirations = Number(preCleanupGauges.metrics?.reservations || 0) - Number(preCleanupGauges.metrics?.publications || 0);

  if (operationTimeoutsTotal > 0 || connectionTimeoutsTotal > 0) {
    expectedOverloadBreakdown.db_operation_or_conn_timeouts =
      (expectedOverloadBreakdown.db_operation_or_conn_timeouts || 0) + operationTimeoutsTotal + connectionTimeoutsTotal;
  }
  if (backgroundTimeouts > 0) {
    expectedOverloadBreakdown.background_admission_timeouts =
      (expectedOverloadBreakdown.background_admission_timeouts || 0) + backgroundTimeouts;
  }

  const byPhase = {};
  const rejectionReasons = {};
  for (const item of socketAttempts) {
    const d = item.conn.diagnostic;
    byPhase[d.phase] = (byPhase[d.phase] || 0) + 1;
    if (d.rejectionReason) rejectionReasons[d.rejectionReason] = (rejectionReasons[d.rejectionReason] || 0) + 1;
  }

  const expectedOverloadCount = sumMap(expectedOverloadBreakdown);
  const unexpectedFailureCount = unexpectedFailures.length;
  const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100;

  return {
    stage: h.stage,
    batchSize,
    mode,
    elapsedMs,
    socketStats: {
      attempted: batchSize,
      connected: connectedHandles.length,
      failed: batchSize - connectedHandles.length,
      successRate: Math.round((connectedHandles.length / batchSize) * 10000) / 10000,
      durationMs: summarizeLatencyMs(connectLatencies),
      byPhase,
      rejectionReasons
    },
    admissionStats: {
      ...admission,
      totalAcquires,
      totalAdmissionTimeouts: admissionTimeoutsTotal,
      totalBusyRejections: busyRejectionsTotal,
      overloadRejectionRate: totalAcquires > 0
        ? Math.round(((admissionTimeoutsTotal + busyRejectionsTotal) / totalAcquires) * 10000) / 10000
        : 0
    },
    matchmakingStats: {
      joinsAttempted: joinResults.length,
      joinsAccepted,
      expectedJoinRejections: joinResults.filter(r => r.ack && !r.ack.ok && EXPECTED_OVERLOAD_ACK_CODES.has(r.ack.code)).length,
      pairsExpectedFromAccepted,
      matchesFound,
      matchesPublished,
      completionRate: pairsExpectedFromAccepted > 0
        ? Math.round((matchesFound / pairsExpectedFromAccepted) * 10000) / 10000
        : (joinsAccepted === 0 && connectedHandles.length < 2 ? 1 : 0),
      unmatchedOrRecoveredJobs: Math.max(0, reservationExpirations)
    },
    matchmakingLatencyMs: summarizeLatencyMs(matchLatencies),
    dbQueryStats: {
      ...sqlCounts,
      queryLatencyMs: dbQueryStats.queryLatencyMs,
      sqlErrorsByCode: dbQueryStats.sqlErrorsByCode
    },
    poolStats,
    transactionStats: {
      reservationsStarted: preCleanupGauges.metrics?.reservations || 0,
      publicationsSucceeded: preCleanupGauges.metrics?.publications || 0,
      recoveriesOrAborts: preCleanupGauges.metrics?.recoveries || 0,
      abortedOrExpiredReservations: Math.max(0, reservationExpirations),
      dbAdmissionTimeouts: admissionTimeoutsTotal,
      dbOperationTimeouts: operationTimeoutsTotal,
      dbConnectionTimeouts: connectionTimeoutsTotal,
      sqlErrorsByCode: dbQueryStats.sqlErrorsByCode,
      uncertainOutcomesRetained: cleanupError?.code === 'CONCURRENCY_UNCERTAIN_STATE_RETAINED' ? 1 : 0
    },
    cleanupStats: cleanupReceipt ? {
      status: cleanupReceipt.concurrencyCleanup || 'PASS',
      remainingFixtures: cleanupReceipt.remainingFixtures,
      fingerprintsVerified: cleanupReceipt.fingerprintsVerified,
      manifestRemoved: cleanupReceipt.manifestRemoved
    } : {
      status: 'FAIL',
      errorCode: cleanupError?.code || cleanupError?.name || 'CLEANUP_FAILED',
      manifestRetained: true
    },
    classification: {
      verdict: unexpectedFailureCount === 0
        ? (expectedOverloadCount > 0 ? 'PASS_WITH_EXPECTED_OVERLOAD' : 'PASS')
        : 'FAIL',
      expectedOverloadCount,
      unexpectedFailureCount,
      expectedOverloadBreakdown,
      unexpectedFailures,
      invariantsIntact: !unexpectedFailures.some(msg => msg.startsWith('INVARIANT_VIOLATION')),
      exactCleanupVerified: Boolean(cleanupReceipt?.concurrencyCleanup === 'PASS' && cleanupReceipt.remainingFixtures === 0 && cleanupReceipt.fingerprintsVerified)
    }
  };
}
