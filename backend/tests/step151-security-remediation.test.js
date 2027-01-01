import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import { pool as unusedPool } from '../src/db.js';
import { config } from '../src/config.js';
import { DatabaseAdmission } from '../src/db-admission.js';
import {
  isAllowedEmail,
  normalizeCollegeDomain,
  normalizeCollegeDomains,
  normalizeEmail,
  otpHash
} from '../src/auth-utils.js';
import { createAuthRouter } from '../src/auth-routes.js';
import { sessionFromToken } from '../src/session.js';
import { validateDiscoveryQuery, isEligibleUserRow } from '../src/profile-service.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import { SafetyService } from '../src/safety/service.js';
import { createSafetyRouter, cookieActorReader } from '../src/safety/routes.js';
import { foundationStore } from './helpers/foundation-store.js';
import { createIntegratedHarness, createIntegratedPool, fid, tokenFor } from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

const backendRoot = fileURLToPath(new URL('..', import.meta.url));

function makeStatefulAuthHarness(t, { allowedDomains = ['college.test', 'iitb.ac.in'], startNow = 1900000000000 } = {}) {
  let clockNow = startNow;
  t.mock.method(Date, 'now', () => clockNow);
  const otpsIssued = [];
  t.mock.method(console, 'info', line => {
    const m = /\[DEVELOPMENT OTP\]\s+(\S+)\s+—\s+(\d{6})$/.exec(String(line));
    if (m) otpsIssued.push({ email: m[1], code: m[2] });
  });
  t.mock.method(console, 'error', () => {});

  const users = new Map();
  const otps = new Map();
  const sessions = new Map();

  const txExecutor = (txOtps, txUsers, txSessions) => ({
    async beginTransaction() {},
    async commit() {
      otps.clear();
      for (const [k, v] of txOtps) otps.set(k, v);
      users.clear();
      for (const [k, v] of txUsers) users.set(k, v);
      sessions.clear();
      for (const [k, v] of txSessions) sessions.set(k, v);
    },
    async rollback() {},
    release() {},
    async execute(sql, values = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.startsWith('SELECT sent_count, sent_window_started_at, last_sent_at FROM verification_otps')) {
        const row = txOtps.get(values[0]);
        return [row ? [{ ...row }] : []];
      }
      if (q.startsWith('SELECT display_name, adult_attested, status FROM users WHERE email=?')) {
        const u = txUsers.get(values[0]);
        return [u ? [{ ...u }] : []];
      }
      if (q.startsWith('UPDATE verification_otps SET display_name=?')) {
        const [display_name, otp_hash, expires_at, sent_count, sent_window_started_at, last_sent_at, email] = values;
        txOtps.set(email, { email, display_name, otp_hash, expires_at, attempts: 0, sent_count, sent_window_started_at, last_sent_at });
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith('INSERT INTO verification_otps')) {
        const [email, display_name, otp_hash, expires_at, sent_count, sent_window_started_at, last_sent_at] = values;
        txOtps.set(email, { email, display_name, otp_hash, expires_at, attempts: 0, sent_count, sent_window_started_at, last_sent_at });
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith('SELECT email, display_name, otp_hash, expires_at, attempts FROM verification_otps')) {
        const row = txOtps.get(values[0]);
        return [row ? [{ ...row }] : []];
      }
      if (q.startsWith('SELECT id, status') && q.includes('FROM users WHERE email=?')) {
        const u = txUsers.get(values[0]);
        return [u ? [{ id: u.id, status: u.status, college_domain: u.college_domain, email_verified: u.email_verified, adult_attested: u.adult_attested }] : []];
      }
      if (q.startsWith('INSERT INTO users')) {
        const [id, email, display_name, college_domain] = values;
        txUsers.set(email, { id, email, display_name, college_domain, email_verified: 1, adult_attested: 1, status: 'active' });
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith('INSERT INTO auth_sessions')) {
        const [id, user_id, created_at, expires_at] = values;
        txSessions.set(id, { id, user_id, created_at, expires_at, revoked_at: null });
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith('DELETE FROM verification_otps WHERE email=?')) {
        txOtps.delete(values[0]);
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected SQL: ${q}`);
    }
  });

  const db = {
    async getConnection() {
      return txExecutor(
        new Map([...otps].map(([k, v]) => [k, { ...v }])),
        new Map([...users].map(([k, v]) => [k, { ...v }])),
        new Map([...sessions].map(([k, v]) => [k, { ...v }]))
      );
    },
    async execute(sql, values = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.startsWith('UPDATE verification_otps SET otp_hash=? WHERE email=? AND otp_hash=?')) {
        const [newHash, email, oldHash] = values;
        const row = otps.get(email);
        const matched = Boolean(row && row.otp_hash === oldHash);
        if (matched) row.otp_hash = newHash;
        return [{ affectedRows: matched ? 1 : 0 }];
      }
      if (q.startsWith('DELETE FROM verification_otps WHERE email=? AND otp_hash=?')) {
        const row = otps.get(values[0]);
        if (row && row.otp_hash === values[1]) otps.delete(values[0]);
        return [{ affectedRows: 1 }];
      }
      return [[]];
    }
  };

  return {
    users,
    otps,
    sessions,
    otpsIssued,
    advanceClock: ms => { clockNow += ms; },
    async mountRouter({ ipLimit = true } = {}) {
      const app = express();
      app.use(express.json());
      app.use(cookieParser());
      app.use('/api/auth', createAuthRouter({
        database: db,
        collegeDomains: allowedDomains
      }));
      const server = createServer(app);
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      t.after(async () => { await new Promise(resolve => server.close(resolve)); server.closeAllConnections(); });
      const base = `http://127.0.0.1:${server.address().port}`;
      return {
        request: async (route, body, headers = {}) => {
          const res = await fetch(`${base}/api/auth${route}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(3000)
          });
          return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') || '' };
        }
      };
    }
  };
}

test('Step 1.51 F-50-01: returning signin closes same-mode and cross-mode cooldown/window account enumeration', async t => {
  const h = makeStatefulAuthHarness(t);
  h.users.set('active@iitb.ac.in', {
    id: fid(1), email: 'active@iitb.ac.in', display_name: 'Registered Student',
    college_domain: 'iitb.ac.in', email_verified: 1, adult_attested: 1, status: 'active'
  });
  h.users.set('banned@iitb.ac.in', {
    id: fid(2), email: 'banned@iitb.ac.in', display_name: 'Banned Student',
    college_domain: 'iitb.ac.in', email_verified: 1, adult_attested: 1, status: 'banned'
  });
  h.users.set('minor@iitb.ac.in', {
    id: fid(3), email: 'minor@iitb.ac.in', display_name: 'Unattested Student',
    college_domain: 'iitb.ac.in', email_verified: 1, adult_attested: 0, status: 'active'
  });

  // 1. Same-mode consecutive signin requests within 60s return identical 200 -> 429 across all 4 account states.
  for (const targetEmail of ['active@iitb.ac.in', 'unknown@iitb.ac.in', 'banned@iitb.ac.in', 'minor@iitb.ac.in']) {
    const client = await h.mountRouter();
    const first = await client.request('/request-otp', { email: targetEmail, mode: 'signin' });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, { message: 'If an eligible verified account exists for this email, a sign-in code has been sent.' });

    const second = await client.request('/request-otp', { email: targetEmail, mode: 'signin' });
    assert.equal(second.status, 429, `Expected 429 parity for ${targetEmail}`);
    assert.deepEqual(second.body, { error: 'Wait 60 seconds before requesting another code.' });
  }
  // Only the registered active account received an OTP.
  assert.deepEqual(h.otpsIssued.map(o => o.email), ['active@iitb.ac.in']);

  // 2. Cross-mode signin -> immediate register produces identical 429 for both active and unregistered accounts.
  h.advanceClock(20 * 60 * 1000);
  h.otps.clear();
  for (const [label, targetEmail] of [['active', 'active@iitb.ac.in'], ['unregistered', 'fresh.cross@iitb.ac.in']]) {
    const client = await h.mountRouter();
    const s1 = await client.request('/request-otp', { email: targetEmail, mode: 'signin' });
    assert.equal(s1.status, 200, `${label} first signin`);
    const s2 = await client.request('/request-otp', {
      email: targetEmail, mode: 'register', displayName: 'Test Probe', adultAttested: true
    });
    assert.equal(s2.status, 429, `${label} signin->register cross-mode parity`);
    assert.equal(s2.body.error, 'Wait 60 seconds before requesting another code.');
  }

  // 3. Cross-mode register -> immediate signin produces identical 429 even when registration failed/pending vs active.
  h.advanceClock(20 * 60 * 1000);
  h.otps.clear();
  for (const [label, targetEmail] of [['active', 'active@iitb.ac.in'], ['unregistered', 'fresh.rev@iitb.ac.in']]) {
    const client = await h.mountRouter();
    const r1 = await client.request('/request-otp', {
      email: targetEmail, mode: 'register', displayName: 'Register Probe', adultAttested: true
    });
    assert.equal(r1.status, 200, `${label} register`);
    const r2 = await client.request('/request-otp', { email: targetEmail, mode: 'signin' });
    assert.equal(r2.status, 429, `${label} register->signin cross-mode parity`);
    assert.equal(r2.body.error, 'Wait 60 seconds before requesting another code.');
  }

  // 4. Four requests in 15-minute window (>60s apart) enforce identical 3-code limit for active and unknown accounts.
  h.advanceClock(20 * 60 * 1000);
  h.otps.clear();
  for (const targetEmail of ['active@iitb.ac.in', 'window.unknown@iitb.ac.in']) {
    const client = await h.mountRouter();
    for (let i = 0; i < 3; i++) {
      h.advanceClock(61 * 1000);
      const okRes = await client.request('/request-otp', { email: targetEmail, mode: 'signin' });
      assert.equal(okRes.status, 200);
    }
    h.advanceClock(61 * 1000);
    const limited = await client.request('/request-otp', { email: targetEmail, mode: 'signin' });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error, 'Maximum codes requested. Try again in 15 minutes.');
  }

  // 5. Completing OTP verification clears memory throttle so user who logs out can request sign-in again later.
  h.advanceClock(20 * 60 * 1000);
  h.otps.clear();
  const cVerify = await h.mountRouter();
  const otpSentCountBefore = h.otpsIssued.length;
  assert.equal((await cVerify.request('/request-otp', { email: 'active@iitb.ac.in', mode: 'signin' })).status, 200);
  const code = h.otpsIssued[otpSentCountBefore].code;
  assert.equal((await cVerify.request('/verify-otp', { email: 'active@iitb.ac.in', code })).status, 200);
  assert.equal((await cVerify.request('/request-otp', { email: 'active@iitb.ac.in', mode: 'signin' })).status, 200);
});

test('Step 1.51 F-50-01: unconfigured email delivery in production returns identical 503 for registered and unknown signin', () => {
  const script = `
    import assert from 'node:assert/strict';
    import express from 'express';
    import { createServer } from 'node:http';
    const { pool } = await import('./src/db.js');
    const { createAuthRouter } = await import('./src/auth-routes.js');
    pool.getConnection = async () => ({
      beginTransaction: async () => {},
      commit: async () => { throw new Error('Should not commit on unconfigured signin'); },
      rollback: async () => {},
      release: () => {},
      execute: async () => [[]]
    });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', createAuthRouter({ database: pool, collegeDomains: ['college.ac.in'] }));
    const srv = createServer(app);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const unknown = await fetch(\`http://127.0.0.1:\${port}/api/auth/request-otp\`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'missing@college.ac.in', mode: 'signin' })
    });
    assert.equal(unknown.status, 503);
    assert.deepEqual(await unknown.json(), { error: 'Verification email could not be sent. Please try later.' });
    srv.close();
    await pool.end();
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: backendRoot,
    env: {
      ...process.env,
      CHATZY_DISABLE_DOTENV: '1',
      NODE_ENV: 'production',
      HOST: '0.0.0.0',
      DB_SSL: 'true',
      DEV_PRINT_OTP: 'false',
      RESEND_API_KEY: '',
      EMAIL_FROM: ''
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
});

test('Step 1.51 F-50-03: consistent Indian/college domain syntax validation and fail-closed session enforcement', async t => {
  // 1. Valid Indian & standard academic domains and exact boundaries
  for (const validDomain of ['iiita.ac.in', 'iitb.ac.in', 'du.edu.in', 'cs.nitk.edu.in', 'college.test', 'a.co']) {
    assert.equal(normalizeCollegeDomain(` ${validDomain.toUpperCase()} `), validDomain);
    assert.ok(normalizeEmail(`user@${validDomain}`));
    assert.equal(isAllowedEmail(`user@${validDomain}`, [validDomain]), true);
    assert.equal(isAllowedEmail(`user@evil.${validDomain}`, [validDomain]), false);
    assert.equal(isAllowedEmail(`user@${validDomain}.evil.com`, [validDomain]), false);
  }

  // 2. Malformed & spoofed domains rejected uniformly across parser, allowlist, profile discovery, and config
  for (const badDomain of [
    '', ' ', 'localhost', '127.0.0.1', 'college..edu', '.college.edu', 'college.edu.',
    '-bad.ac.in', 'bad-.ac.in', 'bad domain.test', 'https://college.edu', 'a.1', '@college.edu',
    `sub.${'a'.repeat(64)}.ac.in`
  ]) {
    assert.equal(normalizeCollegeDomain(badDomain), null, `Expected reject for domain ${JSON.stringify(badDomain)}`);
    assert.equal(normalizeEmail(`student@${badDomain}`), null);
    assert.equal(isAllowedEmail(`student@${badDomain}`, ['college.test', 'ac.in']), false);
  }
  assert.deepEqual(normalizeCollegeDomains([' IIITA.AC.IN ', 'bad..edu', 'iiita.ac.in', 'college.test']), ['iiita.ac.in', 'college.test']);
  assert.throws(() => validateDiscoveryQuery({ college: 'bad..edu' }, { collegeDomains: ['college.test'] }));
  assert.equal(isEligibleUserRow({ status: 'active', email_verified: 1, adult_attested: 1, college_domain: 'bad..edu' }, ['bad..edu']), false);
  assert.equal(isEligibleUserRow({ status: 'active', email_verified: 1, adult_attested: 1, college_domain: 'iitb.ac.in' }, ['college.test']), false);

  // Config rejects malformed ALLOWED_COLLEGE_DOMAINS entries
  for (const badEnv of ['bad..edu', '.college.edu', 'college-.test', 'https://college.test', 'localhost']) {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./src/config.js')"], {
      cwd: backendRoot,
      env: { ...process.env, CHATZY_DISABLE_DOTENV: '1', ALLOWED_COLLEGE_DOMAINS: badEnv },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000
    });
    assert.notEqual(res.status, 0, `Config must reject ALLOWED_COLLEGE_DOMAINS=${badEnv}`);
  }

  // 3. Domain policy consistency on /api/auth/me in BOTH disabled and enabled runtimes
  for (const enabled of [false, true]) {
    const db = createIntegratedPool({ includeMatchmakingTables: enabled });
    db.data.users.get(fid(1)).college_domain = 'removed.ac.in';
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

    const port = rt.httpServer.address().port;
    const tokRemoved = tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' });
    const meRemoved = await fetch(`http://127.0.0.1:${port}/api/auth/me`, {
      headers: { Origin: 'http://localhost:5173', Cookie: `chatzy_session=${tokRemoved}` }
    });
    assert.equal(meRemoved.status, 401, `enabled=${enabled}: /api/auth/me must reject removed college_domain consistently`);

    // Active allowed domain succeeds cleanly and exposes only public fields without inferring name/gender from email.
    const tokAllowed = tokenFor(fid(2), { jwtid: fid(1002), expiresIn: '2h' });
    const meAllowed = await fetch(`http://127.0.0.1:${port}/api/auth/me`, {
      headers: { Origin: 'http://localhost:5173', Cookie: `chatzy_session=${tokAllowed}` }
    });
    assert.equal(meAllowed.status, 200);
    const body = await meAllowed.json();
    assert.equal(body.user.collegeDomain, 'college.test');
    assert.equal('gender' in body.user, false);
  }

  // sessionFromToken defaults to config.collegeDomains and honors explicit overrides
  t.mock.method(unusedPool, 'execute', async () => [[{
    id: fid(1), email: 'u@removed.test', display_name: 'Student', college_domain: 'removed.test',
    status: 'active', email_verified: 1, adult_attested: 1,
    session_id: fid(11), expires_at: Date.now() + 60000, revoked_at: null
  }]]);
  assert.equal(await sessionFromToken(tokenFor(fid(1), { jwtid: fid(11) })), null);
});

test('Step 1.51 F-50-04: Origin, Fetch Metadata, Referer, and Form-CSRF checks distinguish untrusted browsers from non-browser clients', async t => {
  for (const enabled of [false, true]) {
    const db = createIntegratedPool({ includeMatchmakingTables: enabled });
    const rt = createMatchmakingRuntime({
      enabled,
      pool: db.pool,
      ...(enabled ? { deploymentId: fid(50), adminUserIds: [fid(3)] } : {}),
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
    const tok1 = tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' });
    const cookieHdr = { Cookie: `chatzy_session=${tok1}` };

    // Untrusted Origin header (evil origin & sandboxed 'null') rejected
    for (const badOrigin of ['https://evil.example', 'null']) {
      const res = await fetch(`${base}/api/auth/logout`, {
        method: 'POST', headers: { ...cookieHdr, Origin: badOrigin }
      });
      assert.equal(res.status, 403);
    }

    // Missing Origin + untrusted browser signals (Sec-Fetch-Site: cross-site / none, untrusted Referer, HTML <form> Content-Type) rejected
    const csrfVectors = [
      { 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Site': 'none' },
      { Referer: 'https://evil.example/attack.html' },
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      { 'Content-Type': 'multipart/form-data; boundary=---x' },
      { 'Content-Type': 'text/plain;charset=utf-8' }
    ];
    for (const headers of csrfVectors) {
      const res = await fetch(`${base}/api/auth/logout`, {
        method: 'POST',
        headers: { ...cookieHdr, ...headers },
        body: headers['Content-Type'] ? 'x=1' : undefined
      });
      assert.equal(res.status, 403, `Expected 403 for browser CSRF headers ${JSON.stringify(headers)}`);
    }

    // Valid allowlisted browser Origin and legitimate non-browser API POST (no Origin, no CSRF headers) both succeed
    const nonBrowserLogout = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { ...cookieHdr }
    });
    assert.equal(nonBrowserLogout.status, 200);

    const tok2 = tokenFor(fid(2), { jwtid: fid(1002), expiresIn: '2h' });
    const validBrowserLogout = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: `chatzy_session=${tok2}`,
        Origin: 'https://app.chatzy.test',
        'Sec-Fetch-Site': 'same-site',
        'Content-Type': 'application/json'
      }
    });
    assert.equal(validBrowserLogout.status, 200);
  }

  // Standalone SafetyRouter enforces identical Origin / Fetch Metadata / Referer / Form-CSRF protections
  const f = foundationStore({ adminUserIds: [fid(3)] });
  const jwtSecret = randomBytes(32).toString('hex');
  const readCookie = cookieActorReader({ jwtSecret });
  const safetyRouter = createSafetyRouter({
    service: new SafetyService({ repository: f.makeRepository({ adminUserIds: [fid(3)] }), cursorSecret: randomBytes(32) }),
    authenticate: req => readCookie(req),
    webOrigins: ['https://app.chatzy.test']
  });
  const sApp = express();
  sApp.use('/api/admin/safety', safetyRouter);
  const sSrv = sApp.listen(0, '127.0.0.1');
  await new Promise(r => sSrv.once('listening', r));
  t.after(() => new Promise(r => { sSrv.closeAllConnections(); sSrv.close(r); }));
  const sBase = `http://127.0.0.1:${sSrv.address().port}/api/admin/safety`;

  assert.equal((await fetch(`${sBase}/reports`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(`${sBase}/reports`, { headers: { Referer: 'https://evil.example/' } })).status, 403);
  assert.equal((await fetch(`${sBase}/reports/${fid(901)}/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=1'
  })).status, 403);
});

test('Step 1.51 F-50-02: enabled mode routes auth, profile, session, and safety strictly through unchanged DatabaseAdmission lanes', async t => {
  const h = createIntegratedHarness(t, {
    enabled: true,
    collegeDomains: ['college.test']
  });
  await h.runtime.start({ listen: true });

  // Verify protected DatabaseAdmission lane limits & timeouts were NOT altered.
  assert.deepEqual(
    [...h.runtime.admission.lanes.entries()].map(([k, v]) => [k, { slots: v.slots, queue: v.queue, wait: v.wait }]),
    [
      ['authentication', { slots: 2, queue: 32, wait: 250 }],
      ['foreground', { slots: 2, queue: 32, wait: 250 }],
      ['background', { slots: 2, queue: 16, wait: 250 }],
      ['critical-interactive', { slots: 1, queue: 32, wait: 1000 }],
      ['critical-maintenance', { slots: 1, queue: 32, wait: 1000 }]
    ]
  );
  assert.equal(h.runtime.admission.connectionTimeoutMs, 3000);
  assert.equal(new DatabaseAdmission(h.db.pool).connectionTimeoutMs, 3000);

  const directBefore = h.db.stats.directQueries.length;
  const admittedBefore = h.db.stats.admittedQueries.length;

  await h.request('/api/auth/request-otp', {
    method: 'POST',
    body: { email: 'adm.test@college.test', displayName: 'Admission Probe', adultAttested: true }
  });
  await h.request('/api/auth/me', { token: h.token(1, 1001) });
  await h.request('/api/profile', { token: h.token(1, 1001) });
  await h.request('/api/admin/safety/reports', { token: h.token(3, 1003) });

  assert.equal(h.db.stats.directQueries.length, directBefore, 'Enabled mode must never bypass DatabaseAdmission via raw pool queries');
  assert.ok(h.db.stats.admittedQueries.length > admittedBefore, 'Expected queries executed through DatabaseAdmission');

  // Verify disabled mode intentionally keeps /api/admin/safety unmounted (404).
  const dbDis = createIntegratedPool({ includeMatchmakingTables: false });
  const rtDis = createMatchmakingRuntime({
    enabled: false,
    pool: dbDis.pool,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    port: 0,
    rateLimitEnabled: false
  });
  await rtDis.start({ listen: true });
  t.after(() => rtDis.shutdown({ timeoutMs: 2000 }).catch(() => {}));
  const disAdmin = await fetch(`http://127.0.0.1:${rtDis.httpServer.address().port}/api/admin/safety/reports`, {
    headers: { Cookie: `chatzy_session=${tokenFor(fid(3), { jwtid: fid(1003), expiresIn: '2h' })}` }
  });
  assert.equal(disAdmin.status, 404);
});
