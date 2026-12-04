import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool as unusedPool } from '../src/db.js';
import { SessionFences } from '../src/session-fence.js';
import { createSessionRuntime } from '../src/session-runtime.js';
import { EngineClock, turn } from './helpers/engine-fixture.js';
import { fid } from './helpers/foundation-store.js';
import { gatewayDatabase } from './helpers/gateway-database.js';
import { gatewayFixture } from './helpers/gateway-fixture.js';
import { gatewayLoopback } from './helpers/gateway-loopback.js';
import { tokenFor } from './helpers/session-fixture.js';

after(() => unusedPool.end());

const actor = (n = 10, user = 1, exp = 999999) => ({ userId: fid(user), sessionId: fid(n), tokenExpiresAt: exp });
const token = (session = 11, user = 1, options = {}) => tokenFor(fid(user), { jwtid: fid(session), ...options });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
const emptyAdmission = h => {
  assert.equal(h.state.active, 0);
  for (const lane of Object.values(h.repository.admission.snapshot())) {
    assert.deepEqual(lane, { active: 0, waiting: 0 });
  }
};

test('SessionFenceRecovery: INELIGIBLE in reconcile invalidates generations, emits INELIGIBLE, never opens, and drains cleanly', async () => {
  const fences = new SessionFences();
  const a = actor(10, 1, 999999);
  const capture = fences.capture(a);
  const phases = [];
  const unsub = fences.subscribe(event => phases.push(event.phase));

  await assert.rejects(fences.revoke(a, {
    revoke() { throw Object.assign(new Error('unknown'), { code: 'WRITE_OUTCOME_UNKNOWN' }); }
  }));
  assert.equal(capture.valid(), false);
  assert.equal(fences.status(a), 'UNKNOWN');

  const resolved = await fences.reconcile(a, { reconcile: async () => 'INELIGIBLE' });
  assert.equal(resolved, true);
  assert.equal(fences.status(a), 'INELIGIBLE');
  assert.equal(fences.allowed(a), false);
  assert.deepEqual(phases, ['PENDING', 'UNKNOWN', 'INELIGIBLE']);
  assert.equal(phases.includes('OPEN'), false);

  // Fence stays held until active capture releases; then bounded capacity reclaims safely.
  assert.equal(fences.gauges().fences, 1);
  capture.release();
  assert.equal(fences.gauges().unknown, 0);
  assert.equal(fences.gauges().fences, 0);
  assert.equal(fences.gauges().sessions, 0);
  assert.equal(fences.recoveryGauges().exhausted, 0);
  unsub();
});

test('SessionFenceRecovery: ROLLED_BACK -> INELIGIBLE in revoke() transitions to INELIGIBLE and notifies without opening', async () => {
  const fences = new SessionFences();
  const a = actor(10, 1, 999999);
  const cap = fences.capture(a);
  const phases = [];
  const unsub = fences.subscribe(e => phases.push(e.phase));

  await assert.rejects(fences.revoke(a, {
    async revoke() { throw Object.assign(new Error('rolled back'), { revocationOutcome: 'ROLLED_BACK' }); },
    async reconcile() { return 'INELIGIBLE'; }
  }));

  assert.equal(fences.status(a), 'INELIGIBLE');
  assert.deepEqual(phases, ['PENDING', 'INELIGIBLE']);
  cap.release();
  assert.equal(fences.gauges().sessions, 0);
  unsub();
});

test('SessionFenceRecovery: bounded capacity reclaims REVOKED/INELIGIBLE once drained while retaining UNKNOWN', async () => {
  const fences = new SessionFences({ capacity: 1, contexts: 2, waiters: 2 });
  const a1 = actor(10, 1);
  const a2 = actor(11, 2);

  await assert.rejects(fences.revoke(a1, {
    revoke() { throw Object.assign(new Error('unknown'), { code: 'WRITE_OUTCOME_UNKNOWN' }); }
  }));
  // Unresolved UNKNOWN cannot be evicted for new session a2
  assert.throws(() => fences.capture(a2), { code: 'SERVICE_UNAVAILABLE' });
  assert.throws(() => fences.revoke(a2, { revoke: async () => {} }), { code: 'SERVICE_UNAVAILABLE' });

  // Resolving a1 as INELIGIBLE reclaims bounded slot safely once drained
  assert.equal(await fences.reconcile(a1, { reconcile: async () => 'INELIGIBLE' }), true);
  assert.equal(fences.gauges().sessions, 0);
  const cap2 = fences.capture(a2);
  assert.equal(cap2.valid(), true);
  cap2.release();
});

test('SessionFenceRecovery: runtime.persistence.reconcile distinguishes expired/revoked (REVOKED) from account eligibility (INELIGIBLE)', async () => {
  const clock = new EngineClock();
  const h = gatewayDatabase({ clock });
  h.addSession(12, 1);
  h.addSession(13, 1);

  const validToken = token(11, 1);
  const expiredDbToken = token(12, 1);
  const ineligibleToken = token(13, 1);

  const a1 = h.sessions.identity(validToken);
  const a2 = h.sessions.identity(expiredDbToken);
  const a3 = h.sessions.identity(ineligibleToken);

  h.data.sessions.get(fid(11)).revoked_at = Date.now();
  assert.equal(await h.sessions.persistence.reconcile(a1), 'REVOKED');

  h.data.sessions.get(fid(12)).expires_at = h.repository.now() - 1;
  assert.equal(await h.sessions.persistence.reconcile(a2), 'REVOKED');

  // Unrevoked unexpired session with removed college domain -> INELIGIBLE
  h.data.users.get(fid(1)).college_domain = 'removed.invalid';
  assert.equal(await h.sessions.persistence.reconcile(a3), 'INELIGIBLE');

  // Expired JWT exp with unexpired DB row -> REVOKED
  assert.equal(await h.sessions.persistence.reconcile({ userId: fid(1), sessionId: fid(13), tokenExpiresAt: h.repository.now() - 1 }), 'REVOKED');
  const expiredJwt = token(13, 1, { expiresIn: -10 });
  assert.equal(await h.sessions.persistence.reconcile(h.sessions.identity(expiredJwt)), 'REVOKED');

  emptyAdmission(h);
});

test('SessionFenceRecovery: unresolved enumeration hides raw JWTs, preserves tokenExpiresAt, coalesces, and enforces backoff & maxAttempts', async () => {
  const clock = new EngineClock();
  const fences = new SessionFences({ capacity: 4, waiters: 2, maxAttempts: 3, maxRecoveries: 2, now: clock.now });
  const h = gatewayDatabase({ clock, fences });
  const jwt1 = token(11, 1);
  const a1 = h.sessions.identity(jwt1);
  assert.ok(a1);

  h.state.fault = 'commit-after';
  await assert.rejects(h.sessions.revokeSession(jwt1));
  h.state.fault = null;

  const list = h.sessions.unresolvedSessions();
  assert.equal(list.length, 1);
  assert.equal(list[0].sessionId, fid(11));
  assert.equal(list[0].userId, fid(1));
  assert.equal(list[0].tokenExpiresAt, a1.tokenExpiresAt);
  assert.equal(list[0].attempts, 0);
  assert.equal(list[0].exhausted, false);
  assert.equal(JSON.stringify(list).includes(jwt1), false, 'unresolved metadata must never retain raw JWT');

  // Coalesce concurrent reconciliations onto one persistence.reconcile read and enforce waiterLimit=2
  const gate = deferred();
  let reconcileCalls = 0;
  const hangingPersistence = {
    reconcile: async actorArg => {
      reconcileCalls++;
      assert.equal(actorArg.tokenExpiresAt, a1.tokenExpiresAt);
      return gate.promise;
    }
  };
  const r1 = fences.reconcile({ userId: fid(1), sessionId: fid(11) }, hangingPersistence);
  const r2 = fences.reconcile({ userId: fid(1), sessionId: fid(11) }, hangingPersistence);
  const r3 = fences.reconcile({ userId: fid(1), sessionId: fid(11) }, hangingPersistence);
  await assert.rejects(r3, { code: 'SERVICE_UNAVAILABLE' });
  assert.equal(reconcileCalls, 1);
  assert.equal(fences.recoveryGauges().activeRecoveries, 1);

  gate.reject(new Error('transient maintenance error'));
  await assert.rejects(r1);
  await assert.rejects(r2);
  assert.equal(fences.status(a1), 'UNKNOWN');
  assert.equal(fences.recoveryGauges().activeRecoveries, 0);

  // Respect backoff schedule via runtime.reconcilePending()
  assert.equal(h.sessions.unresolvedSessions({ dueOnly: true }).length, 0);
  assert.equal((await h.sessions.reconcilePending()).attempted, 0);

  const origReconcile = h.sessions.persistence.reconcile;
  let dbCalls = 0;
  h.sessions.persistence.reconcile = async () => { dbCalls++; throw new Error('maintenance DB down'); };

  clock.advance(1000);
  assert.deepEqual(await h.sessions.reconcilePending(), { attempted: 1, resolved: 0, failed: 1, remaining: 1, exhausted: 0 });
  assert.equal(dbCalls, 1);

  clock.advance(1999);
  assert.equal((await h.sessions.reconcilePending()).attempted, 0);
  clock.advance(1);
  assert.deepEqual(await h.sessions.reconcilePending(), { attempted: 1, resolved: 0, failed: 1, remaining: 1, exhausted: 1 });
  assert.equal(dbCalls, 2);

  // Max attempts (3) exhausted -> remains UNKNOWN fail-closed, never evicted, stops polling DB
  clock.advance(60000);
  assert.equal(h.sessions.unresolvedSessions({ dueOnly: true }).length, 0);
  assert.equal(h.sessions.unresolvedSessions({ dueOnly: false }).length, 1);
  assert.equal((await h.sessions.reconcilePending()).attempted, 0);
  assert.equal(fences.gauges().unknown, 1);

  h.sessions.persistence.reconcile = origReconcile;
  emptyAdmission(h);
});

test('SessionFenceRecovery: concurrent reconciles while revoke is running coalesce and stale completions cannot release newer fences', async () => {
  const fences = new SessionFences();
  const a = actor(10, 1);
  const cap = fences.capture(a);

  // 1) Reconcile called while revoke is still in flight coalesces cleanly onto f.promise
  const writeGate = deferred();
  let writes = 0, reads = 0;
  const revoking = fences.revoke(a, {
    revoke() { writes++; return writeGate.promise; },
    reconcile() { reads++; return 'REVOKED'; }
  });
  const coalesced = fences.reconcile(a, { reconcile() { reads++; return 'REVOKED'; } });
  writeGate.resolve();
  await revoking;
  assert.equal(await coalesced, true);
  assert.equal(writes, 1);
  assert.equal(reads, 0);
  cap.release();
  assert.equal(fences.gauges().sessions, 0);

  // 2) Old reconcile completion from f1 cannot affect a newer fence f2
  const b = actor(10, 1);
  await assert.rejects(fences.revoke(b, { revoke() { throw Object.assign(new Error('u1'), { code: 'WRITE_OUTCOME_UNKNOWN' }); } }));
  const oldGate = deferred();
  const oldRec = fences.reconcile(b, { reconcile: () => oldGate.promise });
  await turn();

  // Simulate another fence generation (e.g. account fence composed during reconcile returning VALID)
  const accountFence = fences.fenceAccount(b.userId);
  oldGate.resolve('VALID');
  assert.equal(await oldRec, false, 'account fence must block stale/racing VALID release');
  assert.equal(fences.status(b), 'PENDING');
  assert.equal(fences.allowed(b), false);
  accountFence.release();
  assert.equal(fences.status(b), 'UNKNOWN');
  assert.equal(await fences.reconcile(b, { reconcile: async () => 'REVOKED' }), true);
  assert.equal(fences.gauges().sessions, 0);
});

test('SessionFenceRecovery: maxRecoveries caps concurrent cross-session reconcile calls safely', async () => {
  const fences = new SessionFences({ maxRecoveries: 2 });
  const gates = [deferred(), deferred(), deferred()];
  const actors = [actor(10, 1), actor(11, 2), actor(12, 3)];
  for (const item of actors) {
    await assert.rejects(fences.revoke(item, { revoke() { throw Object.assign(new Error('u'), { code: 'WRITE_OUTCOME_UNKNOWN' }); } }));
  }
  const p1 = fences.reconcile(actors[0], { reconcile: () => gates[0].promise });
  const p2 = fences.reconcile(actors[1], { reconcile: () => gates[1].promise });
  await assert.rejects(fences.reconcile(actors[2], { reconcile: () => gates[2].promise }), { code: 'SERVICE_UNAVAILABLE' });
  assert.equal(fences.recoveryGauges().activeRecoveries, 2);

  gates[0].resolve('REVOKED');
  gates[1].resolve('REVOKED');
  await Promise.all([p1, p2]);
  assert.equal(fences.recoveryGauges().activeRecoveries, 0);
  assert.equal(await fences.reconcile(actors[2], { reconcile: async () => 'REVOKED' }), true);
  assert.equal(fences.gauges().sessions, 0);
});

test('SessionFenceRecovery: gateway UNKNOWN -> VALID reinitializes eligible sockets via fresh auth without restoring match/search/ownership', async t => {
  const h = await gatewayFixture(t);
  const owner = await h.connection();
  const secondary = await h.connection(1, { session: 9 });
  const peer = await h.connection(2);

  await h.send(owner, 'match:join');
  await h.send(peer, 'match:join');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 1);

  const authBefore = h.reads();
  await assert.rejects(h.fences.revoke(owner.actor, {
    revoke() { throw Object.assign(new Error('unknown'), { code: 'WRITE_OUTCOME_UNKNOWN' }); }
  }));
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.fences.status(owner.actor), 'UNKNOWN');
  assert.equal((await h.send(owner, 'match:status')).code, 'SERVICE_UNAVAILABLE');
  assert.equal((await h.send(secondary, 'match:status')).code, 'STATE');

  const released = await h.fences.reconcile(owner.actor, { reconcile: async () => 'VALID' });
  assert.equal(released, true);
  await turn();

  assert.ok(h.reads() > authBefore, 'rollback release must execute fresh authorization');
  assert.equal(owner.socket.connected, true);
  const status = await h.send(owner, 'match:status');
  assert.equal(status.code, 'STATE');
  assert.equal(status.snapshot.state, 'IDLE');
  assert.equal(status.snapshot.ownership, 'none');
  assert.equal(status.snapshot.search, null);
  assert.equal(status.snapshot.match, null);
  assert.equal(h.engine.gauges().allocated, 0);
  assert.equal(h.engine.gauges().matches, 0);
});

test('SessionFenceRecovery: account-fence release requires matching generation, reauthorizes cleanly, and never restores ownership or state', async t => {
  const h = await gatewayFixture(t);
  const owner = await h.connection();
  const secondary = await h.connection(1, { session: 9 });
  const peer = await h.connection(2);

  await h.send(owner, 'match:join');
  await h.send(peer, 'match:join');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 1);

  const first = h.fences.fenceAccount(owner.actor.userId);
  const second = h.fences.fenceAccount(owner.actor.userId);
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.engine.gauges().allocated, 0);
  assert.equal(h.fences.status(owner.actor), 'PENDING');
  assert.equal((await h.send(owner, 'match:status')).code, 'SERVICE_UNAVAILABLE');
  assert.equal((await h.send(secondary, 'match:status')).code, 'SERVICE_UNAVAILABLE');

  // Older generation completion cannot clear newer suspension fence
  assert.equal(first.release(), false);
  assert.equal(h.fences.status(owner.actor), 'PENDING');
  assert.equal(h.fences.allowed(owner.actor), false);

  const readsBefore = h.reads();
  assert.equal(second.release(), true);
  await turn();

  // Both sockets underwent fresh DB authorization and regained clean IDLE snapshots without old match/ownership
  assert.ok(h.reads() >= readsBefore + 2);
  assert.equal(owner.socket.connected, true);
  assert.equal(secondary.socket.connected, true);
  const ownerStatus = await h.send(owner, 'match:status');
  const secStatus = await h.send(secondary, 'match:status');
  assert.equal(ownerStatus.code, 'STATE');
  assert.equal(ownerStatus.snapshot.state, 'IDLE');
  assert.equal(ownerStatus.snapshot.ownership, 'none');
  assert.equal(ownerStatus.snapshot.match, null);
  assert.equal(secStatus.snapshot.state, 'IDLE');
  assert.equal(secStatus.snapshot.ownership, 'none');

  // Repeating release on settled handle is no-op
  assert.equal(second.release(), false);
});

test('SessionFenceRecovery: account-fence release disconnects sockets when DB authorization now denies or offline record expired, and handles sync initialize race', async t => {
  // 1) Ineligible in DB on release -> disconnects safely
  const h1 = await gatewayFixture(t);
  const c1 = await h1.connection();
  const fence1 = h1.fences.fenceAccount(c1.actor.userId);
  h1.users.get(c1.actor.userId).eligible = false;
  assert.equal(fence1.release(), true);
  await turn();
  assert.equal(c1.socket.connected, false);
  assert.equal(h1.engine.gauges().connections, 0);

  // 2) Expired offline record before release -> disconnects safely and forces reconnect
  const h2 = await gatewayFixture(t);
  const c2 = await h2.connection();
  const fence2 = h2.fences.fenceAccount(c2.actor.userId);
  h2.clock.advance(300000);
  await h2.engine.step();
  await turn();
  assert.equal(h2.engine.state.account(c2.actor.userId), null);
  assert.equal(fence2.release(), true);
  await turn();
  assert.equal(c2.socket.connected, false);
  assert.equal(h2.engine.gauges().connections, 0);

  // 3) Synchronous fence + immediate release during in-flight initialize still completes a fresh init
  const h3 = await gatewayFixture(t);
  const gate3 = h3.defer();
  let calls = 0;
  h3.hooks.set('gateway:authorization', () => {
    if (++calls === 1) return gate3.promise;
  });
  const c3 = await h3.connection(1, { wait: false });
  const fence3 = h3.fences.fenceAccount(c3.actor.userId);
  assert.equal(fence3.release(), true);
  gate3.resolve();
  await Promise.all([c3.initializing, turn(), turn()]);
  assert.equal(c3.socket.connected, true);
  assert.equal((await h3.send(c3, 'match:status')).code, 'STATE');

  // 4) Uncertain suspension (never released) keeps account fenced; releasing while session fence still UNKNOWN does not reopen
  const h4 = await gatewayFixture(t);
  const c4 = await h4.connection();
  await assert.rejects(h4.fences.revoke(c4.actor, { revoke() { throw Object.assign(new Error('u'), { code: 'WRITE_OUTCOME_UNKNOWN' }); } }));
  const account4 = h4.fences.fenceAccount(c4.actor.userId);
  assert.equal(account4.release(), true);
  await turn();
  assert.equal((await h4.send(c4, 'match:status')).code, 'SERVICE_UNAVAILABLE');
  assert.equal(h4.engine.gauges().connections, 0);
  // Leaving an unreleased account fence explicitly paused on a dedicated check
  const permanent = h4.fences.fenceAccount(fid(77));
  assert.equal(h4.fences.allowed({ userId: fid(77), sessionId: fid(78) }), false);
  permanent.release();
  await h4.fences.reconcile(c4.actor, { reconcile: async () => 'REVOKED' });
});

test('SessionFenceRecovery integration: INELIGIBLE via UNKNOWN reconciliation disconnects sockets, denies still-valid JWT until fresh DB re-auth', async t => {
  const h = await gatewayLoopback(t);
  h.addSession(19, 1);
  const owner = await h.connect({ transport: 'websocket', session: 11, user: 1 });
  const secondary = await h.connect({ transport: 'websocket', session: 11, user: 1 });
  const legacyNoOrigin = await h.connect({ origin: null, transport: 'polling', session: 11, user: 1 });
  const independent = await h.connect({ user: 2, session: 12, transport: 'websocket' });
  assert.ok(owner.ok && secondary.ok && legacyNoOrigin.ok && independent.ok);

  const joined = await owner.client.timeout(2000).emitWithAck('match:join', h.payload(owner.client));
  assert.equal(joined.code, 'JOINED');
  assert.equal(h.engine.gauges().allocated, 1);

  const disconnects = [owner, secondary, legacyNoOrigin].map(c => new Promise(resolve => c.client.once('disconnect', resolve)));
  const origRevoke = h.sessions.persistence.revoke;
  h.sessions.persistence.revoke = async () => { throw Object.assign(new Error('lost reply'), { code: 'WRITE_OUTCOME_UNKNOWN' }); };
  const logoutRes = await h.request('/api/auth/logout', { method: 'POST', token: owner.token });
  assert.equal(logoutRes.status, 500);
  assert.equal(logoutRes.cookie, null);
  h.sessions.persistence.revoke = origRevoke;

  assert.equal(h.fences.status(h.sessions.identity(owner.token)), 'UNKNOWN');
  assert.equal(h.engine.gauges().allocated, 0);

  // DB account becomes ineligible while JWT itself remains unrevoked and unexpired
  h.data.users.get(fid(1)).college_domain = 'removed.invalid';

  const summary = await h.sessions.reconcilePending();
  assert.deepEqual(summary, { attempted: 1, resolved: 1, failed: 0, remaining: 0, exhausted: 0 });

  await Promise.all(disconnects);
  assert.equal(owner.client.connected, false);
  assert.equal(secondary.client.connected, false);
  assert.equal(legacyNoOrigin.client.connected, false);
  assert.equal(independent.client.connected, true);
  assert.equal(h.engine.gauges().connections, 1);
  assert.equal(h.engine.gauges().allocated, 0);

  // Still-valid JWT reconnecting hits fresh DB authorization in gateway initialize -> denied and disconnected
  const deniedReconnect = await h.connect({ token: owner.token, state: false });
  assert.equal(deniedReconnect.ok, true);
  if (deniedReconnect.client.connected) {
    await new Promise(resolve => deniedReconnect.client.once('disconnect', resolve));
  }
  assert.equal(deniedReconnect.client.connected, false);

  // Restore DB college domain -> fresh DB authorization succeeds cleanly as unowned IDLE
  h.data.users.get(fid(1)).college_domain = 'college.test';
  const recovered = await h.connect({ token: owner.token });
  assert.equal(recovered.ok, true);
  const freshSnap = await recovered.client.timeout(2000).emitWithAck('match:status', { requestId: fid(501), epoch: null });
  assert.equal(freshSnap.code, 'STATE');
  assert.equal(freshSnap.snapshot.state, 'IDLE');
  assert.equal(freshSnap.snapshot.ownership, 'none');
  assert.equal(freshSnap.snapshot.search, null);
});

test('SessionFenceRecovery integration: UNKNOWN reconciliation returning REVOKED disconnects gateway + legacy sockets and rejects replay', async t => {
  const h = await gatewayLoopback(t);
  const c1 = await h.connect({ transport: 'websocket' });
  const legacy = await h.connect({ origin: null, transport: 'polling' });
  assert.ok(c1.ok && legacy.ok);

  const disconnects = [c1, legacy].map(c => new Promise(resolve => c.client.once('disconnect', resolve)));
  h.state.fault = 'commit-after';
  const res = await h.request('/api/auth/logout', { method: 'POST', token: c1.token });
  assert.equal(res.status, 500);
  assert.equal(res.cookie, null);
  h.state.fault = null;

  assert.equal(h.fences.gauges().unknown, 1);
  assert.ok(h.data.sessions.get(fid(11)).revoked_at !== null);

  const summary = await h.sessions.reconcilePending();
  assert.deepEqual(summary, { attempted: 1, resolved: 1, failed: 0, remaining: 0, exhausted: 0 });
  await Promise.all(disconnects);
  assert.equal(c1.client.connected, false);
  assert.equal(legacy.client.connected, false);
  assert.equal((await h.connect({ token: c1.token })).ok, false);
  assert.equal(h.fences.gauges().sessions, 0);
});

test('SessionFenceRecovery Reproduction A: stale VALID reconcile after account-fence install and release stays fail-closed until fresh reconcile', async () => {
  const clock = new EngineClock();
  const fences = new SessionFences({ now: clock.now });
  const a = actor(10, 1);
  const unrelated = actor(20, 2);
  const events = [];
  const unsub = fences.subscribe(event => events.push({ sessionId: event.sessionId, userId: event.userId, phase: event.phase }));

  await assert.rejects(fences.revoke(a, { revoke() { throw Object.assign(new Error('u1'), { code: 'WRITE_OUTCOME_UNKNOWN' }); } }));
  await assert.rejects(fences.revoke(unrelated, { revoke() { throw Object.assign(new Error('u2'), { code: 'WRITE_OUTCOME_UNKNOWN' }); } }));
  assert.equal(fences.status(a), 'UNKNOWN');
  assert.equal(fences.status(unrelated), 'UNKNOWN');

  const gateA = deferred();
  const gateB = deferred();
  const recA = fences.reconcile(a, { reconcile: () => gateA.promise });
  const recB = fences.reconcile(unrelated, { reconcile: () => gateB.promise });
  await turn();
  assert.equal(fences.recoveryGauges().activeRecoveries, 2);

  // Account fence installs and releases while both DB reconciliations are in flight.
  const account = fences.fenceAccount(a.userId);
  assert.equal(account.release(), true);

  gateA.resolve('VALID');
  gateB.resolve('VALID');

  assert.equal(await recA, false, 'stale VALID observation across account-fence transition must not reopen');
  assert.equal(await recB, true, 'unrelated session reconciliation must remain unaffected');
  assert.equal(fences.status(a), 'UNKNOWN');
  assert.equal(fences.allowed(a), false);
  assert.equal(fences.status(unrelated), 'OPEN');
  assert.equal(fences.allowed(unrelated), true);
  assert.equal(events.filter(e => e.sessionId === a.sessionId && e.phase === 'OPEN').length, 0);
  assert.equal(fences.recoveryGauges().activeRecoveries, 0);
  assert.equal(fences.gauges().unknown, 1);
  assert.equal(fences.gauges().accounts, 0);

  // Existing backoff bounds automatic retry while allowing fresh reconciliation once due.
  assert.equal(fences.unresolved({ dueOnly: true }).length, 0);
  assert.equal(await fences.reconcile(a, { reconcile: async () => 'VALID' }, { respectBackoff: true }), false);
  clock.advance(1000);
  assert.equal(fences.unresolved({ dueOnly: true }).length, 1);

  assert.equal(await fences.reconcile(a, { reconcile: async () => 'VALID' }, { respectBackoff: true }), true);
  assert.equal(fences.status(a), 'OPEN');
  assert.equal(fences.allowed(a), true);
  unsub();
  assert.deepEqual(fences.gauges(), { sessions: 0, contexts: 0, fences: 0, waiters: 0, unknown: 0, accounts: 0, listenerFailures: 0 });
});

test('SessionFenceRecovery Reproduction B: stale VALID during revoke ROLLED_BACK reconciliation after account-fence release retains UNKNOWN', async () => {
  const fences = new SessionFences();
  const a = actor(10, 1);
  const unrelated = actor(20, 2);
  const readGate = deferred();
  const phases = [];
  const unsub = fences.subscribe(event => phases.push(event.phase));

  const revoking = fences.revoke(a, {
    async revoke() { throw Object.assign(new Error('rolled back'), { revocationOutcome: 'ROLLED_BACK' }); },
    reconcile: () => readGate.promise
  });
  const coalesced = fences.reconcile(a, { reconcile: async () => 'VALID' });
  await turn();

  const account = fences.fenceAccount(a.userId);
  assert.equal(account.release(), true);
  assert.equal(fences.allowed(unrelated), true);

  readGate.resolve('VALID');
  await assert.rejects(revoking);
  assert.equal(await coalesced, false);
  assert.equal(fences.status(a), 'UNKNOWN');
  assert.equal(fences.allowed(a), false);
  assert.equal(phases.includes('OPEN'), false);
  assert.equal(fences.gauges().unknown, 1);
  assert.equal(fences.recoveryGauges().activeRecoveries, 0);

  // Fresh reconciliation against current DB state after release can now reopen cleanly.
  assert.equal(await fences.reconcile(a, { reconcile: async () => 'VALID' }), true);
  assert.equal(fences.status(a), 'OPEN');
  assert.equal(fences.allowed(a), true);
  unsub();
  assert.equal(fences.gauges().sessions, 0);
  assert.equal(fences.gauges().listenerFailures, 0);
});

test('SessionFenceRecovery Reproduction C: account-fence transition during #release context drainage rejects stale VALID and keeps UNKNOWN', async () => {
  const fences = new SessionFences();
  const a = actor(10, 1);
  const cap = fences.capture(a);

  await assert.rejects(fences.revoke(a, { revoke() { throw Object.assign(new Error('u'), { code: 'WRITE_OUTCOME_UNKNOWN' }); } }));
  assert.equal(cap.valid(), false);
  assert.equal(fences.status(a), 'UNKNOWN');

  const phases = [];
  const unsub = fences.subscribe(event => phases.push(event.phase));
  const recPromise = fences.reconcile(a, { reconcile: async () => 'VALID' });
  await turn();
  // #release() is now suspended awaiting cap.release() drainage.
  assert.equal(fences.recoveryGauges().activeRecoveries, 1);

  const account = fences.fenceAccount(a.userId);
  assert.equal(fences.status(a), 'PENDING');
  assert.equal(account.release(), true);

  cap.release();
  assert.equal(await recPromise, false, 'stale VALID wait must not open after generation changed during drainage');
  assert.equal(fences.status(a), 'UNKNOWN');
  assert.equal(fences.allowed(a), false);
  assert.equal(phases.includes('OPEN'), false);
  assert.equal(fences.gauges().contexts, 0);
  assert.equal(fences.gauges().unknown, 1);
  assert.equal(fences.recoveryGauges().activeRecoveries, 0);

  // Subsequent fresh VALID reconciliation reopens cleanly.
  assert.equal(await fences.reconcile(a, { reconcile: async () => 'VALID' }), true);
  assert.equal(fences.status(a), 'OPEN');
  assert.equal(fences.allowed(a), true);
  unsub();
  assert.equal(fences.gauges().sessions, 0);
});

test('SessionFenceRecovery: pending account fence blocks release, definitive REVOKED/INELIGIBLE remain fail-closed, and DB truth governs reopening', async () => {
  // 1) Pending account fence prevents VALID release and keeps UNKNOWN after later release.
  const clock = new EngineClock();
  const fences = new SessionFences({ now: clock.now });
  const a = actor(10, 1);
  await assert.rejects(fences.revoke(a, { revoke() { throw Object.assign(new Error('u'), { code: 'WRITE_OUTCOME_UNKNOWN' }); } }));
  const pendingAccount = fences.fenceAccount(a.userId);
  assert.equal(await fences.reconcile(a, { reconcile: async () => 'VALID' }), false);
  assert.equal(fences.status(a), 'PENDING');
  assert.equal(pendingAccount.release(), true);
  assert.equal(fences.status(a), 'UNKNOWN');
  assert.equal(fences.allowed(a), false);
  assert.equal(await fences.reconcile(a, { reconcile: async () => 'VALID' }), true);
  assert.equal(fences.status(a), 'OPEN');

  // 2) Definitive REVOKED and INELIGIBLE outcomes stay fail-closed even across account-fence transitions and never clear pending account fences.
  const b = actor(11, 2);
  const c = actor(12, 3);
  await assert.rejects(fences.revoke(b, { revoke() { throw Object.assign(new Error('ub'), { code: 'WRITE_OUTCOME_UNKNOWN' }); } }));
  await assert.rejects(fences.revoke(c, { revoke() { throw Object.assign(new Error('uc'), { code: 'WRITE_OUTCOME_UNKNOWN' }); } }));

  const revGate = deferred();
  const inelGate = deferred();
  const phasesB = [];
  const phasesC = [];
  const unsubBC = fences.subscribe(event => {
    if (event.sessionId === b.sessionId) phasesB.push(event.phase);
    if (event.sessionId === c.sessionId) phasesC.push(event.phase);
  });
  const recRev = fences.reconcile(b, { reconcile: () => revGate.promise });
  const recInel = fences.reconcile(c, { reconcile: () => inelGate.promise });
  await turn();

  const accB = fences.fenceAccount(b.userId);
  const accC = fences.fenceAccount(c.userId);
  assert.equal(accB.release(), true);

  revGate.resolve('REVOKED');
  inelGate.resolve('INELIGIBLE');
  assert.equal(await recRev, true);
  assert.equal(await recInel, true);
  assert.deepEqual(phasesB, ['REVOKED']);
  assert.deepEqual(phasesC, ['INELIGIBLE']);
  assert.equal(fences.status(c), 'PENDING', 'INELIGIBLE must never clear active pending account fence');
  assert.equal(fences.allowed(c), false);
  assert.equal(fences.gauges().accounts, 1);
  assert.equal(accC.release(), true);
  unsubBC();
  assert.equal(fences.gauges().sessions, 0);
  assert.equal(fences.recoveryGauges().activeRecoveries, 0);

  // 3) Full runtime + DB truth after stale VALID race: ineligible DB keeps closed; active DB reopens via reconcilePending.
  const h = gatewayDatabase({ clock, fences: new SessionFences({ now: clock.now }) });
  const jwt = token(11, 1);
  const id = h.sessions.identity(jwt);
  const origRevoke = h.sessions.persistence.revoke;
  h.sessions.persistence.revoke = async () => { throw Object.assign(new Error('lost reply'), { code: 'WRITE_OUTCOME_UNKNOWN' }); };
  await assert.rejects(h.sessions.revokeSession(jwt));
  h.sessions.persistence.revoke = origRevoke;

  const dbGate = deferred();
  const origReconcile = h.sessions.persistence.reconcile;
  h.sessions.persistence.reconcile = () => dbGate.promise;
  const staleRun = h.sessions.reconcileSession(id);
  await turn();
  const runtimeAcc = h.fences.fenceAccount(id.userId);
  assert.equal(runtimeAcc.release(), true);
  dbGate.resolve('VALID');
  assert.equal(await staleRun, false);
  assert.equal(h.fences.status(id), 'UNKNOWN');
  h.sessions.persistence.reconcile = origReconcile;

  // Fresh check uses current DB state (clock + 1000ms for backoff).
  clock.advance(1000);
  h.data.users.get(fid(1)).status = 'suspended';
  const suspendedSummary = await h.sessions.reconcilePending();
  assert.deepEqual(suspendedSummary, { attempted: 1, resolved: 1, failed: 0, remaining: 0, exhausted: 0 });
  assert.equal((await h.sessions.authorize(jwt)).code, 'ACCOUNT_SUSPENDED');
  emptyAdmission(h);
});

test('SessionFenceRecovery integration: stale VALID after account fence never restores socket init, queue ownership, match, or private-room authority', async t => {
  const h = await gatewayFixture(t);
  const owner = await h.connection(1);
  const secondary = await h.connection(1, { session: 9 });
  const peer = await h.connection(2);

  await h.send(owner, 'match:join');
  await h.send(peer, 'match:join');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 1);
  assert.equal(h.engine.gauges().allocated, 0);
  assert.equal(h.gateway.roomAuthority(owner.socket.id).authorized, true);

  await assert.rejects(h.fences.revoke(owner.actor, {
    revoke() { throw Object.assign(new Error('u'), { code: 'WRITE_OUTCOME_UNKNOWN' }); }
  }));
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.engine.gauges().allocated, 0);
  assert.equal(h.gateway.roomAuthority(owner.socket.id).authorized, false);

  const origAuthorize = h.sessions.authorize;
  let ownerAuthCalls = 0;
  h.sessions.authorize = async (tok, opts) => {
    if (tok === owner.token) ownerAuthCalls++;
    return origAuthorize(tok, opts);
  };
  const readGate = deferred();
  const staleReconcile = h.fences.reconcile(owner.actor, { reconcile: () => readGate.promise });
  await turn();

  const acc = h.fences.fenceAccount(owner.actor.userId);
  assert.equal(acc.release(), true);
  readGate.resolve('VALID');

  assert.equal(await staleReconcile, false);
  await turn();
  assert.equal(h.fences.status(owner.actor), 'UNKNOWN');
  assert.equal(h.fences.allowed(owner.actor), false);
  assert.equal(ownerAuthCalls, 0, 'stale VALID must not reauthorize paused owner gateway socket');
  assert.equal((await h.send(owner, 'match:status')).code, 'SERVICE_UNAVAILABLE');
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.engine.gauges().allocated, 0);
  assert.equal(h.gateway.roomAuthority(owner.socket.id).authorized, false);
  // Secondary non-logged-out session reauthorized cleanly after account release without restored match/ownership.
  const secSnap = await h.send(secondary, 'match:status');
  assert.equal(secSnap.code, 'STATE');
  assert.equal(secSnap.snapshot.state, 'IDLE');
  assert.equal(secSnap.snapshot.ownership, 'none');

  // Fresh canonical VALID reconciliation reauthorizes owner into unowned IDLE with no restored match, queue, or room authority.
  assert.equal(await h.fences.reconcile(owner.actor, { reconcile: async () => 'VALID' }), true);
  await turn();
  assert.equal(ownerAuthCalls, 1);
  const snap = await h.send(owner, 'match:status');
  assert.equal(snap.code, 'STATE');
  assert.equal(snap.snapshot.state, 'IDLE');
  assert.equal(snap.snapshot.ownership, 'none');
  assert.equal(snap.snapshot.search, null);
  assert.equal(snap.snapshot.match, null);
  assert.equal(h.engine.gauges().allocated, 0);
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.gateway.roomAuthority(owner.socket.id).authorized, false);
  assert.equal(secondary.socket.connected, true);
  assert.equal(h.fences.recoveryGauges().activeRecoveries, 0);
});
