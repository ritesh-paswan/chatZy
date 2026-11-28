import { AsyncLocalStorage } from 'node:async_hooks';
import { FoundationError } from './matchmaking/validation.js';
import { currentDeadline } from './matchmaking/deadline.js';

const ownership = new AsyncLocalStorage();
const defaults = Object.freeze({
  authentication: { slots: 2, queue: 32, wait: 250 },
  foreground: { slots: 2, queue: 32, wait: 250 },
  background: { slots: 2, queue: 16, wait: 250 },
  'critical-interactive': { slots: 1, queue: 32, wait: 1000 },
  'critical-maintenance': { slots: 1, queue: 32, wait: 1000 }
});

// Independent foundation helper. Existing Phase 0 pool callers are deliberately not rewired yet.
export class DatabaseAdmission {
  constructor(pool, { timers = { setTimeout, clearTimeout }, waitMs = {}, connectionTimeoutMs = 3000 } = {}) {
    this.pool = pool;
    this.timers = timers;
    this.connectionTimeoutMs = connectionTimeoutMs;
    this.lanes = new Map(Object.entries(defaults).map(([name, limits]) => [name, { ...limits, wait: waitMs[name] ?? limits.wait, active: 0, waiting: [] }]));
  }
  snapshot() {
    return Object.fromEntries([...this.lanes].map(([name, lane]) => [name, { active: lane.active, waiting: lane.waiting.length }]));
  }
  async acquire(name) {
    const context = currentDeadline(); context?.check();
    const timers = context?.timers || this.timers;
    const lane = this.lanes.get(name);
    if (!lane) throw new FoundationError('INVALID_DB_LANE');
    if (lane.active < lane.slots) { lane.active++; return this.releasePermit(name); }
    const criticalWaiting = [...this.lanes].filter(([key]) => key.startsWith('critical-')).reduce((sum, [, value]) => sum + value.waiting.length, 0);
    if (lane.waiting.length >= lane.queue || name.startsWith('critical-') && criticalWaiting >= 32) throw new FoundationError('BUSY', 503);
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null, timers, unsubscribe: null };
      const remove = error => {
        const index = lane.waiting.indexOf(entry);
        if (index !== -1) lane.waiting.splice(index, 1);
        timers.clearTimeout(entry.timer); entry.unsubscribe?.(); reject(error);
      };
      entry.timer = timers.setTimeout(() => remove(new FoundationError('DB_ADMISSION_TIMEOUT', 503)), Math.max(0, Math.min(lane.wait, context ? context.deadline - context.now() : Infinity)));
      entry.unsubscribe = context?.subscribe(remove);
      lane.waiting.push(entry);
    });
  }
  releasePermit(name) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const lane = this.lanes.get(name), next = lane.waiting.shift();
      if (next) { next.timers.clearTimeout(next.timer); next.unsubscribe?.(); next.resolve(this.releasePermit(name)); }
      else lane.active--;
    };
  }
  async run(name, work) {
    if (ownership.getStore()) throw new FoundationError('NESTED_DB_LEASE', 500);
    const release = await this.acquire(name);
    const context = currentDeadline();
    const timers = context?.timers || this.timers;
    let connection, destroyed = false, deferredRelease = false, acquisitionTimer, disposal;
    const pending = new Set();
    const settled = async () => {
      if (disposal) await disposal;
      else if (pending.size) await Promise.allSettled([...pending]);
    };
    const destroy = () => {
      if (disposal) return disposal;
      destroyed = true;
      disposal = (async () => {
        const stream = connection?.connection?.stream;
        if (typeof stream?.once === 'function' && typeof stream?.destroy === 'function') {
          if (!stream.closed) await new Promise(resolve => {
            stream.once('close', resolve); stream.once('error', () => {});
            stream.destroy(Object.assign(new Error('Database operation disposed.'), { code: 'PROTOCOL_CONNECTION_LOST' }));
          });
        } else if (pending.size) await Promise.allSettled([...pending]);
        connection.destroy();
      })();
      disposal.catch(() => { deferredRelease = true; });
      return disposal;
    };
    try {
      context?.check();
      const acquisition = Promise.resolve().then(() => { context?.check(); return this.pool.getConnection(); });
      const timeout = new Promise((_, reject) => { acquisitionTimer = timers.setTimeout(() => reject(new FoundationError('DB_CONNECTION_TIMEOUT', 503)), Math.max(0, Math.min(this.connectionTimeoutMs, context ? context.deadline - context.now() : Infinity))); });
      try { connection = await Promise.race([acquisition, timeout]); }
      catch (error) {
        if (error.code === 'DB_CONNECTION_TIMEOUT') {
          deferredRelease = true;
          acquisition.then(async late => { connection = late; await destroy(); release(); }, () => release()).catch(() => { deferredRelease = true; });
        }
        throw error;
      } finally { timers.clearTimeout(acquisitionTimer); }
      context?.check();
      return await ownership.run({ admission: this, lane: name }, () => work(connection, {
        destroy, settle: settled, disposed: () => destroyed,
        track: promise => { pending.add(promise); promise.then(() => pending.delete(promise), () => pending.delete(promise)); }
      }));
    } finally {
      try { await settled(); } catch { deferredRelease = true; }
      if (connection && !destroyed) {
        try { connection.release(); }
        catch {
          try { await destroy(); }
          catch { deferredRelease = true; }
        }
      }
      if (!deferredRelease) release();
    }
  }
}
