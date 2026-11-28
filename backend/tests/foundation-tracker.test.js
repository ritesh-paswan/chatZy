import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FoundationTracker, driverDiagnostic, settledConcurrent } from './helpers/foundation-tracker.js';
import { foundationStore, fid } from './helpers/foundation-store.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function harness(options = {}) {
  const f = foundationStore(), tracker = new FoundationTracker(options), pool = tracker.wrapPool(f.pool), repo = f.makeRepository({ pool });
  const match = f.match();
  const report = (n = 1, category = 'spam') => tracker.run('report', { kind: 'report', reportId: fid(900 + n) }, () => repo.report(f.actor(1), match.id, category, { reportId: fid(900 + n) }));
  return { ...f, tracker, repo, match, report };
}

test('MM-DB-008/SAFE-011 tracker drains two concurrent reports and preserves one receipt/category/quota row', async () => {
  const h = harness(); const results = await settledConcurrent([() => h.report(1), () => h.report(2, 'other')]);
  assert.deepEqual(results[0].report, results[1].report); assert.equal(results.filter(r => r.created).length, 1); assert.equal(h.data.reports.size, 1);
  assert.equal(h.state.log.filter(r => r.sql.startsWith('INSERT INTO user_reports')).length, 1);
  assert.equal(h.state.log.filter(r => r.sql.startsWith('SELECT SUM')).length, 1);
  assert.equal(await h.tracker.drain(), true); h.tracker.assertCleanupReady();
  assert.ok(h.tracker.diagnostics().every(r => r.workerSettled && r.requestOutcome === 'FULFILLED' && r.leases.every(l => l.leaseSafelyReleased)));
});

test('never-dispatched transaction records worker rejection and no SQL/lease', async () => {
  const h = harness(); await assert.rejects(h.tracker.run('report', { id: 1 }, () => { throw new Error('private detail'); }), { code: 'SERVICE_UNAVAILABLE' });
  assert.deepEqual(h.tracker.diagnostics()[0].leases, []); h.tracker.assertCleanupReady();
});

test('acknowledged rollback clears only its own transaction uncertainty after driver timeout', async () => {
  const h = harness(); h.state.hook = sql => { if (sql.includes('FROM users WHERE')) throw Object.assign(new Error('private SQL'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT', errno: 1205, sqlState: 'HY000' }); };
  await assert.rejects(h.report(), { code: 'SERVICE_UNAVAILABLE' });
  const lease = h.tracker.diagnostics()[0].leases.at(-1);
  assert.equal(lease.settlement, 'ROLLED_BACK'); assert.equal(lease.rollbackAcknowledged, true); assert.equal(lease.commitIssued, false); assert.equal(lease.writeIssued, false); assert.equal(lease.leaseSafelyReleased, true);
  assert.deepEqual(lease.errors[0], { phase: 'LOCK_USER', elapsedMs: lease.errors[0].elapsedMs, code: 'PROTOCOL_SEQUENCE_TIMEOUT', sqlState: 'HY000', errno: 1205, classification: 'TIMEOUT' });
  assert.equal(h.tracker.uncertain().length, 0); h.tracker.assertCleanupReady();
});

test('acknowledged report COMMIT is distinct from request fulfillment and records a safely released lease', async () => {
  const h = harness(); await h.report();
  const lease = h.tracker.diagnostics()[0].leases.at(-1); assert.equal(lease.settlement, 'COMMITTED'); assert.equal(lease.commitIssued, true); assert.equal(lease.rollbackAcknowledged, false); assert.equal(lease.disposition, 'RELEASED');
});

test('lost COMMIT response retains exact operation uncertainty until canonical reconciliation', async () => {
  const h = harness(); h.state.fault = 'commit-after';
  await assert.rejects(h.report(), { code: 'WRITE_OUTCOME_UNKNOWN' });
  assert.equal(h.data.reports.size, 1); assert.equal(h.tracker.diagnostics()[0].leases.at(-1).settlement, 'COMMIT_RESPONSE_LOST');
  assert.throws(() => h.tracker.assertCleanupReady(), { code: 'FIXTURE_SETTLEMENT_REQUIRED' });
  const result = await h.tracker.run('reconcileSafety', { kind: 'read' }, () => h.repo.reconcileSafety({ kind: 'report', matchId: h.match.id, reporterId: fid(1), subjectId: fid(2), actorId: fid(1), actorSessionId: fid(11) }));
  assert.equal(result.outcome, 'PRESENT'); h.tracker.reconcile({ kind: 'report', reportId: fid(901) }, result.outcome);
  assert.equal(h.tracker.diagnostics()[0].leases.at(-1).settlement, 'RECONCILED_PRESENT'); h.tracker.assertCleanupReady();
});

test('unacknowledged rollback remains UNKNOWN; a different request rollback cannot clear it', async () => {
  const h = harness(); h.state.fault = 'rollback-before';
  h.state.hook = sql => { if (sql.includes('FROM users WHERE')) throw Object.assign(new Error('private'), { code: 'ER_LOCK_DEADLOCK' }); };
  await assert.rejects(h.report(1), { code: 'SERVICE_UNAVAILABLE' });
  await assert.rejects(h.report(2), { code: 'SERVICE_UNAVAILABLE' });
  const leases = h.tracker.diagnostics().map(r => r.leases.at(-1));
  assert.equal(leases[0].settlement, 'UNKNOWN'); assert.equal(leases[1].settlement, 'ROLLED_BACK'); assert.equal(h.tracker.uncertain().length, 1);
  assert.throws(() => h.tracker.assertCleanupReady());
});

test('reconciliation is operation-specific and cannot settle a still-running writer', async () => {
  const h = harness(), gate = deferred(), entered = deferred();
  h.state.hook = async sql => { if (sql.startsWith('INSERT INTO user_reports')) { entered.resolve(); await gate.promise; } };
  const work = h.report(); await entered.promise;
  assert.throws(() => h.tracker.reconcile({ kind: 'report', reportId: fid(901) }, 'PRESENT'), { code: 'RECONCILIATION_NOT_FENCED' });
  assert.throws(() => h.tracker.reconcile({ kind: 'report', reportId: fid(999) }, 'ABSENT'));
  assert.throws(() => h.tracker.assertCleanupReady()); gate.resolve(); await work; h.tracker.assertCleanupReady();
});

test('confirmed absence after lost-before-commit is reconciled without creating a replacement row', async () => {
  const h = harness(); h.state.fault = 'commit-before'; await assert.rejects(h.report(), { code: 'WRITE_OUTCOME_UNKNOWN' });
  const result = await h.tracker.run('reconcileSafety', { kind: 'read' }, () => h.repo.reconcileSafety({ kind: 'report', matchId: h.match.id, reporterId: fid(1), subjectId: fid(2) }));
  assert.equal(result.outcome, 'ABSENT'); h.tracker.reconcile({ kind: 'report', reportId: fid(901) }, result.outcome); h.tracker.assertCleanupReady(); assert.equal(h.data.reports.size, 0);
});

test('concurrent rejection retains each request outcome and awaits delayed peer before returning failure', async () => {
  const h = harness(), gate = deferred(); let finished = false, returned = false;
  const work = settledConcurrent([
    () => h.tracker.run('report', { id: 1 }, () => { throw new Error('private'); }),
    () => h.tracker.run('report', { id: 2 }, async () => { await gate.promise; finished = true; })
  ]).catch(error => { returned = true; throw error; });
  const rejected = assert.rejects(work, { code: 'SERVICE_UNAVAILABLE' });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(returned, false); assert.equal(finished, false);
  assert.equal(await h.tracker.drain({ timeoutMs: 1 }), false); assert.throws(() => h.tracker.assertCleanupReady());
  gate.resolve(); await rejected; assert.equal(finished, true); assert.equal(await h.tracker.drain(), true);
  assert.deepEqual(h.tracker.diagnostics().map(r => r.requestOutcome), ['REJECTED', 'FULFILLED']);
});

test('late pool acquisition stays accounted for after caller rejection until its connection is disposed', async () => {
  const tracker = new FoundationTracker(), gate = deferred(); let late;
  const pool = tracker.wrapPool({ getConnection: () => gate.promise });
  await assert.rejects(tracker.run('report', { id: 1 }, async () => { late = pool.getConnection(); throw new Error('private'); }));
  assert.equal(await tracker.drain({ timeoutMs: 1 }), false); assert.throws(() => tracker.assertCleanupReady());
  gate.resolve({ destroy() {} }); const conn = await late; assert.equal(await tracker.drain({ timeoutMs: 1 }), false); conn.destroy(); assert.equal(await tracker.drain(), true); tracker.assertCleanupReady();
});

test('manifest persists uncertainty and is removed only after exact operation reconciliation and cleanup readiness', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-offline-tracker-')), file = path.join(dir, 'manifest.json');
  try {
    const h = harness({ register: intent => fs.writeFileSync(file, JSON.stringify({ operations: [intent] })) }); h.state.fault = 'commit-after';
    await assert.rejects(h.report()); assert.ok(fs.existsSync(file));
    const intent = JSON.parse(fs.readFileSync(file)).operations[0];
    assert.equal(intent.settlement, 'PENDING_UNKNOWN'); assert.deepEqual(intent.key, { kind: 'report', reportId: fid(901) });
    assert.equal(h.tracker.diagnostics()[0].leases.at(-1).settlement, 'COMMIT_RESPONSE_LOST');
    assert.throws(() => h.tracker.assertCleanupReady()); assert.ok(fs.existsSync(file));
    h.tracker.reconcile({ kind: 'report', reportId: fid(901) }, 'PRESENT'); h.tracker.assertCleanupReady(); fs.unlinkSync(file); assert.equal(fs.existsSync(file), false);
  } finally { if (fs.existsSync(file)) fs.unlinkSync(file); fs.rmdirSync(dir); }
});

test('safe diagnostic formatting drops SQL, messages, tokens, parameter values and arbitrary error codes', async () => {
  const secret = 'private-sensitive-value';
  const data = driverDiagnostic({ code: secret, message: secret, sql: secret, values: [secret], sqlState: secret, errno: secret }); assert.equal(JSON.stringify(data).includes(secret), false);
  const h = harness(); h.state.hook = () => { throw Object.assign(new Error(secret), { code: 'ER_LOCK_WAIT_TIMEOUT', sqlState: 'HY000', errno: 1205, sql: secret, values: [secret] }); };
  await assert.rejects(h.report(), error => !error.message.includes(secret)); assert.equal(JSON.stringify(h.tracker.diagnostics()).includes(secret), false); assert.equal(JSON.stringify(h.tracker.diagnostics()).includes(fid(1)), false);
});

test('closing admission rejects new writers while maintenance reads remain available', async () => {
  const h = harness(); assert.equal(await h.tracker.drain({ closeAdmission: true }), true);
  await assert.rejects(h.report(), { code: 'HARNESS_ADMISSION_CLOSED' });
  await h.tracker.run('reconcileSafety', { kind: 'read' }, async () => {}, { maintenance: true }); h.tracker.assertCleanupReady();
});

test('autocommit fixture writes distinguish acknowledged commit from response-loss uncertainty', async () => {
  for (const lost of [false, true]) {
    const tracker = new FoundationTracker();
    const pool = tracker.wrapPool({ async getConnection() { return { async execute() { if (lost) throw Object.assign(new Error('private'), { code: 'PROTOCOL_CONNECTION_LOST' }); return [{ affectedRows: 1 }]; }, release() {}, destroy() {} }; } });
    const work = tracker.run('fixture_write', { kind: 'fixture', id: 1 }, async () => {
      const conn = await pool.getConnection(); try { await conn.execute('INSERT INTO users VALUES (?)', ['private']); } finally { conn.destroy(); }
    });
    if (lost) await assert.rejects(work); else await work;
    assert.equal(tracker.diagnostics()[0].leases[0].settlement, lost ? 'UNKNOWN' : 'COMMITTED');
    if (lost) assert.throws(() => tracker.assertCleanupReady()); else tracker.assertCleanupReady();
  }
});

test('confirmed COMMIT stays confirmed through failed release followed by acknowledged destruction', async () => {
  const tracker = new FoundationTracker();
  const pool = tracker.wrapPool({ async getConnection() { return { async query() { return [[]]; }, release() { throw new Error('private'); }, destroy() {} }; } });
  await tracker.run('report', { id: 1 }, async () => { const conn = await pool.getConnection(); await conn.query('BEGIN PESSIMISTIC'); await conn.query('COMMIT'); assert.throws(() => conn.release()); assert.throws(() => tracker.assertCleanupReady()); conn.destroy(); });
  assert.equal(tracker.diagnostics()[0].leases[0].settlement, 'COMMITTED'); tracker.assertCleanupReady();
});
