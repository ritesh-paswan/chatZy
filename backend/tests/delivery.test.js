import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.env.DEV_PRINT_OTP = 'false';
const { pool } = await import('../src/db.js');
const { sendVerificationEmail } = await import('../src/mailer.js');
after(() => pool.end());
let instance = 0;

for (const cleanupFails of [false, true]) test('delivery failure is 503 and hash-scoped cleanup ' + (cleanupFails ? 'handles its own failure safely' : 'preserves any newer OTP'), async t => {
  const log = t.mock.method(console, 'error', () => {});
  const emitted = t.mock.method(console, 'info', () => {});
  let insertedHash; let queryCount = 0;
  const conn = {
    beginTransaction: async () => {}, commit: t.mock.fn(async () => {}), rollback: async () => {}, release: t.mock.fn(() => {}),
    execute: async (_sql, values) => { queryCount++; if (queryCount === 2) insertedHash = values[2]; return [[]]; }
  };
  t.mock.method(pool, 'getConnection', async () => conn);
  const execute = t.mock.method(pool, 'execute', async () => { if (cleanupFails) throw new Error('private cleanup fixture details'); return [[]]; });
  const { authRouter } = await import('../src/auth-routes.js?delivery=' + ++instance);
  const app = express(); app.use(express.json()); app.use('/api/auth', authRouter);
  const server = createServer(app); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/request-otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'synthetic@college.test', displayName: 'Synthetic Delivery', adultAttested: true }) });
    assert.equal(response.status, 503); assert.deepEqual(await response.json(), { error: 'Verification email could not be sent. Please try later.' });
    const [sql, values] = execute.mock.calls[0].arguments;
    assert.ok(sql.includes('WHERE email=? AND otp_hash=?') && values[0] === 'synthetic@college.test' && values[1] === insertedHash);
    assert.equal(conn.commit.mock.callCount(), 1); assert.equal(conn.release.mock.callCount(), 1); assert.equal(emitted.mock.callCount(), 0);
    assert.ok(!JSON.stringify(log.mock.calls).includes('private cleanup fixture details'));
  } finally { await new Promise(resolve => server.close(resolve)); server.closeAllConnections(); }
});

test('Step 1.9 Mailer: validates provider config, formats Resend payload cleanly, and never leaks OTPs or keys on error', async () => {
  // 1. Invalid, placeholder, or header-injectable delivery configs fail before network dispatch.
  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls++;
    return { ok: true, status: 200, body: { cancel: async () => {} } };
  };
  for (const badConfig of [
    { devPrintOtp: false, resendApiKey: '', emailFrom: 'chatZy <verify@example.edu>' },
    { devPrintOtp: false, resendApiKey: 're_test_key', emailFrom: '' },
    { devPrintOtp: false, resendApiKey: 're_bad\nkey', emailFrom: 'chatZy <verify@example.edu>' },
    { devPrintOtp: false, resendApiKey: 're_test_key', emailFrom: 'chatZy <verify@example.edu>\r\nBcc: evil@test' },
    { devPrintOtp: false, resendApiKey: 're_test_key', emailFrom: 'chatZy <verify@your-verified-domain.com>' },
    { devPrintOtp: false, resendApiKey: 're_test_key', emailFrom: 'chatZy' }
  ]) {
    await assert.rejects(
      sendVerificationEmail('synthetic@college.test', '042918', { deliveryConfig: badConfig, fetchFn: mockFetch }),
      { code: 'EMAIL_NOT_CONFIGURED' }
    );
  }
  assert.equal(fetchCalls, 0);

  // 2. Successful Resend HTTPS request passes exact endpoint, bearer key, sender, recipient, and timeout signal.
  const sentRequests = [];
  let canceledOk = false;
  await sendVerificationEmail('synthetic@college.test', '042918', {
    deliveryConfig: { devPrintOtp: false, resendApiKey: 're_synthetic_secret_value', emailFrom: 'chatZy <verify@mail.chatzy.test>' },
    fetchFn: async (url, init) => {
      sentRequests.push({ url, init });
      return { ok: true, status: 200, body: { cancel: async () => { canceledOk = true; } } };
    }
  });
  assert.equal(sentRequests.length, 1);
  assert.equal(sentRequests[0].url, 'https://api.resend.com/emails');
  assert.equal(sentRequests[0].init.method, 'POST');
  assert.equal(sentRequests[0].init.headers.Authorization, 'Bearer re_synthetic_secret_value');
  assert.equal(sentRequests[0].init.headers['Content-Type'], 'application/json');
  assert.ok(sentRequests[0].init.signal instanceof AbortSignal);
  const sentBody = JSON.parse(sentRequests[0].init.body);
  assert.equal(sentBody.from, 'chatZy <verify@mail.chatzy.test>');
  assert.deepEqual(sentBody.to, ['synthetic@college.test']);
  assert.match(sentBody.text, /042918/);
  assert.equal(canceledOk, true);

  // 3. Non-2xx response cancels body without exposing provider PII/error payload, and network failure is scrubbed.
  let canceledErr = false;
  await assert.rejects(
    sendVerificationEmail('synthetic@college.test', '042918', {
      deliveryConfig: { devPrintOtp: false, resendApiKey: 're_synthetic_secret_value', emailFrom: 'chatZy <verify@mail.chatzy.test>' },
      fetchFn: async () => ({
        ok: false,
        status: 422,
        body: { cancel: async () => { canceledErr = true; } }
      })
    }),
    err => err.code === 'EMAIL_PROVIDER_ERROR'
      && !err.message.includes('re_synthetic_secret_value')
      && !err.message.includes('042918')
      && !err.message.includes('synthetic@college.test')
  );
  assert.equal(canceledErr, true);

  await assert.rejects(
    sendVerificationEmail('synthetic@college.test', '042918', {
      deliveryConfig: { devPrintOtp: false, resendApiKey: 're_synthetic_secret_value', emailFrom: 'chatZy <verify@mail.chatzy.test>' },
      fetchFn: async () => { throw new Error('network error containing re_synthetic_secret_value and synthetic@college.test'); }
    }),
    err => err.code === 'EMAIL_PROVIDER_ERROR'
      && !err.message.includes('re_synthetic_secret_value')
      && !err.message.includes('synthetic@college.test')
  );
});

test('Step 1.9 End-to-End Subprocess: production forces devPrintOtp=false, Resend errors/success stay safe, and concurrent requests cannot duplicate mail', () => {
  const backendDir = fileURLToPath(new URL('..', import.meta.url));
  const script = `
    import assert from 'node:assert/strict';
    import express from 'express';
    import { createServer } from 'node:http';
    const { config } = await import('./src/config.js');
    const { pool } = await import('./src/db.js');
    assert.equal(config.devPrintOtp, false);
    assert.equal(config.resendApiKey, 're_child_secret_value');
    assert.equal(config.emailFrom, 'chatZy <verify@mail.chatzy.test>');

    let fetchMode = 'fail-500';
    let sendCount = 0;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://api.resend.com/emails') {
        sendCount++;
        if (fetchMode === 'fail-500') {
          return { ok: false, status: 502, body: { cancel: async () => {} } };
        }
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      }
      return baseFetch(url, init);
    };

    const loggedErrors = [];
    const loggedInfo = [];
    const origErr = console.error;
    const origInfo = console.info;
    console.error = (...a) => loggedErrors.push(a.join(' '));
    console.info = (...a) => loggedInfo.push(a.join(' '));

    // Mock transaction lock serialization across concurrent requests.
    let otpRow = null;
    let locked = Promise.resolve();
    const deletedHashes = [];
    pool.getConnection = async () => {
      let releaseLock;
      const wait = locked;
      locked = new Promise(r => { releaseLock = r; });
      await wait;
      let txRow = structuredClone(otpRow);
      return {
        beginTransaction: async () => {},
        execute: async (sql, values) => {
          if (sql.includes('FROM verification_otps WHERE email=? FOR UPDATE')) {
            return [txRow ? [structuredClone(txRow)] : []];
          }
          if (sql.startsWith('INSERT INTO verification_otps')) {
            txRow = {
              email: values[0], display_name: values[1], otp_hash: values[2], expires_at: values[3],
              attempts: 0, sent_count: 1, sent_window_started_at: values[4], last_sent_at: values[5]
            };
            return [{ affectedRows: 1 }];
          }
          if (sql.startsWith('UPDATE verification_otps')) {
            txRow = {
              ...txRow, display_name: values[0], otp_hash: values[1], expires_at: values[2],
              attempts: 0, sent_count: values[3], sent_window_started_at: values[4], last_sent_at: values[5]
            };
            return [{ affectedRows: 1 }];
          }
          return [[]];
        },
        commit: async () => { otpRow = txRow; },
        rollback: async () => { txRow = structuredClone(otpRow); },
        release: () => { releaseLock(); }
      };
    };
    pool.execute = async (sql, values) => {
      if (sql.includes('DELETE FROM verification_otps WHERE email=? AND otp_hash=?') && otpRow?.otp_hash === values[1]) {
        deletedHashes.push(values[1]);
        otpRow = null;
      }
      return [{ affectedRows: 1 }];
    };

    const { authRouter } = await import('./src/auth-routes.js');
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    const server = createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/api/auth/request-otp';
    const post = () => baseFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student@college.test', displayName: 'Student', adultAttested: true })
    });

    try {
      // A. Provider 502 triggers 503 + scoped cleanup + zero OTP/secret logging.
      const resFail = await post();
      assert.equal(resFail.status, 503);
      assert.equal(deletedHashes.length, 1);
      assert.equal(otpRow, null);
      assert.deepEqual(loggedInfo, []);
      assert.deepEqual(loggedErrors, ['OTP delivery failed: EMAIL_PROVIDER_ERROR']);

      // B. Concurrent /request-otp attempts serialize under FOR UPDATE: only 1 email sent, duplicate rejected 429.
      fetchMode = 'ok';
      sendCount = 0;
      const [c1, c2] = await Promise.all([post(), post()]);
      assert.deepEqual([c1.status, c2.status].sort(), [200, 429]);
      assert.equal(sendCount, 1);
      assert.equal(loggedInfo.length, 0);
      origInfo('STEP19_SUBPROCESS_PASS');
    } finally {
      console.error = origErr;
      console.info = origInfo;
      await pool.end();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: backendDir,
    env: {
      ...process.env,
      CHATZY_DISABLE_DOTENV: '1',
      NODE_ENV: 'production',
      DB_SSL: 'true',
      DEV_PRINT_OTP: 'true',
      RESEND_API_KEY: 're_child_secret_value',
      EMAIL_FROM: 'chatZy <verify@mail.chatzy.test>'
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000
  });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('STEP19_SUBPROCESS_PASS'), res.stdout + res.stderr);
});

test('Step 1.23J Mailer Phase 3: covers AbortError, TimeoutError, synchronous throw, HTTP 403/429 scrubbing, and route rollback cleanly', async t => {
  const secretKey = 're_phase3_secret_token_value';
  const otp = '739104';
  const recipient = 'phase3-student@college.test';
  const deliveryConfig = {
    devPrintOtp: false,
    resendApiKey: secretKey,
    emailFrom: 'chatZy <noreply@send.example.test>'
  };

  // 1. Direct sendVerificationEmail rejection paths never expose OTP, key, or recipient email.
  const rejectionCases = [
    ['AbortError', () => Promise.reject(new DOMException(`aborted ${secretKey} ${otp} ${recipient}`, 'AbortError'))],
    ['TimeoutError', () => Promise.reject(new DOMException(`timed out ${secretKey} ${otp} ${recipient}`, 'TimeoutError'))],
    ['synchronous throw', () => { throw new Error(`sync boom ${secretKey} ${otp} ${recipient}`); }]
  ];

  for (const [label, failingFetch] of rejectionCases) {
    await assert.rejects(
      sendVerificationEmail(recipient, otp, { deliveryConfig, fetchFn: failingFetch }),
      err => err.code === 'EMAIL_PROVIDER_ERROR'
        && !err.message.includes(secretKey)
        && !err.message.includes(otp)
        && !err.message.includes(recipient),
      `Expected clean scrubbed EMAIL_PROVIDER_ERROR for ${label}`
    );
  }

  // 2. External AbortController signal passed to sendVerificationEmail aborts fetch init.signal before timeoutMs.
  const externalController = new AbortController();
  const abortReason = new DOMException(`external cancel ${otp} ${secretKey} ${recipient}`, 'AbortError');
  let abortListenerFired = false;
  let capturedInitSignal = null;
  let abortReasonSeen = null;
  const abortStartedAt = performance.now();
  await assert.rejects(
    sendVerificationEmail(recipient, otp, {
      deliveryConfig,
      signal: externalController.signal,
      timeoutMs: 5000,
      fetchFn: (_url, init) => new Promise((_resolve, reject) => {
        capturedInitSignal = init.signal;
        assert.ok(init.signal instanceof AbortSignal);
        assert.equal(init.signal.aborted, false);
        init.signal.addEventListener('abort', () => {
          abortListenerFired = true;
          abortReasonSeen = init.signal.reason;
          reject(init.signal.reason);
        }, { once: true });
        queueMicrotask(() => externalController.abort(abortReason));
      })
    }),
    err => err.code === 'EMAIL_PROVIDER_ERROR'
      && !err.message.includes(secretKey)
      && !err.message.includes(otp)
      && !err.message.includes(recipient)
  );
  const abortElapsedMs = performance.now() - abortStartedAt;
  assert.equal(abortListenerFired, true);
  assert.equal(externalController.signal.aborted, true);
  assert.equal(capturedInitSignal.aborted, true);
  assert.equal(abortReasonSeen, abortReason);
  assert.equal(abortReasonSeen.name, 'AbortError');
  assert.ok(abortElapsedMs < 1000, `Expected external abort before delivery timeout, took ${abortElapsedMs}ms`);

  // 2b. Genuine delivery TimeoutError fires via AbortSignal.timeout on fetch init.signal without fallback timers.
  let timeoutListenerFired = false;
  let timeoutSignalSeen = null;
  let timeoutReasonSeen = null;
  await assert.rejects(
    sendVerificationEmail(recipient, otp, {
      deliveryConfig,
      timeoutMs: 25,
      fetchFn: (_url, init) => new Promise((_resolve, reject) => {
        timeoutSignalSeen = init.signal;
        assert.ok(init.signal instanceof AbortSignal);
        assert.equal(init.signal.aborted, false);
        init.signal.addEventListener('abort', () => {
          timeoutListenerFired = true;
          timeoutReasonSeen = init.signal.reason;
          reject(init.signal.reason);
        }, { once: true });
      })
    }),
    err => err.code === 'EMAIL_PROVIDER_ERROR'
      && !err.message.includes(secretKey)
      && !err.message.includes(otp)
      && !err.message.includes(recipient)
  );
  assert.equal(timeoutListenerFired, true);
  assert.equal(timeoutSignalSeen.aborted, true);
  assert.equal(timeoutReasonSeen?.name, 'TimeoutError');

  // 2c. Pre-aborted external signals and invalid signal/timeoutMs bounds fail closed without dispatching fetch.
  let preAbortedFetchCalls = 0;
  const preAborted = new AbortController();
  preAborted.abort(new DOMException(`preaborted ${secretKey} ${otp}`, 'AbortError'));
  await assert.rejects(
    sendVerificationEmail(recipient, otp, {
      deliveryConfig,
      signal: preAborted.signal,
      fetchFn: async () => { preAbortedFetchCalls++; return { ok: true, status: 200 }; }
    }),
    err => err.code === 'EMAIL_PROVIDER_ERROR' && !err.message.includes(secretKey) && !err.message.includes(otp)
  );
  assert.equal(preAbortedFetchCalls, 0);

  let invalidOptFetchCalls = 0;
  const neverFetch = async () => { invalidOptFetchCalls++; return { ok: true, status: 200 }; };
  await assert.rejects(
    sendVerificationEmail(recipient, otp, { deliveryConfig, signal: {}, fetchFn: neverFetch }),
    { code: 'EMAIL_INVALID_SIGNAL' }
  );
  for (const badTimeout of [0, -1, 10001, 1.5, '50']) {
    await assert.rejects(
      sendVerificationEmail(recipient, otp, { deliveryConfig, timeoutMs: badTimeout, fetchFn: neverFetch }),
      { code: 'EMAIL_INVALID_TIMEOUT' }
    );
  }
  assert.equal(invalidOptFetchCalls, 0);

  // 3. HTTP 403 (domain verification error) and HTTP 429 (quota limit) cancel streams and scrub error details.
  for (const status of [403, 429]) {
    let canceled = false;
    await assert.rejects(
      sendVerificationEmail(recipient, otp, {
        deliveryConfig,
        fetchFn: async () => ({
          ok: false,
          status,
          body: {
            cancel: async () => { canceled = true; },
            text: async () => `${secretKey} ${otp} ${recipient}`
          }
        })
      }),
      err => err.code === 'EMAIL_PROVIDER_ERROR'
        && err.message.includes(String(status))
        && !err.message.includes(secretKey)
        && !err.message.includes(otp)
        && !err.message.includes(recipient)
    );
    assert.equal(canceled, true, `Response body should be canceled on HTTP ${status}`);
  }

  // 4. End-to-end /request-otp failure paths across AbortError, TimeoutError, 403, and 429 in NODE_ENV=production.
  const backendDir = fileURLToPath(new URL('..', import.meta.url));
  const script = `
    import assert from 'node:assert/strict';
    import express from 'express';
    import { createServer } from 'node:http';
    const { config } = await import('./src/config.js');
    const { pool } = await import('./src/db.js');

    let failureMode = 'AbortError';
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://api.resend.com/emails') {
        if (failureMode === 'AbortError') throw new DOMException('aborted ${otp} ${secretKey}', 'AbortError');
        if (failureMode === 'TimeoutError') throw new DOMException('timed out ${otp} ${secretKey}', 'TimeoutError');
        if (failureMode === '403') return { ok: false, status: 403, body: { cancel: async () => {} } };
        if (failureMode === '429') return { ok: false, status: 429, body: { cancel: async () => {} } };
      }
      return baseFetch(url, init);
    };

    const loggedErr = [];
    const loggedInfo = [];
    const origErr = console.error;
    const origInfo = console.info;
    console.error = (...a) => loggedErr.push(a.join(' '));
    console.info = (...a) => loggedInfo.push(a.join(' '));

    let otpRow = null;
    const cleanupCalls = [];
    pool.getConnection = async () => {
      let txRow = otpRow ? { ...otpRow } : null;
      return {
        beginTransaction: async () => {},
        execute: async (sql, values) => {
          if (sql.includes('FROM verification_otps WHERE email=? FOR UPDATE')) return [txRow ? [{ ...txRow }] : []];
          if (sql.startsWith('INSERT INTO verification_otps')) {
            txRow = { email: values[0], display_name: values[1], otp_hash: values[2], expires_at: values[3], attempts: 0, sent_count: 1, sent_window_started_at: values[4], last_sent_at: values[5] };
            return [{ affectedRows: 1 }];
          }
          return [[]];
        },
        commit: async () => { otpRow = txRow; },
        rollback: async () => { txRow = otpRow ? { ...otpRow } : null; },
        release: () => {}
      };
    };
    pool.execute = async (sql, values) => {
      if (sql.includes('DELETE FROM verification_otps WHERE email=? AND otp_hash=?')) {
        cleanupCalls.push({ email: values[0], hash: values[1] });
        if (otpRow?.otp_hash === values[1]) otpRow = null;
      }
      return [{ affectedRows: 1 }];
    };

    const { authRouter } = await import('./src/auth-routes.js');
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    const server = createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/api/auth/request-otp';

    try {
      assert.equal(config.emailDeliveryConfigured, true);
      for (const mode of ['AbortError', 'TimeoutError', '403', '429']) {
        failureMode = mode;
        const res = await baseFetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: '${recipient}', displayName: 'Phase3 Student', adultAttested: true })
        });
        assert.equal(res.status, 503, 'Expected 503 for ' + mode);
        const json = await res.json();
        assert.deepEqual(json, { error: 'Verification email could not be sent. Please try later.' });
        assert.equal(otpRow, null, 'OTP row must be rolled back after ' + mode);
      }
      assert.equal(cleanupCalls.length, 4);
      assert.equal(loggedInfo.length, 0);
      assert.deepEqual(loggedErr, Array(4).fill('OTP delivery failed: EMAIL_PROVIDER_ERROR'));
      assert.equal(JSON.stringify(loggedErr).includes('${secretKey}'), false);
      origInfo('STEP123J_PHASE3_PASS');
    } finally {
      console.error = origErr;
      console.info = origInfo;
      await pool.end();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: backendDir,
    env: {
      ...process.env,
      CHATZY_DISABLE_DOTENV: '1',
      NODE_ENV: 'production',
      DB_SSL: 'true',
      DEV_PRINT_OTP: 'false',
      RESEND_API_KEY: secretKey,
      EMAIL_FROM: 'chatZy <noreply@send.example.test>'
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000
  });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('STEP123J_PHASE3_PASS'), res.stdout + res.stderr);
});
