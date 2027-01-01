import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { spawnSync, fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config } from '../src/config.js';
import { pool as unusedPool } from '../src/db.js';
import { createServerLifecycle } from '../src/server-lifecycle.js';
import { DatabaseAdmission } from '../src/db-admission.js';
import {
  createIntegratedPool,
  fid,
  tokenFor,
  clientIO,
  deferred,
  turn
} from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

const backendRoot = fileURLToPath(new URL('..', import.meta.url));
const serverEntry = fileURLToPath(new URL('../src/server.js', import.meta.url));
const integratedHelperUrl = pathToFileURL(
  fileURLToPath(new URL('./helpers/integrated-runtime.js', import.meta.url))
).href;
const unitEnvUrl = pathToFileURL(
  fileURLToPath(new URL('./helpers/unit-env.js', import.meta.url))
).href;
const dbModuleUrl = pathToFileURL(
  fileURLToPath(new URL('../src/db.js', import.meta.url))
).href;

function runConfigProbe(overrides = {}) {
  const script = [
    "const { config } = await import('./src/config.js');",
    "const { pool } = await import('./src/db.js');",
    'console.log(JSON.stringify({',
    '  serialized: JSON.parse(JSON.stringify(config)),',
    '  hasCursorSecret: Boolean(config.matchmakingCursorSecret),',
    '  hasSsl: Boolean(config.db?.ssl?.rejectUnauthorized && config.db?.ssl?.verifyIdentity)',
    '}));',
    'await pool.end();'
  ].join(' ');
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: backendRoot,
    env: { ...process.env, CHATZY_DISABLE_DOTENV: '1', ...overrides },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  return {
    accepted: res.status === 0,
    status: res.status,
    stderr: res.stderr,
    data: res.status === 0 ? JSON.parse(res.stdout) : null
  };
}

function makeTempPreload(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-step18-preload-'));
  const file = path.join(dir, 'preload.mjs');
  fs.writeFileSync(file, source, 'utf8');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return pathToFileURL(file).href;
}

async function waitForListeningUrl(child) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for listening URL. stdout=${stdout} stderr=${stderr}`));
    }, 6000);
    child.stdout.on('data', chunk => {
      stdout += chunk.toString();
      if (stdout.length > 8192) {
        clearTimeout(timer);
        return reject(new Error('Startup stdout exceeded bound.'));
      }
      const m = /chatZy API listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolve({ url: m[1], stdout });
      }
    });
    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Server exited prematurely (${code}): ${stderr}`));
    });
  });
}

async function httpJson(url, { method = 'GET', token = null, body = undefined, origin = 'http://localhost:5173', headers = {} } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(origin !== null ? { Origin: origin } : {}),
      ...(token ? { Cookie: `chatzy_session=${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(4000)
  });
  const text = await res.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch {}
  return {
    status: res.status,
    body: parsed,
    headers: res.headers,
    cookie: res.headers.get('set-cookie')
  };
}

test('Step 1.8 Config: validates production/feature flags cleanly while preserving disabled-by-default behavior', () => {
  const def = runConfigProbe();
  assert.equal(def.accepted, true);
  assert.deepEqual(def.data.serialized.matchmaking, {
    enabled: false,
    deploymentId: null,
    adminUserIds: []
  });
  assert.equal(def.data.serialized.shutdownTimeoutMs, 5000);
  assert.equal(def.data.serialized.port, 4000);
  assert.equal(def.data.serialized.db.port, 4000);

  const deployId = fid(50);
  const adminA = fid(3);
  const cursorSecret = randomBytes(24).toString('hex');
  const enabledProd = runConfigProbe({
    NODE_ENV: 'production',
    HOST: '0.0.0.0',
    DB_SSL: 'true',
    DEV_PRINT_OTP: 'true',
    MATCHMAKING_ENABLED: 'true',
    MATCHMAKING_DEPLOYMENT_ID: deployId,
    SAFETY_ADMIN_USER_IDS: `${adminA},${adminA}`,
    MATCHMAKING_SHUTDOWN_TIMEOUT_MS: '8000',
    MATCHMAKING_CURSOR_SECRET: cursorSecret,
    PORT: '4100',
    DB_PORT: '4001'
  });
  assert.equal(enabledProd.accepted, true, enabledProd.stderr);
  assert.deepEqual(enabledProd.data.serialized.matchmaking, {
    enabled: true,
    deploymentId: deployId,
    adminUserIds: [adminA]
  });
  assert.equal(enabledProd.data.serialized.devPrintOtp, false);
  assert.equal(enabledProd.data.serialized.shutdownTimeoutMs, 8000);
  assert.equal(enabledProd.data.serialized.port, 4100);
  assert.equal(enabledProd.data.serialized.db.port, 4001);
  assert.equal(enabledProd.data.hasCursorSecret, true);
  // Ensure optional secrets never leak into JSON serialization.
  assert.equal(JSON.stringify(enabledProd.data.serialized).includes(cursorSecret), false);
  assert.equal(enabledProd.data.hasSsl, true);

  // Incomplete or malformed configuration must fail closed.
  const invalidCases = [
    { MATCHMAKING_ENABLED: 'true', MATCHMAKING_DEPLOYMENT_ID: '' },
    { MATCHMAKING_ENABLED: 'true', MATCHMAKING_DEPLOYMENT_ID: 'not-a-uuid' },
    { MATCHMAKING_ENABLED: 'true', MATCHMAKING_DEPLOYMENT_ID: deployId, SAFETY_ADMIN_USER_IDS: 'not-a-uuid' },
    { MATCHMAKING_ENABLED: 'true', MATCHMAKING_DEPLOYMENT_ID: deployId, NODE_ENV: 'production', DB_SSL: 'false' },
    { PORT: 'abc' },
    { PORT: '-1' },
    { PORT: '65536' },
    { DB_PORT: '0' },
    { DB_PORT: '70000' },
    { DB_PORT: 'bad' },
    { MATCHMAKING_SHUTDOWN_TIMEOUT_MS: '0' },
    { MATCHMAKING_SHUTDOWN_TIMEOUT_MS: '60001' },
    { MATCHMAKING_SHUTDOWN_TIMEOUT_MS: 'fast' },
    { MATCHMAKING_CURSOR_SECRET: 'too-short' },
    { MATCHMAKING_CURSOR_SECRET: process.env.JWT_SECRET },
    { MATCHMAKING_CURSOR_SECRET: process.env.OTP_HMAC_KEY },
    { TRUST_PROXY_HOPS: '0x1' },
    { TRUST_PROXY_HOPS: '1e0' },
    { ALLOWED_COLLEGE_DOMAINS: 'bad domain.test' }
  ];
  for (const overrides of invalidCases) {
    assert.equal(
      runConfigProbe(overrides).accepted,
      false,
      `Expected config rejection for overrides ${JSON.stringify(Object.keys(overrides))}`
    );
  }
});

test('Step 1.8 Startup Failure (server.js subprocess): missing matchmaking schema fails safely, closes pool, and exits non-zero', async t => {
  const preload = makeTempPreload(t, `
    process.env.CHATZY_DISABLE_DOTENV = '1';
    const desiredPort = process.env.PORT || '0';
    await import(${JSON.stringify(unitEnvUrl)});
    process.env.PORT = desiredPort;
    const { pool } = await import(${JSON.stringify(dbModuleUrl)});
    const { createIntegratedPool } = await import(${JSON.stringify(integratedHelperUrl)});
    const origEnd = pool.end.bind(pool);
    const db = createIntegratedPool({ includeMatchmakingTables: false });
    Object.assign(pool, db.pool, {
      async end() {
        await db.pool.end();
        return origEnd();
      }
    });
    process.on('exit', () => {
      process.stdout.write('PRELOAD_EXIT:' + JSON.stringify({ endCalls: db.stats.endCalls, ended: db.stats.ended }) + '\\n');
    });
  `);

  const child = fork(serverEntry, [], {
    cwd: backendRoot,
    execArgv: ['--import', preload],
    env: {
      ...process.env,
      PORT: '0',
      MATCHMAKING_ENABLED: 'true',
      MATCHMAKING_DEPLOYMENT_ID: fid(50),
      SAFETY_ADMIN_USER_IDS: fid(3)
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
  assert.equal(stdout.includes('chatZy API listening'), false);
  assert.match(stderr, /Server startup failed: MATCHMAKING_SCHEMA_MISSING/);
  const marker = /PRELOAD_EXIT:(\{[^\n]+\})/.exec(stdout);
  assert.ok(marker, 'expected pool teardown telemetry on startup failure');
  const stats = JSON.parse(marker[1]);
  assert.equal(stats.ended, true);
  assert.equal(stats.endCalls, 1);

  // Also verify database-unreachable startup failure closes pool safely without listening.
  const preloadDown = makeTempPreload(t, `
    process.env.CHATZY_DISABLE_DOTENV = '1';
    const desiredPort = process.env.PORT || '0';
    await import(${JSON.stringify(unitEnvUrl)});
    process.env.PORT = desiredPort;
    const { pool } = await import(${JSON.stringify(dbModuleUrl)});
    const origEnd = pool.end.bind(pool);
    let endCalls = 0;
    Object.assign(pool, {
      async getConnection() {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
      async query() {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
      async execute() {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
      async end() {
        endCalls++;
        return origEnd();
      }
    });
    process.on('exit', () => {
      process.stdout.write('DOWN_EXIT:' + JSON.stringify({ endCalls }) + '\\n');
    });
  `);

  const childDown = fork(serverEntry, [], {
    cwd: backendRoot,
    execArgv: ['--import', preloadDown],
    env: {
      ...process.env,
      PORT: '0',
      MATCHMAKING_ENABLED: 'true',
      MATCHMAKING_DEPLOYMENT_ID: fid(50),
      SAFETY_ADMIN_USER_IDS: ''
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  let outDown = '';
  let errDown = '';
  childDown.stdout.on('data', c => { outDown += c.toString(); });
  childDown.stderr.on('data', c => { errDown += c.toString(); });
  const [downCode] = await once(childDown, 'exit');
  assert.equal(downCode, 1);
  assert.equal(outDown.includes('chatZy API listening'), false);
  assert.match(errDown, /Server startup failed: ECONNREFUSED/);
  const downMarker = /DOWN_EXIT:(\{[^\n]+\})/.exec(outDown);
  assert.ok(downMarker);
  assert.deepEqual(JSON.parse(downMarker[1]), { endCalls: 1 });
});

test('Step 1.8 Disabled Startup (server.js subprocess): preserves Phase 0 mode and handles SIGTERM cleanly', async t => {
  const preload = makeTempPreload(t, `
    process.env.CHATZY_DISABLE_DOTENV = '1';
    const desiredPort = process.env.PORT || '0';
    await import(${JSON.stringify(unitEnvUrl)});
    process.env.PORT = desiredPort;
    const { pool } = await import(${JSON.stringify(dbModuleUrl)});
    const { createIntegratedPool, fid, tokenFor } = await import(${JSON.stringify(integratedHelperUrl)});
    const origEnd = pool.end.bind(pool);
    const db = createIntegratedPool({ includeMatchmakingTables: false });
    Object.assign(pool, db.pool, {
      async end() {
        await db.pool.end();
        return origEnd();
      }
    });
    process.on('message', msg => {
      if (msg === 'sigterm') {
        process.disconnect?.();
        process.emit('SIGTERM');
      }
      if (msg === 'snapshot') {
        process.send?.({
          token: tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' }),
          endCalls: db.stats.endCalls,
          directQueries: db.stats.directQueries,
          admittedQueries: db.stats.admittedQueries
        });
      }
    });
    process.on('exit', () => {
      process.stdout.write('DISABLED_EXIT:' + JSON.stringify({ endCalls: db.stats.endCalls, ended: db.stats.ended }) + '\\n');
    });
  `);

  const child = fork(serverEntry, [], {
    cwd: backendRoot,
    execArgv: ['--import', preload],
    env: {
      ...process.env,
      PORT: '0',
      MATCHMAKING_ENABLED: 'false',
      MATCHMAKING_DEPLOYMENT_ID: '',
      SAFETY_ADMIN_USER_IDS: ''
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });

  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  let fullStdout = '';
  child.stdout.on('data', chunk => { fullStdout += chunk.toString(); });
  const { url } = await waitForListeningUrl(child);

  const health = await httpJson(`${url}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { ok: true, service: 'chatzy-api' });
  assert.equal((await httpJson(`${url}/api/admin/safety/reports`)).status, 404);

  const snapP = once(child, 'message');
  child.send('snapshot');
  const [snap] = await snapP;
  assert.equal(snap.admittedQueries.length, 0);
  assert.equal((await httpJson(`${url}/api/auth/me`, { token: snap.token })).status, 200);

  const snapAfterP = once(child, 'message');
  child.send('snapshot');
  const [snapAfter] = await snapAfterP;
  assert.ok(snapAfter.admittedQueries.length > snap.admittedQueries.length, 'Disabled Phase 0 HTTP requests must route through DatabaseAdmission');
  assert.equal(snapAfter.directQueries.length, snap.directQueries.length, 'Disabled HTTP requests must never bypass DatabaseAdmission onto raw pool');

  const exited = once(child, 'exit');
  child.send('sigterm');
  const [code] = await exited;
  assert.equal(code, 0, stderr);
  assert.equal(stderr.trim(), '');
  const marker = /DISABLED_EXIT:(\{[^\n]+\})/.exec(fullStdout);
  assert.ok(marker);
  assert.deepEqual(JSON.parse(marker[1]), { endCalls: 1, ended: true });
});

test('Step 1.8 Enabled Server (server.js subprocess): mounts matchmaking, /api/admin/safety authz, DatabaseAdmission auth, and deduplicates SIGTERM/SIGINT drain', async t => {
  const preload = makeTempPreload(t, `
    process.env.CHATZY_DISABLE_DOTENV = '1';
    const desiredPort = process.env.PORT || '0';
    await import(${JSON.stringify(unitEnvUrl)});
    process.env.PORT = desiredPort;
    const { randomUUID } = await import('node:crypto');
    const { pool } = await import(${JSON.stringify(dbModuleUrl)});
    const { createIntegratedPool, fid, tokenFor } = await import(${JSON.stringify(integratedHelperUrl)});
    const origEnd = pool.end.bind(pool);
    const db = createIntegratedPool({ includeMatchmakingTables: true });
    Object.assign(pool, db.pool, {
      async end() {
        await db.pool.end();
        return origEnd();
      }
    });
    const matchObj = db.match({ id: fid(901), scope: fid(50), epoch: fid(49), status: 'ENDED', publication: 'PUBLISHED', endedAt: db.state.now - 1000, users: [fid(1), fid(2)] });
    const reportRow = {
      id: fid(910),
      match_id: matchObj.id,
      reporter_id: fid(1),
      subject_id: fid(2),
      category: 'harassment',
      created_at: db.state.now - 500,
      status: 'OPEN',
      reviewed_at: null,
      reviewed_by: null,
      resolution: null,
      review_version: 0,
      last_review_key: null
    };
    db.data.reports.set(reportRow.id, reportRow);
    process.on('message', msg => {
      if (msg === 'info') {
        process.send?.({
          adminToken: tokenFor(fid(3), { jwtid: fid(1003), expiresIn: '2h' }),
          ordinaryToken: tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' }),
          partnerToken: tokenFor(fid(2), { jwtid: fid(1002), expiresIn: '2h' }),
          reportId: reportRow.id,
          user1: db.data.users.get(fid(1))
        });
      }
      if (msg === 'metrics') {
        process.send?.({
          directQueries: db.stats.directQueries.length,
          admittedQueries: db.stats.admittedQueries.length,
          peakConn: db.stats.peak,
          heldConn: db.stats.held,
          endCalls: db.stats.endCalls
        });
      }
      if (msg === 'duplicate-signals') {
        process.disconnect?.();
        process.emit('SIGTERM');
        process.emit('SIGTERM');
        process.emit('SIGINT');
      }
    });
    process.on('exit', () => {
      process.stdout.write('ENABLED_EXIT:' + JSON.stringify({ endCalls: db.stats.endCalls, ended: db.stats.ended, held: db.stats.held }) + '\\n');
    });
  `);

  const child = fork(serverEntry, [], {
    cwd: backendRoot,
    execArgv: ['--import', preload],
    env: {
      ...process.env,
      PORT: '0',
      MATCHMAKING_ENABLED: 'true',
      MATCHMAKING_DEPLOYMENT_ID: fid(50),
      SAFETY_ADMIN_USER_IDS: fid(3),
      MATCHMAKING_SHUTDOWN_TIMEOUT_MS: '3000'
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });

  let stdout = '';
  let stderr = '';
  let otpCaptured = null;
  child.stdout.on('data', chunk => {
    const s = chunk.toString();
    stdout += s;
    const m = /\[DEVELOPMENT OTP\].* (\d{6})/.exec(s);
    if (m) otpCaptured = m[1];
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
  });

  const { url } = await waitForListeningUrl(child);
  const infoP = once(child, 'message');
  child.send('info');
  const [info] = await infoP;

  // 1. Health endpoint reflects READY availability.
  const health = await httpJson(`${url}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { ok: true, service: 'chatzy-api', availability: 'READY' });

  // 2. /api/admin/safety/* enforces fail-closed authentication, origin, and admin allowlist.
  assert.equal((await httpJson(`${url}/api/admin/safety/reports`)).status, 401);
  assert.equal((await httpJson(`${url}/api/admin/safety/reports`, { token: info.ordinaryToken })).status, 403);
  assert.equal((await httpJson(`${url}/api/admin/safety/reports`, { token: info.adminToken, origin: 'https://evil.example' })).status, 403);
  const listed = await httpJson(`${url}/api/admin/safety/reports`, { token: info.adminToken });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.code, 'REPORTS_LISTED');
  assert.equal(listed.body.reports.length, 1);

  const ordReview = await httpJson(`${url}/api/admin/safety/reports/${info.reportId}/review`, {
    method: 'POST',
    token: info.ordinaryToken,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  assert.equal(ordReview.status, 403);

  const adminReview = await httpJson(`${url}/api/admin/safety/reports/${info.reportId}/review`, {
    method: 'POST',
    token: info.adminToken,
    body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
  });
  assert.equal(adminReview.status, 200);
  assert.equal(adminReview.body.code, 'REVIEW_APPLIED');

  // 3. /api/auth routes operate cleanly through DatabaseAdmission (zero direct pool bypass).
  const reqOtp = await httpJson(`${url}/api/auth/request-otp`, {
    method: 'POST',
    body: { email: info.user1.email, displayName: info.user1.display_name, adultAttested: true }
  });
  assert.equal(reqOtp.status, 200);
  for (let i = 0; i < 40 && !otpCaptured; i++) await turn();
  assert.ok(otpCaptured, 'expected dev OTP log');
  const verifyOtp = await httpJson(`${url}/api/auth/verify-otp`, {
    method: 'POST',
    body: { email: info.user1.email, code: otpCaptured }
  });
  assert.equal(verifyOtp.status, 200);
  const sessionCookie = decodeURIComponent(verifyOtp.cookie.split(';')[0].slice('chatzy_session='.length));
  assert.equal((await httpJson(`${url}/api/auth/me`, { token: sessionCookie })).status, 200);

  const mP = once(child, 'message');
  child.send('metrics');
  const [metrics] = await mP;
  assert.equal(metrics.directQueries, 0, 'Enabled runtime must route all queries through DatabaseAdmission');
  assert.ok(metrics.admittedQueries > 0);
  assert.ok(metrics.peakConn <= 8);

  // 4. Socket.IO matchmaking gateway connects, joins, and cleanly disconnects on repeated shutdown signals.
  const sock = clientIO(url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    autoConnect: false,
    timeout: 3000,
    extraHeaders: { Origin: 'http://localhost:5173', Cookie: `chatzy_session=${sessionCookie}` }
  });
  const sockPackets = [];
  sock.onAny((ev, payload) => sockPackets.push({ ev, payload }));
  const initialState = await new Promise((resolve, reject) => {
    sock.once('match:state', resolve);
    sock.once('connect_error', reject);
    sock.connect();
  });
  assert.equal(initialState.snapshot.availability, 'READY');
  const joinAck = await sock.timeout(3000).emitWithAck('match:join', {
    requestId: randomUUID(),
    epoch: initialState.snapshot.epoch,
    knownRevision: initialState.snapshot.revision
  });
  assert.equal(joinAck.code, 'JOINED');

  const sockClosed = once(sock, 'disconnect');
  const childExited = once(child, 'exit');
  child.send('duplicate-signals');

  await sockClosed;
  const [exitCode] = await childExited;
  assert.equal(exitCode, 0, stderr);
  assert.equal(stderr.trim(), '');
  const endMarker = /ENABLED_EXIT:(\{[^\n]+\})/.exec(stdout);
  assert.ok(endMarker);
  assert.deepEqual(JSON.parse(endMarker[1]), { endCalls: 1, ended: true, held: 0 });
});

test('Step 1.8 Lifecycle: coalesces duplicate start(), cleans early failures, refuses post-shutdown start(), and deduplicates signals', async t => {
  assert.throws(() => createServerLifecycle({ config: null, pool: null }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });

  // 1. Concurrent start() and repeat start() initialize runtime strictly once.
  const db1 = createIntegratedPool({ includeMatchmakingTables: true });
  const fakeProcess = new EventEmitter();
  const baseConfig = {
    ...config,
    port: 0,
    shutdownTimeoutMs: 500,
    matchmaking: { enabled: true, deploymentId: fid(50), adminUserIds: [fid(3)] }
  };
  let buildCount = 0;
  const { createMatchmakingRuntime } = await import('../src/matchmaking/runtime.js');
  const lc = createServerLifecycle({
    config: baseConfig,
    pool: db1.pool,
    processTarget: fakeProcess,
    exitOnFailure: false,
    logger: { info: () => {}, error: () => {} },
    createRuntime: opts => {
      buildCount++;
      return createMatchmakingRuntime(opts);
    }
  });
  t.after(async () => { await lc.shutdown().catch(() => {}); });

  const [r1, r2, r3] = await Promise.all([lc.start(), lc.start(), lc.start()]);
  const r4 = await lc.start();
  assert.equal(buildCount, 1);
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1, r3);
  assert.deepEqual(r1, r4);
  assert.equal(r1.enabled, true);
  assert.equal(r1.availability, 'READY');
  assert.equal(lc.state().signalsAttached, 2);

  // Repeated signals coalesce onto one shutdown receipt and detach all signal listeners.
  const s1 = lc.handleSignal('SIGTERM');
  const s2 = lc.handleSignal('SIGINT');
  const s3 = lc.handleSignal('SIGTERM');
  assert.equal(s1, s2);
  assert.equal(s1, s3);
  const shutReceipt = await s1;
  assert.equal(shutReceipt.drained, true);
  assert.equal(shutReceipt.poolClosed, true);
  assert.equal(db1.stats.endCalls, 1);
  assert.equal(lc.state().signalsAttached, 0);

  await assert.rejects(lc.start(), { code: 'SERVICE_UNAVAILABLE' });
  assert.equal(buildCount, 1);

  // 2. Synchronous createRuntime() failure closes pool, detaches signals, logs sanitized code, sets exitCode = 1.
  const dbFail = createIntegratedPool({ includeMatchmakingTables: true });
  const procFail = new EventEmitter();
  const errors = [];
  const lcFail = createServerLifecycle({
    config: baseConfig,
    pool: dbFail.pool,
    processTarget: procFail,
    logger: { info: () => {}, error: (...args) => errors.push(args.join(' ')) },
    createRuntime: () => {
      const err = new Error('secret-db-password-must-not-leak');
      err.code = 'RUNTIME_INIT_FAILED';
      throw err;
    }
  });
  await assert.rejects(lcFail.start(), { code: 'RUNTIME_INIT_FAILED' });
  await assert.rejects(lcFail.start(), { code: 'SERVICE_UNAVAILABLE' });
  assert.equal(dbFail.stats.endCalls, 1);
  assert.equal(dbFail.stats.ended, true);
  assert.equal(procFail.exitCode, 1);
  assert.equal(lcFail.state().signalsAttached, 0);
  assert.deepEqual(errors, ['Server startup failed: RUNTIME_INIT_FAILED']);
});

test('Step 1.8 Drain & Admission: stops accepting new requests during draining while preserving bounded DatabaseAdmission limits', async t => {
  const db = createIntegratedPool({ includeMatchmakingTables: true });
  const fakeProcess = new EventEmitter();
  const forceCallbacks = [];
  const errorLogs = [];
  const lc = createServerLifecycle({
    config: {
      ...config,
      port: 0,
      shutdownTimeoutMs: 60,
      matchmaking: { enabled: true, deploymentId: fid(50), adminUserIds: [fid(3)] }
    },
    pool: db.pool,
    processTarget: fakeProcess,
    logger: { info: () => {}, error: (...args) => errorLogs.push(args.join(' ')) },
    onForceExitTimeout: receipt => forceCallbacks.push(receipt)
  });

  await lc.start();
  const rt = lc.runtime();
  const baseUrl = `http://127.0.0.1:${rt.httpServer.address().port}`;
  const tok1 = tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' });

  // Verify DatabaseAdmission exact defaults remain untouched.
  const admSnapshot = [...rt.admission.lanes.entries()].map(([k, v]) => [k, { slots: v.slots, queue: v.queue, wait: v.wait }]);
  assert.deepEqual(admSnapshot, [
    ['authentication', { slots: 2, queue: 32, wait: 250 }],
    ['foreground', { slots: 2, queue: 32, wait: 250 }],
    ['background', { slots: 2, queue: 16, wait: 250 }],
    ['critical-interactive', { slots: 1, queue: 32, wait: 1000 }],
    ['critical-maintenance', { slots: 1, queue: 32, wait: 1000 }]
  ]);
  assert.equal(rt.admission.connectionTimeoutMs, 3000);
  assert.equal(DatabaseAdmission.name, 'DatabaseAdmission');

  // Saturate authentication lane (2 slots + 32 queue); 35th caller must reject immediately with BUSY (no unbounded queue).
  const releaseAuth = [deferred(), deferred()];
  const heldLeases = releaseAuth.map(d =>
    rt.repository.withDeadline({}, () => rt.admission.run('authentication', () => d.promise))
  );
  await turn();

  const slowTimers = { setTimeout: () => 1, clearTimeout: () => {} };
  const dummyAdm = new DatabaseAdmission(db.pool, { timers: slowTimers });
  const dummyActive = [deferred(), deferred()];
  const pActive = dummyActive.map(d => dummyAdm.run('authentication', () => d.promise));
  await turn();
  const queued = [];
  for (let i = 0; i < 32; i++) {
    queued.push(dummyAdm.acquire('authentication'));
  }
  await assert.rejects(dummyAdm.acquire('authentication'), { code: 'BUSY', status: 503 });
  for (const d of dummyActive) d.resolve();
  await Promise.all(queued.map(p => p.then(release => release())));
  await Promise.all(pActive);

  // Critical-interactive logout still succeeds even while authentication slots are saturated!
  const logoutWhileAuthFull = await httpJson(`${baseUrl}/api/auth/logout`, { method: 'POST', token: tok1 });
  assert.equal(logoutWhileAuthFull.status, 200);
  for (const d of releaseAuth) d.resolve();
  await Promise.all(heldLeases);

  // Hold one live connection via session gate so graceful shutdown can verify active drain vs timeout handling.
  const holdAuth = deferred();
  const enteredAuth = deferred();
  db.hooks.set('session:read', async () => {
    enteredAuth.resolve();
    await holdAuth.promise;
  });
  const tok2 = tokenFor(fid(2), { jwtid: fid(1002), expiresIn: '2h' });
  const inFlightMe = httpJson(`${baseUrl}/api/auth/me`, { token: tok2 }).catch(err => ({ error: err }));
  await enteredAuth.promise;

  // First shutdown attempt with short timeout reports non-drained, preserves pool, runs force callback once.
  const sigPromise = lc.handleSignal('SIGTERM');
  const dupSig = lc.handleSignal('SIGINT');
  assert.equal(sigPromise, dupSig);

  // Health reports DRAINING while draining is in progress.
  const drainHealth = await httpJson(`${baseUrl}/api/health`).catch(() => null);
  if (drainHealth) {
    assert.equal(drainHealth.status, 200);
    assert.equal(drainHealth.body.availability, 'DRAINING');
  }

  const timedOutReceipt = await sigPromise;
  assert.equal(timedOutReceipt.drained, false);
  assert.equal(timedOutReceipt.timedOut, true);
  assert.equal(timedOutReceipt.poolClosed, false);
  assert.equal(db.stats.endCalls, 0);
  assert.equal(fakeProcess.exitCode, 1);
  assert.equal(forceCallbacks.length, 1);
  assert.deepEqual(errorLogs, ['Graceful shutdown incomplete: SHUTDOWN_TIMEOUT']);

  // Release the hung DB operation, then verify final clean retry drains IO, HTTP, and closes pool once.
  db.hooks.delete('session:read');
  holdAuth.resolve();
  await inFlightMe;

  const retryShut = await lc.shutdown({ timeoutMs: 2000 });
  assert.equal(retryShut.drained, true);
  assert.equal(retryShut.poolClosed, true);
  assert.equal(db.stats.endCalls, 1);
  assert.equal(db.stats.held, 0);
});

test('Step 1.8 Keep-Alive Drain Rejection: rejects new HTTP requests with 503 and refuses Socket.IO handshakes once draining starts', async t => {
  const { connect: netConnect } = await import('node:net');
  const db = createIntegratedPool({ includeMatchmakingTables: true });
  const { createMatchmakingRuntime } = await import('../src/matchmaking/runtime.js');
  const lc = createServerLifecycle({
    config: {
      ...config,
      port: 0,
      shutdownTimeoutMs: 3000,
      matchmaking: { enabled: true, deploymentId: fid(50), adminUserIds: [fid(3)] }
    },
    pool: db.pool,
    signals: [],
    exitOnFailure: false,
    logger: { info: () => {}, error: () => {} },
    createRuntime: createMatchmakingRuntime
  });
  await lc.start();
  const rt = lc.runtime();
  const port = rt.httpServer.address().port;
  const tok1 = tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' });
  const tok2 = tokenFor(fid(2), { jwtid: fid(1002), expiresIn: '2h' });

  const dbEntered = deferred();
  const dbRelease = deferred();
  db.hooks.set('session:read', async () => {
    dbEntered.resolve();
    await dbRelease.promise;
  });

  const holdReqEntered = [deferred(), deferred()];
  const holdReqRelease = [deferred(), deferred()];
  let holdIdx = 0;
  const origHandlers = rt.httpServer.listeners('request').slice();
  rt.httpServer.removeAllListeners('request');
  rt.httpServer.on('request', (req, res) => {
    if (req.url === '/hold-slot') {
      const idx = holdIdx++;
      holdReqEntered[idx].resolve();
      holdReqRelease[idx].promise.then(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }
    for (const h of origHandlers) h.call(rt.httpServer, req, res);
  });

  const sockets = [];
  t.after(async () => {
    db.hooks.delete('session:read');
    dbRelease.resolve();
    for (const d of holdReqRelease) d.resolve();
    for (const s of sockets) s.destroy();
    await lc.shutdown().catch(() => {});
  });

  // Keep two active HTTP connections open (so shutdown waits inside settlement/httpServer.close without closing idle sockets)
  const dbInFlight = httpJson(`http://127.0.0.1:${port}/api/auth/me`, { token: tok2 }).catch(err => ({ error: err }));
  await dbEntered.promise;

  let rawA, rawB;
  const rawAP = new Promise((resolve, reject) => {
    const s = netConnect(port, '127.0.0.1'); sockets.push(s); rawA = s;
    let buf = ''; s.on('data', d => { buf += d.toString(); }); s.on('error', reject); s.on('end', () => resolve(buf));
    s.once('connect', () => s.write(`GET /hold-slot HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`));
  });
  const rawBP = new Promise((resolve, reject) => {
    const s = netConnect(port, '127.0.0.1'); sockets.push(s); rawB = s;
    let buf = ''; s.on('data', d => { buf += d.toString(); }); s.on('error', reject); s.on('end', () => resolve(buf));
    s.once('connect', () => s.write(`GET /hold-slot HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`));
  });
  await Promise.all([holdReqEntered[0].promise, holdReqEntered[1].promise]);

  // Trigger shutdown: draining becomes true immediately while active DB/HTTP work is still finishing.
  const shuttingDown = lc.shutdown({ timeoutMs: 3000 });

  // Pipeline second requests on already-open non-idle sockets and attempt a brand-new Socket.IO handshake.
  rawA.write(`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
  rawB.write(`GET /api/auth/me HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: chatzy_session=${tok1}\r\n\r\n`);

  const blockedSock = clientIO(`http://127.0.0.1:${port}`, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    timeout: 500,
    extraHeaders: { Origin: 'http://localhost:5173', Cookie: `chatzy_session=${tok1}` }
  });
  const sockOutcome = await new Promise(resolve => {
    blockedSock.once('authenticated', () => resolve('unexpected-auth'));
    blockedSock.once('match:state', () => resolve('unexpected-state'));
    blockedSock.once('connect_error', err => resolve(err.message));
  });
  blockedSock.disconnect();
  assert.notEqual(sockOutcome, 'unexpected-auth');
  assert.notEqual(sockOutcome, 'unexpected-state');

  db.hooks.delete('session:read');
  dbRelease.resolve();
  for (const d of holdReqRelease) d.resolve();
  const [, rawOutA, rawOutB] = await Promise.all([dbInFlight, rawAP, rawBP]);

  assert.match(rawOutA, /HTTP\/1\.1 200 OK/);
  assert.match(rawOutA, /"availability":"DRAINING"/);
  assert.match(rawOutB, /HTTP\/1\.1 503 Service Unavailable/);
  assert.match(rawOutB, /Connection: close/i);
  assert.match(rawOutB, /"error":"Server shutting down"/);

  const doneReceipt = await shuttingDown;
  assert.equal(doneReceipt.drained, true);
  assert.equal(doneReceipt.poolClosed, true);
});

test('Step 1.8 Audit (server.js subprocess): timed-out SIGTERM drain forces exit non-zero without hanging indefinitely', async t => {
  const preload = makeTempPreload(t, `
    process.env.CHATZY_DISABLE_DOTENV = '1';
    const desiredPort = process.env.PORT || '0';
    await import(${JSON.stringify(unitEnvUrl)});
    process.env.PORT = desiredPort;
    const { pool } = await import(${JSON.stringify(dbModuleUrl)});
    const { createIntegratedPool, fid, tokenFor } = await import(${JSON.stringify(integratedHelperUrl)});
    const origEnd = pool.end.bind(pool);
    const db = createIntegratedPool({ includeMatchmakingTables: true });
    db.hooks.set('session:read', async () => await new Promise(() => {}));
    Object.assign(pool, db.pool, {
      async end() {
        await db.pool.end();
        return origEnd();
      }
    });
    process.on('message', msg => {
      if (msg === 'info') {
        process.send?.({ token: tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' }) });
      }
      if (msg === 'sigterm') {
        process.disconnect?.();
        process.emit('SIGTERM');
        process.emit('SIGINT');
      }
    });
  `);

  const child = fork(serverEntry, [], {
    cwd: backendRoot,
    execArgv: ['--import', preload],
    env: {
      ...process.env,
      PORT: '0',
      MATCHMAKING_ENABLED: 'true',
      MATCHMAKING_DEPLOYMENT_ID: fid(50),
      SAFETY_ADMIN_USER_IDS: '',
      MATCHMAKING_SHUTDOWN_TIMEOUT_MS: '80'
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  t.after(() => { if (child.exitCode === null) child.kill(); });

  const { url } = await waitForListeningUrl(child);
  const infoP = once(child, 'message');
  child.send('info');
  const [info] = await infoP;

  // Start an intentionally stuck DB-backed request before sending SIGTERM/SIGINT.
  const stuckReq = httpJson(`${url}/api/auth/me`, { token: info.token }).catch(err => ({ error: err }));
  await new Promise(resolve => setTimeout(resolve, 60));

  const exited = Promise.race([
    once(child, 'exit').then(([code]) => ({ timedOut: false, code })),
    new Promise(resolve => setTimeout(() => resolve({ timedOut: true, code: null }), 3000))
  ]);
  child.send('sigterm');

  const outcome = await exited;
  await stuckReq;
  assert.equal(outcome.timedOut, false, 'server.js must not hang past shutdown timeout');
  assert.equal(outcome.code, 1);
  assert.match(stderr, /Graceful shutdown incomplete: SHUTDOWN_TIMEOUT/);
});

test('Stage 1 Readiness (disabled mode): /api/ready distinguishes startup, normal, startup-failure, and draining while preserving /api/health', async t => {
  const db = createIntegratedPool({ includeMatchmakingTables: false });
  const { createMatchmakingRuntime } = await import('../src/matchmaking/runtime.js');
  const rt = createMatchmakingRuntime({
    enabled: false,
    pool: db.pool,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.ac.in'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey
  });
  t.after(() => rt.shutdown().catch(() => {}));

  // 1. Before start() completes (startup state): listen directly on underlying server to test pre-start readiness.
  await new Promise(resolve => rt.httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${rt.httpServer.address().port}`;
  const startupReady = await httpJson(`${baseUrl}/api/ready`);
  assert.equal(startupReady.status, 503);
  assert.equal(startupReady.headers.get('cache-control'), 'no-store');
  assert.deepEqual(startupReady.body, { ok: false, ready: false, status: 'STARTING' });
  const startupHealth = await httpJson(`${baseUrl}/api/health`);
  assert.equal(startupHealth.status, 200);
  assert.deepEqual(startupHealth.body, { ok: true, service: 'chatzy-api' });

  // 2. Normal operation (disabled runtime): /api/ready returns 200 with zero DB queries even past 150-req rate limit.
  const started = await rt.start({ listen: false });
  assert.equal(started.ready, true);
  const directBefore = db.stats.directQueries.length;
  const admittedBefore = db.stats.admittedQueries.length;
  for (let i = 0; i < 160; i++) {
    const okReady = await httpJson(`${baseUrl}/api/ready`);
    assert.equal(okReady.status, 200);
    assert.deepEqual(okReady.body, { ok: true, ready: true, status: 'DISABLED' });
  }
  assert.equal(db.stats.directQueries.length, directBefore);
  assert.equal(db.stats.admittedQueries.length, admittedBefore);

  // 3. Draining and CLOSED state: /api/ready immediately returns 503 with Connection: close while draining, then CLOSED.
  const shutPromise = rt.shutdown({ timeoutMs: 1000 });
  const drainReady = await httpJson(`${baseUrl}/api/ready`).catch(() => null);
  if (drainReady) {
    assert.equal(drainReady.status, 503);
    assert.equal(drainReady.body.ready, false);
    assert.ok(['DRAINING', 'CLOSED'].includes(drainReady.body.status));
  }
  await shutPromise;
  await new Promise(resolve => rt.httpServer.listen(0, '127.0.0.1', resolve));
  const closedUrl = `http://127.0.0.1:${rt.httpServer.address().port}`;
  const closedReady = await httpJson(`${closedUrl}/api/ready`);
  assert.equal(closedReady.status, 503);
  assert.deepEqual(closedReady.body, { ok: false, ready: false, status: 'CLOSED' });
  await new Promise(resolve => rt.httpServer.close(resolve));

  // 4. Startup failure runtime returns 503 UNAVAILABLE cleanly without leaking secrets/diagnostics.
  const dbFail = createIntegratedPool({ includeMatchmakingTables: false });
  const failPool = {
    ...dbFail.pool,
    async query(sql, values) {
      if (String(sql).includes('SELECT 1 AS ok')) throw Object.assign(new Error('DB_DOWN_SECRET_TEXT'), { code: 'ECONNREFUSED' });
      return dbFail.pool.query(sql, values);
    }
  };
  const failedRt = createMatchmakingRuntime({
    enabled: false,
    pool: failPool,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.ac.in'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey
  });
  await assert.rejects(failedRt.start({ listen: false }), { code: 'ECONNREFUSED' });
  await new Promise(resolve => failedRt.httpServer.listen(0, '127.0.0.1', resolve));
  const failUrl = `http://127.0.0.1:${failedRt.httpServer.address().port}`;
  const afterFailReady = await httpJson(`${failUrl}/api/ready`);
  assert.equal(afterFailReady.status, 503);
  assert.deepEqual(afterFailReady.body, { ok: false, ready: false, status: 'UNAVAILABLE' });
  assert.equal(JSON.stringify(afterFailReady.body).includes('DB_DOWN_SECRET_TEXT'), false);
  await new Promise(resolve => failedRt.httpServer.close(resolve));
});

test('Stage 1 Readiness (enabled mode): distinguishes startup, RECOVERING, READY, DRAINING, and keeps /api/health compatible & rate-limit exempt', async t => {
  const { connect: netConnect } = await import('node:net');
  const db = createIntegratedPool({ includeMatchmakingTables: true });
  const { createMatchmakingRuntime } = await import('../src/matchmaking/runtime.js');

  // Test 1 & 2: Startup before listen completion AND RECOVERING state (exhausted recovery budget).
  db.match({ id: fid(901), scope: fid(51), epoch: fid(49), status: 'ACTIVE', publication: 'UNPUBLISHED', users: [fid(1), fid(2)] });
  db.match({ id: fid(902), scope: fid(51), epoch: fid(49), status: 'ACTIVE', publication: 'UNPUBLISHED', users: [fid(3), fid(4)] });
  let recoveryGate = deferred();
  const rtRecover = createMatchmakingRuntime({
    enabled: true,
    pool: db.pool,
    deploymentId: fid(51),
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.ac.in'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    recoveryBatchLimit: 1,
    maxRecoveryBatches: 1,
    autoStartEngine: false,
    verifySchema: async () => {
      await recoveryGate.promise;
    }
  });
  t.after(() => rtRecover.shutdown().catch(() => {}));

  const bootInProgress = rtRecover.start({ listen: true, listenBeforeRecovery: true });
  // Poll briefly until listenBeforeRecovery has bound the port while verifySchema is still blocked.
  while (!rtRecover.httpServer.listening) {
    await new Promise(r => setTimeout(r, 10));
  }
  const recUrl = `http://127.0.0.1:${rtRecover.httpServer.address().port}`;
  const midStartupReady = await httpJson(`${recUrl}/api/ready`);
  assert.equal(midStartupReady.status, 503);
  assert.equal(midStartupReady.body.ready, false);

  recoveryGate.resolve();
  const recoverReceipt = await bootInProgress;
  assert.equal(recoverReceipt.ready, false);
  assert.equal(recoverReceipt.availability, 'RECOVERING');

  // While RECOVERING: /api/ready stays 503, while /api/health preserves 200 JSON for browser UI!
  const recReady = await httpJson(`${recUrl}/api/ready`);
  assert.equal(recReady.status, 503);
  assert.deepEqual(recReady.body, { ok: false, ready: false, status: 'RECOVERING' });
  const recHealth = await httpJson(`${recUrl}/api/health`);
  assert.equal(recHealth.status, 200);
  assert.equal(recHealth.body.availability, 'RECOVERING');

  // Test 3 & 4: Normal READY operation, rate-limit exemption (> 150 calls), zero DB queries, and keep-alive DRAINING.
  const dbNormal = createIntegratedPool({ includeMatchmakingTables: true });
  const rtReady = createMatchmakingRuntime({
    enabled: true,
    pool: dbNormal.pool,
    deploymentId: fid(52),
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.ac.in'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    shutdownTimeoutMs: 2000
  });
  t.after(() => rtReady.shutdown().catch(() => {}));
  const okReceipt = await rtReady.start({ listen: true });
  assert.equal(okReceipt.ready, true);
  assert.equal(okReceipt.availability, 'READY');
  const port = rtReady.httpServer.address().port;
  const readyUrl = `http://127.0.0.1:${port}`;

  // Hold two HTTP requests so keep-alive pipelining can test /api/ready and /api/health concurrently during DRAINING.
  const holdEntered = [deferred(), deferred()];
  const holdRelease = [deferred(), deferred()];
  let holdIdx = 0;
  const origListeners = rtReady.httpServer.listeners('request').slice();
  rtReady.httpServer.removeAllListeners('request');
  rtReady.httpServer.on('request', (req, res) => {
    if (req.url === '/hold-ready') {
      const idx = holdIdx++;
      holdEntered[idx].resolve();
      holdRelease[idx].promise.then(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"held":true}');
      });
      return;
    }
    for (const h of origListeners) h.call(rtReady.httpServer, req, res);
  });

  const directBefore = dbNormal.stats.directQueries.length;
  const admittedBefore = dbNormal.stats.admittedQueries.length;
  // Exceed normal /api 150-request limit on /api/ready without hitting 429 or touching DB!
  for (let i = 0; i < 160; i++) {
    const res = await httpJson(`${readyUrl}/api/ready`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, ready: true, status: 'READY' });
  }
  assert.equal(dbNormal.stats.directQueries.length, directBefore);
  assert.equal(dbNormal.stats.admittedQueries.length, admittedBefore);
  assert.equal(dbNormal.stats.held, 0);

  // Pipelined keep-alive check during active draining: /api/ready -> 503 Connection: close, /api/health -> 200 DRAINING.
  const rawSockA = netConnect(port, '127.0.0.1');
  const rawSockB = netConnect(port, '127.0.0.1');
  const sockBufA = new Promise((resolve, reject) => {
    let data = '';
    rawSockA.on('data', c => { data += c.toString(); });
    rawSockA.on('error', reject);
    rawSockA.on('end', () => resolve(data));
    rawSockA.once('connect', () => rawSockA.write('GET /hold-ready HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'));
  });
  const sockBufB = new Promise((resolve, reject) => {
    let data = '';
    rawSockB.on('data', c => { data += c.toString(); });
    rawSockB.on('error', reject);
    rawSockB.on('end', () => resolve(data));
    rawSockB.once('connect', () => rawSockB.write('GET /hold-ready HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'));
  });
  t.after(() => {
    for (const d of holdRelease) d.resolve();
    rawSockA.destroy();
    rawSockB.destroy();
  });
  await Promise.all([holdEntered[0].promise, holdEntered[1].promise]);

  const shutdownP = rtReady.shutdown({ timeoutMs: 2000 });
  rawSockA.write('GET /api/ready HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
  rawSockB.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
  await new Promise(r => setTimeout(r, 40));
  for (const d of holdRelease) d.resolve();

  const [outA, outB] = await Promise.all([sockBufA, sockBufB]);
  await shutdownP;

  assert.match(outA, /HTTP\/1\.1 503 Service Unavailable/);
  assert.match(outA, /Connection: close/i);
  assert.match(outA, /"ready":false/);
  assert.match(outA, /"status":"DRAINING"/);
  assert.match(outB, /HTTP\/1\.1 200 OK/);
  assert.match(outB, /"availability":"DRAINING"/);

  // Test 5: Startup failure in enabled mode returns 503 { ok: false, ready: false, status: 'UNAVAILABLE' }.
  const dbFailEnabled = createIntegratedPool({ includeMatchmakingTables: true });
  const rtFailed = createMatchmakingRuntime({
    enabled: true,
    pool: dbFailEnabled.pool,
    deploymentId: fid(53),
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.ac.in'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    verifySchema: async () => {
      const err = new Error('ENABLED_SCHEMA_SECRET_DETAIL');
      err.code = 'MATCHMAKING_SCHEMA_MISSING';
      throw err;
    }
  });
  await assert.rejects(rtFailed.start({ listen: false }), { code: 'MATCHMAKING_SCHEMA_MISSING' });
  await new Promise(resolve => rtFailed.httpServer.listen(0, '127.0.0.1', resolve));
  const failEnabledUrl = `http://127.0.0.1:${rtFailed.httpServer.address().port}`;
  const failEnabledRes = await httpJson(`${failEnabledUrl}/api/ready`);
  assert.equal(failEnabledRes.status, 503);
  assert.deepEqual(failEnabledRes.body, { ok: false, ready: false, status: 'UNAVAILABLE' });
  assert.equal(JSON.stringify(failEnabledRes.body).includes('ENABLED_SCHEMA_SECRET_DETAIL'), false);
  await new Promise(resolve => rtFailed.httpServer.close(resolve));
});
