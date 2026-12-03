import { AsyncResource } from 'node:async_hooks';
import { FoundationError, UUID } from './validation.js';
import { CLIENT_EVENTS, parseEvent, acknowledgement, outbound, safeSnapshot, requestReference } from './gateway-contract.js';
import { RequestLedger, GatewayRates } from './gateway-policy.js';
import { observeDeadline } from './response-deadline.js';
import { readCookie } from '../session-cookie.js';
import { currentDeadline } from './deadline.js';

const failure = code => new FoundationError(code, 503);
const fatalAuth = new Set(['UNAUTHORIZED_SESSION', 'SESSION_EXPIRED', 'SESSION_REVOKED', 'ACCOUNT_SUSPENDED', 'ACCOUNT_INELIGIBLE']);

// Explicit isolated composition. It cannot be selected through an environment
// flag and is never constructed by the ordinary Phase 0 application.
export class SocketGateway {
  #connections = new Map(); #bySession = new Map(); #byAccount = new Map(); #sequence = 0; #pending = 0;
  #safetyRecovery = new Map(); #safetyActive = 0; #closed = false; #unsubscribe;
  #root; #rootClosed = false;
  #diagnostics = { adapterFailures: 0, responseFailures: 0, unauthorizedNotifications: 0, backpressureClosures: 0 };
  constructor({ sessions, makeEngine, safety = null, origins, now = () => performance.now(), wall = Date.now, timers = { setTimeout, clearTimeout }, ledger, rates }) {
    if (currentDeadline() || !sessions?.fences || typeof sessions.authorize !== 'function' || typeof makeEngine !== 'function' || !Array.isArray(origins) || !origins.length) throw failure('SERVICE_UNAVAILABLE');
    this.sessions = sessions; this.safety = safety; this.origins = new Set(origins); this.now = now; this.wall = wall; this.timers = timers;
    this.ledger = ledger ?? new RequestLedger({ now }); this.rates = rates ?? new GatewayRates({ now });
    this.engine = makeEngine({ actorGuard: actor => this.actorGuard(actor), notify: batch => this.notify(batch), maintenance: () => { this.ledger.sweep(); this.rates.sweep(); } });
    if (sessions.repository && sessions.repository.admission !== this.engine.repository.admission) throw failure('SERVICE_UNAVAILABLE');
    this.#root = new AsyncResource('chatzy-gateway-coordinator');
    this.#unsubscribe = sessions.fences.subscribe(change => {
      const ids = [...((change.sessionId === null ? this.#byAccount.get(change.userId) : this.#bySession.get(change.sessionId)) ?? [])];
      for (const id of ids) {
        const r = this.#connections.get(id); if (!r || r.identity.userId !== change.userId) continue;
        if (change.phase === 'OPEN') {
          // This is a NEW initialization only after definitive resolution and
          // drainage of the old generation. It must not inherit an expired
          // logout handler, or revive that handler's authority/deadline.
          this.#root.runInAsyncScope(() => this.initialize(r)).catch(() => { this.#diagnostics.adapterFailures++; });
          continue;
        }
        this.#pause(r, change.phase === 'ACCOUNT_PENDING' ? 'account_suspended' : 'session_revoked');
        if (change.phase === 'REVOKED') r.socket.disconnect(true);
      }
    });
  }
  #within(options, work) {
    // withDeadline deliberately checks synchronously at entry. Resource owners
    // must also clean up when that initial check rejects before work begins.
    try { return Promise.resolve(this.engine.repository.withDeadline(options, work)); }
    catch (error) { return Promise.reject(error); }
  }
  #finishRoot() {
    if (this.#closed && !this.#pending && !this.#rootClosed) { this.#rootClosed = true; this.#root.emitDestroy(); }
  }
  #usable(r) {
    return !this.#closed && r.socket.connected && this.#connections.get(r.socket.id) === r && r.verified && Math.min(r.identity.tokenExpiresAt, r.actor?.tokenExpiresAt ?? Infinity) > this.wall() && this.sessions.fences.allowed(r.identity);
  }
  #authorize(r, lane = 'foreground') {
    const token = readCookie(r.socket.handshake.headers.cookie), identity = this.sessions.identity(token);
    if (!identity || identity.userId !== r.identity.userId || identity.sessionId !== r.identity.sessionId) return Promise.resolve({ session: null, code: 'UNAUTHORIZED_SESSION' });
    return this.sessions.authorize(token, { lane });
  }
  actorGuard(actor) {
    if (!this.sessions.fences.allowed(actor)) return false;
    for (const id of this.#bySession.get(actor.sessionId) ?? []) {
      const r = this.#connections.get(id);
      if (r && r.identity.userId === actor.userId && this.#usable(r) && r.actor?.tokenExpiresAt === actor.tokenExpiresAt) return true;
    }
    return false;
  }
  #pause(r, reason = 'disconnect') {
    r.generation = ++this.#sequence; r.ready = false; r.verified = false; r.engineGeneration = null;
    if (r.joinIntent) { r.joinIntent.valid = false; r.joinIntent.context?.cancel(); }
    this.engine.disconnect(r.socket.id, reason);
  }
  detach(id) {
    const r = this.#connections.get(id); if (!r) return;
    this.#pause(r); this.#connections.delete(id); this.rates.close(id);
    const set = this.#bySession.get(r.identity.sessionId); set?.delete(id); if (!set?.size) this.#bySession.delete(r.identity.sessionId);
    const account = this.#byAccount.get(r.identity.userId); account?.delete(id); if (!account?.size) this.#byAccount.delete(r.identity.userId);
  }
  #denyAuthorization(r, code) {
    const accountWide = ['ACCOUNT_SUSPENDED', 'ACCOUNT_INELIGIBLE'].includes(code);
    const sessionWide = ['UNAUTHORIZED_SESSION', 'SESSION_EXPIRED', 'SESSION_REVOKED'].includes(code);
    const ids = accountWide ? this.#byAccount.get(r.identity.userId) : sessionWide ? this.#bySession.get(r.identity.sessionId) : [r.socket.id];
    for (const id of [...(ids ?? [])]) {
      const receiver = this.#connections.get(id); if (!receiver) continue;
      receiver.denial = code;
      if (receiver === r) receiver.joinIntent = null;
      this.#pause(receiver, accountWide ? 'account_suspended' : code === 'SESSION_EXPIRED' ? 'session_expired' : 'session_revoked');
      // Invalidate locally immediately. Enqueue the initiating command's safe
      // failure ACK before closing its transport; other affected sockets close.
      if (receiver === r) receiver.closeAfterResponse = true; else receiver.socket.disconnect(true);
    }
  }
  attach(socket, token) {
    if (this.#closed || this.#connections.size >= 4000 || this.#connections.has(socket.id)) { socket.disconnect(true); return Promise.resolve(false); }
    const identity = this.sessions.identity(token); if (!identity) { socket.disconnect(true); return Promise.resolve(false); }
    const r = { socket, identity, generation: ++this.#sequence, ready: false, verified: false, actor: null, engineGeneration: null, lastSnapshot: null, joinIntent: null, initializing: null, denial: null, closeAfterResponse: false };
    this.#connections.set(socket.id, r); let set = this.#bySession.get(identity.sessionId); if (!set) { set = new Set(); this.#bySession.set(identity.sessionId, set); } set.add(socket.id);
    let account = this.#byAccount.get(identity.userId); if (!account) { account = new Set(); this.#byAccount.set(identity.userId, account); } account.add(socket.id);
    socket.once('disconnecting', () => this.detach(socket.id));
    socket.once('disconnect', () => this.detach(socket.id));
    // The packet middleware also counts unknown event names and rejects extra
    // positional arguments before any handler/database work.
    socket.use((packet, next) => {
      const limited = this.rates.packet(socket.id);
      if (limited) { this.#respond(packet.at(-1), acknowledgement(requestReference(packet[1]), 'RATE_LIMIT_EXCEEDED', limited), r); if (limited.close) socket.disconnect(true); return; }
      if (CLIENT_EVENTS.includes(packet[0]) && (packet.length < 2 || packet.length > 3 || packet.length === 3 && typeof packet[2] !== 'function')) {
        this.#respond(packet.at(-1), acknowledgement(requestReference(packet[1]), 'INVALID_PAYLOAD'), r); return;
      }
      next();
    });
    for (const event of CLIENT_EVENTS) socket.on(event, (payload, ack) => { this.handle(r, event, payload, ack).catch(() => { this.#diagnostics.responseFailures++; }); });
    if (!this.origins.has(socket.handshake.headers.origin)) return Promise.resolve(false);
    return this.initialize(r);
  }
  initialize(r) {
    if (r.initializing) return r.initializing;
    if (!this.origins.has(r.socket.handshake.headers.origin) || this.#closed) return Promise.resolve(false);
    if (this.#pending >= 16) { r.socket.disconnect(true); return Promise.resolve(false); }
    const generation = r.generation; let capture;
    try { capture = this.sessions.fences.capture(r.identity); } catch { return Promise.resolve(false); }
    this.#pending++;
    r.initializing = this.#within({ valid: () => r.socket.connected && r.generation === generation && capture.valid() }, async budget => {
      const auth = await this.#authorize(r, 'authentication'); budget.check();
      if (!auth.session) throw failure(auth.code);
      if (!UUID.test(auth.session.user.id)) throw failure('UNAUTHORIZED_SESSION');
      // A physical socket cannot silently reset its revision baseline after the
      // engine legitimately expires a fully offline account. Require reconnect.
      if (r.lastSnapshot && !this.engine.state.account(r.identity.userId)) throw failure('UNAUTHORIZED_SESSION');
      r.actor = { userId: auth.session.user.id, sessionId: auth.session.id, tokenExpiresAt: auth.session.expiresAt }; r.verified = true;
      r.lastSnapshot = null; // A freshly authorized initialization emits a full baseline, even at an unchanged account revision.
      await this.engine.connect(r.socket.id, r.actor); budget.check();
      r.engineGeneration = this.engine.state.connection(r.socket.id)?.generation; r.ready = true;
      return true;
    }).catch(error => {
      if (r.generation === generation) { this.#pause(r); if (fatalAuth.has(error.code) || this.sessions.fences.allowed(r.identity)) r.socket.disconnect(true); }
      return false;
    }).finally(() => { capture.release(); this.#pending--; r.initializing = null; this.#finishRoot(); });
    return r.initializing;
  }
  #snapshot(r) {
    if (!r.ready || !this.#usable(r)) return null;
    try { return safeSnapshot(this.engine.state.snapshot(r.socket.id)); } catch { return null; }
  }
  #writable(r) {
    const connection = r.socket.client?.conn;
    // Explicit model sockets have no transport. Actual Engine.IO sockets must
    // not accumulate an unbounded outgoing queue behind a non-reading peer.
    if (!r.socket.client || Array.isArray(connection?.writeBuffer) && connection.writeBuffer.length < 64) return true;
    if (!r.overflowClosed) {
      r.overflowClosed = true; this.#diagnostics.backpressureClosures++;
      this.#pause(r, 'service_error'); r.socket.disconnect(true);
    }
    return false;
  }
  #respond(ack, result, r = null) {
    if (typeof ack !== 'function') return;
    if (r && (!r.socket.connected || !this.#writable(r))) return;
    try { ack(structuredClone(result)); } catch { this.#diagnostics.responseFailures++; }
  }
  #retainSafety(r, payload, event, error) {
    if (this.#safetyRecovery.has(r.identity.userId)) return;
    // Reserve bounded recovery capacity BEFORE dispatch, and retain only fixed
    // typed keys. The adapter owns canonical durable reconciliation in 1.5.
    const record = { requestId: payload.requestId, matchId: payload.matchId, event, category: payload.category ?? null,
      reportId: typeof error.details?.operation?.reportId === 'string' && UUID.test(error.details.operation.reportId) ? error.details.operation.reportId : null,
      outcome: error.details?.outcome === 'COMMITTED' ? 'COMMITTED' : 'UNKNOWN', fence: null };
    this.#safetyRecovery.set(r.identity.userId, record);
    try { record.fence = this.sessions.fences.fenceAccount(r.identity.userId); }
    catch {
      // An unexpectedly exhausted shared fence owner cannot be bypassed. Keep
      // this exact obligation and drain the isolated composition, never evict it.
      this.#diagnostics.adapterFailures++; this.shutdown(); this.engine.shutdown();
    }
  }
  notify(batch) {
    if (!Array.isArray(batch) || batch.length > 8000) { this.#diagnostics.adapterFailures++; throw failure('SERVICE_UNAVAILABLE'); }
    // Validate the entire batch before enqueueing any packet.
    const safe = [], staged = new Map();
    try {
      for (const item of batch) {
        const r = this.#connections.get(item.connectionId);
        if (!r || !this.#usable(r)) { this.#diagnostics.unauthorizedNotifications++; continue; }
        const c = this.engine.state.connection(item.connectionId);
        if (!c || c.actor.sessionId !== r.identity.sessionId || r.engineGeneration !== null && r.engineGeneration !== c.generation) continue;
        const payload = outbound(item.event, item.payload), serialized = JSON.stringify(payload.snapshot);
        if (payload.snapshot.epoch !== this.engine.state.epoch) throw failure('SERVICE_UNAVAILABLE');
        const previous = staged.get(r) ?? r.lastSnapshot;
        if (previous && payload.snapshot.epoch === previous.epoch) {
          if (payload.snapshot.revision < previous.revision) continue;
          if (payload.snapshot.revision === previous.revision && serialized !== previous.serialized) throw failure('SERVICE_UNAVAILABLE');
        }
        r.engineGeneration = c.generation;
        staged.set(r, { epoch: payload.snapshot.epoch, revision: payload.snapshot.revision, serialized });
        safe.push({ r, event: item.event, payload, serialized });
      }
      for (const { r, event, payload, serialized } of safe) {
        if (!this.#usable(r)) continue;
        const previous = r.lastSnapshot;
        // Suppress repeated identical notifications, not distinct found/state
        // events describing one transition at the same revision.
        if (previous?.epoch === payload.snapshot.epoch && previous.revision > payload.snapshot.revision) continue;
        const eventKey = event === 'safety:confirmed' ? event + ':' + payload.requestId : event;
        if (previous?.revision === payload.snapshot.revision && previous.epoch === payload.snapshot.epoch && previous.events.has(eventKey)) continue;
        if (!this.#writable(r)) throw failure('SERVICE_UNAVAILABLE');
        const events = previous?.revision === payload.snapshot.revision && previous.epoch === payload.snapshot.epoch ? previous.events : new Set();
        events.add(eventKey); if (events.size > 32) events.delete(events.values().next().value);
        r.socket.emit(event, payload); r.lastSnapshot = { epoch: payload.snapshot.epoch, revision: payload.snapshot.revision, serialized, events };
      }
    } catch { this.#diagnostics.adapterFailures++; throw failure('SERVICE_UNAVAILABLE'); }
  }
  async handle(r, event, raw, ack) {
    let payload;
    try { payload = parseEvent(event, raw, ack); }
    catch { try { this.rates.charge(r.identity.userId, event); } catch {} this.#respond(ack, acknowledgement(requestReference(raw), 'INVALID_PAYLOAD'), r); return; }
    const deny = code => this.#respond(ack, acknowledgement(payload.requestId, code), r);
    if (!this.origins.has(r.socket.handshake.headers.origin)) { deny('ORIGIN_NOT_ALLOWED'); return; }
    const fence = this.sessions.fences.status(r.identity);
    if (fence !== 'OPEN') { deny(fence === 'REVOKED' ? 'SESSION_REVOKED' : 'SERVICE_UNAVAILABLE'); return; }
    if (Math.min(r.identity.tokenExpiresAt, r.actor?.tokenExpiresAt ?? Infinity) <= this.wall()) {
      this.#denyAuthorization(r, 'SESSION_EXPIRED'); deny('SESSION_EXPIRED'); r.socket.disconnect(true); return;
    }
    if (!r.ready || !this.#usable(r)) { deny('SERVICE_UNAVAILABLE'); return; }
    // Only this originating connection can invalidate its pre-admission join.
    // This changes no queue/owner data and does not await a SQL permit.
    const current = this.#snapshot(r);
    let seenRequest = false;
    try { seenRequest = !!this.ledger.lookup(r.identity.userId, payload.requestId, r.generation, this.ledger.fingerprint(event, payload)); } catch { seenRequest = true; }
    const currentCleanup = !seenRequest && current?.epoch === payload.epoch && payload.knownRevision <= current.revision;
    if (currentCleanup && event === 'match:leave' && payload.searchId === null && payload.matchId === null && r.joinIntent && current.state === 'IDLE' && current.ownership !== 'other') {
      r.joinIntent.valid = false; r.joinIntent.context?.cancel();
    }
    if (currentCleanup && ['match:cancel', 'match:leave'].includes(event)) {
      try { this.engine.fenceCleanup(r.socket.id, payload); } catch { /* Normal fresh authorization determines the safe response. */ }
    }
    if (this.#pending >= 16) { deny(['match:cancel', 'match:leave'].includes(event) ? 'SERVICE_UNAVAILABLE' : 'BUSY'); return; }
    let capture; try { capture = this.sessions.fences.capture(r.identity); } catch { deny('SERVICE_UNAVAILABLE'); return; }
    const generation = r.generation;
    const intent = event === 'match:join' ? r.joinIntent ?? { valid: true, context: null } : null;
    if (intent) r.joinIntent = intent;
    this.#pending++; let entry = null, authorized = false, context, replay = false, quotaCharged = false, workSettled = false;
    const pending = this.#within({ valid: () => r.generation === generation && this.#usable(r) && capture.valid() && (!intent || intent.valid) }, async budget => {
      context = budget; if (intent) intent.context = budget;
      const auth = await this.#authorize(r); budget.check();
      if (!auth.session) throw failure(auth.code);
      authorized = true;
      const snapshot = this.#snapshot(r); if (!snapshot) throw failure('SERVICE_UNAVAILABLE');
      if (event !== 'match:status' && payload.epoch !== snapshot.epoch) throw failure('STALE_EPOCH');
      if (event !== 'match:status' && payload.knownRevision > snapshot.revision) throw failure('INVALID_PAYLOAD');
      const fingerprint = this.ledger.fingerprint(event, payload), existing = this.ledger.lookup(r.identity.userId, payload.requestId, generation, fingerprint);
      if (existing && event !== 'match:status') {
        replay = true;
        const result = await this.ledger.wait(existing); budget.check(); return result;
      }
      const a = this.engine.state.account(r.identity.userId);
      if (event !== 'match:status' && a.owner && a.owner.connectionId !== r.socket.id) throw failure('OWNERSHIP_CONFLICT');
      // Resource/state precedence precedes quotas; the engine remains the final
      // authority and rechecks after its own authorization await.
      this.#resource(event, payload, a, r);
      const limited = this.rates.charge(r.identity.userId, event);
      quotaCharged = true;
      if (limited) return acknowledgement(payload.requestId, 'RATE_LIMIT_EXCEEDED', { ...limited, snapshot });
      if (!existing) entry = this.ledger.begin(r.identity.userId, payload.requestId, generation, a.owner?.generation ?? null, fingerprint);
      budget.check();
      let result;
      if (event === 'match:status') result = await this.engine.status(r.socket.id);
      else if (event === 'match:join') result = await this.engine.join(r.socket.id);
      else if (event === 'match:cancel') result = await this.engine.cancel(r.socket.id, payload.searchId);
      else if (event === 'match:leave') result = await this.engine.leave(r.socket.id, payload);
      else if (event === 'match:skip') result = await this.engine.skip(r.socket.id, payload.matchId);
      else {
        if (typeof this.safety?.execute !== 'function') throw failure('SERVICE_UNAVAILABLE');
        if (this.#safetyRecovery.size + this.#safetyActive >= 1000) throw failure('BUSY');
        this.#safetyActive++;
        try {
          result = await this.engine.safety(r.socket.id, (actor, parent) => this.safety.execute({ event, requestId: payload.requestId, matchId: payload.matchId, category: payload.category, actor, parent, valid: () => capture.valid() && this.#usable(r) }),
            error => { entry?.pin(); this.#retainSafety(r, payload, event, error); });
        } finally { this.#safetyActive--; }
      }
      budget.check();
      const latest = this.#snapshot(r); if (!latest) throw failure('SERVICE_UNAVAILABLE');
      if (event === 'match:status') this.notify([{ connectionId: r.socket.id, event: 'match:state', payload: { snapshot: latest } }]);
      if (event.startsWith('safety:')) {
        if (!result || result.action !== event.slice(7) || result.matchId !== payload.matchId || !['created', 'already_exists'].includes(result.result)) throw failure('SERVICE_UNAVAILABLE');
        const report = event === 'safety:report';
        result = { code: report ? result.result === 'created' ? 'REPORTED' : 'DUPLICATE_REPORT' : result.result === 'created' ? 'BLOCKED' : 'BLOCK_ALREADY_EXISTS', reportId: report ? result.reportId : null };
        this.notify([{ connectionId: r.socket.id, event: 'safety:confirmed', payload: { requestId: payload.requestId, action: event.slice(7), matchId: payload.matchId, result: result.code === 'REPORTED' || result.code === 'BLOCKED' ? 'created' : 'already_exists', reportId: result.reportId, snapshot: latest } }]);
      }
      return acknowledgement(payload.requestId, result.code, { snapshot: event === 'match:join' ? result.snapshot : latest, reportId: result.reportId });
    }).catch(error => {
      if (authorized && !replay && !quotaCharged) { try { this.rates.charge(r.identity.userId, event); } catch {} }
      const revoked = this.sessions.fences.status(r.identity);
      const code = revoked !== 'OPEN' ? revoked === 'REVOKED' ? 'SESSION_REVOKED' : 'SERVICE_UNAVAILABLE' : r.denial ?? error.code;
      const snapshot = authorized && revoked === 'OPEN' && r.generation === generation ? this.#snapshot(r) : null;
      if (entry && ['match:cancel', 'match:leave', 'match:skip'].includes(event) && this.engine.state.availability !== 'READY') {
        const userId = r.identity.userId;
        entry.pin(() => this.engine.state.availability === 'READY' && !this.#safetyRecovery.has(userId));
      }
      const result = acknowledgement(payload.requestId, code, { snapshot });
      if (fatalAuth.has(code) || !authorized && (!intent || intent.valid)) {
        // The classified failure is already settling this command. Do not let
        // local disconnect cancel its own response observer and replace that
        // safe classification with a racing generic timeout response.
        this.#denyAuthorization(r, code);
      }
      return result;
    }).finally(() => { workSettled = true; entry?.settle(); capture.release(); this.#pending--; if (intent && r.joinIntent === intent) r.joinIntent = null; this.#finishRoot(); });
    // withDeadline invokes its async callback synchronously, so context exists.
    const response = context ? observeDeadline(context, pending) : pending;
    let result;
    try { result = await response; }
    catch {
      result = acknowledgement(payload.requestId, 'SERVICE_UNAVAILABLE');
      if ((!intent || intent.valid) && this.#connections.get(r.socket.id) === r) this.#denyAuthorization(r, 'SERVICE_UNAVAILABLE');
    }
    if (entry) entry.complete(result, { settled: workSettled });
    this.#respond(ack, result, r);
    if (r.closeAfterResponse) r.socket.disconnect(true);
  }
  #resource(event, p, a, r) {
    if (event === 'match:join' && a.state === 'MATCHED' || event === 'match:cancel' && a.state === 'MATCHED') throw failure('ALREADY_MATCHED');
    if (event === 'match:cancel' && a.search?.searchId !== p.searchId && a.lastSearch?.searchId !== p.searchId) throw failure('STALE_SEARCH');
    if (event === 'match:skip' && a.matchId !== p.matchId) throw failure('STALE_MATCH');
    if (event === 'match:leave') {
      if (p.searchId && a.search?.searchId !== p.searchId && a.lastSearch?.searchId !== p.searchId) throw failure('STALE_SEARCH');
      if (p.matchId && a.matchId !== p.matchId && !(a.lastTerminal?.matchId === p.matchId && a.lastTerminal.connectionId === r.socket.id && a.lastTerminal.intent === a.intent)) throw failure('STALE_MATCH');
      if (p.searchId === null && p.matchId === null && a.state !== 'IDLE') throw failure('INVALID_PAYLOAD');
    }
  }
  gauges() { return { connections: this.#connections.size, pending: this.#pending, coordinatorOpen: !this.#rootClosed, safetyRecovery: this.#safetyRecovery.size, safetyActive: this.#safetyActive, ledger: this.ledger.gauges(), rates: this.rates.gauges(), ...this.#diagnostics }; }
  shutdown() {
    this.#closed = true; this.#unsubscribe(); for (const r of [...this.#connections.values()]) { this.detach(r.socket.id); r.socket.disconnect(true); }
    this.#finishRoot();
    return { pending: this.#pending, safetyRecovery: this.#safetyRecovery.size };
  }
}
