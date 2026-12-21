import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { config } from '../src/config.js';
import { pool as unusedPool } from '../src/db.js';
import { TABLES } from '../src/matchmaking/schema.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import { LEGACY_SCHEMA, createIntegratedPool } from './helpers/integrated-runtime.js';
import { tokenFor } from './helpers/session-fixture.js';
import { PRECHECK_SQL, TABLE_NAMES } from './helpers/latency-diagnostic.js';
import {
  STAGE2_LIMITS,
  STAGE3_LIMITS,
  executeLiveStage,
  isAllowedStage2WorkloadSql,
  isAllowedStage3WorkloadSql,
  matchmakingLive,
  runConcurrentConnectStressProbe,
  runStage2Validation,
  runStage3Validation
} from './helpers/matchmaking-live.js';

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
    CHATZY_DISPOSABLE_TEST_DB: '1',
    CHATZY_TEST_DB_TARGET: 'disposable-starter-stage2.tidb.test',
    CHATZY_TEST_DB_HOST: 'disposable-starter-stage2.tidb.test',
    CHATZY_TEST_DB_PORT: '4000',
    CHATZY_TEST_DB_USER: 'stage2_dml_user',
    CHATZY_TEST_DB_PASSWORD: 'stage2-isolated-password',
    CHATZY_TEST_DB_NAME: 'chatzy',
    CHATZY_TEST_DB_SSL: 'true',
    ...overrides
  };
}

/**
 * Builds a mocked mysql2 connection/pool layer over `createIntegratedPool({ users: [] })`
 * with TLS metadata, TiDB engine identity, PRECHECK_SQL, digest fingerprinting,
 * exact-ID cleanup SQL, and hookable query/commit faults.
 */
function createStage2MockDb({ tlsEncrypted = true, tlsAuthorized = true, preseededRow = false } = {}) {
  const integrated = createIntegratedPool({ users: [] });
  integrated.data.users.clear();
  integrated.data.sessions.clear();
  integrated.data.otps.clear();
  const normalizedPrecheck = PRECHECK_SQL.replace(/\s+/g, ' ').trim();
  const extraHooks = { onQuery: null };

  if (preseededRow) {
    integrated.data.users.set(randomUUID(), {
      id: randomUUID(),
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

  function wrapConn(raw) {
    raw.connection = {
      stream: {
        encrypted: tlsEncrypted,
        authorized: tlsAuthorized,
        getProtocol: () => (tlsEncrypted && tlsAuthorized ? 'TLSv1.3' : null)
      }
    };
    const origExec = raw.execute.bind(raw);
    const origQuery = raw.query.bind(raw);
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
    return raw;
  }

  const rawPool = {
    async getConnection() {
      const conn = await integrated.pool.getConnection();
      return wrapConn(conn);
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
      const c = await rawPool.getConnection();
      c.release = () => {};
      c.destroy = () => {};
      return c;
    }
  };

  const signToken = (userId, sessionId, opts = {}) => tokenFor(userId, { jwtid: sessionId, expiresIn: '2h', ...opts });

  return { integrated, rawPool, mysqlLib, signToken, extraHooks };
}

test('Stage 2 harness executes full 1-user/2-tab lifecycle over mocked TiDB pool with exact cleanup and budgeted SQL', async t => {
  const dir = makeTempDir('chatzy-stage2-ok-');
  const backendDir = makeTempDir('chatzy-stage2-env-');
  const mock = createStage2MockDb();
  let h;
  t.after(async () => {
    await h?.cleanup?.().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });
  h = await matchmakingLive({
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
      assert.ok(targetProof.approved);
      return { connection: conn, identity: { engine_version: '8.0.11-TiDB' }, tlsProtocol: 'TLSv1.3' };
    }
  });

  assert.equal(fs.existsSync(h.manifestPath), true);
  const receipt = await runStage2Validation(h);
  assert.equal(receipt.stage2Cleanup, 'PASS');
  assert.equal(receipt.remainingFixtures, 0);
  assert.equal(receipt.fingerprintsVerified, true);
  assert.equal(receipt.manifestRemoved, true);
  assert.equal(receipt.tlsProtocol, 'TLSv1.3');
  assert.ok(receipt.precheckQueries <= STAGE2_LIMITS.precheckQueries && receipt.precheckQueries > 0);
  assert.ok(receipt.workloadQueries <= STAGE2_LIMITS.workloadQueries && receipt.workloadQueries > 0);
  assert.ok(receipt.cleanupQueries <= STAGE2_LIMITS.cleanupQueries && receipt.cleanupQueries > 0);
  assert.equal(receipt.totalQueries, receipt.precheckQueries + receipt.workloadQueries + receipt.cleanupQueries);
  assert.ok(receipt.totalQueries <= STAGE2_LIMITS.totalQueries);
  assert.equal(fs.existsSync(h.manifestPath), false);
  assert.equal(mock.integrated.data.users.size, 0);
  assert.equal(mock.integrated.data.sessions.size, 0);
  assert.equal(mock.integrated.stats.ended, true);
});

test('Stage 2 harness handles deterministic concurrent join contention across two tabs cleanly', async () => {
  const dir = makeTempDir('chatzy-stage2-conc-');
  const backendDir = makeTempDir('chatzy-stage2-conc-env-');
  const mock = createStage2MockDb();
  try {
    const h = await matchmakingLive({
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
      verifiedConnection: async () => ({
        connection: await mock.mysqlLib.createConnection(),
        identity: { engine_version: '8.0.11-TiDB' },
        tlsProtocol: 'TLSv1.3'
      })
    });

    await h.seed();
    await h.runtime.start();
    const tab1 = await h.connect({ tok: h.token(0, 0) });
    const tab2 = await h.connect({ tok: h.token(0, 1) });
    assert.equal(tab1.ok && tab2.ok, true);

    const [r1, r2] = await Promise.all([
      h.emitAck(tab1, 'match:join'),
      h.emitAck(tab2, 'match:join')
    ]);
    const codes = [r1.code, r2.code].sort();
    assert.deepEqual(codes, ['JOINED', 'OWNERSHIP_CONFLICT']);

    const winner = r1.code === 'JOINED' ? tab1 : tab2;
    const loser = r1.code === 'JOINED' ? tab2 : tab1;
    const searchId = (r1.code === 'JOINED' ? r1 : r2).snapshot.search.searchId;
    assert.equal((await h.emitAck(loser, 'match:cancel', { searchId })).code, 'OWNERSHIP_CONFLICT');
    assert.equal((await h.emitAck(winner, 'match:cancel', { searchId })).code, 'CANCELLED');
    assert.equal((await h.emitAck(winner, 'match:leave', { searchId: null, matchId: null })).code, 'LEFT');

    const receipt = await h.cleanup();
    assert.equal(receipt.stage2Cleanup, 'PASS');
    assert.equal(fs.existsSync(h.manifestPath), false);
  } finally {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  }
});

test('Stage 2 harness fails closed on missing opt-in, protected target, unresolved manifest, populated DB, and unverified TLS', async () => {
  const dir = makeTempDir('chatzy-stage2-failclosed-');
  const backendDir = makeTempDir('chatzy-stage2-fc-env-');
  try {
    await assert.rejects(() => matchmakingLive({ env: liveEnv({ CHATZY_MATCHMAKING_LIVE: undefined }) }), { code: 'MATCHMAKING_LIVE_OPT_IN_REQUIRED' });
    await assert.rejects(() => matchmakingLive({
      env: liveEnv({ CHATZY_TEST_DB_TARGET: 'protected-dev.tidb.example', CHATZY_TEST_DB_HOST: 'protected-dev.tidb.example' }),
      backendDirectory: backendDir,
      protectedFiles: protectedFixture,
      manifestDirectory: dir
    }), { code: 'TEST_DB_PROTECTED_TARGET' });

    const strayManifest = path.join(dir, 'chatzy-matchmaking-fixtures-stray.json');
    fs.writeFileSync(strayManifest, '{"database":"chatzy"}', { mode: 0o600 });
    await assert.rejects(() => matchmakingLive({
      env: liveEnv(),
      backendDirectory: backendDir,
      protectedFiles: protectedFixture,
      manifestDirectory: dir
    }), { code: 'FIXTURE_RECOVERY_REQUIRED' });
    fs.unlinkSync(strayManifest);

    // Populated database aborts at bounded PRECHECK_SQL before any LIMIT 10001 digest scan runs.
    const populatedMock = createStage2MockDb({ preseededRow: true });
    let digestAttempted = false;
    populatedMock.extraHooks.onQuery = sql => {
      if (/LIMIT 10001/i.test(sql)) digestAttempted = true;
    };
    await assert.rejects(() => matchmakingLive({
      env: liveEnv(),
      backendDirectory: backendDir,
      protectedFiles: protectedFixture,
      manifestDirectory: dir,
      mysql: populatedMock.mysqlLib,
      rawPool: populatedMock.rawPool,
      verifiedConnection: async () => ({
        connection: await populatedMock.mysqlLib.createConnection(),
        identity: { engine_version: '8.0.11-TiDB' },
        tlsProtocol: 'TLSv1.3'
      })
    }), { code: 'FIXTURE_TARGET_NOT_EMPTY' });
    assert.equal(digestAttempted, false);

    // Unverified TLS on pooled connection fails before executing fixture SQL.
    const badTlsMock = createStage2MockDb({ tlsAuthorized: false });
    const hBadTls = await matchmakingLive({
      env: liveEnv(),
      backendDirectory: backendDir,
      protectedFiles: protectedFixture,
      manifestDirectory: dir,
      mysql: badTlsMock.mysqlLib,
      rawPool: badTlsMock.rawPool,
      createRuntime: createMatchmakingRuntime,
      signToken: badTlsMock.signToken,
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      verifiedConnection: async () => ({
        connection: await createStage2MockDb().mysqlLib.createConnection(),
        identity: { engine_version: '8.0.11-TiDB' },
        tlsProtocol: 'TLSv1.3'
      })
    });
    await assert.rejects(() => hBadTls.seed(), { code: 'TLS_NOT_VERIFIED' });
    // Manifest must be retained if cleanup pool also fails TLS verification.
    await assert.rejects(() => hBadTls.cleanup(), { code: 'TLS_NOT_VERIFIED' });
    assert.equal(fs.existsSync(hBadTls.manifestPath), true);
  } finally {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  }
});

test('Stage 2 SQL allowlist blocks unapproved queries, DDL, wildcards, and unowned fixture deletions', async () => {
  const dir = makeTempDir('chatzy-stage2-sql-');
  const backendDir = makeTempDir('chatzy-stage2-sql-env-');
  const mock = createStage2MockDb();
  try {
    const h = await matchmakingLive({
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
      verifiedConnection: async () => ({
        connection: await mock.mysqlLib.createConnection(),
        identity: { engine_version: '8.0.11-TiDB' },
        tlsProtocol: 'TLSv1.3'
      })
    });

    const foreignId = randomUUID();
    const validCtx = { users: h.users, sessions: h.sessions, probeIds: h.probeIds, domain: h.domain, deploymentId: h.scope };
    assert.equal(isAllowedStage2WorkloadSql('DROP TABLE users', [], validCtx), false);
    assert.equal(isAllowedStage2WorkloadSql('DELETE FROM users WHERE 1=1', [], validCtx), false);
    assert.equal(isAllowedStage2WorkloadSql('SELECT 1 AS ok; DELETE FROM users', [], validCtx), false);
    assert.equal(isAllowedStage2WorkloadSql('SELECT 1 AS ok -- comment', [], validCtx), false);
    assert.equal(isAllowedStage2WorkloadSql('SELECT id,user_id,expires_at,revoked_at FROM auth_sessions WHERE id=? FOR UPDATE', [foreignId], validCtx), false);
    assert.equal(isAllowedStage2WorkloadSql('SELECT id,user_id,expires_at,revoked_at FROM auth_sessions WHERE id=? FOR UPDATE', [h.sessions[0].id], validCtx), true);

    await assert.rejects(() => h.helperSql('DELETE FROM users WHERE id=?', [h.users[0].id]), { code: 'STAGE2_SQL_NOT_APPROVED' });
    await assert.rejects(() => h.helperSql('SELECT id,user_id,expires_at,revoked_at FROM auth_sessions WHERE id=? FOR UPDATE', [foreignId]), { code: 'STAGE2_SQL_NOT_APPROVED' });

    // Cleanup stage also rejects unowned deletes even under cleanup=true.
    h.state.cleanup = true;
    h.state.cleanupStage = 'delete';
    await assert.rejects(
      () => h.helperSql('DELETE FROM users WHERE id=? AND email=? AND college_domain=?', [foreignId, 'other@college.test', h.domain]),
      { code: 'STAGE2_CLEANUP_SQL_REJECTED' }
    );
    h.state.cleanup = false;
    h.state.cleanupStage = null;

    await h.cleanup();
    assert.equal(fs.existsSync(h.manifestPath), false);
  } finally {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  }
});

test('Stage 2 preserves cleanup reserve on workload budget exhaustion and retains manifest on cleanup budget exhaustion or uncertain rollback', async t => {
  const dir = makeTempDir('chatzy-stage2-budget-');
  const backendDir = makeTempDir('chatzy-stage2-budget-env-');
  const handles = [];
  t.after(async () => {
    for (const handle of handles) await handle.cleanup().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });
  // 1) Workload exhaustion still allows cleanup reserve to delete exact-ID rows and clear manifest.
  const m1 = createStage2MockDb();
  const h1 = await matchmakingLive({
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture,
    workloadLimit: 4,
    cleanupLimit: 40,
    mysql: m1.mysqlLib,
    rawPool: m1.rawPool,
    createRuntime: createMatchmakingRuntime,
    signToken: m1.signToken,
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifiedConnection: async () => ({
      connection: await m1.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });
  handles.push(h1);
  await h1.seed();
  await assert.rejects(() => h1.runtime.start(), err => h1.state.workloadBudgetStop === true && err.code === 'STAGE2_WORKLOAD_BUDGET_EXCEEDED');
  const rec1 = await h1.cleanup();
  assert.equal(rec1.stage2Cleanup, 'PASS');
  assert.equal(fs.existsSync(h1.manifestPath), false);

  // 2) Cleanup budget exhaustion must retain recovery manifest on disk.
  const m2 = createStage2MockDb();
  const h2 = await matchmakingLive({
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture,
    cleanupLimit: 3,
    mysql: m2.mysqlLib,
    rawPool: m2.rawPool,
    createRuntime: createMatchmakingRuntime,
    signToken: m2.signToken,
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifiedConnection: async () => ({
      connection: await m2.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });
  handles.push(h2);
  await h2.seed();
  await assert.rejects(() => h2.cleanup(), { code: 'STAGE2_CLEANUP_BUDGET_EXCEEDED' });
  assert.equal(fs.existsSync(h2.manifestPath), true);
  fs.unlinkSync(h2.manifestPath);

  // 3a) Uncertain logout outcome reconciles cleanly when reconciliation DB read succeeds.
  const m3 = createStage2MockDb();
  const h3 = await matchmakingLive({
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture,
    mysql: m3.mysqlLib,
    rawPool: m3.rawPool,
    createRuntime: createMatchmakingRuntime,
    signToken: m3.signToken,
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifiedConnection: async () => ({
      connection: await m3.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });
  handles.push(h3);
  await h3.seed();
  await h3.runtime.start();
  const tok3 = h3.token(0, 0);
  const s3 = await h3.connect({ tok: tok3 });
  assert.equal(s3.ok, true);
  m3.integrated.hooks.set('session:write', () => { m3.integrated.state.fault = 'commit-after'; });
  const logoutErr = await h3.request('/api/auth/logout', { method: 'POST', tok: tok3 });
  m3.integrated.hooks.delete('session:write');
  assert.equal(logoutErr.status, 500);
  assert.equal(logoutErr.cookie, null);
  assert.equal(h3.runtime.fences.gauges().unknown, 1);
  const rec3 = await h3.cleanup();
  assert.equal(rec3.stage2Cleanup, 'PASS');
  assert.equal(fs.existsSync(h3.manifestPath), false);

  // 3b) Persistent uncertain logout outcome (reconcile fails) MUST retain recovery manifest.
  const m4 = createStage2MockDb();
  const h4 = await matchmakingLive({
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture,
    mysql: m4.mysqlLib,
    rawPool: m4.rawPool,
    createRuntime: createMatchmakingRuntime,
    signToken: m4.signToken,
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifiedConnection: async () => ({
      connection: await m4.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });
  handles.push(h4);
  await h4.seed();
  await h4.runtime.start();
  const tok4 = h4.token(0, 0);
  const s4 = await h4.connect({ tok: tok4 });
  assert.equal(s4.ok, true);
  m4.integrated.hooks.set('session:write', () => { m4.integrated.state.fault = 'commit-after'; });
  const logoutFail = await h4.request('/api/auth/logout', { method: 'POST', tok: tok4 });
  m4.integrated.hooks.delete('session:write');
  assert.equal(logoutFail.status, 500);
  m4.integrated.state.hook = sql => {
    if (sql.includes('SELECT id,user_id,expires_at,revoked_at FROM auth_sessions')) {
      throw new Error('persistent reconcile DB outage');
    }
  };
  await assert.rejects(() => h4.cleanup(), { code: 'STAGE2_UNCERTAIN_STATE_RETAINED' });
  assert.equal(fs.existsSync(h4.manifestPath), true);
  // Subsequent run refuses to start while recovery manifest remains on disk.
  await assert.rejects(() => matchmakingLive({
    env: liveEnv(),
    backendDirectory: backendDir,
    protectedFiles: protectedFixture,
    manifestDirectory: dir
  }), { code: 'FIXTURE_RECOVERY_REQUIRED' });

  // 4) Workload deadline expiry stops workload while keeping reserved cleanup usable.
  const dirDeadline = makeTempDir('chatzy-stage2-deadline-');
  let clockMs = 1_700_000_000_000;
  try {
    const m5 = createStage2MockDb();
    const h5 = await matchmakingLive({
      env: liveEnv(),
      backendDirectory: backendDir,
      manifestDirectory: dirDeadline,
      protectedFiles: protectedFixture,
      workloadDeadlineMs: 1000,
      now: () => clockMs,
      mysql: m5.mysqlLib,
      rawPool: m5.rawPool,
      createRuntime: createMatchmakingRuntime,
      signToken: m5.signToken,
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      verifiedConnection: async () => ({
        connection: await m5.mysqlLib.createConnection(),
        identity: { engine_version: '8.0.11-TiDB' },
        tlsProtocol: 'TLSv1.3'
      })
    });
    handles.push(h5);
    await h5.seed();
    clockMs += 2000;
    await assert.rejects(() => h5.runtime.start(), err => h5.state.workloadBudgetStop === true && err.code === 'STAGE2_WORKLOAD_BUDGET_EXCEEDED');
    const rec5 = await h5.cleanup();
    assert.equal(rec5.stage2Cleanup, 'PASS');
    assert.equal(fs.existsSync(h5.manifestPath), false);
  } finally {
    removeDirRecursive(dirDeadline);
  }
});

test('backend/package.json registers test:matchmaking:live stage scripts and normal matchmaking remains disabled', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts['test:matchmaking:live'], 'node --test --test-concurrency=1 tests/matchmaking-live/*.test.js');
  assert.equal(pkg.scripts['test:matchmaking:live:stage2'], 'node --test --test-concurrency=1 tests/matchmaking-live/stage2.test.js');
  assert.equal(pkg.scripts['test:matchmaking:live:stage3'], 'node --test --test-concurrency=1 tests/matchmaking-live/stage3.test.js');
  assert.equal(pkg.scripts['test:matchmaking:live:stage3:probe'], 'node --test --test-concurrency=1 tests/matchmaking-live/stage3-concurrent-probe.test.js');
  assert.equal(config.matchmaking.enabled, false);
});

test('Stage 3 harness executes full 2-student/4-session lifecycle over mocked TiDB pool with exact cleanup and budgeted SQL', async t => {
  const dir = makeTempDir('chatzy-stage3-ok-');
  const backendDir = makeTempDir('chatzy-stage3-env-');
  const mock = createStage2MockDb();
  let h;
  t.after(async () => {
    await h?.cleanup?.().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });
  h = await matchmakingLive({
    stage: 'stage3',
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
      assert.ok(targetProof.approved);
      return { connection: conn, identity: { engine_version: '8.0.11-TiDB' }, tlsProtocol: 'TLSv1.3' };
    }
  });

  assert.equal(h.stage, 'stage3');
  assert.equal(h.users.length, 2);
  assert.equal(h.sessions.length, 4);
  assert.equal(fs.existsSync(h.manifestPath), true);

  const receipt = await runStage3Validation(h);
  assert.equal(receipt.stage, 'stage3');
  assert.equal(receipt.stage3Cleanup, 'PASS');
  assert.equal(receipt.remainingFixtures, 0);
  assert.equal(receipt.fingerprintsVerified, true);
  assert.equal(receipt.manifestRemoved, true);
  assert.equal(receipt.tlsProtocol, 'TLSv1.3');
  assert.ok(receipt.precheckQueries <= STAGE3_LIMITS.precheckQueries && receipt.precheckQueries > 0);
  assert.ok(receipt.workloadQueries <= STAGE3_LIMITS.workloadQueries && receipt.workloadQueries > 0);
  assert.ok(receipt.cleanupQueries <= STAGE3_LIMITS.cleanupQueries && receipt.cleanupQueries > 0);
  assert.equal(receipt.totalQueries, receipt.precheckQueries + receipt.workloadQueries + receipt.cleanupQueries);
  assert.ok(receipt.totalQueries <= STAGE3_LIMITS.totalQueries);
  assert.equal(fs.existsSync(h.manifestPath), false);
  assert.equal(mock.integrated.data.users.size, 0);
  assert.equal(mock.integrated.data.sessions.size, 0);
  assert.equal(mock.integrated.data.matches.size, 0);
  assert.equal(mock.integrated.stats.ended, true);
});

test('Stage 3 enforces four-tab concurrent join mutual exclusion, skip cooldown, and blocked-pair exclusion deterministically', async t => {
  const dir = makeTempDir('chatzy-stage3-conc-');
  const backendDir = makeTempDir('chatzy-stage3-conc-env-');
  const mock = createStage2MockDb();
  let h;
  t.after(async () => {
    mock.integrated.data.blocks.clear();
    await h?.cleanup?.().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  h = await matchmakingLive({
    stage: 'stage3',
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
    verifiedConnection: async () => ({
      connection: await mock.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });

  await h.seed();
  await h.runtime.start();

  const [a1, a2, b1, b2] = await Promise.all([
    h.connect({ tok: h.token(0, 0) }),
    h.connect({ tok: h.token(0, 1) }),
    h.connect({ tok: h.token(1, 0) }),
    h.connect({ tok: h.token(1, 1) })
  ]);
  assert.equal(a1.ok && a2.ok && b1.ok && b2.ok, true);

  // Race all four sessions simultaneously -> exactly one winner per user -> one match formed.
  const [rA1, rA2, rB1, rB2] = await Promise.all([
    h.emitAck(a1, 'match:join'),
    h.emitAck(a2, 'match:join'),
    h.emitAck(b1, 'match:join'),
    h.emitAck(b2, 'match:join')
  ]);
  assert.deepEqual([rA1.code, rA2.code].sort(), ['JOINED', 'OWNERSHIP_CONFLICT']);
  assert.deepEqual([rB1.code, rB2.code].sort(), ['JOINED', 'OWNERSHIP_CONFLICT']);
  const winA = rA1.code === 'JOINED' ? a1 : a2;
  const winB = rB1.code === 'JOINED' ? b1 : b2;

  const [f1A, f1B] = await Promise.all([
    h.waitForPacket(winA, p => p.event === 'match:found', 5000, 0, 'conc-m1-a'),
    h.waitForPacket(winB, p => p.event === 'match:found', 5000, 0, 'conc-m1-b')
  ]);
  assert.equal(f1A.payload.matchId, f1B.payload.matchId);
  const m1Id = f1A.payload.matchId;

  // Immediate skip starts Match 2 within skipMs (2,000 ms), so immediate second skip hits SKIP_COOLDOWN.
  const bFromSkip = winB.packets.length;
  const aFromM2 = winA.packets.length;
  const skip1 = await h.emitAck(winA, 'match:skip', { matchId: m1Id });
  assert.equal(skip1.code, 'SKIPPED');
  await h.waitForPacket(winB, p => p.event === 'match:state' && p.payload.snapshot.state === 'IDLE' && p.payload.snapshot.availability === 'READY', 5000, bFromSkip);
  await h.waitUntil(() => h.runtime.engine.state.proof(m1Id) === null && h.runtime.engine.state.account(h.users[0].id)?.availability === 'READY', 5000);

  const bFromM2 = winB.packets.length;
  assert.equal((await h.emitAck(winB, 'match:join')).code, 'JOINED');
  const [f2A, f2B] = await Promise.all([
    h.waitForPacket(winA, p => p.event === 'match:found' && p.payload.matchId !== m1Id, 5000, aFromM2, 'conc-m2-a'),
    h.waitForPacket(winB, p => p.event === 'match:found' && p.payload.matchId !== m1Id, 5000, bFromM2, 'conc-m2-b')
  ]);
  const m2Id = f2A.payload.matchId;
  assert.equal(f2B.payload.matchId, m2Id);

  const cooldownAck = await h.emitAck(winA, 'match:skip', { matchId: m2Id });
  assert.equal(cooldownAck.ok, false);
  assert.equal(cooldownAck.code, 'SKIP_COOLDOWN');
  assert.ok(Number.isInteger(cooldownAck.retryAfterMs) && cooldownAck.retryAfterMs > 0);

  assert.equal((await h.emitAck(winA, 'match:leave', { searchId: null, matchId: m2Id })).code, 'LEFT');
  await h.waitUntil(() => h.runtime.engine.state.proof(m2Id) === null, 5000);

  // Blocked pair stays QUEUED without pairing (`CandidateReader.blocks` returns counterpart).
  mock.integrated.data.blocks.set(`${h.users[0].id}:${h.users[1].id}`, {
    blocker_id: h.users[0].id,
    blocked_id: h.users[1].id,
    created_at: Date.now()
  });
  const aBlockJoin = await h.emitAck(winA, 'match:join');
  const bBlockJoin = await h.emitAck(winB, 'match:join');
  assert.equal(aBlockJoin.code, 'JOINED');
  assert.equal(bBlockJoin.code, 'JOINED');
  await h.runtime.engine.step();
  await h.waitUntil(() => h.runtime.engine.gauges().metrics.passes >= 3, 3000).catch(() => {});
  assert.equal(h.runtime.engine.gauges().matches, 0);
  assert.equal(h.runtime.engine.gauges().queued, 2);

  assert.equal((await h.emitAck(winA, 'match:cancel', { searchId: aBlockJoin.snapshot.search.searchId })).code, 'CANCELLED');
  assert.equal((await h.emitAck(winB, 'match:cancel', { searchId: bBlockJoin.snapshot.search.searchId })).code, 'CANCELLED');
  mock.integrated.data.blocks.clear();

  const receipt = await h.cleanup();
  assert.equal(receipt.stage3Cleanup, 'PASS');
  assert.equal(fs.existsSync(h.manifestPath), false);
});

test('Stage 3 SQL allowlist restricts match templates strictly to owned fixtures and rejects Stage 2 widening', async t => {
  const dir = makeTempDir('chatzy-stage3-sql-');
  const backendDir = makeTempDir('chatzy-stage3-sql-env-');
  const mock = createStage2MockDb();
  let h;
  t.after(async () => {
    await h?.cleanup?.().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  h = await matchmakingLive({
    stage: 'stage3',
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
    verifiedConnection: async () => ({
      connection: await mock.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });

  const foreignId = randomUUID();
  const foreignKey = randomUUID();
  const ownedMatchId = randomUUID();
  const ownedCreationKey = randomUUID();
  const insertMatchSql = "INSERT INTO matches (id,creation_key,deployment_id,server_epoch,user_a_id,user_b_id,status,publication_state,created_at,started_at,ended_at,end_reason) VALUES (?,?,?,?,?,?,'PENDING','UNPUBLISHED',?,NULL,NULL,NULL)";
  const ctx = { manifest: h.manifest, users: h.users, sessions: h.sessions, probeIds: h.probeIds, domain: h.domain, deploymentId: h.scope };

  // Stage 2 allowlist remains closed to Stage 3 match mutations.
  assert.equal(isAllowedStage2WorkloadSql(insertMatchSql, [ownedMatchId, ownedCreationKey, h.scope, h.epoch, h.users[0].id, h.users[1].id, Date.now()], ctx), false);

  // Stage 3 accepts valid owned match insert, rejects self-match, foreign user, foreign scope, and unowned match updates.
  assert.equal(isAllowedStage3WorkloadSql(insertMatchSql, [ownedMatchId, ownedCreationKey, h.scope, h.epoch, h.users[0].id, h.users[1].id, Date.now()], ctx), true);
  assert.equal(isAllowedStage3WorkloadSql(insertMatchSql, [ownedMatchId, ownedCreationKey, h.scope, h.epoch, h.users[0].id, h.users[0].id, Date.now()], ctx), false);
  assert.equal(isAllowedStage3WorkloadSql(insertMatchSql, [ownedMatchId, ownedCreationKey, h.scope, h.epoch, h.users[0].id, foreignId, Date.now()], ctx), false);
  assert.equal(isAllowedStage3WorkloadSql(insertMatchSql, [ownedMatchId, ownedCreationKey, foreignId, h.epoch, h.users[0].id, h.users[1].id, Date.now()], ctx), false);
  assert.equal(isAllowedStage3WorkloadSql("UPDATE matches SET status='ACTIVE',started_at=? WHERE id=? AND deployment_id=? AND status='PENDING' AND publication_state='UNPUBLISHED'", [Date.now(), foreignId, h.scope], ctx), false);
  assert.equal(isAllowedStage3WorkloadSql("UPDATE matches SET status='ENDED',ended_at=?,end_reason=?,publication_state=? WHERE id=? AND deployment_id=? AND status IN ('PENDING','ACTIVE')", [Date.now(), 'not_a_reason', 'PUBLISHED', ownedMatchId, h.scope], ctx), false);
  assert.equal(isAllowedStage3WorkloadSql('DELETE FROM matches WHERE id=? AND creation_key=? AND deployment_id=?', [ownedMatchId, ownedCreationKey, h.scope], ctx), false);

  // Inserting an owned match via helperSql updates on-disk manifest BEFORE DB execution.
  await h.seed();
  await h.helperSql(insertMatchSql, [ownedMatchId, ownedCreationKey, h.scope, h.epoch, h.users[0].id, h.users[1].id, Date.now()]);
  const diskManifest = JSON.parse(fs.readFileSync(h.manifestPath, 'utf8'));
  assert.equal(diskManifest.matches.some(m => m.id === ownedMatchId && m.creationKey === ownedCreationKey), true);

  // Cleanup stage rejects unowned match delete.
  h.state.cleanup = true;
  h.state.cleanupStage = 'delete';
  await assert.rejects(
    () => h.helperSql('DELETE FROM matches WHERE id=? AND creation_key=? AND deployment_id=?', [foreignId, foreignKey, h.scope]),
    { code: 'STAGE3_CLEANUP_SQL_REJECTED' }
  );
  h.state.cleanup = false;
  h.state.cleanupStage = null;

  const receipt = await h.cleanup();
  assert.equal(receipt.stage3Cleanup, 'PASS');
  assert.equal(mock.integrated.data.matches.size, 0);
});

test('Stage 3 preserves cleanup reserve after workload exhaustion and retains match manifest on uncertain failure', async t => {
  const dir = makeTempDir('chatzy-stage3-fault-');
  const backendDir = makeTempDir('chatzy-stage3-fault-env-');
  const handles = [];
  t.after(async () => {
    for (const handle of handles) await handle.cleanup().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // 1) Exhaust workload budget AFTER match insert -> cleanup reserve still deletes exact match & clears manifest.
  const m1 = createStage2MockDb();
  const h1 = await matchmakingLive({
    stage: 'stage3',
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture,
    workloadLimit: 24,
    cleanupLimit: 50,
    mysql: m1.mysqlLib,
    rawPool: m1.rawPool,
    createRuntime: createMatchmakingRuntime,
    signToken: m1.signToken,
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifiedConnection: async () => ({
      connection: await m1.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });
  handles.push(h1);
  await h1.seed();
  await assert.rejects(() => runStage3Validation(h1), err => h1.state.workloadBudgetStop === true && err.code === 'STAGE3_WORKLOAD_BUDGET_EXCEEDED');
  const rec1 = await h1.cleanup();
  assert.equal(rec1.stage3Cleanup, 'PASS');
  assert.equal(m1.integrated.data.users.size, 0);
  assert.equal(m1.integrated.data.sessions.size, 0);
  assert.equal(m1.integrated.data.matches.size, 0);
  assert.equal(fs.existsSync(h1.manifestPath), false);

  // 2) Uncertain createPending (commit-after loss) reconciles & aborts cleanly during abortWork/cleanup.
  const m2 = createStage2MockDb();
  const h2 = await matchmakingLive({
    stage: 'stage3',
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture,
    mysql: m2.mysqlLib,
    rawPool: m2.rawPool,
    createRuntime: createMatchmakingRuntime,
    signToken: m2.signToken,
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifiedConnection: async () => ({
      connection: await m2.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });
  handles.push(h2);
  await h2.seed();
  await h2.runtime.start();
  const [a2, b2] = await Promise.all([h2.connect({ tok: h2.token(0, 0) }), h2.connect({ tok: h2.token(1, 0) })]);
  assert.equal(a2.ok && b2.ok, true);
  m2.integrated.hooks.set('match:create', () => { m2.integrated.state.fault = 'commit-after'; });
  await Promise.all([h2.emitAck(a2, 'match:join'), h2.emitAck(b2, 'match:join')]);
  await h2.waitUntil(() => m2.integrated.data.matches.size === 1, 5000);
  m2.integrated.hooks.delete('match:create');
  await h2.waitUntil(
    () => h2.runtime.engine.gauges().jobs === 0 && h2.runtime.availability() === 'READY',
    5000,
    15,
    'm2-reconciled-and-ready'
  );
  const abortedMatch = [...m2.integrated.data.matches.values()][0];
  assert.equal(abortedMatch.status, 'ENDED');
  assert.equal(abortedMatch.publication_state, 'ABORTED');
  const rec2 = await h2.cleanup();
  assert.equal(rec2.stage3Cleanup, 'PASS');
  assert.equal(m2.integrated.data.matches.size, 0);
  assert.equal(fs.existsSync(h2.manifestPath), false);

  // 2b) Persistent uncertain createPending (reconcileCreation fails during shutdown) retains manifest.
  const dirUnc = makeTempDir('chatzy-stage3-unc-');
  const m2u = createStage2MockDb();
  const h2u = await matchmakingLive({
    stage: 'stage3',
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dirUnc,
    protectedFiles: protectedFixture,
    mysql: m2u.mysqlLib,
    rawPool: m2u.rawPool,
    createRuntime: createMatchmakingRuntime,
    signToken: m2u.signToken,
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifiedConnection: async () => ({
      connection: await m2u.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });
  handles.push(h2u);
  try {
    await h2u.seed();
    await h2u.runtime.start();
    const [au, bu] = await Promise.all([h2u.connect({ tok: h2u.token(0, 0) }), h2u.connect({ tok: h2u.token(1, 0) })]);
    assert.equal(au.ok && bu.ok, true);
    m2u.integrated.hooks.set('match:create', () => { m2u.integrated.state.fault = 'commit-after'; });
    m2u.integrated.state.hook = sql => {
      if (sql.includes('WHERE creation_key=? AND deployment_id=?')) {
        throw new Error('persistent reconcile DB outage');
      }
    };
    await Promise.all([h2u.emitAck(au, 'match:join'), h2u.emitAck(bu, 'match:join')]);
    await h2u.waitUntil(() => m2u.integrated.data.matches.size === 1, 5000);
    m2u.integrated.hooks.delete('match:create');
    await assert.rejects(() => h2u.cleanup(), { code: 'STAGE3_UNCERTAIN_STATE_RETAINED' });
    assert.equal(fs.existsSync(h2u.manifestPath), true);
  } finally {
    m2u.integrated.state.hook = null;
    removeDirRecursive(dirUnc);
  }

  // 3) Cleanup budget exhaustion while deleting owned matches retains recovery manifest & blocks new runs.
  const m3 = createStage2MockDb();
  const h3 = await matchmakingLive({
    stage: 'stage3',
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture,
    cleanupLimit: 1,
    mysql: m3.mysqlLib,
    rawPool: m3.rawPool,
    createRuntime: createMatchmakingRuntime,
    signToken: m3.signToken,
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifiedConnection: async () => ({
      connection: await m3.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });
  handles.push(h3);
  await h3.seed();
  const mid = randomUUID();
  const mkey = randomUUID();
  await h3.helperSql(
    "INSERT INTO matches (id,creation_key,deployment_id,server_epoch,user_a_id,user_b_id,status,publication_state,created_at,started_at,ended_at,end_reason) VALUES (?,?,?,?,?,?,'PENDING','UNPUBLISHED',?,NULL,NULL,NULL)",
    [mid, mkey, h3.scope, h3.epoch, h3.users[0].id, h3.users[1].id, Date.now()]
  );
  await assert.rejects(() => h3.cleanup(), { code: 'STAGE3_CLEANUP_BUDGET_EXCEEDED' });
  assert.equal(fs.existsSync(h3.manifestPath), true);
  const retainedManifest = JSON.parse(fs.readFileSync(h3.manifestPath, 'utf8'));
  assert.equal(retainedManifest.matches.some(m => m.id === mid && m.creationKey === mkey), true);

  await assert.rejects(() => matchmakingLive({
    stage: 'stage3',
    env: liveEnv(),
    backendDirectory: backendDir,
    protectedFiles: protectedFixture,
    manifestDirectory: dir
  }), { code: 'FIXTURE_RECOVERY_REQUIRED' });
});

test('Stage 3 sequential connections succeed under WAN SQL latency while 4-socket simultaneous probe exposes 2-slot/250ms admission saturation', async t => {
  const dir = makeTempDir('chatzy-stage3-adm-');
  const backendDir = makeTempDir('chatzy-stage3-adm-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // Simulate realistic ~160ms WAN RTT on session/user reads/locks while preserving
  // unmodified production DatabaseAdmission (2 slots, 250ms wait).
  const installWanLatency = mock => {
    mock.extraHooks.onQuery = async sql => {
      if (/\bFROM\s+(?:auth_sessions|users)\b/i.test(sql)) {
        await new Promise(resolve => setTimeout(resolve, 160));
      }
    };
  };

  // 1) Functional sequential connects succeed with 0 admission timeouts.
  const dirSeq = path.join(dir, 'seq');
  fs.mkdirSync(dirSeq);
  const mSeq = createStage2MockDb();
  const hSeq = await matchmakingLive({
    stage: 'stage3',
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dirSeq,
    protectedFiles: protectedFixture,
    mysql: mSeq.mysqlLib,
    rawPool: mSeq.rawPool,
    createRuntime: createMatchmakingRuntime,
    signToken: mSeq.signToken,
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifiedConnection: async () => ({
      connection: await mSeq.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });
  await hSeq.seed();
  await hSeq.runtime.start();
  installWanLatency(mSeq);

  const c1 = await hSeq.connect({ tok: hSeq.token(0, 0), timeoutMs: 8000, label: 'seq-uA-1' });
  const c2 = await hSeq.connect({ tok: hSeq.token(0, 1), timeoutMs: 8000, label: 'seq-uA-2' });
  const c3 = await hSeq.connect({ tok: hSeq.token(1, 0), timeoutMs: 8000, label: 'seq-uB-1' });
  const c4 = await hSeq.connect({ tok: hSeq.token(1, 1), timeoutMs: 8000, label: 'seq-uB-2' });
  for (const conn of [c1, c2, c3, c4]) {
    assert.equal(conn.ok, true, `Unexpected sequential connect failure: ${JSON.stringify(conn.diagnostic)}`);
    assert.equal(conn.diagnostic.phase, 'connected');
    assert.equal(conn.diagnostic.hadDbAdmissionTimeout, false);
    assert.equal(conn.diagnostic.hadAuthAdmissionTimeout, false);
  }
  const seqRec = await hSeq.cleanup();
  assert.equal(seqRec.stage3Cleanup, 'PASS');
  assert.equal(seqRec.socketDiagnostics.length, 4);
  assert.deepEqual(seqRec.admissionDiagnostics.admissionTimeouts, {});

  // 2) Dedicated 4-socket simultaneous probe under identical WAN delay exposes
  //    real DB_ADMISSION_TIMEOUT saturation without masking production capacity.
  const dirSim = path.join(dir, 'sim');
  fs.mkdirSync(dirSim);
  const mSim = createStage2MockDb();
  const hSim = await matchmakingLive({
    stage: 'stage3',
    env: liveEnv(),
    backendDirectory: backendDir,
    manifestDirectory: dirSim,
    protectedFiles: protectedFixture,
    mysql: mSim.mysqlLib,
    rawPool: mSim.rawPool,
    createRuntime: createMatchmakingRuntime,
    signToken: mSim.signToken,
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifiedConnection: async () => ({
      connection: await mSim.mysqlLib.createConnection(),
      identity: { engine_version: '8.0.11-TiDB' },
      tlsProtocol: 'TLSv1.3'
    })
  });
  await hSim.seed();
  await hSim.runtime.start();
  installWanLatency(mSim);

  const probe = await runConcurrentConnectStressProbe(hSim, { connectTimeoutMs: 8000 });
  assert.equal(probe.attempted, 4);
  assert.ok(probe.failed >= 1, `Expected 4-socket concurrency to saturate 2-slot/250ms lanes: ${JSON.stringify(probe)}`);
  assert.ok(probe.totalAdmissionTimeouts >= 1);
  assert.ok(probe.sockets.some(s => !s.ok && s.hadDbAdmissionTimeout && s.durationMs >= 0 && typeof s.rejectionReason === 'string'));
  const serializedProbe = JSON.stringify(probe);
  assert.equal(serializedProbe.includes(hSim.users[0].email), false);
  assert.equal(serializedProbe.includes('stage2-isolated-password'), false);
  assert.equal(serializedProbe.includes('disposable-starter-stage2'), false);
  const simRec = await hSim.cleanup();
  assert.equal(simRec.stage3Cleanup, 'PASS');
  assert.equal(fs.existsSync(hSim.manifestPath), false);
});

test('executeLiveStage emits sanitized SQL counts, cleanup status, and manifest disposition on failures', async t => {
  const dir = makeTempDir('chatzy-stage3-failrec-');
  const backendDir = makeTempDir('chatzy-stage3-failrec-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // 1) Failure with clean teardown: emits SQL counts, PASS cleanup, removed manifest, zero leaks.
  const dirClean = path.join(dir, 'clean');
  fs.mkdirSync(dirClean);
  const mClean = createStage2MockDb();
  const logsClean = [];
  await assert.rejects(
    () => executeLiveStage('stage3', async h => {
      await h.seed();
      await h.runtime.start();
      await h.connect({ tok: h.token(0, 0), label: 'diag-tab1' });
      const err = new Error('Simulated mid-run assertion failure');
      err.code = 'STAGE3_SIMULATED_MIDRUN_FAIL';
      throw err;
    }, {
      log: msg => logsClean.push(msg),
      options: {
        env: liveEnv(),
        backendDirectory: backendDir,
        manifestDirectory: dirClean,
        protectedFiles: protectedFixture,
        mysql: mClean.mysqlLib,
        rawPool: mClean.rawPool,
        createRuntime: createMatchmakingRuntime,
        signToken: mClean.signToken,
        jwtSecret: config.jwtSecret,
        otpHmacKey: config.otpHmacKey,
        verifiedConnection: async () => ({
          connection: await mClean.mysqlLib.createConnection(),
          identity: { engine_version: '8.0.11-TiDB' },
          tlsProtocol: 'TLSv1.3'
        })
      }
    }),
    { code: 'STAGE3_SIMULATED_MIDRUN_FAIL' }
  );
  assert.equal(logsClean.length, 1);
  const cleanReport = JSON.parse(logsClean[0]);
  assert.equal(cleanReport.stage, 'stage3');
  assert.equal(cleanReport.status, 'FAIL');
  assert.equal(cleanReport.errorCode, 'STAGE3_SIMULATED_MIDRUN_FAIL');
  assert.equal(cleanReport.cleanup.status, 'PASS');
  assert.equal(cleanReport.cleanup.remainingFixtures, 0);
  assert.equal(cleanReport.recoveryManifest.retained, false);
  assert.equal(cleanReport.recoveryManifest.removed, true);
  assert.ok(cleanReport.sqlCounts.precheckQueries > 0);
  assert.ok(cleanReport.sqlCounts.workloadQueries > 0);
  assert.ok(cleanReport.sqlCounts.cleanupQueries > 0);
  assert.equal(cleanReport.socketDiagnostics.length, 1);
  assert.equal(cleanReport.socketDiagnostics[0].ok, true);
  assert.equal(logsClean[0].includes('stage2-isolated-password'), false);
  assert.equal(logsClean[0].includes('disposable-starter-stage2'), false);
  assert.equal(mClean.integrated.data.users.size, 0);

  // 2) Failure where cleanup exhausts budget: emits FAIL cleanup & retained manifest status.
  const dirRetain = path.join(dir, 'retain');
  fs.mkdirSync(dirRetain);
  const mRetain = createStage2MockDb();
  const logsRetain = [];
  await assert.rejects(
    () => executeLiveStage('stage3', async h => {
      await h.seed();
      const err = new Error('Simulated failure before exhausted cleanup');
      err.code = 'STAGE3_SIMULATED_PRE_CLEANUP_FAIL';
      throw err;
    }, {
      log: msg => logsRetain.push(msg),
      options: {
        env: liveEnv(),
        backendDirectory: backendDir,
        manifestDirectory: dirRetain,
        protectedFiles: protectedFixture,
        cleanupLimit: 1,
        mysql: mRetain.mysqlLib,
        rawPool: mRetain.rawPool,
        createRuntime: createMatchmakingRuntime,
        signToken: mRetain.signToken,
        jwtSecret: config.jwtSecret,
        otpHmacKey: config.otpHmacKey,
        verifiedConnection: async () => ({
          connection: await mRetain.mysqlLib.createConnection(),
          identity: { engine_version: '8.0.11-TiDB' },
          tlsProtocol: 'TLSv1.3'
        })
      }
    }),
    { code: 'STAGE3_SIMULATED_PRE_CLEANUP_FAIL' }
  );
  const retainReport = JSON.parse(logsRetain[0]);
  assert.equal(retainReport.status, 'FAIL');
  assert.equal(retainReport.cleanup.status, 'FAIL');
  assert.equal(retainReport.cleanup.errorCode, 'STAGE3_CLEANUP_BUDGET_EXCEEDED');
  assert.equal(retainReport.recoveryManifest.retained, true);
  assert.equal(retainReport.recoveryManifest.removed, false);
  assert.equal(fs.readdirSync(dirRetain).some(f => f.startsWith('chatzy-matchmaking-fixtures-')), true);
});
