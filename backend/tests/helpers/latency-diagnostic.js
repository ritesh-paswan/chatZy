// Opt-in test tooling only. No production callers, configuration or SQL changes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { performance, PerformanceObserver, monitorEventLoopDelay } from 'node:perf_hooks';
import { TABLES, verifyTable } from '../../src/matchmaking/schema.js';
import { driverDiagnostic } from './foundation-tracker.js';
import { observeDriverCommands } from './driver-observer.js';

export class DiagnosticError extends Error {
  constructor(code) { super('Controlled diagnostic stopped.'); this.code = code; }
}
const fail = code => { throw new DiagnosticError(code); };
export const hash = value => createHash('sha256').update(value).digest('hex');
export const TABLE_NAMES = ['users', 'verification_otps', 'auth_sessions', 'matches', 'user_blocks', 'user_reports'];
export const BLOCK_SQL = 'SELECT blocker_id FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?) FOR UPDATE';
const legacy = {
  users: ['id', 'email', 'display_name', 'college_domain', 'email_verified', 'adult_attested', 'status', 'created_at'],
  verification_otps: ['email', 'display_name', 'otp_hash', 'expires_at', 'attempts', 'sent_count', 'sent_window_started_at', 'last_sent_at'],
  auth_sessions: ['id', 'user_id', 'created_at', 'expires_at', 'revoked_at']
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function newScope() {
  return { runId: randomUUID(), users: [randomUUID(), randomUUID()].sort(), sessions: [randomUUID(), randomUUID()].sort(), match: randomUUID(), creation: randomUUID(), deployment: randomUUID(), report: randomUUID() };
}
export function validateScope(scope) {
  const ids = [scope?.runId, ...(scope?.users || []), ...(scope?.sessions || []), scope?.match, scope?.creation, scope?.deployment, scope?.report];
  if (scope?.users?.length !== 2 || scope?.sessions?.length !== 2 || ids.length !== 9 || ids.some(id => !uuid.test(id || '')) || new Set(ids).size !== ids.length || scope.users[0] >= scope.users[1]) fail('DIAG_SCOPE_INVALID');
  return scope;
}
const tableList = TABLE_NAMES.map(t => "'" + t + "'").join(',');
const metricColumns = ['Time', 'Conn_ID', 'DB', 'Query_time', 'Parse_time', 'Compile_time', 'Process_time', 'Wait_time', 'LockKeys_time', 'Resolve_lock_time', 'Backoff_time', 'Prepared', 'Plan_from_cache'];

// One metadata statement, omitting volatile cardinality/statistics and row values.
export const SCHEMA_SQL = [
  "SELECT 'table' AS kind,TABLE_NAME AS name,JSON_OBJECT('engine',ENGINE,'collation',TABLE_COLLATION,'options',CREATE_OPTIONS) AS metadata FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA=DATABASE()",
  "SELECT 'column',TABLE_NAME,JSON_OBJECT('name',COLUMN_NAME,'type',DATA_TYPE,'column_type',COLUMN_TYPE,'size',CHARACTER_MAXIMUM_LENGTH,'nullable',IS_NULLABLE,'default_value',COLUMN_DEFAULT,'extra',EXTRA,'collation',COLLATION_NAME,'ordinal',ORDINAL_POSITION) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (" + tableList + ')',
  "SELECT 'index',TABLE_NAME,JSON_OBJECT('Key_name',INDEX_NAME,'Non_unique',NON_UNIQUE,'Seq_in_index',SEQ_IN_INDEX,'Column_name',COLUMN_NAME,'Sub_part',SUB_PART,'Index_type',INDEX_TYPE) FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (" + tableList + ')',
  "SELECT 'constraint',TABLE_NAME,JSON_OBJECT('type',CONSTRAINT_TYPE,'name',CONSTRAINT_NAME) FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (" + tableList + ')',
  "SELECT 'trigger',EVENT_OBJECT_TABLE,JSON_OBJECT('digest',SHA2(ACTION_STATEMENT,256)) FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (" + tableList + ')',
  "SELECT 'partition',TABLE_NAME,JSON_OBJECT('name',PARTITION_NAME) FROM INFORMATION_SCHEMA.PARTITIONS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (" + tableList + ') AND PARTITION_NAME IS NOT NULL',
  "SELECT 'capability',TABLE_NAME,JSON_OBJECT('name',COLUMN_NAME) FROM INFORMATION_SCHEMA.COLUMNS WHERE UPPER(TABLE_SCHEMA)='INFORMATION_SCHEMA' AND UPPER(TABLE_NAME)='SLOW_QUERY' AND UPPER(COLUMN_NAME) IN (" + metricColumns.map(c => "'" + c.toUpperCase() + "'").join(',') + ')'
].join(' UNION ALL ');

export const DATA_SQL = TABLE_NAMES.map((t, i) => {
  const fields = (legacy[t] || TABLES[t].columns.map(c => c[0])).map(c => '`' + c + '`').join(',');
  return "SELECT '" + t + "' AS name,digest FROM (SELECT SHA2(CAST(JSON_ARRAY(" + fields + ') AS CHAR),256) AS digest FROM `' + t + '` LIMIT 10001) AS snapshot_' + i;
}).join(' UNION ALL ');

// Bounded existence probe: inspects at most 1 row per table before any full snapshot.
export const PRECHECK_SQL = TABLE_NAMES.map(t => "SELECT '" + t + "' AS name,EXISTS(SELECT 1 FROM `" + t + "` LIMIT 1) AS has_rows").join(' UNION ALL ');

export function verifyEmptyDatabaseRows(rows) {
  if (!Array.isArray(rows) || rows.length !== TABLE_NAMES.length || new Set(rows.map(r => r?.name)).size !== TABLE_NAMES.length || rows.some(r => !TABLE_NAMES.includes(r?.name) || ![0, 1].includes(Number(r?.has_rows)))) {
    return { ok: false, invalidStructure: true, nonEmptyTables: [] };
  }
  const nonEmptyTables = rows.filter(r => Number(r.has_rows) !== 0).map(r => r.name);
  return { ok: nonEmptyTables.length === 0, invalidStructure: false, nonEmptyTables };
}

export function assertEmptyDatabase(rows) {
  const status = verifyEmptyDatabaseRows(rows);
  if (!status.ok) fail('DIAG_DATABASE_NOT_EMPTY');
  return status;
}

export function buildPlan(scope) {
  validateScope(scope); const [a, b] = scope.users, [s1, s2] = scope.sessions;
  const scoped = [
    ['users', 'id IN (?,?)', [a, b]],
    ['auth_sessions', 'id IN (?,?) OR user_id IN (?,?)', [s1, s2, a, b]],
    ['matches', 'id=? OR creation_key=? OR deployment_id=? OR user_a_id IN (?,?) OR user_b_id IN (?,?)', [scope.match, scope.creation, scope.deployment, a, b, a, b]],
    ['user_blocks', 'blocker_id IN (?,?) OR blocked_id IN (?,?)', [a, b, a, b]],
    ['user_reports', 'id=? OR match_id=? OR reporter_id IN (?,?) OR subject_id IN (?,?)', [scope.report, scope.match, a, b, a, b]]
  ];
  const scopeSQL = scoped.map(([t, where]) => "SELECT '" + t + "' AS name,COUNT(*) AS n FROM " + t + ' WHERE ' + where).join(' UNION ALL ');
  const values = scoped.flatMap(row => row[2]);
  const explain = [
    ['user', 'SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE', [a]],
    ['session', 'SELECT id,user_id,expires_at,revoked_at FROM auth_sessions WHERE id=? FOR UPDATE', [s1]],
    ['match', 'SELECT * FROM matches WHERE id=? AND deployment_id=? FOR UPDATE', [scope.match, scope.deployment]],
    ['creation', 'SELECT * FROM matches WHERE creation_key=? FOR UPDATE', [scope.creation]],
    ['conflict', "SELECT id FROM matches WHERE deployment_id=? AND status IN ('PENDING','ACTIVE') AND (user_a_id IN (?,?) OR user_b_id IN (?,?)) ORDER BY id FOR UPDATE", [scope.deployment, a, b, a, b]],
    ['block', BLOCK_SQL, [a, b, b, a]]
  ];
  const plan = {
    identity: { sql: 'SELECT DATABASE() AS database_name,VERSION() AS engine_version,CONNECTION_ID() AS connection_id,UTC_TIMESTAMP(6) AS server_time', values: [] },
    mode: { sql: "SHOW VARIABLES LIKE 'tidb_txn_mode'", values: [] },
    schema_before: { sql: SCHEMA_SQL, values: [] },
    empty_before: { sql: PRECHECK_SQL, values: [] },
    data_before: { sql: DATA_SQL, values: [] },
    scope_before: { sql: scopeSQL, values }, baseline1: { sql: 'SELECT 1 AS ok', values: [], method: 'execute' },
    ...Object.fromEntries(explain.map(([name, sql, values]) => ['plan_' + name, { sql: "EXPLAIN FORMAT='brief' " + sql, values }])),
    baseline2: { sql: 'SELECT 1 AS ok', values: [], method: 'execute' },
    ...Object.fromEntries([1, 2].flatMap(n => [
      ['probe' + n + '_begin', { sql: 'BEGIN PESSIMISTIC', values: [] }],
      ['probe' + n + '_read', { sql: BLOCK_SQL, values: [a, b, b, a], method: 'execute' }],
      ['probe' + n + '_rollback', { sql: 'ROLLBACK', values: [], cleanup: true }]
    ])),
    metrics: { sql: "SELECT Query_time,Parse_time,Compile_time,Process_time,Wait_time,LockKeys_time,Resolve_lock_time,Backoff_time,Prepared,Plan_from_cache FROM INFORMATION_SCHEMA.SLOW_QUERY WHERE DB='chatzy' AND Conn_ID=? AND Time>=? AND Time<=? ORDER BY Time LIMIT 8", values: null },
    scope_after: { sql: scopeSQL, values, cleanup: true }, data_after: { sql: DATA_SQL, values: [], cleanup: true }, schema_after: { sql: SCHEMA_SQL, values: [], cleanup: true }
  };
  return plan;
}

export async function schemaFingerprint(rows) {
  if (rows.length > 512) fail('DIAG_SCHEMA_BOUND');
  const decoded = rows.map(r => ({ ...r, metadata: typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata }));
  const tables = decoded.filter(r => r.kind === 'table');
  if (tables.map(r => r.name).sort().join() !== [...TABLE_NAMES].sort().join() || tables.some(r => r.metadata.engine !== 'InnoDB')) fail('DIAG_SCHEMA_INVALID');
  if (decoded.some(r => ['trigger', 'partition'].includes(r.kind))) fail('DIAG_SCHEMA_INVALID');
  const entries = (kind, name) => decoded.filter(r => r.kind === kind && r.name === name).map(r => r.metadata);
  for (const name of Object.keys(TABLES)) await verifyTable({
    execute: async sql => [sql.includes('TABLE_CONSTRAINTS') ? entries('constraint', name) : entries('column', name).sort((a, b) => a.ordinal - b.ordinal)],
    query: async () => [entries('index', name)]
  }, name);
  const types = { users: ['char(36)', 'varchar(254)', 'varchar(60)', 'varchar(253)', 'tinyint(1)', 'tinyint(1)', 'varchar(20)', 'timestamp'], verification_otps: ['varchar(254)', 'varchar(60)', 'char(64)', 'bigint', 'int', 'int', 'bigint', 'bigint'], auth_sessions: ['char(36)', 'char(36)', 'bigint', 'bigint', 'bigint'] };
  for (const [name, fields] of Object.entries(legacy)) {
    const cols = entries('column', name).sort((a, b) => a.ordinal - b.ordinal), indexes = entries('index', name);
    if (cols.length !== fields.length || cols.some((c, i) => c.name !== fields[i] || c.column_type.toLowerCase() !== types[name][i] || c.nullable !== (c.name === 'revoked_at' ? 'YES' : 'NO') || c.extra !== '' && !(c.name === 'created_at' && c.extra === 'DEFAULT_GENERATED'))) fail('DIAG_SCHEMA_INVALID');
    const primary = indexes.filter(i => i.Key_name === 'PRIMARY');
    if (primary.length !== 1 || primary[0].Column_name !== fields[0] || Number(primary[0].Non_unique) !== 0) fail('DIAG_SCHEMA_INVALID');
    const indexed = (column, unique = false) => indexes.some(i => i.Column_name === column && (!unique || Number(i.Non_unique) === 0));
    if (name === 'users' && (!indexed('email', true) || !indexed('college_domain')) || name === 'verification_otps' && !indexed('expires_at') || name === 'auth_sessions' && (!indexed('user_id') || !indexed('expires_at'))) fail('DIAG_SCHEMA_INVALID');
    if (entries('constraint', name).some(c => !['PRIMARY KEY', 'UNIQUE'].includes(c.type))) fail('DIAG_SCHEMA_INVALID');
  }
  const metadata = decoded.filter(r => r.kind !== 'capability').map(r => JSON.stringify(r)).sort();
  const capabilities = decoded.filter(r => r.kind === 'capability').map(r => r.metadata.name.toLowerCase());
  return { sha256: hash(JSON.stringify(metadata)), tables: TABLE_NAMES.length, slowQueryMetricsAvailable: metricColumns.every(c => capabilities.includes(c.toLowerCase())) };
}
export function dataFingerprint(rows) {
  if (rows.length > 60006 || rows.some(r => !TABLE_NAMES.includes(r.name) || !/^[0-9a-f]{64}$/i.test(r.digest || ''))) fail('DIAG_DATA_BOUND');
  return Object.fromEntries(TABLE_NAMES.map(name => {
    const digests = rows.filter(r => r.name === name).map(r => r.digest).sort();
    if (digests.length > 10000) fail('DIAG_DATA_BOUND');
    return [name, { count: digests.length, sha256: hash(JSON.stringify(digests)) }];
  }));
}
export function assertUnused(rows) {
  if (rows.length !== 5 || new Set(rows.map(r => r.name)).size !== 5 || rows.some(r => !['users', 'auth_sessions', 'matches', 'user_blocks', 'user_reports'].includes(r.name) || Number(r.n) !== 0)) fail('DIAG_SCOPE_OVERLAP');
}
export function safePlan(rows, scope) {
  if (!rows.length || rows.length > 64) fail('DIAG_PLAN_BOUND');
  const ids = [scope.runId, ...scope.users, ...scope.sessions, scope.match, scope.creation, scope.deployment, scope.report];
  return rows.map(r => Object.fromEntries(['id', 'estRows', 'task', 'access object', 'operator info'].filter(k => r[k] !== undefined).map(k => {
    let value = String(r[k]); for (const id of ids) value = value.replaceAll(id, '<synthetic>');
    return [k, value.slice(0, 2048)];
  })));
}
export function boundedBlockPlan(rows) {
  return !rows.some(r => /(?:Table|Index)FullScan/.test(r.id)) && rows.some(r => /(?:Point_Get|PointGet|IndexRangeScan)/.test(r.id)) && rows.every(r => !Number.isFinite(Number(r.estRows)) || Number(r.estRows) <= 4);
}

export class DiagnosticControl {
  constructor(plan, { now = () => performance.now(), maxStatements = 30, cleanupReserve = 2 } = {}) {
    if (!Number.isInteger(maxStatements) || maxStatements < 3 || maxStatements > 30 || !Number.isInteger(cleanupReserve) || cleanupReserve < 2 || cleanupReserve > 5 || cleanupReserve >= maxStatements) fail('DIAG_STATEMENT_LIMIT');
    for (const entry of Object.values(plan)) {
      const text = entry.sql.replace(/FOR UPDATE\b/g, '');
      if (!/^(SELECT |SHOW VARIABLES LIKE |EXPLAIN FORMAT='brief' |BEGIN PESSIMISTIC$|ROLLBACK$)/.test(entry.sql) || /;|\/\*|--|\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|CALL|GRANT|REVOKE|ANALYZE|COMMIT|SET)\b/i.test(text)) fail('DIAG_SQL_NOT_APPROVED');
    }
    this.plan = plan; this.now = now; this.origin = now(); this.maxStatements = Math.min(30, maxStatements); this.cleanupReserve = cleanupReserve;
    this.operations = []; this.commands = []; this.droppedCommands = 0; this.sent = new Set(); this.aliases = new WeakMap(); this.aliasCount = 0;
    this.pending = 0; this.acquiring = 0; this.lease = null; this.stopped = null; this.attemptClaimed = false; this.transaction = 'NONE'; this.probeStarted = false;
  }
  offset() { return this.now() - this.origin; }
  stop(code) { this.stopped ||= code; }
  claimAttempt() { if (this.attemptClaimed) fail('DIAG_RERUN_FORBIDDEN'); this.attemptClaimed = true; }
  isSettled() {
    return !(this.pending || this.acquiring || this.lease || this.commands.some(c => c.state === 'PENDING' && c.kind !== 'Quit') || !['NONE', 'ROLLED_BACK'].includes(this.transaction));
  }
  authorize(label, sql, values) {
    const expected = this.plan[label];
    if (!expected || sql !== expected.sql || label !== 'metrics' && JSON.stringify(values) !== JSON.stringify(expected.values)) fail('DIAG_SQL_NOT_APPROVED');
    if (this.sent.has(label)) fail('DIAG_RERUN_FORBIDDEN');
    if (this.operations.length >= this.maxStatements || !expected.cleanup && this.operations.length >= this.maxStatements - this.cleanupReserve) fail('DIAG_STATEMENT_LIMIT');
    if (this.offset() >= (expected.cleanup ? 90000 : 60000) || this.stopped && !expected.cleanup) fail('DIAG_WORKLOAD_STOPPED');
    this.sent.add(label);
  }
  instrument(raw) {
    const core = raw.connection || raw;
    if (this.aliases.has(core)) return this.aliases.get(core);
    const alias = 'C' + (++this.aliasCount); this.aliases.set(core, alias);
    observeDriverCommands(core, { now: () => this.offset(), formatError: driverDiagnostic, open: kind => {
      if (this.commands.length >= 128) { this.droppedCommands++; return null; }
      const entry = { connection: alias, operation: this.currentLabel || 'disposal', kind };
      this.commands.push(entry); return entry;
    } });
    return alias;
  }
  async acquire(pool, { cleanup = false } = {}) {
    if (this.lease || this.acquiring || this.pending) fail('DIAG_CONNECTION_LIMIT');
    if (this.offset() >= (cleanup ? 90000 : 60000) || this.stopped && !cleanup) fail('DIAG_WORKLOAD_STOPPED');
    const startMs = this.offset(); this.acquiring++;
    try {
      const raw = await pool.getConnection(), alias = this.instrument(raw);
      this.lease = { raw, alias, startMs, acquiredMs: this.offset(), disposed: false };
      return this.lease;
    } finally { this.acquiring--; }
  }
  async sql(lease, label, input, values = []) {
    const sql = typeof input === 'string' ? input : input.sql;
    if (typeof input !== 'string' && (!Number.isInteger(input.timeout) || input.timeout < 1 || input.timeout > 3000)) fail('DIAG_TIMEOUT_INVALID');
    this.authorize(label, sql, values);
    if (this.pending || lease !== this.lease || lease.disposed) fail('DIAG_WORKER_LIMIT');
    const op = { operation: label, connection: lease.alias, startMs: this.offset(), endMs: null, state: 'PENDING', timeoutMs: typeof input === 'string' ? 3000 : input.timeout };
    this.operations.push(op); this.pending++; this.currentLabel = label;
    if (sql === 'BEGIN PESSIMISTIC') { this.probeStarted = true; this.transaction = 'UNKNOWN'; }
    try {
      const result = await lease.raw[this.plan[label].method || 'query'](typeof input === 'string' ? { sql, timeout: 3000 } : input, values);
      if (sql === 'BEGIN PESSIMISTIC') this.transaction = 'ACTIVE';
      if (sql === 'ROLLBACK') {
        if (!Number.isInteger(result[0]?.serverStatus) || result[0].serverStatus & 1) fail('DIAG_ROLLBACK_UNCONFIRMED');
        this.transaction = 'ROLLED_BACK';
      }
      op.state = 'COMPLETED'; return result;
    } catch (error) { if (sql === 'ROLLBACK') this.transaction = 'UNKNOWN'; op.state = 'FAILED'; op.error = driverDiagnostic(error); this.stop('DIAG_DATABASE_ERROR'); throw error; }
    finally { op.endMs = this.offset(); op.durationMs = op.endMs - op.startMs; this.pending--; this.currentLabel = null; }
  }
  release(lease) {
    if (lease !== this.lease || this.pending || this.commands.some(c => c.state === 'PENDING') || !['NONE', 'ROLLED_BACK'].includes(this.transaction)) fail('DIAG_SETTLEMENT_REQUIRED');
    lease.raw.release(); lease.disposed = true; lease.releaseMs = this.offset(); this.lease = null;
    this.lastRelease = { connection: lease.alias, releaseMs: lease.releaseMs, state: 'RELEASED' };
  }
  assertSettled() {
    if (!this.isSettled()) fail('DIAG_SETTLEMENT_REQUIRED');
  }
  diagnostics() { return { sqlStatements: this.operations.length, physicalConnections: this.aliasCount, observerConnections: 0, pendingOperations: this.pending, pendingAcquisitions: this.acquiring, leaseHeld: Boolean(this.lease), transaction: this.transaction, probeStarted: this.probeStarted, stopped: this.stopped, operations: this.operations, commands: this.commands, droppedCommands: this.droppedCommands, lastRelease: this.lastRelease || null }; }
}

export function createRecovery(directory, scope, plan) {
  validateScope(scope);
  const temp = fs.realpathSync(os.tmpdir()), dir = fs.realpathSync(directory);
  if (!dir.startsWith(temp + path.sep) || !path.basename(dir).startsWith('chatzy-latency-diagnosis-')) fail('DIAG_RECOVERY_PATH');
  fs.writeFileSync(path.join(dir, 'attempt.json'), JSON.stringify({ runId: scope.runId, attempts: 1 }), { flag: 'wx', mode: 0o600 });
  const file = path.join(temp, 'chatzy-latency-fixtures-' + scope.runId + '.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, database: 'chatzy', noDML: true, scope, operations: Object.keys(plan).map(operation => ({ operation, state: 'PENDING_UNKNOWN' })) }), { flag: 'wx', mode: 0o600 });
  return {
    file,
    complete(control, verified) { control.assertSettled(); if (!verified) fail('DIAG_VERIFICATION_REQUIRED'); fs.unlinkSync(file); },
    archiveSafePreLock(control, details = {}) {
      control.assertSettled();
      if (control.probeStarted || control.transaction !== 'NONE') fail('DIAG_SETTLEMENT_REQUIRED');
      const archivedPath = path.join(dir, 'pre-lock-manifest.json');
      const archivePayload = {
        version: 1,
        database: 'chatzy',
        noDML: true,
        outcomeDisposition: 'SAFE_PRE_LOCK_ABORT',
        errorCode: details.errorCode || null,
        sqlStatementsExecuted: control.operations.length,
        archivedAtUtc: new Date().toISOString(),
        scope,
        operations: control.operations.map(op => ({ operation: op.operation, state: op.state }))
      };
      const fd = fs.openSync(archivedPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(archivePayload), 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (fs.existsSync(file)) fs.unlinkSync(file);
      return archivedPath;
    }
  };
}

export function startRuntimeObservation(control) {
  const lag = monitorEventLoopDelay({ resolution: 10 }); lag.enable();
  const gc = []; let droppedGC = 0;
  const observer = new PerformanceObserver(list => { for (const e of list.getEntries()) { if (gc.length < 128) gc.push({ startMs: e.startTime - control.origin, durationMs: e.duration, kind: e.detail?.kind ?? null }); else droppedGC++; } });
  observer.observe({ entryTypes: ['gc'] });
  return () => {
    for (const e of observer.takeRecords()) { if (gc.length < 128) gc.push({ startMs: e.startTime - control.origin, durationMs: e.duration, kind: e.detail?.kind ?? null }); else droppedGC++; }
    observer.disconnect(); lag.disable();
    return { eventLoopDelayMs: { mean: Number.isFinite(lag.mean) ? lag.mean / 1e6 : null, p95: lag.percentile(95) / 1e6, max: lag.max / 1e6 }, gc, droppedGC, caveat: 'Command timing includes client scheduling; server execution and pure lock wait are not measured by these intervals.' };
  };
}
