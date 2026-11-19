import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { otpHash } from '../src/auth-utils.js';
import { onSessionRevoked } from '../src/session.js';
import { tokenFor, sessionRow } from './helpers/session-fixture.js';

after(() => pool.end());
let instance = 0;
const email = 'synthetic@college.test';
const payload = { email, displayName: 'Synthetic Student', adultAttested: true };
const now = 1800000000000;
const otpRecord = overrides => ({ email, display_name: 'Synthetic Student', otp_hash: otpHash(email, '111111', config.otpHmacKey), expires_at: now + 600000, attempts: 0, ...overrides });

async function harness(t, { results = [], connectionFailure = false, commitFailure = false, beginFailure = false, directRows = [], directFailure = false } = {}) {
  t.mock.method(Date, 'now', () => now);
  const otpOutput = [];
  t.mock.method(console, 'info', line => { const match = /\[DEVELOPMENT OTP\].* (\d{6})$/.exec(String(line)); if (match) otpOutput.push(match[1]); });
  t.mock.method(console, 'error', () => {});
  const conn = {
    beginTransaction: t.mock.fn(async () => { if (beginFailure) throw new Error('isolated transaction start failure'); }),
    commit: t.mock.fn(async () => { if (commitFailure) throw new Error('isolated commit failure'); }),
    rollback: t.mock.fn(async () => {}), release: t.mock.fn(() => {}),
    execute: t.mock.fn(async () => { const result = results.shift(); if (result instanceof Error) throw result; return [result || []]; })
  };
  const getConnection = t.mock.method(pool, 'getConnection', async () => { if (connectionFailure) throw new Error('isolated connection failure'); return conn; });
  const execute = t.mock.method(pool, 'execute', async () => { if (directFailure) throw new Error('isolated DB failure'); return [directRows]; });
  // A fresh router gives each test its own real rate-limit store, without production changes.
  const { authRouter } = await import('../src/auth-routes.js?unit=' + ++instance);
  const app = express(); app.use(express.json()); app.use(cookieParser()); app.use('/api/auth', authRouter);
  app.use((_error, _req, res, _next) => res.status(500).json({ error: 'Internal server error' }));
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); server.closeAllConnections(); });
  async function request(route, body, cookie) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth${route}`, { method: body === undefined ? 'GET' : 'POST', headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(3000) });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') || '', headers: response.headers };
  }
  return { request, conn, getConnection, execute, otpOutput };
}

for (const [name, body] of [
  ['invalid email', { ...payload, email: 'invalid' }], ['unsupported domain', { ...payload, email: 'synthetic@other.test' }],
  ['domain spoofing', { ...payload, email: 'synthetic@college.test.other.test' }], ['empty display name', { ...payload, displayName: '' }],
  ['false age input', { ...payload, adultAttested: false }], ['string age input', { ...payload, adultAttested: 'true' }]
]) test('OTP request rejects ' + name + ' before acquiring a DB connection', async t => {
  const h = await harness(t); assert.equal((await h.request('/request-otp', body)).status, 400); assert.equal(h.getConnection.mock.callCount(), 0);
});

test('new OTP request commits a hashed ten-minute code and releases its connection', async t => {
  const h = await harness(t, { results: [[], []] }); const response = await h.request('/request-otp', payload);
  assert.equal(response.status, 200); assert.equal(h.otpOutput.length, 1);
  const parameters = h.conn.execute.mock.calls[1].arguments[1];
  assert.ok(parameters[2] === otpHash(email, h.otpOutput[0], config.otpHmacKey));
  assert.equal(parameters[3], now + 600000); assert.ok(!JSON.stringify(response.body).includes(h.otpOutput[0]));
  assert.equal(h.conn.commit.mock.callCount(), 1); assert.equal(h.conn.release.mock.callCount(), 1);
});
test('resend cooldown rolls back and sends no new code', async t => {
  const h = await harness(t, { results: [[{ sent_count: 1, sent_window_started_at: now, last_sent_at: now - 59999 }]] });
  assert.equal((await h.request('/request-otp', payload)).status, 429); assert.equal(h.otpOutput.length, 0);
  assert.equal(h.conn.rollback.mock.callCount(), 1); assert.equal(h.conn.commit.mock.callCount(), 0); assert.equal(h.conn.release.mock.callCount(), 1);
});
test('three sends in an active window reject a fourth code', async t => {
  const h = await harness(t, { results: [[{ sent_count: 3, sent_window_started_at: now - 60000, last_sent_at: now - 60000 }]] });
  assert.equal((await h.request('/request-otp', payload)).status, 429); assert.equal(h.conn.commit.mock.callCount(), 0);
});
test('an expired send window resets count and attempts in the update', async t => {
  const h = await harness(t, { results: [[{ sent_count: 3, sent_window_started_at: now - 900001, last_sent_at: now - 60000 }], []] });
  assert.equal((await h.request('/request-otp', payload)).status, 200);
  const call = h.conn.execute.mock.calls[1].arguments;
  assert.ok(call[0].includes('attempts=0')); assert.equal(call[1][3], 1); assert.equal(call[1][4], now);
});
for (const [name, options] of [
  ['connection acquisition failure', { connectionFailure: true }], ['transaction start failure', { beginFailure: true }],
  ['SQL failure', { results: [new Error('isolated query failure')] }], ['commit failure', { results: [[], []], commitFailure: true }]
]) test(name + ' produces a generic error without a success response', async t => {
  const h = await harness(t, options); const response = await h.request('/request-otp', payload);
  assert.equal(response.status, 500); assert.deepEqual(response.body, { error: 'Internal server error' }); assert.equal(h.otpOutput.length, 0);
  if (!options.connectionFailure) { assert.equal(h.conn.release.mock.callCount(), 1); assert.equal(h.conn.rollback.mock.callCount(), 1); }
});
test('IP OTP request quota is enforced by the actual middleware', async t => {
  const h = await harness(t);
  for (let count = 0; count < 5; count++) assert.equal((await h.request('/request-otp', {})).status, 400);
  const blocked = await h.request('/request-otp', {}); assert.equal(blocked.status, 429); assert.ok(blocked.headers.has('ratelimit'));
});
test('invalid OTP types and formats are rejected before touching the database', async t => {
  const h = await harness(t);
  for (const code of ['12345', '1234567', '123a56', 123456, null]) assert.equal((await h.request('/verify-otp', { email, code })).status, 400);
  assert.equal(h.getConnection.mock.callCount(), 0);
});
for (const [name, results, status] of [
  ['missing OTP', [[]], 400], ['expiry boundary', [[otpRecord({ expires_at: now })]], 400],
  ['exhausted attempts', [[otpRecord({ attempts: 5 })]], 429]
]) test(name + ' cannot authenticate or consume the OTP', async t => {
  const h = await harness(t, { results }); const response = await h.request('/verify-otp', { email, code: '111111' });
  assert.equal(response.status, status); assert.ok(!response.cookie); assert.equal(h.conn.commit.mock.callCount(), 0); assert.equal(h.conn.rollback.mock.callCount(), 1); assert.equal(h.conn.release.mock.callCount(), 1);
});
test('incorrect OTP commits only an incremented attempt count', async t => {
  const h = await harness(t, { results: [[otpRecord()], []] });
  assert.equal((await h.request('/verify-otp', { email, code: '222222' })).status, 401);
  assert.ok(h.conn.execute.mock.calls[1].arguments[0].includes('attempts=attempts+1')); assert.equal(h.conn.commit.mock.callCount(), 1);
});
test('successful signup inserts a verified user, consumes OTP and issues a cookie after commit', async t => {
  const h = await harness(t, { results: [[otpRecord()], [], [], [], []] }); const response = await h.request('/verify-otp', { email, code: '111111' });
  assert.equal(response.status, 200); assert.ok(response.cookie.includes('HttpOnly') && response.cookie.includes('SameSite=Lax'));
  assert.ok(h.conn.execute.mock.calls[2].arguments[0].includes('INSERT INTO users')); assert.ok(h.conn.execute.mock.calls[3].arguments[0].includes('INSERT INTO auth_sessions')); assert.ok(h.conn.execute.mock.calls[4].arguments[0].includes('DELETE FROM verification_otps'));
  assert.equal(h.conn.commit.mock.callCount(), 1); assert.equal(h.conn.release.mock.callCount(), 1);
});
test('returning active account is reused instead of duplicated', async t => {
  const h = await harness(t, { results: [[otpRecord()], [{ id: 'existing-synthetic', status: 'active' }], [], []] });
  assert.equal((await h.request('/verify-otp', { email, code: '111111' })).status, 200);
  assert.ok(!h.conn.execute.mock.calls.some(call => call.arguments[0].includes('INSERT INTO users')));
});
test('inactive account cannot authenticate even with a correct OTP', async t => {
  const h = await harness(t, { results: [[otpRecord()], [{ id: 'inactive-synthetic', status: 'banned' }]] });
  const response = await h.request('/verify-otp', { email, code: '111111' }); assert.equal(response.status, 403); assert.ok(!response.cookie); assert.equal(h.conn.rollback.mock.callCount(), 1);
});
test('verification commit failure never issues an authentication cookie', async t => {
  const h = await harness(t, { results: [[otpRecord()], [], [], [], []], commitFailure: true });
  const response = await h.request('/verify-otp', { email, code: '111111' }); assert.equal(response.status, 500); assert.ok(!response.cookie); assert.equal(h.conn.rollback.mock.callCount(), 1); assert.equal(h.conn.release.mock.callCount(), 1);
});
test('verification IP quota is independently enforced', async t => {
  const h = await harness(t); for (let count = 0; count < 20; count++) assert.equal((await h.request('/verify-otp', {})).status, 400);
  assert.equal((await h.request('/verify-otp', {})).status, 429);
});
test('protected /me returns a public profile for an active verified session', async t => {
  const h = await harness(t, { directRows: [sessionRow({ id: 'synthetic', email, display_name: 'Synthetic', college_domain: 'college.test', status: 'active', email_verified: 1, adult_attested: 1 }, { expires_at: now + 600000 })] });
  const response = await h.request('/me', undefined, 'chatzy_session=' + tokenFor('synthetic'));
  assert.equal(response.status, 200); assert.deepEqual(Object.keys(response.body.user).sort(), ['collegeDomain', 'displayName', 'email', 'id']);
});
test('logout expires the cookie with matching security attributes', async t => {
  const h = await harness(t); const response = await h.request('/logout', {});
  assert.equal(response.status, 200); assert.ok(response.cookie.startsWith('chatzy_session=;') && response.cookie.includes('HttpOnly') && response.cookie.includes('SameSite=Lax') && response.cookie.includes('Expires=Thu, 01 Jan 1970'));
});

test('session insertion failure rolls back signup and never issues a cookie', async t => {
  const h = await harness(t, { results: [[otpRecord()], [], [], new Error('isolated session insertion failure')] });
  const response = await h.request('/verify-otp', { email, code: '111111' });
  assert.equal(response.status, 500); assert.ok(!response.cookie); assert.equal(h.conn.commit.mock.callCount(), 0); assert.equal(h.conn.rollback.mock.callCount(), 1); assert.equal(h.conn.release.mock.callCount(), 1);
});
test('logout revokes the current session before clearing its cookie', async t => {
  const h = await harness(t); let notified = false;
  const unsubscribe = onSessionRevoked(() => { notified = true; });
  try {
    const response = await h.request('/logout', {}, 'chatzy_session=' + tokenFor('synthetic'));
    assert.equal(response.status, 200); assert.ok(response.cookie.startsWith('chatzy_session=;')); assert.equal(h.execute.mock.callCount(), 1); assert.equal(notified, true);
    assert.ok(h.execute.mock.calls[0].arguments[0].startsWith('UPDATE auth_sessions'));
  } finally { unsubscribe(); }
});
test('database failure during logout returns 500 without clearing the cookie or reporting success', async t => {
  const h = await harness(t, { directFailure: true });
  const response = await h.request('/logout', {}, 'chatzy_session=' + tokenFor('synthetic'));
  assert.equal(response.status, 500); assert.ok(!response.cookie); assert.deepEqual(response.body, { error: 'Internal server error' });
});
