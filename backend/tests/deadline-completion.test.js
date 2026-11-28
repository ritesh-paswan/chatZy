import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import express from 'express';
import { withDeadline, currentDeadline } from '../src/matchmaking/deadline.js';
import { DatabaseAdmission } from '../src/db-admission.js';
import { FoundationError } from '../src/matchmaking/validation.js';
import { SafetyService, foundationCallbacks } from '../src/safety/service.js';
import { createSafetyRouter } from '../src/safety/routes.js';
import { foundationStore, fid } from './helpers/foundation-store.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const turn = () => new Promise(resolve => setImmediate(resolve));
class Clock {
  time = 0; next = 0; jobs = new Map();
  now = () => this.time;
  setTimeout = (fn, delay) => { const id = ++this.next; this.jobs.set(id, { fn, at: this.time + delay }); return id; };
  clearTimeout = id => this.jobs.delete(id);
  advance(ms) {
    this.time += ms;
    for (;;) {
      const job = [...this.jobs].filter(([, value]) => value.at <= this.time).sort((a, b) => a[1].at - b[1].at)[0];
      if (!job) break; this.jobs.delete(job[0]); job[1].fn();
    }
  }
}
const cursorSecret = 'synthetic-completion-test-key-000000';
function fixture() {
  const clock = new Clock(), f = foundationStore({ monotonicNow: clock.now, timers: clock }), calls = [];
  const token = () => Object.fromEntries(['complete', 'rollback', 'unknown'].map(name => [name, async value => { calls.push({ name, value }); }]));
  const effects = { ...foundationCallbacks(), beginPair: async () => token(), beginAccount: async () => token() };
  const service = new SafetyService({ repository: f.repository, cursorSecret, effects });
  return { ...f, clock, calls, service };
}
const suspension = () => ({ operationId: fid(910), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' });
async function reviewFixture() {
  const f = fixture(), match = f.match();
  const receipt = (await f.repository.report(f.actor(1), match.id, 'spam', { reportId: fid(900) })).report;
  return { ...f, match, receipt };
}
function assertReleased(f) { assert.equal(f.state.active, 0); assert.equal(f.clock.jobs.size, 0); }
function delayAdmission(f, predicate) {
  const entered = deferred(), reply = deferred(), gate = new DatabaseAdmission(f.pool);
  const admission = { run: (lane, work) => gate.run(lane, async (...args) => {
    const result = await work(...args);
    if (predicate()) { entered.resolve(); await reply.promise; }
    return result;
  }) };
  return { entered, reply, gate, repository: f.makeRepository({ admission }) };
}

test('completion: read-only callback resolving at 9001ms cannot succeed inside an 8000ms parent', async () => {
  const clock = new Clock();
  await assert.rejects(withDeadline({ now: clock.now }, async () => {
    await Promise.resolve(); clock.time = 9001; return { ok: true };
  }), { code: 'DB_OPERATION_TIMEOUT' });
});

test('completion: a late block effect preserves the committed block and reports notification pending', async () => {
  const clock = new Clock(), f = foundationStore({ monotonicNow: clock.now }), match = f.match();
  const entered = deferred(), reply = deferred(), calls = [];
  const service = new SafetyService({ repository: f.repository, cursorSecret: 'synthetic-completion-test-key-000000', effects: {
    ...foundationCallbacks(),
    beginPair: async () => ({ complete: async () => calls.push('complete'), rollback: async () => calls.push('rollback'), unknown: async () => calls.push('unknown') }),
    afterBlock: async () => { entered.resolve(); await reply.promise; }
  } });
  const job = service.block(f.actor(1), match.id);
  const rejected = assert.rejects(job, { code: 'NOTIFICATION_PENDING' });
  await entered.promise; clock.time = 9001; reply.resolve(); await rejected;
  assert.equal(f.data.blocks.size, 1); assert.deepEqual(calls, ['unknown']);
  assert.equal(f.state.log.some(row => row.sql === 'ROLLBACK'), false); assert.equal(f.state.active, 0);
});

test('completion: a read-only callback resolving before the original parent succeeds without timers', async () => {
  const clock = new Clock();
  const value = await withDeadline({ now: clock.now, timers: clock }, async context => {
    assert.equal(context.startedAt, 0); assert.equal(context.deadline, 8000);
    await Promise.resolve(); clock.advance(7999); return { ok: true };
  });
  assert.deepEqual(value, { ok: true }); assert.equal(clock.jobs.size, 0); assert.equal(currentDeadline(), undefined);
});

test('completion: parent cancellation retains pending non-SQL work and rejects its eventual result', async () => {
  const clock = new Clock(), entered = deferred(), reply = deferred(), controller = new AbortController(); let returned = false;
  const job = withDeadline({ now: clock.now, timers: clock, signal: controller.signal }, async () => {
    entered.resolve(); await reply.promise; return { ok: true };
  }).finally(() => { returned = true; });
  const rejected = assert.rejects(job, { code: 'DB_OPERATION_TIMEOUT' });
  await entered.promise; controller.abort(); await turn(); assert.equal(returned, false);
  reply.resolve(); await rejected; assert.equal(clock.jobs.size, 0); assert.equal(currentDeadline(), undefined);
});

test('completion: explicit parent cancellation keeps its classification through a pending child', async () => {
  const clock = new Clock(), reply = deferred(), entered = deferred(); const failure = new FoundationError('WRITE_OUTCOME_UNKNOWN', 503);
  const job = withDeadline({ now: clock.now, timers: clock }, async parent => {
    const child = withDeadline({}, async () => { entered.resolve(); await reply.promise; return true; });
    await entered.promise; parent.cancel(failure); reply.resolve(); return child;
  });
  await assert.rejects(job, error => error === failure); assert.equal(clock.jobs.size, 0);
});

test('completion: suspension effects finishing late preserve the account, sessions, review and operation key', async () => {
  const f = await reviewFixture(), entered = deferred(), reply = deferred(), request = suspension();
  f.service.effects.afterSuspension = async () => { entered.resolve(); await reply.promise; };
  const job = f.service.review(f.actor(3), f.receipt.reportId, request);
  const rejected = assert.rejects(job, error => error.code === 'NOTIFICATION_PENDING' && error.details.outcome === 'COMMITTED' && error.details.operation.operationId === request.operationId);
  await entered.promise; f.clock.advance(9001); reply.resolve(); await rejected;
  assert.equal(f.data.users.get(fid(2)).status, 'disabled'); assert.notEqual(f.data.sessions.get(fid(12)).revoked_at, null);
  assert.equal(f.data.reports.get(f.receipt.reportId).last_review_key, request.operationId);
  assert.deepEqual(f.calls.map(row => row.name), ['unknown']); assertReleased(f);
  const recovered = await f.repository.reconcileSafety({ kind: 'review', reportId: f.receipt.reportId, operationId: request.operationId, expectedReviewVersion: 0 });
  assert.equal(recovered.outcome, 'PRESENT'); assert.equal(recovered.report.resolution, 'account_suspended'); assertReleased(f);
});

for (const action of ['block', 'review']) test('completion: late '+action+' fence completion is escalated without rollback', async () => {
  const f = await reviewFixture(), entered = deferred(), reply = deferred();
  const token = { complete: async () => { f.calls.push({ name: 'complete' }); entered.resolve(); await reply.promise; }, rollback: async () => assert.fail('known commit cannot roll back'), unknown: async key => f.calls.push({ name: 'unknown', value: key }) };
  f.service.effects.beginPair = f.service.effects.beginAccount = async () => token;
  const job = action === 'block' ? f.service.block(f.actor(1), f.match.id) : f.service.review(f.actor(3), f.receipt.reportId, suspension());
  const rejected = assert.rejects(job, error => error.code === 'NOTIFICATION_PENDING' && error.details.outcome === 'COMMITTED');
  await entered.promise; f.clock.advance(9001); reply.resolve(); await rejected;
  assert.deepEqual(f.calls.map(row => row.name), ['complete', 'unknown']);
  assert.equal(f.state.log.some(row => row.sql === 'ROLLBACK'), false); assertReleased(f);
});

test('completion: committed report followed by admission settlement expiry retains its exact key and original receipt', async () => {
  const f = fixture(), match = f.match();
  const delay = delayAdmission(f, () => f.data.reports.size === 1 && f.state.log.at(-1)?.sql === 'COMMIT');
  let returned = false;
  const job = delay.repository.report(f.actor(1), match.id, 'spam', { reportId: fid(900) }).finally(() => { returned = true; });
  let failure;
  const rejected = assert.rejects(job, error => { failure = error; return error.code === 'NOTIFICATION_PENDING' && error.details.outcome === 'COMMITTED'; });
  await delay.entered.promise; f.clock.advance(9001); await turn();
  assert.equal(returned, false); assert.equal(f.state.active, 1); assert.equal(delay.gate.snapshot().foreground.active, 1);
  delay.reply.resolve(); await rejected;
  assert.equal(failure.details.operation.reportId, fid(900)); assert.equal(f.data.reports.size, 1);
  assert.equal(f.state.log.some(row => row.sql === 'ROLLBACK'), false); assertReleased(f);
  const recovered = await f.repository.reconcileSafety(failure.details.operation);
  assert.equal(recovered.outcome, 'PRESENT'); assert.equal(recovered.report.reportId, fid(900)); assert.equal(recovered.report.category, 'spam');
  const duplicate = await f.repository.report(f.actor(1), match.id, 'other', { reportId: fid(901) });
  assert.equal(duplicate.created, false); assert.deepEqual(duplicate.report, recovered.report); assert.equal(f.data.reports.size, 1); assertReleased(f);
});

test('completion: service recognizes a commit when repository settlement expires before returning its result', async () => {
  const f = fixture(), match = f.match();
  const delay = delayAdmission(f, () => f.data.blocks.size === 1 && f.state.log.at(-1)?.sql === 'COMMIT');
  f.service.repository = delay.repository;
  const rejected = assert.rejects(f.service.block(f.actor(1), match.id), error => error.code === 'NOTIFICATION_PENDING' && error.details.operation.blockedId === fid(2));
  await delay.entered.promise; f.clock.advance(9001); delay.reply.resolve(); await rejected;
  assert.deepEqual(f.calls.map(row => row.name), ['unknown']); assert.equal(f.data.blocks.size, 1);
  assert.equal(f.state.log.some(row => row.sql === 'ROLLBACK'), false); assertReleased(f);
});

test('completion: lost COMMIT response and delayed fence settlement remain unknown with exact ownership', async () => {
  const f = fixture(), match = f.match(), entered = deferred(), reply = deferred(), settling = deferred(), settled = deferred();
  const pool = { async getConnection() {
    const connection = await f.pool.getConnection(), query = connection.query.bind(connection);
    connection.query = async (...args) => {
      const result = await query(...args);
      if (args[0].sql === 'COMMIT' && f.data.blocks.size) {
        entered.resolve(); await reply.promise; throw Object.assign(new Error('synthetic commit reply loss'), { code: 'PROTOCOL_CONNECTION_LOST' });
      }
      return result;
    };
    return connection;
  } };
  f.service.repository = f.makeRepository({ pool });
  f.service.effects.beginPair = async () => ({
    complete: async () => assert.fail('unknown commit cannot complete'), rollback: async () => assert.fail('unknown commit cannot roll back'),
    unknown: async key => { f.calls.push({ name: 'unknown', value: key }); settling.resolve(); await settled.promise; }
  });
  f.service.effects.afterBlock = async () => assert.fail('unconfirmed commit cannot notify');
  let returned = false, failure;
  const job = f.service.block(f.actor(1), match.id).finally(() => { returned = true; });
  const rejected = assert.rejects(job, error => { failure = error; return error.code === 'WRITE_OUTCOME_UNKNOWN' && error.details.outcome === 'UNKNOWN'; });
  await entered.promise; f.clock.advance(9001); await turn(); assert.equal(returned, false); assert.equal(f.state.active, 1);
  reply.resolve(); await settling.promise; assert.equal(returned, false); assertReleased(f);
  settled.resolve(); await rejected;
  assert.equal(failure.details.operation.blockerId, fid(1)); assert.equal(failure.details.operation.blockedId, fid(2));
  assert.deepEqual(f.calls.map(row => row.name), ['unknown']); assert.equal(f.data.blocks.size, 1);
  assert.equal(f.state.log.some(row => row.sql === 'ROLLBACK'), false);
  assert.equal((await f.repository.reconcileSafety(failure.details.operation)).outcome, 'PRESENT'); assertReleased(f);
});

test('completion: delayed known-rollback cleanup never becomes a committed or successful result', async () => {
  const f = fixture(), match = f.match(), entered = deferred(), reply = deferred();
  f.state.hook = sql => { if (sql.startsWith('SELECT COUNT(*)')) throw new Error('synthetic read failure'); };
  f.service.effects.beginPair = async () => ({
    complete: async () => assert.fail('rolled back work cannot complete'), unknown: async () => assert.fail('acknowledged rollback is known'),
    rollback: async () => { f.calls.push({ name: 'rollback' }); entered.resolve(); await reply.promise; }
  });
  const rejected = assert.rejects(f.service.block(f.actor(1), match.id), { code: 'SERVICE_UNAVAILABLE' });
  await entered.promise; f.clock.advance(9001); reply.resolve(); await rejected;
  assert.equal(f.data.blocks.size, 0); assert.equal(f.state.log.at(-1).sql, 'ROLLBACK');
  assert.deepEqual(f.calls.map(row => row.name), ['rollback']); assertReleased(f);
});

test('completion: late effect continuations cannot dispatch privileged SQL', async () => {
  const f = fixture(), match = f.match(), entered = deferred(), reply = deferred(); let sqlAtExpiry;
  f.service.effects.afterBlock = async () => {
    entered.resolve(); await reply.promise;
    await assert.rejects(f.repository.block(f.actor(2), match.id), { code: 'DB_OPERATION_TIMEOUT' });
  };
  const rejected = assert.rejects(f.service.block(f.actor(1), match.id), { code: 'NOTIFICATION_PENDING' });
  await entered.promise; f.clock.advance(9001); sqlAtExpiry = f.state.log.length; reply.resolve(); await rejected;
  assert.equal(f.state.log.length, sqlAtExpiry); assert.equal(f.data.blocks.size, 1);
  assert.deepEqual(f.calls.map(row => row.name), ['unknown']); assertReleased(f);
});

test('completion: parent cancellation after COMMIT retains the known outcome and notification fence', async () => {
  const f = fixture(), match = f.match(), entered = deferred(), reply = deferred(); let cancel;
  f.service.effects.afterBlock = async () => { const owner = currentDeadline(); cancel = () => owner.cancel(); entered.resolve(); await reply.promise; };
  const rejected = assert.rejects(f.service.block(f.actor(1), match.id), error => error.code === 'NOTIFICATION_PENDING' && error.details.outcome === 'COMMITTED');
  await entered.promise;
  // Keep the callback's context: cancellation is supplied by its captured owner.
  cancel();
  reply.resolve(); await rejected;
  assert.equal(f.data.blocks.size, 1); assert.deepEqual(f.calls.map(row => row.name), ['unknown']); assertReleased(f);
});

test('completion: expiry during fence acquisition rolls back only the fence and dispatches no mutation', async () => {
  const f = fixture(), match = f.match(), entered = deferred(), reply = deferred();
  f.service.effects.beginPair = async () => {
    entered.resolve(); await reply.promise;
    return { complete: async () => assert.fail('expired admission'), unknown: async () => assert.fail('no mutation was dispatched'), rollback: async () => f.calls.push({ name: 'rollback' }) };
  };
  const rejected = assert.rejects(f.service.block(f.actor(1), match.id), { code: 'DB_OPERATION_TIMEOUT' });
  await entered.promise; f.clock.advance(9001); const previous = f.state.log.length; reply.resolve(); await rejected;
  assert.equal(f.state.log.length, previous); assert.equal(f.data.blocks.size, 0); assert.deepEqual(f.calls.map(row => row.name), ['rollback']); assertReleased(f);
});

test('completion: context cancellation and earlier search/reservation deadlines survive nesting', async () => {
  const clock = new Clock(), deadlines = [];
  await assert.rejects(withDeadline({ now: clock.now, timers: clock, reservationDeadline: 5000, searchDeadline: 2000 }, async parent => {
    deadlines.push(parent.deadline); clock.advance(1000);
    return withDeadline({ timeoutMs: 8000, reservationDeadline: 9000 }, async child => {
      deadlines.push(child.deadline); assert.equal(child.startedAt, parent.startedAt); await Promise.resolve(); clock.advance(1001); return true;
    });
  }), { code: 'DB_OPERATION_TIMEOUT' });
  assert.deepEqual(deadlines, [2000, 2000]); assert.equal(clock.jobs.size, 0);
});

test('completion: a completion-error hook cannot authorize late success or fresh SQL time', async () => {
  const f = fixture(), match = f.match(); let hooks = 0;
  await assert.rejects(f.repository.withDeadline({ onCompletionError: async () => {
    hooks++; await assert.rejects(f.repository.block(f.actor(1), match.id), { code: 'DB_OPERATION_TIMEOUT' }); return { ok: true };
  } }, async () => { f.clock.advance(9001); return { ok: true }; }), { code: 'DB_OPERATION_TIMEOUT' });
  assert.equal(hooks, 1); assert.equal(f.state.log.length, 0); assertReleased(f);
});

test('completion: expiry after the service callback returns still retains its completed fence and commit key', async () => {
  const f = fixture(), match = f.match(), root = f.repository.withDeadline.bind(f.repository);
  f.repository.withDeadline = (options, work) => root(options, async context => {
    const value = await work(context);
    if (options.onCompletionError) f.clock.advance(9001);
    return value;
  });
  await assert.rejects(f.service.block(f.actor(1), match.id), error => error.code === 'NOTIFICATION_PENDING' && error.details.outcome === 'COMMITTED' && error.details.operation.blockedId === fid(2));
  assert.deepEqual(f.calls.map(row => row.name), ['complete', 'unknown']);
  assert.equal(f.data.blocks.size, 1); assert.equal(f.state.log.some(row => row.sql === 'ROLLBACK'), false); assertReleased(f);
});

test('completion: unknown fence failure preserves the original committed operation for recovery', async () => {
  const f = fixture(), match = f.match();
  f.service.effects.afterBlock = async () => { f.clock.advance(9001); };
  f.service.effects.beginPair = async () => ({ complete: async () => assert.fail('late effect'), rollback: async () => assert.fail('known commit'), unknown: async () => { throw new Error('synthetic unavailable fence'); } });
  await assert.rejects(f.service.block(f.actor(1), match.id), error => error.code === 'NOTIFICATION_PENDING' && error.details.outcome === 'COMMITTED' && error.details.fencePending === true && error.details.operation.blockedId === fid(2));
  assert.equal(f.data.blocks.size, 1); assertReleased(f);
});

test('completion: timely effects and fence completion still produce one ordinary success', async () => {
  const f = fixture(), match = f.match(); f.service.effects.afterBlock = async () => f.clock.advance(7999);
  assert.equal((await f.service.block(f.actor(1), match.id)).result, 'created');
  assert.deepEqual(f.calls.map(row => row.name), ['complete']); assert.equal(f.data.blocks.size, 1); assertReleased(f);
});

test('completion: a late read projection is rejected without treating earlier sibling writes as its mutation', async () => {
  const f = await reviewFixture(), entered = deferred(), reply = deferred();
  f.service.repository = Object.create(f.repository);
  f.service.repository.listReports = async () => { entered.resolve(); await reply.promise; return { reports: [], hasMore: false }; };
  const rejected = assert.rejects(f.service.list(f.actor(3)), { code: 'DB_OPERATION_TIMEOUT' });
  await entered.promise; f.clock.advance(9001); reply.resolve(); await rejected;
  assert.equal(f.data.reports.size, 1); assertReleased(f);
});

test('completion: a compound parent retains every acknowledged operation key on late completion', async () => {
  const f = fixture(), match = f.match();
  await assert.rejects(f.repository.withDeadline({}, async () => {
    await f.repository.block(f.actor(1), match.id); await f.repository.block(f.actor(2), match.id);
    await Promise.resolve(); f.clock.advance(9001); return true;
  }), error => error.code === 'NOTIFICATION_PENDING' && error.details.outcome === 'COMMITTED' && error.details.operations.length === 2 && new Set(error.details.operations.map(key => key.blockerId)).size === 2);
  assert.equal(f.data.blocks.size, 2); assert.equal(f.state.log.some(row => row.sql === 'ROLLBACK'), false); assertReleased(f);
});

test('completion: handler timeout sends exactly one response while the real service retains notification ownership', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => t.mock.timers.reset());
  const f = await reviewFixture(), entered = deferred(), reply = deferred(), settled = deferred(); let responses = 0, lateErrors = 0;
  f.service.effects.afterSuspension = async () => { entered.resolve(); await reply.promise; };
  const app = express();
  app.use((_req, res, next) => { const json = res.json; res.json = function(...args) { responses++; return json.apply(this, args); }; next(); });
  app.use('/admin', createSafetyRouter({ authenticate: () => f.actor(3), handlerDeadlineMs: 8000, service: {
    review: (...args) => f.service.review(...args).finally(() => settled.resolve())
  } }));
  app.use((_error, _req, _res, _next) => { lateErrors++; });
  const server = createServer(app); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const response = new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port: server.address().port, path: '/admin/reports/'+f.receipt.reportId+'/review', method: 'POST', agent: false, headers: { 'Content-Type': 'application/json' } }, res => {
      let data = ''; res.on('data', chunk => { data += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    }); req.on('error', reject); req.end(JSON.stringify(suspension()));
  });
  await entered.promise; t.mock.timers.tick(8000);
  const timedOut = await response;
  assert.equal(timedOut.status, 503); assert.equal(timedOut.body.code, 'WRITE_OUTCOME_UNKNOWN'); assert.equal(responses, 1);
  reply.resolve(); await settled.promise; await turn();
  assert.equal(responses, 1); assert.equal(lateErrors, 0); assert.deepEqual(f.calls.map(row => row.name), ['unknown']);
  assert.equal(f.data.users.get(fid(2)).status, 'disabled'); assertReleased(f);
});
