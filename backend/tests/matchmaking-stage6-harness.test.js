import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { config } from '../src/config.js';
import { pool as unusedPool } from '../src/db.js';
import { DatabaseAdmission } from '../src/db-admission.js';
import { TABLES } from '../src/matchmaking/schema.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import { assertApprovedDisposableTargetProof } from '../src/test-db-env.js';
import { LEGACY_SCHEMA, createIntegratedPool } from './helpers/integrated-runtime.js';
import { tokenFor } from './helpers/session-fixture.js';
import { PRECHECK_SQL, TABLE_NAMES } from './helpers/latency-diagnostic.js';
import {
  STAGE6_LIMITS,
  executeLiveStage,
  isAllowedStage6WorkloadSql,
  matchmakingLive
} from './helpers/matchmaking-live.js';
import {
  EXPECTED_ACK_CODES,
  Stage6AbortMonitor,
  classifyAckOutcome,
  runStage6Validation
} from './helpers/matchmaking-stage6.js';

after(() => unusedPool.end());

const protectedFixture = [{
  path: 'backend/.env',
  content: 'DB_HOST=protected-dev.tidb.example\nDB_USER=prot_owner\nDB_PASSWORD=prot-super-secret-pass\nDB_NAME=chatzy\nDB_SSL=true\n'
}];

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirRecursive(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const target = path.join(dir, name);
    if (fs.statSync(target).isDirectory()) removeDirRecursive(target);
    else fs.unlinkSync(target);
  }
  fs.rmdirSync(dir);
}

function liveEnv(overrides = {}) {
  return {
    NODE_ENV: 'development',
    MATCHMAKING_ENABLED: 'false',
    CHATZY_MATCHMAKING_LIVE: '1',
    CHATZY_MATCHMAKING_STAGE6_LIVE: '1',
    CHATZY_DISPOSABLE_TEST_DB: '1',
    CHATZY_TEST_DB_TARGET: 'disposable-starter-stage6.tidb.test',
    CHATZY_TEST_DB_HOST: 'disposable-starter-stage6.tidb.test',
    CHATZY_TEST_DB_PORT: '4000',
    CHATZY_TEST_DB_USER: 'stage6_dml_user',
    CHATZY_TEST_DB_PASSWORD: 'stage6-isolated-password',
    CHATZY_TEST_DB_NAME: 'chatzy',
    CHATZY_TEST_DB_SSL: 'true',
    ...overrides
  };
}

function createVirtualClock(initialMs = 1_700_000_000_000) {
  let currentMs = initialMs;
  return {
    now: () => currentMs,
    wait: async ms => {
      currentMs += Math.max(0, Number(ms) || 0);
      await new Promise(resolve => setImmediate(resolve));
    }
  };
}

/**
 * Builds a mocked mysql2 pool/connection layer for Stage 6 offline tests,
 * supporting bounded batch seed inserts, exact-ID cleanup SQL, PRECHECK_SQL,
 * SHA-256 digests, active connection watermarks, and query hooks.
 */
function createStage6MockDb({ tlsEncrypted = true, tlsAuthorized = true, preseededRow = false } = {}) {
  const integrated = createIntegratedPool({ users: [] });
  integrated.data.users.clear();
  integrated.data.sessions.clear();
  integrated.data.otps.clear();
  const normalizedPrecheck = PRECHECK_SQL.replace(/\s+/g, ' ').trim();
  const extraHooks = { onQuery: null };
  let activeConnections = 0;
  let peakConnections = 0;

  if (preseededRow) {
    const id = randomUUID();
    integrated.data.users.set(id, {
      id,
      email: 'unexpected-existing@college.test',
      display_name: 'Existing',
      college_domain: 'college.test',
      email_verified: 1,
      adult_attested: 1,
      status: 'active'
    });
  }

  function tableEntries(tableName) {
    if (tableName === 'users') return [...integrated.data.users.values()];
    if (tableName === 'verification_otps') return [...integrated.data.otps.values()];
    if (tableName === 'auth_sessions') return [...integrated.data.sessions.values()];
    if (tableName === 'matches') return [...integrated.data.matches.values()];
    if (tableName === 'user_blocks') return [...integrated.data.blocks.values()];
    if (tableName === 'user_reports') return [...integrated.data.reports.values()];
    return [];
  }

  function parseBatchInsert(sql, values) {
    const m = /^INSERT INTO (users|auth_sessions)\s*\(([^)]+)\)\s*VALUES\s*(.+)$/i.exec(sql);
    if (!m) return null;
    const table = m[1].toLowerCase();
    const cols = m[2].split(',').map(c => c.trim().replace(/^`|`$/g, ''));
    const tupleParts = [...m[3].matchAll(/\(([^()]+)\)/g)];
    if (!tupleParts.length || cols.length === 0) return null;
    const paramPerRow = tupleParts[0][1].split(',').map(v => v.trim());
    let argIdx = 0;
    for (const part of tupleParts) {
      const tokens = part[1].split(',').map(v => v.trim());
      if (tokens.length !== cols.length) return null;
      const row = table === 'users'
        ? { role: 'student', email_verified: 1, adult_attested: 1, status: 'active', created_at: new Date() }
        : { revoked_at: null, created_at: new Date(), last_seen_at: new Date() };
      for (let i = 0; i < cols.length; i++) {
        const tok = tokens[i];
        if (tok === '?') {
          row[cols[i]] = values[argIdx++];
        } else if (/^TRUE$/i.test(tok)) {
          row[cols[i]] = 1;
        } else if (/^FALSE$/i.test(tok)) {
          row[cols[i]] = 0;
        } else if (/^NULL$/i.test(tok)) {
          row[cols[i]] = null;
        } else if (/^NOW\(\)$/i.test(tok)) {
          row[cols[i]] = new Date();
        } else if (/^DATE_ADD\(NOW\(\),\s*INTERVAL (\d+) MINUTE\)$/i.test(tok)) {
          const mins = Number(/^DATE_ADD\(NOW\(\),\s*INTERVAL (\d+) MINUTE\)$/i.exec(tok)[1]);
          row[cols[i]] = new Date(Date.now() + mins * 60_000);
        } else if (/^\d+$/.test(tok)) {
          row[cols[i]] = Number(tok);
        } else if (/^'[^']*'$/.test(tok)) {
          row[cols[i]] = tok.slice(1, -1);
        } else {
          return null;
        }
      }
      if (table === 'users') integrated.data.users.set(row.id, row);
      else integrated.data.sessions.set(row.id, row);
    }
    void paramPerRow;
    return [{ affectedRows: tupleParts.length }, []];
  }

  function mockExtendedSql(rawSql, values = []) {
    const sql = String(rawSql || '').replace(/\s+/g, ' ').trim();
    if (sql.includes('SELECT DATABASE() AS database_name')) {
      return [[{ database_name: 'chatzy', engine_version: '8.0.11-TiDB-v8.5.3-serverless', engine_comment: 'TiDB Cloud' }], []];
    }
    if (sql === "SHOW VARIABLES LIKE 'tidb_txn_mode'") {
      return [[{ Variable_name: 'tidb_txn_mode', Value: 'pessimistic' }], []];
    }
    if (sql === "SHOW COLLATION LIKE 'ascii_bin'") {
      return [[{ Collation: 'ascii_bin' }], []];
    }
    if (sql === normalizedPrecheck || /^SELECT 'auth_sessions' AS name,EXISTS/.test(sql)) {
      return [TABLE_NAMES.map(name => ({ name, has_rows: tableEntries(name).length > 0 ? 1 : 0 })), []];
    }
    const batchHandled = parseBatchInsert(sql, values);
    if (batchHandled) return batchHandled;
    const bareCols = /^SHOW COLUMNS FROM ([a-z_]+)$/.exec(sql);
    if (bareCols) {
      const name = bareCols[1];
      if (LEGACY_SCHEMA[name]) {
        return [LEGACY_SCHEMA[name].columns.map(([Field, Type, Null, Key]) => ({ Field, Type, Null, Key })), []];
      }
      return [TABLES[name].columns.map(([Field, Type]) => ({ Field, Type, Null: 'NO', Key: '' })), []];
    }
    const bareDdl = /^SHOW CREATE TABLE `?([a-z_]+)`?$/.exec(sql);
    if (bareDdl) {
      return [[{ Table: bareDdl[1], 'Create Table': `CREATE TABLE \`${bareDdl[1]}\`` }], []];
    }
    const digestMatch = /^SELECT SHA2\(CAST\(JSON_ARRAY\((.+)\) AS CHAR\),256\) AS digest FROM ([a-z_]+) LIMIT 10001$/.exec(sql);
    if (digestMatch) {
      const rows = tableEntries(digestMatch[2]).map(row => ({
        digest: createHash('sha256').update(JSON.stringify(row)).digest('hex')
      }));
      return [rows, []];
    }
    if (sql === 'DELETE FROM user_reports WHERE id=? AND match_id=? AND reporter_id=?') {
      const r = integrated.data.reports.get(values[0]);
      const ok = Boolean(r && r.match_id === values[1] && r.reporter_id === values[2]);
      if (ok) integrated.data.reports.delete(values[0]);
      return [{ affectedRows: ok ? 1 : 0 }, []];
    }
    if (sql === 'DELETE FROM user_blocks WHERE blocker_id=? AND blocked_id=?') {
      const ok = integrated.data.blocks.delete(`${values[0]}:${values[1]}`);
      return [{ affectedRows: ok ? 1 : 0 }, []];
    }
    if (sql === 'DELETE FROM matches WHERE id=? AND creation_key=? AND deployment_id=?') {
      const m = integrated.data.matches.get(values[0]);
      const ok = Boolean(m && m.creation_key === values[1] && m.deployment_id === values[2]);
      if (ok) integrated.data.matches.delete(values[0]);
      return [{ affectedRows: ok ? 1 : 0 }, []];
    }
    if (sql === 'DELETE FROM auth_sessions WHERE id=? AND user_id=?') {
      const s = integrated.data.sessions.get(values[0]);
      const ok = Boolean(s && s.user_id === values[1]);
      if (ok) integrated.data.sessions.delete(values[0]);
      return [{ affectedRows: ok ? 1 : 0 }, []];
    }
    if (sql === 'DELETE FROM users WHERE id=? AND email=? AND college_domain=?') {
      const u = integrated.data.users.get(values[0]);
      const ok = Boolean(u && u.email === values[1] && u.college_domain === values[2]);
      if (ok) integrated.data.users.delete(values[0]);
      return [{ affectedRows: ok ? 1 : 0 }, []];
    }
    if (sql === 'SELECT COUNT(*) AS n FROM user_reports WHERE id=?') {
      return [[{ n: integrated.data.reports.has(values[0]) ? 1 : 0 }], []];
    }
    if (sql === 'SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=? AND blocked_id=?') {
      return [[{ n: integrated.data.blocks.has(`${values[0]}:${values[1]}`) ? 1 : 0 }], []];
    }
    if (sql === 'SELECT COUNT(*) AS n FROM matches WHERE id=? OR creation_key=?') {
      const n = [...integrated.data.matches.values()].filter(m => m.id === values[0] || m.creation_key === values[1]).length;
      return [[{ n }], []];
    }
    if (sql === 'SELECT COUNT(*) AS n FROM auth_sessions WHERE id=?') {
      return [[{ n: integrated.data.sessions.has(values[0]) ? 1 : 0 }], []];
    }
    if (sql === 'SELECT COUNT(*) AS n FROM users WHERE id=? OR email=?') {
      const n = [...integrated.data.users.values()].filter(u => u.id === values[0] || u.email === values[1]).length;
      return [[{ n }], []];
    }
    if (sql === 'SELECT COUNT(*) AS n FROM verification_otps WHERE email=?') {
      return [[{ n: integrated.data.otps.has(values[0]) ? 1 : 0 }], []];
    }
    return null;
  }

  function wrapConn(raw, trackPoolCount = false) {
    let closed = false;
    raw.connection = {
      stream: {
        encrypted: tlsEncrypted,
        authorized: tlsAuthorized,
        getProtocol: () => (tlsEncrypted && tlsAuthorized ? 'TLSv1.3' : null)
      }
    };
    const origExec = raw.execute.bind(raw);
    const origQuery = raw.query.bind(raw);
    const origRelease = raw.release ? raw.release.bind(raw) : () => {};
    const origDestroy = raw.destroy ? raw.destroy.bind(raw) : () => {};
    raw.execute = async (input, values = []) => {
      const sql = typeof input === 'string' ? input : input.sql;
      if (extraHooks.onQuery) await extraHooks.onQuery(sql, values);
      const handled = mockExtendedSql(sql, values);
      if (handled) return handled;
      return origExec(input, values);
    };
    raw.query = async (input, values = []) => {
      const sql = typeof input === 'string' ? input : input.sql;
      if (extraHooks.onQuery) await extraHooks.onQuery(sql, values);
      const handled = mockExtendedSql(sql, values);
      if (handled) return handled;
      return origQuery(input, values);
    };
    const decrement = () => {
      if (trackPoolCount && !closed) {
        closed = true;
        activeConnections = Math.max(0, activeConnections - 1);
      }
    };
    raw.release = () => {
      decrement();
      return origRelease();
    };
    raw.destroy = () => {
      decrement();
      return origDestroy();
    };
    return raw;
  }

  const rawPool = {
    async getConnection() {
      const conn = await integrated.pool.getConnection();
      activeConnections++;
      if (activeConnections > peakConnections) peakConnections = activeConnections;
      return wrapConn(conn, true);
    },
    async query(input, values = []) {
      const sql = typeof input === 'string' ? input : input.sql;
      const handled = mockExtendedSql(sql, values);
      if (handled) return handled;
      return integrated.pool.query(input, values);
    },
    async execute(input, values = []) {
      const sql = typeof input === 'string' ? input : input.sql;
      const handled = mockExtendedSql(sql, values);
      if (handled) return handled;
      return integrated.pool.execute(input, values);
    },
    async end() {
      return integrated.pool.end();
    }
  };

  const mysqlLib = {
    createPool: () => rawPool,
    createConnection: async () => {
      const c = await integrated.pool.getConnection();
      return wrapConn(c, false);
    }
  };

  const signToken = (userId, sessionId, opts = {}) => tokenFor(userId, { jwtid: sessionId, expiresIn: '2h', ...opts });

  return {
    integrated,
    rawPool,
    mysqlLib,
    signToken,
    extraHooks,
    connectionStats: () => ({ activeConnections, peakConnections })
  };
}

function makeHandle(mock, dir, backendDir, overrides = {}) {
  return matchmakingLive({
    stage: 'stage6',
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture,
    mysql: mock.mysqlLib,
    rawPool: mock.rawPool,
    createRuntime: createMatchmakingRuntime,
    signToken: mock.signToken,
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifiedConnection: async (db, { targetProof }) => {
      const conn = await mock.mysqlLib.createConnection();
      assertApprovedDisposableTargetProof(targetProof, db);
      return { connection: conn, identity: { engine_version: '8.0.11-TiDB-v8.5.3-serverless' }, tlsProtocol: 'TLSv1.3' };
    },
    ...overrides
  });
}

test('Stage 6 preserves immutable Step 1.7B limits, production deadlines, and package opt-in gate', { concurrency: true }, async t => {
  assert.equal(config.matchmaking.enabled, false);
  assert.equal(STAGE6_LIMITS.maxUsers, 10);
  assert.equal(STAGE6_LIMITS.maxRampPerSecond, 10);
  assert.equal(STAGE6_LIMITS.warmupMs, 30_000);
  assert.equal(STAGE6_LIMITS.steadyMs, 60_000);
  assert.equal(STAGE6_LIMITS.churnMs, 30_000);
  assert.equal(STAGE6_LIMITS.workloadQueries, 600);
  assert.equal(STAGE6_LIMITS.cleanupQueries, 200);
  assert.equal(STAGE6_LIMITS.totalQueries, 800);
  assert.equal(STAGE6_LIMITS.workloadDeadlineMs, 600_000);
  assert.equal(STAGE6_LIMITS.maxConcurrentWriters, 2);
  assert.equal(STAGE6_LIMITS.poolConnectionLimit, 8);
  assert.equal(STAGE6_LIMITS.repoSqlTimeoutMs, 3_000);
  assert.equal(STAGE6_LIMITS.repoReservationDeadlineMs, 5_000);
  assert.equal(STAGE6_LIMITS.repoOperationDeadlineMs, 8_000);
  assert.equal(STAGE6_LIMITS.maxTimeoutRatePerMin, 5);
  assert.equal(STAGE6_LIMITS.maxSlowSqlWindows, 3);
  assert.equal(STAGE6_LIMITS.slowSqlWindowMs, 10_000);
  assert.equal(STAGE6_LIMITS.slowSqlP95ThresholdMs, 1_000);
  assert.equal(STAGE6_LIMITS.maxUnexpectedOutcomeRate, 0.02);
  assert.equal(STAGE6_LIMITS.minOutcomesForRateCheck, 50);
  assert.equal(STAGE6_LIMITS.maxCpuPercent, 85);
  assert.equal(STAGE6_LIMITS.maxEventLoopP95Ms, 100);
  assert.equal(STAGE6_LIMITS.maxRssBytes, 512 * 1024 * 1024);
  assert.equal(STAGE6_LIMITS.maxRssGrowthBytes, 128 * 1024 * 1024);

  const admission = new DatabaseAdmission({ getConnection: async () => ({ release() {}, destroy() {} }) });
  assert.equal(admission.lanes.get('foreground').slots, 2);
  assert.equal(admission.lanes.get('foreground').wait, 250);
  assert.equal(admission.lanes.get('background').slots, 2);
  assert.equal(admission.lanes.get('critical-interactive').slots, 1);

  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(
    pkg.scripts['test:matchmaking:live:stage6'],
    'node --test --test-concurrency=1 tests/matchmaking-live/stage6.test.js'
  );

  const dir = makeTempDir('chatzy-stage6-cfg-');
  const backendDir = makeTempDir('chatzy-stage6-cfg-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  await assert.rejects(() => matchmakingLive({
    stage: 'stage6',
    env: liveEnv({ CHATZY_MATCHMAKING_STAGE6_LIVE: undefined }),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture
  }), { code: 'MATCHMAKING_LIVE_OPT_IN_REQUIRED' });

  for (const badOpts of [
    { userCount: 11 },
    { rampPerSecond: 11 },
    { maxConcurrentWriters: 3 },
    { workloadLimit: 601 },
    { cleanupLimit: 201 },
    { totalLimit: 801 }
  ]) {
    await assert.rejects(() => matchmakingLive({
      stage: 'stage6',
      ...badOpts,
      env: liveEnv(),
      backendDirectory: backendDir,
      manifestDirectory: dir,
      protectedFiles: protectedFixture
    }), { code: 'STAGE6_CONFIGURATION_INVALID' });
  }
});

test('Stage 6 rejects protected targets, forged target proofs, bad TLS, unresolved manifests, and unsafe SQL', { concurrency: true }, async t => {
  const dir = makeTempDir('chatzy-stage6-sec-');
  const backendDir = makeTempDir('chatzy-stage6-sec-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // 1) Protected backend/.env host collision rejected before connecting.
  await assert.rejects(() => matchmakingLive({
    stage: 'stage6',
    env: liveEnv({ CHATZY_TEST_DB_TARGET: 'protected-dev.tidb.example', CHATZY_TEST_DB_HOST: 'protected-dev.tidb.example' }),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture
  }), { code: 'TEST_DB_PROTECTED_TARGET' });

  // 2) Shared starter gateway with matching protected tenant prefix rejected.
  const sharedGatewayProtected = [{
    path: 'backend/.env',
    content: 'DB_HOST=gateway01.ap-southeast-1.prod.aws.tidbcloud.com\nDB_USER=protTenant99.root\nDB_PASSWORD=prot-pass\nDB_NAME=chatzy\nDB_SSL=true\n'
  }];
  await assert.rejects(() => matchmakingLive({
    stage: 'stage6',
    env: liveEnv({
      CHATZY_TEST_DB_TARGET: 'gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
      CHATZY_TEST_DB_HOST: 'gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
      CHATZY_TEST_DB_TENANT_PREFIX: 'protTenant99',
      CHATZY_TEST_DB_USER: 'protTenant99.stage1_dml'
    }),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: sharedGatewayProtected
  }), { code: 'TEST_DB_PROTECTED_TARGET' });

  // 3) Forged plain-object targetProof rejected without ever opening a driver connection.
  const forgedDb = {
    host: 'disposable-starter-stage6.tidb.test',
    port: 4000,
    user: 'stage6_dml_user',
    password: 'stage6-isolated-password',
    database: 'chatzy',
    ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.3' }
  };
  const forgedProof = {
    approved: true,
    disposableConfirmed: true,
    isolatedFromEnvFile: true,
    ownershipVerifiedExternally: false,
    database: 'chatzy',
    target: 'disposable-starter-stage6.tidb.test',
    port: 4000
  };
  assert.throws(() => assertApprovedDisposableTargetProof(forgedProof, forgedDb), { code: 'TEST_DB_TARGET_UNVERIFIED' });
  let connectionOpenedForForged = false;
  await assert.rejects(() => matchmakingLive({
    stage: 'stage6',
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture,
    resolveTestDb: () => ({ db: forgedDb, targetProof: forgedProof }),
    mysql: {
      createConnection: async () => {
        connectionOpenedForForged = true;
        throw new Error('should not connect');
      }
    },
    verifiedConnection: async () => {
      connectionOpenedForForged = true;
      throw new Error('should not connect');
    }
  }), { code: 'TEST_DB_TARGET_UNVERIFIED' });
  assert.equal(connectionOpenedForForged, false);

  // 4) Unresolved manifest blocks startup; populated DB fails precheck; unverified TLS fails closed.
  const strayManifest = path.join(dir, 'chatzy-matchmaking-fixtures-stray.json');
  fs.writeFileSync(strayManifest, '{"database":"chatzy"}', { mode: 0o600 });
  await assert.rejects(() => makeHandle(createStage6MockDb(), dir, backendDir), { code: 'FIXTURE_RECOVERY_REQUIRED' });
  fs.unlinkSync(strayManifest);

  const populatedMock = createStage6MockDb({ preseededRow: true });
  await assert.rejects(() => makeHandle(populatedMock, dir, backendDir), { code: 'FIXTURE_TARGET_NOT_EMPTY' });

  const badTlsMock = createStage6MockDb({ tlsAuthorized: false });
  const hBadTls = await makeHandle(badTlsMock, dir, backendDir, {
    verifiedConnection: async () => ({
      connection: await createStage6MockDb().mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });
  await assert.rejects(() => hBadTls.seed(), { code: 'TLS_NOT_VERIFIED' });
  await assert.rejects(() => hBadTls.cleanup(), { code: 'TLS_NOT_VERIFIED' });
  assert.equal(fs.existsSync(hBadTls.manifestPath), true);

  // 5) Allowlist & unsafe cleanup SQL rejection.
  const sqlDir = path.join(dir, 'sqlcheck');
  fs.mkdirSync(sqlDir);
  const okMock = createStage6MockDb();
  const hOk = await makeHandle(okMock, sqlDir, backendDir, { userCount: 2 });
  const foreignId = randomUUID();
  const ctx = {
    users: hOk.users,
    sessions: hOk.sessions,
    probeIds: hOk.probeIds,
    domain: hOk.domain,
    deploymentId: hOk.scope,
    userCount: hOk.users.length
  };
  assert.equal(isAllowedStage6WorkloadSql('DROP TABLE users', [], ctx), false);
  assert.equal(isAllowedStage6WorkloadSql('SELECT id FROM user_blocks LIMIT 10001', [], ctx), false);
  assert.equal(
    isAllowedStage6WorkloadSql('INSERT INTO user_blocks (blocker_id,blocked_id,created_at) VALUES (?,?,?)', [foreignId, hOk.users[0].id, new Date()], ctx),
    false
  );
  assert.equal(
    isAllowedStage6WorkloadSql('INSERT INTO user_blocks (blocker_id,blocked_id,created_at) VALUES (?,?,?)', [hOk.users[0].id, hOk.users[1].id, new Date()], ctx),
    true
  );

  await assert.rejects(() => hOk.helperSql('DELETE FROM users WHERE id=?', [hOk.users[0].id]), { code: 'STAGE6_SQL_NOT_APPROVED' });
  hOk.state.cleanup = true;
  hOk.state.cleanupStage = 'delete';
  await assert.rejects(
    () => hOk.helperSql('DELETE FROM users WHERE id=? AND email=? AND college_domain=?', [foreignId, 'other@college.test', hOk.domain]),
    { code: 'STAGE6_CLEANUP_SQL_REJECTED' }
  );
  await assert.rejects(
    () => hOk.helperSql('DELETE FROM users WHERE college_domain=?', [hOk.domain]),
    { code: 'STAGE6_CLEANUP_SQL_REJECTED' }
  );
  hOk.state.cleanup = false;
  hOk.state.cleanupStage = null;
  await hOk.cleanup();
  assert.equal(fs.existsSync(hOk.manifestPath), false);
});

test('Stage 6 enforces excess SQL budgets (including precheck reserve) and max 2 concurrent writers', { concurrency: true }, async t => {
  const dir = makeTempDir('chatzy-stage6-caps-');
  const backendDir = makeTempDir('chatzy-stage6-caps-env-');
  const handles = [];
  t.after(async () => {
    for (const h of handles) await h.cleanup().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // 1) Excess SQL exceeding workload reserve aborts cleanly while reserving cleanupLimit <= 200.
  const dirBudget = path.join(dir, 'budget');
  fs.mkdirSync(dirBudget);
  const m1 = createStage6MockDb();
  const h1 = await makeHandle(m1, dirBudget, backendDir, {
    userCount: 4,
    workloadLimit: 6,
    cleanupLimit: 60,
    totalLimit: 800
  });
  handles.push(h1);
  await h1.seed(); // 2 SQL
  await assert.rejects(() => h1.runtime.start(), err => err.code === 'STAGE6_WORKLOAD_BUDGET_EXCEEDED');
  const clean1 = await h1.cleanup();
  assert.equal(clean1.stage6Cleanup, 'PASS');
  assert.equal(fs.existsSync(h1.manifestPath), false);
  assert.equal(m1.integrated.data.users.size, 0);

  // 2) Prechecks + warmup + workload cannot cross (totalLimit - cleanupLimit) reserve.
  const dirReserve = path.join(dir, 'reserve');
  fs.mkdirSync(dirReserve);
  const m2 = createStage6MockDb();
  const h2 = await makeHandle(m2, dirReserve, backendDir, {
    userCount: 2,
    precheckLimit: 50,
    workloadLimit: 600,
    cleanupLimit: 200,
    totalLimit: 250 // Only 50 non-cleanup total capacity; ~44 precheck already used -> seed (2) + start (4) hits reserve!
  });
  handles.push(h2);
  await h2.seed();
  await assert.rejects(
    () => h2.runtime.start(),
    err => err.code === 'STAGE6_TOTAL_BUDGET_EXCEEDED' || err.code === 'STAGE6_WORKLOAD_BUDGET_EXCEEDED'
  );
  const clean2 = await h2.cleanup();
  assert.equal(clean2.stage6Cleanup, 'PASS');

  // 3) Excess concurrent writers (> 2) rejected before dispatching 3rd driver statement.
  const dirWriters = path.join(dir, 'writers');
  fs.mkdirSync(dirWriters);
  const m3 = createStage6MockDb();
  const h3 = await makeHandle(m3, dirWriters, backendDir, { userCount: 4 });
  handles.push(h3);
  await h3.seed();
  let releaseWriters;
  const writerGate = new Promise(resolve => { releaseWriters = resolve; });
  let blockedInDriver = 0;
  let thirdReachedDriver = false;
  m3.extraHooks.onQuery = async sql => {
    if (/^INSERT INTO user_blocks/i.test(sql)) {
      blockedInDriver++;
      if (blockedInDriver > 2) {
        thirdReachedDriver = true;
        return;
      }
      await writerGate;
    }
  };
  const c1 = await h3.pool.getConnection();
  const c2 = await h3.pool.getConnection();
  const c3 = await h3.pool.getConnection();
  try {
    const p1 = c1.execute('INSERT INTO user_blocks (blocker_id,blocked_id,created_at) VALUES (?,?,?)', [h3.users[0].id, h3.users[1].id, new Date()]);
    const p2 = c2.execute('INSERT INTO user_blocks (blocker_id,blocked_id,created_at) VALUES (?,?,?)', [h3.users[1].id, h3.users[2].id, new Date()]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h3.writerStats().activeWriters, 2);
    assert.equal(h3.writerStats().peakConcurrentWriters, 2);

    await assert.rejects(
      () => c3.execute('INSERT INTO user_blocks (blocker_id,blocked_id,created_at) VALUES (?,?,?)', [h3.users[2].id, h3.users[3].id, new Date()]),
      { code: 'STAGE6_WRITER_LIMIT_EXCEEDED' }
    );
    assert.equal(thirdReachedDriver, false);
    releaseWriters();
    await Promise.all([p1, p2]);
    m3.extraHooks.onQuery = null;
    assert.equal(h3.writerStats().activeWriters, 0);
  } finally {
    releaseWriters?.();
    m3.extraHooks.onQuery = null;
    try { c3.release(); } catch {}
    try { c2.release(); } catch {}
    try { c1.release(); } catch {}
  }
  const clean3 = await h3.cleanup();
  assert.equal(clean3.stage6Cleanup, 'PASS');
});

test('Stage6AbortMonitor enforces all Plan Section E thresholds accurately', { concurrency: true }, () => {
  // DB timeouts: >= 5 within 60s aborts; 4 or stale (>60s) does not.
  const monTo = new Stage6AbortMonitor();
  assert.equal(monTo.evaluate({ nowMs: 100_000, timeoutTimestamps: [10_000, 41_000, 50_000, 60_000, 70_000] }), null);
  assert.equal(monTo.evaluate({ nowMs: 100_000, timeoutTimestamps: [41_000, 50_000, 60_000, 70_000, 80_000] }), 'STAGE6_ABORT_DB_TIMEOUTS');

  // 3 consecutive 10s slow SQL p95 windows (> 1000ms), partial (<10s) & empty windows preserve count, healthy resets.
  const monSlow = new Stage6AbortMonitor();
  assert.equal(monSlow.evaluate({ nowMs: 10_000, sqlWindowDurationsMs: [100, 1200] }), null);
  assert.equal(monSlow.slowSqlWindows, 1);
  // Partial / incomplete windows (< 10_000ms or windowCompleted=false) neither increment nor reset slowSqlWindows.
  assert.equal(monSlow.evaluate({ nowMs: 11_500, windowDurationMs: 1_500, sqlWindowDurationsMs: [1500] }), null);
  assert.equal(monSlow.evaluate({ nowMs: 13_000, windowCompleted: false, sqlWindowDurationsMs: [1500] }), null);
  assert.equal(monSlow.evaluate({ nowMs: 14_500, windowDurationMs: 9_999, sqlWindowDurationsMs: [50] }), null);
  assert.equal(monSlow.slowSqlWindows, 1);
  assert.equal(monSlow.evaluate({ nowMs: 20_000, sqlWindowDurationsMs: [] }), null);
  assert.equal(monSlow.slowSqlWindows, 1);
  // 2 slow windows followed by healthy 10s window resets counter; subsequent single slow window does not abort.
  assert.equal(monSlow.evaluate({ nowMs: 30_000, sqlWindowDurationsMs: [1100] }), null);
  assert.equal(monSlow.slowSqlWindows, 2);
  assert.equal(monSlow.evaluate({ nowMs: 40_000, sqlWindowDurationsMs: [500, 600] }), null);
  assert.equal(monSlow.slowSqlWindows, 0);
  assert.equal(monSlow.evaluate({ nowMs: 50_000, sqlWindowDurationsMs: [1100] }), null);
  assert.equal(monSlow.slowSqlWindows, 1);
  assert.equal(monSlow.evaluate({ nowMs: 60_000, sqlWindowDurationsMs: [1100] }), null);
  assert.equal(monSlow.slowSqlWindows, 2);
  assert.equal(monSlow.evaluate({ nowMs: 70_000, sqlWindowDurationsMs: [1100] }), 'STAGE6_ABORT_SLOW_SQL_WINDOWS');

  // Unexpected outcome rate (>2% at >= 50 outcomes).
  const monRate = new Stage6AbortMonitor();
  assert.equal(monRate.evaluate({ totalOutcomes: 49, unexpectedOutcomes: 10 }), null);
  assert.equal(monRate.evaluate({ totalOutcomes: 50, unexpectedOutcomes: 1 }), null); // exact 2.00% ok
  assert.equal(monRate.evaluate({ totalOutcomes: 50, unexpectedOutcomes: 2 }), 'STAGE6_ABORT_UNEXPECTED_ERROR_RATE');

  // CPU, event loop delay, RSS bounds, invariant, and elapsed ceiling.
  assert.equal(new Stage6AbortMonitor().evaluate({ cpuPercent: 85.1 }), 'STAGE6_ABORT_CPU_LIMIT');
  assert.equal(new Stage6AbortMonitor().evaluate({ loopP95Ms: 100.1 }), 'STAGE6_ABORT_EVENT_LOOP_DELAY');
  assert.equal(new Stage6AbortMonitor().evaluate({ rssBytes: 512 * 1024 * 1024 + 1 }), 'STAGE6_ABORT_RSS_ABSOLUTE');
  assert.equal(
    new Stage6AbortMonitor().evaluate({ baselineRssBytes: 100 * 1024 * 1024, rssBytes: 229 * 1024 * 1024 }),
    'STAGE6_ABORT_RSS_GROWTH'
  );
  assert.equal(new Stage6AbortMonitor().evaluate({ invariant: false }), 'STAGE6_ABORT_SAFETY_INVARIANT');
  assert.equal(new Stage6AbortMonitor().evaluate({ elapsedMs: 600_000 }), 'STAGE6_ABORT_ELAPSED_DEADLINE');
});

test('Stage 6 mid-run abort triggers exact automatic cleanup and structured failure receipt', { concurrency: true }, async t => {
  const dir = makeTempDir('chatzy-stage6-abort-');
  const backendDir = makeTempDir('chatzy-stage6-abort-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // 1) Injected slow-SQL window abort during active steady-state cleans all seeded users/sessions/blocks.
  const dirSlow = path.join(dir, 'slow');
  fs.mkdirSync(dirSlow);
  const mockSlow = createStage6MockDb();
  const hSlow = await makeHandle(mockSlow, dirSlow, backendDir, { userCount: 8 });
  await assert.rejects(
    () => runStage6Validation(hSlow, {
      clock: createVirtualClock(),
      rampIntervalMs: 110,
      sampleOverrides: ({ phase }) => (phase === 'steady' ? { sqlWindowDurationsMs: [1250] } : null)
    }),
    { code: 'STAGE6_ABORT_SLOW_SQL_WINDOWS' }
  );
  assert.equal(fs.existsSync(hSlow.manifestPath), false);
  assert.equal(mockSlow.integrated.data.users.size, 0);
  assert.equal(mockSlow.integrated.data.sessions.size, 0);
  assert.equal(mockSlow.integrated.data.blocks.size, 0);
  assert.equal(mockSlow.integrated.data.matches.size, 0);

  // 2) executeLiveStage('stage6') emits redacted PASS-cleanup report when DB-timeout abort triggers.
  const dirLog = path.join(dir, 'logabort');
  fs.mkdirSync(dirLog);
  const mockTimeout = createStage6MockDb();
  const logs = [];
  await assert.rejects(
    () => executeLiveStage(
      'stage6',
      h => runStage6Validation(h, {
        clock: createVirtualClock(),
        rampIntervalMs: 110,
        injectFault: ({ checkAbortWindow }) => {
          const now = Date.now();
          for (let i = 0; i < 5; i++) h.recordTimeoutEvent?.(now - i * 100);
          if (typeof checkAbortWindow === 'function') checkAbortWindow('injected-fault');
        },
        sampleOverrides: ({ phase, elapsedMs }) => (
          phase === 'steady' && elapsedMs >= 45_000
            ? { nowMs: 2_000_000_000, timeoutTimestamps: [1_999_990_000, 1_999_991_000, 1_999_992_000, 1_999_993_000, 1_999_994_000] }
            : null
        )
      }),
      {
        log: msg => logs.push(msg),
        options: {
          env: liveEnv(),
          backendDirectory: backendDir,
          manifestDirectory: dirLog,
          protectedFiles: protectedFixture,
          mysql: mockTimeout.mysqlLib,
          rawPool: mockTimeout.rawPool,
          createRuntime: createMatchmakingRuntime,
          signToken: mockTimeout.signToken,
          jwtSecret: config.jwtSecret,
          otpHmacKey: config.otpHmacKey,
          verifiedConnection: async (db, { targetProof }) => {
            const conn = await mockTimeout.mysqlLib.createConnection();
            assertApprovedDisposableTargetProof(targetProof, db);
            return { connection: conn, identity: { engine_version: '8.0.11-TiDB' }, tlsProtocol: 'TLSv1.3' };
          }
        }
      }
    ),
    { code: 'STAGE6_ABORT_DB_TIMEOUTS' }
  );
  assert.equal(logs.length, 1);
  const report = JSON.parse(logs[0]);
  assert.equal(report.stage, 'stage6');
  assert.equal(report.status, 'FAIL');
  assert.equal(report.errorCode, 'STAGE6_ABORT_DB_TIMEOUTS');
  assert.equal(report.cleanup.status, 'PASS');
  assert.equal(report.cleanup.remainingFixtures, 0);
  assert.equal(report.recoveryManifest.removed, true);
  assert.equal(logs[0].includes('stage6-isolated-password'), false);
});

test('Stage 6 runs full 10-student bounded validation with virtual clock within 800 SQL, 2 writers, and 8 pool connections', async t => {
  const dir = makeTempDir('chatzy-stage6-full-');
  const backendDir = makeTempDir('chatzy-stage6-full-env-');
  const mock = createStage6MockDb();
  let h;
  t.after(async () => {
    await h?.cleanup?.().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // Live mode rejects virtual clock or sampleOverrides.
  const prevLive = process.env.CHATZY_MATCHMAKING_LIVE;
  const prevS6 = process.env.CHATZY_MATCHMAKING_STAGE6_LIVE;
  h = await makeHandle(mock, dir, backendDir, { userCount: 10 });
  process.env.CHATZY_MATCHMAKING_LIVE = '1';
  process.env.CHATZY_MATCHMAKING_STAGE6_LIVE = '1';
  try {
    await assert.rejects(() => runStage6Validation(h, { clock: createVirtualClock() }), { code: 'STAGE6_CONFIGURATION_INVALID' });
  } finally {
    if (prevLive === undefined) delete process.env.CHATZY_MATCHMAKING_LIVE;
    else process.env.CHATZY_MATCHMAKING_LIVE = prevLive;
    if (prevS6 === undefined) delete process.env.CHATZY_MATCHMAKING_STAGE6_LIVE;
    else process.env.CHATZY_MATCHMAKING_STAGE6_LIVE = prevS6;
  }

  const receipt = await runStage6Validation(h, {
    clock: createVirtualClock(),
    rampIntervalMs: 110
  });

  assert.equal(receipt.stage, 'stage6');
  assert.equal(receipt.stage6Cleanup, 'PASS');
  assert.equal(receipt.remainingFixtures, 0);
  assert.equal(receipt.fingerprintsVerified, true);
  assert.equal(fs.existsSync(h.manifestPath), false);

  assert.equal(receipt.stage6Summary.users, 10);
  assert.ok(receipt.stage6Summary.rampIntervalMs >= 100);
  assert.ok(receipt.stage6Summary.phaseDurationsMs.warmup >= 30_000);
  assert.ok(receipt.stage6Summary.phaseDurationsMs.steady >= 60_000);
  assert.ok(receipt.stage6Summary.phaseDurationsMs.churn >= 30_000);
  assert.equal(receipt.stage6Summary.abortMonitor.lastAbortReason, null);
  assert.equal(receipt.stage6Summary.outcomes.unexpected, 0);

  assert.ok(receipt.precheckQueries <= STAGE6_LIMITS.precheckQueries);
  assert.ok(receipt.workloadQueries <= STAGE6_LIMITS.workloadQueries);
  assert.ok(receipt.cleanupQueries <= STAGE6_LIMITS.cleanupQueries);
  assert.ok(receipt.totalQueries <= STAGE6_LIMITS.totalQueries);
  assert.equal(
    receipt.precheckQueries + (receipt.warmupQueries || 0) + receipt.workloadQueries + receipt.cleanupQueries,
    receipt.totalQueries
  );

  assert.ok(receipt.writerStats.peakConcurrentWriters <= STAGE6_LIMITS.maxConcurrentWriters);
  assert.ok(mock.connectionStats().peakConnections <= STAGE6_LIMITS.poolConnectionLimit);
  assert.equal(mock.integrated.data.users.size, 0);
  assert.equal(mock.integrated.data.sessions.size, 0);
  assert.equal(mock.integrated.data.matches.size, 0);
  assert.equal(mock.integrated.data.blocks.size, 0);
  assert.equal(mock.integrated.data.reports.size, 0);
  assert.equal(mock.integrated.data.otps.size, 0);

  t.diagnostic(`STAGE6_OFFLINE_RECEIPT=${JSON.stringify({
    users: receipt.stage6Summary.users,
    phaseDurationsMs: receipt.stage6Summary.phaseDurationsMs,
    outcomes: receipt.stage6Summary.outcomes,
    sqlCounts: {
      precheckQueries: receipt.precheckQueries,
      warmupQueries: receipt.warmupQueries,
      workloadQueries: receipt.workloadQueries,
      cleanupQueries: receipt.cleanupQueries,
      totalQueries: receipt.totalQueries
    },
    limits: STAGE6_LIMITS,
    peakConcurrentWriters: receipt.writerStats.peakConcurrentWriters,
    peakPoolConnections: mock.connectionStats().peakConnections
  })}`);
});

test('Stage 6 enforces true 10s slow-SQL windows across ramp, ramp-to-warmup transition, partial slices, and healthy reset', { concurrency: true }, async t => {
  const dir = makeTempDir('chatzy-stage6-win-');
  const backendDir = makeTempDir('chatzy-stage6-win-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // 1) Individual connection timing in live-cadence 1.5s ramp NEVER triggers false slow-SQL abort;
  //    ramp tail carries across ramp-to-warmup boundary into genuine 10s windows and healthy reset prevents abort.
  const dirNoFalse = path.join(dir, 'nofalse');
  fs.mkdirSync(dirNoFalse);
  const mockNoFalse = createStage6MockDb();
  const hRaw = await makeHandle(mockNoFalse, dirNoFalse, backendDir, { userCount: 10 });
  const clock1 = createVirtualClock(1_700_000_000_000);
  let consumedReal = 0;
  const combinedSamples = [];
  const syncSamples = () => {
    const real = hRaw.sqlTimingSamples();
    while (consumedReal < real.length) combinedSamples.push(real[consumedReal++]);
    return combinedSamples;
  };
  let injectSlowConnects = true;
  const origConnect = hRaw.connect.bind(hRaw);
  const hWrap1 = {
    ...hRaw,
    connect: async opts => {
      syncSamples();
      if (injectSlowConnects) {
        combinedSamples.push({ at: clock1.now(), durationMs: 1500 });
      }
      const res = await origConnect(opts);
      syncSamples();
      return res;
    },
    sqlTimingSamples: syncSamples
  };
  const seenWindows = [];
  const res1 = await runStage6Validation(hWrap1, {
    clock: clock1,
    rampIntervalMs: 1500, // 9 * 1500 = 13,500ms ramp (straddles 10s window #1 at 10.5s and carries 3s tail into warmup)
    sampleOverrides: ({ phase, windowCompleted, windowDurationMs }) => {
      if (phase === 'warmup') injectSlowConnects = false;
      seenWindows.push({ phase, windowCompleted, windowDurationMs });
      return null;
    }
  });
  assert.equal(res1.stage6Cleanup, 'PASS');
  assert.equal(res1.stage6Summary.abortMonitor.lastAbortReason, null);
  // Ramp ran 10 checks (`1.5s` cadence), yet ONLY 1 completed >=10s window occurred inside ramp (9 partial slices ignored for slowSqlWindows).
  const rampWindows = seenWindows.filter(w => w.phase === 'ramp');
  assert.equal(rampWindows.length, 10);
  assert.equal(rampWindows.filter(w => w.windowCompleted).length, 1);
  // Ramp tail (3,000ms) + first 7,000ms of warmup formed the next 10s window (`>= 10_000ms`), and subsequent healthy windows reset slowSqlWindows=0.
  assert.equal(res1.stage6Summary.abortMonitor.slowSqlWindows, 0);
  assert.equal(res1.stage6Summary.abortMonitor.completedWindows, 13);

  // 2) Two slow completed 10s windows followed by 1 healthy completed 10s window resets slowSqlWindows and completes PASS
  //    even if a later window is slow and partial checks (<10s) inject slow durations.
  const dirReset = path.join(dir, 'reset');
  fs.mkdirSync(dirReset);
  const mockReset = createStage6MockDb();
  const hReset = await makeHandle(mockReset, dirReset, backendDir, { userCount: 10 });
  const slowCountsAfterCompleted = [];
  const resReset = await runStage6Validation(hReset, {
    clock: createVirtualClock(1_700_000_000_000),
    rampIntervalMs: 110,
    sampleOverrides: ({ windowCompleted, completedWindows }) => {
      if (!windowCompleted) {
        return { sqlWindowDurationsMs: [2500] }; // Partial slice must NEVER count toward 3 slow windows.
      }
      if (completedWindows === 1 || completedWindows === 2 || completedWindows === 4) {
        return { sqlWindowDurationsMs: [1200] };
      }
      return { sqlWindowDurationsMs: [80] };
    },
    injectFault: ({ h }) => {
      void h;
    },
    monitor: new Stage6AbortMonitor()
  });
  void slowCountsAfterCompleted;
  assert.equal(resReset.stage6Cleanup, 'PASS');
  assert.equal(resReset.stage6Summary.abortMonitor.lastAbortReason, null);
  assert.equal(resReset.stage6Summary.abortMonitor.completedWindows, 12);
  assert.equal(resReset.stage6Summary.abortMonitor.slowSqlWindows, 0);
  assert.equal(mockReset.integrated.data.users.size, 0);

  // 3) Three consecutive completed slow 10s windows (e.g. steady windows) trigger STAGE6_ABORT_SLOW_SQL_WINDOWS + cleanup.
  const dirThree = path.join(dir, 'three');
  fs.mkdirSync(dirThree);
  const mockThree = createStage6MockDb();
  const hThree = await makeHandle(mockThree, dirThree, backendDir, { userCount: 10 });
  const completedAtAbort = [];
  await assert.rejects(
    () => runStage6Validation(hThree, {
      clock: createVirtualClock(1_700_000_000_000),
      rampIntervalMs: 110,
      sampleOverrides: ({ windowCompleted, completedWindows, windowDurationMs }) => {
        if (!windowCompleted) return null;
        completedAtAbort.push({ completedWindows, windowDurationMs });
        if (completedWindows >= 4 && completedWindows <= 6) {
          return { sqlWindowDurationsMs: [1450] };
        }
        return { sqlWindowDurationsMs: [90] };
      }
    }),
    { code: 'STAGE6_ABORT_SLOW_SQL_WINDOWS' }
  );
  assert.deepEqual(completedAtAbort.map(w => w.completedWindows), [1, 2, 3, 4, 5, 6]);
  assert.equal(completedAtAbort.every(w => w.windowDurationMs >= 10_000), true);
  assert.equal(fs.existsSync(hThree.manifestPath), false);
  assert.equal(mockThree.integrated.data.users.size, 0);
});

test('Stage 6 classifies expected policy rejections vs unexpected ack failures and aborts >2% at >=50 outcomes', { concurrency: true }, async t => {
  // 1) Unit classification of EXPECTED_ACK_CODES vs unexpected failures.
  assert.equal(EXPECTED_ACK_CODES.has('SERVICE_UNAVAILABLE'), false);
  for (const code of ['SKIP_COOLDOWN', 'OWNERSHIP_CONFLICT', 'ALREADY_MATCHED', 'QUEUE_FULL', 'RATE_LIMIT_EXCEEDED', 'BUSY', 'BLOCK_NOT_PERMITTED', 'BLOCK_LIMIT_REACHED', 'REPORT_NOT_PERMITTED']) {
    const cls = classifyAckOutcome({ ok: false, code });
    assert.equal(cls.unexpected, false, `Expected ${code} not to be unexpected`);
    assert.equal(cls.kind, 'expected_rejection');
  }
  for (const badAck of [
    { ok: false, code: 'SERVICE_UNAVAILABLE' },
    { ok: false, code: 'INTERNAL_ERROR' },
    { ok: false, code: 'INVALID_PAYLOAD' },
    { ok: false, error: 'ACK_TIMEOUT' },
    null
  ]) {
    const cls = classifyAckOutcome(badAck);
    assert.equal(cls.unexpected, true);
    assert.equal(cls.kind, 'unexpected_failure');
  }
  assert.equal(classifyAckOutcome({ ok: true, code: 'JOINED' }).kind, 'success');

  const dir = makeTempDir('chatzy-stage6-ack-');
  const backendDir = makeTempDir('chatzy-stage6-ack-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // 2) Legitimate policy rejections (10/65 = 15% of outcomes) are classified expected and do NOT trigger abort.
  const dirPolicy = path.join(dir, 'policy');
  fs.mkdirSync(dirPolicy);
  const mockPolicy = createStage6MockDb();
  const hPolicy = await makeHandle(mockPolicy, dirPolicy, backendDir, { userCount: 10 });
  const baseEmitPolicy = hPolicy.emitAck.bind(hPolicy);
  let policyProbeMode = false;
  let policyIndex = 0;
  const policyCodes = ['SKIP_COOLDOWN', 'BUSY', 'RATE_LIMIT_EXCEEDED', 'QUEUE_FULL', 'OWNERSHIP_CONFLICT', 'SKIP_COOLDOWN', 'BUSY', 'RATE_LIMIT_EXCEEDED', 'ALREADY_MATCHED', 'BLOCK_LIMIT_REACHED'];
  const hPolicyWrapped = {
    ...hPolicy,
    emitAck: async (...args) => {
      if (policyProbeMode) {
        return { ok: false, code: policyCodes[policyIndex++] };
      }
      return baseEmitPolicy(...args);
    }
  };
  const policyReceipt = await runStage6Validation(hPolicyWrapped, {
    clock: createVirtualClock(),
    rampIntervalMs: 110,
    afterChurn: async ({ emitChecked }) => {
      policyProbeMode = true;
      for (let i = 0; i < policyCodes.length; i++) {
        const ack = await emitChecked(0, 'match:join');
        assert.equal(ack.ok, false);
        assert.equal(ack.outcomeKind, 'expected_rejection');
      }
      policyProbeMode = false;
    }
  });
  assert.equal(policyReceipt.stage6Cleanup, 'PASS');
  assert.equal(policyReceipt.stage6Summary.outcomes.expectedRejections, 10);
  assert.equal(policyReceipt.stage6Summary.outcomes.unexpected, 0);
  assert.equal(policyReceipt.stage6Summary.abortMonitor.lastAbortReason, null);
  assert.equal(mockPolicy.integrated.data.users.size, 0);

  // 3) Unexpected failure within tolerance (1 out of 56 = 1.79% <= 2%) is counted accurately without aborting.
  const dirOneFail = path.join(dir, 'onefail');
  fs.mkdirSync(dirOneFail);
  const mockOneFail = createStage6MockDb();
  const hOneFail = await makeHandle(mockOneFail, dirOneFail, backendDir, { userCount: 10 });
  const baseEmitOne = hOneFail.emitAck.bind(hOneFail);
  let injectOneServiceUnavail = false;
  const hOneWrapped = {
    ...hOneFail,
    emitAck: async (...args) => {
      if (injectOneServiceUnavail) {
        injectOneServiceUnavail = false;
        return { ok: false, code: 'SERVICE_UNAVAILABLE' };
      }
      return baseEmitOne(...args);
    }
  };
  const oneFailReceipt = await runStage6Validation(hOneWrapped, {
    clock: createVirtualClock(),
    rampIntervalMs: 110,
    afterChurn: async ({ emitChecked }) => {
      injectOneServiceUnavail = true;
      const badAck = await emitChecked(0, 'match:join');
      assert.equal(badAck.ok, false);
      assert.equal(badAck.outcomeKind, 'unexpected_failure');
    }
  });
  assert.equal(oneFailReceipt.stage6Cleanup, 'PASS');
  assert.equal(oneFailReceipt.stage6Summary.outcomes.unexpected, 1);
  assert.equal(oneFailReceipt.stage6Summary.outcomes.unexpectedCodes.SERVICE_UNAVAILABLE, 1);
  assert.equal(oneFailReceipt.stage6Summary.abortMonitor.lastAbortReason, null);

  // 4) Crossing >2% unexpected failures after >=50 outcomes triggers STAGE6_ABORT_UNEXPECTED_ERROR_RATE + exact cleanup.
  const dirCross = path.join(dir, 'cross');
  fs.mkdirSync(dirCross);
  const mockCross = createStage6MockDb();
  const hCross = await makeHandle(mockCross, dirCross, backendDir, { userCount: 10 });
  const baseEmitCross = hCross.emitAck.bind(hCross);
  let failBatchRemaining = 0;
  const hCrossWrapped = {
    ...hCross,
    emitAck: async (...args) => {
      if (failBatchRemaining > 0) {
        const code = failBatchRemaining === 2 ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR';
        failBatchRemaining--;
        return { ok: false, code };
      }
      return baseEmitCross(...args);
    }
  };
  await assert.rejects(
    () => runStage6Validation(hCrossWrapped, {
      clock: createVirtualClock(),
      rampIntervalMs: 110,
      afterChurn: async ({ emitChecked }) => {
        failBatchRemaining = 2; // 2 unexpected out of 57 outcomes = 3.51% > 2% -> immediate abort.
        await emitChecked(0, 'match:join');
        await emitChecked(0, 'match:join');
      }
    }),
    { code: 'STAGE6_ABORT_UNEXPECTED_ERROR_RATE' }
  );
  assert.equal(fs.existsSync(hCross.manifestPath), false);
  assert.equal(mockCross.integrated.data.users.size, 0);
  assert.equal(mockCross.integrated.data.sessions.size, 0);
  assert.equal(mockCross.integrated.data.matches.size, 0);
  assert.equal(mockCross.integrated.data.blocks.size, 0);
});
