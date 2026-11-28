import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { FoundationTracker, ObservedAdmission } from './helpers/foundation-tracker.js';
import { observeDriverCommands } from './helpers/driver-observer.js';
import { MatchmakingRepository } from '../src/matchmaking/repository.js';
import { fid } from './helpers/foundation-store.js';

const require = createRequire(import.meta.url);
const Connection = require('../node_modules/mysql2/lib/base/connection.js');
const turn = () => new Promise(resolve => setImmediate(resolve));
const USER = 'SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE';
class Clock {
  time = 0; next = 0; jobs = new Map();
  now = () => this.time;
  setTimeout = (fn, delay, ...args) => { const id = ++this.next; this.jobs.set(id, { at: this.time + delay, fn: () => fn(...args) }); return id; };
  clearTimeout = id => this.jobs.delete(id);
  advance(ms) { this.time += ms; for (;;) { const item = [...this.jobs].find(([, job]) => job.at <= this.time); if (!item) break; this.jobs.delete(item[0]); item[1].fn(); } }
}

// Real mysql2 command/packet/cache code; no socket/handshake/database exists.
function fixture({ connections = 1, maxEvents, maxOperationEvents, delayError = false } = {}) {
  const clock = new Clock(), stats = { active: 0, released: 0, destroyed: 0, packets: 0, intents: [], calls: 0 }, cores = [];
  const tracker = new FoundationTracker({ now: clock.now, timers: clock, maxEvents, maxOperationEvents, register: intent => stats.intents.push(intent) });
  for (let n = 0; n < connections; n++) {
    const core = Object.create(Connection.prototype), stream = new EventEmitter();
    Object.assign(core, { config: { namedPlaceholders: false, charsetNumber: 45, clientFlags: 0, timezone: 'Z' }, _statements: new Map(), queued: [], history: [], stream });
    core.writePacket = () => { stats.packets++; };
    core.addCommand = command => { core.queued.push(command); core.history.push(command); return command; };
    stream.closed = false;
    core.rejectPending = error => {
      const execute = core.history.findLast(cmd => typeof cmd.onResult === 'function' && !cmd.testReplied && cmd.constructor.name !== 'Prepare');
      if (execute) { execute.testReplied = true; execute.onResult(error); }
    };
    stream.destroy = error => { core.closeError = error; if (!delayError) core.rejectPending(error); return stream; };
    core.close = () => { if (delayError) core.rejectPending(core.closeError); stream.closed = true; stream.emit('close'); };
    core.raw = {
      connection: core,
      execute(input, values) { assert.ok(stats.intents.length); stats.calls++; return new Promise((resolve, reject) => core.execute(input, values, (error, rows, fields) => error ? reject(error) : resolve([rows, fields]))); },
      query(input, values) { assert.ok(stats.intents.length); stats.calls++; return new Promise((resolve, reject) => core.query(input, values, (error, rows, fields) => error ? reject(error) : resolve([rows, fields]))); },
      release() { stats.active--; stats.released++; core.leased = false; },
      destroy() { assert.equal(stream.closed, true); stats.active--; stats.destroyed++; core.leased = false; }
    };
    cores.push(core);
  }
  const pool = tracker.wrapPool({ async getConnection() { const core = cores.find(c => !c.leased && !c.stream.closed); assert.ok(core); core.leased = true; stats.active++; return core.raw; } });
  const admission = new ObservedAdmission(pool, tracker);
  const repository = tracker.observeRepository(new MatchmakingRepository({ pool, admission, deploymentId: fid(50), collegeDomains: ['college.test'], monotonicNow: () => tracker.budgetNow(), timers: tracker.timers }));
  const read = (value = fid(1)) => tracker.run('getMatch', { kind: 'read', id: value }, () => repository.read(USER, [value]));
  return { clock, stats, cores, tracker, admission, pool, repository, read };
}

function start(command, core) {
  const next = command.start(null, core);
  if (command.queryTimeout) clearTimeout(command.queryTimeout); // deterministic manual native-timer delivery
  return next;
}
function prepare(core, clock, delay = 0) {
  const command = core.queued.shift(); assert.equal(command.constructor.name, 'Prepare');
  const next = start(command, core);
  if (next) { clock.advance(delay); command.id = core.history.length; command.prepareDone(core); }
  command.emit('end'); return command;
}
function finish(core, rows = []) {
  const command = core.queued.shift(); assert.ok(command); assert.notEqual(command.constructor.name, 'Prepare');
  start(command, core); command.testReplied = true; command.onResult(null, rows, []); command.emit('end'); return command;
}
function events(f, phase) { return f.tracker.diagnostics().flatMap(r => r.phases).filter(e => e.phase === phase); }
function released(f) { assert.equal(f.stats.active, 0); assert.equal(f.clock.jobs.size, 0); assert.equal(f.admission.snapshot().foreground.active, 0); }

test('SQL observer: cold Prepare and Execute share the measured SQL-budget entry and one monotonic axis', async () => {
  const f = fixture(), job = f.read(); await turn();
  prepare(f.cores[0], f.clock, 100); f.clock.advance(20); finish(f.cores[0], [{ id: fid(1) }]); await job;
  const call = events(f, 'SQL_CALL')[0], prep = events(f, 'COMMAND_PREPARE')[0], exec = events(f, 'COMMAND_EXECUTE')[0];
  assert.equal(call.sqlBudgetEntryMs, 0); assert.equal(call.sqlDeadlineMs, 3000); assert.equal(call.parentDeadlineMs, 8000);
  assert.equal(call.sqlRemainingAtEntryMs, 3000); assert.equal(call.functionEntryMs, null);
  assert.equal(prep.cache, 'MISS'); assert.equal(prep.startMs, 0); assert.equal(prep.endMs, 100);
  assert.equal(exec.startMs, 120); assert.equal(exec.endMs, 120); assert.equal(exec.timerArmedMs, 120);
  assert.equal(exec.call, call.call); assert.equal(exec.connection, call.connection); released(f);
  const lease = f.tracker.diagnostics()[0].leases[0];
  assert.equal(lease.explicitSettlementMs, null); assert.equal(lease.ownershipSettledByMs, 120); assert.equal(lease.releasedAtMs, 120);
  assert.equal(events(f, 'ADMISSION_PERMIT_RELEASE')[0].lease, call.lease);
});

test('SQL observer: a cached statement is a measured HIT on a reused physical connection', async () => {
  const f = fixture();
  for (const value of [fid(1), fid(2)]) { const job = f.read(value); await turn(); prepare(f.cores[0], f.clock, 100); finish(f.cores[0]); await job; }
  assert.deepEqual(events(f, 'COMMAND_PREPARE').map(e => e.cache), ['MISS', 'HIT']);
  assert.deepEqual(events(f, 'SQL_CALL').map(e => e.connection), ['C1', 'C1']);
  assert.notEqual(events(f, 'SQL_CALL')[0].lease, events(f, 'SQL_CALL')[1].lease);
  assert.equal(f.stats.packets, 3); released(f);
});

test('SQL observer: command queue delay remains separate from Prepare and Execute', async () => {
  const f = fixture(), job = f.read(); await turn(); f.clock.advance(500);
  prepare(f.cores[0], f.clock, 100); finish(f.cores[0]); await job;
  const p = events(f, 'COMMAND_PREPARE')[0];
  assert.equal(p.enqueueMs, 0); assert.equal(p.startMs, 500); assert.equal(p.endMs, 600);
  assert.equal(events(f, 'COMMAND_EXECUTE')[0].startMs, 600); assert.equal(events(f, 'SQL_CALL')[0].sqlBudgetEntryMs, 0); released(f);
});

test('SQL observer: the outer watchdog can fire before any Execute starts', async () => {
  const f = fixture(), job = f.read(); let returned = false;
  const rejected = assert.rejects(job.finally(() => { returned = true; }), { code: 'DB_OPERATION_TIMEOUT' });
  await turn(); f.clock.advance(3000); await turn();
  assert.equal(returned, false); assert.equal(f.stats.active, 1); assert.equal(f.admission.snapshot().foreground.active, 1);
  assert.equal(events(f, 'COMMAND_EXECUTE')[0].startMs, null); assert.equal(events(f, 'COMMAND_EXECUTE')[0].timerArmedMs, null);
  assert.equal(events(f, 'SQL_CALL')[0].watchdogFiredMs, 3000); assert.equal(events(f, 'TRANSPORT_CLOSE_REQUEST')[0].startOffsetMs, 3000);
  f.clock.advance(100); f.cores[0].close(); await rejected;
  assert.equal(events(f, 'TRANSPORT_CLOSE_CONFIRMED')[0].startOffsetMs, 3100); assert.equal(f.stats.destroyed, 1); released(f);
});

test('SQL observer: watchdog during pending Execute is distinct from the native Execute timer', async () => {
  const f = fixture(), job = f.read(), rejected = assert.rejects(job, { code: 'DB_OPERATION_TIMEOUT' });
  await turn(); prepare(f.cores[0], f.clock, 100); const execute = f.cores[0].queued.shift(); start(execute, f.cores[0]);
  f.clock.advance(2900); await turn();
  const entry = events(f, 'COMMAND_EXECUTE')[0];
  assert.equal(entry.startMs, 100); assert.equal(entry.timeoutMs, 3000); assert.equal(entry.timerFiredMs, null);
  assert.equal(events(f, 'WHOLE_CALL_WATCHDOG_FIRE')[0].startOffsetMs, 3000);
  assert.equal(entry.resultMs, 3000); assert.equal(entry.endMs, null); // native command end is genuinely unobserved
  f.cores[0].close(); await rejected; released(f);
});

test('SQL observer: native driver timeout before the watchdog retains its own error and clears the outer timer', async () => {
  const f = fixture(), job = f.read(), rejected = assert.rejects(job, { code: 'SERVICE_UNAVAILABLE' });
  await turn(); prepare(f.cores[0], f.clock); const execute = f.cores[0].queued.shift(); start(execute, f.cores[0]);
  f.clock.advance(200); execute.testReplied = true; execute._handleTimeoutError(); await turn();
  const entry = events(f, 'COMMAND_EXECUTE')[0];
  assert.equal(entry.timerFiredMs, 200); assert.equal(entry.driverError.code, 'PROTOCOL_SEQUENCE_TIMEOUT');
  assert.equal(events(f, 'SQL_CALL')[0].watchdogFiredMs, null); assert.equal(f.clock.jobs.size, 0);
  f.cores[0].close(); await rejected; f.clock.advance(4000);
  assert.equal(events(f, 'WHOLE_CALL_WATCHDOG_FIRE').length, 0); released(f);
});

test('SQL observer: delayed transport close keeps the permit and separates request, close and final destroy', async () => {
  const f = fixture({ delayError: true }), job = f.read(), rejected = assert.rejects(job, { code: 'DB_OPERATION_TIMEOUT' });
  await turn(); f.clock.advance(3000); await turn();
  assert.equal(events(f, 'TRANSPORT_CLOSE_REQUEST').length, 1); assert.equal(events(f, 'TRANSPORT_CLOSE_CONFIRMED').length, 0);
  assert.equal(f.admission.snapshot().foreground.active, 1); assert.equal(f.stats.destroyed, 0);
  f.clock.advance(500); f.cores[0].close(); await rejected;
  assert.equal(events(f, 'TRANSPORT_CLOSE_CONFIRMED')[0].startOffsetMs, 3500);
  assert.equal(events(f, 'CONNECTION_DESTROY')[0].startOffsetMs, 3500);
  assert.equal(events(f, 'ADMISSION_PERMIT_RELEASE')[0].startOffsetMs, 3500); released(f);
  assert.equal(f.tracker.diagnostics()[0].leases[0].releasedAtMs, 3500);
});

test('SQL observer: concurrent transactions retain request/connection/transaction and canonical-row correlation', async () => {
  const f = fixture({ connections: 2 });
  const run = () => f.tracker.run('report', { kind: 'test' }, () => f.repository.transaction('foreground', { kind: 'test' }, async tx => { await f.repository.lockUsers(tx, [fid(2), fid(1)]); return true; }));
  const a = run(), b = run(); await turn();
  for (const core of f.cores) finish(core); await turn(); // BEGIN
  for (let n = 0; n < 2; n++) { for (const core of [...f.cores].reverse()) { prepare(core, f.clock, 10); finish(core); } await turn(); }
  for (const core of f.cores) finish(core); await Promise.all([a, b]);
  const reports = f.tracker.diagnostics(); assert.equal(reports.length, 2);
  const rows = reports.map(r => r.phases.filter(e => e.phase === 'SQL_CALL' && e.canonicalUserOrdinal));
  assert.deepEqual(rows.map(rs => rs.map(c => c.canonicalUserOrdinal)), [[1, 2], [1, 2]]);
  assert.deepEqual(rows[0].map(c => c.row), rows[1].map(c => c.row));
  assert.notEqual(rows[0][0].connection, rows[1][0].connection); assert.notEqual(rows[0][0].transaction, rows[1][0].transaction);
  for (const record of reports) assert.ok(record.phases.filter(e => e.phase.startsWith('COMMAND_')).every(e => e.request === record.operation));
  released(f);
});

test('SQL observer: overflow is bounded and never prevents the original driver command from executing', async () => {
  const f = fixture({ maxEvents: 4, maxOperationEvents: 4 }), job = f.read(); await turn();
  prepare(f.cores[0], f.clock); finish(f.cores[0]); await job;
  const record = f.tracker.diagnostics()[0]; assert.equal(record.phases.length, 4); assert.ok(record.droppedObservations > 0);
  assert.equal(f.stats.packets, 2); released(f);
});

test('SQL observer: telemetry excludes SQL, UUIDs, emails, credentials and arbitrary phase/error metadata', async () => {
  const f = fixture(), secret = 'private-token-password@student.example';
  const job = f.tracker.run('getMatch', { id: fid(1) }, async () => {
    f.tracker.finish(f.tracker.start(secret), null, { sql: secret, values: [secret], blockedPhase: secret });
    return f.repository.read(USER+' /* '+secret+' */', [fid(1)]);
  });
  await turn(); prepare(f.cores[0], f.clock); finish(f.cores[0]); await job;
  const fixtureRead = f.tracker.run('fixture_read', {}, async () => {
    const connection = await f.pool.getConnection();
    try { return await connection.execute({ sql: 'SELECT 1 AS ok', timeout: 15000 }); } finally { connection.release(); }
  });
  await turn(); prepare(f.cores[0], f.clock); finish(f.cores[0]); await fixtureRead;
  const rawCall = events(f, 'SQL_CALL')[1];
  assert.equal(rawCall.entryBoundary, 'DRIVER_API_ONLY'); assert.equal(rawCall.parentRemainingAtEntryMs, null); assert.equal(rawCall.sqlRemainingAtEntryMs, null);
  let serialized; await f.tracker.flush(evidence => { serialized = JSON.stringify(evidence); });
  for (const value of [secret, USER, fid(1)]) assert.equal(serialized.includes(value), false);
  assert.ok(serialized.includes('UNKNOWN_PHASE')); assert.ok(serialized.includes('U1')); released(f);
});

test('SQL observer: recovery intents precede native calls and evidence flush requires settled workers and leases', async () => {
  const f = fixture(), job = f.read(); await turn(); let writes = 0;
  assert.equal(f.stats.intents.length, 1); assert.equal(f.stats.intents[0].key.id, fid(1));
  await assert.rejects(f.tracker.flush(() => { writes++; }), { code: 'FIXTURE_SETTLEMENT_REQUIRED' });
  assert.equal(writes, 0); prepare(f.cores[0], f.clock); finish(f.cores[0]); await job;
  await f.tracker.flush(evidence => { assert.equal(f.stats.active, 0); writes++; assert.equal(evidence.diagnostics[0].workerSettled, true); });
  assert.equal(writes, 1); released(f);
});

test('SQL observer: inherited parent clipping is measured without restarting the SQL or parent deadline', async () => {
  const f = fixture();
  const job = f.tracker.run('getMatch', {}, () => f.repository.withDeadline({ timeoutMs: 1000 }, () => f.repository.read(USER, [fid(1)])));
  const rejected = assert.rejects(job, { code: 'DB_OPERATION_TIMEOUT' }); await turn();
  assert.equal(events(f, 'SQL_CALL')[0].parentDeadlineMs, 1000); assert.equal(events(f, 'SQL_CALL')[0].sqlRemainingAtEntryMs, 1000);
  f.clock.advance(1000); await turn(); f.cores[0].close(); await rejected; released(f);
});

test('shared driver observer: pass-through return/receiver semantics and unknown fields stay intact', () => {
  const core = { addCommand(command) { assert.equal(this, core); return command; } }, entries = [];
  const stop = observeDriverCommands(core, { now: () => 0, formatError: () => ({ code: 'DATABASE_ERROR' }), open: kind => { const e = { kind }; entries.push(e); return e; } });
  const command = new EventEmitter(); command.start = function() { assert.equal(this, command); return 42; };
  command.timeout = 'private'; command._setTimeout = function() { assert.equal(this, command); return 43; };
  command.onResult = function(error, value) { assert.equal(this, command); return value; };
  assert.equal(core.addCommand(command), command); assert.equal(command.start(), 42); assert.equal(command._setTimeout(), 43); assert.equal(command.onResult(null, 44), 44);
  assert.equal(command.listenerCount('error'), 0); assert.equal(entries[0].timeoutMs, null); stop();
});

test('SQL observer: event-loop observation is optional, stops idempotently and attributes no per-SQL delay', async () => {
  const tracker = new FoundationTracker({ observeEventLoop: true });
  const result = tracker.stopObservation(); assert.equal(result.resolutionMs, 20); assert.equal(result.perSqlAttribution, 'UNKNOWN');
  assert.equal(tracker.stopObservation(), result); await tracker.flush(evidence => assert.deepEqual(evidence.eventLoop, result));
});
