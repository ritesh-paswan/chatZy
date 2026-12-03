import './unit-env.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createAuthRouter } from '../../src/auth-routes.js';
import { attachSocketServer } from '../../src/socket.js';
import { MatchingEngine } from '../../src/matchmaking/engine.js';
import { SocketGateway } from '../../src/matchmaking/events.js';
import { gatewayDatabase } from './gateway-database.js';
import { tokenFor } from './session-fixture.js';
import { fid } from './foundation-store.js';
const frontendRequire = createRequire(new URL('../../../frontend/package.json', import.meta.url));
const clientIO = frontendRequire('socket.io-client').io;

export async function gatewayLoopback(t, { gatewayEnabled = true } = {}) {
  const h = gatewayDatabase(), clients = [], memberships = new Map(), transports = new Set(), controls = []; let engine, gateway;
  if (gatewayEnabled) {
    gateway = new SocketGateway({ sessions: h.sessions, origins: ['http://localhost:5173'], makeEngine: adapters => {
      engine = new MatchingEngine({ repository: h.repository, ...adapters,
        reader: { eligibility: async actors => new Map(actors.map(a => [a.userId, true])), blocks: async () => new Set(), health: async () => true },
        rooms: {
          async prepare(input) { memberships.set(input.roomKey, [...input.owners]); return input; },
          async verify(input, owners) { return owners.every(id => memberships.get(input.roomKey)?.includes(id)); },
          ready(input, owners) { return owners.every(id => memberships.get(input.roomKey)?.includes(id)); },
          async dispose(input) { memberships.delete(input.roomKey); return true; }
        }
      }); return engine;
    } });
    assert.equal(await engine.boot(), true);
  }
  const app = express(); app.use(express.json()); app.use(cookieParser()); app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'chatzy-api' }));
  app.use('/api/auth', createAuthRouter({ database: h.database, sessions: h.sessions }));
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((_error, _req, res, _next) => res.status(500).json({ error: 'Internal server error' }));
  const server = createServer(app), io = attachSocketServer(server, { sessions: h.sessions, gateway });
  io.engine.on('connection', socket => { if (transports.size >= 32) throw new Error('Offline transport ownership bound'); transports.add(socket.transport); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const base = `http://127.0.0.1:${server.address().port}`;
  function signed(session = 11, user = 1, options = {}) { return tokenFor(fid(user), { jwtid: fid(session), ...options }); }
  async function connect({ transport = 'polling', origin = 'http://localhost:5173', session = 11, user = 1, token = signed(session, user), state = gatewayEnabled && !!origin } = {}) {
    const client = clientIO(base, { transports: [transport], forceNew: true, reconnection: false, autoConnect: false, timeout: 2000,
      extraHeaders: { ...(origin ? { Origin: origin } : {}), ...(token ? { Cookie: 'chatzy_session=' + token } : {}) } });
    clients.push(client); const packets = []; client.onAny((event, payload) => packets.push({ event, payload }));
    const outcome = await new Promise(resolve => {
      const timer = setTimeout(() => { client.disconnect(); resolve({ ok: false, error: 'timeout' }); }, 2500);
      const finish = result => { clearTimeout(timer); resolve(result); };
      client.once(state ? 'match:state' : 'authenticated', payload => finish({ ok: true, payload })); client.once('connect_error', error => finish({ ok: false, error: error.message })); client.connect();
    });
    return { client, token, packets, ...outcome };
  }
  async function request(route, { method = 'GET', token, body } = {}) {
    const response = await fetch(base + route, { method, headers: { ...(token ? { Cookie: 'chatzy_session=' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(3000) });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
  }
  const payload = (client, extra = {}) => { const serverSocket = io.of('/').sockets.get(client.id); const s = engine.state.snapshot(serverSocket.id); return { requestId: randomUUID(), epoch: s.epoch, knownRevision: s.revision, ...extra }; };
  const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); controls.push(resolve); return { promise, resolve }; };
  t.after(async () => {
    h.hooks.clear(); for (const resolve of controls) resolve(); for (const client of clients) client.disconnect(); gateway?.shutdown();
    await new Promise(resolve => setImmediate(resolve));
    if (engine) { for (let n = 0; n < 30 && !engine.shutdown().drained; n++) await new Promise(resolve => setImmediate(resolve)); assert.equal(engine.shutdown().drained, true); }
    await h.database.settle();
    // Dispose only harness-owned transports AFTER workers/leases have settled.
    // Engine.IO's polling transport otherwise retains its 30s buffered-close
    // callback when its test client has already stopped polling. No timeout or
    // production behavior is changed, and no test uses force-exit.
    const closures = [...transports].filter(transport => transport.readyState !== 'closed').map(transport => new Promise(resolve => transport.once('close', resolve)));
    io.engine.close();
    for (const transport of transports) {
      if (transport.readyState === 'closing' && typeof transport.shouldClose === 'function') { const close = transport.shouldClose; transport.shouldClose = null; close(); }
      if (transport.name === 'websocket' && transport.socket.readyState !== 3) transport.socket.terminate();
    }
    await Promise.all(closures);
    await new Promise(resolve => io.close(resolve)); server.closeAllConnections();
    assert.equal(io.engine.clientsCount, 0); for (const transport of transports) assert.equal(transport.readyState, 'closed');
    assert.equal(h.state.active, 0); for (const lane of Object.values(h.repository.admission.snapshot())) assert.deepEqual(lane, { active: 0, waiting: 0 });
    assert.equal(h.fences.gauges().contexts, 0); assert.equal(gateway?.gauges().pending ?? 0, 0); assert.equal(memberships.size, 0);
    if (gateway) assert.equal(gateway.gauges().coordinatorOpen, false);
  });
  return { ...h, server, io, gateway, engine, connect, request, signed, payload, defer };
}
