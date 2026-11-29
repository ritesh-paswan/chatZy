import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MatchState, ACCOUNT_STATES } from '../src/matchmaking/state.js';
import { CandidatePool, TokenBudget, POLICY, policyLimits } from '../src/matchmaking/policy.js';
import { fid } from './helpers/foundation-store.js';

function fixture(limits = {}) {
  let now = 0, id = 10000;
  const state = new MatchState({ epoch: fid(8000), scope: fid(8001), now: () => now, wall: () => 1000000 + now,
    id: () => fid(id++), limits, audit: true });
  state.setAvailability('READY');
  const actor = n => ({ userId: fid(n), sessionId: fid(n + 2000), tokenExpiresAt: 5000000 });
  const connect = (n, connection = 'c' + n) => { state.register(connection, actor(n)); return connection; };
  const join = n => { const c = connect(n); return state.enqueue(c); };
  const reserve = () => state.reserve(...state.queued().slice(0, 2));
  const active = r => ({ id: r.id, creation_key: r.creationKey, deployment_id: state.scope, server_epoch: state.epoch,
    user_a_id: r.captures[0].userId, user_b_id: r.captures[1].userId, status: 'ACTIVE', publication_state: 'UNPUBLISHED', started_at: 1000000 + now });
  return { state, actor, connect, join, reserve, active, advance: ms => { now += ms; }, now: () => now };
}

test('MM-STATE-002/003, MM-OWN-002/003: initialization, first owner and duplicate queue admission', () => {
  const f = fixture(); assert.deepEqual(ACCOUNT_STATES, ['OFFLINE', 'IDLE', 'QUEUED', 'MATCHING', 'MATCHED']);
  f.connect(1); const before = f.state.snapshot('c1'); assert.equal(before.state, 'IDLE'); assert.equal(before.ownership, 'none');
  f.connect(1, 'secondary'); const joined = f.state.enqueue('c1');
  assert.equal(f.state.snapshot('c1').revision, before.revision + 1);
  assert.deepEqual(f.state.enqueue('c1').search, joined.search);
  assert.throws(() => f.state.enqueue('secondary'), { code: 'OWNERSHIP_CONFLICT' });
  assert.equal(f.state.gauges().allocated, 1); assert.equal(f.state.snapshot('secondary').search, null);
  assert.equal(f.state.snapshot('secondary').ownership, 'other'); f.state.assertInvariants();
});

test('MM-QUEUE-011/017/018: capacity includes H; rollback preserves original order and allocations at capacity', () => {
  const f = fixture({ capacity: 4 }); for (let n = 1; n <= 4; n++) f.join(n);
  const original = f.state.queued(), r = f.reserve();
  assert.equal(f.state.gauges().queued, 2); assert.equal(f.state.gauges().held, 2); assert.equal(f.state.gauges().allocated, 4);
  f.connect(5); assert.throws(() => f.state.enqueue('c5'), { code: 'QUEUE_FULL' }); assert.equal(f.state.snapshot('c5').ownership, 'none');
  f.state.invalidateReservation(r.id); f.state.rollback(r.id, new Set(r.captures.map(c => c.userId)));
  assert.deepEqual(f.state.queued().map(c => [c.searchId, c.ticket, c.deadline]), original.map(c => [c.searchId, c.ticket, c.deadline]));
  assert.equal(f.state.gauges().allocated, 4); assert.equal(f.state.rollback(r.id, new Set()), null);
});

test('MM-STATE-004/005, MM-RACE-002: synchronous reservation winner and atomic two-index publication', () => {
  const f = fixture(); for (const n of [1, 2, 3]) f.join(n); const list = f.state.queued();
  const r = f.state.reserve(list[0], list[1]); assert.equal(f.state.reserve(list[1], list[2]), null);
  assert.equal(f.state.snapshot('c1').state, 'MATCHING'); assert.equal(f.state.snapshot('c2').state, 'MATCHING');
  const row = f.active(r); f.state.publish(r.id, row);
  assert.equal(f.state.gauges().matchMappings, 2); assert.equal(f.state.gauges().held, 0);
  assert.equal(f.state.snapshot('c1').state, 'MATCHED'); assert.equal(f.state.snapshot('c2').state, 'MATCHED');
  assert.equal(f.state.publicationProof(row), true); assert.equal(f.state.publicationProof({ ...row, publication_state: 'ABORTED' }), false);
  assert.throws(() => f.state.publish(r.id, row), { code: 'STALE_SEARCH' });
});

test('MM-QUEUE-019, MM-STATE-008/015: cancelled/disconnected reservations retain H until definitive settlement', () => {
  const f = fixture({ capacity: 2 }); f.join(1); f.join(2); const r = f.reserve();
  const cancelled = f.state.cancel('c1', r.captures[0].searchId); assert.equal(cancelled.settled, false);
  assert.equal(f.state.snapshot('c1').state, 'IDLE'); assert.equal(f.state.snapshot('c1').ownership, 'none');
  assert.equal(f.state.snapshot('c1').availability, 'RECOVERING'); f.state.disconnect('c1');
  f.advance(120000); assert.equal(f.state.gauges().held, 2);
  f.connect(3); assert.throws(() => f.state.enqueue('c3'), { code: 'QUEUE_FULL' });
  f.state.rollback(r.id, new Set([fid(2)])); assert.equal(f.state.gauges().allocated, 0);
  assert.equal(f.state.account(fid(1)).state, 'OFFLINE'); assert.equal(f.state.snapshot('c2').state, 'IDLE');
});

test('MM-STATE-006/007/013: counterpart requeue, exact cancellation and stale callbacks do not touch new search', () => {
  const f = fixture(); f.join(1); f.join(2); const r = f.reserve(), old = r.captures[0];
  f.state.cancel('c1', old.searchId); f.state.rollback(r.id, new Set([fid(2)]));
  assert.equal(f.state.account(fid(2)).search.ticket, r.captures[1].ticket);
  assert.equal(f.state.cancel('c1', old.searchId).code, 'ALREADY_CANCELLED');
  const next = f.state.enqueue('c1'); assert.notEqual(next.search.searchId, old.searchId);
  assert.throws(() => f.state.cancel('c1', old.searchId), { code: 'STALE_SEARCH' });
  assert.equal(f.state.rollback(r.id, new Set()), null); assert.equal(f.state.account(fid(1)).search.searchId, next.search.searchId);
});

test('MM-OWN-007, MM-STATE-010/014: ending retains counterpart idle owner and monotonic revisions', () => {
  const f = fixture(); f.join(1); f.join(2); f.connect(2, 'secondary'); const r = f.reserve(); f.state.publish(r.id, f.active(r));
  const revision = f.state.snapshot('c2').revision;
  const ending = f.state.end(r.id, { initiator: fid(1), release: true, reason: 'left', endedAt: 1000010 });
  assert.equal(ending.endedAt, 1000010); assert.equal(f.state.end(r.id), null);
  assert.equal(f.state.snapshot('c1').ownership, 'none'); assert.equal(f.state.snapshot('c2').ownership, 'self');
  assert.equal(f.state.snapshot('c2').revision, revision + 1); assert.equal(f.state.snapshot('c2').availability, 'RECOVERING');
  f.state.confirmEnd(r.id); assert.equal(f.state.snapshot('c2').revision, revision + 2);
  assert.throws(() => f.state.enqueue('secondary'), { code: 'OWNERSHIP_CONFLICT' });
  f.state.releaseIdle('c2'); assert.equal(f.state.enqueue('secondary').code, 'JOINED');
});

for (const secondary of [false, true]) test('MM-STATE-015, MM-OWN-005/006: owner disconnect never promotes/restores; secondary=' + secondary, () => {
  const f = fixture(); f.join(1); f.join(2); if (secondary) f.connect(1, 'second'); const r = f.reserve(); f.state.publish(r.id, f.active(r));
  const result = f.state.disconnect('c1'); assert.equal(result.ending.id, r.id); assert.equal(f.state.gauges().matches, 0);
  assert.equal(f.state.account(fid(1)).state, secondary ? 'IDLE' : 'OFFLINE'); assert.equal(f.state.account(fid(1)).owner, null);
  f.state.confirmEnd(r.id); if (!secondary) f.connect(1, 'new');
  assert.equal(f.state.snapshot(secondary ? 'second' : 'new').state, 'IDLE');
  assert.equal(f.state.snapshot(secondary ? 'second' : 'new').ownership, 'none');
});

test('MM-STATE-016: availability overlay has revisions, draining is irreversible', () => {
  const f = fixture(); f.join(1); const revision = f.state.snapshot('c1').revision;
  f.state.setAvailability('RECOVERING'); assert.equal(f.state.snapshot('c1').revision, revision + 1);
  assert.equal(f.state.snapshot('c1').state, 'QUEUED'); f.state.setAvailability('RECOVERING');
  assert.equal(f.state.snapshot('c1').revision, revision + 1); f.state.setAvailability('READY');
  f.state.setAvailability('DRAINING'); assert.equal(f.state.setAvailability('READY'), false);
  f.connect(2); assert.throws(() => f.state.enqueue('c2'), { code: 'SERVICE_UNAVAILABLE' });
});

test('MM-OWN-010/MM-PERF-006: presence, retained account bounds and offline reclamation', () => {
  const f = fixture({ connectionsPerAccount: 2, connections: 3, onlineAccounts: 2, retainedAccounts: 2 });
  f.connect(1); f.connect(1, 'second'); assert.throws(() => f.connect(1, 'third'), { code: 'BUSY' });
  f.connect(2); assert.throws(() => f.connect(3), { code: 'BUSY' });
  f.state.disconnect('c1'); f.state.disconnect('second'); f.state.disconnect('c2'); f.advance(POLICY.offlineMs);
  const batch = f.state.sweepBatch(); assert.equal(batch.done, true); assert.equal(f.state.gauges().accounts, 0);
  assert.equal(f.state.gauges().online, 0); f.connect(3); assert.equal(f.state.snapshot('c3').state, 'IDLE');
});

test('MM-SEC-020 model: per-connection projections contain no private participant identity', () => {
  const f = fixture(); f.join(1); f.join(2); f.connect(1, 'secondary'); const r = f.reserve(); f.state.publish(r.id, f.active(r));
  const owner = f.state.snapshot('c1'), secondary = f.state.snapshot('secondary');
  assert.deepEqual(Object.keys(owner), ['epoch', 'revision', 'state', 'ownership', 'availability', 'search', 'match']);
  assert.deepEqual(owner.match.partner, { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true });
  assert.equal(secondary.match, null); assert.equal(secondary.search, null);
  const text = JSON.stringify([owner, secondary]);
  for (const secret of [fid(1), fid(2), fid(2001), fid(2002), r.roomKey, 'c1', 'c2']) assert.equal(text.includes(secret), false);
  owner.match.partner.label = 'modified'; assert.equal(f.state.snapshot('c1').match.partner.label, 'Verified partner');
});

test('MM-QUEUE-009/013/014: oldest ten non-recent candidates, deterministic bounded randomness and exact recent expiry', () => {
  const ordered = Array.from({ length: 25 }, (_, i) => ({ userId: fid(i + 2), ticket: i }));
  const pool = new CandidatePool(fid(1), ordered.slice(0, 12).map(c => ({ userId: c.userId, at: 0 })), 59999);
  for (const c of ordered) pool.add(c, true, false);
  assert.equal(pool.full, true); assert.deepEqual(pool.preferred.map(c => c.userId), ordered.slice(12, 22).map(c => c.userId));
  for (let i = 0; i < 10; i++) assert.equal(pool.choose(() => i), ordered[12 + i]);
  const recent = new CandidatePool(fid(1), [{ userId: fid(2), at: 0 }], 59999); recent.add(ordered[0], true, false);
  assert.equal(recent.choose(() => 0), ordered[0]);
  const expired = new CandidatePool(fid(1), [{ userId: fid(2), at: 0 }], 60000); expired.add(ordered[0], true, false);
  assert.equal(expired.preferred.length, 1); assert.throws(() => pool.choose(() => 10), { code: 'ENGINE_RANDOM_INVALID' });
});

test('MM-PERF-009: token budgets enforce four passes/s and twenty candidate reads/s with fixed bursts', () => {
  let at = 0; const passes = new TokenBudget(4, 1, () => at), reads = new TokenBudget(20, 4, () => at);
  assert.equal(passes.take(), true); assert.equal(passes.take(), false); assert.equal(passes.wait(), 250);
  for (let i = 0; i < 4; i++) assert.equal(reads.take(), true); assert.equal(reads.take(), false);
  at = 49; assert.equal(reads.take(), false); at = 50; assert.equal(reads.take(), true);
  at = 249; assert.equal(passes.take(), false); at = 250; assert.equal(passes.take(), true);
  at = 1250; assert.equal(passes.take(), true); assert.equal(passes.take(), false); // no stored pass burst
  assert.throws(() => policyLimits({ reservationMs: 9000 }), { code: 'ENGINE_CONFIGURATION_INVALID' });
  assert.throws(() => policyLimits({ capacity: 1001 }), { code: 'ENGINE_CONFIGURATION_INVALID' });
});

test('MM-PERF-006: a full 1000-allocation queue has unique tickets, constant-capacity reserve/rollback', () => {
  const f = fixture(); for (let n = 1; n <= 1000; n++) f.join(n);
  assert.equal(f.state.gauges().allocated, 1000); const r = f.reserve();
  f.connect(1001); assert.throws(() => f.state.enqueue('c1001'), { code: 'QUEUE_FULL' });
  f.state.invalidateReservation(r.id); f.state.rollback(r.id, new Set(r.captures.map(c => c.userId)));
  assert.equal(f.state.queued()[0].ticket, 1); assert.equal(f.state.gauges().allocated, 1000); f.state.assertInvariants();
});

const graph = {
  OFFLINE: ['OFFLINE', 'IDLE'], IDLE: ['OFFLINE', 'IDLE', 'QUEUED'],
  QUEUED: ['OFFLINE', 'IDLE', 'QUEUED', 'MATCHING'],
  MATCHING: ['OFFLINE', 'IDLE', 'QUEUED', 'MATCHING', 'MATCHED'], MATCHED: ['OFFLINE', 'IDLE', 'MATCHED']
};
for (const from of ACCOUNT_STATES) for (const to of ACCOUNT_STATES) test('MM-STATE-001 complete graph: ' + from + ' -> ' + to, () => {
  const f = fixture(); f.connect(1); f.connect(2); let captures, r;
  if (['QUEUED', 'MATCHING', 'MATCHED'].includes(from)) { f.state.enqueue('c1'); f.state.enqueue('c2'); captures = f.state.queued(); }
  if (['MATCHING', 'MATCHED'].includes(from)) r = f.reserve();
  if (from === 'MATCHED') f.state.publish(r.id, f.active(r));
  if (from === 'OFFLINE') f.state.disconnect('c1');
  const original = f.state.account(fid(1)); assert.equal(original.state, from);
  let rejected = false;
  try {
    if (to === 'OFFLINE') f.state.disconnect('c1');
    else if (to === 'IDLE') {
      if (from === 'OFFLINE') f.connect(1);
      else if (from === 'QUEUED' || from === 'MATCHING') f.state.cancel('c1', original.search.searchId);
      else if (from === 'MATCHED') f.state.end(r.id, { initiator: fid(1), release: true });
      else f.state.releaseIdle('c1');
    } else if (to === 'QUEUED') {
      if (from === 'MATCHING') { f.state.invalidateReservation(r.id); f.state.rollback(r.id, new Set([fid(1), fid(2)])); }
      else f.state.enqueue('c1');
    } else if (to === 'MATCHING') {
      if (from === 'MATCHING') f.state.enqueue('c1');
      else if (!f.state.reserve(...(captures ?? [{ userId: fid(1) }, { userId: fid(2) }]))) rejected = true;
    } else if (to === 'MATCHED') {
      if (from === 'MATCHED') f.state.snapshot('c1');
      else f.state.publish(r?.id ?? fid(999), r ? f.active(r) : {});
    }
  } catch (cause) { rejected = true; assert.equal(cause.name, 'FoundationError'); }
  if (graph[from].includes(to)) { assert.equal(rejected, false); assert.equal(f.state.account(fid(1)).state, to); }
  else { assert.equal(rejected, true); assert.deepEqual(f.state.account(fid(1)), original); }
  f.state.assertInvariants();
});

test('MM-PERF-006: recent-partner memory is capped at 32 and expires incrementally', () => {
  const f = fixture(); f.connect(1);
  for (let other = 2; other <= 41; other++) {
    f.connect(other); f.state.enqueue('c1'); f.state.enqueue('c' + other); const r = f.reserve();
    f.state.publish(r.id, f.active(r)); f.state.end(r.id); f.state.confirmEnd(r.id);
    assert.ok(f.state.account(fid(1)).recent.length <= 32); f.state.assertInvariants();
  }
  assert.equal(f.state.account(fid(1)).recent.length, 32); f.advance(60000);
  while (!f.state.sweepBatch().done) { /* Incremental bounded maintenance. */ }
  assert.equal(f.state.account(fid(1)).recent.length, 0);
});
