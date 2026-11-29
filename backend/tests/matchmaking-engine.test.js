import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineFixture, turn } from './helpers/engine-fixture.js';
import { FoundationError } from '../src/matchmaking/validation.js';
import { fid } from './helpers/foundation-store.js';

async function setup(t, options) { const f = await engineFixture(options); t.after(() => f.cleanup()); return f; }

test('MM-QUEUE-001/002: empty and single queues make no candidate SQL or self-match', async t => {
  const f = await setup(t); await f.drive(5); assert.equal(f.engine.gauges().metrics.candidateStatements, 0);
  await f.join(1); await f.drive(5); assert.equal(f.engine.state.account(fid(1)).state, 'QUEUED');
  assert.equal(f.engine.gauges().matches, 0); assert.equal(f.engine.gauges().metrics.candidateStatements, 0);
});

for (const count of [2, 5, 6]) test('MM-QUEUE-003/004/005: unique healthy pairing for population ' + count, async t => {
  const f = await setup(t); for (let n = 1; n <= count; n++) await f.join(n);
  const queuedIndex = f.notifications.findIndex(n => n.event === 'match:queued'); assert.ok(queuedIndex >= 0);
  await f.drive(); assert.equal(f.engine.gauges().matches, Math.floor(count / 2));
  assert.equal(f.engine.gauges().queued, count % 2); assert.equal(f.engine.gauges().held, 0);
  assert.equal(f.engine.gauges().metrics.publishedCompletionFailures, 0, 'normal publication must not invalidate its own completion guard');
  assert.equal([...f.rows.values()].filter(row => row.publication_state === 'PUBLISHED').length, Math.floor(count / 2));
  const found = f.notifications.filter(n => n.event === 'match:found'); assert.equal(found.length, 2 * Math.floor(count / 2));
  assert.equal(new Set(found.map(n => n.connectionId)).size, found.length);
  assert.ok(found.every(n => n.payload.snapshot.state === 'MATCHED')); f.engine.assertInvariants();
});

test('MM-OWN-002/003, MM-QUEUE-006/007: concurrent tabs and duplicate joins cannot steal ownership', async t => {
  const f = await setup(t); await f.connect(1); await f.connect(1, 'second');
  const one = f.engine.join('c1'), two = f.engine.join('second');
  const rejected = assert.rejects(two, { code: 'OWNERSHIP_CONFLICT' });
  assert.equal((await one).code, 'JOINED'); await rejected;
  const before = f.engine.state.account(fid(1)).search;
  assert.equal((await f.engine.join('c1')).code, 'ALREADY_QUEUED'); assert.deepEqual(f.engine.state.account(fid(1)).search, before);
  assert.equal(f.engine.gauges().allocated, 1); assert.equal(f.engine.state.snapshot('second').search, null);
});

test('MM-QUEUE-010: incompatible oldest waiter does not prevent a later compatible pair', async t => {
  const f = await setup(t); for (let n = 1; n <= 4; n++) await f.join(n);
  for (const n of [2, 3, 4]) f.blocked.add([fid(1), fid(n)].join(':'));
  await f.drive(); assert.equal(f.engine.gauges().matches, 1); assert.equal(f.engine.state.account(fid(1)).state, 'QUEUED');
  assert.equal([...f.rows.values()][0].user_a_id, fid(2)); assert.equal([...f.rows.values()][0].user_b_id, fid(3));
});

test('MM-QUEUE-012, MM-STATE-007: exact search expiry releases ownership once', async t => {
  const f = await setup(t); await f.join(1); const search = f.engine.state.account(fid(1)).search;
  f.clock.advance(119999); await f.engine.step(); assert.equal(f.engine.state.snapshot('c1').state, 'QUEUED');
  f.clock.advance(1); await f.engine.step();
  assert.equal(f.engine.state.snapshot('c1').state, 'IDLE'); assert.equal(f.engine.state.snapshot('c1').ownership, 'none');
  assert.equal(f.engine.gauges().allocated, 0); assert.equal(f.notifications.filter(n => n.event === 'match:timeout' && n.payload.searchId === search.searchId).length, 1);
});

test('MM-RACE-004/007: cancellation while PENDING response waits prevents publication and preserves counterpart priority', async t => {
  const f = await setup(t), gate = f.defer(); f.hooks.set('create:response', () => gate.promise);
  await f.join(1); await f.join(2); const original = f.engine.state.account(fid(2)).search;
  await f.engine.step(); await turn(); assert.equal(f.engine.gauges().held, 2);
  const cancelled = f.engine.cancel('c1', f.engine.state.account(fid(1)).search.searchId); cancelled.catch(() => {});
  await turn(); assert.equal(f.engine.state.snapshot('c1').state, 'IDLE'); assert.equal(f.engine.gauges().held, 2);
  assert.equal(f.log.filter(l => l.name === 'reconcile').length, 0); gate.resolve(); f.hooks.delete('create:response');
  await f.drive(6); assert.equal((await cancelled).code, 'CANCELLED');
  assert.equal(f.notifications.filter(n => n.event === 'match:found').length, 0);
  assert.equal([...f.rows.values()][0].publication_state, 'ABORTED');
  assert.deepEqual(f.engine.state.account(fid(2)).search, original); assert.equal(f.engine.gauges().held, 0);
});

test('MM-STATE-011, MM-RACE-003: simultaneous skips have one winner and one new search', async t => {
  const f = await setup(t); await f.join(1); await f.join(2); await f.drive(3);
  const matchId = f.engine.state.account(fid(1)).matchId;
  const first = f.engine.skip('c1', matchId), second = f.engine.skip('c2', matchId);
  second.catch(() => {}); await f.drive(5);
  assert.equal((await first).code, 'SKIPPED'); await assert.rejects(second, { code: 'STALE_MATCH' });
  assert.equal(f.engine.state.account(fid(1)).state, 'QUEUED'); assert.equal(f.engine.state.account(fid(2)).state, 'IDLE');
  assert.equal(f.engine.state.snapshot('c2').ownership, 'self'); assert.equal(f.engine.gauges().allocated, 1);
});

test('MM-RACE-014/015, MM-QUEUE-019: lost creation COMMIT retains stable-key responsibility through locked reconciliation', async t => {
  const f = await setup(t), unavailable = f.defer();
  f.hooks.set('create:response', () => { f.hooks.delete('create:response'); throw new FoundationError('WRITE_OUTCOME_UNKNOWN', 503); });
  f.hooks.set('reconcile', () => unavailable.promise);
  await f.join(1); await f.join(2); await f.engine.step(); await turn();
  const creationKey = [...f.rows.values()][0].creation_key; assert.equal(f.engine.gauges().held, 2);
  f.engine.step(); await turn(); f.engine.disconnect('c1'); f.clock.advance(120000);
  assert.equal(f.engine.gauges().held, 2); assert.equal(f.engine.state.account(fid(1)).state, 'OFFLINE');
  unavailable.resolve(); f.hooks.delete('reconcile'); await f.drive(8, 1000);
  assert.equal(f.engine.gauges().held, 0); assert.equal(f.rows.size, 1); assert.equal([...f.rows.values()][0].creation_key, creationKey);
  assert.equal([...f.rows.values()][0].publication_state, 'ABORTED'); assert.equal(f.engine.gauges().matches, 0);
});
