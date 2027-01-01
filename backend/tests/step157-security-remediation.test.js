import './helpers/unit-env.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http, { createServer } from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import express from 'express';
import { config } from '../src/config.js';
import { pool as unusedPool } from '../src/db.js';
import {
  apiErrorHandler,
  hasDisallowedPollingContentType,
  hasMalformedSecurityHeaders,
  hasUntrustedHttpOrigin,
  parseStrictOrigin
} from '../src/http-errors.js';
import { otpHash } from '../src/auth-utils.js';
import { createAuthRouter } from '../src/auth-routes.js';
import { DatabaseAdmission } from '../src/db-admission.js';
import { createIntegratedHarness, fid } from './helpers/integrated-runtime.js';

const frontendRequire = createRequire(new URL('../../frontend/package.json', import.meta.url));
const clientIO = frontendRequire('socket.io-client').io;

after(() => unusedPool.end());

function rawTcpHttpRequest(port, rawPayload, { closeAfterMs = 1200 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(rawPayload);
    });
    let data = '';
    const timer = setTimeout(() => {
      sock.destroy();
      resolve({ statusLine: data.split('\r\n')[0] || '', raw: data });
    }, closeAfterMs);
    sock.on('data', chunk => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n\r\n')) {
        const [head, body = ''] = data.split('\r\n\r\n');
        const statusLine = head.split('\r\n')[0] || '';
        const cl = /Content-Length:\s*(\d+)/i.exec(head);
        if (statusLine.includes(' 101 ') || !cl || Buffer.byteLength(body) >= Number(cl[1])) {
          clearTimeout(timer);
          sock.destroy();
          resolve({ statusLine, head, body, raw: data });
        }
      }
    });
    sock.on('end', () => {
      clearTimeout(timer);
      const [head = '', body = ''] = data.split('\r\n\r\n');
      resolve({ statusLine: head.split('\r\n')[0] || '', head, body, raw: data });
    });
    sock.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function httpGetRaw(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('Step 1.57 F-56-01: strict Origin, Referer, Content-Type, Fetch Metadata, and rawHeaders unit validation', () => {
  const allowed = ['https://app.chatzy.test', 'https://admin.chatzy.test'];

  // 1. parseStrictOrigin validates full serialized origin without accepting trailing paths, queries, commas, credentials, or whitespace
  assert.equal(parseStrictOrigin('https://app.chatzy.test'), 'https://app.chatzy.test');
  assert.equal(parseStrictOrigin('http://localhost:5173'), 'http://localhost:5173');
  assert.equal(parseStrictOrigin('http://[::1]:5173'), 'http://[::1]:5173');
  for (const badOrigin of [
    '',
    'null',
    ' https://app.chatzy.test',
    'https://app.chatzy.test ',
    'https://app.chatzy.test\t',
    'https://app.chatzy.test\r',
    'https://app.chatzy.test\n',
    'https://app.chatzy.test\x00',
    'https://app.chatzy.test\v',
    'ht\ttps://app.chatzy.test',
    'https://app.chatzy.test/',
    'https://app.chatzy.test/path',
    'https://app.chatzy.test?x=1',
    'https://app.chatzy.test#frag',
    'https://app.chatzy.test:443',
    'HTTPS://app.chatzy.test',
    'https://user@app.chatzy.test',
    'https://user:pass@app.chatzy.test',
    'https://app.chatzy.test, https://evil.example',
    'https://app.chatzy.test,https://evil.example',
    'https://app.chatzy.test https://evil.example',
    'ftp://app.chatzy.test',
    'javascript:alert(1)'
  ]) {
    assert.equal(parseStrictOrigin(badOrigin), null, `Expected parseStrictOrigin reject for ${JSON.stringify(badOrigin)}`);
    assert.equal(hasUntrustedHttpOrigin({ headers: { origin: badOrigin } }, allowed), true);
  }

  // 2. Duplicate security-sensitive headers via rawHeaders fail closed; benign proxy header duplicates remain allowed
  for (const dupRaw of [
    ['Origin', 'https://app.chatzy.test', 'Origin', 'https://evil.example'],
    ['Origin', 'https://app.chatzy.test', 'origin', 'https://app.chatzy.test'],
    ['Referer', 'https://app.chatzy.test/', 'Referer', 'https://evil.example/'],
    ['Content-Type', 'application/json', 'Content-Type', 'application/x-www-form-urlencoded'],
    ['Sec-Fetch-Site', 'same-origin', 'Sec-Fetch-Site', 'cross-site'],
    ['Sec-Fetch-Mode', 'cors', 'Sec-Fetch-Mode', 'navigate'],
    ['Origin ', 'https://app.chatzy.test'],
    ['Origin', 'https://app.chatzy.test\u0000'],
    ['Referer', 'https://app.chatzy.test/\t'],
    ['Origin']
  ]) {
    assert.equal(
      hasUntrustedHttpOrigin({ headers: {}, rawHeaders: dupRaw }, allowed, { rejectFormContentType: true }),
      true,
      `Expected rawHeaders reject for ${JSON.stringify(dupRaw)}`
    );
    assert.equal(hasMalformedSecurityHeaders({ headers: {}, rawHeaders: dupRaw }), true);
  }
  assert.equal(
    hasUntrustedHttpOrigin(
      {
        headers: { origin: 'https://app.chatzy.test' },
        rawHeaders: [
          'Via', '1.1 proxy-a',
          'Via', '1.1 proxy-b',
          'X-Forwarded-For', '203.0.113.1',
          'X-Forwarded-For', '203.0.113.2',
          'Origin', 'https://app.chatzy.test'
        ]
      },
      allowed
    ),
    false
  );

  // 3. Conflicting allowlisted Origin vs allowlisted Referer is rejected; matching passes
  assert.equal(
    hasUntrustedHttpOrigin({ headers: { origin: 'https://app.chatzy.test', referer: 'https://admin.chatzy.test/' } }, allowed),
    true
  );
  assert.equal(
    hasUntrustedHttpOrigin({ headers: { origin: 'https://app.chatzy.test', referer: 'https://app.chatzy.test/discover?tags=a,b' } }, allowed),
    false
  );

  // 4. Ambiguous / comma-joined / control-char Referer rejected
  for (const badRef of [
    'https://app.chatzy.test/, https://evil.example/',
    'https://app.chatzy.test/,https://evil.example/',
    'https://app.chatzy.test/,//evil.example/',
    'https://app.chatzy.test/ evil',
    'https://app.chatzy.test/\t',
    'https://app.chatzy.test/\u0000',
    'https://user@app.chatzy.test/',
    'https://@app.chatzy.test/',
    'data:text/html,hi'
  ]) {
    assert.equal(hasUntrustedHttpOrigin({ headers: { referer: badRef } }, allowed), true, `Expected Referer reject for ${JSON.stringify(badRef)}`);
  }

  // 5. Comma-joined & malformed Content-Type cannot bypass form restrictions on API or polling POST
  for (const badCt of [
    'application/x-www-form-urlencoded, application/json',
    'application/json, application/x-www-form-urlencoded',
    'multipart/form-data; boundary=abc, application/json',
    'application/json; charset=utf-8, text/plain',
    'application/json; invalid-param',
    'application/json;;charset=utf-8',
    '; charset=utf-8',
    'application',
    'application/json\t',
    'application/json\u0000',
    '   ',
    ''
  ]) {
    assert.equal(
      hasUntrustedHttpOrigin({ headers: { origin: 'https://app.chatzy.test', 'content-type': badCt } }, allowed, { rejectFormContentType: true }),
      true,
      `API must reject Content-Type ${JSON.stringify(badCt)}`
    );
    assert.equal(
      hasDisallowedPollingContentType({ headers: { 'content-type': badCt } }),
      true,
      `Polling POST must reject Content-Type ${JSON.stringify(badCt)}`
    );
  }
  assert.equal(
    hasDisallowedPollingContentType({ headers: { 'content-type': 'text/plain, application/x-www-form-urlencoded' } }),
    true
  );
  assert.equal(
    hasDisallowedPollingContentType({ headers: { 'content-type': 'text/plain;charset=UTF-8' } }),
    false
  );
  assert.equal(
    hasUntrustedHttpOrigin({ headers: { origin: 'https://app.chatzy.test', 'content-type': 'application/json; charset=utf-8' } }, allowed, { rejectFormContentType: true }),
    false
  );

  // 6. Missing Origin + cross-site Fetch Metadata stays rejected; bare non-browser callers remain allowed
  assert.equal(hasUntrustedHttpOrigin({ headers: { 'sec-fetch-site': 'cross-site' } }, allowed), true);
  assert.equal(hasUntrustedHttpOrigin({ headers: {} }, allowed), false);
  assert.equal(hasUntrustedHttpOrigin({ headers: { 'sec-fetch-mode': 'cors' } }, allowed), false);
});

test('Step 1.57 F-56-01: real TCP duplicate/ambiguous header smuggling blocked on HTTP, CORS, polling POST, and WebSocket upgrades', async t => {
  const origin = 'https://app.chatzy.test';
  const evilOrigin = 'https://evil.example';
  for (const enabled of [false, true]) {
    const h = createIntegratedHarness(t, {
      enabled,
      webOrigins: [origin, 'https://admin.chatzy.test'],
      collegeDomains: ['college.test'],
      useRealClock: true,
      rateLimitEnabled: false
    });
    await h.runtime.start({ listen: true });
    const port = h.runtime.httpServer.address().port;
    const tok = h.token(1, 1001);

    // 1. Duplicate Referer (trusted-first AND evil-first) on /api/auth/logout rejected 403
    for (const refPair of [
      `Referer: ${origin}/\r\nReferer: ${evilOrigin}/\r\n`,
      `Referer: ${evilOrigin}/\r\nReferer: ${origin}/\r\n`
    ]) {
      const r = await rawTcpHttpRequest(
        port,
        `POST /api/auth/logout HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: chatzy_session=${tok}\r\n${refPair}Content-Length: 0\r\nConnection: close\r\n\r\n`
      );
      assert.ok(r.statusLine.startsWith('HTTP/1.1 403 '), `Expected 403 for ${refPair}, got ${r.statusLine}`);
    }

    // 2. Duplicate Content-Type (JSON-first AND form-first) and comma-joined Content-Type on /api/auth/logout rejected 403
    for (const ctLines of [
      `Content-Type: application/json\r\nContent-Type: application/x-www-form-urlencoded\r\n`,
      `Content-Type: application/x-www-form-urlencoded\r\nContent-Type: application/json\r\n`,
      `Content-Type: application/x-www-form-urlencoded, application/json\r\n`,
      `Content-Type: application/json, application/x-www-form-urlencoded\r\n`
    ]) {
      const r = await rawTcpHttpRequest(
        port,
        `POST /api/auth/logout HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nCookie: chatzy_session=${tok}\r\n${ctLines}Content-Length: 2\r\nConnection: close\r\n\r\n{}`
      );
      assert.ok(r.statusLine.startsWith('HTTP/1.1 403 '), `Expected 403 for ${ctLines}, got ${r.statusLine}`);
    }

    // 3. Duplicate Origin on GET /api/auth/me (CORS) & Socket.IO polling & WS upgrade rejected before session/CORS reflection
    for (const origLines of [
      `Origin: ${origin}\r\nOrigin: ${evilOrigin}\r\n`,
      `Origin: ${evilOrigin}\r\nOrigin: ${origin}\r\n`,
      `Origin: ${origin}, ${evilOrigin}\r\n`
    ]) {
      const rMe = await rawTcpHttpRequest(
        port,
        `GET /api/auth/me HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: chatzy_session=${tok}\r\n${origLines}Connection: close\r\n\r\n`
      );
      assert.ok(rMe.statusLine.startsWith('HTTP/1.1 403 '), `Expected 403 on GET /api/auth/me, got ${rMe.statusLine}`);
      assert.equal(/Access-Control-Allow-Origin/i.test(rMe.head || ''), false);

      const rPoll = await rawTcpHttpRequest(
        port,
        `GET /socket.io/?EIO=4&transport=polling HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: chatzy_session=${tok}\r\n${origLines}Connection: close\r\n\r\n`
      );
      assert.ok(rPoll.statusLine.startsWith('HTTP/1.1 403 '), `Expected 403 on polling GET, got ${rPoll.statusLine}`);

      const rWs = await rawTcpHttpRequest(
        port,
        `GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nCookie: chatzy_session=${tok}\r\n${origLines}\r\n`
      );
      assert.equal(rWs.statusLine.startsWith('HTTP/1.1 101 '), false);
      assert.ok(rWs.statusLine.startsWith('HTTP/1.1 400 '), `Expected 400 upgrade abort, got ${rWs.statusLine}`);
    }

    // 4. Missing Origin + cross-site Fetch Metadata rejected on WS upgrade and API POST
    const rWsCrossSite = await rawTcpHttpRequest(
      port,
      `GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-Fetch-Site: cross-site\r\nCookie: chatzy_session=${tok}\r\n\r\n`
    );
    assert.ok(rWsCrossSite.statusLine.startsWith('HTTP/1.1 400 '));

    // 5. Conflicting allowlisted Origin + Referer rejected 403 on API POST, polling GET, and WS upgrade
    const rConflict = await rawTcpHttpRequest(
      port,
      `POST /api/auth/logout HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nReferer: https://admin.chatzy.test/mod\r\nCookie: chatzy_session=${tok}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`
    );
    assert.ok(rConflict.statusLine.startsWith('HTTP/1.1 403 '));
    const rConflictPoll = await rawTcpHttpRequest(
      port,
      `GET /socket.io/?EIO=4&transport=polling HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nReferer: https://admin.chatzy.test/mod\r\nCookie: chatzy_session=${tok}\r\nConnection: close\r\n\r\n`
    );
    assert.ok(rConflictPoll.statusLine.startsWith('HTTP/1.1 403 '));
    const rConflictWs = await rawTcpHttpRequest(
      port,
      `GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: ${origin}\r\nReferer: https://admin.chatzy.test/mod\r\nCookie: chatzy_session=${tok}\r\n\r\n`
    );
    assert.ok(rConflictWs.statusLine.startsWith('HTTP/1.1 400 '));

    // 6. Polling POST with valid sid blocks duplicate/comma-joined/malformed Content-Type while allowing clean text/plain + duplicate benign headers
    const open = await httpGetRaw(port, '/socket.io/?EIO=4&transport=polling', {
      Origin: origin,
      Cookie: `chatzy_session=${tok}`
    });
    assert.equal(open.status, 200);
    const sid = JSON.parse(open.body.slice(1)).sid;

    for (const badPollCt of [
      `Content-Type: text/plain\r\nContent-Type: application/x-www-form-urlencoded\r\n`,
      `Content-Type: application/x-www-form-urlencoded\r\nContent-Type: text/plain\r\n`,
      `Content-Type: text/plain, application/x-www-form-urlencoded\r\n`,
      `Content-Type: application/x-www-form-urlencoded, text/plain\r\n`,
      `Content-Type: text/plain; ;charset=UTF-8\r\n`
    ]) {
      const rPollPost = await rawTcpHttpRequest(
        port,
        `POST /socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nCookie: chatzy_session=${tok}\r\n${badPollCt}Content-Length: 2\r\nConnection: close\r\n\r\n40`
      );
      assert.ok(rPollPost.statusLine.startsWith('HTTP/1.1 403 '), `Expected 403 polling POST for ${badPollCt}, got ${rPollPost.statusLine}`);
    }

    const okPollPost = await rawTcpHttpRequest(
      port,
      `POST /socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nX-Forwarded-For: 203.0.113.10\r\nX-Forwarded-For: 203.0.113.11\r\nCookie: chatzy_session=${tok}\r\nContent-Type: text/plain;charset=UTF-8\r\nContent-Length: 2\r\nConnection: close\r\n\r\n40`
    );
    assert.ok(okPollPost.statusLine.startsWith('HTTP/1.1 200 '), `Expected valid polling POST 200, got ${okPollPost.statusLine}`);
    h.runtime.io.engine.clients[sid]?.close(true);

    // 7. Legitimate bare non-browser WebSocket and bare POST /api/auth/logout remain permitted
    const wsOk = await new Promise(resolve => {
      const sock = clientIO(`http://127.0.0.1:${port}`, {
        transports: ['websocket'],
        reconnection: false,
        extraHeaders: { Cookie: `chatzy_session=${tok}` }
      });
      const tm = setTimeout(() => { sock.close(); resolve(false); }, 1500);
      sock.on('authenticated', () => { clearTimeout(tm); sock.close(); resolve(true); });
      sock.on('connect_error', () => { clearTimeout(tm); sock.close(); resolve(false); });
    });
    assert.equal(wsOk, true);

    const bareLogout = await rawTcpHttpRequest(
      port,
      `POST /api/auth/logout HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: chatzy_session=${tok}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`
    );
    assert.ok(bareLogout.statusLine.startsWith('HTTP/1.1 200 '));
  }
});

test('Step 1.57 F-56-02: only initial verification_otps INSERT ER_DUP_ENTRY maps to 429; all other phases fail closed 500 with rollback and release', async t => {
  const now = 2000000000000;
  t.mock.method(Date, 'now', () => now);
  const otpsSent = [];
  t.mock.method(console, 'info', line => {
    const m = /\[DEVELOPMENT OTP\]\s+(\S+)\s+—\s+(\d{6})$/.exec(String(line));
    if (m) otpsSent.push({ email: m[1], code: m[2] });
  });
  t.mock.method(console, 'error', () => {});

  const makePhaseFaultHarness = ({ initialOtp = null, injectAt = null, dupVariant = { code: 'ER_DUP_ENTRY', errno: 1062 } } = {}) => {
    const otps = new Map();
    if (initialOtp) otps.set(initialOtp.email, { ...initialOtp });
    const users = new Map([
      ['active@college.test', { id: fid(1), email: 'active@college.test', display_name: 'Active', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'active' }]
    ]);
    const stats = { acquisitions: 0, commits: 0, rollbacks: 0, releases: 0 };
    let failOnceConsumed = false;

    const makeError = () => Object.assign(new Error(`Injected error at ${injectAt}`), dupVariant);

    return {
      otps,
      stats,
      pool: {
        async getConnection() {
          stats.acquisitions++;
          const txOtps = new Map([...otps].map(([k, v]) => [k, { ...v }]));
          let released = false;
          return {
            async beginTransaction() {},
            async commit() {
              stats.commits++;
              if (injectAt === 'commit' && !failOnceConsumed) {
                failOnceConsumed = true;
                throw makeError();
              }
              otps.clear();
              for (const [k, v] of txOtps) otps.set(k, v);
            },
            async rollback() {
              stats.rollbacks++;
            },
            release() {
              if (!released) {
                released = true;
                stats.releases++;
              }
            },
            async execute(sql, vals = []) {
              const q = sql.replace(/\s+/g, ' ').trim();
              if (q.startsWith('SELECT sent_count')) {
                if (injectAt === 'select-otp') throw makeError();
                const row = txOtps.get(vals[0]);
                return [row ? [{ ...row }] : []];
              }
              if (q.startsWith('SELECT display_name')) {
                if (injectAt === 'select-user') throw makeError();
                const u = users.get(vals[0]);
                return [u ? [{ ...u }] : []];
              }
              if (q.startsWith('UPDATE verification_otps SET display_name=?')) {
                if (injectAt === 'update-otp') throw makeError();
                const existing = txOtps.get(vals[6]) ?? {};
                txOtps.set(vals[6], {
                  ...existing,
                  email: vals[6],
                  display_name: vals[0],
                  otp_hash: vals[1],
                  expires_at: vals[2],
                  attempts: 0,
                  sent_count: vals[3],
                  sent_window_started_at: vals[4],
                  last_sent_at: vals[5]
                });
                return [{ affectedRows: 1 }];
              }
              if (q.startsWith('INSERT INTO verification_otps')) {
                if (injectAt === 'insert-otp') throw makeError();
                txOtps.set(vals[0], {
                  email: vals[0],
                  display_name: vals[1],
                  otp_hash: vals[2],
                  expires_at: vals[3],
                  attempts: 0,
                  sent_count: vals[4],
                  sent_window_started_at: vals[5],
                  last_sent_at: vals[6]
                });
                return [{ affectedRows: 1 }];
              }
              throw new Error(`Unexpected SQL: ${q}`);
            }
          };
        },
        async execute() { return [[]]; }
      }
    };
  };

  const runOtpPost = async (pool, body) => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', createAuthRouter({ database: pool, collegeDomains: ['college.test'] }));
    app.use(apiErrorHandler);
    const srv = createServer(app);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    try {
      return await fetch(`http://127.0.0.1:${srv.address().port}/api/auth/request-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    } finally {
      await new Promise(r => srv.close(r));
      srv.closeAllConnections();
    }
  };

  // 1. User SELECT duplicate-key error -> 500 (never 429), rolled back, released, 0 emails sent
  for (const modeBody of [
    { email: 'active@college.test', mode: 'signin' },
    { email: 'unknown@college.test', mode: 'signin' }
  ]) {
    const hSelUser = makePhaseFaultHarness({ injectAt: 'select-user' });
    const sentBefore = otpsSent.length;
    const res = await runOtpPost(hSelUser.pool, modeBody);
    assert.equal(res.status, 500);
    assert.equal(hSelUser.stats.rollbacks, 1);
    assert.equal(hSelUser.stats.releases, hSelUser.stats.acquisitions);
    assert.equal(otpsSent.length, sentBefore);
  }

  // 2. Existing OTP SELECT duplicate-key error -> 500, rolled back, released, 0 emails sent
  const hSelOtp = makePhaseFaultHarness({ injectAt: 'select-otp' });
  const sentBeforeSelOtp = otpsSent.length;
  const resSelOtp = await runOtpPost(hSelOtp.pool, { email: 'new@college.test', displayName: 'New User', adultAttested: true });
  assert.equal(resSelOtp.status, 500);
  assert.equal(hSelOtp.stats.rollbacks, 1);
  assert.equal(hSelOtp.stats.releases, hSelOtp.stats.acquisitions);
  assert.equal(otpsSent.length, sentBeforeSelOtp);

  // 3. OTP UPDATE duplicate-key error (after prior cooldown elapsed) -> 500, rolled back, released, 0 emails, existing row preserved
  const hUpd = makePhaseFaultHarness({
    initialOtp: {
      email: 'active@college.test',
      display_name: 'Active',
      otp_hash: 'old-hash',
      expires_at: now - 1000,
      attempts: 0,
      sent_count: 1,
      sent_window_started_at: now - 120000,
      last_sent_at: now - 120000
    },
    injectAt: 'update-otp'
  });
  const sentBeforeUpd = otpsSent.length;
  const resUpd = await runOtpPost(hUpd.pool, { email: 'active@college.test', mode: 'signin' });
  assert.equal(resUpd.status, 500);
  assert.equal(hUpd.stats.rollbacks, 1);
  assert.equal(hUpd.stats.releases, hUpd.stats.acquisitions);
  assert.equal(otpsSent.length, sentBeforeUpd);
  assert.equal(hUpd.otps.get('active@college.test')?.otp_hash, 'old-hash');

  // 4. Initial OTP INSERT duplicate-key error (by code OR by errno) -> 429 neutral cooldown, rolled back, released, 0 emails; non-dup errors -> 500
  for (const variant of [{ code: 'ER_DUP_ENTRY' }, { errno: 1062 }]) {
    for (const payload of [
      { email: 'active@college.test', mode: 'signin' },
      { email: 'unknown@college.test', mode: 'signin' },
      { email: 'new@college.test', displayName: 'New User', adultAttested: true }
    ]) {
      const hInsDup = makePhaseFaultHarness({ injectAt: 'insert-otp', dupVariant: variant });
      const sentBefore = otpsSent.length;
      const res = await runOtpPost(hInsDup.pool, payload);
      assert.equal(res.status, 429);
      assert.deepEqual(await res.json(), { error: 'Wait 60 seconds before requesting another code.' });
      assert.equal(hInsDup.stats.rollbacks, 1);
      assert.equal(hInsDup.stats.releases, hInsDup.stats.acquisitions);
      assert.equal(otpsSent.length, sentBefore);
    }
  }
  const hInsOther = makePhaseFaultHarness({ injectAt: 'insert-otp', dupVariant: { code: 'ER_LOCK_DEADLOCK', errno: 1213 } });
  assert.equal((await runOtpPost(hInsOther.pool, { email: 'active@college.test', mode: 'signin' })).status, 500);
  assert.equal(hInsOther.stats.rollbacks, 1);
  assert.equal(hInsOther.stats.releases, hInsOther.stats.acquisitions);

  // 5. Transaction COMMIT duplicate-key error -> 500 (never 429), rolled back, released, 0 emails, retry succeeds 200
  const hCommit = makePhaseFaultHarness({ injectAt: 'commit' });
  const sentBeforeCommitErr = otpsSent.length;
  const failCommit = await runOtpPost(hCommit.pool, { email: 'active@college.test', mode: 'signin' });
  assert.equal(failCommit.status, 500);
  assert.equal(hCommit.stats.rollbacks, 1);
  assert.equal(hCommit.stats.releases, 1);
  assert.equal(hCommit.otps.size, 0);
  assert.equal(otpsSent.length, sentBeforeCommitErr);

  const okRetry = await runOtpPost(hCommit.pool, { email: 'active@college.test', mode: 'signin' });
  assert.equal(okRetry.status, 200);
  assert.equal(hCommit.stats.releases, 2);
  assert.equal(otpsSent.length, sentBeforeCommitErr + 1);
  assert.equal(
    hCommit.otps.get('active@college.test')?.otp_hash,
    otpHash('active@college.test', otpsSent.at(-1).code, config.otpHmacKey)
  );

  // 6. Concurrent initial race across registered, unknown, and register flows preserves <=1 email, release symmetry, and parity
  const makeConcurrentRacePool = () => {
    const otps = new Map();
    const users = new Map([
      ['active@college.test', { id: fid(1), email: 'active@college.test', display_name: 'Active', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'active' }]
    ]);
    const stats = { acquisitions: 0, releases: 0 };
    const insertLocks = new Map();
    const acquireLock = async key => {
      while (insertLocks.has(key)) await insertLocks.get(key);
      let rel;
      const p = new Promise(r => { rel = r; });
      insertLocks.set(key, p);
      return () => { insertLocks.delete(key); rel(); };
    };
    let selectCount = 0;
    let releaseBarrier;
    let barrier = new Promise(r => { releaseBarrier = r; });
    return {
      stats,
      resetBarrier() {
        selectCount = 0;
        barrier = new Promise(r => { releaseBarrier = r; });
      },
      pool: {
        async getConnection() {
          stats.acquisitions++;
          const txOtps = new Map([...otps].map(([k, v]) => [k, { ...v }]));
          const held = [];
          let released = false;
          const releaseLocks = () => { while (held.length) held.pop()(); };
          return {
            async beginTransaction() {},
            async commit() {
              otps.clear();
              for (const [k, v] of txOtps) otps.set(k, v);
              releaseLocks();
            },
            async rollback() { releaseLocks(); },
            release() {
              releaseLocks();
              if (!released) { released = true; stats.releases++; }
            },
            async execute(sql, vals = []) {
              const q = sql.replace(/\s+/g, ' ').trim();
              if (q.startsWith('SELECT sent_count')) {
                const row = otps.get(vals[0]);
                if (!row) {
                  selectCount++;
                  if (selectCount === 2) releaseBarrier();
                  await Promise.race([barrier, new Promise(r => setTimeout(r, 30))]);
                }
                return [row ? [{ ...row }] : []];
              }
              if (q.startsWith('SELECT display_name')) {
                const u = users.get(vals[0]);
                return [u ? [{ ...u }] : []];
              }
              if (q.startsWith('INSERT INTO verification_otps')) {
                held.push(await acquireLock(vals[0]));
                if (otps.has(vals[0])) {
                  throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY', errno: 1062 });
                }
                txOtps.set(vals[0], {
                  email: vals[0], display_name: vals[1], otp_hash: vals[2], expires_at: vals[3],
                  attempts: 0, sent_count: vals[4], sent_window_started_at: vals[5], last_sent_at: vals[6]
                });
                return [{ affectedRows: 1 }];
              }
              throw new Error(`Unexpected SQL: ${q}`);
            }
          };
        },
        async execute() { return [[]]; }
      }
    };
  };

  const raceDb = makeConcurrentRacePool();
  const raceApp = express();
  raceApp.use(express.json());
  raceApp.use('/api/auth', createAuthRouter({ database: raceDb.pool, collegeDomains: ['college.test'] }));
  raceApp.use(apiErrorHandler);
  const raceSrv = createServer(raceApp);
  await new Promise(r => raceSrv.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => raceSrv.close(r)); raceSrv.closeAllConnections(); });
  const raceUrl = `http://127.0.0.1:${raceSrv.address().port}/api/auth/request-otp`;

  const sentBeforeRegRace = otpsSent.length;
  const regPair = await Promise.all([
    fetch(raceUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'active@college.test', mode: 'signin' }) }),
    fetch(raceUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'active@college.test', mode: 'signin' }) })
  ]);
  const regJson = await Promise.all(regPair.map(async r => ({ status: r.status, body: await r.json() })));
  regJson.sort((a, b) => a.status - b.status);
  assert.deepEqual(regJson.map(x => x.status), [200, 429]);
  assert.equal(otpsSent.length - sentBeforeRegRace, 1);

  raceDb.resetBarrier();
  const sentBeforeUnkRace = otpsSent.length;
  const unkPair = await Promise.all([
    fetch(raceUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'unknown@college.test', mode: 'signin' }) }),
    fetch(raceUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'unknown@college.test', mode: 'signin' }) })
  ]);
  const unkJson = await Promise.all(unkPair.map(async r => ({ status: r.status, body: await r.json() })));
  unkJson.sort((a, b) => a.status - b.status);
  assert.deepEqual(unkJson, regJson);
  assert.equal(otpsSent.length, sentBeforeUnkRace);

  raceDb.resetBarrier();
  const sentBeforeSignupRace = otpsSent.length;
  const upPair = await Promise.all([
    fetch(raceUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'signup-race@college.test', displayName: 'New User', adultAttested: true }) }),
    fetch(raceUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'signup-race@college.test', displayName: 'New User', adultAttested: true }) })
  ]);
  assert.deepEqual(upPair.map(r => r.status).sort((a, b) => a - b), [200, 429]);
  assert.equal(otpsSent.length - sentBeforeSignupRace, 1);
  assert.equal(raceDb.stats.releases, raceDb.stats.acquisitions);

  // 7. Verify protected admission & pool configuration remain untouched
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
});
