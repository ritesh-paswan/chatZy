import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineFixture, turn } from './helpers/engine-fixture.js';
import { fid } from './helpers/foundation-store.js';
import { FoundationError } from '../src/matchmaking/validation.js';

async function setup(t, options) { const f = await engineFixture(options); t.after(() => f.cleanup()); return f; }

test('MM-QUEUE-020: skip ends durably but cannot take capacity held by 1000 other searches', async t => {
  const f = await setup(t); await f.join(1); await f.join(2); await f.drive(3);
  const matchId = f.engine.state.account(fid(1)).matchId;
  for (let n = 3; n <= 1002; n++) await f.join(n);
  assert.equal(f.engine.gauges().allocated, 1000);
  await assert.rejects(f.engine.skip('c1', matchId), { code: 'QUEUE_FULL' });
  assert.equal(f.rows.get(matchId).status, 'ENDED'); assert.equal(f.rows.get(matchId).publication_state, 'PUBLISHED');
  assert.equal(f.engine.state.snapshot('c1').state, 'IDLE'); assert.equal(f.engine.state.snapshot('c1').search, null);
  assert.equal(f.engine.gauges().allocated, 1000); assert.equal(f.engine.gauges().held, 0);
});

test('MM-QUEUE-013: recent avoidance searches beyond the first 100-account chunk', async t => {
  const f = await setup(t); await f.join(1); await f.join(2); await f.drive(3);
  const firstId = f.engine.state.account(fid(1)).matchId; await f.engine.leave('c1', { matchId: firstId });
  await f.engine.join('c1'); await f.engine.join('c2');
  for (let n = 3; n <= 103; n++) { await f.join(n); if (n !== 103) f.blocked.add([fid(1), fid(n)].join(':')); }
  const baseline = f.rows.size;
  for (let n = 0; n < 8 && f.engine.gauges().metrics.candidateStatements < 2; n++) { await f.engine.step(); await turn(); }
  assert.equal(f.rows.size, baseline);
  for (let n = 0; n < 8 && f.rows.size === baseline; n++) { await f.engine.step(); await turn(); }
  const created = [...f.rows.values()].find(row => row.status === 'ACTIVE' && row.user_a_id === fid(1));
  assert.ok(created); assert.equal(created.user_b_id, fid(103));
  assert.ok(f.log.filter(entry => entry.name === 'candidate:eligibility').every(entry => entry.deadline !== null));
});

test('MM-QUEUE-014: two recent partners can match again when no non-recent alternative exists', async t => {
  const f = await setup(t); await f.join(1); await f.join(2); await f.drive(3);
  const first = f.engine.state.account(fid(1)).matchId; await f.engine.leave('c1', { matchId: first });
  await f.engine.join('c1'); await f.engine.join('c2'); await f.drive(3);
  assert.equal(f.rows.size, 2); assert.equal(f.engine.gauges().matches, 1); assert.notEqual(f.engine.state.account(fid(1)).matchId, first);
});

test('MM-QUEUE-008: new arrivals cannot displace original tickets within a captured sweep', async t => {
  const f = await setup(t); for (let n = 1; n <= 3; n++) await f.join(n);
  const gate = f.defer(); f.hooks.set('candidate:eligibility', () => gate.promise);
  const selecting = f.engine.step(); selecting.catch(() => {}); await turn(); await f.join(4);
  gate.resolve(); f.hooks.delete('candidate:eligibility'); await selecting; await turn();
  assert.equal(f.rows.size, 1); assert.deepEqual([...f.rows.values()].map(row => [row.user_a_id, row.user_b_id]), [[fid(1), fid(2)]]);
  assert.equal(f.engine.state.account(fid(3)).state, 'QUEUED'); assert.equal(f.engine.state.account(fid(4)).state, 'QUEUED');
  f.clock.advance(250); await f.drive(3); assert.equal(f.engine.gauges().matches, 2);
});

test('MM-STATE-011: skip cooldown leaves the current match intact until its exact two-second boundary', async t => {
  const f = await setup(t); await f.join(1); await f.join(2); await f.drive(3);
  await f.engine.skip('c1', f.engine.state.account(fid(1)).matchId); const acceptedAt = f.clock.now();
  await f.engine.join('c2'); await f.engine.step(); await turn(); await f.engine.step(); await turn();
  const next = f.engine.state.account(fid(1)).matchId; assert.ok(next);
  await assert.rejects(f.engine.skip('c1', next), { code: 'SKIP_COOLDOWN' }); assert.equal(f.engine.gauges().matches, 1);
  f.clock.advance(acceptedAt + 1999 - f.clock.now()); await assert.rejects(f.engine.skip('c1', next), { code: 'SKIP_COOLDOWN' });
  f.clock.advance(1); assert.equal((await f.engine.skip('c1', next)).code, 'SKIPPED');
});

test('MM-PERF-009: candidate and pass rate bounds apply across repeated ticks with no waiting SQL lease', async t => {
  const f = await setup(t); for (let n = 1; n <= 8; n++) await f.join(n);
  for (let a = 1; a <= 8; a++) for (let b = a + 1; b <= 8; b++) f.blocked.add([fid(a), fid(b)].join(':'));
  for (let n = 0; n < 80; n++) { await f.engine.step(); await turn(); f.clock.advance(25); }
  const calls = f.log.filter(l => l.name.startsWith('candidate:'));
  for (const call of calls) assert.ok(calls.filter(other => other.at > call.at - 1000 && other.at <= call.at).length <= 20);
  assert.equal(f.engine.gauges().matches, 0); assert.equal(f.engine.gauges().allocated, 8);
  assert.equal(f.engine.gauges().metrics.candidateStatements, calls.length); assert.ok(f.engine.gauges().metrics.passes <= 8);
});

test('MM-PERF-009: 100-account slices retain the sweep cursor and never spin through the entire queue', async t => {
  const f = await setup(t); for (let n = 1; n <= 205; n++) await f.join(n);
  f.engine.state.queued = () => { throw new Error('Engine must not take a bulk queue snapshot'); };
  const seen = []; f.hooks.set('candidate:eligibility', actors => { seen.push(actors.length); });
  f.hooks.set('candidate:blocks', ({ anchor, candidates }) => { for (const id of candidates) f.blocked.add([anchor, id].sort().join(':')); });
  for (let n = 0; n < 10 && seen.length < 2; n++) {
    const before = f.engine.gauges().metrics.selectionAccounts; await f.engine.step(); await turn();
    assert.ok(f.engine.gauges().metrics.selectionAccounts - before <= 100, 'all cursor visits and processing count toward the slice');
  }
  assert.deepEqual(seen, [101, 101]); assert.equal(f.engine.gauges().metrics.candidateStatements, 4);
  await f.engine.step(); await turn(); assert.equal(seen.length, 2); // no token wait with a leased connection
  f.clock.advance(50); await f.engine.step(); await turn(); assert.equal(seen.at(-1), 5);
});

test('MM-PERF-009: five milliseconds of synchronous candidate cleanup yields with the same batch and no duplicate SQL', async t => {
  const f = await setup(t); for (let n = 1; n <= 8; n++) await f.join(n);
  for (let n = 2; n <= 8; n++) f.users.get(fid(n)).eligible = false;
  f.hooks.set('notify', batch => { if (batch.some(n => n.payload.snapshot.state === 'IDLE')) f.clock.advance(5); });
  await f.engine.step(); await turn();
  assert.equal(f.engine.gauges().queued, 7); assert.equal(f.engine.gauges().metrics.candidateStatements, 2);
  await f.engine.step(); await turn(); assert.equal(f.engine.gauges().queued, 6);
  assert.equal(f.engine.gauges().metrics.candidateStatements, 2, 'batch resumption must not repeat its read SQL');
  f.hooks.delete('notify'); await f.drive(3); assert.equal(f.engine.gauges().queued, 1);
});

test('MM-PERF-006/011: recovery capacity is reserved before writes and cannot evict active obligations', async t => {
  const f = await setup(t, { limits: { recovery: 1 } }); for (let n = 1; n <= 4; n++) await f.join(n);
  await f.drive(3); assert.equal(f.engine.gauges().jobs, 1); assert.equal(f.engine.gauges().matches, 1); assert.equal(f.engine.gauges().queued, 2);
  const matchId = f.engine.state.account(fid(1)).matchId; await f.engine.leave('c1', { matchId }); await f.drive(3);
  assert.equal(f.engine.gauges().matches, 1); assert.equal(f.engine.state.account(fid(3)).state, 'MATCHED');
});

test('MM-PERF-011: exact-key reconciliation backoff is 1/2/4 seconds with no silent retry or lost capacity', async t => {
  const f = await setup(t);
  f.hooks.set('create:response', () => { f.hooks.delete('create:response'); throw new FoundationError('WRITE_OUTCOME_UNKNOWN', 503); });
  f.hooks.set('reconcile', () => { throw new FoundationError('SERVICE_UNAVAILABLE', 503); });
  await f.join(1); await f.join(2); await f.engine.step(); await turn();
  for (const at of [0, 999, 1000, 2999, 3000, 6999, 7000]) {
    f.clock.advance(at - f.clock.now()); await f.engine.step(); await turn(); assert.equal(f.engine.gauges().held, 2);
  }
  assert.deepEqual(f.log.filter(l => l.name === 'reconcile').map(l => l.at), [0, 1000, 3000, 7000]);
  assert.equal(f.rows.size, 1); assert.equal(f.engine.gauges().metrics.reservations, 1);
  f.hooks.clear(); f.clock.advance(8000); await f.engine.step(); await turn(); assert.equal(f.engine.gauges().held, 0);
});

test('MM-QUEUE-012/MM-PERF-006: one scheduler timer wakes at search expiry and stops without leaks', async t => {
  const f = await setup(t); await f.join(1); f.engine.start(); assert.equal(f.clock.jobs.size, 1);
  for (let n = 0; n < 10; n++) { f.clock.advance(250); await turn(); assert.equal(f.clock.jobs.size, 1); }
  f.clock.advance(117500); await turn(); assert.equal(f.engine.state.snapshot('c1').state, 'IDLE');
  f.engine.stop(); assert.equal(f.clock.jobs.size, 0); assert.equal(f.engine.gauges().schedulerTimers, 0);
});

for (const seed of [1, 7, 42, 12345]) test('MM-RACE-001/007/MM-STATE-014 reproducible operation trace seed=' + seed, async t => {
  let value = seed;
  const random = n => { value ^= value << 13; value ^= value >>> 17; value ^= value << 5; return (value >>> 0) % n; };
  const f = await setup(t, { randomIndex: random }); for (let n = 1; n <= 12; n++) await f.connect(n);
  const revisions = new Map();
  for (let step = 0; step < 100; step++) {
    const n = random(12) + 1, id = 'c' + n;
    if (!f.engine.state.connection(id)) await f.connect(n);
    const a = f.engine.state.account(fid(n)), before = f.engine.state.snapshot(id); let operation;
    if (a.state === 'IDLE') operation = random(3) ? f.engine.join(id) : f.engine.leave(id);
    else if (a.state === 'QUEUED' || a.state === 'MATCHING') operation = random(2) ? f.engine.cancel(id, a.search.searchId) : f.engine.join(id);
    else operation = random(2) ? f.engine.leave(id, { matchId: a.matchId }) : f.engine.skip(id, a.matchId);
    try { await operation; }
    catch (cause) {
      assert.ok(cause.code === 'SKIP_COOLDOWN' && a.lastSkip !== null || cause.code === 'SERVICE_UNAVAILABLE' && before.availability !== 'READY', 'only deliberately inadmissible trace intents may fail');
    }
    if (random(10) === 0) f.engine.disconnect(id);
    await f.engine.step(); await turn(); f.clock.advance(random(50)); f.engine.assertInvariants();
    for (let user = 1; user <= 12; user++) {
      const revision = f.engine.state.account(fid(user)).revision; assert.ok(revision >= (revisions.get(user) ?? 0)); revisions.set(user, revision);
    }
  }
  const byRevision = new Map();
  for (const notification of f.notifications) {
    const snapshot = notification.payload.snapshot, key = notification.connectionId + ':' + snapshot.revision;
    if (byRevision.has(key)) assert.deepEqual(snapshot, byRevision.get(key)); else byRevision.set(key, snapshot);
  }
});
