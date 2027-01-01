import { randomUUID } from 'node:crypto';
import { DatabaseAdmission } from './db-admission.js';
import { currentDeadline, withDeadline, sqlCall, recordCommit } from './matchmaking/deadline.js';
import { FoundationError } from './matchmaking/validation.js';

const VALID_LANES = new Set([
  'authentication',
  'foreground',
  'background',
  'critical-interactive',
  'critical-maintenance'
]);
const BENIGN_SQL_DRIVER_CODES = new Set(['ER_NO_SUCH_TABLE', 'ER_DUP_ENTRY']);

function assertBoundedTimeout(value, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new FoundationError('INVALID_DEADLINE', 500);
  }
  return value;
}

/**
 * Create a bounded DatabaseAdmission-backed pool adapter usable with or without matchmaking.
 * Preserves parameterized SQL execution, 3s SQL timeouts, 8s operation deadlines, transaction
 * ownership settlement, and unknown-commit uncertainty classification.
 */
export function createAdmittedDatabase({
  admission = null,
  pool = null,
  readLane = 'authentication',
  transactionLane = readLane,
  sqlOperationTimeoutMs = 3000,
  operationDeadlineMs = 8000,
  monotonicNow = () => performance.now(),
  timers = { setTimeout, clearTimeout },
  withDeadlineFn = null,
  readFn = null,
  preserveReadDriverErrors = false,
  isDraining = null
} = {}) {
  if (!VALID_LANES.has(readLane) || !VALID_LANES.has(transactionLane)) {
    throw new FoundationError('INVALID_DB_LANE', 400);
  }
  const sqlTimeout = assertBoundedTimeout(sqlOperationTimeoutMs, 3000);
  const opDeadline = assertBoundedTimeout(operationDeadlineMs, 8000);
  if (isDraining !== null && typeof isDraining !== 'function') {
    throw new FoundationError('FOUNDATION_CONFIGURATION_INVALID', 500);
  }

  let activeAdmission = admission;
  if (!activeAdmission) {
    if (!pool || typeof pool.getConnection !== 'function') {
      throw new FoundationError('FOUNDATION_CONFIGURATION_INVALID', 500);
    }
    activeAdmission = new DatabaseAdmission(pool, { timers });
  } else if (typeof activeAdmission.run !== 'function') {
    throw new FoundationError('FOUNDATION_CONFIGURATION_INVALID', 500);
  }

  const runWithDeadline = withDeadlineFn
    ?? ((options, work) => withDeadline(
      { timeoutMs: opDeadline, now: monotonicNow, timers, ...options },
      work
    ));

  const owned = new Set();
  const trackOwned = promise => {
    owned.add(promise);
    promise.then(() => owned.delete(promise), () => owned.delete(promise));
    return promise;
  };

  // Admitted single-statement execution for reads and idempotent auto-commit DML (e.g. revokeSession).
  const runAdmittedStatement = (sql, values = [], textProtocol = false) => {
    let pending;
    try {
      if (isDraining?.()) {
        throw new FoundationError('SERVICE_UNAVAILABLE', 503);
      }
      pending = readFn
        ? Promise.resolve(readFn(sql, values, readLane, textProtocol))
        : runWithDeadline({}, () => activeAdmission.run(readLane, async (connection, control) => {
            try {
              const result = await sqlCall({
                timeoutMs: sqlTimeout,
                control,
                run: timeout => (textProtocol
                  ? connection.query({ sql, timeout }, values)
                  : connection.execute({ sql, timeout }, values))
              });
              return result[0];
            } catch (error) {
              const isBenignSql = BENIGN_SQL_DRIVER_CODES.has(error?.code);
              if (!control.disposed() && !isBenignSql) {
                try { await control.destroy(); } catch {}
              }
              if (error instanceof FoundationError || preserveReadDriverErrors) {
                throw error;
              }
              throw new FoundationError('SERVICE_UNAVAILABLE', 503);
            }
          }));
    } catch (error) {
      pending = Promise.reject(error);
    }
    return pending;
  };

  return Object.freeze({
    admission: activeAdmission,
    readLane,
    transactionLane,
    execute: (sql, values) => trackOwned(runAdmittedStatement(sql, values, false).then(rows => [rows])),
    query: (sql, values) => trackOwned(runAdmittedStatement(sql, values, true).then(rows => [rows])),
    getConnection() {
      let deliver, reject, exposed = false;
      const ready = new Promise((resolve, fail) => { deliver = resolve; reject = fail; });
      let pending;
      try {
        if (isDraining?.()) {
          throw new FoundationError('SERVICE_UNAVAILABLE', 503);
        }
        pending = runWithDeadline({}, () => activeAdmission.run(transactionLane, async (connection, control) => {
          const context = currentDeadline(), operation = { kind: transactionLane, operationId: randomUUID() };
          let release, released = false, phase = 'acquired', wrote = false, committed = false;
          const lifetime = new Promise(resolve => { release = resolve; });
          const call = async (method, sql, values, commit = false, cleanup = false) => {
            if (released || phase === 'done' || !cleanup && phase === 'commit') throw new FoundationError('SERVICE_UNAVAILABLE', 503);
            if (cleanup && (phase === 'commit' || control.disposed())) throw new FoundationError('WRITE_OUTCOME_UNKNOWN', 503, { operation, outcome: committed ? 'COMMITTED' : 'UNKNOWN' });
            try {
              return await sqlCall({ context, control, cleanup, timeoutMs: sqlTimeout, run: timeout => {
                if (commit) phase = 'commit';
                if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) wrote = true;
                return connection[method]({ sql, timeout }, values);
              }, onResult: () => { if (commit) { committed = true; if (wrote) recordCommit(operation); } } });
            } catch (error) {
              if (phase === 'commit' || wrote && control.disposed()) throw new FoundationError('WRITE_OUTCOME_UNKNOWN', 503, { operation, outcome: committed ? 'COMMITTED' : 'UNKNOWN' });
              throw error;
            }
          };
          const proxy = Object.freeze({
            execute: (sql, values) => call('execute', sql, values),
            beginTransaction: () => call('query', 'START TRANSACTION', []),
            commit: () => call('query', 'COMMIT', [], true).then(value => { phase = 'done'; return value; }),
            rollback: () => call('query', 'ROLLBACK', [], false, true).then(value => { phase = 'done'; return value; }),
            release: () => { if (!released) { released = true; release(); } }
          });
          exposed = true; deliver(proxy);
          await lifetime;
          if (phase !== 'done') await control.destroy();
        }));
      } catch (error) {
        pending = Promise.reject(error);
      }
      owned.add(pending);
      pending.then(() => owned.delete(pending), error => { owned.delete(pending); if (!exposed) reject(error); });
      return ready;
    },
    settle: () => Promise.allSettled([...owned]),
    gauges: () => ({ owned: owned.size })
  });
}

// Enabled matchmaking compatibility wrapper preserving repository.read/withDeadline semantics.
export function createAuthDatabase(repository) {
  if (!repository || !repository.admission || typeof repository.read !== 'function' || typeof repository.withDeadline !== 'function') {
    throw new FoundationError('FOUNDATION_CONFIGURATION_INVALID', 500);
  }
  return createAdmittedDatabase({
    admission: repository.admission,
    readLane: 'authentication',
    transactionLane: 'authentication',
    sqlOperationTimeoutMs: repository.timeout ?? 3000,
    operationDeadlineMs: repository.operationDeadlineMs ?? 8000,
    monotonicNow: repository.monotonicNow,
    timers: repository.timers,
    withDeadlineFn: (options, work) => repository.withDeadline(options, work),
    readFn: (sql, values, lane, textProtocol) => repository.read(sql, values, lane, textProtocol)
  });
}
