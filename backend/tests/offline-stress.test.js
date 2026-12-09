import './helpers/unit-env.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { AbortGuard, PHASE_MS, TIERS, distribution, seededRandom, boundedPush } from './helpers/stress-metrics.js';
import { createStressRuntime, closeUnusedPool, networkScenarios } from './helpers/offline-stress.js';
import { engineFixture, turn } from './helpers/engine-fixture.js';

after(closeUnusedPool);
const healthy = { rss: 100 * 1024 ** 2, baselineRSS: 100 * 1024 ** 2, cpuPercent: 10, loopP95: 5 };
test('Step 1.7A metrics retain exact phase/tier limits and measured nearest-rank percentiles', () => {
  assert.deepEqual(TIERS, [10, 50, 100, 250]);
  assert.deepEqual(PHASE_MS, { warmup: 30000, steady: 120000, churn: 60000, cleanup: 60000 });
  assert.deepEqual(distribution([]), { n: 0, p50: null, p95: null, p99: null, maximum: null });
  assert.deepEqual(distribution([5, 1, 3, 4, 2]), { n: 5, p50: 3, p95: 5, p99: 5, maximum: 5 });
  assert.throws(() => distribution([NaN]));
  const first = seededRandom(1707), second = seededRandom(1707);
  assert.deepEqual(Array.from({ length: 100 }, () => first(17)), Array.from({ length: 100 }, () => second(17)));
  const buffer = []; boundedPush(buffer, 1, 1); assert.throws(() => boundedPush(buffer, 2, 1), /OBSERVATION_BUDGET/);
});

for (const [name, change, reason] of [
  ['safety', { invariant: false }, 'SAFETY_INVARIANT'],
  ['absolute memory', { rss: 513 * 1024 ** 2 }, 'RSS_ABSOLUTE'],
  ['memory growth', { rss: 229 * 1024 ** 2 }, 'RSS_GROWTH'],
  ['one-core CPU', { cpuPercent: 86 }, 'CPU_TEN_SECOND_WINDOW'],
  ['event-loop', { loopP95: 101 }, 'EVENT_LOOP_TEN_SECOND_WINDOW'],
  ['unexpected outcomes', { outcomes: [...Array(48).fill('success'), 'unexpected', 'unexpected'] }, 'UNEXPECTED_OUTCOMES'],
  ['model timeouts', { modelTimeoutsLastMinute: 5 }, 'MODEL_SQL_TIMEOUTS'],
  ['operation budget', { operations: 30000 }, 'OPERATION_BUDGET'],
  ['elapsed budget', { elapsedMs: 360000, ceilingMs: 360000 }, 'ELAPSED_BUDGET']
]) test(`MM-PERF-008 offline abort injection: ${name} stops admissions at the specified threshold`, () => {
  assert.equal(new AbortGuard().check({ ...healthy, ...change }), reason);
});

test('MM-PERF-008 model slow calls require three actual consecutive windows; insufficient outcome sample is not extrapolated', () => {
  const guard = new AbortGuard();
  assert.equal(guard.check({ ...healthy, modelSQLP95: 1001 }), null);
  assert.equal(guard.check(healthy), null, 'A missing window is UNKNOWN, not a fast SQL measurement.');
  assert.equal(guard.check({ ...healthy, modelSQLP95: 1001 }), null);
  assert.equal(guard.check({ ...healthy, modelSQLP95: 1001 }), 'MODEL_SQL_THREE_SLOW_WINDOWS');
  assert.equal(new AbortGuard().check({ ...healthy, outcomes: ['unexpected'] }), null);
});

test('Step 1.7A harness uses real Socket.IO, JWT/session checks, reducer and engine, and cleans exact owned fixtures', { timeout: 15000 }, async () => {
  const h = await createStressRuntime({ count: 10, seed: 1707 });
  try {
    await h.runtime.start({ listen: true });
    const connections = [];
    for (const actor of h.actors.slice(1, 5)) connections.push(await h.connect(actor));
    for (const c of connections) assert.equal((await h.command(c, 'match:join')).ok, true);
    for (let i = 0; i < 80 && h.runtime.engine.gauges().matches < 2; i++) { await h.runtime.engine.step(); await new Promise(resolve => setTimeout(resolve, 25)); }
    h.invariants(); assert.equal(h.runtime.engine.gauges().matches, 2); assert.equal(h.stats.fatal, null);
    const owner = connections[0];
    const before = h.stats.outcomes.REPORTED ?? 0;
    const pendingReport = h.command(owner, 'safety:report', { category: 'spam' }, { delayAckMs: 250 });
    for (let n = 0; n < 100 && (h.stats.outcomes.REPORTED ?? 0) === before; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(owner.view.pendingIntent, 'Delay acknowledgement delivery while cleanup is submitted.');
    const [report, leave] = await Promise.all([pendingReport, h.command(owner, 'match:leave')]);
    assert.equal(report.code, 'REPORTED'); assert.equal(leave.ok, true, leave.code); assert.equal(owner.view.safetyOutcome.reportId, report.reportId);
    assert.equal(owner.view.pendingIntent, null); assert.equal(owner.view.cleanupIntent, null);
  } finally { try { assert.equal((await h.cleanup()).syntheticRowsRemaining, 0); } catch (error) { await h.disposeFailedModel(); throw error; } }
});

test('Step 1.7A controlled network scenarios preserve privacy, loss/duplicate truth, concurrent cleanup and recovery', { timeout: 45000 }, async () => {
  const h = await createStressRuntime({ count: 10, seed: 170703 });
  try {
    await h.runtime.start({ listen: true });
    for (const actor of h.actors) { const c = await h.connect(actor); await h.command(c, 'match:join'); await new Promise(resolve => setTimeout(resolve, 110)); }
    const results = await networkScenarios(h);
    assert.equal(results.length, 7); assert.ok(results.every(r => r.result === 'PASS')); h.invariants(); assert.equal(h.stats.fatal, null);
    const unexpected = h.responseObservations.result().unexpectedResponseCauses;
    assert.equal(unexpected.length, h.stats.unexpectedTotal, 'Every unexpected response must retain its original count and diagnosis.');
    assert.ok(unexpected.every(item => item.cause !== 'UNKNOWN'), 'The controlled read-outage scenario must have a demonstrated cause.');
  } finally { try { assert.equal((await h.cleanup()).syntheticRowsRemaining, 0); } catch (error) { await h.disposeFailedModel(); throw error; } }
});

for (const [accounts, operations, seed] of [[20, 1000, 170701], [100, 10000, 170702]]) {
  test(`MM-RACE-001/007/MM-PERF-006 seeded actual-engine model: ${operations} operations over ${accounts} synthetic accounts`, { timeout: 90000 }, async () => {
    const f = await engineFixture({ randomIndex: seededRandom(seed) }), random = seededRandom(seed + 1);
    let attempted = 0;
    try {
      for (let n = 1; n <= accounts; n++) await f.connect(n);
      for (let n = 0; n < operations; n++) {
        const id = 'c' + (random(accounts) + 1), c = f.engine.state.connection(id);
        const a = c && f.engine.state.account(c.userId); attempted++;
        try {
          if (!c) await f.connect(Number(id.slice(1)));
          else if (a.state === 'IDLE') await f.engine.join(id);
          else if (a.state === 'QUEUED') await f.engine.cancel(id, a.search.searchId);
          else if (a.state === 'MATCHED') {
            const action = random(3); let completion;
            if (action === 0) completion = f.engine.skip(id, a.matchId); else if (action === 1) completion = f.engine.leave(id, { matchId: a.matchId }); else f.engine.disconnect(id);
            if (completion) { completion.catch(() => {}); await f.drive(5, 250); await completion; }
          }
        } catch (error) { assert.ok(['BUSY', 'SERVICE_UNAVAILABLE', 'STALE_MATCH', 'SKIP_COOLDOWN', 'INVALID_STATE'].includes(error.code)); }
        await f.engine.step(); await turn(); f.clock.advance(250); f.engine.assertInvariants();
        f.log.length = 0; f.notifications.length = 0;
      }
      assert.equal(attempted, operations);
    } finally { await f.cleanup(); }
  });
}
