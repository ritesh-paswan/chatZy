import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

// Initialize offline unit environment BEFORE importing backend config/runtime.
// Never mutates MATCHMAKING_ENABLED; backend/src/config.js keeps matchmaking.enabled = false.
import '../../../backend/tests/helpers/unit-env.js';
import { config } from '../../../backend/src/config.js';
import { pool as unusedPool } from '../../../backend/src/db.js';
import { createMatchmakingRuntime } from '../../../backend/src/matchmaking/runtime.js';
import { createIntegratedPool, fid, tokenFor } from '../../../backend/tests/helpers/integrated-runtime.js';
import {
  CLIENT_EVENTS,
  acknowledgement,
  outbound,
  safeSnapshot
} from '../../../backend/src/matchmaking/gateway-contract.js';

const backendRequire = createRequire(new URL('../../../backend/package.json', import.meta.url));
const express = backendRequire('express');
const cors = backendRequire('cors');
const cookieParser = backendRequire('cookie-parser');
const { Server: SocketIOServer } = backendRequire('socket.io');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FRONTEND_DIR = path.resolve(__dirname, '../..');
export const SCREENSHOT_DIR = process.env.CHATZY_E2E_SCREENSHOT_DIR
  || path.join(os.tmpdir(), 'chatzy-e2e-screenshots');

const COOKIE_NAME = 'chatzy_session';
export const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;

export { fid, tokenFor };
export const closeUnusedApplicationPool = () => unusedPool.end();

export const e2eUuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export function allocateFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, host, () => {
      const addr = server.address();
      server.close(err => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

export async function waitForHttpReady(url, { timeoutMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(800) });
      if (res.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for Vite server at ${url}`);
}

/**
 * Start an actual Vite dev server bound to 127.0.0.1:<port> with VITE_API_URL
 * pointing exclusively at the isolated E2E backend without editing .env files.
 */
export async function startViteFrontend({ apiUrl, port: requestedPort } = {}) {
  const port = requestedPort ?? (await allocateFreePort('127.0.0.1'));
  const url = `http://127.0.0.1:${port}`;
  const envPath = path.join(FRONTEND_DIR, '.env');
  const envBefore = fs.existsSync(envPath) ? fs.readFileSync(envPath) : null;

  const vite = spawn(
    process.execPath,
    ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: FRONTEND_DIR,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, VITE_API_URL: apiUrl }
    }
  );

  try {
    await waitForHttpReady(url);
    const appSource = await (await fetch(`${url}/src/App.jsx`, { signal: AbortSignal.timeout(3000) })).text();
    if (!appSource.includes(apiUrl)) {
      throw new Error(`Vite frontend did not bind expected VITE_API_URL (${apiUrl}).`);
    }
  } catch (err) {
    if (vite.exitCode === null) vite.kill();
    throw err;
  }

  return {
    port,
    url,
    async stop() {
      if (vite.exitCode === null) {
        vite.kill();
        await new Promise(resolve => vite.once('exit', resolve));
      }
      if (envBefore && (!fs.existsSync(envPath) || !fs.readFileSync(envPath).equals(envBefore))) {
        throw new Error('Original frontend/.env changed unexpectedly.');
      }
    }
  };
}

/**
 * Start an actual chatZy backend runtime (`createMatchmakingRuntime`) backed only by
 * the offline in-memory TiDB pool mock (`createIntegratedPool`). Never connects to TiDB
 * and keeps MATCHMAKING_ENABLED=false in process.env / config.js.
 */
export async function startRealBackend({
  enabled = false,
  webOrigins = [],
  rateLimitEnabled = true
} = {}) {
  const port = await allocateFreePort('127.0.0.1');
  const db = createIntegratedPool();
  const capturedOtps = new Map();
  const origConsoleInfo = console.info;

  // Capture development OTP logs emitted by backend/src/mailer.js without sending real emails.
  console.info = (...args) => {
    const line = args.map(String).join(' ');
    const match = /^\[DEVELOPMENT OTP\]\s+(\S+)\s+—\s+(\d{6})$/.exec(line);
    if (match) {
      capturedOtps.set(match[1].toLowerCase(), match[2]);
      return;
    }
    origConsoleInfo.apply(console, args);
  };

  let runtime;
  const socketStats = {
    totalConnections: 0,
    activeSocketIds: new Set()
  };

  try {
    runtime = createMatchmakingRuntime({
      enabled,
      pool: db.pool,
      deploymentId: enabled ? fid(50) : null,
      serverEpoch: fid(51),
      collegeDomains: ['college.test'],
      adminUserIds: enabled ? [fid(3)] : [],
      webOrigins: webOrigins.length ? webOrigins : ['http://127.0.0.1:5173'],
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      cursorSecret: randomBytes(32),
      port,
      now: () => performance.now(),
      wall: Date.now,
      timers: { setTimeout, clearTimeout },
      autoStartEngine: enabled,
      closePool: true,
      requireReadyOnStart: false,
      shutdownTimeoutMs: 2500,
      rateLimitEnabled
    });

    if (runtime.repository) {
      runtime.repository.now = Date.now;
    }

    runtime.io.on('connection', socket => {
      socketStats.totalConnections += 1;
      socketStats.activeSocketIds.add(socket.id);
      socket.once('disconnect', () => {
        socketStats.activeSocketIds.delete(socket.id);
      });
    });

    await runtime.start({ listen: true });
  } catch (err) {
    console.info = origConsoleInfo;
    throw err;
  }

  const baseUrl = `http://127.0.0.1:${runtime.httpServer.address().port}`;

  return {
    kind: 'real_backend_offline_db',
    enabled,
    baseUrl,
    db,
    runtime,
    socketStats,
    getLatestOtp(email) {
      return capturedOtps.get(String(email).trim().toLowerCase()) ?? null;
    },
    issueSessionCookie(userNum = 1, sessionNum = 1000 + userNum, { expiresInMs = 7_200_000 } = {}) {
      const userId = fid(userNum);
      const sessionId = fid(sessionNum);
      if (!db.data.sessions.has(sessionId)) {
        db.data.sessions.set(sessionId, {
          id: sessionId,
          user_id: userId,
          created_at: Date.now(),
          expires_at: Date.now() + expiresInMs,
          revoked_at: null
        });
      }
      const token = tokenFor(userId, { jwtid: sessionId, expiresIn: Math.max(10, Math.floor(expiresInMs / 1000)) });
      return { userId, sessionId, token, cookieValue: token };
    },
    expireSession(sessionId) {
      const s = db.data.sessions.get(sessionId);
      if (s) s.expires_at = Date.now() - 1000;
    },
    revokeSessionInDb(sessionId) {
      const s = db.data.sessions.get(sessionId);
      if (s) s.revoked_at = Date.now();
    },
    async stop() {
      try {
        for (const s of runtime.io.of('/').sockets.values()) {
          s.disconnect(true);
        }
        const receipt = await runtime.shutdown({ timeoutMs: 2500 });
        runtime.httpServer.closeAllConnections?.();
        assert.equal(receipt.drained, true, 'Offline runtime must drain before fixture release.');
        assert.equal(db.stats.held, 0, 'Offline SQL leases must settle.');
      } finally {
        console.info = origConsoleInfo;
      }
    }
  };
}

/**
 * Contract-compatible simulated server for deterministic fault injection, lost acks,
 * health timeouts, out-of-order revisions, identity drift, cooldowns, and epoch resets.
 */
export async function startFaultInjectionServer({ webOrigins = [] } = {}) {
  const allowedOrigins = new Set(webOrigins);
  const EPOCH_1 = e2eUuid(201);
  const EPOCH_2 = e2eUuid(202);
  const USER_A = fid(1);
  const USER_B = fid(2);

  const usersById = new Map([
    [USER_A, { id: USER_A, email: 'synthetic-1@college.test', displayName: 'Synthetic 1', collegeDomain: 'college.test' }],
    [USER_B, { id: USER_B, email: 'synthetic-2@college.test', displayName: 'Synthetic 2', collegeDomain: 'college.test' }]
  ]);

  const controls = {
    allowedOrigins,
    activeAuthUserId: USER_A,
    meStatus: 200,
    logoutStatus: 200,
    healthMode: 'enabled', // 'enabled' | 'disabled' | 'unreachable' | 'hang_request' | 'hang_body'
    availability: 'READY',
    socketIdentityOverride: null,
    omitInitialState: false,
    forbidSocketOrigin: false,
    failSocketAuth: false,
    autoMatchOnJoin: true,
    onClientEvent: null,
    snapshot: {
      epoch: EPOCH_1,
      revision: 1,
      state: 'IDLE',
      ownership: 'none',
      availability: 'READY',
      search: null,
      match: null
    }
  };

  const metrics = {
    totalSocketsConnected: 0,
    activeSockets: new Set(),
    healthRequests: 0,
    clientEvents: [],
    httpRequests: [],
    peakSockets: 0
  };
  const pendingTimers = new Set();
  const later = (fn, delay) => {
    const timer = setTimeout(() => { pendingTimers.delete(timer); fn(); }, delay);
    pendingTimers.add(timer);
    return timer;
  };

  const app = express();
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && controls.allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });
  app.use(express.json());
  app.use(cookieParser());

  app.get('/api/health', (req, res) => {
    metrics.healthRequests += 1;
    metrics.httpRequests.push({ method: 'GET', path: '/api/health', origin: req.headers.origin ?? null });
    if (controls.healthMode === 'hang_request') {
      req.once('close', () => { try { res.end(); } catch {} });
      return; // Never send response headers; waits for client AbortController timeout
    }
    if (controls.healthMode === 'hang_body') {
      res.status(200);
      res.setHeader('Content-Type', 'application/json');
      res.write('{"ok":true'); // Incomplete JSON body hangs response.json()
      req.once('close', () => { try { res.end(); } catch {} });
      return;
    }
    if (controls.healthMode === 'unreachable') {
      return res.status(503).json({ ok: false, service: 'chatzy-api' });
    }
    if (controls.healthMode === 'disabled') {
      return res.json({ ok: true, service: 'chatzy-api' });
    }
    return res.json({ ok: true, service: 'chatzy-api', availability: controls.availability });
  });

  app.get('/api/auth/me', (req, res) => {
    metrics.httpRequests.push({ method: 'GET', path: '/api/auth/me', cookie: Boolean(req.cookies?.[COOKIE_NAME]) });
    if (controls.meStatus !== 200) {
      return res.status(controls.meStatus).json({ error: controls.meStatus === 401 ? 'Unauthorized' : 'Error' });
    }
    const user = usersById.get(req.cookies?.[COOKIE_NAME]);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    return res.json({ user });
  });

  app.post('/api/auth/test-login', (req, res) => {
    const uid = req.body?.userId && usersById.has(req.body.userId) ? req.body.userId : USER_A;
    controls.activeAuthUserId = uid;
    controls.meStatus = 200;
    res.cookie(COOKIE_NAME, uid, { httpOnly: true, sameSite: 'lax', path: '/' });
    return res.json({ user: usersById.get(uid) });
  });

  app.post('/api/auth/logout', (_req, res) => {
    metrics.httpRequests.push({ method: 'POST', path: '/api/auth/logout' });
    if (controls.logoutStatus !== 200) {
      return res.status(controls.logoutStatus).json({ error: 'Logout temporarily unavailable.' });
    }
    controls.meStatus = 401;
    res.clearCookie(COOKIE_NAME, { path: '/' });
    return res.json({ message: 'Signed out.' });
  });

  const httpServer = createServer(app);
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin(origin, callback) {
        if (!origin || controls.allowedOrigins.has(origin)) return callback(null, true);
        return callback(new Error('Forbidden origin'), false);
      },
      credentials: true
    },
    transports: ['polling', 'websocket']
  });

  io.use((socket, next) => {
    const origin = socket.handshake.headers.origin;
    if (controls.forbidSocketOrigin || (origin && !controls.allowedOrigins.has(origin))) {
      return next(new Error('Forbidden origin'));
    }
    const cookie = /(?:^|;\s*)chatzy_session=([^;]*)/.exec(socket.handshake.headers.cookie || '');
    if (controls.failSocketAuth || !cookie || !usersById.has(cookie[1])) {
      return next(new Error('Authentication required'));
    }
    next();
  });

  io.on('connection', socket => {
    metrics.totalSocketsConnected += 1;
    metrics.activeSockets.add(socket.id);
    metrics.peakSockets = Math.max(metrics.peakSockets, metrics.activeSockets.size);
    socket.once('disconnect', () => {
      metrics.activeSockets.delete(socket.id);
    });

    const reportedUid = controls.socketIdentityOverride ?? controls.activeAuthUserId ?? USER_A;
    socket.emit('authenticated', { userId: reportedUid });
    if (!controls.omitInitialState && controls.socketIdentityOverride === null) {
      socket.emit('match:state', outbound('match:state', { snapshot: safeSnapshot(controls.snapshot) }));
    }

    for (const event of CLIENT_EVENTS) {
      socket.on(event, (payload, ack) => {
        metrics.clientEvents.push({ socketId: socket.id, event, payload, at: Date.now() });
        if (controls.onClientEvent) {
          const handled = controls.onClientEvent({ socket, event, payload, ack, controls });
          if (handled) return;
        }
        defaultHandleEvent(socket, event, payload, ack);
      });
    }
  });

  function setSnapshot(next) {
    controls.snapshot = safeSnapshot(next);
    return controls.snapshot;
  }

  function broadcastState(next = controls.snapshot) {
    const s = setSnapshot(next);
    io.emit('match:state', outbound('match:state', { snapshot: s }));
    return s;
  }

  function defaultHandleEvent(socket, event, payload, ack) {
    const reqId = payload?.requestId ?? null;
    if (event === 'match:status') {
      ack?.(acknowledgement(reqId, 'STATE', { snapshot: controls.snapshot }));
      return;
    }
    if (event === 'match:join') {
      const searchId = randomUUID();
      const deadlineAt = Date.now() + 120_000;
      const qSnap = setSnapshot({
        epoch: controls.snapshot.epoch,
        revision: controls.snapshot.revision + 1,
        state: 'QUEUED',
        ownership: 'self',
        availability: controls.availability,
        search: { searchId, deadlineAt },
        match: null
      });
      socket.emit('match:queued', outbound('match:queued', { searchId, deadlineAt, snapshot: qSnap }));
      ack?.(acknowledgement(reqId, 'JOINED', { snapshot: qSnap }));
      if (controls.autoMatchOnJoin) {
        const matchId = randomUUID();
        later(() => {
          if (controls.snapshot.state !== 'QUEUED' || controls.snapshot.search?.searchId !== searchId) return;
          const mSnap = setSnapshot({
            epoch: controls.snapshot.epoch,
            revision: controls.snapshot.revision + 1,
            state: 'MATCHED',
            ownership: 'self',
            availability: controls.availability,
            search: null,
            match: {
              matchId,
              mode: 'text',
              partner: { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true }
            }
          });
          io.emit('match:found', outbound('match:found', {
            matchId,
            mode: 'text',
            partner: { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true },
            snapshot: mSnap
          }));
        }, 40);
      }
      return;
    }
    if (event === 'match:cancel') {
      const next = setSnapshot({
        epoch: controls.snapshot.epoch,
        revision: controls.snapshot.revision + 1,
        state: 'IDLE',
        ownership: 'none',
        availability: controls.availability,
        search: null,
        match: null
      });
      ack?.(acknowledgement(reqId, 'CANCELLED', { snapshot: next }));
      return;
    }
    if (event === 'match:leave') {
      const prevMatchId = controls.snapshot.match?.matchId ?? null;
      const next = setSnapshot({
        epoch: controls.snapshot.epoch,
        revision: controls.snapshot.revision + 1,
        state: 'IDLE',
        ownership: 'none',
        availability: controls.availability,
        search: null,
        match: null
      });
      if (prevMatchId) {
        const endedAt = Date.now();
        socket.emit('match:ended', outbound('match:ended', {
          matchId: prevMatchId,
          reason: 'left',
          endedAt,
          reportWindowEndsAt: endedAt + REPORT_WINDOW_MS,
          snapshot: next
        }));
      }
      ack?.(acknowledgement(reqId, 'LEFT', { snapshot: next }));
      return;
    }
    if (event === 'match:skip') {
      const prevMatchId = controls.snapshot.match?.matchId;
      const searchId = randomUUID();
      const deadlineAt = Date.now() + 120_000;
      const idleMid = setSnapshot({
        epoch: controls.snapshot.epoch,
        revision: controls.snapshot.revision + 1,
        state: 'IDLE',
        ownership: 'self',
        availability: controls.availability,
        search: null,
        match: null
      });
      if (prevMatchId) {
        const endedAt = Date.now();
        socket.emit('match:ended', outbound('match:ended', {
          matchId: prevMatchId,
          reason: 'skipped',
          endedAt,
          reportWindowEndsAt: endedAt + REPORT_WINDOW_MS,
          snapshot: idleMid
        }));
      }
      const qSnap = setSnapshot({
        epoch: controls.snapshot.epoch,
        revision: idleMid.revision + 1,
        state: 'QUEUED',
        ownership: 'self',
        availability: controls.availability,
        search: { searchId, deadlineAt },
        match: null
      });
      socket.emit('match:queued', outbound('match:queued', { searchId, deadlineAt, snapshot: qSnap }));
      ack?.(acknowledgement(reqId, 'SKIPPED', { snapshot: qSnap }));
      return;
    }
    if (event === 'safety:block') {
      const targetMatchId = payload.matchId;
      const isActive = controls.snapshot.state === 'MATCHED' && controls.snapshot.match?.matchId === targetMatchId;
      const next = setSnapshot({
        epoch: controls.snapshot.epoch,
        revision: controls.snapshot.revision + 1,
        state: isActive ? 'IDLE' : controls.snapshot.state,
        ownership: isActive ? 'none' : controls.snapshot.ownership,
        availability: controls.availability,
        search: isActive ? null : controls.snapshot.search,
        match: isActive ? null : controls.snapshot.match
      });
      if (isActive) {
        const endedAt = Date.now();
        socket.emit('match:ended', outbound('match:ended', {
          matchId: targetMatchId,
          reason: 'left',
          endedAt,
          reportWindowEndsAt: endedAt + REPORT_WINDOW_MS,
          snapshot: next
        }));
      }
      socket.emit('safety:confirmed', outbound('safety:confirmed', {
        requestId: reqId,
        action: 'block',
        matchId: targetMatchId,
        result: 'created',
        reportId: null,
        snapshot: next
      }));
      ack?.(acknowledgement(reqId, 'BLOCKED', { snapshot: next }));
      return;
    }
    if (event === 'safety:report') {
      const reportId = randomUUID();
      const next = setSnapshot({ ...controls.snapshot, revision: controls.snapshot.revision + 1 });
      socket.emit('safety:confirmed', outbound('safety:confirmed', {
        requestId: reqId,
        action: 'report',
        matchId: payload.matchId,
        result: 'created',
        reportId,
        snapshot: next
      }));
      ack?.(acknowledgement(reqId, 'REPORTED', { snapshot: next, reportId }));
    }
  }

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  return {
    kind: 'simulated_fault_server',
    EPOCH_1,
    EPOCH_2,
    USER_A,
    USER_B,
    baseUrl,
    io,
    httpServer,
    controls,
    metrics,
    setSnapshot,
    broadcastState,
    later,
    async stop() {
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      io.disconnectSockets?.(true);
      await new Promise(resolve => io.close(() => resolve()));
      httpServer.closeAllConnections?.();
      if (httpServer.listening) {
        await new Promise(resolve => httpServer.close(() => resolve()));
      }
      assert.equal(metrics.activeSockets.size, 0);
      assert.equal(pendingTimers.size, 0);
    }
  };
}

export async function saveE2EScreenshot(page, filename) {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const filePath = path.join(SCREENSHOT_DIR, filename);
  await page.screenshot({ path: filePath, fullPage: true });
  return filePath;
}
