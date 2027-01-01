import { createHash } from 'node:crypto';
import { FoundationError } from './validation.js';

const busy = () => new FoundationError('BUSY', 503);
export class RequestLedger {
  #accounts = new Map(); #size = 0; #cursor = null;
  constructor({ now = () => performance.now(), perAccount = 128, maximum = 20000, ttl = 120000, callbacks = 8 } = {}) {
    if (!Number.isInteger(perAccount) || perAccount < 1 || perAccount > 128 || !Number.isInteger(maximum) || maximum < 1 || maximum > 20000 || ttl !== 120000 || !Number.isInteger(callbacks) || callbacks < 1 || callbacks > 8) throw busy();
    this.now = now; this.perAccount = perAccount; this.maximum = maximum; this.ttl = ttl; this.callbacks = callbacks;
  }
  sweep() {
    // Bounded incremental sweep, never a full 20,000-entry scan per packet.
    this.#cursor ??= this.#accounts.entries();
    for (let i = 0; i < 32; i++) {
      const next = this.#cursor.next(); if (next.done) { this.#cursor = null; break; }
      this.#expire(...next.value);
    }
  }
  #expire(userId, map) {
    for (const [id, e] of map) {
      if (e.pinned && e.settled && e.until) { try { if (e.until() === true) e.resolve(); } catch { /* Keep uncertain ownership. */ } }
      if (e.result && e.settled && !e.pinned && this.now() >= e.completedAt + this.ttl) { map.delete(id); this.#size--; }
    }
    if (!map.size) this.#accounts.delete(userId);
  }
  fingerprint(event, payload) {
    return createHash('sha256').update(JSON.stringify([event, Object.entries(payload).sort(([a], [b]) => a.localeCompare(b))])).digest('hex');
  }
  lookup(userId, requestId, connectionGeneration, fingerprint) {
    const map = this.#accounts.get(userId); if (!map) return null; this.#expire(userId, map);
    const e = map.get(requestId); if (!e) return null;
    if (e.connectionGeneration !== connectionGeneration || e.fingerprint !== fingerprint) throw new FoundationError('REQUEST_ID_REUSED', 400);
    return e;
  }
  begin(userId, requestId, connectionGeneration, ownerGeneration, fingerprint) {
    this.sweep(); let map = this.#accounts.get(userId); if (map) this.#expire(userId, map);
    map = this.#accounts.get(userId);
    if ((map?.size ?? 0) >= this.perAccount || this.#size >= this.maximum) throw busy();
    if (!map) { map = new Map(); this.#accounts.set(userId, map); }
    if (map.has(requestId)) throw busy();
    let resolve;
    const e = { connectionGeneration, ownerGeneration, fingerprint, result: null, completedAt: null, settled: false, pinned: false, until: null, waiting: 0, promise: new Promise(r => { resolve = r; }) };
    e.settle = () => { if (!e.settled) { e.settled = true; if (e.result) e.completedAt = this.now(); } };
    e.pin = (until = null) => { e.pinned = true; e.until = until; };
    e.resolve = () => { e.pinned = false; e.until = null; e.completedAt = this.now(); };
    e.complete = (result, { settled = true } = {}) => {
      if (e.result) return;
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 2048) throw new FoundationError('SERVICE_UNAVAILABLE', 503);
      e.result = structuredClone(result); e.completedAt = this.now(); if (settled) e.settle(); resolve(e.result);
    };
    map.set(requestId, e); this.#size++; return e;
  }
  async wait(e) {
    if (e.waiting >= this.callbacks) throw busy();
    e.waiting++; try { return structuredClone(await e.promise); } finally { e.waiting--; }
  }
  gauges() { return { entries: this.#size, accounts: this.#accounts.size }; }
}

const windows = Object.freeze({
  account: [[60, 60000]],
  'match:join': [[6, 10000]],
  'match:skip': [[6, 10000]],
  'match:status': [[5, 10000]],
  'safety:block': [[10, 60000]],
  'safety:report': [[3, 600000], [10, 86400000]],
  'chat:send': [[12, 10000]],
  'call:invite': [[4, 10000], [12, 60000]],
  'call:accept': [[6, 10000]],
  'call:reject': [[6, 10000]],
  'call:offer': [[4, 10000]],
  'call:answer': [[4, 10000]],
  'call:ice': [[30, 10000]],
  'call:end': [[8, 10000]]
});
export const CONTROL_PACKETS_PER_10S = 20;
export const ICE_PACKETS_PER_10S = 32;
export const GLOBAL_PACKETS_PER_10S = 48;

export class GatewayRates {
  #accounts = new Map(); #packets = new Map(); #cursor = null; #packetCursor = null;
  constructor({ now = () => performance.now(), capacity = 5000 } = {}) { if (!Number.isInteger(capacity) || capacity < 1 || capacity > 5000) throw busy(); this.now = now; this.capacity = capacity; }
  packet(connectionId, event = null) {
    const now = this.now();
    let c = this.#packets.get(connectionId);
    if (!c) {
      if (this.#packets.size >= this.capacity) {
        return { retryAfterMs: 10000, close: true };
      }
      c = { times: [], iceTimes: [], violations: 0 };
      this.#packets.set(connectionId, c);
    }
    c.times = c.times.filter(t => now < t + 10000);
    c.iceTimes = c.iceTimes.filter(t => now < t + 10000);
    const totalCount = c.times.length + c.iceTimes.length;
    if (totalCount >= GLOBAL_PACKETS_PER_10S) {
      const oldest = c.times.length && c.iceTimes.length
        ? Math.min(c.times[0], c.iceTimes[0])
        : (c.times[0] ?? c.iceTimes[0]);
      return { retryAfterMs: Math.max(0, Math.ceil(oldest + 10000 - now)), close: ++c.violations >= 3 };
    }
    if (event === 'call:ice') {
      if (c.iceTimes.length >= ICE_PACKETS_PER_10S) {
        return { retryAfterMs: Math.max(0, Math.ceil(c.iceTimes[0] + 10000 - now)), close: ++c.violations >= 3 };
      }
      c.iceTimes.push(now);
      return null;
    }
    if (c.times.length >= CONTROL_PACKETS_PER_10S) {
      return { retryAfterMs: Math.max(0, Math.ceil(c.times[0] + 10000 - now)), close: ++c.violations >= 3 };
    }
    c.times.push(now);
    return null;
  }
  close(connectionId) { this.#packets.delete(connectionId); }
  #expire(c) {
    for (const [key, values] of c) { const longest = Math.max(...windows[key].map(x => x[1])); const kept = values.filter(t => this.now() < t + longest); if (kept.length) c.set(key, kept); else c.delete(key); }
  }
  sweep() {
    this.#cursor ??= this.#accounts.entries();
    for (let n = 0; n < 32; n++) { const next = this.#cursor.next(); if (next.done) { this.#cursor = null; break; } const [id, c] = next.value; this.#expire(c); if (!c.size) this.#accounts.delete(id); }
    const now = this.now();
    this.#packetCursor ??= this.#packets.entries();
    for (let n = 0; n < 32; n++) {
      const next = this.#packetCursor.next();
      if (next.done) { this.#packetCursor = null; break; }
      const [id, c] = next.value;
      if (c.violations > 0) continue;
      const hasRecentCtrl = c.times.some(t => now < t + 10000);
      const hasRecentIce = c.iceTimes.some(t => now < t + 10000);
      if (!hasRecentCtrl && !hasRecentIce) this.#packets.delete(id);
    }
  }
  charge(userId, event) {
    this.sweep(); let c = this.#accounts.get(userId);
    if (!c) { if (this.#accounts.size >= this.capacity) throw busy(); c = new Map(); this.#accounts.set(userId, c); }
    this.#expire(c);
    let retry = 0;
    for (const key of ['account', event]) for (const [limit, interval] of windows[key] ?? []) {
      const values = (c.get(key) ?? []).filter(t => this.now() < t + interval);
      if (values.length >= limit) retry = Math.max(retry, Math.ceil(values[values.length - limit] + interval - this.now()));
    }
    // Rejected fresh intents still spend the account abuse budget. A rate-
    // rejected operation does not replace an admitted business-window timestamp
    // and silently extend that event's advertised retry window.
    for (const key of ['account', event]) if (windows[key]) {
      if (key !== 'account' && retry) continue;
      const maximum = Math.max(...windows[key].map(x => x[0])), values = c.get(key) ?? [];
      values.push(this.now()); if (values.length > maximum) values.shift(); c.set(key, values);
    }
    return retry ? { retryAfterMs: retry } : null;
  }
  gauges() { return { accounts: this.#accounts.size, connections: this.#packets.size }; }
}
