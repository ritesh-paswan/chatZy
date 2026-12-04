import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import { pool as unusedPool } from '../src/db.js';
import { createAuthRouter } from '../src/auth-routes.js';
import { attachSocketServer } from '../src/socket.js';
import { withDeadline } from '../src/matchmaking/deadline.js';
import { MatchingEngine } from '../src/matchmaking/engine.js';
import { SocketGateway } from '../src/matchmaking/events.js';
import { RoomManager } from '../src/matchmaking/rooms.js';
import { EngineClock } from './helpers/engine-fixture.js';
import { gatewayDatabase } from './helpers/gateway-database.js';
import { tokenFor } from './helpers/session-fixture.js';
import { fid } from './helpers/foundation-store.js';

const frontendRequire = createRequire(new URL('../../frontend/package.json', import.meta.url));
const clientIO = frontendRequire('socket.io-client').io;

after(() => unusedPool.end());

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
const turn = () => new Promise(resolve => setImmediate(resolve));

function fakeIoFixture({ clock = { now: 0 }, timers = undefined, joinSettleMs = 0, leaveTimeoutMs = 1000, gateway = null } = {}) {
  const rooms = new Map();
  const sids = new Map();
  const sockets = new Map();
  const authority = new Map();
  const hooks = new Map();

  const adapter = {
    rooms,
    socketRooms: id => sids.get(id),
    addAll(id, list) {
      if (!sids.has(id)) sids.set(id, new Set());
      for (const room of list) {
        sids.get(id).add(room);
        if (!rooms.has(room)) rooms.set(room, new Set());
        rooms.get(room).add(id);
      }
    },
    del(id, room) {
      const hook = hooks.get('del:' + id) ?? hooks.get('del');
      if (hook) return hook(id, room);
      sids.get(id)?.delete(room);
      const set = rooms.get(room);
      if (set) {
        set.delete(id);
        if (!set.size) rooms.delete(room);
      }
    },
    delAll(id) {
      for (const room of [...(sids.get(id) ?? [])]) adapter.del(id, room);
      sids.delete(id);
    }
  };

  function addSocket(id, userId, sessionId, { connected = true, matchId = fid(500), ownerGeneration = 1, connectionGeneration = 1, engineGeneration = 1, state = 'MATCHING', activeMatchId = null } = {}) {
    const socket = {
      id,
      connected,
      get rooms() { return sids.get(id) ?? new Set(); },
      async join(room) {
        const hook = hooks.get('join:' + id) ?? hooks.get('join');
        if (hook) await hook(socket, room);
        adapter.addAll(id, new Set([room]));
      },
      async leave(room) {
        const hook = hooks.get('leave:' + id) ?? hooks.get('leave');
        if (hook) await hook(socket, room);
        adapter.del(id, room);
      },
      disconnect() {
        if (!socket.connected) return;
        socket.connected = false;
        const hook = hooks.get('disconnect:' + id);
        if (!hook) adapter.delAll(id);
        sockets.delete(id);
      }
    };
    adapter.addAll(id, new Set([id, 'session:' + sessionId]));
    sockets.set(id, socket);
    authority.set(id, {
      authorized: true,
      userId,
      sessionId,
      connectionGeneration,
      engineGeneration,
      ownerGeneration,
      state,
      reservationId: matchId,
      matchId: activeMatchId
    });
    return socket;
  }

  const io = { of: () => ({ sockets, adapter }) };
  const roomAuthority = id => authority.get(id) ?? { authorized: false };
  const manager = new RoomManager({
    io,
    gateway,
    roomAuthority,
    epoch: fid(8000),
    joinSettleMs,
    leaveTimeoutMs,
    ...(timers ? { timers } : {}),
    now: typeof clock.now === 'function' ? clock.now : () => clock.now
  });
  return { io, rooms, sids, sockets, adapter, authority, hooks, clock, addSocket, manager };
}


async function createRoomLoopback(t, { wrapRooms = null } = {}) {
  const h = gatewayDatabase();
  h.repository.now = Date.now;
  h.repository.proof = row => engine?.publicationProof(row) === true;
  const clients = [];
  const transports = new Set();
  const controls = [];
  let engine, gateway, rooms, io;

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'chatzy-api' }));
  app.use('/api/auth', createAuthRouter({ database: h.database, sessions: h.sessions }));
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((_error, _req, res, _next) => res.status(500).json({ error: 'Internal server error' }));

  const server = createServer(app);
  // SocketGateway constructs MatchingEngine synchronously inside makeEngine,
  // before attachSocketServer returns io; deferredRooms binds the real RoomManager right after.
  const deferredRooms = {
    prepare: (...args) => rooms.prepare(...args),
    verify: (...args) => rooms.verify(...args),
    ready: (...args) => rooms.ready(...args),
    dispose: (...args) => rooms.dispose(...args),
    revoke: (...args) => rooms.revoke(...args),
    gauges: () => rooms.gauges()
  };
  let adaptersCaptured;
  gateway = new SocketGateway({
    sessions: h.sessions,
    origins: ['http://localhost:5173'],
    makeEngine: adapters => {
      adaptersCaptured = adapters;
      engine = new MatchingEngine({
        repository: h.repository,
        ...adapters,
        rooms: wrapRooms ? wrapRooms(deferredRooms, { engine: () => engine, io: () => io, gateway: () => gateway }) : deferredRooms,
        reader: {
          eligibility: async actors => new Map(actors.map(a => [a.userId, true])),
          blocks: async () => new Set(),
          health: async () => true
        }
      });
      return engine;
    }
  });
  io = attachSocketServer(server, { sessions: h.sessions, gateway });
  rooms = new RoomManager({ io, gateway, roomAuthority: adaptersCaptured.roomAuthority, epoch: h.repository.epoch });
  assert.equal(await engine.boot(), true);

  io.engine.on('connection', socket => {
    if (transports.size >= 32) throw new Error('Offline transport ownership bound');
    transports.add(socket.transport);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  function signed(session = 11, user = 1, options = {}) {
    return tokenFor(fid(user), { jwtid: fid(session), ...options });
  }

  async function connect({ transport = 'polling', origin = 'http://localhost:5173', session = 11, user = 1, token = signed(session, user), state = !!origin } = {}) {
    const client = clientIO(base, {
      transports: [transport],
      forceNew: true,
      reconnection: false,
      autoConnect: false,
      timeout: 2000,
      extraHeaders: { ...(origin ? { Origin: origin } : {}), ...(token ? { Cookie: 'chatzy_session=' + token } : {}) }
    });
    clients.push(client);
    const packets = [];
    client.onAny((event, payload) => packets.push({ event, payload }));
    const outcome = await new Promise(resolve => {
      const timer = setTimeout(() => { client.disconnect(); resolve({ ok: false, error: 'timeout' }); }, 2500);
      const finish = result => { clearTimeout(timer); resolve(result); };
      client.once(state ? 'match:state' : 'authenticated', payload => finish({ ok: true, payload }));
      client.once('connect_error', error => finish({ ok: false, error: error.message }));
      client.connect();
    });
    return { client, token, packets, ...outcome };
  }

  const payload = (client, extra = {}) => {
    const serverSocket = io.of('/').sockets.get(client.id);
    const s = engine.state.snapshot(serverSocket.id);
    return { requestId: randomUUID(), epoch: s.epoch, knownRevision: s.revision, ...extra };
  };

  const defer = () => {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    controls.push(resolve);
    return { promise, resolve };
  };

  const drive = async (steps = 12) => {
    for (let n = 0; n < steps; n++) {
      await engine.step();
      await turn();
      await turn();
    }
  };

  t.after(async () => {
    try {
      h.hooks.clear();
      for (const resolve of controls) resolve();
      for (const client of clients) client.disconnect();
      gateway.shutdown();
      await turn();
      for (let n = 0; n < 30 && !engine.shutdown().drained; n++) await turn();
      await h.database.settle();
    } finally {
      const closures = [...transports].filter(tr => tr.readyState !== 'closed').map(tr => new Promise(resolve => tr.once('close', resolve)));
      io.engine.close();
      for (const transport of transports) {
        if (transport.readyState === 'closing' && typeof transport.shouldClose === 'function') {
          const close = transport.shouldClose; transport.shouldClose = null; close();
        }
        if (transport.name === 'websocket' && transport.socket.readyState !== 3) transport.socket.terminate();
      }
      await Promise.all(closures);
      await new Promise(resolve => io.close(resolve));
      server.closeAllConnections();
    }
    assert.equal(engine.shutdown().drained, true);
    assert.equal(io.engine.clientsCount, 0);
    for (const transport of transports) assert.equal(transport.readyState, 'closed');
    assert.equal(h.state.active, 0);
    for (const lane of Object.values(h.repository.admission.snapshot())) assert.deepEqual(lane, { active: 0, waiting: 0 });
    assert.equal(h.fences.gauges().contexts, 0);
    assert.equal(gateway.gauges().pending, 0);
    assert.equal(gateway.gauges().coordinatorOpen, false);
    assert.equal(rooms.gauges().rooms, 0);
    assert.equal(rooms.gauges().cleanupPending, 0);
    assert.equal([...io.of('/').adapter.rooms.keys()].some(name => name.startsWith('match:')), false);
  });

  return { ...h, server, io, gateway, engine, rooms, connect, signed, payload, defer, drive };
}

test('RoomManager constructor and input validation reject invalid configuration and non-canonical arguments', async () => {
  const f = fakeIoFixture();
  assert.throws(() => new RoomManager({}), { code: 'ROOM_CONFIGURATION_INVALID' });
  assert.throws(() => new RoomManager({ io: f.io, roomAuthority: () => ({}), epoch: 'bad-epoch' }), { code: 'INVALID_PAYLOAD' });
  assert.throws(() => new RoomManager({ io: f.io, roomAuthority: () => ({}), epoch: fid(8000), capacity: 2001 }), { code: 'ROOM_CONFIGURATION_INVALID' });

  await assert.rejects(f.manager.prepare({ matchId: fid(500), roomKey: fid(500), owners: ['s1', 's2'], deadline: 1000 }), { code: 'INVALID_PAYLOAD' });
  await assert.rejects(f.manager.prepare({ matchId: fid(500), roomKey: fid(501), owners: ['s1', 's1'], deadline: 1000 }), { code: 'INVALID_PAYLOAD' });
  await assert.rejects(f.manager.prepare({ matchId: fid(500), roomKey: fid(501), owners: ['s1', 's2'], deadline: 0 }), { code: 'SERVICE_UNAVAILABLE' });
  assert.equal(f.manager.ready(null, ['s1', 's2']), false);
  assert.equal(await f.manager.verify({}, ['s1', 's2']), false);
});

test('MM-ROOM-001: RoomManager enforces two distinct authorized owners and excludes self/session rooms', async () => {
  const f = fakeIoFixture();
  const s1 = f.addSocket('s1', fid(1), fid(11));
  const s2 = f.addSocket('s2', fid(2), fid(12));
  const handle = await f.manager.prepare({ matchId: fid(500), roomKey: fid(600), owners: ['s1', 's2'], deadline: 5000 });
  assert.equal(handle.roomName, `match:${fid(8000)}:${fid(600)}`);
  assert.equal(await f.manager.verify(handle, ['s1', 's2']), true);
  assert.equal(f.manager.ready(handle, ['s2', 's1']), true);
  assert.deepEqual([...f.rooms.get(handle.roomName)], ['s1', 's2']);
  assert.deepEqual([...s1.rooms].sort(), [handle.roomName, 's1', 'session:' + fid(11)].sort());
  assert.deepEqual([...s2.rooms].sort(), [handle.roomName, 's2', 'session:' + fid(12)].sort());

  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(600), handle }), true);
  assert.equal(f.rooms.has(handle.roomName), false);
  assert.deepEqual([...s1.rooms], ['s1', 'session:' + fid(11)]);
  assert.deepEqual([...s2.rooms], ['s2', 'session:' + fid(12)]);
  assert.equal(f.manager.gauges().rooms, 0);
});

test('MM-ROOM-001/002/011: secondary, same-account, foreign-room, revoked-generation and expired-deadline owners fail closed', async () => {
  const f = fakeIoFixture();
  f.addSocket('s1', fid(1), fid(11));
  f.addSocket('s1-second', fid(1), fid(19));
  await assert.rejects(f.manager.prepare({ matchId: fid(500), roomKey: fid(601), owners: ['s1', 's1-second'], deadline: 5000 }), { code: 'INVALID_PARTICIPANTS' });

  f.authority.get('s1-second').authorized = false;
  await assert.rejects(f.manager.prepare({ matchId: fid(500), roomKey: fid(602), owners: ['s1', 's1-second'], deadline: 5000 }), { code: 'SERVICE_UNAVAILABLE' });

  f.addSocket('s2', fid(2), fid(12));
  f.adapter.addAll('s2', new Set(['foreign-room']));
  await assert.rejects(f.manager.prepare({ matchId: fid(500), roomKey: fid(603), owners: ['s1', 's2'], deadline: 5000 }), { code: 'INVALID_STATE' });
  f.adapter.del('s2', 'foreign-room');

  const handle = await f.manager.prepare({ matchId: fid(500), roomKey: fid(604), owners: ['s1', 's2'], deadline: 5000 });
  // Foreign member injected into adapter room fails ready/verify and disposes cleanly:
  f.adapter.addAll('intruder', new Set([handle.roomName]));
  assert.equal(f.manager.ready(handle, ['s1', 's2']), false);
  assert.equal(await f.manager.verify(handle, ['s1', 's2']), false);
  f.adapter.del('intruder', handle.roomName);
  assert.equal(f.manager.ready(handle, ['s1', 's2']), true);

  // Generation change or deadline expiry invalidates ready/verify:
  f.authority.get('s1').ownerGeneration++;
  assert.equal(f.manager.ready(handle, ['s1', 's2']), false);
  f.authority.get('s1').ownerGeneration--;
  f.clock.now = 5000;
  assert.equal(f.manager.ready(handle, ['s1', 's2']), false);
  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(604), handle }), true);
});

test('MM-ROOM-007: partial join failure immediately evicts first owner and retains zero room residue', async () => {
  const f = fakeIoFixture();
  const s1 = f.addSocket('s1', fid(1), fid(11));
  const s2 = f.addSocket('s2', fid(2), fid(12));
  f.hooks.set('join:s2', () => { throw new Error('Simulated second socket join failure'); });

  await assert.rejects(f.manager.prepare({ matchId: fid(500), roomKey: fid(605), owners: ['s1', 's2'], deadline: 5000 }));
  const roomName = `match:${fid(8000)}:${fid(605)}`;
  assert.equal(f.rooms.has(roomName), false);
  assert.equal(s1.rooms.has(roomName), false);
  assert.equal(s2.rooms.has(roomName), false);
  assert.equal(f.manager.gauges().rooms, 0);
  assert.equal(f.manager.gauges().cleanupPending, 0);
  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(605), handle: null }), true);
});

test('MM-ROOM-006/008 and synchronous revoke: authority drops synchronously while delayed/failed leave preserves cleanup obligation', async () => {
  const f = fakeIoFixture();
  const s1 = f.addSocket('s1', fid(1), fid(11));
  const s2 = f.addSocket('s2', fid(2), fid(12));
  const handle = await f.manager.prepare({ matchId: fid(500), roomKey: fid(606), owners: ['s1', 's2'], deadline: 5000 });

  // Delayed leave simulation:
  const wait = deferred();
  f.hooks.set('leave:s1', () => wait.promise);
  assert.equal(f.manager.revoke({ matchId: fid(500), roomKey: fid(606), handle }), true);
  // Authority revoked synchronously even before physical leave completes:
  assert.equal(f.manager.ready(handle, ['s1', 's2']), false);
  assert.equal(await f.manager.verify(handle, ['s1', 's2']), false);
  assert.equal(f.manager.gauges().revoked, 1);
  assert.equal(f.manager.gauges().cleanupPending, 1);
  // Cannot reuse connection while pending cleanup obligation remains:
  await assert.rejects(f.manager.prepare({ matchId: fid(501), roomKey: fid(607), owners: ['s1', 's2'], deadline: 5000 }), { code: 'INVALID_STATE' });

  const disposing = f.manager.dispose({ matchId: fid(500), roomKey: fid(606), handle });
  await turn();
  assert.equal(f.rooms.has(handle.roomName), true);
  assert.equal(f.manager.gauges().cleanupPending, 1);
  wait.resolve();
  assert.equal(await disposing, true);
  assert.equal(f.rooms.has(handle.roomName), false);
  assert.equal(f.manager.gauges().rooms, 0);
  assert.equal(f.manager.gauges().cleanupPending, 0);
  // Repeated disposal is idempotent and mismatch does not touch a newer room:
  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(606), handle }), true);

  // Simulated adapter leave failure disconnects affected socket, leaves healthy peer connected, retains obligation until settled:
  f.authority.get('s1').reservationId = fid(502);
  f.authority.get('s2').reservationId = fid(502);
  const next = await f.manager.prepare({ matchId: fid(502), roomKey: fid(608), owners: ['s1', 's2'], deadline: 5000 });
  let leaveCalls = 0;
  f.hooks.set('leave:s1', () => { leaveCalls++; throw new Error('Simulated adapter leave error'); });
  // Ensure disconnect hook keeps zombie sid in adapter once to simulate stubborn adapter failure:
  f.hooks.set('disconnect:s1', () => {});
  assert.equal(await f.manager.dispose({ matchId: fid(502), roomKey: fid(608), handle: next }), false);
  assert.equal(leaveCalls, 1);
  assert.equal(s1.connected, false);
  assert.equal(s2.connected, true);
  assert.equal(f.manager.gauges().cleanupPending, 1);
  assert.equal(f.manager.gauges().metrics.disposalFailures, 1);
  // Mismatched matchId cannot dispose this record:
  assert.equal(await f.manager.dispose({ matchId: fid(999), roomKey: fid(608) }), false);
  // Clear adapter room manually (simulating eventual adapter recovery) and retry dispose:
  f.hooks.delete('leave:s1');
  f.adapter.delAll('s1');
  assert.equal(await f.manager.dispose({ matchId: fid(502), roomKey: fid(608), handle: next }), true);
  assert.equal(f.manager.gauges().rooms, 0);
  assert.equal(f.manager.gauges().cleanupPending, 0);
});

test('Finding 1: dispose cannot report success or release room while delayed join is still in flight', async () => {
  const f = fakeIoFixture();
  f.addSocket('s1', fid(1), fid(11));
  f.addSocket('s2', fid(2), fid(12));
  const joinGate = deferred();
  f.hooks.set('join:s1', () => joinGate.promise);

  const matchId = fid(500);
  const roomKey = fid(609);
  const roomName = `match:${fid(8000)}:${roomKey}`;
  const preparing = f.manager.prepare({ matchId, roomKey, owners: ['s1', 's2'], deadline: 5000 });
  await turn();

  // Delayed join has not added adapter membership yet; dispose must NOT report true or clear record:
  assert.equal(f.rooms.has(roomName), false);
  assert.equal(await f.manager.dispose({ matchId, roomKey }), false);
  assert.equal(f.manager.gauges().rooms, 1);
  assert.equal(f.manager.gauges().revoked, 1);
  assert.equal(f.manager.gauges().cleanupPending, 1);

  // Socket reuse stays blocked while the in-flight join / cleanup obligation remains unsettled:
  await assert.rejects(f.manager.prepare({ matchId: fid(501), roomKey: fid(610), owners: ['s1', 's2'], deadline: 5000 }), { code: 'INVALID_STATE' });

  // Allow delayed join to finish: authority stays revoked, no member lingers, and retry dispose succeeds idempotently:
  joinGate.resolve();
  await assert.rejects(preparing);
  assert.equal(f.rooms.has(roomName), false);
  assert.equal(await f.manager.dispose({ matchId, roomKey }), true);
  assert.equal(f.rooms.has(roomName), false);
  assert.equal(f.manager.gauges().rooms, 0);
  assert.equal(f.manager.gauges().cleanupPending, 0);
});

test('Finding 1: delayed second join, same-tick revoke, failed late cleanup, and bounded joinSettleMs', async () => {
  const f = fakeIoFixture({ joinSettleMs: 15 });
  const s1 = f.addSocket('s1', fid(1), fid(11));
  const s2 = f.addSocket('s2', fid(2), fid(12));

  // Case A: first socket joined, second socket delayed in flight during dispose:
  const joinGate = deferred();
  f.hooks.set('join:s2', () => joinGate.promise);
  const roomKey = fid(611);
  const roomName = `match:${fid(8000)}:${roomKey}`;
  const preparing = f.manager.prepare({ matchId: fid(500), roomKey, owners: ['s1', 's2'], deadline: 5000 });
  await turn();
  assert.equal(f.rooms.get(roomName)?.has('s1'), true);

  const start = performance.now();
  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey }), false);
  assert.ok(performance.now() - start < 200, 'bounded joinSettleMs must not block indefinitely');
  // First socket evicted immediately while second join remains tracked as pending cleanup:
  assert.equal(s1.rooms.has(roomName), false);
  assert.equal(f.manager.gauges().cleanupPending, 1);
  await assert.rejects(f.manager.prepare({ matchId: fid(501), roomKey: fid(612), owners: ['s1', 's2'], deadline: 5000 }), { code: 'INVALID_STATE' });

  joinGate.resolve();
  await assert.rejects(preparing);
  assert.equal(f.rooms.has(roomName), false);
  assert.equal(s2.rooms.has(roomName), false);
  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey }), true);
  assert.equal(f.manager.gauges().rooms, 0);
  assert.equal(f.manager.gauges().cleanupPending, 0);

  // Case B: same-tick revoke immediately after prepare starts cancels before socket.join executes:
  f.hooks.delete('join:s2');
  let s1JoinCalls = 0;
  f.hooks.set('join:s1', () => { s1JoinCalls++; });
  const immediate = f.manager.prepare({ matchId: fid(500), roomKey: fid(613), owners: ['s1', 's2'], deadline: 5000 });
  assert.equal(f.manager.revoke({ matchId: fid(500), roomKey: fid(613) }), true);
  await assert.rejects(immediate);
  assert.equal(s1JoinCalls, 0);
  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(613) }), true);
  assert.equal(f.manager.gauges().rooms, 0);

  // Case C: late join settles into an adapter leave failure -> obligation retained until adapter clears:
  f.hooks.delete('join:s1');
  const lateGate = deferred();
  f.hooks.set('join:s1', () => lateGate.promise);
  f.hooks.set('leave:s1', () => { throw new Error('Simulated late leave failure'); });
  f.hooks.set('disconnect:s1', () => {});
  const failing = f.manager.prepare({ matchId: fid(500), roomKey: fid(614), owners: ['s1', 's2'], deadline: 5000 });
  await turn();
  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(614) }), false);
  lateGate.resolve();
  await assert.rejects(failing);
  assert.equal(s1.connected, false);
  assert.equal(f.manager.gauges().cleanupPending, 1);
  assert.equal(f.manager.gauges().metrics.disposalFailures >= 1, true);
  f.hooks.delete('leave:s1');
  f.adapter.delAll('s1');
  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(614) }), true);
  assert.equal(f.manager.gauges().rooms, 0);
  assert.equal(f.manager.gauges().cleanupPending, 0);
});

test('Finding 2: RoomManager requires complete reservation authority without undefined state fallback', async () => {
  let gwAuthOverride = null;
  const gateway = { roomAuthority: id => (gwAuthOverride ? gwAuthOverride(id) : f.authority.get(id) ?? { authorized: false }) };
  const f = fakeIoFixture({ gateway });
  f.addSocket('s1', fid(1), fid(11));
  f.addSocket('s2', fid(2), fid(12));

  const rejectCases = [
    ['missing state (undefined)', auth => { delete auth.state; }],
    ['IDLE state', auth => { auth.state = 'IDLE'; }],
    ['QUEUED state', auth => { auth.state = 'QUEUED'; }],
    ['MATCHED state', auth => { auth.state = 'MATCHED'; auth.matchId = fid(500); }],
    ['missing reservationId', auth => { auth.reservationId = null; }],
    ['mismatched reservationId', auth => { auth.reservationId = fid(999); }],
    ['non-null active matchId', auth => { auth.matchId = fid(500); }],
    ['missing engineGeneration', auth => { delete auth.engineGeneration; }],
    ['zero engineGeneration', auth => { auth.engineGeneration = 0; }],
    ['zero connectionGeneration', auth => { auth.connectionGeneration = 0; }],
    ['zero ownerGeneration', auth => { auth.ownerGeneration = 0; }],
    ['missing userId', auth => { auth.userId = ''; }],
    ['missing sessionId', auth => { auth.sessionId = ''; }]
  ];

  for (const [label, mutate] of rejectCases) {
    const base = { ...f.authority.get('s2') };
    mutate(f.authority.get('s2'));
    await assert.rejects(f.manager.prepare({ matchId: fid(500), roomKey: fid(620), owners: ['s1', 's2'], deadline: 5000 }), label);
    f.authority.set('s2', base);
  }

  // Gateway context mismatch fails closed even when roomAuthority wrapper approves:
  gwAuthOverride = () => ({ authorized: false });
  await assert.rejects(f.manager.prepare({ matchId: fid(500), roomKey: fid(621), owners: ['s1', 's2'], deadline: 5000 }));
  gwAuthOverride = null;

  // Prepare valid room, then verify stale/mismatched authority invalidates ready() & verify():
  const handle = await f.manager.prepare({ matchId: fid(500), roomKey: fid(622), owners: ['s1', 's2'], deadline: 5000 });
  assert.equal(f.manager.ready(handle, ['s1', 's2']), true);

  for (const mutate of [
    auth => { auth.state = undefined; },
    auth => { auth.state = 'MATCHED'; },
    auth => { auth.reservationId = fid(999); },
    auth => { auth.matchId = fid(500); },
    auth => { auth.engineGeneration++; },
    auth => { auth.connectionGeneration++; },
    auth => { auth.ownerGeneration++; }
  ]) {
    const saved = { ...f.authority.get('s1') };
    mutate(f.authority.get('s1'));
    assert.equal(f.manager.ready(handle, ['s1', 's2']), false);
    assert.equal(await f.manager.verify(handle, ['s1', 's2']), false);
    f.authority.set('s1', saved);
    assert.equal(f.manager.ready(handle, ['s1', 's2']), true);
  }

  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(622), handle }), true);
});

test('Finding 3: revoke() and dispose() reject mismatched identifiers without touching active rooms', async () => {
  const f = fakeIoFixture();
  f.addSocket('s1', fid(1), fid(11), { matchId: fid(500) });
  f.addSocket('s2', fid(2), fid(12), { matchId: fid(500) });
  f.addSocket('s3', fid(3), fid(13), { matchId: fid(501) });
  f.addSocket('s4', fid(4), fid(14), { matchId: fid(501) });

  const h1 = await f.manager.prepare({ matchId: fid(500), roomKey: fid(630), owners: ['s1', 's2'], deadline: 5000 });
  const h2 = await f.manager.prepare({ matchId: fid(501), roomKey: fid(631), owners: ['s3', 's4'], deadline: 5000 });

  const mismatchRevokes = [
    {},
    { matchId: '' },
    { handle: 'bad-handle' },
    { matchId: fid(999), roomKey: fid(630) },
    { matchId: fid(500), roomKey: fid(999) },
    { matchId: fid(500), roomKey: fid(631) },
    { matchId: fid(999), handle: h1 },
    { roomKey: fid(999), handle: h1 },
    { handle: { ...h1, matchId: fid(501) } },
    { handle: { ...h1, roomKey: fid(631) } },
    { handle: { ...h1, roomName: h2.roomName } },
    { handle: { ...h1, roomName: 'match:' + fid(8000) + ':invalid' } },
    { handle: { ...h1, owners: ['s3', 's4'] } },
    { matchId: fid(500), connectionId: 's3' },
    { roomKey: fid(630), connectionId: 's3' },
    { handle: h1, connectionId: 's3' },
    { connectionId: 'unknown' }
  ];

  for (const input of mismatchRevokes) {
    assert.equal(f.manager.revoke(input), false);
    assert.equal(f.manager.gauges().revoked, 0);
    assert.equal(f.manager.gauges().cleanupPending, 0);
    assert.equal(f.manager.gauges().metrics.revoked, 0);
    assert.equal(f.manager.ready(h1, ['s1', 's2']), true);
    assert.equal(f.manager.ready(h2, ['s3', 's4']), true);
  }

  // Mismatched dispose() calls must also leave active rooms intact:
  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(631) }), false);
  assert.equal(await f.manager.dispose({ matchId: fid(999), handle: { roomName: h1.roomName } }), false);
  assert.equal(await f.manager.dispose({ matchId: fid(999), handle: { roomName: 'session:' + fid(11) } }), false);
  assert.equal(f.manager.ready(h1, ['s1', 's2']), true);
  assert.equal(f.manager.ready(h2, ['s3', 's4']), true);

  // Exact consistent references revoke R1 only; repeat is idempotent:
  assert.equal(f.manager.revoke({ matchId: fid(500), roomKey: fid(630), handle: h1, connectionId: 's1' }), true);
  assert.equal(f.manager.revoke({ matchId: fid(500), roomKey: fid(630), handle: h1, connectionId: 's1' }), false);
  assert.equal(f.manager.ready(h1, ['s1', 's2']), false);
  assert.equal(f.manager.ready(h2, ['s3', 's4']), true);

  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(630), handle: h1 }), true);
  assert.equal(await f.manager.dispose({ matchId: fid(501), roomKey: fid(631), handle: h2 }), true);
  assert.equal(f.manager.gauges().rooms, 0);
  assert.equal(f.manager.gauges().cleanupPending, 0);
});

test('Finding A: stalled socket.leave() and adapter.del() fail boundedly, clear evicting lock, handle late outcomes and recover on retry', async () => {
  const clock = new EngineClock();
  const f = fakeIoFixture({ clock, timers: clock, leaveTimeoutMs: 50 });
  assert.throws(() => new RoomManager({ io: f.io, roomAuthority: () => ({}), epoch: fid(8000), leaveTimeoutMs: 0 }), { code: 'ROOM_CONFIGURATION_INVALID' });
  assert.throws(() => new RoomManager({ io: f.io, roomAuthority: () => ({}), epoch: fid(8000), leaveTimeoutMs: 8001 }), { code: 'ROOM_CONFIGURATION_INVALID' });

  const s1 = f.addSocket('s1', fid(1), fid(11), { matchId: fid(500) });
  const s2 = f.addSocket('s2', fid(2), fid(12), { matchId: fid(500) });
  const h1 = await f.manager.prepare({ matchId: fid(500), roomKey: fid(640), owners: ['s1', 's2'], deadline: 5000 });

  // Case 1: never-settling socket.leave() must fail boundedly at 50ms, revoke synchronously, disconnect socket, clear evicting lock:
  let neverLeaveCalls = 0;
  f.hooks.set('leave:s1', () => { neverLeaveCalls++; return new Promise(() => {}); });
  f.hooks.set('disconnect:s1', () => {});
  let done1 = false;
  const d1 = f.manager.dispose({ matchId: fid(500), roomKey: fid(640), handle: h1 }).then(res => { done1 = true; return res; });
  await turn();
  assert.equal(f.manager.ready(h1, ['s1', 's2']), false);
  clock.advance(49);
  await turn();
  assert.equal(done1, false);
  clock.advance(1);
  assert.equal(await d1, false);
  assert.equal(neverLeaveCalls, 1);
  assert.equal(s1.connected, false);
  assert.equal(s2.connected, true);
  assert.equal(f.manager.gauges().cleanupPending, 1);
  assert.equal(f.manager.gauges().metrics.disposalFailures, 1);
  await assert.rejects(f.manager.prepare({ matchId: fid(501), roomKey: fid(641), owners: ['s1', 's2'], deadline: 5000 }), { code: 'INVALID_STATE' });

  // Case 2: subsequent retry calls adapter.del() on disconnected zombie SID; never-settling adapter.del() also fails boundedly & accepts concurrent retry:
  f.hooks.delete('leave:s1');
  let neverDelCalls = 0;
  const lateDel = deferred();
  f.hooks.set('del:s1', () => { neverDelCalls++; return lateDel.promise; });
  const d2a = f.manager.dispose({ matchId: fid(500), roomKey: fid(640), handle: h1 });
  const d2b = f.manager.dispose({ matchId: fid(500), roomKey: fid(640), handle: h1 });
  await turn();
  clock.advance(50);
  assert.deepEqual(await Promise.all([d2a, d2b]), [false, false]);
  assert.equal(neverDelCalls, 1);
  assert.equal(f.manager.gauges().cleanupPending, 1);
  assert.equal(f.manager.gauges().metrics.disposalFailures, 3);

  // Late rejection of timed-out adapter.del() produces no unhandled rejection or false cleanup completion:
  lateDel.reject(new Error('Late adapter.del failure after timeout'));
  await turn();
  assert.equal(f.manager.gauges().cleanupPending, 1);
  assert.equal(f.manager.gauges().rooms, 1);

  // Removing adapter fault allows subsequent retry to evict zombie SID and recover cleanly:
  f.hooks.delete('del:s1');
  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(640), handle: h1 }), true);
  assert.equal(f.rooms.has(h1.roomName), false);
  assert.equal(f.manager.gauges().rooms, 0);
  assert.equal(f.manager.gauges().cleanupPending, 0);

  // Case 3: late resolution of timed-out socket.leave() after timeout cannot turn earlier false disposal into success,
  // and parent withDeadline strictly bounds eviction without extending deadlines:
  const s3 = f.addSocket('s3', fid(3), fid(13), { matchId: fid(502) });
  const s4 = f.addSocket('s4', fid(4), fid(14), { matchId: fid(502) });
  const h2 = await f.manager.prepare({ matchId: fid(502), roomKey: fid(642), owners: ['s3', 's4'], deadline: 5000 });
  const lateLeave = deferred();
  f.hooks.set('leave:s3', () => lateLeave.promise);
  f.hooks.set('disconnect:s3', () => {});
  let innerResult = null;
  const capped = withDeadline({ timeoutMs: 25, now: clock.now, timers: clock }, async () => {
    innerResult = await f.manager.dispose({ matchId: fid(502), roomKey: fid(642), handle: h2 });
    return innerResult;
  });
  await turn();
  clock.advance(25);
  await assert.rejects(capped, { code: 'DB_OPERATION_TIMEOUT' });
  assert.equal(innerResult, false);
  assert.equal(s3.connected, false);
  assert.equal(s4.connected, true);
  assert.equal(f.manager.gauges().cleanupPending, 1);

  // Late resolution cleans s3 from adapter too, yet obligation stays pending until retry explicitly confirms clean empty room:
  f.adapter.delAll('s3');
  lateLeave.resolve();
  await turn();
  assert.equal(f.manager.gauges().cleanupPending, 1);
  assert.equal(await f.manager.dispose({ matchId: fid(502), roomKey: fid(642), handle: h2 }), true);
  assert.equal(f.manager.gauges().rooms, 0);
  assert.equal(f.manager.gauges().cleanupPending, 0);
});

test('Finding B: dispose() validates handle.owners and contradictory identity combinations symmetrically before revoking', async () => {
  const f = fakeIoFixture();
  f.addSocket('s1', fid(1), fid(11), { matchId: fid(500) });
  f.addSocket('s2', fid(2), fid(12), { matchId: fid(500) });
  f.addSocket('s3', fid(3), fid(13), { matchId: fid(501) });
  f.addSocket('s4', fid(4), fid(14), { matchId: fid(501) });

  const h1 = await f.manager.prepare({ matchId: fid(500), roomKey: fid(650), owners: ['s1', 's2'], deadline: 5000 });
  const h2 = await f.manager.prepare({ matchId: fid(501), roomKey: fid(651), owners: ['s3', 's4'], deadline: 5000 });

  const invalidDisposes = [
    { matchId: fid(500), roomKey: fid(650), handle: { ...h1, owners: ['s3', 's4'] } },
    { matchId: fid(500), roomKey: fid(650), handle: { ...h1, owners: ['s2', 's1'] } },
    { matchId: fid(500), roomKey: fid(650), handle: { ...h1, owners: ['s1'] } },
    { matchId: fid(500), roomKey: fid(650), handle: { ...h1, owners: ['s1', 's1'] } },
    { matchId: fid(500), roomKey: fid(650), handle: { ...h1, owners: null } },
    { matchId: fid(500), roomKey: fid(651), handle: h1 },
    { matchId: fid(501), roomKey: fid(650), handle: h1 },
    { matchId: fid(500), roomKey: fid(650), handle: { ...h1, roomName: h2.roomName } },
    { matchId: fid(500), handle: { roomName: h2.roomName } },
    { matchId: fid(999), roomKey: fid(998), handle: { matchId: fid(999), roomKey: fid(998), roomName: h1.roomName, owners: ['s1', 's2'] } },
    { matchId: fid(999), roomKey: fid(998), handle: { matchId: fid(999), roomKey: fid(998), owners: ['s1', 's2'] } },
    { handle: { matchId: fid(500), roomKey: fid(651), roomName: h1.roomName, owners: ['s1', 's2'] } },
    { matchId: fid(500), roomKey: fid(500) }
  ];

  for (const input of invalidDisposes) {
    assert.equal(await f.manager.dispose(input), false);
    assert.equal(f.manager.gauges().revoked, 0);
    assert.equal(f.manager.gauges().cleanupPending, 0);
    assert.equal(f.manager.gauges().metrics.revoked, 0);
    assert.equal(f.manager.gauges().metrics.disposed, 0);
    assert.equal(f.manager.ready(h1, ['s1', 's2']), true);
    assert.equal(f.manager.ready(h2, ['s3', 's4']), true);
  }

  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(650), handle: h1 }), true);
  assert.equal(await f.manager.dispose({ matchId: fid(500), roomKey: fid(650), handle: h1 }), true);
  assert.equal(await f.manager.dispose({ matchId: fid(501), roomKey: fid(651), handle: h2 }), true);
  assert.equal(f.manager.gauges().rooms, 0);
  assert.equal(f.manager.gauges().cleanupPending, 0);
});

for (const transport of ['polling', 'websocket']) {
  test(transport + ': MM-ROOM-001/002/005/006 real Socket.IO loopback room membership, secondary exclusion, privacy and disposal', async t => {
    const h = await createRoomLoopback(t);
    h.addSession(19, 1);
    const a = await h.connect({ transport, user: 1, session: 11 });
    const secondary = await h.connect({ transport, user: 1, session: 19 });
    const b = await h.connect({ transport, user: 2, session: 12 });
    assert.ok(a.ok && secondary.ok && b.ok, `connect failed: ${JSON.stringify([a.error, secondary.error, b.error])}`);

    assert.equal((await a.client.timeout(2000).emitWithAck('match:join', h.payload(a.client))).code, 'JOINED');
    assert.equal((await b.client.timeout(2000).emitWithAck('match:join', h.payload(b.client))).code, 'JOINED');
    await h.drive(8);

    assert.equal(h.engine.gauges().matches, 1);
    const activeMatch = h.engine.state.account(fid(1)).matchId;
    const matchRooms = [...h.io.of('/').adapter.rooms.entries()].filter(([name]) => name.startsWith('match:'));
    assert.equal(matchRooms.length, 1);
    const [roomName, members] = matchRooms[0];
    assert.deepEqual(new Set(members), new Set([a.client.id, b.client.id]));
    assert.equal(members.has(secondary.client.id), false);

    // Existing self and session rooms stay intact:
    assert.deepEqual([...h.io.of('/').sockets.get(a.client.id).rooms].sort(), [a.client.id, 'session:' + fid(11), roomName].sort());
    assert.deepEqual([...h.io.of('/').sockets.get(secondary.client.id).rooms].sort(), ['session:' + fid(19), secondary.client.id].sort());

    // Privacy: zero private room names, keys, user IDs, session IDs or socket IDs in outbound matchmaking/room packets:
    for (const c of [a, secondary, b]) {
      assert.ok(c.packets.some(p => p.event === 'authenticated'));
      const text = JSON.stringify(c.packets.filter(p => p.event !== 'authenticated'));
      assert.equal(text.includes(roomName), false);
      for (const secret of [fid(1), fid(2), fid(11), fid(12), fid(19), a.client.id, b.client.id, secondary.client.id]) {
        assert.equal(text.includes(secret), false);
      }
    }
    const secondaryMatchPackets = secondary.packets.filter(p => p.event !== 'authenticated');
    assert.ok(secondaryMatchPackets.length >= 1 && secondaryMatchPackets.every(p => p.event === 'match:state' && p.payload.snapshot.match === null));

    const left = await a.client.timeout(2000).emitWithAck('match:leave', h.payload(a.client, { searchId: null, matchId: activeMatch }));
    assert.equal(left.code, 'LEFT');
    await h.drive(6);
    assert.equal(h.engine.gauges().matches, 0);
    assert.equal(h.io.of('/').adapter.rooms.has(roomName), false);
    assert.equal(h.rooms.gauges().rooms, 0);
    assert.equal(await h.rooms.dispose({ matchId: activeMatch }), true);
  });
}

test('MM-ROOM-005/002 loopback: match:skip disposes room, gateway roomAuthority rejects secondary/missing-origin/idle connections', async t => {
  const h = await createRoomLoopback(t);
  h.addSession(19, 1);
  const a = await h.connect({ transport: 'websocket', user: 1, session: 11 });
  const secondary = await h.connect({ transport: 'websocket', user: 1, session: 19 });
  const missingOrigin = await h.connect({ transport: 'websocket', user: 3, session: 13, origin: null });
  const b = await h.connect({ transport: 'websocket', user: 2, session: 12 });
  assert.ok(a.ok && secondary.ok && missingOrigin.ok && b.ok);
  // IDLE / secondary / missing-origin / unknown connections have no roomAuthority:
  assert.equal(h.gateway.roomAuthority(a.client.id).authorized, false);
  assert.equal(h.gateway.roomAuthority(secondary.client.id).authorized, false);
  assert.equal(h.gateway.roomAuthority(missingOrigin.client.id).authorized, false);
  assert.equal(h.gateway.roomAuthority('nonexistent').authorized, false);

  await a.client.timeout(2000).emitWithAck('match:join', h.payload(a.client));
  await b.client.timeout(2000).emitWithAck('match:join', h.payload(b.client));
  await h.drive(6);
  assert.equal(h.engine.gauges().matches, 1);
  assert.equal(h.gateway.roomAuthority(secondary.client.id).authorized, false);
  const roomName = [...h.io.of('/').adapter.rooms.keys()].filter(name => name.startsWith('match:'))[0];
  assert.ok(roomName);

  const matchId = h.engine.state.account(fid(1)).matchId;
  const skipped = await a.client.timeout(2000).emitWithAck('match:skip', h.payload(a.client, { matchId }));
  assert.equal(skipped.code, 'SKIPPED');
  await h.drive(4);
  assert.equal(h.io.of('/').adapter.rooms.has(roomName), false);
  assert.equal(h.rooms.gauges().rooms, 0);
  assert.equal(h.engine.state.account(fid(1)).state, 'QUEUED');
  assert.equal(h.engine.state.account(fid(2)).state, 'IDLE');
});

test('MM-ROOM-007 loopback: partial room prepare failure cleans first owner and requeues', async t => {
  let secondJoining = false;
  const h = await createRoomLoopback(t, {
    wrapRooms: (inner, { io }) => ({
      async prepare(input) {
        if (!secondJoining) {
          secondJoining = true;
          const sock2 = io().of('/').sockets.get(input.owners[1]);
          const origJoin = sock2.join.bind(sock2);
          sock2.join = async room => {
            await origJoin(room);
            throw new Error('Simulated second socket join abort');
          };
        }
        return inner.prepare(input);
      },
      verify: (handle, owners) => inner.verify(handle, owners),
      ready: (handle, owners) => inner.ready(handle, owners),
      dispose: input => inner.dispose(input)
    })
  });
  const a = await h.connect({ transport: 'websocket', user: 1, session: 11 });
  const b = await h.connect({ transport: 'websocket', user: 2, session: 12 });
  await a.client.timeout(2000).emitWithAck('match:join', h.payload(a.client));
  await b.client.timeout(2000).emitWithAck('match:join', h.payload(b.client));
  await h.drive(8);

  const aborted = [...h.data.matches.values()].find(row => row.publication_state === 'ABORTED');
  assert.ok(aborted);
  assert.equal(aborted.status, 'ENDED');
  assert.equal([...h.io.of('/').adapter.rooms.keys()].some(name => name.startsWith('match:')), false);
  assert.equal(h.rooms.gauges().rooms, 0);
  assert.equal(h.rooms.gauges().cleanupPending, 0);
});

test('MM-ROOM-003/010: two active pairs remain isolated and forged room/chat/typing/signaling events have zero effects', async t => {
  const h = await createRoomLoopback(t);
  const clients = await Promise.all([
    h.connect({ transport: 'websocket', user: 1, session: 11 }),
    h.connect({ transport: 'websocket', user: 2, session: 12 }),
    h.connect({ transport: 'websocket', user: 3, session: 13 }),
    h.connect({ transport: 'websocket', user: 4, session: 14 })
  ]);
  assert.ok(clients.every(c => c.ok), `connect failed: ${JSON.stringify(clients.map(c => c.error))}`);
  await clients[0].client.timeout(2000).emitWithAck('match:join', h.payload(clients[0].client));
  await clients[1].client.timeout(2000).emitWithAck('match:join', h.payload(clients[1].client));
  await h.drive(8);
  await new Promise(resolve => setTimeout(resolve, 260));
  await clients[2].client.timeout(2000).emitWithAck('match:join', h.payload(clients[2].client));
  await clients[3].client.timeout(2000).emitWithAck('match:join', h.payload(clients[3].client));
  await h.drive(8);

  assert.equal(h.engine.gauges().matches, 2);
  const matchRooms = [...h.io.of('/').adapter.rooms.entries()].filter(([name]) => name.startsWith('match:'));
  assert.equal(matchRooms.length, 2);
  assert.ok(matchRooms.every(([, members]) => members.size === 2));

  // Forged room/chat/typing/WebRTC events do not join rooms, emit to peers or fail existing matches:
  const foreignRoom = matchRooms[1][0];
  for (const [ev, data] of [['room:join', { room: foreignRoom }], ['join', foreignRoom], ['chat:message', { text: 'hi' }], ['typing', { active: true }], ['webrtc:offer', { sdp: 'x' }], ['video:offer', {}], ['audio:signal', {}]]) {
    clients[0].client.emit(ev, data);
  }
  const forged = await clients[0].client.timeout(2000).emitWithAck('match:join', h.payload(clients[0].client, { room: foreignRoom }));
  assert.equal(forged.code, 'INVALID_PAYLOAD');
  await turn();

  assert.equal(h.io.of('/').adapter.rooms.get(foreignRoom).size, 2);
  assert.equal(h.io.of('/').adapter.rooms.get(foreignRoom).has(clients[0].client.id), false);
  for (const c of clients) assert.equal(c.packets.some(p => ['chat:message', 'typing', 'webrtc:offer', 'video:offer', 'audio:signal', 'room:join'].includes(p.event)), false);
});

test('MM-ROOM-004/011: paused prepare/verify prevents premature match:found and revoked/extra member aborts ABORTED', async t => {
  let gate = null;
  let injectExtra = false;
  const h = await createRoomLoopback(t, {
    wrapRooms: (inner, { io }) => ({
      async prepare(input) {
        const res = await inner.prepare(input);
        if (gate) await gate.promise;
        return res;
      },
      async verify(handle, owners) {
        if (injectExtra) {
          injectExtra = false;
          io().of('/').adapter.addAll('foreign-socket', new Set([handle.roomName]));
        }
        return inner.verify(handle, owners);
      },
      ready: (handle, owners) => inner.ready(handle, owners),
      dispose: input => inner.dispose(input)
    })
  });

  const a = await h.connect({ transport: 'websocket', user: 1, session: 11 });
  const b = await h.connect({ transport: 'websocket', user: 2, session: 12 });
  gate = h.defer();
  await a.client.timeout(2000).emitWithAck('match:join', h.payload(a.client));
  await b.client.timeout(2000).emitWithAck('match:join', h.payload(b.client));
  await h.engine.step();
  await turn();

  // While preparation is paused, neither client has match:found or MATCHED:
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(a.packets.some(p => p.event === 'match:found' || p.payload?.snapshot?.state === 'MATCHED'), false);
  assert.equal(b.packets.some(p => p.event === 'match:found' || p.payload?.snapshot?.state === 'MATCHED'), false);

  // Inject foreign member before verify -> must abort ABORTED, clean room, emit zero match:found/match:ended, requeue eligible users:
  injectExtra = true;
  gate.resolve();
  gate = null;
  await h.drive(8);
  const firstRow = [...h.data.matches.values()][0];
  assert.equal(firstRow.status, 'ENDED');
  assert.equal(firstRow.publication_state, 'ABORTED');
  assert.equal(a.packets.some(p => p.event === 'match:found' || p.event === 'match:ended'), false);
  assert.equal([...h.io.of('/').adapter.rooms.keys()].some(name => name.startsWith('match:')), false);

  // Clean recovery completes subsequent valid match:
  await new Promise(resolve => setTimeout(resolve, 260));
  await h.drive(8);
  assert.equal(h.engine.gauges().matches, 1);
  assert.equal(a.packets.filter(p => p.event === 'match:found').length, 1);
  assert.equal(b.packets.filter(p => p.event === 'match:found').length, 1);

  // Disconnect owner normally removes both from real Socket.IO match room:
  a.client.disconnect();
  await h.drive(6);
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal([...h.io.of('/').adapter.rooms.keys()].some(name => name.startsWith('match:')), false);
  assert.equal(h.rooms.gauges().rooms, 0);
});

test('MM-ROOM-011 loopback: session revocation during activation aborts unpublished ACTIVE row without match:found', async t => {
  let verifyCalls = 0;
  let gate = null;
  const h = await createRoomLoopback(t, {
    wrapRooms: inner => ({
      prepare: input => inner.prepare(input),
      async verify(handle, owners) {
        if (++verifyCalls === 2 && gate) await gate.promise;
        return inner.verify(handle, owners);
      },
      ready: (handle, owners) => inner.ready(handle, owners),
      dispose: input => inner.dispose(input)
    })
  });
  const a = await h.connect({ transport: 'websocket', user: 1, session: 11 });
  const b = await h.connect({ transport: 'websocket', user: 2, session: 12 });
  gate = h.defer();
  await a.client.timeout(2000).emitWithAck('match:join', h.payload(a.client));
  await b.client.timeout(2000).emitWithAck('match:join', h.payload(b.client));
  await h.engine.step();
  await turn();
  // Wait for repository.activate to commit ACTIVE/UNPUBLISHED and enter second verify:
  for (let n = 0; n < 30 && verifyCalls < 2; n++) await turn();
  assert.equal([...h.data.matches.values()][0].status, 'ACTIVE');
  assert.equal([...h.data.matches.values()][0].publication_state, 'UNPUBLISHED');

  await h.sessions.revokeSession(a.token);
  gate.resolve();
  gate = null;
  await h.drive(8);

  const row = [...h.data.matches.values()][0];
  assert.equal(row.status, 'ENDED');
  assert.equal(row.publication_state, 'ABORTED');
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(b.packets.some(p => p.event === 'match:found' || p.event === 'match:ended'), false);
  assert.equal(h.engine.state.account(fid(2)).state, 'QUEUED');
  assert.equal([...h.io.of('/').adapter.rooms.keys()].some(name => name.startsWith('match:')), false);
});

test('MM-ROOM-008 loopback: simulated Socket.IO leave error disconnects affected socket, keeps RECOVERING and blocks new matches until resolved', async t => {
  const h = await createRoomLoopback(t);
  const a = await h.connect({ transport: 'websocket', user: 1, session: 11 });
  const b = await h.connect({ transport: 'websocket', user: 2, session: 12 });
  await a.client.timeout(2000).emitWithAck('match:join', h.payload(a.client));
  await b.client.timeout(2000).emitWithAck('match:join', h.payload(b.client));
  await h.drive(6);
  assert.equal(h.engine.gauges().matches, 1);

  const serverSocketB = h.io.of('/').sockets.get(b.client.id);
  const roomName = [...h.io.of('/').adapter.rooms.keys()].find(name => name.startsWith('match:'));
  const originalLeave = serverSocketB.leave.bind(serverSocketB);
  let failLeave = true;
  serverSocketB.leave = async room => {
    if (failLeave && room === roomName) throw new Error('Simulated Socket.IO adapter leave failure');
    return originalLeave(room);
  };

  const disconnectedB = new Promise(resolve => b.client.once('disconnect', resolve));
  const matchId = h.engine.state.account(fid(1)).matchId;
  const leavePromise = a.client.timeout(5000).emitWithAck('match:leave', h.payload(a.client, { searchId: null, matchId }));
  await disconnectedB;
  await turn();

  // Engine stays RECOVERING with cleanup obligation while disposal failed:
  assert.equal(b.client.connected, false);
  assert.equal(h.engine.state.availability, 'RECOVERING');
  assert.equal(h.rooms.gauges().metrics.disposalFailures >= 1, true);
  // Join while RECOVERING fails closed:
  const blockedJoin = await a.client.timeout(2000).emitWithAck('match:join', h.payload(a.client));
  assert.equal(blockedJoin.ok, false);
  assert.equal(blockedJoin.code, 'SERVICE_UNAVAILABLE');

  // Allow retry disposal + health check to settle cleanly:
  failLeave = false;
  for (let n = 0; n < 20 && h.engine.state.availability !== 'READY'; n++) {
    await new Promise(resolve => setTimeout(resolve, 120));
    await h.engine.step();
    await turn();
  }
  const left = await leavePromise;
  assert.equal(left.code, 'LEFT');
  assert.equal(h.rooms.gauges().rooms, 0);
  assert.equal(h.rooms.gauges().cleanupPending, 0);
  assert.equal(h.io.of('/').adapter.rooms.has(roomName), false);
});

test('Finding 1 loopback: delayed socket.join during cancel keeps H allocated and RECOVERING until join settles and engine recovery cleans up', async t => {
  const joinGate = deferred();
  let hookedJoin = false;
  const h = await createRoomLoopback(t, {
    wrapRooms: (inner, { io }) => ({
      async prepare(input) {
        if (!hookedJoin) {
          hookedJoin = true;
          const sock1 = io().of('/').sockets.get(input.owners[0]);
          const origJoin = sock1.join.bind(sock1);
          sock1.join = async room => {
            await joinGate.promise;
            return origJoin(room);
          };
        }
        return inner.prepare(input);
      },
      verify: (handle, owners) => inner.verify(handle, owners),
      ready: (handle, owners) => inner.ready(handle, owners),
      dispose: input => inner.dispose(input),
      revoke: input => inner.revoke(input),
      gauges: () => inner.gauges()
    })
  });

  const a = await h.connect({ transport: 'websocket', user: 1, session: 11 });
  const b = await h.connect({ transport: 'websocket', user: 2, session: 12 });
  assert.ok(a.ok && b.ok);

  // QUEUED connections are rejected by strict RoomManager reservation authority:
  const joinedA = await a.client.timeout(2000).emitWithAck('match:join', h.payload(a.client));
  assert.equal(joinedA.code, 'JOINED');
  await assert.rejects(h.rooms.prepare({ matchId: fid(999), roomKey: fid(998), owners: [a.client.id, b.client.id], deadline: performance.now() + 5000 }));

  await b.client.timeout(2000).emitWithAck('match:join', h.payload(b.client));
  await h.engine.step();
  await turn();
  for (let n = 0; n < 20 && !hookedJoin; n++) await turn();
  assert.equal(hookedJoin, true);

  // First socket join is stalled before adapter membership exists; cancel aborts reservation and concurrent dispose fails closed:
  assert.equal([...h.io.of('/').adapter.rooms.keys()].some(name => name.startsWith('match:')), false);
  const matchRow = [...h.data.matches.values()][0];
  const reservationId = matchRow.id;
  const roomKey = h.engine.state.reservation(reservationId).roomKey;
  const cancelPromise = a.client.timeout(5000).emitWithAck('match:cancel', h.payload(a.client, { searchId: joinedA.snapshot.search.searchId }));
  for (let n = 0; n < 50 && h.engine.state.availability !== 'RECOVERING'; n++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(await h.rooms.dispose({ matchId: reservationId, roomKey }), false);

  // Engine MUST keep RECOVERING and retain H allocation until the delayed join settles cleanly:
  assert.equal(h.engine.state.availability, 'RECOVERING');
  assert.equal(h.engine.gauges().held, 2);
  assert.equal(h.rooms.gauges().cleanupPending, 1);
  assert.equal(h.rooms.gauges().pendingJoins, 1);
  assert.equal(h.rooms.gauges().metrics.disposalFailures >= 1, true);
  assert.equal([...h.data.matches.values()][0].status, 'PENDING');
  assert.equal((await a.client.timeout(2000).emitWithAck('match:join', h.payload(a.client))).code, 'SERVICE_UNAVAILABLE');

  // Settle delayed join -> late membership is evicted cleanly and engine recovery terminates ABORTED & releases H:
  joinGate.resolve();
  for (let n = 0; n < 20 && (h.engine.state.availability !== 'READY' || h.engine.gauges().jobs > 0); n++) {
    await new Promise(resolve => setTimeout(resolve, 120));
    await h.engine.step();
    await turn();
  }
  const cancelled = await cancelPromise;
  assert.equal(cancelled.code, 'CANCELLED');
  const row = [...h.data.matches.values()][0];
  assert.equal(row.status, 'ENDED');
  assert.equal(row.publication_state, 'ABORTED');
  assert.equal(h.engine.gauges().held, 0);
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.rooms.gauges().rooms, 0);
  assert.equal(h.rooms.gauges().cleanupPending, 0);
  assert.equal([...h.io.of('/').adapter.rooms.keys()].some(name => name.startsWith('match:')), false);
});
