import './helpers/unit-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import mysql from 'mysql2/promise';
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  resolveIsolatedTestDbConfig,
  assertApprovedDisposableTargetProof,
  buildSanitizedChildEnv,
  applySanitizedProcessEnv,
  envFileSnapshotHash,
  toMysqlConnectionOptions,
  classifyDbError
} from '../src/test-db-env.js';
import { verifiedConnection, inspectDatabase, verifyLocking } from '../src/matchmaking/database-preflight.js';
import { TABLES } from '../src/matchmaking/schema.js';
import { liveAuth } from './helpers/live-auth.js';
import { foundationLive, isAllowedCleanupSql } from './helpers/foundation-live.js';
import { PRECHECK_SQL, TABLE_NAMES } from './helpers/latency-diagnostic.js';
import { foundationStore } from './helpers/foundation-store.js';
import { FoundationTracker } from './helpers/foundation-tracker.js';
import { runPhase0Bootstrap, phase0Statements } from '../scripts/bootstrap-phase0.js';
import { runSessionMigration } from '../scripts/migrate-sessions.js';
import { runSafetyMigration } from '../scripts/migrate-matchmaking-safety.js';

const backendDir = fileURLToPath(new URL('..', import.meta.url));
const protectedFixture = [{
  path: 'backend/.env',
  content: 'DB_HOST=protected-dev.tidb.example\nDB_USER=dev_owner\nDB_PASSWORD=dev-super-secret-pass\nDB_NAME=chatzy\nDB_SSL=true\n'
}];

function disposableEnv(overrides = {}) {
  return {
    NODE_ENV: 'development',
    MATCHMAKING_ENABLED: 'false',
    CHATZY_DISPOSABLE_TEST_DB: '1',
    CHATZY_TEST_DB_TARGET: 'disposable-starter-01.tidb.test',
    CHATZY_TEST_DB_HOST: 'disposable-starter-01.tidb.test',
    CHATZY_TEST_DB_PORT: '4000',
    CHATZY_TEST_DB_USER: 'step17b_test_user',
    CHATZY_TEST_DB_PASSWORD: 'step17b-isolated-password',
    CHATZY_TEST_DB_NAME: 'chatzy',
    CHATZY_TEST_DB_SSL: 'true',
    ...overrides
  };
}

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

/**
 * Wraps `foundationStore` with setup/cleanup DDL-metadata/precheck mocks and TLS stream markers
 * so `foundationLive()` executes end-to-end offline without opening real network sockets.
 */
function createOfflineFoundationMock({ populatedTable = null, failUserInsertAt = null, loseUserInsertAt = null } = {}) {
  const store = foundationStore();
  // Start with 0 rows in legacy tables so isolated empty-target prechecks pass.
  store.data.users.clear();
  store.data.sessions.clear();
  const verificationOtps = new Map();
  const queryLog = [];
  let userInserts = 0;
  let fingerprintCalls = 0;
  let rawPoolEnded = false;

  const tlsStream = { encrypted: true, authorized: true, closed: false, getProtocol: () => 'TLSv1.3', destroy() { this.closed = true; } };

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

  function wrapConn(baseConn) {
    return {
      connection: { stream: tlsStream },
      async query(input, values = []) {
        const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        queryLog.push(sql);
        if (sql === PRECHECK_SQL.replace(/\s+/g, ' ').trim()) {
          return [TABLE_NAMES.map(name => ({
            name,
            has_rows: (populatedTable === name || tableRows(name).length > 0) ? 1 : 0
          }))];
        }
        const colMatch = /^SHOW COLUMNS FROM ([a-z_]+)$/.exec(sql);
        if (colMatch) {
          return [columnsMap[colMatch[1]].map(Field => ({ Field }))];
        }
        const ddlMatch = /^SHOW CREATE TABLE ([a-z_]+)$/.exec(sql);
        if (ddlMatch) {
          return [[{ 'Create Table': `CREATE TABLE ${ddlMatch[1]}` }]];
        }
        const snapMatch = /^SELECT SHA2\(CAST\(JSON_ARRAY\(.+\) AS CHAR\),256\) AS digest FROM ([a-z_]+) LIMIT 10001$/.exec(sql);
        if (snapMatch) {
          fingerprintCalls++;
          const rows = tableRows(snapMatch[1]).map(row => ({
            digest: createHash('sha256').update(JSON.stringify(row)).digest('hex')
          }));
          return [rows];
        }
        return baseConn.query(input, values);
      },
      async execute(input, values = []) {
        const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        queryLog.push(sql);
        if (sql.startsWith('INSERT INTO users ')) {
          userInserts++;
          if (failUserInsertAt === userInserts) {
            throw Object.assign(new Error('Simulated non-write setup failure'), { code: 'ER_UNKNOWN_FAILURE' });
          }
          if (loseUserInsertAt === userInserts) {
            store.data.users.set(values[0], {
              id: values[0], email: values[1], college_domain: values[3], status: 'active', email_verified: 1, adult_attested: 1
            });
            throw Object.assign(new Error('Simulated network loss on setup insert'), { code: 'PROTOCOL_CONNECTION_LOST' });
          }
          store.data.users.set(values[0], {
            id: values[0], email: values[1], college_domain: values[3], status: 'active', email_verified: 1, adult_attested: 1
          });
          return [{ affectedRows: 1 }];
        }
        if (sql.startsWith('INSERT INTO auth_sessions ')) {
          store.data.sessions.set(values[0], {
            id: values[0], user_id: values[1], created_at: values[2], expires_at: values[3], revoked_at: null
          });
          return [{ affectedRows: 1 }];
        }
        if (sql.startsWith('DELETE FROM user_reports WHERE id=?')) {
          const row = store.data.reports.get(values[0]);
          const ok = row && row.match_id === values[1] && row.reporter_id === values[2];
          if (ok) store.data.reports.delete(values[0]);
          return [{ affectedRows: ok ? 1 : 0 }];
        }
        if (sql.startsWith('DELETE FROM user_blocks WHERE blocker_id=? AND blocked_id=?')) {
          const ok = store.data.blocks.delete(`${values[0]}:${values[1]}`);
          return [{ affectedRows: ok ? 1 : 0 }];
        }
        if (sql.startsWith('DELETE FROM matches WHERE id=? AND creation_key=? AND deployment_id=?')) {
          const row = store.data.matches.get(values[0]);
          const ok = row && row.creation_key === values[1] && row.deployment_id === values[2];
          if (ok) store.data.matches.delete(values[0]);
          return [{ affectedRows: ok ? 1 : 0 }];
        }
        if (sql.startsWith('DELETE FROM auth_sessions WHERE id=? AND user_id=?')) {
          const row = store.data.sessions.get(values[0]);
          const ok = row && row.user_id === values[1];
          if (ok) store.data.sessions.delete(values[0]);
          return [{ affectedRows: ok ? 1 : 0 }];
        }
        if (sql.startsWith('DELETE FROM verification_otps WHERE email=?')) {
          const ok = verificationOtps.delete(values[0]);
          return [{ affectedRows: ok ? 1 : 0 }];
        }
        if (sql.startsWith('DELETE FROM users WHERE id=? AND email=? AND college_domain=?')) {
          const row = store.data.users.get(values[0]);
          const ok = row && row.email === values[1] && row.college_domain === values[2];
          if (ok) store.data.users.delete(values[0]);
          return [{ affectedRows: ok ? 1 : 0 }];
        }
        if (sql.startsWith('SELECT COUNT(*) AS n FROM user_reports WHERE id=?')) {
          return [[{ n: store.data.reports.has(values[0]) ? 1 : 0 }]];
        }
        if (sql.startsWith('SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=? AND blocked_id=?')) {
          return [[{ n: store.data.blocks.has(`${values[0]}:${values[1]}`) ? 1 : 0 }]];
        }
        if (sql.startsWith('SELECT COUNT(*) AS n FROM matches WHERE id=? OR creation_key=?')) {
          const n = [...store.data.matches.values()].filter(m => m.id === values[0] || m.creation_key === values[1]).length;
          return [[{ n }]];
        }
        if (sql.startsWith('SELECT COUNT(*) AS n FROM auth_sessions WHERE id=?')) {
          return [[{ n: store.data.sessions.has(values[0]) ? 1 : 0 }]];
        }
        if (sql.startsWith('SELECT COUNT(*) AS n FROM users WHERE id=? OR email=?')) {
          const n = [...store.data.users.values()].filter(u => u.id === values[0] || u.email === values[1]).length;
          return [[{ n }]];
        }
        if (sql.startsWith('SELECT COUNT(*) AS n FROM verification_otps WHERE email=?')) {
          return [[{ n: verificationOtps.has(values[0]) ? 1 : 0 }]];
        }
        return baseConn.execute(input, values);
      },
      release() { baseConn.release(); },
      destroy() { tlsStream.destroyed = true; baseConn.destroy(); }
    };
  }

  let setupFailCount = 0;
  const rawPool = {
    async getConnection() {
      setupFailCount++;
      if (failUserInsertAt === 'connect' && setupFailCount === 5) {
        throw Object.assign(new Error('Simulated connect rejection during partial user setup'), { code: 'ECONNREFUSED' });
      }
      return wrapConn(await store.pool.getConnection());
    },
    async end() { rawPoolEnded = true; }
  };

  let verifiedConnInstance;
  const mockVerifiedConnection = async () => {
    const base = await store.pool.getConnection();
    verifiedConnInstance = wrapConn(base);
    return {
      connection: verifiedConnInstance,
      identity: { database_name: 'chatzy', engine_version: '8.0.11-TiDB-offline' },
      tlsProtocol: 'TLSv1.3'
    };
  };

  const mockInspectDatabase = async () => ({
    legacy: {
      users: { ddlHash: 'u-hash', count: populatedTable === 'users' ? 5 : store.data.users.size },
      verification_otps: { ddlHash: 'v-hash', count: populatedTable === 'verification_otps' ? 2 : verificationOtps.size },
      auth_sessions: { ddlHash: 's-hash', count: populatedTable === 'auth_sessions' ? 3 : store.data.sessions.size }
    },
    existing: [{ name: 'matches' }, { name: 'user_blocks' }, { name: 'user_reports' }]
  });

  return {
    store,
    queryLog,
    get fingerprintCalls() { return fingerprintCalls; },
    get rawPoolEnded() { return rawPoolEnded; },
    rawPool,
    verifiedConnection: mockVerifiedConnection,
    inspectDatabase: mockInspectDatabase
  };
}

// ---------- Phase 1 (F1): Environment Isolation Tests ----------

test('F1: resolveIsolatedTestDbConfig accepts explicit disposable config without touching backend/.env', () => {
  const result = resolveIsolatedTestDbConfig({
    env: disposableEnv(),
    backendDirectory: backendDir,
    protectedFiles: protectedFixture
  });
  assert.equal(result.db.host, 'disposable-starter-01.tidb.test');
  assert.equal(result.db.user, 'step17b_test_user');
  assert.equal(result.db.database, 'chatzy');
  assert.equal(result.db.port, 4000);
  assert.equal(result.db.ssl.rejectUnauthorized, true);
  assert.equal(result.db.ssl.verifyIdentity, true);
  assert.equal(result.targetProof.approved, true);
  assert.equal(result.targetProof.protectedHostsChecked, 1);
  assert.equal(JSON.stringify(result.targetProof).includes('step17b-isolated-password'), false);
  assertApprovedDisposableTargetProof(result.targetProof);
});

test('F1: rejects missing disposable confirmation, missing target, target mismatch, and missing fields', () => {
  const missingConfirm = disposableEnv();
  delete missingConfirm.CHATZY_DISPOSABLE_TEST_DB;
  assert.throws(() => resolveIsolatedTestDbConfig({ env: missingConfirm, backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_DISPOSABLE_REQUIRED' });

  const missingTarget = disposableEnv();
  delete missingTarget.CHATZY_TEST_DB_TARGET;
  assert.throws(() => resolveIsolatedTestDbConfig({ env: missingTarget, backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_TARGET_REQUIRED' });

  assert.throws(() => resolveIsolatedTestDbConfig({
    env: disposableEnv({ CHATZY_TEST_DB_TARGET: 'other-cluster.tidb.test' }),
    backendDirectory: backendDir,
    protectedFiles: protectedFixture
  }), { code: 'TEST_DB_TARGET_MISMATCH' });

  const missingPass = disposableEnv();
  delete missingPass.CHATZY_TEST_DB_PASSWORD;
  assert.throws(() => resolveIsolatedTestDbConfig({ env: missingPass, backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_ENV_MISSING' });
});

test('F1: rejects conflicting prefixed/unprefixed vars, ambiguous partial mixes, and repository .env files', () => {
  assert.throws(() => resolveIsolatedTestDbConfig({
    env: disposableEnv({ DB_HOST: 'another-host.tidb.test' }),
    backendDirectory: backendDir,
    protectedFiles: protectedFixture
  }), { code: 'TEST_DB_CONFIG_CONFLICT' });

  const mixed = disposableEnv({ DB_PASSWORD: 'some-stale-shell-password' });
  delete mixed.CHATZY_TEST_DB_PASSWORD;
  assert.throws(() => resolveIsolatedTestDbConfig({
    env: mixed,
    backendDirectory: backendDir,
    protectedFiles: protectedFixture
  }), { code: 'TEST_DB_CONFIG_AMBIGUOUS' });

  assert.throws(() => resolveIsolatedTestDbConfig({
    env: disposableEnv({ CHATZY_TEST_ENV_FILE: path.join(backendDir, '.env') }),
    backendDirectory: backendDir,
    protectedFiles: protectedFixture
  }), { code: 'TEST_DB_DOTENV_FORBIDDEN' });

  assert.throws(() => resolveIsolatedTestDbConfig({
    env: disposableEnv({ DOTENV_CONFIG_PATH: path.join(os.tmpdir(), '.env.production') }),
    backendDirectory: backendDir,
    protectedFiles: protectedFixture
  }), { code: 'TEST_DB_DOTENV_FORBIDDEN' });
});

test('F1: prevents targeting configured protected dev/prod hosts or reusing protected credentials, with zero secret leakage', () => {
  try {
    resolveIsolatedTestDbConfig({
      env: disposableEnv({
        CHATZY_TEST_DB_TARGET: 'protected-dev.tidb.example',
        CHATZY_TEST_DB_HOST: 'protected-dev.tidb.example'
      }),
      backendDirectory: backendDir,
      protectedFiles: protectedFixture
    });
    assert.fail('Expected TEST_DB_PROTECTED_TARGET');
  } catch (error) {
    assert.equal(error.code, 'TEST_DB_PROTECTED_TARGET');
    assert.equal(error.message.includes('protected-dev.tidb.example'), false);
    assert.equal(error.message.includes('step17b-isolated-password'), false);
  }

  try {
    resolveIsolatedTestDbConfig({
      env: disposableEnv({ CHATZY_TEST_DB_PASSWORD: 'dev-super-secret-pass' }),
      backendDirectory: backendDir,
      protectedFiles: protectedFixture
    });
    assert.fail('Expected TEST_DB_PROTECTED_CREDENTIALS');
  } catch (error) {
    assert.equal(error.code, 'TEST_DB_PROTECTED_CREDENTIALS');
    assert.equal(error.message.includes('dev-super-secret-pass'), false);
  }
});

test('F1: isolated temp test env file works only outside repo and never mixes with inline DB vars', () => {
  const dir = makeTempDir('chatzy-isolated-env-');
  const file = path.join(dir, 'disposable-starter.env');
  try {
    fs.writeFileSync(file, [
      'CHATZY_TEST_DB_HOST=disposable-file.tidb.test',
      'CHATZY_TEST_DB_PORT=4000',
      'CHATZY_TEST_DB_USER=file_user',
      'CHATZY_TEST_DB_PASSWORD=file-secret-value',
      'CHATZY_TEST_DB_NAME=chatzy',
      'CHATZY_TEST_DB_SSL=true'
    ].join('\n'), { mode: 0o600 });

    assert.throws(() => resolveIsolatedTestDbConfig({
      env: { CHATZY_DISPOSABLE_TEST_DB: '1', CHATZY_TEST_DB_TARGET: 'disposable-file.tidb.test', CHATZY_TEST_ENV_FILE: file, DB_HOST: 'extra.test' },
      backendDirectory: backendDir,
      protectedFiles: protectedFixture
    }), { code: 'TEST_DB_CONFIG_CONFLICT' });

    const resolved = resolveIsolatedTestDbConfig({
      env: { CHATZY_DISPOSABLE_TEST_DB: '1', CHATZY_TEST_DB_TARGET: 'disposable-file.tidb.test', CHATZY_TEST_ENV_FILE: file },
      backendDirectory: backendDir,
      protectedFiles: protectedFixture
    });
    assert.equal(resolved.source, 'test_env_file');
    assert.equal(resolved.db.host, 'disposable-file.tidb.test');
    assert.equal(resolved.db.user, 'file_user');
  } finally {
    removeDirRecursive(dir);
  }
});

test('F1: rejects localhost, non-chatzy DB, missing TLS, production mode, and preserves safe child env sanitization', () => {
  assert.throws(() => resolveIsolatedTestDbConfig({ env: disposableEnv({ CHATZY_TEST_DB_TARGET: '127.0.0.1', CHATZY_TEST_DB_HOST: '127.0.0.1' }), backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_HOST_INVALID' });
  assert.throws(() => resolveIsolatedTestDbConfig({ env: disposableEnv({ CHATZY_TEST_DB_NAME: 'other_db' }), backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_NAME_INVALID' });
  assert.throws(() => resolveIsolatedTestDbConfig({ env: disposableEnv({ CHATZY_TEST_DB_SSL: 'false' }), backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_TLS_REQUIRED' });
  assert.throws(() => resolveIsolatedTestDbConfig({ env: disposableEnv({ NODE_ENV: 'production' }), backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_PRODUCTION_FORBIDDEN' });

  const resolved = resolveIsolatedTestDbConfig({ env: disposableEnv(), backendDirectory: backendDir, protectedFiles: protectedFixture });
  const child = buildSanitizedChildEnv({
    DOTENV_CONFIG_PATH: path.join(backendDir, '.env'),
    DB_HOST: 'stale-ambient.test',
    CHATZY_TEST_DB_HOST: 'disposable-starter-01.tidb.test'
  }, resolved, { PORT: '4005' });
  assert.equal(child.CHATZY_DISABLE_DOTENV, '1');
  assert.equal(child.DOTENV_CONFIG_PATH, undefined);
  assert.equal(child.CHATZY_TEST_DB_HOST, undefined);
  assert.equal(child.DB_HOST, 'disposable-starter-01.tidb.test');
  assert.equal(child.PORT, '4005');
});

test('F1: liveAuth refuses backend/.env host override and spawns child server strictly with explicit isolated credentials', async () => {
  const dir = makeTempDir('chatzy-liveauth-mock-');
  const spawnCalls = [];
  const connectConfigs = [];
  let closed = false;
  try {
    // Attempt against real configured protected host/file in repo fails closed before connecting.
    await assert.rejects(
      liveAuth({
        integrationEnabled: true,
        manifestDirectory: dir,
        env: { CHATZY_INTEGRATION: '1' },
        mysql: { createConnection: async cfg => { connectConfigs.push(cfg); throw new Error('Should not connect'); } }
      }),
      error => {
        assert.equal(error.code, 'TEST_DB_DISPOSABLE_REQUIRED');
        assert.equal(connectConfigs.length, 0);
        return true;
      }
    );

    // Valid isolated test credentials bypass backend/.env completely and redact sensitive inputs on cleanup.
    const { EventEmitter } = await import('node:events');
    const mockDb = {
      connection: { stream: { encrypted: true, authorized: true } },
      async execute() { return [[]]; },
      async end() { closed = true; }
    };
    const mockSpawn = (execPath, args, opts) => {
      spawnCalls.push({ execPath, args, env: opts.env });
      const child = new EventEmitter();
      child.exitCode = null;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { child.exitCode = 0; child.emit('exit', 0); };
      process.nextTick(() => {
        child.stdout.write('chatZy API listening at http://127.0.0.1:41234\n');
      });
      return child;
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async url => {
      if (String(url).endsWith('/api/health')) return { status: 200, json: async () => ({ ok: true }) };
      throw new Error('Unexpected URL in mock');
    };
    try {
      const h = await liveAuth({
        integrationEnabled: true,
        manifestDirectory: dir,
        env: disposableEnv({ CHATZY_INTEGRATION: '1', CHATZY_INTEGRATION_CAMPAIGN_ID: 'f1-liveauth-mock', DOTENV_CONFIG_PATH: '' }),
        protectedFiles: protectedFixture,
        freePort: async () => 41234,
        mysql: { createConnection: async cfg => { connectConfigs.push(cfg); return mockDb; } },
        spawn: mockSpawn
      });
      try {
        assert.equal(connectConfigs.length, 1);
        assert.equal(connectConfigs[0].host, 'disposable-starter-01.tidb.test');
        assert.equal(connectConfigs[0].user, 'step17b_test_user');
        assert.equal(spawnCalls.length, 1);
        assert.equal(spawnCalls[0].env.CHATZY_DISABLE_DOTENV, '1');
        assert.equal(spawnCalls[0].env.DB_HOST, 'disposable-starter-01.tidb.test');
        assert.equal(spawnCalls[0].env.DB_PASSWORD, 'step17b-isolated-password');
        assert.equal(spawnCalls[0].env.MATCHMAKING_ENABLED, 'false');
        assert.equal('DOTENV_CONFIG_PATH' in spawnCalls[0].env, false);
      } finally {
        await h.cleanup();
      }
      assert.equal(closed, true);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    removeDirRecursive(dir);
  }
});

test('F1: migration scripts fail closed when isolated disposable env is absent without touching DB', async () => {
  let called = 0;
  await assert.rejects(
    runSessionMigration({
      env: {},
      protectedFiles: protectedFixture,
      mysqlLib: { createConnection: async () => { called++; } }
    }),
    { code: 'TEST_DB_DISPOSABLE_REQUIRED' }
  );
  await assert.rejects(
    runSafetyMigration({
      args: ['--preflight'],
      env: {},
      protectedFiles: protectedFixture,
      verifyConn: async () => { called++; }
    }),
    { code: 'TEST_DB_DISPOSABLE_REQUIRED' }
  );
  assert.equal(called, 0);
});

test('F1: config.js preserves normal app startup and blocks silent dotenv loading under CHATZY_DISABLE_DOTENV=1', () => {
  // Normal startup preserves explicit process env AND Matchmaking disabled invariant.
  const normal = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "const { config } = await import('./src/config.js'); console.log(JSON.stringify({ dbHost: config.db.host, enabled: config.matchmaking.enabled }));"],
    { cwd: backendDir, env: { ...process.env, CHATZY_DISABLE_DOTENV: '0' }, encoding: 'utf8', windowsHide: true, timeout: 10000 }
  );
  assert.equal(normal.status, 0);
  const parsed = JSON.parse(normal.stdout);
  assert.equal(parsed.enabled, false);
  assert.equal(parsed.dbHost, 'unit.invalid');

  // With CHATZY_DISABLE_DOTENV=1 and all live flags, config.js never falls back to backend/.env.
  for (const flag of ['CHATZY_DISABLE_DOTENV', 'CHATZY_DISPOSABLE_TEST_DB', 'CHATZY_INTEGRATION', 'CHATZY_FOUNDATION_INTEGRATION', 'CHATZY_LATENCY_DIAGNOSTIC']) {
    const strippedEnv = { ...process.env, [flag]: '1' };
    delete strippedEnv.DB_HOST;
    const blocked = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "await import('./src/config.js');"],
      { cwd: backendDir, env: strippedEnv, encoding: 'utf8', windowsHide: true, timeout: 10000 }
    );
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /Missing environment variable: DB_HOST/);
  }
});

// ---------- Phase 2 (F3) & Phase 3 (F2): Cleanup Reconciliation & Precheck Tests ----------

test('F2: foundationLive precheck rejects populated database BEFORE fingerprint LIMIT 10001 scans run', async () => {
  const dir = makeTempDir('chatzy-f2-populated-');
  const mock = createOfflineFoundationMock({ populatedTable: 'matches' });
  try {
    await assert.rejects(
      foundationLive({
        env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
        backendDirectory: backendDir,
        manifestDirectory: dir,
        protectedFiles: protectedFixture,
        verifiedConnection: mock.verifiedConnection,
        inspectDatabase: mock.inspectDatabase,
        rawPool: mock.rawPool,
        observeEventLoop: false
      }),
      { code: 'FIXTURE_TARGET_NOT_EMPTY' }
    );
    assert.equal(mock.queryLog.includes(PRECHECK_SQL.replace(/\s+/g, ' ').trim()), true);
    assert.equal(mock.fingerprintCalls, 0);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    removeDirRecursive(dir);
  }
});

test('F3: budget exhaustion enters reserved cleanup budget to reconcile WRITE_OUTCOME_UNKNOWN and cleans exact fixtures', async () => {
  const dir = makeTempDir('chatzy-f3-budget-reconcile-');
  const mock = createOfflineFoundationMock();
  try {
    // 8 setup queries (4 users + 4 sessions) + 1 createPending transaction (~14 queries) => workloadLimit 22 hits right around next query!
    const h = await foundationLive({
      env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
      backendDirectory: backendDir,
      manifestDirectory: dir,
      protectedFiles: protectedFixture,
      verifiedConnection: mock.verifiedConnection,
      inspectDatabase: mock.inspectDatabase,
      rawPool: mock.rawPool,
      observeEventLoop: false,
      workloadLimit: 24,
      cleanupLimit: 80
    });

    // Trigger lost COMMIT reply on createPending (row persisted in mock DB, settlement = COMMIT_RESPONSE_LOST).
    h.state.loseCommitReply = true;
    await assert.rejects(h.create(), { code: 'WRITE_OUTCOME_UNKNOWN' });
    assert.equal(h.state.workloadQueries <= 24, true);

    // Exhaust the remaining workload budget cleanly to prove workload budget exhaustion triggers before cleanup.
    await assert.rejects(async () => {
      for (let i = 0; i < 30; i++) await h.create();
    }, { code: 'SERVICE_UNAVAILABLE' });
    assert.equal(h.state.workloadQueries, 24);

    // Now invoke cleanup(): must drain, flip state.cleanup = true BEFORE reconcileCreation, reconcile using cleanup reserve, delete all fixtures, and unlink manifest!
    await h.cleanup();
    assert.equal(h.state.cleanup, true);
    assert.equal(h.state.cleanupQueries > 0 && h.state.cleanupQueries <= 80, true);
    assert.equal(mock.store.data.users.size, 0);
    assert.equal(mock.store.data.sessions.size, 0);
    assert.equal(mock.store.data.matches.size, 0);
    assert.equal(mock.rawPoolEnded, true);
    assert.equal(fs.existsSync(h.manifestPath), false);

    // After cleanup drained/closed admission, new non-maintenance workload writes remain blocked.
    await assert.rejects(h.create(), { code: 'HARNESS_ADMISSION_CLOSED' });

    // Cleanup SQL allowlist must reject unscoped DELETEs, DDL, multi-statements, and DML during reconciliation.
    assert.equal(isAllowedCleanupSql('SELECT id FROM matches WHERE creation_key=? FOR UPDATE', 'reconcile'), true);
    assert.equal(isAllowedCleanupSql('DELETE FROM users WHERE id=? AND email=?', 'reconcile'), false);
    assert.equal(isAllowedCleanupSql('DELETE FROM users', 'delete'), false);
    assert.equal(isAllowedCleanupSql('DROP TABLE users', 'delete'), false);
    assert.equal(isAllowedCleanupSql('DELETE FROM users WHERE id=?; DROP TABLE users', 'delete'), false);
    assert.equal(isAllowedCleanupSql('DELETE FROM users WHERE id=?', null), false);
  } finally {
    removeDirRecursive(dir);
  }
});

test('F3: cleanup budget exhaustion during reconciliation or deletion retains manifest and rejects unsafe mutations', async () => {
  const dirReconcile = makeTempDir('chatzy-f3-cleanup-reconcile-guard-');
  const mockReconcile = createOfflineFoundationMock();
  try {
    const h = await foundationLive({
      env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
      backendDirectory: backendDir,
      manifestDirectory: dirReconcile,
      protectedFiles: protectedFixture,
      verifiedConnection: mockReconcile.verifiedConnection,
      inspectDatabase: mockReconcile.inspectDatabase,
      rawPool: mockReconcile.rawPool,
      observeEventLoop: false,
      workloadLimit: 40,
      cleanupLimit: 3 // Exhausts during reconcileCreation!
    });
    h.state.loseCommitReply = true;
    await assert.rejects(h.create(), { code: 'WRITE_OUTCOME_UNKNOWN' });

    await assert.rejects(h.cleanup(), /Unresolved foundation database outcome; exact manifest retained/);
    assert.equal(fs.existsSync(h.manifestPath), true);
  } finally {
    removeDirRecursive(dirReconcile);
  }

  const dirDelete = makeTempDir('chatzy-f3-cleanup-delete-guard-');
  const mockDelete = createOfflineFoundationMock();
  try {
    const h = await foundationLive({
      env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
      backendDirectory: backendDir,
      manifestDirectory: dirDelete,
      protectedFiles: protectedFixture,
      verifiedConnection: mockDelete.verifiedConnection,
      inspectDatabase: mockDelete.inspectDatabase,
      rawPool: mockDelete.rawPool,
      observeEventLoop: false,
      workloadLimit: 40,
      cleanupLimit: 6 // Completes reconcileCreation (5 queries), exhausts during DELETE stage!
    });
    h.state.loseCommitReply = true;
    await assert.rejects(h.create(), { code: 'WRITE_OUTCOME_UNKNOWN' });

    await assert.rejects(h.cleanup(), /Foundation cleanup or diagnostic flush failed; retain exact manifest/);
    assert.equal(fs.existsSync(h.manifestPath), true);

    // Tracker itself must reject forged maintenance flag on non-maintenance operation names.
    const tracker = new FoundationTracker();
    await assert.rejects(tracker.run('createPending', { kind: 'create' }, async () => {}, { maintenance: true }), { code: 'HARNESS_ADMISSION_CLOSED' });
  } finally {
    removeDirRecursive(dirDelete);
  }
});

test('F3: partial fixture creation cleanup deletes confirmed writes cleanly on non-write setup error, and retains manifest on uncertain setup write', async () => {
  const dirClean = makeTempDir('chatzy-f3-partial-clean-');
  const mockClean = createOfflineFoundationMock({ failUserInsertAt: 'connect' });
  try {
    // First 2 users + 2 sessions insert cleanly, 3rd user connect throws before write -> cleanup removes partial fixtures & unlinks manifest.
    await assert.rejects(
      foundationLive({
        env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
        backendDirectory: backendDir,
        manifestDirectory: dirClean,
        protectedFiles: protectedFixture,
        verifiedConnection: mockClean.verifiedConnection,
        inspectDatabase: mockClean.inspectDatabase,
        rawPool: mockClean.rawPool,
        observeEventLoop: false
      }),
      { code: 'SERVICE_UNAVAILABLE' }
    );
    assert.equal(mockClean.store.data.users.size, 0);
    assert.equal(mockClean.store.data.sessions.size, 0);
    assert.equal(mockClean.rawPoolEnded, true);
    assert.deepEqual(fs.readdirSync(dirClean).filter(f => f.includes('fixtures')), []);
  } finally {
    removeDirRecursive(dirClean);
  }

  const dirUncertain = makeTempDir('chatzy-f3-partial-uncertain-');
  const mockUncertain = createOfflineFoundationMock({ loseUserInsertAt: 2 });
  try {
    // User 2 INSERT loses network reply after writing -> UNKNOWN autocommit outcome MUST retain exact manifest & NOT delete blindly.
    await assert.rejects(
      foundationLive({
        env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
        backendDirectory: backendDir,
        manifestDirectory: dirUncertain,
        protectedFiles: protectedFixture,
        verifiedConnection: mockUncertain.verifiedConnection,
        inspectDatabase: mockUncertain.inspectDatabase,
        rawPool: mockUncertain.rawPool,
        observeEventLoop: false
      }),
      /Unresolved foundation database outcome; exact manifest retained/
    );
    const manifests = fs.readdirSync(dirUncertain).filter(f => /^chatzy-foundation-fixtures-.*\.json$/.test(f));
    assert.equal(manifests.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(dirUncertain, manifests[0]), 'utf8'));
    assert.equal(saved.users.length, 4);
    assert.equal(mockUncertain.rawPoolEnded, true);
    // Partial created rows remain intact alongside retained manifest rather than executing blind wildcards.
    assert.equal(mockUncertain.store.data.users.size, 2);
  } finally {
    removeDirRecursive(dirUncertain);
  }
});

// ---------- Second Remediation Tests (D1, D3, D4, D5) ----------

function createRealisticSchemaConnection({
  existingTables = TABLE_NAMES,
  populatedTables = new Set(),
  brokenUsersColumn = false,
  applyDdl = false
} = {}) {
  const present = new Set(existingTables);
  const queryLog = [];
  const legacyCols = {
    users: [
      { Field: 'id', Type: 'char(36)', Null: 'NO', Key: 'PRI', Extra: '' },
      { Field: brokenUsersColumn ? 'wrong_email_col' : 'email', Type: 'varchar(254)', Null: 'NO', Key: 'UNI', Extra: '' },
      { Field: 'display_name', Type: 'varchar(60)', Null: 'NO', Key: '', Extra: '' },
      { Field: 'college_domain', Type: 'varchar(253)', Null: 'NO', Key: 'MUL', Extra: '' },
      { Field: 'email_verified', Type: 'tinyint(1)', Null: 'NO', Key: '', Extra: '' },
      { Field: 'adult_attested', Type: 'tinyint(1)', Null: 'NO', Key: '', Extra: '' },
      { Field: 'status', Type: 'varchar(20)', Null: 'NO', Key: '', Extra: '' },
      { Field: 'created_at', Type: 'timestamp', Null: 'NO', Key: '', Extra: '' }
    ],
    verification_otps: [
      { Field: 'email', Type: 'varchar(254)', Null: 'NO', Key: 'PRI', Extra: '' },
      { Field: 'display_name', Type: 'varchar(60)', Null: 'NO', Key: '', Extra: '' },
      { Field: 'otp_hash', Type: 'char(64)', Null: 'NO', Key: '', Extra: '' },
      { Field: 'expires_at', Type: 'bigint', Null: 'NO', Key: 'MUL', Extra: '' },
      { Field: 'attempts', Type: 'int', Null: 'NO', Key: '', Extra: '' },
      { Field: 'sent_count', Type: 'int', Null: 'NO', Key: '', Extra: '' },
      { Field: 'sent_window_started_at', Type: 'bigint', Null: 'NO', Key: '', Extra: '' },
      { Field: 'last_sent_at', Type: 'bigint', Null: 'NO', Key: '', Extra: '' }
    ],
    auth_sessions: [
      { Field: 'id', Type: 'char(36)', Null: 'NO', Key: 'PRI', Extra: '' },
      { Field: 'user_id', Type: 'char(36)', Null: 'NO', Key: 'MUL', Extra: '' },
      { Field: 'created_at', Type: 'bigint', Null: 'NO', Key: '', Extra: '' },
      { Field: 'expires_at', Type: 'bigint', Null: 'NO', Key: '', Extra: '' },
      { Field: 'revoked_at', Type: 'bigint', Null: 'YES', Key: '', Extra: '' }
    ]
  };
  const legacyIndexes = {
    users: [{ Column_name: 'email', Non_unique: 0 }, { Column_name: 'college_domain', Non_unique: 1 }],
    verification_otps: [{ Column_name: 'expires_at', Non_unique: 1 }],
    auth_sessions: [{ Key_name: 'PRIMARY', Column_name: 'id', Non_unique: 0 }, { Key_name: 'idx_auth_sessions_user', Column_name: 'user_id', Non_unique: 1 }, { Key_name: 'idx_auth_sessions_expiry', Column_name: 'expires_at', Non_unique: 1 }]
  };
  const tableIndexes = Object.fromEntries(
    Object.entries(TABLES).map(([t, def]) => [
      t,
      Object.entries(def.indexes).flatMap(([Key_name, [unique, ...cols]]) =>
        cols.map((Column_name, idx) => ({ Key_name, Non_unique: unique ? 0 : 1, Seq_in_index: idx + 1, Column_name, Sub_part: null }))
      )
    ])
  );
  const ddlFailOn = applyDdl?.failOnTable || null;

  const conn = {
    connection: { stream: { encrypted: true, authorized: true, getProtocol: () => 'TLSv1.3' } },
    queryLog,
    async query(input, values = []) {
      const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      queryLog.push(sql);
      if (sql === 'SELECT DATABASE() AS name') return [[{ name: 'chatzy' }]];
      if (sql === 'SELECT 1 AS ok') return [[{ ok: 1 }]];
      if (sql === 'SHOW TABLES') return [[...present].map(t => ({ Tables_in_chatzy: t }))];
      if (sql === PRECHECK_SQL.replace(/\s+/g, ' ').trim() || /^SELECT '[a-z_]+' AS name,EXISTS\(SELECT 1 FROM `[a-z_]+` LIMIT 1\) AS has_rows(?:\s+UNION ALL .+)?$/.test(sql)) {
        const names = [...sql.matchAll(/SELECT '([a-z_]+)' AS name,EXISTS/g)].map(m => m[1]);
        return [names.map(name => ({ name, has_rows: populatedTables.has(name) ? 1 : 0 }))];
      }
      const createMatch = /^CREATE TABLE IF NOT EXISTS ([a-z_]+)\b/.exec(sql);
      if (createMatch) {
        if (ddlFailOn === createMatch[1]) {
          throw Object.assign(new Error('Simulated DDL failure'), { code: 'ER_UNKNOWN_FAILURE' });
        }
        present.add(createMatch[1]);
        return [{ warningStatus: 0 }];
      }
      const existsMatch = /^SELECT EXISTS\(SELECT 1 FROM `([a-z_]+)` LIMIT 1\) AS has_rows$/.exec(sql);
      if (existsMatch) return [[{ has_rows: populatedTables.has(existsMatch[1]) ? 1 : 0 }]];
      const colMatch = /^SHOW COLUMNS FROM `?([a-z_]+)`?$/.exec(sql);
      if (colMatch) {
        const name = colMatch[1];
        if (legacyCols[name]) return [legacyCols[name]];
        return [TABLES[name].columns.map(([Field, type, size, nullable]) => ({ Field, Type: size ? `${type}(${size})` : type, Null: nullable ? 'YES' : 'NO', Key: Field === 'id' ? 'PRI' : '' }))];
      }
      const idxMatch = /^SHOW INDEX FROM `?([a-z_]+)`?$/.exec(sql);
      if (idxMatch) return [legacyIndexes[idxMatch[1]] || tableIndexes[idxMatch[1]] || []];
      const ddlMatch = /^SHOW CREATE TABLE `?([a-z_]+)`?$/.exec(sql);
      if (ddlMatch) return [[{ 'Create Table': 'CREATE TABLE `' + ddlMatch[1] + '` (`revoked_at` bigint)' }]];
      if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
        const tbl = values[0] === 'chatzy' ? values[1] : values[0];
        if (tbl === 'auth_sessions') {
          return [[
            { name: 'id', type: 'char', length: 36, nullable: 'NO' },
            { name: 'user_id', type: 'char', length: 36, nullable: 'NO' },
            { name: 'created_at', type: 'bigint', length: null, nullable: 'NO' },
            { name: 'expires_at', type: 'bigint', length: null, nullable: 'NO' },
            { name: 'revoked_at', type: 'bigint', length: null, nullable: 'YES' }
          ]];
        }
        return [TABLES[tbl].columns.map(([name, type, size, nullable]) => ({ name, type, column_type: size ? `${type}(${size})` : type, extra: '', size, nullable: nullable ? 'YES' : 'NO', default_value: name === 'review_version' ? '0' : null, collation: type === 'char' ? 'ascii_bin' : null }))];
      }
      if (sql.includes('INFORMATION_SCHEMA.TABLE_CONSTRAINTS')) return [[{ type: 'PRIMARY KEY' }]];
      if (/^SELECT SHA2\(/.test(sql)) return [[]];
      throw new Error('Unexpected SQL in offline schema mock: ' + sql);
    },
    execute(input, values = []) { return this.query(input, values); },
    destroy() {}
  };
  return conn;
}

test('D1: foundationLive with REAL inspectDatabase executes bounded PRECHECK_SQL BEFORE inspection and never runs COUNT(*)', async () => {
  const dir = makeTempDir('chatzy-d1-real-inspect-');
  const populatedConn = createRealisticSchemaConnection({ populatedTables: new Set(['users']) });
  try {
    await assert.rejects(
      foundationLive({
        env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
        backendDirectory: backendDir,
        manifestDirectory: dir,
        protectedFiles: protectedFixture,
        verifiedConnection: async () => ({ connection: populatedConn, identity: { engine_version: 'TiDB-offline' }, tlsProtocol: 'TLSv1.3' }),
        inspectDatabase,
        rawPool: { async getConnection() { throw new Error('Should not acquire pool'); }, async end() {} },
        observeEventLoop: false
      }),
      { code: 'FIXTURE_TARGET_NOT_EMPTY' }
    );
    assert.equal(populatedConn.queryLog[0], PRECHECK_SQL.replace(/\s+/g, ' ').trim());
    assert.equal(populatedConn.queryLog.some(q => q.includes('SELECT COUNT(*)')), false);
    assert.equal(populatedConn.queryLog.some(q => q.includes('SHOW COLUMNS')), false);
  } finally {
    removeDirRecursive(dir);
  }

  // Empty target also uses bounded EXISTS(... LIMIT 1) inside real inspectDatabase both before and during accounted verify.
  const dirClean = makeTempDir('chatzy-d1-empty-real-');
  const setupConn = createRealisticSchemaConnection();
  const baseMock = createOfflineFoundationMock();
  const wrappedRawPool = {
    async getConnection() {
      const base = await baseMock.rawPool.getConnection();
      return {
        ...base,
        async query(input, values = []) {
          const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
          if (sql === 'SHOW TABLES' || sql.startsWith('SHOW INDEX') || sql.includes('INFORMATION_SCHEMA.') || sql.startsWith('SELECT EXISTS(')) {
            return setupConn.query(input, values);
          }
          if (sql.startsWith('SHOW COLUMNS FROM ') || sql.startsWith('SHOW CREATE TABLE ')) return setupConn.query(input, values);
          return base.query(input, values);
        },
        execute(input, values = []) {
          const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
          if (sql.includes('INFORMATION_SCHEMA.')) return setupConn.execute(input, values);
          return base.execute(input, values);
        }
      };
    },
    end: baseMock.rawPool.end
  };
  try {
    const h = await foundationLive({
      env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
      backendDirectory: backendDir,
      manifestDirectory: dirClean,
      protectedFiles: protectedFixture,
      verifiedConnection: async () => ({ connection: setupConn, identity: { engine_version: 'TiDB-offline' }, tlsProtocol: 'TLSv1.3' }),
      inspectDatabase,
      rawPool: wrappedRawPool,
      observeEventLoop: false
    });
    assert.equal(setupConn.queryLog[0], PRECHECK_SQL.replace(/\s+/g, ' ').trim());
    assert.equal(setupConn.queryLog.some(q => /^SELECT COUNT\(\*\) AS n FROM (?:users|verification_otps|auth_sessions)$/.test(q)), false);
    await h.cleanup();
    assert.equal(h.state.cleanupQueries > 40, true);
    assert.equal(setupConn.queryLog.some(q => /^SELECT COUNT\(\*\) AS n FROM (?:users|verification_otps|auth_sessions)$/.test(q)), false);
  } finally {
    removeDirRecursive(dirClean);
  }
});

test('D3: opaque target proof prevents forgery, blocks protected DB_USER / short password / file safety conflicts / unprefixed fallback', async () => {
  assert.throws(() => assertApprovedDisposableTargetProof({
    approved: true,
    disposableConfirmed: true,
    isolatedFromEnvFile: true,
    database: 'chatzy',
    target: 'disposable-starter-01.tidb.test'
  }), { code: 'TEST_DB_TARGET_UNVERIFIED' });

  const resolved = resolveIsolatedTestDbConfig({ env: disposableEnv(), backendDirectory: backendDir, protectedFiles: protectedFixture });
  assert.equal(resolved.targetProof.ownershipVerifiedExternally, false);
  assert.equal(resolved.targetProof.authorizationScope, 'process_local_isolation_only');
  assert.throws(() => assertApprovedDisposableTargetProof(resolved.targetProof, { host: 'other-host.tidb.test', port: 4000, database: 'chatzy', user: resolved.db.user }), { code: 'TEST_DB_TARGET_MISMATCH' });

  // Protected DB_USER reuse and short (<6 char) protected DB_PASSWORD reuse are both blocked.
  const shortPassFixture = [{ path: 'backend/.env', content: 'DB_HOST=prot.tidb.example\nDB_USER=prot_owner\nDB_PASSWORD=abc\nDB_NAME=chatzy\nDB_SSL=true\n' }];
  assert.throws(() => resolveIsolatedTestDbConfig({ env: disposableEnv({ CHATZY_TEST_DB_USER: 'prot_owner' }), backendDirectory: backendDir, protectedFiles: shortPassFixture }), { code: 'TEST_DB_PROTECTED_CREDENTIALS' });
  assert.throws(() => resolveIsolatedTestDbConfig({ env: disposableEnv({ CHATZY_TEST_DB_PASSWORD: 'abc' }), backendDirectory: backendDir, protectedFiles: shortPassFixture }), { code: 'TEST_DB_PROTECTED_CREDENTIALS' });

  // Unprefixed DB_* ambient fallback is forbidden; NODE_OPTIONS dotenv preload is forbidden.
  const unprefixed = {
    CHATZY_DISPOSABLE_TEST_DB: '1',
    CHATZY_TEST_DB_TARGET: 'ambient.tidb.test',
    DB_HOST: 'ambient.tidb.test',
    DB_PORT: '4000',
    DB_USER: 'ambient_u',
    DB_PASSWORD: 'ambient-password',
    DB_NAME: 'chatzy',
    DB_SSL: 'true'
  };
  assert.throws(() => resolveIsolatedTestDbConfig({ env: unprefixed, backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_UNPREFIXED_FORBIDDEN' });
  assert.throws(() => resolveIsolatedTestDbConfig({ env: disposableEnv({ NODE_OPTIONS: '--require dotenv/config' }), backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_DOTENV_FORBIDDEN' });

  // CHATZY_TEST_ENV_FILE cannot smuggle NODE_ENV=production, MATCHMAKING_ENABLED=true, conflicts, or unprefixed DB_*.
  const dir = makeTempDir('chatzy-d3-file-');
  const file = path.join(dir, 'isolated.env');
  try {
    fs.writeFileSync(file, 'MATCHMAKING_ENABLED=true\nCHATZY_TEST_DB_HOST=disp.tidb.test\nCHATZY_TEST_DB_USER=u\nCHATZY_TEST_DB_PASSWORD=secret-pass\nCHATZY_TEST_DB_NAME=chatzy\nCHATZY_TEST_DB_SSL=true\n');
    assert.throws(() => resolveIsolatedTestDbConfig({ env: { CHATZY_DISPOSABLE_TEST_DB: '1', CHATZY_TEST_DB_TARGET: 'disp.tidb.test', CHATZY_TEST_ENV_FILE: file }, backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_MATCHMAKING_ENABLED_FORBIDDEN' });

    fs.writeFileSync(file, 'NODE_ENV=production\nCHATZY_TEST_DB_HOST=disp.tidb.test\nCHATZY_TEST_DB_USER=u\nCHATZY_TEST_DB_PASSWORD=secret-pass\nCHATZY_TEST_DB_NAME=chatzy\nCHATZY_TEST_DB_SSL=true\n');
    assert.throws(() => resolveIsolatedTestDbConfig({ env: { CHATZY_DISPOSABLE_TEST_DB: '1', CHATZY_TEST_DB_TARGET: 'disp.tidb.test', CHATZY_TEST_ENV_FILE: file }, backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_PRODUCTION_FORBIDDEN' });

    fs.writeFileSync(file, 'NODE_ENV=test\nCHATZY_TEST_DB_HOST=disp.tidb.test\nCHATZY_TEST_DB_USER=u\nCHATZY_TEST_DB_PASSWORD=secret-pass\nCHATZY_TEST_DB_NAME=chatzy\nCHATZY_TEST_DB_SSL=true\n');
    assert.throws(() => resolveIsolatedTestDbConfig({ env: { NODE_ENV: 'development', CHATZY_DISPOSABLE_TEST_DB: '1', CHATZY_TEST_DB_TARGET: 'disp.tidb.test', CHATZY_TEST_ENV_FILE: file }, backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_CONFIG_CONFLICT' });

    fs.writeFileSync(file, 'DB_HOST=disp.tidb.test\nDB_USER=u\nDB_PASSWORD=secret-pass\nDB_NAME=chatzy\nDB_SSL=true\n');
    assert.throws(() => resolveIsolatedTestDbConfig({ env: { CHATZY_DISPOSABLE_TEST_DB: '1', CHATZY_TEST_DB_TARGET: 'disp.tidb.test', CHATZY_TEST_ENV_FILE: file }, backendDirectory: backendDir, protectedFiles: protectedFixture }), { code: 'TEST_DB_UNPREFIXED_FORBIDDEN' });

    // applySanitizedProcessEnv removes stale inherited keys in-place.
    const mutableEnv = { ...disposableEnv(), DOTENV_CONFIG_PATH: path.join(backendDir, '.env'), CHATZY_TEST_ENV_FILE: file };
    applySanitizedProcessEnv(mutableEnv, resolved);
    assert.equal('DOTENV_CONFIG_PATH' in mutableEnv, false);
    assert.equal('CHATZY_TEST_ENV_FILE' in mutableEnv, false);

    // verifiedConnection & verifyLocking require authentic targetProof before opening connections or touching manifests.
    await assert.rejects(
      () => verifiedConnection(resolved.db, { targetProof: { approved: true, disposableConfirmed: true, isolatedFromEnvFile: true, database: 'chatzy', target: resolved.db.host } }),
      { code: 'TEST_DB_TARGET_UNVERIFIED' }
    );
    await assert.rejects(
      () => verifyLocking(resolved.db, { targetProof: { approved: false }, manifestDirectory: dir }),
      { code: 'TEST_DB_TARGET_UNVERIFIED' }
    );
  } finally {
    removeDirRecursive(dir);
  }
});

test('D4: rejects unsafe cleanup SQL, unowned fixture params, cleanup deadline expiry, and accounts post-cleanup verify', async () => {
  assert.equal(isAllowedCleanupSql('DELETE FROM users WHERE 1=1', 'delete'), false);
  assert.equal(isAllowedCleanupSql("DELETE FROM users WHERE email LIKE '%@test'", 'delete'), false);
  assert.equal(isAllowedCleanupSql('DELETE FROM users WHERE id=?', 'delete'), false);
  assert.equal(isAllowedCleanupSql("SELECT * FROM users INTO OUTFILE '/tmp/leak.txt'", 'reconcile'), false);
  assert.equal(isAllowedCleanupSql("SELECT * FROM users INTO DUMPFILE '/tmp/leak.txt'", 'verify'), false);
  assert.equal(isAllowedCleanupSql('SELECT SLEEP(5)', 'reconcile'), false);
  assert.equal(isAllowedCleanupSql('DELETE FROM users WHERE id=? AND email=? AND college_domain=?', 'delete', { operationName: 'createPending' }), false);
  assert.equal(isAllowedCleanupSql('SHOW TABLES', 'verify', { operationName: 'fixture_verify' }), true);
  assert.equal(isAllowedCleanupSql('SHOW TABLES', 'verify', { operationName: 'fixture_cleanup' }), false);

  // Unowned ID rejection during cleanup retains recovery manifest, and cleanupDeadlineMs expiry retains manifest.
  const dirUnowned = makeTempDir('chatzy-d4-unowned-');
  const mockUnowned = createOfflineFoundationMock();
  try {
    const h = await foundationLive({
      env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
      backendDirectory: backendDir,
      manifestDirectory: dirUnowned,
      protectedFiles: protectedFixture,
      verifiedConnection: mockUnowned.verifiedConnection,
      inspectDatabase: mockUnowned.inspectDatabase,
      rawPool: mockUnowned.rawPool,
      observeEventLoop: false
    });
    h.state.cleanup = true;
    h.state.cleanupStage = 'delete';
    await assert.rejects(
      h.sql('DELETE FROM users WHERE id=? AND email=? AND college_domain=?', ['00000000-0000-4000-8000-999999999999', 'other@student.edu', 'student.edu']),
      { code: 'SERVICE_UNAVAILABLE' }
    );
    h.state.cleanup = false;
    h.state.cleanupStage = null;
    await h.cleanup();
  } finally {
    removeDirRecursive(dirUnowned);
  }

  const dirDeadline = makeTempDir('chatzy-d4-deadline-');
  const mockDeadline = createOfflineFoundationMock();
  try {
    const h = await foundationLive({
      env: disposableEnv({ CHATZY_FOUNDATION_INTEGRATION: '1' }),
      backendDirectory: backendDir,
      manifestDirectory: dirDeadline,
      protectedFiles: protectedFixture,
      verifiedConnection: mockDeadline.verifiedConnection,
      inspectDatabase: mockDeadline.inspectDatabase,
      rawPool: mockDeadline.rawPool,
      observeEventLoop: false,
      cleanupDeadlineMs: 1
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    // Force cleanup deadline exceeded immediately on first cleanup SQL by backdating cleanupStarted once tracker enters cleanup.
    const origRun = h.tracker.run.bind(h.tracker);
    h.tracker.run = (name, key, work, opts) => {
      if (h.state.cleanupStarted !== null) h.state.cleanupStarted -= 1000;
      return origRun(name, key, work, opts);
    };
    await assert.rejects(h.cleanup(), /Foundation cleanup or diagnostic flush failed; retain exact manifest/);
    assert.equal(fs.existsSync(h.manifestPath), true);
  } finally {
    removeDirRecursive(dirDeadline);
  }
});

test('D5: bootstrap Phase 0, strict base-table validation, DDL-only safety migration separation, and partial DDL recovery', async () => {
  // phase0Statements accepts only users + verification_otps CREATE TABLE IF NOT EXISTS.
  const schemaText = fs.readFileSync(path.join(backendDir, 'schema.sql'), 'utf8');
  assert.equal(phase0Statements(schemaText).length, 2);
  assert.throws(() => phase0Statements('DROP TABLE users; CREATE TABLE IF NOT EXISTS verification_otps (email VARCHAR(254));'), { code: 'BOOTSTRAP_SQL_SCOPE_INVALID' });

  // Requires explicit CHATZY_BOOTSTRAP_EMPTY_DB=1 before connecting.
  const dirBoot = makeTempDir('chatzy-d5-boot-');
  try {
    await assert.rejects(
      runPhase0Bootstrap({ env: disposableEnv(), protectedFiles: protectedFixture, manifestDirectory: dirBoot, mysqlLib: { createConnection: async () => { throw new Error('Should not connect'); } } }),
      { code: 'BOOTSTRAP_EXPLICIT_OPT_IN_REQUIRED' }
    );

    // Rejects non-empty existing tables.
    await assert.rejects(
      runPhase0Bootstrap({
        env: disposableEnv({ CHATZY_BOOTSTRAP_EMPTY_DB: '1' }),
        protectedFiles: protectedFixture,
        manifestDirectory: dirBoot,
        mysqlLib: { createConnection: async () => createRealisticSchemaConnection({ existingTables: ['users'] }) }
      }),
      { code: 'BOOTSTRAP_TARGET_NOT_EMPTY' }
    );

    // Clean blank bootstrap succeeds with 0 DML and validates schema; partial failure reports appliedBeforeFailure cleanly.
    const blankConn = createRealisticSchemaConnection({ existingTables: [] });
    const bootOk = await runPhase0Bootstrap({
      env: disposableEnv({ CHATZY_BOOTSTRAP_EMPTY_DB: '1' }),
      protectedFiles: protectedFixture,
      manifestDirectory: dirBoot,
      mysqlLib: { createConnection: async () => blankConn }
    });
    assert.equal(bootOk.bootstrap, 'PASS');
    assert.equal(bootOk.ddlOnly, true);
    assert.equal(bootOk.dmlExecuted, false);
    assert.deepEqual(bootOk.applied, ['users', 'verification_otps']);
    assert.equal(blankConn.queryLog.some(q => /^(?:INSERT|UPDATE|DELETE)\b/.test(q)), false);

    const partialConn = createRealisticSchemaConnection({ existingTables: [], applyDdl: { failOnTable: 'verification_otps' } });
    await assert.rejects(
      runPhase0Bootstrap({
        env: disposableEnv({ CHATZY_BOOTSTRAP_EMPTY_DB: '1' }),
        protectedFiles: protectedFixture,
        manifestDirectory: dirBoot,
        mysqlLib: { createConnection: async () => partialConn }
      }),
      { code: 'ER_UNKNOWN_FAILURE' }
    );
  } finally {
    removeDirRecursive(dirBoot);
  }

  // migrate-sessions validates base Phase 0 schema columns BEFORE 001 DDL and never uses COUNT(*).
  const badUsersConn = createRealisticSchemaConnection({ existingTables: ['users', 'verification_otps'], brokenUsersColumn: true });
  await assert.rejects(
    runSessionMigration({
      env: disposableEnv(),
      protectedFiles: protectedFixture,
      mysqlLib: { createConnection: async () => badUsersConn }
    }),
    { code: 'LEGACY_SCHEMA_CONFLICT' }
  );
  assert.equal(badUsersConn.queryLog.some(q => q.startsWith('CREATE TABLE IF NOT EXISTS auth_sessions')), false);

  const validSessConn = createRealisticSchemaConnection({ existingTables: ['users', 'verification_otps'] });
  const sessOk = await runSessionMigration({
    env: disposableEnv(),
    protectedFiles: protectedFixture,
    mysqlLib: { createConnection: async () => validSessConn }
  });
  assert.equal(sessOk.migrationApplied, true);
  assert.equal(validSessConn.queryLog.some(q => /SELECT.*COUNT\(\*\)/i.test(q)), false);

  // migrate-matchmaking-safety separates DDL (--ddl-only / default, 0 verifyLock calls) from --preflight (verifyLock only, 0 DDL).
  const dirSafety = makeTempDir('chatzy-d5-safety-');
  try {
    let lockCalls = 0;
    const safetyDdlConn = createRealisticSchemaConnection({ existingTables: ['users', 'verification_otps', 'auth_sessions'] });
    const ddlRes = await runSafetyMigration({
      args: ['--ddl-only'],
      env: disposableEnv(),
      protectedFiles: protectedFixture,
      manifestDirectory: dirSafety,
      verifyConn: async () => ({ connection: safetyDdlConn, identity: { engine_version: 'TiDB-offline' }, tlsProtocol: 'TLSv1.3' }),
      verifyLock: async () => { lockCalls++; return {}; }
    });
    assert.equal(ddlRes.ddlOnly, true);
    assert.equal(ddlRes.dmlExecuted, false);
    assert.equal(lockCalls, 0);
    assert.deepEqual(ddlRes.applied, ['matches', 'user_blocks', 'user_reports']);
    assert.equal(safetyDdlConn.queryLog.some(q => q.includes('SELECT COUNT(*)')), false);

    const preflightConn = createRealisticSchemaConnection({ existingTables: ['users', 'verification_otps', 'auth_sessions'] });
    const preflightRes = await runSafetyMigration({
      args: ['--preflight'],
      env: disposableEnv(),
      protectedFiles: protectedFixture,
      manifestDirectory: dirSafety,
      verifyConn: async () => ({ connection: preflightConn, identity: { engine_version: 'TiDB-offline' }, tlsProtocol: 'TLSv1.3' }),
      verifyLock: async (_db, opts) => {
        lockCalls++;
        assertApprovedDisposableTargetProof(opts.targetProof);
        return { pessimisticLocks: true };
      }
    });
    assert.equal(preflightRes.ddlExecuted, false);
    assert.equal(lockCalls, 1);
    assert.equal(preflightConn.queryLog.some(q => q.startsWith('CREATE TABLE')), false);

    await assert.rejects(
      runSafetyMigration({ args: ['--preflight', '--ddl-only'], env: disposableEnv(), protectedFiles: protectedFixture }),
      { code: 'INVALID_MIGRATION_OPTION' }
    );
  } finally {
    removeDirRecursive(dirSafety);
  }
});

test('M1: assertApprovedDisposableTargetProof requires complete host, port, user, database, and TLS identity', () => {
  const resolved = resolveIsolatedTestDbConfig({
    env: disposableEnv({ CHATZY_TEST_DB_PORT: '4001' }),
    backendDirectory: backendDir,
    protectedFiles: protectedFixture
  });

  // Complete matching identity succeeds (with TLSv1.2 or TLSv1.3).
  assertApprovedDisposableTargetProof(resolved.targetProof, resolved.db);
  assertApprovedDisposableTargetProof(resolved.targetProof, {
    ...resolved.db,
    ssl: { minVersion: 'TLSv1.3', rejectUnauthorized: true, verifyIdentity: true }
  });

  // Omitted or invalid fields on `db` must never bypass target identity checks.
  for (const incompleteOrWeak of [
    { port: 4001, user: resolved.db.user, database: 'chatzy', ssl: resolved.db.ssl },
    { host: resolved.db.host, port: 4001, database: 'chatzy', ssl: resolved.db.ssl },
    { host: resolved.db.host, port: 4001, user: resolved.db.user, ssl: resolved.db.ssl },
    { host: resolved.db.host, user: resolved.db.user, database: 'chatzy', ssl: resolved.db.ssl },
    { host: resolved.db.host, port: 4000, user: resolved.db.user, database: 'chatzy', ssl: resolved.db.ssl },
    { host: resolved.db.host, port: 4001, user: resolved.db.user, database: 'chatzy' },
    { host: resolved.db.host, port: 4001, user: resolved.db.user, database: 'chatzy', ssl: true },
    { host: resolved.db.host, port: 4001, user: resolved.db.user, database: 'chatzy', ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: false, verifyIdentity: true } },
    { host: resolved.db.host, port: 4001, user: resolved.db.user, database: 'chatzy', ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: false } },
    { host: resolved.db.host, port: 4001, user: resolved.db.user, database: 'chatzy', ssl: { minVersion: 'TLSv1', rejectUnauthorized: true, verifyIdentity: true } },
    {}
  ]) {
    assert.throws(
      () => assertApprovedDisposableTargetProof(resolved.targetProof, incompleteOrWeak),
      { code: 'TEST_DB_TARGET_MISMATCH' }
    );
  }
});

test('M3 & M4: Phase 0 bootstrap blocks when recovery manifest exists and migrations/preflight fail closed on missing TLS streams', async () => {
  const manifestDir = makeTempDir('chatzy-m3-recovery-');
  const manifestFile = path.join(manifestDir, 'chatzy-foundation-fixtures-11111111-1111-4111-8111-111111111111.json');
  fs.writeFileSync(manifestFile, JSON.stringify({ database: 'chatzy', runId: '11111111-1111-4111-8111-111111111111' }), { mode: 0o600 });
  let connectCalled = false;
  try {
    await assert.rejects(
      runPhase0Bootstrap({
        env: disposableEnv({ CHATZY_BOOTSTRAP_EMPTY_DB: '1' }),
        protectedFiles: protectedFixture,
        manifestDirectory: manifestDir,
        mysqlLib: { createConnection: async () => { connectCalled = true; return {}; } }
      }),
      { code: 'FIXTURE_RECOVERY_REQUIRED' }
    );
    assert.equal(connectCalled, false);
    assert.equal(fs.existsSync(manifestFile), true);
  } finally {
    removeDirRecursive(manifestDir);
  }

  // When manifest directory is clean, Phase 0 bootstrap still enforces its empty-database gate.
  const emptyManifestDir = makeTempDir('chatzy-m3-clean-');
  try {
    await assert.rejects(
      runPhase0Bootstrap({
        env: disposableEnv({ CHATZY_BOOTSTRAP_EMPTY_DB: '1' }),
        protectedFiles: protectedFixture,
        manifestDirectory: emptyManifestDir,
        mysqlLib: { createConnection: async () => createRealisticSchemaConnection({ existingTables: ['users'] }) }
      }),
      { code: 'BOOTSTRAP_TARGET_NOT_EMPTY' }
    );
  } finally {
    removeDirRecursive(emptyManifestDir);
  }

  // Missing connection.connection / stream / unencrypted / unauthorized streams fail cleanly with MIGRATION_TLS_NOT_VERIFIED / BOOTSTRAP_TLS_NOT_VERIFIED.
  for (const brokenConn of [
    { destroy() {} },
    { connection: null, destroy() {} },
    { connection: { stream: null }, destroy() {} },
    { connection: { stream: { encrypted: false, authorized: true } }, destroy() {} },
    { connection: { stream: { encrypted: true, authorized: false } }, destroy() {} },
    { connection: { stream: { encrypted: 'yes', authorized: true } }, destroy() {} }
  ]) {
    let destroyed = false;
    const trackedConn = { ...brokenConn, destroy() { destroyed = true; } };
    await assert.rejects(
      runSessionMigration({
        env: disposableEnv(),
        protectedFiles: protectedFixture,
        mysqlLib: { createConnection: async () => trackedConn }
      }),
      { code: 'MIGRATION_TLS_NOT_VERIFIED' }
    );
    assert.equal(destroyed, true);

    destroyed = false;
    const bootDir = makeTempDir('chatzy-m4-boot-');
    try {
      await assert.rejects(
        runPhase0Bootstrap({
          env: disposableEnv({ CHATZY_BOOTSTRAP_EMPTY_DB: '1' }),
          protectedFiles: protectedFixture,
          manifestDirectory: bootDir,
          mysqlLib: { createConnection: async () => ({ ...brokenConn, destroy() { destroyed = true; } }) }
        }),
        { code: 'BOOTSTRAP_TLS_NOT_VERIFIED' }
      );
      assert.equal(destroyed, true);
    } finally {
      removeDirRecursive(bootDir);
    }
  }
});

test('Gate 0 shared Starter gateway: requires explicit distinct tenant prefix and preserves strict non-shared/credential guards', () => {
  const sharedHost = 'gateway01.ap-southeast-1.prod.aws.tidbcloud.com';
  const protectedPrefix = 'protCluster12345';
  const testPrefix = 'dispCluster67890';
  const sharedProtectedFiles = [{
    path: 'backend/.env',
    content: `DB_HOST=${sharedHost}\nDB_USER=${protectedPrefix}.root\nDB_PASSWORD=prot-starter-secret\nDB_NAME=chatzy\nDB_SSL=true\n`
  }];

  // 1. Valid shared Starter gateway with explicit distinct tenant prefix & matching user passes, still marking ownershipVerifiedExternally: false.
  const okShared = resolveIsolatedTestDbConfig({
    env: disposableEnv({
      CHATZY_TEST_DB_TARGET: sharedHost,
      CHATZY_TEST_DB_HOST: sharedHost,
      CHATZY_TEST_DB_TENANT_PREFIX: testPrefix,
      CHATZY_TEST_DB_USER: `${testPrefix}.stage1_ddl`,
      CHATZY_TEST_DB_PASSWORD: 'disp-starter-unique-pass'
    }),
    backendDirectory: backendDir,
    protectedFiles: sharedProtectedFiles
  });
  assert.equal(okShared.db.host, sharedHost);
  assert.equal(okShared.db.user, `${testPrefix}.stage1_ddl`);
  assert.equal(okShared.db.ssl.rejectUnauthorized, true);
  assert.equal(okShared.db.ssl.verifyIdentity, true);
  assert.equal(okShared.targetProof.sharedGatewayMatched, true);
  assert.equal(okShared.targetProof.tenantPrefixConfirmed, true);
  assert.equal(okShared.targetProof.ownershipVerifiedExternally, false);
  assert.equal(okShared.targetProof.authorizationScope, 'process_local_isolation_only');
  assert.equal(JSON.stringify(okShared.targetProof).includes(testPrefix), false);
  assertApprovedDisposableTargetProof(okShared.targetProof, okShared.db);
  assert.equal(
    buildSanitizedChildEnv({ CHATZY_TEST_DB_TENANT_PREFIX: testPrefix }, okShared).CHATZY_TEST_DB_TENANT_PREFIX,
    undefined
  );

  // 2. Ordinary or dedicated protected hosts STILL fail unconditionally even with distinct prefixes.
  for (const nonSharedHost of [
    'protected-dev.tidb.example',
    'dedicated-01.clusters.tidbcloud.com',
    'evil.gateway01.ap-southeast-1.prod.aws.tidbcloud.com',
    'gateway01.custom.example.com'
  ]) {
    const dedicatedProtected = [{
      path: 'backend/.env',
      content: `DB_HOST=${nonSharedHost}\nDB_USER=${protectedPrefix}.root\nDB_PASSWORD=prot-starter-secret\nDB_NAME=chatzy\nDB_SSL=true\n`
    }];
    assert.throws(() => resolveIsolatedTestDbConfig({
      env: disposableEnv({
        CHATZY_TEST_DB_TARGET: nonSharedHost,
        CHATZY_TEST_DB_HOST: nonSharedHost,
        CHATZY_TEST_DB_TENANT_PREFIX: testPrefix,
        CHATZY_TEST_DB_USER: `${testPrefix}.stage1_ddl`,
        CHATZY_TEST_DB_PASSWORD: 'disp-starter-unique-pass'
      }),
      backendDirectory: backendDir,
      protectedFiles: dedicatedProtected
    }), { code: 'TEST_DB_PROTECTED_TARGET' });
  }

  // 3. Rejects missing explicit prefix on shared gateway.
  assert.throws(() => resolveIsolatedTestDbConfig({
    env: disposableEnv({
      CHATZY_TEST_DB_TARGET: sharedHost,
      CHATZY_TEST_DB_HOST: sharedHost,
      CHATZY_TEST_DB_USER: `${testPrefix}.stage1_ddl`,
      CHATZY_TEST_DB_PASSWORD: 'disp-starter-unique-pass'
    }),
    backendDirectory: backendDir,
    protectedFiles: sharedProtectedFiles
  }), { code: 'TEST_DB_TENANT_PREFIX_REQUIRED' });

  // Rejects placing prefix only inside test env file without outer env confirmation.
  const dir = makeTempDir('chatzy-shared-gw-');
  const cfgFile = path.join(dir, 'shared-gw.cfg');
  try {
    fs.writeFileSync(cfgFile, [
      `CHATZY_TEST_DB_HOST=${sharedHost}`,
      'CHATZY_TEST_DB_PORT=4000',
      `CHATZY_TEST_DB_TENANT_PREFIX=${testPrefix}`,
      `CHATZY_TEST_DB_USER=${testPrefix}.stage1_ddl`,
      'CHATZY_TEST_DB_PASSWORD=disp-starter-unique-pass',
      'CHATZY_TEST_DB_NAME=chatzy',
      'CHATZY_TEST_DB_SSL=true'
    ].join('\n'), { mode: 0o600 });

    assert.throws(() => resolveIsolatedTestDbConfig({
      env: { NODE_ENV: 'development', MATCHMAKING_ENABLED: 'false', CHATZY_DISPOSABLE_TEST_DB: '1', CHATZY_TEST_DB_TARGET: sharedHost, CHATZY_TEST_ENV_FILE: cfgFile },
      backendDirectory: backendDir,
      protectedFiles: sharedProtectedFiles
    }), { code: 'TEST_DB_TENANT_PREFIX_REQUIRED' });

    assert.throws(() => resolveIsolatedTestDbConfig({
      env: { NODE_ENV: 'development', MATCHMAKING_ENABLED: 'false', CHATZY_DISPOSABLE_TEST_DB: '1', CHATZY_TEST_DB_TARGET: sharedHost, CHATZY_TEST_DB_TENANT_PREFIX: 'otherPrefix99999', CHATZY_TEST_ENV_FILE: cfgFile },
      backendDirectory: backendDir,
      protectedFiles: sharedProtectedFiles
    }), { code: 'TEST_DB_CONFIG_CONFLICT' });
  } finally {
    removeDirRecursive(dir);
  }

  // 4. Rejects malformed or placeholder prefixes and missing/malformed user prefix syntax.
  for (const badPrefix of ['short', 'bad prefix 123', 'bad.prefix123', '-leadingdash', 'trailingdash-']) {
    assert.throws(() => resolveIsolatedTestDbConfig({
      env: disposableEnv({
        CHATZY_TEST_DB_TARGET: sharedHost,
        CHATZY_TEST_DB_HOST: sharedHost,
        CHATZY_TEST_DB_TENANT_PREFIX: badPrefix,
        CHATZY_TEST_DB_USER: `${badPrefix}.stage1_ddl`,
        CHATZY_TEST_DB_PASSWORD: 'disp-starter-unique-pass'
      }),
      backendDirectory: backendDir,
      protectedFiles: sharedProtectedFiles
    }), { code: 'TEST_DB_TENANT_PREFIX_INVALID' });
  }
  assert.throws(() => resolveIsolatedTestDbConfig({
    env: disposableEnv({
      CHATZY_TEST_DB_TARGET: sharedHost,
      CHATZY_TEST_DB_HOST: sharedHost,
      CHATZY_TEST_DB_TENANT_PREFIX: 'your-prefix',
      CHATZY_TEST_DB_USER: `${testPrefix}.stage1_ddl`,
      CHATZY_TEST_DB_PASSWORD: 'disp-starter-unique-pass'
    }),
    backendDirectory: backendDir,
    protectedFiles: sharedProtectedFiles
  }), { code: 'TEST_DB_TENANT_PREFIX_INVALID' });
  for (const badUser of ['stage1_ddl', `${testPrefix}.`, '.stage1_ddl', `${testPrefix}.a.b`, 'short.stage1_ddl']) {
    assert.throws(() => resolveIsolatedTestDbConfig({
      env: disposableEnv({
        CHATZY_TEST_DB_TARGET: sharedHost,
        CHATZY_TEST_DB_HOST: sharedHost,
        CHATZY_TEST_DB_TENANT_PREFIX: testPrefix,
        CHATZY_TEST_DB_USER: badUser,
        CHATZY_TEST_DB_PASSWORD: 'disp-starter-unique-pass'
      }),
      backendDirectory: backendDir,
      protectedFiles: sharedProtectedFiles
    }), { code: 'TEST_DB_TENANT_PREFIX_INVALID' });
  }

  // 5. Rejects prefix mismatch between expected prefix and test user.
  assert.throws(() => resolveIsolatedTestDbConfig({
    env: disposableEnv({
      CHATZY_TEST_DB_TARGET: sharedHost,
      CHATZY_TEST_DB_HOST: sharedHost,
      CHATZY_TEST_DB_TENANT_PREFIX: testPrefix,
      CHATZY_TEST_DB_USER: 'differentDisp999.stage1_ddl',
      CHATZY_TEST_DB_PASSWORD: 'disp-starter-unique-pass'
    }),
    backendDirectory: backendDir,
    protectedFiles: sharedProtectedFiles
  }), { code: 'TEST_DB_TENANT_PREFIX_MISMATCH' });

  // 6. Rejects same-prefix collisions (exact and case-insensitive) and unprefixed protected .env users.
  for (const collidingPrefix of [protectedPrefix, protectedPrefix.toUpperCase()]) {
    assert.throws(() => resolveIsolatedTestDbConfig({
      env: disposableEnv({
        CHATZY_TEST_DB_TARGET: sharedHost,
        CHATZY_TEST_DB_HOST: sharedHost,
        CHATZY_TEST_DB_TENANT_PREFIX: collidingPrefix,
        CHATZY_TEST_DB_USER: `${collidingPrefix}.stage1_ddl`,
        CHATZY_TEST_DB_PASSWORD: 'disp-starter-unique-pass'
      }),
      backendDirectory: backendDir,
      protectedFiles: sharedProtectedFiles
    }), { code: 'TEST_DB_PROTECTED_TARGET' });
  }

  const unprefixedProtected = [{
    path: 'backend/.env',
    content: `DB_HOST=${sharedHost}\nDB_USER=root\nDB_PASSWORD=prot-starter-secret\nDB_NAME=chatzy\nDB_SSL=true\n`
  }];
  assert.throws(() => resolveIsolatedTestDbConfig({
    env: disposableEnv({
      CHATZY_TEST_DB_TARGET: sharedHost,
      CHATZY_TEST_DB_HOST: sharedHost,
      CHATZY_TEST_DB_TENANT_PREFIX: testPrefix,
      CHATZY_TEST_DB_USER: `${testPrefix}.stage1_ddl`,
      CHATZY_TEST_DB_PASSWORD: 'disp-starter-unique-pass'
    }),
    backendDirectory: backendDir,
    protectedFiles: unprefixedProtected
  }), { code: 'TEST_DB_PROTECTED_TARGET' });

  // 7. Rejects protected full user reuse and protected password reuse even with distinct prefix.
  assert.throws(() => resolveIsolatedTestDbConfig({
    env: disposableEnv({
      CHATZY_TEST_DB_TARGET: sharedHost,
      CHATZY_TEST_DB_HOST: sharedHost,
      CHATZY_TEST_DB_TENANT_PREFIX: protectedPrefix,
      CHATZY_TEST_DB_USER: `${protectedPrefix}.root`,
      CHATZY_TEST_DB_PASSWORD: 'disp-starter-unique-pass'
    }),
    backendDirectory: backendDir,
    protectedFiles: sharedProtectedFiles
  }), { code: 'TEST_DB_PROTECTED_CREDENTIALS' });

  assert.throws(() => resolveIsolatedTestDbConfig({
    env: disposableEnv({
      CHATZY_TEST_DB_TARGET: sharedHost,
      CHATZY_TEST_DB_HOST: sharedHost,
      CHATZY_TEST_DB_TENANT_PREFIX: testPrefix,
      CHATZY_TEST_DB_USER: `${testPrefix}.stage1_ddl`,
      CHATZY_TEST_DB_PASSWORD: 'prot-starter-secret'
    }),
    backendDirectory: backendDir,
    protectedFiles: sharedProtectedFiles
  }), { code: 'TEST_DB_PROTECTED_CREDENTIALS' });

  // 8. Proof tampering or swapped db.user fails closed.
  assert.throws(
    () => assertApprovedDisposableTargetProof({ ...okShared.targetProof, ownershipVerifiedExternally: true }, okShared.db),
    { code: 'TEST_DB_TARGET_UNVERIFIED' }
  );
  assert.throws(
    () => assertApprovedDisposableTargetProof(okShared.targetProof, { ...okShared.db, user: 'otherPref12345.stage1_ddl' }),
    { code: 'TEST_DB_TARGET_MISMATCH' }
  );
});

test('Gate B1 diagnosis: frozen isolated.db.ssl crashes mysql2 ConnectionConfig while toMysqlConnectionOptions preserves freeze and unblocks connection', async () => {
  const backendDirHost = makeTempDir('chatzy-frozen-ssl-');
  try {
    const resolved = resolveIsolatedTestDbConfig({
      env: disposableEnv(),
      backendDirectory: backendDirHost,
      protectedFiles: protectedFixture
    });
    assert.equal(Object.isFrozen(resolved.db), true);
    assert.equal(Object.isFrozen(resolved.db.ssl), true);

    // Reproduce exact pre-fix synchronous TypeError when shallow-spreading isolated.db into mysql2 createConnection.
    assert.throws(
      () => mysql.createConnection({ ...resolved.db, host: '127.0.0.1', port: 1, connectTimeout: 500 }),
      err => err instanceof TypeError && err.code === undefined && /rejectUnauthorized/.test(err.message)
    );

    // toMysqlConnectionOptions keeps isolated.db/ssl frozen while giving mysql2 a mutable ssl copy.
    const opts = toMysqlConnectionOptions(resolved.db, { connectTimeout: 500 });
    assert.equal(Object.isFrozen(resolved.db.ssl), true);
    assert.equal(Object.isFrozen(opts.ssl), false);
    assert.deepEqual(opts.ssl, { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true });

    await assert.rejects(
      () => mysql.createConnection({ ...opts, host: '127.0.0.1', port: 1 }),
      err => !(err instanceof TypeError) && (err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT')
    );
  } finally {
    removeDirRecursive(backendDirHost);
  }
});

test('Gate B1 diagnosis: classifyDbError and DDL scripts sanitize unmapped TiDB errnos, AggregateError, TypeError, and cause chains without leaking secrets', async t => {
  const dir = makeTempDir('chatzy-err-classify-');
  try {
    assert.deepEqual(classifyDbError(Object.assign(new Error('host=secret-host pw=topsecret'), { errno: 9007, sqlState: 'HY000' })), {
      errorCode: 'MYSQL_ERRNO_9007',
      errorName: 'Error',
      errno: 9007,
      sqlState: 'HY000',
      subErrorCodes: []
    });
    assert.deepEqual(classifyDbError(Object.assign(new Error('unsolicited pw=secret'), { code: 8200 })), {
      errorCode: 'MYSQL_ERRNO_8200',
      errorName: 'Error',
      errno: 8200,
      sqlState: null,
      subErrorCodes: []
    });
    assert.deepEqual(classifyDbError(new TypeError("Cannot assign to read only property 'rejectUnauthorized'")), {
      errorCode: 'JS_TYPE_ERROR',
      errorName: 'TypeError',
      errno: null,
      sqlState: null,
      subErrorCodes: []
    });

    const agg = new AggregateError([
      Object.assign(new Error('v6 private host'), { code: 'ENETUNREACH' }),
      Object.assign(new Error('v4 private host'), { code: 'ETIMEDOUT' })
    ], 'secret multi-stack failure');
    assert.deepEqual(classifyDbError(agg), {
      errorCode: 'AGGREGATE_ENETUNREACH',
      errorName: 'AggregateError',
      errno: null,
      sqlState: null,
      subErrorCodes: ['ENETUNREACH', 'ETIMEDOUT']
    });

    const wrapped = Object.assign(new Error('outer secret'), { cause: Object.assign(new Error('inner secret'), { code: 'HANDSHAKE_SSL_ERROR' }) });
    assert.equal(classifyDbError(wrapped).errorCode, 'HANDSHAKE_SSL_ERROR');

    // Arbitrary unsafe custom error text/name fails closed to UNEXPECTED_ERROR.
    const unsafe = Object.assign(new Error('sensitive password=abc'), { name: 'SecretHostName', code: 'host.secret.leak' });
    assert.deepEqual(classifyDbError(unsafe), {
      errorCode: 'UNEXPECTED_ERROR',
      errorName: null,
      errno: null,
      sqlState: null,
      subErrorCodes: []
    });

    // End-to-end loopback mock MySQL ERR packet (errno 9007) via real mysql2/promise createConnection.
    const srv = net.createServer(socket => {
      const msg = Buffer.from('Tenant not found for host secret.host.invalid user root password=secret');
      const payload = Buffer.concat([Buffer.from([0xff, 0x2f, 0x23, 0x23]), Buffer.from('HY000'), msg]);
      const hdr = Buffer.from([payload.length & 0xff, (payload.length >> 8) & 0xff, (payload.length >> 16) & 0xff, 0]);
      socket.end(Buffer.concat([hdr, payload]));
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address();

    const errorsLogged = [];
    t.mock.method(console, 'error', line => errorsLogged.push(String(line)));

    try {
      await assert.rejects(
        () => runPhase0Bootstrap({
          env: { ...disposableEnv(), CHATZY_BOOTSTRAP_EMPTY_DB: '1' },
          protectedFiles: protectedFixture,
          manifestDirectory: dir,
          mysqlLib: {
            createConnection: cfg => {
              assert.equal(Object.isFrozen(cfg.ssl), false);
              assert.equal(cfg.ssl.rejectUnauthorized, true);
              assert.equal(cfg.ssl.verifyIdentity, true);
              return mysql.createConnection({ ...cfg, host: '127.0.0.1', port, connectTimeout: 1500 });
            }
          }
        }),
        err => err.errno === 9007
      );
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }

    assert.equal(errorsLogged.length, 1);
    const logged = JSON.parse(errorsLogged[0]);
    assert.deepEqual(logged, {
      bootstrapFailed: true,
      stage: 'connect and verify blank disposable database',
      errorCode: 'MYSQL_ERRNO_9007',
      errno: 9007,
      sqlState: 'HY000',
      appliedBeforeFailure: [],
      attemptedDDL: null,
      ddlIsNotTransactionallyReversible: true
    });
    assert.equal(/secret|password|invalid|topsecret/i.test(errorsLogged[0]), false);

    // AggregateError handling in session & safety migration failure logs without secret leakage.
    await assert.rejects(
      () => runSessionMigration({
        env: disposableEnv(),
        protectedFiles: protectedFixture,
        mysqlLib: { createConnection: async () => { throw agg; } }
      })
    );
    const sessionLogged = JSON.parse(errorsLogged[1]);
    assert.equal(sessionLogged.errorCode, 'AGGREGATE_ENETUNREACH');
    assert.deepEqual(sessionLogged.subErrorCodes, ['ENETUNREACH', 'ETIMEDOUT']);
    assert.equal(/secret|private/i.test(errorsLogged[1]), false);

    await assert.rejects(
      () => runSafetyMigration({
        args: ['--ddl-only'],
        env: disposableEnv(),
        protectedFiles: protectedFixture,
        manifestDirectory: dir,
        verifyConn: async () => { throw new TypeError('private host=abc'); }
      })
    );
    const safetyLogged = JSON.parse(errorsLogged[2]);
    assert.equal(safetyLogged.errorCode, 'JS_TYPE_ERROR');
    assert.equal(safetyLogged.errorName, 'TypeError');
    assert.equal(/private|abc/i.test(errorsLogged[2]), false);
  } finally {
    removeDirRecursive(dir);
  }
});
