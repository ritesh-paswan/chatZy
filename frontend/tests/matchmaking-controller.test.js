import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  ACK_CODES,
  CLIENT_ACK_WAIT_MS,
  REPORT_WINDOW_MS,
  SERVER_LEDGER_TTL_MS
} from '../src/matchmaking/protocol.js';
import {
  attachActivityDeadlineListeners,
  createMatchmakingController
} from '../src/matchmaking/controller.js';
import { useMatchmaking } from '../src/matchmaking/useMatchmaking.js';

const backendRequire = createRequire(new URL('../../backend/package.json', import.meta.url));
const { Server: SocketIOServer } = backendRequire('socket.io');

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USER_A = uuid(101);
const USER_B = uuid(102);
const EPOCH_1 = uuid(201);
const EPOCH_2 = uuid(202);
const SEARCH_1 = uuid(301);
const SEARCH_2 = uuid(302);
const MATCH_1 = uuid(401);
const MATCH_2 = uuid(402);
const REPORT_1 = uuid(501);

const PARTNER = Object.freeze({
  label: 'Verified partner',
  collegeEmailVerified: true,
  adultAttested: true
});

test('Unit 6.5 server disconnect purges private state before requesting HTTP session revalidation', async t => {
  const server = await createLoopbackServer(t);
  const invalidations = [];
  let ctrl;
  ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    socketOptions: { extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' } },
    onAuthInvalidated: detail => {
      assert.equal(ctrl.getState().snapshot, null);
      assert.equal(ctrl.getState().recentMatch, null);
      assert.equal(ctrl.getState().pendingIntent, null);
      assert.equal(ctrl.getSocketCount(), 0);
      invalidations.push(detail);
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().transport === 'ready');
  server.io.emit('match:found', {
    matchId: MATCH_1, mode: 'text', partner: PARTNER,
    snapshot: snap({ revision: 1, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } })
  });
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'MATCHED');
  server.io.disconnectSockets(true);
  await waitForCondition(() => invalidations.length === 1);
  assert.equal(invalidations[0].reason, 'server_disconnect');
  assert.equal(invalidations[0].requiresRevalidation, true);
  assert.equal(invalidations[0].code, null);
  assert.equal(ctrl.getState().auth.userId, USER_A, 'A disconnect alone cannot classify revocation or change identity.');
  assert.equal(ctrl.getState().transport, 'disconnected');
});

test('Unit 6.5 HTTP 500 logout cannot resurrect the interrupted match through status or delayed notifications', async t => {
  const server = await createLoopbackServer(t);
  const matched = snap({ revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } });
  server.setCustomOnEvent((_socket, event, payload, ack) => {
    if (event === 'match:status') ack({ requestId: payload.requestId, ok: true, code: 'STATE', message: 'Current state.', snapshot: matched, reportId: null, retryAfterMs: null });
  });
  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl, authStatus: 'authenticated', userId: USER_A,
    socketOptions: { extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' } }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().transport === 'ready');
  server.io.emit('match:found', { matchId: MATCH_1, mode: 'text', partner: PARTNER, snapshot: matched });
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'MATCHED');
  assert.equal((await ctrl.logout(async () => { throw new Error('Logout temporarily unavailable.'); })).ok, false);
  await waitForCondition(() => server.received.some(r => r.event === 'match:status'));
  await flushMicrotasks();
  assert.notEqual(ctrl.getState().snapshot?.state, 'MATCHED');
  assert.equal(ctrl.getState().recentMatch, null);
  server.io.emit('match:state', { snapshot: { ...matched, revision: 3 } });
  server.io.emit('match:found', { matchId: MATCH_1, mode: 'text', partner: PARTNER, snapshot: { ...matched, revision: 4 } });
  await flushMicrotasks();
  assert.notEqual(ctrl.getState().snapshot?.state, 'MATCHED');
  assert.equal(ctrl.getState().recentMatch, null);
  assert.equal(ctrl.getState().auth.userId, USER_A);
});

function snap({
  epoch = EPOCH_1,
  revision = 0,
  state = 'IDLE',
  ownership = 'none',
  availability = 'READY',
  search = null,
  match = null
} = {}) {
  return { epoch, revision, state, ownership, availability, search, match };
}

function makeFakeClock(initialNow = 10_000) {
  let currentNow = initialNow;
  let nextId = 1;
  const scheduled = new Map();

  const timers = {
    setTimeout(fn, delayMs = 0) {
      const id = nextId++;
      scheduled.set(id, { fn, runAt: currentNow + Math.max(0, delayMs), id });
      return id;
    },
    clearTimeout(id) {
      scheduled.delete(id);
    }
  };

  async function advance(ms) {
    const target = currentNow + ms;
    while (true) {
      const due = [...scheduled.values()]
        .filter(item => item.runAt <= target)
        .sort((a, b) => (a.runAt - b.runAt) || (a.id - b.id));
      if (due.length === 0) break;
      const next = due[0];
      scheduled.delete(next.id);
      currentNow = next.runAt;
      await next.fn();
    }
    currentNow = target;
  }

  return {
    now: () => currentNow,
    setNow(t) { currentNow = t; },
    timers,
    advance,
    pendingCount: () => scheduled.size
  };
}

function createFakeEventTarget() {
  const map = new Map();
  return {
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    dispatchEvent(type) {
      for (const fn of [...(map.get(type) ?? [])]) {
        fn();
      }
    },
    listenerCount(type) {
      return type ? (map.get(type)?.size ?? 0) : [...map.values()].reduce((n, s) => n + s.size, 0);
    }
  };
}

function flushMicrotasks() {
  return new Promise(resolve => setTimeout(resolve, 20));
}

async function waitForCondition(predicate, { timeoutMs = 3000, stepMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, stepMs));
  }
  assert.fail('Condition not satisfied within timeout.');
}

async function createLoopbackServer(t) {
  let healthHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'chatzy-api', availability: 'READY' }));
  };
  let logoutHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Signed out.' }));
  };

  const allowedOrigins = new Set(['http://localhost:5173']);
  const validCookies = new Map([
    ['chatzy_session=token-a', USER_A],
    ['chatzy_session=token-b', USER_B]
  ]);

  const httpServer = http.createServer((req, res) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    if (req.url === '/api/health' && req.method === 'GET') {
      return healthHandler(req, res);
    }
    if (req.url === '/api/auth/logout' && req.method === 'POST') {
      return logoutHandler(req, res);
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: (origin, cb) => cb(null, !origin || allowedOrigins.has(origin)),
      credentials: true
    }
  });

  const received = [];
  const connectedSockets = new Map();
  let customHandshake = null;
  let customOnConnection = null;
  let customOnEvent = null;

  io.use((socket, next) => {
    if (customHandshake) return customHandshake(socket, next);
    const origin = socket.handshake.headers.origin;
    if (origin && !allowedOrigins.has(origin)) {
      return next(new Error('Forbidden origin'));
    }
    const cookie = socket.handshake.headers.cookie || '';
    const userId = validCookies.get(cookie);
    if (!userId) {
      return next(new Error('Authentication required'));
    }
    socket.data.userId = userId;
    next();
  });

  io.on('connection', socket => {
    connectedSockets.set(socket.id, socket);
    socket.onAny((event, payload, ack) => {
      received.push({ socketId: socket.id, userId: socket.data.userId, event, payload, hasAck: typeof ack === 'function' });
      if (customOnEvent) {
        customOnEvent(socket, event, payload, ack);
      }
    });
    socket.once('disconnect', () => {
      connectedSockets.delete(socket.id);
    });
    if (customOnConnection) {
      customOnConnection(socket);
    } else {
      socket.emit('authenticated', { userId: socket.data.userId });
      socket.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 0, state: 'IDLE', ownership: 'none' }) });
    }
  });

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  httpServer.keepAliveTimeout = 20;
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    io.disconnectSockets?.(true);
    for (const sock of connectedSockets.values()) {
      sock.disconnect(true);
    }
    const closed = new Promise(resolve => io.close(() => resolve()));
    httpServer.closeAllConnections?.();
    await closed;
    if (httpServer.listening) {
      await new Promise(resolve => httpServer.close(() => resolve()));
    }
  });

  return {
    baseUrl,
    io,
    received,
    connectedSockets,
    validCookies,
    allowedOrigins,
    setHealthHandler(fn) { healthHandler = fn; },
    setLogoutHandler(fn) { logoutHandler = fn; },
    setCustomHandshake(fn) { customHandshake = fn; },
    setCustomOnConnection(fn) { customOnConnection = fn; },
    setCustomOnEvent(fn) { customOnEvent = fn; }
  };
}

test('1 & 2 & 3. Health detection (disabled, enabled READY/RECOVERING/DRAINING, unreachable, stale race), authenticated handshake, and initial sync fallback', async t => {
  const server = await createLoopbackServer(t);

  // 1a. Phase 0 disabled backend skips waiting indefinitely for match:state and keeps socketCount at 0.
  server.setHealthHandler((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'chatzy-api' }));
  });
  const disabledCtrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => disabledCtrl.destroy());
  await disabledCtrl.start();
  assert.equal(disabledCtrl.getHealth().status, 'disabled');
  assert.equal(disabledCtrl.getState().transport, 'disabled');
  assert.equal(disabledCtrl.getSnapshot().viewMode, 'disabled');
  assert.equal(disabledCtrl.getSocketCount(), 0);
  assert.equal(disabledCtrl.join().accepted, false);

  // 1b. RECOVERING & DRAINING detection on /api/health.
  for (const mode of ['RECOVERING', 'DRAINING', 'READY']) {
    server.setHealthHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'chatzy-api', availability: mode }));
    });
    const res = await disabledCtrl.checkHealth();
    assert.equal(res.enabled, true);
    assert.equal(res.availability, mode);
    assert.equal(disabledCtrl.getHealth().status, 'enabled');
    assert.equal(disabledCtrl.getHealth().availability, mode);
  }

  // 1c. Bounded health timeout / unreachable detection + stale old health cannot overwrite newer connected READY state.
  let releaseOldHealth;
  const oldHealthGate = new Promise(r => { releaseOldHealth = r; });
  let healthCalls = 0;
  const raceCtrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    healthTimeoutMs: 500,
    fetchImpl: async () => {
      healthCalls += 1;
      if (healthCalls === 1) {
        await oldHealthGate;
        return new Response(JSON.stringify({ ok: true, service: 'chatzy-api' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, service: 'chatzy-api', availability: 'READY' }), { status: 200 });
    },
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => raceCtrl.destroy());

  const firstAttempt = raceCtrl.start(); // stalls on oldHealthGate
  await flushMicrotasks();
  await raceCtrl.reconnect(); // supersedes call 1 and establishes live READY socket
  await waitForCondition(() => raceCtrl.getState().transport === 'ready');
  releaseOldHealth();
  await firstAttempt;
  assert.equal(raceCtrl.getState().transport, 'ready');
  assert.equal(raceCtrl.getHealth().status, 'enabled');

  // Bounded abort timeout test on unreachable/hanging health endpoint.
  const clock = makeFakeClock(1000);
  const timeoutCtrl = createMatchmakingController({
    apiUrl: 'http://127.0.0.1:1',
    authStatus: 'authenticated',
    userId: USER_A,
    healthTimeoutMs: 250,
    now: clock.now,
    timers: clock.timers,
    fetchImpl: (_url, opts) => new Promise((_res, rej) => {
      opts.signal.addEventListener('abort', () => rej(new Error('Aborted')));
    })
  });
  t.after(() => timeoutCtrl.destroy());
  const startPromise = timeoutCtrl.start();
  await clock.advance(250);
  const res = await startPromise;
  assert.equal(res.reason, 'unreachable');
  assert.equal(timeoutCtrl.getHealth().status, 'unreachable');

  // 2. Origin rejection and bad-cookie rejection on Socket.IO handshake.
  let invalidated = [];
  const badOriginCtrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    onAuthInvalidated: d => invalidated.push(d),
    socketOptions: {
      reconnection: false,
      transports: ['websocket'],
      extraHeaders: { Origin: 'https://evil.example', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => badOriginCtrl.destroy());
  await badOriginCtrl.start();
  await waitForCondition(() => badOriginCtrl.getState().transport === 'blocked');
  assert.equal(badOriginCtrl.getSocketCount(), 0);
  assert.equal(invalidated.at(-1)?.code, 'ORIGIN_NOT_ALLOWED');

  invalidated = [];
  const badCookieCtrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    onAuthInvalidated: d => invalidated.push(d),
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=expired' }
    }
  });
  t.after(() => badCookieCtrl.destroy());
  await badCookieCtrl.start();
  await waitForCondition(() => invalidated.length === 1);
  assert.equal(invalidated[0].code, 'UNAUTHORIZED_SESSION');

  // 3. Initial state fallback via correlated match:status when server delays initial match:state.
  server.setCustomOnConnection(socket => {
    socket.emit('authenticated', { userId: socket.data.userId });
    // Intentionally omit automatic match:state!
  });
  server.setCustomOnEvent((socket, event, payload, ack) => {
    if (event === 'match:status') {
      const s = snap({ epoch: EPOCH_1, revision: 2, state: 'IDLE', ownership: 'none' });
      socket.emit('match:state', { snapshot: s });
      ack({ requestId: payload.requestId, ok: true, code: 'STATE', message: 'Current state.', snapshot: s, reportId: null, retryAfterMs: null });
    }
  });
  const fallbackCtrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    initialStateTimeoutMs: 40,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => fallbackCtrl.destroy());
  await fallbackCtrl.start();
  await waitForCondition(() => fallbackCtrl.getState().transport === 'ready');
  assert.equal(fallbackCtrl.getState().snapshot.revision, 2);
  assert.ok(server.received.some(p => p.event === 'match:status' && p.payload.epoch === null));
});

test('4, 5, 6, 7. Loopback join, queue, match, cancel, skip, leave, IDLE release, pre-ack cancel, and block/report handling', async t => {
  const server = await createLoopbackServer(t);

  let holdNextJoinAck = null;
  server.setCustomOnEvent((socket, event, payload, ack) => {
    assert.equal('userId' in payload, false);
    assert.equal('partnerId' in payload, false);
    assert.equal('socketId' in payload, false);
    if (event === 'match:join') {
      if (holdNextJoinAck) {
        const fn = holdNextJoinAck;
        holdNextJoinAck = null;
        fn(socket, payload, ack);
        return;
      }
      const searchId = socket.data.userId === USER_A ? SEARCH_1 : SEARCH_2;
      const queued = snap({ epoch: EPOCH_1, revision: payload.knownRevision + 1, state: 'QUEUED', ownership: 'self', search: { searchId, deadlineAt: Date.now() + 120_000 } });
      socket.emit('match:queued', { searchId, deadlineAt: queued.search.deadlineAt, snapshot: queued });
      ack({ requestId: payload.requestId, ok: true, code: 'JOINED', message: 'Search started.', snapshot: queued, reportId: null, retryAfterMs: null });
      return;
    }
    if (event === 'match:cancel') {
      const idle = snap({ epoch: EPOCH_1, revision: payload.knownRevision + 1, state: 'IDLE', ownership: 'none' });
      socket.emit('match:state', { snapshot: idle });
      ack({ requestId: payload.requestId, ok: true, code: 'CANCELLED', message: 'Search cancelled.', snapshot: idle, reportId: null, retryAfterMs: null });
      return;
    }
    if (event === 'match:skip') {
      const ended = snap({ epoch: EPOCH_1, revision: payload.knownRevision + 1, state: 'IDLE', ownership: 'self', availability: 'RECOVERING' });
      const nowMs = Date.now();
      socket.emit('match:ended', { matchId: payload.matchId, reason: 'skipped', endedAt: nowMs, reportWindowEndsAt: nowMs + REPORT_WINDOW_MS, snapshot: ended });
      const requeued = snap({ epoch: EPOCH_1, revision: payload.knownRevision + 2, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_2, deadlineAt: nowMs + 120_000 } });
      socket.emit('match:queued', { searchId: SEARCH_2, deadlineAt: requeued.search.deadlineAt, snapshot: requeued });
      ack({ requestId: payload.requestId, ok: true, code: 'SKIPPED', message: 'Previous match ended and a new search started.', snapshot: requeued, reportId: null, retryAfterMs: null });
      return;
    }
    if (event === 'match:leave') {
      const idle = snap({ epoch: EPOCH_1, revision: payload.knownRevision + 1, state: 'IDLE', ownership: 'none' });
      if (payload.matchId) {
        const nowMs = Date.now();
        socket.emit('match:ended', { matchId: payload.matchId, reason: 'left', endedAt: nowMs, reportWindowEndsAt: nowMs + REPORT_WINDOW_MS, snapshot: idle });
      }
      ack({ requestId: payload.requestId, ok: true, code: 'LEFT', message: 'You have left.', snapshot: idle, reportId: null, retryAfterMs: null });
      return;
    }
    if (event === 'safety:block') {
      const s = snap({ epoch: EPOCH_1, revision: payload.knownRevision + 1, state: 'IDLE', ownership: 'none' });
      socket.emit('safety:confirmed', { requestId: payload.requestId, action: 'block', matchId: payload.matchId, result: 'created', reportId: null, snapshot: s });
      ack({ requestId: payload.requestId, ok: true, code: 'BLOCKED', message: 'Block saved.', snapshot: s, reportId: null, retryAfterMs: null });
      return;
    }
    if (event === 'safety:report') {
      const s = snap({ epoch: EPOCH_1, revision: payload.knownRevision + 1, state: 'IDLE', ownership: 'none' });
      socket.emit('safety:confirmed', { requestId: payload.requestId, action: 'report', matchId: payload.matchId, result: 'created', reportId: REPORT_1, snapshot: s });
      ack({ requestId: payload.requestId, ok: true, code: 'REPORTED', message: 'Report received.', snapshot: s, reportId: REPORT_1, retryAfterMs: null });
    }
  });

  const ctrlA = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrlA.destroy());
  await ctrlA.start();
  await waitForCondition(() => ctrlA.getState().transport === 'ready');

  // 4a. Join -> QUEUED -> Cancel -> IDLE.
  const joinRes = ctrlA.join();
  assert.equal(joinRes.accepted, true);
  await waitForCondition(() => ctrlA.getState().snapshot?.state === 'QUEUED' && ctrlA.getState().pendingIntent === null);
  const cancelRes = ctrlA.cancel();
  assert.equal(cancelRes.accepted, true);
  await waitForCondition(() => ctrlA.getState().snapshot?.state === 'IDLE' && ctrlA.getState().pendingIntent === null);

  // 5. IDLE with ownership: 'none' AND ownership: 'self' both allow explicit match:leave release.
  const idleLeaveNone = ctrlA.leave();
  assert.equal(idleLeaveNone.accepted, true);
  await waitForCondition(() => ctrlA.getState().snapshot?.revision === 3 && ctrlA.getState().pendingIntent === null);
  const lastLeavePayload = server.received.filter(r => r.event === 'match:leave').at(-1).payload;
  assert.equal(lastLeavePayload.searchId, null);
  assert.equal(lastLeavePayload.matchId, null);

  // Move to IDLE self via socket push and verify ownership release.
  const sockA = [...server.connectedSockets.values()][0];
  sockA.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 4, state: 'IDLE', ownership: 'self' }) });
  await waitForCondition(() => ctrlA.getState().snapshot?.ownership === 'self');
  assert.equal(ctrlA.leave().accepted, true);
  await waitForCondition(() => ctrlA.getState().snapshot?.ownership === 'none' && ctrlA.getState().pendingIntent === null);

  // 6. Pre-ack join cancellation sends match:leave { searchId: null, matchId: null }.
  holdNextJoinAck = (_s, payload, ack) => {
    setTimeout(() => ack({ requestId: payload.requestId, ok: false, code: 'CANCELLED', message: 'Search cancelled.', snapshot: snap({ epoch: EPOCH_1, revision: 6, state: 'IDLE', ownership: 'none' }), reportId: null, retryAfterMs: null }), 40);
  };
  assert.equal(ctrlA.join().accepted, true);
  assert.equal(ctrlA.getState().pendingIntent.event, 'match:join');
  assert.equal(ctrlA.leave().accepted, true);
  const preAckPayload = server.received.filter(r => r.event === 'match:leave').at(-1).payload;
  assert.equal(preAckPayload.searchId, null);
  assert.equal(preAckPayload.matchId, null);
  await waitForCondition(() => ctrlA.getState().pendingIntent === null);

  // 4b & 7. Join -> match:found -> Skip -> match:found again -> Leave -> ended-match Block & Report.
  assert.equal(ctrlA.join().accepted, true);
  await waitForCondition(() => ctrlA.getState().snapshot?.state === 'QUEUED' && ctrlA.getState().pendingIntent === null);
  sockA.emit('match:found', {
    matchId: MATCH_1,
    mode: 'text',
    partner: PARTNER,
    snapshot: snap({ epoch: EPOCH_1, revision: 8, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } })
  });
  await waitForCondition(() => ctrlA.getState().snapshot?.state === 'MATCHED');
  assert.equal(ctrlA.skip().accepted, true);
  await waitForCondition(() => ctrlA.getState().snapshot?.state === 'QUEUED' && ctrlA.getState().pendingIntent === null);

  sockA.emit('match:found', {
    matchId: MATCH_2,
    mode: 'text',
    partner: PARTNER,
    snapshot: snap({ epoch: EPOCH_1, revision: 11, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_2, mode: 'text', partner: PARTNER } })
  });
  await waitForCondition(() => ctrlA.getState().snapshot?.match?.matchId === MATCH_2);
  assert.equal(ctrlA.leave().accepted, true);
  await waitForCondition(() => ctrlA.getState().snapshot?.state === 'IDLE' && ctrlA.getState().recentMatch?.matchId === MATCH_2);

  // Invalid report category refused cleanly without emitting over wire.
  assert.equal(ctrlA.report('not_a_real_category').accepted, false);

  assert.equal(ctrlA.block().accepted, true);
  await waitForCondition(() => ctrlA.getState().recentMatch?.blocked === true && ctrlA.getState().pendingIntent === null);
  assert.equal(ctrlA.report('harassment').accepted, true);
  await waitForCondition(() => ctrlA.getState().recentMatch?.reportId === REPORT_1 && ctrlA.getState().pendingIntent === null);
});

test('8, 9, 10. Lost join ack recovery, lost safety ack uncertainty, 10s timeout, single retry, attempt-0 timer fence, and 120s TTL', async t => {
  const server = await createLoopbackServer(t);
  const clock = makeFakeClock(1_000_000);

  let mode = 'drop_join_and_notifs';
  let retriedJoinPayloads = [];
  let retriedSafetyPayloads = [];
  let serverStatusSnap = snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' });

  server.setCustomOnEvent((socket, event, payload, ack) => {
    if (event === 'match:join') {
      if (mode === 'drop_join_and_notifs') {
        // Deliberately drop JOINED ack AND match:queued/match:found notifications initially.
        serverStatusSnap = snap({
          epoch: EPOCH_1, revision: 3, state: 'MATCHED', ownership: 'self',
          match: { matchId: MATCH_1, mode: 'text', partner: PARTNER }
        });
        return;
      }
      if (mode === 'unresolved_join') {
        retriedJoinPayloads.push(payload);
        if (retriedJoinPayloads.length === 1) {
          return; // Drop initial ack!
        }
        if (retriedJoinPayloads.length === 2) {
          return; // Drop retry ack too if testing second timeout!
        }
      }
      return;
    }
    if (event === 'safety:report') {
      retriedSafetyPayloads.push(payload);
      if (retriedSafetyPayloads.length === 1) {
        return; // Drop initial safety ack!
      }
      ack({ requestId: payload.requestId, ok: true, code: 'REPORTED', message: 'Report received.', snapshot: serverStatusSnap, reportId: REPORT_1, retryAfterMs: null });
      return;
    }
    if (event === 'match:status') {
      ack({ requestId: payload.requestId, ok: true, code: 'STATE', message: 'Current state.', snapshot: serverStatusSnap, reportId: null, retryAfterMs: null });
      return;
    }
  });

  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    now: clock.now,
    timers: clock.timers,
    ackTimeoutMs: CLIENT_ACK_WAIT_MS,
    healthTimeoutMs: 2000,
    initialStateTimeoutMs: 5000,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().transport === 'ready');

  // 8. Lost join ack & dropped notifications -> 10s timeout -> auto match:status confirms MATCHED -> unlocks controls!
  assert.equal(ctrl.join().accepted, true);
  assert.equal(ctrl.getState().pendingIntent.event, 'match:join');
  await clock.advance(CLIENT_ACK_WAIT_MS);
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'MATCHED' && ctrl.getState().pendingIntent === null);
  assert.equal(ctrl.getSnapshot().capabilities.skip, true);
  assert.equal(ctrl.getSnapshot().capabilities.leave, true);
  assert.equal(ctrl.getSnapshot().capabilities.block, true);
  assert.equal(ctrl.getSnapshot().capabilities.report, true);

  // 9. Lost safety:report ack -> 10s timeout -> match:status STATE keeps uncertain safety pending -> single same-ID retry succeeds.
  assert.equal(ctrl.report('spam').accepted, true);
  const safetyReqId = ctrl.getState().pendingIntent.requestId;
  await clock.advance(CLIENT_ACK_WAIT_MS);
  await waitForCondition(() => ctrl.getState().statusCheck === null && ctrl.getState().pendingIntent?.statusRequested === true);
  assert.equal(ctrl.getState().pendingIntent.event, 'safety:report');
  assert.equal(ctrl.getState().pendingIntent.phase, 'uncertain');
  assert.equal(ctrl.getSnapshot().canRetry, true);

  // Further idle time must NOT loop match:status again.
  const statusCountBefore = server.received.filter(r => r.event === 'match:status').length;
  await clock.advance(CLIENT_ACK_WAIT_MS);
  assert.equal(server.received.filter(r => r.event === 'match:status').length, statusCountBefore);

  assert.equal(ctrl.retryPending().accepted, true);
  await waitForCondition(() => ctrl.getState().pendingIntent === null);
  assert.equal(retriedSafetyPayloads.length, 2);
  assert.equal(retriedSafetyPayloads[1].requestId, safetyReqId);
  assert.deepEqual(retriedSafetyPayloads[1], retriedSafetyPayloads[0]);

  // 10. Genuinely unresolved join: 10s timeout (after 9999ms still sending) -> 1 status sync -> retry attempt 1 (blocked past 2nd timeout & 120s TTL).
  mode = 'unresolved_join';
  const sock = [...server.connectedSockets.values()][0];
  serverStatusSnap = snap({ epoch: EPOCH_1, revision: 4, state: 'IDLE', ownership: 'none' });
  sock.emit('match:state', { snapshot: serverStatusSnap });
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'IDLE');

  assert.equal(ctrl.join().accepted, true);
  const joinReqId = ctrl.getState().pendingIntent.requestId;
  await clock.advance(CLIENT_ACK_WAIT_MS - 1);
  assert.equal(ctrl.getState().pendingIntent.phase, 'sending');
  await clock.advance(1);
  assert.equal(ctrl.getState().pendingIntent.phase, 'uncertain');
  await waitForCondition(() => ctrl.getState().statusCheck === null && ctrl.getState().pendingIntent?.statusRequested === true);

  assert.equal(ctrl.retryPending().accepted, true);
  assert.equal(ctrl.getState().pendingIntent.attempt, 1);
  await waitForCondition(() => retriedJoinPayloads.length === 2);
  assert.equal(retriedJoinPayloads[1].requestId, joinReqId);

  // Second 10s timeout moves attempt 1 -> 'uncertain', disables further retry AND does not loop statusCheck.
  await clock.advance(CLIENT_ACK_WAIT_MS - 1);
  assert.equal(ctrl.getState().pendingIntent.phase, 'sending');
  await clock.advance(1);
  assert.equal(ctrl.getState().pendingIntent.phase, 'uncertain');
  assert.equal(ctrl.getSnapshot().canRetry, false);
  assert.equal(ctrl.retryPending().accepted, false);

  // Also verify 120s TTL expiry on an unretried uncertain operation.
  sock.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 5, state: 'IDLE', ownership: 'none' }) });
  serverStatusSnap = snap({ epoch: EPOCH_1, revision: 5, state: 'IDLE', ownership: 'none' });
  // Trigger another fresh socket/gen reset so we test TTL on a clean pending operation:
  await ctrl.reconnect();
  retriedJoinPayloads = [];
  await waitForCondition(() => ctrl.getState().transport === 'ready');
  // Manually reset server state for reconnect gen:
  assert.equal(ctrl.join().accepted, true);
  await clock.advance(CLIENT_ACK_WAIT_MS);
  await waitForCondition(() => ctrl.getState().pendingIntent?.statusRequested === true);
  assert.equal(ctrl.getSnapshot().canRetry, true);
  await clock.advance(SERVER_LEDGER_TTL_MS - CLIENT_ACK_WAIT_MS);
  assert.equal(ctrl.getSnapshot().canRetry, false);
  assert.equal(ctrl.retryPending().accepted, false);
  ctrl.destroy();
  await waitForCondition(() => server.connectedSockets.size === 0);

  // Also test automatic Socket.IO Manager reconnect path (reconnection: true) clears sendBuffer & never replays.
  const autoServerSockets = [];
  server.setCustomOnConnection(socket => {
    autoServerSockets.push(socket);
    socket.emit('authenticated', { userId: socket.data.userId });
    socket.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }) });
  });
  let initialJoinSeen = false;
  let receivedAfterDrop = [];
  server.setCustomOnEvent((sock, ev, payload) => {
    if (sock === autoServerSockets[0] && ev === 'match:join' && !initialJoinSeen) {
      initialJoinSeen = true;
      return;
    }
    receivedAfterDrop.push({ ev, payload });
  });
  const autoCtrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    socketOptions: {
      reconnection: true,
      reconnectionDelay: 25,
      reconnectionDelayMax: 50,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => autoCtrl.destroy());
  await autoCtrl.start();
  await waitForCondition(() => autoCtrl.getState().transport === 'ready');
  assert.equal(autoCtrl.join().accepted, true);
  await waitForCondition(() => initialJoinSeen);
  receivedAfterDrop = [];
  // Simulate underlying transport drop (client-side transport close triggers auto-reconnect).
  autoServerSockets[0].conn.close();
  await waitForCondition(() => autoServerSockets.length >= 2 && autoCtrl.getState().transport === 'ready');
  await flushMicrotasks();
  assert.equal(receivedAfterDrop.filter(r => r.ev === 'match:join').length, 0);
  assert.equal(autoCtrl.getState().pendingIntent, null);
});

test('11, 12, 13, 14, 15. Reconnect without replay, old-gen callbacks, STALE_EPOCH resync, RECOVERING/DRAINING, and two-tab conflict', async t => {
  const server = await createLoopbackServer(t);
  const clock = makeFakeClock(50_000);
  let activeEpoch = EPOCH_1;

  server.setCustomOnConnection(socket => {
    socket.emit('authenticated', { userId: socket.data.userId });
    socket.emit('match:state', { snapshot: snap({ epoch: activeEpoch, revision: 1, state: 'IDLE', ownership: 'none' }) });
  });

  let lateOldAckCallback = null;
  server.setCustomOnEvent((socket, event, payload, ack) => {
    if (event === 'match:join' && activeEpoch === EPOCH_1) {
      // Save ack callback to fire AFTER disconnect/reconnect!
      lateOldAckCallback = ack;
      return;
    }
    if (event === 'match:join' && activeEpoch === EPOCH_2) {
      ack({ requestId: payload.requestId, ok: false, code: 'STALE_EPOCH', message: 'Refresh connection state.', snapshot: snap({ epoch: EPOCH_2, revision: 1, state: 'IDLE', ownership: 'none' }), reportId: null, retryAfterMs: null });
      return;
    }
    if (event === 'match:status') {
      const s = snap({ epoch: activeEpoch, revision: 2, state: 'IDLE', ownership: 'none' });
      socket.emit('match:state', { snapshot: s });
      ack({ requestId: payload.requestId, ok: true, code: 'STATE', message: 'Current state.', snapshot: s, reportId: null, retryAfterMs: null });
    }
  });

  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    now: clock.now,
    timers: clock.timers,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().transport === 'ready');

  // 11 & 12. Pending join on gen 1 -> disconnect -> old-gen timer & old-gen ack ignored -> reconnect does NOT replay join.
  const sentCountBefore = server.received.length;
  assert.equal(ctrl.join().accepted, true);
  const deadGen = ctrl.getState().connectionGen;
  for (const s of server.connectedSockets.values()) s.disconnect(true);
  await waitForCondition(() => ctrl.getState().transport === 'disconnected');
  assert.notEqual(ctrl.getState().connectionGen, deadGen);
  // Disconnected emits are refused.
  assert.equal(ctrl.join().accepted, false);
  // Delayed old-generation callback fires harmlessly.
  lateOldAckCallback?.({ requestId: uuid(999), ok: true, code: 'JOINED', message: 'Search started.', snapshot: snap({ epoch: EPOCH_1, revision: 9, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: 99_000 } }), reportId: null, retryAfterMs: null });
  // Advance timer past 10s while disconnected -> no timeout effect, no reconnect replay.
  await clock.advance(CLIENT_ACK_WAIT_MS);
  assert.equal(ctrl.getState().pendingIntent, null);

  await ctrl.reconnect();
  await waitForCondition(() => ctrl.getState().transport === 'ready');
  const postReconnectJoins = server.received.slice(sentCountBefore + 1).filter(r => r.event === 'match:join');
  assert.equal(postReconnectJoins.length, 0);

  // 13. Changed server epoch: unsolicited foreign match:state ignored; STALE_EPOCH triggers one-shot match:status and adopts EPOCH_2.
  const sock2 = [...server.connectedSockets.values()][0];
  sock2.emit('match:state', { snapshot: snap({ epoch: EPOCH_2, revision: 0, state: 'IDLE', ownership: 'none' }) });
  await flushMicrotasks();
  assert.equal(ctrl.getState().snapshot.epoch, EPOCH_1);

  activeEpoch = EPOCH_2;
  assert.equal(ctrl.join().accepted, true);
  await waitForCondition(() => ctrl.getState().snapshot?.epoch === EPOCH_2 && ctrl.getState().resyncRequired === false);
  assert.equal(ctrl.getState().transport, 'ready');

  // 14. RECOVERING & DRAINING behavior: blocks retry & join/skip/safety, re-enables retry when READY returns within TTL.
  server.setCustomOnEvent((socket, event, payload, ack) => {
    if (event === 'match:join') return; // Drop ack!
    if (event === 'match:status') {
      ack({ requestId: payload.requestId, ok: true, code: 'STATE', message: 'Current state.', snapshot: ctrl.getState().snapshot, reportId: null, retryAfterMs: null });
    }
  });
  assert.equal(ctrl.join().accepted, true);
  await clock.advance(CLIENT_ACK_WAIT_MS);
  await waitForCondition(() => ctrl.getState().pendingIntent?.statusRequested === true);
  assert.equal(ctrl.getSnapshot().canRetry, true);

  sock2.emit('match:state', { snapshot: snap({ epoch: EPOCH_2, revision: 3, state: 'IDLE', ownership: 'none', availability: 'RECOVERING' }) });
  await waitForCondition(() => ctrl.getState().snapshot?.availability === 'RECOVERING');
  assert.equal(ctrl.getSnapshot().canRetry, false);
  assert.equal(ctrl.getSnapshot().capabilities.join, false);

  sock2.emit('match:state', { snapshot: snap({ epoch: EPOCH_2, revision: 4, state: 'IDLE', ownership: 'none', availability: 'DRAINING' }) });
  await waitForCondition(() => ctrl.getState().snapshot?.availability === 'DRAINING');
  assert.equal(ctrl.getSnapshot().canRetry, false);

  sock2.emit('match:state', { snapshot: snap({ epoch: EPOCH_2, revision: 5, state: 'IDLE', ownership: 'none', availability: 'READY' }) });
  await waitForCondition(() => ctrl.getState().snapshot?.availability === 'READY');
  assert.equal(ctrl.getSnapshot().canRetry, true);

  // 15. Two-tab ownership conflict: secondary tab sees redacted viewMode 'other_owner', cannot mutate, updates cleanly on release.
  sock2.emit('match:state', { snapshot: snap({ epoch: EPOCH_2, revision: 6, state: 'MATCHED', ownership: 'other', availability: 'READY', search: null, match: null }) });
  await waitForCondition(() => ctrl.getSnapshot().viewMode === 'other_owner');
  assert.equal(ctrl.getSnapshot().capabilities.join, false);
  assert.equal(ctrl.getSnapshot().capabilities.leave, false);
  assert.equal(ctrl.getSnapshot().capabilities.skip, false);
  assert.equal(ctrl.getSnapshot().capabilities.block, false);
  assert.equal(ctrl.getSnapshot().capabilities.status, true);
  sock2.emit('match:state', { snapshot: snap({ epoch: EPOCH_2, revision: 7, state: 'IDLE', ownership: 'none', availability: 'READY' }) });
  await waitForCondition(() => ctrl.getSnapshot().viewMode === 'idle');
});

test('16, 17, 18, 19, 20. Fatal auth, HTTP 500 logout purge, 24h inactivity expiry, StrictMode/listener cleanup, and malformed/out-of-order events', async t => {
  const server = await createLoopbackServer(t);
  const clock = makeFakeClock(1_700_000_000_000);

  server.setCustomOnConnection(socket => {
    socket.emit('authenticated', { userId: socket.data.userId });
    socket.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }) });
  });
  server.setCustomOnEvent((socket, event, payload, ack) => {
    if (event === 'match:join') {
      ack({ requestId: payload.requestId, ok: false, code: 'SESSION_REVOKED', message: 'Sign in again.', snapshot: null, reportId: null, retryAfterMs: null });
    } else if (event === 'match:status') {
      const idle = snap({ epoch: EPOCH_1, revision: 10, state: 'IDLE', ownership: 'none' });
      ack({ requestId: payload.requestId, ok: true, code: 'STATE', message: 'Current state.', snapshot: idle, reportId: null, retryAfterMs: null });
    }
  });

  // 16. Fatal authentication response closes socket cleanly and invokes onAuthInvalidated.
  const invalidated = [];
  const fatalCtrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    now: clock.now,
    timers: clock.timers,
    onAuthInvalidated: detail => invalidated.push(detail),
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => fatalCtrl.destroy());
  await fatalCtrl.start();
  await waitForCondition(() => fatalCtrl.getState().transport === 'ready');
  assert.equal(fatalCtrl.join().accepted, true);
  await waitForCondition(() => invalidated.length === 1);
  assert.equal(invalidated[0].code, 'SESSION_REVOKED');
  assert.equal(fatalCtrl.getState().auth.status, 'anonymous');
  assert.equal(fatalCtrl.getSocketCount(), 0);

  // 17. Logout HTTP 500 purges private reference/match immediately, blocks in-flight resurrection, preserves auth without restore.
  server.setLogoutHandler((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Database unavailable.' }));
  });
  const logoutCtrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    now: clock.now,
    timers: clock.timers,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => logoutCtrl.destroy());
  await logoutCtrl.start();
  await waitForCondition(() => logoutCtrl.getState().transport === 'ready');

  const sockLogout = [...server.connectedSockets.values()][0];
  sockLogout.emit('match:found', {
    matchId: MATCH_1,
    mode: 'text',
    partner: PARTNER,
    snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } })
  });
  await waitForCondition(() => logoutCtrl.getState().snapshot?.state === 'MATCHED');

  let releaseLogoutFetch;
  const holdLogout = new Promise(r => { releaseLogoutFetch = r; });
  const logoutPromise = logoutCtrl.logout(async () => {
    await holdLogout;
    throw Object.assign(new Error('Database unavailable.'), { status: 500 });
  });
  assert.equal(logoutCtrl.getState().loggingOut, true);
  assert.equal(logoutCtrl.getState().snapshot, null);
  assert.equal(logoutCtrl.getState().recentMatch, null);

  // Even if server pushes match:found mid-logout, it must NOT resurrect interrupted match.
  sockLogout.emit('match:found', {
    matchId: MATCH_2,
    mode: 'text',
    partner: PARTNER,
    snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_2, mode: 'text', partner: PARTNER } })
  });
  await flushMicrotasks();
  releaseLogoutFetch();
  const logoutResult = await logoutPromise;
  assert.equal(logoutResult.ok, false);
  assert.equal(logoutCtrl.getState().auth.status, 'authenticated');
  assert.equal(logoutCtrl.getState().recentMatch, null);
  await waitForCondition(() => logoutCtrl.getState().snapshot?.state === 'IDLE');

  // 200 OK logout closes socket and resets auth cleanly.
  server.setLogoutHandler((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Signed out.' }));
  });
  const okLogout = await logoutCtrl.logout();
  assert.equal(okLogout.ok, true);
  assert.equal(logoutCtrl.getState().auth.status, 'anonymous');
  assert.equal(logoutCtrl.getSocketCount(), 0);

  // 18 & 20. 24h recentMatch expiry on inactivity + focus/visibility recheck, malformed/duplicate/out-of-order events.
  const ctrl18 = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    now: clock.now,
    timers: clock.timers,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl18.destroy());
  await ctrl18.start();
  await waitForCondition(() => ctrl18.getState().transport === 'ready');

  const sock18 = [...server.connectedSockets.values()][0];
  const endedAt = clock.now();
  const reportDeadline = endedAt + REPORT_WINDOW_MS;
  sock18.emit('match:found', {
    matchId: MATCH_1,
    mode: 'text',
    partner: PARTNER,
    snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } })
  });
  sock18.emit('match:ended', {
    matchId: MATCH_1,
    reason: 'partner_left',
    endedAt,
    reportWindowEndsAt: reportDeadline,
    snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'self' })
  });
  await waitForCondition(() => ctrl18.getState().recentMatch?.status === 'ended');

  // Malformed event, conflicting equal-revision event, and delayed Match_1 after Search_2 QUEUED are all rejected.
  const staleBefore = ctrl18.getState().metrics.ignoredStaleUpdates;
  sock18.emit('match:ended', { matchId: MATCH_1, reason: 'left', endedAt, reportWindowEndsAt: endedAt + 123, snapshot: snap({ revision: 4 }) }); // bad reportWindowEndsAt
  sock18.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) }); // equal rev conflict
  sock18.emit('match:queued', { searchId: SEARCH_2, deadlineAt: endedAt + 120_000, snapshot: snap({ epoch: EPOCH_1, revision: 4, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_2, deadlineAt: endedAt + 120_000 } }) });
  sock18.emit('match:ended', { matchId: MATCH_1, reason: 'left', endedAt, reportWindowEndsAt: reportDeadline, snapshot: snap({ epoch: EPOCH_1, revision: 5, state: 'IDLE', ownership: 'self' }) }); // higher rev delayed Match 1!
  sock18.emit('safety:confirmed', { requestId: uuid(991), action: 'block', matchId: MATCH_1, result: 'created', reportId: null, snapshot: snap({ epoch: EPOCH_1, revision: 5, state: 'IDLE', ownership: 'self' }) });
  await waitForCondition(() => ctrl18.getState().snapshot?.state === 'QUEUED');
  await flushMicrotasks();
  assert.equal(ctrl18.getState().snapshot.state, 'QUEUED');
  assert.equal(ctrl18.getState().metrics.epochConflictDetected, true);
  assert.ok(ctrl18.getState().metrics.ignoredStaleUpdates >= staleBefore + 4);

  // Move back IDLE for focus/visibility inactivity deadline check.
  sock18.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 6, state: 'IDLE', ownership: 'self' }) });
  await waitForCondition(() => ctrl18.getState().snapshot?.state === 'IDLE');

  const fakeWin = createFakeEventTarget();
  const fakeDoc = createFakeEventTarget();
  const detachActivity = attachActivityDeadlineListeners({
    onActivity: () => ctrl18.recheckDeadlines(),
    targetWindow: fakeWin,
    targetDocument: fakeDoc
  });
  assert.equal(fakeWin.listenerCount('focus'), 1);
  assert.equal(fakeDoc.listenerCount('visibilitychange'), 1);

  // Simulate background tab sleep past reportWindowEndsAt without firing timers, then focus resume.
  clock.setNow(reportDeadline);
  fakeWin.dispatchEvent('focus');
  assert.equal(ctrl18.getSnapshot().recentSafety, null);
  assert.equal(ctrl18.getSnapshot().capabilities.block, false);
  assert.equal(ctrl18.block().accepted, false);

  // 19. Listener cleanup, zero browser storage use, sequential mount/unmount controller lifecycle, and useMatchmaking SSR smoke.
  detachActivity();
  assert.equal(fakeWin.listenerCount('focus'), 0);
  assert.equal(fakeDoc.listenerCount('visibilitychange'), 0);
  const [controllerSrc, hookSrc] = await Promise.all([
    fs.readFile(new URL('../src/matchmaking/controller.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../src/matchmaking/useMatchmaking.js', import.meta.url), 'utf8')
  ]);
  assert.equal(/\b(localStorage|sessionStorage)\b/.test(controllerSrc + hookSrc), false);

  const fakeSocketInstances = [];
  function makeMockSocket() {
    const map = new Map();
    const mgrMap = new Map();
    const sock = {
      connected: false,
      sendBuffer: [],
      acks: {},
      io: {
        reconnection: () => {},
        on(ev, fn) { if (!mgrMap.has(ev)) mgrMap.set(ev, new Set()); mgrMap.get(ev).add(fn); },
        off(ev, fn) { mgrMap.get(ev)?.delete(fn); }
      },
      on(ev, fn) { if (!map.has(ev)) map.set(ev, new Set()); map.get(ev).add(fn); },
      off(ev, fn) { map.get(ev)?.delete(fn); },
      connect() { sock.connected = true; for (const fn of [...(map.get('connect') ?? [])]) fn(); },
      disconnect() { sock.connected = false; },
      emit() {},
      listenerTotal() {
        return [...map.values(), ...mgrMap.values()].reduce((acc, s) => acc + s.size, 0);
      }
    };
    fakeSocketInstances.push(sock);
    return sock;
  }

  const strictClock = makeFakeClock(1000);
  const strictOpts = {
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    now: strictClock.now,
    timers: strictClock.timers,
    createSocket: makeMockSocket,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'chatzy-api', availability: 'READY' }), { status: 200 })
  };

  // Mount 1 -> Destroy 1 -> Mount 2 -> Destroy 2 (controller teardown & listener leak check; browser StrictMode effects require DOM runner):
  const c1 = createMatchmakingController(strictOpts);
  await c1.start();
  assert.equal(c1.getSocketCount(), 1);
  c1.destroy();
  assert.equal(c1.getSocketCount(), 0);
  assert.equal(fakeSocketInstances[0].listenerTotal(), 0);

  const c2 = createMatchmakingController(strictOpts);
  await c2.start();
  await c2.start(); // duplicate start is idempotent
  assert.equal(c2.getSocketCount(), 1);
  assert.equal(fakeSocketInstances.length, 2);
  c2.destroy();
  c2.destroy(); // duplicate destroy is idempotent
  assert.equal(c2.getSocketCount(), 0);
  assert.equal(fakeSocketInstances[1].listenerTotal(), 0);
  assert.equal(strictClock.pendingCount(), 0);

  // SSR render smoke check verifying useMatchmaking initializes synchronously under React 18 SSR without browser globals.
  function Probe() {
    const mm = useMatchmaking({ apiUrl: server.baseUrl, authStatus: 'anonymous', autoConnect: false });
    return React.createElement('span', null, mm.viewMode);
  }
  const html = renderToString(React.createElement(React.StrictMode, null, React.createElement(Probe)));
  assert.equal(html, '<span>anonymous</span>');
});

test('E1. Lost initial match:status acknowledgement clears pending status cleanly after 10s without polling loop', async t => {
  const server = await createLoopbackServer(t);
  const clock = makeFakeClock(100_000);
  server.setCustomOnConnection(socket => {
    socket.emit('authenticated', { userId: socket.data.userId });
  });
  server.setCustomOnEvent(() => {
    // Deliberately drop BOTH match:status ack and any match:state notification!
  });

  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    now: clock.now,
    timers: clock.timers,
    initialStateTimeoutMs: 3000,
    ackTimeoutMs: CLIENT_ACK_WAIT_MS,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().transport === 'authenticated');

  await clock.advance(3000);
  await waitForCondition(() => server.received.filter(r => r.event === 'match:status').length === 1);
  assert.ok(ctrl.getState().statusCheck !== null);
  assert.equal(ctrl.getSnapshot().viewMode, 'connecting');
  assert.equal(ctrl.getSnapshot().capabilities.status, false);

  await clock.advance(CLIENT_ACK_WAIT_MS - 1);
  assert.ok(ctrl.getState().statusCheck !== null);

  await clock.advance(1);
  assert.equal(ctrl.getState().statusCheck, null);
  assert.equal(ctrl.getState().snapshot, null);
  assert.equal(ctrl.getState().resyncRequired, true);
  assert.equal(ctrl.getState().notice?.tone, 'error');
  assert.equal(ctrl.getSnapshot().requiresStatusSync, true);
  assert.equal(ctrl.getSnapshot().capabilities.status, true);

  // Advancing well beyond 10s must NEVER create an infinite status polling loop.
  await clock.advance(60_000);
  assert.equal(server.received.filter(r => r.event === 'match:status').length, 1);
});

test('E2. Late status acknowledgement after timeout is rejected via requestId and connectionGen correlation', async t => {
  const server = await createLoopbackServer(t);
  const clock = makeFakeClock(200_000);
  let capturedAck = null;
  let capturedReqId = null;

  server.setCustomOnConnection(socket => {
    socket.emit('authenticated', { userId: socket.data.userId });
  });
  server.setCustomOnEvent((_sock, event, payload, ack) => {
    if (event === 'match:status' && !capturedAck) {
      capturedAck = ack;
      capturedReqId = payload.requestId;
    }
  });

  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    now: clock.now,
    timers: clock.timers,
    initialStateTimeoutMs: 3000,
    ackTimeoutMs: CLIENT_ACK_WAIT_MS,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().transport === 'authenticated');

  await clock.advance(3000);
  await waitForCondition(() => capturedAck !== null);
  await clock.advance(CLIENT_ACK_WAIT_MS);
  assert.equal(ctrl.getState().statusCheck, null);

  const staleBefore = ctrl.getState().metrics.ignoredStaleUpdates;
  capturedAck({
    requestId: capturedReqId,
    ok: true,
    code: 'STATE',
    message: 'Current state.',
    snapshot: snap({ epoch: EPOCH_1, revision: 5, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }),
    reportId: null,
    retryAfterMs: null
  });
  await flushMicrotasks();
  assert.equal(ctrl.getState().snapshot, null);
  assert.equal(ctrl.getState().transport, 'authenticated');
  assert.ok(ctrl.getState().metrics.ignoredStaleUpdates >= staleBefore + 1);

  // Even when a fresh manual status check R2 is in flight, old R1 ack cannot settle or overwrite R2.
  const manual = ctrl.requestStatus();
  assert.equal(manual.accepted, true);
  assert.notEqual(manual.requestId, capturedReqId);
  capturedAck({
    requestId: capturedReqId,
    ok: true,
    code: 'STATE',
    message: 'Current state.',
    snapshot: snap({ epoch: EPOCH_1, revision: 6, state: 'IDLE', ownership: 'none' }),
    reportId: null,
    retryAfterMs: null
  });
  await flushMicrotasks();
  assert.equal(ctrl.getState().statusCheck?.requestId, manual.requestId);
  assert.equal(ctrl.getState().snapshot, null);
});

test('E3. Manual status recovery following timeout succeeds cleanly and preserves original uncertain mutation requestId', async t => {
  const server = await createLoopbackServer(t);
  const clock = makeFakeClock(300_000);
  let respondToStatus = false;
  let joinPayloads = [];
  let statusPayloads = [];

  server.setCustomOnConnection(socket => {
    socket.emit('authenticated', { userId: socket.data.userId });
  });
  server.setCustomOnEvent((_sock, event, payload, ack) => {
    if (event === 'match:status') {
      statusPayloads.push(payload);
      if (!respondToStatus) return;
      ack({
        requestId: payload.requestId,
        ok: true,
        code: 'STATE',
        message: 'Current state.',
        snapshot: snap({ epoch: EPOCH_1, revision: 4, state: 'IDLE', ownership: 'none' }),
        reportId: null,
        retryAfterMs: null
      });
    } else if (event === 'match:join') {
      joinPayloads.push(payload);
      if (joinPayloads.length >= 2) {
        const queued = snap({ epoch: EPOCH_1, revision: 5, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: clock.now() + 120_000 } });
        ack({ requestId: payload.requestId, ok: true, code: 'JOINED', message: 'Search started.', snapshot: queued, reportId: null, retryAfterMs: null });
      }
    }
  });

  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    now: clock.now,
    timers: clock.timers,
    initialStateTimeoutMs: 3000,
    ackTimeoutMs: CLIENT_ACK_WAIT_MS,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().transport === 'authenticated');

  await clock.advance(3000);
  await waitForCondition(() => statusPayloads.length === 1);
  await clock.advance(CLIENT_ACK_WAIT_MS);
  assert.equal(ctrl.getSnapshot().capabilities.status, true);

  respondToStatus = true;
  const recovery = ctrl.requestStatus();
  assert.equal(recovery.accepted, true);
  await waitForCondition(() => ctrl.getState().transport === 'ready' && ctrl.getState().snapshot?.state === 'IDLE');
  assert.equal(ctrl.getState().resyncRequired, false);
  assert.equal(ctrl.getSnapshot().capabilities.join, true);

  // Foreground mutation uncertain -> auto status ALSO times out -> manual status recovers -> single retry keeps original requestId.
  respondToStatus = false;
  assert.equal(ctrl.join().accepted, true);
  const origJoinId = ctrl.getState().pendingIntent.requestId;
  await clock.advance(CLIENT_ACK_WAIT_MS);
  await waitForCondition(() => statusPayloads.length === 2);
  await clock.advance(CLIENT_ACK_WAIT_MS);
  assert.equal(ctrl.getState().statusCheck, null);
  assert.equal(ctrl.getState().resyncRequired, true);
  assert.equal(ctrl.getState().pendingIntent.requestId, origJoinId);

  respondToStatus = true;
  assert.equal(ctrl.requestStatus().accepted, true);
  await waitForCondition(() => ctrl.getState().resyncRequired === false && ctrl.getState().statusCheck === null);
  assert.equal(ctrl.getSnapshot().canRetry, true);
  assert.equal(ctrl.retryPending().accepted, true);
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'QUEUED');
  assert.equal(joinPayloads[1].requestId, origJoinId);
});

test('E4. Health failure while MATCHED clears active match and invalidates old generation without clearing auth', async t => {
  const server = await createLoopbackServer(t);
  let sockRef = null;
  server.setCustomOnConnection(socket => {
    sockRef = socket;
    socket.emit('authenticated', { userId: socket.data.userId });
    socket.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
    socket.emit('match:found', { matchId: MATCH_1, mode: 'text', partner: PARTNER, snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
  });

  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'MATCHED');

  // Healthy probe must preserve the live MATCHED socket and connectionGen without spurious transitions.
  const beforeGen = ctrl.getState().connectionGen;
  const beforeSnapshot = ctrl.getState().snapshot;
  const healthyRes = await ctrl.checkHealth();
  assert.equal(healthyRes.reachable, true);
  assert.equal(ctrl.getState().connectionGen, beforeGen);
  assert.strictEqual(ctrl.getState().snapshot, beforeSnapshot);
  assert.equal(ctrl.getSnapshot().capabilities.skip, true);

  // Unreachable/HTTP-503 health response tears down socket and clears MATCHED & recentMatch immediately.
  server.setHealthHandler((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  const failRes = await ctrl.checkHealth();
  assert.equal(failRes.reachable, false);
  assert.equal(ctrl.getHealth().status, 'unreachable');
  assert.equal(ctrl.getSocketCount(), 0);
  assert.equal(ctrl.getSnapshot().connected, false);
  assert.equal(ctrl.getState().transport, 'disconnected');
  assert.equal(ctrl.getState().snapshot, null);
  assert.equal(ctrl.getState().recentMatch, null);
  assert.notEqual(ctrl.getState().connectionGen, beforeGen);
  assert.equal(ctrl.getState().auth.status, 'authenticated');
  assert.equal(ctrl.getState().auth.userId, USER_A);
  for (const cap of Object.values(ctrl.getSnapshot().capabilities)) {
    assert.equal(cap, false);
  }
  // Old socket emits after teardown cannot resurrect UI.
  sockRef.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 9, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
  await flushMicrotasks();
  assert.equal(ctrl.getState().snapshot, null);
});

test('E5. Manual reconnect with delayed health response clears active MATCHED state immediately before health settles', async t => {
  const server = await createLoopbackServer(t);
  server.setCustomOnConnection(socket => {
    socket.emit('authenticated', { userId: socket.data.userId });
    socket.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
    socket.emit('match:found', { matchId: MATCH_1, mode: 'text', partner: PARTNER, snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
  });

  let holdNextHealth = false;
  let releaseHealth = null;
  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    fetchImpl: async (...args) => {
      if (holdNextHealth) {
        await new Promise(resolve => { releaseHealth = resolve; });
      }
      return globalThis.fetch(...args);
    },
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'MATCHED');
  const gen1 = ctrl.getState().connectionGen;

  holdNextHealth = true;
  const reconnectPromise = ctrl.reconnect();
  await waitForCondition(() => releaseHealth !== null);

  // Immediately while health response is still pending:
  assert.equal(ctrl.getSocketCount(), 0);
  assert.equal(ctrl.getSnapshot().connected, false);
  assert.notEqual(ctrl.getState().connectionGen, gen1);
  assert.equal(ctrl.getState().transport, 'disconnected');
  assert.equal(ctrl.getState().snapshot, null);
  assert.equal(ctrl.getState().recentMatch, null);
  assert.equal(ctrl.getSnapshot().viewMode, 'connecting');
  assert.equal(ctrl.getState().auth.status, 'authenticated');
  for (const cap of Object.values(ctrl.getSnapshot().capabilities)) {
    assert.equal(cap, false);
  }

  holdNextHealth = false;
  releaseHealth();
  await reconnectPromise;
  await waitForCondition(() => ctrl.getState().transport === 'ready');
});

test('E6. No stale match or enabled action capabilities remain after health timeout or explicit socket teardown', async t => {
  const server = await createLoopbackServer(t);
  const clock = makeFakeClock(400_000);
  server.setCustomOnConnection(socket => {
    socket.emit('authenticated', { userId: socket.data.userId });
    socket.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
    socket.emit('match:found', { matchId: MATCH_1, mode: 'text', partner: PARTNER, snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
  });

  let hangHealth = false;
  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    now: clock.now,
    timers: clock.timers,
    healthTimeoutMs: 200,
    fetchImpl: async (...args) => {
      if (hangHealth) return new Promise(() => {});
      return globalThis.fetch(...args);
    },
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'MATCHED');

  hangHealth = true;
  const checkPromise = ctrl.checkHealth();
  await clock.advance(200);
  const res = await checkPromise;
  assert.equal(res.reachable, false);
  assert.equal(ctrl.getSocketCount(), 0);
  assert.equal(ctrl.getState().snapshot, null);
  assert.equal(ctrl.getState().recentMatch, null);
  assert.equal(ctrl.skip().accepted, false);
  assert.equal(ctrl.leave().accepted, false);
  assert.equal(ctrl.block().accepted, false);
  assert.equal(ctrl.report('spam').accepted, false);
  for (const cap of Object.values(ctrl.getSnapshot().capabilities)) {
    assert.equal(cap, false);
  }

  // Also test destroy() directly while MATCHED clears snapshot, recentMatch, and capabilities.
  hangHealth = false;
  await ctrl.reconnect();
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'MATCHED');
  ctrl.destroy();
  assert.equal(ctrl.getSocketCount(), 0);
  assert.equal(ctrl.getSnapshot().connected, false);
  assert.equal(ctrl.getState().snapshot, null);
  assert.equal(ctrl.getState().recentMatch, null);
  for (const cap of Object.values(ctrl.getSnapshot().capabilities)) {
    assert.equal(cap, false);
  }
});

test('E7. Mismatched authenticated userId rejects silent user switch, closes socket, clears state, and requests session revalidation', async t => {
  const server = await createLoopbackServer(t);
  let serverSocket = null;
  server.setCustomOnConnection(socket => {
    serverSocket = socket;
    socket.emit('authenticated', { userId: USER_B });
    socket.emit('match:found', { matchId: MATCH_1, mode: 'text', partner: PARTNER, snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
  });

  const invalidated = [];
  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    onAuthInvalidated: detail => invalidated.push(detail),
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => invalidated.length === 1);
  await waitForCondition(() => !serverSocket.connected);

  assert.equal(ctrl.getState().auth.userId, USER_A);
  assert.notEqual(ctrl.getState().auth.userId, USER_B);
  assert.equal(ctrl.getSocketCount(), 0);
  assert.equal(ctrl.getSnapshot().connected, false);
  assert.equal(ctrl.getState().transport, 'blocked');
  assert.equal(ctrl.getState().snapshot, null);
  assert.equal(ctrl.getState().recentMatch, null);
  assert.equal(invalidated[0].requiresRevalidation, true);
  assert.equal(invalidated[0].reason, 'identity_mismatch');
  assert.equal(invalidated[0].code, null);
  assert.equal(ctrl.getState().notice?.code, null);
  assert.equal(ACK_CODES.includes('IDENTITY_MISMATCH'), false);
  for (const cap of Object.values(ctrl.getSnapshot().capabilities)) {
    assert.equal(cap, false);
  }

  // Revalidating auth cleanly via checking -> real USER_B session unblocks and connects safely.
  await ctrl.setAuth({ authStatus: 'checking' });
  await ctrl.setAuth({ authStatus: 'authenticated', userId: USER_B });
  await waitForCondition(() => ctrl.getState().auth.userId === USER_B && ctrl.getSocketCount() === 1);
});

test('E8. Matching authenticated userId preserves normal matchmaking operation without invalidation', async t => {
  const server = await createLoopbackServer(t);
  server.setCustomOnEvent((socket, event, payload, ack) => {
    if (event === 'match:join') {
      const queued = snap({ epoch: EPOCH_1, revision: payload.knownRevision + 1, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: Date.now() + 120_000 } });
      socket.emit('match:queued', { searchId: SEARCH_1, deadlineAt: queued.search.deadlineAt, snapshot: queued });
      ack({ requestId: payload.requestId, ok: true, code: 'JOINED', message: 'Search started.', snapshot: queued, reportId: null, retryAfterMs: null });
    }
  });

  const invalidated = [];
  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    onAuthInvalidated: detail => invalidated.push(detail),
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().transport === 'ready');
  assert.equal(ctrl.getState().auth.userId, USER_A);
  assert.equal(ctrl.join().accepted, true);
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'QUEUED');
  assert.equal(invalidated.length, 0);
});

test('E9. Identity mismatch after reconnect while previously MATCHED clears active match and closes socket', async t => {
  const server = await createLoopbackServer(t);
  let connectCount = 0;
  server.setCustomOnConnection(socket => {
    connectCount += 1;
    if (connectCount === 1) {
      socket.emit('authenticated', { userId: USER_A });
      socket.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
      socket.emit('match:found', { matchId: MATCH_1, mode: 'text', partner: PARTNER, snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
    } else {
      socket.emit('authenticated', { userId: USER_B });
      socket.emit('match:state', { snapshot: snap({ epoch: EPOCH_2, revision: 1, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_2, mode: 'text', partner: PARTNER } }) });
    }
  });

  const invalidated = [];
  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    onAuthInvalidated: detail => invalidated.push(detail),
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().snapshot?.match?.matchId === MATCH_1);

  await ctrl.reconnect();
  await waitForCondition(() => invalidated.length === 1);
  assert.equal(ctrl.getSocketCount(), 0);
  assert.equal(ctrl.getState().auth.userId, USER_A);
  assert.equal(ctrl.getState().snapshot, null);
  assert.equal(ctrl.getState().recentMatch, null);
  assert.equal(invalidated[0].reason, 'identity_mismatch');
  assert.equal(invalidated[0].requiresRevalidation, true);
  assert.equal(invalidated[0].code, null);
  assert.equal(invalidated[0].expectedUserId, USER_A);
  assert.equal(invalidated[0].receivedUserId, USER_B);
});

test('E10. Non-cooperative hanging health fetch that ignores AbortSignal times out cleanly and frees timers', async t => {
  const clock = makeFakeClock(500_000);
  const ctrl = createMatchmakingController({
    apiUrl: 'http://127.0.0.1:1',
    authStatus: 'authenticated',
    userId: USER_A,
    healthTimeoutMs: 250,
    now: clock.now,
    timers: clock.timers,
    // Intentionally ignore opts.signal and never settle!
    fetchImpl: () => new Promise(() => {})
  });
  t.after(() => ctrl.destroy());

  const startPromise = ctrl.start();
  await clock.advance(249);
  assert.equal(ctrl.getHealth().status, 'checking');
  await clock.advance(1);
  const result = await startPromise;
  assert.equal(result.connected, false);
  assert.equal(result.reason, 'unreachable');
  assert.equal(ctrl.getHealth().status, 'unreachable');
  assert.equal(clock.pendingCount(), 0);
});

test('E11. Delayed response.json() resolving or rejecting after healthTimeoutMs fails cleanly and leaves no stale snapshot', async t => {
  const server = await createLoopbackServer(t);
  const clock = makeFakeClock(600_000);
  server.setCustomOnConnection(socket => {
    socket.emit('authenticated', { userId: socket.data.userId });
    socket.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
    socket.emit('match:found', { matchId: MATCH_1, mode: 'text', partner: PARTNER, snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } }) });
  });

  let delayJsonMode = 'none';
  let releaseDelayedJson = null;
  let rejectDelayedJson = null;
  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    healthTimeoutMs: 200,
    now: clock.now,
    timers: clock.timers,
    fetchImpl: async (...args) => {
      if (delayJsonMode === 'resolve') {
        return {
          ok: true,
          json: () => new Promise(resolve => { releaseDelayedJson = resolve; })
        };
      }
      if (delayJsonMode === 'reject') {
        return {
          ok: true,
          json: () => new Promise((_, reject) => { rejectDelayedJson = reject; })
        };
      }
      return globalThis.fetch(...args);
    },
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'MATCHED');

  delayJsonMode = 'resolve';
  const healthPromise1 = ctrl.checkHealth();
  await waitForCondition(() => typeof releaseDelayedJson === 'function');
  await clock.advance(200);
  const r1 = await healthPromise1;
  assert.equal(r1.reachable, false);
  assert.equal(ctrl.getHealth().status, 'unreachable');
  assert.equal(ctrl.getState().snapshot, null);
  assert.equal(ctrl.getSocketCount(), 0);
  assert.equal(clock.pendingCount(), 0);

  // Late response.json() resolution carrying READY cannot flip unreachable back to enabled.
  releaseDelayedJson({ ok: true, service: 'chatzy-api', availability: 'READY' });
  await flushMicrotasks();
  assert.equal(ctrl.getHealth().status, 'unreachable');
  assert.equal(ctrl.getState().snapshot, null);

  delayJsonMode = 'reject';
  const healthPromise2 = ctrl.checkHealth();
  await waitForCondition(() => typeof rejectDelayedJson === 'function');
  await clock.advance(200);
  const r2 = await healthPromise2;
  assert.equal(r2.reachable, false);
  rejectDelayedJson(new Error('late body parse error'));
  await flushMicrotasks();
  assert.equal(ctrl.getHealth().status, 'unreachable');
  assert.equal(clock.pendingCount(), 0);
});

test('E12. Security-critical socket options cannot be overridden while legitimate test options remain intact', async t => {
  const server = await createLoopbackServer(t);
  let capturedOptions = null;

  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    createSocket: (url, opts) => {
      capturedOptions = opts;
      return {
        connected: false,
        sendBuffer: [],
        acks: {},
        io: { reconnection: () => {}, on: () => {}, off: () => {} },
        on: () => {},
        off: () => {},
        connect: () => {},
        disconnect: () => {},
        emit: () => {}
      };
    },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'chatzy-api', availability: 'READY' }), { status: 200 }),
    socketOptions: {
      withCredentials: false,
      autoConnect: true,
      forceNew: false,
      multiplex: true,
      retries: 5,
      ackTimeout: 500,
      reconnection: false,
      transports: ['websocket'],
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();

  assert.ok(capturedOptions !== null);
  assert.equal(capturedOptions.withCredentials, true);
  assert.equal(capturedOptions.autoConnect, false);
  assert.equal(capturedOptions.forceNew, true);
  assert.equal(Object.hasOwn(capturedOptions, 'multiplex'), false);
  assert.equal(capturedOptions.retries, 0);
  assert.equal(Object.hasOwn(capturedOptions, 'ackTimeout'), false);
  assert.equal(capturedOptions.reconnection, false);
  assert.deepEqual(capturedOptions.transports, ['websocket']);
  assert.deepEqual(capturedOptions.extraHeaders, {
    Origin: 'http://localhost:5173',
    Cookie: 'chatzy_session=token-a'
  });
});
