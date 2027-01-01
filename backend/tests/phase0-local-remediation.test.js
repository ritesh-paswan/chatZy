import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config } from '../src/config.js';
import { pool as unusedPool } from '../src/db.js';
import { createServerLifecycle } from '../src/server-lifecycle.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';
import { createIntegratedPool, fid, tokenFor, clientIO, deferred } from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

const backendRoot = fileURLToPath(new URL('..', import.meta.url));
const serverEntry = fileURLToPath(new URL('../src/server.js', import.meta.url));
const unitEnvUrl = pathToFileURL(fileURLToPath(new URL('./helpers/unit-env.js', import.meta.url))).href;
const dbModuleUrl = pathToFileURL(fileURLToPath(new URL('../src/db.js', import.meta.url))).href;
const integratedHelperUrl = pathToFileURL(fileURLToPath(new URL('./helpers/integrated-runtime.js', import.meta.url))).href;

function runConfigProbe(overrides = {}) {
  const script = `
    const { config } = await import('./src/config.js');
    const { pool } = await import('./src/db.js');
    console.log(JSON.stringify({
      config,
      rawString: JSON.stringify(config)
    }));
    await pool.end();
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: backendRoot,
    env: { ...process.env, CHATZY_DISABLE_DOTENV: '1', ...overrides },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    data: res.status === 0 ? JSON.parse(res.stdout) : null
  };
}

function makeTempPreload(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-step23j-preload-'));
  const file = path.join(dir, 'preload.mjs');
  fs.writeFileSync(file, source, 'utf8');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return pathToFileURL(file).href;
}

function disabledDbPreload() {
  return `
    process.env.CHATZY_DISABLE_DOTENV = '1';
    const preserved = {
      PORT: process.env.PORT || '0',
      NODE_ENV: process.env.NODE_ENV,
      DB_SSL: process.env.DB_SSL,
      EMAIL_REQUIRED: process.env.EMAIL_REQUIRED,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      EMAIL_FROM: process.env.EMAIL_FROM,
      DEV_PRINT_OTP: process.env.DEV_PRINT_OTP
    };
    await import(${JSON.stringify(unitEnvUrl)});
    for (const [k, v] of Object.entries(preserved)) {
      if (v !== undefined) process.env[k] = v;
    }
    const { pool } = await import(${JSON.stringify(dbModuleUrl)});
    const { createIntegratedPool } = await import(${JSON.stringify(integratedHelperUrl)});
    const origEnd = pool.end.bind(pool);
    const db = createIntegratedPool({ includeMatchmakingTables: false });
    Object.assign(pool, db.pool, {
      async end() {
        await db.pool.end();
        return origEnd();
      }
    });
    process.on('message', msg => {
      if (msg === 'sigterm') {
        process.disconnect?.();
        process.emit('SIGTERM');
      }
    });
  `;
}

async function waitForListeningUrl(child) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for startup: ${stdout} ${stderr}`)), 6000);
    child.stdout.on('data', c => {
      stdout += c.toString();
      const m = /chatZy API listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolve({ url: m[1], stdout, getStdout: () => stdout });
      }
    });
    child.stderr.on('data', c => { stderr += c.toString(); });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}): ${stderr}`));
    });
  });
}

test('Phase 2: EMAIL_REQUIRED guard, emailDeliveryConfigured visibility, secret redaction, and /api/ready decoupling', async t => {
  const secretKey = 're_phase2_dummy_secret_value';
  const senderAddr = 'chatZy <noreply@send.example.test>';

  // 1. Default EMAIL_REQUIRED=false with missing email config: config accepts cleanly & reports non-secret false.
  const missingOpt = runConfigProbe({
    NODE_ENV: 'production',
    DB_SSL: 'true',
    RESEND_API_KEY: '',
    EMAIL_FROM: ''
  });
  assert.equal(missingOpt.status, 0, missingOpt.stderr);
  assert.equal(missingOpt.data.config.emailRequired, false);
  assert.equal(missingOpt.data.config.emailDeliveryConfigured, false);

  // 2. EMAIL_REQUIRED invalid boolean values reject cleanly.
  for (const badReq of ['1', 'yes', 'TRUE', '']) {
    const res = runConfigProbe({ EMAIL_REQUIRED: badReq });
    assert.notEqual(res.status, 0, `Expected invalid EMAIL_REQUIRED=${JSON.stringify(badReq)} rejection`);
  }

  // 3. EMAIL_REQUIRED=true fails closed on missing, placeholder, or invalid email configuration without leaking secrets.
  const invalidEmailConfigs = [
    { RESEND_API_KEY: '', EMAIL_FROM: '' },
    { RESEND_API_KEY: secretKey, EMAIL_FROM: 'chatZy <verify@your-verified-domain.com>' },
    { RESEND_API_KEY: 'bad key with space', EMAIL_FROM: senderAddr },
    { RESEND_API_KEY: secretKey, EMAIL_FROM: 'missing-at-sign.test' }
  ];
  for (const bad of invalidEmailConfigs) {
    const failed = runConfigProbe({
      NODE_ENV: 'production',
      DB_SSL: 'true',
      EMAIL_REQUIRED: 'true',
      ...bad
    });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /EMAIL_REQUIRED is true/);
    assert.equal(failed.stderr.includes(secretKey), false);
    assert.equal(failed.stderr.includes(senderAddr), false);
  }

  // Subprocess startup with EMAIL_REQUIRED=true & missing email config exits non-zero before listening.
  const failPreload = makeTempPreload(t, disabledDbPreload());
  const failChild = fork(serverEntry, [], {
    cwd: backendRoot,
    execArgv: ['--import', failPreload],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DB_SSL: 'true',
      HOST: '127.0.0.1',
      PORT: '0',
      EMAIL_REQUIRED: 'true',
      RESEND_API_KEY: '',
      EMAIL_FROM: ''
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  let failOut = '';
  let failErr = '';
  failChild.stdout.on('data', c => { failOut += c.toString(); });
  failChild.stderr.on('data', c => { failErr += c.toString(); });
  const [failCode] = await once(failChild, 'exit');
  assert.notEqual(failCode, 0);
  assert.equal(failOut.includes('chatZy API listening'), false);
  assert.match(failErr, /EMAIL_REQUIRED is true/);

  // 4. EMAIL_REQUIRED=false in server.js subprocess with missing email config still passes /api/ready=200 & logs non-secret false.
  const okMissingPreload = makeTempPreload(t, disabledDbPreload());
  const okMissingChild = fork(serverEntry, [], {
    cwd: backendRoot,
    execArgv: ['--import', okMissingPreload],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DB_SSL: 'true',
      HOST: '127.0.0.1',
      PORT: '0',
      EMAIL_REQUIRED: 'false',
      RESEND_API_KEY: '',
      EMAIL_FROM: ''
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  t.after(() => { if (okMissingChild.exitCode === null) okMissingChild.kill(); });
  let errMissing = '';
  okMissingChild.stderr.on('data', c => { errMissing += c.toString(); });
  const { url: missingUrl, getStdout: getMissingOut } = await waitForListeningUrl(okMissingChild);
  const readyMissing = await fetch(`${missingUrl}/api/ready`);
  assert.equal(readyMissing.status, 200);
  assert.deepEqual(await readyMissing.json(), { ok: true, ready: true, status: 'DISABLED' });
  const healthMissing = await fetch(`${missingUrl}/api/health`);
  assert.equal(healthMissing.status, 200);
  assert.deepEqual(await healthMissing.json(), { ok: true, service: 'chatzy-api' });
  // Without email creds configured, /request-otp returns clean 503 while readiness stays decoupled.
  const reqOtpMissing = await fetch(`${missingUrl}/api/auth/request-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'student@college.test', displayName: 'Student', adultAttested: true })
  });
  assert.equal(reqOtpMissing.status, 503);
  okMissingChild.send('sigterm');
  const [okMissingExit] = await once(okMissingChild, 'exit');
  assert.equal(okMissingExit, 0, errMissing);
  assert.match(getMissingOut(), /Email delivery configured: false/);
  assert.equal(errMissing.trim(), 'OTP delivery failed: EMAIL_NOT_CONFIGURED');

  // 5. Complete config with EMAIL_REQUIRED=true boots cleanly and never leaks secret key or sender in logs/HTTP responses.
  const okFullPreload = makeTempPreload(t, disabledDbPreload());
  const okFullChild = fork(serverEntry, [], {
    cwd: backendRoot,
    execArgv: ['--import', okFullPreload],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DB_SSL: 'true',
      HOST: '127.0.0.1',
      PORT: '0',
      EMAIL_REQUIRED: 'true',
      RESEND_API_KEY: secretKey,
      EMAIL_FROM: senderAddr
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  t.after(() => { if (okFullChild.exitCode === null) okFullChild.kill(); });
  let errFull = '';
  okFullChild.stderr.on('data', c => { errFull += c.toString(); });
  const { url: fullUrl, getStdout: getFullOut } = await waitForListeningUrl(okFullChild);
  const readyFull = await fetch(`${fullUrl}/api/ready`);
  assert.equal(readyFull.status, 200);
  const readyText = await readyFull.text();
  const healthText = await (await fetch(`${fullUrl}/api/health`)).text();
  okFullChild.send('sigterm');
  const [okFullExit] = await once(okFullChild, 'exit');
  assert.equal(okFullExit, 0, errFull);
  assert.match(getFullOut(), /Email delivery configured: true/);
  for (const leakSurface of [getFullOut(), errFull, readyText, healthText]) {
    assert.equal(leakSurface.includes(secretKey), false);
    assert.equal(leakSurface.includes(senderAddr), false);
    assert.equal(leakSurface.includes('noreply@send.example.test'), false);
  }

  // serverLifecycle.state() exposes non-secret email status flags.
  const db = createIntegratedPool({ includeMatchmakingTables: false });
  const lc = createServerLifecycle({
    config: { ...config, emailRequired: true, emailDeliveryConfigured: true, port: 0 },
    pool: db.pool,
    signals: [],
    exitOnFailure: false,
    logger: { info: () => {}, error: () => {} },
    createRuntime: createMatchmakingRuntime
  });
  assert.equal(lc.state().emailRequired, true);
  assert.equal(lc.state().emailDeliveryConfigured, true);
  await db.pool.end();
});

test('Phase 4: production HTTP verification emits host-only Set-Cookie (HttpOnly, Secure, SameSite=Lax, Path=/, no Domain) and enforces mutation Origin checks', async () => {
  const script = `
    import assert from 'node:assert/strict';
    import { config } from './src/config.js';
    import { pool } from './src/db.js';
    import { createMatchmakingRuntime } from './src/matchmaking/runtime.js';

    const users = new Map();
    const otps = new Map();
    const sessions = new Map();
    const delivered = [];
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(init.body);
        const match = /(\\d{6})/.exec(body.text);
        delivered.push({ to: body.to[0], otp: match?.[1] || null });
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      }
      return baseFetch(url, init);
    };

    const runSql = async (input, values = []) => {
      const sql = (typeof input === 'string' ? input : input?.sql || '').replace(/\\s+/g, ' ').trim();
      if (sql.includes('FROM verification_otps WHERE email=? FOR UPDATE')) {
        const row = otps.get(values[0]);
        return [row ? [{ ...row }] : []];
      }
      if (sql.startsWith('INSERT INTO verification_otps')) {
        otps.set(values[0], { email: values[0], display_name: values[1], otp_hash: values[2], expires_at: values[3], attempts: 0, sent_count: 1, sent_window_started_at: values[4], last_sent_at: values[5] });
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE verification_otps SET attempts=attempts+1')) {
        const row = otps.get(values[0]);
        if (row) row.attempts += 1;
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT id, status') && sql.includes('FROM users WHERE email=? FOR UPDATE')) {
        const row = users.get(values[0]);
        return [row ? [{ id: row.id, status: row.status, college_domain: row.college_domain, email_verified: row.email_verified, adult_attested: row.adult_attested }] : []];
      }
      if (sql.startsWith('INSERT INTO users')) {
        users.set(values[1], { id: values[0], email: values[1], display_name: values[2], college_domain: values[3], email_verified: 1, adult_attested: 1, status: 'active' });
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('INSERT INTO auth_sessions')) {
        sessions.set(values[0], { id: values[0], user_id: values[1], created_at: values[2], expires_at: values[3], revoked_at: null });
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('DELETE FROM verification_otps WHERE email=?')) {
        otps.delete(values[0]);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM auth_sessions s JOIN users u')) {
        const s = sessions.get(values[0]);
        if (!s || s.user_id !== values[1]) return [[]];
        const u = [...users.values()].find(item => item.id === s.user_id);
        return [[{ ...u, session_id: s.id, expires_at: s.expires_at, revoked_at: s.revoked_at }]];
      }
      if (sql.startsWith('UPDATE auth_sessions SET revoked_at')) {
        const s = sessions.get(values[1]);
        if (s && s.user_id === values[2] && s.revoked_at === null) s.revoked_at = values[0];
        return [{ affectedRows: 1 }];
      }
      return [[]];
    };
    pool.getConnection = async () => ({
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
      destroy: () => {},
      query: (sql, values) => runSql(sql, values),
      execute: (sql, values) => runSql(sql, values)
    });
    pool.query = async sql => {
      if (String(sql).includes('SELECT 1 AS ok')) return [[{ ok: 1 }]];
      return [[]];
    };
    pool.execute = () => {
      throw new Error('Ordinary Phase 0 requests must use DatabaseAdmission getConnection, not raw pool.execute');
    };

    const runtime = createMatchmakingRuntime({
      enabled: false,
      pool,
      nodeEnv: 'production',
      host: '127.0.0.1',
      port: 0,
      webOrigins: ['https://app.example.test'],
      collegeDomains: ['college.test'],
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey
    });
    await runtime.start({ listen: true });
    const base = 'http://127.0.0.1:' + runtime.httpServer.address().port;

    try {
      const allowedOrigin = 'https://app.example.test';
      const badOrigins = ['https://evil.example', 'https://app.other.test', 'http://app.example.test'];

      // 1. Disallowed mutation origins fail /request-otp before touching DB or sending mail.
      for (const bad of badOrigins) {
        const deniedOtp = await baseFetch(base + '/api/auth/request-otp', {
          method: 'POST',
          headers: { Origin: bad, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'alice@college.test', displayName: 'Alice', adultAttested: true })
        });
        assert.equal(deniedOtp.status, 403, 'Expected 403 for disallowed Origin ' + bad);
      }
      assert.equal(delivered.length, 0);

      // 2. Allowed origin succeeds on /request-otp with CORS headers.
      const okOtp = await baseFetch(base + '/api/auth/request-otp', {
        method: 'POST',
        headers: { Origin: allowedOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@college.test', displayName: 'Alice', adultAttested: true })
      });
      assert.equal(okOtp.status, 200);
      assert.equal(okOtp.headers.get('access-control-allow-origin'), allowedOrigin);
      assert.equal(okOtp.headers.get('access-control-allow-credentials'), 'true');
      assert.equal(delivered.length, 1);

      // 3. Allowed origin completes /verify-otp and emits exact production Set-Cookie invariants (host-only: no Domain=).
      const verifyRes = await baseFetch(base + '/api/auth/verify-otp', {
        method: 'POST',
        headers: { Origin: allowedOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@college.test', code: delivered[0].otp })
      });
      assert.equal(verifyRes.status, 200);
      const setCookies = verifyRes.headers.getSetCookie?.() ?? [verifyRes.headers.get('set-cookie')].filter(Boolean);
      assert.equal(setCookies.length, 1);
      const rawSetCookie = setCookies[0];
      const parts = rawSetCookie.split(';').map(s => s.trim());
      assert.ok(parts[0].startsWith('chatzy_session=') && parts[0].length > 'chatzy_session='.length);
      assert.ok(parts.includes('HttpOnly'), 'Missing HttpOnly: ' + rawSetCookie);
      assert.ok(parts.includes('Secure'), 'Missing Secure: ' + rawSetCookie);
      assert.ok(parts.includes('SameSite=Lax'), 'Missing SameSite=Lax: ' + rawSetCookie);
      assert.ok(parts.includes('Path=/'), 'Missing Path=/: ' + rawSetCookie);
      assert.equal(parts.some(p => /^domain=/i.test(p)), false, 'Session cookie must remain host-only without Domain=');

      const cookiePair = parts[0];

      // 4. Disallowed Origin on POST /logout fails 403 and preserves active session.
      for (const bad of badOrigins) {
        const deniedLogout = await baseFetch(base + '/api/auth/logout', {
          method: 'POST',
          headers: { Origin: bad, Cookie: cookiePair }
        });
        assert.equal(deniedLogout.status, 403);
      }
      const meStillValid = await baseFetch(base + '/api/auth/me', {
        headers: { Origin: allowedOrigin, Cookie: cookiePair }
      });
      assert.equal(meStillValid.status, 200);
      assert.equal(meStillValid.headers.get('access-control-allow-origin'), allowedOrigin);
      assert.equal(meStillValid.headers.get('access-control-allow-credentials'), 'true');

      // 5. Allowed Origin on POST /logout clears session and emits matching host-only attributes.
      const logoutRes = await baseFetch(base + '/api/auth/logout', {
        method: 'POST',
        headers: { Origin: allowedOrigin, Cookie: cookiePair }
      });
      assert.equal(logoutRes.status, 200);
      const clearedCookie = logoutRes.headers.get('set-cookie') || '';
      const clearedParts = clearedCookie.split(';').map(s => s.trim());
      assert.equal(clearedParts[0], 'chatzy_session=');
      assert.ok(clearedParts.includes('HttpOnly'));
      assert.ok(clearedParts.includes('Secure'));
      assert.ok(clearedParts.includes('SameSite=Lax'));
      assert.ok(clearedParts.includes('Path=/'));
      assert.equal(clearedParts.some(p => /^domain=/i.test(p)), false);

      const meAfterLogout = await baseFetch(base + '/api/auth/me', {
        headers: { Origin: allowedOrigin, Cookie: cookiePair }
      });
      assert.equal(meAfterLogout.status, 401);
      console.log('STEP123J_PHASE4_PASS');
    } finally {
      await runtime.shutdown({ timeoutMs: 2000 });
    }
  `;

  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: backendRoot,
    env: {
      ...process.env,
      CHATZY_DISABLE_DOTENV: '1',
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      DB_SSL: 'true',
      DB_HOST: 'unit.invalid',
      DB_USER: 'unused',
      DB_PASSWORD: 'unused',
      DB_NAME: 'unused',
      WEB_ORIGINS: 'https://app.example.test',
      ALLOWED_COLLEGE_DOMAINS: 'college.test',
      JWT_SECRET: randomBytes(32).toString('hex'),
      OTP_HMAC_KEY: randomBytes(32).toString('hex'),
      COOKIE_SAMESITE: 'lax',
      RESEND_API_KEY: 're_phase4_secret_value',
      EMAIL_FROM: 'chatZy <noreply@send.example.test>'
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.ok(res.stdout.includes('STEP123J_PHASE4_PASS'), res.stdout + res.stderr);
});

test('Phase 5: Express trust proxy, multi-hop/spoofed X-Forwarded-For rate-limit isolation, X-Forwarded-Proto, and 0-hop guard', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { config } from './src/config.js';
    import { pool } from './src/db.js';
    import { createMatchmakingRuntime } from './src/matchmaking/runtime.js';

    const hopSetting = Number(process.env.TEST_HOPS);
    const nodeEnv = process.env.NODE_ENV;
    pool.query = async sql => (String(sql).includes('SELECT 1 AS ok') ? [[{ ok: 1 }]] : [[]]);

    // Boot disabled runtime cleanly without throwing express-rate-limit ERR_ERL_PERMISSIVE_TRUST_PROXY.
    const runtime = createMatchmakingRuntime({
      enabled: false,
      pool,
      nodeEnv,
      host: '127.0.0.1',
      port: 0,
      trustProxyHops: hopSetting,
      webOrigins: ['https://app.example.test'],
      collegeDomains: ['college.test'],
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      rateLimitEnabled: true
    });

    // Mount test-only /api/_test-proxy-probe ahead of the 404/error handler using Express 4 _router.stack.
    runtime.app.use('/api/_test-proxy-probe', (req, res) => {
      res.json({ ip: req.ip, ips: req.ips, protocol: req.protocol, secure: req.secure });
    });
    const stack = runtime.app._router.stack;
    const probeLayer = stack.pop();
    const authIdx = stack.findIndex(l => String(l.regexp || '').includes('auth'));
    stack.splice(authIdx, 0, probeLayer);

    await runtime.start({ listen: true });
    const base = 'http://127.0.0.1:' + runtime.httpServer.address().port;

    const hitOtp = async xff => fetch(base + '/api/auth/request-otp', {
      method: 'POST',
      headers: {
        Origin: 'https://app.example.test',
        'Content-Type': 'application/json',
        ...(xff ? { 'X-Forwarded-For': xff } : {})
      },
      body: JSON.stringify({})
    });
    const probe = async headers => (await fetch(base + '/api/_test-proxy-probe', { headers })).json();

    try {
      if (nodeEnv !== 'production' || hopSetting === 0) {
        assert.equal(runtime.app.get('trust proxy'), false);
        const obs = await probe({ 'X-Forwarded-For': '198.51.100.10', 'X-Forwarded-Proto': 'https' });
        assert.equal(obs.protocol, 'http');
        assert.equal(obs.secure, false);
        assert.match(obs.ip, /127\\.0\\.0\\.1/);

        // Forged varying XFF headers share socket IP quota at 0 hops.
        for (let i = 0; i < 5; i++) {
          assert.equal((await hitOtp('198.51.100.' + (10 + i))).status, 400);
        }
        assert.equal((await hitOtp('198.51.100.99')).status, 429);
      } else if (hopSetting === 1) {
        assert.equal(runtime.app.get('trust proxy'), 1);
        const obs = await probe({ 'X-Forwarded-For': '203.0.113.1, 198.51.100.10', 'X-Forwarded-Proto': 'https' });
        assert.equal(obs.ip, '198.51.100.10');
        assert.equal(obs.protocol, 'https');
        assert.equal(obs.secure, true);

        // Two distinct synthetic clients behind 1 trusted hop get independent 5-request quotas.
        for (let i = 0; i < 5; i++) {
          // Attacker tries changing forged leftmost 203.0.113.x IP; right-most 198.51.100.10 still accumulates hits.
          assert.equal((await hitOtp('203.0.113.' + (i + 1) + ', 198.51.100.10')).status, 400);
        }
        assert.equal((await hitOtp('203.0.113.99, 198.51.100.10')).status, 429);
        // Different real client IP .11 still has untouched quota.
        assert.equal((await hitOtp('203.0.113.99, 198.51.100.11')).status, 400);
      } else if (hopSetting === 2) {
        assert.equal(runtime.app.get('trust proxy'), 2);
        const obs = await probe({ 'X-Forwarded-For': '203.0.113.7, 198.51.100.20, 192.0.2.5', 'X-Forwarded-Proto': 'https' });
        assert.equal(obs.ip, '198.51.100.20');
        assert.equal(obs.protocol, 'https');
        assert.equal(obs.secure, true);

        for (let i = 0; i < 5; i++) {
          assert.equal((await hitOtp('203.0.113.' + (10 + i) + ', 198.51.100.20, 192.0.2.5')).status, 400);
        }
        assert.equal((await hitOtp('203.0.113.88, 198.51.100.20, 192.0.2.9')).status, 429);
        assert.equal((await hitOtp('203.0.113.88, 198.51.100.21, 192.0.2.9')).status, 400);
      }
      console.log('PROXY_TEST_OK_' + nodeEnv + '_' + hopSetting);
    } finally {
      await runtime.shutdown({ timeoutMs: 2000 });
    }
  `;

  for (const [nodeEnv, hops] of [
    ['production', '0'],
    ['production', '1'],
    ['production', '2'],
    ['development', '1']
  ]) {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: backendRoot,
      env: {
        ...process.env,
        CHATZY_DISABLE_DOTENV: '1',
        NODE_ENV: nodeEnv,
        TEST_HOPS: hops,
        TRUST_PROXY_HOPS: hops,
        HOST: '127.0.0.1',
        DB_SSL: 'true',
        DB_HOST: 'unit.invalid',
        DB_USER: 'unused',
        DB_PASSWORD: 'unused',
        DB_NAME: 'unused',
        WEB_ORIGINS: 'https://app.example.test',
        ALLOWED_COLLEGE_DOMAINS: 'college.test',
        JWT_SECRET: randomBytes(32).toString('hex'),
        OTP_HMAC_KEY: randomBytes(32).toString('hex')
      },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000
    });
    assert.equal(res.status, 0, `${nodeEnv}/${hops}: ${res.stderr}\n${res.stdout}`);
    assert.ok(res.stdout.includes(`PROXY_TEST_OK_${nodeEnv}_${hops}`), res.stdout);
  }
});

test('Phase 6: HTTP keepAliveTimeout/headersTimeout/requestTimeout bounds, idle keep-alive drain, and disabled WebSocket invariants', async t => {
  // 1. Default and custom timeout validation in config.js.
  const def = runConfigProbe();
  assert.equal(def.status, 0);
  assert.deepEqual(def.data.config.httpTimeouts, {
    keepAliveTimeoutMs: 65000,
    headersTimeoutMs: 66000,
    requestTimeoutMs: 300000
  });

  const autoHeaders = runConfigProbe({ HTTP_KEEP_ALIVE_TIMEOUT_MS: '85000' });
  assert.equal(autoHeaders.status, 0);
  assert.deepEqual(autoHeaders.data.config.httpTimeouts, {
    keepAliveTimeoutMs: 85000,
    headersTimeoutMs: 86000,
    requestTimeoutMs: 300000
  });

  for (const invalid of [
    { HTTP_KEEP_ALIVE_TIMEOUT_MS: '500' },
    { HTTP_KEEP_ALIVE_TIMEOUT_MS: '295001' },
    { HTTP_KEEP_ALIVE_TIMEOUT_MS: '70000', HTTP_HEADERS_TIMEOUT_MS: '70000' },
    { HTTP_KEEP_ALIVE_TIMEOUT_MS: '70000', HTTP_HEADERS_TIMEOUT_MS: '65000' },
    { HTTP_KEEP_ALIVE_TIMEOUT_MS: '70000', HTTP_HEADERS_TIMEOUT_MS: '80000', HTTP_REQUEST_TIMEOUT_MS: '79999' }
  ]) {
    assert.notEqual(runConfigProbe(invalid).status, 0, `Expected rejection for ${JSON.stringify(invalid)}`);
  }

  // 2. Both disabled and enabled runtimes apply valid server timeouts cleanly and reject invalid timeout relations.
  const dbDisabled = createIntegratedPool({ includeMatchmakingTables: false });
  assert.throws(() => createMatchmakingRuntime({
    enabled: false,
    pool: dbDisabled.pool,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    httpTimeouts: { keepAliveTimeoutMs: 70000, headersTimeoutMs: 70000, requestTimeoutMs: 300000 }
  }), { code: 'FOUNDATION_CONFIGURATION_INVALID' });

  const rtDisabled = createMatchmakingRuntime({
    enabled: false,
    pool: dbDisabled.pool,
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    httpTimeouts: { keepAliveTimeoutMs: 70000, headersTimeoutMs: 72000, requestTimeoutMs: 180000 }
  });
  assert.equal(rtDisabled.httpServer.keepAliveTimeout, 70000);
  assert.equal(rtDisabled.httpServer.headersTimeout, 72000);
  assert.equal(rtDisabled.httpServer.requestTimeout, 180000);

  await rtDisabled.start({ listen: true });
  const port = rtDisabled.httpServer.address().port;

  // Verify disabled WebSocket auth-only socket emits 'authenticated' cleanly and mounts zero matchmaking handlers.
  const sock = clientIO(`http://127.0.0.1:${port}`, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    extraHeaders: {
      Origin: 'http://localhost:5173',
      Cookie: `chatzy_session=${tokenFor(fid(1), { jwtid: fid(1001), expiresIn: '2h' })}`
    }
  });
  t.after(() => sock.disconnect());
  const authed = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out awaiting disabled auth socket')), 2500);
    sock.once('authenticated', p => { clearTimeout(timer); resolve(p); });
    sock.once('connect_error', e => { clearTimeout(timer); reject(e); });
  });
  assert.equal(authed.userId, fid(1));

  // Keep-alive socket reuses connection across two GET /api/health calls, then stays idle until shutdown drains immediately.
  const sockEnded = deferred();
  const tcp = net.connect(port, '127.0.0.1');
  t.after(() => tcp.destroy());
  let chunks = '';
  tcp.on('data', d => { chunks += d.toString(); });
  tcp.on('end', () => sockEnded.resolve());
  await once(tcp, 'connect');

  tcp.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
  while ((chunks.match(/HTTP\/1\.1 200 OK/g) || []).length < 1) {
    await new Promise(r => setTimeout(r, 10));
  }
  tcp.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
  while ((chunks.match(/HTTP\/1\.1 200 OK/g) || []).length < 2) {
    await new Promise(r => setTimeout(r, 10));
  }

  // Idle socket + authenticated Socket.IO client must drain rapidly (< 1000ms) despite 70000ms keepAliveTimeout.
  const startedAt = performance.now();
  const drainReceipt = await rtDisabled.shutdown({ timeoutMs: 1000 });
  const elapsedMs = performance.now() - startedAt;
  assert.equal(drainReceipt.drained, true);
  assert.equal(drainReceipt.timedOut, false);
  assert.equal(drainReceipt.httpClosed, true);
  assert.equal(drainReceipt.ioDrained, true);
  assert.ok(elapsedMs < 1000, `Expected immediate idle keep-alive drain, took ${elapsedMs}ms`);
  await sockEnded.promise;

  // Enabled runtime applies custom HTTP timeouts, drains idle keep-alive sockets via closeIdleConnections(),
  // enforces shutdown deadline validation, and safely coalesces repeated concurrent & sequential shutdown calls.
  const dbEnabled = createIntegratedPool({ includeMatchmakingTables: true });
  const rtEnabled = createMatchmakingRuntime({
    enabled: true,
    pool: dbEnabled.pool,
    deploymentId: fid(55),
    webOrigins: ['http://localhost:5173'],
    collegeDomains: ['college.test'],
    jwtSecret: config.jwtSecret,
    otpHmacKey: config.otpHmacKey,
    httpTimeouts: { keepAliveTimeoutMs: 75000, headersTimeoutMs: 77000, requestTimeoutMs: 190000 }
  });
  t.after(() => rtEnabled.shutdown().catch(() => {}));
  assert.equal(rtEnabled.httpServer.keepAliveTimeout, 75000);
  assert.equal(rtEnabled.httpServer.headersTimeout, 77000);
  assert.equal(rtEnabled.httpServer.requestTimeout, 190000);
  await rtEnabled.start({ listen: true });

  const enPort = rtEnabled.httpServer.address().port;
  const enSockEnded = deferred();
  const enTcp = net.connect(enPort, '127.0.0.1');
  t.after(() => enTcp.destroy());
  let enChunks = '';
  enTcp.on('data', d => { enChunks += d.toString(); });
  enTcp.on('end', () => enSockEnded.resolve());
  await once(enTcp, 'connect');

  enTcp.write('GET /api/ready HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
  while ((enChunks.match(/HTTP\/1\.1 200 OK/g) || []).length < 1) {
    await new Promise(r => setTimeout(r, 10));
  }
  enTcp.write('GET /api/ready HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
  while ((enChunks.match(/HTTP\/1\.1 200 OK/g) || []).length < 2) {
    await new Promise(r => setTimeout(r, 10));
  }

  for (const invalidDeadline of [0, -1, 60001, 1.5, '1000']) {
    await assert.rejects(rtDisabled.shutdown({ timeoutMs: invalidDeadline }), { code: 'INVALID_DEADLINE' });
    await assert.rejects(rtEnabled.shutdown({ timeoutMs: invalidDeadline }), { code: 'INVALID_DEADLINE' });
  }

  const enStartAt = performance.now();
  const [enReceiptA, enReceiptB] = await Promise.all([
    rtEnabled.shutdown({ timeoutMs: 2000 }),
    rtEnabled.shutdown({ timeoutMs: 2000 })
  ]);
  const enElapsedMs = performance.now() - enStartAt;
  assert.equal(enReceiptA.drained, true);
  assert.equal(enReceiptA.timedOut, false);
  assert.equal(enReceiptA.httpClosed, true);
  assert.equal(enReceiptA.ioDrained, true);
  assert.equal(enReceiptA.poolClosed, true);
  assert.deepEqual(enReceiptB, enReceiptA);
  assert.ok(enElapsedMs < 1000, `Expected immediate enabled idle keep-alive drain, took ${enElapsedMs}ms`);
  await enSockEnded.promise;

  // Sequential repeated shutdown calls on both runtimes stay idempotent and never re-end pools.
  const repeatDisabled = await rtDisabled.shutdown({ timeoutMs: 1000 });
  const repeatEnabled = await rtEnabled.shutdown({ timeoutMs: 1000 });
  assert.equal(repeatDisabled.drained, true);
  assert.equal(repeatEnabled.drained, true);
  assert.equal(repeatEnabled.poolClosed, true);
  assert.equal(dbDisabled.stats.endCalls, 1);
  assert.equal(dbEnabled.stats.endCalls, 1);
});

test('Step 1.23L AUD-K2: excludes resendApiKey and emailFrom from JSON, spread, Object.keys, and inspect while preserving explicit access and mailer compatibility', () => {
  const secretKey = 're_aud_k2_secret_token';
  const senderAddr = 'chatZy <verify@send.example.test>';
  const runAuditProbe = envOverrides => {
    const script = `
      import assert from 'node:assert/strict';
      import { inspect } from 'node:util';
      import { config } from './src/config.js';
      import { pool } from './src/db.js';
      import { hasValidEmailDeliveryConfig, sendVerificationEmail } from './src/mailer.js';

      const jsonOut = JSON.stringify(config);
      const spreadCopy = { ...config };
      const keys = Object.keys(config);
      const entriesKeys = Object.entries(config).map(([k]) => k);
      const inspected = inspect(config);
      const keyDesc = Object.getOwnPropertyDescriptor(config, 'resendApiKey');
      const fromDesc = Object.getOwnPropertyDescriptor(config, 'emailFrom');

      let fetchHeader = null;
      let fetchFrom = null;
      if (config.emailDeliveryConfigured) {
        await sendVerificationEmail('student@college.test', '482910', {
          fetchFn: async (_url, init) => {
            fetchHeader = init.headers.Authorization;
            fetchFrom = JSON.parse(init.body).from;
            return { ok: true, status: 200, body: { cancel: async () => {} } };
          }
        });
      }

      await pool.end();
      console.log(JSON.stringify({
        explicitKey: config.resendApiKey,
        explicitFrom: config.emailFrom,
        validHelper: hasValidEmailDeliveryConfig(config),
        keyEnumerable: keyDesc?.enumerable,
        fromEnumerable: fromDesc?.enumerable,
        keyWritable: keyDesc?.writable,
        fromWritable: fromDesc?.writable,
        hasKeyInJson: jsonOut.includes('resendApiKey') || jsonOut.includes('emailFrom'),
        hasSecretInJson: jsonOut.includes(${JSON.stringify(secretKey)}) || jsonOut.includes(${JSON.stringify(senderAddr)}),
        hasInSpread: Object.hasOwn(spreadCopy, 'resendApiKey') || Object.hasOwn(spreadCopy, 'emailFrom'),
        hasInKeys: keys.includes('resendApiKey') || keys.includes('emailFrom'),
        hasInEntries: entriesKeys.includes('resendApiKey') || entriesKeys.includes('emailFrom'),
        hasInInspect: inspected.includes('resendApiKey') || inspected.includes('emailFrom')
          || inspected.includes(${JSON.stringify(secretKey)}) || inspected.includes(${JSON.stringify(senderAddr)}),
        fetchHeader,
        fetchFrom
      }));
    `;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: backendRoot,
      env: { ...process.env, CHATZY_DISABLE_DOTENV: '1', ...envOverrides },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };

  const configured = runAuditProbe({
    NODE_ENV: 'production',
    DB_SSL: 'true',
    RESEND_API_KEY: secretKey,
    EMAIL_FROM: senderAddr
  });
  assert.equal(configured.explicitKey, secretKey);
  assert.equal(configured.explicitFrom, senderAddr);
  assert.equal(configured.validHelper, true);
  assert.equal(configured.keyEnumerable, false);
  assert.equal(configured.fromEnumerable, false);
  assert.equal(configured.keyWritable, false);
  assert.equal(configured.fromWritable, false);
  assert.equal(configured.hasKeyInJson, false);
  assert.equal(configured.hasSecretInJson, false);
  assert.equal(configured.hasInSpread, false);
  assert.equal(configured.hasInKeys, false);
  assert.equal(configured.hasInEntries, false);
  assert.equal(configured.hasInInspect, false);
  assert.equal(configured.fetchHeader, `Bearer ${secretKey}`);
  assert.equal(configured.fetchFrom, senderAddr);

  const empty = runAuditProbe({
    NODE_ENV: 'production',
    DB_SSL: 'true',
    RESEND_API_KEY: '',
    EMAIL_FROM: ''
  });
  assert.equal(empty.explicitKey, '');
  assert.equal(empty.explicitFrom, '');
  assert.equal(empty.validHelper, false);
  assert.equal(empty.keyEnumerable, false);
  assert.equal(empty.fromEnumerable, false);
  assert.equal(empty.hasKeyInJson, false);
  assert.equal(empty.hasInSpread, false);
  assert.equal(empty.hasInKeys, false);
  assert.equal(empty.hasInEntries, false);
  assert.equal(empty.hasInInspect, false);
});
