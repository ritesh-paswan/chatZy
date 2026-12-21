import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { verifiedConnection, inspectDatabase, assertNoFixtureRecovery } from '../../src/matchmaking/database-preflight.js';
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof, toMysqlConnectionOptions } from '../../src/test-db-env.js';
import { MatchmakingRepository } from '../../src/matchmaking/repository.js';
import { FoundationTracker, ObservedAdmission, safeTestError } from './foundation-tracker.js';
import { PRECHECK_SQL, verifyEmptyDatabaseRows } from './latency-diagnostic.js';
import { FoundationError, DAY } from '../../src/matchmaking/validation.js';

const DEFAULT_BACKEND_DIRECTORY = fileURLToPath(new URL('../..', import.meta.url));
const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;
const FINGERPRINT_TABLE_PATTERN = /^(?:users|verification_otps|auth_sessions|matches|user_blocks|user_reports)$/;

const RECONCILE_ALLOWED_SQL = Object.freeze({
  'BEGIN PESSIMISTIC': { argCount: 0 },
  'COMMIT': { argCount: 0 },
  'ROLLBACK': { argCount: 0 },
  'SELECT * FROM matches WHERE id=? AND deployment_id=?': { argCount: 2 },
  'SELECT r.*,m.user_a_id,m.user_b_id,m.creation_key,m.server_epoch FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE r.id=? AND m.deployment_id=?': { argCount: 2 },
  'SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE': { argCount: 1 },
  'SELECT id,user_id,expires_at,revoked_at FROM auth_sessions WHERE id=? FOR UPDATE': { argCount: 1 },
  'SELECT * FROM matches WHERE id=? AND deployment_id=? FOR UPDATE': { argCount: 2 },
  'SELECT * FROM matches WHERE creation_key=? AND deployment_id=? FOR UPDATE': { argCount: 2 },
  'SELECT id FROM matches WHERE creation_key=? FOR UPDATE': { argCount: 1 },
  'SELECT created_at FROM user_blocks WHERE blocker_id=? AND blocked_id=? FOR UPDATE': { argCount: 2 },
  'SELECT * FROM user_reports WHERE reporter_id=? AND match_id=? FOR UPDATE': { argCount: 2 },
  'SELECT * FROM user_reports WHERE id=? AND match_id=? FOR UPDATE': { argCount: 2 }
});

const DELETE_ALLOWED_SQL = Object.freeze({
  'DELETE FROM user_reports WHERE id=? AND match_id=? AND reporter_id=?': { argCount: 3, kind: 'report' },
  'DELETE FROM user_blocks WHERE blocker_id=? AND blocked_id=?': { argCount: 2, kind: 'block' },
  'DELETE FROM matches WHERE id=? AND creation_key=? AND deployment_id=?': { argCount: 3, kind: 'match' },
  'DELETE FROM auth_sessions WHERE id=? AND user_id=?': { argCount: 2, kind: 'session' },
  'DELETE FROM verification_otps WHERE email=?': { argCount: 1, kind: 'otp' },
  'DELETE FROM users WHERE id=? AND email=? AND college_domain=?': { argCount: 3, kind: 'user' },
  'SELECT COUNT(*) AS n FROM user_reports WHERE id=?': { argCount: 1, kind: 'report_count' },
  'SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=? AND blocked_id=?': { argCount: 2, kind: 'block' },
  'SELECT COUNT(*) AS n FROM matches WHERE id=? OR creation_key=?': { argCount: 2, kind: 'match_count' },
  'SELECT COUNT(*) AS n FROM auth_sessions WHERE id=?': { argCount: 1, kind: 'session_count' },
  'SELECT COUNT(*) AS n FROM users WHERE id=? OR email=?': { argCount: 2, kind: 'user_count' },
  'SELECT COUNT(*) AS n FROM verification_otps WHERE email=?': { argCount: 1, kind: 'otp' }
});

const NORMALIZED_PRECHECK_SQL = PRECHECK_SQL.replace(/\s+/g, ' ').trim();

const WARMUP_ALLOWED_SQL = Object.freeze({
  'BEGIN PESSIMISTIC': { argCount: 0, kind: 'control' },
  'ROLLBACK': { argCount: 0, kind: 'control' },
  'SELECT 1 AS ok': { argCount: 0, kind: 'control' },
  'SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE': { argCount: 1, kind: 'user' },
  'SELECT id,user_id,expires_at,revoked_at FROM auth_sessions WHERE id=? FOR UPDATE': { argCount: 1, kind: 'session' },
  'SELECT * FROM matches WHERE id=? AND deployment_id=?': { argCount: 2, kind: 'probe_scope' },
  'SELECT * FROM matches WHERE id=? AND deployment_id=? FOR UPDATE': { argCount: 2, kind: 'probe_scope' },
  'SELECT * FROM matches WHERE creation_key=? FOR UPDATE': { argCount: 1, kind: 'probe' },
  "SELECT id FROM matches WHERE deployment_id=? AND status IN ('PENDING','ACTIVE') AND (user_a_id IN (?,?) OR user_b_id IN (?,?)) ORDER BY id FOR UPDATE": { argCount: 5, kind: 'scope_users' },
  'SELECT blocker_id FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?) FOR UPDATE': { argCount: 4, kind: 'users_only' },
  'SELECT created_at FROM user_blocks WHERE blocker_id=? AND blocked_id=? FOR UPDATE': { argCount: 2, kind: 'users_only' },
  'SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=?': { argCount: 1, kind: 'user' },
  'SELECT * FROM user_reports WHERE reporter_id=? AND match_id=? FOR UPDATE': { argCount: 2, kind: 'user_probe' },
  'SELECT SUM(created_at>?) AS recent,COUNT(*) AS daily FROM user_reports WHERE reporter_id=? AND created_at>?': { argCount: 3, kind: 'report_quota' },
  'SELECT * FROM user_reports WHERE id=? AND match_id=? FOR UPDATE': { argCount: 2, kind: 'probes_only' },
  'SELECT r.*,m.user_a_id,m.user_b_id,m.creation_key,m.server_epoch FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE r.id=? AND m.deployment_id=?': { argCount: 2, kind: 'probe_scope' }
});

/**
 * Validates non-mutating foundation prepared-statement warmup SQL strictly against
 * owned synthetic IDs, probe UUIDs, and deployment scope.
 */
export function isAllowedFoundationWarmupSql(statement, context = {}) {
  const sql = String(statement || '').replace(/\s+/g, ' ').trim();
  if (!sql || /;|\/\*|--|#/.test(sql) || /\b(?:INTO\s+(?:OUTFILE|DUMPFILE)|LOAD_FILE|SLEEP|BENCHMARK|INSERT|DELETE|COMMIT|CREATE|DROP|ALTER|TRUNCATE)\b/i.test(sql) || /(?<!FOR )\bUPDATE\b/i.test(sql)) {
    return false;
  }
  const rule = WARMUP_ALLOWED_SQL[sql];
  if (!rule) return false;
  const values = context.values;
  if (Array.isArray(values)) {
    const placeholders = (sql.match(/\?/g) || []).length;
    if (placeholders !== values.length || values.length !== rule.argCount) return false;
  } else if (rule.argCount !== 0) {
    return false;
  }
  if (!context.users && !context.sessions && !context.probeIds && !context.deploymentId) {
    return true;
  }
  const userIds = new Set((context.users || []).map(u => u.id));
  const sessionIds = new Set((context.sessions || []).map(s => s.id));
  const probeIds = new Set(context.probeIds || []);
  const scope = context.deploymentId;
  const nonEmptyString = v => typeof v === 'string' && v.length > 0;
  if (rule.kind === 'control') return !values?.length;
  if (rule.kind === 'user') return nonEmptyString(values[0]) && userIds.has(values[0]);
  if (rule.kind === 'session') return nonEmptyString(values[0]) && sessionIds.has(values[0]);
  if (rule.kind === 'probe') return nonEmptyString(values[0]) && probeIds.has(values[0]);
  if (rule.kind === 'probe_scope') return nonEmptyString(scope) && probeIds.has(values[0]) && values[1] === scope;
  if (rule.kind === 'scope_users') return nonEmptyString(scope) && values[0] === scope && values.slice(1).every(v => nonEmptyString(v) && userIds.has(v));
  if (rule.kind === 'users_only') return values.every(v => nonEmptyString(v) && userIds.has(v));
  if (rule.kind === 'user_probe') return nonEmptyString(values[0]) && userIds.has(values[0]) && nonEmptyString(values[1]) && probeIds.has(values[1]);
  if (rule.kind === 'probes_only') return values.every(v => nonEmptyString(v) && probeIds.has(v));
  if (rule.kind === 'report_quota') return Number.isSafeInteger(values[0]) && Number.isSafeInteger(values[2]) && nonEmptyString(values[1]) && userIds.has(values[1]);
  return false;
}

function matchesOwnedDeleteValues(kind, values, context) {
  if (!context?.manifest) return true;
  const { manifest, users = [], domain, deploymentId } = context;
  if (kind === 'report') return manifest.reports.some(r => r.id === values[0] && r.matchId === values[1] && r.reporterId === values[2]);
  if (kind === 'report_count') return manifest.reports.some(r => r.id === values[0]);
  if (kind === 'block') return manifest.blocks.some(b => b.blockerId === values[0] && b.blockedId === values[1]);
  if (kind === 'match') return manifest.matches.some(m => m.id === values[0] && m.creationKey === values[1]) && values[2] === deploymentId;
  if (kind === 'match_count') return manifest.matches.some(m => m.id === values[0] && m.creationKey === values[1]);
  if (kind === 'session') return manifest.sessions.some(s => s.id === values[0] && s.userId === values[1]);
  if (kind === 'session_count') return manifest.sessions.some(s => s.id === values[0]);
  if (kind === 'otp') return users.some(u => u.email === values[0]);
  if (kind === 'user') return users.some(u => u.id === values[0] && u.email === values[1]) && values[2] === domain;
  if (kind === 'user_count') return users.some(u => u.id === values[0] && u.email === values[1]);
  return false;
}

function matchesOwnedReconcileValues(sql, values, context) {
  if (!Array.isArray(values)) return true;
  if (values.some(v => typeof v !== 'string' || !v)) return false;
  if (!context?.manifest) return true;
  const { manifest, users = [], deploymentId } = context;
  const allowedIds = new Set([
    deploymentId,
    ...users.map(u => u.id),
    ...manifest.sessions.map(s => s.id),
    ...manifest.matches.map(m => m.id),
    ...manifest.matches.map(m => m.creationKey),
    ...manifest.reports.map(r => r.id)
  ].filter(Boolean));
  return values.every(v => allowedIds.has(v));
}

function isApprovedVerifySql(sql, values) {
  if (sql === 'SHOW TABLES' || sql === NORMALIZED_PRECHECK_SQL) return !values?.length;
  if (/^(?:SHOW COLUMNS FROM|SHOW INDEX FROM|SHOW CREATE TABLE) `?((?:users|verification_otps|auth_sessions|matches|user_blocks|user_reports))`?$/.test(sql)) return !values?.length;
  if (/^SELECT EXISTS\(SELECT 1 FROM `(?:users|verification_otps|auth_sessions)` LIMIT 1\) AS has_rows$/.test(sql)) return !values?.length;
  if (sql === 'SELECT COLUMN_NAME AS name,DATA_TYPE AS type,COLUMN_TYPE AS column_type,EXTRA AS extra,CHARACTER_MAXIMUM_LENGTH AS size,IS_NULLABLE AS nullable,COLUMN_DEFAULT AS default_value,COLLATION_NAME AS collation FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION') {
    return !values || (values.length === 1 && FINGERPRINT_TABLE_PATTERN.test(values[0]));
  }
  if (sql === 'SELECT CONSTRAINT_TYPE AS type FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?') {
    return !values || (values.length === 1 && FINGERPRINT_TABLE_PATTERN.test(values[0]));
  }
  const digestMatch = /^SELECT SHA2\(CAST\(JSON_ARRAY\((.+)\) AS CHAR\),256\) AS digest FROM ([a-z_]+) LIMIT 10001$/.exec(sql);
  if (!digestMatch) return false;
  const fields = digestMatch[1].split(',').map(part => /^`([a-z_]+)`$/.exec(part.trim())?.[1]).filter(Boolean);
  return fields.length === digestMatch[1].split(',').length
    && fields.every(f => IDENTIFIER_PATTERN.test(f))
    && FINGERPRINT_TABLE_PATTERN.test(digestMatch[2])
    && !values?.length;
}

export function isAllowedCleanupSql(statement, stage, context = {}) {
  const sql = String(statement || '').replace(/\s+/g, ' ').trim();
  if (!sql || /;|\/\*|--|#/.test(sql) || /\b(?:INTO\s+(?:OUTFILE|DUMPFILE)|LOAD_FILE|SLEEP|BENCHMARK)\b/i.test(sql)) return false;
  if (Array.isArray(context.values)) {
    const placeholders = (sql.match(/\?/g) || []).length;
    if (placeholders !== context.values.length) return false;
  }
  if (stage === 'reconcile') {
    if (context.operationName && !['reconcileCreation', 'reconcileSafety'].includes(context.operationName)) return false;
    const rule = RECONCILE_ALLOWED_SQL[sql];
    if (!rule) return false;
    if (Array.isArray(context.values) && context.values.length !== rule.argCount) return false;
    return matchesOwnedReconcileValues(sql, context.values, context);
  }
  if (stage === 'delete') {
    if (context.operationName && context.operationName !== 'fixture_cleanup') return false;
    const rule = DELETE_ALLOWED_SQL[sql];
    if (!rule) return false;
    if (Array.isArray(context.values)) {
      if (context.values.length !== rule.argCount || context.values.some(v => typeof v !== 'string' || !v)) return false;
      return matchesOwnedDeleteValues(rule.kind, context.values, context);
    }
    return true;
  }
  if (stage === 'verify') {
    if (context.operationName && context.operationName !== 'fixture_verify') return false;
    return isApprovedVerifySql(sql, context.values);
  }
  return false;
}

// Read-only, server-side row hashes; no ordinary row values enter test evidence.
async function databaseFingerprint(connection) {
  const result = {};
  for (const table of ['users', 'verification_otps', 'auth_sessions', 'matches', 'user_blocks', 'user_reports']) {
    const [columns] = await connection.query({ sql: 'SHOW COLUMNS FROM ' + table, timeout: 15000 });
    if (columns.some(c => !/^[a-z_]+$/.test(c.Field))) throw new FoundationError('FIXTURE_SCHEMA_INVALID', 500);
    const fields = columns.map(c => '`' + c.Field + '`').join(',');
    const [rows] = await connection.query({ sql: 'SELECT SHA2(CAST(JSON_ARRAY(' + fields + ') AS CHAR),256) AS digest FROM ' + table + ' LIMIT 10001', timeout: 15000 });
    if (rows.length > 10000) throw new FoundationError('FIXTURE_SNAPSHOT_TOO_LARGE', 503);
    const [[ddl]] = await connection.query({ sql: 'SHOW CREATE TABLE ' + table, timeout: 15000 });
    const hash = value => createHash('sha256').update(value).digest('hex');
    result[table] = { count: rows.length, rowsHash: hash(JSON.stringify(rows.map(r => r.digest).sort())), ddlHash: hash(ddl['Create Table']) };
  }
  return result;
}

export async function foundationLive(options = {}) {
  const env = options.env || process.env;
  if (env.CHATZY_FOUNDATION_INTEGRATION !== '1') throw new Error('Explicit foundation fixture opt-in required.');
  const backendDirectory = options.backendDirectory || DEFAULT_BACKEND_DIRECTORY;
  const manifestDirectory = options.manifestDirectory || os.tmpdir();
  const resolveTestDb = options.resolveTestDb || resolveIsolatedTestDbConfig;
  const isolated = resolveTestDb({
    env,
    backendDirectory,
    ...(options.protectedFiles ? { protectedFiles: options.protectedFiles } : {})
  });
  assertApprovedDisposableTargetProof(isolated.targetProof, isolated.db);
  assertNoFixtureRecovery(manifestDirectory);

  const verifyConn = options.verifiedConnection || verifiedConnection;
  const inspectDb = options.inspectDatabase || inspectDatabase;
  const mysqlLib = options.mysql || mysql;

  const verified = await verifyConn(isolated.db, { targetProof: isolated.targetProof });
  let before, beforeFingerprint;
  try {
    const [emptyRows] = await verified.connection.query({ sql: PRECHECK_SQL, timeout: 15000 });
    if (!verifyEmptyDatabaseRows(emptyRows).ok) throw new FoundationError('FIXTURE_TARGET_NOT_EMPTY', 503);
    before = await inspectDb(verified.connection, { requireEmpty: true });
    if (before.existing.length !== 3) throw new Error('Apply guarded foundation migration first.');
    if (Object.values(before.legacy || {}).some(entry => !(entry?.hasRows === false || (entry?.hasRows === undefined && entry?.count === 0)))) {
      throw new FoundationError('FIXTURE_TARGET_NOT_EMPTY', 503);
    }
    beforeFingerprint = await databaseFingerprint(verified.connection);
  } catch (error) {
    verified.connection.destroy();
    if (error?.code === 'ER_NO_SUCH_TABLE' || error?.code === 'ER_BAD_FIELD_ERROR' || error?.sqlState === '42S02') {
      throw new Error('Apply guarded foundation migration first.');
    }
    if (error instanceof FoundationError || error?.message === 'Apply guarded foundation migration first.') throw error;
    throw safeTestError(error);
  }
  const tlsProtocol = verified.tlsProtocol; verified.connection.destroy();

  const maxWorkload = Number.isInteger(options.workloadLimit) && options.workloadLimit > 0
    ? Math.min(600, options.workloadLimit)
    : 600;
  const maxCleanup = Number.isInteger(options.cleanupLimit) && options.cleanupLimit > 0
    ? Math.min(200, options.cleanupLimit)
    : 200;
  const hasTinyCustomWorkload = options.workloadLimit !== undefined && options.workloadLimit < 60 && options.warmupLimit === undefined;
  const warmupDisabled = options.warmup === false || options.warmupLimit === 0 || hasTinyCustomWorkload;
  if (!warmupDisabled && options.warmupLimit !== undefined && (!Number.isInteger(options.warmupLimit) || options.warmupLimit < 1 || options.warmupLimit > 64)) {
    throw new FoundationError('FIXTURE_WARMUP_FAILED', 500);
  }
  const maxWarmup = warmupDisabled ? 0 : (options.warmupLimit ?? 36);
  const maxCleanupMs = Number.isInteger(options.cleanupDeadlineMs) && options.cleanupDeadlineMs > 0
    ? Math.min(120000, options.cleanupDeadlineMs)
    : 120000;
  const maxTotal = maxWorkload + maxCleanup;

  const runId = randomUUID(), domain = `foundation-${runId}.test`, scope = randomUUID(), epoch = randomUUID();
  const probeIds = [randomUUID(), randomUUID()];
  const manifestPath = path.join(manifestDirectory, `chatzy-foundation-fixtures-${runId}.json`);
  const users = Array.from({ length: 4 }, (_, index) => ({ id: randomUUID(), email: `student${index}@${domain}`, sessionId: randomUUID() }));
  const manifest = { version: 2, database: 'chatzy', runId, domain, deploymentId: scope, users, sessions: users.map(row => ({ id: row.sessionId, userId: row.id })), matches: [], reports: [], blocks: [], reviews: [], operations: [] };
  const save = () => fs.writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
  const rawPool = options.rawPool || mysqlLib.createPool(toMysqlConnectionOptions(isolated.db, { connectionLimit: 8, connectTimeout: 30000 }));
  const state = {
    now: Date.now(),
    queries: 0,
    warmupQueries: 0,
    workloadQueries: 0,
    cleanupQueries: 0,
    loseCommitReply: false,
    warmup: false,
    cleanup: false,
    cleanupStage: null,
    cleanupStarted: null,
    started: Date.now()
  };
  // Conservative intents/fixture ownership remain durable before execution. Phase
  // history is deliberately absent from this recovery file and never saved per SQL.
  const tracker = new FoundationTracker({ observeEventLoop: options.observeEventLoop ?? true, register: intent => { manifest.operations.push(intent); save(); } });
  function budget(statement, meta = {}) {
    if (!state.cleanup) {
      if (state.warmup && meta.operationName === 'warm_connection') {
        assertApprovedDisposableTargetProof(isolated.targetProof, isolated.db);
        if (!isAllowedFoundationWarmupSql(statement, { values: meta.values, users, sessions: manifest.sessions, probeIds, deploymentId: scope })) {
          throw new Error('Unapproved SQL operation rejected during foundation warmup.');
        }
        if (state.warmupQueries >= maxWarmup || state.warmupQueries + state.workloadQueries >= maxTotal - maxCleanup || Date.now() - state.started > 600000) {
          throw new Error('Foundation live warmup budget reached; cleanup required.');
        }
        state.warmupQueries++;
        state.queries++;
        return;
      }
      if (state.workloadQueries >= maxWorkload || state.warmupQueries + state.workloadQueries >= maxTotal - maxCleanup || Date.now() - state.started > 600000) {
        throw new Error('Foundation live workload budget reached; cleanup required.');
      }
      state.workloadQueries++;
      state.queries++;
      return;
    }
    if (
      !tracker.isCurrentMaintenance() ||
      !isAllowedCleanupSql(statement, state.cleanupStage, {
        values: meta.values,
        operationName: meta.operationName,
        manifest,
        users,
        domain,
        deploymentId: scope
      })
    ) {
      throw new Error('Unapproved SQL operation rejected during foundation cleanup.');
    }
    if (state.cleanupQueries >= maxCleanup || state.queries >= maxTotal) {
      throw new Error('Cleanup query budget reached; retain exact recovery manifest.');
    }
    if (state.cleanupStarted !== null && tracker.now() - state.cleanupStarted > maxCleanupMs) {
      throw new Error('Cleanup deadline exceeded; retain exact recovery manifest.');
    }
    state.cleanupQueries++;
    state.queries++;
  }
  const tlsPool = { async getConnection() {
    const conn = await rawPool.getConnection();
    if (!conn.connection.stream.encrypted || !conn.connection.stream.authorized) { conn.destroy(); throw new Error('Pool TLS verification failed.'); }
    return conn;
  } };
  const pool = tracker.wrapPool(tlsPool, { beforeQuery: budget, afterQuery: sql => {
    if (sql === 'COMMIT' && state.loseCommitReply) { state.loseCommitReply = false; throw Object.assign(new Error('Synthetic lost commit reply.'), { code: 'PROTOCOL_CONNECTION_LOST' }); }
  } });
  async function sql(statement, values = []) {
    const name = state.cleanup ? 'fixture_cleanup' : /^(INSERT|UPDATE|DELETE)/.test(statement) ? 'fixture_write' : 'fixture_read';
    return tracker.run(name, { kind: 'fixture', sequence: manifest.operations.length }, async () => {
      const conn = await pool.getConnection(); let destroyed = false;
      try { return (await conn.execute({ sql: statement, timeout: 15000 }, values))[0]; }
      catch (error) { conn.destroy(); destroyed = true; throw safeTestError(error); }
      finally { if (!destroyed) conn.release(); }
    }, { maintenance: state.cleanup });
  }
  const actor = n => ({ userId: users[n].id, sessionId: users[n].sessionId, tokenExpiresAt: state.now + 86400000 });
  function operationKey(name, args) {
    if (name === 'createPending') return { kind: 'create', creationKey: args[0].creationKey, userIds: args[0].actors.map(a => a.userId).sort() };
    if (name === 'block' || name === 'report') {
      const [actor, matchId] = args, match = manifest.matches.find(m => m.id === matchId);
      const counterpart = match?.userIds.find(id => id !== actor.userId);
      return name === 'report' ? { kind: 'report', reportId: args[3]?.reportId, matchId, reporterId: actor.userId, subjectId: counterpart, actorId: actor.userId, actorSessionId: actor.sessionId }
        : { kind: 'block', matchId, blockerId: actor.userId, blockedId: counterpart, actorId: actor.userId, actorSessionId: actor.sessionId };
    }
    if (name === 'review') return { kind: 'review', reportId: args[1], operationId: args[2].operationId, expectedReviewVersion: args[2].expectedReviewVersion, actorId: args[0].userId, actorSessionId: args[0].sessionId };
    return { kind: 'unsupported', operation: name, sequence: manifest.operations.length };
  }
  const makeRepository = extra => {
    const target = tracker.observeRepository(new MatchmakingRepository({ pool, admission: new ObservedAdmission(pool, tracker), deploymentId: scope, serverEpoch: epoch, collegeDomains: [domain], adminUserIds: [users[2].id, users[3].id], now: () => state.now, monotonicNow: () => tracker.budgetNow(), timers: tracker.timers, ...extra }));
    return new Proxy(target, { get(object, name) {
      const value = object[name];
      if (name === 'withDeadline') return value.bind(object);
      if (typeof value !== 'function' || name === 'constructor') return value;
      return (...args) => tracker.run(name, operationKey(name, args), () => value.apply(object, args), { maintenance: ['reconcileCreation', 'reconcileSafety'].includes(name) });
    } });
  };
  const repository = makeRepository();
  const ownMatch = (userIds = [users[0].id, users[1].id]) => {
    if (userIds.length !== 2 || userIds[0] === userIds[1] || userIds.some(id => !users.some(user => user.id === id))) throw new Error('Only distinct owned synthetic participants may be manifested.');
    const row = { id: randomUUID(), creationKey: randomUUID(), userIds: [...userIds].sort() };
    manifest.matches.push(row); save(); return row;
  };
  const create = async () => { const row = ownMatch(); return repository.createPending({ id: row.id, creationKey: row.creationKey, actors: [actor(0), actor(1)] }); };
  const report = async (matchId, category = 'spam', who = 0, repo = repository) => {
    const reportId = randomUUID(); manifest.reports.push({ id: reportId, matchId, reporterId: users[who].id }); save();
    return repo.report(actor(who), matchId, category, { reportId });
  };
  const block = async (matchId, who = 0) => {
    const pair = { blockerId: users[who].id, blockedId: users[who === 0 ? 1 : 0].id };
    if (!manifest.blocks.some(row => row.blockerId === pair.blockerId && row.blockedId === pair.blockedId)) { manifest.blocks.push(pair); save(); }
    return repository.block(actor(who), matchId);
  };
  const reviewRequest = (version = 0, status = 'RESOLVED', resolution = 'no_action') => {
    const operationId = randomUUID(); manifest.reviews.push(operationId); save(); return { operationId, expectedReviewVersion: version, status, resolution };
  };
  async function cleanup() {
    try { return await cleanupOwned(); } finally { tracker.stopObservation(); }
  }
  async function cleanupOwned() {
    if (!await tracker.drain({ closeAdmission: true })) { save(); throw new Error('Unsettled foundation workers; exact manifest retained: ' + manifestPath); }
    state.cleanup = true;
    state.cleanupStarted = tracker.now();
    state.cleanupStage = 'reconcile';
    try {
      for (const operation of tracker.uncertain()) {
        const key = operation.key;
        const result = key.kind === 'create' ? await repository.reconcileCreation(key)
          : ['block', 'report', 'review'].includes(key.kind) ? await repository.reconcileSafety(key) : null;
        if (!result) throw new FoundationError('FIXTURE_SETTLEMENT_REQUIRED', 503);
        tracker.reconcile(key, key.kind === 'report' && result.outcome === 'PRESENT' && result.report.reportId !== key.reportId ? 'NO_MUTATION' : result.outcome);
      }
      tracker.assertCleanupReady();
    } catch {
      state.cleanupStage = null;
      save(); console.info(JSON.stringify({ foundationDiagnostics: tracker.diagnostics() }));
      // All workers/acquisitions have drained; only idle/local connections are closed.
      await rawPool.end(); throw new Error('Unresolved foundation database outcome; exact manifest retained: ' + manifestPath);
    }
    state.cleanupStage = 'delete';
    try {
      for (const row of manifest.reports) await sql('DELETE FROM user_reports WHERE id=? AND match_id=? AND reporter_id=?', [row.id, row.matchId, row.reporterId]);
      for (const row of manifest.blocks) await sql('DELETE FROM user_blocks WHERE blocker_id=? AND blocked_id=?', [row.blockerId, row.blockedId]);
      for (const row of manifest.matches) await sql('DELETE FROM matches WHERE id=? AND creation_key=? AND deployment_id=?', [row.id, row.creationKey, scope]);
      for (const row of manifest.sessions) await sql('DELETE FROM auth_sessions WHERE id=? AND user_id=?', [row.id, row.userId]);
      for (const row of users) {
        await sql('DELETE FROM verification_otps WHERE email=?', [row.email]);
        await sql('DELETE FROM users WHERE id=? AND email=? AND college_domain=?', [row.id, row.email, domain]);
      }
      let remaining = 0;
      for (const row of manifest.reports) remaining += Number((await sql('SELECT COUNT(*) AS n FROM user_reports WHERE id=?', [row.id]))[0].n);
      for (const row of manifest.blocks) remaining += Number((await sql('SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=? AND blocked_id=?', [row.blockerId, row.blockedId]))[0].n);
      for (const row of manifest.matches) remaining += Number((await sql('SELECT COUNT(*) AS n FROM matches WHERE id=? OR creation_key=?', [row.id, row.creationKey]))[0].n);
      for (const row of manifest.sessions) remaining += Number((await sql('SELECT COUNT(*) AS n FROM auth_sessions WHERE id=?', [row.id]))[0].n);
      for (const row of users) {
        remaining += Number((await sql('SELECT COUNT(*) AS n FROM users WHERE id=? OR email=?', [row.id, row.email]))[0].n);
        remaining += Number((await sql('SELECT COUNT(*) AS n FROM verification_otps WHERE email=?', [row.email]))[0].n);
      }
      if (remaining) throw new Error('Exact fixture cleanup incomplete.');
      state.cleanupStage = 'verify';
      const { after, afterFingerprint } = await tracker.run('fixture_verify', { kind: 'verify', sequence: manifest.operations.length }, async () => {
        const conn = await pool.getConnection();
        let released = false;
        try {
          const verifiedAfter = await inspectDb(conn, { requireEmpty: true });
          const fpAfter = await databaseFingerprint(conn);
          conn.release();
          released = true;
          return { after: verifiedAfter, afterFingerprint: fpAfter };
        } finally {
          if (!released) conn.destroy();
        }
      }, { maintenance: true });
      if (JSON.stringify(after.legacy) !== JSON.stringify(before.legacy)) throw new Error('Legacy schema/count changed during isolated foundation run.');
      if (JSON.stringify(afterFingerprint) !== JSON.stringify(beforeFingerprint)) throw new Error('Schema or nonfixture data fingerprint changed during isolated foundation run.');
      const evidencePath = path.join(manifestDirectory, `chatzy-foundation-evidence-${runId}.json`);
      const flush = await tracker.flush(evidence => fs.promises.writeFile(evidencePath, JSON.stringify(evidence), { flag: 'wx', mode: 0o600 }), { remainingFixtures: remaining, queries: state.queries, warmupQueries: state.warmupQueries, workloadQueries: state.workloadQueries, cleanupQueries: state.cleanupQueries, legacyPreserved: true, beforeFingerprint, afterFingerprint, tlsProtocol, sqlOperationBudgetMs: 3000, transactionBudgetMs: 8000, poolLimit: 8, pureLockWait: 'UNKNOWN' });
      // The terminal receipt measures the completed full evidence write. It is a
      // small, awaited sidecar, rather than a second serialization of the history.
      const flushReceiptPath = evidencePath.replace(/\.json$/, '-flush.json');
      await fs.promises.writeFile(flushReceiptPath, JSON.stringify(flush), { flag: 'wx', mode: 0o600 });
      fs.unlinkSync(manifestPath);
      console.info(JSON.stringify({ foundationDiagnostics: tracker.diagnostics().filter(r => r.logicalOperation === 'report' || r.leases.some(l => l.errors.length)), evidencePath, flushReceiptPath, flush }));
      console.info(JSON.stringify({ foundationCleanup: 'PASS', remainingFixtures: remaining, queries: state.queries, warmupQueries: state.warmupQueries, workloadQueries: state.workloadQueries, cleanupQueries: state.cleanupQueries, legacyPreserved: true, tlsProtocol }));
    } catch { save(); throw new Error('Foundation cleanup or diagnostic flush failed; retain exact manifest: ' + manifestPath); }
    finally { state.cleanupStage = null; await rawPool.end(); }
  }
  try {
    for (const row of users) {
      await sql("INSERT INTO users (id,email,display_name,college_domain,email_verified,adult_attested,status) VALUES (?,?,?, ?,TRUE,TRUE,'active')", [row.id, row.email, 'Synthetic Foundation', domain]);
      await sql('INSERT INTO auth_sessions (id,user_id,created_at,expires_at,revoked_at) VALUES (?,?,?,?,NULL)', [row.sessionId, row.id, state.now, state.now + 86400000]);
    }
    // Hold and warm two concurrent TLS connections + binary-protocol prepared statements
    // without relaxing production 3s/5s/8s deadlines; the suite runs up to 2 writers.
    if (maxWarmup > 0) {
      const warmupSteps = [
        { mode: 'query', sql: 'BEGIN PESSIMISTIC', values: [] },
        { mode: 'execute', sql: 'SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE', values: [users[0].id] },
        { mode: 'execute', sql: 'SELECT id,user_id,expires_at,revoked_at FROM auth_sessions WHERE id=? FOR UPDATE', values: [users[0].sessionId] },
        { mode: 'execute', sql: 'SELECT * FROM matches WHERE id=? AND deployment_id=?', values: [probeIds[0], scope] },
        { mode: 'execute', sql: 'SELECT * FROM matches WHERE id=? AND deployment_id=? FOR UPDATE', values: [probeIds[0], scope] },
        { mode: 'execute', sql: 'SELECT * FROM matches WHERE creation_key=? FOR UPDATE', values: [probeIds[0]] },
        { mode: 'execute', sql: "SELECT id FROM matches WHERE deployment_id=? AND status IN ('PENDING','ACTIVE') AND (user_a_id IN (?,?) OR user_b_id IN (?,?)) ORDER BY id FOR UPDATE", values: [scope, users[0].id, users[1].id, users[0].id, users[1].id] },
        { mode: 'execute', sql: 'SELECT blocker_id FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?) FOR UPDATE', values: [users[0].id, users[1].id, users[1].id, users[0].id] },
        { mode: 'execute', sql: 'SELECT created_at FROM user_blocks WHERE blocker_id=? AND blocked_id=? FOR UPDATE', values: [users[0].id, users[1].id] },
        { mode: 'execute', sql: 'SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=?', values: [users[0].id] },
        { mode: 'execute', sql: 'SELECT * FROM user_reports WHERE reporter_id=? AND match_id=? FOR UPDATE', values: [users[0].id, probeIds[0]] },
        { mode: 'execute', sql: 'SELECT SUM(created_at>?) AS recent,COUNT(*) AS daily FROM user_reports WHERE reporter_id=? AND created_at>?', values: [state.now - 600000, users[0].id, state.now - DAY] },
        { mode: 'execute', sql: 'SELECT * FROM user_reports WHERE id=? AND match_id=? FOR UPDATE', values: [probeIds[1], probeIds[0]] },
        { mode: 'execute', sql: 'SELECT r.*,m.user_a_id,m.user_b_id,m.creation_key,m.server_epoch FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE r.id=? AND m.deployment_id=?', values: [probeIds[1], scope] },
        { mode: 'query', sql: 'ROLLBACK', values: [] }
      ];
      for (const step of warmupSteps) {
        if (!isAllowedFoundationWarmupSql(step.sql, { values: step.values, users, sessions: manifest.sessions, probeIds, deploymentId: scope })) {
          throw new FoundationError('FIXTURE_WARMUP_FAILED', 500);
        }
      }
      let readyCount = 0;
      let barrierSettled = false;
      let resolveBarrier;
      let rejectBarrier;
      const barrier = new Promise((resolve, reject) => {
        resolveBarrier = resolve;
        rejectBarrier = reject;
      });
      const barrierTimer = setTimeout(() => {
        if (!barrierSettled) {
          barrierSettled = true;
          rejectBarrier(new FoundationError('FIXTURE_WARMUP_FAILED', 503));
        }
      }, 30000);
      barrier.catch(() => {});
      state.warmup = true;
      let warm;
      try {
        warm = await Promise.allSettled([0, 1].map(slot => tracker.run('warm_connection', { kind: 'read', slot }, async () => {
          let conn;
          let released = false;
          let inTx = false;
          try {
            conn = await pool.getConnection();
            readyCount++;
            if (readyCount === 2 && !barrierSettled) {
              barrierSettled = true;
              clearTimeout(barrierTimer);
              resolveBarrier();
            }
            await barrier;
            for (const step of warmupSteps) {
              const req = { sql: step.sql, timeout: 15000 };
              if (step.sql === 'BEGIN PESSIMISTIC') {
                await conn.query(req, step.values);
                inTx = true;
              } else if (step.sql === 'ROLLBACK') {
                await conn.query(req, step.values);
                inTx = false;
              } else if (step.mode === 'query') {
                await conn.query(req, step.values);
              } else {
                await conn.execute(req, step.values);
              }
            }
            conn.release();
            released = true;
          } catch (error) {
            if (!barrierSettled) {
              barrierSettled = true;
              clearTimeout(barrierTimer);
              rejectBarrier(error);
            }
            if (conn && !released && inTx) {
              try {
                await conn.query({ sql: 'ROLLBACK', timeout: 15000 });
                inTx = false;
                conn.release();
                released = true;
              } catch {}
            } else if (conn && !released && !error && !inTx) {
              conn.release();
              released = true;
            } else if (conn && !released && error && !inTx && error?.message !== 'Pool TLS verification failed.') {
              // Peer worker failed before any transaction began on this healthy connection.
              conn.release();
              released = true;
            }
            if (conn && !released) {
              conn.destroy();
              released = true;
            }
            throw error;
          }
        })));
      } finally {
        clearTimeout(barrierTimer);
        state.warmup = false;
      }
      if (warm.some(r => r.status === 'rejected')) throw new FoundationError('FIXTURE_WARMUP_FAILED', 503);
    } else {
      const warm = await Promise.allSettled([0, 1].map(() => tracker.run('warm_connection', { kind: 'read' }, async () => { const conn = await pool.getConnection(); conn.release(); })));
      if (warm.some(r => r.status === 'rejected')) throw new FoundationError('FIXTURE_WARMUP_FAILED', 503);
    }
    tracker.assertCleanupReady();
    return { pool, sql, state, tracker, actor, users, scope, epoch, domain, repository, makeRepository, ownMatch, create, report, block, reviewRequest, cleanup, manifestPath };
  } catch (error) { await cleanup(); throw error; }
}
