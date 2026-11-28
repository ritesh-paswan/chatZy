import { AsyncLocalStorage } from 'node:async_hooks';
import { FoundationError } from './validation.js';

const current = new AsyncLocalStorage();
const parents = new WeakMap(), commits = new WeakMap();
const expired = () => new FoundationError('DB_OPERATION_TIMEOUT', 503);
export const currentDeadline = () => current.getStore();

// Only a repository's acknowledged write COMMIT records durable provenance.
// Ancestors retain it across admission settlement and non-SQL completion awaits;
// siblings and later independent operations do not inherit another child's writes.
export function recordCommit(operation) {
  const key = structuredClone(operation);
  for (let context = current.getStore(); context; context = parents.get(context)) commits.get(context).push(key);
}

// Server-internal context only. Nested calls inherit, and can only shorten, time.
export function withDeadline(options, work) {
  const parent = current.getStore();
  const now = parent?.now || options.now || (() => performance.now());
  const timers = parent?.timers || options.timers || { setTimeout, clearTimeout };
  const start = parent?.startedAt ?? now();
  const duration = options.timeoutMs ?? 8000;
  if (!Number.isFinite(duration) || duration <= 0 || duration > 8000) throw new FoundationError('INVALID_DEADLINE', 500);
  const supplied = [options.deadline, options.reservationDeadline, options.searchDeadline].filter(v => v !== undefined);
  if (supplied.some(v => !Number.isFinite(v))) throw new FoundationError('INVALID_DEADLINE', 500);
  const reservationDeadline = Math.min(parent?.reservationDeadline ?? Infinity, options.reservationDeadline ?? Infinity, options.reservationDeadline === undefined ? Infinity : now() + 5000);
  const deadline = Math.min(parent?.deadline ?? start + duration, now() + duration, reservationDeadline, ...supplied);
  const listeners = new Set(); let failure = null;
  const context = {
    startedAt: start, deadline, reservationDeadline, now, timers,
    check() {
      parent?.check();
      if (failure) throw failure;
      if (options.signal?.aborted || options.valid && options.valid() !== true || now() >= deadline) throw expired();
    },
    cancel(error = expired()) { if (!failure) { failure = error; for (const listener of listeners) listener(error); } },
    subscribe(listener) {
      listeners.add(listener);
      const unsubscribeParent = parent?.subscribe(listener);
      const abort = () => listener(expired()); options.signal?.addEventListener('abort', abort, { once: true });
      return () => { listeners.delete(listener); unsubscribeParent?.(); options.signal?.removeEventListener('abort', abort); };
    }
  };
  parents.set(context, parent); commits.set(context, []);
  context.check();
  return current.run(context, async () => {
    // Await the actual callback: expiry is not cancellation or settlement proof.
    // Rejections already carrying rollback/unknown outcomes remain unchanged.
    const value = await work(context);
    try { context.check(); }
    catch (error) {
      const operations = commits.get(context);
      const completionError = operations.length ? new FoundationError('NOTIFICATION_PENDING', 503, {
        outcome: 'COMMITTED', ...(operations.length === 1 ? { operation: operations[0] } : { operations: [...operations] })
      }) : error;
      // Owner cleanup runs inside the SAME (possibly expired) context. A hook
      // cannot turn expired completion into success, or grant fresh SQL time.
      if (options.onCompletionError) await options.onCompletionError(completionError);
      throw completionError;
    }
    return value;
  });
}

// A deadline can reject the caller before a command finishes. Admission retains
// the actual driver promise until it settles or transport disposal is confirmed.
export async function sqlCall({ context = currentDeadline(), timeoutMs = 3000, run, control, cleanup = false, onResult }) {
  const now = context?.now || (() => performance.now());
  const timers = context?.timers || { setTimeout, clearTimeout };
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3000) throw new FoundationError('INVALID_DEADLINE', 500);
  if (!cleanup) context?.check();
  const end = Math.min(now() + timeoutMs, cleanup ? Infinity : context?.deadline ?? Infinity);
  let timer, unsubscribe, timedOut = false;
  const pending = Promise.resolve().then(() => {
    if (!cleanup) context?.check();
    const remaining = Math.ceil(end - now()); if (remaining <= 0) throw expired();
    return run(remaining);
  }).then(value => { onResult?.(value); return value; });
  control.track(pending);
  const timeout = new Promise((_, reject) => {
    const stop = error => {
      if (timedOut) return; timedOut = true;
      // This initiates disposal; it does NOT release driver/permit ownership.
      control.destroy().catch(() => {});
      reject(error);
    };
    timer = timers.setTimeout(() => stop(expired()), Math.max(0, end - now()));
    if (!cleanup) unsubscribe = context?.subscribe(stop);
  });
  try {
    const value = await Promise.race([pending, timeout]);
    if (now() >= end) { timedOut = true; throw expired(); }
    if (!cleanup) context?.check();
    return value;
  } finally { timers.clearTimeout(timer); unsubscribe?.(); }
}
