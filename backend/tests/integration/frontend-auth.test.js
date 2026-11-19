import { test } from 'node:test';
import assert from 'node:assert/strict';
import { integrationEnabled, liveAuth, freePort, pause } from '../helpers/live-auth.js';
import { authBrowser } from '../helpers/browser.js';

test('Stage 5: frontend reports network and backend failures', { skip: !integrationEnabled }, async t => {
  const h = await liveAuth({ origin: `http://localhost:${await freePort()}` });
  let browser;
  try {
    const email = await h.account('browser-failure');
    browser = await authBrowser(h);
    let mode = 'continue';
    browser.on('Fetch.requestPaused', event => {
      if ((mode === 'session-network' && event.request.method === 'GET' && event.request.url.endsWith('/api/auth/me')) || (mode === 'request-network' && event.request.method === 'POST' && event.request.url.endsWith('/api/auth/request-otp'))) {
        void browser.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'ConnectionRefused' }).catch(() => {});
      } else if (mode === 'session-server' && event.request.method === 'GET' && event.request.url.endsWith('/api/auth/me')) {
        void browser.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: 500, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: h.origin }, { name: 'Access-Control-Allow-Credentials', value: 'true' }], body: Buffer.from(JSON.stringify({ error: 'Internal server error' })).toString('base64') }).catch(() => {});
      } else void browser.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => {});
    });
    await browser.send('Fetch.enable', { patterns: [{ urlPattern: h.base + '/*', requestStage: 'Request' }] });
    for (const [name, value, message] of [['session lookup network failure', 'session-network', 'Could not connect'], ['session lookup server error', 'session-server', 'Internal server error']]) await t.test(name + ' is visible instead of silently becoming a signed-out view', async () => {
      mode = value; await browser.reload(); await browser.wait('Boolean(document.querySelector("#displayName"))');
      assert.ok(await browser.evaluate(`document.querySelector('[role=alert]')?.textContent.includes(${JSON.stringify(message)}) === true`));
    });
    await t.test('failed code request displays an error and releases the loading state', async () => {
      mode = 'request-network'; await browser.reload(); await browser.wait('Boolean(document.querySelector("#displayName"))');
      await browser.fill('#displayName', 'Synthetic Network'); await browser.fill('#collegeEmail', email);
      await browser.evaluate('document.querySelector(".checkline input").click(); document.querySelector("form").requestSubmit()');
      await browser.wait('Boolean(document.querySelector("[role=alert]"))');
      assert.ok(await browser.evaluate('!document.querySelector(".login-card button[type=submit]").disabled'));
      const [rows] = await h.db.execute('SELECT email FROM verification_otps WHERE email=?', [email]); assert.equal(rows.length, 0);
    });
  } finally { try { if (browser) await browser.close(); } finally { await h.cleanup(); } }
});

test('Stage 5: frontend loading, OTP validation and error recovery', { skip: !integrationEnabled }, async t => {
  const h = await liveAuth({ origin: `http://localhost:${await freePort()}` });
  let browser;
  try {
    const email = await h.account('browser-validation');
    browser = await authBrowser(h);
    let pausedRequest;
    browser.on('Fetch.requestPaused', event => {
      if (event.request.method === 'POST' && event.request.url.endsWith('/api/auth/request-otp')) pausedRequest = event.requestId;
      else void browser.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => {});
    });
    await browser.send('Fetch.enable', { patterns: [{ urlPattern: h.base + '/*', requestStage: 'Request' }] });
    await t.test('email submission disables the button while the real request is pending', async () => {
      await browser.fill('#displayName', 'Synthetic Loading'); await browser.fill('#collegeEmail', email);
      await browser.evaluate('document.querySelector(".checkline input").click(); document.querySelector("form").requestSubmit()');
      await browser.wait('document.querySelector(".login-card button[type=submit]")?.disabled === true');
      assert.ok(await browser.evaluate('document.querySelector(".login-card button[type=submit]")?.textContent.includes("Sending")'));
      for (let attempt = 0; !pausedRequest && attempt < 100; attempt++) await pause(20);
      assert.ok(pausedRequest); await browser.send('Fetch.continueRequest', { requestId: pausedRequest });
      await browser.wait('Boolean(document.querySelector("#verificationCode"))');
    });
    const code = await h.code(email);
    await t.test('OTP entry strips non-digits and disables short codes', async () => {
      await browser.fill('#verificationCode', '12a3');
      assert.ok(await browser.evaluate('document.querySelector("#verificationCode").value === "123" && document.querySelector("button[type=submit]").disabled'));
    });
    await t.test('incorrect OTP response is displayed and can be retried', async () => {
      await browser.fill('#verificationCode', code === '000000' ? '000001' : '000000');
      await browser.evaluate('document.querySelector("form").requestSubmit()');
      await browser.wait('document.querySelector("[role=alert]")?.textContent.includes("Incorrect code") === true');
      assert.ok(await browser.evaluate('!document.querySelector("button[type=submit]").disabled'));
    });
    await t.test('expired OTP response is displayed without creating a user', async () => {
      await h.db.execute('UPDATE verification_otps SET expires_at=? WHERE email=?', [Date.now() - 1000, email]);
      await browser.fill('#verificationCode', code); await browser.evaluate('document.querySelector("form").requestSubmit()');
      await browser.wait('document.querySelector("[role=alert]")?.textContent.includes("expired") === true');
      const [users] = await h.db.execute('SELECT id FROM users WHERE email=?', [email]); assert.equal(users.length, 0);
    });
    await t.test('change-email action restores the form and clears errors', async () => {
      await browser.evaluate('document.querySelector(".back-button").click()'); await browser.wait('Boolean(document.querySelector("#displayName"))');
      assert.ok(await browser.evaluate('document.querySelectorAll("[role=alert]").length === 0'));
    });
  } finally { try { if (browser) await browser.close(); } finally { await h.cleanup(); } }
});
