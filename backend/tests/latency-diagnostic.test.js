import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TABLES } from '../src/matchmaking/schema.js';
import { DiagnosticError, DiagnosticControl, newScope, validateScope, buildPlan, createRecovery, schemaFingerprint, dataFingerprint, PRECHECK_SQL, assertEmptyDatabase, assertUnused, safePlan, boundedBlockPlan, BLOCK_SQL, SCHEMA_SQL, DATA_SQL, TABLE_NAMES } from './helpers/latency-diagnostic.js';
import { validateConfiguration, validateRequiredNonDbEnv, runControlledDiagnostic, runLatencyDiagnosticMain } from './diagnostics/database-latency.js';
import { resolveIsolatedTestDbConfig } from '../src/test-db-env.js';

function offlineTargetProof() {
  return resolveIsolatedTestDbConfig({
    env: {
      CHATZY_DISPOSABLE_TEST_DB: '1',
      CHATZY_TEST_DB_TARGET: 'disposable-offline-probe.test',
      CHATZY_TEST_DB_HOST: 'disposable-offline-probe.test',
      CHATZY_TEST_DB_PORT: '4000',
      CHATZY_TEST_DB_USER: 'diag_ro',
      CHATZY_TEST_DB_PASSWORD: 'diag-ro-password',
      CHATZY_TEST_DB_NAME: 'chatzy',
      CHATZY_TEST_DB_SSL: 'true'
    },
    protectedFiles: []
  }).targetProof;
}

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function metadata() {
  const rows = TABLE_NAMES.map(name => ({ kind: 'table', name, metadata: { engine: 'InnoDB', collation: 'utf8mb4_bin', options: '' } }));
  const old = {
    users: [['id','char(36)'],['email','varchar(254)'],['display_name','varchar(60)'],['college_domain','varchar(253)'],['email_verified','tinyint(1)'],['adult_attested','tinyint(1)'],['status','varchar(20)'],['created_at','timestamp']],
    verification_otps: [['email','varchar(254)'],['display_name','varchar(60)'],['otp_hash','char(64)'],['expires_at','bigint'],['attempts','int'],['sent_count','int'],['sent_window_started_at','bigint'],['last_sent_at','bigint']],
    auth_sessions: [['id','char(36)'],['user_id','char(36)'],['created_at','bigint'],['expires_at','bigint'],['revoked_at','bigint']]
  };
  for (const [name, table] of Object.entries(TABLES)) {
    table.columns.forEach(([field, type, size, nullable], i) => rows.push({ kind: 'column', name, metadata: { name: field, type, column_type: size ? type + '(' + size + ')' : type, size, nullable: nullable ? 'YES' : 'NO', default_value: field === 'review_version' ? '0' : null, extra: '', collation: type === 'char' ? 'ascii_bin' : null, ordinal: i + 1 } }));
    for (const [key, [unique, ...fields]] of Object.entries(table.indexes)) fields.forEach((Column_name, i) => rows.push({ kind: 'index', name, metadata: { Key_name: key, Non_unique: unique ? 0 : 1, Seq_in_index: i + 1, Column_name, Sub_part: null, Index_type: 'BTREE' } }));
    rows.push({ kind: 'constraint', name, metadata: { type: 'PRIMARY KEY', name: 'PRIMARY' } });
  }
  for (const [name, fields] of Object.entries(old)) {
    fields.forEach(([field, column_type], i) => rows.push({ kind: 'column', name, metadata: { name: field, column_type, nullable: field === 'revoked_at' ? 'YES' : 'NO', extra: '', ordinal: i + 1 } }));
    const fieldsToIndex = name === 'users' ? ['id','email','college_domain'] : name === 'auth_sessions' ? ['id','user_id','expires_at'] : ['email','expires_at'];
    fieldsToIndex.forEach((Column_name, i) => rows.push({ kind: 'index', name, metadata: { Key_name: i === 0 ? 'PRIMARY' : Column_name, Non_unique: i === 0 || name === 'users' && Column_name === 'email' ? 0 : 1, Seq_in_index: 1, Column_name, Sub_part: null } }));
  }
  return rows;
}
function memoryPool(plan, { broadPlan = false, loseRollback = false, populatedTable = null } = {}) {
  const log = []; let held = false, ended = false, destroyed = 0;
  const stream = { encrypted: true, authorized: true, getProtocol: () => 'TLSv1.3' };
  const raw = { connection: { stream },
    async query(input) {
      const sql = typeof input === 'string' ? input : input.sql; log.push(sql);
      if (sql === plan.identity.sql) return [[{ database_name: 'chatzy', engine_version: '8.0.11-TiDB-offline', connection_id: 1, server_time: new Date() }]];
      if (sql === plan.mode.sql) return [[{ Value: 'pessimistic' }]];
      if (sql === SCHEMA_SQL) return [metadata()];
      if (sql === PRECHECK_SQL) return [TABLE_NAMES.map(name => ({ name, has_rows: name === populatedTable ? 1 : 0 }))];
      if (sql === DATA_SQL) return [[]];
      if (sql === plan.scope_before.sql) return [['users','auth_sessions','matches','user_blocks','user_reports'].map(name => ({ name, n: 0 }))];
      if (sql.startsWith('EXPLAIN')) return [[{ id: broadPlan && sql === plan.plan_block.sql ? 'TableFullScan_1' : 'Point_Get_1', estRows: '1', task: 'root' }]];
      if (sql === 'SELECT 1 AS ok') return [[{ ok: 1 }]];
      if (sql === 'BEGIN PESSIMISTIC') return [{ serverStatus: 3 }];
      if (sql === BLOCK_SQL) return [[]];
      if (sql === 'ROLLBACK') { if (loseRollback) throw Object.assign(new Error('private response loss'), { code: 'PROTOCOL_CONNECTION_LOST' }); return [{ serverStatus: 2 }]; }
      throw new Error('Unexpected offline SQL');
    },
    execute(...args) { return this.query(...args); },
    release() { assert.equal(held, true); held = false; }, destroy() { held = false; destroyed++; }
  };
  return { log, get held() { return held; }, get ended() { return ended; }, get destroyed() { return destroyed; }, async getConnection() { assert.equal(held, false); held = true; return raw; }, async end() { assert.equal(held, false); ended = true; } };
}
function directory() { return fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-latency-diagnosis-offline-')); }
function removeFiles(dir, recovery) { if (recovery && fs.existsSync(recovery.file)) fs.unlinkSync(recovery.file); for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name)); fs.rmdirSync(dir); }

test('latency diagnostic: SQL allowlist excludes DML, schema statements, COMMIT, ANALYZE and multiple statements', () => {
  for (const sql of ['INSERT INTO users VALUES (?)', 'DELETE FROM users', 'UPDATE users SET status=?', 'DROP TABLE users', 'ALTER TABLE users ADD x INT', 'EXPLAIN ANALYZE SELECT 1', 'COMMIT', 'SELECT 1; DELETE FROM users']) assert.throws(() => new DiagnosticControl({ forbidden: { sql, values: [] } }), { code: 'DIAG_SQL_NOT_APPROVED' });
  const scope = newScope(), plan = buildPlan(scope), c = new DiagnosticControl(plan);
  assert.throws(() => c.authorize('identity', 'SELECT 1', []), { code: 'DIAG_SQL_NOT_APPROVED' });
  assert.equal(Object.keys(plan).filter(k => k.startsWith('plan_')).length, 6);
  const source = fs.readFileSync(new URL('../src/matchmaking/repository.js', import.meta.url), 'utf8');
  assert.equal(source.split("'" + BLOCK_SQL + "'").length - 1, 2);
});

test('latency diagnostic: statement limit includes controls/cleanup and reserves two cleanup requests', () => {
  const plan = Object.fromEntries(Array.from({ length: 31 }, (_, i) => ['q' + i, { sql: 'SELECT 1', values: [], cleanup: i >= 28 }]));
  const c = new DiagnosticControl(plan);
  for (let i = 0; i < 30; i++) { c.authorize('q' + i, 'SELECT 1', []); c.operations.push({}); }
  assert.throws(() => c.authorize('q30', 'SELECT 1', []), { code: 'DIAG_STATEMENT_LIMIT' });
  const normal = new DiagnosticControl({ ...plan, q28: { sql: 'SELECT 1', values: [] } }); normal.operations = Array(28).fill({});
  assert.throws(() => normal.authorize('q28', 'SELECT 1', []), { code: 'DIAG_STATEMENT_LIMIT' });
});

test('latency diagnostic: monotonic workload stop permits only reserved cleanup until the 90s boundary', () => {
  let now = 0; const p = buildPlan(newScope()), c = new DiagnosticControl(p, { now: () => now }); now = 60000;
  assert.throws(() => c.authorize('baseline1', p.baseline1.sql, []), { code: 'DIAG_WORKLOAD_STOPPED' });
  c.authorize('schema_after', p.schema_after.sql, []); now = 90000;
  assert.throws(() => c.authorize('data_after', p.data_after.sql, []), { code: 'DIAG_WORKLOAD_STOPPED' });
});

test('latency diagnostic: one acquisition/lease/worker, no premature release or lost pending ownership', async () => {
  const p = buildPlan(newScope()), c = new DiagnosticControl(p), acquisition = deferred(), query = deferred();
  const pending = c.acquire({ getConnection: () => acquisition.promise });
  await assert.rejects(c.acquire({ getConnection: () => acquisition.promise }), { code: 'DIAG_CONNECTION_LIMIT' });
  assert.throws(() => c.assertSettled(), { code: 'DIAG_SETTLEMENT_REQUIRED' });
  acquisition.resolve({ execute: () => query.promise, release() {} }); const lease = await pending;
  const work = c.sql(lease, 'baseline1', { sql: p.baseline1.sql, timeout: 3000 });
  await assert.rejects(c.sql(lease, 'baseline2', { sql: p.baseline2.sql, timeout: 3000 }), { code: 'DIAG_WORKER_LIMIT' });
  assert.throws(() => c.release(lease), { code: 'DIAG_SETTLEMENT_REQUIRED' });
  query.resolve([[{ ok: 1 }]]); await work; c.release(lease); c.assertSettled();
});

test('latency diagnostic: synthetic identifiers must be unique canonical UUIDs; overlaps and unexpected records stop', () => {
  const scope = newScope(); validateScope(scope);
  assert.throws(() => validateScope({ ...scope, users: [scope.users[0], scope.users[0]] }), { code: 'DIAG_SCOPE_INVALID' });
  assert.throws(() => validateScope({ ...scope, match: 'ordinary-account' }), { code: 'DIAG_SCOPE_INVALID' });
  assert.throws(() => assertUnused([{ name: 'users', n: 1 }]), { code: 'DIAG_SCOPE_OVERLAP' });
  const rows = safePlan([{ id: 'Point_Get_1', estRows: '2', 'operator info': scope.users.join(',') }], scope);
  assert.equal(JSON.stringify(rows).includes(scope.users[0]), false); assert.equal(boundedBlockPlan(rows), true);
  assert.equal(boundedBlockPlan([{ id: 'TableFullScan_1', estRows: '100' }]), false);
});

test('latency diagnostic: driver messages, SQL, values and server identities never enter operation telemetry', async () => {
  const secret = 'private-driver-or-token-value', p = buildPlan(newScope()), c = new DiagnosticControl(p);
  const lease = await c.acquire({ async getConnection() { return { async execute() { throw Object.assign(new Error(secret), { code: secret, sql: secret, values: [secret], connection_id: secret }); }, release() {} }; } });
  await assert.rejects(c.sql(lease, 'baseline1', { sql: p.baseline1.sql, timeout: 3000 }));
  assert.equal(JSON.stringify(c.diagnostics()).includes(secret), false); c.release(lease);
});

test('latency diagnostic: unknown transaction keeps durable recovery ownership and forbids release/removal', async () => {
  const dir = directory(), scope = newScope(), p = buildPlan(scope), recovery = createRecovery(dir, scope, p), c = new DiagnosticControl(p);
  try {
    const saved = JSON.parse(fs.readFileSync(recovery.file)); assert.deepEqual(saved.scope, scope); assert.ok(saved.operations.every(r => r.state === 'PENDING_UNKNOWN'));
    const lease = await c.acquire({ async getConnection() { assert.ok(fs.existsSync(recovery.file)); return { async query() { throw Object.assign(new Error('private'), { code: 'PROTOCOL_CONNECTION_LOST' }); }, release() {} }; } });
    await assert.rejects(c.sql(lease, 'probe1_begin', { sql: p.probe1_begin.sql, timeout: 3000 }));
    assert.equal(c.transaction, 'UNKNOWN'); assert.throws(() => c.release(lease), { code: 'DIAG_SETTLEMENT_REQUIRED' });
    assert.throws(() => recovery.complete(c, true), { code: 'DIAG_SETTLEMENT_REQUIRED' }); assert.ok(fs.existsSync(recovery.file));
  } finally { removeFiles(dir, recovery); }
});

test('latency diagnostic: acknowledged rollback status is required, and no failed rollback is automatically retried', async () => {
  for (const status of [2, 3]) {
    const p = buildPlan(newScope()), c = new DiagnosticControl(p);
    const lease = await c.acquire({ async getConnection() { return { async query() { return [{ serverStatus: status }]; }, release() {} }; } });
    await c.sql(lease, 'probe1_begin', { sql: p.probe1_begin.sql, timeout: 3000 });
    const work = c.sql(lease, 'probe1_rollback', { sql: p.probe1_rollback.sql, timeout: 3000 });
    if (status === 3) { await assert.rejects(work, { code: 'DIAG_ROLLBACK_UNCONFIRMED' }); assert.throws(() => c.release(lease)); }
    else { await work; c.release(lease); c.assertSettled(); }
    assert.throws(() => c.authorize('probe1_rollback', p.probe1_rollback.sql, []), { code: 'DIAG_RERUN_FORBIDDEN' });
  }
});

test('latency diagnostic: attempt seal prevents a second run even after verified recovery removal', () => {
  const dir = directory(), scope = newScope(), p = buildPlan(scope), recovery = createRecovery(dir, scope, p), c = new DiagnosticControl(p);
  try {
    c.claimAttempt(); assert.throws(() => c.claimAttempt(), { code: 'DIAG_RERUN_FORBIDDEN' });
    assert.throws(() => recovery.complete(c, false), { code: 'DIAG_VERIFICATION_REQUIRED' });
    recovery.complete(c, true); assert.equal(fs.existsSync(recovery.file), false);
    assert.throws(() => createRecovery(dir, scope, p), { code: 'EEXIST' });
  } finally { removeFiles(dir, recovery); }
});

test('latency diagnostic: bulk schema validation reuses production checks and data fingerprints are bounded/order independent', async () => {
  const rows = metadata(), before = await schemaFingerprint(rows), after = await schemaFingerprint([...rows].reverse()); assert.equal(before.sha256, after.sha256);
  const changed = structuredClone(rows); changed.find(r => r.kind === 'index' && r.name === 'user_blocks').metadata.Column_name = 'wrong';
  await assert.rejects(schemaFingerprint(changed));
  const digest = 'a'.repeat(64); assert.deepEqual(dataFingerprint([{ name: 'users', digest }]), dataFingerprint([{ name: 'users', digest }]));
  assert.throws(() => dataFingerprint(Array.from({ length: 10001 }, () => ({ name: 'users', digest }))), { code: 'DIAG_DATA_BOUND' });
});

test('latency diagnostic: real driver command instrumentation observes prepare miss/hit, queue/start/end and timer without a socket', async () => {
  const require = createRequire(import.meta.url), Connection = require('../node_modules/mysql2/lib/base/connection.js');
  let clock = 0; const p = buildPlan(newScope()), c = new DiagnosticControl(p, { now: () => clock });
  const core = Object.create(Connection.prototype); core.config = { namedPlaceholders: false, charsetNumber: 45, clientFlags: 0, timezone: 'Z' }; core._statements = new Map(); core.queued = []; core.writePacket = () => {}; core.addCommand = cmd => { core.queued.push(cmd); return cmd; };
  const raw = { connection: core, execute(input, values) { return new Promise((resolve, reject) => core.execute(input, values, (error, rows, fields) => error ? reject(error) : resolve([rows, fields]))); }, release() {} };
  const lease = await c.acquire({ async getConnection() { return raw; } });
  for (const [index, label] of ['baseline1', 'baseline2'].entries()) {
    core.queued = []; const work = c.sql(lease, label, { sql: p[label].sql, timeout: 3000 }); const [prepare, execute] = core.queued;
    const next = prepare.start(null, core); if (next) { clock += 100; prepare.id = 1; prepare.prepareDone(core); } prepare.emit('end');
    execute.start(null, core); clearTimeout(execute.queryTimeout); execute.onResult(null, [{ ok: 1 }], []); execute.emit('end'); await work;
    assert.equal(c.commands.filter(r => r.kind === 'Prepare')[index].cache, index ? 'HIT' : 'MISS');
  }
  c.release(lease); c.assertSettled(); assert.ok(c.commands.every(r => r.startMs !== null && r.endMs !== null && r.state === 'COMPLETED'));
  assert.ok(c.commands.filter(r => r.kind === 'Execute').every(r => r.timeoutMs === 3000 && r.timerArmedMs >= r.startMs));
});

test('latency diagnostic: full offline rehearsal has two rolled-back probes, six plans, two baselines, one connection and preserved fingerprints', async () => {
  const dir = directory(), scope = newScope(), plan = buildPlan(scope), recovery = createRecovery(dir, scope, plan), control = new DiagnosticControl(plan, { cleanupReserve: 3 }), pool = memoryPool(plan);
  try {
    const result = await runControlledDiagnostic({ pool, scope, plan, recovery, control, directory: dir, targetProof: offlineTargetProof() });
    assert.equal(result.status, 'PASS'); assert.equal(result.probes.length, 2); assert.ok(result.probes.every(p => p.settlement === 'ROLLED_BACK'));
    assert.equal(result.diagnostic.sqlStatements, 23); assert.equal(result.diagnostic.physicalConnections, 1); assert.equal(result.manifestRemoved, true); assert.equal(result.fingerprintsVerified, true); assert.equal(pool.ended, true);
    assert.ok(result.preflight.emptyPrecheck.verifiedEmpty && result.preflight.targetApproved);
    assert.equal(pool.log.indexOf(PRECHECK_SQL) < pool.log.indexOf(DATA_SQL), true);
    assert.equal(pool.log.indexOf(PRECHECK_SQL) + 1, pool.log.indexOf(DATA_SQL));
    assert.match(result.preflight.toctouWindow, /non-locking/i);
    assert.equal(result.outcomeDisposition, 'PASS_VERIFIED');
    assert.equal(result.manifestDisposition, 'CLEARED_VERIFIED');
    assert.equal(pool.log.filter(s => s.startsWith('EXPLAIN')).length, 6); assert.equal(pool.log.filter(s => s === 'SELECT 1 AS ok').length, 2);
    assert.equal(pool.log.filter(s => s === BLOCK_SQL).length, 2); assert.equal(pool.log.some(s => /^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|COMMIT)/.test(s)), false);
  } finally { removeFiles(dir, recovery); }
});

test('latency diagnostic: broad estimated block access stops before locking probes and still verifies preservation', async () => {
  const dir = directory(), scope = newScope(), plan = buildPlan(scope), recovery = createRecovery(dir, scope, plan), control = new DiagnosticControl(plan, { cleanupReserve: 3 }), pool = memoryPool(plan, { broadPlan: true });
  try {
    const result = await runControlledDiagnostic({ pool, scope, plan, recovery, control, directory: dir, targetProof: offlineTargetProof() });
    assert.equal(result.status, 'STOPPED'); assert.equal(result.probes.length, 0); assert.equal(result.fingerprintsVerified, true); assert.equal(result.manifestRemoved, true);
    assert.equal(pool.log.includes('BEGIN PESSIMISTIC'), false);
  } finally { removeFiles(dir, recovery); }
});

test('latency diagnostic: lost rollback response disposes the connection but retains unknown ownership and never starts probe two', async () => {
  const dir = directory(), scope = newScope(), plan = buildPlan(scope), recovery = createRecovery(dir, scope, plan), control = new DiagnosticControl(plan, { cleanupReserve: 3 }), pool = memoryPool(plan, { loseRollback: true });
  try {
    const result = await runControlledDiagnostic({ pool, scope, plan, recovery, control, directory: dir, targetProof: offlineTargetProof() });
    assert.equal(result.status, 'STOPPED'); assert.equal(result.diagnostic.transaction, 'UNKNOWN'); assert.equal(result.manifestRemoved, false); assert.ok(fs.existsSync(recovery.file));
    assert.equal(result.outcomeDisposition, 'UNCERTAIN_TRANSACTION_OR_STATE');
    assert.equal(result.manifestDisposition, 'RETAINED_ACTIVE_RECOVERY');
    assert.equal(result.manifestArchived, false);
    assert.equal(pool.log.filter(s => s === 'BEGIN PESSIMISTIC').length, 1); assert.equal(pool.destroyed, 1); assert.equal(pool.ended, false);
    assert.equal(result.diagnostic.leaseHeld, true); assert.equal(result.fingerprintsVerified, false);
  } finally { removeFiles(dir, recovery); }
});

test('latency diagnostic: populated database precheck stops strictly before DATA_SQL fingerprint scans', async () => {
  const dir = directory(), scope = newScope(), plan = buildPlan(scope), recovery = createRecovery(dir, scope, plan), control = new DiagnosticControl(plan, { cleanupReserve: 3 }), pool = memoryPool(plan, { populatedTable: 'users' });
  try {
    const result = await runControlledDiagnostic({ pool, scope, plan, recovery, control, directory: dir, targetProof: offlineTargetProof() });
    assert.equal(result.status, 'STOPPED'); assert.equal(result.error.code, 'DIAG_DATABASE_NOT_EMPTY');
    assert.equal(pool.log.includes(PRECHECK_SQL), true);
    assert.equal(pool.log.includes(DATA_SQL), false);
    assert.equal(result.probes.length, 0);
    assert.equal(result.outcomeDisposition, 'SAFE_PRE_LOCK_ABORT');
    assert.equal(result.manifestDisposition, 'ARCHIVED_SAFE_PRE_LOCK');
    assert.equal(result.manifestArchived, true);
    assert.equal(result.manifestRemoved, false);
    assert.equal(fs.existsSync(recovery.file), false);
    const archived = JSON.parse(fs.readFileSync(path.join(dir, 'pre-lock-manifest.json'), 'utf8'));
    assert.equal(archived.noDML, true);
    assert.equal(archived.outcomeDisposition, 'SAFE_PRE_LOCK_ABORT');
    assert.equal(archived.errorCode, 'DIAG_DATABASE_NOT_EMPTY');
  } finally { removeFiles(dir, recovery); }
});

test('latency diagnostic: unverified disposable target proof aborts before opening any connection', async () => {
  const dir = directory(), scope = newScope(), plan = buildPlan(scope), recovery = createRecovery(dir, scope, plan), control = new DiagnosticControl(plan, { cleanupReserve: 3 }), pool = memoryPool(plan);
  try {
    const result = await runControlledDiagnostic({ pool, scope, plan, recovery, control, directory: dir, targetProof: { approved: false } });
    assert.equal(result.status, 'STOPPED'); assert.equal(result.error.code, 'TEST_DB_TARGET_UNVERIFIED');
    assert.equal(result.outcomeDisposition, 'SAFE_PRE_LOCK_ABORT');
    assert.equal(result.manifestArchived, true);
    assert.equal(fs.existsSync(path.join(dir, 'pre-lock-manifest.json')), true);
    assert.equal(pool.log.length, 0); assert.equal(pool.ended, true);
  } finally { removeFiles(dir, recovery); }
});

test('latency diagnostic: assertEmptyDatabase validates complete table coverage and clean exit on populated tables', () => {
  const cleanRows = TABLE_NAMES.map(name => ({ name, has_rows: 0 }));
  assert.equal(assertEmptyDatabase(cleanRows).ok, true);
  assert.throws(() => assertEmptyDatabase(cleanRows.slice(1)), DiagnosticError);
  assert.throws(() => assertEmptyDatabase(cleanRows.map(r => r.name === 'matches' ? { ...r, has_rows: 1 } : r)), { code: 'DIAG_DATABASE_NOT_EMPTY' });
});

test('latency diagnostic: production/feature-enabled/wrong-target/insecure-TLS configuration stops before connection', () => {
  const config = { nodeEnv: 'development', matchmaking: { enabled: false }, db: { database: 'chatzy', host: 'offline.test', user: 'offline', password: 'private', ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true } } };
  validateConfiguration(config);
  for (const next of [{ ...config, nodeEnv: 'production' }, { ...config, matchmaking: { enabled: true } }, { ...config, db: { ...config.db, database: 'other' } }, { ...config, db: { ...config.db, ssl: { rejectUnauthorized: false } } }]) assert.throws(() => validateConfiguration(next), { code: 'DIAG_CONFIGURATION_INVALID' });
});

test('D2: runLatencyDiagnosticMain purges forbidden inherited env vars, validates non-DB config before pool, and covers full main() path', async () => {
  const isolatedTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-d2-root-'));
  const dir = fs.mkdtempSync(path.join(isolatedTmpRoot, 'chatzy-latency-diagnosis-offline-'));
  const envFileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-d2-envfile-'));
  const envFile = path.join(envFileDir, 'isolated-diag.env');
  const secretJwt = 'a'.repeat(48);
  const secretOtp = 'b'.repeat(48);
  fs.writeFileSync(envFile, [
    'CHATZY_TEST_DB_HOST=diag-main.tidb.test',
    'CHATZY_TEST_DB_PORT=4000',
    'CHATZY_TEST_DB_USER=diag_main_user',
    'CHATZY_TEST_DB_PASSWORD=diag-main-secret-pass',
    'CHATZY_TEST_DB_NAME=chatzy',
    'CHATZY_TEST_DB_SSL=true'
  ].join('\n'), { mode: 0o600 });

  const env = {
    NODE_ENV: 'development',
    MATCHMAKING_ENABLED: 'false',
    CHATZY_LATENCY_DIAGNOSTIC: '1',
    CHATZY_DISPOSABLE_TEST_DB: '1',
    CHATZY_TEST_DB_TARGET: 'diag-main.tidb.test',
    CHATZY_TEST_ENV_FILE: envFile,
    JWT_SECRET: secretJwt,
    OTP_HMAC_KEY: secretOtp,
    WEB_ORIGINS: 'http://localhost:5173',
    ALLOWED_COLLEGE_DOMAINS: 'college.test'
  };
  let poolCreateCount = 0;
  try {
    // Missing/weak JWT_SECRET must fail closed BEFORE mysql createPool or recovery manifest creation.
    const badNonDbEnv = { ...env, JWT_SECRET: 'short-bad-secret' };
    await assert.rejects(
      runLatencyDiagnosticMain({
        argv: [dir],
        env: badNonDbEnv,
        directoryRoot: isolatedTmpRoot,
        protectedFiles: [],
        mysqlLoader: async () => ({ default: { createPool: () => { poolCreateCount++; } } })
      }),
      error => error.code === 'DIAG_CONFIGURATION_INVALID' && !error.message.includes('short-bad-secret') && !error.diagRecoveryRequired
    );
    assert.equal(poolCreateCount, 0);
    assert.throws(() => validateRequiredNonDbEnv({ ...env, JWT_SECRET: secretJwt, OTP_HMAC_KEY: secretJwt }), { code: 'DIAG_CONFIGURATION_INVALID' });

    // Clean run removes CHATZY_TEST_ENV_FILE rather than leaving stale overriding keys behind.
    const result = await runLatencyDiagnosticMain({
      argv: [dir],
      env,
      directoryRoot: isolatedTmpRoot,
      protectedFiles: [],
      configLoader: async () => ({
        config: {
          nodeEnv: env.NODE_ENV,
          matchmaking: { enabled: false },
          db: { host: env.DB_HOST, user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME, ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true } }
        }
      }),
      mysqlLoader: async () => ({
        default: {
          createPool: cfg => {
            poolCreateCount++;
            assert.equal(cfg.host, 'diag-main.tidb.test');
            return memoryPool(buildPlan(newScope()));
          }
        }
      }),
      runDiagnostic: async ({ pool, scope, plan, control, recovery, directory: d, targetProof }) => {
        const scopedPlan = buildPlan(scope);
        const scopedPool = memoryPool(scopedPlan);
        assert.equal(pool.ended, false);
        await pool.end();
        return runControlledDiagnostic({ pool: scopedPool, scope, plan: scopedPlan, control: new DiagnosticControl(scopedPlan, { cleanupReserve: 3 }), recovery, directory: d, targetProof });
      }
    });
    assert.equal(poolCreateCount, 1);
    assert.equal(result.status, 'PASS');
    assert.equal(result.manifestRemoved, true);
    assert.equal('CHATZY_TEST_ENV_FILE' in env, false);
    assert.equal('DOTENV_CONFIG_PATH' in env, false);
    assert.equal('CHATZY_TEST_DB_PASSWORD' in env, false);
    assert.equal(env.CHATZY_DISABLE_DOTENV, '1');
    assert.equal(env.DB_HOST, 'diag-main.tidb.test');
  } finally {
    removeFiles(dir, null);
    removeFiles(isolatedTmpRoot, null);
    removeFiles(envFileDir, null);
  }
});

test('D2: diagnostic CLI subprocess fails closed on missing opt-in or dotenv NODE_OPTIONS without leaking secrets', () => {
  const diagScript = fileURLToPath(new URL('./diagnostics/database-latency.js', import.meta.url));
  const noOptIn = spawnSync(process.execPath, [diagScript], { encoding: 'utf8', windowsHide: true, timeout: 10000, env: { PATH: process.env.PATH } });
  assert.equal(noOptIn.status, 1);
  assert.match(noOptIn.stderr, /DIAG_EXPLICIT_OPT_IN_REQUIRED/);

  const preload = spawnSync(process.execPath, [diagScript, os.tmpdir()], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
    env: {
      PATH: process.env.PATH,
      CHATZY_LATENCY_DIAGNOSTIC: '1',
      CHATZY_DISPOSABLE_TEST_DB: '1',
      CHATZY_TEST_DB_TARGET: 'diag-cli.tidb.test',
      CHATZY_TEST_DB_HOST: 'diag-cli.tidb.test',
      CHATZY_TEST_DB_USER: 'diag_cli',
      CHATZY_TEST_DB_PASSWORD: 'cli-secret-not-leaked',
      CHATZY_TEST_DB_NAME: 'chatzy',
      CHATZY_TEST_DB_SSL: 'true',
      JWT_SECRET: 'x'.repeat(40),
      OTP_HMAC_KEY: 'y'.repeat(40),
      WEB_ORIGINS: 'http://localhost:5173',
      ALLOWED_COLLEGE_DOMAINS: 'college.test',
      NODE_OPTIONS: '--import data:text/javascript,//dotenv'
    }
  });
  assert.equal(preload.status, 1);
  assert.match(preload.stderr, /TEST_DB_DOTENV_FORBIDDEN/);
  assert.equal(preload.stderr.includes('cli-secret-not-leaked'), false);
});

test('D6: recovery archiveSafePreLock blocks archiving after probe start or unsettled transaction', async () => {
  const dir = directory(), scope = newScope(), plan = buildPlan(scope), recovery = createRecovery(dir, scope, plan), control = new DiagnosticControl(plan);
  try {
    const lease = await control.acquire({ async getConnection() { return { async query(q) { const sql = typeof q === 'string' ? q : q.sql; return [{ serverStatus: sql === 'ROLLBACK' ? 2 : 3 }]; }, release() {} }; } });
    await control.sql(lease, 'probe1_begin', { sql: plan.probe1_begin.sql, timeout: 3000 });
    await control.sql(lease, 'probe1_rollback', { sql: plan.probe1_rollback.sql, timeout: 3000 });
    control.release(lease);
    assert.throws(() => recovery.archiveSafePreLock(control, { errorCode: 'DIAG_DATABASE_NOT_EMPTY' }), { code: 'DIAG_SETTLEMENT_REQUIRED' });
    assert.equal(fs.existsSync(recovery.file), true);
  } finally { removeFiles(dir, recovery); }
});

test('M2: runLatencyDiagnosticMain validates directory argv and recovery before mutating process env', async () => {
  const isolatedTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-m2-root-'));
  const validDir = fs.mkdtempSync(path.join(isolatedTmpRoot, 'chatzy-latency-diagnosis-m2-'));
  const nonDirFile = path.join(isolatedTmpRoot, 'chatzy-latency-diagnosis-not-a-dir');
  fs.writeFileSync(nonDirFile, 'file');
  const wrongPrefixDir = fs.mkdtempSync(path.join(isolatedTmpRoot, 'wrong-prefix-'));
  const manifestFile = path.join(isolatedTmpRoot, 'chatzy-latency-fixtures-22222222-2222-4222-8222-222222222222.json');

  const baseEnv = () => ({
    NODE_ENV: 'development',
    MATCHMAKING_ENABLED: 'false',
    CHATZY_LATENCY_DIAGNOSTIC: '1',
    CHATZY_DISPOSABLE_TEST_DB: '1',
    CHATZY_TEST_DB_TARGET: 'diag-m2.tidb.test',
    CHATZY_TEST_DB_HOST: 'diag-m2.tidb.test',
    CHATZY_TEST_DB_PORT: '4000',
    CHATZY_TEST_DB_USER: 'diag_m2_user',
    CHATZY_TEST_DB_PASSWORD: 'diag-m2-secret-password',
    CHATZY_TEST_DB_NAME: 'chatzy',
    CHATZY_TEST_DB_SSL: 'true',
    JWT_SECRET: 'a'.repeat(48),
    OTP_HMAC_KEY: 'b'.repeat(48),
    WEB_ORIGINS: 'http://localhost:5173',
    ALLOWED_COLLEGE_DOMAINS: 'college.test'
  });

  try {
    for (const [badArgv, setupManifest, expectedCode] of [
      [[], false, 'DIAG_RECOVERY_PATH'],
      [[nonDirFile], false, 'DIAG_RECOVERY_PATH'],
      [[wrongPrefixDir], false, 'DIAG_RECOVERY_PATH'],
      [[validDir, '--unexpected'], false, 'DIAG_RECOVERY_PATH'],
      [[validDir], true, 'FIXTURE_RECOVERY_REQUIRED']
    ]) {
      if (setupManifest) fs.writeFileSync(manifestFile, '{}');
      else if (fs.existsSync(manifestFile)) fs.unlinkSync(manifestFile);

      const env = baseEnv();
      const snapshotBefore = { ...env };
      await assert.rejects(
        runLatencyDiagnosticMain({
          argv: badArgv,
          env,
          directoryRoot: isolatedTmpRoot,
          protectedFiles: []
        }),
        { code: expectedCode }
      );
      assert.deepEqual(env, snapshotBefore);
    }
  } finally {
    if (fs.existsSync(manifestFile)) fs.unlinkSync(manifestFile);
    if (fs.existsSync(nonDirFile)) fs.unlinkSync(nonDirFile);
    removeFiles(wrongPrefixDir, null);
    removeFiles(validDir, null);
    removeFiles(isolatedTmpRoot, null);
  }
});
