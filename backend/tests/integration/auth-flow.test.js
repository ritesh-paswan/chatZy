import { test } from 'node:test';
import assert from 'node:assert/strict';
import { otpHash, isValidOtp } from '../../src/auth-utils.js';
import { integrationEnabled, liveAuth, freePort } from '../helpers/live-auth.js';
import { authBrowser } from '../helpers/browser.js';

test('Stage 1: real TiDB authentication flow', { skip: !integrationEnabled }, async t => {
  const h = await liveAuth({ origin: `http://localhost:${await freePort()}` });
  try {
    const email = await h.account('signup');
    let code;
    let cookie;
    let userId;
    await t.test('binds the real development listener to 127.0.0.1 and retains localhost health connectivity', async () => {
      assert.equal(h.listenHost, '127.0.0.1');
      const response = await h.request('/health');
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { ok: true, service: 'chatzy-api' });
    });
    await t.test('rejects unsupported college emails', async () => {
      const response = await h.request('/auth/request-otp', { method: 'POST', body: { email: 'synthetic@example.invalid', displayName: 'Synthetic Student', adultAttested: true } });
      assert.equal(response.status, 400);
    });
    await t.test('requests an OTP without creating a user or exposing the OTP in JSON', async () => {
      const response = await h.request('/auth/request-otp', { method: 'POST', body: { email, displayName: 'Synthetic Student', adultAttested: true } });
      assert.equal(response.status, 200);
      code = await h.code(email);
      assert.ok(isValidOtp(code), 'development OTP has six digits');
      assert.ok(!JSON.stringify(response.body).includes(code), 'OTP is absent from API JSON');
      const [users] = await h.db.execute('SELECT id FROM users WHERE email=?', [email]);
      assert.equal(users.length, 0);
    });
    await t.test('stores the HMAC digest rather than the plaintext OTP', async () => {
      const [rows] = await h.db.execute('SELECT otp_hash FROM verification_otps WHERE email=?', [email]);
      assert.ok(rows.length === 1 && rows[0].otp_hash === otpHash(email, code, h.otpHmacKey));
      assert.ok(rows[0].otp_hash !== code);
    });
    await t.test('verifies OTP and creates one verified active user', async () => {
      const response = await h.request('/auth/verify-otp', { method: 'POST', body: { email, code } });
      assert.equal(response.status, 200);
      cookie = response.cookie;
      const [rows] = await h.db.execute('SELECT id, email_verified, adult_attested, status FROM users WHERE email=?', [email]);
      assert.equal(rows.length, 1);
      assert.ok(rows[0].email_verified === 1 && rows[0].adult_attested === 1 && rows[0].status === 'active');
      userId = rows[0].id;
      assert.ok(response.setCookie.includes('HttpOnly') && response.setCookie.includes('SameSite=Lax') && response.setCookie.includes('Path=/'));
    });
    await t.test('consumes the OTP and rejects reuse', async () => {
      const response = await h.request('/auth/verify-otp', { method: 'POST', body: { email, code } });
      assert.equal(response.status, 400);
      const [rows] = await h.db.execute('SELECT email FROM verification_otps WHERE email=?', [email]);
      assert.equal(rows.length, 0);
    });
    await t.test('protects /me without a cookie', async () => {
      assert.equal((await h.request('/auth/me')).status, 401);
    });
    await t.test('restores the authenticated session across independent requests', async () => {
      for (let iteration = 0; iteration < 2; iteration++) {
        const response = await h.request('/auth/me', { cookie });
        assert.equal(response.status, 200);
        assert.ok(response.body.user.id === userId && response.body.user.email === email);
      }
    });
    await t.test('accepts authenticated Socket.IO connections', async () => {
      const response = await h.socket(cookie);
      assert.ok(response.connected && response.userId === userId);
    });
    await t.test('rejects unauthenticated Socket.IO connections', async () => {
      const response = await h.socket();
      assert.ok(!response.connected && response.error === 'Authentication required');
    });
    await t.test('logs out by expiring the browser session cookie', async () => {
      const response = await h.request('/auth/logout', { method: 'POST', cookie });
      assert.equal(response.status, 200);
      assert.ok(response.cookie === 'chatzy_session=' && /Expires=Thu, 01 Jan 1970/.test(response.setCookie));
    });
    await t.test('rejects requests after the cleared cookie is applied', async () => {
      assert.equal((await h.request('/auth/me', { cookie: 'chatzy_session=' })).status, 401);
    });
    await t.test('rejects replay of the original JWT after logout over HTTP and Socket.IO', async () => {
      const response = await h.request('/auth/me', { cookie });
      assert.equal(response.status, 401);
      assert.ok(!(await h.socket(cookie)).connected);
    });
    await t.test('browser signs in, restores session and socket after refresh, and stays signed out after logout and refresh', async () => {
      const browserEmail = await h.account('browser');
      const browser = await authBrowser(h);
      try {
        await browser.fill('#displayName', 'Synthetic Browser');
        await browser.fill('#collegeEmail', browserEmail);
        await browser.evaluate('document.querySelector(".checkline input").click(); document.querySelector("form").requestSubmit()');
        await browser.wait('Boolean(document.querySelector("#verificationCode"))');
        await browser.fill('#verificationCode', await h.code(browserEmail));
        await browser.evaluate('document.querySelector("form").requestSubmit()');
        await browser.wait('document.querySelector(".matchmaking-account-card h2")?.textContent === "You\'re connected." && document.querySelector(".socket-row")?.textContent.trim().endsWith(": phase 0 · disabled") === true && document.querySelector(".matchmaking-card")?.dataset.screen === "disabled"');
        assert.ok(await browser.evaluate(`document.querySelector(".matchmaking-account-card .account")?.textContent.includes(${JSON.stringify(browserEmail)}) === true`));
        await browser.reload();
        await browser.wait('document.querySelector(".matchmaking-account-card h2")?.textContent === "You\'re connected." && document.querySelector(".socket-row")?.textContent.trim().endsWith(": phase 0 · disabled") === true && document.querySelector(".matchmaking-card")?.dataset.screen === "disabled"');
        await browser.evaluate('document.querySelector(".matchmaking-account-card .matchmaking-signout-btn").click()');
        await browser.wait('Boolean(document.querySelector("#displayName"))');
        await browser.reload();
        await browser.wait('Boolean(document.querySelector("#displayName"))');
        assert.ok(!await browser.evaluate('Boolean(document.querySelector(".account"))'));
        assert.ok(!await browser.evaluate('Boolean(document.querySelector(".matchmaking-account-card"))'));
      } finally { await browser.close(); }
    });
  } finally {
    await h.cleanup();
  }
});
