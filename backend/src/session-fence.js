import { FoundationError } from './matchmaking/validation.js';

const unavailable = () => new FoundationError('SERVICE_UNAVAILABLE', 503);

// Private process-local coordination. No token, timer-based uncertainty release,
// database inference or restoration of a previous connection's ownership.
export class SessionFences {
  #sessions = new Map(); #accounts = new Map(); #listeners = new Set(); #sequence = 0;
  #diagnostics = { listenerFailures: 0 };
  constructor({ capacity = 1000, contexts = 4096, waiters = 32 } = {}) {
    if (![capacity, contexts, waiters].every(Number.isSafeInteger) || capacity < 1 || capacity > 1000 || contexts < 1 || contexts > 4096 || waiters < 1 || waiters > 32) throw unavailable();
    this.capacity = capacity; this.contextLimit = contexts; this.waiterLimit = waiters;
  }
  #entry(identity) {
    let e = this.#sessions.get(identity.sessionId);
    if (e && e.userId !== identity.userId) throw unavailable();
    if (!e) {
      if (this.#sessions.size >= this.capacity) throw unavailable();
      e = { sessionId: identity.sessionId, userId: identity.userId, generation: ++this.#sequence, contexts: new Set(), fence: null, drain: null };
      this.#sessions.set(e.sessionId, e);
    }
    return e;
  }
  subscribe(listener) {
    if (typeof listener !== 'function' || this.#listeners.size >= 8) throw unavailable();
    this.#listeners.add(listener); return () => this.#listeners.delete(listener);
  }
  #emit(e, phase) {
    for (const listener of this.#listeners) {
      try {
        const result = listener({ sessionId: e.sessionId, userId: e.userId, generation: e.generation, phase });
        if (result?.then) { result.catch(() => {}); this.#diagnostics.listenerFailures++; }
      } catch { this.#diagnostics.listenerFailures++; }
    }
  }
  status(identity) {
    const e = this.#sessions.get(identity.sessionId);
    if (e && e.userId !== identity.userId) return 'UNKNOWN';
    if (this.#accounts.has(identity.userId)) return 'PENDING';
    return e?.fence?.phase ?? 'OPEN';
  }
  allowed(identity) { return this.status(identity) === 'OPEN'; }
  capture(identity) {
    if (!this.allowed(identity) || this.gauges().contexts >= this.contextLimit) throw unavailable();
    const e = this.#entry(identity), token = { generation: e.generation, live: true };
    e.contexts.add(token);
    return {
      valid: () => token.live && e.generation === token.generation && this.#sessions.get(e.sessionId) === e && this.allowed(identity),
      release: () => {
        if (!token.live) return; token.live = false; e.contexts.delete(token);
        if (!e.contexts.size) { e.drain?.(); e.drain = null; this.#prune(e); }
      }
    };
  }
  #prune(e) {
    if (!e.contexts.size && (!e.fence || e.fence.phase === 'REVOKED' && !e.fence.waiters && !e.fence.running)) {
      if (this.#sessions.get(e.sessionId) === e) this.#sessions.delete(e.sessionId);
    }
  }
  #drained(e) {
    if (!e.contexts.size) return Promise.resolve();
    return new Promise(resolve => { e.drain = resolve; });
  }
  #same(e, f) { return this.#sessions.get(e.sessionId) === e && e.fence === f && e.generation === f.generation; }
  async #release(e, f) {
    await this.#drained(e);
    if (!this.#same(e, f) || this.#accounts.has(e.userId)) return false;
    e.fence = null; e.generation = ++this.#sequence; this.#emit(e, 'OPEN'); this.#prune(e); return true;
  }
  #revoked(e, f) {
    if (!this.#same(e, f)) return;
    f.phase = 'REVOKED'; this.#emit(e, 'REVOKED');
  }
  revoke(identity, persistence) {
    const e = this.#entry(identity);
    let f = e.fence;
    if (!f) {
      e.generation = ++this.#sequence;
      f = { generation: e.generation, phase: 'PENDING', waiters: 0, running: true, promise: null, recovery: null };
      e.fence = f; this.#emit(e, 'PENDING');
      // Begin synchronously, before the first database admission await.
      let write; try { write = persistence.revoke(identity); } catch (error) { write = Promise.reject(error); }
      f.promise = Promise.resolve(write).then(() => { this.#revoked(e, f); }, async error => {
        if (error.details?.outcome === 'COMMITTED') this.#revoked(e, f);
        else if (error.revocationOutcome === 'ROLLED_BACK') {
          try {
            const outcome = await persistence.reconcile(identity);
            if (outcome === 'REVOKED') this.#revoked(e, f);
            else if (outcome === 'VALID') await this.#release(e, f);
            else { f.phase = 'UNKNOWN'; this.#emit(e, 'UNKNOWN'); }
          } catch { f.phase = 'UNKNOWN'; this.#emit(e, 'UNKNOWN'); }
        } else { f.phase = 'UNKNOWN'; this.#emit(e, 'UNKNOWN'); }
        throw error;
      }).finally(() => { f.running = false; this.#prune(e); });
      f.promise.catch(() => {});
    }
    if (f.waiters >= this.waiterLimit) return Promise.reject(unavailable());
    f.waiters++;
    return f.promise.finally(() => { f.waiters--; this.#prune(e); });
  }
  reconcile(identity, persistence) {
    const e = this.#sessions.get(identity.sessionId), f = e?.fence;
    if (!e || e.userId !== identity.userId || !f) return Promise.resolve(false);
    if (f.running) return f.promise.then(() => true, () => false);
    if (f.recovery) return f.recovery;
    f.recovery = (async () => {
      const outcome = await persistence.reconcile(identity);
      if (!this.#same(e, f)) return false;
      if (outcome === 'REVOKED') { this.#revoked(e, f); return true; }
      if (outcome === 'VALID') return this.#release(e, f);
      return false;
    })().finally(() => { f.recovery = null; this.#prune(e); });
    return f.recovery;
  }
  // Trusted integration seam only. Administrative persistence belongs to 1.5.
  fenceAccount(userId) {
    if (!this.#accounts.has(userId) && this.#accounts.size >= this.capacity) throw unavailable();
    const generation = ++this.#sequence; this.#accounts.set(userId, generation);
    for (const e of this.#sessions.values()) if (e.userId === userId) {
      e.generation = ++this.#sequence;
      // This remains the SAME session attempt, composed with a separate account
      // fence. Its acknowledged revoke must still close its session sockets.
      if (e.fence) e.fence.generation = e.generation;
    }
    // Registered sockets need the notice even when all short-lived async
    // captures have drained and their session entries have been reclaimed.
    this.#emit({ sessionId: null, userId, generation }, 'ACCOUNT_PENDING');
    return { release: () => { if (this.#accounts.get(userId) !== generation) return false; this.#accounts.delete(userId); return true; } };
  }
  gauges() {
    let contexts = 0, fences = 0, waiters = 0, unknown = 0;
    for (const e of this.#sessions.values()) { contexts += e.contexts.size; if (e.fence) { fences++; waiters += e.fence.waiters; if (e.fence.phase === 'UNKNOWN') unknown++; } }
    return { sessions: this.#sessions.size, contexts, fences, waiters, unknown, accounts: this.#accounts.size, ...this.#diagnostics };
  }
}
