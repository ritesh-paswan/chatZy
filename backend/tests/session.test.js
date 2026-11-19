import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { cookieOptions, createSession, sessionFromToken, revokeSession, onSessionRevoked, userFromSession, requireAuth } from '../src/session.js';
import { tokenFor, sessionRow, fixtureSessionId } from './helpers/session-fixture.js';

after(() => pool.end());
const active = { id: 'synthetic-unit-id', email: 'synthetic@college.test', display_name: 'Synthetic', college_domain: 'college.test', status: 'active', email_verified: 1, adult_attested: 1 };
const token = (options = {}) => tokenFor(active.id, options);

test('session cookie uses HttpOnly, SameSite=Lax, root path and a seven-day lifetime', () => {
  assert.ok(cookieOptions.httpOnly && cookieOptions.sameSite === 'lax' && cookieOptions.path === '/' && cookieOptions.maxAge === 604800000 && !cookieOptions.secure);
});
test('persisted sessions bind a unique JWT id to subject, issuer, audience, HS256 and expiry', async t => {
  const execute = t.mock.method(pool, 'execute', async () => [{ affectedRows: 1 }]);
  const first = await createSession(active.id); const second = await createSession(active.id);
  const decoded = jwt.verify(first.token, config.jwtSecret, { algorithms: ['HS256'], issuer: 'chatzy-api', audience: 'chatzy-web' });
  assert.ok(decoded.sub === active.id && decoded.exp - decoded.iat === 604800);
  assert.ok(decoded.jti === first.id && first.id !== second.id && decoded.exp * 1000 === first.expiresAt);
  const parameters = execute.mock.calls[0].arguments[1];
  assert.ok(parameters[0] === first.id && parameters[1] === active.id && parameters[3] === first.expiresAt);
  assert.ok(!execute.mock.calls.some(call => call.arguments[1].includes(first.token)));
});
for (const [name, make] of [
  ['missing', () => undefined], ['malformed', () => 'invalid'], ['expired', () => token({ expiresIn: -1 })],
  ['wrong issuer', () => token({ issuer: 'other' })], ['wrong audience', () => token({ audience: 'other' })],
  ['wrong algorithm', () => token({ algorithm: 'HS384' })],
  ['wrong signature', () => jwt.sign({}, 'independent-test-only-key', { subject: active.id })],
  ['missing subject', () => jwt.sign({}, config.jwtSecret, { issuer: 'chatzy-api', audience: 'chatzy-web' })],
  ['legacy without session id', () => jwt.sign({}, config.jwtSecret, { subject: active.id, issuer: 'chatzy-api', audience: 'chatzy-web', expiresIn: '5m' })],
  ['malformed session id', () => token({ jwtid: 'invalid' })],
  ['missing expiry', () => jwt.sign({}, config.jwtSecret, { subject: active.id, issuer: 'chatzy-api', audience: 'chatzy-web', jwtid: fixtureSessionId })]
]) test(name + ' sessions are rejected without a database query', async t => {
  const execute = t.mock.method(pool, 'execute', async () => { throw new Error('No DB access expected'); });
  assert.equal(await userFromSession(make()), null);
  assert.equal(execute.mock.callCount(), 0);
});
test('active verified attested sessions expose only the public user fields', async t => {
  t.mock.method(pool, 'execute', async () => [[sessionRow(active)]]);
  assert.deepEqual(await userFromSession(token()), { id: active.id, email: active.email, displayName: active.display_name, collegeDomain: active.college_domain });
});
for (const [name, row] of [
  ['deleted user or missing session', null], ['banned', sessionRow({ ...active, status: 'banned' })], ['disabled', sessionRow({ ...active, status: 'disabled' })],
  ['unverified', sessionRow({ ...active, email_verified: 0 })], ['unattested', sessionRow({ ...active, adult_attested: 0 })],
  ['revoked session', sessionRow(active, { revoked_at: Date.now() })], ['expired database session', sessionRow(active, { expires_at: Date.now() - 1 })],
  ['session id mismatch', sessionRow(active, { session_id: '00000000-0000-4000-8000-000000000002' })], ['session owner mismatch', sessionRow({ ...active, id: 'different-user' })]
]) test(name + ' account cannot restore a session', async t => {
  t.mock.method(pool, 'execute', async () => [row ? [row] : []]);
  assert.equal(await userFromSession(token()), null);
});
test('database errors reach the caller instead of being treated as valid sessions', async t => {
  t.mock.method(pool, 'execute', async () => { const error = new Error('isolated fixture failure'); error.code = 'ECONNRESET'; throw error; });
  await assert.rejects(userFromSession(token()), { code: 'ECONNRESET' });
});
test('protected middleware returns 401 when no session exists', async () => {
  let status; let body; let called = false;
  const res = { status(value) { status = value; return this; }, json(value) { body = value; } };
  await requireAuth({ cookies: {} }, res, () => { called = true; });
  assert.equal(status, 401); assert.deepEqual(body, { error: 'Unauthorized' }); assert.equal(called, false);
});
test('protected middleware forwards database failures to the error handler', async t => {
  const error = new Error('isolated failure');
  t.mock.method(pool, 'execute', async () => { throw error; });
  let forwarded;
  await requireAuth({ cookies: { chatzy_session: token() } }, {}, value => { forwarded = value; });
  assert.ok(forwarded === error);
});

test('session lookup binds the session id and user id and exposes internal metadata only to middleware', async t => {
  const execute = t.mock.method(pool, 'execute', async () => [[sessionRow(active)]]);
  const session = await sessionFromToken(token());
  assert.ok(session.id === fixtureSessionId && session.user.id === active.id);
  assert.deepEqual(execute.mock.calls[0].arguments[1], [fixtureSessionId, active.id]);
  const req = { cookies: { chatzy_session: token() } }; let called = false;
  await requireAuth(req, {}, () => { called = true; });
  assert.ok(called && req.sessionId === fixtureSessionId && req.user.id === active.id);
});

test('revocation waits for database success before notifying socket subscribers', async t => {
  let finish; let notified = false;
  const execute = t.mock.method(pool, 'execute', () => new Promise(resolve => { finish = () => resolve([{ affectedRows: 1 }]); }));
  const unsubscribe = onSessionRevoked(id => { notified = id === fixtureSessionId; });
  try {
    const pending = revokeSession(token());
    assert.equal(notified, false); finish(); await pending; assert.equal(notified, true);
    const parameters = execute.mock.calls[0].arguments[1];
    assert.ok(parameters[1] === fixtureSessionId && parameters[2] === active.id);
    assert.ok(execute.mock.calls[0].arguments[0].includes('COALESCE(revoked_at, ?)'));
  } finally { unsubscribe(); }
});

test('revocation database errors propagate without announcing a revoked session', async t => {
  t.mock.method(pool, 'execute', async () => { const error = new Error('private fixture error'); error.code = 'ECONNRESET'; throw error; });
  let notified = false; const unsubscribe = onSessionRevoked(() => { notified = true; });
  try { await assert.rejects(revokeSession(token()), { code: 'ECONNRESET' }); assert.equal(notified, false); }
  finally { unsubscribe(); }
});

test('missing and invalid logout tokens do not touch the database', async t => {
  const execute = t.mock.method(pool, 'execute', async () => { throw new Error('No DB access expected'); });
  await revokeSession(); await revokeSession('invalid'); assert.equal(execute.mock.callCount(), 0);
});

test('a signed expired token can still revoke its own session', async t => {
  const execute = t.mock.method(pool, 'execute', async () => [{ affectedRows: 1 }]);
  await revokeSession(token({ expiresIn: -1 })); assert.equal(execute.mock.callCount(), 1);
});
