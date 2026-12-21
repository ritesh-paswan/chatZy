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
import { isAllowedCleanupSql } from './helpers/foundation-live.js';
import {
  STAGE4_LIMITS,
  executeLiveStage,
  isAllowedStage2WorkloadSql,
  isAllowedStage3WorkloadSql,
  isAllowedStage4WorkloadSql,
  matchmakingLive,
  runStage4Validation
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
    CHATZY_TEST_DB_TARGET: 'disposable-starter-stage4.tidb.test',
    CHATZY_TEST_DB_HOST: 'disposable-starter-stage4.tidb.test',
    CHATZY_TEST_DB_PORT: '4000',
    CHATZY_TEST_DB_USER: 'stage4_dml_user',
    CHATZY_TEST_DB_PASSWORD: 'stage4-isolated-password',
    CHATZY_TEST_DB_NAME: 'chatzy',
    CHATZY_TEST_DB_SSL: 'true',
    ...overrides
  };
}

/**
 * Deterministic mocked TiDB pool backing all Stage 4 tables (`users`,
 * `auth_sessions`, `matches`, `user_blocks`, `user_reports`), strict TLS
 * metadata, digest fingerprinting, and Stage 4 verification queries.
 */
function createStage4MockDb() {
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

function createStage4Handle(dir, backendDir, mock, extra = {}) {
  const cursorSecret = Buffer.from('stage4-cursor-secret-must-exceed-32-bytes-ok');
  return matchmakingLive({
    stage: 'stage4',
    env: liveEnv(extra.env),
    backendDirectory: backendDir,
    manifestDirectory: dir,
    protectedFiles: protectedFixture,
    mysql: mock.mysqlLib,
    rawPool: mock.rawPool,
    verifiedConnection: mockVerifiedConnection(mock),
    createRuntime: opts => createMatchmakingRuntime(opts),
    signToken: (userId, sessionId, opts = {}) => tokenFor(userId, { jwtid: sessionId, expiresIn: '2h', ...opts }),
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    cursorSecret,
    ...extra
  });
}

test('Stage 4 allowlist enforces owned safety IDs while preserving Stage 2 and Stage 3 isolation', async () => {
  assert.equal(config.matchmaking.enabled, false);
  assert.equal(STAGE4_LIMITS.workloadDeadlineMs, 150000);
  assert.equal(STAGE4_LIMITS.repoSqlTimeoutMs, 3000);
  assert.equal(STAGE4_LIMITS.repoOperationDeadlineMs, 8000);
  assert.equal(STAGE4_LIMITS.poolConnectionLimit, 8);

  const u0 = randomUUID();
  const u1 = randomUUID();
  const a0 = randomUUID();
  const s0 = randomUUID();
  const mId = randomUUID();
  const cKey = randomUUID();
  const rId = randomUUID();
  const opId = randomUUID();
  const probeId = randomUUID();
  const foreignId = randomUUID();
  const deploymentId = randomUUID();
  const now = 1700000000000;

  const ctx = {
    deploymentId,
    domain: 'stage4-test.test',
    users: [
      { id: u0, email: 'stage4-user0@stage4-test.test' },
      { id: u1, email: 'stage4-user1@stage4-test.test' },
      { id: a0, email: 'stage4-user2@stage4-test.test' }
    ],
    sessions: [{ id: s0, userId: u0 }],
    probeIds: [probeId],
    manifest: {
      matches: [{ id: mId, creationKey: cKey }],
      reports: [{ id: rId, matchId: mId, reporterId: u0 }],
      blocks: [{ blockerId: u0, blockedId: u1 }]
    }
  };

  const blockInsertSql = 'INSERT INTO user_blocks (blocker_id,blocked_id,created_at) VALUES (?,?,?)';
  const reportInsertSql = "INSERT INTO user_reports (id,match_id,reporter_id,subject_id,category,status,created_at,reviewed_at,reviewed_by,resolution,review_version,last_review_key) VALUES (?,?,?,?,?,'OPEN',?,NULL,NULL,NULL,0,NULL)";
  const reviewUpdateSql = 'UPDATE user_reports SET status=?,reviewed_at=?,reviewed_by=?,resolution=?,review_version=review_version+1,last_review_key=? WHERE id=? AND review_version=?';

  // Earlier stages stay closed to Stage 4 safety/moderation SQL mutations.
  assert.equal(isAllowedStage2WorkloadSql(blockInsertSql, [u0, u1, now], ctx), false);
  assert.equal(isAllowedStage3WorkloadSql(blockInsertSql, [u0, u1, now], ctx), false);
  assert.equal(isAllowedStage3WorkloadSql(reportInsertSql, [rId, mId, u0, u1, 'harassment', now], ctx), false);
  assert.equal(isAllowedStage3WorkloadSql(reviewUpdateSql, ['REVIEWING', null, null, null, opId, rId, 0], ctx), false);
  assert.equal(isAllowedStage3WorkloadSql("UPDATE users SET status='disabled' WHERE id=?", [u1], ctx), false);

  // Stage 4 allows owned safety mutations and rejects foreign IDs, self-blocks, or mismatched states.
  assert.equal(isAllowedStage4WorkloadSql(blockInsertSql, [u0, u1, now], ctx), true);
  assert.equal(isAllowedStage4WorkloadSql(blockInsertSql, [u0, u0, now], ctx), false);
  assert.equal(isAllowedStage4WorkloadSql(blockInsertSql, [u0, foreignId, now], ctx), false);

  assert.equal(isAllowedStage4WorkloadSql(reportInsertSql, [rId, mId, u0, u1, 'harassment', now], ctx), true);
  assert.equal(isAllowedStage4WorkloadSql(reportInsertSql, [rId, mId, u0, u1, 'bad_category', now], ctx), false);
  assert.equal(isAllowedStage4WorkloadSql(reportInsertSql, [rId, foreignId, u0, u1, 'harassment', now], ctx), false);

  assert.equal(isAllowedStage4WorkloadSql(reviewUpdateSql, ['REVIEWING', null, null, null, opId, rId, 0], ctx), true);
  assert.equal(isAllowedStage4WorkloadSql(reviewUpdateSql, ['RESOLVED', now, a0, 'account_suspended', opId, rId, 0], ctx), true);
  assert.equal(isAllowedStage4WorkloadSql(reviewUpdateSql, ['DISMISSED', now, a0, 'dismissed', opId, rId, 1], ctx), true);
  assert.equal(isAllowedStage4WorkloadSql(reviewUpdateSql, ['REVIEWING', null, null, 'dismissed', opId, rId, 0], ctx), false);
  assert.equal(isAllowedStage4WorkloadSql(reviewUpdateSql, ['RESOLVED', now, foreignId, 'no_action', opId, rId, 0], ctx), false);
  assert.equal(isAllowedStage4WorkloadSql(reviewUpdateSql, ['RESOLVED', now, a0, 'no_action', opId, foreignId, 0], ctx), false);

  assert.equal(isAllowedStage4WorkloadSql("UPDATE users SET status='disabled' WHERE id=?", [u1], ctx), true);
  assert.equal(isAllowedStage4WorkloadSql("UPDATE users SET status='disabled' WHERE id=?", [foreignId], ctx), false);
  assert.equal(isAllowedStage4WorkloadSql('SELECT r.* FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE m.deployment_id=? ORDER BY r.created_at,r.id LIMIT ?', [deploymentId, 2], ctx), true);
  assert.equal(isAllowedStage4WorkloadSql('SELECT r.* FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE m.deployment_id=? ORDER BY r.created_at,r.id LIMIT ?', [deploymentId, 100], ctx), false);
  assert.equal(isAllowedStage4WorkloadSql('SELECT id FROM user_reports LIMIT 10001', [], ctx), false);

  // Cleanup allowlist rejects foreign delete values.
  assert.equal(
    isAllowedCleanupSql('DELETE FROM user_reports WHERE id=? AND match_id=? AND reporter_id=?', 'delete', {
      values: [rId, mId, u0],
      manifest: ctx.manifest,
      users: ctx.users,
      domain: ctx.domain,
      deploymentId,
      operationName: 'fixture_cleanup'
    }),
    true
  );
  assert.equal(
    isAllowedCleanupSql('DELETE FROM user_reports WHERE id=? AND match_id=? AND reporter_id=?', 'delete', {
      values: [foreignId, mId, u0],
      manifest: ctx.manifest,
      users: ctx.users,
      domain: ctx.domain,
      deploymentId,
      operationName: 'fixture_cleanup'
    }),
    false
  );
  assert.equal(
    isAllowedCleanupSql('DELETE FROM user_blocks WHERE blocker_id=? AND blocked_id=?', 'delete', {
      values: [u0, foreignId],
      manifest: ctx.manifest,
      users: ctx.users,
      domain: ctx.domain,
      deploymentId,
      operationName: 'fixture_cleanup'
    }),
    false
  );
});

test('Stage 4 full moderation lifecycle (2 participants, 2 admins) passes with metered SQL and exact cleanup', async t => {
  const dir = makeTempDir('chatzy-s4-full-');
  const backendDir = makeTempDir('chatzy-s4-env-');
  t.after(() => {
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  const mock = createStage4MockDb();
  const logs = [];
  const receipt = await executeLiveStage('stage4', runStage4Validation, {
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
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      cursorSecret: Buffer.from('stage4-cursor-secret-must-exceed-32-bytes-ok')
    },
    log: line => logs.push(JSON.parse(line))
  });

  assert.equal(receipt.stage, 'stage4');
  assert.equal(receipt.stage4Cleanup, 'PASS');
  assert.equal(receipt.remainingFixtures, 0);
  assert.equal(receipt.fingerprintsVerified, true);
  assert.equal(receipt.manifestRemoved, true);
  assert.equal(receipt.totalQueries, receipt.precheckQueries + receipt.workloadQueries + receipt.cleanupQueries);
  assert.equal(receipt.workloadQueries <= STAGE4_LIMITS.workloadQueries, true);
  assert.equal(receipt.cleanupQueries <= STAGE4_LIMITS.cleanupQueries, true);
  assert.equal(logs.length, 1);

  assert.equal(mock.integrated.data.users.size, 0);
  assert.equal(mock.integrated.data.sessions.size, 0);
  assert.equal(mock.integrated.data.matches.size, 0);
  assert.equal(mock.integrated.data.blocks.size, 0);
  assert.equal(mock.integrated.data.reports.size, 0);
  assert.equal(fs.readdirSync(dir).length, 0);

  t.diagnostic(`STAGE4_MOCK_RECEIPT=${JSON.stringify({
    precheckQueries: receipt.precheckQueries,
    workloadQueries: receipt.workloadQueries,
    cleanupQueries: receipt.cleanupQueries,
    totalQueries: receipt.totalQueries,
    limits: receipt.limits
  })}`);
});

test('Stage 4 authorization guards enforce default-deny admins, active-match suspension isolation, and self-suspension rejection', async t => {
  const dir = makeTempDir('chatzy-s4-authz-');
  const backendDir = makeTempDir('chatzy-s4-authz-env-');
  const activeHandles = [];
  t.after(async () => {
    for (const item of activeHandles) await item.cleanup?.().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // A. Empty adminUserIds rejects admin routes even for users 2 & 3.
  {
    const mock = createStage4MockDb();
    const h = await createStage4Handle(dir, backendDir, mock, { runtimeOptions: { adminUserIds: [] } });
    activeHandles.push(h);
    await h.seed();
    await h.runtime.start();
    assert.deepEqual(h.adminUserIds, []);
    const r2 = await h.request('/api/admin/safety/reports', { tok: h.token(2, 0) });
    assert.equal(r2.status, 403);
    assert.equal(r2.body.code, 'ADMIN_FORBIDDEN');
    const c = await h.cleanup();
    assert.equal(c.stage4Cleanup, 'PASS');
  }

  // B. Active-match account_suspended ends active match with generic partner_left (zero leakage) + self-suspension rejected 409.
  {
    const mock = createStage4MockDb();
    const h = await createStage4Handle(dir, backendDir, mock);
    activeHandles.push(h);
    await h.seed();
    await h.runtime.start();

    const a1 = await h.connect({ tok: h.token(0, 0) });
    const b1 = await h.connect({ tok: h.token(1, 0) });
    const b2 = await h.connect({ tok: h.token(1, 1) });
    assert.ok(a1.ok && b1.ok && b2.ok);

    assert.equal((await h.emitAck(a1, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b1, 'match:join')).code, 'JOINED');
    const found = await h.waitForPacket(a1, p => p.event === 'match:found', 8000, 0, 'active-found');
    const matchId = found.payload.matchId;
    await h.waitUntil(() => h.runtime.engine.state.proof(matchId)?.persisted === true, 8000, 15, 'active-proof');

    const rep = await h.emitAck(a1, 'safety:report', { matchId, category: 'harassment' });
    assert.equal(rep.code, 'REPORTED');

    const aEndPromise = h.waitForPacket(a1, p => p.event === 'match:ended' && p.payload.matchId === matchId, 8000, 0, 'active-suspend-partner-end');
    const b1Disc = h.waitForDisconnect(b1, 8000);
    const b2Disc = h.waitForDisconnect(b2, 8000);
    const suspendRes = await h.request(`/api/admin/safety/reports/${rep.reportId}/review`, {
      method: 'POST',
      tok: h.token(2, 0),
      body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
    });
    assert.equal(suspendRes.status, 200);
    assert.equal(suspendRes.body.code, 'REVIEW_APPLIED');

    const aEnded = await aEndPromise;
    await Promise.all([b1Disc, b2Disc]);
    assert.equal(aEnded.payload.reason, 'partner_left');
    assert.equal(JSON.stringify(a1.packets).includes('account_suspended'), false);
    assert.equal(JSON.stringify(a1.packets).includes(h.users[1].id), false);
    const mRow = await h.runtime.repository.getMatch(matchId);
    assert.equal(mRow.status, 'ENDED');
    assert.equal(mRow.end_reason, 'account_suspended');
    const cleanReceipt = await h.cleanup();
    assert.equal(cleanReceipt.stage4Cleanup, 'PASS');
  }

  // C. Administrator cannot suspend themselves when subject of a report (409 SELF_SUSPENSION_NOT_ALLOWED).
  {
    const mock2 = createStage4MockDb();
    const selfEnvDir = path.join(dir, 'self');
    fs.mkdirSync(selfEnvDir);
    const h2 = await createStage4Handle(selfEnvDir, backendDir, mock2);
    activeHandles.push(h2);
    await h2.seed();
    await h2.runtime.start();
    const uA = await h2.connect({ tok: h2.token(2, 0) }); // Admin 1 as matched reporter
    const uB = await h2.connect({ tok: h2.token(3, 0) }); // Admin 2 as matched subject
    assert.ok(uA.ok && uB.ok);
    assert.equal((await h2.emitAck(uA, 'match:join')).code, 'JOINED');
    assert.equal((await h2.emitAck(uB, 'match:join')).code, 'JOINED');
    const found = await h2.waitForPacket(uA, p => p.event === 'match:found', 8000, 0, 'admin-self-found');
    const mId = found.payload.matchId;
    await h2.waitUntil(() => h2.runtime.engine.state.proof(mId)?.persisted === true, 8000, 15, 'admin-self-proof');
    const rep = await h2.emitAck(uA, 'safety:report', { matchId: mId, category: 'spam' });
    assert.equal(rep.code, 'REPORTED');

    const selfSuspend = await h2.request(`/api/admin/safety/reports/${rep.reportId}/review`, {
      method: 'POST',
      tok: h2.token(3, 0),
      body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
    });
    assert.equal(selfSuspend.status, 409);
    assert.equal(selfSuspend.body.code, 'SELF_SUSPENSION_NOT_ALLOWED');
    assert.equal(mock2.integrated.data.users.get(h2.users[3].id).status, 'active');
    const clean2 = await h2.cleanup();
    assert.equal(clean2.stage4Cleanup, 'PASS');
  }
});

test('Stage 4 manifest-before-write reconciles uncertain COMMITs cleanly and retains manifest on cleanup exhaustion', async t => {
  const dir = makeTempDir('chatzy-s4-rec-');
  const backendDir = makeTempDir('chatzy-s4-rec-env-');
  const activeHandles = [];
  t.after(async () => {
    for (const item of activeHandles) await item.cleanup?.().catch(() => {});
    removeDirRecursive(dir);
    removeDirRecursive(backendDir);
  });

  // A. Uncertain report:write & block:write COMMIT faults persist to manifest BEFORE dispatch and reconcile in cleanup().
  {
    const subDir = path.join(dir, 'unc-safety');
    fs.mkdirSync(subDir);
    const mock = createStage4MockDb();
    const h = await createStage4Handle(subDir, backendDir, mock);
    activeHandles.push(h);
    await h.seed();
    await h.runtime.start();

    const a1 = await h.connect({ tok: h.token(0, 0) });
    const b1 = await h.connect({ tok: h.token(1, 0) });
    assert.equal((await h.emitAck(a1, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b1, 'match:join')).code, 'JOINED');
    const found = await h.waitForPacket(a1, p => p.event === 'match:found', 8000, 0, 'unc-found');
    const matchId = found.payload.matchId;
    await h.waitUntil(() => h.runtime.engine.state.proof(matchId)?.persisted === true, 8000, 15, 'unc-proof');

    let reportManifestSeenAtDispatch = false;
    mock.integrated.hooks.set('report:write', () => {
      const m = JSON.parse(fs.readFileSync(h.manifestPath, 'utf8'));
      reportManifestSeenAtDispatch = m.reports.length === 1;
      mock.integrated.state.fault = 'commit-after';
    });
    const uncRep = await h.emitAck(a1, 'safety:report', { matchId, category: 'harassment' });
    mock.integrated.hooks.delete('report:write');
    assert.equal(reportManifestSeenAtDispatch, true);
    assert.equal(uncRep.ok, false);
    assert.equal(uncRep.code, 'SERVICE_UNAVAILABLE');
    assert.equal(h.runtime.coordinator.gauges().unresolvedReports, 1);

    let blockManifestSeenAtDispatch = false;
    mock.integrated.hooks.set('block:write', () => {
      const m = JSON.parse(fs.readFileSync(h.manifestPath, 'utf8'));
      blockManifestSeenAtDispatch = m.blocks.length === 1;
      mock.integrated.state.fault = 'commit-after';
    });
    const uncBlk = await h.emitAck(b1, 'safety:block', { matchId });
    mock.integrated.hooks.delete('block:write');
    assert.equal(blockManifestSeenAtDispatch, true);
    assert.equal(uncBlk.ok, false);
    assert.equal(uncBlk.code, 'SERVICE_UNAVAILABLE');
    assert.equal(h.runtime.coordinator.gauges().unresolvedPairs, 1);

    const receipt = await h.cleanup();
    assert.equal(receipt.stage4Cleanup, 'PASS');
    assert.equal(receipt.remainingFixtures, 0);
    assert.equal(receipt.fingerprintsVerified, true);
    assert.equal(mock.integrated.data.reports.size, 0);
    assert.equal(mock.integrated.data.blocks.size, 0);
    assert.equal(fs.readdirSync(subDir).length, 0);
  }

  // B. Uncertain account_suspended COMMIT retains fence & review record until cleanup reconciliation.
  {
    const subDir = path.join(dir, 'unc-review');
    fs.mkdirSync(subDir);
    const mock = createStage4MockDb();
    const h = await createStage4Handle(subDir, backendDir, mock);
    activeHandles.push(h);
    await h.seed();
    await h.runtime.start();

    const a1 = await h.connect({ tok: h.token(0, 0) });
    const b1 = await h.connect({ tok: h.token(1, 0) });
    assert.equal((await h.emitAck(a1, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b1, 'match:join')).code, 'JOINED');
    const found = await h.waitForPacket(a1, p => p.event === 'match:found', 8000, 0, 'unc-rev-found');
    const matchId = found.payload.matchId;
    await h.waitUntil(() => h.runtime.engine.state.proof(matchId)?.persisted === true, 8000, 15, 'unc-rev-proof');

    const rep = await h.emitAck(a1, 'safety:report', { matchId, category: 'threat_or_safety' });
    assert.equal(rep.code, 'REPORTED');

    mock.integrated.hooks.set('review:write', () => {
      mock.integrated.state.fault = 'commit-after';
    });
    const uncRev = await h.request(`/api/admin/safety/reports/${rep.reportId}/review`, {
      method: 'POST',
      tok: h.token(2, 0),
      body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
    });
    mock.integrated.hooks.delete('review:write');
    assert.equal(uncRev.status, 503);
    assert.equal(uncRev.body.code, 'WRITE_OUTCOME_UNKNOWN');
    assert.equal(h.runtime.coordinator.gauges().unresolvedReviews, 1);

    const receipt = await h.cleanup();
    assert.equal(receipt.stage4Cleanup, 'PASS');
    assert.equal(receipt.remainingFixtures, 0);
    assert.equal(fs.readdirSync(subDir).length, 0);
  }

  // C. Cleanup budget exhaustion retains manifest with reports/blocks and blocks subsequent runs.
  {
    const subDir = path.join(dir, 'cleanup-retain');
    fs.mkdirSync(subDir);
    const mock = createStage4MockDb();
    const h = await createStage4Handle(subDir, backendDir, mock, { cleanupLimit: 2 });
    activeHandles.push(h);
    await h.seed();
    await h.runtime.start();

    const a1 = await h.connect({ tok: h.token(0, 0) });
    const b1 = await h.connect({ tok: h.token(1, 0) });
    assert.equal((await h.emitAck(a1, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b1, 'match:join')).code, 'JOINED');
    const found = await h.waitForPacket(a1, p => p.event === 'match:found', 8000, 0, 'ret-found');
    const matchId = found.payload.matchId;
    await h.waitUntil(() => h.runtime.engine.state.proof(matchId)?.persisted === true, 8000, 15, 'ret-proof');

    assert.equal((await h.emitAck(a1, 'safety:report', { matchId, category: 'spam' })).code, 'REPORTED');
    assert.equal((await h.emitAck(b1, 'safety:block', { matchId })).code, 'BLOCKED');

    await assert.rejects(() => h.cleanup(), { code: 'STAGE4_CLEANUP_BUDGET_EXCEEDED' });
    assert.equal(fs.existsSync(h.manifestPath), true);
    const saved = JSON.parse(fs.readFileSync(h.manifestPath, 'utf8'));
    assert.equal(saved.reports.length, 1);
    assert.equal(saved.blocks.length, 1);
    assert.equal(saved.matches.length, 1);

    await assert.rejects(() => createStage4Handle(subDir, backendDir, mock), { code: 'FIXTURE_RECOVERY_REQUIRED' });
  }

  // D. Workload budget exhaustion stops workload while preserving cleanup reserve.
  {
    const subDir = path.join(dir, 'work-cap');
    fs.mkdirSync(subDir);
    const mock = createStage4MockDb();
    const h = await createStage4Handle(subDir, backendDir, mock, { workloadLimit: 24 });
    activeHandles.push(h);
    await h.seed();
    await assert.rejects(() => h.runtime.start(), { code: 'STAGE4_WORKLOAD_BUDGET_EXCEEDED' });
    const clean = await h.cleanup();
    assert.equal(clean.stage4Cleanup, 'PASS');
    assert.equal(clean.remainingFixtures, 0);
    assert.equal(fs.readdirSync(subDir).length, 0);
  }
});
