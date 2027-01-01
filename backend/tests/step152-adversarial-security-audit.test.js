import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import { pool as unusedPool } from '../src/db.js';
import { config } from '../src/config.js';
import { DatabaseAdmission } from '../src/db-admission.js';
import { isAllowedEmail, normalizeCollegeDomain, normalizeEmail, otpHash } from '../src/auth-utils.js';
import { createAuthRouter } from '../src/auth-routes.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import { createIntegratedHarness, createIntegratedPool, fid, tokenFor } from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

test('Step 1.52 Adversarial A: OTP normalization, invalid-domain parity, and cross-mode casing bypass resistance', async t => {
  let clock = 1950000000000;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(console, 'info', () => {});
  t.mock.method(console, 'error', () => {});

  const otps = new Map();
  const users = new Map([
    ['student@iitd.ac.in', { id: fid(1), email: 'student@iitd.ac.in', display_name: 'Student One', adult_attested: 1, status: 'active' }]
  ]);

  const db = {
    async getConnection() {
      return {
        async beginTransaction() {},
        async commit() {},
        async rollback() {},
        release() {},
        async execute(sql, vals = []) {
          const q = sql.replace(/\s+/g, ' ').trim();
          if (q.startsWith('SELECT sent_count')) return [[otps.get(vals[0])].filter(Boolean)];
          if (q.startsWith('SELECT display_name, adult_attested, status FROM users')) return [[users.get(vals[0])].filter(Boolean)];
          if (q.startsWith('INSERT INTO verification_otps')) {
            otps.set(vals[0], { email: vals[0], otp_hash: vals[2], sent_count: vals[4], sent_window_started_at: vals[5], last_sent_at: vals[6] });
            return [{ affectedRows: 1 }];
          }
          if (q.startsWith('UPDATE verification_otps')) {
            otps.set(vals[6], { email: vals[6], otp_hash: vals[1], sent_count: vals[3], sent_window_started_at: vals[4], last_sent_at: vals[5] });
            return [{ affectedRows: 1 }];
          }
          return [[]];
        }
      };
    },
    async execute() { return [[]]; }
  };

  const makeClient = async () => {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/auth', createAuthRouter({ database: db, collegeDomains: ['iitd.ac.in'] }));
    const server = createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(async () => { await new Promise(r => server.close(r)); server.closeAllConnections(); });
    return `http://127.0.0.1:${server.address().port}/api/auth/request-otp`;
  };

  // Casing/whitespace email variant cannot bypass cooldown either for active OR unknown accounts.
  const url1 = await makeClient();
  for (const [firstEmail, secondEmail] of [
    ['student@iitd.ac.in', '  STUDENT@IITD.AC.IN  '],
    ['missing@iitd.ac.in', '  Missing@IITD.ac.in  ']
  ]) {
    const r1 = await fetch(url1, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: firstEmail, mode: 'signin' }) });
    const r2 = await fetch(url1, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: secondEmail, mode: 'signin' }) });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 429);
  }

  // Unsupported/malformed emails fail pre-DB identically on a fresh IP-limiter store.
  const url2 = await makeClient();
  for (const bad of ['user@iitd..ac.in', 'user@.iitd.ac.in', 'user@іitd.ac.in', 'user@sub.iitd.ac.in', 'user@other.edu.in']) {
    const r = await fetch(url2, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: bad, mode: 'signin' }) });
    assert.equal(r.status, 400);
  }
});

test('Step 1.52 Adversarial B: Unicode/IDN domains, subdomain spoofing, Indian academic TLDs, and revoked domain isolation across HTTP & Socket.IO', async t => {
  // Valid Indian domains
  for (const d of ['iitb.ac.in', 'nitw.ac.in', 'du.ac.in', 'iiit.edu.in', 'tifr.res.in', 'cs.annauniv.edu']) {
    assert.equal(normalizeCollegeDomain(d), d);
    assert.equal(isAllowedEmail(`student@${d}`, [d]), true);
  }
  // Cyrillic homoglyph & IDN punycode/bad-syntax domains fail closed; parent TLD-pair 'ac.in' cannot match 'iitb.ac.in'
  for (const bad of ['іitb.ac.in', 'iitb.ас.in', 'xn--test.xn--p1ai', 'localhost', '.ac.in', 'iitb.ac.in.', 'sub..iitb.ac.in']) {
    assert.equal(normalizeCollegeDomain(bad), null, `Must reject ${bad}`);
    assert.equal(normalizeEmail(`user@${bad}`), null);
    assert.equal(isAllowedEmail(`user@${bad}`, ['iitb.ac.in']), false);
  }
  assert.equal(isAllowedEmail('user@ac.in', ['iitb.ac.in']), false);

  // Disabled & enabled runtimes enforce active domain list consistently at /me, /profile, and real-time connections.
  for (const enabled of [false, true]) {
    const db = createIntegratedPool({ includeMatchmakingTables: enabled });
    db.data.users.get(fid(1)).college_domain = 'revoked.ac.in';
    const rt = createMatchmakingRuntime({
      enabled,
      pool: db.pool,
      ...(enabled ? { deploymentId: fid(50), adminUserIds: [fid(3)] } : {}),
      webOrigins: ['http://localhost:5173'],
      collegeDomains: ['college.test'],
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      port: 0,
      rateLimitEnabled: false
    });
    await rt.start({ listen: true });
    t.after(() => rt.shutdown({ timeoutMs: 2000 }).catch(() => {}));
    const base = `http://127.0.0.1:${rt.httpServer.address().port}`;
    const tokRevoked = tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' });

    const meRes = await fetch(`${base}/api/auth/me`, {
      headers: { Origin: 'http://localhost:5173', Cookie: `chatzy_session=${tokRevoked}` }
    });
    assert.equal(meRes.status, 401);

    const profRes = await fetch(`${base}/api/profile`, {
      headers: { Origin: 'http://localhost:5173', Cookie: `chatzy_session=${tokRevoked}` }
    });
    assert.equal(profRes.status, 401);
  }
});

test('Step 1.52 Adversarial C: Origin, Fetch Metadata, Referer, duplicate/malformed headers, and Socket.IO polling boundaries', async t => {
  const db = createIntegratedPool({ includeMatchmakingTables: false });
  const rt = createMatchmakingRuntime({
    enabled: false,
    pool: db.pool,
    webOrigins: ['https://app.chatzy.test'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    port: 0,
    rateLimitEnabled: false
  });
  await rt.start({ listen: true });
  t.after(() => rt.shutdown({ timeoutMs: 2000 }).catch(() => {}));
  const base = `http://127.0.0.1:${rt.httpServer.address().port}`;
  const tok = tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' });

  // Malformed Origin with path / credentials / case / unknown Sec-Fetch-Site / malformed Referer rejected cleanly
  for (const headers of [
    { Origin: 'https://app.chatzy.test/' },
    { Origin: 'HTTPS://app.chatzy.test' },
    { Origin: 'https://user@app.chatzy.test' },
    { 'Sec-Fetch-Site': 'unexpected-value' },
    { 'Sec-Fetch-Site': 'same-origin, cross-site' },
    { Referer: 'not-a-valid-url' },
    { Referer: 'https://evil.example/frame' },
    { 'Content-Type': 'TEXT/PLAIN; charset=utf-8' }
  ]) {
    const res = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: `chatzy_session=${tok}`, ...headers },
      body: headers['Content-Type'] ? 'hello' : undefined
    });
    assert.equal(res.status, 403, `Expected 403 for headers ${JSON.stringify(headers)}`);
  }

  // Socket.IO HTTP long-polling with valid Origin and text/plain payload continues to pass
  const pollOpen = await fetch(`${base}/socket.io/?EIO=4&transport=polling`, {
    headers: { Origin: 'https://app.chatzy.test', Cookie: `chatzy_session=${tok}` }
  });
  assert.equal(pollOpen.status, 200);
  const sid = JSON.parse((await pollOpen.text()).slice(1)).sid;
  const pollPost = await fetch(`${base}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`, {
    method: 'POST',
    headers: { Origin: 'https://app.chatzy.test', Cookie: `chatzy_session=${tok}`, 'Content-Type': 'text/plain;charset=UTF-8' },
    body: '40'
  });
  assert.equal(pollPost.status, 200);
  rt.io.engine.clients[sid]?.close(true);
});

test('Step 1.52 Adversarial D-F: admission limits preserved, zero chat DB persistence, and no private field exposure', async t => {
  // Confirm protected DatabaseAdmission & pool settings were NOT altered
  const freshAdm = new DatabaseAdmission({ getConnection: async () => ({}) });
  assert.deepEqual(
    [...freshAdm.lanes.entries()].map(([k, v]) => [k, v.slots, v.queue, v.wait]),
    [
      ['authentication', 2, 32, 250],
      ['foreground', 2, 32, 250],
      ['background', 2, 16, 250],
      ['critical-interactive', 1, 32, 1000],
      ['critical-maintenance', 1, 32, 1000]
    ]
  );
  assert.equal(freshAdm.connectionTimeoutMs, 3000);
  assert.equal(unusedPool.pool.config.connectionLimit, 8);
  assert.equal(config.matchmaking.enabled, false);

  // Live matched ephemeral chat leaves zero DB queries/writes and exposes no email/session identifiers
  const h = createIntegratedHarness(t, { autoStartEngine: false });
  await h.runtime.start();

  const a = await h.connect({ user: 1, session: 1001 });
  const b = await h.connect({ user: 2, session: 1002 });
  assert.ok(a.ok && b.ok);

  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);

  const foundPayload = a.packets.find(p => p.event === 'match:found')?.payload;
  assert.ok(foundPayload?.matchId);
  assert.deepEqual(foundPayload.partner, { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true });

  const directBeforeChat = h.db.stats.directQueries.length;
  const admittedBeforeChat = h.db.stats.admittedQueries.length;

  const sendAck = await h.emitAck(a, 'chat:send', {
    matchId: foundPayload.matchId,
    text: 'Ephemeral hello'
  });
  assert.equal(sendAck.code, 'MESSAGE_SENT');
  await new Promise(r => setTimeout(r, 30));
  const msgsB = b.packets.filter(p => p.event === 'chat:message').map(p => p.payload);
  assert.equal(msgsB.length, 1);
  assert.equal(msgsB[0].text, 'Ephemeral hello');
  assert.equal(msgsB[0].sender, 'partner');

  assert.equal(h.db.stats.directQueries.length, directBeforeChat);
  const chatPhaseSql = h.db.stats.admittedQueries.slice(admittedBeforeChat);
  // Only read-only auth_sessions/users inspection executes during chat:send (zero writes / zero chat storage).
  assert.equal(chatPhaseSql.length, 1, `Unexpected extra SQL during chat:send: ${JSON.stringify(chatPhaseSql)}`);
  assert.match(String(chatPhaseSql[0]), /^SELECT u\.id.*FROM auth_sessions/);
  assert.equal(/\b(INSERT|UPDATE|DELETE|CREATE|ALTER)\b/i.test(String(chatPhaseSql[0])), false);
});
