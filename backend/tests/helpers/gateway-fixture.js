import './unit-env.js';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { engineFixture, turn } from './engine-fixture.js';
import { SessionFences } from '../../src/session-fence.js';
import { SocketGateway } from '../../src/matchmaking/events.js';
import { fid } from './foundation-store.js';

class ModelSocket extends EventEmitter {
  constructor(id, origin) { super(); this.id = id; this.handshake = { headers: { origin } }; this.connected = true; this.outbound = []; this.middleware = []; }
  use(fn) { this.middleware.push(fn); }
  emit(event, payload) { if (this.outbound.length >= 4096) throw new Error('Offline packet bound'); this.outbound.push({ event, payload: structuredClone(payload) }); return true; }
  disconnect() { if (this.connected) { this.connected = false; super.emit('disconnect'); } }
  fire(event, payload, ack) {
    const packet = [event, payload, ...(ack ? [ack] : [])]; let index = 0;
    const next = () => { if (index < this.middleware.length) this.middleware[index++](packet, next); else super.emit(event, payload, ack); }; next();
  }
  request(event, payload) { return new Promise(resolve => this.fire(event, payload, resolve)); }
}
export async function gatewayFixture(t, options = {}) {
  const f = await engineFixture(), fences = new SessionFences(), tokens = new Map(), sockets = [], authorization = new Map();
  let sequence = 10000, reads = 0;
  const sessions = {
    fences, identity: token => tokens.get(token) ?? null,
    async authorize(token) {
      reads++; const a = tokens.get(token); const hook = f.hooks.get('gateway:authorization'); if (hook) await hook(a);
      if (!a) return { session: null, code: 'UNAUTHORIZED_SESSION' };
      const code = authorization.get(a.sessionId) ?? (a.tokenExpiresAt <= f.wall() ? 'SESSION_EXPIRED' : f.users.get(a.userId)?.eligible !== true ? 'ACCOUNT_INELIGIBLE' : null);
      return code ? { session: null, code } : { code: null, session: { id: a.sessionId, expiresAt: a.tokenExpiresAt, user: { id: a.userId, collegeDomain: 'college.test' } } };
    }
  };
  const gateway = new SocketGateway({ sessions, origins: ['http://localhost:5173'], now: f.clock.now, wall: f.wall, timers: f.clock, safety: options.safety,
    makeEngine: adapters => { f.engine.actorGuard = adapters.actorGuard; f.engine.notify = adapters.notify; f.engine.maintenance = adapters.maintenance; return f.engine; }, ...options.gateway });
  async function connection(n = 1, options = {}) {
    const { session = n, wait = true } = options;
    const origin = Object.hasOwn(options, 'origin') ? options.origin : 'http://localhost:5173';
    const actor = { ...f.actor(n), sessionId: fid(2000 + session) }, token = 'offline-model-' + sequence++;
    tokens.set(token, actor); if (!f.users.has(actor.userId)) f.users.set(actor.userId, { eligible: true, guard: true });
    const socket = new ModelSocket('model-' + sequence++, origin); sockets.push(socket);
    socket.handshake.headers.cookie = 'chatzy_session=' + encodeURIComponent(token);
    const initializing = gateway.attach(socket, token); if (wait) await initializing;
    return { socket, actor, token, initializing };
  }
  const payload = (c, fields = {}) => { const s = f.engine.state.connection(c.socket.id) && f.engine.state.snapshot(c.socket.id); return { requestId: fid(sequence++), epoch: f.engine.state.epoch, knownRevision: s?.revision ?? 0, ...fields }; };
  const send = (c, event, fields = {}) => c.socket.request(event, event === 'match:status' ? { requestId: fid(sequence++), epoch: null, ...fields } : payload(c, fields));
  t.after(async () => { f.hooks.clear(); gateway.shutdown(); await turn(); await f.cleanup(); assert.equal(gateway.gauges().pending, 0); assert.equal(gateway.gauges().coordinatorOpen, false); assert.equal(gateway.gauges().connections, 0); assert.equal(fences.gauges().contexts, 0); });
  return { ...f, gateway, fences, sessions, authorization, tokens, sockets, connection, payload, send, reads: () => reads };
}
