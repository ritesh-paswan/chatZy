import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';
import jwt from 'jsonwebtoken';

export const integrationEnabled = process.env.CHATZY_INTEGRATION === '1';
export const backendDirectory = fileURLToPath(new URL('../..', import.meta.url));
const frontendRequire = createRequire(new URL('../../../frontend/package.json', import.meta.url));
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function liveAuth(options = {}) {
  if (!integrationEnabled) throw new Error('Set CHATZY_INTEGRATION=1 to authorize isolated database fixtures.');
  if (fs.readdirSync(os.tmpdir()).some(name => /^chatzy-auth-fixtures-[a-f0-9-]+\.json$/.test(name))) {
    throw new Error('A previous synthetic-fixture cleanup manifest remains; recover its exact records before another live run.');
  }
  const envPath = path.join(backendDirectory, '.env');
  const envBefore = fs.readFileSync(envPath);
  const local = dotenv.parse(envBefore);
  if (local.DB_NAME !== 'chatzy' || local.DB_SSL !== 'true' || !local.DB_PASSWORD || /^(your-|replace-)/i.test(local.DB_PASSWORD)) {
    throw new Error('Integration requires configured TLS credentials for the dedicated chatzy database.');
  }
  const runId = randomUUID();
  const domain = `auth-${runId}.test`;
  const port = await freePort();
  const origin = options.origin || 'http://localhost:5174';
  const jwtSecret = randomBytes(32).toString('hex');
  const otpHmacKey = randomBytes(32).toString('hex');
  const owned = new Set();
  const ownedUsers = new Map();
  const ownedSessions = new Map();
  const openSockets = new Set();
  const manifestPath = path.join(os.tmpdir(), `chatzy-auth-fixtures-${runId}.json`);
  const codes = new Map();
  const serverErrors = [];
  let db;
  let child;
  let listenHost;
  let cleaned = false;
  let setupStage = 'TLS fixture connection';
  function saveManifest() {
    fs.writeFileSync(manifestPath, JSON.stringify({ database: 'chatzy', runId, domain, emails: [...owned], users: [...ownedUsers].map(([id, email]) => ({ id, email })), sessions: [...ownedSessions].map(([id, userId]) => ({ id, userId })) }), { mode: 0o600 });
  }
  try {
    db = await mysql.createConnection({ host: local.DB_HOST.trim(), port: Number(local.DB_PORT || 4000), user: local.DB_USER.trim(), password: local.DB_PASSWORD.trim(), database: 'chatzy', ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true }, connectTimeout: 30000 });
    if (!db.connection.stream.encrypted || !db.connection.stream.authorized) throw new Error('TLS verification failed.');
    const execute = db.execute.bind(db);
    db.execute = async (sql, values) => {
      try { return await execute({ sql, timeout: 45000 }, values); }
      catch (error) { throw new Error('Isolated fixture SQL failed: ' + (/^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'DATABASE_ERROR')); }
    };
    setupStage = 'isolated backend startup';
    child = spawn(process.execPath, ['src/server.js'], { cwd: backendDirectory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...local, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: options.nodeEnv || 'development', TRUST_PROXY_HOPS: '0', COOKIE_SAMESITE: 'lax', WEB_ORIGINS: origin, ALLOWED_COLLEGE_DOMAINS: domain, DEV_PRINT_OTP: 'true', RESEND_API_KEY: '', EMAIL_FROM: '', JWT_SECRET: jwtSecret, OTP_HMAC_KEY: otpHmacKey } });
    createInterface({ input: child.stdout }).on('line', line => {
      const listener = /^chatZy API listening at http:\/\/([^:]+):\d+$/.exec(line);
      if (listener) listenHost = listener[1];
      const match = /^\[DEVELOPMENT OTP\]\s+(\S+)\s+.+\s+(\d{6})$/.exec(line);
      if (match && match[1].endsWith(`@${domain}`)) codes.set(match[1], match[2]);
    });
    createInterface({ input: child.stderr }).on('line', line => { if (line.trim()) serverErrors.push(line.startsWith('API error:') ? 'API error (details suppressed)' : 'server diagnostic (details suppressed)'); });
    const base = `http://localhost:${port}`;
    let ready = false;
    for (let attempt = 0; attempt < 600; attempt++) {
      if (child.exitCode !== null) break;
      try { if ((await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) })).status === 200) { ready = true; break; } } catch {}
      await pause(100);
    }
    if (!ready) throw new Error('Isolated backend did not become healthy; sensitive diagnostics suppressed.');

    async function account(label) {
      if (!/^[a-z0-9.-]+$/.test(label)) throw new Error('Invalid synthetic account label.');
      const email = `${label}@${domain}`;
      const [existing] = await db.execute('SELECT email FROM users WHERE email=? UNION ALL SELECT email FROM verification_otps WHERE email=?', [email, email]);
      if (existing.length) throw new Error('Synthetic identifier collision; no record will be reused.');
      owned.add(email);
      // Persist exact ownership before a request can write a fixture, for interruption recovery.
      saveManifest();
      return email;
    }
    function requireOwned(email) { if (!owned.has(email) || !email.endsWith(`@${domain}`)) throw new Error('Fixture must belong to this exact integration run.'); }
    async function sessionFixture(userId, email, { expiresAt = Date.now() + 300000, revokedAt = null } = {}) {
      requireOwned(email);
      const [users] = await db.execute('SELECT id FROM users WHERE id=? AND email=? AND college_domain=?', [userId, email, domain]);
      if (users.length !== 1) throw new Error('Session fixture owner is not part of this exact run.');
      const id = randomUUID(); ownedUsers.set(userId, email); ownedSessions.set(id, userId); saveManifest();
      await db.execute('INSERT INTO auth_sessions (id,user_id,created_at,expires_at,revoked_at) VALUES (?,?,?,?,?)', [id, userId, Date.now(), expiresAt, revokedAt]);
      const token = jwt.sign({}, jwtSecret, { subject: userId, jwtid: id, issuer: 'chatzy-api', audience: 'chatzy-web', expiresIn: '5m' });
      return { id, cookie: 'chatzy_session=' + token };
    }
    async function request(route, { method = 'GET', body, cookie, requestOrigin = origin, rawBody, headers = {} } = {}) {
      const response = await fetch(base + '/api' + route, { method, headers: { Origin: requestOrigin, ...(body !== undefined || rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60000) });
      const data = await response.json().catch(() => null);
      const setCookie = response.headers.get('set-cookie') || '';
      return { status: response.status, body: data, headers: response.headers, setCookie, cookie: setCookie.split(';')[0] };
    }
    async function code(email) {
      requireOwned(email);
      for (let attempt = 0; attempt < 100; attempt++) { if (codes.has(email)) return codes.get(email); await pause(20); }
      throw new Error('Development OTP was not captured privately.');
    }
    async function socket(cookie, requestOrigin = origin, keepOpen = false) {
      const { io } = frontendRequire('socket.io-client');
      return new Promise(resolve => {
        const client = io(base, { transports: ['websocket'], reconnection: false, forceNew: true, timeout: 45000, extraHeaders: { Origin: requestOrigin, ...(cookie ? { Cookie: cookie } : {}) } });
        openSockets.add(client); client.on('disconnect', () => openSockets.delete(client));
        const timer = setTimeout(() => { resolve({ connected: false, error: 'timeout' }); openSockets.delete(client); client.disconnect(); }, 60000);
        client.on('authenticated', data => { clearTimeout(timer); resolve({ connected: true, userId: data.userId, ...(keepOpen ? { client } : {}) }); if (!keepOpen) client.disconnect(); });
        client.on('connect_error', error => { clearTimeout(timer); resolve({ connected: false, error: error.message }); openSockets.delete(client); client.disconnect(); });
        client.once('disconnect', () => { clearTimeout(timer); resolve({ connected: false, error: 'Authentication required' }); });
      });
    }
    async function cleanup() {
      if (cleaned) return;
      cleaned = true;
      for (const socket of openSockets) socket.disconnect();
      if (child.exitCode === null) child.kill();
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), pause(1000)]);
      try {
        let remaining = 0;
        for (const email of owned) {
          requireOwned(email);
          await db.execute('DELETE FROM verification_otps WHERE email=?', [email]);
          const [users] = await db.execute('SELECT id FROM users WHERE email=? AND college_domain=?', [email, domain]);
          for (const user of users) {
            ownedUsers.set(user.id, email);
            const [sessions] = await db.execute('SELECT id FROM auth_sessions WHERE user_id=?', [user.id]);
            for (const session of sessions) ownedSessions.set(session.id, user.id);
            saveManifest();
            for (const session of sessions) await db.execute('DELETE FROM auth_sessions WHERE id=? AND user_id=?', [session.id, user.id]);
            await db.execute('DELETE FROM users WHERE id=? AND email=? AND college_domain=?', [user.id, email, domain]);
          }
          const [rows] = await db.execute('SELECT email FROM users WHERE email=? UNION ALL SELECT email FROM verification_otps WHERE email=?', [email, email]);
          remaining += rows.length;
        }
        for (const [id, userId] of ownedSessions) {
          const [rows] = await db.execute('SELECT id FROM auth_sessions WHERE id=? AND user_id=?', [id, userId]); remaining += rows.length;
        }
        const envPreserved = fs.readFileSync(envPath).equals(envBefore);
        console.info(JSON.stringify({ integrationCleanup: { runId, exactSyntheticAccountsTracked: owned.size, exactSessionsTracked: ownedSessions.size, remainingRecords: remaining, originalEnvironmentFilePreserved: envPreserved } }));
        if (remaining || !envPreserved) throw new Error('Integration cleanup or environment preservation failed.');
        if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
      } catch {
        console.error(JSON.stringify({ integrationCleanupIncomplete: true, runId, exactFixtureManifest: manifestPath }));
        throw new Error('Fixture cleanup is incomplete; recover only the exact identifiers in the retained manifest.');
      } finally { await db.end().catch(() => {}); }
    }
    return { db, base, origin, domain, runId, listenHost, jwtSecret, otpHmacKey, account, requireOwned, request, code, socket, sessionFixture, cleanup, serverErrors, codes };
  } catch (error) {
    if (child && child.exitCode === null) child.kill();
    if (db) await db.end().catch(() => {});
    const code = /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'SETUP_FAILED';
    throw new Error(`Live integration setup failed at ${setupStage}: ${code}; credentials suppressed.`);
  }
}
