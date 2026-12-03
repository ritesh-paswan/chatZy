import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionFences } from '../src/session-fence.js';
import { fid } from './helpers/foundation-store.js';
const actor = n => ({ userId: fid(1), sessionId: fid(n), tokenExpiresAt: 999999 });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const turn = () => new Promise(resolve => setImmediate(resolve));

test('pre-write session fence invalidates every captured context before persistence starts', async () => {
  const fences = new SessionFences(), a = actor(10), independent = actor(11), one = fences.capture(a), two = fences.capture(a), other = fences.capture(independent), wait = deferred();
  let calls = 0; const phases = []; const unsub = fences.subscribe(e => phases.push(e.phase));
  const persistence = { revoke() { calls++; assert.equal(one.valid(), false); assert.equal(two.valid(), false); assert.equal(other.valid(), true); return wait.promise; } };
  const first = fences.revoke(a, persistence), second = fences.revoke(a, persistence);
  assert.equal(calls, 1); assert.equal(fences.status(a), 'PENDING'); assert.throws(() => fences.capture(a)); wait.resolve(); await Promise.all([first, second]);
  assert.equal(fences.status(a), 'REVOKED'); assert.deepEqual(phases, ['PENDING', 'REVOKED']); one.release(); two.release(); other.release(); unsub();
  assert.deepEqual(fences.gauges(), { sessions: 0, contexts: 0, fences: 0, waiters: 0, unknown: 0, accounts: 0, listenerFailures: 0 });
});
test('unknown revocation has no TTL release and only explicit canonical reconciliation releases it', async () => {
  const fences = new SessionFences(), a = actor(10), capture = fences.capture(a); let writes = 0, reads = 0;
  const persistence = { async revoke() { writes++; throw Object.assign(new Error('synthetic'), { code: 'WRITE_OUTCOME_UNKNOWN' }); }, async reconcile() { reads++; return 'VALID'; } };
  await assert.rejects(fences.revoke(a, persistence)); await assert.rejects(fences.revoke(a, persistence));
  assert.equal(writes, 1); assert.equal(fences.status(a), 'UNKNOWN'); assert.equal(reads, 0);
  let released = false; const recovery = fences.reconcile(a, persistence).then(value => { released = value; }); await turn(); assert.equal(released, false);
  capture.release(); await recovery; assert.equal(released, true); assert.equal(fences.allowed(a), true);
});
test('definite rollback waits for locked validity and captured generations to drain', async () => {
  const fences = new SessionFences(), a = actor(10), old = fences.capture(a), read = deferred(); let calls = 0;
  const persistence = { async revoke() { calls++; throw Object.assign(new Error('synthetic'), { revocationOutcome: 'ROLLED_BACK' }); }, reconcile: () => read.promise };
  const first = fences.revoke(a, persistence), second = fences.revoke(a, persistence); const rejected = Promise.allSettled([first, second]);
  await turn(); read.resolve('VALID'); await turn(); assert.equal(fences.allowed(a), false); old.release();
  assert.ok((await rejected).every(x => x.status === 'rejected')); assert.equal(calls, 1); assert.equal(fences.allowed(a), true);
});
test('old completion cannot release a newer fence and account/session fences compose', async () => {
  const fences = new SessionFences(), a = actor(10), old = fences.capture(a), firstWrite = deferred();
  const initial = fences.revoke(a, { revoke: () => firstWrite.promise }); firstWrite.resolve(); await initial; old.release();
  const nextContext = fences.capture(a), nextWrite = deferred(), next = fences.revoke(a, { revoke: () => nextWrite.promise });
  old.release(); assert.equal(fences.status(a), 'PENDING');
  const account = fences.fenceAccount(a.userId); nextWrite.resolve(); await next;
  assert.equal(fences.allowed(a), false); account.release(); assert.equal(fences.allowed(a), false); nextContext.release();
});
test('known late COMMIT truth disconnects without reporting rollback', async () => {
  const fences = new SessionFences(), a = actor(10), context = fences.capture(a); const phases = []; fences.subscribe(e => phases.push(e.phase));
  await assert.rejects(fences.revoke(a, { async revoke() { throw Object.assign(new Error('synthetic'), { code: 'NOTIFICATION_PENDING', details: { outcome: 'COMMITTED' } }); } }));
  assert.equal(fences.status(a), 'REVOKED'); assert.deepEqual(phases, ['PENDING', 'REVOKED']); context.release(); assert.equal(fences.gauges().fences, 0);
});
test('bounded attempts, contexts and coalesced waiters never evict unknown outcomes', async () => {
  const fences = new SessionFences({ capacity: 1, contexts: 1, waiters: 1 }), a = actor(10), context = fences.capture(a), wait = deferred();
  assert.throws(() => fences.capture(actor(11))); const pending = fences.revoke(a, { revoke: () => wait.promise });
  await assert.rejects(fences.revoke(a, { revoke: () => wait.promise }), { code: 'SERVICE_UNAVAILABLE' });
  assert.throws(() => fences.revoke(actor(11), {})); wait.reject(new Error('synthetic')); await assert.rejects(pending); context.release();
  assert.equal(fences.gauges().unknown, 1); assert.throws(() => fences.capture(actor(11)));
});
