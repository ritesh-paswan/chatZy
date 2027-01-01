import './helpers/unit-env.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http, { createServer } from 'node:http';
import { createRequire } from 'node:module';
import express from 'express';
import cookieParser from 'cookie-parser';
import { config } from '../src/config.js';
import { pool as unusedPool } from '../src/db.js';
import { hasUntrustedHttpOrigin } from '../src/http-errors.js';
import { otpHash } from '../src/auth-utils.js';
import { createAuthRouter } from '../src/auth-routes.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import { createIntegratedHarness, createIntegratedPool, fid, tokenFor } from './helpers/integrated-runtime.js';

const frontendRequire = createRequire(new URL('../../frontend/package.json', import.meta.url));
const clientIO = frontendRequire('socket.io-client').io;

after(() => unusedPool.end());

function rawHttpRequest({ port, path, method = 'POST', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('Step 1.55 F-54-01: hasUntrustedHttpOrigin enforces Fetch Metadata, Referer, and malformed/contradictory header invariants', () => {
  const allowed = ['https://app.chatzy.test'];

  // Explicit untrusted, sandboxed, empty, or malformed Origin rejected
  for (const origin of ['https://evil.example', 'null', '', '   ', ['https://app.chatzy.test']]) {
    assert.equal(hasUntrustedHttpOrigin({ headers: { origin } }, allowed), true);
  }

  // Trusted Origin succeeds for normal cross-site dev/same-site requests unless Fetch Metadata/Referer contradicts it
  assert.equal(hasUntrustedHttpOrigin({ headers: { origin: 'https://app.chatzy.test', 'sec-fetch-site': 'cross-site' } }, allowed), false);
  assert.equal(hasUntrustedHttpOrigin({ headers: { origin: 'https://app.chatzy.test', 'sec-fetch-site': 'none' } }, allowed), true);
  assert.equal(hasUntrustedHttpOrigin({ headers: { origin: 'https://app.chatzy.test', 'sec-fetch-site': 'same-origin, cross-site' } }, allowed), true);
  assert.equal(hasUntrustedHttpOrigin({ headers: { origin: 'https://app.chatzy.test', 'sec-fetch-site': ['same-origin'] } }, allowed), true);
  assert.equal(hasUntrustedHttpOrigin({ headers: { origin: 'https://app.chatzy.test', referer: 'https://evil.example/x' } }, allowed), true);
  assert.equal(hasUntrustedHttpOrigin({ headers: { origin: 'https://app.chatzy.test', referer: 'not-a-url' } }, allowed), true);
  assert.equal(hasUntrustedHttpOrigin({ headers: { origin: 'https://app.chatzy.test', referer: '' } }, allowed), true);

  // Missing Origin is NOT implicitly trusted when Fetch Metadata, Referer, or malformed headers indicate browser/contradiction
  for (const headers of [
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'none' },
    { 'sec-fetch-site': '' },
    { 'sec-fetch-site': 'same-origin, cross-site' },
    { 'sec-fetch-site': ['same-origin'] },
    { 'sec-fetch-mode': 'websocket' },
    { 'sec-fetch-mode': 'navigate' },
    { 'sec-fetch-dest': 'document' },
    { 'sec-fetch-user': '?1' },
    { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' },
    { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'websocket' },
    { referer: 'https://evil.example/attack' },
    { referer: 'malformed-url' },
    { referer: '' },
    { referer: ['https://app.chatzy.test'] },
    { 'sec-fetch-site': 'same-origin', referer: 'https://evil.example/x' }
  ]) {
    assert.equal(hasUntrustedHttpOrigin({ headers }, allowed), true, `Expected rejection for ${JSON.stringify(headers)}`);
  }

  // Legitimate non-browser callers (absent Origin or Undici fetch defaulting sec-fetch-mode: cors alone) stay permitted
  assert.equal(hasUntrustedHttpOrigin({ headers: {} }, allowed), false);
  assert.equal(hasUntrustedHttpOrigin({ headers: { 'sec-fetch-mode': 'cors' } }, allowed), false);
  assert.equal(hasUntrustedHttpOrigin({ headers: { 'sec-fetch-site': 'same-origin', referer: 'https://app.chatzy.test/app' } }, allowed), false);
});

test('Step 1.55 F-54-01: Socket.IO enforces Origin, Fetch Metadata, Referer, and polling CSRF across disabled and enabled runtimes', async t => {
  const origin = 'https://app.chatzy.test';
  for (const enabled of [false, true]) {
    const h = createIntegratedHarness(t, {
      enabled,
      webOrigins: [origin],
      collegeDomains: ['college.test'],
      useRealClock: true,
      rateLimitEnabled: false
    });
    await h.runtime.start({ listen: true });
    const port = h.runtime.httpServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const validTok = h.token(1, 1001);

    const connectWs = headers => new Promise(resolve => {
      const sock = clientIO(baseUrl, {
        transports: ['websocket'],
        reconnection: false,
        extraHeaders: headers
      });
      const timer = setTimeout(() => { sock.close(); resolve({ ok: false, err: 'timeout' }); }, 1500);
      sock.on('authenticated', () => { clearTimeout(timer); sock.close(); resolve({ ok: true }); });
      sock.on('connect_error', err => { clearTimeout(timer); sock.close(); resolve({ ok: false, err: err.message }); });
    });

    // 1. Trusted Origin works for authenticated WS and is blocked for unauthenticated WS
    assert.deepEqual(await connectWs({ Origin: origin, Cookie: `chatzy_session=${validTok}` }), { ok: true });
    assert.equal((await connectWs({ Origin: origin })).ok, false);

    // 2. Untrusted Origin fails without DB queries
    const dbReadsBefore = h.db.stats.admittedQueries.length + h.db.stats.directQueries.length;
    assert.equal((await connectWs({ Origin: 'https://evil.example', Cookie: `chatzy_session=${validTok}` })).ok, false);
    assert.equal((await connectWs({ Origin: 'null', Cookie: `chatzy_session=${validTok}` })).ok, false);

    // 3. Missing Origin + cross-site/contradictory Fetch Metadata or untrusted Referer fail WS AND polling GET/POST without DB queries
    for (const badHeaders of [
      { Cookie: `chatzy_session=${validTok}`, 'Sec-Fetch-Site': 'cross-site' },
      { Cookie: `chatzy_session=${validTok}`, 'Sec-Fetch-Site': 'none' },
      { Cookie: `chatzy_session=${validTok}`, 'Sec-Fetch-Mode': 'websocket', 'Sec-Fetch-Site': 'same-origin' },
      { Cookie: `chatzy_session=${validTok}`, 'Sec-Fetch-Mode': 'websocket' },
      { Cookie: `chatzy_session=${validTok}`, Referer: 'https://evil.example/csrf' },
      { Cookie: `chatzy_session=${validTok}`, 'Sec-Fetch-Site': 'same-origin', Referer: 'https://evil.example/csrf' },
      { Cookie: `chatzy_session=${validTok}`, Origin: origin, 'Sec-Fetch-Site': 'none' }
    ]) {
      assert.equal((await connectWs(badHeaders)).ok, false, `WS must reject ${JSON.stringify(badHeaders)}`);
      const badOpen = await rawHttpRequest({ port, path: '/socket.io/?EIO=4&transport=polling', method: 'GET', headers: badHeaders });
      assert.equal(badOpen.status, 403, `Polling GET must reject ${JSON.stringify(badHeaders)}`);
    }
    assert.equal(h.db.stats.admittedQueries.length + h.db.stats.directQueries.length, dbReadsBefore);

    // 4. Legitimate non-browser missing-Origin client (without browser CSRF headers) connects read-only cleanly
    assert.deepEqual(await connectWs({ Cookie: `chatzy_session=${validTok}` }), { ok: true });

    // 5. Legitimate trusted polling session opens and rejects cross-site / mismatched-Origin / form POST targeting active sid
    const open = await rawHttpRequest({
      port,
      path: '/socket.io/?EIO=4&transport=polling',
      method: 'GET',
      headers: { Origin: origin, Cookie: `chatzy_session=${validTok}` }
    });
    assert.equal(open.status, 200);
    const sid = JSON.parse(open.body.slice(1)).sid;

    // Cross-origin, missing-Origin, cross-site Fetch Metadata, external Referer, and HTML form POSTs targeting active sid fail 403
    for (const forgedHeaders of [
      { Origin: 'https://evil.example', Cookie: `chatzy_session=${validTok}`, 'Content-Type': 'text/plain;charset=UTF-8' },
      { Cookie: `chatzy_session=${validTok}`, 'Content-Type': 'text/plain;charset=UTF-8' },
      { Cookie: `chatzy_session=${validTok}`, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'text/plain;charset=UTF-8' },
      { Cookie: `chatzy_session=${validTok}`, Referer: 'https://evil.example/', 'Content-Type': 'text/plain;charset=UTF-8' },
      { Origin: origin, Cookie: `chatzy_session=${validTok}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      { Origin: origin, Cookie: `chatzy_session=${validTok}`, 'Content-Type': 'multipart/form-data; boundary=abc' }
    ]) {
      const res = await rawHttpRequest({
        port,
        path: `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`,
        method: 'POST',
        headers: forgedHeaders,
        body: '40'
      });
      assert.equal(res.status, 403, `Expected polling POST 403 for ${JSON.stringify(forgedHeaders)}`);
    }

    // Legitimate polling POST with matching Origin and text/plain succeeds (200)
    const validPoll = await rawHttpRequest({
      port,
      path: `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`,
      method: 'POST',
      headers: { Origin: origin, Cookie: `chatzy_session=${validTok}`, 'Content-Type': 'text/plain;charset=UTF-8' },
      body: '40'
    });
    assert.equal(validPoll.status, 200);
    h.runtime.io.engine.clients[sid]?.close(true);

    // 6. Opening an Origin-less non-browser polling sid cannot be hijacked by cross-origin POST '40'
    const anonOpen = await rawHttpRequest({ port, path: '/socket.io/?EIO=4&transport=polling', method: 'GET' });
    assert.equal(anonOpen.status, 200);
    const anonSid = JSON.parse(anonOpen.body.slice(1)).sid;
    const hijackPost = await rawHttpRequest({
      port,
      path: `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(anonSid)}`,
      method: 'POST',
      headers: { Origin: 'https://evil.example', Cookie: `chatzy_session=${validTok}`, 'Content-Type': 'text/plain;charset=UTF-8' },
      body: '40'
    });
    assert.equal(hijackPost.status, 403);
    h.runtime.io.engine.clients[anonSid]?.close(true);
  }
});

test('Step 1.55 F-54-02: /verify-otp enforces full eligibility pre-session and direct createAuthRouter scopes /me domains', async t => {
  const now = 1980000000000;
  t.mock.method(Date, 'now', () => now);
  const otpsIssued = [];
  t.mock.method(console, 'info', line => {
    const m = /\[DEVELOPMENT OTP\]\s+(\S+)\s+—\s+(\d{6})$/.exec(String(line));
    if (m) otpsIssued.push({ email: m[1], code: m[2] });
  });

  const users = new Map();
  const otps = new Map();
  const sessions = new Map();
  const db = {
    async getConnection() {
      const txUsers = new Map([...users].map(([k, v]) => [k, { ...v }]));
      const txOtps = new Map([...otps].map(([k, v]) => [k, { ...v }]));
      const txSessions = new Map([...sessions].map(([k, v]) => [k, { ...v }]));
      return {
        async beginTransaction() {},
        async commit() {
          users.clear(); for (const [k, v] of txUsers) users.set(k, v);
          otps.clear(); for (const [k, v] of txOtps) otps.set(k, v);
          sessions.clear(); for (const [k, v] of txSessions) sessions.set(k, v);
        },
        async rollback() {},
        release() {},
        async execute(sql, vals = []) {
          const q = sql.replace(/\s+/g, ' ').trim();
          if (q.startsWith('SELECT sent_count')) return [[txOtps.get(vals[0])].filter(Boolean)];
          if (q.startsWith('SELECT display_name')) return [[txUsers.get(vals[0])].filter(Boolean)];
          if (q.startsWith('INSERT INTO verification_otps')) {
            txOtps.set(vals[0], { email: vals[0], display_name: vals[1], otp_hash: vals[2], expires_at: vals[3], attempts: 0, sent_count: vals[4], sent_window_started_at: vals[5], last_sent_at: vals[6] });
            return [{ affectedRows: 1 }];
          }
          if (q.startsWith('UPDATE verification_otps SET display_name=?')) {
            txOtps.set(vals[6], { email: vals[6], display_name: vals[0], otp_hash: vals[1], expires_at: vals[2], attempts: 0, sent_count: vals[3], sent_window_started_at: vals[4], last_sent_at: vals[5] });
            return [{ affectedRows: 1 }];
          }
          if (q.startsWith('SELECT email, display_name, otp_hash')) return [[txOtps.get(vals[0])].filter(Boolean)];
          if (q.startsWith('SELECT id, status, college_domain')) {
            const u = txUsers.get(vals[0]);
            return [[u].filter(Boolean).map(x => ({
              id: x.id, status: x.status, college_domain: x.college_domain,
              email_verified: x.email_verified, adult_attested: x.adult_attested
            }))];
          }
          if (q.startsWith('INSERT INTO users')) {
            txUsers.set(vals[1], { id: vals[0], email: vals[1], display_name: vals[2], college_domain: vals[3], email_verified: 1, adult_attested: 1, status: 'active' });
            return [{ affectedRows: 1 }];
          }
          if (q.startsWith('INSERT INTO auth_sessions')) {
            txSessions.set(vals[0], { id: vals[0], user_id: vals[1], created_at: vals[2], expires_at: vals[3], revoked_at: null });
            return [{ affectedRows: 1 }];
          }
          if (q.startsWith('DELETE FROM verification_otps WHERE email=?')) {
            txOtps.delete(vals[0]);
            return [{ affectedRows: 1 }];
          }
          throw new Error(`Unexpected SQL: ${q}`);
        }
      };
    },
    async execute(sql, vals = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('FROM auth_sessions s JOIN users u')) {
        const s = sessions.get(vals[0]);
        const u = s && [...users.values()].find(x => x.id === vals[1]);
        return [u && s.user_id === vals[1] ? [{ ...u, session_id: s.id, expires_at: s.expires_at, revoked_at: s.revoked_at }] : []];
      }
      return [[]];
    }
  };

  // Direct createAuthRouter validation rejects whitespace/malformed/empty collegeDomains
  for (const badDomains of [[], [' campus.edu '], ['bad..edu'], [123]]) {
    assert.throws(() => createAuthRouter({ database: db, collegeDomains: badDomains }), Error);
  }

  // Direct construction with ['IITB.AC.IN'] without overriding sessions scaffolds scoped requireAuth on /me
  t.mock.method(unusedPool, 'execute', async (sql, vals = []) => db.execute(sql, vals));
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', createAuthRouter({ database: db, collegeDomains: ['IITB.AC.IN'] }));
  const srv = createServer(app);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => srv.close(r)); srv.closeAllConnections(); });
  const base = `http://127.0.0.1:${srv.address().port}/api/auth`;

  // 1. Ineligible existing accounts completing register OTP must NEVER receive a session row or cookie
  users.set('minor@iitb.ac.in', { id: fid(10), email: 'minor@iitb.ac.in', display_name: 'Minor', college_domain: 'iitb.ac.in', email_verified: 1, adult_attested: 0, status: 'active' });
  users.set('unverified@iitb.ac.in', { id: fid(11), email: 'unverified@iitb.ac.in', display_name: 'Unver', college_domain: 'iitb.ac.in', email_verified: 0, adult_attested: 1, status: 'active' });
  users.set('suspended@iitb.ac.in', { id: fid(12), email: 'suspended@iitb.ac.in', display_name: 'Susp', college_domain: 'iitb.ac.in', email_verified: 1, adult_attested: 1, status: 'disabled' });
  users.set('domain-mismatch@iitb.ac.in', { id: fid(13), email: 'domain-mismatch@iitb.ac.in', display_name: 'OldDom', college_domain: 'revoked.ac.in', email_verified: 1, adult_attested: 1, status: 'active' });

  for (const target of ['minor@iitb.ac.in', 'unverified@iitb.ac.in', 'suspended@iitb.ac.in', 'domain-mismatch@iitb.ac.in']) {
    const reqRes = await fetch(`${base}/request-otp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: target, displayName: 'Attempt', adultAttested: true })
    });
    assert.equal(reqRes.status, 200);
    const issued = otpsIssued.at(-1).code;
    const sessionsBefore = sessions.size;
    const verRes = await fetch(`${base}/verify-otp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: target, code: issued })
    });
    assert.equal(verRes.status, 403);
    assert.equal(verRes.headers.get('set-cookie'), null);
    assert.equal(sessions.size, sessionsBefore, `No session may be created for ineligible account ${target}`);
  }

  // 2. Legitimate registration succeeds and custom collegeDomains automatically scope default /me cleanly
  const regReq = await fetch(`${base}/request-otp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'valid@iitb.ac.in', displayName: 'Valid Student', adultAttested: true })
  });
  assert.equal(regReq.status, 200);
  const regCode = otpsIssued.at(-1).code;
  const regVer = await fetch(`${base}/verify-otp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'valid@iitb.ac.in', code: regCode })
  });
  assert.equal(regVer.status, 200);
  const validCookie = regVer.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${base}/me`, { headers: { Cookie: validCookie } })).status, 200);

  // Even a valid JWT for a user outside router's ['iitb.ac.in'] (e.g., 'college.test' from global config) is denied on /me
  const foreignUserId = fid(99);
  const foreignSessionId = fid(1099);
  users.set('foreign@college.test', { id: foreignUserId, email: 'foreign@college.test', display_name: 'Foreign', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'active' });
  sessions.set(foreignSessionId, { id: foreignSessionId, user_id: foreignUserId, created_at: now, expires_at: now + 60000, revoked_at: null });
  const foreignTok = tokenFor(foreignUserId, { jwtid: foreignSessionId });
  assert.equal((await fetch(`${base}/me`, { headers: { Cookie: `chatzy_session=${foreignTok}` } })).status, 401);

  // Runtime (disabled & enabled) enforces identical /verify-otp eligibility before minting any session
  for (const enabled of [false, true]) {
    const dbRt = createIntegratedPool({ includeMatchmakingTables: enabled });
    dbRt.data.users.get(fid(1)).adult_attested = 0;
    const rt = createMatchmakingRuntime({
      enabled,
      pool: dbRt.pool,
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
    const rtBase = `http://127.0.0.1:${rt.httpServer.address().port}/api/auth`;
    await fetch(`${rtBase}/request-otp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: dbRt.data.users.get(fid(1)).email, displayName: 'Minor', adultAttested: true })
    });
    const rtCode = otpsIssued.at(-1).code;
    const sessCountBefore = dbRt.data.sessions.size;
    const rtVer = await fetch(`${rtBase}/verify-otp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: dbRt.data.users.get(fid(1)).email, code: rtCode })
    });
    assert.equal(rtVer.status, 403);
    assert.equal(dbRt.data.sessions.size, sessCountBefore);
  }
});

test('Step 1.55 F-54-04: concurrent initial OTP requests handle non-gap-locked PK collisions cleanly with single email and cooldown parity', async t => {
  const now = 1990000000000;
  t.mock.method(Date, 'now', () => now);
  const otpsSent = [];
  t.mock.method(console, 'info', line => {
    const m = /\[DEVELOPMENT OTP\]\s+(\S+)\s+—\s+(\d{6})$/.exec(String(line));
    if (m) otpsSent.push({ email: m[1], code: m[2] });
  });
  t.mock.method(console, 'error', () => {});

  const makeNonGapPool = ({ failFirstCommit = false } = {}) => {
    const otps = new Map();
    const users = new Map([
      ['active@college.test', { id: fid(1), email: 'active@college.test', display_name: 'Active', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'active' }]
    ]);
    const insertLocks = new Map();
    const acquireInsertLock = async key => {
      while (insertLocks.has(key)) await insertLocks.get(key);
      let rel;
      const p = new Promise(r => { rel = r; });
      insertLocks.set(key, p);
      return () => { insertLocks.delete(key); rel(); };
    };
    let selectBarrierCount = 0;
    let releaseSelectBarrier;
    let selectBarrier = null;
    let commitsAttempted = 0;

    const resetBarrier = () => {
      selectBarrierCount = 0;
      selectBarrier = new Promise(resolve => { releaseSelectBarrier = resolve; });
    };
    resetBarrier();

    return {
      otps,
      users,
      resetBarrier,
      pool: {
        async getConnection() {
          let txOtps = new Map([...otps].map(([k, v]) => [k, { ...v }]));
          const heldReleases = [];
          const releaseAll = () => { while (heldReleases.length) heldReleases.pop()(); };
          return {
            async beginTransaction() {},
            async commit() {
              commitsAttempted++;
              if (failFirstCommit && commitsAttempted === 1) {
                throw Object.assign(new Error('Transient commit failure'), { code: 'ER_LOCK_DEADLOCK' });
              }
              otps.clear(); for (const [k, v] of txOtps) otps.set(k, v);
              releaseAll();
            },
            async rollback() {
              releaseAll();
            },
            release() {
              releaseAll();
            },
            async execute(sql, vals = []) {
              const q = sql.replace(/\s+/g, ' ').trim();
              if (q.startsWith('SELECT sent_count')) {
                const row = otps.get(vals[0]);
                // Synchronize 2 initial concurrent selects (modeling TiDB non-gap-locking point-get on absent row)
                if (!row && selectBarrier) {
                  selectBarrierCount++;
                  if (selectBarrierCount === 2) releaseSelectBarrier();
                  await Promise.race([selectBarrier, new Promise(r => setTimeout(r, 30))]);
                }
                return [row ? [{ ...row }] : []];
              }
              if (q.startsWith('SELECT display_name')) return [[users.get(vals[0])].filter(Boolean)];
              if (q.startsWith('INSERT INTO verification_otps')) {
                heldReleases.push(await acquireInsertLock(vals[0]));
                if (otps.has(vals[0])) {
                  throw Object.assign(new Error(`Duplicate entry '${vals[0]}'`), { code: 'ER_DUP_ENTRY', errno: 1062 });
                }
                txOtps.set(vals[0], {
                  email: vals[0], display_name: vals[1], otp_hash: vals[2], expires_at: vals[3],
                  attempts: 0, sent_count: vals[4], sent_window_started_at: vals[5], last_sent_at: vals[6]
                });
                return [{ affectedRows: 1 }];
              }
              return [{ affectedRows: 1 }];
            }
          };
        },
        async execute() { return [[]]; }
      }
    };
  };

  // 1. Concurrent initial sign-in requests yield [200, 429] and send only 1 email on registered AND unknown emails
  const db1 = makeNonGapPool();
  const app1 = express(); app1.use(express.json());
  app1.use('/api/auth', createAuthRouter({ database: db1.pool, collegeDomains: ['college.test'] }));
  const srv1 = createServer(app1); await new Promise(r => srv1.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => srv1.close(r)); srv1.closeAllConnections(); });
  const url1 = `http://127.0.0.1:${srv1.address().port}/api/auth/request-otp`;

  const sentBeforeReg = otpsSent.length;
  const [regA, regB] = await Promise.all([
    fetch(url1, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'active@college.test', mode: 'signin' }) }),
    fetch(url1, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'active@college.test', mode: 'signin' }) })
  ]);
  assert.deepEqual([regA.status, regB.status].sort((a, b) => a - b), [200, 429]);
  assert.equal(otpsSent.length - sentBeforeReg, 1);

  db1.resetBarrier();
  const [unkA, unkB] = await Promise.all([
    fetch(url1, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'unknown@college.test', mode: 'signin' }) }),
    fetch(url1, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'unknown@college.test', mode: 'signin' }) })
  ]);
  assert.deepEqual([unkA.status, unkB.status].sort((a, b) => a - b), [200, 429]);

  // 2. Same [200, 429] + single email guarantees apply to concurrent initial register requests
  db1.resetBarrier();
  const sentBeforeSignUp = otpsSent.length;
  const [upA, upB] = await Promise.all([
    fetch(url1, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'new@college.test', displayName: 'New User', adultAttested: true }) }),
    fetch(url1, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'new@college.test', displayName: 'New User', adultAttested: true }) })
  ]);
  assert.deepEqual([upA.status, upB.status].sort((a, b) => a - b), [200, 429]);
  assert.equal(otpsSent.length - sentBeforeSignUp, 1);

  // 3. Transient commit failure allows clean retry without leaving broken state
  const dbRetry = makeNonGapPool({ failFirstCommit: true });
  const app2 = express(); app2.use(express.json());
  app2.use('/api/auth', createAuthRouter({ database: dbRetry.pool, collegeDomains: ['college.test'] }));
  const srv2 = createServer(app2); await new Promise(r => srv2.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => srv2.close(r)); srv2.closeAllConnections(); });
  const url2 = `http://127.0.0.1:${srv2.address().port}/api/auth/request-otp`;

  // Serial retry: first commit fails 500 -> immediate retry succeeds 200 and leaves verification_otps valid
  const firstFail = await fetch(url2, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'active@college.test', mode: 'signin' })
  });
  assert.equal(firstFail.status, 500);
  assert.equal(dbRetry.otps.size, 0);
  const retryOk = await fetch(url2, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'active@college.test', mode: 'signin' })
  });
  assert.equal(retryOk.status, 200);
  assert.ok(dbRetry.otps.get('active@college.test')?.otp_hash);
  assert.equal(
    dbRetry.otps.get('active@college.test').otp_hash,
    otpHash('active@college.test', otpsSent.at(-1).code, config.otpHmacKey)
  );

  // 4. Concurrent commit-failure race: rolled-back first tx releases PK lock so concurrent second tx commits cleanly
  const dbConcurrentFail = makeNonGapPool({ failFirstCommit: true });
  const app3 = express(); app3.use(express.json());
  app3.use('/api/auth', createAuthRouter({ database: dbConcurrentFail.pool, collegeDomains: ['college.test'] }));
  const srv3 = createServer(app3); await new Promise(r => srv3.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => srv3.close(r)); srv3.closeAllConnections(); });
  const url3 = `http://127.0.0.1:${srv3.address().port}/api/auth/request-otp`;

  const sentBeforeConcFail = otpsSent.length;
  const [cFail, cWin] = await Promise.all([
    fetch(url3, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'active@college.test', mode: 'signin' }) }),
    fetch(url3, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'active@college.test', mode: 'signin' }) })
  ]);
  assert.deepEqual([cFail.status, cWin.status].sort((a, b) => a - b), [200, 500]);
  assert.equal(otpsSent.length - sentBeforeConcFail, 1);
});
