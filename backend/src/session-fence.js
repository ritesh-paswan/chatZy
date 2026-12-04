import { FoundationError } from './matchmaking/validation.js';

const unavailable = () => new FoundationError('SERVICE_UNAVAILABLE', 503);

// Private process-local coordination. No token, timer-based uncertainty release,
// database inference or restoration of a previous connection's ownership.
export class SessionFences {
  #sessions = new Map(); #accounts = new Map(); #listeners = new Set(); #sequence = 0; #activeRecoveries = 0;
  #diagnostics = { listenerFailures: 0 };
  #reconcileDiagnostics = { attempts: 0, successes: 0, failures: 0, exhausted: 0 };
  constructor({ capacity = 1000, contexts = 4096, waiters = 32, maxAttempts = 64, maxRecoveries = 16, now = () => performance.now() } = {}) {
    if (![capacity, contexts, waiters, maxAttempts, maxRecoveries].every(Number.isSafeInteger)
      || capacity < 1 || capacity > 1000 || contexts < 1 || contexts > 4096 || waiters < 1 || waiters > 32
      || maxAttempts < 1 || maxAttempts > 1000 || maxRecoveries < 1 || maxRecoveries > 32
      || typeof now !== 'function' || !Number.isFinite(now()) || now() < 0) throw unavailable();
    this.capacity = capacity; this.contextLimit = contexts; this.waiterLimit = waiters;
    this.maxAttempts = maxAttempts; this.maxRecoveries = maxRecoveries; this.now = now;
  }
  #entry(identity) {
    if (!identity || typeof identity.sessionId !== 'string' || !identity.sessionId || typeof identity.userId !== 'string' || !identity.userId) throw unavailable();
    let e = this.#sessions.get(identity.sessionId);
    if (e && e.userId !== identity.userId) throw unavailable();
    const exp = Number.isSafeInteger(identity.tokenExpiresAt) ? identity.tokenExpiresAt : null;
    if (!e) {
      if (this.#sessions.size >= this.capacity) throw unavailable();
      e = { sessionId: identity.sessionId, userId: identity.userId, tokenExpiresAt: exp, generation: ++this.#sequence, contexts: new Set(), fence: null, drain: null };
      this.#sessions.set(e.sessionId, e);
    } else if (exp !== null && (e.tokenExpiresAt === null || exp < e.tokenExpiresAt)) {
      e.tokenExpiresAt = exp;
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
    if (!identity || typeof identity.sessionId !== 'string' || typeof identity.userId !== 'string') return 'UNKNOWN';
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
    if (!e.contexts.size && (!e.fence || ['REVOKED', 'INELIGIBLE'].includes(e.fence.phase) && !e.fence.waiters && !e.fence.running && !e.fence.recovery)) {
      if (this.#sessions.get(e.sessionId) === e) this.#sessions.delete(e.sessionId);
    }
  }
  #drained(e) {
    if (!e.contexts.size) return Promise.resolve();
    return new Promise(resolve => { e.drain = resolve; });
  }
  #same(e, f) { return this.#sessions.get(e.sessionId) === e && e.fence === f && e.generation === f.generation; }
  async #release(e, f, observedGeneration = f.generation, observedAccount = null) {
    if (!this.#same(e, f) || e.generation !== observedGeneration || (this.#accounts.get(e.userId) ?? null) !== observedAccount || this.#accounts.has(e.userId)) return false;
    await this.#drained(e);
    if (!this.#same(e, f) || e.generation !== observedGeneration || (this.#accounts.get(e.userId) ?? null) !== observedAccount || this.#accounts.has(e.userId)) return false;
    e.fence = null; e.generation = ++this.#sequence; this.#emit(e, 'OPEN'); this.#prune(e); return true;
  }
  #revoked(e, f) {
    if (!this.#same(e, f)) return;
    e.generation = ++this.#sequence; f.generation = e.generation;
    f.phase = 'REVOKED'; this.#emit(e, 'REVOKED');
  }
  #ineligible(e, f) {
    if (!this.#same(e, f)) return;
    e.generation = ++this.#sequence; f.generation = e.generation;
    f.phase = 'INELIGIBLE'; this.#emit(e, 'INELIGIBLE');
  }
  #recordFailure(f) {
    f.failures++;
    f.due = this.now() + Math.min(30000, 1000 * 2 ** Math.min(5, f.failures - 1));
    this.#reconcileDiagnostics.failures++;
    if (f.attempts >= this.maxAttempts) this.#reconcileDiagnostics.exhausted++;
  }
  revoke(identity, persistence) {
    const e = this.#entry(identity);
    let f = e.fence;
    if (!f) {
      e.generation = ++this.#sequence;
      f = { fenceId: e.generation, generation: e.generation, phase: 'PENDING', waiters: 0, running: true, promise: null, recovery: null, attempts: 0, failures: 0, due: 0 };
      e.fence = f; this.#emit(e, 'PENDING');
      const actor = { userId: e.userId, sessionId: e.sessionId, tokenExpiresAt: e.tokenExpiresAt };
      // Begin synchronously, before the first database admission await.
      let write; try { write = persistence.revoke(actor); } catch (error) { write = Promise.reject(error); }
      f.promise = Promise.resolve(write).then(() => { this.#revoked(e, f); }, async error => {
        if (error.details?.outcome === 'COMMITTED') this.#revoked(e, f);
        else if (error.revocationOutcome === 'ROLLED_BACK') {
          const observedGeneration = e.generation;
          const observedAccount = this.#accounts.get(e.userId) ?? null;
          try {
            const outcome = await persistence.reconcile(actor);
            if (!this.#same(e, f)) throw error;
            if (outcome === 'REVOKED') this.#revoked(e, f);
            else if (outcome === 'INELIGIBLE') this.#ineligible(e, f);
            else if (outcome === 'VALID') {
              const released = e.generation === observedGeneration
                && (this.#accounts.get(e.userId) ?? null) === observedAccount
                && !this.#accounts.has(e.userId)
                && await this.#release(e, f, observedGeneration, observedAccount);
              if (!released && this.#same(e, f)) { f.phase = 'UNKNOWN'; this.#emit(e, 'UNKNOWN'); }
            } else { f.phase = 'UNKNOWN'; this.#emit(e, 'UNKNOWN'); }
          } catch { if (this.#same(e, f)) { f.phase = 'UNKNOWN'; this.#emit(e, 'UNKNOWN'); } }
        } else if (this.#same(e, f)) { f.phase = 'UNKNOWN'; this.#emit(e, 'UNKNOWN'); }
        throw error;
      }).finally(() => { f.running = false; this.#prune(e); });
      f.promise.catch(() => {});
    }
    if (f.waiters >= this.waiterLimit) return Promise.reject(unavailable());
    f.waiters++;
    return f.promise.finally(() => { f.waiters--; this.#prune(e); });
  }
  unresolved({ limit = 100, now = this.now(), dueOnly = false } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw unavailable();
    if (now !== null && (!Number.isFinite(now) || now < 0)) throw unavailable();
    const list = [];
    for (const e of this.#sessions.values()) {
      const f = e.fence;
      if (!f || f.phase !== 'UNKNOWN') continue;
      if (dueOnly && (f.running || f.recovery || f.attempts >= this.maxAttempts || now !== null && now < f.due)) continue;
      list.push(Object.freeze({
        sessionId: e.sessionId,
        userId: e.userId,
        tokenExpiresAt: e.tokenExpiresAt,
        generation: f.generation,
        attempts: f.attempts,
        failures: f.failures,
        due: f.due,
        exhausted: f.attempts >= this.maxAttempts
      }));
      if (list.length >= limit) break;
    }
    return Object.freeze(list);
  }
  reconcile(identity, persistence, { respectBackoff = false } = {}) {
    if (!identity || typeof identity.sessionId !== 'string' || typeof identity.userId !== 'string' || typeof persistence?.reconcile !== 'function') {
      return Promise.resolve(false);
    }
    const e = this.#sessions.get(identity.sessionId), f = e?.fence;
    if (!e || e.userId !== identity.userId || !f) return Promise.resolve(false);
    if (f.running) {
      if (f.waiters >= this.waiterLimit) return Promise.reject(unavailable());
      const settled = () => {
        const cur = this.#sessions.get(identity.sessionId);
        if (!cur || !cur.fence) return true;
        if (cur.fence !== f) return false;
        return ['REVOKED', 'INELIGIBLE'].includes(f.phase);
      };
      f.waiters++;
      return f.promise.then(settled, settled).finally(() => { f.waiters--; this.#prune(e); });
    }
    if (!f.recovery) {
      if (['REVOKED', 'INELIGIBLE'].includes(f.phase)) { this.#prune(e); return Promise.resolve(true); }
      if (f.attempts >= this.maxAttempts) return Promise.resolve(false);
      if (respectBackoff && this.now() < f.due) return Promise.resolve(false);
      if (this.#activeRecoveries >= this.maxRecoveries) return Promise.reject(unavailable());
      if (f.waiters >= this.waiterLimit) return Promise.reject(unavailable());
      const actor = {
        userId: e.userId,
        sessionId: e.sessionId,
        tokenExpiresAt: e.tokenExpiresAt ?? (Number.isSafeInteger(identity.tokenExpiresAt) ? identity.tokenExpiresAt : null)
      };
      const fenceId = f.fenceId;
      const observedGeneration = e.generation;
      const observedAccount = this.#accounts.get(e.userId) ?? null;
      f.attempts++;
      this.#reconcileDiagnostics.attempts++;
      this.#activeRecoveries++;
      const run = (async () => {
        try {
          const outcome = await persistence.reconcile(actor);
          if (!this.#same(e, f) || f.fenceId !== fenceId) return false;
          if (outcome === 'REVOKED') { this.#revoked(e, f); this.#reconcileDiagnostics.successes++; return true; }
          if (outcome === 'INELIGIBLE') { this.#ineligible(e, f); this.#reconcileDiagnostics.successes++; return true; }
          if (outcome === 'VALID') {
            const released = e.generation === observedGeneration
              && (this.#accounts.get(e.userId) ?? null) === observedAccount
              && !this.#accounts.has(e.userId)
              && await this.#release(e, f, observedGeneration, observedAccount);
            if (!released && this.#same(e, f) && f.fenceId === fenceId) {
              f.phase = 'UNKNOWN'; this.#recordFailure(f); this.#emit(e, 'UNKNOWN');
            } else if (released) {
              this.#reconcileDiagnostics.successes++;
            }
            return released;
          }
          if (this.#same(e, f) && f.fenceId === fenceId) { f.phase = 'UNKNOWN'; this.#recordFailure(f); }
          return false;
        } catch (error) {
          if (this.#same(e, f) && f.fenceId === fenceId) { f.phase = 'UNKNOWN'; this.#recordFailure(f); }
          throw error;
        }
      })().finally(() => { this.#activeRecoveries--; if (f.recovery === run) f.recovery = null; this.#prune(e); });
      f.recovery = run;
      f.recovery.catch(() => {});
    }
    if (f.waiters >= this.waiterLimit) return Promise.reject(unavailable());
    f.waiters++;
    return f.recovery.finally(() => { f.waiters--; this.#prune(e); });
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
    return {
      generation,
      release: () => {
        if (this.#accounts.get(userId) !== generation) return false;
        this.#accounts.delete(userId);
        const releaseGeneration = ++this.#sequence;
        for (const e of this.#sessions.values()) if (e.userId === userId) {
          e.generation = ++this.#sequence;
          if (e.fence) e.fence.generation = e.generation;
        }
        this.#emit({ sessionId: null, userId, generation: releaseGeneration }, 'ACCOUNT_OPEN');
        return true;
      }
    };
  }
  gauges() {
    let contexts = 0, fences = 0, waiters = 0, unknown = 0;
    for (const e of this.#sessions.values()) { contexts += e.contexts.size; if (e.fence) { fences++; waiters += e.fence.waiters; if (e.fence.phase === 'UNKNOWN') unknown++; } }
    return { sessions: this.#sessions.size, contexts, fences, waiters, unknown, accounts: this.#accounts.size, ...this.#diagnostics };
  }
  recoveryGauges() {
    let unknown = 0, exhausted = 0;
    for (const e of this.#sessions.values()) {
      if (e.fence?.phase === 'UNKNOWN') {
        unknown++;
        if (e.fence.attempts >= this.maxAttempts) exhausted++;
      }
    }
    return { unknown, exhausted, activeRecoveries: this.#activeRecoveries, capacity: this.capacity, maxAttempts: this.maxAttempts, maxRecoveries: this.maxRecoveries, ...this.#reconcileDiagnostics };
  }
}
