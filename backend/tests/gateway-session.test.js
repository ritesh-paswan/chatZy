import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool as unusedPool } from '../src/db.js';
import { inspectSession, sessionIdentity } from '../src/session.js';
import { tokenFor } from './helpers/session-fixture.js';
import { gatewayDatabase } from './helpers/gateway-database.js';
import { fid } from './helpers/foundation-store.js';
import { EngineClock, turn } from './helpers/engine-fixture.js';
import { withDeadline } from '../src/matchmaking/deadline.js';
after(() => unusedPool.end());
const token = (session = 11, user = 1, options = {}) => tokenFor(fid(user), { jwtid: fid(session), ...options });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const empty = h => { assert.equal(h.state.active, 0); for (const lane of Object.values(h.repository.admission.snapshot())) assert.deepEqual(lane, { active: 0, waiting: 0 }); };

test('real verifier rejects legacy/malformed tokens without database admission', async () => {
  const h = gatewayDatabase(); assert.equal(sessionIdentity('not-a-token'), null);
  assert.equal((await h.sessions.authorize('not-a-token')).code, 'UNAUTHORIZED_SESSION'); assert.equal(h.state.log.length, 0); empty(h);
});
test('real current-session inspection uses auth/foreground lanes and current college policy', async () => {
  const h = gatewayDatabase(); assert.equal((await h.sessions.authorize(token())).session.user.id, fid(1));
  h.data.users.get(fid(1)).college_domain = 'removed.invalid';
  assert.equal((await h.sessions.authorize(token())).code, 'ACCOUNT_INELIGIBLE'); assert.ok(await h.sessions.sessionFromToken(token())); empty(h);
});
for (const [name, change, code] of [
  ['revoked', h => { h.data.sessions.get(fid(11)).revoked_at = Date.now(); }, 'SESSION_REVOKED'],
  ['expired', h => { h.data.sessions.get(fid(11)).expires_at = Date.now() - 1; }, 'SESSION_EXPIRED'],
  ['disabled', h => { h.data.users.get(fid(1)).status = 'disabled'; }, 'ACCOUNT_SUSPENDED'],
  ['unverified', h => { h.data.users.get(fid(1)).email_verified = 0; }, 'ACCOUNT_INELIGIBLE'],
  ['unattested', h => { h.data.users.get(fid(1)).adult_attested = 0; }, 'ACCOUNT_INELIGIBLE'],
  ['missing', h => { h.data.sessions.delete(fid(11)); }, 'UNAUTHORIZED_SESSION']
]) test('real structured auth classifies own ' + name + ' session safely', async () => { const h = gatewayDatabase(); change(h); assert.equal((await h.sessions.authorize(token())).code, code); empty(h); });
test('expired JWT is classified before any SQL and still permits own-session logout', async () => {
  const h = gatewayDatabase(), expired = token(11, 1, { expiresIn: -1 });
  assert.equal((await h.sessions.authorize(expired)).code, 'SESSION_EXPIRED'); assert.equal(h.state.log.length, 0);
  await h.sessions.revokeSession(expired); assert.ok(h.data.sessions.get(fid(11)).revoked_at !== null); empty(h);
});
test('logout locks exact user then exact session and coalesces concurrent calls before SQL', async () => {
  const h = gatewayDatabase(), waiting = deferred(); h.addSession(19); h.hooks.set('session:write', () => waiting.promise);
  const capture = h.fences.capture(sessionIdentity(token())); const a = h.sessions.revokeSession(token()), b = h.sessions.revokeSession(token());
  assert.equal(capture.valid(), false); await turn();
  assert.equal(h.state.log.filter(x => x.sql.startsWith('UPDATE auth_sessions')).length, 1);
  const locks = h.state.log.filter(x => x.sql.includes('FOR UPDATE')); assert.ok(locks[0].sql.includes('FROM users')); assert.ok(locks[1].sql.includes('FROM auth_sessions'));
  assert.deepEqual(locks.map(x => x.values), [[fid(1)], [fid(11)]]); waiting.resolve(); await Promise.all([a, b]); capture.release();
  assert.ok(h.data.sessions.get(fid(11)).revoked_at !== null); assert.equal(h.data.sessions.get(fid(19)).revoked_at, null); empty(h);
});
test('confirmed rollback revalidates under canonical locks before releasing the same fence generation', async () => {
  const h = gatewayDatabase(), identity = sessionIdentity(token()), capture = h.fences.capture(identity);
  h.hooks.set('session:write', () => { throw new Error('Synthetic write rejection'); });
  const pending = h.sessions.revokeSession(token()); const outcome = assert.rejects(pending); await turn();
  assert.equal(h.fences.allowed(identity), false); capture.release(); await outcome;
  assert.equal(h.fences.allowed(identity), true); assert.equal(h.data.sessions.get(fid(11)).revoked_at, null);
  assert.equal(h.state.log.filter(x => x.sql.includes('FOR UPDATE')).length, 4); empty(h);
});
test('lost COMMIT response retains UNKNOWN until exact canonical reconciliation, preserving the committed row', async () => {
  const h = gatewayDatabase(), identity = sessionIdentity(token()); h.state.fault = 'commit-after';
  await assert.rejects(h.sessions.revokeSession(token())); assert.equal(h.fences.status(identity), 'UNKNOWN'); assert.ok(h.data.sessions.get(fid(11)).revoked_at !== null);
  const writes = h.state.log.filter(x => x.sql.startsWith('UPDATE auth_sessions')).length;
  await assert.rejects(h.sessions.revokeSession(token())); assert.equal(h.state.log.filter(x => x.sql.startsWith('UPDATE auth_sessions')).length, writes);
  assert.equal(await h.sessions.reconcile(token()), true); assert.equal(h.fences.gauges().unknown, 0); assert.equal((await h.sessions.authorize(token())).code, 'SESSION_REVOKED'); empty(h);
});
test('late acknowledged COMMIT keeps connection ownership after handler expiry and never dispatches rollback', async () => {
  const clock = new EngineClock(), h = gatewayDatabase({ clock }), waiting = deferred(); h.hooks.set('commit:response', () => waiting.promise);
  const pending = h.sessions.revokeSession(token()); const outcome = assert.rejects(pending); await turn();
  clock.advance(8000); await outcome; assert.equal(h.repository.admission.snapshot()['critical-interactive'].active, 1); assert.equal(h.fences.gauges().fences, 1);
  assert.ok(h.data.sessions.get(fid(11)).revoked_at !== null); waiting.resolve(); await turn(); await turn();
  assert.equal(h.state.log.filter(x => x.sql === 'ROLLBACK').length, 0); assert.ok(h.data.sessions.get(fid(11)).revoked_at !== null); empty(h); assert.equal(clock.jobs.size, 0);
});
test('auth compatibility lease uses one shared admission owner through commit/release', async () => {
  const h = gatewayDatabase(), connection = await h.database.getConnection();
  assert.equal(h.repository.admission.snapshot().authentication.active, 1); await connection.beginTransaction();
  await connection.execute('SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE', [fid(1)]);
  await connection.commit(); assert.equal(h.repository.admission.snapshot().authentication.active, 1);
  connection.release(); await h.database.settle(); empty(h); assert.equal(h.database.gauges().owned, 0);
});
test('all six noncritical slots cannot consume either critical reservation', async () => {
  const h = gatewayDatabase(), holds = [], release = deferred();
  for (const lane of ['authentication', 'foreground', 'background']) for (let n = 0; n < 2; n++) holds.push(h.repository.admission.run(lane, async () => release.promise));
  await turn(); for (const lane of ['authentication', 'foreground', 'background']) assert.equal(h.repository.admission.snapshot()[lane].active, 2);
  await h.sessions.revokeSession(token()); assert.ok(h.data.sessions.get(fid(11)).revoked_at !== null);
  assert.equal(await h.sessions.reconcile(token()), false); release.resolve(); await Promise.all(holds); empty(h);
});
test('socket initialization stages share one original deadline and release only after non-SQL settlement', async () => {
  const clock = new EngineClock(), h = gatewayDatabase({ clock }), guard = h.sessions.beginSocket(token());
  let firstDeadline; await guard.run(context => { firstDeadline = context.deadline; }); clock.advance(3000);
  const wait = deferred(); let privileged = false, laterDeadline;
  const pending = guard.run(async context => { laterDeadline = context.deadline; await wait.promise; context.check(); privileged = true; });
  const rejected = assert.rejects(pending); await turn(); clock.advance(5000); await rejected; guard.release();
  assert.equal(firstDeadline, 8000); assert.equal(laterDeadline, firstDeadline); assert.equal(h.fences.gauges().contexts, 1);
  wait.resolve(); await turn(); assert.equal(privileged, false); assert.equal(h.fences.gauges().contexts, 0); assert.equal(clock.jobs.size, 0); empty(h);
});
test('initialization guard crosses a pre-write fence even between separately resumed stages', async () => {
  const h = gatewayDatabase(), guard = h.sessions.beginSocket(token()); await guard.run(() => {});
  const wait = deferred(); h.hooks.set('session:write', () => wait.promise); const revoked = h.sessions.revokeSession(token());
  let registered = false; await assert.rejects(async () => guard.run(() => { registered = true; })); assert.equal(registered, false);
  guard.release(); wait.resolve(); await revoked; empty(h); assert.equal(h.fences.gauges().contexts, 0);
});
test('shared session fence also guards locked repository authorization outside a gateway continuation', async () => {
  const h = gatewayDatabase(), actor = sessionIdentity(token()), wait = deferred(); h.hooks.set('session:write', () => wait.promise);
  const pending = h.sessions.revokeSession(token()); await turn();
  assert.throws(() => h.repository.authorize(actor, h.data.users, h.data.sessions), { code: 'SERVICE_UNAVAILABLE' });
  wait.resolve(); await pending; empty(h);
});
test('expired authentication acquisition returns a rejected promise and owns no connection or permit', async () => {
  const clock = new EngineClock(), h = gatewayDatabase({ clock });
  await assert.rejects(withDeadline({ now: clock.now, timers: clock }, async () => {
    clock.advance(8000); let pending;
    assert.doesNotThrow(() => { pending = h.database.getConnection(); }); await assert.rejects(pending);
  }));
  await h.database.settle(); assert.equal(h.database.gauges().owned, 0); assert.equal(h.state.log.length, 0); empty(h);
});
