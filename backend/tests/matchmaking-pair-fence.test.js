import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { pool as unusedPool } from '../src/db.js';
import { attachSocketServer } from '../src/socket.js';

after(() => unusedPool.end());
import { withDeadline } from '../src/matchmaking/deadline.js';
import { MatchingEngine } from '../src/matchmaking/engine.js';
import { SocketGateway } from '../src/matchmaking/events.js';
import { RoomManager } from '../src/matchmaking/rooms.js';
import { FoundationError, DAY } from '../src/matchmaking/validation.js';
import { EngineClock } from './helpers/engine-fixture.js';
import { gatewayDatabase } from './helpers/gateway-database.js';
import { fid } from './helpers/foundation-store.js';
import { tokenFor } from './helpers/session-fixture.js';

const frontendRequire = createRequire(new URL('../../frontend/package.json', import.meta.url));
const clientIO = frontendRequire('socket.io-client').io;
const turn = () => new Promise(resolve => setImmediate(resolve));
const POLICY_OFFLINE = 300000;

async function createPairHarness(t, {
  pairGuard = null,
  pairPending = null,
  useRealRoomManager = false,
  leaveTimeoutMs = 100,
  limits = {},
  boot = true
} = {}) {
  const clock = new EngineClock();
  const wall = () => 200 * DAY + clock.now();
  const hooks = new Map();
  const rows = new Map();
  const users = new Map();
  const blocked = new Set();
  const notifications = [];
  const log = [];
  const roomsByKey = new Map();
  const controls = [];
  let nextId = 100000;
  let clearOnCleanup = null;

  const defer = () => {
    let resolve, reject;
    const promise = new Promise((a, b) => { resolve = a; reject = b; });
    const control = { promise, resolve, reject };
    controls.push(control);
    return control;
  };

  const at = async (name, value) => {
    log.push({ name, at: clock.now() });
    const hook = hooks.get(name);
    if (hook) return hook(value);
  };

  const actor = n => ({ userId: fid(n), sessionId: fid(n + 2000), tokenExpiresAt: wall() + DAY });
  const validate = actors => {
    for (const a of actors) {
      if (users.get(a.userId)?.eligible !== true || a.tokenExpiresAt <= wall()) {
        throw new FoundationError('ACCOUNT_INELIGIBLE', 403);
      }
    }
  };

  const repository = {
    scope: fid(8001),
    epoch: fid(8000),
    domains: new Set(['college.test']),
    withDeadline: (options, work) => withDeadline({ now: clock.now, timers: clock, ...options }, work),
    async currentEligibility(actors) {
      return this.withDeadline({}, async budget => {
        await at('eligibility', actors);
        budget.check();
        validate(actors);
        return true;
      });
    },
    async createPending(input) {
      return this.withDeadline({}, async budget => {
        await at('create:before', input);
        budget.check();
        validate(input.actors);
        const ids = input.actors.map(a => a.userId).sort();
        if (blocked.has(ids.join(':'))) throw new FoundationError('PAIR_BLOCKED', 403);
        const prior = [...rows.values()].find(row => row.creation_key === input.creationKey);
        if (prior) return structuredClone(prior);
        if ([...rows.values()].some(row => ['PENDING', 'ACTIVE'].includes(row.status) && [row.user_a_id, row.user_b_id].some(id => ids.includes(id)))) {
          throw new FoundationError('ACCOUNT_ALREADY_PENDING_OR_ACTIVE', 409);
        }
        const row = {
          id: input.id,
          creation_key: input.creationKey,
          deployment_id: this.scope,
          server_epoch: this.epoch,
          user_a_id: ids[0],
          user_b_id: ids[1],
          status: 'PENDING',
          publication_state: 'UNPUBLISHED',
          created_at: input.createdAt,
          started_at: null,
          ended_at: null,
          end_reason: null
        };
        rows.set(row.id, row);
        await at('create:response', row);
        return structuredClone(row);
      });
    },
    async activate(id, actors) {
      return this.withDeadline({}, async budget => {
        await at('activate:before', id);
        budget.check();
        validate(actors);
        const row = rows.get(id);
        if (blocked.has([row.user_a_id, row.user_b_id].join(':'))) throw new FoundationError('PAIR_BLOCKED', 403);
        if (row.status !== 'PENDING' || row.publication_state !== 'UNPUBLISHED') throw new FoundationError('INVALID_STATE', 409);
        row.status = 'ACTIVE';
        row.started_at = wall();
        await at('activate:response', row);
        return structuredClone(row);
      });
    },
    async markPublished(id) {
      return this.withDeadline({}, async budget => {
        await at('marker:before', id);
        budget.check();
        const row = rows.get(id);
        if (!engine.publicationProof(row)) throw new FoundationError('PUBLICATION_PROOF_REQUIRED', 409);
        row.publication_state = 'PUBLISHED';
        await at('marker:response', row);
        return structuredClone(row);
      });
    },
    async terminate(id, reason, { disposition = null, endedAt = wall() } = {}) {
      return this.withDeadline({}, async budget => {
        await at('end:before', { id, reason, disposition });
        budget.check();
        const row = rows.get(id);
        if (row.publication_state === 'PUBLISHED' && disposition) throw new FoundationError('INVALID_STATE', 409);
        if (row.status !== 'ENDED') Object.assign(row, { status: 'ENDED', ended_at: endedAt, end_reason: reason });
        if (disposition) row.publication_state = disposition;
        await at('end:response', row);
        return structuredClone(row);
      });
    },
    async reconcileCreation({ creationKey, userIds }) {
      return this.withDeadline({}, async budget => {
        await at('reconcile', { creationKey, userIds });
        budget.check();
        const row = [...rows.values()].find(r => r.creation_key === creationKey && r.deployment_id === this.scope);
        return { outcome: row ? 'PRESENT' : 'ABSENT', match: row ? structuredClone(row) : null };
      });
    },
    async staleCandidates(limit) {
      await at('startup:read', limit);
      return [];
    },
    async classifyInterrupted() {
      throw new Error('Unexpected classifyInterrupted');
    }
  };

  const reader = {
    async eligibility(actors) {
      await at('candidate:eligibility', actors);
      return new Map(actors.map(a => [a.userId, users.get(a.userId)?.eligible === true && a.tokenExpiresAt > wall()]));
    },
    async blocks(anchor, candidates) {
      await at('candidate:blocks', { anchor, candidates });
      return new Set(candidates.filter(id => blocked.has([anchor, id].sort().join(':'))));
    },
    async health() {
      await at('health');
      return true;
    }
  };

  let engine = null;
  let rooms;
  let fakeAdapter = null;

  if (useRealRoomManager) {
    const adapterRooms = new Map();
    const sids = new Map();
    const sockets = new Map();
    fakeAdapter = {
      rooms: adapterRooms,
      sids,
      sockets,
      addAll(id, list) {
        if (!sids.has(id)) sids.set(id, new Set());
        for (const room of list) {
          sids.get(id).add(room);
          if (!adapterRooms.has(room)) adapterRooms.set(room, new Set());
          adapterRooms.get(room).add(id);
        }
      },
      del(id, room) {
        const hook = hooks.get('adapter:del:' + id) ?? hooks.get('adapter:del');
        if (hook) return hook(id, room);
        sids.get(id)?.delete(room);
        const set = adapterRooms.get(room);
        if (set) {
          set.delete(id);
          if (!set.size) adapterRooms.delete(room);
        }
      },
      socketRooms: id => sids.get(id),
      attachSocket(connectionId, userId, sessionId) {
        const socket = {
          id: connectionId,
          connected: true,
          get rooms() { return sids.get(connectionId) ?? new Set(); },
          async join(room) {
            const hook = hooks.get('socket:join:' + connectionId) ?? hooks.get('socket:join');
            if (hook) await hook(socket, room);
            fakeAdapter.addAll(connectionId, new Set([room]));
          },
          async leave(room) {
            const hook = hooks.get('socket:leave:' + connectionId) ?? hooks.get('socket:leave');
            if (hook) await hook(socket, room);
            fakeAdapter.del(connectionId, room);
          },
          disconnect() {
            if (!socket.connected) return;
            socket.connected = false;
            for (const room of [...(sids.get(connectionId) ?? [])]) {
              sids.get(connectionId)?.delete(room);
              const set = adapterRooms.get(room);
              if (set) { set.delete(connectionId); if (!set.size) adapterRooms.delete(room); }
            }
            sids.delete(connectionId);
            sockets.delete(connectionId);
          }
        };
        fakeAdapter.addAll(connectionId, new Set([connectionId, 'session:' + sessionId]));
        sockets.set(connectionId, socket);
        return socket;
      }
    };

    const nsp = {
      name: '/',
      adapter: {
        rooms: adapterRooms,
        socketRooms: id => sids.get(id),
        del: (id, room) => fakeAdapter.del(id, room)
      },
      sockets
    };

    rooms = new RoomManager({
      io: { of: name => (name === '/' ? nsp : null) },
      gateway: null,
      roomAuthority: connectionId => {
        const c = engine?.state.connection(connectionId);
        const a = c && engine?.state.account(c.userId);
        if (!c || !a || !a.owner || a.owner.connectionId !== connectionId) return null;
        return {
          authorized: true,
          userId: c.userId,
          sessionId: c.actor.sessionId,
          connectionGeneration: c.generation,
          engineGeneration: a.owner.generation,
          ownerGeneration: a.owner.generation,
          state: a.state,
          reservationId: a.reservationId,
          matchId: a.matchId
        };
      },
      epoch: repository.epoch,
      now: clock.now,
      timers: clock,
      leaveTimeoutMs,
      joinSettleMs: 25
    });
  } else {
    const revocations = [];
    const ready = (handle, owners) => {
      hooks.get('room:ready')?.(handle, owners);
      const room = roomsByKey.get(handle?.roomKey);
      return Boolean(room && !room.revoked && room.owners.length === 2 && new Set(room.owners).size === 2 && owners.every(id => room.owners.includes(id) && engine.state.connection(id)));
    };
    rooms = {
      revocations,
      async prepare(input) {
        await at('room:prepare:before', input);
        const room = { matchId: input.matchId, roomKey: input.roomKey, owners: [...input.owners], revoked: false };
        roomsByKey.set(input.roomKey, room);
        await at('room:prepare:response', room);
        return room;
      },
      async verify(handle, owners) {
        await at('room:verify', handle);
        return ready(handle, owners);
      },
      ready,
      revoke(input) {
        revocations.push(input);
        const room = roomsByKey.get(input?.roomKey) ?? [...roomsByKey.values()].find(r => r.matchId === input?.matchId);
        if (!room) return false;
        room.revoked = true;
        return true;
      },
      async dispose(input) {
        await at('room:dispose:before', input);
        const hookResult = await at('room:dispose:check', input);
        if (hookResult === false) return false;
        roomsByKey.delete(input.roomKey);
        await at('room:dispose:response', input);
        return true;
      }
    };
  }

  engine = new MatchingEngine({
    repository,
    reader,
    rooms,
    actorGuard: a => users.get(a.userId)?.guard !== false,
    ...(pairGuard ? { pairGuard } : {}),
    ...(pairPending ? { pairPending } : {}),
    now: clock.now,
    wall,
    timers: clock,
    randomIndex: () => 0,
    limits,
    audit: true,
    id: () => fid(nextId++),
    notify(batch) {
      hooks.get('notify')?.(batch);
      notifications.push(...structuredClone(batch));
    }
  });

  if (boot) assert.equal(await engine.boot(), true);

  const connect = async (n, connectionId = 'c' + n) => {
    const a = actor(n);
    if (!users.has(a.userId)) users.set(a.userId, { eligible: true, guard: true });
    if (fakeAdapter) fakeAdapter.attachSocket(connectionId, a.userId, a.sessionId);
    return engine.connect(connectionId, a);
  };
  const join = async n => {
    if (!engine.state.connection('c' + n)) await connect(n);
    return engine.join('c' + n);
  };
  const drive = async (steps = 12, advance = 250) => {
    for (let n = 0; n < steps; n++) {
      await engine.step();
      await turn();
      engine.assertInvariants();
      clock.advance(advance);
    }
  };

  t.after(async () => {
    hooks.clear();
    if (clearOnCleanup) clearOnCleanup();
    for (const control of controls) control.resolve();
    let result;
    for (let n = 0; n < 30; n++) {
      result = engine.shutdown();
      if (result.drained) break;
      clock.advance(1000);
      await turn();
    }
    assert.equal(result.drained, true, 'expected engine cleanup to drain');
    clock.advance(POLICY_OFFLINE);
    for (let n = 0; n < 60 && engine.state.gauges().accounts; n++) {
      await engine.step();
      clock.advance(1000);
    }
    assert.equal(engine.gauges().allocated, 0);
    assert.equal(engine.gauges().proofs, 0);
    assert.equal(engine.gauges().connections, 0);
    assert.equal(engine.gauges().accounts, 0);
    assert.equal(engine.gauges().matches, 0);
    assert.equal(engine.gauges().reservations, 0);
    assert.equal(engine.gauges().jobs, 0);
    assert.equal(engine.gauges().commands, 0);
    assert.equal(clock.jobs.size, 0);
    assert.equal(roomsByKey.size, 0);
    if (useRealRoomManager) {
      assert.equal(rooms.gauges().rooms, 0);
      assert.equal(rooms.gauges().cleanupPending, 0);
      assert.equal(rooms.gauges().byMatch, 0);
      assert.equal(rooms.gauges().byConnection, 0);
    }
    engine.assertInvariants();
  });

  return {
    clock,
    wall,
    hooks,
    rows,
    users,
    blocked,
    notifications,
    log,
    roomsByKey,
    rooms,
    fakeAdapter,
    repository,
    engine,
    setCleanupReset(fn) { clearOnCleanup = fn; },
    connect,
    join,
    drive,
    defer
  };
}

async function createLoopbackPairHarness(t, { pairGuard = () => true, pairPending = () => false } = {}) {
  const h = gatewayDatabase();
  h.repository.now = Date.now;
  h.repository.proof = row => engine?.publicationProof(row) === true;
  const clients = [];
  const transports = new Set();
  const controls = [];
  let engine, gateway, rooms, io, clearOnCleanup = null;

  const server = createServer((_req, res) => { res.statusCode = 404; res.end(); });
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
        pairGuard,
        pairPending,
        rooms: deferredRooms,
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

  io.engine.on('connection', socket => transports.add(socket.transport));
  t.after(async () => {
    try {
      h.hooks.clear();
      if (clearOnCleanup) clearOnCleanup();
      for (const resolve of controls) resolve();
      for (const client of clients) client.disconnect();
      gateway.shutdown();
      await turn();
      for (let n = 0; n < 30 && !engine.shutdown().drained; n++) await turn();
      await h.database.settle();
    } finally {
      io.engine.close();
      if (server.listening) {
        const closures = [...transports].filter(tr => tr.readyState !== 'closed').map(tr => new Promise(resolve => tr.once('close', resolve)));
        for (const transport of transports) {
          if (transport.readyState === 'closing' && typeof transport.shouldClose === 'function') {
            const close = transport.shouldClose; transport.shouldClose = null; close();
          }
        }
        await Promise.all(closures);
        await new Promise(resolve => io.close(resolve));
        server.closeAllConnections();
      }
    }
    assert.equal(engine.shutdown().drained, true);
    assert.equal(rooms.gauges().rooms, 0);
    assert.equal(rooms.gauges().cleanupPending, 0);
    assert.equal(rooms.gauges().byMatch, 0);
    assert.equal(rooms.gauges().byConnection, 0);
    assert.equal([...io.of('/').adapter.rooms.keys()].some(name => name.startsWith('match:')), false);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function connect({ session, user }) {
    const token = tokenFor(fid(user), { jwtid: fid(session) });
    const client = clientIO(base, {
      transports: ['polling'],
      forceNew: true,
      reconnection: false,
      autoConnect: false,
      timeout: 2000,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=' + token }
    });
    clients.push(client);
    const packets = [];
    client.onAny((event, payload) => packets.push({ event, payload }));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('connect timeout')), 2500);
      client.once('match:state', payload => { clearTimeout(timer); resolve(payload); });
      client.once('connect_error', err => { clearTimeout(timer); reject(err); });
      client.connect();
    });
    return { client, packets };
  }

  const payload = (client, extra = {}) => {
    const serverSocket = io.of('/').sockets.get(client.id);
    const s = engine.state.snapshot(serverSocket.id);
    return { requestId: randomUUID(), epoch: s.epoch, knownRevision: s.revision, ...extra };
  };

  const drive = async (steps = 12) => {
    for (let n = 0; n < steps; n++) {
      await engine.step();
      await turn();
      await turn();
    }
  };

  return {
    h,
    engine,
    rooms,
    io,
    connect,
    payload,
    drive,
    setCleanupReset(fn) { clearOnCleanup = fn; }
  };
}

test('PairFence: constructor rejects async or non-function pairGuard and pairPending synchronously', async t => {
  const clock = new EngineClock();
  const baseConfig = {
    repository: {
      scope: fid(8001),
      epoch: fid(8000),
      withDeadline: (options, work) => withDeadline({ now: clock.now, timers: clock, ...options }, work),
      currentEligibility: async () => true,
      createPending: async () => {},
      activate: async () => {},
      markPublished: async () => {},
      terminate: async () => {},
      reconcileCreation: async () => ({ outcome: 'ABSENT', match: null }),
      staleCandidates: async () => [],
      classifyInterrupted: async () => {}
    },
    rooms: { prepare: async () => {}, verify: async () => false, ready: () => false, dispose: async () => true },
    reader: { eligibility: async () => new Map(), blocks: async () => new Set(), health: async () => true },
    notify: () => {},
    actorGuard: () => true,
    now: clock.now,
    timers: clock
  };

  for (const invalid of [null, 'nope', 123, async () => true]) {
    assert.throws(() => new MatchingEngine({ ...baseConfig, pairGuard: invalid }), { code: 'ENGINE_CONFIGURATION_INVALID' });
    assert.throws(() => new MatchingEngine({ ...baseConfig, pairPending: invalid }), { code: 'ENGINE_CONFIGURATION_INVALID' });
  }
  assert.ok(t);
});

test('PairFence: pairGuard throwing or returning non-boolean fails closed; allowed third party still matches', async t => {
  let mode = 'false';
  const calls = [];
  const f = await createPairHarness(t, {
    pairGuard(left, right) {
      calls.push([left, right]);
      assert.ok(left < right, 'pairGuard must receive canonical sorted UUID pair');
      if (left === fid(1) && right === fid(2)) {
        if (mode === 'false') return false;
        if (mode === 'throw') throw new Error('synthetic guard failure');
        if (mode === 'truthy-string') return 'true';
        if (mode === 'promise') return Promise.resolve(true);
        if (mode === 'undefined') return undefined;
      }
      return true;
    }
  });

  await f.join(1);
  await f.join(2);
  for (const variant of ['false', 'throw', 'truthy-string', 'promise', 'undefined']) {
    mode = variant;
    await f.drive(4);
    assert.equal(f.engine.gauges().matches, 0);
    assert.equal(f.engine.gauges().queued, 2);
    assert.equal(f.rows.size, 0);
  }
  assert.ok(calls.length >= 5);

  await f.join(3);
  await f.drive(4);
  assert.equal(f.engine.gauges().matches, 1);
  assert.equal(f.engine.gauges().queued, 1);
  const row = [...f.rows.values()][0];
  assert.deepEqual([row.user_a_id, row.user_b_id], [fid(1), fid(3)]);
  assert.equal(f.engine.state.account(fid(2)).state, 'QUEUED');
});

for (const phase of ['candidate:eligibility', 'candidate:blocks']) {
  test('PairFence: pairGuard flipping during async ' + phase + ' prevents reservation creation', async t => {
    let blockedPair = false;
    const f = await createPairHarness(t, {
      pairGuard: (a, b) => !(blockedPair && a === fid(1) && b === fid(2))
    });
    await f.join(1);
    await f.join(2);
    const gate = f.defer();
    f.hooks.set(phase, () => gate.promise);
    const step = f.engine.step();
    await turn();
    if (phase === 'candidate:blocks') {
      assert.equal(f.rows.size, 0);
    }
    blockedPair = true;
    gate.resolve();
    f.hooks.delete(phase);
    await step;
    await f.drive(5);
    assert.equal(f.engine.gauges().matches, 0);
    assert.equal(f.rows.size, 0);
    assert.equal(f.engine.gauges().queued, 2);
  });
}

for (const phase of ['create:before', 'create:response', 'room:prepare:before', 'room:prepare:response', 'room:verify', 'activate:before', 'activate:response']) {
  test('PairFence: pairGuard denying at ' + phase + ' aborts reservation before MATCHED', async t => {
    let blockedPair = false;
    let entered = false;
    const gate = { current: null };
    const f = await createPairHarness(t, {
      pairGuard: (a, b) => !(blockedPair && a === fid(1) && b === fid(2))
    });
    gate.current = f.defer();
    f.hooks.set(phase, () => {
      entered = true;
      return gate.current.promise;
    });
    await f.join(1);
    await f.join(2);
    let selecting;
    for (let n = 0; n < 8 && !entered; n++) {
      selecting = f.engine.step();
      await turn();
      if (!entered) f.clock.advance(250);
    }
    assert.equal(entered, true);
    blockedPair = true;
    gate.current.resolve();
    f.hooks.delete(phase);
    await selecting;
    await f.drive(8);
    assert.equal(f.engine.gauges().matches, 0);
    assert.equal(f.engine.gauges().held, 0);
    assert.equal(f.engine.gauges().queued, 2);
    assert.equal(f.notifications.filter(n => n.event === 'match:found').length, 0);
    for (const row of f.rows.values()) assert.equal(row.publication_state, 'ABORTED');
    assert.equal(f.roomsByKey.size, 0);
  });
}

test('PairFence: pairGuard denying synchronously inside rooms.ready prevents publication', async t => {
  let blockedPair = false;
  let calls = 0;
  const f = await createPairHarness(t, {
    pairGuard: (a, b) => !(blockedPair && a === fid(1) && b === fid(2))
  });
  f.hooks.set('room:ready', () => {
    if (++calls === 3) blockedPair = true;
  });
  await f.join(1);
  await f.join(2);
  await f.drive(8);
  assert.equal(f.engine.gauges().matches, 0);
  assert.equal(f.engine.gauges().held, 0);
  assert.equal(f.notifications.filter(n => n.event === 'match:found').length, 0);
  assert.equal([...f.rows.values()][0].publication_state, 'ABORTED');
  assert.equal(f.rooms.revocations.length >= 1, true);
});

test('PairFence: fencePair validates inputs strictly', async t => {
  const f = await createPairHarness(t);
  assert.throws(() => f.engine.fencePair('not-a-uuid', fid(2)), { code: 'INVALID_PAYLOAD' });
  assert.throws(() => f.engine.fencePair(fid(1), 'bad'), { code: 'INVALID_PAYLOAD' });
  assert.throws(() => f.engine.fencePair(fid(1), fid(1)), { code: 'INVALID_PARTICIPANTS' });
  assert.throws(() => f.engine.fencePair(fid(1), fid(2), 'bad'), { code: 'INVALID_PAYLOAD' });
  assert.throws(() => f.engine.fencePair(fid(1), fid(2), { reason: 'unknown_reason' }), { code: 'INVALID_PAYLOAD' });
  assert.throws(() => f.engine.fencePair(fid(1), fid(2), { initiator: fid(3) }), { code: 'INVALID_PARTICIPANTS' });
  const empty = f.engine.fencePair(fid(1), fid(2));
  assert.deepEqual(empty, { interrupted: false, alreadyEnding: false, kind: null, matchId: null, phase: null });
});

test('PairFence: fencePair interrupts only exact pending/active pair and preserves unrelated third-party matches', async t => {
  const f = await createPairHarness(t);
  await f.join(1);
  await f.join(2);
  await f.drive(4);
  const firstMatchId = f.engine.state.account(fid(1)).matchId;
  await f.engine.leave('c1', { matchId: firstMatchId });
  await f.drive(4);

  // Pair 1 with 3 (active), while 2 and 4 are in a separate active match
  await f.engine.join('c1');
  await f.join(3);
  await f.drive(4);
  const match13 = f.engine.state.account(fid(1)).matchId;
  assert.ok(match13 && match13 !== firstMatchId);

  await f.join(2);
  await f.join(4);
  await f.drive(4);
  const match24 = f.engine.state.account(fid(2)).matchId;
  assert.equal(f.engine.gauges().matches, 2);

  // Fencing (1, 2) must leave (1, 3) and (2, 4) completely untouched
  const noop = f.engine.fencePair(fid(2), fid(1), { initiator: fid(1), reason: 'blocked' });
  assert.equal(noop.interrupted, false);
  assert.equal(f.engine.gauges().matches, 2);
  assert.equal(f.engine.state.account(fid(1)).matchId, match13);
  assert.equal(f.engine.state.account(fid(3)).matchId, match13);
  assert.equal(f.engine.state.account(fid(2)).matchId, match24);
  assert.equal(f.engine.state.account(fid(4)).matchId, match24);

  // Also test unrelated pending reservation immunity
  await f.engine.leave('c1', { matchId: match13 });
  await f.engine.leave('c2', { matchId: match24 });
  await f.drive(4);
  const pendingGate = f.defer();
  f.hooks.set('room:prepare:response', () => pendingGate.promise);
  await f.engine.join('c1');
  await f.join(5);
  await f.engine.step();
  await turn();
  assert.equal(f.engine.gauges().reservations, 1);
  const stillImmune = f.engine.fencePair(fid(1), fid(2), { initiator: fid(1), reason: 'blocked' });
  assert.equal(stillImmune.interrupted, false);
  assert.equal(f.engine.gauges().reservations, 1);
  pendingGate.resolve();
  f.hooks.delete('room:prepare:response');
  await f.drive(5);
  assert.equal(f.engine.gauges().matches, 1);
});

test('PairFence: blocked ending emits left to initiator and partner_left to counterpart, never blocked publicly', async t => {
  const f = await createPairHarness(t);
  await f.join(1);
  await f.join(2);
  await f.connect(2, 'c2_secondary');
  await f.drive(4);
  const matchId = f.engine.state.account(fid(1)).matchId;

  const interrupted = f.engine.fencePair(fid(1), fid(2), { initiator: fid(1), reason: 'blocked' });
  assert.equal(interrupted.interrupted, true);
  assert.equal(interrupted.kind, 'active');
  assert.equal(interrupted.matchId, matchId);
  assert.equal(f.rooms.revocations.length, 1);
  assert.equal(f.engine.gauges().matches, 0);

  // Repeated and reversed calls are idempotent and produce zero duplicate notifications
  const dup = f.engine.fencePair(fid(2), fid(1), { initiator: fid(1), reason: 'blocked' });
  assert.deepEqual({ interrupted: dup.interrupted, alreadyEnding: dup.alreadyEnding, matchId: dup.matchId }, { interrupted: false, alreadyEnding: true, matchId });

  const endedEvents = f.notifications.filter(n => n.event === 'match:ended' && n.payload.matchId === matchId);
  assert.equal(endedEvents.length, 2);
  const ownEvent = endedEvents.find(n => n.connectionId === 'c1');
  const peerEvent = endedEvents.find(n => n.connectionId === 'c2');
  assert.equal(ownEvent.payload.reason, 'left');
  assert.equal(peerEvent.payload.reason, 'partner_left');
  assert.equal(f.notifications.some(n => n.connectionId === 'c2_secondary' && n.event === 'match:ended'), false);
  assert.equal(JSON.stringify(f.notifications).includes('"blocked"'), false);

  await f.drive(5);
  assert.equal(f.rows.get(matchId).status, 'ENDED');
  assert.equal(f.rows.get(matchId).publication_state, 'PUBLISHED');
  assert.equal(f.rows.get(matchId).end_reason, 'blocked');
});

test('PairFence: anonymous block ending (no initiator) emits partner_left to both owners and hides identity', async t => {
  const f = await createPairHarness(t);
  await f.join(1);
  await f.join(2);
  await f.drive(4);
  const matchId = f.engine.state.account(fid(1)).matchId;

  f.engine.fencePair(fid(1), fid(2), { reason: 'blocked' });
  const endedEvents = f.notifications.filter(n => n.event === 'match:ended' && n.payload.matchId === matchId);
  assert.deepEqual(endedEvents.map(e => e.payload.reason), ['partner_left', 'partner_left']);
  await f.drive(4);
  assert.equal(f.rows.get(matchId).end_reason, 'blocked');
});

test('PairFence: marker-phase active match interrupted by fencePair still promotes to ENDED/PUBLISHED safely', async t => {
  const f = await createPairHarness(t);
  const markerGate = f.defer();
  f.hooks.set('marker:before', () => markerGate.promise);
  await f.join(1);
  await f.join(2);
  await f.engine.step();
  await turn();
  const matchId = f.engine.state.account(fid(1)).matchId;
  assert.equal(f.engine.gauges().matches, 1);
  assert.equal(f.rows.get(matchId).publication_state, 'UNPUBLISHED');

  const res = f.engine.fencePair(fid(2), fid(1), { initiator: fid(2), reason: 'blocked' });
  assert.equal(res.interrupted, true);
  assert.equal(f.rooms.revocations.length, 1);
  markerGate.resolve();
  f.hooks.delete('marker:before');
  await f.drive(6);

  assert.equal(f.rows.get(matchId).status, 'ENDED');
  assert.equal(f.rows.get(matchId).publication_state, 'PUBLISHED');
  assert.equal(f.rows.get(matchId).end_reason, 'blocked');
  assert.equal(f.notifications.find(n => n.event === 'match:ended' && n.connectionId === 'c2').payload.reason, 'left');
  assert.equal(f.notifications.find(n => n.event === 'match:ended' && n.connectionId === 'c1').payload.reason, 'partner_left');
});

test('PairFence: concurrent skip, leave, cancel, disconnect remain idempotent with fencePair', async t => {
  // 1) fencePair before leave & skip on active match
  const f1 = await createPairHarness(t);
  await f1.join(1);
  await f1.join(2);
  await f1.drive(3);
  const m1 = f1.engine.state.account(fid(1)).matchId;
  f1.engine.fencePair(fid(1), fid(2), { initiator: fid(1), reason: 'blocked' });
  assert.equal((await f1.engine.leave('c1', { matchId: m1 })).code, 'ALREADY_ENDED');
  await assert.rejects(f1.engine.skip('c2', m1), { code: 'STALE_MATCH' });
  await f1.drive(5);
  assert.equal(f1.notifications.filter(n => n.event === 'match:ended').length, 2);
  assert.equal(f1.log.filter(l => l.name === 'end:before').length, 1);

  // 2) leave before fencePair on active match
  const f2 = await createPairHarness(t);
  await f2.join(1);
  await f2.join(2);
  await f2.drive(3);
  const m2 = f2.engine.state.account(fid(1)).matchId;
  const leaving = f2.engine.leave('c1', { matchId: m2 });
  const raceFence = f2.engine.fencePair(fid(1), fid(2), { initiator: fid(2), reason: 'blocked' });
  assert.equal(raceFence.alreadyEnding, true);
  assert.equal((await leaving).code, 'LEFT');
  await f2.drive(4);
  assert.equal(f2.notifications.filter(n => n.event === 'match:ended').length, 2);
  assert.equal(f2.log.filter(l => l.name === 'end:before').length, 1);

  // 3) cancel before fencePair on pending reservation
  const f3 = await createPairHarness(t);
  const gate3 = f3.defer();
  f3.hooks.set('room:prepare:response', () => gate3.promise);
  await f3.join(1);
  await f3.join(2);
  await f3.engine.step();
  await turn();
  const s1 = f3.engine.state.account(fid(1)).search.searchId;
  const canceling = f3.engine.cancel('c1', s1);
  const pendingRace = f3.engine.fencePair(fid(1), fid(2), { initiator: fid(1), reason: 'blocked' });
  assert.equal(pendingRace.alreadyEnding, true);
  gate3.resolve();
  f3.hooks.delete('room:prepare:response');
  await f3.drive(6);
  assert.equal((await canceling).code, 'CANCELLED');
  assert.equal(f3.engine.gauges().held, 0);
  assert.equal(f3.notifications.filter(n => n.event === 'match:ended').length, 0);
});

test('PairFence: pending-block race defers H->Q rollback while pairPending is true, then resumes cleanly on wakeJob', async t => {
  let pendingBlock = false;
  let blockedPair = false;
  const f = await createPairHarness(t, {
    pairGuard: (a, b) => !(blockedPair && a === fid(1) && b === fid(2)),
    pairPending: (a, b) => pendingBlock && a === fid(1) && b === fid(2)
  });

  await f.join(1);
  await f.join(2);
  const search2Before = structuredClone(f.engine.state.account(fid(2)).search);
  const gate = f.defer();
  f.hooks.set('activate:before', () => gate.promise);

  await f.engine.step();
  await turn();
  assert.equal(f.engine.gauges().held, 2);
  const pendingMatchId = f.engine.state.account(fid(1)).reservationId;

  // Begin block transaction in safety service while reservation is pending
  pendingBlock = true;
  blockedPair = true;
  const fenced = f.engine.fencePair(fid(1), fid(2), { initiator: fid(1), reason: 'blocked' });
  assert.equal(fenced.interrupted, true);
  assert.equal(fenced.kind, 'pending');
  assert.equal(f.rooms.revocations.length, 1);

  gate.resolve();
  f.hooks.delete('activate:before');

  // Drive several maintenance ticks while pairPending stays true:
  // Room & DB abort complete once, H remains held (no premature requeue!), and no DB outage tripped.
  await f.drive(6);
  assert.equal(f.roomsByKey.size, 0);
  assert.equal(f.rows.get(pendingMatchId).status, 'ENDED');
  assert.equal(f.rows.get(pendingMatchId).publication_state, 'ABORTED');
  assert.equal(f.rows.get(pendingMatchId).end_reason, 'blocked');
  assert.equal(f.engine.gauges().held, 2);
  assert.equal(f.engine.gauges().queued, 0);
  assert.equal(f.engine.state.snapshot('c1').availability, 'RECOVERING');
  assert.equal(f.engine.state.snapshot('c2').availability, 'RECOVERING');
  assert.equal(f.log.filter(l => l.name === 'health').length, 0);

  const reconcileCountBeforeResume = f.log.filter(l => l.name === 'reconcile').length;
  const terminateCountBeforeResume = f.log.filter(l => l.name === 'end:before').length;
  assert.equal(reconcileCountBeforeResume, 1);
  assert.equal(terminateCountBeforeResume, 1);

  // waitJob / waitAccountJobs respect caller budget when pending block outlives budget
  const timedOutWait = f.engine.repository.withDeadline({ timeoutMs: 20 }, budget => f.engine.waitAccountJobs(fid(2), budget));
  timedOutWait.catch(() => {});
  f.clock.advance(25);
  await turn();
  await assert.rejects(
    timedOutWait,
    cause => cause?.code === 'SERVICE_UNAVAILABLE' || cause?.code === 'DB_OPERATION_TIMEOUT'
  );

  // Safety block finishes persistence, clears pairPending and wakes deferred job
  let waitedCompleted = false;
  await f.engine.repository.withDeadline({ timeoutMs: 2000 }, async budget => {
    pendingBlock = false;
    assert.equal(f.engine.wakeJob(pendingMatchId), true);
    const settlingPromise = f.engine.waitJob(pendingMatchId, budget).then(() => { waitedCompleted = true; });
    await f.drive(4);
    await settlingPromise;
  });
  assert.equal(waitedCompleted, true);

  // Confirm DB abort was NOT duplicated on resume
  assert.equal(f.log.filter(l => l.name === 'reconcile').length, reconcileCountBeforeResume);
  assert.equal(f.log.filter(l => l.name === 'end:before').length, terminateCountBeforeResume);

  // Initiator ends IDLE unowned (must explicitly join again); non-blocking counterpart is back in Q with original search/ticket
  assert.equal(f.engine.state.snapshot('c1').state, 'IDLE');
  assert.equal(f.engine.state.snapshot('c1').ownership, 'none');
  assert.equal(f.engine.gauges().held, 0);
  assert.equal(f.engine.state.account(fid(2)).state, 'QUEUED');
  assert.equal(f.engine.state.account(fid(2)).search.searchId, search2Before.searchId);
  assert.equal(f.engine.state.account(fid(2)).search.ticket, search2Before.ticket);

  // Third party joins after recovery completes -> pairs cleanly with restored 2!
  await f.join(3);
  await f.drive(4);
  assert.equal(f.engine.gauges().matches, 1);
  assert.equal(f.engine.state.account(fid(2)).state, 'MATCHED');
  assert.equal(f.engine.state.account(fid(3)).state, 'MATCHED');
  assert.equal(f.notifications.filter(n => n.connectionId === 'c2' && n.event === 'match:queued' && n.payload.searchId === search2Before.searchId).length >= 2, true);
  assert.equal(f.engine.wakeJob(pendingMatchId), false);
});

test('PairFence: anonymous pending fence restores both eligible participants to Q while keeping pair blocked', async t => {
  let pendingBlock = false;
  let blockedPair = false;
  const f = await createPairHarness(t, {
    pairGuard: (a, b) => !(blockedPair && a === fid(1) && b === fid(2)),
    pairPending: (a, b) => pendingBlock && a === fid(1) && b === fid(2)
  });

  await f.join(1);
  await f.join(2);
  const gate = f.defer();
  f.hooks.set('create:response', () => gate.promise);
  await f.engine.step();
  await turn();
  const matchId = f.engine.state.account(fid(1)).reservationId;

  pendingBlock = true;
  blockedPair = true;
  f.engine.fencePair(fid(1), fid(2), { reason: 'blocked' });
  gate.resolve();
  f.hooks.delete('create:response');
  await f.drive(4);
  assert.equal(f.engine.gauges().held, 2);

  pendingBlock = false;
  f.engine.wakeJob(matchId);
  await f.drive(5);
  assert.equal(f.engine.gauges().held, 0);
  assert.equal(f.engine.gauges().queued, 2);
  assert.equal(f.engine.gauges().matches, 0);

  await f.join(3);
  await f.join(4);
  await f.drive(6);
  assert.equal(f.engine.gauges().matches, 2);
});

test('PairFence: uncertain block outcome (pairPending throwing / always true) keeps H fenced forever and blocks drained shutdown', async t => {
  let uncertain = false;
  const f = await createPairHarness(t, {
    pairPending: () => {
      if (uncertain) throw new Error('uncertain safety persistence');
      return false;
    }
  });
  f.setCleanupReset(() => { uncertain = false; });

  await f.join(1);
  await f.join(2);
  const gate = f.defer();
  f.hooks.set('create:response', () => gate.promise);
  await f.engine.step();
  await turn();
  uncertain = true;
  f.engine.fencePair(fid(1), fid(2), { initiator: fid(1), reason: 'blocked' });
  gate.resolve();
  f.hooks.delete('create:response');
  await f.drive(6);

  assert.equal(f.engine.gauges().held, 2);
  assert.equal(f.engine.gauges().queued, 0);
  assert.equal(f.engine.state.snapshot('c1').availability, 'RECOVERING');

  const drainedAttempt = f.engine.shutdown();
  assert.equal(drainedAttempt.drained, false);
  assert.equal(drainedAttempt.held, 2);
});

test('PairFence: real RoomManager delayed socket.join interrupted by fencePair revokes synchronously and drains safely', async t => {
  const f = await createPairHarness(t, { useRealRoomManager: true });
  const joinGate = f.defer();
  f.hooks.set('socket:join:c1', async () => {
    await joinGate.promise;
  });

  await f.join(1);
  await f.join(2);
  await f.engine.step();
  for (let n = 0; n < 10 && f.rooms.gauges().pendingJoins === 0; n++) await turn();

  const matchId = f.engine.state.account(fid(1)).reservationId;
  assert.equal(f.rooms.gauges().rooms, 1);
  assert.equal(f.rooms.gauges().pendingJoins, 1);

  const interrupted = f.engine.fencePair(fid(1), fid(2), { initiator: fid(1), reason: 'blocked' });
  assert.equal(interrupted.interrupted, true);
  assert.equal(f.rooms.gauges().revoked, 1);
  assert.equal(f.rooms.gauges().cleanupPending, 1);

  // Resolve stalled join late; RoomManager must still clean up cleanly without leaking room members
  joinGate.resolve();
  f.hooks.delete('socket:join:c1');
  await f.drive(10);

  assert.equal(f.engine.gauges().matches, 0);
  assert.equal(f.engine.gauges().held, 0);
  assert.equal(f.rooms.gauges().rooms, 0);
  assert.equal(f.rooms.gauges().cleanupPending, 0);
  assert.equal(f.rows.get(matchId).publication_state, 'ABORTED');
});

test('PairFence: real RoomManager stalled socket.leave keeps RECOVERING and H held until retry confirms disposal', async t => {
  const f = await createPairHarness(t, { useRealRoomManager: true, leaveTimeoutMs: 50 });
  let stallLeave = true;
  const leaveGate = f.defer();
  f.hooks.set('socket:leave', async () => {
    if (stallLeave) await leaveGate.promise;
  });

  await f.join(1);
  await f.join(2);
  await f.drive(4);
  const matchId = f.engine.state.account(fid(1)).matchId;
  assert.equal(f.engine.gauges().matches, 1);
  assert.equal(f.rooms.gauges().active, 1);

  // Fence active match while adapter leave hangs
  const res = f.engine.fencePair(fid(1), fid(2), { initiator: fid(1), reason: 'blocked' });
  assert.equal(res.interrupted, true);
  assert.equal(f.rooms.gauges().revoked, 1);
  assert.equal(f.rooms.gauges().cleanupPending, 1);

  // Step through bounded leave timeout while adapter still fails to clean room membership
  for (let n = 0; n < 8; n++) {
    await f.engine.step();
    await turn();
    f.clock.advance(60);
  }
  assert.equal(f.rooms.gauges().cleanupPending > 0, true);
  assert.equal(f.engine.state.availability, 'RECOVERING');
  assert.equal(f.engine.gauges().jobs, 1);

  // Restore adapter health & clear timed-out leave promise
  stallLeave = false;
  leaveGate.resolve();
  f.hooks.delete('socket:leave');
  await f.drive(10, 1000);

  assert.equal(f.rooms.gauges().rooms, 0);
  assert.equal(f.rooms.gauges().cleanupPending, 0);
  assert.equal(f.engine.gauges().jobs, 0);
  assert.equal(f.engine.state.availability, 'READY');
  assert.equal(f.rows.get(matchId).status, 'ENDED');
  assert.equal(f.rows.get(matchId).end_reason, 'blocked');
});

test('PairFence selection: B1-B10 collected then denied continues cursor intra-batch and multi-batch to select C', async t => {
  // Part 1: Intra-batch continuation (no duplicate read SQL when batch already buffered C)
  let denyFirstTenIntra = false;
  let yieldAfterTenthIntra = true;
  const intraAnchors = [];
  const f1 = await createPairHarness(t, {
    pairGuard(left, right) {
      if (left !== fid(1) && right !== fid(1)) return false;
      const other = left === fid(1) ? right : left;
      const inFirstTen = Array.from({ length: 10 }, (_, i) => fid(i + 2)).includes(other);
      if (denyFirstTenIntra && inFirstTen) return false;
      if (yieldAfterTenthIntra && other === fid(11)) {
        // Trigger 5ms slice exit only once B10 enters scan.blocked pool
        if (f1.log.some(l => l.name === 'candidate:blocks')) {
          yieldAfterTenthIntra = false;
          f1.clock.advance(5);
        }
      }
      return true;
    }
  });
  f1.hooks.set('candidate:blocks', ({ anchor }) => { intraAnchors.push(anchor); });

  await f1.join(1); // A
  for (let n = 2; n <= 12; n++) await f1.join(n); // B1..B10 (2..11) + C (12)
  await f1.engine.step(); await turn(); // Batch 1 loaded, eligibility+blocks read, B1..B10 collected -> pool.full + 5ms slice yield
  assert.equal(f1.engine.gauges().matches, 0);
  assert.equal(f1.rows.size, 0);

  denyFirstTenIntra = true;
  await f1.drive(4); // filters B1..B10 out, continues scan.batch -> picks and publishes C (fid(12))
  assert.equal(intraAnchors.filter(id => id === fid(1)).length, 1, 'intra-batch continuation must not repeat SQL for anchor A');
  assert.equal(f1.engine.gauges().metrics.passes, 1);
  assert.equal(f1.engine.gauges().matches, 1);
  assert.equal(f1.engine.state.account(fid(1)).state, 'MATCHED');
  assert.equal(f1.engine.state.account(fid(12)).state, 'MATCHED');

  // Part 2: Multi-batch cursor continuation (B1..B10 in batch 1, denied B11..B99, C at #100 in batch 2)
  let denyFirstTenMulti = false;
  let yieldAfterTenthMulti = true;
  const f2 = await createPairHarness(t, {
    pairGuard(left, right) {
      if (left !== fid(1) && right !== fid(1)) return false;
      const other = left === fid(1) ? right : left;
      for (let n = 12; n <= 100; n++) {
        if (other === fid(n)) return false;
      }
      if (Array.from({ length: 10 }, (_, i) => fid(i + 2)).includes(other)) {
        if (denyFirstTenMulti) return false;
        if (yieldAfterTenthMulti && other === fid(11) && f2.log.some(l => l.name === 'candidate:blocks')) {
          yieldAfterTenthMulti = false;
          f2.clock.advance(5);
        }
      }
      return true;
    }
  });

  await f2.join(1); // A
  for (let n = 2; n <= 101; n++) await f2.join(n); // B1..B99 + C (101) across 2 batches
  for (let n = 0; n < 4 && f2.engine.gauges().metrics.candidateStatements < 2; n++) {
    await f2.engine.step(); await turn();
  }
  // Collect B1..B10 paused right at slice boundary after candidate:blocks
  assert.equal(f2.engine.gauges().matches, 0);
  assert.equal(f2.rows.size, 0);
  assert.equal(f2.engine.gauges().metrics.passes, 1);

  // Now deny B1..B10; engine must retain anchor/cursor and scan batch 2 for C (101)
  denyFirstTenMulti = true;
  await f2.drive(8);
  assert.equal(f2.engine.gauges().metrics.passes, 1, 'continuation must not restart sweep pass');
  assert.equal(f2.engine.gauges().matches, 1);
  assert.equal(f2.engine.state.account(fid(1)).state, 'MATCHED');
  assert.equal(f2.engine.state.account(fid(101)).state, 'MATCHED');
  assert.equal([...f2.rows.values()][0].user_a_id, fid(1));
  assert.equal([...f2.rows.values()][0].user_b_id, fid(101));
});

test('PairFence selection: recent-partner fallback is preserved when B1-B10 are denied mid-scan', async t => {
  let denyTen = false;
  let yieldOnTenth = true;
  const f = await createPairHarness(t, {
    pairGuard(left, right) {
      if (left !== fid(1) && right !== fid(1)) return false;
      const other = left === fid(1) ? right : left;
      if (Array.from({ length: 10 }, (_, i) => fid(i + 3)).includes(other)) {
        if (denyTen) return false;
        if (yieldOnTenth && other === fid(12) && f.log.some(l => l.name === 'candidate:blocks')) {
          yieldOnTenth = false;
          f.clock.advance(5);
        }
      }
      return true;
    }
  });

  // Match 1 with 2 (R1), then leave so 2 is recorded as a recent partner of 1
  await f.join(1);
  await f.join(2);
  await f.drive(4);
  await f.engine.leave('c1', { matchId: f.engine.state.account(fid(1)).matchId });
  await f.drive(3);

  await f.engine.join('c1');
  await f.engine.join('c2'); // R1 enters before or alongside B1..B10
  for (let n = 3; n <= 12; n++) await f.join(n); // B1..B10 (3..12)

  await f.engine.step(); await turn(); // R1 added to recent, B1..B10 fill preferred + 5ms slice yield
  assert.equal(f.engine.gauges().matches, 0);

  denyTen = true;
  await f.drive(4);
  assert.equal(f.engine.gauges().matches, 1);
  assert.equal(f.engine.state.account(fid(1)).state, 'MATCHED');
  assert.equal(f.engine.state.account(fid(2)).state, 'MATCHED');
});

test('PairFence selection: exhausted multi-batch scan terminates cleanly without busy loops when all pairs denied', async t => {
  let denyAllForAnchor = false;
  let yieldOnTenth = true;
  const f = await createPairHarness(t, {
    pairGuard(left, right) {
      if (denyAllForAnchor) return false;
      const other = left === fid(1) ? right : right === fid(1) ? left : null;
      if (yieldOnTenth && other === fid(11) && f.log.some(l => l.name === 'candidate:blocks')) {
        yieldOnTenth = false;
        f.clock.advance(5);
      }
      return true;
    }
  });

  await f.join(1);
  for (let n = 2; n <= 105; n++) await f.join(n);
  for (let n = 0; n < 4 && f.engine.gauges().metrics.candidateStatements < 2; n++) {
    await f.engine.step(); await turn();
  }
  assert.equal(f.engine.gauges().matches, 0);
  assert.equal(f.rows.size, 0);

  denyAllForAnchor = true;
  await f.drive(10, 0);
  const readsAfterExhaustion = f.engine.gauges().metrics.candidateStatements;
  assert.equal(f.engine.gauges().matches, 0);
  assert.equal(f.engine.gauges().held, 0);
  assert.equal(f.engine.gauges().queued, 105);

  // Confirm anchor exhaustion does not busy-loop within the sweep slice/budget
  await f.drive(10, 0);
  assert.equal(f.engine.gauges().metrics.candidateStatements, readsAfterExhaustion);
  assert.equal(f.engine.gauges().matches, 0);
});

test('PairFence integration: real Socket.IO loopback match -> fencePair revokes room and projects blocked safely', async t => {
  let blockedPair = false;
  const h = await createLoopbackPairHarness(t, {
    pairGuard: (a, b) => !(blockedPair && a === fid(1) && b === fid(2))
  });

  const c1 = await h.connect({ session: 11, user: 1 });
  const c2 = await h.connect({ session: 12, user: 2 });

  const j1 = await new Promise(resolve => c1.client.emit('match:join', h.payload(c1.client), resolve));
  const j2 = await new Promise(resolve => c2.client.emit('match:join', h.payload(c2.client), resolve));
  assert.equal(j1.code, 'JOINED');
  assert.equal(j2.code, 'JOINED');

  await h.drive();
  const matchId = h.engine.state.account(fid(1)).matchId;
  assert.ok(matchId);
  assert.equal(h.rooms.gauges().active, 1);
  assert.equal(h.rooms.gauges().rooms, 1);

  const matchRooms = [...h.io.of('/').adapter.rooms.entries()].filter(([name]) => name.startsWith('match:'));
  assert.equal(matchRooms.length, 1);
  assert.equal(matchRooms[0][1].size, 2);

  const waitForPacket = (holder, event) => {
    const found = holder.packets.find(p => p.event === event);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), 1500);
      const onPacket = (ev, payload) => {
        if (ev !== event) return;
        clearTimeout(timer);
        holder.client.offAny(onPacket);
        resolve({ event: ev, payload });
      };
      holder.client.onAny(onPacket);
    });
  };

  const endedWait1 = waitForPacket(c1, 'match:ended');
  const endedWait2 = waitForPacket(c2, 'match:ended');

  // Fence active pair via engine.fencePair and forbid re-pairing via pairGuard
  blockedPair = true;
  const interrupted = h.engine.fencePair(fid(1), fid(2), { initiator: fid(1), reason: 'blocked' });
  assert.equal(interrupted.interrupted, true);
  assert.equal(interrupted.kind, 'active');
  assert.equal(h.rooms.gauges().revoked, 1);

  await h.drive();
  const [e1, e2] = await Promise.all([endedWait1, endedWait2]);
  assert.equal(h.rooms.gauges().rooms, 0);
  assert.equal(h.rooms.gauges().active, 0);
  assert.equal(h.rooms.gauges().cleanupPending, 0);
  assert.equal([...h.io.of('/').adapter.rooms.keys()].some(name => name.startsWith('match:')), false);

  assert.equal(e1.payload.reason, 'left');
  assert.equal(e2.payload.reason, 'partner_left');
  assert.equal(h.h.data.matches.get(matchId).end_reason, 'blocked');

  // Re-joining must not re-pair blocked pair
  const r1 = await new Promise(resolve => c1.client.emit('match:join', h.payload(c1.client), resolve));
  const r2 = await new Promise(resolve => c2.client.emit('match:join', h.payload(c2.client), resolve));
  assert.equal(r1.code, 'JOINED');
  assert.equal(r2.code, 'JOINED');
  await h.drive();
  assert.equal(h.engine.gauges().matches, 0);
  assert.equal(h.engine.gauges().queued, 2);
});
