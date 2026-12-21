import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import { config } from '../src/config.js';
import { pool as unusedPool } from '../src/db.js';
import { TABLES } from '../src/matchmaking/schema.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import { MatchmakingRepository } from '../src/matchmaking/repository.js';
import { LEGACY_SCHEMA, createIntegratedPool } from './helpers/integrated-runtime.js';
import { tokenFor } from './helpers/session-fixture.js';
import { PRECHECK_SQL, TABLE_NAMES } from './helpers/latency-diagnostic.js';
import { installIntegrationSqlMeter } from './helpers/integration-sql-meter.js';
import { liveAuth, DEFAULT_INTEGRATION_LIMITS } from './helpers/live-auth.js';
import {
  STAGE5_LIMITS,
  executeLiveStage,
  executeStage5WarmupSequence,
  isAllowedStage2WorkloadSql,
  isAllowedStage3WorkloadSql,
  isAllowedStage4WorkloadSql,
  isAllowedStage5WarmupSql,
  isAllowedStage5WorkloadSql,
  matchmakingLive,
  runStage5Validation
} from './helpers/matchmaking-live.js';
import { resolveIsolatedTestDbConfig } from '../src/test-db-env.js';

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
    CHATZY_TEST_DB_TARGET: 'disposable-starter-stage5.tidb.test',
    CHATZY_TEST_DB_HOST: 'disposable-starter-stage5.tidb.test',
    CHATZY_TEST_DB_PORT: '4000',
    CHATZY_TEST_DB_USER: 'stage5_dml_user',
    CHATZY_TEST_DB_PASSWORD: 'stage5-isolated-password',
    CHATZY_TEST_DB_NAME: 'chatzy',
    CHATZY_TEST_DB_SSL: 'true',
    ...overrides
  };
}

/**
 * Deterministic mocked TiDB pool backing Stage 5 failure recovery across all
 * six schema tables, strict TLS metadata, digest fingerprinting, and rollback.
 */
function createStage5MockDb() {
  const integrated = createIntegratedPool({ users: [] });
  integrated.data.users.clear();
  integrated.data.sessions.clear();
  integrated.data.otps.clear();
  const normalizedPrecheck = PRECHECK_SQL.replace(/\s+/g, ' ').trim();
  const extraHooks = { onQuery: null };

  const tableEntries = name => {
    if (name === 'users') return [...integrated.data.users.values()];
    if (name === 'verification_otps') return [...integrated.data.otps.values()];
    if (name === 'auth_sessions') return [...integrated.data.sessions.values()];
    if (name === 'matches') return [...integrated.data.matches.values()];
    if (name === 'user_blocks') return [...integrated.data.blocks.values()];
    if (name === 'user_reports') return [...integrated.data.reports.values()];
    return [];
  };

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
      const n = bareCols[1];
      if (LEGACY_SCHEMA[n]) return [LEGACY_SCHEMA[n].columns.map(([Field, Type, Null, Key]) => ({ Field, Type, Null, Key })), []];
      return [TABLES[n].columns.map(([Field, Type]) => ({ Field, Type, Null: 'NO', Key: '' })), []];
    }
    const bareDdl = /^SHOW CREATE TABLE `?([a-z_]+)`?$/.exec(sql);
    if (bareDdl) return [[{ Table: bareDdl[1], 'Create Table': `CREATE TABLE \`${bareDdl[1]}\`` }], []];
    const digestMatch = /^SELECT SHA2\(CAST\(JSON_ARRAY\((.+)\) AS CHAR\),256\) AS digest FROM ([a-z_]+) LIMIT 10001$/.exec(sql);
    if (digestMatch) {
      const rows = tableEntries(digestMatch[2]).map(row => ({ digest: createHash('sha256').update(JSON.stringify(row)).digest('hex') }));
      return [rows, []];
    }
    if (sql === 'SELECT id,category,status,resolution,review_version FROM user_reports WHERE id=?') {
      const r = integrated.data.reports.get(values[0]);
      return [r ? [{ id: r.id, category: r.category, status: r.status, resolution: r.resolution, review_version: r.review_version }] : [], []];
    }
    if (sql === 'SELECT blocker_id,blocked_id FROM user_blocks WHERE blocker_id=? AND blocked_id=?') {
      const b = integrated.data.blocks.get(`${values[0]}:${values[1]}`);
      return [b ? [{ blocker_id: b.blocker_id, blocked_id: b.blocked_id }] : [], []];
    }
    if (sql === 'SELECT id,status FROM users WHERE id=?') {
      const u = integrated.data.users.get(values[0]);
      return [u ? [{ id: u.id, status: u.status }] : [], []];
    }
    if (sql === 'SELECT id,revoked_at FROM auth_sessions WHERE user_id=? ORDER BY id') {
      const list = [...integrated.data.sessions.values()]
        .filter(s => s.user_id === values[0])
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(s => ({ id: s.id, revoked_at: s.revoked_at }));
      return [list, []];
    }
    if (sql === 'SELECT id,revoked_at FROM auth_sessions WHERE id=?') {
      const s = integrated.data.sessions.get(values[0]);
      return [s ? [{ id: s.id, revoked_at: s.revoked_at }] : [], []];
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
    raw.connection = { stream: { encrypted: true, authorized: true, getProtocol: () => 'TLSv1.3' } };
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
    async getConnection() { return wrapConn(await integrated.pool.getConnection()); },
    async query(input, values = []) {
      const sql = typeof input === 'string' ? input : input.sql;
      return mockExtendedSql(sql, values) || integrated.pool.query(input, values);
    },
    async execute(input, values = []) {
      const sql = typeof input === 'string' ? input : input.sql;
      return mockExtendedSql(sql, values) || integrated.pool.execute(input, values);
    },
    async end() { return integrated.pool.end(); }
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
  return { integrated, rawPool, mysqlLib, extraHooks };
}

function mockVerifiedConnection(mock) {
  return async (_db, { targetProof }) => {
    const conn = await mock.mysqlLib.createConnection();
    assert.ok(targetProof.approved);
    return { connection: conn, identity: { engine_version: '8.0.11-TiDB' }, tlsProtocol: 'TLSv1.3' };
  };
}

function createStage5Handle(dir, backendDir, mock, extra = {}) {
  const cursorSecret = Buffer.from('stage5-cursor-secret-must-exceed-32-bytes-ok');
  return matchmakingLive({
    stage: 'stage5',
    env: liveEnv(extra.env),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture,
    mysql: mock.mysqlLib,
    rawPool: mock.rawPool,
    verifiedConnection: mockVerifiedConnection(mock),
    createRuntime: opts => createMatchmakingRuntime(opts),
    signToken: (userId, sessionId, opts = {}) => tokenFor(userId, { jwtid: sessionId, expiresIn: '2h', ...opts }),
    domain: config.collegeDomains[0],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    cursorSecret,
    ...extra
  });
}

test('Stage 5 allowlist permits owned OTP/suspension recovery SQL while preserving Stage 2-4 isolation', async () => {
  assert.equal(config.matchmaking.enabled, false);
  assert.equal(STAGE5_LIMITS.workloadDeadlineMs, 180000);
  assert.equal(STAGE5_LIMITS.cleanupDeadlineMs, 60000);
  assert.equal(STAGE5_LIMITS.repoSqlTimeoutMs, 3000);
  assert.equal(STAGE5_LIMITS.repoOperationDeadlineMs, 8000);
  assert.equal(STAGE5_LIMITS.poolConnectionLimit, 8);

  const u0 = randomUUID();
  const u1 = randomUUID();
  const foreignUser = randomUUID();
  const s0 = randomUUID();
  const newSid = randomUUID();
  const domain = 'stage5-scope.test';
  const email0 = `user0@${domain}`;
  const foreignEmail = `stranger@${domain}`;

  const ctx = {
    deploymentId: randomUUID(),
    domain,
    users: [
      { id: u0, email: email0, displayName: 'U0', collegeDomain: domain },
      { id: u1, email: `user1@${domain}`, displayName: 'U1', collegeDomain: domain }
    ],
    sessions: [{ id: s0, userId: u0 }],
    probeIds: [randomUUID()],
    manifest: { matches: [], reports: [], blocks: [] }
  };

  // Stage 5 allows owned OTP checks + spaced session INSERT + SELECT users WHERE email=? FOR UPDATE.
  assert.equal(isAllowedStage5WorkloadSql(
    'SELECT email, display_name, otp_hash, expires_at, attempts FROM verification_otps WHERE email=? FOR UPDATE',
    [email0],
    ctx
  ), true);
  assert.equal(isAllowedStage5WorkloadSql('SELECT id, status FROM users WHERE email=? FOR UPDATE', [email0], ctx), true);
  assert.equal(isAllowedStage5WorkloadSql(
    'INSERT INTO auth_sessions (id, user_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
    [newSid, u0, 1000, 2000],
    ctx
  ), true);
  assert.equal(isAllowedStage5WorkloadSql('DELETE FROM verification_otps WHERE email=?', [email0], ctx), true);

  // Stage 2, Stage 3, and Stage 4 still reject Stage 5 OTP/spaced-session SQL.
  assert.equal(isAllowedStage2WorkloadSql('SELECT id, status FROM users WHERE email=? FOR UPDATE', [email0], ctx), false);
  assert.equal(isAllowedStage3WorkloadSql('DELETE FROM verification_otps WHERE email=?', [email0], ctx), false);
  assert.equal(isAllowedStage4WorkloadSql(
    'INSERT INTO auth_sessions (id, user_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
    [newSid, u0, 1000, 2000],
    ctx
  ), false);

  // Stage 5 rejects unowned emails, foreign users, non-UUID session IDs, and dangerous/broad SQL.
  assert.equal(isAllowedStage5WorkloadSql('SELECT id, status FROM users WHERE email=? FOR UPDATE', [foreignEmail], ctx), false);
  assert.equal(isAllowedStage5WorkloadSql(
    'INSERT INTO auth_sessions (id, user_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
    [newSid, foreignUser, 1000, 2000],
    ctx
  ), false);
  assert.equal(isAllowedStage5WorkloadSql(
    'INSERT INTO auth_sessions (id, user_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
    ['not-a-uuid', u0, 1000, 2000],
    ctx
  ), false);
  assert.equal(isAllowedStage5WorkloadSql('DELETE FROM users WHERE id=?', [u0], ctx), false);
  assert.equal(isAllowedStage5WorkloadSql('DROP TABLE verification_otps', [], ctx), false);
});

test('Stage 5 full controlled failure-recovery suite passes offline with complete cleanup & DB fingerprint match', async t => {
  const dir = makeTempDir('chatzy-s5-live-');
  const backendDir = makeTempDir('chatzy-s5-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  const mock = createStage5MockDb();
  const logs = [];
  let receipt;
  try {
    receipt = await executeLiveStage('stage5', runStage5Validation, {
      log: msg => logs.push(msg),
      options: {
        env: liveEnv(),
        backendDirectory: backendDir,
        manifestDirectory: dir,
        protectedFiles: protectedFixture,
        mysql: mock.mysqlLib,
        rawPool: mock.rawPool,
        verifiedConnection: mockVerifiedConnection(mock),
        createRuntime: opts => createMatchmakingRuntime(opts),
        signToken: (userId, sessionId, opts = {}) => tokenFor(userId, { jwtid: sessionId, expiresIn: '2h', ...opts }),
        domain: config.collegeDomains[0],
        jwtSecret: config.jwtSecret,
        otpHmacKey: config.otpHmacKey,
        cursorSecret: Buffer.from('stage5-cursor-secret-must-exceed-32-bytes-ok')
      }
    });
  } catch (err) {
    console.error('STAGE5_TEST_FAILURE_LOGS:', ...logs);
    throw err;
  }

  console.info('STAGE5_MOCK_RECEIPT=' + JSON.stringify({
    precheckQueries: receipt.precheckQueries,
    warmupQueries: receipt.warmupQueries,
    workloadQueries: receipt.workloadQueries,
    cleanupQueries: receipt.cleanupQueries,
    totalQueries: receipt.totalQueries,
    limits: receipt.limits,
    faultsInjected: receipt.faultsInjected
  }));

  assert.equal(receipt.stage, 'stage5');
  assert.equal(receipt.stage5Cleanup, 'PASS');
  assert.equal(receipt.remainingFixtures, 0);
  assert.equal(receipt.fingerprintsVerified, true);
  assert.equal(receipt.manifestRemoved, true);
  assert.equal(receipt.faultsInjected.commitRepliesDropped, 5);
  assert.equal(receipt.warmupQueries, 8);
  assert.equal(receipt.limits.warmupQueries, STAGE5_LIMITS.warmupQueries);
  assert.equal(
    receipt.precheckQueries + receipt.warmupQueries + receipt.workloadQueries + receipt.cleanupQueries,
    receipt.totalQueries
  );
  assert.ok(receipt.warmupQueries <= receipt.limits.warmupQueries);
  assert.ok(receipt.workloadQueries <= receipt.limits.workloadQueries);
  assert.ok(receipt.cleanupQueries <= receipt.limits.cleanupQueries);
  assert.ok(receipt.totalQueries <= receipt.limits.totalQueries);
  assert.ok(receipt.poolStats.peakActiveConnections <= STAGE5_LIMITS.poolConnectionLimit);
  assert.equal(mock.integrated.data.users.size, 0);
  assert.equal(mock.integrated.data.otps.size, 0);
  assert.equal(mock.integrated.data.sessions.size, 0);
  assert.equal(mock.integrated.data.matches.size, 0);
  assert.equal(mock.integrated.data.blocks.size, 0);
  assert.equal(mock.integrated.data.reports.size, 0);
  assert.equal(fs.readdirSync(dir).length, 0);
  assert.equal(logs.length, 1);
  assert.equal(JSON.parse(logs[0]).stage5Cleanup, 'PASS');
});

test('Stage 5 offline fault variants: rollback-before createPending/logout, foreign deployment isolation, and MM-DB-016 lock orders', async t => {
  const dir = makeTempDir('chatzy-s5-var-');
  const backendDir = makeTempDir('chatzy-s5-var-env-');
  const handles = [];
  t.after(async () => {
    for (const h of handles) await h.cleanup?.().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // A. Rollback-before (deadlock) and commit-before faults during createPending + rollback-before /logout + foreign deployment isolation (MM-DB-004).
  {
    const subDir = path.join(dir, 'precommit-and-foreign');
    fs.mkdirSync(subDir);
    const mock = createStage5MockDb();
    const h = await createStage5Handle(subDir, backendDir, mock);
    handles.push(h);
    await h.seed();

    const foreignDeploy = randomUUID();
    let foreignEpoch = randomUUID();
    while (foreignEpoch === h.epoch || foreignEpoch === foreignDeploy) foreignEpoch = randomUUID();
    const foreignMatchId = randomUUID();
    mock.integrated.data.matches.set(foreignMatchId, {
      id: foreignMatchId,
      creation_key: randomUUID(),
      deployment_id: foreignDeploy,
      server_epoch: foreignEpoch,
      user_a_id: h.users[0].id,
      user_b_id: h.users[1].id,
      status: 'PENDING',
      publication_state: 'UNPUBLISHED',
      created_at: Date.now() - 5000,
      started_at: null,
      ended_at: null,
      end_reason: null
    });

    const started = await h.runtime.start();
    assert.equal(started.ready, true);
    assert.equal(started.recoveredCount, 0);
    assert.equal(mock.integrated.data.matches.get(foreignMatchId)?.status, 'PENDING');
    assert.equal(mock.integrated.data.matches.get(foreignMatchId)?.publication_state, 'UNPUBLISHED');
    mock.integrated.data.matches.delete(foreignMatchId);

    const a1 = await h.connect({ tok: h.token(0, 0) });
    const b1 = await h.connect({ tok: h.token(1, 0) });
    assert.equal((await h.emitAck(a1, 'match:join')).code, 'JOINED');
    let injectedPreCommit = false;
    mock.integrated.hooks.set('match:create', () => {
      if (!injectedPreCommit) {
        injectedPreCommit = true;
        mock.integrated.state.fault = 'commit-before';
        mock.integrated.hooks.delete('match:create');
      }
    });
    const fromA = a1.packets.length;
    assert.equal((await h.emitAck(b1, 'match:join')).code, 'JOINED');
    await h.waitUntil(async () => {
      if (h.runtime.engine.state.availability !== 'READY') {
        await h.runtime.engine.step();
      }
      return injectedPreCommit && h.runtime.engine.state.availability === 'READY';
    }, 12000, 25, 'commit-before-ready');
    await h.runtime.engine.step();
    const matched = await h.waitForPacket(a1, p => p.event === 'match:found', 8000, fromA, 'commit-before-repair');
    assert.ok(matched.payload.matchId);
    assert.equal(injectedPreCommit, true);
    assert.equal(h.manifest.matches.length, 2);
    assert.equal(mock.integrated.data.matches.size, 1);
    assert.equal(mock.integrated.data.matches.has(h.manifest.matches[0].id), false);
    assert.equal(mock.integrated.data.matches.has(matched.payload.matchId), true);
    await h.waitUntil(() => h.runtime.engine.state.proof(matched.payload.matchId)?.persisted === true, 8000, 15, 'commit-before-persisted');

    // Definite pre-commit deadlock rollback during HTTP /logout leaves no stuck unknown recovery.
    mock.integrated.hooks.set('session:write', () => {
      throw Object.assign(new Error('Synthetic deadlock'), { code: 'ER_LOCK_DEADLOCK', errno: 1213 });
    });
    const logoutPreFail = await h.request('/api/auth/logout', { method: 'POST', tok: h.token(2, 0) });
    mock.integrated.hooks.delete('session:write');
    assert.equal(logoutPreFail.status, 500);
    assert.equal(h.runtime.fences.recoveryGauges().unknown, 0);
    assert.equal((await h.request('/api/auth/me', { tok: h.token(2, 0) })).status, 200);

    await h.cleanup();
  }

  // B. MM-DB-016 forced lock order: (1) suspension commits before /verify-otp reads user; (2) /verify-otp commits new session BEFORE suspension locks user.
  {
    const subDir = path.join(dir, 'forced-mm-db-016');
    fs.mkdirSync(subDir);
    const mock = createStage5MockDb();
    const h = await createStage5Handle(subDir, backendDir, mock);
    handles.push(h);
    await h.seed();
    await h.runtime.start();

    const tokAdmin = h.token(3, 0);
    const a1 = await h.connect({ tok: h.token(0, 0) });
    const b1 = await h.connect({ tok: h.token(1, 0) });
    const c1 = await h.connect({ tok: h.token(2, 0) });

    // Match 1 (A & B): create report R1, suspend B BEFORE /verify-otp reads users WHERE email=? FOR UPDATE.
    assert.equal((await h.emitAck(a1, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b1, 'match:join')).code, 'JOINED');
    const m1 = (await h.waitForPacket(a1, p => p.event === 'match:found', 8000, 0, 'm1-found')).payload.matchId;
    await h.waitUntil(() => h.runtime.engine.state.proof(m1)?.persisted === true, 8000, 15, 'm1-proof');
    const rep1 = await h.emitAck(a1, 'safety:report', { matchId: m1, category: 'harassment' });
    assert.equal(rep1.code, 'REPORTED');
    assert.equal((await h.emitAck(a1, 'match:leave', { searchId: null, matchId: m1 })).code, 'LEFT');
    await h.waitUntil(() => h.runtime.engine.gauges().matches === 0, 8000, 15, 'm1-left');

    await h.seedOtp(1, '112233');
    let suspendCommitted = false;
    // Trigger admin suspension inside pool:getConnection BEFORE /verify-otp acquires the transaction lock.
    mock.integrated.hooks.set('pool:getConnection', async () => {
      if (!suspendCommitted) {
        suspendCommitted = true;
        mock.integrated.hooks.delete('pool:getConnection');
        const sRes = await h.request(`/api/admin/safety/reports/${rep1.reportId}/review`, {
          method: 'POST',
          tok: tokAdmin,
          body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
        });
        assert.equal(sRes.status, 200);
      }
    });
    const order1Res = await h.request('/api/auth/verify-otp', {
      method: 'POST',
      body: { email: h.users[1].email, code: '112233' }
    });
    mock.integrated.hooks.delete('pool:getConnection');
    assert.equal(order1Res.status, 403);
    assert.equal([...mock.integrated.data.sessions.values()].filter(s => s.user_id === h.users[1].id && s.revoked_at === null).length, 0);

    // Match 2 (A & C): verify /verify-otp commits S_new first, THEN suspension locks users+sessions and revokes S_new.
    const aFromM2 = a1.packets.length;
    assert.equal((await h.emitAck(a1, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(c1, 'match:join')).code, 'JOINED');
    const m2 = (await h.waitForPacket(a1, p => p.event === 'match:found', 8000, aFromM2, 'm2-found')).payload.matchId;
    assert.notEqual(m2, m1);
    await h.waitUntil(() => h.runtime.engine.state.proof(m2)?.persisted === true, 8000, 15, 'm2-proof');
    const rep2 = await h.emitAck(a1, 'safety:report', { matchId: m2, category: 'spam' });
    assert.equal(rep2.code, 'REPORTED');
    assert.equal((await h.emitAck(a1, 'match:leave', { searchId: null, matchId: m2 })).code, 'LEFT');
    await h.waitUntil(() => h.runtime.engine.gauges().matches === 0, 8000, 15, 'm2-left');

    await h.seedOtp(2, '445566');
    const otpRes = await h.request('/api/auth/verify-otp', {
      method: 'POST',
      body: { email: h.users[2].email, code: '445566' }
    });
    assert.equal(otpRes.status, 200);
    assert.ok(otpRes.cookie.startsWith('chatzy_session='));
    const s2Res = await h.request(`/api/admin/safety/reports/${rep2.reportId}/review`, {
      method: 'POST',
      tok: tokAdmin,
      body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
    });
    assert.equal(s2Res.status, 200);
    assert.equal((await h.request('/api/auth/me', { tok: otpRes.cookie.slice('chatzy_session='.length) })).status, 401);
    const activeCSessions = [...mock.integrated.data.sessions.values()].filter(s => s.user_id === h.users[2].id && s.revoked_at === null);
    assert.equal(activeCSessions.length, 0);

    await h.cleanup();
  }
});

test('Stage 5 safety gates: blocks protected env, blocks unresolved manifest, retains manifest on cleanup cap, and protects cleanup reserve on workload exhaustion', async t => {
  const dir = makeTempDir('chatzy-s5-gates-');
  const backendDir = makeTempDir('chatzy-s5-gates-env-');
  const handles = [];
  t.after(async () => {
    for (const h of handles) await h.cleanup?.().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  const mock = createStage5MockDb();
  let connectCount = 0;
  await assert.rejects(
    matchmakingLive({
      stage: 'stage5',
      env: { CHATZY_MATCHMAKING_LIVE: '1' },
      backendDirectory: backendDir,
      manifestDirectory: dir,
      protectedFiles: protectedFixture,
      verifiedConnection: async () => { connectCount++; throw new Error('Should not connect'); }
    }),
    error => error.code === 'TEST_DB_DISPOSABLE_REQUIRED' && connectCount === 0
  );

  // Retain manifest on cleanup budget exhaustion and refuse subsequent start.
  const sub1 = path.join(dir, 'cleanup-retain');
  fs.mkdirSync(sub1);
  const h1 = await createStage5Handle(sub1, backendDir, mock, { cleanupLimit: 2 });
  handles.push(h1);
  await h1.seed();
  await h1.seedOtp(0, '998877');
  await assert.rejects(() => h1.cleanup(), { code: 'STAGE5_CLEANUP_BUDGET_EXCEEDED' });
  assert.equal(fs.existsSync(h1.manifestPath), true);
  const retained = JSON.parse(fs.readFileSync(h1.manifestPath, 'utf8'));
  assert.ok(retained.otps.includes(h1.users[0].email));

  await assert.rejects(() => createStage5Handle(sub1, backendDir, mock), { code: 'FIXTURE_RECOVERY_REQUIRED' });

  // Workload exhaustion leaves full cleanupQueries reserve intact.
  const sub2 = path.join(dir, 'workload-cap');
  fs.mkdirSync(sub2);
  const mock2 = createStage5MockDb();
  const h2 = await createStage5Handle(sub2, backendDir, mock2, { workloadLimit: 24 });
  handles.push(h2);
  await h2.seed();
  await assert.rejects(() => h2.runtime.start(), { code: 'STAGE5_WORKLOAD_BUDGET_EXCEEDED' });
  const clean2 = await h2.cleanup();
  assert.equal(clean2.stage5Cleanup, 'PASS');
  assert.equal(clean2.remainingFixtures, 0);
  assert.equal(fs.readdirSync(sub2).length, 0);
});

test('Stage 5 prepared-statement warmup: blocks protected targets/forged proofs, excludes warmup from workloadQueries, and honors total cap', async t => {
  const dir = makeTempDir('chatzy-s5-warm-');
  const backendDir = makeTempDir('chatzy-s5-warm-env-');
  const handles = [];
  t.after(async () => {
    for (const h of handles) await h.cleanup?.().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  const u0 = randomUUID();
  const u1 = randomUUID();
  const s0 = randomUUID();
  const probe0 = randomUUID();
  const dep = randomUUID();
  const ctx = {
    users: [{ id: u0 }, { id: u1 }],
    sessions: [{ id: s0 }],
    probeIds: [probe0],
    deploymentId: dep
  };

  // 1. Warmup SQL allowlist permits only non-mutating owned probes and blocks DML/DDL/foreign IDs.
  assert.equal(isAllowedStage5WarmupSql('BEGIN PESSIMISTIC', [], ctx), true);
  assert.equal(isAllowedStage5WarmupSql('ROLLBACK', [], ctx), true);
  assert.equal(
    isAllowedStage5WarmupSql('SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE', [u0], ctx),
    true
  );
  assert.equal(isAllowedStage5WarmupSql('SELECT * FROM matches WHERE creation_key=? FOR UPDATE', [probe0], ctx), true);
  assert.equal(isAllowedStage5WarmupSql('SELECT * FROM matches WHERE creation_key=? FOR UPDATE', [randomUUID()], ctx), false);
  assert.equal(
    isAllowedStage5WarmupSql('SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE', [randomUUID()], ctx),
    false
  );
  assert.equal(isAllowedStage5WarmupSql('COMMIT', [], ctx), false);
  assert.equal(isAllowedStage5WarmupSql('DELETE FROM users WHERE id=?', [u0], ctx), false);
  assert.equal(isAllowedStage5WarmupSql('SELECT * FROM matches WHERE id=? AND deployment_id=? FOR UPDATE', [probe0, undefined], { ...ctx, deploymentId: undefined }), false);

  // 2. Protected database targets and forged target proofs cannot execute warmup.
  let protectedExecCalls = 0;
  await assert.rejects(
    executeLiveStage('stage5', runStage5Validation, {
      options: {
        env: {
          ...liveEnv(),
          CHATZY_TEST_DB_TARGET: 'protected-dev.tidb.example',
          CHATZY_TEST_DB_HOST: 'protected-dev.tidb.example',
          CHATZY_TEST_DB_USER: 'prot_owner',
          CHATZY_TEST_DB_PASSWORD: 'prot-super-secret-pass'
        },
        backendDirectory: backendDir,
        manifestDirectory: dir,
        protectedFiles: protectedFixture,
        verifiedConnection: async () => { protectedExecCalls++; throw new Error('Should not connect'); }
      }
    }),
    error => error.code === 'TEST_DB_PROTECTED_TARGET' && protectedExecCalls === 0
  );

  const isolated = resolveIsolatedTestDbConfig({
    env: liveEnv(),
    backendDirectory: backendDir,
    protectedFiles: protectedFixture
  });
  let seqConnCalls = 0;
  let seqSqlCalls = 0;
  const fakeProtectedDb = {
    host: 'protected-dev.tidb.example',
    port: 4000,
    user: 'prot_owner',
    password: 'prot-super-secret-pass',
    database: 'chatzy',
    ssl: isolated.db.ssl
  };
  await assert.rejects(
    executeStage5WarmupSequence({
      targetProof: { approved: true, target: 'protected-dev.tidb.example' },
      db: fakeProtectedDb,
      getConnection: async () => {
        seqConnCalls++;
        return {
          connection: { stream: { encrypted: true, authorized: true } },
          query: async () => { seqSqlCalls++; return [[]]; },
          execute: async () => { seqSqlCalls++; return [[]]; },
          release() {},
          destroy() {}
        };
      },
      statements: [{ mode: 'query', sql: 'BEGIN PESSIMISTIC', values: [] }],
      context: ctx
    }),
    error => error.code === 'TEST_DB_TARGET_UNVERIFIED' && seqConnCalls === 0 && seqSqlCalls === 0
  );
  await assert.rejects(
    executeStage5WarmupSequence({
      targetProof: isolated.targetProof,
      db: fakeProtectedDb,
      getConnection: async () => {
        seqConnCalls++;
        return {
          connection: { stream: { encrypted: true, authorized: true } },
          query: async () => { seqSqlCalls++; return [[]]; },
          execute: async () => { seqSqlCalls++; return [[]]; },
          release() {},
          destroy() {}
        };
      },
      statements: [{ mode: 'query', sql: 'BEGIN PESSIMISTIC', values: [] }],
      context: ctx
    }),
    error => error.code === 'TEST_DB_TARGET_MISMATCH' && seqConnCalls === 0 && seqSqlCalls === 0
  );

  let insecureDestroyed = 0;
  await assert.rejects(
    executeStage5WarmupSequence({
      targetProof: isolated.targetProof,
      db: isolated.db,
      getConnection: async () => ({
        connection: { stream: { encrypted: false, authorized: false } },
        query: async () => { seqSqlCalls++; return [[]]; },
        execute: async () => { seqSqlCalls++; return [[]]; },
        release() {},
        destroy() { insecureDestroyed++; }
      }),
      statements: [{ mode: 'query', sql: 'SELECT 1 AS ok', values: [] }],
      context: ctx
    }),
    error => error.code === 'TLS_NOT_VERIFIED' && insecureDestroyed === 1 && seqSqlCalls === 0
  );

  // 3. Warmup prepares read-only SELECT ... FOR UPDATE via execute under helper timeout, increments warmupQueries/totalQueries only, and preserves 3s/5s/8s deadlines.
  const subWarm = path.join(dir, 'warm-accounting');
  fs.mkdirSync(subWarm);
  const mock = createStage5MockDb();
  const observed = [];
  const origGetConnection = mock.rawPool.getConnection.bind(mock.rawPool);
  mock.rawPool.getConnection = async () => {
    const conn = await origGetConnection();
    const baseQuery = conn.query.bind(conn);
    const baseExec = conn.execute.bind(conn);
    conn.query = (input, values) => {
      observed.push({ op: 'query', sql: typeof input === 'string' ? input : input.sql, timeout: input?.timeout });
      return baseQuery(input, values);
    };
    conn.execute = (input, values) => {
      observed.push({ op: 'execute', sql: typeof input === 'string' ? input : input.sql, timeout: input?.timeout });
      return baseExec(input, values);
    };
    return conn;
  };

  const h = await createStage5Handle(subWarm, backendDir, mock);
  handles.push(h);
  await h.seed();
  const afterSeed = h.metrics();
  assert.equal(afterSeed.warmupQueries, 0);
  assert.equal(afterSeed.workloadQueries, 12);

  const warmIdxStart = observed.length;
  const warmResult = await h.warmupPreparedStatements();
  const warmOps = observed.slice(warmIdxStart);
  assert.equal(warmResult.warmedStatements, 8);
  assert.equal(warmResult.warmupQueries, 8);
  assert.deepEqual(warmOps.map(o => o.op), ['query', 'execute', 'execute', 'execute', 'execute', 'execute', 'execute', 'query']);
  assert.equal(warmOps[0].sql, 'BEGIN PESSIMISTIC');
  assert.equal(warmOps[7].sql, 'ROLLBACK');
  assert.ok(warmOps.slice(1, 7).every(o => o.timeout === STAGE5_LIMITS.helperSqlTimeoutMs));

  const afterWarm = h.metrics();
  assert.equal(afterWarm.warmupQueries, 8);
  assert.equal(afterWarm.workloadQueries, afterSeed.workloadQueries);
  assert.equal(afterWarm.totalQueries, afterSeed.totalQueries + 8);
  assert.equal(STAGE5_LIMITS.repoSqlTimeoutMs, 3000);
  assert.equal(STAGE5_LIMITS.repoOperationDeadlineMs, 8000);
  assert.equal(h.runtime.repository.timeout, 3000);
  assert.equal(h.runtime.repository.operationDeadlineMs, 8000);

  await assert.rejects(
    h.warmupPreparedStatements({ statements: [{ mode: 'execute', sql: 'DELETE FROM users WHERE id=?', values: [h.users[0].id] }] }),
    { code: 'STAGE5_SQL_NOT_APPROVED' }
  );
  const cleanWarm = await h.cleanup();
  assert.equal(cleanWarm.stage5Cleanup, 'PASS');
  assert.equal(cleanWarm.warmupQueries, 8);
  assert.equal(cleanWarm.workloadQueries, 12);
  assert.equal(cleanWarm.totalQueries, cleanWarm.precheckQueries + 8 + 12 + cleanWarm.cleanupQueries);
  assert.equal(fs.readdirSync(subWarm).length, 0);

  // 4. Warmup budget cap and combined non-cleanup cap protect the 140-query cleanup reserve.
  const subWarmCap = path.join(dir, 'warm-cap');
  fs.mkdirSync(subWarmCap);
  const mockCap = createStage5MockDb();
  const hCap = await createStage5Handle(subWarmCap, backendDir, mockCap, { warmupLimit: 4 });
  handles.push(hCap);
  await hCap.seed();
  await assert.rejects(() => hCap.warmupPreparedStatements(), { code: 'STAGE5_WARMUP_BUDGET_EXCEEDED' });
  assert.equal(hCap.metrics().warmupQueries, 4);
  assert.equal(hCap.metrics().workloadQueries, 12);
  const cleanCap = await hCap.cleanup();
  assert.equal(cleanCap.stage5Cleanup, 'PASS');
  assert.equal(cleanCap.remainingFixtures, 0);

  const subTotalCap = path.join(dir, 'warm-total-cap');
  fs.mkdirSync(subTotalCap);
  const mockTotal = createStage5MockDb();
  const hTotal = await createStage5Handle(subTotalCap, backendDir, mockTotal, {
    precheckLimit: 46,
    workloadLimit: 24,
    warmupLimit: 10,
    cleanupLimit: STAGE5_LIMITS.cleanupQueries
  });
  handles.push(hTotal);
  await hTotal.seed(); // 12 workload
  await hTotal.warmupPreparedStatements(); // 8 warmup -> 44 + 8 + 12 = 64 of 70 non-cleanup total
  await assert.rejects(() => hTotal.runtime.start(), { code: 'STAGE5_WORKLOAD_BUDGET_EXCEEDED' });
  assert.ok(hTotal.metrics().totalQueries <= hTotal.limits.totalQueries - hTotal.limits.cleanupQueries);
  const cleanTotal = await hTotal.cleanup();
  assert.equal(cleanTotal.stage5Cleanup, 'PASS');
  assert.equal(cleanTotal.remainingFixtures, 0);
  assert.ok(cleanTotal.totalQueries <= cleanTotal.limits.totalQueries);
  assert.equal(fs.readdirSync(subTotalCap).length, 0);
});

test('Stage 5 §5.1 bounded integration SQL metering: enforces workload cap, preserves cleanup reserve, and enforces campaign ledger', async t => {
  const dir = makeTempDir('chatzy-s5-meter-');
  t.after(() => removeDirRecursive(dir));

  // 1. Inert when opt-in or limit absent.
  assert.deepEqual(installIntegrationSqlMeter({ env: {}, mysqlLib: { createPool: () => ({}) } }), { installed: false, reason: 'OPT_IN_REQUIRED' });
  assert.deepEqual(installIntegrationSqlMeter({ env: { CHATZY_INTEGRATION: '1' }, mysqlLib: { createPool: () => ({}) } }), { installed: false, reason: 'SQL_LIMIT_NOT_SET' });

  // 2. Meter enforces parent + server combined SQL cap and clamps pool connectionLimit <= 8.
  const meterPath = path.join(dir, 'meter.json');
  const parentMeterPath = path.join(dir, 'parent.json');
  const ledgerPath = path.join(dir, 'ledger.json');
  fs.writeFileSync(parentMeterPath, JSON.stringify({ parentQueries: 2 }));
  fs.writeFileSync(ledgerPath, JSON.stringify({ totalQueries: 10 }));

  const seenPoolConfigs = [];
  let driverExecCalls = 0;
  const fakeMysql = {
    createPool(opts) {
      seenPoolConfigs.push(opts);
      const makeConn = () => ({
        async beginTransaction() { driverExecCalls++; },
        async execute() { driverExecCalls++; return [[]]; },
        async query() { driverExecCalls++; return [[]]; },
        async commit() { driverExecCalls++; },
        async rollback() { driverExecCalls++; }
      });
      return {
        async execute() { driverExecCalls++; return [[]]; },
        async query() { driverExecCalls++; return [[]]; },
        async getConnection() { return makeConn(); }
      };
    }
  };

  const meter = installIntegrationSqlMeter({
    env: {
      CHATZY_INTEGRATION: '1',
      CHATZY_INTEGRATION_SQL_LIMIT: '6',
      CHATZY_INTEGRATION_POOL_LIMIT: '4',
      CHATZY_INTEGRATION_METER_PATH: meterPath,
      CHATZY_INTEGRATION_PARENT_METER_PATH: parentMeterPath,
      CHATZY_INTEGRATION_LEDGER_PATH: ledgerPath,
      CHATZY_INTEGRATION_CAMPAIGN_LIMIT: '100'
    },
    mysqlLib: fakeMysql
  });
  assert.equal(meter.installed, true);

  const meteredPool = fakeMysql.createPool({ connectionLimit: 50 });
  assert.equal(seenPoolConfigs[0].connectionLimit, 4);
  await meteredPool.execute('SELECT 1', []);
  const conn = await meteredPool.getConnection();
  await conn.beginTransaction();
  await conn.execute('SELECT 2', []);
  await conn.commit();
  assert.equal(driverExecCalls, 4);
  assert.equal(meter.stats().serverQueries, 4);

  // 2 (parent) + 4 (server) === 6 === limit -> next statement fails BEFORE driver dispatch.
  await assert.rejects(() => meteredPool.execute('SELECT 3', []), { code: 'INTEGRATION_SQL_BUDGET_EXCEEDED' });
  assert.equal(driverExecCalls, 4);

  // 3. liveAuth() enforces workloadLimit while keeping cleanupLimit intact & tracks campaign ledger across runs.
  const makeMockDb = () => ({
    connection: { stream: { encrypted: true, authorized: true } },
    async execute(sql) {
      const s = typeof sql === 'string' ? sql : sql.sql;
      if (s.includes('UNION ALL')) return [[]];
      return [[]];
    },
    async end() {}
  });
  const makeMockSpawn = () => (_exec, args, _opts) => {
    assert.ok(args.includes('--import') && args.includes('src/server.js'));
    const child = new EventEmitter();
    child.exitCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.exitCode = 0; child.emit('exit', 0); };
    process.nextTick(() => child.stdout.write('chatZy API listening at http://127.0.0.1:41999\n'));
    return child;
  };

  assert.equal(DEFAULT_INTEGRATION_LIMITS.workloadQueries, 180);
  assert.equal(DEFAULT_INTEGRATION_LIMITS.cleanupQueries, 80);
  assert.equal(DEFAULT_INTEGRATION_LIMITS.campaignQueries, 1600);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).endsWith('/api/health')) return { status: 200, json: async () => ({ ok: true }) };
    throw new Error('Unexpected fetch URL');
  };
  try {
    const campaignId = 'stage5-test-campaign';
    const h = await liveAuth({
      integrationEnabled: true,
      manifestDirectory: dir,
      workloadLimit: 1,
      cleanupLimit: 10,
      campaignLimit: 10,
      campaignId,
      env: {
        CHATZY_INTEGRATION: '1',
        CHATZY_DISPOSABLE_TEST_DB: '1',
        CHATZY_TEST_DB_TARGET: 'disposable-starter-int.tidb.test',
        CHATZY_TEST_DB_HOST: 'disposable-starter-int.tidb.test',
        CHATZY_TEST_DB_PORT: '4000',
        CHATZY_TEST_DB_USER: 'int_test_user',
        CHATZY_TEST_DB_PASSWORD: 'int-test-password',
        CHATZY_TEST_DB_NAME: 'chatzy',
        CHATZY_TEST_DB_SSL: 'true'
      },
      protectedFiles: protectedFixture,
      freePort: async () => 41999,
      mysql: { createConnection: async () => makeMockDb() },
      spawn: makeMockSpawn()
    });
    const email = await h.account('student1'); // Consumes 1 workload query -> reaches workloadLimit (1).
    assert.ok(email.startsWith('student1@'));
    await assert.rejects(() => h.account('student2'), { code: 'INTEGRATION_SQL_BUDGET_EXCEEDED' });

    // Separate cleanup reserve still allows deleting student1 & clearing manifest!
    await h.cleanup();
    const ledgerAfter = JSON.parse(fs.readFileSync(path.join(dir, `chatzy-integration-ledger-${campaignId}.json`), 'utf8'));
    assert.ok(ledgerAfter.totalQueries >= 3);

    // Exhausted campaign limit blocks new liveAuth setup before DB connect.
    let dbConnected = 0;
    await assert.rejects(
      liveAuth({
        integrationEnabled: true,
        manifestDirectory: dir,
        protectedFiles: protectedFixture,
        campaignLimit: ledgerAfter.totalQueries,
        campaignId,
        env: {
          CHATZY_INTEGRATION: '1',
          CHATZY_DISPOSABLE_TEST_DB: '1',
          CHATZY_TEST_DB_TARGET: 'disposable-starter-int.tidb.test',
          CHATZY_TEST_DB_HOST: 'disposable-starter-int.tidb.test',
          CHATZY_TEST_DB_PORT: '4000',
          CHATZY_TEST_DB_USER: 'int_test_user',
          CHATZY_TEST_DB_PASSWORD: 'int-test-password',
          CHATZY_TEST_DB_NAME: 'chatzy',
          CHATZY_TEST_DB_SSL: 'true'
        },
        mysql: { createConnection: async () => { dbConnected++; return makeMockDb(); } }
      }),
      error => error.code === 'INTEGRATION_CAMPAIGN_BUDGET_EXCEEDED' && dbConnected === 0
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
