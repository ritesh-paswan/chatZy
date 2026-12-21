import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { foundationLive, isAllowedFoundationWarmupSql } from './helpers/foundation-live.js';
import { foundationStore } from './helpers/foundation-store.js';
import { PRECHECK_SQL, TABLE_NAMES } from './helpers/latency-diagnostic.js';
import { installIntegrationSqlMeter } from './helpers/integration-sql-meter.js';
import { liveAuth, DEFAULT_INTEGRATION_LIMITS } from './helpers/live-auth.js';
import {
  defaultIntegrationStateDirectory,
  assertDedicatedIntegrationDirectory,
  ensureRestrictedIntegrationDirectory,
  verifyWindowsRestrictedAcl,
  getCurrentWindowsPrincipal
} from './helpers/integration-acl.js';
import { execFileSync } from 'node:child_process';
import { resolveIsolatedTestDbConfig } from '../src/test-db-env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirRecursive(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) removeDirRecursive(p);
    else fs.unlinkSync(p);
  }
  fs.rmdirSync(dir);
}

const protectedFixture = {
  backendEnv: 'DB_HOST=protected-dev.tidb.invalid\nDB_USER=protected_root\nDB_PASSWORD=protected_dev_pw\nDB_NAME=chatzy\nDB_SSL=true\n',
  rootEnv: null
};

function disposableEnv(overrides = {}) {
  return {
    CHATZY_DISPOSABLE_TEST_DB: '1',
    CHATZY_TEST_DB_TARGET: 'disposable-starter-gate4.tidb.test',
    CHATZY_TEST_DB_HOST: 'disposable-starter-gate4.tidb.test',
    CHATZY_TEST_DB_PORT: '4000',
    CHATZY_TEST_DB_USER: 'step17b_gate4_user',
    CHATZY_TEST_DB_PASSWORD: 'step17b-gate4-password',
    CHATZY_TEST_DB_NAME: 'chatzy',
    CHATZY_TEST_DB_SSL: 'true',
    ...overrides
  };
}

function createOfflineFoundationMock({ failWarmupOnSecondTls = false, failWarmupExecuteAt = null } = {}) {
  const store = foundationStore();
  store.data.users.clear();
  store.data.sessions.clear();
  const verificationOtps = new Map();
  const queryLog = [];
  const warmupEvents = [];
  let maxConcurrentConnections = 0;
  let activePoolConnections = 0;
  let connSeq = 0;
  let rawPoolEnded = false;
  let executeCounter = 0;

  const tlsStream = { encrypted: true, authorized: true, closed: false, getProtocol: () => 'TLSv1.3', destroy() { this.closed = true; } };
  const badTlsStream = { encrypted: false, authorized: false, closed: false, destroy() { this.closed = true; } };

  const tableRows = name => {
    if (name === 'users') return [...store.data.users.values()];
    if (name === 'verification_otps') return [...verificationOtps.values()];
    if (name === 'auth_sessions') return [...store.data.sessions.values()];
    if (name === 'matches') return [...store.data.matches.values()];
    if (name === 'user_blocks') return [...store.data.blocks.values()];
    if (name === 'user_reports') return [...store.data.reports.values()];
    return [];
  };

  const columnsMap = {
    users: ['id', 'email', 'display_name', 'college_domain', 'email_verified', 'adult_attested', 'status', 'created_at'],
    verification_otps: ['email', 'display_name', 'otp_hash', 'expires_at', 'attempts', 'sent_count', 'sent_window_started_at', 'last_sent_at'],
    auth_sessions: ['id', 'user_id', 'created_at', 'expires_at', 'revoked_at'],
    matches: ['id', 'creation_key', 'deployment_id', 'server_epoch', 'user_a_id', 'user_b_id', 'status', 'publication_state', 'created_at', 'started_at', 'ended_at', 'end_reason'],
    user_blocks: ['blocker_id', 'blocked_id', 'created_at'],
    user_reports: ['id', 'match_id', 'reporter_id', 'subject_id', 'category', 'status', 'created_at', 'reviewed_at', 'reviewed_by', 'resolution', 'review_version', 'last_review_key']
  };

  function wrapConn(baseConn, connId, stream, trackConcurrency = false) {
    let closed = false;
    return {
      connection: { stream },
      async query(input, values = []) {
        const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        queryLog.push({ connId, mode: 'query', sql });
        if (sql === PRECHECK_SQL.replace(/\s+/g, ' ').trim()) {
          return [TABLE_NAMES.map(name => ({ name, has_rows: tableRows(name).length > 0 ? 1 : 0 }))];
        }
        const colMatch = /^SHOW COLUMNS FROM ([a-z_]+)$/.exec(sql);
        if (colMatch) return [columnsMap[colMatch[1]].map(Field => ({ Field }))];
        const ddlMatch = /^SHOW CREATE TABLE ([a-z_]+)$/.exec(sql);
        if (ddlMatch) return [[{ 'Create Table': `CREATE TABLE ${ddlMatch[1]}` }]];
        const snapMatch = /^SELECT SHA2\(CAST\(JSON_ARRAY\(.+\) AS CHAR\),256\) AS digest FROM ([a-z_]+) LIMIT 10001$/.exec(sql);
        if (snapMatch) {
          return [tableRows(snapMatch[1]).map(row => ({ digest: createHash('sha256').update(JSON.stringify(row)).digest('hex') }))];
        }
        warmupEvents.push({ connId, mode: 'query', sql });
        return baseConn.query(input, values);
      },
      async execute(input, values = []) {
        const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        queryLog.push({ connId, mode: 'execute', sql });
        if (sql.startsWith('INSERT INTO users ')) {
          store.data.users.set(values[0], { id: values[0], email: values[1], college_domain: values[3], status: 'active', email_verified: 1, adult_attested: 1 });
          return [{ affectedRows: 1 }];
        }
        if (sql.startsWith('INSERT INTO auth_sessions ')) {
          store.data.sessions.set(values[0], { id: values[0], user_id: values[1], created_at: values[2], expires_at: values[3], revoked_at: null });
          return [{ affectedRows: 1 }];
        }
        if (sql.startsWith('DELETE FROM verification_otps WHERE email=?')) return [{ affectedRows: verificationOtps.delete(values[0]) ? 1 : 0 }];
        if (sql.startsWith('DELETE FROM matches WHERE id=? AND creation_key=? AND deployment_id=?')) {
          const r = store.data.matches.get(values[0]);
          const ok = r && r.creation_key === values[1] && r.deployment_id === values[2];
          if (ok) store.data.matches.delete(values[0]);
          return [{ affectedRows: ok ? 1 : 0 }];
        }
        if (sql.startsWith('DELETE FROM auth_sessions WHERE id=? AND user_id=?')) {
          const r = store.data.sessions.get(values[0]);
          const ok = r && r.user_id === values[1];
          if (ok) store.data.sessions.delete(values[0]);
          return [{ affectedRows: ok ? 1 : 0 }];
        }
        if (sql.startsWith('DELETE FROM users WHERE id=? AND email=? AND college_domain=?')) {
          const r = store.data.users.get(values[0]);
          const ok = r && r.email === values[1] && r.college_domain === values[2];
          if (ok) store.data.users.delete(values[0]);
          return [{ affectedRows: ok ? 1 : 0 }];
        }
        if (sql.startsWith('SELECT COUNT(*) AS n FROM user_reports WHERE id=?')) return [[{ n: store.data.reports.has(values[0]) ? 1 : 0 }]];
        if (sql.startsWith('SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=? AND blocked_id=?')) return [[{ n: store.data.blocks.has(`${values[0]}:${values[1]}`) ? 1 : 0 }]];
        if (sql.startsWith('SELECT COUNT(*) AS n FROM matches WHERE id=? OR creation_key=?')) return [[{ n: [...store.data.matches.values()].filter(m => m.id === values[0] || m.creation_key === values[1]).length }]];
        if (sql.startsWith('SELECT COUNT(*) AS n FROM auth_sessions WHERE id=?')) return [[{ n: store.data.sessions.has(values[0]) ? 1 : 0 }]];
        if (sql.startsWith('SELECT COUNT(*) AS n FROM users WHERE id=? OR email=?')) return [[{ n: [...store.data.users.values()].filter(u => u.id === values[0] || u.email === values[1]).length }]];
        if (sql.startsWith('SELECT COUNT(*) AS n FROM verification_otps WHERE email=?')) return [[{ n: verificationOtps.has(values[0]) ? 1 : 0 }]];
        executeCounter++;
        if (failWarmupExecuteAt !== null && executeCounter === failWarmupExecuteAt) {
          throw Object.assign(new Error('Simulated warmup execute failure'), { code: 'ER_LOCK_WAIT_TIMEOUT' });
        }
        warmupEvents.push({ connId, mode: 'execute', sql });
        return baseConn.execute(input, values);
      },
      release() {
        if (!closed) { closed = true; if (trackConcurrency) activePoolConnections--; }
        baseConn.release();
      },
      destroy() {
        if (!closed) { closed = true; if (trackConcurrency) activePoolConnections--; }
        stream.destroyed = true;
        baseConn.destroy();
      }
    };
  }

  return {
    store,
    queryLog,
    warmupEvents,
    stats: () => ({ maxConcurrentConnections, activePoolConnections, rawPoolEnded }),
    verifiedConnection: async (db, { targetProof } = {}) => {
      assert.equal(db.database, 'chatzy');
      assert.ok(targetProof);
      return {
        tlsProtocol: 'TLSv1.3',
        connection: wrapConn({ async query() { return [[]]; }, release() {}, destroy() {} }, 'verify', tlsStream)
      };
    },
    inspectDatabase: async (_conn, { requireEmpty = false } = {}) => ({
      existing: ['matches', 'user_blocks', 'user_reports'],
      legacy: {
        users: { hasRows: requireEmpty && store.data.users.size > 0 },
        verification_otps: { hasRows: false },
        auth_sessions: { hasRows: requireEmpty && store.data.sessions.size > 0 }
      }
    }),
    rawPool: {
      async getConnection() {
        const id = ++connSeq;
        activePoolConnections++;
        if (activePoolConnections > maxConcurrentConnections) maxConcurrentConnections = activePoolConnections;
        const base = await store.pool.getConnection();
        // Connections 1..8 belong to user/session inserts; 9 and 10 are the two concurrent warmup connections.
        const useBadTls = failWarmupOnSecondTls && id === 10;
        return wrapConn(base, `C${id}`, useBadTls ? badTlsStream : tlsStream, true);
      },
      async end() { rawPoolEnded = true; }
    }
  };
}

test('Task 1 (B1a): foundationLive prepared-statement allowlist accepts safe warmup SQL and rejects DML/DDL/foreign IDs', () => {
  const userA = randomUUID();
  const userB = randomUUID();
  const sessionA = randomUUID();
  const probeId = randomUUID();
  const probeReport = randomUUID();
  const scope = randomUUID();
  const context = {
    users: [{ id: userA }, { id: userB }],
    sessions: [{ id: sessionA }],
    probeIds: [probeId, probeReport],
    deploymentId: scope
  };

  assert.equal(isAllowedFoundationWarmupSql('BEGIN PESSIMISTIC', { ...context, values: [] }), true);
  assert.equal(isAllowedFoundationWarmupSql('ROLLBACK', { ...context, values: [] }), true);
  assert.equal(isAllowedFoundationWarmupSql('SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE', { ...context, values: [userA] }), true);
  assert.equal(isAllowedFoundationWarmupSql('SELECT SUM(created_at>?) AS recent,COUNT(*) AS daily FROM user_reports WHERE reporter_id=? AND created_at>?', { ...context, values: [1000, userA, 500] }), true);
  assert.equal(isAllowedFoundationWarmupSql('SELECT * FROM user_reports WHERE id=? AND match_id=? FOR UPDATE', { ...context, values: [probeReport, probeId] }), true);

  // Reject DML, DDL, COMMIT, multi-statement, comments, and unowned identifiers.
  assert.equal(isAllowedFoundationWarmupSql('COMMIT', { ...context, values: [] }), false);
  assert.equal(isAllowedFoundationWarmupSql('INSERT INTO users (id) VALUES (?)', { ...context, values: [userA] }), false);
  assert.equal(isAllowedFoundationWarmupSql('DELETE FROM users WHERE id=?', { ...context, values: [userA] }), false);
  assert.equal(isAllowedFoundationWarmupSql('DROP TABLE matches', { ...context, values: [] }), false);
  assert.equal(isAllowedFoundationWarmupSql('SELECT 1 AS ok; DROP TABLE users', { ...context, values: [] }), false);
  assert.equal(isAllowedFoundationWarmupSql('SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE', { ...context, values: [randomUUID()] }), false);
  assert.equal(isAllowedFoundationWarmupSql('SELECT * FROM matches WHERE id=? AND deployment_id=?', { ...context, values: [probeId, randomUUID()] }), false);
});

test('Task 1 (B1a): foundationLive warms 2 concurrent connections with rolled-back execute statements inside reserved budgets', async () => {
  const dir = makeTempDir('chatzy-gate4-warmup-');
  const mock = createOfflineFoundationMock();
  try {
    const h = await foundationLive({
      env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
      backendDirectory: backendDir,
      manifestDirectory: dir,
      protectedFiles: protectedFixture,
      verifiedConnection: mock.verifiedConnection,
      inspectDatabase: mock.inspectDatabase,
      rawPool: mock.rawPool,
      observeEventLoop: false
    });
    try {
      // Exactly 2 distinct concurrent connections held simultaneously during warmup.
      assert.equal(mock.stats().maxConcurrentConnections >= 2, true);
      assert.equal(h.state.warmup, false);
      assert.equal(h.state.warmupQueries, 30);
      assert.equal(h.state.workloadQueries, 8);
      assert.equal(h.state.queries, 38);
      assert.equal(mock.warmupEvents.filter(e => e.mode === 'execute').length, 26);
      assert.equal(mock.warmupEvents.filter(e => e.sql === 'BEGIN PESSIMISTIC').length, 2);
      assert.equal(mock.warmupEvents.filter(e => e.sql === 'ROLLBACK').length, 2);
      assert.equal(mock.warmupEvents.some(e => /\b(?:COMMIT|INSERT|DELETE|DROP|ALTER)\b/i.test(e.sql) || /(?<!FOR )\bUPDATE\b/i.test(e.sql)), false);

      // Production 3s / 5s / 8s repository deadlines remain strictly unchanged.
      await h.create();
      assert.equal(h.state.workloadQueries, 18);
    } finally {
      await h.cleanup();
    }

    assert.equal(mock.stats().rawPoolEnded, true);
    assert.equal(mock.stats().activePoolConnections, 0);
    assert.equal(mock.store.data.users.size, 0);
    assert.equal(mock.store.data.sessions.size, 0);
    assert.equal(mock.store.data.matches.size, 0);
    assert.equal(fs.existsSync(h.manifestPath), false);

    // Flush receipt includes warmupQueries separately from workloadQueries and cleanupQueries.
    const evidenceFile = fs.readdirSync(dir).find(f => /^chatzy-foundation-evidence-.*\.json$/.test(f) && !f.endsWith('-flush.json'));
    const evidence = JSON.parse(fs.readFileSync(path.join(dir, evidenceFile), 'utf8'));
    assert.equal(evidence.warmupQueries, 30);
    assert.equal(evidence.workloadQueries, 18);
    assert.equal(evidence.cleanupQueries, h.state.cleanupQueries);
    assert.equal(evidence.queries, 30 + 18 + h.state.cleanupQueries);
    assert.equal(evidence.sqlOperationBudgetMs, 3000);
    assert.equal(evidence.transactionBudgetMs, 8000);
  } finally {
    removeDirRecursive(dir);
  }
});

test('Task 1 (B1a): warmup honors protected target, strict TLS, mid-warmup query errors, and cleanup reserve protection', async () => {
  const dirBadTls = makeTempDir('chatzy-gate4-bad-tls-');
  const mockBadTls = createOfflineFoundationMock({ failWarmupOnSecondTls: true });
  try {
    await assert.rejects(
      foundationLive({
        env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
        backendDirectory: backendDir,
        manifestDirectory: dirBadTls,
        protectedFiles: protectedFixture,
        verifiedConnection: mockBadTls.verifiedConnection,
        inspectDatabase: mockBadTls.inspectDatabase,
        rawPool: mockBadTls.rawPool,
        observeEventLoop: false
      }),
      { code: 'FIXTURE_WARMUP_FAILED' }
    );
    assert.equal(mockBadTls.stats().rawPoolEnded, true);
    assert.equal(mockBadTls.store.data.users.size, 0);
    assert.deepEqual(fs.readdirSync(dirBadTls).filter(f => f.includes('fixtures')), []);
  } finally {
    removeDirRecursive(dirBadTls);
  }

  // Simulated warmup execute error rolls back cleanly, cleans 4 seeded users, and removes manifest.
  const dirErr = makeTempDir('chatzy-gate4-warmup-err-');
  const mockErr = createOfflineFoundationMock({ failWarmupExecuteAt: 3 });
  try {
    await assert.rejects(
      foundationLive({
        env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
        backendDirectory: backendDir,
        manifestDirectory: dirErr,
        protectedFiles: protectedFixture,
        verifiedConnection: mockErr.verifiedConnection,
        inspectDatabase: mockErr.inspectDatabase,
        rawPool: mockErr.rawPool,
        observeEventLoop: false
      }),
      { code: 'FIXTURE_WARMUP_FAILED' }
    );
    assert.equal(mockErr.stats().rawPoolEnded, true);
    assert.equal(mockErr.store.data.users.size, 0);
    assert.equal(mockErr.store.data.sessions.size, 0);
    assert.deepEqual(fs.readdirSync(dirErr).filter(f => f.includes('fixtures')), []);
  } finally {
    removeDirRecursive(dirErr);
  }

  // Warmup + workload never consumes the cleanup reserve (workload stops at totalLimit - cleanupLimit).
  const dirReserve = makeTempDir('chatzy-gate4-warmup-reserve-');
  const mockReserve = createOfflineFoundationMock();
  try {
    const h = await foundationLive({
      env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
      backendDirectory: backendDir,
      manifestDirectory: dirReserve,
      protectedFiles: protectedFixture,
      verifiedConnection: mockReserve.verifiedConnection,
      inspectDatabase: mockReserve.inspectDatabase,
      rawPool: mockReserve.rawPool,
      observeEventLoop: false,
      workloadLimit: 80,
      warmupLimit: 32,
      cleanupLimit: 80
    });
    assert.equal(h.state.warmupQueries, 30);
    await assert.rejects(async () => {
      for (let i = 0; i < 60; i++) await h.repository.getMatch(randomUUID());
    }, { code: 'SERVICE_UNAVAILABLE' });
    // Pre-cleanup SQL stops strictly at totalLimit - cleanupLimit (= 80), never touching the 80 cleanup reserve.
    assert.equal(h.state.warmupQueries + h.state.workloadQueries, 80);
    await h.cleanup();
    assert.equal(h.state.cleanupQueries > 0 && h.state.cleanupQueries <= 80, true);
    assert.equal(fs.existsSync(h.manifestPath), false);
  } finally {
    removeDirRecursive(dirReserve);
  }
});

test('Task 2 (B1b): auth-flow.test.js and browser.js match updated App.jsx selectors cleanly', () => {
  const authFlowSrc = fs.readFileSync(path.join(backendDir, 'tests/integration/auth-flow.test.js'), 'utf8');
  const browserSrc = fs.readFileSync(path.join(backendDir, 'tests/helpers/browser.js'), 'utf8');
  const appSrc = fs.readFileSync(path.resolve(backendDir, '../frontend/src/App.jsx'), 'utf8');

  assert.equal(authFlowSrc.includes('.login-card h2'), false);
  assert.equal(authFlowSrc.includes('.login-card .primary-button'), false);
  assert.equal(authFlowSrc.includes(': connected'), false);

  assert.match(authFlowSrc, /document\.querySelector\("\.matchmaking-account-card h2"\)\?\.textContent === "You\\'re connected\."/);
  assert.match(authFlowSrc, /document\.querySelector\("\.socket-row"\)\?\.textContent\.trim\(\)\.endsWith\(": phase 0 · disabled"\) === true/);
  assert.match(authFlowSrc, /document\.querySelector\("\.matchmaking-card"\)\?\.dataset\.screen === "disabled"/);
  assert.match(authFlowSrc, /document\.querySelector\("\.matchmaking-account-card \.matchmaking-signout-btn"\)\.click\(\)/);
  assert.match(appSrc, /matchmaking-account-card/);
  assert.match(appSrc, /matchmaking-signout-btn/);
  assert.match(appSrc, /phase 0 · disabled/);

  // Verify browser helper reload guard recognizes .matchmaking-account-card in addition to .hero-join / .login-card.
  assert.match(browserSrc, /document\.querySelector\("\.hero-join"\) \|\| document\.querySelector\("\.login-card"\) \|\| document\.querySelector\("\.matchmaking-account-card"\)/);
  assert.match(browserSrc, /!document\.querySelector\("\[role=dialog\]"\) && !document\.querySelector\("\.matchmaking-account-card"\)/);
});

test('Task 3 (B1c): liveAuth and integration-sql-meter fail closed on missing/invalid campaign IDs, missing ledger paths, and corrupted counters', async () => {
  const dir = makeTempDir('chatzy-gate4-campaign-fail-');
  let dbCalls = 0;
  try {
    const baseOpts = {
      integrationEnabled: true,
      manifestDirectory: dir,
      protectedFiles: protectedFixture,
      mysql: {
        createConnection: async () => {
          dbCalls++;
          throw new Error('Should not connect');
        }
      }
    };

    // Missing or blank CHATZY_INTEGRATION_CAMPAIGN_ID -> INTEGRATION_CAMPAIGN_REQUIRED before DB connect.
    for (const badId of [undefined, '']) {
      await assert.rejects(
        liveAuth({ ...baseOpts, env: disposableEnv({ CHATZY_INTEGRATION: '1', ...(badId === undefined ? {} : { CHATZY_INTEGRATION_CAMPAIGN_ID: badId }) }) }),
        { code: 'INTEGRATION_CAMPAIGN_REQUIRED' }
      );
    }

    // Invalid campaign ID formats -> INTEGRATION_CONFIGURATION_INVALID before DB connect.
    for (const badId of ['../escape', '-leading-dash', '_underscore', 'has spaces', 'a'.repeat(65), 'bad.dot']) {
      await assert.rejects(
        liveAuth({ ...baseOpts, env: disposableEnv({ CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_CAMPAIGN_ID: badId }) }),
        { code: 'INTEGRATION_CONFIGURATION_INVALID' }
      );
    }

    // Ledger outside manifestDirectory fails closed.
    await assert.rejects(
      liveAuth({
        ...baseOpts,
        ledgerPath: path.join(os.tmpdir(), 'outside-ledger.json'),
        env: disposableEnv({ CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_CAMPAIGN_ID: 'valid-id' })
      }),
      { code: 'INTEGRATION_CONFIGURATION_INVALID' }
    );

    // Corrupted JSON ledger fails closed rather than resetting cumulative counter to 0.
    const corruptId = 'corrupt-ledger-run';
    fs.writeFileSync(path.join(dir, `chatzy-integration-ledger-${corruptId}.json`), '{not-valid-json');
    await assert.rejects(
      liveAuth({ ...baseOpts, env: disposableEnv({ CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_CAMPAIGN_ID: corruptId }) }),
      { code: 'INTEGRATION_ACCOUNTING_CORRUPTED' }
    );

    // Mismatched campaignId inside ledger file fails closed.
    const mismatchId = 'mismatch-ledger-run';
    fs.writeFileSync(path.join(dir, `chatzy-integration-ledger-${mismatchId}.json`), JSON.stringify({ campaignId: 'other-campaign', totalQueries: 5 }));
    await assert.rejects(
      liveAuth({ ...baseOpts, env: disposableEnv({ CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_CAMPAIGN_ID: mismatchId }) }),
      { code: 'INTEGRATION_ACCOUNTING_CORRUPTED' }
    );

    assert.equal(dbCalls, 0);

    // installIntegrationSqlMeter requires ledgerPath, meterPath, parentMeterPath, and valid numeric caps when activated.
    assert.throws(
      () => installIntegrationSqlMeter({ env: { CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_SQL_LIMIT: '180' }, mysqlLib: { createPool: () => ({}) } }),
      { code: 'INTEGRATION_CONFIGURATION_INVALID' }
    );
    assert.throws(
      () => installIntegrationSqlMeter({ env: { CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_SQL_LIMIT: 'abc', CHATZY_INTEGRATION_LEDGER_PATH: 'a', CHATZY_INTEGRATION_METER_PATH: 'b', CHATZY_INTEGRATION_PARENT_METER_PATH: 'c' }, mysqlLib: { createPool: () => ({}) } }),
      { code: 'INTEGRATION_CONFIGURATION_INVALID' }
    );
    assert.throws(
      () => installIntegrationSqlMeter({ env: { CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_SQL_LIMIT: '180', CHATZY_INTEGRATION_CAMPAIGN_LIMIT: '0', CHATZY_INTEGRATION_LEDGER_PATH: 'a', CHATZY_INTEGRATION_METER_PATH: 'b', CHATZY_INTEGRATION_PARENT_METER_PATH: 'c' }, mysqlLib: { createPool: () => ({}) } }),
      { code: 'INTEGRATION_CONFIGURATION_INVALID' }
    );
    const badParent = path.join(dir, 'corrupt-parent.json');
    fs.writeFileSync(badParent, JSON.stringify({ parentQueries: -1 }));
    assert.throws(
      () => installIntegrationSqlMeter({ env: { CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_SQL_LIMIT: '180', CHATZY_INTEGRATION_LEDGER_PATH: path.join(dir, 'ok-ledger.json'), CHATZY_INTEGRATION_METER_PATH: path.join(dir, 'ok-meter.json'), CHATZY_INTEGRATION_PARENT_METER_PATH: badParent }, mysqlLib: { createPool: () => ({}) } }),
      { code: 'INTEGRATION_ACCOUNTING_CORRUPTED' }
    );
  } finally {
    removeDirRecursive(dir);
  }
});

test('Task 3 (B1c): enforces 1,600 cumulative campaign ceiling + 80 cleanup reserve across 13 sequential harnesses and cannot bypass on failures', async () => {
  const dir = makeTempDir('chatzy-gate4-campaign-13-');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).endsWith('/api/health')) return { status: 200, json: async () => ({ ok: true }) };
    throw new Error('Unexpected fetch');
  };

  const makeMockDb = ({ failCleanupAt = null } = {}) => {
    let cleanupCalls = 0;
    return {
      connection: { stream: { encrypted: true, authorized: true } },
      async execute(input) {
        const sql = typeof input === 'string' ? input : input.sql;
        if (sql.startsWith('DELETE ') || sql.startsWith('SELECT email FROM users WHERE email=?')) {
          cleanupCalls++;
          if (failCleanupAt !== null && cleanupCalls === failCleanupAt) {
            throw Object.assign(new Error('Simulated cleanup SQL error'), { code: 'ETIMEDOUT' });
          }
        }
        return [[]];
      },
      async query() { return [[]]; },
      async end() {}
    };
  };

  const makeMockSpawn = ({ startupQueries = 2, healthy = true } = {}) => (_exec, _args, opts) => {
    // Write simulated child startup SQL queries through the real meter file using opts.env paths.
    if (startupQueries > 0) {
      fs.writeFileSync(opts.env.CHATZY_INTEGRATION_METER_PATH, JSON.stringify({ serverQueries: startupQueries }), { mode: 0o600 });
    }
    const child = new EventEmitter();
    child.exitCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.exitCode = 0; child.emit('exit', 0); };
    if (healthy) {
      process.nextTick(() => child.stdout.write('chatZy API listening at http://127.0.0.1:41998\n'));
    } else {
      child.exitCode = 1;
      process.nextTick(() => child.emit('exit', 1));
    }
    return child;
  };

  try {
    const campaignId = 'gate4-13-harness-run';
    let expectedTotal = 0;
    for (let i = 1; i <= 13; i++) {
      const h = await liveAuth({
        integrationEnabled: true,
        manifestDirectory: dir,
        protectedFiles: protectedFixture,
        env: disposableEnv({ CHATZY_INTEGRATION: '1', DOTENV_CONFIG_PATH: '', CHATZY_INTEGRATION_CAMPAIGN_ID: campaignId }),
        freePort: async () => 41998,
        mysql: { createConnection: async () => makeMockDb() },
        spawn: makeMockSpawn({ startupQueries: 2 })
      });
      assert.equal(h.stats().limits.workloadQueries, 180);
      assert.equal(h.stats().limits.cleanupQueries, 80);
      assert.equal(h.stats().limits.campaignQueries, 1600);
      await h.account(`student${i}`);
      // Exercise db.query to prove it is metered alongside db.execute.
      await h.db.query('SELECT 1');
      expectedTotal += 2 + 2 + 3; // 2 startup server + 2 parent + 3 cleanup (DELETE otp, SELECT users, verify UNION)
      await h.cleanup();
    }

    const ledgerPath = path.join(dir, `chatzy-integration-ledger-${campaignId}.json`);
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger.campaignId, campaignId);
    assert.equal(ledger.campaignLimit, DEFAULT_INTEGRATION_LIMITS.campaignQueries);
    assert.equal(ledger.runs, 13);
    assert.equal(ledger.totalQueries, expectedTotal);

    // Exhaust campaign limit (1600) cleanly while preserving the 80-query cleanup reserve on active finishing harness.
    const capCampaign = 'gate4-cap-reserve';
    const capLedgerPath = path.join(dir, `chatzy-integration-ledger-${capCampaign}.json`);
    fs.writeFileSync(capLedgerPath, JSON.stringify({ campaignId: capCampaign, campaignLimit: 1600, totalQueries: 1598, workloadQueries: 1598, cleanupQueries: 0, runs: 12 }), { mode: 0o600 });

    const hCap = await liveAuth({
      integrationEnabled: true,
      manifestDirectory: dir,
      protectedFiles: protectedFixture,
      env: disposableEnv({ CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_CAMPAIGN_ID: capCampaign }),
      freePort: async () => 41998,
      mysql: { createConnection: async () => makeMockDb() },
      spawn: makeMockSpawn({ startupQueries: 0 })
    });
    await hCap.account('within-limit'); // 1598 + 1 = 1599 (< 1600)
    await hCap.db.query('SELECT 1'); // 1599 + 1 = 1600 -> succeeds and reaches exact 1600 cap
    await assert.rejects(() => hCap.account('over-limit'), { code: 'INTEGRATION_CAMPAIGN_BUDGET_EXCEEDED' });
    await hCap.cleanup(); // Reserved 80 cleanup limit completes despite 1600 cap reached!
    const capLedgerAfter = JSON.parse(fs.readFileSync(capLedgerPath, 'utf8'));
    assert.equal(capLedgerAfter.totalQueries > 1600, true);
    assert.equal(capLedgerAfter.runs, 13);

    // Next harness rejects before opening any DB connection!
    let nextDbCalls = 0;
    await assert.rejects(
      liveAuth({
        integrationEnabled: true,
        manifestDirectory: dir,
        protectedFiles: protectedFixture,
        env: disposableEnv({ CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_CAMPAIGN_ID: capCampaign }),
        mysql: { createConnection: async () => { nextDbCalls++; return makeMockDb(); } }
      }),
      { code: 'INTEGRATION_CAMPAIGN_BUDGET_EXCEEDED' }
    );
    assert.equal(nextDbCalls, 0);

    // Failed setup (child crashes after executing 2 server SQL) & failed cleanup mid-delete MUST still persist into campaign ledger.
    const failCampaign = 'gate4-failure-accounting';
    const failLedgerPath = path.join(dir, `chatzy-integration-ledger-${failCampaign}.json`);
    await assert.rejects(
      liveAuth({
        integrationEnabled: true,
        manifestDirectory: dir,
        protectedFiles: protectedFixture,
        env: disposableEnv({ CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_CAMPAIGN_ID: failCampaign }),
        freePort: async () => 41998,
        mysql: { createConnection: async () => makeMockDb() },
        spawn: makeMockSpawn({ startupQueries: 2, healthy: false })
      }),
      { code: 'SETUP_FAILED' }
    );
    const afterSetupFail = JSON.parse(fs.readFileSync(failLedgerPath, 'utf8'));
    assert.equal(afterSetupFail.totalQueries, 2);

    const hCleanFail = await liveAuth({
      integrationEnabled: true,
      manifestDirectory: dir,
      protectedFiles: protectedFixture,
      env: disposableEnv({ CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_CAMPAIGN_ID: failCampaign }),
      freePort: async () => 41998,
      mysql: { createConnection: async () => makeMockDb({ failCleanupAt: 2 }) },
      spawn: makeMockSpawn({ startupQueries: 2 })
    });
    await hCleanFail.account('cleanup-fail');
    await assert.rejects(hCleanFail.cleanup(), /Fixture cleanup is incomplete/);
    const afterCleanFail = JSON.parse(fs.readFileSync(failLedgerPath, 'utf8'));
    assert.equal(afterCleanFail.totalQueries > afterSetupFail.totalQueries, true);
    assert.equal(afterCleanFail.runs, 2);
  } finally {
    globalThis.fetch = origFetch;
    removeDirRecursive(dir);
  }
});

test('Gate 4 ACL hardening: enforces dedicated restricted temporary directory via icacls for ledger, parent meter, child meter, and fixture manifest', async () => {
  const defaultDir = defaultIntegrationStateDirectory();
  assert.notEqual(defaultDir.toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
  assert.equal(path.basename(defaultDir), 'chatzy-integration-state');

  // Rejects raw shared os.tmpdir() and separate credential store paths fail-closed.
  let dbCalls = 0;
  await assert.rejects(
    liveAuth({
      integrationEnabled: true,
      manifestDirectory: os.tmpdir(),
      protectedFiles: protectedFixture,
      env: disposableEnv({ CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_CAMPAIGN_ID: 'acl-reject-tmp' }),
      mysql: { createConnection: async () => { dbCalls++; return {}; } }
    }),
    { code: 'INTEGRATION_CONFIGURATION_INVALID' }
  );
  if (process.env.LOCALAPPDATA) {
    assert.throws(
      () => assertDedicatedIntegrationDirectory(path.join(process.env.LOCALAPPDATA, 'chatzy-stage1-isolated')),
      { code: 'INTEGRATION_CONFIGURATION_INVALID' }
    );
  }
  assert.throws(
    () => installIntegrationSqlMeter({
      env: {
        CHATZY_INTEGRATION: '1',
        CHATZY_INTEGRATION_SQL_LIMIT: '180',
        CHATZY_INTEGRATION_LEDGER_PATH: path.join(os.tmpdir(), 'ledger.json'),
        CHATZY_INTEGRATION_METER_PATH: path.join(os.tmpdir(), 'meter.json'),
        CHATZY_INTEGRATION_PARENT_METER_PATH: path.join(os.tmpdir(), 'parent.json')
      },
      mysqlLib: { createPool: () => ({}) }
    }),
    { code: 'INTEGRATION_CONFIGURATION_INVALID' }
  );

  // Rejects cross-directory meter/ledger placement.
  const dirA = makeTempDir('chatzy-gate4-acl-a-');
  const dirB = makeTempDir('chatzy-gate4-acl-b-');
  try {
    assert.throws(
      () => installIntegrationSqlMeter({
        env: {
          CHATZY_INTEGRATION: '1',
          CHATZY_INTEGRATION_SQL_LIMIT: '180',
          CHATZY_INTEGRATION_LEDGER_PATH: path.join(dirA, 'ledger.json'),
          CHATZY_INTEGRATION_METER_PATH: path.join(dirB, 'meter.json'),
          CHATZY_INTEGRATION_PARENT_METER_PATH: path.join(dirB, 'parent.json')
        },
        mysqlLib: { createPool: () => ({}) }
      }),
      { code: 'INTEGRATION_CONFIGURATION_INVALID' }
    );
  } finally {
    removeDirRecursive(dirA);
    removeDirRecursive(dirB);
  }

  // Fails closed on synthetic icacls outputs containing unrelated principals (e.g., CodexSandboxUsers / Users / Everyone) even when mode: 0o600 is used.
  const probeDir = makeTempDir('chatzy-gate4-acl-probe-');
  try {
    ensureRestrictedIntegrationDirectory(probeDir);
    const probeFile = path.join(probeDir, 'mode600-not-trusted.json');
    fs.writeFileSync(probeFile, JSON.stringify({ test: true }), { mode: 0o600 });
    const fakeOwner = { account: 'TESTHOST\\OwnerUser', sid: 'S-1-5-21-1-2-3-1001' };
    assert.throws(
      () => verifyWindowsRestrictedAcl(probeFile, {
        isDirectory: false,
        principal: fakeOwner,
        platform: 'win32',
        execFileSyncFn: () =>
          `${probeFile} TESTHOST\\OwnerUser:(I)(F)\n` +
          `                                          TESTHOST\\CodexSandboxUsers:(I)(M)\n\n` +
          'Successfully processed 1 files; Failed processing 0 files\r\n'
      }),
      { code: 'INTEGRATION_ACL_VERIFICATION_FAILED' }
    );
    assert.throws(
      () => verifyWindowsRestrictedAcl(probeFile, {
        isDirectory: false,
        principal: fakeOwner,
        platform: 'win32',
        execFileSyncFn: () =>
          `${probeFile} BUILTIN\\Users:(I)(RX)\n\nSuccessfully processed 1 files; Failed processing 0 files\r\n`
      }),
      { code: 'INTEGRATION_ACL_VERIFICATION_FAILED' }
    );
    assert.throws(
      () => verifyWindowsRestrictedAcl(probeDir, {
        isDirectory: true,
        principal: fakeOwner,
        platform: 'win32',
        execFileSyncFn: () =>
          `${probeDir} TESTHOST\\OwnerUser:(F)\n\nSuccessfully processed 1 files; Failed processing 0 files\r\n`
      }),
      { code: 'INTEGRATION_ACL_VERIFICATION_FAILED' }
    );
  } finally {
    removeDirRecursive(probeDir);
  }

  // End-to-end verification using real default dedicated temporary directory + real child meter write + real icacls inspection.
  const campaignId = `gate4-acl-${randomUUID().slice(0, 8)}`;
  const origFetch = globalThis.fetch;
  let capturedEnv = null;
  let capturedChildAcl = null;
  globalThis.fetch = async url => {
    if (String(url).endsWith('/api/health')) return { status: 200, json: async () => ({ ok: true }) };
    throw new Error('Unexpected fetch');
  };
  const makeMockDb = () => ({
    connection: { stream: { encrypted: true, authorized: true } },
    async execute() { return [[]]; },
    async query() { return [[]]; },
    async end() {}
  });
  const makeMockSpawn = () => (_exec, _args, opts) => {
    capturedEnv = opts.env;
    const fakePool = { async execute() { return [[]]; }, async query() { return [[]]; }, async getConnection() { return { async execute() { return [[]]; }, async query() { return [[]]; } }; } };
    const fakeMysql = { createPool: () => fakePool };
    const meter = installIntegrationSqlMeter({ env: opts.env, mysqlLib: fakeMysql });
    // Trigger initial child meter file persistence and verify real Windows ACL on child meter file immediately.
    void fakeMysql.createPool({}).execute('SELECT 1');
    if (process.platform === 'win32') {
      capturedChildAcl = verifyWindowsRestrictedAcl(opts.env.CHATZY_INTEGRATION_METER_PATH, { isDirectory: false });
    }
    assert.equal(meter.stats().serverQueries, 1);

    const child = new EventEmitter();
    child.exitCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.exitCode = 0; child.emit('exit', 0); };
    process.nextTick(() => child.stdout.write('chatZy API listening at http://127.0.0.1:41997\n'));
    return child;
  };

  let createdLedger = null;
  let createdManifest = null;
  try {
    const h = await liveAuth({
      integrationEnabled: true,
      protectedFiles: protectedFixture,
      env: disposableEnv({ CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_CAMPAIGN_ID: campaignId }),
      freePort: async () => 41997,
      mysql: { createConnection: async () => makeMockDb() },
      spawn: makeMockSpawn()
    });
    createdLedger = capturedEnv.CHATZY_INTEGRATION_LEDGER_PATH;
    createdManifest = path.join(defaultDir, `chatzy-auth-fixtures-${h.runId}.json`);
    assert.equal(path.dirname(createdLedger).toLowerCase(), fs.realpathSync.native(defaultDir).toLowerCase());
    assert.equal(path.dirname(capturedEnv.CHATZY_INTEGRATION_PARENT_METER_PATH).toLowerCase(), fs.realpathSync.native(defaultDir).toLowerCase());
    assert.equal(path.dirname(capturedEnv.CHATZY_INTEGRATION_METER_PATH).toLowerCase(), fs.realpathSync.native(defaultDir).toLowerCase());

    await h.account('aclcheck');
    if (process.platform === 'win32') {
      const owner = getCurrentWindowsPrincipal();
      const dirAcl = verifyWindowsRestrictedAcl(defaultDir, { isDirectory: true, principal: owner });
      const parentAcl = verifyWindowsRestrictedAcl(capturedEnv.CHATZY_INTEGRATION_PARENT_METER_PATH, { isDirectory: false, principal: owner });
      const manifestAcl = verifyWindowsRestrictedAcl(createdManifest, { isDirectory: false, principal: owner });
      assert.equal(dirAcl.verified && dirAcl.aces.length === 1, true);
      assert.equal(parentAcl.verified && parentAcl.aces.length === 1, true);
      assert.equal(manifestAcl.verified && manifestAcl.aces.length === 1, true);
      assert.equal(capturedChildAcl?.verified && capturedChildAcl.aces.length === 1, true);
      const rawIcacls = execFileSync('icacls', [createdManifest], { encoding: 'utf8', windowsHide: true });
      assert.equal(/(CodexSandboxUsers|BUILTIN\\Users|Authenticated Users|Everyone|NT AUTHORITY\\SYSTEM|BUILTIN\\Administrators)/i.test(rawIcacls), false);
    }

    await h.cleanup();
    if (process.platform === 'win32') {
      const ledgerAcl = verifyWindowsRestrictedAcl(createdLedger, { isDirectory: false });
      assert.equal(ledgerAcl.verified && ledgerAcl.aces.length === 1, true);
    }
    assert.equal(dbCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    if (createdLedger && fs.existsSync(createdLedger)) fs.unlinkSync(createdLedger);
    if (createdManifest && fs.existsSync(createdManifest)) fs.unlinkSync(createdManifest);
  }
});
