import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { pool as unusedPool } from '../src/db.js';
import { config } from '../src/config.js';
import { CLIENT_EVENTS } from '../src/matchmaking/gateway-contract.js';
import { TABLES } from '../src/matchmaking/schema.js';
import { EngineClock, turn } from './helpers/engine-fixture.js';
import { foundationStore, fid } from './helpers/foundation-store.js';
import { tokenFor } from './helpers/session-fixture.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';

after(() => unusedPool.end());

const frontendRequire = createRequire(new URL('../../frontend/package.json', import.meta.url));
const clientIO = frontendRequire('socket.io-client').io;

const LEGACY_SCHEMA = {
  users: {
    columns: [
      ['id', 'char(36)', 'NO', 'PRI'],
      ['email', 'varchar(254)', 'NO', 'UNI'],
      ['display_name', 'varchar(60)', 'NO', ''],
      ['college_domain', 'varchar(253)', 'NO', 'MUL'],
      ['email_verified', 'tinyint(1)', 'NO', ''],
      ['adult_attested', 'tinyint(1)', 'NO', ''],
      ['status', 'varchar(20)', 'NO', ''],
      ['created_at', 'timestamp', 'NO', '']
    ],
    indexes: [
      { Key_name: 'PRIMARY', Column_name: 'id', Seq_in_index: 1, Non_unique: 0 },
      { Key_name: 'email', Column_name: 'email', Seq_in_index: 1, Non_unique: 0 },
      { Key_name: 'college_domain', Column_name: 'college_domain', Seq_in_index: 1, Non_unique: 1 }
    ]
  },
  verification_otps: {
    columns: [
      ['email', 'varchar(254)', 'NO', 'PRI'],
      ['display_name', 'varchar(60)', 'NO', ''],
      ['otp_hash', 'char(64)', 'NO', ''],
      ['expires_at', 'bigint', 'NO', 'MUL'],
      ['attempts', 'int', 'NO', ''],
      ['sent_count', 'int', 'NO', ''],
      ['sent_window_started_at', 'bigint', 'NO', ''],
      ['last_sent_at', 'bigint', 'NO', '']
    ],
    indexes: [
      { Key_name: 'PRIMARY', Column_name: 'email', Seq_in_index: 1, Non_unique: 0 },
      { Key_name: 'expires_at', Column_name: 'expires_at', Seq_in_index: 1, Non_unique: 1 }
    ]
  },
  auth_sessions: {
    columns: [
      ['id', 'char(36)', 'NO', 'PRI'],
      ['user_id', 'char(36)', 'NO', 'MUL'],
      ['created_at', 'bigint', 'NO', ''],
      ['expires_at', 'bigint', 'NO', 'MUL'],
      ['revoked_at', 'bigint', 'YES', '']
    ],
    indexes: [
      { Key_name: 'PRIMARY', Column_name: 'id', Seq_in_index: 1, Non_unique: 0 },
      { Key_name: 'user_id', Column_name: 'user_id', Seq_in_index: 1, Non_unique: 1 },
      { Key_name: 'expires_at', Column_name: 'expires_at', Seq_in_index: 1, Non_unique: 1 }
    ]
  }
};

function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

function createRuntimePool({
  includeMatchmakingTables = true,
  corruptTableColumn = null,
  users = [1, 2, 3, 4, 5, 6]
} = {}) {
  const f = foundationStore();
  f.state.now = Date.now();
  f.data.otps = new Map();

  for (const n of users) {
    if (!f.data.users.has(fid(n))) {
      f.data.users.set(fid(n), {
        id: fid(n),
        email: `synthetic-${n}@college.test`,
        display_name: `Synthetic ${n}`,
        college_domain: 'college.test',
        email_verified: 1,
        adult_attested: 1,
        status: 'active'
      });
    } else {
      Object.assign(f.data.users.get(fid(n)), {
        email: `synthetic-${n}@college.test`,
        display_name: `Synthetic ${n}`
      });
    }
    f.data.sessions.set(fid(10 + n), {
      id: fid(10 + n),
      user_id: fid(n),
      expires_at: f.state.now + 7200_000,
      revoked_at: null
    });
  }

  const hooks = new Map();
  const stats = {
    directQueries: [],
    admittedQueries: [],
    held: 0,
    peak: 0,
    endCalls: 0,
    ended: false
  };

  const schemaSqlResponse = (sql, values = []) => {
    const clean = sql.replace(/\s+/g, ' ').trim();
    if (clean === 'SELECT 1 AS ok') return [[{ ok: 1 }], []];
    if (clean === 'SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0') return [[], []];
    if (clean === 'SHOW TABLES') {
      const list = ['users', 'verification_otps', 'auth_sessions', ...(includeMatchmakingTables ? Object.keys(TABLES) : [])];
      return [list.map(name => ({ Tables_in_chatzy: name })), []];
    }
    const colMatch = /^SHOW COLUMNS FROM `([^`]+)`$/.exec(clean);
    if (colMatch) {
      const cols = LEGACY_SCHEMA[colMatch[1]].columns.map(([Field, Type, Null, Key]) => ({ Field, Type, Null, Key }));
      return [cols, []];
    }
    const idxMatch = /^SHOW INDEX FROM `([^`]+)`$/.exec(clean);
    if (idxMatch) {
      const name = idxMatch[1];
      if (LEGACY_SCHEMA[name]) return [structuredClone(LEGACY_SCHEMA[name].indexes), []];
      if (TABLES[name]) {
        const rows = Object.entries(TABLES[name].indexes).flatMap(([key, [unique, ...fields]]) =>
          fields.map((field, index) => ({ Key_name: key, Column_name: field, Seq_in_index: index + 1, Non_unique: unique ? 0 : 1, Sub_part: null })));
        return [rows, []];
      }
    }
    const ddlMatch = /^SHOW CREATE TABLE `([^`]+)`$/.exec(clean);
    if (ddlMatch) return [[{ Table: ddlMatch[1], 'Create Table': `CREATE TABLE \`${ddlMatch[1]}\`` }], []];
    const cntMatch = /^SELECT COUNT\(\*\) AS n FROM `([^`]+)`$/.exec(clean);
    if (cntMatch) {
      const mapName = cntMatch[1] === 'verification_otps' ? 'otps' : cntMatch[1] === 'auth_sessions' ? 'sessions' : 'users';
      return [[{ n: f.data[mapName].size }], []];
    }
    const existsMatch = /^SELECT EXISTS\(SELECT 1 FROM `([^`]+)` LIMIT 1\) AS has_rows$/.exec(clean);
    if (existsMatch) {
      const mapName = existsMatch[1] === 'verification_otps' ? 'otps' : existsMatch[1] === 'auth_sessions' ? 'sessions' : 'users';
      return [[{ has_rows: f.data[mapName].size > 0 ? 1 : 0 }], []];
    }
    if (clean.includes('FROM INFORMATION_SCHEMA.COLUMNS')) {
      const table = values[0];
      const expected = TABLES[table];
      const rows = expected.columns.map(([field, type, size, nullable]) => ({
        name: field,
        type: corruptTableColumn === table && field === expected.columns[0][0] ? 'varchar' : type,
        column_type: type,
        extra: '',
        size,
        nullable: nullable ? 'YES' : 'NO',
        default_value: field === 'review_version' ? '0' : null,
        collation: type === 'char' ? 'ascii_bin' : null
      }));
      return [rows, []];
    }
    if (clean.includes('FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS')) {
      return [[{ type: 'PRIMARY KEY' }], []];
    }
    return null;
  };

  const runCustomOrFoundation = async (baseExec, method, input, values = [], onAdmitted = true) => {
    const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
    if (onAdmitted) stats.admittedQueries.push(sql);

    const schemaResult = schemaSqlResponse(sql, values);
    if (schemaResult) {
      await hooks.get('schema')?.(sql, values);
      return schemaResult;
    }

    if (sql.includes('FROM auth_sessions s JOIN users u') && sql.includes('WHERE s.id=? AND s.user_id=?')) {
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('session:read')?.(sql, values);
      const s = f.data.sessions.get(values[0]);
      const u = s && f.data.users.get(s.user_id);
      return [u && s.user_id === values[1] ? [{ ...structuredClone(u), session_id: s.id, expires_at: s.expires_at, revoked_at: s.revoked_at }] : [], []];
    }
    if (sql.includes('FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.id IN')) {
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('candidate:eligibility')?.(sql, values);
      const rows = [];
      for (const sid of values) {
        const s = f.data.sessions.get(sid);
        const u = s && f.data.users.get(s.user_id);
        if (u) {
          rows.push({
            user_id: u.id, status: u.status, college_domain: u.college_domain,
            email_verified: u.email_verified, adult_attested: u.adult_attested,
            session_id: s.id, expires_at: s.expires_at, revoked_at: s.revoked_at
          });
        }
      }
      return [rows, []];
    }
    if (sql.startsWith('SELECT blocker_id,blocked_id FROM user_blocks WHERE')) {
      f.state.log.push({ sql, values: [...values] });
      const anchor = values[0];
      const targets = new Set(values.slice(1, values.length / 2));
      const rows = [];
      for (const row of f.data.blocks.values()) {
        if (row.blocker_id === anchor && targets.has(row.blocked_id) || row.blocked_id === anchor && targets.has(row.blocker_id)) {
          rows.push({ blocker_id: row.blocker_id, blocked_id: row.blocked_id });
        }
      }
      return [rows, []];
    }
    if (sql.startsWith('UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at, ?) WHERE id=? AND user_id=?')) {
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('session:write')?.(sql, values);
      const s = f.data.sessions.get(values[1]);
      if (s?.user_id === values[2]) s.revoked_at ??= values[0];
      return [{ affectedRows: s?.user_id === values[2] ? 1 : 0 }, []];
    }
    if (sql.includes('FROM verification_otps WHERE email=? FOR UPDATE')) {
      f.state.log.push({ sql, values: [...values] });
      await hooks.get('otp:read')?.(sql, values);
      const row = f.data.otps.get(values[0]);
      return [row ? [structuredClone(row)] : [], []];
    }
    if (sql.startsWith('SELECT sent_count, sent_window_started_at, last_sent_at FROM verification_otps')) {
      f.state.log.push({ sql, values: [...values] });
      const row = f.data.otps.get(values[0]);
      return [row ? [structuredClone(row)] : [], []];
    }
    if (sql.startsWith('INSERT INTO verification_otps')) {
      f.state.log.push({ sql, values: [...values] });
      const [email, display_name, otp_hash, expires_at, sent_window_started_at, last_sent_at] = values;
      f.data.otps.set(email, { email, display_name, otp_hash, expires_at, attempts: 0, sent_count: 1, sent_window_started_at, last_sent_at });
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('UPDATE verification_otps SET display_name=')) {
      f.state.log.push({ sql, values: [...values] });
      const [display_name, otp_hash, expires_at, sent_count, sent_window_started_at, last_sent_at, email] = values;
      Object.assign(f.data.otps.get(email), { display_name, otp_hash, expires_at, attempts: 0, sent_count, sent_window_started_at, last_sent_at });
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('SELECT id, status') && sql.includes('FROM users WHERE email=? FOR UPDATE')) {
      f.state.log.push({ sql, values: [...values] });
      const list = [...f.data.users.values()].filter(u => u.email === values[0]).map(u => ({
        id: u.id, status: u.status, college_domain: u.college_domain, email_verified: u.email_verified, adult_attested: u.adult_attested
      }));
      return [list, []];
    }
    if (sql.startsWith('INSERT INTO users')) {
      f.state.log.push({ sql, values: [...values] });
      const [id, email, display_name, college_domain] = values;
      f.data.users.set(id, { id, email, display_name, college_domain, email_verified: 1, adult_attested: 1, status: 'active' });
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('INSERT INTO auth_sessions')) {
      f.state.log.push({ sql, values: [...values] });
      const [id, user_id, created_at, expires_at] = values;
      f.data.sessions.set(id, { id, user_id, created_at, expires_at, revoked_at: null });
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('DELETE FROM verification_otps WHERE email=?')) {
      f.state.log.push({ sql, values: [...values] });
      return [{ affectedRows: f.data.otps.delete(values[0]) ? 1 : 0 }, []];
    }

    if (sql.startsWith('INSERT INTO matches')) await hooks.get('match:create')?.(sql, values);
    if (sql.startsWith("UPDATE matches SET status='ACTIVE'")) await hooks.get('match:activate')?.(sql, values);
    if (sql.startsWith("UPDATE matches SET status='ENDED'")) await hooks.get('match:end')?.(sql, values);
    if (sql.startsWith('SELECT id FROM matches WHERE deployment_id=') && sql.includes('server_epoch<>')) {
      await hooks.get('recovery:candidates')?.(sql, values);
    }
    if (sql.startsWith('SELECT * FROM matches WHERE id=') && f.state.log.some(entry => entry.sql.includes('server_epoch<>'))) {
      await hooks.get('recovery:match')?.(sql, values);
    }
    return baseExec(input, values);
  };

  const baseGetConn = f.pool.getConnection.bind(f.pool);
  const pool = {
    async getConnection() {
      await hooks.get('pool:getConnection')?.();
      stats.held++;
      stats.peak = Math.max(stats.peak, stats.held);
      const raw = await baseGetConn();
      const baseExec = raw.execute.bind(raw);
      const baseQuery = raw.query.bind(raw);
      const baseRelease = raw.release.bind(raw);
      const baseDestroy = raw.destroy.bind(raw);
      let released = false;

      raw.beginTransaction = () => raw.query('START TRANSACTION');
      raw.commit = () => raw.query('COMMIT');
      raw.rollback = () => raw.query('ROLLBACK');
      raw.execute = (input, values = []) => runCustomOrFoundation(baseExec, 'execute', input, values, true);
      raw.query = async (input, values = []) => {
        const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        if (sql.startsWith('SELECT') || sql.startsWith('SHOW')) {
          return runCustomOrFoundation(baseQuery, 'query', input, values, true);
        }
        const res = await baseQuery(input, values);
        if (sql === 'COMMIT') await hooks.get('commit:response')?.(sql, values);
        return res;
      };
      raw.release = () => {
        if (!released) { released = true; stats.held--; }
        return baseRelease();
      };
      raw.destroy = () => {
        if (!released) { released = true; stats.held--; }
        return baseDestroy();
      };
      return raw;
    },
    async query(input, values = []) {
      const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      stats.directQueries.push(sql);
      if (/\b(?:matches|user_blocks|user_reports)\b/i.test(sql)) {
        throw new Error(`Direct query unexpectedly touched matchmaking table: ${sql}`);
      }
      return runCustomOrFoundation(async () => { throw new Error(`Unsupported direct query: ${sql}`); }, 'query', input, values, false);
    },
    async execute(input, values = []) {
      const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      stats.directQueries.push(sql);
      return runCustomOrFoundation(async () => { throw new Error(`Unsupported direct execute: ${sql}`); }, 'execute', input, values, false);
    },
    async end() {
      stats.endCalls++;
      await hooks.get('pool:end')?.();
      stats.ended = true;
    }
  };

  const addSession = (sessionNum, userNum, extra = {}) => {
    const row = {
      id: fid(sessionNum),
      user_id: fid(userNum),
      expires_at: f.state.now + 7200_000,
      revoked_at: null,
      ...extra
    };
    f.data.sessions.set(row.id, row);
    return row;
  };

  return { ...f, pool, hooks, stats, addSession };
}

function makeRuntimeHarness(t, runtimeOptions = {}) {
  const clock = runtimeOptions.clock ?? new EngineClock();
  const db = runtimeOptions.db ?? createRuntimePool(runtimeOptions.dbOptions);
  const startWall = db.state.now;
  const wall = () => startWall + clock.now();
  db.state.now = startWall;

  const runtime = createMatchmakingRuntime({
    enabled: runtimeOptions.enabled ?? true,
    pool: db.pool,
    deploymentId: runtimeOptions.deploymentId === undefined ? fid(50) : runtimeOptions.deploymentId,
    serverEpoch: runtimeOptions.serverEpoch ?? fid(51),
    collegeDomains: runtimeOptions.collegeDomains ?? ['college.test'],
    adminUserIds: runtimeOptions.adminUserIds ?? [fid(3)],
    webOrigins: runtimeOptions.webOrigins ?? ['http://localhost:5173'],
    jwtSecret: runtimeOptions.jwtSecret ?? config.jwtSecret,
    ...(runtimeOptions.otpHmacKey !== undefined ? { otpHmacKey: runtimeOptions.otpHmacKey } : {}),
    cursorSecret: runtimeOptions.cursorSecret ?? randomBytes(32),
    port: runtimeOptions.port ?? 0,
    limits: runtimeOptions.limits ?? {},
    safetyOptions: runtimeOptions.safetyOptions ?? {},
    roomOptions: runtimeOptions.roomOptions ?? {},
    now: runtimeOptions.now ?? clock.now,
    wall,
    timers: runtimeOptions.timers ?? clock,
    autoStartEngine: runtimeOptions.autoStartEngine ?? false,
    closePool: runtimeOptions.closePool ?? true,
    requireReadyOnStart: runtimeOptions.requireReadyOnStart ?? false,
    ...(runtimeOptions.recoveryBatchLimit !== undefined ? { recoveryBatchLimit: runtimeOptions.recoveryBatchLimit } : {}),
    ...(runtimeOptions.maxRecoveryBatches !== undefined ? { maxRecoveryBatches: runtimeOptions.maxRecoveryBatches } : {}),
    shutdownTimeoutMs: runtimeOptions.shutdownTimeoutMs ?? 5000,
    rateLimitEnabled: false,
    ...(runtimeOptions.verifySchema !== undefined ? { verifySchema: runtimeOptions.verifySchema } : {}),
    ...(runtimeOptions.randomIndex !== undefined ? { randomIndex: runtimeOptions.randomIndex } : {})
  });

  if (runtime.repository) {
    runtime.repository.now = wall;
  }

  const clients = [];
  const controls = [];

  const defer = () => {
    const d = deferred();
    controls.push(() => d.resolve());
    return d;
  };

  const advance = ms => {
    clock.advance(ms);
    db.state.now = wall();
  };

  const drive = async (steps = 8) => {
    for (let i = 0; i < steps; i++) {
      await runtime.engine.step();
      await turn();
    }
  };

  const port = () => runtime.httpServer.address()?.port;
  const baseUrl = () => `http://127.0.0.1:${port()}`;
  const token = (user = 1, session = 10 + user, opts = {}) => tokenFor(fid(user), { jwtid: fid(session), expiresIn: '2h', ...opts });

  async function request(route, { method = 'GET', token: tok, body, origin = 'http://localhost:5173' } = {}) {
    const headers = {
      ...(origin ? { Origin: origin } : {}),
      ...(tok ? { Cookie: `chatzy_session=${tok}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    };
    const res = await fetch(`${baseUrl()}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(3000)
    });
    return {
      status: res.status,
      body: await res.json(),
      cookie: res.headers.get('set-cookie')
    };
  }

  async function connect({
    user = 1,
    session = 10 + user,
    tok = token(user, session),
    origin = 'http://localhost:5173',
    transport = 'websocket',
    waitState = Boolean(runtime.enabled && origin)
  } = {}) {
    if (!db.data.sessions.has(fid(session))) db.addSession(session, user);
    const client = clientIO(baseUrl(), {
      transports: [transport],
      forceNew: true,
      reconnection: false,
      autoConnect: false,
      timeout: 2500,
      extraHeaders: {
        ...(origin ? { Origin: origin } : {}),
        ...(tok ? { Cookie: `chatzy_session=${tok}` } : {})
      }
    });
    clients.push(client);
    const packets = [];
    client.onAny((event, payload) => packets.push({ event, payload }));
    const result = await new Promise(resolve => {
      const timer = setTimeout(() => { client.disconnect(); resolve({ ok: false, error: 'timeout' }); }, 2500);
      const finish = value => { clearTimeout(timer); resolve(value); };
      client.once(waitState ? 'match:state' : 'authenticated', payload => finish({ ok: true, initial: payload }));
      client.once('connect_error', err => finish({ ok: false, error: err.message }));
      client.connect();
    });
    return { client, user, session, token: tok, userId: fid(user), sessionId: fid(session), packets, ...result };
  }

  const reqPayload = (conn, event, extra = {}) => {
    if (event === 'match:status') return { requestId: randomUUID(), epoch: null, ...extra };
    const serverSocket = runtime.io.of('/').sockets.get(conn.client.id);
    const snap = runtime.engine.state.snapshot(serverSocket.id);
    return { requestId: randomUUID(), epoch: snap.epoch, knownRevision: snap.revision, ...extra };
  };

  const emitAck = (conn, event, extra = {}) => conn.client.timeout(2500).emitWithAck(event, reqPayload(conn, event, extra));

  t.after(async () => {
    db.hooks.clear();
    db.state.hook = null;
    for (const c of controls) c();
    for (const c of clients) c.disconnect();
    await runtime.shutdown({ timeoutMs: 2000 });
  });

  return { clock, db, wall, runtime, defer, advance, drive, token, request, connect, emitAck };
}

test('Cases 1 & 2: disabled runtime starts without matchmaking tables or deploymentId and preserves Phase 0 HTTP/socket flow', async t => {
  const h = makeRuntimeHarness(t, {
    enabled: false,
    deploymentId: null,
    adminUserIds: [],
    dbOptions: { includeMatchmakingTables: false }
  });

  const started = await h.runtime.start();
  assert.equal(started.enabled, false);
  assert.equal(started.ready, true);
  assert.equal(started.availability, 'DISABLED');
  assert.equal(h.db.stats.directQueries.filter(s => /\b(?:matches|user_blocks|user_reports)\b/i.test(s)).length, 0);

  assert.deepEqual((await h.request('/api/health')).body, { ok: true, service: 'chatzy-api' });
  assert.equal((await h.request('/api/auth/me')).status, 401);
  assert.equal((await h.request('/api/admin/safety/reports')).status, 404);

  const user = h.db.data.users.get(fid(1));
  let capturedOtp = null;
  t.mock.method(console, 'info', line => {
    const m = /\[DEVELOPMENT OTP\].* (\d{6})$/.exec(String(line));
    if (m) capturedOtp = m[1];
  });
  const reqOtp = await h.request('/api/auth/request-otp', {
    method: 'POST',
    body: { email: user.email, displayName: user.display_name, adultAttested: true }
  });
  assert.equal(reqOtp.status, 200);
  assert.ok(capturedOtp);
  const login = await h.request('/api/auth/verify-otp', {
    method: 'POST',
    body: { email: user.email, code: capturedOtp }
  });
  assert.equal(login.status, 200);
  const token = decodeURIComponent(login.cookie.split(';')[0].slice('chatzy_session='.length));
  assert.equal((await h.request('/api/auth/me', { token })).status, 200);

  const sock = await h.connect({ tok: token, waitState: false });
  assert.equal(sock.ok, true);
  assert.deepEqual(sock.initial, { userId: fid(1) });
  assert.equal(sock.packets.some(p => p.event.startsWith('match:') || p.event.startsWith('safety:')), false);
  const serverSock = h.runtime.io.of('/').sockets.get(sock.client.id);
  for (const ev of CLIENT_EVENTS) assert.equal(serverSock.listeners(ev).length, 0);

  const disconnected = new Promise(resolve => sock.client.once('disconnect', resolve));
  const out = await h.request('/api/auth/logout', { method: 'POST', token });
  assert.equal(out.status, 200);
  await disconnected;
  assert.equal(sock.client.connected, false);
  assert.equal((await h.request('/api/auth/me', { token })).status, 401);

  const shutdownReceipt = await h.runtime.shutdown();
  assert.equal(shutdownReceipt.drained, true);
  assert.equal(shutdownReceipt.poolClosed, true);
});

test('Cases 3 & 4: enabled composition verifies schema under shared admission and rejects invalid feature configs/schemas cleanly', async t => {
  const baseDb = createRuntimePool();
  for (const invalid of [
    { deploymentId: null },
    { deploymentId: 'not-a-uuid' },
    { serverEpoch: 'bad-epoch' },
    { serverEpoch: fid(50) },
    { adminUserIds: ['bad-admin'] },
    { collegeDomains: [] },
    { webOrigins: [] },
    { jwtSecret: 'too-short' },
    { cursorSecret: 'too-short' },
    { now: 'bad-clock' },
    { timers: {} }
  ]) {
    assert.throws(() => createMatchmakingRuntime({
      enabled: true,
      pool: baseDb.pool,
      deploymentId: fid(50),
      collegeDomains: ['college.test'],
      webOrigins: ['http://localhost:5173'],
      jwtSecret: config.jwtSecret,
      ...invalid
    }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
  }

  // Missing matchmaking table must reject enabled startup.
  const hMissingSchema = makeRuntimeHarness(t, { dbOptions: { includeMatchmakingTables: false } });
  await assert.rejects(hMissingSchema.runtime.start(), { code: 'MATCHMAKING_SCHEMA_MISSING' });
  assert.equal(hMissingSchema.runtime.status().schemaVerified, false);

  // Corrupted matchmaking table column must reject enabled startup via actual verifyTable().
  const hCorruptSchema = makeRuntimeHarness(t, { dbOptions: { corruptTableColumn: 'matches' } });
  await assert.rejects(hCorruptSchema.runtime.start(), { code: 'MIGRATION_COLUMN_CONFLICT' });

  // Valid schema verifies all three Phase 1 tables through critical-maintenance admission lane.
  const hOk = makeRuntimeHarness(t);
  assert.equal(hOk.runtime.availability(), 'RECOVERING');
  const receipt = await hOk.runtime.start();
  assert.equal(receipt.ready, true);
  assert.equal(receipt.availability, 'READY');
  assert.equal(hOk.runtime.status().schemaVerified, true);
  assert.ok(hOk.db.stats.admittedQueries.some(q => q.includes('INFORMATION_SCHEMA.COLUMNS')));
  assert.equal(hOk.db.stats.directQueries.filter(q => /INFORMATION_SCHEMA|matches|user_blocks|user_reports/i.test(q)).length, 0);
  assert.equal(hOk.runtime.admissionDrained(), true);
});

test('Case 5: enabled composition enforces singleton engine, coordinator, rooms, session runtime, repository and admission', async t => {
  const h = makeRuntimeHarness(t);
  const rt = h.runtime;
  assert.equal(rt.coordinator.engine, rt.engine);
  assert.equal(rt.coordinator.gateway, rt.gateway);
  assert.equal(rt.gateway.engine, rt.engine);
  assert.equal(rt.gateway.safety, rt.coordinator);
  assert.equal(rt.rooms.gateway, rt.gateway);
  assert.equal(rt.service.effects, rt.coordinator.effects);
  assert.equal(rt.service.repository, rt.repository);
  assert.equal(rt.sessions.repository, rt.repository);
  assert.equal(rt.engine.repository, rt.repository);
  assert.equal(rt.repository.admission, rt.admission);
  assert.equal(rt.admission.pool, h.db.pool);
  assert.equal(rt.gateway.sessions, rt.sessions);
  await rt.start();
  assert.equal(rt.availability(), 'READY');
});

test('Cases 6, 7 & 8: startup stays RECOVERING until deployment-scoped recovery finishes, never touches foreign deployments, and remains fail-closed on uncertain classification', async t => {
  const h = makeRuntimeHarness(t, { autoStartEngine: false });
  const otherScope = fid(999);
  const priorEpoch = fid(49);

  // Seed prior-epoch rows in our deployment and an untouched row in a foreign deployment.
  const mPending = h.db.match({ id: fid(801), scope: fid(50), epoch: priorEpoch, status: 'PENDING', publication: 'UNPUBLISHED', users: [fid(1), fid(2)] });
  const mActiveUnpub = h.db.match({ id: fid(802), scope: fid(50), epoch: priorEpoch, status: 'ACTIVE', publication: 'UNPUBLISHED', users: [fid(3), fid(4)] });
  const mForeign = h.db.match({ id: fid(803), scope: otherScope, epoch: priorEpoch, status: 'ACTIVE', publication: 'UNPUBLISHED', users: [fid(5), fid(6)] });

  const gate = h.defer();
  let blockedFirstClassify = false;
  h.db.hooks.set('recovery:match', async () => {
    if (!blockedFirstClassify) {
      blockedFirstClassify = true;
      await gate.promise;
    }
  });

  // Start HTTP/socket server while recovery is paused to observe RECOVERING externally.
  const startPromise = h.runtime.start({ listenBeforeRecovery: true });
  for (let i = 0; i < 30 && !blockedFirstClassify; i++) await turn();

  assert.equal(h.runtime.availability(), 'RECOVERING');
  const sock = await h.connect({ user: 1 });
  assert.equal(sock.ok, true);
  assert.equal(sock.initial.snapshot.availability, 'RECOVERING');
  assert.equal((await h.emitAck(sock, 'match:join')).code, 'SERVICE_UNAVAILABLE');

  gate.resolve();
  const res = await startPromise;
  assert.equal(res.ready, true);
  assert.equal(res.availability, 'READY');
  assert.equal(res.recoveredCount, 2);

  assert.equal(h.db.data.matches.get(mPending.id).status, 'ENDED');
  assert.equal(h.db.data.matches.get(mPending.id).publication_state, 'ABORTED');
  assert.equal(h.db.data.matches.get(mActiveUnpub.id).status, 'ENDED');
  assert.equal(h.db.data.matches.get(mActiveUnpub.id).publication_state, 'UNCERTAIN');
  // Foreign deployment row must stay untouched.
  assert.equal(h.db.data.matches.get(mForeign.id).status, 'ACTIVE');
  assert.equal(h.db.data.matches.get(mForeign.id).publication_state, 'UNPUBLISHED');

  // Client can now join after READY transition, and UNCERTAIN row cannot be used for safety reports/blocks.
  assert.equal((await h.emitAck(sock, 'match:join')).code, 'JOINED');
  await assert.rejects(h.runtime.service.report(h.db.actor(3), mActiveUnpub.id, 'spam'), { code: 'REPORT_NOT_PERMITTED' });

  // Uncertain startup classification error keeps runtime fail-closed in RECOVERING.
  const hFail = makeRuntimeHarness(t, { requireReadyOnStart: false });
  hFail.db.match({ id: fid(804), scope: fid(50), epoch: priorEpoch, status: 'ACTIVE', publication: 'UNPUBLISHED', users: [fid(1), fid(2)] });
  hFail.db.hooks.set('match:end', () => { hFail.db.state.fault = 'commit-after'; });
  const failRes = await hFail.runtime.start({ listenBeforeRecovery: true });
  assert.equal(failRes.ready, false);
  assert.equal(failRes.availability, 'RECOVERING');
  assert.equal(hFail.runtime.availability(), 'RECOVERING');
  assert.equal(hFail.runtime.engine.gauges().matches, 0);
  const cFail = await hFail.connect({ user: 1 });
  assert.equal(cFail.initial.snapshot.availability, 'RECOVERING');
  assert.equal((await hFail.emitAck(cFail, 'match:join')).code, 'SERVICE_UNAVAILABLE');
});

test('Cases 9 & 10: two eligible sockets publish a match in an exclusive two-owner private room while isolating secondary/stranger sockets', async t => {
  const h = makeRuntimeHarness(t);
  await h.runtime.start();

  h.db.addSession(21, 1);
  const aOwner = await h.connect({ user: 1, session: 11 });
  const aSecondary = await h.connect({ user: 1, session: 21 });
  const bOwner = await h.connect({ user: 2, session: 12 });
  const stranger = await h.connect({ user: 5, session: 15 });

  assert.equal((await h.emitAck(aOwner, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(bOwner, 'match:join')).code, 'JOINED');
  await h.drive(10);

  const aFound = aOwner.packets.find(p => p.event === 'match:found')?.payload;
  const bFound = bOwner.packets.find(p => p.event === 'match:found')?.payload;
  assert.ok(aFound && bFound);
  assert.equal(aFound.matchId, bFound.matchId);
  assert.equal(aSecondary.packets.some(p => p.event === 'match:found'), false);
  assert.equal((await h.emitAck(aSecondary, 'match:skip', { matchId: aFound.matchId })).code, 'OWNERSHIP_CONFLICT');
  assert.equal((await h.emitAck(stranger, 'match:leave', { searchId: null, matchId: aFound.matchId })).code, 'STALE_MATCH');

  const row = h.db.data.matches.get(aFound.matchId);
  assert.equal(row.status, 'ACTIVE');
  assert.equal(row.publication_state, 'PUBLISHED');

  // Adapter match room contains strictly the two owner socket IDs.
  const roomEntries = [...h.runtime.io.of('/').adapter.rooms].filter(([name]) => name.startsWith(`match:${h.runtime.epoch}:`));
  assert.equal(roomEntries.length, 1);
  const [, members] = roomEntries[0];
  assert.equal(members.size, 2);
  assert.ok(members.has(aOwner.client.id) && members.has(bOwner.client.id));
  assert.equal(members.has(aSecondary.client.id), false);
  assert.equal(members.has(stranger.client.id), false);
});

test('Case 11: leave, skip, block, and owner disconnect cleanly terminate matches, rooms, and ownership', async t => {
  const h = makeRuntimeHarness(t);
  await h.runtime.start();

  const a = await h.connect({ user: 1, session: 11 });
  const b = await h.connect({ user: 2, session: 12 });
  const c = await h.connect({ user: 4, session: 14 });

  // 1) Leave cleanup.
  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);
  const m1 = a.packets.filter(p => p.event === 'match:found').at(-1).payload.matchId;
  assert.equal((await h.emitAck(a, 'match:leave', { searchId: null, matchId: m1 })).code, 'LEFT');
  await h.drive(6);
  assert.equal(h.runtime.rooms.gauges().rooms, 0);
  assert.equal((await h.emitAck(b, 'match:leave', { searchId: null, matchId: null })).code, 'LEFT');

  // 2) Skip cleanup + continuation.
  h.advance(500);
  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);
  const m2 = a.packets.filter(p => p.event === 'match:found').at(-1).payload.matchId;
  assert.notEqual(m2, m1);
  assert.equal((await h.emitAck(a, 'match:skip', { matchId: m2 })).code, 'SKIPPED');
  await h.drive(6);
  assert.equal(h.runtime.rooms.gauges().rooms, 0);
  assert.equal(h.runtime.engine.state.account(fid(1)).state, 'QUEUED');
  const sA = h.runtime.engine.state.account(fid(1)).search.searchId;
  assert.equal((await h.emitAck(a, 'match:cancel', { searchId: sA })).code, 'CANCELLED');
  assert.equal((await h.emitAck(b, 'match:leave', { searchId: null, matchId: null })).code, 'LEFT');

  // 3) Owner disconnect cleanup.
  h.advance(500);
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(c, 'match:join')).code, 'JOINED');
  await h.drive(10);
  const bLost = new Promise(resolve => b.client.once('match:ended', resolve));
  c.client.disconnect();
  const endedOnDisc = await bLost;
  assert.equal(endedOnDisc.reason, 'partner_left');
  await h.drive(6);
  assert.equal(h.runtime.rooms.gauges().rooms, 0);
  assert.equal((await h.emitAck(b, 'match:leave', { searchId: null, matchId: null })).code, 'LEFT');

  // 4) Block during active match cleans up and excludes future rematch.
  h.advance(500);
  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);
  const m4 = a.packets.filter(p => p.event === 'match:found').at(-1).payload.matchId;
  assert.notEqual(m4, m2);
  const blk = await h.emitAck(a, 'safety:block', { matchId: m4 });
  assert.equal(blk.code, 'BLOCKED');
  await h.drive(6);
  assert.equal(h.runtime.rooms.gauges().rooms, 0);
  assert.equal(h.runtime.coordinator.pairGuard(fid(1), fid(2)), false);
});

test('Cases 12 & 13: unknown block prevents rematch until reconciled while unknown report keeps unrelated matchmaking working', async t => {
  const h = makeRuntimeHarness(t);
  await h.runtime.start();

  const a = await h.connect({ user: 1, session: 11 });
  const b = await h.connect({ user: 2, session: 12 });
  const d = await h.connect({ user: 4, session: 14 });
  const e = await h.connect({ user: 5, session: 15 });

  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);
  const m1 = a.packets.filter(p => p.event === 'match:found').at(-1).payload.matchId;

  // Lost report commit response retains exact reportId gate without blocking unrelated matches.
  h.db.hooks.set('commit:response', async () => { h.db.state.fault = 'commit-after'; });
  const repRes = await h.emitAck(a, 'safety:report', { matchId: m1, category: 'spam' });
  assert.equal(repRes.code, 'SERVICE_UNAVAILABLE');
  h.db.hooks.delete('commit:response');
  assert.equal(h.runtime.coordinator.gauges().unresolvedReports, 1);
  assert.equal(h.db.data.reports.size, 1);
  const savedReportId = [...h.db.data.reports.keys()][0];

  // Unrelated pair D & E can still match normally while A's unknown report is unresolved.
  h.advance(500);
  assert.equal((await h.emitAck(d, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(e, 'match:join')).code, 'JOINED');
  await h.drive(10);
  assert.equal(d.packets.some(p => p.event === 'match:found'), true);

  // Lost block commit response ends match locally and fences canonical pair A-B against rematch.
  h.db.state.hook = sql => {
    if (sql.startsWith('INSERT INTO user_blocks')) h.db.state.fault = 'commit-after';
  };
  const blkRes = await h.emitAck(a, 'safety:block', { matchId: m1 });
  assert.equal(blkRes.code, 'SERVICE_UNAVAILABLE');
  h.db.state.hook = null;
  await h.drive(6);
  assert.equal(h.runtime.coordinator.gauges().unresolvedPairs, 1);
  assert.equal(h.runtime.coordinator.pairGuard(fid(1), fid(2)), false);

  h.advance(300);
  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);
  assert.equal(a.packets.filter(p => p.event === 'match:found').length, 1);
  assert.equal(h.runtime.coordinator.gauges().unresolvedPairs, 1);
  assert.equal(h.runtime.coordinator.gauges().unresolvedReports, 1);

  // Wired engine maintenance triggers safetyCoordinator.kick(), clearing both gates while keeping A-B blocked.
  h.advance(300);
  await h.drive(4);
  for (let i = 0; i < 10 && h.runtime.coordinator.gauges().workerActive; i++) await turn();
  assert.equal(h.runtime.coordinator.gauges().unresolvedReports, 0);
  assert.equal(h.runtime.coordinator.gauges().unresolvedPairs, 0);
  assert.equal(h.runtime.coordinator.pairGuard(fid(1), fid(2)), false);
  assert.deepEqual([...h.db.data.reports.keys()], [savedReportId]);

  h.advance(300);
  await h.drive(10);
  assert.equal(a.packets.filter(p => p.event === 'match:found').length, 1);
});

test('Case 14: authorized suspension via SafetyCoordinator disconnects all subject sessions and legacy sockets', async t => {
  const h = makeRuntimeHarness(t, { adminUserIds: [fid(3)] });
  await h.runtime.start();

  h.db.addSession(22, 2);
  h.db.addSession(23, 2);
  const a = await h.connect({ user: 1, session: 11 });
  const b1 = await h.connect({ user: 2, session: 12 });
  const b2 = await h.connect({ user: 2, session: 22 });
  const bLegacy = await h.connect({ user: 2, session: 23, origin: null, waitState: false });
  assert.ok(b1.ok && b2.ok && bLegacy.ok);

  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b1, 'match:join')).code, 'JOINED');
  await h.drive(10);
  const matchId = a.packets.filter(p => p.event === 'match:found').at(-1).payload.matchId;

  const repAck = await h.emitAck(a, 'safety:report', { matchId, category: 'harassment' });
  assert.equal(repAck.code, 'REPORTED');
  const reportId = repAck.reportId;

  // Unauthorized user cannot list/review.
  const ordToken = h.token(1, 11);
  assert.equal((await h.request('/api/admin/safety/reports', { token: ordToken })).status, 403);

  // Admin can list and suspend; self-suspension and forged targetId are rejected cleanly.
  const adminToken = h.token(3, 13);
  const listed = await h.request('/api/admin/safety/reports', { token: adminToken });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.reports.length, 1);

  assert.equal((await h.request(`/api/admin/safety/reports/${reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended', subjectId: fid(4) }
  })).status, 400);

  const closures = [b1, b2, bLegacy].map(conn => new Promise(resolve => conn.client.once('disconnect', resolve)));
  const partnerEnded = new Promise(resolve => a.client.once('match:ended', resolve));

  const reviewRes = await h.request(`/api/admin/safety/reports/${reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
  });
  assert.equal(reviewRes.status, 200);
  assert.equal(reviewRes.body.code, 'REVIEW_APPLIED');
  assert.equal(h.db.state.log.filter(x => x.sql.startsWith('UPDATE user_reports SET status=')).length, 1);

  await Promise.all(closures);
  const ended = await partnerEnded;
  assert.equal(ended.reason, 'partner_left');
  assert.equal(h.db.data.users.get(fid(2)).status, 'disabled');
  assert.equal(h.runtime.coordinator.gauges().suspensions, 1);
  assert.equal((await h.request('/api/auth/me', { token: h.token(2, 12) })).status, 401);
  assert.equal((await h.connect({ user: 2, session: 12 })).ok, false);
  assert.equal(h.db.stats.directQueries.length, 0);

  // Uncertain non-suspension review via HTTP route must go through coordinator tracking rather than bypassing it.
  const mRev = h.db.match({ id: fid(840), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 500, users: [fid(4), fid(5)] });
  const rRev = await h.runtime.service.report(h.db.actor(4), mRev.id, 'spam');
  h.db.state.hook = sql => {
    if (sql.startsWith('UPDATE user_reports SET status=')) h.db.state.fault = 'commit-after';
  };
  const uncReview = await h.request(`/api/admin/safety/reports/${rRev.reportId}/review`, {
    method: 'POST',
    token: adminToken,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  h.db.state.hook = null;
  assert.equal(uncReview.status, 503);
  assert.equal(uncReview.body.code, 'WRITE_OUTCOME_UNKNOWN');
  assert.equal(h.runtime.coordinator.gauges().unresolvedReviews, 1);
  assert.equal((await h.runtime.coordinator.reconcilePending()).resolved, 1);
  assert.equal(h.runtime.coordinator.gauges().unresolvedReviews, 0);

  // Default-deny when SAFETY_ADMIN_USER_IDS is empty.
  const hNoAdmins = makeRuntimeHarness(t, { adminUserIds: [] });
  await hNoAdmins.runtime.start();
  assert.equal((await hNoAdmins.request('/api/admin/safety/reports', { token: hNoAdmins.token(3, 13) })).status, 403);
});

test('Case 15: unknown logout outcome installs fail-closed fence, blocks concurrent gateway ops, and reconciles cleanly', async t => {
  const h = makeRuntimeHarness(t);
  await h.runtime.start();

  h.db.addSession(21, 1);
  const a1 = await h.connect({ user: 1, session: 11 });
  const aOther = await h.connect({ user: 1, session: 21 });
  assert.equal((await h.emitAck(a1, 'match:join')).code, 'JOINED');

  h.db.hooks.set('session:write', () => { h.db.state.fault = 'commit-after'; });

  const logoutRes = await h.request('/api/auth/logout', { method: 'POST', token: a1.token });
  h.db.hooks.delete('session:write');
  assert.equal(logoutRes.status, 500);
  assert.equal(logoutRes.cookie, null);
  assert.equal(h.runtime.fences.gauges().unknown, 1);

  assert.equal((await h.emitAck(a1, 'match:status')).code, 'SERVICE_UNAVAILABLE');
  assert.equal((await h.connect({ user: 1, session: 11 })).ok, false);
  // Independent session remains usable while session 11 is fenced UNKNOWN.
  assert.equal((await h.emitAck(aOther, 'match:status')).code, 'STATE');

  const closed = new Promise(resolve => a1.client.once('disconnect', resolve));
  const rec = await h.runtime.coordinator.reconcilePending();
  assert.equal(rec.sessions.resolved, 1);
  await closed;
  assert.equal(a1.client.connected, false);
  assert.equal(aOther.client.connected, true);
  assert.equal(h.runtime.fences.gauges().unknown, 0);
});

test('Case 16: bounded maintenance backoff, maxAttempts exhaustion, and confirmed-block cache saturation recovery', async t => {
  const h = makeRuntimeHarness(t, {
    safetyOptions: { maxAttempts: 3, maxBlockedPairs: 1 }
  });
  await h.runtime.start();

  const m12 = h.db.match({ id: fid(850), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 1000, users: [fid(1), fid(2)] });
  const m34 = h.db.match({ id: fid(851), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 1000, users: [fid(3), fid(4)] });
  const a = await h.connect({ user: 1, session: 11 });
  const b = await h.connect({ user: 2, session: 12 });
  const c3 = await h.connect({ user: 3, session: 13 });

  // Force saturation by confirming two distinct blocks for online accounts when maxBlockedPairs=1.
  assert.equal((await h.emitAck(a, 'safety:block', { matchId: m12.id })).code, 'BLOCKED');
  assert.equal((await h.emitAck(c3, 'safety:block', { matchId: m34.id })).code, 'BLOCKED');

  assert.equal(h.runtime.coordinator.gauges().blockedCacheSaturated, 1);
  assert.equal(h.runtime.coordinator.gauges().untrackedOverflow, 0);
  assert.equal(h.runtime.coordinator.pairGuard(fid(1), fid(2)), false);

  // Unknown report hitting repeated failures backs off exponentially until maxAttempts=3 exhaustion.
  h.db.hooks.set('commit:response', async () => { h.db.state.fault = 'commit-after'; });
  assert.equal((await h.emitAck(a, 'safety:report', { matchId: m12.id, category: 'other' })).code, 'SERVICE_UNAVAILABLE');
  h.db.hooks.delete('commit:response');

  const failingReconcile = await h.runtime.repository.withDeadline({}, async () => {
    h.db.state.hook = sql => {
      if (sql.includes('user_reports WHERE reporter_id=')) throw new Error('reconcile error');
    };
    const r1 = await h.runtime.coordinator.reconcilePending();
    assert.equal(r1.failed, 1);
    assert.equal((await h.runtime.coordinator.reconcilePending()).attempted, 0); // backoff active!
    h.advance(1000);
    await h.runtime.coordinator.reconcilePending();
    h.advance(2000);
    await h.runtime.coordinator.reconcilePending();
    h.db.state.hook = null;
    return h.runtime.coordinator.gauges();
  });
  assert.equal(failingReconcile.attempts, 3);
  assert.equal(failingReconcile.exhausted, 1);
  assert.equal(failingReconcile.blockedCacheSaturated, 0);
  assert.equal(h.runtime.coordinator.pairGuard(fid(1), fid(2)), false);
  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(8);
  assert.equal(a.packets.some(p => p.event === 'match:found'), false);
});

test('Case 17: shared DatabaseAdmission isolates Phase 0 auth, matchmaking and critical slots under <= 8 total connections', async t => {
  const h = makeRuntimeHarness(t, { shutdownTimeoutMs: 2000 });
  await h.runtime.start();

  const holdAuth = [h.defer(), h.defer()];
  const holdFg = [h.defer(), h.defer()];
  const holdBg = [h.defer(), h.defer()];
  const heldLeases = [
    h.runtime.repository.withDeadline({}, () => h.runtime.admission.run('authentication', () => holdAuth[0].promise)),
    h.runtime.repository.withDeadline({}, () => h.runtime.admission.run('authentication', () => holdAuth[1].promise)),
    h.runtime.repository.withDeadline({}, () => h.runtime.admission.run('foreground', () => holdFg[0].promise)),
    h.runtime.repository.withDeadline({}, () => h.runtime.admission.run('foreground', () => holdFg[1].promise)),
    h.runtime.repository.withDeadline({}, () => h.runtime.admission.run('background', () => holdBg[0].promise)),
    h.runtime.repository.withDeadline({}, () => h.runtime.admission.run('background', () => holdBg[1].promise))
  ];
  await turn();

  // Ordinary lanes saturated (6 active); critical interactive logout & critical maintenance reconciliation still run immediately.
  const logoutWhileSaturated = h.request('/api/auth/logout', { method: 'POST', token: h.token(1, 11) });
  const maintenanceWhileSaturated = h.runtime.repository.staleCandidates(10);
  const blockedAuth = h.request('/api/auth/me', { token: h.token(2, 12) });

  assert.equal((await logoutWhileSaturated).status, 200);
  assert.deepEqual(await maintenanceWhileSaturated, []);
  await turn();
  h.advance(300);
  assert.equal((await blockedAuth).status, 500);
  assert.ok(h.db.stats.peak <= 8);

  for (const d of [...holdAuth, ...holdFg, ...holdBg]) d.resolve();
  await Promise.all(heldLeases);
  assert.equal(h.runtime.admissionDrained(), true);
  assert.equal(h.db.stats.directQueries.length, 0);
});

test('Cases 18 & 19: shutdown during hung room cleanup and uncertain persistence reports truthful non-drained status, preserves pool, and does not duplicate notifications', async t => {
  const h = makeRuntimeHarness(t, { shutdownTimeoutMs: 120 });
  await h.runtime.start();

  const a = await h.connect({ user: 1, session: 11 });
  const b = await h.connect({ user: 2, session: 12 });
  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);
  const matchId = a.packets.filter(p => p.event === 'match:found').at(-1).payload.matchId;

  // Create unresolved report obligation and back it off so it remains unresolved past bounded shutdown.
  h.db.hooks.set('commit:response', async () => { h.db.state.fault = 'commit-after'; });
  assert.equal((await h.emitAck(a, 'safety:report', { matchId, category: 'spam' })).code, 'SERVICE_UNAVAILABLE');
  h.db.hooks.delete('commit:response');
  h.db.state.hook = sql => {
    if (sql.includes('user_reports WHERE reporter_id=')) throw new Error('reconcile transient down');
  };
  await h.runtime.coordinator.reconcilePending();
  h.db.state.hook = null;

  // Also hold a concurrent pending reservation mid-creation for pair 4-5.
  const u4 = await h.connect({ user: 4, session: 14 });
  const u5 = await h.connect({ user: 5, session: 15 });
  const pendingCreate = h.defer();
  h.db.hooks.set('match:create', () => pendingCreate.promise);
  h.advance(300);
  assert.equal((await h.emitAck(u4, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(u5, 'match:join')).code, 'JOINED');
  await h.drive(3);
  assert.equal(h.runtime.engine.gauges().reservations, 1);

  // Force room disposal to hang on the active A-B match during shutdown.
  const serverSockA = h.runtime.io.of('/').sockets.get(a.client.id);
  const origLeaveA = serverSockA.leave.bind(serverSockA);
  const hungDispose = h.defer();
  serverSockA.leave = () => hungDispose.promise;

  // Trigger shutdown while pending reservation, hung room cleanup, and uncertain persistence all exist.
  const hReal = h.runtime;
  const shutPromise = hReal.shutdown({ timeoutMs: 80 });
  for (let i = 0; i < 4; i++) {
    await turn();
    h.advance(40);
  }
  const partialReceipt = await shutPromise;

  assert.equal(partialReceipt.drained, false);
  assert.equal(partialReceipt.timedOut, true);
  assert.equal(partialReceipt.coordinator.pendingOps, 1);
  assert.ok(partialReceipt.engine.jobs >= 1);
  assert.equal(partialReceipt.poolClosed, false);
  assert.equal(h.db.stats.ended, false);

  // Repeated concurrent shutdown calls coalesce cleanly and never publish late match:found or duplicate match:ended.
  const endedPacketsBefore = [a, b].reduce((n, conn) => n + conn.packets.filter(p => p.event === 'match:ended').length, 0);
  assert.ok(endedPacketsBefore <= 1);
  hungDispose.resolve();
  pendingCreate.resolve();
  h.db.hooks.delete('match:create');
  serverSockA.leave = origLeaveA;
  const r1p = hReal.shutdown({ timeoutMs: 100 });
  const r2p = hReal.shutdown({ timeoutMs: 100 });
  await turn();
  h.advance(150);
  const [r1, r2] = await Promise.all([r1p, r2p]);
  assert.equal(r1.coordinator.pendingOps, 1);
  assert.equal(r2.coordinator.pendingOps, 1);
  assert.equal(u4.packets.some(p => p.event === 'match:found'), false);
  assert.equal(u5.packets.some(p => p.event === 'match:found'), false);
  assert.equal([a, b].reduce((n, conn) => n + conn.packets.filter(p => p.event === 'match:ended').length, 0), endedPacketsBefore);

  // Clean recovery settles remaining pendingOps when reconciled directly before final shutdown in isolated check.
  const hClean = makeRuntimeHarness(t, { shutdownTimeoutMs: 200 });
  await hClean.runtime.start();
  const c1 = await hClean.connect({ user: 1, session: 11 });
  const c2 = await hClean.connect({ user: 2, session: 12 });
  assert.equal((await hClean.emitAck(c1, 'match:join')).code, 'JOINED');
  assert.equal((await hClean.emitAck(c2, 'match:join')).code, 'JOINED');
  await hClean.drive(10);
  const cleanShut = await hClean.runtime.shutdown({ timeoutMs: 500 });
  assert.equal(cleanShut.drained, true);
  assert.equal(cleanShut.poolClosed, true);
  assert.equal(hClean.runtime.admissionDrained(), true);
  const endedAfterFirst = [c1, c2].reduce((n, conn) => n + conn.packets.filter(p => p.event === 'match:ended').length, 0);
  assert.equal(endedAfterFirst, 1);
  assert.equal(c2.packets.find(p => p.event === 'match:ended')?.payload.reason, 'server_shutdown');
  const repeatShut = await hClean.runtime.shutdown();
  assert.equal(repeatShut.drained, true);
  const endedAfterRepeat = [c1, c2].reduce((n, conn) => n + conn.packets.filter(p => p.event === 'match:ended').length, 0);
  assert.equal(endedAfterRepeat, 1);
});

test('Case 20: no private emails, roomKeys, foreign userIds, sessionIds or JWTs leak in client traffic', async t => {
  const h = makeRuntimeHarness(t);
  await h.runtime.start();

  const a = await h.connect({ user: 1, session: 11 });
  const b = await h.connect({ user: 2, session: 12 });
  const c = await h.connect({ user: 3, session: 13 });

  const ackA1 = await h.emitAck(a, 'match:join');
  const ackB1 = await h.emitAck(b, 'match:join');
  await h.drive(10);
  const matchId = a.packets.find(p => p.event === 'match:found').payload.matchId;
  const ackRpt = await h.emitAck(a, 'safety:report', { matchId, category: 'suspected_underage' });
  const ackBlk = await h.emitAck(a, 'safety:block', { matchId });
  const ackC = await h.emitAck(c, 'match:status');
  await h.drive(6);

  const matchmakingTraffic = JSON.stringify([
    a.packets.filter(p => p.event !== 'authenticated'),
    b.packets.filter(p => p.event !== 'authenticated'),
    c.packets.filter(p => p.event !== 'authenticated'),
    ackA1, ackB1, ackRpt, ackBlk, ackC
  ]);
  for (const secret of [
    'synthetic-1@college.test',
    'synthetic-2@college.test',
    fid(1), fid(2), fid(11), fid(12),
    `match:${h.runtime.epoch}`,
    a.token, b.token,
    'suspected_underage',
    'account_suspended'
  ]) {
    assert.equal(matchmakingTraffic.includes(secret), false, `Secret/private token leaked: ${secret}`);
  }
  assert.equal(JSON.stringify(a.packets).includes(fid(2)), false);
  assert.equal(JSON.stringify(b.packets).includes(fid(1)), false);
  assert.equal(JSON.stringify(c.packets).includes(fid(1)) || JSON.stringify(c.packets).includes(fid(2)), false);
  assert.equal(JSON.stringify(b.packets.filter(p => p.event === 'match:ended')).includes('blocked'), false);
});

test('Case 21: bounded shutdown tracks pending, failing, skipped, active-lease, and IO-timeout pool closure truthfully', async t => {
  // 1. Disabled runtime: non-settling pool.end() is bounded by deadline, prevents duplicate end(), and retries safely.
  {
    const realClock = { setTimeout, clearTimeout };
    const h = makeRuntimeHarness(t, {
      enabled: false,
      deploymentId: null,
      adminUserIds: [],
      dbOptions: { includeMatchmakingTables: false },
      now: () => performance.now(),
      timers: realClock
    });
    const hungEnd = h.defer();
    h.db.hooks.set('pool:end', () => hungEnd.promise);
    await h.runtime.start();

    const p1 = h.runtime.shutdown({ timeoutMs: 40 });
    const p2 = h.runtime.shutdown({ timeoutMs: 40 });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, r2);
    assert.equal(r1.drained, false);
    assert.equal(r1.timedOut, true);
    assert.equal(r1.ioDrained, true);
    assert.equal(r1.poolClosed, false);
    assert.equal(r1.poolCloseState, 'pending');
    assert.equal(r1.phase, 'DRAINING');
    assert.equal(h.db.stats.endCalls, 1);
    assert.equal(h.db.stats.ended, false);
    assert.equal(h.runtime.availability(), 'DRAINING');

    // Second shutdown while first pool.end() is still pending reuses in-flight promise rather than launching another end().
    const rStillPending = await h.runtime.shutdown({ timeoutMs: 25 });
    assert.equal(rStillPending.drained, false);
    assert.equal(rStillPending.timedOut, true);
    assert.equal(rStillPending.poolClosed, false);
    assert.equal(rStillPending.poolCloseState, 'pending');
    assert.equal(h.db.stats.endCalls, 1);

    // Once underlying pool.end() completes, safe retry finishes CLOSED without reopening matchmaking or calling end() twice.
    hungEnd.resolve();
    await turn();
    const rClean = await h.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rClean.drained, true);
    assert.equal(rClean.timedOut, false);
    assert.equal(rClean.poolClosed, true);
    assert.equal(rClean.poolCloseState, 'closed');
    assert.equal(rClean.phase, 'CLOSED');
    assert.equal(h.db.stats.endCalls, 1);
    assert.equal(h.db.stats.ended, true);
    await assert.rejects(h.runtime.start(), { code: 'SERVICE_UNAVAILABLE' });
  }

  // 2. Disabled runtime: rejecting pool.end() reports failed/non-drained receipt and recovers cleanly on retry.
  {
    const h = makeRuntimeHarness(t, {
      enabled: false,
      deploymentId: null,
      adminUserIds: [],
      dbOptions: { includeMatchmakingTables: false },
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    let failEnd = true;
    h.db.hooks.set('pool:end', async () => {
      if (failEnd) throw new Error('simulated pool close rejection');
    });
    await h.runtime.start();

    const rFail = await h.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rFail.drained, false);
    assert.equal(rFail.timedOut, false);
    assert.equal(rFail.ioDrained, true);
    assert.equal(rFail.poolClosed, false);
    assert.equal(rFail.poolCloseState, 'failed');
    assert.equal(rFail.phase, 'DRAINING');
    assert.equal(h.db.stats.endCalls, 1);
    assert.equal(h.db.stats.ended, false);

    failEnd = false;
    const rRetry = await h.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rRetry.drained, true);
    assert.equal(rRetry.timedOut, false);
    assert.equal(rRetry.poolClosed, true);
    assert.equal(rRetry.poolCloseState, 'closed');
    assert.equal(rRetry.phase, 'CLOSED');
    assert.equal(h.db.stats.endCalls, 2);
    assert.equal(h.db.stats.ended, true);
  }

  // 3. Enabled runtime: non-settling pool.end(), rejecting pool.end(), unsettled DB lease, and IO drain timeout.
  {
    const hHung = makeRuntimeHarness(t, {
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    const hungEnd = hHung.defer();
    hHung.db.hooks.set('pool:end', () => hungEnd.promise);
    await hHung.runtime.start();

    const p1 = hHung.runtime.shutdown({ timeoutMs: 50 });
    const p2 = hHung.runtime.shutdown({ timeoutMs: 50 });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, r2);
    assert.equal(r1.drained, false);
    assert.equal(r1.timedOut, true);
    assert.equal(r1.ioDrained, true);
    assert.equal(r1.poolClosed, false);
    assert.equal(r1.poolCloseState, 'pending');
    assert.equal(hHung.db.stats.endCalls, 1);

    hungEnd.resolve();
    await turn();
    const rClean = await hHung.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rClean.drained, true);
    assert.equal(rClean.timedOut, false);
    assert.equal(rClean.poolClosed, true);
    assert.equal(rClean.poolCloseState, 'closed');
    assert.equal(hHung.db.stats.endCalls, 1);
  }

  {
    const hReject = makeRuntimeHarness(t, {
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    let failEnd = true;
    hReject.db.hooks.set('pool:end', async () => {
      if (failEnd) throw new Error('enabled pool end failed');
    });
    await hReject.runtime.start();

    const rFail = await hReject.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rFail.drained, false);
    assert.equal(rFail.timedOut, false);
    assert.equal(rFail.poolClosed, false);
    assert.equal(rFail.poolCloseState, 'failed');
    assert.equal(hReject.db.stats.endCalls, 1);
    assert.equal(hReject.db.stats.ended, false);

    failEnd = false;
    const rRetry = await hReject.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rRetry.drained, true);
    assert.equal(rRetry.poolClosed, true);
    assert.equal(rRetry.poolCloseState, 'closed');
    assert.equal(hReject.db.stats.endCalls, 2);
  }

  // Active DB admission lease blocks pool.end(); IO drain timeout propagates and also keeps pool open until settled.
  {
    const hLease = makeRuntimeHarness(t, {
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    await hLease.runtime.start();
    const leaseHeld = hLease.defer();
    let enteredLease = false;
    const activeLease = hLease.runtime.admission.run('foreground', async () => {
      enteredLease = true;
      await leaseHeld.promise;
    });
    for (let i = 0; i < 10 && !enteredLease; i++) await turn();

    const rBusy = await hLease.runtime.shutdown({ timeoutMs: 40 });
    assert.equal(rBusy.drained, false);
    assert.equal(rBusy.timedOut, true);
    assert.equal(rBusy.components.databaseDrained, false);
    assert.equal(rBusy.poolClosed, false);
    assert.equal(rBusy.poolCloseState, 'open');
    assert.equal(hLease.db.stats.endCalls, 0);

    leaseHeld.resolve();
    await activeLease;
    const rAfterLease = await hLease.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rAfterLease.drained, true);
    assert.equal(rAfterLease.poolClosed, true);
    assert.equal(rAfterLease.poolCloseState, 'closed');
  }

  {
    const hIo = makeRuntimeHarness(t, {
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    await hIo.runtime.start();
    const origIoClose = hIo.runtime.io.close.bind(hIo.runtime.io);
    let hangIo = true;
    let deferredCb = null;
    hIo.runtime.io.close = cb => {
      if (hangIo) {
        deferredCb = cb;
        return;
      }
      return origIoClose(cb);
    };

    const rIoTimeout = await hIo.runtime.shutdown({ timeoutMs: 40 });
    assert.equal(rIoTimeout.drained, false);
    assert.equal(rIoTimeout.timedOut, true);
    assert.equal(rIoTimeout.ioDrained, false);
    assert.equal(rIoTimeout.components.ioDrained, false);
    assert.equal(rIoTimeout.poolClosed, false);
    assert.equal(rIoTimeout.poolCloseState, 'open');
    assert.equal(hIo.db.stats.endCalls, 0);

    hangIo = false;
    origIoClose(() => deferredCb?.());
    await turn();
    const rIoClean = await hIo.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rIoClean.drained, true);
    assert.equal(rIoClean.ioDrained, true);
    assert.equal(rIoClean.poolClosed, true);
    assert.equal(rIoClean.poolCloseState, 'closed');
  }

  // 4. closePool: false preserves clean drained shutdown without calling pool.end().
  for (const enabled of [false, true]) {
    const hSkip = makeRuntimeHarness(t, {
      enabled,
      deploymentId: enabled ? fid(50) : null,
      adminUserIds: enabled ? [fid(3)] : [],
      closePool: false,
      dbOptions: { includeMatchmakingTables: enabled },
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    await hSkip.runtime.start();
    const rSkip = await hSkip.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rSkip.drained, true);
    assert.equal(rSkip.timedOut, false);
    assert.equal(rSkip.poolClosed, false);
    assert.equal(rSkip.poolCloseState, 'skipped');
    assert.equal(hSkip.db.stats.endCalls, 0);
    assert.equal(hSkip.db.stats.ended, false);
  }
});

test('Case 22: enabled and disabled startup clean up completely after HTTP EADDRINUSE before or after recovery and never call engine.start', async t => {
  async function bindBlocker() {
    const server = createServer((_req, res) => res.end('busy'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(() => resolve())));
    return server.address().port;
  }

  // 1. Enabled default order (schema + recovery + engine.boot succeed, then listenHttp throws EADDRINUSE).
  {
    const conflictPort = await bindBlocker();
    const h = makeRuntimeHarness(t, {
      port: conflictPort,
      autoStartEngine: true
    });
    const startSpy = t.mock.method(h.runtime.engine, 'start');

    await assert.rejects(
      h.runtime.start({ listen: true, listenBeforeRecovery: false }),
      { code: 'EADDRINUSE' }
    );

    assert.equal(startSpy.mock.callCount(), 0);
    assert.equal(h.runtime.availability(), 'DRAINING');
    assert.equal(h.runtime.engine.state.availability, 'DRAINING');
    assert.equal(h.runtime.engine.gauges().schedulerTimers, 0);
    assert.equal(h.runtime.coordinator.gauges().coordinatorOpen, false);
    assert.equal(h.runtime.coordinator.gauges().workerActive, 0);
    assert.equal(h.runtime.rooms.gauges().rooms, 0);
    assert.equal(h.runtime.rooms.gauges().cleanupPending, 0);
    assert.equal(h.runtime.admissionDrained(), true);
    assert.equal(h.runtime.httpServer.listening, false);
    assert.equal(h.db.stats.ended, true);
    assert.equal(h.runtime.status().listening, false);
    assert.equal(h.runtime.status().poolClosed, true);
    assert.equal(h.runtime.status().poolCloseState, 'closed');
    assert.equal(h.runtime.status().lastStartErrorCode, 'EADDRINUSE');
    assert.equal(h.runtime.status().lastStartCleanup.drained, true);
    assert.equal(h.runtime.gauges().drained, true);

    await assert.rejects(h.runtime.start(), { code: 'SERVICE_UNAVAILABLE' });
    assert.equal(startSpy.mock.callCount(), 0);
    const repeat = await h.runtime.shutdown();
    assert.equal(repeat.drained, true);
    assert.equal(repeat.poolClosed, true);
    assert.equal(h.db.stats.endCalls, 1);
  }

  // 2. Enabled listenBeforeRecovery: true failure cleans up coordinator, engine, gateway, IO, and pool.
  {
    const conflictPort = await bindBlocker();
    const h = makeRuntimeHarness(t, {
      port: conflictPort,
      autoStartEngine: true
    });
    const startSpy = t.mock.method(h.runtime.engine, 'start');

    await assert.rejects(
      h.runtime.start({ listen: true, listenBeforeRecovery: true }),
      { code: 'EADDRINUSE' }
    );

    assert.equal(startSpy.mock.callCount(), 0);
    assert.equal(h.runtime.availability(), 'DRAINING');
    assert.equal(h.runtime.engine.gauges().schedulerTimers, 0);
    assert.equal(h.runtime.coordinator.gauges().coordinatorOpen, false);
    assert.equal(h.runtime.status().schemaVerified, false);
    assert.equal(h.runtime.status().poolClosed, true);
    assert.equal(h.runtime.status().lastStartErrorCode, 'EADDRINUSE');
    assert.equal(h.db.stats.ended, true);

    await assert.rejects(h.runtime.start(), { code: 'SERVICE_UNAVAILABLE' });
    const repeat = await h.runtime.shutdown();
    assert.equal(repeat.drained, true);
    assert.equal(h.db.stats.endCalls, 1);
  }

  // 3. Disabled runtime EADDRINUSE cleans up IO and closes pool cleanly.
  {
    const conflictPort = await bindBlocker();
    const h = makeRuntimeHarness(t, {
      enabled: false,
      deploymentId: null,
      adminUserIds: [],
      port: conflictPort,
      dbOptions: { includeMatchmakingTables: false }
    });

    await assert.rejects(h.runtime.start({ listen: true }), { code: 'EADDRINUSE' });
    assert.equal(h.runtime.availability(), 'CLOSED');
    assert.equal(h.runtime.httpServer.listening, false);
    assert.equal(h.runtime.status().poolClosed, true);
    assert.equal(h.runtime.status().lastStartErrorCode, 'EADDRINUSE');
    assert.equal(h.db.stats.ended, true);
    await assert.rejects(h.runtime.start(), { code: 'SERVICE_UNAVAILABLE' });
  }
});

test('Case 23: single authoritative JWT verification policy governs auth HTTP, Socket.IO, and safety admin routes without secret or claim divergence', async t => {
  const baseDb = createRuntimePool();

  // Reject mismatched or non-string secret overrides in both disabled and enabled modes.
  for (const enabled of [false, true]) {
    for (const override of [
      { jwtSecret: 'x'.repeat(64) },
      { jwtSecret: Buffer.alloc(32, 'a') },
      { otpHmacKey: 'y'.repeat(64) },
      { otpHmacKey: config.jwtSecret },
      { otpHmacKey: Buffer.alloc(32, 'b') }
    ]) {
      assert.throws(() => createMatchmakingRuntime({
        enabled,
        pool: baseDb.pool,
        deploymentId: enabled ? fid(50) : null,
        adminUserIds: enabled ? [fid(3)] : [],
        collegeDomains: ['college.test'],
        webOrigins: ['http://localhost:5173'],
        ...override
      }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
    }
  }

  // Real Phase 0 OTP login issues a JWT for admin fid(3) that works consistently across auth, Socket.IO, and admin safety routes.
  const h = makeRuntimeHarness(t);
  await h.runtime.start();

  const adminUser = h.db.data.users.get(fid(3));
  let capturedOtp = null;
  t.mock.method(console, 'info', line => {
    const m = /\[DEVELOPMENT OTP\].* (\d{6})$/.exec(String(line));
    if (m) capturedOtp = m[1];
  });
  const otpReq = await h.request('/api/auth/request-otp', {
    method: 'POST',
    body: { email: adminUser.email, displayName: adminUser.display_name, adultAttested: true }
  });
  assert.equal(otpReq.status, 200);
  const otpVerify = await h.request('/api/auth/verify-otp', {
    method: 'POST',
    body: { email: adminUser.email, code: capturedOtp }
  });
  assert.equal(otpVerify.status, 200);
  const realToken = decodeURIComponent(otpVerify.cookie.split(';')[0].slice('chatzy_session='.length));

  assert.equal((await h.request('/api/auth/me', { token: realToken })).status, 200);
  const sockValid = await h.connect({ tok: realToken });
  assert.equal(sockValid.ok, true);
  assert.equal((await h.request('/api/admin/safety/reports', { token: realToken })).status, 200);

  // Every invalid JWT variant (wrong secret, tampered sig, wrong issuer/audience, expired, fractional exp, missing jti/sub)
  // must be rejected consistently across ordinary HTTP, Socket.IO, and admin safety routes.
  const future = Math.floor(Date.now() / 1000) + 300;
  const [hdr, pay] = realToken.split('.');
  const tamperedToken = `${hdr}.${pay}.invalid_signature`;
  const invalidTokens = [
    ['wrong-secret', jwt.sign({}, 'z'.repeat(64), { algorithm: 'HS256', subject: fid(3), jwtid: fid(13), issuer: 'chatzy-api', audience: 'chatzy-web', expiresIn: '5m' })],
    ['tampered-signature', tamperedToken],
    ['wrong-issuer', jwt.sign({}, config.jwtSecret, { algorithm: 'HS256', subject: fid(3), jwtid: fid(13), issuer: 'other-issuer', audience: 'chatzy-web', expiresIn: '5m' })],
    ['wrong-audience', jwt.sign({}, config.jwtSecret, { algorithm: 'HS256', subject: fid(3), jwtid: fid(13), issuer: 'chatzy-api', audience: 'other-web', expiresIn: '5m' })],
    ['expired', jwt.sign({}, config.jwtSecret, { algorithm: 'HS256', subject: fid(3), jwtid: fid(13), issuer: 'chatzy-api', audience: 'chatzy-web', expiresIn: -60 })],
    ['fractional-exp', jwt.sign({ exp: future + 0.5 }, config.jwtSecret, { algorithm: 'HS256', subject: fid(3), jwtid: fid(13), issuer: 'chatzy-api', audience: 'chatzy-web' })],
    ['non-uuid-jti', jwt.sign({}, config.jwtSecret, { algorithm: 'HS256', subject: fid(3), jwtid: 'not-a-uuid', issuer: 'chatzy-api', audience: 'chatzy-web', expiresIn: '5m' })],
    ['missing-jti', jwt.sign({}, config.jwtSecret, { algorithm: 'HS256', subject: fid(3), issuer: 'chatzy-api', audience: 'chatzy-web', expiresIn: '5m' })]
  ];

  for (const [label, badTok] of invalidTokens) {
    const meRes = await h.request('/api/auth/me', { token: badTok });
    const sockRes = await h.connect({ tok: badTok });
    const adminRes = await h.request('/api/admin/safety/reports', { token: badTok });
    assert.equal(meRes.status, 401, `${label}: expected /api/auth/me 401`);
    assert.equal(sockRes.ok, false, `${label}: expected socket rejection`);
    assert.equal(adminRes.status, 401, `${label}: expected /api/admin/safety/reports 401`);
  }
});

test('Case 24: startup recovery budget exhaustion stays RECOVERING via MatchingEngine.boot() until full backlog is classified', async t => {
  const priorEpoch = fid(49);

  // 1. Seed 5 stale prior-epoch matches while recoveryBatchLimit * maxRecoveryBatches === 4.
  const h = makeRuntimeHarness(t, {
    recoveryBatchLimit: 2,
    maxRecoveryBatches: 2,
    requireReadyOnStart: false
  });
  const staleIds = [fid(811), fid(812), fid(813), fid(814), fid(815)];
  for (const id of staleIds) {
    h.db.match({ id, scope: fid(50), epoch: priorEpoch, status: 'ACTIVE', publication: 'UNPUBLISHED', users: [fid(1), fid(2)] });
  }

  const startRes = await h.runtime.start();
  assert.equal(startRes.ready, false);
  assert.equal(startRes.availability, 'RECOVERING');
  assert.equal(startRes.recoveredCount, 4);
  assert.equal(startRes.recoveryBatchesUsed, 2);
  assert.equal(startRes.recoveryBudgetExhausted, true);
  assert.equal(h.runtime.availability(), 'RECOVERING');
  assert.equal(h.runtime.engine.state.availability, 'RECOVERING');
  assert.equal(h.runtime.status().recoveryBudgetExhausted, true);
  assert.equal(h.runtime.gauges().recoveryBudgetExhausted, true);

  const endedCountAfterStart = staleIds.filter(id => h.db.data.matches.get(id).status === 'ENDED').length;
  assert.equal(endedCountAfterStart, 4);

  const sock = await h.connect({ user: 1 });
  assert.equal(sock.ok, true);
  assert.equal(sock.initial.snapshot.availability, 'RECOVERING');
  assert.equal((await h.emitAck(sock, 'match:join')).code, 'SERVICE_UNAVAILABLE');

  // MatchingEngine.boot() / maintenance recovery classifies remaining backlog and only then transitions READY.
  let booted = false;
  for (let i = 0; i < 4 && !booted; i++) {
    booted = await h.runtime.engine.boot();
  }
  assert.equal(booted, true);
  assert.equal(h.runtime.availability(), 'READY');
  assert.equal(h.runtime.gauges().recoveryBudgetExhausted, false);
  for (const id of staleIds) {
    assert.equal(h.db.data.matches.get(id).status, 'ENDED');
    assert.equal(h.db.data.matches.get(id).publication_state, 'UNCERTAIN');
  }
  assert.equal((await h.emitAck(sock, 'match:join')).code, 'JOINED');

  // 2. When requireReadyOnStart: true, recovery budget exhaustion fails startup cleanly and shuts down.
  const hStrict = makeRuntimeHarness(t, {
    recoveryBatchLimit: 2,
    maxRecoveryBatches: 2,
    requireReadyOnStart: true
  });
  for (const id of staleIds) {
    hStrict.db.match({ id, scope: fid(50), epoch: priorEpoch, status: 'ACTIVE', publication: 'UNPUBLISHED', users: [fid(1), fid(2)] });
  }
  await assert.rejects(hStrict.runtime.start(), { code: 'SERVICE_UNAVAILABLE' });
  assert.equal(hStrict.runtime.availability(), 'DRAINING');
  assert.equal(hStrict.runtime.status().poolClosed, true);
  assert.equal(hStrict.db.stats.ended, true);
});

test('Case 25: Socket.IO io.close() unexpected errors never masquerade as verified closure and allow safe retries', async t => {
  for (const enabled of [false, true]) {
    // 1. Synchronous throw (and unexpected async rejection) from io.close() leaves ioDrained:false and keeps pool open.
    const h = makeRuntimeHarness(t, {
      enabled,
      deploymentId: enabled ? fid(50) : null,
      adminUserIds: enabled ? [fid(3)] : [],
      dbOptions: { includeMatchmakingTables: enabled },
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    await h.runtime.start();

    const origIoClose = h.runtime.io.close.bind(h.runtime.io);
    let mode = 'sync-throw';
    let closeCalls = 0;
    h.runtime.io.close = cb => {
      closeCalls++;
      if (mode === 'sync-throw') {
        throw new Error('unexpected io close failure');
      }
      if (mode === 'async-error') {
        cb(new Error('unexpected async io callback failure'));
        return;
      }
      return origIoClose(cb);
    };

    const rSync = await h.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rSync.drained, false);
    assert.equal(rSync.timedOut, false);
    assert.equal(rSync.ioDrained, false);
    assert.equal(rSync.poolClosed, false);
    assert.equal(rSync.poolCloseState, 'open');
    assert.equal(h.runtime.status().ioDrained, false);
    assert.equal(h.runtime.status().drained, false);
    assert.equal(h.runtime.gauges().ioDrained, false);
    assert.equal(h.runtime.gauges().drained, false);
    assert.equal(h.db.stats.endCalls, 0);
    assert.equal(closeCalls, 1);

    mode = 'async-error';
    const rAsync = await h.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rAsync.drained, false);
    assert.equal(rAsync.timedOut, false);
    assert.equal(rAsync.ioDrained, false);
    assert.equal(rAsync.poolClosed, false);
    assert.equal(h.db.stats.endCalls, 0);
    assert.equal(closeCalls, 2);

    mode = 'normal';
    const rClean = await h.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rClean.drained, true);
    assert.equal(rClean.timedOut, false);
    assert.equal(rClean.ioDrained, true);
    assert.equal(rClean.httpClosed, true);
    assert.equal(rClean.poolClosed, true);
    assert.equal(rClean.poolCloseState, 'closed');
    assert.equal(h.db.stats.endCalls, 1);
    assert.equal(h.db.stats.ended, true);
    assert.equal(closeCalls, 3);

    // Repeating shutdown after verified close must not call io.close() or pool.end() again.
    const rRepeat = await h.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rRepeat.drained, true);
    assert.equal(closeCalls, 3);
    assert.equal(h.db.stats.endCalls, 1);
  }
});

test('Case 26: shutdown tracks real Node HTTP server closure across outstanding requests and HTTP close errors without trusting listening=false', async t => {
  // 1. Enabled runtime: outstanding HTTP request keeps httpClosed:false and pool open even after listening turns false.
  {
    const h = makeRuntimeHarness(t, {
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    await h.runtime.start({ listen: true });

    const reqEntered = h.defer();
    const reqGate = h.defer();
    const origListeners = h.runtime.httpServer.listeners('request').slice();
    h.runtime.httpServer.removeAllListeners('request');
    h.runtime.httpServer.on('request', (req, res) => {
      if (req.url === '/test-slow-http') {
        reqEntered.resolve();
        reqGate.promise.then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      for (const fn of origListeners) fn.call(h.runtime.httpServer, req, res);
    });

    const port = h.runtime.httpServer.address().port;
    const reqPromise = fetch(`http://127.0.0.1:${port}/test-slow-http`, { signal: AbortSignal.timeout(3000) });
    await reqEntered.promise;

    // First bounded shutdown triggers httpServer.close() (so listening flips false), yet active handler is still running.
    const r1 = await h.runtime.shutdown({ timeoutMs: 40 });
    assert.equal(h.runtime.httpServer.listening, false);
    assert.equal(r1.drained, false);
    assert.equal(r1.timedOut, true);
    assert.equal(r1.httpClosed, false);
    assert.equal(r1.ioDrained, false);
    assert.equal(r1.components.httpClosed, false);
    assert.equal(r1.components.ioDrained, false);
    assert.equal(r1.poolClosed, false);
    assert.equal(r1.poolCloseState, 'open');
    assert.equal(h.db.stats.endCalls, 0);
    assert.equal(h.db.stats.ended, false);
    assert.equal(h.runtime.status().httpClosed, false);
    assert.equal(h.runtime.status().drained, false);
    assert.equal(h.runtime.gauges().httpClosed, false);
    assert.equal(h.runtime.gauges().drained, false);

    // Repeated shutdown attempt while request still in flight also refuses to claim drained or close pool.
    const r2 = await h.runtime.shutdown({ timeoutMs: 30 });
    assert.equal(r2.drained, false);
    assert.equal(r2.timedOut, true);
    assert.equal(r2.httpClosed, false);
    assert.equal(r2.poolClosed, false);
    assert.equal(h.db.stats.endCalls, 0);

    // Finish the outstanding request cleanly and confirm retry completes HTTP, IO, and pool closure.
    reqGate.resolve();
    const res = await reqPromise;
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });

    const r3 = await h.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(r3.drained, true);
    assert.equal(r3.timedOut, false);
    assert.equal(r3.httpClosed, true);
    assert.equal(r3.ioDrained, true);
    assert.equal(r3.poolClosed, true);
    assert.equal(r3.poolCloseState, 'closed');
    assert.equal(h.db.stats.endCalls, 1);
    assert.equal(h.db.stats.ended, true);
    assert.equal(h.runtime.status().drained, true);
    assert.equal(h.runtime.gauges().drained, true);
  }

  // 2. Unexpected HTTP close error keeps httpClosed:false and allows clean retry once recovered.
  {
    const hErr = makeRuntimeHarness(t, {
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    await hErr.runtime.start({ listen: true });

    const origHttpClose = hErr.runtime.httpServer.close.bind(hErr.runtime.httpServer);
    let failHttpClose = true;
    hErr.runtime.httpServer.close = cb => {
      if (failHttpClose) {
        cb?.(Object.assign(new Error('http close error'), { code: 'EIO' }));
        return hErr.runtime.httpServer;
      }
      return origHttpClose(cb);
    };

    const rFail = await hErr.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rFail.drained, false);
    assert.equal(rFail.timedOut, false);
    assert.equal(rFail.httpClosed, false);
    assert.equal(rFail.ioDrained, false);
    assert.equal(rFail.poolClosed, false);
    assert.equal(hErr.db.stats.endCalls, 0);

    failHttpClose = false;
    const rRecovered = await hErr.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rRecovered.drained, true);
    assert.equal(rRecovered.httpClosed, true);
    assert.equal(rRecovered.ioDrained, true);
    assert.equal(rRecovered.poolClosed, true);
    assert.equal(hErr.db.stats.endCalls, 1);
    assert.equal(hErr.db.stats.ended, true);
  }
});

test('Case 27: gauges(), status(), and shutdown() stay consistent across pending, failed, skipped, and completed pool closure', async t => {
  // 1. Enabled closePool:true with deliberately pending pool.end()
  {
    const h = makeRuntimeHarness(t, {
      closePool: true,
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    await h.runtime.start({ listen: true });

    assert.equal(h.runtime.gauges().drained, false);
    assert.equal(h.runtime.status().drained, false);

    const poolEntered = h.defer();
    const poolHold = h.defer();
    h.db.hooks.set('pool:end', () => {
      poolEntered.resolve();
      return poolHold.promise;
    });

    const shutPromise = h.runtime.shutdown({ timeoutMs: 500 });
    await poolEntered.promise;
    await turn();

    const gPending = h.runtime.gauges();
    const sPending = h.runtime.status();
    assert.equal(gPending.availability, 'DRAINING');
    assert.equal(sPending.phase, 'DRAINING');
    assert.equal(gPending.ioDrained, true);
    assert.equal(sPending.ioDrained, true);
    assert.equal(gPending.httpClosed, true);
    assert.equal(sPending.httpClosed, true);
    assert.equal(gPending.poolClosed, false);
    assert.equal(sPending.poolClosed, false);
    assert.equal(gPending.poolCloseState, 'pending');
    assert.equal(sPending.poolCloseState, 'pending');
    assert.equal(gPending.timedOut, false);
    assert.equal(sPending.timedOut, false);
    assert.equal(gPending.drained, false);
    assert.equal(sPending.drained, false);

    poolHold.resolve();
    const shutDone = await shutPromise;
    const gDone = h.runtime.gauges();
    const sDone = h.runtime.status();
    for (const view of [shutDone, gDone, sDone]) {
      assert.equal(view.drained, true);
      assert.equal(view.timedOut, false);
      assert.equal(view.ioDrained, true);
      assert.equal(view.httpClosed, true);
      assert.equal(view.poolClosed, true);
      assert.equal(view.poolCloseState, 'closed');
    }
  }

  // 2. Enabled closePool:true after failed pool.end() -> gauges().drained and status().drained remain false
  {
    const h = makeRuntimeHarness(t, {
      closePool: true,
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    await h.runtime.start({ listen: true });
    let fail = true;
    h.db.hooks.set('pool:end', async () => {
      if (fail) throw new Error('pool fail');
    });

    const rFail = await h.runtime.shutdown({ timeoutMs: 200 });
    const gFail = h.runtime.gauges();
    const sFail = h.runtime.status();
    for (const view of [rFail, gFail, sFail]) {
      assert.equal(view.drained, false);
      assert.equal(view.timedOut, false);
      assert.equal(view.poolClosed, false);
      assert.equal(view.poolCloseState, 'failed');
    }

    fail = false;
    const rOk = await h.runtime.shutdown({ timeoutMs: 200 });
    assert.equal(rOk.drained, true);
    assert.equal(h.runtime.gauges().drained, true);
    assert.equal(h.runtime.status().drained, true);
    assert.equal(h.runtime.gauges().poolCloseState, 'closed');
  }

  // 3. Enabled and disabled closePool:false -> gauges(), status(), and shutdown() agree on drained:true, skipped
  for (const enabled of [false, true]) {
    const hSkip = makeRuntimeHarness(t, {
      enabled,
      deploymentId: enabled ? fid(50) : null,
      adminUserIds: enabled ? [fid(3)] : [],
      closePool: false,
      dbOptions: { includeMatchmakingTables: enabled },
      now: () => performance.now(),
      timers: { setTimeout, clearTimeout }
    });
    await hSkip.runtime.start({ listen: true });
    const rSkip = await hSkip.runtime.shutdown({ timeoutMs: 200 });
    const gSkip = hSkip.runtime.gauges();
    const sSkip = hSkip.runtime.status();
    for (const view of [rSkip, gSkip, sSkip]) {
      assert.equal(view.drained, true);
      assert.equal(view.timedOut, false);
      assert.equal(view.ioDrained, true);
      assert.equal(view.httpClosed, true);
      assert.equal(view.poolClosed, false);
      assert.equal(view.poolCloseState, 'skipped');
    }
  }
});
