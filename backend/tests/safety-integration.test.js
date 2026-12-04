import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import { pool as unusedPool } from '../src/db.js';
import { attachSocketServer } from '../src/socket.js';
import { MatchingEngine } from '../src/matchmaking/engine.js';
import { SocketGateway } from '../src/matchmaking/events.js';
import { RoomManager } from '../src/matchmaking/rooms.js';
import { SafetyService } from '../src/safety/service.js';
import { SafetyCoordinator } from '../src/safety/coordinator.js';
import { SessionFences } from '../src/session-fence.js';
import { observeDeadline } from '../src/matchmaking/response-deadline.js';
import { FoundationError, DAY } from '../src/matchmaking/validation.js';
import { POLICY } from '../src/matchmaking/policy.js';
import { EngineClock, turn } from './helpers/engine-fixture.js';
import { fid } from './helpers/foundation-store.js';
import { gatewayDatabase } from './helpers/gateway-database.js';
import { tokenFor } from './helpers/session-fixture.js';

after(() => unusedPool.end());

const frontendRequire = createRequire(new URL('../../frontend/package.json', import.meta.url));
const clientIO = frontendRequire('socket.io-client').io;

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};

const emptyAdmission = db => {
  assert.equal(db.state.active, 0);
  for (const lane of Object.values(db.repository.admission.snapshot())) {
    assert.deepEqual(lane, { active: 0, waiting: 0 });
  }
};

function instrumentRepository(repository, at, extra = {}) {
  const wrap = (name, fn) => async (...args) => {
    await at(`${name}:before`, args);
    const res = await fn(...args);
    await at(`${name}:response`, res);
    return res;
  };
  repository.createPending = wrap('create', repository.createPending.bind(repository));
  repository.activate = wrap('activate', repository.activate.bind(repository));
  repository.terminate = wrap('terminate', repository.terminate.bind(repository));
  if (extra.reconcileSafety) {
    const orig = repository.reconcileSafety.bind(repository);
    repository.reconcileSafety = op => extra.reconcileSafety(op, orig);
  }
  return repository;
}

async function createSafetyLoopback(t, {
  maxPending = 1000,
  maxPairWaiters = 8,
  maxBlockedPairs = 20000,
  maxAttempts = 64,
  maxRecoveries = 16,
  settleTimeoutMs = 5000,
  limits = {},
  boot = true,
  users = [1, 2, 3, 4, 5, 6]
} = {}) {
  const clock = new EngineClock();
  const fences = new SessionFences({ now: clock.now });
  const db = gatewayDatabase({ clock, fences });
  const startWall = db.state.now;
  const wall = () => startWall + clock.now();
  db.repository.now = wall;
  for (const s of db.data.sessions.values()) s.expires_at = startWall + DAY;
  for (const n of users) {
    if (!db.data.users.has(fid(n))) {
      db.data.users.set(fid(n), {
        id: fid(n),
        email: `synthetic-${n}@college.test`,
        display_name: `Synthetic ${n}`,
        status: 'active',
        college_domain: 'college.test',
        email_verified: 1,
        adult_attested: 1
      });
    }
    if (!db.data.sessions.has(fid(10 + n))) db.addSession(10 + n, n);
  }

  const hooks = new Map();
  const controls = [];
  const clients = [];
  const transports = new Set();
  const log = [];

  const at = async (name, value) => {
    log.push({ name, at: clock.now() });
    const hook = hooks.get(name);
    if (hook) return hook(value);
  };

  const baseGetConn = db.pool.getConnection.bind(db.pool);
  db.pool.getConnection = async () => {
    const conn = await baseGetConn();
    const baseExec = conn.execute.bind(conn);
    conn.execute = async (input, values = []) => {
      const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      if (sql.includes('FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.id IN')) {
        db.state.log.push({ sql, values: [...values] });
        const rows = [];
        for (const sid of values) {
          const s = db.data.sessions.get(sid);
          const u = s && db.data.users.get(s.user_id);
          if (u) {
            rows.push({
              user_id: u.id,
              status: u.status,
              college_domain: u.college_domain,
              email_verified: u.email_verified,
              adult_attested: u.adult_attested,
              session_id: s.id,
              expires_at: s.expires_at,
              revoked_at: s.revoked_at
            });
          }
        }
        return [rows, []];
      }
      if (sql.startsWith('SELECT blocker_id,blocked_id FROM user_blocks WHERE')) {
        db.state.log.push({ sql, values: [...values] });
        const anchor = values[0];
        const half = values.length / 2;
        const targets = new Set(values.slice(1, half));
        const rows = [];
        for (const row of db.data.blocks.values()) {
          if (row.blocker_id === anchor && targets.has(row.blocked_id) || row.blocked_id === anchor && targets.has(row.blocker_id)) {
            rows.push({ blocker_id: row.blocker_id, blocked_id: row.blocked_id });
          }
        }
        return [rows, []];
      }
      if (sql === 'SELECT 1 AS ok') {
        return [[{ ok: 1 }], []];
      }
      return baseExec(input, values);
    };
    return conn;
  };

  instrumentRepository(db.repository, at);

  const service = new SafetyService({
    repository: db.repository,
    cursorSecret: randomBytes(32),
    now: wall
  });
  const coordinator = new SafetyCoordinator({
    service,
    sessions: db.sessions,
    maxPending,
    maxPairWaiters,
    maxBlockedPairs,
    maxAttempts,
    maxRecoveries,
    settleTimeoutMs,
    now: clock.now,
    timers: clock
  });
  service.effects = coordinator.effects;

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  const server = createServer(app);

  let engine, rooms;
  const gateway = new SocketGateway({
    sessions: db.sessions,
    origins: ['http://localhost:5173'],
    now: clock.now,
    wall,
    timers: clock,
    safety: coordinator,
    makeEngine: adapters => {
      const wrappedRooms = {
        async prepare(input) {
          await at('room:prepare:before', input);
          const handle = await rooms.prepare(input);
          await at('room:prepare:response', handle);
          return handle;
        },
        async verify(handle, owners) {
          await at('room:verify', { handle, owners });
          return rooms.verify(handle, owners);
        },
        ready(handle, owners) {
          return rooms.ready(handle, owners);
        },
        revoke(input) {
          return rooms.revoke(input);
        },
        async dispose(input) {
          return rooms.dispose(input);
        },
        gauges() {
          return rooms.gauges();
        }
      };
      engine = new MatchingEngine({
        repository: db.repository,
        rooms: wrappedRooms,
        ...adapters,
        pairGuard: (a, b) => coordinator.pairGuard(a, b),
        pairPending: (a, b) => coordinator.pairPending(a, b),
        now: clock.now,
        wall,
        timers: clock,
        limits
      });
      db.repository.proof = row => engine.publicationProof(row);
      return engine;
    }
  });

  const io = attachSocketServer(server, { sessions: db.sessions, gateway });
  io.engine.on('connection', socket => transports.add(socket.transport));
  rooms = new RoomManager({
    io,
    gateway,
    epoch: db.repository.epoch,
    now: clock.now,
    wall,
    timers: clock
  });

  if (boot) assert.equal(await engine.boot(), true);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const token = (user = 1, session = 10 + user, options = {}) => tokenFor(fid(user), { jwtid: fid(session), expiresIn: '2h', ...options });
  const defer = () => {
    const d = deferred();
    controls.push(() => d.resolve());
    return d;
  };
  const advance = ms => {
    clock.advance(ms);
    db.state.now += ms;
  };
  const drive = async steps => {
    for (let i = 0; i < steps; i++) {
      await engine.step();
      await turn();
    }
  };
  async function connect({ user = 1, session = 10 + user, origin = 'http://localhost:5173', transport = 'websocket', tok = token(user, session), waitState = !!origin } = {}) {
    if (!db.data.sessions.has(fid(session))) db.addSession(session, user).expires_at = startWall + DAY;
    const client = clientIO(base, {
      transports: [transport],
      forceNew: true,
      reconnection: false,
      autoConnect: false,
      timeout: 2000,
      extraHeaders: {
        ...(origin ? { Origin: origin } : {}),
        Cookie: 'chatzy_session=' + tok
      }
    });
    clients.push(client);
    const packets = [];
    client.onAny((event, payload) => packets.push({ event, payload }));
    const res = await new Promise(resolve => {
      const timer = setTimeout(() => { client.disconnect(); resolve({ ok: false, error: 'timeout' }); }, 2500);
      const finish = val => { clearTimeout(timer); resolve(val); };
      client.once(waitState ? 'match:state' : 'authenticated', p => finish({ ok: true, initial: p }));
      client.once('connect_error', err => finish({ ok: false, error: err.message }));
      client.connect();
    });
    return { client, user, session, token: tok, userId: fid(user), sessionId: fid(session), packets, ...res };
  }
  const reqPayload = (client, extra = {}) => {
    const serverSocket = io.of('/').sockets.get(client.id);
    const snap = engine.state.snapshot(serverSocket.id);
    return { requestId: randomUUID(), epoch: snap.epoch, knownRevision: snap.revision, ...extra };
  };
  const send = (conn, event, extra = {}) => conn.client.timeout(2000).emitWithAck(event, event === 'match:status' ? { requestId: randomUUID(), epoch: null, ...extra } : reqPayload(conn.client, extra));

  t.after(async () => {
    hooks.clear();
    db.state.hook = null;
    for (const c of controls) c();
    for (const c of clients) c.disconnect();
    coordinator.shutdown();
    gateway.shutdown();
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 40 && !engine.shutdown().drained; i++) await new Promise(resolve => setImmediate(resolve));
    await coordinator.settle();
    await db.database.settle();
    const closures = [...transports].filter(tr => tr.readyState !== 'closed').map(tr => new Promise(resolve => tr.once('close', resolve)));
    io.engine.close();
    for (const tr of transports) {
      if (tr.readyState === 'closing' && typeof tr.shouldClose === 'function') { const fn = tr.shouldClose; tr.shouldClose = null; fn(); }
      if (tr.name === 'websocket' && tr.socket.readyState !== 3) tr.socket.terminate();
    }
    await Promise.all(closures);
    await new Promise(resolve => io.close(resolve));
    server.closeAllConnections();
  });

  return { db, clock, wall, advance, hooks, log, fences, service, coordinator, gateway, engine, rooms, io, defer, drive, token, connect, send };
}

test('MM-SAFE-005 SafetyCoordinator: block during pending reservation at create, room:prepare, activate, and pre-publication aborts safely and requeues counterpart', async t => {
  for (const phaseHook of ['create:before', 'room:prepare:before', 'activate:before', 'room:verify']) {
    const h = await createSafetyLoopback(t);
    const oldMatch = h.db.match({ id: fid(800 + Math.floor(Math.random() * 100)), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 5000, users: [fid(1), fid(2)] });
    const c1 = await h.connect({ user: 1 });
    const c2 = await h.connect({ user: 2 });
    assert.ok(c1.ok && c2.ok);

    assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
    assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');

    const gate = h.defer();
    let seenCount = 0;
    h.hooks.set(phaseHook, () => {
      // Wait on second room:verify during activation or first hook for create/prepare/activate.
      if (phaseHook !== 'room:verify' || ++seenCount === 2) return gate.promise;
    });

    await h.engine.step();
    await turn();
    assert.equal(h.engine.gauges().held, 2);
    const pendingResId = h.engine.state.account(fid(1)).reservationId;

    // Pause user_blocks write briefly to observe active pairPending=true during in-flight block persistence.
    const blkGate = h.defer();
    h.db.state.hook = sql => { if (sql.startsWith('INSERT INTO user_blocks')) return blkGate.promise; };
    const blockPromise = h.send(c1, 'safety:block', { matchId: oldMatch.id });
    for (let i = 0; i < 60 && !h.coordinator.pairPending(fid(1), fid(2)); i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(h.coordinator.pairPending(fid(1), fid(2)), true);
    assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), false);

    // Commit user_blocks while reservation hook is still paused: block must wait for abort/room disposal before confirming BLOCKED.
    blkGate.resolve();
    h.db.state.hook = null;
    await turn();
    assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), false);

    // Unblock DB/room hook and drive engine abort/rollback: reservation aborts cleanly without match:found, then BLOCKED confirms!
    gate.resolve();
    await h.drive(5);
    const blockAck = await blockPromise;
    await h.drive(3);

    assert.equal(blockAck.code, 'BLOCKED');
    assert.equal(blockAck.snapshot.state, 'IDLE');
    assert.equal(blockAck.snapshot.ownership, 'none');
    assert.equal(c1.packets.some(p => p.event === 'match:found'), false, `${phaseHook}: must never publish pending blocked pair`);
    assert.equal(c2.packets.some(p => p.event === 'match:found'), false);
    assert.equal(c1.packets.filter(p => p.event === 'safety:confirmed').length, 1);
    assert.equal(c2.packets.some(p => p.event === 'safety:confirmed'), false);

    assert.equal(h.engine.gauges().matches, 0);
    assert.equal(h.engine.gauges().held, 0);
    assert.equal(h.rooms.gauges().active, 0);
    assert.equal(h.engine.state.account(fid(2)).state, 'QUEUED');
    assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), false);
    assert.equal(h.coordinator.pairPending(fid(1), fid(2)), false);
    const pendingRow = h.db.data.matches.get(pendingResId);
    if (pendingRow) {
      assert.equal(pendingRow.status, 'ENDED');
      assert.equal(pendingRow.publication_state, 'ABORTED');
      assert.equal(pendingRow.end_reason, 'blocked');
    }
    emptyAdmission(h.db);
  }
});

test('MM-SAFE-001/002/003/004: block during active match and already-ended match, reciprocal exclusion, and unrelated pair preservation', async t => {
  const h = await createSafetyLoopback(t);
  const c1 = await h.connect({ user: 1 });
  const c2 = await h.connect({ user: 2 });
  const c3 = await h.connect({ user: 3 });
  const c4 = await h.connect({ user: 4 });
  assert.ok(c1.ok && c2.ok && c3.ok && c4.ok);

  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');
  await h.drive(5);
  h.advance(1000);
  assert.equal((await h.send(c3, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c4, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 2);
  assert.equal(h.rooms.gauges().active, 2);

  const matchId = h.engine.state.account(fid(1)).matchId;
  const thirdPartyMatchId = h.engine.state.account(fid(3)).matchId;
  const blockAck = await h.send(c1, 'safety:block', { matchId });
  assert.equal(blockAck.code, 'BLOCKED');
  assert.equal(blockAck.snapshot.state, 'IDLE');
  assert.equal(blockAck.snapshot.availability, 'READY');
  assert.equal(h.engine.gauges().matches, 1);
  assert.equal(h.rooms.gauges().active, 1);
  assert.equal(h.engine.state.account(fid(3)).matchId, thirdPartyMatchId, 'unrelated match must stay active');

  // Ended reasons and private confirmation check
  await new Promise(resolve => (c2.packets.some(p => p.event === 'match:ended') ? resolve() : c2.client.once('match:ended', resolve)));
  const ended1 = c1.packets.filter(p => p.event === 'match:ended');
  const ended2 = c2.packets.filter(p => p.event === 'match:ended');
  assert.equal(ended1.length, 1);
  assert.equal(ended2.length, 1);
  assert.equal(ended1[0].payload.reason, 'left');
  assert.equal(ended2[0].payload.reason, 'partner_left');
  assert.equal(c1.packets.filter(p => p.event === 'safety:confirmed').length, 1);
  assert.equal(c2.packets.some(p => p.event === 'safety:confirmed'), false);

  // Repeat block after match already ended -> BLOCK_ALREADY_EXISTS cleanly preserving timestamp
  const firstTs = h.db.data.blocks.get(`${fid(1)}:${fid(2)}`).created_at;
  h.advance(50);
  const dupAck = await h.send(c1, 'safety:block', { matchId });
  assert.equal(dupAck.code, 'BLOCK_ALREADY_EXISTS');
  assert.equal(h.db.data.blocks.get(`${fid(1)}:${fid(2)}`).created_at, firstTs);

  // Reciprocal exclusion: User 2 joins first, then User 1 joins -> cannot rematch in either direction!
  assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  await h.drive(6);
  assert.equal(h.engine.gauges().matches, 1); // still only (3, 4)
  assert.equal(h.engine.state.account(fid(1)).state, 'QUEUED');
  assert.equal(h.engine.state.account(fid(2)).state, 'QUEUED');
  assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), false);
  assert.equal(h.coordinator.pairGuard(fid(2), fid(1)), false);
  assert.equal(h.coordinator.pairGuard(fid(1), fid(5)), true);
  assert.equal(h.db.data.matches.get(matchId).status, 'ENDED');
  assert.equal(h.db.data.matches.get(matchId).publication_state, 'PUBLISHED');
  assert.equal(h.db.data.matches.get(matchId).end_reason, 'blocked');
  emptyAdmission(h.db);
});

test('MM-SAFE-006 SafetyCoordinator: definite block failure never claims durable success and interrupted match is never restored', async t => {
  const h = await createSafetyLoopback(t);
  const c1 = await h.connect({ user: 1 });
  const c2 = await h.connect({ user: 2 });
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 1);

  const matchId = h.engine.state.account(fid(1)).matchId;
  h.db.state.hook = sql => {
    if (sql.startsWith('INSERT INTO user_blocks')) throw Object.assign(new Error('constraint fault'), { code: 'ER_CONSTRAINED' });
  };
  const failAck = await h.send(c1, 'safety:block', { matchId });
  await h.drive(3);
  h.db.state.hook = null;

  assert.equal(failAck.ok, false);
  assert.equal(failAck.code, 'SERVICE_UNAVAILABLE');
  assert.equal(c1.packets.some(p => p.event === 'safety:confirmed'), false);
  assert.equal(h.db.data.blocks.size, 0);
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.rooms.gauges().active, 0);
  assert.equal(h.coordinator.pairPending(fid(1), fid(2)), false);
  assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), true);
  assert.equal(h.coordinator.gauges().pendingOps, 0);
  assert.equal(h.gateway.gauges().safetyRecovery, 0);
  emptyAdmission(h.db);
});

test('MM-SAFE-007 SafetyCoordinator: lost block commit response retains pair fence & H allocation until reconciliation settles truth', async t => {
  const h = await createSafetyLoopback(t);
  const oldMatch = h.db.match({ id: fid(820), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(1), fid(2)] });
  const c1 = await h.connect({ user: 1 });
  const c2 = await h.connect({ user: 2 });
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');

  const gate = h.defer();
  h.hooks.set('activate:before', () => gate.promise);
  await h.engine.step();
  await turn();
  assert.equal(h.engine.gauges().held, 2);

  h.db.state.hook = sql => { if (sql.startsWith('INSERT INTO user_blocks')) h.db.state.fault = 'commit-after'; };
  const blockPromise = h.send(c1, 'safety:block', { matchId: oldMatch.id });
  await turn();
  gate.resolve();
  const blockAck = await blockPromise;
  h.db.state.hook = null;
  await h.drive(4);

  // Pair stays fenced; H allocation remains held; retry/join cannot pair them; DB row already exists!
  assert.equal(blockAck.ok, false);
  assert.equal(blockAck.code, 'SERVICE_UNAVAILABLE');
  assert.equal(c1.packets.some(p => p.event === 'safety:confirmed'), false);
  assert.equal(h.db.data.blocks.size, 1);
  assert.equal(h.engine.gauges().held, 2);
  assert.equal(h.coordinator.pairPending(fid(1), fid(2)), true);
  assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), false);
  assert.equal(h.coordinator.gauges().unresolvedPairs, 1);
  assert.equal(h.gateway.gauges().safetyRecovery, 1);

  // New block attempt while unresolved fails closed cleanly.
  const retryAck = await h.send(c1, 'safety:block', { matchId: oldMatch.id });
  assert.equal(retryAck.ok, false);
  assert.equal(retryAck.code, 'SERVICE_UNAVAILABLE');

  // Reconcile via coordinator -> discovers PRESENT, preserves block, releases pairPending, wakes job -> c2 restores H->Q cleanly!
  const summary = await h.coordinator.reconcilePending();
  assert.equal(summary.attempted, 1);
  assert.equal(summary.resolved, 1);
  assert.equal(summary.remaining, 0);
  await h.drive(4);

  assert.equal(h.engine.gauges().held, 0);
  assert.equal(h.engine.state.account(fid(2)).state, 'QUEUED');
  assert.equal(h.engine.state.account(fid(1)).state, 'IDLE');
  assert.equal(h.coordinator.pairPending(fid(1), fid(2)), false);
  assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), false);
  assert.equal(h.gateway.gauges().safetyRecovery, 0);
  h.gateway.ledger.sweep();
  emptyAdmission(h.db);
});

test('MM-SAFE-014/013/020 SafetyCoordinator: report alone (even suspected_underage or unknown write) never ends active match or fences accounts, and preserves exact reportId', async t => {
  const h = await createSafetyLoopback(t);
  const oldMatch = h.db.match({ id: fid(830), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(1), fid(2)] });
  const c1 = await h.connect({ user: 1 });
  const c2 = await h.connect({ user: 2 });
  const c3 = await h.connect({ user: 3 });
  const c4 = await h.connect({ user: 4 });

  // Active match (1, 2)
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');
  await h.drive(5);
  const activeMatchId = h.engine.state.account(fid(1)).matchId;
  assert.equal(h.engine.gauges().matches, 1);

  // 1) Healthy suspected_underage report on active match -> never ends match or suspends account
  const reportAck = await h.send(c1, 'safety:report', { matchId: activeMatchId, category: 'suspected_underage' });
  assert.equal(reportAck.code, 'REPORTED');
  assert.ok(reportAck.reportId);
  assert.equal(h.engine.gauges().matches, 1);
  assert.equal(h.db.data.users.get(fid(2)).status, 'active');
  assert.equal(h.db.data.blocks.size, 0);
  assert.equal(h.fences.gauges().accounts, 0);
  assert.equal(c2.packets.some(p => p.event === 'safety:confirmed' || p.event === 'match:ended'), false);

  // 2) Uncertain report write on earlier match -> exact report gate only; no fenceAccount; match (1, 2) stays LIVE!
  h.db.state.hook = sql => { if (sql.startsWith('INSERT INTO user_reports')) h.db.state.fault = 'commit-after'; };
  const unknownAck = await h.send(c1, 'safety:report', { matchId: oldMatch.id, category: 'harassment' });
  h.db.state.hook = null;

  assert.equal(unknownAck.ok, false);
  assert.equal(unknownAck.code, 'SERVICE_UNAVAILABLE');
  assert.equal(h.fences.gauges().accounts, 0, 'uncertain report MUST NOT call fenceAccount');
  assert.equal(h.engine.gauges().matches, 1, 'uncertain report MUST NOT end active match');
  assert.equal(h.coordinator.gauges().unresolvedReports, 1);
  assert.equal(h.gateway.gauges().safetyRecovery, 1);
  assert.equal(h.db.data.reports.size, 2);

  // Another report attempt for same oldMatch fails closed while gate held without creating duplicate row.
  const blockedRetry = await h.send(c1, 'safety:report', { matchId: oldMatch.id, category: 'spam' });
  assert.equal(blockedRetry.ok, false);
  assert.equal(blockedRetry.code, 'SERVICE_UNAVAILABLE');
  assert.equal(h.db.data.reports.size, 2);

  // Unrelated matchmaking (3, 4) and c1's own active match remain unaffected (t=250ms refills passBudget while staying < 1000ms housekeeping).
  assert.equal((await h.send(c1, 'match:status')).snapshot.state, 'MATCHED');
  h.advance(250);
  assert.equal((await h.send(c3, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c4, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 2);

  // 3) Separate explicit block on activeMatch is permitted even while uncertain report is pending!
  const explicitBlock = await h.send(c1, 'safety:block', { matchId: activeMatchId });
  assert.equal(explicitBlock.code, 'BLOCKED');
  assert.equal(h.engine.gauges().matches, 1); // only (3, 4) active now

  // 4) Gateway maintenance kick reconciles the unknown report when due -> clears recovery; retry returns DUPLICATE_REPORT with preallocated reportId!
  h.advance(1000);
  await h.engine.step();
  await h.coordinator.settle();
  assert.equal(h.coordinator.gauges().unresolvedReports, 0);
  assert.equal(h.gateway.gauges().safetyRecovery, 0);

  // Advance past 10-minute short rate window (within 24h) and verify DUPLICATE_REPORT returns original preallocated reportId.
  h.advance(600000);
  const dupAfterReconcile = await h.send(c1, 'safety:report', { matchId: oldMatch.id, category: 'spam' });
  assert.equal(dupAfterReconcile.code, 'DUPLICATE_REPORT');
  assert.equal(dupAfterReconcile.reportId, [...h.db.data.reports.values()].find(r => r.match_id === oldMatch.id).id);
  emptyAdmission(h.db);
});

test('MM-SAFE-019 SafetyCoordinator: committed report or block followed by logout or suspension preserves history without granting actor renewed authority', async t => {
  const h = await createSafetyLoopback(t);
  const c1 = await h.connect({ user: 1 });
  const c2 = await h.connect({ user: 2 });
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');
  await h.drive(5);
  const matchId = h.engine.state.account(fid(1)).matchId;

  // Report commits and commit response is lost; IMMEDIATELY after, c1 logs out (session revoked).
  h.db.state.hook = sql => {
    if (sql.startsWith('INSERT INTO user_reports')) {
      h.db.state.hook = null;
      h.db.state.fault = 'commit-after';
    }
  };
  await h.send(c1, 'safety:report', { matchId, category: 'threat_or_safety' });
  h.db.state.hook = null;

  const disc1 = new Promise(resolve => (c1.client.connected ? c1.client.once('disconnect', resolve) : resolve()));
  const logoutRes = h.db.sessions.revokeSession(c1.token);
  await Promise.all([logoutRes, disc1]);
  await turn();

  assert.ok(h.db.data.sessions.get(fid(11)).revoked_at !== null);
  assert.equal((await h.db.sessions.authorize(c1.token)).code, 'SESSION_REVOKED');
  assert.equal(c1.client.connected, false);
  assert.equal(h.db.data.reports.size, 1);
  assert.equal(h.coordinator.gauges().unresolvedReports, 1);

  // Reconcile runs AFTER actor revocation -> succeeds (PRESENT), clears safety recovery, preserves committed report, NEVER reopens c1 session!
  const summary = await h.coordinator.reconcilePending();
  assert.equal(summary.resolved, 1);
  assert.equal(h.coordinator.gauges().pendingOps, 0);
  assert.equal(h.db.data.reports.size, 1);
  assert.equal((await h.db.sessions.authorize(c1.token)).code, 'SESSION_REVOKED');
  assert.equal((await h.connect({ user: 1, tok: c1.token })).ok, false);
  await h.drive(4); // settle ended matchId cleanly before next joins
  h.advance(1000);

  // Committed block followed by actor logout preserves user_blocks row and installs pairGuard on reconcile.
  const c4 = await h.connect({ user: 4 });
  const c5 = await h.connect({ user: 5 });
  assert.equal((await h.send(c4, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c5, 'match:join')).code, 'JOINED');
  await h.drive(5);
  const m45 = h.engine.state.account(fid(4)).matchId;
  h.db.state.hook = sql => {
    if (sql.startsWith('INSERT INTO user_blocks')) {
      h.db.state.hook = null;
      h.db.state.fault = 'commit-after';
    }
  };
  await h.send(c4, 'safety:block', { matchId: m45 });
  h.db.state.hook = null;
  const disc4 = new Promise(resolve => (c4.client.connected ? c4.client.once('disconnect', resolve) : resolve()));
  await Promise.all([h.db.sessions.revokeSession(c4.token), disc4]);
  await h.drive(3);
  assert.equal(h.db.data.blocks.size, 1);
  assert.equal((await h.coordinator.reconcilePending()).resolved, 1);
  assert.equal(h.coordinator.pairGuard(fid(4), fid(5)), false);
  assert.equal((await h.db.sessions.authorize(c4.token)).code, 'SESSION_REVOKED');
  emptyAdmission(h.db);
});

test('SafetyCoordinator: concurrent block vs skip, leave, disconnect, and session revocation remain idempotent with zero double terminal events', async t => {
  const h = await createSafetyLoopback(t);
  const c1 = await h.connect({ user: 1 });
  const c2 = await h.connect({ user: 2 });
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');
  await h.drive(5);
  const matchId = h.engine.state.account(fid(1)).matchId;

  // 1) Fire block from c1 and leave from c2 concurrently!
  const [blockAck, leaveAck] = await Promise.all([
    h.send(c1, 'safety:block', { matchId }),
    h.send(c2, 'match:leave', { searchId: null, matchId })
  ]);
  await h.drive(4);

  assert.equal(blockAck.code, 'BLOCKED');
  assert.ok(['LEFT', 'ALREADY_ENDED', 'STALE_MATCH'].includes(leaveAck.code));
  assert.equal(c1.packets.filter(p => p.event === 'match:ended').length, 1);
  assert.equal(c2.packets.filter(p => p.event === 'match:ended').length, 1);
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.rooms.gauges().active, 0);

  // 2) Concurrent block from c4 vs skip from c5!
  h.advance(250);
  const c4 = await h.connect({ user: 4 });
  const c5 = await h.connect({ user: 5 });
  assert.equal((await h.send(c4, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c5, 'match:join')).code, 'JOINED');
  await h.drive(5);
  const mSkip = h.engine.state.account(fid(4)).matchId;
  const [bSkipAck, skipAck] = await Promise.all([
    h.send(c4, 'safety:block', { matchId: mSkip }),
    h.send(c5, 'match:skip', { matchId: mSkip })
  ]);
  await h.drive(4);
  assert.equal(bSkipAck.code, 'BLOCKED');
  assert.ok(['SKIPPED', 'ALREADY_ENDED', 'STALE_MATCH'].includes(skipAck.code));
  assert.equal(c4.packets.filter(p => p.event === 'match:ended' && p.payload.matchId === mSkip).length, 1);
  assert.equal(c5.packets.filter(p => p.event === 'match:ended' && p.payload.matchId === mSkip).length, 1);
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.rooms.gauges().active, 0);

  // 3) Concurrent block vs pending cancel on reservation + concurrent block vs disconnect on active match!
  const c6 = await h.connect({ user: 6 });
  const old56 = h.db.match({ id: fid(840), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(5), fid(6)] });
  h.advance(1000);
  assert.equal((await h.send(c5, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c6, 'match:join')).code, 'JOINED');
  const gate56 = h.defer();
  h.hooks.set('room:prepare:before', () => gate56.promise);
  await h.engine.step();
  await turn();
  const s6SearchId = h.engine.state.account(fid(6)).search.searchId;
  const b5 = h.send(c5, 'safety:block', { matchId: old56.id });
  const c6Cancel = h.send(c6, 'match:cancel', { searchId: s6SearchId });
  await turn();
  gate56.resolve();
  await h.drive(5);
  const [b5Ack, c6CancelAck] = await Promise.all([b5, c6Cancel]);
  assert.equal(b5Ack.code, 'BLOCKED');
  assert.ok(['CANCELLED', 'ALREADY_CANCELLED', 'STALE_SEARCH'].includes(c6CancelAck.code));
  assert.equal(h.engine.gauges().held, 0);

  // Concurrent block vs counterpart transport disconnect on active match (c1, c3)
  h.advance(1000);
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  const c3 = await h.connect({ user: 3 });
  assert.equal((await h.send(c3, 'match:join')).code, 'JOINED');
  await h.drive(5);
  const m2 = h.engine.state.account(fid(1)).matchId;

  const block2 = h.send(c1, 'safety:block', { matchId: m2 }).catch(() => ({ code: 'DISCONNECTED' }));
  c3.client.disconnect();
  const b2Ack = await block2;
  await h.drive(4);
  assert.ok(['BLOCKED', 'SERVICE_UNAVAILABLE'].includes(b2Ack.code));
  assert.equal(c1.packets.filter(p => p.event === 'match:ended' && p.payload.matchId === m2).length, 1);

  // Concurrent block vs session revocation (pair c1 + c6)
  h.advance(1000);
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c6, 'match:join')).code, 'JOINED');
  await h.drive(5);
  const m3 = h.engine.state.account(fid(1)).matchId;
  const disc1 = new Promise(resolve => (c1.client.connected ? c1.client.once('disconnect', resolve) : resolve()));
  const block3 = h.send(c1, 'safety:block', { matchId: m3 }).catch(() => ({ code: 'DISCONNECTED' }));
  const rev3 = h.db.sessions.revokeSession(c1.token);
  const [b3Ack] = await Promise.all([block3, rev3.catch(e => e), disc1]);
  await h.drive(4);
  assert.ok(['BLOCKED', 'SESSION_REVOKED', 'SERVICE_UNAVAILABLE', 'DISCONNECTED'].includes(b3Ack.code));
  assert.equal(c1.client.connected, false);
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.rooms.gauges().active, 0);
  emptyAdmission(h.db);
});

test('MM-SAFE-017/SEC-024 SafetyCoordinator: committed administrative suspension revokes all sessions, disconnects allowlisted and legacy missing-Origin sockets, and ends active pairing safely', async t => {
  const h = await createSafetyLoopback(t);
  const c1 = await h.connect({ user: 1 });
  const s2Owner = await h.connect({ user: 2, session: 12 });
  const s2Tab = await h.connect({ user: 2, session: 22 });
  const s2Legacy = await h.connect({ user: 2, session: 32, origin: null, transport: 'polling' });
  assert.ok(c1.ok && s2Owner.ok && s2Tab.ok && s2Legacy.ok);

  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(s2Owner, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 1);
  assert.equal(h.rooms.gauges().active, 1);
  const matchId = h.engine.state.account(fid(1)).matchId;

  const rep = await h.send(c1, 'safety:report', { matchId, category: 'harassment' });
  assert.equal(rep.code, 'REPORTED');

  const disconnects = [s2Owner, s2Tab, s2Legacy].map(c => new Promise(resolve => (c.client.connected ? c.client.once('disconnect', resolve) : resolve())));
  const reviewRes = await h.coordinator.review(h.db.actor(3), rep.reportId, {
    operationId: randomUUID(),
    expectedReviewVersion: 0,
    status: 'RESOLVED',
    resolution: 'account_suspended'
  });
  await Promise.all(disconnects);
  await h.drive(3);

  assert.equal(reviewRes.code, 'REVIEW_APPLIED');
  assert.equal(h.db.data.users.get(fid(2)).status, 'disabled');
  for (const sid of [fid(12), fid(22), fid(32)]) {
    assert.ok(h.db.data.sessions.get(sid).revoked_at !== null);
  }
  assert.equal(s2Owner.client.connected, false);
  assert.equal(s2Tab.client.connected, false);
  assert.equal(s2Legacy.client.connected, false);
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.rooms.gauges().active, 0);
  assert.equal(h.fences.gauges().accounts, 0);
  assert.equal(h.coordinator.gauges().pendingOps, 0);

  // Reconnect with any of User 2's JWTs must fail.
  assert.equal((await h.connect({ user: 2, tok: s2Owner.token })).ok, false);
  assert.equal((await h.connect({ user: 2, tok: s2Legacy.token, origin: null, transport: 'polling' })).ok, false);

  // User 1 received generic partner_left (never 'account_suspended') and NO private suspension details!
  const ended1 = c1.packets.find(p => p.event === 'match:ended');
  assert.equal(ended1.payload.reason, 'partner_left');
  assert.equal(JSON.stringify(c1.packets).includes('account_suspended'), false);
  assert.equal(JSON.stringify(c1.packets).includes(fid(2)), false);
  emptyAdmission(h.db);
});

test('MM-SAFE-018/021 SafetyCoordinator: suspension rollback releases fence safely after DB check; unknown suspension stays fenced until reconciled; superseding version/older completion guarded', async t => {
  // 1) Definite suspension rollback verifies active status and releases fence; interrupted match is NEVER restored.
  const h1 = await createSafetyLoopback(t);
  const c1 = await h1.connect({ user: 1 });
  const c2 = await h1.connect({ user: 2 });
  assert.equal((await h1.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h1.send(c2, 'match:join')).code, 'JOINED');
  await h1.drive(5);
  const rep1 = await h1.send(c1, 'safety:report', { matchId: h1.engine.state.account(fid(1)).matchId, category: 'spam' });

  await assert.rejects(
    h1.coordinator.review(h1.db.actor(3), rep1.reportId, {
      operationId: randomUUID(),
      expectedReviewVersion: 99,
      status: 'RESOLVED',
      resolution: 'account_suspended'
    }),
    { code: 'REVIEW_CONFLICT' }
  );
  await h1.drive(4);
  assert.equal(h1.fences.gauges().accounts, 0);
  assert.equal(h1.engine.gauges().matches, 0); // Interrupted match stays ended!
  assert.equal(c2.client.connected, true);
  assert.equal((await h1.send(c2, 'match:status')).snapshot.state, 'IDLE');
  assert.equal((await h1.send(c2, 'match:status')).snapshot.ownership, 'none');

  // 2) Uncertain suspension commit -> keeps account fenced until reconciliation discovers PRESENT and disconnects sockets.
  h1.db.state.hook = sql => { if (sql.startsWith('UPDATE user_reports SET status=')) h1.db.state.fault = 'commit-after'; };
  await assert.rejects(
    h1.coordinator.review(h1.db.actor(3), rep1.reportId, {
      operationId: randomUUID(),
      expectedReviewVersion: 0,
      status: 'RESOLVED',
      resolution: 'account_suspended'
    }),
    { code: 'WRITE_OUTCOME_UNKNOWN' }
  );
  h1.db.state.hook = null;

  assert.equal(h1.fences.gauges().accounts, 1);
  assert.equal(h1.coordinator.gauges().unresolvedReviews, 1);
  assert.equal((await h1.send(c2, 'match:status')).code, 'SERVICE_UNAVAILABLE');

  const s1Summary = await h1.coordinator.reconcilePending();
  assert.equal(s1Summary.resolved, 1);
  await turn();
  assert.equal(c2.client.connected, false);
  assert.equal(h1.fences.gauges().accounts, 0);
  assert.equal(h1.coordinator.gauges().pendingOps, 0);
  assert.equal((await h1.connect({ user: 2, tok: c2.token })).ok, false);
  emptyAdmission(h1.db);

  // 3) Older suspension generation cannot release newer generation AND review version supersession does not overwrite newer decision.
  const h2 = await createSafetyLoopback(t);
  const u1 = await h2.connect({ user: 1 });
  const u2 = await h2.connect({ user: 2 });
  assert.equal((await h2.send(u1, 'match:join')).code, 'JOINED');
  assert.equal((await h2.send(u2, 'match:join')).code, 'JOINED');
  await h2.drive(5);
  const r2 = await h2.send(u1, 'safety:report', { matchId: h2.engine.state.account(fid(1)).matchId, category: 'other' });

  // Admin op1 hits pre-commit WRITE_OUTCOME_UNKNOWN (not committed!) and retains account fence G1.
  h2.db.state.hook = sql => { if (sql.startsWith("UPDATE users SET status='disabled'")) h2.db.state.fault = 'commit-before'; };
  await assert.rejects(
    h2.coordinator.review(h2.db.actor(3), r2.reportId, {
      operationId: randomUUID(),
      expectedReviewVersion: 0,
      status: 'RESOLVED',
      resolution: 'account_suspended'
    }),
    { code: 'WRITE_OUTCOME_UNKNOWN' }
  );
  h2.db.state.hook = null;
  assert.equal(h2.coordinator.gauges().unresolvedReviews, 1);
  assert.equal(h2.fences.gauges().accounts, 1);

  // Older token vs newer account fence test: install a manual newer account fence G2, then test stale op1 rollback/reconcile cannot clear G2!
  const manualG2 = h2.fences.fenceAccount(fid(2));
  // Op1 reconciles ABSENT -> verify User 2 active in DB, attempt release(G1) -> fails safely because G2 is active!
  await h2.coordinator.reconcilePending();
  assert.equal(h2.fences.gauges().accounts, 1, 'stale G1 completion must NEVER clear newer account fence G2');
  assert.equal(h2.fences.allowed({ userId: fid(2), sessionId: fid(12) }), false);
  assert.equal(manualG2.release(), true);
  await turn();

  // Review version supersession test: opA unknown (not committed), then opB succeeds with 'no_action' advancing version 0 -> 1.
  h2.db.state.hook = sql => { if (sql.startsWith("UPDATE users SET status='disabled'")) h2.db.state.fault = 'commit-before'; };
  await assert.rejects(
    h2.coordinator.review(h2.db.actor(3), r2.reportId, {
      operationId: randomUUID(),
      expectedReviewVersion: 0,
      status: 'RESOLVED',
      resolution: 'account_suspended'
    }),
    { code: 'WRITE_OUTCOME_UNKNOWN' }
  );
  h2.db.state.hook = null;

  const opB = await h2.coordinator.review(h2.db.actor(3), r2.reportId, {
    operationId: randomUUID(),
    expectedReviewVersion: 0,
    status: 'RESOLVED',
    resolution: 'no_action'
  });
  assert.equal(opB.code, 'REVIEW_APPLIED');
  assert.equal(h2.db.data.reports.get(r2.reportId).review_version, 1);
  assert.equal(h2.db.data.reports.get(r2.reportId).resolution, 'no_action');

  // Reconcile opA -> discovers SUPERSEDED, does NOT overwrite opB's resolution, sees active DB user -> releases opA's fence cleanly!
  await h2.coordinator.reconcilePending();
  assert.equal(h2.db.data.reports.get(r2.reportId).review_version, 1);
  assert.equal(h2.db.data.reports.get(r2.reportId).resolution, 'no_action');
  assert.equal(h2.db.data.users.get(fid(2)).status, 'active');
  assert.equal(h2.fences.gauges().accounts, 0);
  await turn();
  assert.equal(u2.client.connected, true);
  assert.equal((await h2.send(u2, 'match:status')).code, 'STATE');
  emptyAdmission(h2.db);
});

test('SafetyCoordinator: bounded backlog, single worker concurrency, exponential backoff, maxAttempts exhaustion, and shutdown obligation retention', async t => {
  const h = await createSafetyLoopback(t, { maxPending: 3, maxAttempts: 3 });
  const m1 = h.db.match({ id: fid(850), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(1), fid(2)] });
  const m2 = h.db.match({ id: fid(851), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(1), fid(3)] });
  const m3 = h.db.match({ id: fid(852), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(1), fid(4)] });
  const m4 = h.db.match({ id: fid(853), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(1), fid(5)] });
  const c1 = await h.connect({ user: 1 });
  assert.ok(c1.ok);

  // Fill bounded maxPending=3 with unknown reports on distinct matches.
  h.db.state.hook = sql => { if (sql.startsWith('INSERT INTO user_reports')) h.db.state.fault = 'commit-before'; };
  for (const m of [m1, m2, m3]) {
    const res = await h.send(c1, 'safety:report', { matchId: m.id, category: 'spam' });
    assert.equal(res.code, 'SERVICE_UNAVAILABLE');
  }
  assert.equal(h.coordinator.gauges().pendingOps, 3);
  h.db.state.hook = null;

  // 4th op hits maxPending bound cleanly (BUSY public ack) without evicting any retained fence!
  const overflowAck = await h.send(c1, 'safety:block', { matchId: m4.id });
  assert.equal(overflowAck.ok, false);
  assert.equal(overflowAck.code, 'BUSY');
  assert.equal(h.coordinator.gauges().pendingOps, 3);

  // Exponential backoff + maxAttempts=3 + single-worker coalescing under failing reconciliation.
  let reconcileCalls = 0;
  const gate = h.defer();
  const origReconcile = h.db.repository.reconcileSafety.bind(h.db.repository);
  h.db.repository.reconcileSafety = async op => {
    reconcileCalls++;
    if (reconcileCalls === 1) await gate.promise;
    throw new FoundationError('SERVICE_UNAVAILABLE', 503);
  };

  // Start concurrent reconcilePending calls -> shares one worker
  const p1 = h.coordinator.reconcilePending();
  const p2 = h.coordinator.reconcilePending();
  h.coordinator.kick(); // no-op while active
  assert.equal(h.coordinator.gauges().workerActive, 1);
  gate.resolve();
  const [s1, s2] = await Promise.all([p1, p2]);
  assert.deepEqual(s1, s2);
  assert.equal(s1.attempted, 3);
  assert.equal(s1.failed, 3);
  assert.equal(h.coordinator.gauges().workerActive, 0);

  // Before 1000ms backoff -> dueOnly skips all 3!
  assert.equal((await h.coordinator.reconcilePending()).attempted, 0);
  h.advance(1000);
  assert.equal((await h.coordinator.reconcilePending()).attempted, 3); // attempt 2
  h.advance(1999);
  assert.equal((await h.coordinator.reconcilePending()).attempted, 0);
  h.advance(1);
  const third = await h.coordinator.reconcilePending(); // attempt 3 -> exhausted!
  assert.equal(third.attempted, 3);
  assert.equal(third.exhausted, 3);
  assert.equal(h.coordinator.gauges().exhausted, 3);
  const callsAfterExhaustion = reconcileCalls;

  // Advance clock far into future and trigger kick/reconcilePending -> stays fenced with ZERO uncontrolled DB retries!
  h.advance(100000);
  h.coordinator.kick();
  assert.equal((await h.coordinator.reconcilePending()).attempted, 0);
  assert.equal(reconcileCalls, callsAfterExhaustion);
  assert.equal(h.coordinator.gauges().unresolvedReports, 3);
  assert.equal(h.gateway.gauges().safetyRecovery, 3);

  // Verify shutdown retains obligations rather than silently discarding unresolved fences.
  const gwShut = h.gateway.shutdown();
  const coordShut = h.coordinator.shutdown();
  assert.equal(gwShut.safetyRecovery, 3);
  assert.equal(coordShut.drained, false);
  assert.equal(coordShut.pendingOps, 3);

  // Exhausted block stays fenced as well: test block exhaustion separately
  const hBlk = await createSafetyLoopback(t, { maxAttempts: 2 });
  const blkMatch = hBlk.db.match({ id: fid(860), status: 'ENDED', publication: 'PUBLISHED', endedAt: hBlk.wall() - 2000, users: [fid(1), fid(2)] });
  const u1 = await hBlk.connect({ user: 1 });
  hBlk.db.state.hook = sql => { if (sql.startsWith('INSERT INTO user_blocks')) hBlk.db.state.fault = 'commit-after'; };
  await hBlk.send(u1, 'safety:block', { matchId: blkMatch.id });
  hBlk.db.state.hook = null;
  let blkCalls = 0;
  hBlk.db.repository.reconcileSafety = async () => { blkCalls++; throw new FoundationError('SERVICE_UNAVAILABLE', 503); };
  await hBlk.coordinator.reconcilePending(); // attempt 1
  hBlk.advance(1000);
  await hBlk.coordinator.reconcilePending(); // attempt 2 -> exhausted
  hBlk.advance(60000);
  await hBlk.coordinator.reconcilePending();
  assert.equal(blkCalls, 2);
  assert.equal(hBlk.coordinator.gauges().exhausted, 1);
  assert.equal(hBlk.coordinator.pairPending(fid(1), fid(2)), true);
  assert.equal(hBlk.coordinator.pairGuard(fid(1), fid(2)), false);

  h.db.repository.reconcileSafety = origReconcile;

  // Simulated restart after shutdown while obligations existed: new epoch + fresh coordinator inspects retained DB history cleanly.
  const hRestart = await createSafetyLoopback(t);
  const repoRestart = h.db.makeRepository({ serverEpoch: fid(999) });
  // Persist a committed block/report directly in repoRestart scope to confirm restart reconciliation does not restore interrupted matches.
  const interrupted = h.db.match({ id: fid(870), status: 'ACTIVE', publication: 'UNPUBLISHED', users: [fid(1), fid(2)], epoch: fid(888) });
  h.db.data.blocks.set(`${fid(1)}:${fid(2)}`, { blocker_id: fid(1), blocked_id: fid(2), created_at: h.wall() - 100 });
  assert.deepEqual(await repoRestart.classifyInterrupted(interrupted.id), { ...h.db.data.matches.get(interrupted.id), status: 'ENDED', publication_state: 'UNCERTAIN' });
  const blkCheck = await repoRestart.reconcileSafety({ kind: 'block', matchId: interrupted.id, blockerId: fid(1), blockedId: fid(2), actorId: fid(1), actorSessionId: fid(11) });
  assert.equal(blkCheck.outcome, 'PRESENT');
  assert.equal(hRestart.engine.gauges().matches, 0);

  emptyAdmission(h.db);
  emptyAdmission(hBlk.db);
  emptyAdmission(hRestart.db);
});

test('MM-SEC-022 SafetyCoordinator: no counterpart, session, socket, roomKey, email, or private block/report reason leaked in ordinary payloads, and zero leaked resources', async t => {
  const h = await createSafetyLoopback(t);
  const c1 = await h.connect({ user: 1 });
  const c2 = await h.connect({ user: 2 });
  const sec1 = await h.connect({ user: 1, session: 19 });
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');
  await h.drive(5);
  const matchId = h.engine.state.account(fid(1)).matchId;

  const repAck = await h.send(c1, 'safety:report', { matchId, category: 'hate_or_discrimination' });
  const blkAck = await h.send(c1, 'safety:block', { matchId });
  await h.drive(3);

  const c2Blob = JSON.stringify(c2.packets);
  const secMatchBlob = JSON.stringify(sec1.packets.filter(p => p.event !== 'authenticated'));
  assert.equal(c2Blob.includes(fid(1)), false, 'must not expose reporter/partner account ID');
  assert.equal(secMatchBlob.includes(fid(2)), false, 'secondary must not expose partner account ID');
  for (const blob of [c2Blob, secMatchBlob]) {
    assert.equal(blob.includes(fid(11)), false, 'must not expose session ID');
    assert.equal(blob.includes('hate_or_discrimination'), false, 'must not expose private report category');
    assert.equal(blob.includes('blocked'), false, 'must not expose internal blocked reason');
    assert.equal(blob.includes('college.test'), false, 'must not expose email/domain');
    assert.equal(blob.includes(repAck.reportId), false, 'must not leak private reportId to counterpart/secondary');
  }
  assert.equal(blkAck.code, 'BLOCKED');
  assert.equal(JSON.stringify(blkAck).includes(fid(2)), false);
  assert.equal(JSON.stringify(blkAck).includes('blocked'), false);
  assert.equal(h.rooms.gauges().rooms, 0);
  assert.equal(h.rooms.gauges().active, 0);
  assert.equal(h.rooms.gauges().cleanupPending, 0);
  assert.equal(h.rooms.gauges().pendingJoins, 0);
  assert.equal(h.engine.gauges().held, 0);
  assert.equal(h.engine.gauges().queued, 0);
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.coordinator.gauges().pendingOps, 0);
  assert.equal(h.gateway.gauges().safetyRecovery, 0);
  emptyAdmission(h.db);
});

test('SafetyCoordinator: late post-complete deadline uncertainty, per-pair mutex deadline expiry, and critical-maintenance admission saturation remain fail-closed', async t => {
  const h = await createSafetyLoopback(t);
  const m1 = h.db.match({ id: fid(880), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(1), fid(2)] });
  const c1 = await h.connect({ user: 1 });
  assert.ok(c1.ok);

  // 1) Late uncertainty arriving AFTER apparent fence.complete() (deadline expires post-commit) still retains exact recovery gate!
  const blkToken = await h.db.repository.withDeadline({}, () => h.coordinator.effects.beginPair({
    actor: h.db.actor(1),
    matchId: m1.id,
    counterpartId: fid(2)
  }));
  h.db.data.blocks.set(`${fid(1)}:${fid(2)}`, { blocker_id: fid(1), blocked_id: fid(2), created_at: h.wall() });
  await h.db.repository.withDeadline({}, () => h.coordinator.effects.afterBlock({
    actor: h.db.actor(1),
    matchId: m1.id,
    counterpartId: fid(2),
    result: { created: true }
  }));
  await blkToken.complete();
  // Simulated late NOTIFICATION_PENDING arriving after complete() finished!
  await blkToken.unknown({ kind: 'block', matchId: m1.id, blockerId: fid(1), blockedId: fid(2), actorId: fid(1), actorSessionId: fid(11) });
  assert.equal(h.coordinator.pairPending(fid(1), fid(2)), true);
  assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), false);
  assert.equal(h.coordinator.gauges().unresolvedPairs, 1);

  // 2) Admission saturation on critical-maintenance fails reconciliation cleanly into backoff without clearing fence.
  const holdCrit1 = h.defer();
  const sat1 = h.db.repository.admission.run('critical-maintenance', () => holdCrit1.promise);
  await turn();

  const recP = h.coordinator.reconcilePending();
  for (let i = 0; i < 40 && h.db.repository.admission.snapshot()['critical-maintenance'].waiting === 0; i++) await turn();
  assert.equal(h.db.repository.admission.snapshot()['critical-maintenance'].waiting, 1);
  h.advance(1000); // expire critical-maintenance admission wait on injected clock
  const failingSummary = await recP;
  assert.equal(failingSummary.attempted, 1);
  assert.equal(failingSummary.failed, 1);
  assert.equal(h.coordinator.pairPending(fid(1), fid(2)), true);
  assert.equal(h.coordinator.gauges().unresolvedPairs, 1);

  holdCrit1.resolve();
  await sat1;

  // 3) Advance past backoff -> DB reconciles PRESENT -> settles recovery while preserving committed block.
  h.advance(1000);
  const okSummary = await h.coordinator.reconcilePending();
  assert.equal(okSummary.resolved, 1);
  assert.equal(h.coordinator.gauges().pendingOps, 0);
  assert.equal(h.coordinator.pairPending(fid(1), fid(2)), false);
  assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), false);

  // 4) Per-pair waiter deadline expiry cleanly releases lock waiter without wedging subsequent operations (fresh pair 3, 4).
  const m34 = h.db.match({ id: fid(881), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(3), fid(4)] });
  const holder = await h.db.repository.withDeadline({}, () => h.coordinator.effects.beginPair({
    actor: h.db.actor(3),
    matchId: m34.id,
    counterpartId: fid(4)
  }));
  await assert.rejects(
    h.db.repository.withDeadline({ timeoutMs: 25 }, budget => {
      const p = h.coordinator.effects.beginPair({ actor: h.db.actor(4), matchId: m34.id, counterpartId: fid(3) });
      p.catch(() => {});
      const observed = observeDeadline(budget, p);
      h.advance(30);
      return observed;
    }),
    err => err?.code === 'SERVICE_UNAVAILABLE' || err?.code === 'DB_OPERATION_TIMEOUT'
  );
  await holder.rollback();
  assert.equal(h.coordinator.gauges().activePairs, 0);
  assert.equal(h.coordinator.pairPending(fid(3), fid(4)), false);
  assert.equal(h.coordinator.pairGuard(fid(3), fid(4)), true);
  emptyAdmission(h.db);
});

test('Correction 1: concurrent report retry waiting on mutex rechecks unresolved gate without dispatching a duplicate write or inventing reportId', async t => {
  const h = await createSafetyLoopback(t);
  const oldMatch = h.db.match({ id: fid(910), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(1), fid(2)] });
  const c1 = await h.connect({ user: 1 });
  const c3 = await h.connect({ user: 3 });
  const c4 = await h.connect({ user: 4 });
  assert.ok(c1.ok && c3.ok && c4.ok);

  // Keep unrelated match (3, 4) active to verify non-punitive behavior under report uncertainty.
  assert.equal((await h.send(c3, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c4, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 1);

  let serviceReportCalls = 0;
  let capturedReportId = null;
  const origServiceReport = h.service.report.bind(h.service);
  h.service.report = async (actor, matchId, category, options) => {
    serviceReportCalls++;
    capturedReportId ??= options?.reportId;
    return origServiceReport(actor, matchId, category, options);
  };

  const gateA = h.defer();
  let insertCount = 0;
  h.db.state.hook = sql => {
    if (sql.startsWith('INSERT INTO user_reports')) {
      insertCount++;
      h.db.state.hook = null;
      h.db.state.fault = 'commit-after';
      return gateA.promise;
    }
  };

  // Report A acquires mutex and pauses before DB commit completes (will end with WRITE_OUTCOME_UNKNOWN).
  const repAPromise = h.send(c1, 'safety:report', { matchId: oldMatch.id, category: 'harassment' });
  for (let i = 0; i < 60 && h.coordinator.gauges().activeReports === 0; i++) await turn();
  assert.equal(h.coordinator.gauges().activeReports, 1);

  // Report B (distinct requestId) queues behind Report A on the exact same report mutex.
  const repBPromise = h.send(c1, 'safety:report', { matchId: oldMatch.id, category: 'spam' });
  await turn();
  await turn();

  // Unblock Report A -> hits commit-after WRITE_OUTCOME_UNKNOWN and releases mutex -> Report B enters mutex and MUST NOT dispatch service.report!
  gateA.resolve();
  const [ackA, ackB] = await Promise.all([repAPromise, repBPromise]);

  assert.equal(ackA.ok, false);
  assert.equal(ackA.code, 'SERVICE_UNAVAILABLE');
  assert.equal(ackB.ok, false);
  assert.equal(ackB.code, 'SERVICE_UNAVAILABLE');
  assert.equal(serviceReportCalls, 1, 'Report B must recheck unresolved gate after mutex acquisition and never dispatch a second service.report');
  assert.equal(insertCount, 1);
  assert.equal(h.db.data.reports.size, 1);
  const stableRow = [...h.db.data.reports.values()][0];
  assert.equal(stableRow.id, capturedReportId);
  assert.equal(h.coordinator.unresolved()[0].reportId, capturedReportId);

  // Reporter account and unrelated match remain completely healthy/active.
  assert.equal(h.fences.gauges().accounts, 0);
  assert.equal(h.engine.gauges().matches, 1);
  assert.equal((await h.send(c1, 'match:status')).snapshot.state, 'IDLE');

  // Reconcile clears the single gate, then retry gets DUPLICATE_REPORT with original stable reportId.
  const rec = await h.coordinator.reconcilePending();
  assert.equal(rec.resolved, 1);
  assert.equal(h.coordinator.gauges().pendingOps, 0);
  h.advance(600000);
  const dup = await h.send(c1, 'safety:report', { matchId: oldMatch.id, category: 'spam' });
  assert.equal(dup.code, 'DUPLICATE_REPORT');
  assert.equal(dup.reportId, capturedReportId);
  emptyAdmission(h.db);
});

test('Correction 2: confirmed-block cache saturation (maxBlockedPairs=1) fails closed for A-B, C-D, and pre-publication, and recovers safely without stale decisions', async t => {
  const h = await createSafetyLoopback(t, { maxBlockedPairs: 1 });
  const c1 = await h.connect({ user: 1 });
  const c2 = await h.connect({ user: 2 });
  const c3 = await h.connect({ user: 3 });
  const c4 = await h.connect({ user: 4 });
  const c5 = await h.connect({ user: 5 });
  const c6 = await h.connect({ user: 6 });
  assert.ok(c1.ok && c2.ok && c3.ok && c4.ok && c5.ok && c6.ok);

  // Match A-B and commit block A-B (fills maxBlockedPairs=1).
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');
  await h.drive(5);
  const m12 = h.engine.state.account(fid(1)).matchId;
  assert.equal((await h.send(c1, 'safety:block', { matchId: m12 })).code, 'BLOCKED');
  await h.drive(3);
  assert.equal(h.coordinator.gauges().blockedPairs, 1);
  assert.equal(h.coordinator.gauges().blockedCacheSaturated, 0);
  assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), false);

  // Match C-D and commit block C-D -> saturates maxBlockedPairs=1 WITHOUT evicting or allowing A-B!
  h.advance(1000);
  assert.equal((await h.send(c3, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c4, 'match:join')).code, 'JOINED');
  await h.drive(5);
  const m34 = h.engine.state.account(fid(3)).matchId;
  assert.equal((await h.send(c3, 'safety:block', { matchId: m34 })).code, 'BLOCKED');
  await h.drive(3);

  assert.equal(h.coordinator.gauges().blockedPairs, 1, 'blockedPairs memory must stay bounded <= maxBlockedPairs');
  assert.equal(h.coordinator.gauges().blockedCacheSaturated, 1);
  assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), false, 'A-B must stay disallowed');
  assert.equal(h.coordinator.pairGuard(fid(3), fid(4)), false, 'C-D must stay disallowed');
  assert.equal(h.coordinator.pairGuard(fid(5), fid(6)), false, 'unrelated pairs fail closed while saturated');

  // Calling reconcilePending while all 4 users still remain online/active in engine cannot drop saturation.
  const preRec = await h.coordinator.reconcilePending();
  assert.equal(preRec.blockedCacheSaturated, 1);
  assert.equal(h.coordinator.pairGuard(fid(1), fid(2)), false);
  assert.equal(h.coordinator.pairGuard(fid(3), fid(4)), false);

  // Even if E-F join queue while saturated (or any active scan exists), pairing & pre-publication fail closed; recovery refuses while queued>0!
  h.advance(1000);
  assert.equal((await h.send(c5, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c6, 'match:join')).code, 'JOINED');
  await h.drive(4);
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal((await h.coordinator.reconcilePending()).blockedCacheSaturated, 1, 'must refuse recovery while queued searches exist');

  // Cancel E-F and disconnect A-B cleanly, then advance past offlineMs so engine sweeps offline A-B completely out of memory.
  await h.send(c5, 'match:cancel', { searchId: h.engine.state.account(fid(5)).search.searchId });
  await h.send(c6, 'match:cancel', { searchId: h.engine.state.account(fid(6)).search.searchId });
  c1.client.disconnect();
  c2.client.disconnect();
  for (let i = 0; i < 60 && (h.engine.state.connectionsFor(fid(1)).length || h.engine.state.connectionsFor(fid(2)).length); i++) await turn();

  // Before offlineMs expires, A-B still retained offline in MatchState -> recovery still refuses!
  assert.equal((await h.coordinator.reconcilePending()).blockedCacheSaturated, 1);

  h.advance(POLICY.offlineMs + 1000);
  await h.engine.step();
  assert.equal(h.engine.state.account(fid(1)), null);
  assert.equal(h.engine.state.account(fid(2)), null);

  // Now engine has zero queued/held/jobs/matches and only {3,4,5,6} retained (1 active durable block C-D <= maxBlockedPairs=1).
  const rec = await h.coordinator.reconcilePending();
  assert.equal(rec.blockedCacheSaturated, 0);
  assert.equal(h.coordinator.gauges().blockedCacheSaturated, 0);
  assert.equal(h.coordinator.gauges().blockedPairs, 1);
  assert.equal(h.coordinator.pairGuard(fid(3), fid(4)), false, 'remaining active block C-D preserved');
  assert.equal(h.coordinator.pairGuard(fid(5), fid(6)), true, 'unrelated pair E-F recovered');

  // Unrelated pair E-F can match again cleanly after recovery.
  h.advance(1000);
  assert.equal((await h.send(c5, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c6, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 1);

  // Durable check proof: if A and B reconnect later, durable user_blocks prevents any pairing/publication!
  const aBack = await h.connect({ user: 1, session: 91 });
  const bBack = await h.connect({ user: 2, session: 92 });
  assert.ok(aBack.ok && bBack.ok);
  assert.equal((await h.send(aBack, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(bBack, 'match:join')).code, 'JOINED');
  await h.drive(6);
  assert.equal(h.engine.gauges().matches, 1, 'only E-F matched; reconnected A-B remain durably blocked');
  assert.equal(h.engine.state.account(fid(1)).state, 'QUEUED');
  assert.equal(h.engine.state.account(fid(2)).state, 'QUEUED');
  emptyAdmission(h.db);
});

test('Correction 3: reserved recovery capacity, atomic late completion conversion (report & block), no substitute reportId, and fail-closed overflow', async t => {
  // Part A: Pre-reserved capacity blocks concurrent overflow BEFORE DB write and atomically converts late post-commit errors (report & block).
  const h = await createSafetyLoopback(t, { maxPending: 2 });
  const m1 = h.db.match({ id: fid(920), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(1), fid(2)] });
  const m2 = h.db.match({ id: fid(921), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(1), fid(3)] });
  const m3 = h.db.match({ id: fid(922), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(3), fid(4)] });
  const c1 = await h.connect({ user: 1 });
  const c3 = await h.connect({ user: 3 });
  const c5 = await h.connect({ user: 5 });
  const c6 = await h.connect({ user: 6 });
  assert.ok(c1.ok && c3.ok && c5.ok && c6.ok);

  // Keep active match (5, 6) running cleanly.
  assert.equal((await h.send(c5, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c6, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 1);

  // Slot 1/2 occupied by unresolved report on m1.
  h.db.state.hook = sql => { if (sql.startsWith('INSERT INTO user_reports')) h.db.state.fault = 'commit-before'; };
  assert.equal((await h.send(c1, 'safety:report', { matchId: m1.id, category: 'spam' })).code, 'SERVICE_UNAVAILABLE');
  h.db.state.hook = null;
  assert.equal(h.coordinator.gauges().pendingOps, 1);

  // Start Slot 2/2 as safety:report on m2; pause INSIDE repository.report after DB commit, expire deadline (late completion error!).
  let blockServiceCalls = 0;
  const origBlock = h.service.block.bind(h.service);
  h.service.block = async (...args) => { blockServiceCalls++; return origBlock(...args); };

  const afterRepCommitGate = h.defer();
  const origRepoReport = h.db.repository.report.bind(h.db.repository);
  h.db.repository.report = async (...args) => {
    const res = await origRepoReport(...args);
    await afterRepCommitGate.promise;
    return res;
  };

  const rep2P = h.send(c1, 'safety:report', { matchId: m2.id, category: 'harassment' });
  for (let i = 0; i < 60 && h.coordinator.gauges().reservedSlots === 0; i++) await turn();
  assert.equal(h.coordinator.gauges().pendingOps, 1);
  assert.equal(h.coordinator.gauges().reservedSlots, 1);

  // Another user c3 reaches coordinator.execute directly while 1 pending + 1 reserved === maxPending (2): must reject BUSY BEFORE service.block!
  const overflowBlk = await h.send(c3, 'safety:block', { matchId: m3.id });
  assert.equal(overflowBlk.code, 'BUSY');
  assert.equal(blockServiceCalls, 0);

  // Advance clock PAST 8s deadline, then let repository.report return cleanly -> late NOTIFICATION_PENDING commits into slot 2 atomically!
  h.advance(9000);
  afterRepCommitGate.resolve();
  const rep2Ack = await rep2P;
  for (let i = 0; i < 60 && h.coordinator.gauges().reservedSlots > 0; i++) await turn();
  assert.equal(rep2Ack.code, 'SERVICE_UNAVAILABLE');
  assert.equal(h.coordinator.gauges().pendingOps, 2, 'atomic transfer keeps pendingOps == maxPending');
  assert.equal(h.coordinator.gauges().reservedSlots, 0);
  assert.equal(h.coordinator.gauges().unresolvedReports, 2);
  assert.equal(h.coordinator.gauges().failClosed, 0);
  assert.equal(h.fences.gauges().accounts, 0, 'non-punitive report uncertainty must not fence reporter');
  assert.equal(h.engine.gauges().matches, 1);
  h.db.repository.report = origRepoReport;

  // Reconcile both reports cleanly -> capacity returns to 0/2. c1 was NOT suspended and can reconnect cleanly after gateway timeout disconnect.
  assert.equal((await h.coordinator.reconcilePending()).resolved, 2);
  assert.equal(h.coordinator.gauges().pendingOps, 0);
  const c1b = await h.connect({ user: 1, session: 71 });
  assert.ok(c1b.ok);

  // Now test late completion error on safety:block (after fence.complete()) when 1 pending + 1 active block === maxPending(2)!
  h.db.state.hook = sql => { if (sql.startsWith('INSERT INTO user_reports')) h.db.state.fault = 'commit-before'; };
  assert.equal((await h.send(c1b, 'safety:report', { matchId: m1.id, category: 'spam' })).code, 'SERVICE_UNAVAILABLE');
  h.db.state.hook = null;

  let reportServiceCalls = 0;
  const origServiceReport = h.service.report.bind(h.service);
  h.service.report = async (...args) => { reportServiceCalls++; return origServiceReport(...args); };

  const afterFenceCompleteGate = h.defer();
  const origServiceBlock = h.service.block.bind(h.service);
  h.service.block = async (actor, matchId) => {
    const res = await origServiceBlock(actor, matchId);
    // Simulate deadline expiring right AFTER fence.complete() returned inside execute()!
    h.advance(9000);
    await afterFenceCompleteGate.promise;
    return res;
  };
  const blk2P = h.send(c1b, 'safety:block', { matchId: m2.id });
  for (let i = 0; i < 60 && h.coordinator.gauges().reservedSlots === 0; i++) await turn();
  // Concurrent cross-user c3 report hits BUSY in coordinator.execute BEFORE touching service.report/DB!
  const overflowRep = await h.send(c3, 'safety:report', { matchId: m3.id, category: 'other' });
  assert.equal(overflowRep.code, 'BUSY');
  assert.equal(reportServiceCalls, 0);

  afterFenceCompleteGate.resolve();
  const blk2Ack = await blk2P;
  for (let i = 0; i < 60 && h.coordinator.gauges().reservedSlots > 0; i++) await turn();
  assert.equal(blk2Ack.code, 'SERVICE_UNAVAILABLE');
  assert.equal(h.coordinator.gauges().pendingOps, 2, 'late post-complete block error must convert atomically within maxPending');
  assert.equal(h.coordinator.gauges().reservedSlots, 0);
  assert.equal(h.coordinator.gauges().unresolvedPairs, 1);
  assert.equal(h.coordinator.pairPending(fid(1), fid(3)), true);
  assert.equal(h.coordinator.pairGuard(fid(1), fid(3)), false);
  h.service.block = origServiceBlock;
  h.service.report = origServiceReport;
  assert.equal((await h.coordinator.reconcilePending()).resolved, 2);

  // Part B: Direct retainUncertain without reportId (must NEVER fabricate substitute reportId) & unreserved maxPending=1 saturation fail closed safely.
  const hSat = await createSafetyLoopback(t, { maxPending: 1 });
  const sm1 = hSat.db.match({ id: fid(930), status: 'ENDED', publication: 'PUBLISHED', endedAt: hSat.wall() - 2000, users: [fid(1), fid(2)] });
  const sm2 = hSat.db.match({ id: fid(931), status: 'ENDED', publication: 'PUBLISHED', endedAt: hSat.wall() - 2000, users: [fid(3), fid(4)] });
  const sc1 = await hSat.connect({ user: 1 });

  hSat.db.state.hook = sql => { if (sql.startsWith('INSERT INTO user_reports')) hSat.db.state.fault = 'commit-before'; };
  assert.equal((await hSat.send(sc1, 'safety:report', { matchId: sm1.id, category: 'spam' })).code, 'SERVICE_UNAVAILABLE');
  hSat.db.state.hook = null;
  const preservedReportId = hSat.coordinator.unresolved()[0].reportId;

  // Missing reportId must never invent a substitute UUID and must fail closed without dropping existing obligation.
  const fabricatedAttempt = hSat.coordinator.retainUncertain({
    event: 'safety:report',
    actor: hSat.db.actor(3),
    payload: { requestId: randomUUID(), matchId: sm2.id, category: 'other' },
    error: new FoundationError('WRITE_OUTCOME_UNKNOWN', 503, { outcome: 'UNKNOWN' })
  });
  assert.deepEqual(fabricatedAttempt, { accepted: false, systemFailClosed: true, fenceAccount: false });
  assert.equal(hSat.coordinator.gauges().pendingOps, 1);
  assert.equal(hSat.coordinator.unresolved()[0].reportId, preservedReportId, 'existing obligation must never be dropped');
  assert.equal(hSat.coordinator.gauges().failClosed, 1);
  assert.equal(hSat.fences.gauges().accounts, 0, 'never suspend reporting user account');
  assert.equal(hSat.db.data.users.get(fid(3)).status, 'active');

  // Separately verify post-complete unreserved blkToken.unknown at maxPending=1 fails closed without exceeding maxPending.
  const hBlkSat = await createSafetyLoopback(t, { maxPending: 1 });
  const bm1 = hBlkSat.db.match({ id: fid(932), status: 'ENDED', publication: 'PUBLISHED', endedAt: hBlkSat.wall() - 2000, users: [fid(1), fid(2)] });
  const bm2 = hBlkSat.db.match({ id: fid(933), status: 'ENDED', publication: 'PUBLISHED', endedAt: hBlkSat.wall() - 2000, users: [fid(3), fid(4)] });
  const blkTok = await hBlkSat.db.repository.withDeadline({}, () => hBlkSat.coordinator.effects.beginPair({
    actor: hBlkSat.db.actor(1), matchId: bm1.id, counterpartId: fid(2)
  }));
  await blkTok.complete();
  // Fill maxPending=1 via an unresolved report.
  const bsc3 = await hBlkSat.connect({ user: 3 });
  hBlkSat.db.state.hook = sql => { if (sql.startsWith('INSERT INTO user_reports')) hBlkSat.db.state.fault = 'commit-before'; };
  assert.equal((await hBlkSat.send(bsc3, 'safety:report', { matchId: bm2.id, category: 'spam' })).code, 'SERVICE_UNAVAILABLE');
  hBlkSat.db.state.hook = null;
  await assert.rejects(
    blkTok.unknown({ kind: 'block', matchId: bm1.id, blockerId: fid(1), blockedId: fid(2), actorId: fid(1), actorSessionId: fid(11) }),
    { code: 'SERVICE_UNAVAILABLE' }
  );
  assert.equal(hBlkSat.coordinator.gauges().pendingOps, 1, 'pendingOps must NEVER exceed maxPending=1');
  assert.equal(hBlkSat.coordinator.gauges().failClosed, 1);
  assert.equal(hBlkSat.coordinator.pairGuard(fid(1), fid(2)), false);
  // Existing preserved report can still be reconciled cleanly after system fail-closed posture.
  assert.equal((await hBlkSat.coordinator.reconcilePending()).resolved, 1);
  emptyAdmission(h.db);
  emptyAdmission(hSat.db);
  emptyAdmission(hBlkSat.db);
});

test('Correction 4: settle() obeys explicit and inherited deadlines on non-settling promises and preserves fences across late settlement', async t => {
  // 1) Non-settling service.report with explicit settle timeout budget.
  const h1 = await createSafetyLoopback(t, { settleTimeoutMs: 500 });
  const m1 = h1.db.match({ id: fid(940), status: 'ENDED', publication: 'PUBLISHED', endedAt: h1.wall() - 2000, users: [fid(1), fid(2)] });
  const hungReport = h1.defer();
  h1.service.report = () => hungReport.promise;

  const execP = h1.coordinator.execute({
    event: 'safety:report',
    requestId: randomUUID(),
    matchId: m1.id,
    category: 'spam',
    actor: h1.db.actor(1)
  });
  execP.catch(() => {});
  for (let i = 0; i < 40 && h1.coordinator.gauges().reservedSlots === 0; i++) await turn();

  h1.coordinator.shutdown();
  const settleP1 = h1.coordinator.settle({ timeoutMs: 25 });
  await turn();
  h1.advance(25);
  const res1 = await settleP1;
  assert.equal(res1.drained, false);
  assert.equal(res1.timedOut, true);
  assert.equal(res1.reservedSlots, 1);
  assert.equal(res1.coordinatorOpen, true, 'must not destroy root while in-flight promise remains unsettled');

  // Late rejection settles cleanly with zero unhandled rejections.
  hungReport.reject(new FoundationError('WRITE_OUTCOME_UNKNOWN', 503, {
    operation: { kind: 'report', reportId: randomUUID(), matchId: m1.id, reporterId: fid(1), subjectId: fid(2), actorId: fid(1), actorSessionId: fid(11) },
    outcome: 'UNKNOWN'
  }));
  await assert.rejects(execP, { code: 'WRITE_OUTCOME_UNKNOWN' });
  const afterLate1 = await h1.coordinator.settle({ timeoutMs: 25 });
  assert.equal(afterLate1.timedOut, false);
  assert.equal(afterLate1.drained, false, 'retained unknown report preserves non-drained state');
  assert.equal(afterLate1.pendingOps, 1);
  assert.equal(afterLate1.coordinatorOpen, false);

  // 2) Non-settling reconcileSafety with inherited withDeadline budget preserves pending ops and fences.
  const h2 = await createSafetyLoopback(t);
  const m2 = h2.db.match({ id: fid(941), status: 'ENDED', publication: 'PUBLISHED', endedAt: h2.wall() - 2000, users: [fid(1), fid(2)] });
  const c1 = await h2.connect({ user: 1 });
  h2.db.state.hook = sql => { if (sql.startsWith('INSERT INTO user_reports')) h2.db.state.fault = 'commit-before'; };
  assert.equal((await h2.send(c1, 'safety:report', { matchId: m2.id, category: 'spam' })).code, 'SERVICE_UNAVAILABLE');
  h2.db.state.hook = null;
  const savedReportId = h2.coordinator.unresolved()[0].reportId;

  const hungReconcile = h2.defer();
  h2.db.repository.reconcileSafety = () => hungReconcile.promise;
  const recP = h2.coordinator.reconcilePending();
  recP.catch(() => {});
  for (let i = 0; i < 40 && h2.coordinator.gauges().workerActive === 0; i++) await turn();
  assert.equal(h2.coordinator.gauges().workerActive, 1);

  h2.coordinator.shutdown();
  let inheritedSettle = null;
  await assert.rejects(
    h2.db.repository.withDeadline({ timeoutMs: 30 }, async () => {
      const p = h2.coordinator.settle();
      h2.advance(30);
      inheritedSettle = await p;
    }),
    { code: 'DB_OPERATION_TIMEOUT' }
  );
  assert.equal(inheritedSettle.drained, false);
  assert.equal(inheritedSettle.timedOut, true);
  assert.equal(inheritedSettle.workerActive, 1);
  assert.equal(inheritedSettle.pendingOps, 1);
  assert.equal(h2.coordinator.unresolved()[0].reportId, savedReportId, 'unresolved record must be preserved across settle timeout');

  // Late failure of non-settling reconciliation cleans up safely without unhandled rejections or clearing fence.
  hungReconcile.reject(new FoundationError('SERVICE_UNAVAILABLE', 503));
  const recSummary = await recP;
  assert.equal(recSummary.failed, 1);
  assert.equal(recSummary.remaining, 1);
  assert.equal(h2.coordinator.gauges().workerActive, 0);
  assert.equal(h2.coordinator.gauges().unresolvedReports, 1);
  assert.equal(h2.coordinator.gauges().coordinatorOpen, false);
  emptyAdmission(h1.db);
  emptyAdmission(h2.db);
});

test('Correction 5: concurrent block committed during delayed cache recovery read invalidates stale snapshot and preserves E-F exclusion until clean recovery', async t => {
  const h = await createSafetyLoopback(t, { maxBlockedPairs: 1, users: [1, 2, 3, 4, 5, 6, 7, 8] });
  const c1 = await h.connect({ user: 1 });
  const c2 = await h.connect({ user: 2 });
  const c3 = await h.connect({ user: 3 });
  const c4 = await h.connect({ user: 4 });
  const c5 = await h.connect({ user: 5 });
  const c6 = await h.connect({ user: 6 });
  assert.ok(c1.ok && c2.ok && c3.ok && c4.ok && c5.ok && c6.ok);
  const oldMatchEF = h.db.match({ id: fid(950), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(5), fid(6)] });

  // 1-2. Commit A-B and C-D to trigger confirmed-block cache saturation (maxBlockedPairs=1).
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal((await h.send(c1, 'safety:block', { matchId: h.engine.state.account(fid(1)).matchId })).code, 'BLOCKED');
  await h.drive(3);

  h.advance(1000);
  assert.equal((await h.send(c3, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c4, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal((await h.send(c3, 'safety:block', { matchId: h.engine.state.account(fid(3)).matchId })).code, 'BLOCKED');
  await h.drive(3);
  assert.equal(h.coordinator.gauges().blockedCacheSaturated, 1);

  // 3. Let A-D disconnect and expire offline, leaving E and F online cleanly and engine quiescent.
  for (const conn of [c1, c2, c3, c4]) conn.client.disconnect();
  for (let i = 0; i < 60 && [1, 2, 3, 4].some(n => h.engine.state.connectionsFor(fid(n)).length); i++) await turn();
  h.advance(POLICY.offlineMs + 1000);
  await h.engine.step();
  for (const n of [1, 2, 3, 4]) assert.equal(h.engine.state.account(fid(n)), null);
  assert.equal(h.engine.gauges().accounts, 2);

  // 4. Begin cache recovery and delay the E-F DB read AFTER it observes empty Set()!
  let readStarted = false;
  let readerCalls = 0;
  const readGate = h.defer();
  const origBlocks = h.engine.reader.blocks.bind(h.engine.reader);
  h.engine.reader.blocks = async (anchor, candidates) => {
    readerCalls++;
    const result = await origBlocks(anchor, candidates);
    if (readerCalls === 1) {
      readStarted = true;
      await readGate.promise;
    }
    return result;
  };

  const recP1 = h.coordinator.reconcilePending();
  for (let i = 0; i < 60 && !readStarted; i++) await turn();
  assert.equal(readStarted, true);
  assert.equal(h.coordinator.gauges().workerActive, 1);

  // Coalesced kick while active worker runs must remain single-worker.
  h.coordinator.kick();
  assert.equal(h.coordinator.gauges().workerActive, 1);

  // 5. Commit new E-F block completely while delayed DB read is suspended, leaving engine quiescent again!
  assert.equal((await h.send(c5, 'safety:block', { matchId: oldMatchEF.id })).code, 'BLOCKED');
  assert.equal(h.db.data.blocks.has(`${fid(5)}:${fid(6)}`), true);
  assert.equal(h.engine.gauges().queued, 0);
  assert.equal(h.engine.gauges().held, 0);
  assert.equal(h.engine.gauges().matches, 0);

  // 6. Resolve delayed stale read returning previously observed empty Set() -> recovery MUST reject stale snapshot!
  readGate.resolve();
  const summary1 = await recP1;
  assert.equal(summary1.blockedCacheSaturated, 1, 'intervening block E-F must invalidate recovery snapshot');
  assert.equal(h.coordinator.gauges().blockedCacheSaturated, 1);
  assert.ok(h.coordinator.gauges().cacheRecoveryInvalidations >= 1);
  assert.equal(h.coordinator.pairGuard(fid(5), fid(6)), false, 'pairGuard(E,F) MUST remain false');

  // Unrelated G & H cannot prematurely pair while saturated.
  const c7 = await h.connect({ user: 7 });
  const c8 = await h.connect({ user: 8 });
  assert.ok(c7.ok && c8.ok);
  assert.equal((await h.send(c7, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c8, 'match:join')).code, 'JOINED');
  await h.drive(4);
  assert.equal(h.engine.gauges().matches, 0);
  await h.send(c7, 'match:cancel', { searchId: h.engine.state.account(fid(7)).search.searchId });
  await h.send(c8, 'match:cancel', { searchId: h.engine.state.account(fid(8)).search.searchId });

  // 7. Subsequent fresh consistent recovery sees durable E-F (1 <= maxBlockedPairs=1), recovers cleanly, and preserves E-F block!
  h.engine.reader.blocks = origBlocks;
  const summary2 = await h.coordinator.reconcilePending();
  assert.equal(summary2.blockedCacheSaturated, 0);
  assert.equal(h.coordinator.gauges().blockedCacheSaturated, 0);
  assert.equal(h.coordinator.gauges().blockedPairs, 1);
  assert.equal(h.coordinator.pairGuard(fid(5), fid(6)), false);
  assert.equal(h.coordinator.pairGuard(fid(7), fid(8)), true);

  // Verify E-F stays blocked after clean recovery, and unrelated G-H can subsequently match.
  h.advance(1000);
  assert.equal((await h.send(c5, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c6, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 0, 'E-F must NEVER pair after clean cache recovery');
  assert.equal(h.engine.state.account(fid(5)).state, 'QUEUED');
  assert.equal(h.engine.state.account(fid(6)).state, 'QUEUED');
  await h.send(c5, 'match:cancel', { searchId: h.engine.state.account(fid(5)).search.searchId });
  await h.send(c6, 'match:cancel', { searchId: h.engine.state.account(fid(6)).search.searchId });

  h.advance(1000);
  assert.equal((await h.send(c7, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c8, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal(h.engine.gauges().matches, 1);
  assert.equal(h.engine.state.account(fid(7)).state, 'MATCHED');
  assert.equal(h.engine.state.account(fid(8)).state, 'MATCHED');
  emptyAdmission(h.db);
});

test('Correction 6: bounded retries on repeated races, unknown block outcomes fenced through recovery, and historical disconnected block capacity policy', async t => {
  // 1) Repeated concurrent block writes never spawn an unbounded recovery loop, and unknown block outcome stays fenced throughout.
  const h = await createSafetyLoopback(t, { maxBlockedPairs: 1, users: [1, 2, 3, 4, 5, 6] });
  const c1 = await h.connect({ user: 1 });
  const c2 = await h.connect({ user: 2 });
  const c3 = await h.connect({ user: 3 });
  const c4 = await h.connect({ user: 4 });
  assert.equal((await h.send(c1, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c2, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal((await h.send(c1, 'safety:block', { matchId: h.engine.state.account(fid(1)).matchId })).code, 'BLOCKED');
  await h.drive(3);

  h.advance(1000);
  assert.equal((await h.send(c3, 'match:join')).code, 'JOINED');
  assert.equal((await h.send(c4, 'match:join')).code, 'JOINED');
  await h.drive(5);
  assert.equal((await h.send(c3, 'safety:block', { matchId: h.engine.state.account(fid(3)).matchId })).code, 'BLOCKED');
  await h.drive(3);

  for (const conn of [c1, c2, c3, c4]) conn.client.disconnect();
  for (let i = 0; i < 60 && [1, 2, 3, 4].some(n => h.engine.state.connectionsFor(fid(n)).length); i++) await turn();
  h.advance(POLICY.offlineMs + 1000);
  await h.engine.step();

  const c5 = await h.connect({ user: 5 });
  const c6 = await h.connect({ user: 6 });
  const m1 = h.db.match({ id: fid(960), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(5), fid(6)] });
  const m2 = h.db.match({ id: fid(961), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 2000, users: [fid(5), fid(6)] });

  // Wrap reader.blocks to inject concurrent block transactions across 3 cycles: each reconcilePending invokes reader.blocks AT MOST once!
  let readerInvocations = 0;
  const origBlocks = h.engine.reader.blocks.bind(h.engine.reader);
  let cycleGate = null;
  h.engine.reader.blocks = async (anchor, candidates) => {
    readerInvocations++;
    const res = await origBlocks(anchor, candidates);
    if (cycleGate) {
      cycleGate.onEnter();
      await cycleGate.promise;
    }
    return res;
  };

  for (const targetMatch of [m1, m2]) {
    const enter = h.defer();
    const gate = h.defer();
    cycleGate = { promise: gate.promise, onEnter: () => enter.resolve() };
    const p = h.coordinator.reconcilePending();
    await enter.promise;
    // Inject beginPair + rollback (revision mutates without DB change yet, testing pre-commit lifecycle mutation) or commit
    const tok = await h.db.repository.withDeadline({}, () => h.coordinator.effects.beginPair({
      actor: h.db.actor(5), matchId: targetMatch.id, counterpartId: fid(6)
    }));
    await tok.rollback();
    gate.resolve();
    const res = await p;
    assert.equal(res.blockedCacheSaturated, 1);
  }
  cycleGate = null;
  assert.equal(readerInvocations, 2, 'one bounded reader check per reconcile cycle with zero internal spin loop');

  // Inject unknown block outcome (WRITE_OUTCOME_UNKNOWN) while saturated -> must remain fenced through recovery attempts!
  h.db.state.hook = sql => { if (sql.startsWith('INSERT INTO user_blocks')) h.db.state.fault = 'commit-after'; };
  assert.equal((await h.send(c5, 'safety:block', { matchId: m1.id })).code, 'SERVICE_UNAVAILABLE');
  h.db.state.hook = null;
  assert.equal(h.coordinator.gauges().unresolvedPairs, 1);
  assert.equal(h.coordinator.pairPending(fid(5), fid(6)), true);
  assert.equal(h.coordinator.pairGuard(fid(5), fid(6)), false);

  // Pause reconcilePending's DB check on recoverBlockedCache? No, first reconcile settles PRESENT -> blockedCacheSaturated still clears since 5:6 is ONLY 1<=1 active block and remains fenced!
  h.engine.reader.blocks = origBlocks;
  const afterUnknown = await h.coordinator.reconcilePending();
  assert.equal(afterUnknown.resolved, 1);
  assert.equal(h.coordinator.gauges().unresolvedPairs, 0);
  assert.equal(h.coordinator.pairPending(fid(5), fid(6)), false);
  assert.equal(h.coordinator.pairGuard(fid(5), fid(6)), false, 'unknown committed block stays fenced after reconciliation & recovery');
  emptyAdmission(h.db);

  // 2) Historical disconnected block within capacity does NOT poison recovery of later online saturation AND stays preserved;
  //    actual overflow while disconnected sets untrackedOverflow and stays strictly fail-closed.
  const hHist = await createSafetyLoopback(t, { maxBlockedPairs: 2, users: [1, 2, 3, 4, 5, 6] });
  const hm12 = hHist.db.match({ id: fid(965), status: 'ENDED', publication: 'PUBLISHED', endedAt: hHist.wall() - 2000, users: [fid(1), fid(2)] });
  // Commit historical disconnected block 1-2 (neither 1 nor 2 connected) inside capacity 1/2 -> NO untrackedOverflow!
  const histTok = await hHist.db.repository.withDeadline({}, () => hHist.coordinator.effects.beginPair({
    actor: hHist.db.actor(1), matchId: hm12.id, counterpartId: fid(2)
  }));
  await histTok.complete();
  assert.equal(hHist.coordinator.gauges().blockedPairs, 1);
  assert.equal(hHist.coordinator.gauges().untrackedOverflow, 0);
  assert.equal(hHist.coordinator.pairGuard(fid(1), fid(2)), false);

  // Now online pairs (3-4) and (5-6) connect and block -> saturates maxBlockedPairs=2 cleanly without untrackedOverflow!
  const hc3 = await hHist.connect({ user: 3 });
  const hc4 = await hHist.connect({ user: 4 });
  const hc5 = await hHist.connect({ user: 5 });
  const hc6 = await hHist.connect({ user: 6 });
  assert.equal((await hHist.send(hc3, 'match:join')).code, 'JOINED');
  assert.equal((await hHist.send(hc4, 'match:join')).code, 'JOINED');
  await hHist.drive(5);
  assert.equal((await hHist.send(hc3, 'safety:block', { matchId: hHist.engine.state.account(fid(3)).matchId })).code, 'BLOCKED');
  await hHist.drive(3);

  hHist.advance(1000);
  assert.equal((await hHist.send(hc5, 'match:join')).code, 'JOINED');
  assert.equal((await hHist.send(hc6, 'match:join')).code, 'JOINED');
  await hHist.drive(5);
  assert.equal((await hHist.send(hc5, 'safety:block', { matchId: hHist.engine.state.account(fid(5)).matchId })).code, 'BLOCKED');
  await hHist.drive(3);
  assert.equal(hHist.coordinator.gauges().blockedCacheSaturated, 1);
  assert.equal(hHist.coordinator.gauges().untrackedOverflow, 0);

  // Disconnect 5-6 and sweep offline: 1 preserved historical block (1-2) + 1 active block (3-4) = 2 <= maxBlockedPairs=2 -> recovers cleanly!
  hc5.client.disconnect();
  hc6.client.disconnect();
  for (let i = 0; i < 60 && [5, 6].some(n => hHist.engine.state.connectionsFor(fid(n)).length); i++) await turn();
  hHist.advance(POLICY.offlineMs + 1000);
  await hHist.engine.step();

  const histRec = await hHist.coordinator.reconcilePending();
  assert.equal(histRec.blockedCacheSaturated, 0);
  assert.equal(hHist.coordinator.gauges().blockedPairs, 2);
  assert.equal(hHist.coordinator.pairGuard(fid(1), fid(2)), false, 'learned historical disconnected block must NOT be discarded by recovery');
  assert.equal(hHist.coordinator.pairGuard(fid(3), fid(4)), false);
  emptyAdmission(hHist.db);

  // Actual overflow while disconnected (3-4 arrives when maxBlockedPairs=1 is full and neither 3 nor 4 is retained in engine) latches fail-closed.
  const hOv = await createSafetyLoopback(t, { maxBlockedPairs: 1, users: [1, 2, 3, 4] });
  const om12 = hOv.db.match({ id: fid(966), status: 'ENDED', publication: 'PUBLISHED', endedAt: hOv.wall() - 2000, users: [fid(1), fid(2)] });
  const om34 = hOv.db.match({ id: fid(967), status: 'ENDED', publication: 'PUBLISHED', endedAt: hOv.wall() - 2000, users: [fid(3), fid(4)] });
  const ovTok1 = await hOv.db.repository.withDeadline({}, () => hOv.coordinator.effects.beginPair({ actor: hOv.db.actor(1), matchId: om12.id, counterpartId: fid(2) }));
  await ovTok1.complete();
  const ovTok2 = await hOv.db.repository.withDeadline({}, () => hOv.coordinator.effects.beginPair({ actor: hOv.db.actor(3), matchId: om34.id, counterpartId: fid(4) }));
  await ovTok2.complete();
  assert.equal(hOv.coordinator.gauges().untrackedOverflow, 1);
  assert.equal(hOv.coordinator.gauges().blockedCacheSaturated, 1);
  assert.equal((await hOv.coordinator.reconcilePending()).blockedCacheSaturated, 1);
  assert.equal(hOv.coordinator.pairGuard(fid(1), fid(2)), false);
  assert.equal(hOv.coordinator.pairGuard(fid(3), fid(4)), false);
  emptyAdmission(hOv.db);
});

test('SafetyCoordinator: constructor default clock initialization, dynamic bind(), explicit now preservation, and invalid clock rejection', async t => {
  const defaultDb = gatewayDatabase();
  const defaultService = new SafetyService({ repository: defaultDb.repository, cursorSecret: randomBytes(32) });
  const defaultCoord = new SafetyCoordinator({ service: defaultService, sessions: defaultDb.sessions });
  t.after(async () => { defaultCoord.shutdown(); await defaultCoord.settle(); });
  const initialDefaultSample = defaultCoord.now();
  assert.equal(typeof initialDefaultSample, 'number');
  assert.equal(Number.isFinite(initialDefaultSample) && initialDefaultSample >= 0, true);
  emptyAdmission(defaultDb);

  const repoClock = new EngineClock();
  repoClock.advance(100);
  const engineClock = new EngineClock();
  engineClock.advance(500);
  const db = gatewayDatabase({ clock: repoClock });
  const service = new SafetyService({ repository: db.repository, cursorSecret: randomBytes(32) });
  const coord = new SafetyCoordinator({ service, sessions: db.sessions });
  t.after(async () => { coord.shutdown(); await coord.settle(); });

  assert.equal(coord.now(), 100);
  repoClock.advance(25);
  assert.equal(coord.now(), 125);
  assert.equal(coord.timers, db.repository.timers);

  const makeEngine = clock => new MatchingEngine({
    repository: db.repository,
    rooms: { prepare: async () => {}, verify: async () => false, ready: () => false, dispose: async () => true },
    reader: { eligibility: async () => new Map(), blocks: async () => new Set(), health: async () => true },
    actorGuard: () => true,
    notify: () => {},
    now: clock.now,
    timers: clock
  });
  const engine = makeEngine(engineClock);

  coord.bind({ engine });
  assert.equal(coord.now(), 500);
  engineClock.advance(40);
  assert.equal(coord.now(), 540);
  assert.equal(coord.timers, engine.timers);

  coord.bind({ engine: null });
  assert.equal(coord.now(), 125);
  coord.bind({ engine });
  assert.equal(coord.now(), 540);

  const initEngineClock = new EngineClock();
  initEngineClock.advance(900);
  const initEngine = makeEngine(initEngineClock);
  const withEngine = new SafetyCoordinator({ service, sessions: db.sessions, engine: initEngine });
  t.after(async () => { withEngine.shutdown(); await withEngine.settle(); });
  assert.equal(withEngine.now(), 900);
  initEngineClock.advance(15);
  assert.equal(withEngine.now(), 915);
  assert.equal(withEngine.timers, initEngine.timers);

  let unbindClockBroken = false;
  const mutableRepo = Object.assign(Object.create(Object.getPrototypeOf(db.repository)), db.repository, {
    monotonicNow: () => (unbindClockBroken ? -1 : 10)
  });
  const mutableService = new SafetyService({ repository: mutableRepo, cursorSecret: randomBytes(32) });
  const guardedCoord = new SafetyCoordinator({ service: mutableService, sessions: db.sessions, engine: initEngine });
  t.after(async () => { guardedCoord.shutdown(); await guardedCoord.settle(); });
  unbindClockBroken = true;
  assert.throws(() => guardedCoord.bind({ engine: null }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
  assert.equal(guardedCoord.engine, initEngine);

  let explicitTime = 2000;
  const explicitClock = () => explicitTime;
  const explicitCoord = new SafetyCoordinator({ service, sessions: db.sessions, now: explicitClock });
  t.after(async () => { explicitCoord.shutdown(); await explicitCoord.settle(); });
  assert.equal(explicitCoord.now(), 2000);
  explicitCoord.bind({ engine });
  explicitTime += 75;
  assert.equal(explicitCoord.now(), 2075);
  assert.equal(explicitCoord.now, explicitClock);

  const badClocks = [123, 'bad', false, () => -1, () => Number.NaN, () => Number.POSITIVE_INFINITY, () => '5', () => { throw new Error('clock boom'); }];
  for (const badNow of badClocks) {
    assert.throws(() => new SafetyCoordinator({ service, sessions: db.sessions, now: badNow }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
  }

  for (const badRepoClock of [undefined, 'bad', null, () => -5, () => Number.NaN, () => { throw new Error('repo clock boom'); }]) {
    const brokenRepo = Object.assign(Object.create(Object.getPrototypeOf(db.repository)), db.repository, { monotonicNow: badRepoClock });
    const brokenService = new SafetyService({ repository: brokenRepo, cursorSecret: randomBytes(32) });
    assert.throws(() => new SafetyCoordinator({ service: brokenService, sessions: db.sessions }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
  }

  for (const badEngine of [123, { now: 'bad' }, { now: null }, { now: () => -1 }, { now: () => Number.NaN }, { now: () => { throw new Error('engine clock boom'); } }]) {
    assert.throws(() => new SafetyCoordinator({ service, sessions: db.sessions, engine: badEngine }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
    assert.throws(() => coord.bind({ engine: badEngine }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
    assert.equal(coord.engine, engine);
  }

  for (const badTimers of [{}, { setTimeout: () => {} }, 'timers']) {
    assert.throws(() => new SafetyCoordinator({ service, sessions: db.sessions, timers: badTimers }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
  }

  emptyAdmission(db);
});

test('SafetyCoordinator: atomic bind() across engine/gateway failures, rebinding, timer restoration, and explicit overrides', async t => {
  const repoClock = new EngineClock();
  repoClock.advance(50);
  const engine1Clock = new EngineClock();
  engine1Clock.advance(300);
  const engine2Clock = new EngineClock();
  engine2Clock.advance(700);
  const gatewayTimers = new EngineClock();

  const db = gatewayDatabase({ clock: repoClock });
  const service = new SafetyService({ repository: db.repository, cursorSecret: randomBytes(32) });
  const makeEngine = clock => new MatchingEngine({
    repository: db.repository,
    rooms: { prepare: async () => {}, verify: async () => false, ready: () => false, dispose: async () => true },
    reader: { eligibility: async () => new Map(), blocks: async () => new Set(), health: async () => true },
    actorGuard: () => true,
    notify: () => {},
    now: clock.now,
    timers: clock
  });
  const engine1 = makeEngine(engine1Clock);
  const engine2 = makeEngine(engine2Clock);
  const gatewayWithoutTimers = { tag: 'gateway-no-timers' };
  const gatewayWithTimers = { tag: 'gateway-with-timers', timers: gatewayTimers };

  const coord = new SafetyCoordinator({ service, sessions: db.sessions });
  t.after(async () => { coord.shutdown(); await coord.settle(); });

  assert.equal(coord.engine, null);
  assert.equal(coord.gateway, null);
  assert.equal(coord.timers, db.repository.timers);
  assert.equal(coord.now(), 50);

  // Valid new engine + invalid gateway timers: no partial mutation from clean state.
  for (const badGateway of [{ timers: {} }, { timers: null }, { timers: 'bad' }, 123]) {
    assert.throws(() => coord.bind({ engine: engine1, gateway: badGateway }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
    assert.equal(coord.engine, null);
    assert.equal(coord.gateway, null);
    assert.equal(coord.timers, db.repository.timers);
    engine1Clock.advance(10);
    repoClock.advance(5);
    assert.equal(coord.now(), repoClock.now());
  }

  // Invalid engine + valid gateway: no partial mutation from clean state.
  for (const badEngine of [{ now: 'bad' }, { now: () => -1 }, { timers: {} }, 123]) {
    assert.throws(() => coord.bind({ engine: badEngine, gateway: gatewayWithTimers }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
    assert.equal(coord.engine, null);
    assert.equal(coord.gateway, null);
    assert.equal(coord.timers, db.repository.timers);
    assert.equal(coord.now(), repoClock.now());
  }

  // Successful combined engine + gateway (without gateway timers): adopts engine timers and clock.
  coord.bind({ engine: engine1, gateway: gatewayWithoutTimers });
  assert.equal(coord.engine, engine1);
  assert.equal(coord.gateway, gatewayWithoutTimers);
  assert.equal(coord.timers, engine1.timers);
  assert.equal(coord.now(), engine1Clock.now());
  engine1Clock.advance(20);
  assert.equal(coord.now(), engine1Clock.now());

  // Failed combined updates from an already-bound state preserve previous engine, gateway, timers, and clock.
  assert.throws(() => coord.bind({ engine: engine2, gateway: { timers: {} } }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
  assert.equal(coord.engine, engine1);
  assert.equal(coord.gateway, gatewayWithoutTimers);
  assert.equal(coord.timers, engine1.timers);
  engine2Clock.advance(11);
  engine1Clock.advance(7);
  assert.equal(coord.now(), engine1Clock.now());

  assert.throws(() => coord.bind({ engine: { now: 'bad' }, gateway: gatewayWithTimers }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });
  assert.equal(coord.engine, engine1);
  assert.equal(coord.gateway, gatewayWithoutTimers);
  assert.equal(coord.timers, engine1.timers);
  assert.equal(coord.now(), engine1Clock.now());

  // Clearing engine with gateway lacking timers restores repository timers and repository clock.
  coord.bind({ engine: null });
  assert.equal(coord.engine, null);
  assert.equal(coord.gateway, gatewayWithoutTimers);
  assert.equal(coord.timers, db.repository.timers);
  assert.equal(coord.now(), repoClock.now());

  // Rebinding cleanly after failed combined operations succeeds with combined gateway timers + engine2 clock.
  coord.bind({ engine: engine2, gateway: gatewayWithTimers });
  assert.equal(coord.engine, engine2);
  assert.equal(coord.gateway, gatewayWithTimers);
  assert.equal(coord.timers, gatewayTimers);
  assert.equal(coord.now(), engine2Clock.now());
  engine2Clock.advance(30);
  assert.equal(coord.now(), engine2Clock.now());

  // Clearing engine while gatewayWithTimers stays bound restores repo clock while keeping gateway timers;
  // then clearing gateway restores repository timers.
  coord.bind({ engine: null });
  assert.equal(coord.engine, null);
  assert.equal(coord.gateway, gatewayWithTimers);
  assert.equal(coord.timers, gatewayTimers);
  repoClock.advance(12);
  assert.equal(coord.now(), repoClock.now());

  coord.bind({ gateway: null });
  assert.equal(coord.gateway, null);
  assert.equal(coord.timers, db.repository.timers);

  // Clearing engine restores default process timers when repository had no timers configured.
  const noTimersRepo = Object.assign(Object.create(Object.getPrototypeOf(db.repository)), db.repository, { timers: undefined });
  const noTimersService = new SafetyService({ repository: noTimersRepo, cursorSecret: randomBytes(32) });
  const noRepoTimerCoord = new SafetyCoordinator({ service: noTimersService, sessions: db.sessions });
  t.after(async () => { noRepoTimerCoord.shutdown(); await noRepoTimerCoord.settle(); });
  const initialDefaultTimers = noRepoTimerCoord.timers;
  assert.equal(typeof initialDefaultTimers.setTimeout, 'function');
  assert.equal(typeof initialDefaultTimers.clearTimeout, 'function');
  noRepoTimerCoord.bind({ engine: engine1 });
  assert.equal(noRepoTimerCoord.timers, engine1.timers);
  noRepoTimerCoord.bind({ engine: null });
  assert.equal(noRepoTimerCoord.timers, initialDefaultTimers);
  assert.notEqual(noRepoTimerCoord.timers, engine1.timers);

  // Explicitly injected timers and now are preserved across combined binds and removals.
  const explicitTimers = new EngineClock();
  let explicitTime = 4000;
  const explicitNow = () => explicitTime;
  const explicitCoord = new SafetyCoordinator({ service, sessions: db.sessions, now: explicitNow, timers: explicitTimers });
  t.after(async () => { explicitCoord.shutdown(); await explicitCoord.settle(); });
  explicitCoord.bind({ engine: engine2, gateway: gatewayWithTimers });
  assert.equal(explicitCoord.engine, engine2);
  assert.equal(explicitCoord.gateway, gatewayWithTimers);
  assert.equal(explicitCoord.timers, explicitTimers);
  assert.equal(explicitCoord.now, explicitNow);
  explicitTime += 45;
  assert.equal(explicitCoord.now(), 4045);
  explicitCoord.bind({ engine: null, gateway: null });
  assert.equal(explicitCoord.timers, explicitTimers);
  assert.equal(explicitCoord.now, explicitNow);

  // Explicitly injected timers alone still allow dynamic engine/repository clock switching.
  const dynClockCoord = new SafetyCoordinator({ service, sessions: db.sessions, timers: explicitTimers });
  t.after(async () => { dynClockCoord.shutdown(); await dynClockCoord.settle(); });
  assert.equal(dynClockCoord.timers, explicitTimers);
  assert.equal(dynClockCoord.now(), repoClock.now());
  dynClockCoord.bind({ engine: engine1, gateway: gatewayWithTimers });
  assert.equal(dynClockCoord.timers, explicitTimers);
  assert.equal(dynClockCoord.now(), engine1Clock.now());
  dynClockCoord.bind({ engine: null });
  assert.equal(dynClockCoord.timers, explicitTimers);
  assert.equal(dynClockCoord.now(), repoClock.now());

  emptyAdmission(db);
});
