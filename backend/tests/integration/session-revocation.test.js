import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { integrationEnabled, liveAuth, pause } from '../helpers/live-auth.js';

test('database-backed session revocation and independent sessions', { skip: !integrationEnabled }, async t => {
  const h = await liveAuth();
  try {
    const email = await h.account('session-revocation');
    async function login(displayName = 'Synthetic Sessions') {
      h.codes.delete(email);
      const requested = await h.request('/auth/request-otp', { method: 'POST', body: { email, displayName, adultAttested: true } });
      assert.equal(requested.status, 200);
      const verified = await h.request('/auth/verify-otp', { method: 'POST', body: { email, code: await h.code(email) } });
      assert.equal(verified.status, 200); assert.ok(Boolean(verified.cookie));
      const payload = jwt.verify(verified.cookie.split('=')[1], h.jwtSecret, { issuer: 'chatzy-api', audience: 'chatzy-web', algorithms: ['HS256'] });
      assert.ok(typeof payload.jti === 'string' && typeof payload.sub === 'string');
      return { cookie: verified.cookie, id: payload.jti, userId: payload.sub };
    }
    const first = await login(); const second = await login('Synthetic Alternate Name');
    await t.test('successful logins persist two independent sessions without duplicating or updating the user', async () => {
      assert.ok(first.id !== second.id && first.userId === second.userId && first.cookie !== second.cookie);
      const [users] = await h.db.execute('SELECT id,display_name FROM users WHERE email=?', [email]);
      const [sessions] = await h.db.execute('SELECT id,revoked_at FROM auth_sessions WHERE user_id=?', [first.userId]);
      assert.ok(users.length === 1 && users[0].display_name === 'Synthetic Sessions' && sessions.length === 2 && sessions.every(session => session.revoked_at === null));
    });
    await t.test('both sessions independently restore the authenticated profile', async () => {
      for (const session of [first, second]) assert.equal((await h.request('/auth/me', { cookie: session.cookie })).status, 200);
    });
    const sockets = await Promise.all([h.socket(first.cookie, h.origin, true), h.socket(first.cookie, h.origin, true), h.socket(second.cookie, h.origin, true)]);
    assert.ok(sockets.every(socket => socket.connected));
    await t.test('logout disconnects every socket in only the revoked session', async () => {
      const reasons = [];
      sockets[0].client.once('disconnect', reason => { reasons[0] = reason; });
      sockets[1].client.once('disconnect', reason => { reasons[1] = reason; });
      const response = await h.request('/auth/logout', { method: 'POST', cookie: first.cookie });
      assert.equal(response.status, 200); assert.ok(response.cookie === 'chatzy_session=');
      for (let attempt = 0; reasons.filter(Boolean).length < 2 && attempt < 250; attempt++) await pause(20);
      assert.ok(reasons[0] === 'io server disconnect' && reasons[1] === 'io server disconnect');
      assert.ok(!sockets[0].client.connected && !sockets[1].client.connected && sockets[2].client.connected);
    });
    await t.test('revoked JWT replay is denied over HTTP and new Socket.IO connections', async () => {
      assert.equal((await h.request('/auth/me', { cookie: first.cookie })).status, 401);
      assert.ok(!(await h.socket(first.cookie)).connected);
    });
    await t.test('revoking one session leaves the other session and socket authorized', async () => {
      assert.equal((await h.request('/auth/me', { cookie: second.cookie })).status, 200); assert.ok(sockets[2].client.connected);
      const [rows] = await h.db.execute('SELECT id,revoked_at FROM auth_sessions WHERE user_id=?', [first.userId]);
      assert.ok(rows.find(row => row.id === first.id)?.revoked_at !== null && rows.find(row => row.id === second.id)?.revoked_at === null);
    });
    await t.test('repeated logout is idempotent and preserves the first revocation timestamp', async () => {
      const [before] = await h.db.execute('SELECT revoked_at FROM auth_sessions WHERE id=? AND user_id=?', [first.id, first.userId]);
      assert.equal((await h.request('/auth/logout', { method: 'POST', cookie: first.cookie })).status, 200);
      const [after] = await h.db.execute('SELECT revoked_at FROM auth_sessions WHERE id=? AND user_id=?', [first.id, first.userId]);
      assert.ok(Number(before[0].revoked_at) === Number(after[0].revoked_at));
    });
    await t.test('disabled accounts cannot use an otherwise valid persisted session', async () => {
      await h.db.execute('UPDATE users SET status=? WHERE id=? AND email=? AND college_domain=?', ['disabled', second.userId, email, h.domain]);
      try { assert.equal((await h.request('/auth/me', { cookie: second.cookie })).status, 401); assert.ok(!(await h.socket(second.cookie)).connected); }
      finally { await h.db.execute('UPDATE users SET status=? WHERE id=? AND email=? AND college_domain=?', ['active', second.userId, email, h.domain]); }
    });
    await t.test('expired database sessions are rejected even while their JWT is unexpired', async () => {
      sockets[2].client.disconnect();
      await h.db.execute('UPDATE auth_sessions SET expires_at=? WHERE id=? AND user_id=?', [Date.now() - 1, second.id, second.userId]);
      assert.equal((await h.request('/auth/me', { cookie: second.cookie })).status, 401); assert.ok(!(await h.socket(second.cookie)).connected);
    });
    await t.test('legacy JWTs and signed JWTs without session records require reauthentication', async () => {
      for (const options of [{}, { jwtid: randomUUID() }]) {
        const token = jwt.sign({}, h.jwtSecret, { subject: second.userId, issuer: 'chatzy-api', audience: 'chatzy-web', expiresIn: '5m', ...options });
        assert.equal((await h.request('/auth/me', { cookie: 'chatzy_session=' + token })).status, 401);
        assert.ok(!(await h.socket('chatzy_session=' + token)).connected);
      }
    });
  } finally { await h.cleanup(); }
});
