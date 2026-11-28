import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FoundationTracker, ObservedAdmission } from './helpers/foundation-tracker.js';
import { foundationStore, fid } from './helpers/foundation-store.js';
import { controlledReporting } from './helpers/controlled-reporting.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const successfulPair = result => {
  assert.deepEqual(result.outcomes, [{ status: 'fulfilled', created: true }, { status: 'fulfilled', created: false }]);
  assert.equal(result.durableReports, 1);
  assert.deepEqual(result.quotaCalls, { A: 1, B: 0, R: 0 });
  assert.deepEqual(result.dml, { A: 1, B: 0, R: 0 });
};

test('timing: concurrent duplicate reporting keeps one receipt/quota, fresh authorization and bounded lock contention', async () => {
  const result = await controlledReporting(); successfulPair(result);
  const [a, b] = result.finalDiagnostics;
  assert.ok(result.phaseTimelines.some(e => e.request === 'B' && e.phase === 'lock.U_low.wait.start'));
  for (const record of [a, b]) {
    for (const phase of ['REQUEST_ADMISSION', 'DATABASE_LEASE_ACQUISITION', 'LOGICAL_LEASE_ADMISSION', 'PHYSICAL_CONNECTION_ACQUISITION', 'BEGIN', 'LOCK_USER_FIRST', 'LOCK_USER_SUBSEQUENT', 'LOCK_SESSION', 'LOCK_MATCH', 'PUBLICATION_PARTICIPATION', 'READ_REPORT', 'PRE_COMMIT_VALIDATION', 'COMMIT', 'CONNECTION_RELEASE']) {
      assert.ok(record.phases.some(e => e.phase === phase && e.state === 'COMPLETED'), phase);
    }
    assert.equal(record.phases.filter(e => e.phase === 'ACTOR_AUTHORIZATION').length, 2);
    assert.ok(record.phases.every(e => e.startOffsetMs >= 0 && e.durationMs >= 0));
    assert.ok(record.phases.filter(e => e.queryWallClock).every(e => e.pureLockWaitMs === null));
    assert.equal(record.leases.at(-1).budgetMs, 8000); assert.equal(record.droppedObservations, 0);
    assert.equal(record.leases.at(-1).settlement, 'COMMITTED');
  }
  assert.equal(a.phases.find(e => e.phase === 'READ_REPORT').foundCount, 0);
  assert.equal(b.phases.find(e => e.phase === 'READ_REPORT').foundCount, 1);
  assert.ok(a.phases.some(e => e.phase === 'REPORT_INSERT'));
  assert.equal(b.phases.some(e => ['REPORT_INSERT', 'REPORT_QUOTA'].includes(e.phase)), false);
});

test('timing: excessive canonical row contention expires an earlier inherited budget and acknowledges rollback', async () => {
  const result = await controlledReporting({ holdMs: 1900, waiterBudgetMs: 2000 });
  assert.equal(result.outcomes[0].status, 'fulfilled'); assert.equal(result.outcomes[1].code, 'DB_OPERATION_TIMEOUT');
  const lease = result.finalDiagnostics[1].leases.at(-1);
  assert.equal(lease.settlement, 'ROLLED_BACK'); assert.equal(lease.rollbackAcknowledged, true);
  assert.equal(lease.writeIssued, false); assert.equal(lease.commitIssued, false);
  assert.equal(lease.budgetExpiry.phase, 'LOCK_USER_FIRST'); assert.ok(lease.budgetExpiry.remainingBudgetMs <= 0);
  assert.deepEqual(lease.errors, []);
});

test('timing: driver timeout is separate from a local remaining-budget failure', async () => {
  const result = await controlledReporting({ driverTimeoutB: true });
  assert.equal(result.outcomes[1].code, 'SERVICE_UNAVAILABLE');
  const lease = result.finalDiagnostics[1].leases.at(-1);
  assert.equal(lease.errors[0].code, 'PROTOCOL_SEQUENCE_TIMEOUT'); assert.equal(lease.budgetExpiry, undefined);
  assert.equal(lease.settlement, 'ROLLED_BACK');
});

test('timing: lost COMMIT retains operation uncertainty until canonical exact-key reconciliation', async () => {
  const result = await controlledReporting({ loseCommitA: true });
  assert.equal(result.outcomes[0].code, 'WRITE_OUTCOME_UNKNOWN'); assert.equal(result.outcomes[1].created, false);
  assert.equal(result.reconciliation, 'PRESENT'); assert.equal(result.finalDiagnostics[0].leases.at(-1).settlement, 'RECONCILED_PRESENT');
});

test('timing: physical acquisition is measured separately and consumes the inherited parent budget', async () => {
  const result = await controlledReporting({ connectionMs: 1200 }); successfulPair(result);
  const record = result.finalDiagnostics[0], lease = record.leases.at(-1);
  assert.ok(record.phases.some(e => e.phase === 'PHYSICAL_CONNECTION_ACQUISITION' && e.durationMs === 1200));
  assert.equal(lease.budgetStartOffsetMs, 0);
  assert.ok(record.phases.find(e => e.phase === 'BEGIN').remainingBudgetMs < 8000);
});

test('timing: slow deferred diagnostic persistence consumes zero transaction time', async () => {
  const baseline = await controlledReporting(), delayed = await controlledReporting({ flushMs: 5000 });
  successfulPair(delayed);
  assert.deepEqual(delayed.finalDiagnostics, baseline.finalDiagnostics);
  assert.equal(delayed.writes.filter(w => w.kind === 'diagnostic').length, 1);
  assert.equal(delayed.flush.durationMs, 5000);
  assert.ok(delayed.writes.at(-1).atMs >= Math.max(...delayed.phaseTimelines.filter(e => e.phase === 'request.settled').map(e => e.atMs)));
});

test('timing: an authorized duplicate can expire precisely at the read-only pre-COMMIT guard', async () => {
  const result = await controlledReporting({ expireAfterDuplicate: true });
  assert.equal(result.outcomes[1].code, 'DB_OPERATION_TIMEOUT');
  const record = result.finalDiagnostics[1], lease = record.leases.at(-1);
  assert.equal(lease.budgetExpiry.phase, 'COMMIT'); assert.equal(lease.budgetExpiry.remainingBudgetMs, 0);
  assert.equal(record.phases.find(e => e.phase === 'READ_REPORT').foundCount, 1);
  assert.ok(record.phases.some(e => e.phase === 'PRE_COMMIT_VALIDATION' && e.state === 'COMPLETED'));
  assert.equal(lease.writeIssued, false); assert.equal(lease.commitIssued, false); assert.equal(lease.settlement, 'ROLLED_BACK');
});

test('observer: bounded per-operation/global buffers explicitly count every dropped observation', async () => {
  let clock = 0;
  const tracker = new FoundationTracker({ now: () => clock, maxEvents: 5, maxOperationEvents: 3 });
  for (let n = 0; n < 2; n++) await tracker.run('report', { sequence: n }, async () => {
    for (let i = 0; i < 10; i++) { const event = tracker.start('BEGIN'); clock++; tracker.finish(event); }
  });
  const data = tracker.diagnostics();
  assert.equal(data.reduce((sum, r) => sum + r.phases.length, 0), 5);
  assert.equal(data.reduce((sum, r) => sum + r.droppedObservations, 0), 17);
  assert.ok(data.every(r => r.workerSettled && r.phases.length <= 3)); tracker.assertCleanupReady();
});

test('observer: durable intent precedes SQL and diagnostic disk I/O occurs only after settlement/release', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-offline-timing-'));
  const manifest = path.join(dir, 'manifest.json'), evidence = path.join(dir, 'evidence.json');
  const store = foundationStore(); let registrations = 0, writes = 0;
  const tracker = new FoundationTracker({ register: intent => {
    assert.equal(store.state.log.length, 0); registrations++;
    fs.writeFileSync(manifest, JSON.stringify(intent));
  } });
  const pool = tracker.wrapPool(store.pool), repo = tracker.observeRepository(store.makeRepository({ pool, admission: new ObservedAdmission(pool, tracker), monotonicNow: () => tracker.budgetNow() }));
  const match = store.match();
  store.state.hook = () => {
    assert.equal(fs.existsSync(evidence), false); assert.equal(registrations, 1);
    assert.equal(JSON.parse(fs.readFileSync(manifest)).key.reportId, fid(901));
  };
  try {
    await tracker.run('report', { kind: 'report', reportId: fid(901) }, () => repo.report(store.actor(1), match.id, 'spam', { reportId: fid(901) }));
    assert.equal(writes, 0); assert.equal(store.state.active, 0);
    await tracker.flush(async data => { assert.equal(store.state.active, 0); writes++; await fs.promises.writeFile(evidence, JSON.stringify(data)); });
    assert.equal(writes, 1); assert.equal(JSON.parse(fs.readFileSync(evidence)).diagnostics[0].requestOutcome, 'FULFILLED');
  } finally { for (const file of [manifest, evidence]) if (fs.existsSync(file)) fs.unlinkSync(file); fs.rmdirSync(dir); }
});

test('observer: failed recovery registration prevents any SQL/connection acquisition', async () => {
  const store = foundationStore(), tracker = new FoundationTracker({ register: () => { throw new Error('private path'); } });
  const pool = tracker.wrapPool(store.pool);
  await assert.rejects(tracker.run('report', { reportId: fid(901) }, () => pool.getConnection()), { code: 'SERVICE_UNAVAILABLE' });
  assert.equal(store.state.active, 0); assert.equal(store.state.log.length, 0); tracker.assertCleanupReady();
});

test('observer: flushing is forbidden while a worker or lease remains and is awaited before admission reopens', async () => {
  const gate = deferred(), tracker = new FoundationTracker(); let conn, written = false;
  const pool = tracker.wrapPool({ async getConnection() { return { release() {} }; } });
  const worker = tracker.run('report', {}, async () => { conn = await pool.getConnection(); await gate.promise; });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(tracker.flush(() => { written = true; }), { code: 'FIXTURE_SETTLEMENT_REQUIRED' });
  gate.resolve(); await worker;
  await assert.rejects(tracker.flush(() => { written = true; }), { code: 'FIXTURE_SETTLEMENT_REQUIRED' });
  assert.equal(written, false); conn.release();
  const flushGate = deferred(); const flushing = tracker.flush(async () => { written = true; await flushGate.promise; });
  await assert.rejects(tracker.run('report', {}, async () => {}), { code: 'HARNESS_ADMISSION_CLOSED' });
  flushGate.resolve(); assert.equal((await flushing).state, 'COMPLETED'); assert.equal(written, true);
});

test('observer: failed deferred persistence preserves confirmed database truth and recovery ownership', async () => {
  const store = foundationStore(), intents = [], tracker = new FoundationTracker({ register: intent => intents.push(intent) });
  const pool = tracker.wrapPool(store.pool), repo = store.makeRepository({ pool }), match = store.match();
  await tracker.run('report', { reportId: fid(901) }, () => repo.report(store.actor(1), match.id, 'spam', { reportId: fid(901) }));
  const before = tracker.diagnostics();
  await assert.rejects(tracker.flush(() => { throw new Error('private disk error'); }), { code: 'DIAGNOSTIC_FLUSH_FAILED' });
  assert.deepEqual(tracker.diagnostics(), before); assert.equal(store.data.reports.size, 1);
  assert.equal(before[0].leases.at(-1).settlement, 'COMMITTED'); assert.equal(intents[0].settlement, 'PENDING_UNKNOWN');
  tracker.assertCleanupReady();
});

test('observer: timing retains interrupted observations and drops untrusted error contents', async () => {
  const tracker = new FoundationTracker();
  await tracker.run('report', {}, async () => { tracker.start('BEGIN'); const e = tracker.start('READ'); tracker.finish(e, { code: 'secret', message: 'secret', sql: 'secret' }); });
  const events = tracker.diagnostics()[0].phases;
  assert.equal(events.find(e => e.phase === 'BEGIN').state, 'INTERRUPTED');
  assert.equal(JSON.stringify(events).includes('secret'), false);
});
