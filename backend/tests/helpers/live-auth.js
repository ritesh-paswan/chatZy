import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import jwt from 'jsonwebtoken';
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof, buildSanitizedChildEnv, envFileSnapshotHash, toMysqlConnectionOptions } from '../../src/test-db-env.js';
import { defaultIntegrationStateDirectory, ensureRestrictedIntegrationDirectory, writeRestrictedIntegrationFile } from './integration-acl.js';

export const integrationEnabled = process.env.CHATZY_INTEGRATION === '1';
export const backendDirectory = fileURLToPath(new URL('../..', import.meta.url));
const frontendRequire = createRequire(new URL('../../../frontend/package.json', import.meta.url));
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export const DEFAULT_INTEGRATION_LIMITS = Object.freeze({
  workloadQueries: 180,
  cleanupQueries: 80,
  campaignQueries: 1600,
  poolConnectionLimit: 8,
  sqlTimeoutMs: 45000
});

const CAMPAIGN_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function readCounterState(filePath, key, { expectedCampaignId = null } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, value: 0, parsed: null };
    }
    const readError = new Error('Integration SQL accounting file could not be read.');
    readError.code = 'INTEGRATION_ACCOUNTING_CORRUPTED';
    throw readError;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const parseError = new Error('Integration SQL accounting file is corrupted.');
    parseError.code = 'INTEGRATION_ACCOUNTING_CORRUPTED';
    throw parseError;
  }
  if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed[key]) || parsed[key] < 0) {
    const invalidError = new Error('Integration SQL accounting state is invalid.');
    invalidError.code = 'INTEGRATION_ACCOUNTING_CORRUPTED';
    throw invalidError;
  }
  if (expectedCampaignId !== null && parsed.campaignId !== undefined && parsed.campaignId !== expectedCampaignId) {
    const mismatchError = new Error('Integration SQL campaign ledger identity mismatch.');
    mismatchError.code = 'INTEGRATION_ACCOUNTING_CORRUPTED';
    throw mismatchError;
  }
  return { exists: true, value: parsed[key], parsed };
}

function boundedIntegrationCap(value, fallback, maxAllowed) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > maxAllowed) {
    const error = new Error('Integration budget configuration is invalid.');
    error.code = 'INTEGRATION_CONFIGURATION_INVALID';
    throw error;
  }
  return value;
}

export async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function liveAuth(options = {}) {
  const isEnabled = options.integrationEnabled ?? integrationEnabled;
  if (!isEnabled) throw new Error('Set CHATZY_INTEGRATION=1 to authorize isolated database fixtures.');
  const env = options.env || process.env;
  const dir = options.backendDirectory || backendDirectory;
  const aclDirState = ensureRestrictedIntegrationDirectory(
    options.manifestDirectory || defaultIntegrationStateDirectory(),
    { env, backendDirectory: dir }
  );
  const manifestDirectory = aclDirState.path;
  if (fs.readdirSync(manifestDirectory).some(name => /^chatzy-auth-fixtures-[a-f0-9-]+\.json$/.test(name))) {
    throw new Error('A previous synthetic-fixture cleanup manifest remains; recover its exact records before another live run.');
  }
  const resolveDb = options.resolveIsolatedDb || resolveIsolatedTestDbConfig;
  const isolated = resolveDb({
    env,
    backendDirectory: dir,
    ...(options.protectedFiles ? { protectedFiles: options.protectedFiles } : {})
  });
  assertApprovedDisposableTargetProof(isolated.targetProof, isolated.db);
  const envPath = path.join(dir, '.env');
  const envHashBefore = envFileSnapshotHash(envPath);
  const runId = randomUUID();
  const domain = `auth-${runId}.test`;
  const nextFreePort = options.freePort || freePort;
  const port = await nextFreePort();
  const origin = options.origin || 'http://localhost:5174';
  const jwtSecret = randomBytes(32).toString('hex');
  const otpHmacKey = randomBytes(32).toString('hex');
  const owned = new Set();
  const ownedUsers = new Map();
  const ownedSessions = new Map();
  const openSockets = new Set();
  const manifestPath = path.join(manifestDirectory, `chatzy-auth-fixtures-${runId}.json`);
  const codes = new Map();
  const serverErrors = [];
  const mysqlLib = options.mysql || mysql;
  const spawnFn = options.spawn || spawn;
  const workloadLimit = boundedIntegrationCap(options.workloadLimit, DEFAULT_INTEGRATION_LIMITS.workloadQueries, 500);
  const cleanupLimit = boundedIntegrationCap(options.cleanupLimit, DEFAULT_INTEGRATION_LIMITS.cleanupQueries, 200);
  const campaignLimit = boundedIntegrationCap(options.campaignLimit, DEFAULT_INTEGRATION_LIMITS.campaignQueries, 3000);
  const poolConnectionLimit = boundedIntegrationCap(options.poolConnectionLimit, DEFAULT_INTEGRATION_LIMITS.poolConnectionLimit, 8);
  const rawCampaignId = options.campaignId ?? env.CHATZY_INTEGRATION_CAMPAIGN_ID;
  if (rawCampaignId === undefined || rawCampaignId === null || rawCampaignId === '') {
    const error = new Error('Set CHATZY_INTEGRATION_CAMPAIGN_ID to enforce cumulative SQL budgeting across integration tests.');
    error.code = 'INTEGRATION_CAMPAIGN_REQUIRED';
    throw error;
  }
  if (typeof rawCampaignId !== 'string' || !CAMPAIGN_ID_PATTERN.test(rawCampaignId)) {
    const error = new Error('Invalid CHATZY_INTEGRATION_CAMPAIGN_ID; use 1-64 alphanumeric, hyphen, or underscore characters.');
    error.code = 'INTEGRATION_CONFIGURATION_INVALID';
    throw error;
  }
  const campaignId = rawCampaignId;
  const ledgerPath = options.ledgerPath || path.join(manifestDirectory, `chatzy-integration-ledger-${campaignId}.json`);
  if (typeof ledgerPath !== 'string' || !ledgerPath.trim()) {
    const error = new Error('Invalid integration campaign ledger path.');
    error.code = 'INTEGRATION_CONFIGURATION_INVALID';
    throw error;
  }
  if (options.ledgerPath) {
    const resolvedDir = fs.realpathSync(manifestDirectory);
    const parentReal = fs.existsSync(path.dirname(ledgerPath)) ? fs.realpathSync(path.dirname(ledgerPath)) : path.resolve(path.dirname(ledgerPath));
    if (parentReal !== resolvedDir) {
      const error = new Error('Integration campaign ledger path must remain within manifestDirectory.');
      error.code = 'INTEGRATION_CONFIGURATION_INVALID';
      throw error;
    }
  }
  const meterPath = path.join(manifestDirectory, `chatzy-auth-meter-${runId}.json`);
  const parentMeterPath = path.join(manifestDirectory, `chatzy-auth-parent-meter-${runId}.json`);
  const initialLedger = readCounterState(ledgerPath, 'totalQueries', { expectedCampaignId: campaignId });
  if (initialLedger.value >= campaignLimit) {
    const error = new Error('Integration campaign SQL budget already exhausted.');
    error.code = 'INTEGRATION_CAMPAIGN_BUDGET_EXCEEDED';
    throw error;
  }
  let db;
  let child;
  let listenHost;
  let cleaned = false;
  let inCleanup = false;
  let ledgerRecorded = false;
  let parentMeterVerified = false;
  let manifestVerified = false;
  let parentWorkloadQueries = 0;
  let cleanupQueries = 0;
  let setupStage = 'TLS fixture connection';
  function saveParentMeter() {
    if (fs.existsSync(parentMeterPath) || parentWorkloadQueries > 0) {
      writeRestrictedIntegrationFile(
        parentMeterPath,
        JSON.stringify({ parentQueries: parentWorkloadQueries }),
        { verify: !parentMeterVerified }
      );
      parentMeterVerified = true;
    }
  }
  function saveManifest() {
    writeRestrictedIntegrationFile(
      manifestPath,
      JSON.stringify({ database: 'chatzy', runId, domain, emails: [...owned], users: [...ownedUsers].map(([id, email]) => ({ id, email })), sessions: [...ownedSessions].map(([id, userId]) => ({ id, userId })) }),
      { verify: !manifestVerified }
    );
    manifestVerified = true;
  }
  function currentServerQueries() {
    return readCounterState(meterPath, 'serverQueries').value;
  }
  function readCampaignPriorTotal() {
    return readCounterState(ledgerPath, 'totalQueries', { expectedCampaignId: campaignId }).value;
  }
  function recordCampaignLedger() {
    if (ledgerRecorded) return;
    const statsSnapshot = currentStats();
    const prior = readCounterState(ledgerPath, 'totalQueries', { expectedCampaignId: campaignId });
    const priorWorkload = Number.isInteger(prior.parsed?.workloadQueries) && prior.parsed.workloadQueries >= 0 ? prior.parsed.workloadQueries : 0;
    const priorCleanup = Number.isInteger(prior.parsed?.cleanupQueries) && prior.parsed.cleanupQueries >= 0 ? prior.parsed.cleanupQueries : 0;
    const priorRuns = Number.isInteger(prior.parsed?.runs) && prior.parsed.runs >= 0 ? prior.parsed.runs : 0;
    writeRestrictedIntegrationFile(ledgerPath, JSON.stringify({
      campaignId,
      campaignLimit,
      totalQueries: prior.value + statsSnapshot.totalQueries,
      workloadQueries: priorWorkload + statsSnapshot.workloadQueries,
      cleanupQueries: priorCleanup + statsSnapshot.cleanupQueries,
      runs: priorRuns + 1
    }), { verify: true });
    ledgerRecorded = true;
  }
  function currentStats() {
    const serverWorkloadQueries = currentServerQueries();
    const workloadQueries = parentWorkloadQueries + serverWorkloadQueries;
    return {
      runId,
      campaignId,
      parentWorkloadQueries,
      serverWorkloadQueries,
      workloadQueries,
      cleanupQueries,
      totalQueries: workloadQueries + cleanupQueries,
      limits: {
        workloadQueries: workloadLimit,
        cleanupQueries: cleanupLimit,
        campaignQueries: campaignLimit,
        poolConnectionLimit
      },
      campaignQueriesPrior: initialLedger.value,
      campaignQueriesCumulative: readCampaignPriorTotal()
    };
  }
  function checkAndCountDbSql() {
    if (inCleanup) {
      if (cleanupQueries >= cleanupLimit) {
        const error = new Error('Integration cleanup SQL budget exceeded.');
        error.code = 'INTEGRATION_CLEANUP_BUDGET_EXCEEDED';
        throw error;
      }
      cleanupQueries++;
      return;
    }
    const serverQueries = currentServerQueries();
    if (parentWorkloadQueries + serverQueries >= workloadLimit) {
      const error = new Error('Integration SQL workload budget exceeded.');
      error.code = 'INTEGRATION_SQL_BUDGET_EXCEEDED';
      throw error;
    }
    const campaignPrior = readCampaignPriorTotal();
    if (campaignPrior + parentWorkloadQueries + serverQueries >= campaignLimit) {
      const error = new Error('Integration campaign SQL budget exceeded.');
      error.code = 'INTEGRATION_CAMPAIGN_BUDGET_EXCEEDED';
      throw error;
    }
    parentWorkloadQueries++;
    saveParentMeter();
  }
  try {
    db = await mysqlLib.createConnection(toMysqlConnectionOptions(isolated.db, { connectTimeout: 30000 }));
    if (!db.connection.stream.encrypted || !db.connection.stream.authorized) throw new Error('TLS verification failed.');
    for (const method of ['execute', 'query']) {
      if (typeof db[method] !== 'function') continue;
      const baseMethod = db[method].bind(db);
      db[method] = async (sql, values) => {
        checkAndCountDbSql();
        try { return await baseMethod({ sql, timeout: DEFAULT_INTEGRATION_LIMITS.sqlTimeoutMs }, values); }
        catch (error) {
          if (error?.code && /^INTEGRATION_/.test(error.code)) throw error;
          throw new Error('Isolated fixture SQL failed: ' + (/^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'DATABASE_ERROR'));
        }
      };
    }
    setupStage = 'isolated backend startup';
    writeRestrictedIntegrationFile(parentMeterPath, JSON.stringify({ parentQueries: parentWorkloadQueries }), { verify: true });
    parentMeterVerified = true;
    const childEnv = buildSanitizedChildEnv(env, isolated, {
      PORT: String(port),
      HOST: '127.0.0.1',
      NODE_ENV: options.nodeEnv || 'development',
      TRUST_PROXY_HOPS: '0',
      COOKIE_SAMESITE: 'lax',
      WEB_ORIGINS: origin,
      ALLOWED_COLLEGE_DOMAINS: domain,
      DEV_PRINT_OTP: 'true',
      RESEND_API_KEY: '',
      EMAIL_FROM: '',
      JWT_SECRET: jwtSecret,
      OTP_HMAC_KEY: otpHmacKey,
      MATCHMAKING_ENABLED: 'false',
      SAFETY_ADMIN_USER_IDS: '',
      MATCHMAKING_DEPLOYMENT_ID: '',
      CHATZY_INTEGRATION: '1',
      CHATZY_INTEGRATION_SQL_LIMIT: String(workloadLimit),
      CHATZY_INTEGRATION_POOL_LIMIT: String(poolConnectionLimit),
      CHATZY_INTEGRATION_METER_PATH: meterPath,
      CHATZY_INTEGRATION_PARENT_METER_PATH: parentMeterPath,
      CHATZY_INTEGRATION_LEDGER_PATH: ledgerPath,
      CHATZY_INTEGRATION_CAMPAIGN_LIMIT: String(campaignLimit)
    });
    child = spawnFn(process.execPath, ['--import', './tests/helpers/integration-sql-meter.js', 'src/server.js'], { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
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
      inCleanup = true;
      for (const socket of openSockets) socket.disconnect();
      if (child.exitCode === null) {
        const exited = new Promise(resolve => child.once('exit', resolve));
        child.kill();
        if (child.exitCode === null) await Promise.race([exited, pause(2000)]);
      }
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
        recordCampaignLedger();
        const finalStats = currentStats();
        const envPreserved = envFileSnapshotHash(envPath) === envHashBefore;
        console.info(JSON.stringify({
          integrationCleanup: {
            runId,
            campaignId,
            exactSyntheticAccountsTracked: owned.size,
            exactSessionsTracked: ownedSessions.size,
            remainingRecords: remaining,
            originalEnvironmentFilePreserved: envPreserved,
            parentWorkloadQueries: finalStats.parentWorkloadQueries,
            serverWorkloadQueries: finalStats.serverWorkloadQueries,
            workloadQueries: finalStats.workloadQueries,
            cleanupQueries: finalStats.cleanupQueries,
            totalQueries: finalStats.totalQueries,
            campaignQueriesTotal: finalStats.campaignQueriesCumulative,
            limits: finalStats.limits
          }
        }));
        if (remaining || !envPreserved) throw new Error('Integration cleanup or environment preservation failed.');
        if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
      } catch (error) {
        let accountingFailed = false;
        try {
          if (!ledgerRecorded) recordCampaignLedger();
        } catch {
          accountingFailed = true;
        }
        console.error(JSON.stringify({ integrationCleanupIncomplete: true, accountingFailed, runId, campaignId, exactFixtureManifest: manifestPath }));
        if (error?.code === 'INTEGRATION_ACCOUNTING_CORRUPTED') throw error;
        throw new Error('Fixture cleanup is incomplete; recover only the exact identifiers in the retained manifest.');
      } finally {
        await db.end().catch(() => {});
        try { if (fs.existsSync(meterPath)) fs.unlinkSync(meterPath); } catch {}
        try { if (fs.existsSync(parentMeterPath)) fs.unlinkSync(parentMeterPath); } catch {}
      }
    }
    return { db, base, origin, domain, runId, campaignId, listenHost, jwtSecret, otpHmacKey, account, requireOwned, request, code, socket, sessionFixture, cleanup, serverErrors, codes, stats: currentStats };
  } catch (error) {
    if (child && child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      if (child.exitCode === null) await Promise.race([exited, pause(500)]);
    }
    try {
      if (!ledgerRecorded && (parentWorkloadQueries > 0 || currentServerQueries() > 0)) {
        recordCampaignLedger();
      }
    } catch {}
    if (db) await db.end().catch(() => {});
    try { if (fs.existsSync(meterPath)) fs.unlinkSync(meterPath); } catch {}
    try { if (fs.existsSync(parentMeterPath)) fs.unlinkSync(parentMeterPath); } catch {}
    const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code || '') ? error.code : 'SETUP_FAILED';
    const wrapped = new Error(`Live integration setup failed at ${setupStage}: ${code}; credentials suppressed.`);
    wrapped.code = code;
    throw wrapped;
  }
}
