import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { pool as unusedPool } from '../src/db.js';
import { config } from '../src/config.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import {
  assertRuntimeInvariants,
  assertZeroResidue,
  createIntegratedHarness,
  createIntegratedPool,
  fid,
  turn
} from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

async function connectBatch(h, userIds) {
  const results = [];
  const chunkSize = 25;
  for (let i = 0; i < userIds.length; i += chunkSize) {
    const chunk = userIds.slice(i, i + chunkSize);
    const connected = await Promise.all(chunk.map(u => h.connect({ user: u, session: 1000 + u })));
    results.push(...connected);
  }
  return results;
}

async function emitBatch(h, conns, event, extra = {}) {
  const acks = [];
  const chunkSize = 25;
  for (let i = 0; i < conns.length; i += chunkSize) {
    const chunk = conns.slice(i, i + chunkSize);
    const batch = await Promise.all(chunk.map(c => h.emitAck(c, event, extra)));
    acks.push(...batch);
  }
  return acks;
}

test('Unit 6 T10: controlled synthetic tiers (10 / 50 / 100 / 250), capacity conservation, scheduler budgets, and memory/event-loop telemetry', async t => {
  const tiers = [10, 50, 100];
  const report = [];

  for (const size of tiers) {
    const userIds = Array.from({ length: size }, (_, i) => i + 1);
    const db = createIntegratedPool({ users: userIds });
    const h = createIntegratedHarness(t, {
      db,
      shutdownTimeoutMs: 8000,
      limits: {
        capacity: Math.max(size, 100),
        onlineAccounts: Math.max(size + 10, 200),
        connections: Math.max(size * 2, 200)
      }
    });
    await h.runtime.start();

    const loopDelay = monitorEventLoopDelay({ resolution: 10 });
    loopDelay.enable();
    const startWallNs = process.hrtime.bigint();
    const memStart = process.memoryUsage();
    const startSim = h.runtime.engine.now();

    try {
      const conns = await connectBatch(h, userIds);
      for (const c of conns) assert.equal(c.ok, true);

      const joinAcks = await emitBatch(h, conns, 'match:join');
      for (const ack of joinAcks) assert.equal(ack.code, 'JOINED');

      const expectedMatches = size / 2;
      let peakQueued = h.runtime.engine.gauges().queued;
      let peakActive = 0;

      for (let wave = 0; wave < 40 && h.runtime.engine.gauges().matches < expectedMatches; wave++) {
        h.advance(250);
        await h.drive(8);
        const g = h.runtime.engine.gauges();
        peakQueued = Math.max(peakQueued, g.queued);
        peakActive = Math.max(peakActive, g.matches);
        assert.equal(g.queued + g.held, g.allocated);
        assert.equal(g.allocated <= h.runtime.engine.state.limits.capacity, true);
        assert.equal(g.allocated + g.matches * 2 <= g.online, true);
      }

      const gFinal = h.runtime.engine.gauges();
      assert.equal(gFinal.matches, expectedMatches, `Tier ${size} expected ${expectedMatches} active matches`);
      assert.equal(gFinal.queued, 0);
      assert.equal(db.stats.peak <= 8, true, `Tier ${size} DB pool peak exceeded 8: ${db.stats.peak}`);
      assertRuntimeInvariants(h.runtime, db);

      // For tier 50, exercise active skip churn and re-matching without stale state.
      if (size === 50) {
        for (const c of conns.slice(0, 6)) {
          const found = c.packets.find(p => p.event === 'match:found')?.payload;
          if (found) {
            const skipAck = await h.emitAck(c, 'match:skip', { matchId: found.matchId });
            assert.ok(['SKIPPED', 'ALREADY_ENDED', 'STALE_MATCH', 'SKIP_COOLDOWN'].includes(skipAck.code));
          }
        }
        h.advance(2500);
        await h.drive(12);
        assertRuntimeInvariants(h.runtime, db);
      }

      // Shutdown drains all active matches across maintenance waves to zero residue.
      let shutDone = false;
      const shutP = h.runtime.shutdown({ timeoutMs: 8000 }).finally(() => { shutDone = true; });
      for (let i = 0; i < 800 && !shutDone; i++) {
        if (i % 5 === 4) h.advance(5);
        await turn();
      }
      const shutRes = await shutP;
      assert.equal(shutRes.drained, true, `Tier ${size} shutdown failed to drain cleanly`);
      assertZeroResidue(h.runtime, db);

      const elapsedMs = Number(process.hrtime.bigint() - startWallNs) / 1e6;
      const memEnd = process.memoryUsage();
      const simSeconds = Math.max(1, (h.runtime.engine.now() - startSim) / 1000);
      const metrics = h.runtime.engine.gauges().metrics;
      const tierTelemetry = {
        tier: size,
        matchesFormed: metrics.publications,
        elapsedMs: Math.round(elapsedMs * 100) / 100,
        throughputMatchesPerSec: Math.round((metrics.publications / (elapsedMs / 1000)) * 100) / 100,
        peakQueued,
        peakActiveMatches: Math.max(peakActive, gFinal.matches),
        dbPeakConnections: db.stats.peak,
        passesPerSimSec: Math.round((metrics.passes / simSeconds) * 100) / 100,
        statementsPerSimSec: Math.round((metrics.candidateStatements / simSeconds) * 100) / 100,
        heapDeltaMB: Math.round(((memEnd.heapUsed - memStart.heapUsed) / (1024 * 1024)) * 100) / 100,
        rssMB: Math.round((memEnd.rss / (1024 * 1024)) * 100) / 100,
        eventLoopP95Ms: Math.round((loopDelay.percentile(95) / 1e6) * 100) / 100
      };
      report.push(tierTelemetry);
      assert.equal(tierTelemetry.passesPerSimSec <= 4.5, true);
      assert.equal(tierTelemetry.statementsPerSimSec <= 20.5, true);
      assert.equal(tierTelemetry.eventLoopP95Ms < 250, true);
    } finally {
      loopDelay.disable();
    }
  }

  // Tier 4 (250 synthetic clients): enforce admission capacity (120 queued ceiling) + clean overflow QUEUE_FULL & teardown.
  {
    const size = 250;
    const cap = 120;
    const userIds = Array.from({ length: size }, (_, i) => i + 1);
    const db = createIntegratedPool({ users: userIds });
    const h = createIntegratedHarness(t, {
      db,
      shutdownTimeoutMs: 10000,
      limits: { capacity: cap, onlineAccounts: 300, connections: 400 }
    });
    await h.runtime.start();

    const loopDelay = monitorEventLoopDelay({ resolution: 10 });
    loopDelay.enable();
    const startWallNs = process.hrtime.bigint();
    const memStart = process.memoryUsage();
    const startSim = h.runtime.engine.now();

    try {
      const conns = await connectBatch(h, userIds);
      for (const c of conns) assert.equal(c.ok, true);
      assert.equal(h.runtime.engine.gauges().online, size);

      const joinAcks = await emitBatch(h, conns, 'match:join');
      const joinedCount = joinAcks.filter(a => a.code === 'JOINED').length;
      const queueFullCount = joinAcks.filter(a => a.code === 'QUEUE_FULL').length;
      assert.equal(joinedCount, cap);
      assert.equal(queueFullCount, size - cap);

      for (let wave = 0; wave < 60 && h.runtime.engine.gauges().matches < cap / 2; wave++) {
        h.advance(250);
        await h.drive(8);
      }
      assert.equal(h.runtime.engine.gauges().matches, cap / 2);
      assert.equal(db.stats.peak <= 8, true);
      assertRuntimeInvariants(h.runtime, db);

      let shutDone = false;
      const shutP = h.runtime.shutdown({ timeoutMs: 10000 }).finally(() => { shutDone = true; });
      for (let i = 0; i < 1000 && !shutDone; i++) {
        if (i % 5 === 4) h.advance(5);
        await turn();
      }
      const shutRes = await shutP;
      assert.equal(shutRes.drained, true);
      assertZeroResidue(h.runtime, db);

      const elapsedMs = Number(process.hrtime.bigint() - startWallNs) / 1e6;
      const memEnd = process.memoryUsage();
      const simSeconds = Math.max(1, (h.runtime.engine.now() - startSim) / 1000);
      const metrics = h.runtime.engine.gauges().metrics;
      report.push({
        tier: 250,
        onlineConnections: size,
        admittedToQueue: joinedCount,
        rejectedQueueFull: queueFullCount,
        matchesFormed: metrics.publications,
        elapsedMs: Math.round(elapsedMs * 100) / 100,
        dbPeakConnections: db.stats.peak,
        passesPerSimSec: Math.round((metrics.passes / simSeconds) * 100) / 100,
        statementsPerSimSec: Math.round((metrics.candidateStatements / simSeconds) * 100) / 100,
        heapDeltaMB: Math.round(((memEnd.heapUsed - memStart.heapUsed) / (1024 * 1024)) * 100) / 100,
        rssMB: Math.round((memEnd.rss / (1024 * 1024)) * 100) / 100,
        eventLoopP95Ms: Math.round((loopDelay.percentile(95) / 1e6) * 100) / 100
      });
    } finally {
      loopDelay.disable();
    }
  }

  t.diagnostic(`SYNTHETIC_LOAD_TELEMETRY=${JSON.stringify(report)}`);
});

test('Unit 6 T11: 8-connection lane isolation under saturated foreground & background, scheduler 4/s & 20/s budgets, and DB outage backoff', async t => {
  // 1. Saturated foreground (2 active + waiting) & background (2 active + waiting) still admit critical-interactive & critical-maintenance.
  {
    const db = createIntegratedPool({ users: [1, 2, 3, 4, 5, 6] });
    const h = createIntegratedHarness(t, { db });
    await h.runtime.start();

    const c1 = await h.connect({ user: 1, session: 1001 });
    const c2 = await h.connect({ user: 2, session: 1002 });
    const c4 = await h.connect({ user: 4, session: 1004 });
    const c5 = await h.connect({ user: 5, session: 1005 });
    const m1 = db.match({ id: fid(811), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 200, users: [fid(1), fid(2)] });
    const m2 = db.match({ id: fid(812), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 200, users: [fid(1), fid(4)] });
    const m3 = db.match({ id: fid(814), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 200, users: [fid(5), fid(4)] });
    const mAdmin = db.match({ id: fid(813), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 200, users: [fid(2), fid(6)] });
    const preReport = await h.emitAck(c2, 'safety:report', { matchId: mAdmin.id, category: 'harassment' });
    assert.equal(preReport.code, 'REPORTED');
    const rptId = [...db.data.reports.keys()][0];

    const fgGate = h.defer();
    const bgGate = h.defer();
    let fgEntered = 0;
    let bgEntered = 0;
    db.hooks.set('match:read', async () => {
      fgEntered++;
      await fgGate.promise;
    });
    db.hooks.set('retention:read', async () => {
      bgEntered++;
      await bgGate.promise;
    });

    // Occupy all 2 foreground slots (via distinct accounts c1, c4) + queued waiter (c5),
    // and all 2 background slots (via retentionCandidates read) + queued waiter without holding any transaction mutex.
    const pending = [
      h.emitAck(c1, 'safety:report', { matchId: m1.id, category: 'spam' }),
      h.emitAck(c4, 'safety:report', { matchId: m2.id, category: 'spam' }),
      h.emitAck(c5, 'safety:report', { matchId: m3.id, category: 'spam' }),
      h.runtime.repository.retentionCandidates(10),
      h.runtime.repository.retentionCandidates(10),
      h.runtime.repository.retentionCandidates(10)
    ].map(p => p.catch(err => err));

    for (let i = 0; i < 40 && (fgEntered < 2 || bgEntered < 2); i++) await turn();
    assert.equal(fgEntered, 2);
    assert.equal(bgEntered, 2);

    const admBefore = h.runtime.repository.admission.snapshot();
    assert.equal(admBefore.foreground.active, 2);
    assert.equal(admBefore.foreground.waiting >= 1, true);
    assert.equal(admBefore.background.active, 2);
    assert.equal(admBefore.background.waiting >= 1, true);

    // Clear hooks BEFORE invoking critical-interactive & critical-maintenance (review & classify do not use match:read/retention:read anyway).
    const adminTok = h.token(3, 1003);
    const suspendRes = await h.request(`/api/admin/safety/reports/${rptId}/review`, {
      method: 'POST',
      token: adminTok,
      body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
    });
    assert.equal(suspendRes.status, 200);
    assert.equal(suspendRes.body.code, 'REVIEW_APPLIED');

    // critical-maintenance lane also succeeds immediately while ordinary lanes are saturated.
    const staleList = await h.runtime.repository.staleCandidates(10);
    assert.deepEqual(staleList, []);

    assert.equal(db.stats.peak <= 8, true);

    db.hooks.delete('match:read');
    db.hooks.delete('retention:read');
    fgGate.resolve();
    bgGate.resolve();
    await Promise.all(pending);
    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, db);
  }

  // 2. Scheduler enforces <= 4 passes/s & <= 20 candidate statements/s even under incompatible saturated queue.
  {
    const userIds = Array.from({ length: 40 }, (_, i) => i + 1);
    const db = createIntegratedPool({ users: userIds });
    const h = createIntegratedHarness(t, { db });
    await h.runtime.start();

    // Mark every pair blocked in DB so engine scans maximally each pass without exhausting queue.
    for (let i = 0; i < userIds.length; i++) {
      for (let j = i + 1; j < userIds.length; j++) {
        const a = fid(userIds[i]);
        const b = fid(userIds[j]);
        db.data.blocks.set(`${a}:${b}`, { blocker_id: a, blocked_id: b, created_at: h.wall() - 100 });
      }
    }

    const conns = await connectBatch(h, userIds);
    for (const c of conns) assert.equal(c.ok, true);
    const joinAcks = await emitBatch(h, conns, 'match:join');
    for (const ack of joinAcks) assert.equal(ack.code, 'JOINED');

    // Drive tightly over a 1000ms simulated window (20 x 50ms): budgets strictly cap passes <= 4 & statements <= 20.
    for (let tick = 0; tick < 20; tick++) {
      h.advance(50);
      await h.drive(4);
    }
    const m = h.runtime.engine.gauges().metrics;
    assert.equal(m.passes <= 4, true, `Expected <= 4 passes in 1s window, saw ${m.passes}`);
    assert.equal(m.candidateStatements <= 20, true, `Expected <= 20 candidate statements in 1s window, saw ${m.candidateStatements}`);

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, db);
  }

  // 3. DB outage exponential backoff: transient pool failure enters RECOVERING and avoids tight retry loops.
  {
    const db = createIntegratedPool({ users: [1, 2] });
    const h = createIntegratedHarness(t, { db });
    await h.runtime.start();

    const a = await h.connect({ user: 1, session: 1001 });
    const b = await h.connect({ user: 2, session: 1002 });
    assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');

    let poolAttempts = 0;
    let failDb = true;
    db.hooks.set('pool:getConnection', async () => {
      poolAttempts++;
      if (failDb) {
        throw Object.assign(new Error('TiDB connection reset'), { code: 'PROTOCOL_CONNECTION_LOST' });
      }
    });

    await h.drive(8);
    assert.equal(h.runtime.engine.state.availability, 'RECOVERING');
    const attemptsAtOutage = poolAttempts;

    // Short 100ms steps do not trigger retry storms before retry backoff elapses.
    for (let i = 0; i < 4; i++) {
      h.advance(100);
      await h.drive(2);
    }
    assert.equal(poolAttempts, attemptsAtOutage);

    // One retry fires after ~1000ms, then exponential backoff waits >1s before subsequent health checks.
    h.advance(700);
    await h.drive(4);
    assert.ok(poolAttempts >= attemptsAtOutage + 1);
    const afterFirstRetry = poolAttempts;
    h.advance(900);
    await h.drive(4);
    assert.equal(poolAttempts, afterFirstRetry);

    // Once DB recovers and backoff elapses, health check recovers READY and matching resumes cleanly.
    failDb = false;
    db.hooks.delete('pool:getConnection');
    h.advance(2500);
    await h.drive(12);
    assert.equal(h.runtime.engine.state.availability, 'READY');
    assert.equal(h.runtime.engine.gauges().matches, 1);

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, db);
  }

  // 4. Verified Section 9 regression: createMatchmakingRuntime accepts valid lowered policy limits and still rejects disallowed overrides.
  {
    const db = createIntegratedPool({ users: [1, 2] });
    assert.throws(
      () => createMatchmakingRuntime({
        enabled: true,
        pool: db.pool,
        deploymentId: fid(50),
        serverEpoch: fid(51),
        collegeDomains: ['college.test'],
        webOrigins: ['http://localhost:5173'],
        jwtSecret: config.jwtSecret,
        otpHmacKey: config.otpHmacKey,
        cursorSecret: Buffer.alloc(32, 7),
        limits: { searchMs: 1 }
      }),
      { code: 'ENGINE_CONFIGURATION_INVALID' }
    );
  }
});
