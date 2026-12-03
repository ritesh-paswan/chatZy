import './helpers/unit-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gatewayFixture } from './helpers/gateway-fixture.js';
import { fid } from './helpers/foundation-store.js';
import { turn } from './helpers/engine-fixture.js';

test('eligible initialization emits complete IDLE and never searches automatically', async t => {
  const h = await gatewayFixture(t), c = await h.connection();
  assert.deepEqual(c.socket.outbound.map(x => x.event), ['match:state']);
  const s = c.socket.outbound[0].payload.snapshot; assert.equal(s.state, 'IDLE'); assert.equal(s.ownership, 'none'); assert.equal(s.search, null); assert.equal(h.engine.gauges().allocated, 0);
  assert.equal((await h.send(c, 'match:status')).code, 'STATE');
});
test('missing Origin has no presence and cannot execute a business event', async t => {
  const h = await gatewayFixture(t), c = await h.connection(1, { origin: undefined });
  assert.equal(h.engine.gauges().connections, 0); assert.equal((await h.send(c, 'match:join')).code, 'ORIGIN_NOT_ALLOWED'); assert.equal(h.reads(), 0);
});
test('schemas precede database work, missing ack has no effect and extra positional fields are rejected', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), before = h.reads();
  assert.equal((await h.send(c, 'match:join', { userId: fid(9) })).code, 'INVALID_PAYLOAD');
  c.socket.fire('match:join', h.payload(c)); await turn();
  assert.equal(h.reads(), before); assert.equal(h.engine.gauges().allocated, 0);
});
test('join/cancel original receipt is replayed after ownership release without affecting a newer search', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), joined = await h.send(c, 'match:join'); assert.equal(joined.code, 'JOINED');
  const p = h.payload(c, { searchId: joined.snapshot.search.searchId }), cancelled = await c.socket.request('match:cancel', p); assert.equal(cancelled.code, 'CANCELLED');
  const next = await h.send(c, 'match:join'); assert.equal(next.code, 'JOINED');
  const replay = await c.socket.request('match:cancel', p); assert.deepEqual(replay, cancelled);
  assert.equal(h.engine.state.snapshot(c.socket.id).search.searchId, next.snapshot.search.searchId);
  assert.equal((await c.socket.request('match:leave', { ...p, searchId: null, matchId: null })).code, 'REQUEST_ID_REUSED');
});
test('changed connection generation cannot replay an old completed request', async t => {
  const h = await gatewayFixture(t), first = await h.connection(), p = h.payload(first), result = await first.socket.request('match:join', p); assert.equal(result.ok, true);
  first.socket.disconnect(); const second = await h.connection();
  assert.equal((await second.socket.request('match:join', p)).code, 'REQUEST_ID_REUSED'); assert.equal(h.engine.gauges().allocated, 0);
});
test('same-ID pending duplicates share one engine result and one admission', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), wait = h.defer(); let calls = 0;
  h.hooks.set('eligibility', async () => { calls++; await wait.promise; });
  const p = h.payload(c), one = c.socket.request('match:join', p); await turn(); const two = c.socket.request('match:join', p); await turn();
  wait.resolve(); const [a, b] = await Promise.all([one, two]); assert.deepEqual(a, b); assert.equal(a.code, 'JOINED'); assert.equal(calls, 1); assert.equal(h.engine.gauges().allocated, 1);
});
test('stale epoch and future revision do not execute mutations; status accepts old epochs', async t => {
  const h = await gatewayFixture(t), c = await h.connection();
  assert.equal((await h.send(c, 'match:join', { epoch: fid(9) })).code, 'STALE_EPOCH');
  assert.equal((await h.send(c, 'match:join', { knownRevision: 100 })).code, 'INVALID_PAYLOAD');
  assert.equal(h.engine.gauges().allocated, 0); assert.equal((await h.send(c, 'match:status', { epoch: fid(9) })).code, 'STATE');
});
test('secondary tabs see redacted state and cannot control another socket', async t => {
  const h = await gatewayFixture(t), owner = await h.connection(), secondary = await h.connection(1, { session: 9 }), joined = await h.send(owner, 'match:join');
  const state = await h.send(secondary, 'match:status'); assert.equal(state.snapshot.ownership, 'other'); assert.equal(state.snapshot.search, null);
  for (const [event, fields] of [['match:cancel', { searchId: joined.snapshot.search.searchId }], ['match:leave', { searchId: null, matchId: null }], ['match:skip', { matchId: fid(7) }], ['safety:block', { matchId: fid(7) }], ['safety:report', { matchId: fid(7), category: 'spam' }]]) assert.equal((await h.send(secondary, event, fields)).code, 'OWNERSHIP_CONFLICT');
  secondary.socket.disconnect(); assert.equal(h.engine.gauges().allocated, 1); owner.socket.disconnect(); assert.equal(h.engine.gauges().allocated, 0);
});
test('null-resource leave invalidates only its originating join pending authorization', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), wait = h.defer(); let calls = 0;
  h.hooks.set('gateway:authorization', async () => { if (++calls === 1) await wait.promise; });
  const joining = h.send(c, 'match:join'); await turn(); const left = await h.send(c, 'match:leave', { searchId: null, matchId: null }); assert.equal(left.code, 'LEFT');
  wait.resolve(); assert.equal((await joining).ok, false); assert.equal(h.engine.gauges().allocated, 0); assert.equal(c.socket.connected, true);
});
test('session fence denies replays and all current sockets before the write, independent session remains valid', async t => {
  const h = await gatewayFixture(t), one = await h.connection(), two = await h.connection(), other = await h.connection(1, { session: 9 }), wait = h.defer();
  const original = h.payload(one), joined = await one.socket.request('match:join', original); assert.equal(joined.code, 'JOINED');
  const revoking = h.fences.revoke(one.actor, { revoke: () => wait.promise });
  assert.equal(h.engine.gauges().allocated, 0); assert.equal((await one.socket.request('match:join', original)).code, 'SERVICE_UNAVAILABLE');
  assert.equal((await h.send(two, 'match:status')).snapshot, null); assert.equal((await h.send(other, 'match:status')).code, 'STATE');
  wait.resolve(); await revoking; assert.equal(one.socket.connected, false); assert.equal(two.socket.connected, false); assert.equal(other.socket.connected, true);
});
test('initialization that crosses logout cannot register after the fence', async t => {
  const h = await gatewayFixture(t), wait = h.defer(); h.hooks.set('gateway:authorization', () => wait.promise);
  const c = await h.connection(1, { wait: false }); await turn(); const write = h.fences.revoke(c.actor, { revoke: async () => {} });
  wait.resolve(); await Promise.all([write, c.initializing]); assert.equal(h.engine.gauges().connections, 0); assert.equal(c.socket.outbound.length, 0); assert.equal(c.socket.connected, false);
});
for (const code of ['SESSION_EXPIRED', 'SESSION_REVOKED', 'ACCOUNT_SUSPENDED', 'ACCOUNT_INELIGIBLE', 'SERVICE_UNAVAILABLE']) test('fresh ' + code + ' cannot replay success or leak a snapshot', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), p = h.payload(c); assert.equal((await c.socket.request('match:join', p)).code, 'JOINED');
  h.authorization.set(c.actor.sessionId, code); const result = await c.socket.request('match:join', p);
  assert.equal(result.code, code); assert.equal(result.snapshot, null); assert.equal(c.socket.connected, false); assert.equal(h.engine.gauges().allocated, 0);
});
test('healthy pair uses fake-room boundaries and emits only generic partner data', async t => {
  const h = await gatewayFixture(t), a = await h.connection(), b = await h.connection(2); await h.send(a, 'match:join'); await h.send(b, 'match:join'); await h.drive(5);
  const found = a.socket.outbound.find(e => e.event === 'match:found'); assert.ok(found); assert.deepEqual(found.payload.partner, { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true });
  for (const c of [a, b]) for (const packet of c.socket.outbound) {
    const text = JSON.stringify(packet); for (const privateValue of [a.actor.userId, b.actor.userId, a.actor.sessionId, b.actor.sessionId, a.socket.id, b.socket.id]) assert.ok(!text.includes(privateValue));
  }
  const secondary = await h.connection(1, { session: 9 }); assert.ok(secondary.socket.outbound.every(x => x.event === 'match:state')); secondary.socket.disconnect(); assert.equal(h.engine.gauges().matches, 1);
  a.socket.disconnect(); await h.drive(5); assert.equal(h.engine.gauges().matches, 0); assert.equal(h.engine.state.snapshot(b.socket.id).state, 'IDLE');
});
test('unavailable safety fails closed; explicit injected safety executes with trusted actor and temporary ownership', async t => {
  const seen = []; const h = await gatewayFixture(t, { safety: { async execute(input) { seen.push(input); return { action: 'report', matchId: input.matchId, result: 'created', reportId: fid(999) }; } } }), c = await h.connection();
  const result = await h.send(c, 'safety:report', { matchId: fid(99), category: 'suspected_underage' }); assert.equal(result.code, 'REPORTED'); assert.equal(result.reportId, fid(999));
  assert.deepEqual(seen[0].actor, c.actor); assert.equal(result.snapshot.ownership, 'none'); assert.equal(c.socket.outbound.filter(x => x.event === 'safety:confirmed').length, 1);
  h.gateway.safety = null; assert.equal((await h.send(c, 'safety:block', { matchId: fid(99) })).code, 'SERVICE_UNAVAILABLE');
});
for (const revision of [0, 'current']) test('exact-search cancellation accepts ' + revision + ' known revision without compare-and-swap', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), joined = await h.send(c, 'match:join');
  const result = await h.send(c, 'match:cancel', { searchId: joined.snapshot.search.searchId, knownRevision: revision === 'current' ? joined.snapshot.revision : revision });
  assert.equal(result.code, 'CANCELLED'); assert.equal(result.snapshot.state, 'IDLE');
});
test('block created/already-existing acknowledgements and confirmations remain private to the initiator', async t => {
  let calls = 0; const h = await gatewayFixture(t, { safety: { async execute(input) { return { action: 'block', matchId: input.matchId, result: calls++ ? 'already_exists' : 'created' }; } } });
  const c = await h.connection(), secondary = await h.connection(1, { session: 9 });
  const first = await h.send(c, 'safety:block', { matchId: fid(99) }), second = await h.send(c, 'safety:block', { matchId: fid(99) });
  assert.equal(first.code, 'BLOCKED'); assert.equal(second.code, 'BLOCK_ALREADY_EXISTS'); assert.equal(first.reportId, null); assert.equal(second.reportId, null);
  assert.equal(c.socket.outbound.filter(x => x.event === 'safety:confirmed').length, 2); assert.equal(secondary.socket.outbound.some(x => x.event === 'safety:confirmed'), false);
});
test('authorized duplicate report acknowledgement preserves the original receipt across new request IDs', async t => {
  let calls = 0; const h = await gatewayFixture(t, { safety: { async execute(input) { return { action: 'report', matchId: input.matchId, result: calls++ ? 'already_exists' : 'created', reportId: fid(903) }; } } }), c = await h.connection();
  const first = await h.send(c, 'safety:report', { matchId: fid(99), category: 'spam' }), second = await h.send(c, 'safety:report', { matchId: fid(99), category: 'other' });
  assert.equal(first.code, 'REPORTED'); assert.equal(second.code, 'DUPLICATE_REPORT'); assert.equal(first.reportId, second.reportId); assert.equal(second.reportId, fid(903));
});
test('matched skip ends exactly one pairing and queues only the initiating owner', async t => {
  const h = await gatewayFixture(t), a = await h.connection(), b = await h.connection(2); await h.send(a, 'match:join'); await h.send(b, 'match:join'); await h.drive(5);
  const matchId = h.engine.state.snapshot(a.socket.id).match.matchId, result = await h.send(a, 'match:skip', { matchId });
  assert.equal(result.code, 'SKIPPED'); assert.equal(result.snapshot.state, 'QUEUED'); assert.equal(h.engine.state.snapshot(b.socket.id).state, 'IDLE'); assert.equal(h.engine.gauges().allocated, 1);
  assert.equal((await h.send(b, 'match:skip', { matchId })).code, 'STALE_MATCH'); assert.equal(h.engine.state.snapshot(b.socket.id).search, null);
});
test('skip cooldown rejection preserves the newly active pairing', async t => {
  const h = await gatewayFixture(t), a = await h.connection(), b = await h.connection(2); await h.send(a, 'match:join'); await h.send(b, 'match:join'); await h.drive(5);
  await h.send(a, 'match:skip', { matchId: h.engine.state.snapshot(a.socket.id).match.matchId }); await h.send(b, 'match:join'); await h.drive(5);
  const matchId = h.engine.state.snapshot(a.socket.id).match.matchId, result = await h.send(a, 'match:skip', { matchId });
  assert.equal(result.code, 'SKIP_COOLDOWN'); assert.ok(result.retryAfterMs > 0); assert.equal(h.engine.state.snapshot(a.socket.id).match.matchId, matchId); assert.equal(h.engine.gauges().matches, 1);
});
test('matched leave releases the initiator and fresh/replayed termination never repeats persistence', async t => {
  const h = await gatewayFixture(t), a = await h.connection(), b = await h.connection(2); await h.send(a, 'match:join'); await h.send(b, 'match:join'); await h.drive(5);
  const matchId = h.engine.state.snapshot(a.socket.id).match.matchId, p = h.payload(a, { searchId: null, matchId });
  const left = await a.socket.request('match:leave', p); assert.equal(left.code, 'LEFT'); assert.equal(left.snapshot.state, 'IDLE'); assert.equal(left.snapshot.ownership, 'none');
  assert.deepEqual(await a.socket.request('match:leave', p), left); assert.equal((await h.send(a, 'match:leave', { searchId: null, matchId })).code, 'ALREADY_ENDED');
  assert.equal(h.log.filter(x => x.name === 'end:before').length, 1); assert.equal(h.engine.gauges().matches, 0);
});
for (const event of ['match:join', 'match:cancel', 'match:skip', 'match:leave', 'match:status', 'safety:block', 'safety:report']) test(event + ': fresh authorization precedes resource/state checks and produces no unauthorized effects', async t => {
  const h = await gatewayFixture(t), c = await h.connection(); h.authorization.set(c.actor.sessionId, 'SESSION_REVOKED');
  const fields = event === 'match:cancel' ? { searchId: fid(99) } : event === 'match:leave' ? { searchId: null, matchId: null } : event === 'safety:report' ? { matchId: fid(99), category: 'other' } : ['match:skip', 'safety:block'].includes(event) ? { matchId: fid(99) } : {};
  const result = await h.send(c, event, fields); assert.equal(result.code, 'SESSION_REVOKED'); assert.equal(result.snapshot, null); assert.equal(h.engine.gauges().allocated, 0); assert.equal(h.rows.size, 0);
});
