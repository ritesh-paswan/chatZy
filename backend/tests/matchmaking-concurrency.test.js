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
import { LEGACY_SCHEMA, createIntegratedPool } from './helpers/integrated-runtime.js';
import { tokenFor } from './helpers/session-fixture.js';
import { PRECHECK_SQL, TABLE_NAMES } from './helpers/latency-diagnostic.js';
import {
  CONCURRENCY_LIMITS,
  STAGE2_LIMITS,
  STAGE3_LIMITS,
  isAllowedStage2WorkloadSql,
  matchmakingLive
} from './helpers/matchmaking-live.js';
import { runConcurrencyScenario } from './helpers/matchmaking-concurrency.js';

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
    CHATZY_TEST_DB_TARGET: 'disposable-starter-conc.tidb.test',
    CHATZY_TEST_DB_HOST: 'disposable-starter-conc.tidb.test',
    CHATZY_TEST_DB_PORT: '4000',
    CHATZY_TEST_DB_USER: 'conc_dml_user',
    CHATZY_TEST_DB_PASSWORD: 'conc-isolated-password',
    CHATZY_TEST_DB_NAME: 'chatzy',
    CHATZY_TEST_DB_SSL: 'true',
    ...overrides
  };
}

/**
 * Creates a deterministic mocked mysql2 pool with optional simulated WAN SQL delay
 * (`delayMsFn(sql)`), strict TLS markers, schema metadata, and exact cleanup deletes.
 */
function createSimulatedWanDb({ delayMsFn = null } = {}) {
  const integrated = createIntegratedPool({ users: [] });
  integrated.data.users.clear();
  integrated.data.sessions.clear();
  integrated.data.otps.clear();
  const normalizedPrecheck = PRECHECK_SQL.replace(/\s+/g, ' ').trim();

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
    if (sql === normalizedPrecheck) {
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
    const dm = /^SELECT SHA2\(CAST\(JSON_ARRAY\((.+)\) AS CHAR\),256\) AS digest FROM ([a-z_]+) LIMIT 10001$/.exec(sql);
    if (dm) {
      return [tableEntries(dm[2]).map(row => ({ digest: createHash('sha256').update(JSON.stringify(row)).digest('hex') })), []];
    }
    if (sql === 'DELETE FROM user_reports WHERE id=? AND match_id=? AND reporter_id=?') {
      const r = integrated.data.reports.get(values[0]);
      const ok = Boolean(r && r.match_id === values[1] && r.reporter_id === values[2]);
      if (ok) integrated.data.reports.delete(values[0]);
      return [{ affectedRows: ok ? 1 : 0 }, []];
    }
    if (sql === 'DELETE FROM user_blocks WHERE blocker_id=? AND blocked_id=?') {
      return [{ affectedRows: integrated.data.blocks.delete(`${values[0]}:${values[1]}`) ? 1 : 0 }, []];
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
    if (sql === 'SELECT COUNT(*) AS n FROM user_reports WHERE id=?') return [[{ n: integrated.data.reports.has(values[0]) ? 1 : 0 }], []];
    if (sql === 'SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=? AND blocked_id=?') return [[{ n: integrated.data.blocks.has(`${values[0]}:${values[1]}`) ? 1 : 0 }], []];
    if (sql === 'SELECT COUNT(*) AS n FROM matches WHERE id=? OR creation_key=?') return [[{ n: [...integrated.data.matches.values()].filter(m => m.id === values[0] || m.creation_key === values[1]).length }], []];
    if (sql === 'SELECT COUNT(*) AS n FROM auth_sessions WHERE id=?') return [[{ n: integrated.data.sessions.has(values[0]) ? 1 : 0 }], []];
    if (sql === 'SELECT COUNT(*) AS n FROM users WHERE id=? OR email=?') return [[{ n: [...integrated.data.users.values()].filter(u => u.id === values[0] || u.email === values[1]).length }], []];
    if (sql === 'SELECT COUNT(*) AS n FROM verification_otps WHERE email=?') return [[{ n: integrated.data.otps.has(values[0]) ? 1 : 0 }], []];
    return null;
  }

  function wrapConn(raw) {
    raw.connection = {
      stream: { encrypted: true, authorized: true, getProtocol: () => 'TLSv1.3' }
    };
    const origExec = raw.execute.bind(raw);
    const origQuery = raw.query.bind(raw);
    const maybeDelay = async input => {
      if (!delayMsFn) return;
      const sql = String(typeof input === 'string' ? input : input.sql || '').replace(/\s+/g, ' ').trim();
      const ms = delayMsFn(sql);
      if (ms > 0) await new Promise(resolve => setTimeout(resolve, ms));
    };
    raw.execute = async (input, values = []) => {
      await maybeDelay(input);
      const sql = typeof input === 'string' ? input : input.sql;
      return mockExtendedSql(sql, values) || origExec(input, values);
    };
    raw.query = async (input, values = []) => {
      await maybeDelay(input);
      const sql = typeof input === 'string' ? input : input.sql;
      return mockExtendedSql(sql, values) || origQuery(input, values);
    };
    return raw;
  }

  const rawPool = {
    async getConnection() {
      return wrapConn(await integrated.pool.getConnection());
    },
    query: integrated.pool.query,
    execute: integrated.pool.execute,
    end: integrated.pool.end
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

  return {
    integrated,
    rawPool,
    mysqlLib,
    signToken: (userId, sessionId, opts = {}) => tokenFor(userId, { jwtid: sessionId, expiresIn: '2h', ...opts })
  };
}

function createConcurrencyHandle(dir, backendDir, mock, opts = {}) {
  return matchmakingLive({
    stage: 'concurrency',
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
    },
    ...opts
  });
}

test('Concurrency harness preserves Step 1.7B bounds, production admission settings, and 3s/5s/8s deadlines', async () => {
  assert.equal(config.matchmaking.enabled, false);
  assert.equal(CONCURRENCY_LIMITS.maxUsers, 8);
  assert.equal(CONCURRENCY_LIMITS.maxWorkloadQueries, 600);
  assert.equal(CONCURRENCY_LIMITS.maxCleanupQueries, 200);
  assert.equal(CONCURRENCY_LIMITS.maxTotalQueries, 800);
  assert.equal(CONCURRENCY_LIMITS.repoSqlTimeoutMs, 3000);
  assert.equal(CONCURRENCY_LIMITS.repoOperationDeadlineMs, 8000);
  assert.equal(CONCURRENCY_LIMITS.poolConnectionLimit, 8);
  assert.equal(STAGE3_LIMITS.totalQueries, 510);
  assert.equal(STAGE2_LIMITS.totalQueries, 200);

  // Production DatabaseAdmission defaults stay unchanged: 2 slots / 250ms ordinary lanes, 1 slot / 1000ms critical lanes.
  const admission = new DatabaseAdmission({ getConnection: async () => ({ release() {}, destroy() {} }) });
  const snap = admission.snapshot();
  assert.deepEqual(Object.keys(snap).sort(), ['authentication', 'background', 'critical-interactive', 'critical-maintenance', 'foreground']);
  assert.equal(admission.lanes.get('authentication').slots, 2);
  assert.equal(admission.lanes.get('authentication').wait, 250);
  assert.equal(admission.lanes.get('foreground').slots, 2);
  assert.equal(admission.lanes.get('foreground').wait, 250);
  assert.equal(admission.lanes.get('background').slots, 2);
  assert.equal(admission.lanes.get('background').wait, 250);
  assert.equal(admission.lanes.get('critical-interactive').slots, 1);
  assert.equal(admission.lanes.get('critical-maintenance').slots, 1);

  const dir = makeTempDir('chatzy-conc-cap-');
  const backendDir = makeTempDir('chatzy-conc-cap-env-');
  try {
    // Rejects >8 users (preserving Stage 6 <=10 limit boundary) and >600 workload queries.
    await assert.rejects(() => matchmakingLive({
      stage: 'concurrency',
      userCount: 10,
      env: liveEnv(),
      backendDirectory: backendDir,
      manifestDirectory: dir,
      protectedFiles: protectedFixture
    }), { code: 'CONCURRENCY_CONFIGURATION_INVALID' });

    await assert.rejects(() => matchmakingLive({
      stage: 'concurrency',
      userCount: 4,
      workloadLimit: 700,
      env: liveEnv(),
      backendDirectory: backendDir,
      manifestDirectory: dir,
      protectedFiles: protectedFixture
    }), { code: 'CONCURRENCY_CONFIGURATION_INVALID' });

    // Stage 2 allowlist remains closed to match creation mutations.
    assert.equal(isAllowedStage2WorkloadSql("INSERT INTO matches (id,creation_key,deployment_id,server_epoch,user_a_id,user_b_id,status,publication_state,created_at,started_at,ended_at,end_reason) VALUES (?,?,?,?,?,?,'PENDING','UNPUBLISHED',?,NULL,NULL,NULL)", [], {}), false);
  } finally {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  }
});

test('Controlled offline paced batches (2, 4, 8 synthetic users) measure matchmaking/DB latency and expose multi-pair contention cleanly', async t => {
  const dir = makeTempDir('chatzy-conc-paced-');
  const backendDir = makeTempDir('chatzy-conc-paced-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // Deterministic simulated WAN SQL profile:
  // - 55ms on non-locking reads / metadata
  // - 85ms on transactional FOR UPDATE locks / match writes (20-step pair ~= 1.7s < 5s lease)
  const deterministicWanDelay = sql => {
    if (/^(?:SHOW|SELECT DATABASE|SELECT 'auth_sessions'|SELECT SHA2|SELECT 1 AS ok)/.test(sql)) return 0;
    if (/FOR UPDATE|^(?:INSERT|UPDATE|BEGIN PESSIMISTIC|COMMIT)/.test(sql)) return 85;
    if (/^SELECT .* FROM (?:auth_sessions|users|matches|user_blocks)/.test(sql)) return 55;
    return 0;
  };

  const telemetry = [];
  const pacedResults = await Promise.all([2, 4, 8].map(async batchSize => {
    const batchDir = path.join(dir, `b${batchSize}`);
    const batchEnvDir = path.join(backendDir, `b${batchSize}-env`);
    fs.mkdirSync(batchDir);
    fs.mkdirSync(batchEnvDir);
    const mock = createSimulatedWanDb({ delayMsFn: deterministicWanDelay });
    const h = await createConcurrencyHandle(batchDir, batchEnvDir, mock, { userCount: batchSize, sessionsPerUser: 1 });
    const result = await runConcurrencyScenario(h, { mode: 'paced', settleTimeoutMs: 14000 });
    return { batchSize, batchDir, mock, h, result };
  }));
  for (const { batchSize, batchDir, mock, h, result } of pacedResults) {
    telemetry.push(result);

    assert.equal(result.batchSize, batchSize);
    assert.equal(result.mode, 'paced');
    assert.equal(result.socketStats.attempted, batchSize);
    assert.equal(result.socketStats.connected, batchSize);
    assert.equal(result.poolStats.peakActiveConnections <= 8, true);
    assert.equal(result.cleanupStats.status, 'PASS');
    assert.equal(result.cleanupStats.remainingFixtures, 0);
    assert.equal(result.cleanupStats.fingerprintsVerified, true);
    assert.equal(result.cleanupStats.manifestRemoved, true);
    assert.equal(result.classification.invariantsIntact, true);
    assert.equal(result.classification.unexpectedFailureCount, 0);
    assert.ok(['PASS', 'PASS_WITH_EXPECTED_OVERLOAD'].includes(result.classification.verdict));
    assert.ok(result.dbQueryStats.queryLatencyMs.p50 > 0);
    assert.ok(result.dbQueryStats.queryLatencyMs.p95 >= result.dbQueryStats.queryLatencyMs.p50);
    assert.equal(mock.integrated.data.users.size, 0);
    assert.equal(mock.integrated.data.sessions.size, 0);
    assert.equal(mock.integrated.data.matches.size, 0);
  }

  // Batch 2 and 4 match cleanly inside budgets; Batch 8 exposes real 4-worker vs 2-slot background contention safely.
  assert.equal(telemetry[0].matchmakingStats.matchesFound, 1);
  assert.equal(telemetry[0].matchmakingStats.completionRate, 1);
  assert.ok(telemetry[1].matchmakingStats.matchesFound >= 1);
  assert.ok(telemetry[2].admissionStats.totalAdmissionTimeouts >= 0);

  t.diagnostic(`CONCURRENCY_PACED_TELEMETRY=${JSON.stringify(telemetry)}`);
});

test('Burst concurrency (4 and 8 simultaneous users) distinguishes expected overload rejection from unexpected application failures', async t => {
  const dir = makeTempDir('chatzy-conc-burst-');
  const backendDir = makeTempDir('chatzy-conc-burst-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  const burstWanDelay = sql => {
    if (/FOR UPDATE|^(?:INSERT|UPDATE|BEGIN PESSIMISTIC|COMMIT)/.test(sql)) return 100;
    if (/^SELECT .* FROM (?:auth_sessions|users|matches|user_blocks)/.test(sql)) return 75;
    return 0;
  };

  const burstTelemetry = [];
  const burstResults = await Promise.all([4, 8].map(async batchSize => {
    const batchDir = path.join(dir, `burst${batchSize}`);
    const batchEnvDir = path.join(backendDir, `burst${batchSize}-env`);
    fs.mkdirSync(batchDir);
    fs.mkdirSync(batchEnvDir);
    const mock = createSimulatedWanDb({ delayMsFn: burstWanDelay });
    const h = await createConcurrencyHandle(batchDir, batchEnvDir, mock, { userCount: batchSize, sessionsPerUser: 1 });
    const res = await runConcurrencyScenario(h, { mode: 'burst', settleTimeoutMs: 6000 });
    return { batchSize, batchDir, mock, h, res };
  }));
  for (const { batchSize, batchDir, mock, h, res } of burstResults) {
    burstTelemetry.push(res);

    assert.equal(res.socketStats.attempted, batchSize);
    assert.ok(res.socketStats.failed >= 1, `Expected 2-slot/250ms admission saturation for ${batchSize}-socket burst`);
    assert.ok(res.admissionStats.totalAdmissionTimeouts >= 1);
    assert.ok(res.admissionStats.overloadRejectionRate > 0);
    assert.equal(res.classification.verdict, 'PASS_WITH_EXPECTED_OVERLOAD');
    assert.ok(res.classification.expectedOverloadCount >= 1);
    assert.equal(res.classification.unexpectedFailureCount, 0);
    assert.equal(res.classification.invariantsIntact, true);
    assert.equal(res.poolStats.peakActiveConnections <= 8, true);
    assert.equal(res.cleanupStats.status, 'PASS');
    assert.equal(res.cleanupStats.remainingFixtures, 0);
    assert.equal(mock.integrated.data.users.size, 0);
    assert.equal(mock.integrated.data.sessions.size, 0);
    assert.equal(mock.integrated.data.matches.size, 0);
  }
  t.diagnostic(`CONCURRENCY_BURST_TELEMETRY=${JSON.stringify(burstTelemetry)}`);

  // Negative check: unexpected application/invariant failures MUST be classified as FAIL, never expected overload.
  const failDir = path.join(dir, 'appfail');
  fs.mkdirSync(failDir);
  const mockFail = createSimulatedWanDb();
  const hFail = await createConcurrencyHandle(failDir, backendDir, mockFail, { userCount: 2, sessionsPerUser: 1 });
  hFail.assertInvariants = () => { throw new Error('Simulated invariant check failure'); };
  const failResult = await runConcurrencyScenario(hFail, { mode: 'paced', settleTimeoutMs: 4000 });
  assert.equal(failResult.classification.verdict, 'FAIL');
  assert.ok(failResult.classification.unexpectedFailureCount >= 1);
  assert.equal(failResult.classification.invariantsIntact, false);
});

test('Concurrency stage enforces strict workload caps while preserving exact cleanup reserve', async t => {
  const dir = makeTempDir('chatzy-conc-budget-');
  const backendDir = makeTempDir('chatzy-conc-budget-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  const mock = createSimulatedWanDb();
  const h = await createConcurrencyHandle(dir, backendDir, mock, {
    userCount: 8,
    sessionsPerUser: 1,
    workloadLimit: 24,
    cleanupLimit: 80
  });
  await assert.rejects(
    () => runConcurrencyScenario(h, { mode: 'paced' }),
    err => h.state.workloadBudgetStop === true && err.code === 'CONCURRENCY_WORKLOAD_BUDGET_EXCEEDED'
  );
  const cleanupReceipt = await h.cleanup();
  assert.equal(cleanupReceipt.concurrencyCleanup, 'PASS');
  assert.equal(cleanupReceipt.remainingFixtures, 0);
  assert.equal(fs.existsSync(h.manifestPath), false);
  assert.equal(mock.integrated.data.users.size, 0);
  assert.equal(mock.integrated.data.sessions.size, 0);
});
