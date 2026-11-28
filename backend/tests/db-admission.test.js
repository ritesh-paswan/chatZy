import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseAdmission } from '../src/db-admission.js';

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const pause = () => new Promise(resolve => setTimeout(resolve, 5));
function fakePool() {
  const stats = { held: 0, peak: 0, released: 0, destroyed: 0 };
  return { stats, async getConnection() { stats.held++; stats.peak = Math.max(stats.peak, stats.held); let closed = false; return {
    release() { assert.equal(closed, false); closed = true; stats.held--; stats.released++; },
    destroy() { assert.equal(closed, false); closed = true; stats.held--; stats.destroyed++; }
  }; } };
}
test('MM-DB-017: four lanes preserve eight total connections and both critical slots', async () => {
  const pool = fakePool(), gate = new DatabaseAdmission(pool), end = deferred();
  const work = name => gate.run(name, () => end.promise);
  const jobs = ['authentication','authentication','foreground','foreground','background','background','critical-interactive','critical-maintenance'].map(work);
  await pause(); assert.equal(pool.stats.held, 8); assert.equal(pool.stats.peak, 8);
  const waiting = work('background'); await pause(); assert.equal(gate.snapshot().background.waiting, 1); assert.equal(pool.stats.held, 8);
  end.resolve(); await Promise.all([...jobs, waiting]); assert.equal(pool.stats.held, 0); assert.equal(pool.stats.released, 9);
});
test('MM-DB-017: bounded queue rejects excess and timeout removes only its waiter', async () => {
  const pool = fakePool(), gate = new DatabaseAdmission(pool, { waitMs: { background: 30 } }), end = deferred();
  const held = [gate.run('background', () => end.promise), gate.run('background', () => end.promise)]; await pause();
  const waiting = Array.from({ length: 16 }, () => gate.run('background', async () => {}));
  const settled = Promise.allSettled(waiting);
  await assert.rejects(gate.run('background', async () => {}), { code: 'BUSY' });
  assert.ok((await settled).every(result => result.status === 'rejected' && result.reason.code === 'DB_ADMISSION_TIMEOUT'));
  assert.equal(gate.snapshot().background.waiting, 0); end.resolve(); await Promise.all(held); assert.equal(pool.stats.held, 0);
});
test('MM-DB-017: critical waiters share a bounded total of 32', async () => {
  const gate = new DatabaseAdmission(fakePool(), { waitMs: { 'critical-interactive': 100, 'critical-maintenance': 100 } });
  const releaseA = await gate.acquire('critical-interactive'), releaseB = await gate.acquire('critical-maintenance');
  const pending = Array.from({ length: 32 }, (_, i) => gate.acquire(i % 2 ? 'critical-interactive' : 'critical-maintenance'));
  const settled = Promise.allSettled(pending);
  await assert.rejects(gate.acquire('critical-interactive'), { code: 'BUSY' });
  assert.ok((await settled).every(value => value.status === 'rejected'));
  releaseA(); releaseB();
});
test('MM-DB-017: work errors release ownership and unknown writes destroy before permit reuse', async () => {
  const pool = fakePool(), gate = new DatabaseAdmission(pool);
  await assert.rejects(gate.run('foreground', () => { throw new Error('private fixture'); }));
  await assert.rejects(gate.run('foreground', (_conn, control) => { control.destroy(); throw new Error('unknown'); }));
  assert.equal(pool.stats.released, 1); assert.equal(pool.stats.destroyed, 1); assert.equal(gate.snapshot().foreground.active, 0);
});
test('MM-DB-017: nested leases across any helper are rejected without another connection', async () => {
  const pool = fakePool(), first = new DatabaseAdmission(pool), second = new DatabaseAdmission(pool);
  await first.run('foreground', async () => { await assert.rejects(second.run('authentication', async () => {}), { code: 'NESTED_DB_LEASE' }); });
  assert.equal(pool.stats.peak, 1);
});
test('MM-DB-017: failed connection acquisition and invalid lanes release correctly', async () => {
  const gate = new DatabaseAdmission({ getConnection: async () => { throw new Error('private acquisition'); } });
  await assert.rejects(gate.run('foreground', async () => {})); assert.equal(gate.snapshot().foreground.active, 0);
  await assert.rejects(gate.run('unknown', async () => {}), { code: 'INVALID_DB_LANE' });
});
test('MM-DB-017: timed-out acquisition retains permit until late connection disposal', async () => {
  const pending = deferred(); let destroyed = 0;
  const gate = new DatabaseAdmission({ getConnection: () => pending.promise }, { connectionTimeoutMs: 10 });
  await assert.rejects(gate.run('foreground', async () => {}), { code: 'DB_CONNECTION_TIMEOUT' });
  assert.equal(gate.snapshot().foreground.active, 1);
  pending.resolve({ destroy() { destroyed++; }, release() { assert.fail('late uncertain connection must be destroyed'); } });
  await pause(); assert.equal(destroyed, 1); assert.equal(gate.snapshot().foreground.active, 0);
});
test('MM-DB-017: unconfirmed connection disposal quarantines rather than lending its slot', async () => {
  const gate = new DatabaseAdmission({ getConnection: async () => ({ destroy() { throw new Error('disposal uncertain'); }, release() { assert.fail(); } }) });
  await assert.rejects(gate.run('foreground', (_conn, control) => control.destroy()));
  assert.equal(gate.snapshot().foreground.active, 1);
});
