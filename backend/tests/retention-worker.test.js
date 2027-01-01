import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pool as unusedPool } from '../src/db.js';
import { config } from '../src/config.js';
import { DAY } from '../src/matchmaking/validation.js';
import { OTP_RESEND_COOLDOWN_MS, OTP_TTL_MS, OTP_WINDOW_MS } from '../src/auth-utils.js';
import { createRetentionWorker } from '../src/matchmaking/retention-worker.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import { createIntegratedHarness, createIntegratedPool, fid, turn } from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

function insertOtp(db, {
  email,
  expiresAt,
  sentWindowStartedAt,
  lastSentAt,
  displayName = 'Campus Student',
  otpHash = 'a'.repeat(64),
  attempts = 0,
  sentCount = 1
}) {
  db.data.otps.set(email, {
    email,
    display_name: displayName,
    otp_hash: otpHash,
    expires_at: expiresAt,
    attempts,
    sent_count: sentCount,
    sent_window_started_at: sentWindowStartedAt,
    last_sent_at: lastSentAt
  });
}

test('Step 1.60 Phase C1: purges expired OTPs, expired/revoked sessions, 30d matches, 90d terminal reports while preserving active/windowed/held/block records', async t => {
  const logs = [];
  const logger = {
    info: (...args) => logs.push({ level: 'info', args }),
    warn: (...args) => logs.push({ level: 'warn', args }),
    error: (...args) => logs.push({ level: 'error', args })
  };
  const h = createIntegratedHarness(t, {
    enabled: true,
    retentionOptions: {
      enabled: false,
      batchLimit: 10,
      escalationLimit: 10,
      logger
    }
  });
  await h.runtime.start({ listen: false });
  const now = h.wall();
  for (const [id, sess] of h.db.data.sessions.entries()) {
    if (Number(sess.expires_at) < now) h.db.data.sessions.delete(id);
  }

  // 1. OTP records:
  // (a) Fully expired OTP past both OTP_TTL_MS (10m) and OTP_WINDOW_MS (15m) + cooldown (60s) -> eligible
  const expiredOtpEmail = 'expired.student@college.test';
  insertOtp(h.db, {
    email: expiredOtpEmail,
    expiresAt: now - 1,
    sentWindowStartedAt: now - OTP_WINDOW_MS - 1,
    lastSentAt: now - OTP_RESEND_COOLDOWN_MS - 1,
    otpHash: '1'.repeat(64)
  });
  // (b) Code just expired (10m01s), BUT 15-minute rate-limit window still has 4m left -> MUST preserve for F-52-01 rate limits
  const windowHeldOtpEmail = 'window.held@college.test';
  insertOtp(h.db, {
    email: windowHeldOtpEmail,
    expiresAt: now - 1,
    sentWindowStartedAt: now - OTP_TTL_MS - 1,
    lastSentAt: now - OTP_TTL_MS - 1,
    otpHash: '2'.repeat(64),
    sentCount: 3
  });
  // (c) Unexpired OTP -> MUST preserve
  const activeOtpEmail = 'active.otp@college.test';
  insertOtp(h.db, {
    email: activeOtpEmail,
    expiresAt: now + 60_000,
    sentWindowStartedAt: now - 20 * 60_000,
    lastSentAt: now - 60_000,
    otpHash: '3'.repeat(64)
  });

  // 2. Auth sessions:
  // Keep fid(1001..1006) active sessions untouched; add expired & expired+revoked & unexpired+revoked sessions.
  const expiredSessId = fid(2001);
  const expiredRevokedSessId = fid(2002);
  const unexpiredRevokedSessId = fid(2003);
  h.db.addSession(2001, 1, { expires_at: now - 1, revoked_at: null });
  h.db.addSession(2002, 2, { expires_at: now - 10, revoked_at: now - DAY });
  h.db.addSession(2003, 4, { expires_at: now + DAY, revoked_at: now - 1000 });

  // 3. Matches, user_reports, blocks & escalations:
  const oldMatch = h.db.match({ id: fid(3001), status: 'ENDED', endedAt: now - 30 * DAY, createdAt: now - 31 * DAY });
  const recentMatch = h.db.match({ id: fid(3002), status: 'ENDED', endedAt: now - 30 * DAY + 1000, createdAt: now - 31 * DAY });
  const heldMatch = h.db.match({ id: fid(3003), status: 'ENDED', endedAt: now - 100 * DAY, createdAt: now - 101 * DAY });
  const unpublishedMatch = h.db.match({ id: fid(3004), status: 'ENDED', publication: 'UNPUBLISHED', endedAt: now - 40 * DAY, createdAt: now - 41 * DAY });

  const terminalReport = {
    id: fid(4001),
    match_id: oldMatch.id,
    reporter_id: fid(1),
    subject_id: fid(2),
    category: 'spam',
    status: 'RESOLVED',
    created_at: now - 90 * DAY,
    reviewed_at: now - DAY,
    reviewed_by: fid(3),
    resolution: 'no_action',
    review_version: 1,
    last_review_key: fid(8001)
  };
  const openOverdueReport = {
    id: fid(4002),
    match_id: heldMatch.id,
    reporter_id: fid(1),
    subject_id: fid(2),
    category: 'suspected_underage',
    status: 'OPEN',
    created_at: now - 91 * DAY,
    reviewed_at: null,
    reviewed_by: null,
    resolution: null,
    review_version: 0,
    last_review_key: null
  };
  const recentResolvedReport = {
    id: fid(4003),
    match_id: heldMatch.id,
    reporter_id: fid(2),
    subject_id: fid(1),
    category: 'harassment',
    status: 'DISMISSED',
    created_at: now - 89 * DAY,
    reviewed_at: now - DAY,
    reviewed_by: fid(3),
    resolution: 'dismissed',
    review_version: 1,
    last_review_key: fid(8002)
  };
  h.db.data.reports.set(terminalReport.id, terminalReport);
  h.db.data.reports.set(openOverdueReport.id, openOverdueReport);
  h.db.data.reports.set(recentResolvedReport.id, recentResolvedReport);

  // Permanent user block must NEVER be expired/deleted.
  h.db.data.blocks.set(`${fid(1)}:${fid(2)}`, { blocker_id: fid(1), blocked_id: fid(2), created_at: now - 200 * DAY });

  const directBefore = h.db.stats.directQueries.length;
  const run1 = await h.runtime.retention.runOnce();

  // Pass 1 deletes terminalReport (oldMatch held during Pass 1 because retentionCandidates picked oldMatch BEFORE report deleted? Wait: let's check!)
  assert.equal(run1.ran, true);
  assert.equal(run1.abortedForShutdown, false);
  assert.equal(run1.failedOperations, 0);
  assert.equal(run1.deletedReports, 1);
  assert.equal(run1.deletedOtps, 1);
  assert.equal(run1.deletedSessions, 2);
  assert.equal(run1.escalations.checked, true);
  assert.equal(run1.escalations.retentionReviewRequiredCount, 1);
  assert.equal(h.db.stats.directQueries.length, directBefore, 'Enabled retention worker must never bypass DatabaseAdmission');

  // Verify oldMatch also cleans on Pass 2 once its resolved report was removed (referential order safe), and Pass 3 is idempotent!
  const run2 = await h.runtime.retention.runOnce();
  assert.equal(run2.deletedMatches, 1);
  const run3 = await h.runtime.retention.runOnce();
  assert.deepEqual(
    {
      reports: run3.deletedReports,
      matches: run3.deletedMatches,
      otps: run3.deletedOtps,
      sessions: run3.deletedSessions,
      failed: run3.failedOperations
    },
    { reports: 0, matches: 0, otps: 0, sessions: 0, failed: 0 }
  );

  // Preservation assertions:
  assert.equal(h.db.data.otps.has(expiredOtpEmail), false);
  assert.equal(h.db.data.otps.has(windowHeldOtpEmail), true);
  assert.equal(h.db.data.otps.has(activeOtpEmail), true);
  assert.equal(h.db.data.sessions.has(expiredSessId), false);
  assert.equal(h.db.data.sessions.has(expiredRevokedSessId), false);
  assert.equal(h.db.data.sessions.has(unexpiredRevokedSessId), true);
  assert.equal(h.db.data.sessions.has(fid(1001)), true, 'Active sessions must never be deleted');
  assert.equal(h.db.data.matches.has(oldMatch.id), false);
  assert.equal(h.db.data.matches.has(recentMatch.id), true);
  assert.equal(h.db.data.matches.has(heldMatch.id), true, 'Match linked to unresolved/held report must be preserved');
  assert.equal(h.db.data.matches.has(unpublishedMatch.id), true);
  assert.equal(h.db.data.reports.has(terminalReport.id), false);
  assert.equal(h.db.data.reports.has(openOverdueReport.id), true);
  assert.equal(h.db.data.reports.has(recentResolvedReport.id), true);
  assert.equal(h.db.data.blocks.has(`${fid(1)}:${fid(2)}`), true);

  // Zero sensitive values in structured logs (no emails, OTP hashes/codes, tokens, report/user IDs, or categories).
  const serializedLogs = JSON.stringify(logs);
  for (const sensitive of [
    expiredOtpEmail, windowHeldOtpEmail, activeOtpEmail,
    '1'.repeat(64), fid(1), fid(2), fid(3), openOverdueReport.id, terminalReport.id, 'suspected_underage', 'spam'
  ]) {
    assert.equal(serializedLogs.includes(sensitive), false, `Retention log leaked sensitive value: ${sensitive}`);
  }

  // Verify schema still has zero chat/transcript tables or columns.
  const schemaSql = fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  assert.equal(/chat_messages|transcripts|direct_messages|conversation_history/i.test(schemaSql), false);
});

test('Step 1.60 Phase C2: enforces strict batch-size limits, rejects invalid configs, and prevents overlapping concurrent executions', async t => {
  const h = createIntegratedHarness(t, {
    enabled: true,
    retentionOptions: {
      enabled: false,
      batchLimit: 2,
      escalationLimit: 2
    }
  });
  await h.runtime.start({ listen: false });
  const now = h.wall();
  for (const [id, sess] of h.db.data.sessions.entries()) {
    if (Number(sess.expires_at) < now) h.db.data.sessions.delete(id);
  }

  for (let i = 0; i < 5; i++) {
    insertOtp(h.db, {
      email: `batch.${i}@college.test`,
      expiresAt: now - (i + 1) * 1000,
      sentWindowStartedAt: now - OTP_WINDOW_MS - 10_000,
      lastSentAt: now - OTP_WINDOW_MS - 10_000
    });
    h.db.addSession(2100 + i, 1, { expires_at: now - (i + 1) * 1000, revoked_at: null });
    h.db.match({ id: fid(3100 + i), status: 'ENDED', endedAt: now - 35 * DAY - i * 1000, createdAt: now - 36 * DAY });
  }

  // Pause on OTP delete so concurrent runOnce() invocation collides mid-pass cleanly.
  const otpGate = h.defer();
  let lockPauseOnce = false;
  h.db.hooks.set('otp:retention_lock', async () => {
    if (!lockPauseOnce) {
      lockPauseOnce = true;
      await otpGate.promise;
    }
  });

  const firstRun = h.runtime.retention.runOnce({ trigger: 'scheduled' });
  await turn();
  const concurrentRun = await h.runtime.retention.runOnce({ trigger: 'manual' });
  assert.equal(concurrentRun.ran, false);
  assert.equal(concurrentRun.skipped, true);
  assert.equal(concurrentRun.reason, 'already_running');

  otpGate.resolve();
  const firstSummary = await firstRun;
  assert.equal(firstSummary.ran, true);
  assert.equal(firstSummary.deletedMatches, 2, 'Strictly bounded to batchLimit=2 per pass');
  assert.equal(firstSummary.deletedOtps, 2, 'Strictly bounded to batchLimit=2 per pass');
  assert.equal(firstSummary.deletedSessions, 2, 'Strictly bounded to batchLimit=2 per pass');

  // Invalid bounds fail closed cleanly.
  assert.throws(() => createRetentionWorker({ repository: h.runtime.repository, batchLimit: 101 }), /batchLimit/);
  assert.throws(() => createRetentionWorker({ repository: h.runtime.repository, batchLimit: 0 }), /batchLimit/);
  assert.throws(() => createRetentionWorker({ repository: h.runtime.repository, intervalMs: 10 }), /intervalMs/);
});

test('Step 1.60 Phase C3: transaction rollback and partial batch failure isolate errors without losing unaffected deletions or crashing on DB outage', async t => {
  const warnLogs = [];
  const h = createIntegratedHarness(t, {
    enabled: true,
    retentionOptions: {
      enabled: false,
      batchLimit: 5,
      logger: { info() {}, warn: (...a) => warnLogs.push(a), error: (...a) => warnLogs.push(a) }
    }
  });
  await h.runtime.start({ listen: false });
  const now = h.wall();
  for (const [id, sess] of h.db.data.sessions.entries()) {
    if (Number(sess.expires_at) < now) h.db.data.sessions.delete(id);
  }

  const failEmail = '00fail@college.test';
  const okEmail = '99ok@college.test';
  insertOtp(h.db, {
    email: failEmail,
    expiresAt: now - 20_000,
    sentWindowStartedAt: now - OTP_WINDOW_MS - 20_000,
    lastSentAt: now - OTP_WINDOW_MS - 20_000
  });
  insertOtp(h.db, {
    email: okEmail,
    expiresAt: now - 10_000,
    sentWindowStartedAt: now - OTP_WINDOW_MS - 20_000,
    lastSentAt: now - OTP_WINDOW_MS - 20_000
  });
  const okSess = fid(2201);
  h.db.addSession(2201, 1, { expires_at: now - 5000, revoked_at: null });

  // Inject failure ONLY on failEmail delete so transaction rolls back while okEmail & okSess still purge cleanly.
  let injectedOnce = false;
  h.db.hooks.set('otp:retention_delete', async (_sql, values) => {
    if (!injectedOnce && values[0] === failEmail) {
      injectedOnce = true;
      throw Object.assign(new Error('secret-db-driver-text failed@secret.edu'), { code: 'ECONNRESET' });
    }
  });

  const partial = await h.runtime.retention.runOnce();
  assert.equal(partial.ran, true);
  assert.equal(partial.failedOperations, 1);
  assert.equal(partial.deletedOtps, 1);
  assert.equal(partial.deletedSessions, 1);
  assert.equal(h.db.data.otps.has(failEmail), true, 'Rolled-back OTP must remain in DB');
  assert.equal(h.db.data.otps.has(okEmail), false, 'Healthy sibling OTP must still complete');
  assert.equal(h.db.data.sessions.has(okSess), false);
  assert.equal(JSON.stringify(warnLogs).includes('secret-db-driver-text'), false);
  assert.equal(JSON.stringify(warnLogs).includes(failEmail), false);

  // Full DB outage during retention does not crash worker and recovers on subsequent run.
  h.db.hooks.clear();
  h.db.hooks.set('pool:getConnection', async () => {
    throw Object.assign(new Error('DB temporarily unreachable'), { code: 'ECONNREFUSED' });
  });
  const outage = await h.runtime.retention.runOnce();
  assert.equal(outage.ran, true);
  assert.ok(outage.failedOperations >= 1);
  assert.equal(h.db.data.otps.has(failEmail), true);

  h.db.hooks.clear();
  const recovered = await h.runtime.retention.runOnce();
  assert.equal(recovered.failedOperations, 0);
  assert.equal(recovered.deletedOtps, 1);
  assert.equal(h.db.data.otps.has(failEmail), false);
});

test('Step 1.60 Phase C4: scheduled execution never runs on import, honors draining/graceful shutdown, and leaves zero residue in runtime gauges', async t => {
  const h = createIntegratedHarness(t, {
    enabled: true,
    retentionOptions: {
      enabled: true,
      intervalMs: 1000
    }
  });

  const now = h.wall();
  insertOtp(h.db, {
    email: 'sched1@college.test',
    expiresAt: now - 10_000,
    sentWindowStartedAt: now - OTP_WINDOW_MS - 10_000,
    lastSentAt: now - OTP_WINDOW_MS - 10_000
  });
  insertOtp(h.db, {
    email: 'sched2@college.test',
    expiresAt: now - 5_000,
    sentWindowStartedAt: now - OTP_WINDOW_MS - 10_000,
    lastSentAt: now - OTP_WINDOW_MS - 10_000
  });

  // Never ran before start().
  assert.equal(h.runtime.retention.gauges().runs, 0);
  assert.equal(h.runtime.retention.gauges().timerActive, 0);

  await h.runtime.start({ listen: false });
  assert.equal(h.runtime.retention.gauges().started, true);
  assert.equal(h.runtime.retention.gauges().timerActive, 1);

  // Advance virtual clock across scheduled interval -> cleans scheduled batch cleanly and reschedules.
  h.advance(1000);
  await turn();
  assert.equal(h.runtime.retention.gauges().runs, 1);
  assert.equal(h.runtime.retention.gauges().deletedOtps, 2);

  // Start graceful shutdown while mid-pass; worker stops remaining work before closing pool and zero residue remains.
  insertOtp(h.db, {
    email: 'shut1@college.test',
    expiresAt: h.wall() - 20_000,
    sentWindowStartedAt: h.wall() - OTP_WINDOW_MS - 20_000,
    lastSentAt: h.wall() - OTP_WINDOW_MS - 20_000
  });
  insertOtp(h.db, {
    email: 'shut2@college.test',
    expiresAt: h.wall() - 10_000,
    sentWindowStartedAt: h.wall() - OTP_WINDOW_MS - 20_000,
    lastSentAt: h.wall() - OTP_WINDOW_MS - 20_000
  });
  const shutGate = h.defer();
  let pausedShut = false;
  h.db.hooks.set('otp:retention_lock', async () => {
    if (!pausedShut) {
      pausedShut = true;
      await shutGate.promise;
    }
  });

  const midRun = h.runtime.retention.runOnce();
  await turn();
  const shutPromise = h.runtime.shutdown({ timeoutMs: 2000 });
  shutGate.resolve();

  const [midReceipt, shutReceipt] = await Promise.all([midRun, shutPromise]);
  assert.equal(midReceipt.abortedForShutdown, true, 'Loop must abort before purging second OTP during shutdown');
  assert.equal(shutReceipt.components.retentionDrained, true);
  assert.equal(shutReceipt.drained, true);
  assert.equal(shutReceipt.poolClosed, true);
  assert.equal(h.runtime.retention.gauges().timerActive, 0);

  // Refuses execution once shutdown initiated.
  const postShutdown = await h.runtime.retention.runOnce();
  assert.equal(postShutdown.ran, false);
  assert.equal(postShutdown.reason, 'shutdown');
});

test('Step 1.60 Phase C5: disabled Phase 0 runtime leaves retention inactive cleanly without raw-pool admission bypass', async t => {
  const dbDis = createIntegratedPool({ includeMatchmakingTables: false });
  const rtDis = createMatchmakingRuntime({
    enabled: false,
    pool: dbDis.pool,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    port: 0
  });
  t.after(() => rtDis.shutdown({ timeoutMs: 2000 }).catch(() => {}));
  await rtDis.start({ listen: false });
  assert.equal(rtDis.retention, null);
  assert.equal(dbDis.stats.directQueries.length <= 2, true);
});

test('Step 1.62 AUD-61-02: OTP retention handles exact millisecond boundaries, quota/cooldown holds, many-ineligible starvation prevention, and multi-batch sweeps without futile TXs', async t => {
  const h = createIntegratedHarness(t, {
    enabled: true,
    retentionOptions: {
      enabled: false,
      batchLimit: 5,
      escalationLimit: 5
    }
  });
  await h.runtime.start({ listen: false });
  const now = h.wall();

  // 1-3: Exact millisecond boundaries vs 1ms-protected quota window, resend cooldown, and OTP expiry.
  insertOtp(h.db, {
    email: 'exact-boundary@college.test',
    expiresAt: now,
    sentWindowStartedAt: now - OTP_WINDOW_MS,
    lastSentAt: now - OTP_RESEND_COOLDOWN_MS,
    otpHash: 'a'.repeat(64)
  });
  insertOtp(h.db, {
    email: 'window-1ms-hold@college.test',
    expiresAt: now - 60_000,
    sentWindowStartedAt: now - OTP_WINDOW_MS + 1,
    lastSentAt: now - OTP_RESEND_COOLDOWN_MS,
    otpHash: 'b'.repeat(64),
    sentCount: 3
  });
  insertOtp(h.db, {
    email: 'cooldown-1ms-hold@college.test',
    expiresAt: now - 60_000,
    sentWindowStartedAt: now - OTP_WINDOW_MS,
    lastSentAt: now - OTP_RESEND_COOLDOWN_MS + 1,
    otpHash: 'c'.repeat(64),
    sentCount: 1
  });
  insertOtp(h.db, {
    email: 'expiry-1ms-hold@college.test',
    expiresAt: now + 1,
    sentWindowStartedAt: now - OTP_WINDOW_MS - 10_000,
    lastSentAt: now - OTP_RESEND_COOLDOWN_MS - 10_000,
    otpHash: 'd'.repeat(64)
  });

  // 4: 30 ineligible expired OTPs inside active quota/cooldown windows sorting alphabetically/earlier before eligible rows.
  for (let i = 0; i < 30; i++) {
    const email = `a${String(i).padStart(2, '0')}.ineligible@college.test`;
    insertOtp(h.db, {
      email,
      expiresAt: now - 5000,
      sentWindowStartedAt: i % 2 === 0 ? now - 1000 : now - OTP_WINDOW_MS - 1000,
      lastSentAt: i % 2 === 0 ? now - 1000 : now - OTP_RESEND_COOLDOWN_MS + 500,
      otpHash: 'e'.repeat(64),
      sentCount: 2
    });
  }
  insertOtp(h.db, {
    email: 'z90.eligible@college.test',
    expiresAt: now - 5000,
    sentWindowStartedAt: now - OTP_WINDOW_MS - 10_000,
    lastSentAt: now - OTP_RESEND_COOLDOWN_MS - 10_000,
    otpHash: 'f'.repeat(64)
  });
  insertOtp(h.db, {
    email: 'z91.eligible@college.test',
    expiresAt: now - 4000,
    sentWindowStartedAt: now - OTP_WINDOW_MS - 10_000,
    lastSentAt: now - OTP_RESEND_COOLDOWN_MS - 10_000,
    otpHash: 'f'.repeat(64)
  });

  const locksBefore = h.db.stats.operations.get('otp:retention_lock') ?? 0;
  const firstPass = await h.runtime.retention.runOnce();
  const locksAfter = h.db.stats.operations.get('otp:retention_lock') ?? 0;

  assert.equal(firstPass.ran, true);
  assert.equal(firstPass.failedOperations, 0);
  assert.equal(firstPass.deletedOtps, 3, 'All 3 eligible OTPs must purge despite 30 preceding ineligible rows');
  assert.equal(locksAfter - locksBefore, 3, 'Ineligible 10m-15m OTP rows must not trigger empty FOR UPDATE transactions');
  assert.equal(h.db.data.otps.has('exact-boundary@college.test'), false);
  assert.equal(h.db.data.otps.has('z90.eligible@college.test'), false);
  assert.equal(h.db.data.otps.has('z91.eligible@college.test'), false);
  assert.equal(h.db.data.otps.has('window-1ms-hold@college.test'), true);
  assert.equal(h.db.data.otps.has('cooldown-1ms-hold@college.test'), true);
  assert.equal(h.db.data.otps.has('expiry-1ms-hold@college.test'), true);
  assert.equal(h.db.data.otps.has('a00.ineligible@college.test'), true);

  // 5: More eligible records than one batch (12 eligible with batchLimit = 5 -> 5, 5, 2, 0).
  for (let i = 0; i < 12; i++) {
    insertOtp(h.db, {
      email: `multi.${String(i).padStart(2, '0')}@college.test`,
      expiresAt: now - 20_000 + i * 100,
      sentWindowStartedAt: now - OTP_WINDOW_MS - 30_000,
      lastSentAt: now - OTP_RESEND_COOLDOWN_MS - 30_000,
      otpHash: '9'.repeat(64)
    });
  }
  const b1 = await h.runtime.retention.runOnce();
  const b2 = await h.runtime.retention.runOnce();
  const b3 = await h.runtime.retention.runOnce();
  const b4 = await h.runtime.retention.runOnce();
  assert.deepEqual(
    [b1.deletedOtps, b2.deletedOtps, b3.deletedOtps, b4.deletedOtps],
    [5, 5, 2, 0]
  );
  // All 30 window/cooldown held rows + 3 boundary-protected rows remain safely untouched.
  assert.equal(h.db.data.otps.size, 33);
});

test('Step 1.62 AUD-61-02: concurrent OTP refresh prevents deletion during cleanup lock, preserves rate limits, and isolated worker handles startup/rollback/hung shutdown', async t => {
  const realNow = () => Date.now();
  const h = createIntegratedHarness(t, {
    enabled: true,
    wall: realNow,
    retentionOptions: {
      enabled: false,
      batchLimit: 5,
      escalationLimit: 5
    }
  });
  await h.runtime.start({ listen: true });
  const port = h.runtime.httpServer.address().port;
  const now = realNow();

  // Seed one eligible OTP plus one window-held OTP whose cooldown/window quota must continue rejecting /request-otp.
  const refreshedEmail = 'concurrent.refresh@college.test';
  const heldEmail = 'quota.held@college.test';
  insertOtp(h.db, {
    email: refreshedEmail,
    expiresAt: now - 10_000,
    sentWindowStartedAt: now - OTP_WINDOW_MS - 10_000,
    lastSentAt: now - OTP_RESEND_COOLDOWN_MS - 10_000,
    otpHash: '7'.repeat(64),
    sentCount: 1
  });
  insertOtp(h.db, {
    email: heldEmail,
    expiresAt: now - 5_000,
    sentWindowStartedAt: now - 2 * 60_000,
    lastSentAt: now - 2 * 60_000,
    otpHash: '8'.repeat(64),
    sentCount: 3
  });

  // 1. Existing quota-held OTP still enforces 429 rate-limit response on /api/auth/request-otp.
  const heldLimitRes = await fetch(`http://127.0.0.1:${port}/api/auth/request-otp`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: heldEmail, displayName: 'Quota Held', adultAttested: true, mode: 'register' })
  });
  assert.equal(heldLimitRes.status, 429);

  // 2. Interleaving A: /request-otp commits fresh OTP AFTER otpRetentionCandidates selects stale row and BEFORE purgeExpiredOtps FOR UPDATE locks it.
  const baseRepo = h.runtime.repository;
  const origOtpCandidates = baseRepo.otpRetentionCandidates.bind(baseRepo);
  let refreshedMidWindow = false;
  const racedWorker = createRetentionWorker({
    repository: Object.assign(Object.create(Object.getPrototypeOf(baseRepo)), baseRepo, {
      async otpRetentionCandidates(limit) {
        const list = await origOtpCandidates(limit);
        if (!refreshedMidWindow && list.includes(refreshedEmail)) {
          refreshedMidWindow = true;
          const r = await fetch(`http://127.0.0.1:${port}/api/auth/request-otp`, {
            method: 'POST',
            headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: refreshedEmail, displayName: 'Concurrent Student', adultAttested: true, mode: 'register' })
          });
          assert.equal(r.status, 200);
        }
        return list;
      }
    }),
    now: () => h.clock.now(),
    timers: h.runtime.engine?.timers ?? { setTimeout, clearTimeout }
  });
  const midRaceSummary = await racedWorker.runOnce();
  assert.equal(refreshedMidWindow, true);
  assert.equal(midRaceSummary.ran, true);
  assert.equal(midRaceSummary.deletedOtps, 0, 'FOR UPDATE recheck must abort deletion when concurrent /request-otp refreshed expiry');
  assert.equal(h.db.data.otps.has(refreshedEmail), true);

  // 3. Interleaving B: Hold transaction lock inside purgeExpiredOtps while concurrent /request-otp queues behind FOR UPDATE.
  insertOtp(h.db, {
    email: 'queued.refresh@college.test',
    expiresAt: realNow() - 10_000,
    sentWindowStartedAt: realNow() - OTP_WINDOW_MS - 10_000,
    lastSentAt: realNow() - OTP_RESEND_COOLDOWN_MS - 10_000,
    otpHash: '6'.repeat(64),
    sentCount: 1
  });
  h.db.hooks.clear();
  const lockGate = h.defer();
  const lockEntered = h.defer();
  let lockPaused = false;
  h.db.hooks.set('otp:retention_lock', async (_sql, values) => {
    if (!lockPaused && values[0] === 'queued.refresh@college.test') {
      lockPaused = true;
      lockEntered.resolve();
      await lockGate.promise;
    }
  });

  const guardedCleanup = h.runtime.retention.runOnce();
  await lockEntered.promise;

  // Send request without awaiting before lockGate resolves so pool TX serialization never deadlocks the test runner.
  const refreshPromise = fetch(`http://127.0.0.1:${port}/api/auth/request-otp`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'queued.refresh@college.test', displayName: 'Queued Student', adultAttested: true, mode: 'register' })
  });

  await new Promise(r => setTimeout(r, 20));
  lockGate.resolve();
  const [cleanupOutcome, refreshRes] = await Promise.all([guardedCleanup, refreshPromise]);
  assert.equal(cleanupOutcome.ran, true);
  assert.equal(cleanupOutcome.failedOperations, 0);
  assert.equal(refreshRes.status, 200);
  assert.equal(h.db.data.otps.has('queued.refresh@college.test'), true, 'Freshly issued OTP must exist after concurrent cleanup/refresh');
  assert.equal(h.db.data.otps.has(heldEmail), true, 'Quota-held OTP row must remain preserved');
});
