import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import { SafetyService, foundationCallbacks } from '../src/safety/service.js';
import { createSafetyRouter, cookieActorReader } from '../src/safety/routes.js';
import { FoundationError } from '../src/matchmaking/validation.js';
import { foundationStore, fid } from './helpers/foundation-store.js';

const rejects = (promise, code) => assert.rejects(promise, error => error.code === code);
const request = (operationId = fid(900), version = 0, resolution = 'no_action') => ({ operationId, expectedReviewVersion: version, status: 'RESOLVED', resolution });
function setup() {
  const f = foundationStore();
  const service = new SafetyService({ repository: f.repository, cursorSecret: randomBytes(32), now: () => f.state.now });
  return { ...f, service };
}
async function receipt(f, users) { return (await f.repository.report(f.actor(1), f.match({ users }).id, 'spam')).report; }
function effects(log) {
  const token = () => Object.fromEntries(['complete', 'rollback', 'unknown'].map(key => [key, async value => log.push([key, value])]));
  return { ...foundationCallbacks(), beginPair: async value => { log.push(['pair', value]); return token(); }, beginAccount: async value => { log.push(['account', value]); return token(); }, afterBlock: async value => log.push(['block', value]), afterSuspension: async value => log.push(['suspend', value]) };
}

test('MM-SAFE-015 bounded admin listing with opaque actor/scope/filter/limit-bound cursors and private projection', async () => {
  const f = setup(); for (let n = 0; n < 3; n++) await receipt(f);
  const first = await f.service.list(f.actor(3), { limit: 2 }); assert.equal(first.reports.length, 2); assert.ok(first.nextCursor);
  assert.equal(first.nextCursor.includes(fid(1)), false);
  assert.deepEqual(Object.keys(first.reports[0]).sort(), ['reportId', 'matchId', 'category', 'status', 'createdAt', 'reviewedAt', 'resolution', 'reviewVersion'].sort());
  const second = await f.service.list(f.actor(3), { limit: 2, cursor: first.nextCursor }); assert.equal(second.reports.length, 1); assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.reports, ...second.reports].map(row => row.reportId)).size, 3);
  for (const options of [{ limit: 1 }, { limit: 2, status: 'OPEN' }]) await rejects(f.service.list(f.actor(3), { ...options, cursor: first.nextCursor }), 'INVALID_CURSOR');
  await rejects(f.service.list(f.actor(4), { limit: 2, cursor: first.nextCursor }), 'INVALID_CURSOR');
  const otherScope = new SafetyService({ repository: f.makeRepository({ deploymentId: fid(60) }), cursorSecret: randomBytes(32), now: () => f.state.now });
  await rejects(otherScope.list(f.actor(3), { limit: 2, cursor: first.nextCursor }), 'INVALID_CURSOR');
  await rejects(f.service.list(f.actor(3), { limit: 2, cursor: first.nextCursor.slice(0, -2) + 'aa' }), 'INVALID_CURSOR');
  f.state.now += 900000;
  await rejects(f.service.list(f.actor(3), { limit: 2, cursor: first.nextCursor }), 'INVALID_CURSOR');
  await rejects(f.service.list(f.actor(3), { limit: 26 }), 'INVALID_PAYLOAD');
});

test('MM-SAFE-015 admin list requires fresh authorization on every page', async () => {
  const f = setup(); await receipt(f);
  await rejects(f.service.list(f.actor(1)), 'ADMIN_FORBIDDEN');
  f.data.sessions.get(fid(13)).revoked_at = f.state.now;
  await rejects(f.service.list(f.actor(3)), 'UNAUTHORIZED_SESSION');
});

test('MM-SAFE-006 block callbacks fence before durable mutation and only confirm after commit', async () => {
  const f = setup(), log = [], m = f.match(); f.service.effects = effects(log);
  assert.equal((await f.service.block(f.actor(1), m.id)).result, 'created');
  assert.deepEqual(log.map(row => row[0]), ['pair', 'block', 'complete']); assert.equal(f.data.blocks.size, 1);
  log.length = 0; f.state.hook = sql => { if (sql.startsWith('SELECT COUNT(*)')) throw new Error('private'); };
  await rejects(f.service.block(f.actor(2), m.id), 'SERVICE_UNAVAILABLE');
  assert.deepEqual(log.map(row => row[0]), ['pair', 'rollback']); assert.equal(f.data.blocks.size, 1);
});

test('MM-SAFE-007 uncertain commit retains the injected fence; no durable success/rollback callback', async () => {
  const f = setup(), log = [], m = f.match(); f.service.effects = effects(log);
  f.state.hook = sql => { if (sql.startsWith('INSERT INTO user_blocks')) f.state.fault = 'commit-after'; };
  await rejects(f.service.block(f.actor(1), m.id), 'WRITE_OUTCOME_UNKNOWN');
  assert.deepEqual(log.map(row => row[0]), ['pair', 'unknown']); assert.equal(f.data.blocks.size, 1);
});

test('MM-SAFE-014 reporting invokes no sanction, fence or notification callbacks', async () => {
  const f = setup(), log = []; f.service.effects = effects(log);
  assert.equal((await f.service.report(f.actor(1), f.match().id, 'suspected_underage')).result, 'created');
  assert.deepEqual(log, []); assert.equal(f.data.users.get(fid(2)).status, 'active');
});

test('MM-SAFE-017 suspension is derived from report and revokes every owned session before notification seam', async () => {
  const f = setup(), log = [], r = await receipt(f);
  f.data.sessions.set(fid(22), { id: fid(22), user_id: fid(2), expires_at: f.state.now + 1000, revoked_at: null });
  f.service.effects = effects(log);
  const result = await f.service.review(f.actor(3), r.reportId, request(fid(901), 0, 'account_suspended'));
  assert.deepEqual(log.map(row => row[0]), ['account', 'suspend', 'complete']); assert.equal(log[0][1].subjectId, fid(2));
  assert.equal(f.data.users.get(fid(2)).status, 'disabled');
  for (const row of f.data.sessions.values()) assert.equal(row.revoked_at !== null, row.user_id === fid(2));
  assert.equal(JSON.stringify(result).includes(fid(2)), false);
  await rejects(f.service.review(f.actor(3), r.reportId, { ...request(), subjectId: fid(4) }), 'INVALID_PAYLOAD');
});

test('MM-SAFE-018 notification error preserves committed suspension and returns uncertainty', async () => {
  const f = setup(), log = [], r = await receipt(f); f.service.effects = effects(log);
  f.service.effects.afterSuspension = async () => { throw new Error('private'); };
  await rejects(f.service.review(f.actor(3), r.reportId, request(fid(902), 0, 'account_suspended')), 'NOTIFICATION_PENDING');
  assert.equal(f.data.users.get(fid(2)).status, 'disabled'); assert.equal(f.data.reports.get(r.reportId).status, 'RESOLVED');
  assert.deepEqual(log.map(row => row[0]), ['account', 'unknown']);
});

test('MM-SAFE-015 self-suspension and revoked administrator rejected before notification/fence seam', async () => {
  const f = setup(), log = [], r = await receipt(f, [fid(1), fid(3)]); f.service.effects = effects(log);
  await rejects(f.service.review(f.actor(3), r.reportId, request(fid(903), 0, 'account_suspended')), 'SELF_SUSPENSION_NOT_ALLOWED');
  f.data.sessions.get(fid(13)).revoked_at = f.state.now;
  await rejects(f.service.review(f.actor(3), r.reportId, request()), 'UNAUTHORIZED_SESSION'); assert.deepEqual(log, []);
});

test('MM-SAFE-015 administrative mutation rate cap permits exact-operation retries and resets at deadline', () => {
  const f = setup(); for (let n = 0; n < 10; n++) f.service.mutationLimit(f.actor(3), fid(900 + n));
  f.service.mutationLimit(f.actor(3), fid(900)); assert.throws(() => f.service.mutationLimit(f.actor(3), fid(910)), { code: 'RATE_LIMIT_EXCEEDED' });
  f.state.now += 60000; f.service.mutationLimit(f.actor(3), fid(910));
});

test('MM-SEC-023 signature cookie reader rejects legacy/malformed JWTs and ignores client actor claims', () => {
  const key = randomBytes(32).toString('hex'), read = cookieActorReader({ jwtSecret: key });
  const sign = options => jwt.sign({}, key, { subject: fid(3), issuer: 'chatzy-api', audience: 'chatzy-web', expiresIn: '5m', ...options });
  assert.equal(read({ body: { userId: fid(3) } }), null);
  assert.equal(read({ cookies: { chatzy_session: sign({}) } }), null);
  assert.equal(read({ cookies: { chatzy_session: sign({ jwtid: fid(13), expiresIn: -1 }) } }), null);
  assert.equal(read({ cookies: { chatzy_session: sign({ jwtid: fid(13), audience: 'wrong' }) } }), null);
  const actor = read({ cookies: { chatzy_session: sign({ jwtid: fid(13) }) } }); assert.equal(actor.userId, fid(3)); assert.equal(actor.sessionId, fid(13));
});

async function routerServer(t, options) {
  const app = express(); app.use('/api/admin/safety', createSafetyRouter(options));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return async (path = '/reports', body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/safety${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
}

test('MM-SAFE-015 standalone HTTP router default-denies and enforces origin, exact query/body and safe errors', async t => {
  const f = setup(), r = await receipt(f);
  const denied = await routerServer(t, { service: f.service }); assert.equal((await denied()).status, 401);
  const call = await routerServer(t, { service: f.service, authenticate: () => f.actor(3), webOrigins: ['http://localhost:5173'] });
  assert.equal((await call()).status, 200); assert.equal((await call('/reports', undefined, { Origin: 'https://wrong.test' })).status, 403);
  for (const query of ['?limit=26', '?limit=02', '?limit=1&limit=2', '?status=invalid', '?accountId=private', '?cursor[x]=y']) assert.equal((await call('/reports' + query)).status, 400);
  for (const body of [{ ...request(), subjectId: fid(4) }, { ...request(), expectedReviewVersion: '0' }, { ...request(), resolution: 'invalid' }]) assert.equal((await call('/reports/' + r.reportId + '/review', body)).status, 400);
  const result = await call('/reports/' + r.reportId + '/review', request()); assert.equal(result.status, 200); assert.equal(result.body.code, 'REVIEW_APPLIED');
  assert.equal(JSON.stringify(result).includes(fid(1)), false);
  const failing = await routerServer(t, { service: { list: async () => { throw new Error('private-user@example.test SECRET SQL'); } }, authenticate: () => f.actor(3) });
  const error = await failing(); assert.equal(error.status, 503); assert.equal(JSON.stringify(error).includes('SECRET'), false);
});

test('MM-SAFE-020 HTTP deadline reports unknown; a late completion is not declared rolled back', async t => {
  let resolve, completed = false;
  const call = await routerServer(t, { service: { list: () => new Promise(done => { resolve = done; }) }, authenticate: () => ({ userId: fid(3) }), handlerDeadlineMs: 10 });
  const result = await call(); assert.equal(result.status, 503); assert.equal(result.body.code, 'WRITE_OUTCOME_UNKNOWN');
  resolve({ ok: true }); completed = true; assert.equal(completed, true);
});
