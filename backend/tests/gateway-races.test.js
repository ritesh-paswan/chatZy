import './helpers/unit-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gatewayFixture } from './helpers/gateway-fixture.js';
import { turn } from './helpers/engine-fixture.js';
import { fid } from './helpers/foundation-store.js';
import { RequestLedger } from '../src/matchmaking/gateway-policy.js';
import { FoundationError } from '../src/matchmaking/validation.js';
import { withDeadline, recordCommit, currentDeadline } from '../src/matchmaking/deadline.js';
import { observeDeadline } from '../src/matchmaking/response-deadline.js';

test('original eight-second handler deadline responds once while authorization remains owned', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), wait = h.defer(); let calls = 0;
  h.hooks.set('gateway:authorization', () => wait.promise);
  const p = h.payload(c), response = new Promise(resolve => c.socket.fire('match:join', p, result => { calls++; resolve(result); }));
  await turn(); h.clock.advance(8000); const result = await response; assert.equal(result.code, 'SERVICE_UNAVAILABLE'); assert.equal(result.snapshot, null);
  assert.equal(h.gateway.gauges().pending, 1); assert.equal(h.engine.gauges().allocated, 0);
  wait.resolve(); await turn(); assert.equal(calls, 1); assert.equal(h.gateway.gauges().pending, 0); assert.equal(h.fences.gauges().contexts, 0); assert.equal(h.clock.jobs.size, 0);
});
test('completion after original parent expiry cannot dispatch privileged engine work', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), wait = h.defer(); let eligibility = 0;
  h.hooks.set('gateway:authorization', () => wait.promise); h.hooks.set('eligibility', () => { eligibility++; });
  const pending = h.send(c, 'match:join'); await turn(); h.clock.advance(9000); assert.equal((await pending).ok, false);
  wait.resolve(); await turn(); assert.equal(eligibility, 0); assert.equal(h.engine.gauges().allocated, 0);
});
test('local cancel fences an already waiting reservation without acquiring an authorization lease', async t => {
  const h = await gatewayFixture(t), a = await h.connection(), b = await h.connection(2), creation = h.defer(), auth = h.defer();
  const joined = await h.send(a, 'match:join'); await h.send(b, 'match:join'); h.hooks.set('create:before', () => creation.promise);
  await h.engine.step(); await turn(); assert.equal(h.engine.gauges().held, 2);
  h.hooks.set('gateway:authorization', () => auth.promise); const cancelling = h.send(a, 'match:cancel', { searchId: joined.snapshot.search.searchId });
  creation.resolve(); await turn(); await h.engine.step(); await turn();
  assert.equal(h.engine.gauges().matches, 0); assert.equal(a.socket.outbound.some(x => x.event === 'match:found'), false);
  auth.resolve(); await cancelling; await h.drive(10); assert.equal(h.engine.gauges().matches, 0);
});
test('completed null-resource leave replay cannot cancel a newer pending join', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), old = h.payload(c, { searchId: null, matchId: null });
  const left = await c.socket.request('match:leave', old); assert.equal(left.code, 'LEFT');
  const wait = h.defer(); let reads = 0; h.hooks.set('gateway:authorization', async () => { if (++reads === 1) await wait.promise; });
  const pending = h.send(c, 'match:join'); await turn(); assert.deepEqual(await c.socket.request('match:leave', old), left);
  wait.resolve(); assert.equal((await pending).code, 'JOINED');
});
test('secondary null-resource leave cannot invalidate another connection pending join', async t => {
  const h = await gatewayFixture(t), owner = await h.connection(), secondary = await h.connection(1, { session: 9 }), wait = h.defer(); let reads = 0;
  h.hooks.set('gateway:authorization', async () => { if (++reads === 1) await wait.promise; });
  const pending = h.send(owner, 'match:join'); await turn(); const cleanup = await h.send(secondary, 'match:leave', { searchId: null, matchId: null });
  assert.equal(cleanup.ok, true); wait.resolve(); assert.equal((await pending).code, 'JOINED');
});
test('packet flood includes unknown events and disconnects only the abusive owner', async t => {
  const h = await gatewayFixture(t), a = await h.connection(), other = await h.connection(2); await h.send(a, 'match:join');
  for (let n = 0; n < 22; n++) a.socket.fire('unregistered:room', { room: 'ignored' });
  assert.equal(a.socket.connected, false); assert.equal(other.socket.connected, true); assert.equal(h.engine.gauges().allocated, 0); assert.equal(h.gateway.gauges().rates.connections, 0);
});
test('account quota counts fresh rejected intents across tabs and survives reconnect', async t => {
  const h = await gatewayFixture(t), tabs = await Promise.all([h.connection(), h.connection(), h.connection(), h.connection()]);
  for (let n = 0; n < 60; n++) { const c = tabs[n % 4]; assert.equal((await h.send(c, 'match:leave', { epoch: fid(9), searchId: null, matchId: null })).code, 'STALE_EPOCH'); }
  for (const c of tabs) c.socket.disconnect(); const next = await h.connection();
  const result = await h.send(next, 'match:join'); assert.equal(result.code, 'RATE_LIMIT_EXCEEDED'); assert.equal(result.retryAfterMs, 60000); assert.equal(h.engine.gauges().allocated, 0);
});
test('same-ID completed replay requires auth but spends no second business quota', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), p = h.payload(c), joined = await c.socket.request('match:join', p);
  for (let n = 0; n < 10; n++) assert.deepEqual(await c.socket.request('match:join', p), joined);
  h.clock.advance(10000); assert.equal((await h.send(c, 'match:join')).code, 'ALREADY_QUEUED');
});
test('notification revisions never regress and identical duplicate events are suppressed', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), before = c.socket.outbound.length;
  const initial = h.engine.state.snapshot(c.socket.id); h.gateway.notify([{ connectionId: c.socket.id, event: 'match:state', payload: { snapshot: initial } }]); assert.equal(c.socket.outbound.length, before);
  await h.send(c, 'match:join'); const latest = h.engine.state.snapshot(c.socket.id);
  const count = c.socket.outbound.length; h.gateway.notify([{ connectionId: c.socket.id, event: 'match:state', payload: { snapshot: latest } }, { connectionId: c.socket.id, event: 'match:state', payload: { snapshot: initial } }]); assert.equal(c.socket.outbound.length, count);
  assert.throws(() => h.gateway.notify([{ connectionId: c.socket.id, event: 'match:state', payload: { snapshot: { ...latest, userId: fid(1) } } }]));
  assert.equal(h.gateway.gauges().adapterFailures, 1);
});
test('distinct safety receipts at an equal revision are delivered independently', async t => {
  const h = await gatewayFixture(t, { safety: { async execute(input) { return { action: 'report', matchId: input.matchId, result: 'created', reportId: fid(901) }; } } }), c = await h.connection();
  await h.send(c, 'match:join');
  const one = await h.send(c, 'safety:report', { matchId: fid(99), category: 'spam' }), two = await h.send(c, 'safety:report', { matchId: fid(98), category: 'other' });
  assert.equal(one.code, 'REPORTED'); assert.equal(two.code, 'REPORTED'); assert.equal(one.snapshot.revision, two.snapshot.revision);
  const receipts = c.socket.outbound.filter(x => x.event === 'safety:confirmed'); assert.equal(receipts.length, 2); assert.notEqual(receipts[0].payload.requestId, receipts[1].payload.requestId);
});
test('adapter enqueue failure is visible, cancels admission and retains no false queue success', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), emit = c.socket.emit.bind(c.socket);
  c.socket.emit = (event, payload) => { if (event === 'match:queued') throw new Error('Synthetic adapter failure'); return emit(event, payload); };
  const result = await h.send(c, 'match:join'); assert.equal(result.ok, false); assert.equal(h.engine.gauges().allocated, 0); assert.equal(h.gateway.gauges().adapterFailures, 1);
});
test('initialization admission is bounded at sixteen and excess cannot linger initialized', async t => {
  const h = await gatewayFixture(t), wait = h.defer(); h.hooks.set('gateway:authorization', () => wait.promise);
  const pending = []; for (let n = 1; n <= 16; n++) pending.push(await h.connection(n, { wait: false }));
  const extra = await h.connection(17, { wait: false }); assert.equal(extra.socket.connected, false); assert.equal(h.gateway.gauges().pending, 16);
  wait.resolve(); await Promise.all(pending.map(c => c.initializing)); assert.equal(h.engine.gauges().connections, 16);
});
test('unknown session recovery after offline record expiry requires a new physical connection baseline', async t => {
  const h = await gatewayFixture(t), c = await h.connection();
  await assert.rejects(h.fences.revoke(c.actor, { async revoke() { throw new Error('Synthetic unknown'); } }));
  h.clock.advance(300000); await h.engine.step(); await turn(); assert.equal(h.engine.state.account(c.actor.userId), null);
  await h.fences.reconcile(c.actor, { reconcile: async () => 'VALID' }); await turn(); assert.equal(c.socket.connected, false); assert.equal(h.engine.gauges().connections, 0);
});
test('actual 128/account and 20000/global ledger ceilings preserve unresolved entries', () => {
  const ledger = new RequestLedger(); for (let n = 0; n < 20000; n++) ledger.begin('model-account-' + Math.floor(n / 128), String(n), 1, 1, 'fixed');
  assert.equal(ledger.gauges().entries, 20000); assert.throws(() => ledger.begin('overflow', 'new', 1, 1, 'fixed'), { code: 'BUSY' });
  assert.throws(() => ledger.begin('model-account-0', 'another', 1, 1, 'fixed'), { code: 'BUSY' }); assert.equal(ledger.gauges().entries, 20000);
});
test('known account ineligibility discovered by a secondary cleans every account connection only', async t => {
  const h = await gatewayFixture(t), owner = await h.connection(), secondary = await h.connection(1, { session: 9 }), other = await h.connection(2);
  await h.send(owner, 'match:join'); h.users.get(owner.actor.userId).eligible = false;
  const result = await h.send(secondary, 'match:status'); assert.equal(result.code, 'ACCOUNT_INELIGIBLE'); assert.equal(result.snapshot, null);
  assert.equal(owner.socket.connected, false); assert.equal(secondary.socket.connected, false); assert.equal(other.socket.connected, true); assert.equal(h.engine.gauges().allocated, 0);
});
test('account-fence seam covers idle registered sockets even when no async context remains', async t => {
  const h = await gatewayFixture(t), owner = await h.connection(), secondary = await h.connection(1, { session: 9 }), other = await h.connection(2);
  await h.send(owner, 'match:join'); assert.equal(h.fences.gauges().contexts, 0); const account = h.fences.fenceAccount(owner.actor.userId);
  assert.equal(h.engine.gauges().allocated, 0); assert.equal(h.engine.gauges().connections, 1); assert.equal((await h.send(other, 'match:status')).code, 'STATE');
  account.release();
});
for (const code of ['MATCH_NOT_FOUND', 'BLOCK_NOT_PERMITTED', 'BLOCK_LIMIT_REACHED', 'REPORT_NOT_PERMITTED', 'RATE_LIMIT_EXCEEDED']) test('trusted safety error ' + code + ' preserves only the documented public classification', async t => {
  const h = await gatewayFixture(t, { safety: { async execute() { throw new FoundationError(code, 400); } } }), c = await h.connection();
  const result = await h.send(c, 'safety:report', { matchId: fid(99), category: 'other' });
  assert.equal(result.code, code); assert.equal(result.ok, false); assert.equal(result.snapshot.ownership, 'none'); assert.equal(c.socket.connected, true);
});
test('unknown safety outcome retains its account gate and exact request, without replay or unrelated effects', async t => {
  let writes = 0, stable; const h = await gatewayFixture(t, { safety: { async execute(input) { writes++; stable = input.requestId; throw new FoundationError('WRITE_OUTCOME_UNKNOWN', 503, { operation: { reportId: fid(901) }, outcome: 'UNKNOWN' }); } } });
  const c = await h.connection(), independent = await h.connection(2), p = h.payload(c, { matchId: fid(99), category: 'other' });
  const result = await c.socket.request('safety:report', p); assert.equal(stable, p.requestId); assert.equal(result.code, 'SERVICE_UNAVAILABLE'); assert.equal(result.snapshot, null);
  assert.equal(h.gateway.gauges().safetyRecovery, 1); assert.equal(h.gateway.gauges().safetyActive, 0); assert.equal((await c.socket.request('safety:report', p)).snapshot, null); assert.equal(writes, 1);
  h.clock.advance(120001); h.gateway.ledger.sweep(); assert.equal(h.gateway.gauges().ledger.entries, 1); assert.equal((await h.send(c, 'match:status')).code, 'SERVICE_UNAVAILABLE'); assert.equal((await h.send(independent, 'match:status')).code, 'STATE');
});
test('known committed safety completion after deadline retains truth and cannot publish a late confirmation', async t => {
  let wait, committed = false; const h = await gatewayFixture(t, { safety: { execute(input) { return withDeadline({}, async () => { committed = true; recordCommit({ kind: 'report', reportId: fid(902), requestId: input.requestId }); await wait.promise; return { action: 'report', matchId: input.matchId, result: 'created', reportId: fid(902) }; }); } } });
  wait = h.defer(); const c = await h.connection(), pending = h.send(c, 'safety:report', { matchId: fid(99), category: 'other' }); await turn();
  assert.equal(committed, true); h.clock.advance(8000); assert.equal((await pending).ok, false); wait.resolve(); await turn(); await turn();
  assert.equal(committed, true); assert.equal(h.gateway.gauges().safetyRecovery, 1); assert.equal(c.socket.outbound.some(x => x.event === 'safety:confirmed'), false); assert.equal(h.gateway.gauges().pending, 0);
});
test('business request reference validation never invokes a rejected getter', async t => {
  const h = await gatewayFixture(t), c = await h.connection(); let calls = 0;
  const p = h.payload(c); Object.defineProperty(p, 'requestId', { enumerable: true, get() { calls++; return fid(1); } });
  const result = await c.socket.request('match:join', p); assert.equal(result.code, 'INVALID_PAYLOAD'); assert.equal(result.requestId, null); assert.equal(calls, 0);
});
test('handshake identity cannot be replaced by another valid cookie for completed-result replay', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), other = await h.connection(2), p = h.payload(c); await c.socket.request('match:join', p);
  c.socket.handshake.headers.cookie = 'chatzy_session=' + encodeURIComponent(other.token);
  const result = await c.socket.request('match:join', p); assert.equal(result.code, 'UNAUTHORIZED_SESSION'); assert.equal(result.snapshot, null); assert.equal(other.socket.connected, true);
});
test('single engine coordinator expires completed ledger/counters with no gateway timer', async t => {
  const h = await gatewayFixture(t), c = await h.connection(); await h.send(c, 'match:leave', { searchId: null, matchId: null });
  assert.equal(h.gateway.gauges().ledger.entries, 1); h.clock.advance(120000); await h.engine.step(); await turn();
  assert.equal(h.gateway.gauges().ledger.entries, 0); assert.equal(h.clock.jobs.size, 0);
});
test('search timeout notification has the exact public shape and releases ownership', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), joined = await h.send(c, 'match:join');
  h.clock.advance(120000); await h.engine.step(); await turn(); const timeout = c.socket.outbound.find(x => x.event === 'match:timeout');
  assert.ok(timeout); assert.equal(timeout.payload.searchId, joined.snapshot.search.searchId); assert.equal(timeout.payload.code, 'SEARCH_TIMEOUT'); assert.equal(timeout.payload.snapshot.state, 'IDLE'); assert.equal(timeout.payload.snapshot.ownership, 'none');
});
test('ack timeout cannot expire a request entry while its engine work remains unsettled', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), wait = h.defer(); h.hooks.set('eligibility', () => wait.promise);
  const pending = h.send(c, 'match:join'); await turn(); h.clock.advance(8000); assert.equal((await pending).ok, false);
  h.clock.advance(120001); h.gateway.ledger.sweep(); assert.equal(h.gateway.gauges().ledger.entries, 1); assert.equal(h.gateway.gauges().pending, 1);
  wait.resolve(); await turn(); h.gateway.ledger.sweep(); assert.equal(h.gateway.gauges().ledger.entries, 1); assert.equal(h.gateway.gauges().pending, 0);
});
test('a non-reading transport has bounded output, is disconnected and cannot leave a false queue admission', async t => {
  const h = await gatewayFixture(t), c = await h.connection(); let acknowledgements = 0;
  c.socket.client = { conn: { writeBuffer: new Array(64).fill({ type: 'message' }) } };
  c.socket.fire('match:join', h.payload(c), () => { acknowledgements++; }); await turn();
  assert.equal(c.socket.connected, false); assert.equal(h.engine.gauges().allocated, 0); assert.equal(acknowledgements, 0); assert.equal(h.gateway.gauges().backpressureClosures, 1); assert.equal(h.gateway.gauges().pending, 0);
});
test('definite non-owner logout failure reinitializes a redacted baseline without disturbing the independent owner', async t => {
  const h = await gatewayFixture(t), owner = await h.connection(), secondary = await h.connection(1, { session: 9 }), peer = await h.connection(2);
  await h.send(owner, 'match:join'); await h.send(peer, 'match:join'); await h.drive(5); assert.equal(h.engine.gauges().matches, 1);
  const before = secondary.socket.outbound.length;
  await assert.rejects(h.fences.revoke(secondary.actor, { async revoke() { throw Object.assign(new Error('Synthetic definite failure'), { revocationOutcome: 'ROLLED_BACK' }); }, reconcile: async () => 'VALID' }));
  await turn(); assert.equal(h.engine.gauges().matches, 1); assert.equal(owner.socket.connected, true);
  const latest = secondary.socket.outbound.slice(before).filter(x => x.event === 'match:state'); assert.equal(latest.length, 1); assert.equal(latest[0].payload.snapshot.ownership, 'other'); assert.equal(latest[0].payload.snapshot.match, null);
});
test('lost acknowledgement is recovered once and status supersedes the original cached snapshot', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), request = h.payload(c); let dropped;
  // Valid server ACK callback, with its delivery intentionally dropped before
  // any client promise consumes it. The retry must not execute a second join.
  c.socket.fire('match:join', request, result => { dropped = result; }); await turn(); assert.equal(dropped.code, 'JOINED');
  assert.deepEqual(await c.socket.request('match:join', request), dropped); assert.equal(h.engine.gauges().allocated, 1);
  await h.send(c, 'match:leave', { searchId: dropped.snapshot.search.searchId, matchId: null });
  assert.deepEqual(await c.socket.request('match:join', request), dropped);
  const status = await h.send(c, 'match:status'); assert.equal(status.snapshot.state, 'IDLE'); assert.ok(status.snapshot.revision > dropped.snapshot.revision); assert.equal(h.engine.gauges().allocated, 0);
});
test('expired initialization entry releases its capture and slot before any authorization work', async t => {
  const h = await gatewayFixture(t);
  await assert.rejects(withDeadline({ now: h.clock.now, timers: h.clock }, async () => { h.clock.advance(8000); await h.connection(); }));
  await turn(); assert.equal(h.gateway.gauges().pending, 0); assert.equal(h.fences.gauges().contexts, 0); assert.equal(h.reads(), 0); assert.equal(h.engine.gauges().connections, 0);
});
test('expired protected-command entry releases its capture and sends only one safe failure', async t => {
  const h = await gatewayFixture(t), c = await h.connection(); let reply, count = 0; const reads = h.reads();
  await assert.rejects(withDeadline({ now: h.clock.now, timers: h.clock }, async () => { h.clock.advance(8000); c.socket.fire('match:join', h.payload(c), result => { reply = result; count++; }); await turn(); }));
  assert.equal(h.gateway.gauges().pending, 0); assert.equal(h.fences.gauges().contexts, 0); assert.equal(h.reads(), reads); assert.equal(reply?.code, 'SERVICE_UNAVAILABLE'); assert.equal(count, 1); assert.equal(h.engine.gauges().allocated, 0);
});
test('definite rollback drained after its HTTP deadline starts a fresh guarded initialization, never the expired continuation', async t => {
  const h = await gatewayFixture(t), c = await h.connection(), old = h.fences.capture(c.actor); let freshDeadline;
  const pending = withDeadline({ now: h.clock.now, timers: h.clock }, context => observeDeadline(context, h.fences.revoke(c.actor, {
    async revoke() { throw Object.assign(new Error('Synthetic acknowledged rollback'), { revocationOutcome: 'ROLLED_BACK' }); }, reconcile: async () => 'VALID'
  })));
  const rejected = assert.rejects(pending); await turn(); h.clock.advance(8000); await rejected;
  h.hooks.set('gateway:authorization', () => { freshDeadline = currentDeadline()?.deadline; });
  old.release(); await turn(); await turn();
  assert.equal(h.gateway.gauges().pending, 0); assert.equal(h.fences.gauges().contexts, 0); assert.equal(h.fences.gauges().listenerFailures, 0); assert.equal(freshDeadline, 16000);
  assert.equal(c.socket.connected, true); assert.equal(h.engine.state.snapshot(c.socket.id).state, 'IDLE'); assert.equal(h.engine.state.snapshot(c.socket.id).ownership, 'none');
});
