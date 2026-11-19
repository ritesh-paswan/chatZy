import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { generateOtp, otpHash } from '../../src/auth-utils.js';
import { integrationEnabled, liveAuth } from '../helpers/live-auth.js';

function group(name, run) {
  test('Stage 2: ' + name, { skip: !integrationEnabled }, async t => {
    const h = await liveAuth();
    try { await run(t, h); } finally { await h.cleanup(); }
  });
}

async function otpFixture(h, label, overrides = {}) {
  const email = await h.account(label);
  const code = generateOtp();
  const now = Date.now();
  await h.db.execute('INSERT INTO verification_otps (email,display_name,otp_hash,expires_at,attempts,sent_count,sent_window_started_at,last_sent_at) VALUES (?,?,?,?,?,?,?,?)', [email, 'Synthetic Fixture', otpHash(email, code, h.otpHmacKey), overrides.expiresAt ?? now + 600000, overrides.attempts ?? 0, overrides.sentCount ?? 1, overrides.windowStart ?? now, overrides.lastSent ?? now]);
  return { email, code };
}

async function userFixture(h, label, { status = 'active', verified = 1, adult = 1 } = {}) {
  const email = await h.account(label);
  const id = randomUUID();
  await h.db.execute('INSERT INTO users (id,email,display_name,college_domain,email_verified,adult_attested,status) VALUES (?,?,?,?,?,?,?)', [id, email, 'Synthetic Session', h.domain, verified, adult, status]);
  const session = await h.sessionFixture(id, email);
  return { id, email, cookie: session.cookie, sessionId: session.id };
}

group('email validation', async (t, h) => {
  const payload = { displayName: 'Synthetic Student', adultAttested: true };
  for (const [name, email] of [
    ['invalid email format', 'not-an-email'],
    ['unsupported domain', 'synthetic@example.invalid'],
    ['domain suffix spoofing', `synthetic@${h.domain}.example.invalid`],
    ['unapproved subdomain', `synthetic@sub.${h.domain}`],
    ['consecutive dots in the email local part', await h.account('invalid..dots')]
  ]) await t.test(name, async () => assert.equal((await h.request('/auth/request-otp', { method: 'POST', body: { ...payload, email } })).status, 400));
});

group('display name and age attestation', async (t, h) => {
  const email = await h.account('input');
  for (const [name, body] of [
    ['missing display name', { email, adultAttested: true }],
    ['non-string display name', { email, displayName: 123, adultAttested: true }],
    ['false age attestation', { email, displayName: 'Synthetic', adultAttested: false }],
    ['string age attestation', { email, displayName: 'Synthetic', adultAttested: 'true' }],
    ['missing age attestation', { email, displayName: 'Synthetic' }]
  ]) await t.test(name, async () => assert.equal((await h.request('/auth/request-otp', { method: 'POST', body })).status, 400));
});

group('OTP validity, expiry and verification attempts', async (t, h) => {
  const email = await h.account('format');
  await t.test('invalid OTP formats', async () => {
    for (const code of ['12345', '1234567', '12a456', 123456, null]) assert.equal((await h.request('/auth/verify-otp', { method: 'POST', body: { email, code } })).status, 400);
  });
  await t.test('incorrect OTP increments attempts exactly once', async () => {
    const fixture = await otpFixture(h, 'wrong');
    const code = fixture.code === '000000' ? '000001' : '000000';
    assert.equal((await h.request('/auth/verify-otp', { method: 'POST', body: { email: fixture.email, code } })).status, 401);
    const [rows] = await h.db.execute('SELECT attempts FROM verification_otps WHERE email=?', [fixture.email]);
    assert.equal(rows[0].attempts, 1);
  });
  await t.test('expired OTP never creates a user', async () => {
    const fixture = await otpFixture(h, 'expired', { expiresAt: Date.now() - 1000 });
    assert.equal((await h.request('/auth/verify-otp', { method: 'POST', body: fixture })).status, 400);
    const [rows] = await h.db.execute('SELECT id FROM users WHERE email=?', [fixture.email]);
    assert.equal(rows.length, 0);
  });
  await t.test('five incorrect codes lock the OTP, including a subsequent correct code', async () => {
    const fixture = await otpFixture(h, 'attempts');
    const wrong = fixture.code === '000000' ? '000001' : '000000';
    for (let count = 0; count < 5; count++) assert.equal((await h.request('/auth/verify-otp', { method: 'POST', body: { email: fixture.email, code: wrong } })).status, 401);
    assert.equal((await h.request('/auth/verify-otp', { method: 'POST', body: fixture })).status, 429);
    const [rows] = await h.db.execute('SELECT attempts FROM verification_otps WHERE email=?', [fixture.email]);
    assert.equal(rows[0].attempts, 5);
  });
});

group('OTP resend cooldown and per-email quota', async (t, h) => {
  const email = await h.account('resend');
  const send = () => h.request('/auth/request-otp', { method: 'POST', body: { email, displayName: 'Synthetic Resend', adultAttested: true } });
  await t.test('first code is accepted', async () => assert.equal((await send()).status, 200));
  await t.test('immediate resend is rejected', async () => assert.equal((await send()).status, 429));
  await t.test('second and third codes pass after isolated fixture timestamps advance', async () => {
    for (let count = 0; count < 2; count++) { await h.db.execute('UPDATE verification_otps SET last_sent_at=? WHERE email=?', [Date.now() - 61000, email]); assert.equal((await send()).status, 200); }
  });
  await t.test('fourth code within the same window is rejected', async () => {
    await h.db.execute('UPDATE verification_otps SET last_sent_at=? WHERE email=?', [Date.now() - 61000, email]);
    assert.equal((await send()).status, 429);
  });
});

group('expired send window and request IP quota', async (t, h) => {
  const fixture = await otpFixture(h, 'window', { sentCount: 3, windowStart: Date.now() - 901000, lastSent: Date.now() - 61000 });
  await t.test('expired window resets the send count', async () => {
    assert.equal((await h.request('/auth/request-otp', { method: 'POST', body: { email: fixture.email, displayName: 'Synthetic Window', adultAttested: true } })).status, 200);
    const [rows] = await h.db.execute('SELECT sent_count FROM verification_otps WHERE email=?', [fixture.email]); assert.equal(rows[0].sent_count, 1);
  });
  await t.test('IP request limit cannot be bypassed by changing X-Forwarded-For in development', async () => {
    for (let index = 0; index < 4; index++) assert.equal((await h.request('/auth/request-otp', { method: 'POST', body: {}, headers: { 'X-Forwarded-For': `203.0.113.${index + 1}` } })).status, 400);
    assert.equal((await h.request('/auth/request-otp', { method: 'POST', body: {}, headers: { 'X-Forwarded-For': '203.0.113.99' } })).status, 429);
  });
});

group('session and Socket.IO authorization', async (t, h) => {
  const active = await userFixture(h, 'active');
  await t.test('requests without cookies are unauthorized', async () => assert.equal((await h.request('/auth/me')).status, 401));
  await t.test('invalid and modified JWTs are unauthorized', async () => {
    const token = active.cookie.split('=')[1]; const parts = token.split('.'); parts[1] = 'a' + parts[1].slice(1);
    for (const cookie of ['chatzy_session=invalid', 'chatzy_session=' + parts.join('.')]) assert.equal((await h.request('/auth/me', { cookie })).status, 401);
  });
  await t.test('expired JWTs are unauthorized', async () => {
    const token = jwt.sign({}, h.jwtSecret, { subject: active.id, jwtid: active.sessionId, issuer: 'chatzy-api', audience: 'chatzy-web', expiresIn: -60 });
    assert.equal((await h.request('/auth/me', { cookie: 'chatzy_session=' + token })).status, 401);
    assert.ok(!(await h.socket('chatzy_session=' + token)).connected);
  });
  for (const status of ['disabled', 'banned']) await t.test(status + ' accounts cannot access protected HTTP or sockets', async () => {
    const fixture = await userFixture(h, status, { status });
    assert.equal((await h.request('/auth/me', { cookie: fixture.cookie })).status, 401);
    assert.ok(!(await h.socket(fixture.cookie)).connected);
  });
  await t.test('unverified active accounts cannot access protected HTTP or sockets', async () => {
    const fixture = await userFixture(h, 'unverified', { verified: 0 });
    assert.equal((await h.request('/auth/me', { cookie: fixture.cookie })).status, 401);
    assert.ok(!(await h.socket(fixture.cookie)).connected);
  });
  await t.test('accounts without age attestation cannot access protected HTTP', async () => {
    const fixture = await userFixture(h, 'unattested', { adult: 0 });
    assert.equal((await h.request('/auth/me', { cookie: fixture.cookie })).status, 401);
  });
  await t.test('disallowed socket origins are rejected even with a valid session', async () => assert.ok(!(await h.socket(active.cookie, 'http://disallowed.invalid')).connected));
  await t.test('malformed encoded cookies are rejected', async () => assert.ok(!(await h.socket('chatzy_session=%ZZ')).connected));
});

group('HTTP and CORS error responses', async (t, h) => {
  await t.test('disallowed origins receive 403', async () => assert.equal((await h.request('/health', { requestOrigin: 'http://disallowed.invalid' })).status, 403));
  await t.test('malformed JSON receives 400', async () => assert.equal((await h.request('/auth/request-otp', { method: 'POST', rawBody: '{"email":' })).status, 400));
  await t.test('oversized JSON receives 413', async () => assert.equal((await h.request('/auth/request-otp', { method: 'POST', body: { padding: 'x'.repeat(20000) } })).status, 413));
});

group('concurrent requests and single-use OTPs', async (t, h) => {
  await t.test('two first-time OTP requests yield one success and one cooldown response', async () => {
    const email = await h.account('concurrent-request');
    const body = { email, displayName: 'Synthetic Concurrent', adultAttested: true };
    const responses = await Promise.all([h.request('/auth/request-otp', { method: 'POST', body }), h.request('/auth/request-otp', { method: 'POST', body })]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 429]);
  });
  await t.test('concurrent OTP verification creates only one user', async () => {
    const fixture = await otpFixture(h, 'concurrent-verify');
    const responses = await Promise.all([h.request('/auth/verify-otp', { method: 'POST', body: fixture }), h.request('/auth/verify-otp', { method: 'POST', body: fixture })]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 400]);
    const [rows] = await h.db.execute('SELECT id FROM users WHERE email=?', [fixture.email]); assert.equal(rows.length, 1);
  });
});
