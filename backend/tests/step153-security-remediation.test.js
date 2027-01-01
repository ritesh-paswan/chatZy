import './helpers/unit-env.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import { config } from '../src/config.js';
import { pool as unusedPool } from '../src/db.js';
import { otpHash } from '../src/auth-utils.js';
import { createAuthRouter } from '../src/auth-routes.js';
import { createProfileRouter } from '../src/profile-routes.js';
import { MatchmakingRepository } from '../src/matchmaking/repository.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import { foundationStore } from './helpers/foundation-store.js';
import { createIntegratedPool, fid, tokenFor } from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

const backendRoot = fileURLToPath(new URL('..', import.meta.url));

function makeDb({ nowRef, failCommit = false, failWrite = false } = {}) {
  const users = new Map();
  const otps = new Map();
  const sessions = new Map();

  const txExecutor = (txOtps, txUsers, txSessions) => ({
    async beginTransaction() {},
    async commit() {
      if (failCommit) {
        const err = new Error('Simulated commit failure');
        err.code = 'ER_LOCK_DEADLOCK';
        throw err;
      }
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
        if (failWrite) {
          const err = new Error('Simulated update failure');
          err.code = 'ER_LOCK_WAIT_TIMEOUT';
          throw err;
        }
        const [display_name, otp_hash, expires_at, sent_count, sent_window_started_at, last_sent_at, email] = values;
        txOtps.set(email, { email, display_name, otp_hash, expires_at, attempts: 0, sent_count, sent_window_started_at, last_sent_at });
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith('INSERT INTO verification_otps')) {
        if (failWrite) {
          const err = new Error('Simulated insert failure');
          err.code = 'ER_LOCK_WAIT_TIMEOUT';
          throw err;
        }
        const [email, display_name, otp_hash, expires_at, sent_count, sent_window_started_at, last_sent_at] = values;
        txOtps.set(email, { email, display_name, otp_hash, expires_at, attempts: 0, sent_count, sent_window_started_at, last_sent_at });
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith('SELECT email, display_name, otp_hash, expires_at, attempts FROM verification_otps')) {
        const row = txOtps.get(values[0]);
        return [row ? [{ ...row }] : []];
      }
      if (q.startsWith('UPDATE verification_otps SET attempts=attempts+1 WHERE email=?')) {
        const row = txOtps.get(values[0]);
        if (row) row.attempts += 1;
        return [{ affectedRows: row ? 1 : 0 }];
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
      throw new Error(`Unexpected SQL: ${q} (now=${nowRef ? nowRef() : 0})`);
    }
  });

  const pool = {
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

  return { users, otps, sessions, pool };
}

test('Step 1.53 F-52-01: runtime Resend 4xx/5xx failures return uniform 200 for signin, invalidate unsent OTPs, and preserve cooldowns', () => {
  const script = `
    import assert from 'node:assert/strict';
    import express from 'express';
    import { createServer } from 'node:http';
    const { config } = await import('./src/config.js');
    const { otpHash } = await import('./src/auth-utils.js');
    const { pool } = await import('./src/db.js');
    const { createAuthRouter } = await import('./src/auth-routes.js');

    const errorLogs = [];
    console.error = (...args) => { errorLogs.push(args.map(String).join(' ')); };

    let mockResendStatus = 422;
    let lastInterceptedOtp = null;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('https://api.resend.com/')) {
        const payload = JSON.parse(String(init?.body || '{}'));
        const m = /(\\d{6})/.exec(String(payload.text || ''));
        if (m) lastInterceptedOtp = m[1];
        return new Response(JSON.stringify({ message: 'Mock Resend failure' }), {
          status: mockResendStatus,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return realFetch(url, init);
    };

    const otps = new Map();
    const users = new Map([
      ['registered@college.ac.in', { id: '00000000-0000-4000-8000-000000000001', email: 'registered@college.ac.in', display_name: 'Reg Student', adult_attested: 1, status: 'active' }]
    ]);

    const mockPool = {
      async getConnection() {
        const txOtps = new Map([...otps].map(([k, v]) => [k, { ...v }]));
        return {
          async beginTransaction() {},
          async commit() { otps.clear(); for (const [k, v] of txOtps) otps.set(k, v); },
          async rollback() {},
          release() {},
          async execute(sql, vals = []) {
            const q = sql.replace(/\\s+/g, ' ').trim();
            if (q.startsWith('SELECT sent_count')) return [[txOtps.get(vals[0])].filter(Boolean)];
            if (q.startsWith('SELECT display_name')) return [[users.get(vals[0])].filter(Boolean)];
            if (q.startsWith('UPDATE verification_otps SET display_name=?')) {
              txOtps.set(vals[6], { email: vals[6], display_name: vals[0], otp_hash: vals[1], expires_at: vals[2], attempts: 0, sent_count: vals[3], sent_window_started_at: vals[4], last_sent_at: vals[5] });
              return [{ affectedRows: 1 }];
            }
            if (q.startsWith('INSERT INTO verification_otps')) {
              txOtps.set(vals[0], { email: vals[0], display_name: vals[1], otp_hash: vals[2], expires_at: vals[3], attempts: 0, sent_count: vals[4], sent_window_started_at: vals[5], last_sent_at: vals[6] });
              return [{ affectedRows: 1 }];
            }
            if (q.startsWith('SELECT email, display_name, otp_hash')) return [[txOtps.get(vals[0])].filter(Boolean)];
            if (q.startsWith('UPDATE verification_otps SET attempts=attempts+1')) {
              const row = txOtps.get(vals[0]); if (row) row.attempts += 1; return [{ affectedRows: 1 }];
            }
            return [[]];
          }
        };
      },
      async execute(sql, vals = []) {
        const q = sql.replace(/\\s+/g, ' ').trim();
        if (q.startsWith('UPDATE verification_otps SET otp_hash=? WHERE email=? AND otp_hash=?')) {
          const row = otps.get(vals[1]);
          if (row && row.otp_hash === vals[2]) row.otp_hash = vals[0];
          return [{ affectedRows: 1 }];
        }
        if (q.startsWith('DELETE FROM verification_otps WHERE email=? AND otp_hash=?')) {
          const row = otps.get(vals[0]);
          if (row && row.otp_hash === vals[1]) otps.delete(vals[0]);
          return [{ affectedRows: 1 }];
        }
        return [[]];
      }
    };

    const app = express();
    app.use(express.json());
    app.use('/api/auth', createAuthRouter({ database: mockPool, collegeDomains: ['college.ac.in'] }));
    app.use('/api/auth-reg', createAuthRouter({ database: mockPool, collegeDomains: ['college.ac.in'] }));
    const srv = createServer(app);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const base = \`http://127.0.0.1:\${port}/api/auth\`;
    const baseReg = \`http://127.0.0.1:\${port}/api/auth-reg\`;

    // 1. Resend 422 on unknown vs active signin produces identical 200 payload
    const rUnknown = await fetch(\`\${base}/request-otp\`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'unknown@college.ac.in', mode: 'signin' })
    });
    const rActive422 = await fetch(\`\${base}/request-otp\`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'registered@college.ac.in', mode: 'signin' })
    });
    assert.equal(rUnknown.status, 200);
    assert.equal(rActive422.status, 200);
    assert.deepEqual(await rActive422.json(), await rUnknown.json());

    // 2. Unsent OTP was invalidated (even the generated 6-digit code cannot verify), while cooldown stays active
    assert.ok(lastInterceptedOtp);
    const savedRow = otps.get('registered@college.ac.in');
    assert.ok(savedRow);
    assert.notEqual(savedRow.otp_hash, otpHash('registered@college.ac.in', lastInterceptedOtp, config.otpHmacKey));
    const verifyFailedOtp = await fetch(\`\${base}/verify-otp\`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'registered@college.ac.in', code: lastInterceptedOtp })
    });
    assert.equal(verifyFailedOtp.status, 401);

    // Immediate retry hits 429 cooldown identically for both active (failed delivery) and unknown
    const cooldownActive = await fetch(\`\${base}/request-otp\`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'registered@college.ac.in', mode: 'signin' })
    });
    const cooldownUnknown = await fetch(\`\${base}/request-otp\`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'unknown@college.ac.in', mode: 'signin' })
    });
    assert.equal(cooldownActive.status, 429);
    assert.equal(cooldownUnknown.status, 429);

    // 3. Resend 502 on active signin (different email after clear) also returns neutral 200
    mockResendStatus = 502;
    otps.clear();
    const rActive502 = await fetch(\`\${base}/request-otp\`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'registered@college.ac.in', mode: 'signin' })
    });
    assert.equal(rActive502.status, 200);

    // 4. Register mode continues failing closed with 503 + row cleanup on Resend 502
    const rRegister502 = await fetch(\`\${baseReg}/request-otp\`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'newuser@college.ac.in', displayName: 'New User', adultAttested: true })
    });
    assert.equal(rRegister502.status, 503);
    assert.equal(otps.has('newuser@college.ac.in'), false);

    // 5. Logs must never leak OTP, recipient email, or Resend key
    const joinedLogs = errorLogs.join('\\n');
    assert.ok(!joinedLogs.includes(lastInterceptedOtp));
    assert.ok(!joinedLogs.includes('registered@college.ac.in'));
    assert.ok(!joinedLogs.includes('re_test_step153_dummy_key'));

    await new Promise(r => srv.close(r));
    srv.closeAllConnections();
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
      RESEND_API_KEY: 're_test_step153_dummy_key',
      EMAIL_FROM: 'ChatZy <no-reply@college.ac.in>'
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
});

test('Step 1.53 F-52-01: DB write/commit errors, restart cooldown/window persistence, and verify-otp sentinel parity', async t => {
  let clock = 1960000000000;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(console, 'info', () => {});
  t.mock.method(console, 'error', () => {});

  // 1. DB commit failure and write failure return identical 500 for registered and unknown signin
  for (const modeOpt of [{ failCommit: true }, { failWrite: true }]) {
    const db = makeDb({ nowRef: () => clock, ...modeOpt });
    db.users.set('active@iitb.ac.in', {
      id: fid(1), email: 'active@iitb.ac.in', display_name: 'Student A', adult_attested: 1, status: 'active'
    });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', createAuthRouter({ database: db.pool, collegeDomains: ['iitb.ac.in'] }));
    const srv = createServer(app);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    t.after(async () => { await new Promise(r => srv.close(r)); srv.closeAllConnections(); });
    const url = `http://127.0.0.1:${srv.address().port}/api/auth/request-otp`;

    const rActive = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'active@iitb.ac.in', mode: 'signin' }) });
    const rUnknown = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'unknown@iitb.ac.in', mode: 'signin' }) });
    assert.equal(rActive.status, 500);
    assert.equal(rUnknown.status, 500);
    assert.equal(db.otps.size, 0);
  }

  // 2. Restart / router recreation preserves cooldown and 3-per-15m window identically across all 4 account states
  const shared = makeDb({ nowRef: () => clock });
  shared.users.set('active@iitb.ac.in', { id: fid(1), email: 'active@iitb.ac.in', display_name: 'Active', adult_attested: 1, status: 'active' });
  shared.users.set('banned@iitb.ac.in', { id: fid(2), email: 'banned@iitb.ac.in', display_name: 'Banned', adult_attested: 1, status: 'banned' });
  shared.users.set('minor@iitb.ac.in', { id: fid(3), email: 'minor@iitb.ac.in', display_name: 'Minor', adult_attested: 0, status: 'active' });

  const bootRouter = async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', createAuthRouter({ database: shared.pool, collegeDomains: ['iitb.ac.in'] }));
    const srv = createServer(app);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    t.after(async () => { await new Promise(r => srv.close(r)); srv.closeAllConnections(); });
    return `http://127.0.0.1:${srv.address().port}/api/auth`;
  };

  const accounts = ['active@iitb.ac.in', 'unknown@iitb.ac.in', 'banned@iitb.ac.in', 'minor@iitb.ac.in'];
  const boot1 = await bootRouter();
  for (const email of accounts) {
    const res = await fetch(`${boot1}/request-otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, mode: 'signin' }) });
    assert.equal(res.status, 200);
  }

  // Simulated restart (+30s): brand-new router instance rejects immediate signin AND cross-mode register identically
  clock += 30 * 1000;
  const boot2Same = await bootRouter();
  for (const email of accounts) {
    const res = await fetch(`${boot2Same}/request-otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, mode: 'signin' }) });
    assert.equal(res.status, 429);
  }
  const boot2Cross = await bootRouter();
  for (const email of accounts) {
    const res = await fetch(`${boot2Cross}/request-otp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, mode: 'register', displayName: 'Retry', adultAttested: true })
    });
    assert.equal(res.status, 429);
  }

  // Verify wrong OTP immediately returns identical 401 across sentinel & active rows without auto-registering
  const bootVerify = await bootRouter();
  for (const email of accounts) {
    const vRes = await fetch(`${bootVerify}/verify-otp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, code: '000000' })
    });
    assert.equal(vRes.status, 401);
  }
  assert.equal(shared.users.has('unknown@iitb.ac.in'), false);

  // Across further restarts, 3-code window cap (4th -> 429) enforces uniformly for unknown & active
  for (const step of [2, 3]) {
    clock += 61 * 1000;
    const bootStep = await bootRouter();
    for (const email of ['active@iitb.ac.in', 'unknown@iitb.ac.in']) {
      const res = await fetch(`${bootStep}/request-otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, mode: 'signin' }) });
      assert.equal(res.status, 200, `step ${step} expected 200 for ${email}`);
    }
  }
  clock += 61 * 1000;
  const bootCap = await bootRouter();
  for (const email of ['active@iitb.ac.in', 'unknown@iitb.ac.in']) {
    const res = await fetch(`${bootCap}/request-otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, mode: 'signin' }) });
    assert.equal(res.status, 429);
  }
});

test('Step 1.53 F-52-02: mixed-case /API paths enforce form-Content-Type CSRF while preserving JSON API & Socket polling', async t => {
  for (const enabled of [false, true]) {
    const db = createIntegratedPool({ includeMatchmakingTables: enabled });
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
    const studentSessionId = fid(1001);
    const token = tokenFor(fid(1), { jwtid: studentSessionId });

    for (const pathVariant of ['/api/auth/logout', '/API/auth/logout', '/Api/Auth/Logout']) {
      for (const contentType of ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'text/plain']) {
        const res = await fetch(`http://127.0.0.1:${port}${pathVariant}`, {
          method: 'POST',
          headers: { Cookie: `chatzy_session=${token}`, 'Content-Type': contentType },
          body: 'x=1'
        });
        assert.equal(res.status, 403, `Expected 403 for ${pathVariant} (${contentType}, enabled=${enabled})`);
        assert.equal(db.data.sessions.get(studentSessionId).revoked_at, null);
      }
    }

    const putUpperProfile = await fetch(`http://127.0.0.1:${port}/API/profile`, {
      method: 'PUT',
      headers: { Cookie: `chatzy_session=${token}`, 'Content-Type': 'text/plain' },
      body: '{}'
    });
    assert.equal(putUpperProfile.status, 403);

    // Non-browser JSON POST without Origin succeeds and revokes session cleanly
    const apiJsonLogout = await fetch(`http://127.0.0.1:${port}/API/auth/logout`, {
      method: 'POST',
      headers: { Cookie: `chatzy_session=${token}`, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(apiJsonLogout.status, 200);
    assert.ok(db.data.sessions.get(studentSessionId).revoked_at !== null);

    // Socket.IO HTTP long-polling with text/plain remains functional
    const open = await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling`);
    const sid = JSON.parse((await open.text()).slice(1)).sid;
    const pollPost = await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling&sid=${sid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: '40'
    });
    assert.equal(pollPost.status, 200);
  }
});

test('Step 1.53 F-52-03: strict whitespace/malformed domain rejection & canonical normalization across runtime, repository, and profile router', async t => {
  const { data, pool } = foundationStore();
  for (const invalidDomains of [
    [' college.test '],
    ['college.test\t'],
    ['college.test\n'],
    ['college..test'],
    ['.college.test'],
    ['іitb.ac.in'],
    ['localhost'],
    [''],
    [123]
  ]) {
    assert.throws(
      () => new MatchmakingRepository({ pool, deploymentId: fid(99), collegeDomains: invalidDomains }),
      err => err?.code === 'FOUNDATION_CONFIGURATION_INVALID'
    );
    assert.throws(
      () => createProfileRouter({ database: pool, collegeDomains: invalidDomains }),
      Error
    );
    for (const enabled of [false, true]) {
      const db = createIntegratedPool({ includeMatchmakingTables: enabled });
      assert.throws(
        () => createMatchmakingRuntime({
          enabled,
          pool: db.pool,
          ...(enabled ? { deploymentId: fid(50), adminUserIds: [fid(3)] } : {}),
          webOrigins: ['http://localhost:5173'],
          collegeDomains: invalidDomains,
          jwtSecret: config.jwtSecret,
          otpHmacKey: config.otpHmacKey,
          port: 0
        }),
        err => err?.code === 'FOUNDATION_CONFIGURATION_INVALID'
      );
    }
  }
  assert.ok(data);

  // Mixed-case valid institutional domains normalize cleanly and stay consistent across auth, profile, safety, and repository
  for (const enabled of [false, true]) {
    const db = createIntegratedPool({ includeMatchmakingTables: enabled });
    db.data.users.get(fid(1)).college_domain = 'iitb.ac.in';
    db.data.users.get(fid(2)).college_domain = 'outside.ac.in';
    db.data.users.get(fid(3)).college_domain = 'nitw.edu.in';
    const wrapProfileSql = async (origExec, sql, values = []) => {
      const q = String(typeof sql === 'string' ? sql : sql.sql).replace(/\s+/g, ' ').trim();
      if (q.includes('FROM users WHERE id=? LIMIT 1')) {
        const u = db.data.users.get(values[0]);
        return [u ? [structuredClone(u)] : [], []];
      }
      if (q.includes('FROM student_profiles WHERE user_id=? LIMIT 1')) {
        return [[], []];
      }
      return origExec(sql, values);
    };
    const profilePool = {
      ...db.pool,
      async getConnection() {
        const conn = await db.pool.getConnection();
        const origConnExec = conn.execute.bind(conn);
        conn.execute = (sql, values = []) => wrapProfileSql(origConnExec, sql, values);
        return conn;
      },
      execute: (sql, values = []) => wrapProfileSql(db.pool.execute.bind(db.pool), sql, values)
    };

    const rt = createMatchmakingRuntime({
      enabled,
      pool: profilePool,
      ...(enabled ? { deploymentId: fid(50), adminUserIds: [fid(3)] } : {}),
      webOrigins: ['http://localhost:5173'],
      collegeDomains: ['COLLEGE.TEST', 'IITB.AC.IN', 'NITW.EDU.IN'],
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      port: 0,
      rateLimitEnabled: false
    });
    await rt.start({ listen: true });
    t.after(() => rt.shutdown({ timeoutMs: 2000 }).catch(() => {}));
    const port = rt.httpServer.address().port;
    const studentToken = tokenFor(fid(1), { jwtid: fid(1001) });
    const outsiderToken = tokenFor(fid(2), { jwtid: fid(1002) });
    const adminToken = tokenFor(fid(3), { jwtid: fid(1003) });

    const meRes = await fetch(`http://127.0.0.1:${port}/api/auth/me`, { headers: { Cookie: `chatzy_session=${studentToken}` } });
    assert.equal(meRes.status, 200);
    const profRes = await fetch(`http://127.0.0.1:${port}/api/profile`, { headers: { Cookie: `chatzy_session=${studentToken}` } });
    assert.equal(profRes.status, 200);
    assert.deepEqual((await profRes.json()).participatingColleges, ['college.test', 'iitb.ac.in', 'nitw.edu.in']);
    const outsideMe = await fetch(`http://127.0.0.1:${port}/api/auth/me`, { headers: { Cookie: `chatzy_session=${outsiderToken}` } });
    assert.equal(outsideMe.status, 401);
    const otpRes = await fetch(`http://127.0.0.1:${port}/api/auth/request-otp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@IITB.AC.IN', mode: 'register', displayName: 'IITB Student', adultAttested: true })
    });
    assert.equal(otpRes.status, 200);

    if (enabled) {
      assert.deepEqual([...rt.repository.domains], ['college.test', 'iitb.ac.in', 'nitw.edu.in']);
      const adminSafety = await fetch(`http://127.0.0.1:${port}/api/admin/safety/reports`, { headers: { Cookie: `chatzy_session=${adminToken}` } });
      assert.equal(adminSafety.status, 200);
      const tokenExpiresAt = db.data.sessions.get(fid(1001)).expires_at;
      assert.equal(await rt.repository.currentEligibility([
        { userId: fid(1), sessionId: fid(1001), tokenExpiresAt },
        { userId: fid(3), sessionId: fid(1003), tokenExpiresAt }
      ]), true);
      await assert.rejects(
        () => rt.repository.currentEligibility([{ userId: fid(2), sessionId: fid(1002), tokenExpiresAt }]),
        err => err?.code === 'ACCOUNT_INELIGIBLE'
      );
    }
  }
});
