import { randomUUID } from 'node:crypto';
import { currentDeadline, sqlCall, recordCommit } from './matchmaking/deadline.js';
import { FoundationError } from './matchmaking/validation.js';

// A narrow compatibility adapter for Phase 0's acquire/transaction/release API.
// Admission.run owns the actual connection until release AND driver settlement.
// No raw connection or unbounded pool queue is handed to the router.
export function createAuthDatabase(repository) {
  const owned = new Set();
  return Object.freeze({
    execute: async (sql, values) => [await repository.read(sql, values, 'authentication')],
    query: async (sql, values) => [await repository.read(sql, values, 'authentication', true)],
    getConnection() {
      let deliver, reject, exposed = false;
      const ready = new Promise((resolve, fail) => { deliver = resolve; reject = fail; });
      let pending;
      try { pending = repository.withDeadline({}, () => repository.admission.run('authentication', async (connection, control) => {
        const context = currentDeadline(), operation = { kind: 'authentication', operationId: randomUUID() };
        let release, released = false, phase = 'acquired', wrote = false, committed = false;
        const lifetime = new Promise(resolve => { release = resolve; });
        const call = async (method, sql, values, commit = false, cleanup = false) => {
          if (released || phase === 'done' || !cleanup && phase === 'commit') throw new FoundationError('SERVICE_UNAVAILABLE', 503);
          if (cleanup && (phase === 'commit' || control.disposed())) throw new FoundationError('WRITE_OUTCOME_UNKNOWN', 503, { operation, outcome: committed ? 'COMMITTED' : 'UNKNOWN' });
          try {
            return await sqlCall({ context, control, cleanup, run: timeout => {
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
      })); } catch (error) { pending = Promise.reject(error); }
      owned.add(pending);
      pending.then(() => owned.delete(pending), error => { owned.delete(pending); if (!exposed) reject(error); });
      return ready;
    },
    settle: () => Promise.allSettled([...owned]),
    gauges: () => ({ owned: owned.size })
  });
}
