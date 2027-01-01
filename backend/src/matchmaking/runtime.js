import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { config } from '../config.js';
import { apiErrorHandler, hasMalformedSecurityHeaders, hasUntrustedHttpOrigin, parseStrictOrigin, safeErrorCode } from '../http-errors.js';
import { COOKIE_NAME, inspectSession, sessionIdentity, createSession } from '../session.js';
import { normalizeCollegeDomain, normalizeCollegeDomains } from '../auth-utils.js';
import { createAuthRouter } from '../auth-routes.js';
import { createProfileRouter } from '../profile-routes.js';
import { attachSocketServer } from '../socket.js';
import { DatabaseAdmission } from '../db-admission.js';
import { createAuthDatabase, createAdmittedDatabase } from '../auth-database.js';
import { SessionFences } from '../session-fence.js';
import { createSessionRuntime } from '../session-runtime.js';
import { SafetyService } from '../safety/service.js';
import { SafetyCoordinator } from '../safety/coordinator.js';
import { createSafetyRouter, cookieActorReader } from '../safety/routes.js';
import { MatchmakingRepository } from './repository.js';
import { MatchingEngine } from './engine.js';
import { SocketGateway } from './events.js';
import { RoomManager } from './rooms.js';
import { createRetentionWorker } from './retention-worker.js';
import { inspectDatabase } from './database-preflight.js';
import { TABLES } from './schema.js';
import { withDeadline, sqlCall } from './deadline.js';
import { policyLimits } from './policy.js';
import { FoundationError, UUID } from './validation.js';

const failConfig = (code = 'FOUNDATION_CONFIGURATION_INVALID', status = 500) => new FoundationError(code, status);

function isValidSecret(value) {
  return typeof value === 'string' && value.length >= 32
    || Buffer.isBuffer(value) && value.length >= 32;
}

function validateClockAndTimers({ now, wall, timers, id, randomIndex }) {
  if (typeof now !== 'function' || typeof wall !== 'function' || typeof id !== 'function') {
    throw failConfig();
  }
  if (randomIndex !== undefined && typeof randomIndex !== 'function') {
    throw failConfig();
  }
  let mono, wallVal;
  try {
    mono = now();
    wallVal = wall();
  } catch {
    throw failConfig();
  }
  if (typeof mono !== 'number' || !Number.isFinite(mono) || mono < 0
    || !Number.isSafeInteger(wallVal) || wallVal < 0) {
    throw failConfig();
  }
  if (typeof timers?.setTimeout !== 'function' || typeof timers?.clearTimeout !== 'function') {
    throw failConfig();
  }
}

function validateNetworkAndDomains({ nodeEnv, host, port, trustProxyHops, webOrigins, collegeDomains, adminUserIds }) {
  if (!['development', 'test', 'production'].includes(nodeEnv)) throw failConfig();
  if (typeof host !== 'string' || !isIP(host)) throw failConfig();
  if (nodeEnv !== 'production' && host !== '127.0.0.1') throw failConfig();
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw failConfig();
  if (!Number.isSafeInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 10) throw failConfig();
  if (!Array.isArray(webOrigins) || !webOrigins.length || webOrigins.some(o => typeof o !== 'string' || !o.trim())) {
    throw failConfig();
  }
  if (!Array.isArray(collegeDomains) || !collegeDomains.length
    || collegeDomains.some(d => typeof d !== 'string' || /\s/.test(d) || normalizeCollegeDomain(d) === null)) {
    throw failConfig();
  }
  if (!Array.isArray(adminUserIds) || adminUserIds.some(aid => typeof aid !== 'string' || !UUID.test(aid))) {
    throw failConfig();
  }
}

function validateAndNormalizeHttpTimeouts(httpTimeouts) {
  const source = httpTimeouts ?? config.httpTimeouts ?? { keepAliveTimeoutMs: 65000, headersTimeoutMs: 66000, requestTimeoutMs: 300000 };
  if (!source || typeof source !== 'object') throw failConfig();
  const { keepAliveTimeoutMs, headersTimeoutMs, requestTimeoutMs = 300000 } = source;
  if (!Number.isSafeInteger(keepAliveTimeoutMs) || keepAliveTimeoutMs < 1000 || keepAliveTimeoutMs > 290000) throw failConfig();
  if (!Number.isSafeInteger(headersTimeoutMs) || headersTimeoutMs <= keepAliveTimeoutMs || headersTimeoutMs > 295000) throw failConfig();
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < headersTimeoutMs || requestTimeoutMs > 600000) throw failConfig();
  return Object.freeze({ keepAliveTimeoutMs, headersTimeoutMs, requestTimeoutMs });
}

function applyHttpServerTimeouts(httpServer, { keepAliveTimeoutMs, headersTimeoutMs, requestTimeoutMs }) {
  // Set headersTimeout slightly above keepAliveTimeout to satisfy Node's HTTP server invariant
  // and reduce proxy keep-alive close races while drain still uses closeIdleConnections().
  httpServer.keepAliveTimeout = keepAliveTimeoutMs;
  httpServer.headersTimeout = headersTimeoutMs;
  httpServer.requestTimeout = requestTimeoutMs;
}

function buildExpressApp({
  enabled,
  nodeEnv,
  trustProxyHops,
  webOrigins,
  rateLimitEnabled,
  authRouter,
  profileRouter = null,
  safetyRouter = null,
  getAvailability,
  isDraining = () => false,
  isReady = null
}) {
  const app = express();
  app.disable('x-powered-by');
  if (nodeEnv === 'production' && trustProxyHops > 0) app.set('trust proxy', trustProxyHops);
  app.use(helmet());
  app.use((req, res, next) => {
    if (hasMalformedSecurityHeaders(req)) {
      return res.status(403).json({ error: 'Forbidden origin' });
    }
    next();
  });
  app.use(cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const parsedOrigin = parseStrictOrigin(origin);
      if (parsedOrigin && webOrigins.includes(parsedOrigin)) return callback(null, true);
      const error = new Error('CORS origin not allowed');
      error.status = 403;
      callback(error);
    },
    credentials: true
  }));

  app.use((req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)
      && hasUntrustedHttpOrigin(req, webOrigins, { rejectFormContentType: /^\/api(?:\/|$)/i.test(req.path || '') })) {
      return res.status(403).json({ error: 'Forbidden origin' });
    }
    next();
  });

  // Unauthenticated, zero-DB, O(1) readiness probe mounted before /api rate limiting
  // so platform health checkers cannot receive 429 or stale cached readiness across transitions.
  app.get('/api/ready', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const state = typeof isReady === 'function'
      ? isReady()
      : (isDraining() ? { ready: false, status: 'DRAINING' } : { ready: true, status: enabled ? getAvailability() : 'DISABLED' });
    if (state?.ready === true) {
      return res.status(200).json({ ok: true, ready: true, status: state.status });
    }
    if (isDraining() || state?.status === 'DRAINING') {
      res.setHeader('Connection', 'close');
    }
    return res.status(503).json({ ok: false, ready: false, status: state?.status || 'UNAVAILABLE' });
  });

  app.use(express.json({ limit: '16kb', type: 'application/json' }));
  app.use(cookieParser());
  if (rateLimitEnabled) {
    app.use('/api', rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 150,
      standardHeaders: 'draft-7',
      legacyHeaders: false
    }));
  }

  app.get('/api/health', (_req, res) => {
    if (!enabled) return res.json({ ok: true, service: 'chatzy-api' });
    return res.json({ ok: true, service: 'chatzy-api', availability: getAvailability() });
  });
  app.use((_req, res, next) => {
    if (!isDraining()) return next();
    res.setHeader('Connection', 'close');
    return res.status(503).json({ error: 'Server shutting down' });
  });
  app.use('/api/auth', authRouter);
  if (profileRouter) app.use('/api/profile', profileRouter);
  if (enabled && safetyRouter) app.use('/api/admin/safety', safetyRouter);
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use(apiErrorHandler);
  return app;
}

/** Verify Phase 0 and all three Phase 1 tables through the shared critical-maintenance lane. */
export async function verifyEnabledSchema({ repository, inspect = inspectDatabase }) {
  if (!repository?.admission || typeof repository.withDeadline !== 'function' || typeof inspect !== 'function') {
    throw failConfig();
  }
  return repository.withDeadline({}, () => repository.admission.run('critical-maintenance', async (conn, control) => {
    const runSql = async (method, sql, values = []) => {
      try {
        return await sqlCall({
          timeoutMs: repository.timeout,
          control,
          run: timeout => conn[method]({ sql, timeout }, values)
        });
      } catch (error) {
        try { await control.destroy(); } catch {}
        if (error instanceof FoundationError) throw error;
        throw failConfig('SERVICE_UNAVAILABLE', 503);
      }
    };
    const admittedConn = {
      execute: (sql, values = []) => runSql('execute', sql, values),
      query: (sql, values = []) => runSql('query', sql, values)
    };
    const [[health]] = await admittedConn.query('SELECT 1 AS ok');
    if (health?.ok !== 1) throw failConfig('SERVICE_UNAVAILABLE', 503);
    await admittedConn.query('SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0');
    const summary = await inspect(admittedConn);
    const expectedTables = Object.keys(TABLES);
    const actualNames = new Set((summary?.existing ?? []).map(entry => entry.name));
    if (actualNames.size !== expectedTables.length || expectedTables.some(name => !actualNames.has(name))) {
      throw failConfig('MATCHMAKING_SCHEMA_MISSING', 500);
    }
    return summary;
  }));
}

async function boundedWait(promise, deadlineMs, { now, timers }) {
  const remaining = Math.max(0, deadlineMs - now());
  if (remaining <= 0) return { timedOut: true };
  let timer = null;
  let settled = false;
  const tracked = Promise.resolve(promise).then(
    () => { settled = true; return { timedOut: false }; },
    error => { settled = true; return { timedOut: false, error }; }
  );
  const timeoutPromise = new Promise(resolve => {
    timer = timers.setTimeout(() => {
      if (!settled) resolve({ timedOut: true });
    }, remaining);
    timer?.unref?.();
  });
  try {
    return await Promise.race([tracked, timeoutPromise]);
  } finally {
    if (timer !== null) timers.clearTimeout(timer);
  }
}

function createPoolCloser({ pool, closePool, now, timers }) {
  let state = closePool ? 'open' : 'skipped';
  let inFlight = null;
  let lastError = null;

  const snapshot = (timedOut = false) => ({
    state,
    closed: state === 'closed',
    pending: state === 'pending',
    failed: state === 'failed',
    skipped: state === 'skipped',
    timedOut,
    error: lastError
  });

  async function close(deadlineMs) {
    if (!closePool) return snapshot(false);
    if (state === 'closed') return snapshot(false);
    if (!pool || typeof pool.end !== 'function') {
      state = 'failed';
      return snapshot(false);
    }
    const remaining = Math.max(0, deadlineMs - now());
    if (!inFlight) {
      if (remaining <= 0) {
        return snapshot(true);
      }
      state = 'pending';
      lastError = null;
      inFlight = Promise.resolve()
        .then(() => pool.end())
        .then(
          () => {
            state = 'closed';
            inFlight = null;
          },
          error => {
            state = 'failed';
            lastError = error;
            inFlight = null;
          }
        );
    }
    const waited = await boundedWait(inFlight, deadlineMs, { now, timers });
    return snapshot(Boolean(waited.timedOut && state === 'pending'));
  }

  return {
    close,
    snapshot,
    state: () => state
  };
}

function createServerDrainer({ io, httpServer, transports, now, timers }) {
  let httpListened = Boolean(httpServer?.listening);
  let httpClosed = !httpServer || !httpListened;
  let httpClosing = null;
  let httpCloseFailed = false;
  let httpCloseError = null;

  let ioClosed = !io;
  let ioClosing = null;
  let ioCloseFailed = false;
  let ioCloseError = null;

  if (httpServer && typeof httpServer.on === 'function') {
    httpServer.on('listening', () => {
      httpListened = true;
      httpClosed = false;
      httpCloseFailed = false;
      httpCloseError = null;
      if (io) ioClosed = false;
    });
    httpServer.on('close', () => {
      httpClosed = true;
      httpCloseFailed = false;
      httpClosing = null;
    });
  }

  function isHttpClosed() {
    if (!httpServer) return true;
    return httpClosed && !httpServer.listening;
  }

  function initiateHttpClose() {
    if (!httpServer) {
      httpClosed = true;
      return Promise.resolve({ ok: true });
    }
    if (httpClosed && !httpServer.listening) {
      return Promise.resolve({ ok: true });
    }
    if (!httpListened && !httpServer.listening) {
      httpClosed = true;
      return Promise.resolve({ ok: true });
    }
    if (httpClosing) {
      return httpClosing;
    }

    httpClosed = false;
    httpCloseFailed = false;
    httpCloseError = null;

    let settledSync = false;
    let currentPromise;
    const finish = (err, fromThrow = false) => {
      settledSync = true;
      if (httpClosing === currentPromise) httpClosing = null;
      if (!err) {
        httpClosed = true;
        httpCloseFailed = false;
        return { ok: true };
      }
      if (!fromThrow && err.code === 'ERR_SERVER_NOT_RUNNING' && !httpServer.listening && (httpClosed || !httpListened)) {
        httpClosed = true;
        httpCloseFailed = false;
        return { ok: true };
      }
      httpCloseFailed = true;
      httpCloseError = err;
      return { ok: false, error: err };
    };

    currentPromise = new Promise(resolve => {
      let settled = false;
      const done = (err, fromThrow = false) => {
        if (settled) return;
        settled = true;
        resolve(finish(err, fromThrow));
      };
      try {
        httpServer.close(err => done(err, false));
      } catch (error) {
        done(error, true);
      }
    });
    if (!settledSync) {
      httpClosing = currentPromise;
    }
    return currentPromise;
  }

  function startIoClose() {
    if (!io || ioClosed) return Promise.resolve({ ok: true });
    if (ioClosing) return ioClosing;

    ioCloseFailed = false;
    ioCloseError = null;

    let settledSync = false;
    let currentPromise;
    const finishIo = (err, fromThrow = false) => {
      settledSync = true;
      if (ioClosing === currentPromise) ioClosing = null;
      if (!err) {
        ioClosed = true;
        ioCloseFailed = false;
        return { ok: true };
      }
      if (!fromThrow && err.code === 'ERR_SERVER_NOT_RUNNING' && !httpServer?.listening && isHttpClosed()) {
        ioClosed = true;
        ioCloseFailed = false;
        return { ok: true };
      }
      ioCloseFailed = true;
      ioCloseError = err;
      return { ok: false, error: err };
    };

    currentPromise = new Promise(resolve => {
      let settled = false;
      const done = (err, fromThrow = false) => {
        if (settled) return;
        settled = true;
        resolve(finishIo(err, fromThrow));
      };
      try {
        const ret = io.close(err => done(err, false));
        if (ret && typeof ret.then === 'function') {
          ret.then(undefined, err => done(err, true));
        }
      } catch (error) {
        done(error, true);
      }
    });
    if (!settledSync) {
      ioClosing = currentPromise;
    }
    return currentPromise;
  }

  async function drain(deadlineMs) {
    if (!io || !httpServer) {
      return {
        drained: true,
        timedOut: false,
        failed: false,
        ioClosed: true,
        httpClosed: true,
        httpListening: false
      };
    }

    const closures = [...transports]
      .filter(tr => tr.readyState !== 'closed')
      .map(tr => new Promise(resolve => tr.once('close', resolve)));
    try { io.disconnectSockets?.(true); } catch {}
    try { io.engine?.close?.(); } catch {}
    for (const tr of transports) {
      if (tr.readyState === 'closing' && typeof tr.shouldClose === 'function') {
        const fn = tr.shouldClose;
        tr.shouldClose = null;
        try { fn(); } catch {}
      }
      if (tr.name === 'websocket' && tr.socket && tr.socket.readyState !== 3) {
        try { tr.socket.terminate(); } catch {}
      }
    }

    let closuresTimedOut = false;
    if (closures.length > 0) {
      const waitClosures = await boundedWait(Promise.allSettled(closures), deadlineMs, { now, timers });
      closuresTimedOut = waitClosures.timedOut;
    }

    try { httpServer.closeIdleConnections?.(); } catch {}

    const httpClosePromise = !isHttpClosed() ? initiateHttpClose() : null;
    const ioClosePromise = !ioClosed ? startIoClose() : null;

    let ioTimedOut = false;
    if (ioClosePromise) {
      const waitIo = await boundedWait(ioClosePromise, deadlineMs, { now, timers });
      ioTimedOut = Boolean(waitIo.timedOut && !ioClosed);
    }

    let httpTimedOut = false;
    if (httpClosePromise && !isHttpClosed()) {
      const waitHttp = await boundedWait(httpClosePromise, deadlineMs, { now, timers });
      httpTimedOut = Boolean(waitHttp.timedOut && !isHttpClosed());
    }

    if (!ioClosed && ioCloseError?.code === 'ERR_SERVER_NOT_RUNNING' && !httpServer.listening && isHttpClosed()) {
      ioClosed = true;
      ioCloseFailed = false;
      ioCloseError = null;
    }

    const timedOut = closuresTimedOut || ioTimedOut || httpTimedOut;
    const failed = ioCloseFailed || httpCloseFailed;
    const httpClosedNow = isHttpClosed();
    const drained = !timedOut && !failed && ioClosed && httpClosedNow && transports.size === 0;
    return {
      drained,
      timedOut,
      failed,
      ioClosed,
      httpClosed: httpClosedNow,
      httpListening: httpServer.listening,
      ioCloseError,
      httpCloseError
    };
  }

  return {
    initiateHttpClose,
    drain,
    isHttpClosed,
    isDrained: () => ioClosed && isHttpClosed() && transports.size === 0 && !ioCloseFailed && !httpCloseFailed && !ioClosing && !httpClosing
  };
}

function createDisabledRuntime({
  pool,
  closePool,
  nodeEnv,
  host,
  port,
  trustProxyHops,
  httpTimeouts,
  webOrigins,
  collegeDomains,
  cookieName,
  admissionOptions = {},
  shutdownTimeoutMs = 5000,
  wall,
  rateLimitEnabled,
  now,
  timers
}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.execute !== 'function') throw failConfig();

  let phase = 'STOPPED';
  let draining = false;
  const checkDraining = () => draining || phase === 'DRAINING' || phase === 'CLOSED';

  const normalizedDomains = normalizeCollegeDomains(collegeDomains);
  const admission = new DatabaseAdmission(pool, { timers, ...admissionOptions });
  const authDatabase = createAdmittedDatabase({
    admission,
    readLane: 'authentication',
    transactionLane: 'authentication',
    monotonicNow: now,
    timers,
    preserveReadDriverErrors: true,
    isDraining: checkDraining
  });
  const profileDatabase = createAdmittedDatabase({
    admission,
    readLane: 'foreground',
    transactionLane: 'foreground',
    monotonicNow: now,
    timers,
    preserveReadDriverErrors: true,
    isDraining: checkDraining
  });
  const criticalSessionDatabase = createAdmittedDatabase({
    admission,
    readLane: 'critical-interactive',
    transactionLane: 'critical-interactive',
    monotonicNow: now,
    timers,
    preserveReadDriverErrors: true,
    isDraining: checkDraining
  });

  const localEvents = new EventEmitter();
  const poolSessionFromToken = async token => (
    await inspectSession(token, { executor: authDatabase, collegeDomains: normalizedDomains })
  ).session;
  const phase0Sessions = {
    createSession: (userId, executor) => createSession(userId, executor ?? authDatabase),
    sessionFromToken: poolSessionFromToken,
    onSessionRevoked: listener => {
      localEvents.on('revoked', listener);
      return () => localEvents.off('revoked', listener);
    },
    revokeSession: async token => {
      const actor = sessionIdentity(token);
      if (!actor) return;
      await criticalSessionDatabase.execute(
        'UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at, ?) WHERE id=? AND user_id=?',
        [wall(), actor.sessionId, actor.userId]
      );
      localEvents.emit('revoked', actor.sessionId);
    },
    requireAuth: async (req, res, next) => {
      try {
        const session = await poolSessionFromToken(req.cookies?.[cookieName]);
        if (!session) return res.status(401).json({ error: 'Unauthorized' });
        req.user = session.user;
        req.sessionId = session.id;
        next();
      } catch (error) { next(error); }
    }
  };

  const authRouter = createAuthRouter({
    database: authDatabase,
    collegeDomains: [...normalizedDomains],
    sessions: {
      requireAuth: phase0Sessions.requireAuth,
      createSession: phase0Sessions.createSession,
      revokeSession: phase0Sessions.revokeSession
    }
  });
  const profileRouter = createProfileRouter({
    database: profileDatabase,
    sessions: { requireAuth: phase0Sessions.requireAuth },
    collegeDomains: [...normalizedDomains],
    includeBlocksFilter: true,
    rateLimitEnabled,
    now: wall
  });
  let started = false;
  let listenedOnce = false;
  let startFailed = false;
  let lastShutdownTimedOut = false;
  let lastStartErrorCode = null;
  let lastStartCleanup = null;
  let startPromise = null;
  let shutdownPromise = null;
  let shutdownResult = null;
  const startupProbes = new Set();

  const getDisabledReadiness = () => {
    if (startFailed) {
      return { ready: false, status: 'UNAVAILABLE' };
    }
    if (draining || phase === 'DRAINING' || phase === 'CLOSED') {
      return { ready: false, status: phase === 'CLOSED' ? 'CLOSED' : 'DRAINING' };
    }
    if (!started || phase !== 'DISABLED' || (listenedOnce && !httpServer.listening)) {
      return { ready: false, status: 'STARTING' };
    }
    return { ready: true, status: 'DISABLED' };
  };

  const app = buildExpressApp({
    enabled: false,
    nodeEnv,
    trustProxyHops,
    webOrigins: [...webOrigins],
    rateLimitEnabled,
    authRouter,
    profileRouter,
    isDraining: () => draining,
    isReady: getDisabledReadiness
  });
  const httpServer = createServer(app);
  applyHttpServerTimeouts(httpServer, httpTimeouts);
  const transports = new Set();
  const io = attachSocketServer(httpServer, {
    sessions: {
      sessionFromToken: phase0Sessions.sessionFromToken,
      onSessionRevoked: phase0Sessions.onSessionRevoked
    },
    gateway: null,
    origins: [...webOrigins],
    isDraining: () => draining
  });
  io.engine.on('connection', transport => {
    if (draining) {
      try { transport.close(); } catch {}
      return;
    }
    transports.add(transport);
    transport.once('close', () => transports.delete(transport));
  });

  const poolCloser = createPoolCloser({ pool, closePool, now, timers });
  const serverDrainer = createServerDrainer({ io, httpServer, transports, now, timers });

  function admissionDrained() {
    const snap = admission.snapshot();
    return Object.values(snap).every(lane => lane.active === 0 && lane.waiting === 0);
  }

  function databaseDrained() {
    return authDatabase.gauges().owned === 0
      && profileDatabase.gauges().owned === 0
      && criticalSessionDatabase.gauges().owned === 0
      && startupProbes.size === 0
      && admissionDrained();
  }

  function disabledDiagnostics({ timedOut = draining ? lastShutdownTimedOut : false, poolRequired = draining && closePool } = {}) {
    const poolSnap = poolCloser.snapshot();
    const adm = admission.snapshot();
    const dbDrained = databaseDrained();
    const ioDrained = serverDrainer.isDrained();
    const httpClosed = serverDrainer.isHttpClosed();
    const poolSatisfied = !poolRequired || poolSnap.closed;
    const drained = !timedOut && ioDrained && dbDrained && poolSatisfied;
    return {
      enabled: false,
      phase,
      started,
      listening: httpServer.listening,
      drained,
      timedOut,
      ioDrained,
      httpClosed,
      databaseDrained: dbDrained,
      poolClosed: poolSnap.closed,
      poolCloseState: poolSnap.state,
      admission: adm,
      lastStartErrorCode,
      lastStartCleanup
    };
  }

  function runDisabledStartupProbe(sql, timeoutMs = 3000) {
    if (checkDraining()) {
      throw failConfig('SERVICE_UNAVAILABLE', 503);
    }
    return withDeadline({ timeoutMs: 8000, now, timers }, budget => {
      budget.check();
      const remaining = Math.min(timeoutMs, Math.max(0, Math.ceil(budget.deadline - now())));
      if (remaining <= 0) {
        throw new FoundationError('DB_OPERATION_TIMEOUT', 503);
      }
      let settled = false;
      let timer = null;
      let unsub = null;
      // Track the actual pool.query promise until settled so pool.end() waits even after a caller timeout.
      const probePromise = Promise.resolve().then(() => {
        budget.check();
        if (checkDraining()) throw failConfig('SERVICE_UNAVAILABLE', 503);
        return pool.query(sql);
      });
      startupProbes.add(probePromise);
      probePromise.then(
        () => { settled = true; startupProbes.delete(probePromise); },
        () => { settled = true; startupProbes.delete(probePromise); }
      );
      const timeoutPromise = new Promise((_, reject) => {
        const stop = error => {
          if (settled) return;
          settled = true;
          reject(error);
        };
        timer = timers.setTimeout(() => stop(new FoundationError('DB_OPERATION_TIMEOUT', 503)), remaining);
        timer?.unref?.();
        unsub = budget.subscribe(stop);
      });
      return Promise.race([probePromise, timeoutPromise]).finally(() => {
        if (timer !== null) timers.clearTimeout(timer);
        unsub?.();
      });
    });
  }

  async function start({ listen = true } = {}) {
    if (draining || shutdownPromise || phase === 'DRAINING' || phase === 'CLOSED') {
      throw failConfig('SERVICE_UNAVAILABLE', 503);
    }
    if (started) {
      return { enabled: false, ready: true, availability: 'DISABLED', domains: collegeDomains.length, port: httpServer.address()?.port ?? null };
    }
    if (startPromise) return startPromise;

    startPromise = (async () => {
      try {
        // Bounded boot-only probes run directly against pool.query(sql) before HTTP listen starts
        // so greenfield Phase 0 fixtures without pool.getConnection() stay compatible.
        await withDeadline({ timeoutMs: 8000, now, timers }, async () => {
          const [[ok]] = await runDisabledStartupProbe('SELECT 1 AS ok');
          if (checkDraining()) throw failConfig('SERVICE_UNAVAILABLE', 503);
          if (ok?.ok !== 1) throw failConfig('SERVICE_UNAVAILABLE', 503);
          await runDisabledStartupProbe('SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0');
        });
        if (checkDraining()) throw failConfig('SERVICE_UNAVAILABLE', 503);
        if (listen && !httpServer.listening) {
          await new Promise((resolve, reject) => {
            const onError = err => { httpServer.off('listening', onListen); reject(err); };
            const onListen = () => { httpServer.off('error', onError); resolve(); };
            httpServer.once('error', onError);
            httpServer.once('listening', onListen);
            httpServer.listen(port, host);
          });
          listenedOnce = true;
        } else if (httpServer.listening) {
          listenedOnce = true;
        }
        if (checkDraining()) throw failConfig('SERVICE_UNAVAILABLE', 503);
        started = true;
        phase = 'DISABLED';
        return { enabled: false, ready: true, availability: 'DISABLED', domains: collegeDomains.length, port: httpServer.address()?.port ?? null };
      } catch (error) {
        if (!draining) startFailed = true;
        draining = true;
        lastStartErrorCode = safeErrorCode(error);
        try {
          lastStartCleanup = await shutdown({ timeoutMs: shutdownTimeoutMs });
        } catch {}
        throw error;
      }
    })();

    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  async function shutdown({ timeoutMs = shutdownTimeoutMs } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
      throw failConfig('INVALID_DEADLINE', 400);
    }
    if (shutdownResult) return { ...shutdownResult };
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
      draining = true;
      lastShutdownTimedOut = false;
      phase = 'DRAINING';
      const deadlineMs = now() + timeoutMs;

      serverDrainer.initiateHttpClose();
      const waitForAdmissionDrain = async () => {
        while (!databaseDrained()) {
          const remaining = deadlineMs - now();
          if (remaining <= 0) return false;
          await new Promise(resolve => {
            const t = timers.setTimeout(resolve, Math.min(5, Math.max(1, remaining)));
            t?.unref?.();
          });
        }
        return true;
      };
      const settlement = Promise.allSettled([
        authDatabase.settle(),
        profileDatabase.settle(),
        criticalSessionDatabase.settle(),
        Promise.allSettled([...startupProbes]),
        waitForAdmissionDrain()
      ]);
      const waited = await boundedWait(settlement, deadlineMs, { now, timers });
      const ioOutcome = await serverDrainer.drain(deadlineMs);
      const dbSettled = databaseDrained();

      const safeToClosePool = ioOutcome.drained && dbSettled;
      const poolSnap = safeToClosePool
        ? await poolCloser.close(deadlineMs)
        : poolCloser.snapshot();

      const poolSatisfied = !closePool || poolSnap.closed;
      const timedOut = Boolean(
        ioOutcome.timedOut
        || poolSnap.timedOut
        || (!dbSettled && (waited.timedOut || now() >= deadlineMs))
      );
      lastShutdownTimedOut = timedOut;
      const drained = !timedOut && ioOutcome.drained && dbSettled && poolSatisfied;
      phase = drained ? 'CLOSED' : 'DRAINING';

      const receipt = Object.freeze({
        enabled: false,
        drained,
        timedOut,
        ioDrained: ioOutcome.drained,
        httpClosed: ioOutcome.httpClosed,
        databaseDrained: dbSettled,
        poolClosed: poolSnap.closed,
        poolCloseState: poolSnap.state,
        phase
      });
      if (drained) {
        shutdownResult = receipt;
      }
      return receipt;
    })();

    try {
      return await shutdownPromise;
    } finally {
      shutdownPromise = null;
    }
  }

  return Object.freeze({
    enabled: false,
    pool,
    admission,
    authDatabase,
    profileDatabase,
    criticalSessionDatabase,
    app,
    httpServer,
    io,
    availability: () => (phase === 'DRAINING' || phase === 'CLOSED' ? phase : (started ? 'DISABLED' : phase)),
    status: () => disabledDiagnostics(),
    gauges: () => {
      const diag = disabledDiagnostics();
      return {
        enabled: false,
        phase: diag.phase,
        transports: transports.size,
        drained: diag.drained,
        timedOut: diag.timedOut,
        ioDrained: diag.ioDrained,
        httpClosed: diag.httpClosed,
        databaseDrained: diag.databaseDrained,
        poolClosed: diag.poolClosed,
        poolCloseState: diag.poolCloseState,
        admission: diag.admission
      };
    },
    admissionDrained,
    start,
    shutdown,
    retention: null
  });
}

/**
 * Create a feature-gated integrated Phase 0 / Phase 1 runtime composition.
 * When `enabled` is false, preserves exact Phase 0 behavior with zero matchmaking state or tables.
 * When `enabled` is true, isolates one process-local engine/gateway/rooms/safety/admission graph.
 */
export function createMatchmakingRuntime({
  enabled = false,
  pool,
  closePool = true,
  deploymentId = config.matchmaking.deploymentId,
  serverEpoch = randomUUID(),
  collegeDomains = config.collegeDomains,
  adminUserIds = config.matchmaking.adminUserIds,
  webOrigins = config.webOrigins,
  jwtSecret = config.jwtSecret,
  otpHmacKey = config.otpHmacKey,
  cursorSecret = randomBytes(32),
  cookieName = COOKIE_NAME,
  nodeEnv = config.nodeEnv,
  host = config.host,
  port = 0,
  trustProxyHops = config.trustProxyHops,
  httpTimeouts = config.httpTimeouts,
  limits = {},
  admissionOptions = {},
  repositoryOptions = {},
  safetyOptions = {},
  roomOptions = {},
  retentionOptions = {},
  ledger = undefined,
  rates = undefined,
  verifySchema = null,
  rateLimitEnabled = true,
  autoStartEngine = true,
  recoveryBatchLimit = 100,
  maxRecoveryBatches = 20,
  requireReadyOnStart = false,
  shutdownTimeoutMs = 5000,
  id = randomUUID,
  randomIndex = undefined,
  now = () => performance.now(),
  wall = Date.now,
  timers = { setTimeout, clearTimeout }
} = {}) {
  if (typeof enabled !== 'boolean' || typeof closePool !== 'boolean'
    || typeof autoStartEngine !== 'boolean' || typeof requireReadyOnStart !== 'boolean'
    || typeof rateLimitEnabled !== 'boolean') {
    throw failConfig();
  }
  validateClockAndTimers({ now, wall, timers, id, randomIndex });
  validateNetworkAndDomains({ nodeEnv, host, port, trustProxyHops, webOrigins, collegeDomains, adminUserIds });
  const validatedHttpTimeouts = validateAndNormalizeHttpTimeouts(httpTimeouts);
  if (deploymentId !== null && (typeof deploymentId !== 'string' || !UUID.test(deploymentId))) {
    throw failConfig();
  }
  if (typeof cookieName !== 'string' || !cookieName) throw failConfig();
  if (!Number.isSafeInteger(recoveryBatchLimit) || recoveryBatchLimit < 1 || recoveryBatchLimit > 100
    || !Number.isSafeInteger(maxRecoveryBatches) || maxRecoveryBatches < 1 || maxRecoveryBatches > 200
    || !Number.isSafeInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 1 || shutdownTimeoutMs > 60000) {
    throw failConfig();
  }

  if (typeof config.jwtSecret !== 'string' || config.jwtSecret.length < 32
    || typeof jwtSecret !== 'string' || jwtSecret !== config.jwtSecret) {
    throw failConfig();
  }
  if (typeof config.otpHmacKey !== 'string' || config.otpHmacKey.length < 32
    || typeof otpHmacKey !== 'string' || otpHmacKey !== config.otpHmacKey || otpHmacKey === config.jwtSecret) {
    throw failConfig();
  }

  if (!enabled) {
    return createDisabledRuntime({
      pool,
      closePool,
      nodeEnv,
      host,
      port,
      trustProxyHops,
      httpTimeouts: validatedHttpTimeouts,
      webOrigins,
      collegeDomains,
      cookieName,
      admissionOptions,
      shutdownTimeoutMs,
      wall,
      rateLimitEnabled,
      now,
      timers
    });
  }

  if (!deploymentId || typeof serverEpoch !== 'string' || !UUID.test(serverEpoch) || serverEpoch === deploymentId) {
    throw failConfig();
  }
  if (!pool || typeof pool.getConnection !== 'function' || typeof pool.query !== 'function') {
    throw failConfig();
  }
  if (!isValidSecret(cursorSecret)) throw failConfig();
  if (verifySchema !== null && typeof verifySchema !== 'function') throw failConfig();

  policyLimits(limits);
  const validatedLimits = Object.freeze({ ...limits });

  let started = false;
  let listenedOnce = false;
  let schemaVerified = false;
  let draining = false;
  let startFailed = false;
  let lastShutdownTimedOut = false;
  let recoveryBatchesUsed = 0;
  let recoveryBudgetExhaustedAtBoot = false;
  let lastStartErrorCode = null;
  let lastStartCleanup = null;
  let startPromise = null;
  let shutdownPromise = null;
  const retentionAutoStart = (retentionOptions ?? {}).enabled ?? true;
  if (typeof retentionAutoStart !== 'boolean') {
    throw failConfig();
  }

  function getEnabledReadiness() {
    if (startFailed) return { ready: false, status: 'UNAVAILABLE' };
    if (draining) return { ready: false, status: 'DRAINING' };
    if (!schemaVerified || !started || (listenedOnce && !httpServer?.listening)) {
      const current = engine?.state?.availability;
      return { ready: false, status: current === 'RECOVERING' ? 'RECOVERING' : 'STARTING' };
    }
    const availability = engine.state.availability;
    if (availability !== 'READY') {
      return { ready: false, status: availability || 'RECOVERING' };
    }
    return { ready: true, status: 'READY' };
  }

  let admission, fences, repository, sessionRuntime, authDatabase, safetyService, safetyCoordinator;
  let gateway, engine = null, rooms = null, io = null, httpServer = null, app = null, retentionWorker = null;
  const transports = new Set();
  const cleanupOnBuildError = () => {
    try { retentionWorker?.beginShutdown?.(); } catch {}
    try { gateway?.shutdown?.(); } catch {}
    try { safetyCoordinator?.shutdown?.(); } catch {}
    try { engine?.shutdown?.(); } catch {}
    try { io?.close?.(); } catch {}
    try { httpServer?.close?.(); } catch {}
  };

  const normalizedDomains = normalizeCollegeDomains(collegeDomains);
  try {
    admission = new DatabaseAdmission(pool, { timers, ...admissionOptions });
    fences = new SessionFences({ now });

    repository = new MatchmakingRepository({
      pool,
      admission,
      deploymentId,
      serverEpoch,
      collegeDomains: [...normalizedDomains],
      adminUserIds: [...adminUserIds],
      now: wall,
      monotonicNow: now,
      timers,
      publicationProof: row => (engine ? engine.publicationProof(row) : false),
      ...repositoryOptions
    });

    sessionRuntime = createSessionRuntime({ repository, fences });
    authDatabase = createAuthDatabase(repository);
    safetyService = new SafetyService({ repository, cursorSecret, now: wall });
    safetyCoordinator = new SafetyCoordinator({
      service: safetyService,
      sessions: sessionRuntime,
      id,
      timers,
      ...safetyOptions
    });
    safetyService.effects = safetyCoordinator.effects;

    const roomsAdapter = {
      async prepare(input) {
        if (!rooms) throw failConfig('SERVICE_UNAVAILABLE', 503);
        return rooms.prepare(input);
      },
      async verify(handle, owners) {
        if (!rooms) return false;
        return rooms.verify(handle, owners);
      },
      ready(handle, owners) {
        if (!rooms) return false;
        return rooms.ready(handle, owners);
      },
      revoke(input) {
        if (!rooms) return false;
        return rooms.revoke(input);
      },
      verifyActive(matchId, senderConnectionId) {
        if (!rooms) return { ok: false };
        return rooms.verifyActiveMatch(matchId, senderConnectionId);
      },
      async dispose(input) {
        if (!rooms) throw failConfig('SERVICE_UNAVAILABLE', 503);
        return rooms.dispose(input);
      },
      gauges() {
        return rooms ? rooms.gauges() : { rooms: 0, active: 0, revoked: 0, cleanupPending: 1, pendingJoins: 0 };
      }
    };

    gateway = new SocketGateway({
      sessions: sessionRuntime,
      origins: [...webOrigins],
      safety: safetyCoordinator,
      now,
      wall,
      timers,
      ...(ledger !== undefined ? { ledger } : {}),
      ...(rates !== undefined ? { rates } : {}),
      makeEngine: adapters => {
        engine = new MatchingEngine({
          repository,
          rooms: roomsAdapter,
          ...adapters,
          pairGuard: (a, b) => safetyCoordinator.pairGuard(a, b),
          pairPending: (a, b) => safetyCoordinator.pairPending(a, b),
          now,
          wall,
          timers,
          id,
          ...(randomIndex !== undefined ? { randomIndex } : {}),
          limits: validatedLimits
        });
        return engine;
      }
    });
    gateway.rooms = roomsAdapter;

    if (!engine || safetyCoordinator.engine !== engine || safetyCoordinator.gateway !== gateway) {
      throw failConfig('FOUNDATION_CONFIGURATION_INVALID', 500);
    }

    const readAdminActor = cookieActorReader({ jwtSecret, cookieName });
    const authenticateAdmin = req => {
      const token = req.cookies?.[cookieName];
      const sessionActor = sessionRuntime.identity(token);
      const routeActor = readAdminActor(req);
      if (!sessionActor || !routeActor
        || sessionActor.userId !== routeActor.userId
        || sessionActor.sessionId !== routeActor.sessionId
        || sessionActor.tokenExpiresAt !== routeActor.tokenExpiresAt) {
        return null;
      }
      const phase = sessionRuntime.fences.status(sessionActor);
      if (phase === 'REVOKED') throw failConfig('UNAUTHORIZED_SESSION', 401);
      if (phase === 'INELIGIBLE') throw failConfig('ACCOUNT_INELIGIBLE', 403);
      if (phase !== 'OPEN') throw failConfig('SERVICE_UNAVAILABLE', 503);
      return sessionActor;
    };

    const coordinatedSafetyRouterService = Object.freeze({
      list: (actor, options) => safetyService.list(actor, options),
      review: (actor, reportId, request) => safetyCoordinator.review(actor, reportId, request)
    });

    const authRouter = createAuthRouter({
      database: authDatabase,
      sessions: sessionRuntime,
      collegeDomains: [...normalizedDomains]
    });
    const profileRouter = createProfileRouter({
      database: authDatabase,
      sessions: sessionRuntime,
      collegeDomains: [...normalizedDomains],
      includeBlocksFilter: true,
      rateLimitEnabled,
      now: wall
    });
    const safetyRouter = createSafetyRouter({
      service: coordinatedSafetyRouterService,
      authenticate: authenticateAdmin,
      webOrigins: [...webOrigins]
    });

    const getAvailability = () => (draining ? 'DRAINING' : engine.state.availability);
    app = buildExpressApp({
      enabled: true,
      nodeEnv,
      trustProxyHops,
      webOrigins: [...webOrigins],
      rateLimitEnabled,
      authRouter,
      profileRouter,
      safetyRouter,
      getAvailability,
      isDraining: () => draining,
      isReady: getEnabledReadiness
    });

    httpServer = createServer(app);
    applyHttpServerTimeouts(httpServer, validatedHttpTimeouts);
    io = attachSocketServer(httpServer, {
      sessions: sessionRuntime,
      gateway,
      origins: [...webOrigins],
      isDraining: () => draining
    });
    io.engine.on('connection', transport => {
      if (draining) {
        try { transport.close(); } catch {}
        return;
      }
      transports.add(transport);
      transport.once('close', () => transports.delete(transport));
    });

    rooms = new RoomManager({
      io,
      gateway,
      epoch: repository.epoch,
      now,
      wall,
      timers,
      ...roomOptions
    });
    const { enabled: _ignoredRetentionEnabled, ...workerConfig } = retentionOptions ?? {};
    retentionWorker = createRetentionWorker({
      repository,
      isDraining: () => draining,
      now,
      timers,
      ...workerConfig
    });
  } catch (error) {
    cleanupOnBuildError();
    throw error;
  }

  const poolCloser = createPoolCloser({ pool, closePool, now, timers });
  const serverDrainer = createServerDrainer({ io, httpServer, transports, now, timers });

  function admissionDrained() {
    const snap = admission.snapshot();
    return Object.values(snap).every(lane => lane.active === 0 && lane.waiting === 0);
  }

  function collectDiagnostics({
    timedOut = draining ? lastShutdownTimedOut : false,
    ioDrained = serverDrainer.isDrained(),
    poolRequired = draining && closePool
  } = {}) {
    const eg = engine.gauges();
    const rg = rooms.gauges();
    const cg = safetyCoordinator.gauges();
    const fg = fences.recoveryGauges();
    const fgBase = fences.gauges();
    const gg = gateway.gauges();
    const adg = authDatabase.gauges();
    const adm = admission.snapshot();
    const poolSnap = poolCloser.snapshot();
    const httpClosed = serverDrainer.isHttpClosed();
    const availability = draining ? 'DRAINING' : engine.state.availability;
    const recoveryBudgetExhausted = recoveryBudgetExhaustedAtBoot && availability === 'RECOVERING';

    const engineDrained = eg.jobs === 0 && eg.tasks === 0 && eg.commands === 0 && eg.matches === 0
      && eg.allocated === 0 && eg.reservations === 0 && eg.proofs === 0 && eg.maintenanceWorkers === 0
      && eg.reservationWorkers === 0;
    const roomsDrained = rg.rooms === 0 && rg.cleanupPending === 0 && rg.pendingJoins === 0
      && rg.byMatch === 0 && rg.byConnection === 0;
    const coordinatorDrained = cg.workerActive === 0 && cg.pendingOps === 0 && cg.activePairs === 0
      && cg.activeReports === 0 && cg.activeAccounts === 0 && cg.reservedSlots === 0
      && cg.unresolvedPairs === 0 && cg.unresolvedReports === 0 && cg.unresolvedReviews === 0 && !cg.failClosed;
    const sessionsDrained = fg.unknown === 0 && fgBase.fences === 0 && fgBase.contexts === 0 && fgBase.accounts === 0;
    const gatewayDrained = gg.connections === 0 && gg.pending === 0 && gg.safetyRecovery === 0 && gg.safetyActive === 0
      && (gg.calls?.active ?? 0) === 0 && (gg.calls?.connections ?? 0) === 0 && (gg.calls?.retired ?? 0) === 0;
    const retSnap = retentionWorker ? retentionWorker.gauges() : { running: 0, timerActive: 0 };
    const retentionDrained = retSnap.running === 0 && (!draining || retSnap.timerActive === 0);
    const databaseDrained = adg.owned === 0 && Object.values(adm).every(lane => lane.active === 0 && lane.waiting === 0);

    const poolSatisfied = !poolRequired || poolSnap.closed;
    const drained = !timedOut && ioDrained && httpClosed && poolSatisfied && engineDrained && roomsDrained
      && coordinatorDrained && sessionsDrained && gatewayDrained && databaseDrained && retentionDrained;

    return {
      enabled: true,
      drained,
      timedOut,
      ioDrained,
      httpClosed,
      poolClosed: poolSnap.closed,
      poolCloseState: poolSnap.state,
      availability,
      schemaVerified,
      recoveryBatchesUsed,
      recoveryBudgetExhausted,
      lastStartErrorCode,
      lastStartCleanup,
      components: {
        engineDrained,
        roomsDrained,
        coordinatorDrained,
        sessionsDrained,
        gatewayDrained,
        databaseDrained,
        retentionDrained,
        ioDrained,
        httpClosed
      },
      engine: eg,
      rooms: rg,
      coordinator: cg,
      sessions: { ...fgBase, ...fg },
      gateway: gg,
      authDatabase: adg,
      retention: retSnap,
      admission: adm
    };
  }

  async function listenHttp() {
    if (httpServer.listening) {
      listenedOnce = true;
      return httpServer.address()?.port ?? null;
    }
    await new Promise((resolve, reject) => {
      const onError = err => { httpServer.off('listening', onListen); reject(err); };
      const onListen = () => { httpServer.off('error', onError); resolve(); };
      httpServer.once('error', onError);
      httpServer.once('listening', onListen);
      httpServer.listen(port, host);
    });
    listenedOnce = true;
    return httpServer.address()?.port ?? null;
  }

  async function start({ listen = true, listenBeforeRecovery = false } = {}) {
    if (draining || shutdownPromise) throw failConfig('SERVICE_UNAVAILABLE', 503);
    if (startPromise) return startPromise;

    startPromise = (async () => {
      try {
        if (listen && listenBeforeRecovery) await listenHttp();
        if (draining) throw failConfig('SERVICE_UNAVAILABLE', 503);

        const checkSchema = verifySchema ?? (() => verifyEnabledSchema({ repository }));
        await checkSchema({ repository, admission, tables: Object.keys(TABLES) });
        schemaVerified = true;
        if (draining) throw failConfig('SERVICE_UNAVAILABLE', 503);

        let recoveredCount = 0;
        let batchesUsed = 0;
        let exhaustedBatchBudget = false;
        let recoveryError = null;
        try {
          for (let batch = 0; batch < maxRecoveryBatches; batch++) {
            if (draining) throw failConfig('SERVICE_UNAVAILABLE', 503);
            const staleIds = await repository.staleCandidates(recoveryBatchLimit);
            if (!Array.isArray(staleIds)) throw failConfig('ENGINE_HISTORY_INVALID', 503);
            if (!staleIds.length) break;
            batchesUsed++;
            for (const staleId of staleIds) {
              if (draining) throw failConfig('SERVICE_UNAVAILABLE', 503);
              const classified = await repository.classifyInterrupted(staleId);
              if (!classified || classified.deployment_id !== repository.scope
                || classified.status !== 'ENDED'
                || !['PUBLISHED', 'ABORTED', 'UNCERTAIN'].includes(classified.publication_state)) {
                throw failConfig('ENGINE_HISTORY_INVALID', 503);
              }
              recoveredCount++;
            }
            if (staleIds.length < recoveryBatchLimit) break;
            if (batch === maxRecoveryBatches - 1) exhaustedBatchBudget = true;
          }
        } catch (error) {
          if (draining) throw error;
          recoveryError = error;
        }

        let booted = false;
        if (!recoveryError && !draining) {
          booted = await engine.boot();
        }
        if (draining) throw failConfig('SERVICE_UNAVAILABLE', 503);

        recoveryBatchesUsed = batchesUsed;
        recoveryBudgetExhaustedAtBoot = !booted && exhaustedBatchBudget;

        const preflightClean = booted
          && engine.state.availability === 'READY'
          && safetyCoordinator.gauges().failClosed === 0
          && safetyCoordinator.gauges().pendingOps === 0
          && fences.recoveryGauges().unknown === 0
          && rooms.gauges().cleanupPending === 0;

        if (!preflightClean) {
          if (requireReadyOnStart) {
            throw recoveryError ?? failConfig('SERVICE_UNAVAILABLE', 503);
          }
          if (listen && !listenBeforeRecovery && !draining) await listenHttp();
          if (draining) throw failConfig('SERVICE_UNAVAILABLE', 503);
          if (autoStartEngine && !draining && engine.state.availability !== 'DRAINING') {
            try { engine.start(); } catch {}
          }
          if (retentionAutoStart && !draining) {
            retentionWorker?.start();
          }
          started = true;
          return {
            enabled: true,
            ready: false,
            availability: engine.state.availability,
            deploymentId: repository.scope,
            epoch: repository.epoch,
            recoveredCount,
            recoveryBatchesUsed,
            recoveryBudgetExhausted: recoveryBudgetExhaustedAtBoot && engine.state.availability === 'RECOVERING',
            errorCode: recoveryError ? safeErrorCode(recoveryError) : null,
            port: httpServer.address()?.port ?? null
          };
        }

        if (listen && !listenBeforeRecovery && !draining) await listenHttp();
        if (draining) throw failConfig('SERVICE_UNAVAILABLE', 503);
        if (autoStartEngine && !draining && engine.state.availability !== 'DRAINING') {
          engine.start();
        }
        if (retentionAutoStart && !draining) {
          retentionWorker?.start();
        }
        started = true;
        return {
          enabled: true,
          ready: true,
          availability: engine.state.availability,
          deploymentId: repository.scope,
          epoch: repository.epoch,
          recoveredCount,
          recoveryBatchesUsed,
          recoveryBudgetExhausted: false,
          errorCode: null,
          port: httpServer.address()?.port ?? null
        };
      } catch (error) {
        if (!draining) startFailed = true;
        draining = true;
        lastStartErrorCode = safeErrorCode(error);
        try {
          lastStartCleanup = await shutdown({ timeoutMs: shutdownTimeoutMs });
        } catch {}
        throw error;
      }
    })();

    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  async function shutdown({ timeoutMs = shutdownTimeoutMs } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
      throw failConfig('INVALID_DEADLINE', 400);
    }
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
      draining = true;
      lastShutdownTimedOut = false;
      const deadlineMs = now() + timeoutMs;

      // 1. Refuse new HTTP/Socket handshakes and cancel future retention ticks immediately.
      retentionWorker?.beginShutdown();
      serverDrainer.initiateHttpClose();

      // 2. Stop accepting new safety actions, enter DRAINING, invalidate pending reservations,
      //    revoke private rooms synchronously, emit server_shutdown notifications, and trigger bounded disposal.
      safetyCoordinator.shutdown();
      engine.shutdown();

      // Give any freshly enqueued server_shutdown WebSocket frames a micro-turn before closing sockets.
      await new Promise(resolve => setImmediate(resolve));

      // 3. Run one bounded critical reconciliation pass for due safety/session obligations and settle active work.
      const waitForAdmissionDrain = async () => {
        while (!admissionDrained()) {
          const remaining = deadlineMs - now();
          if (remaining <= 0) return false;
          await new Promise(resolve => {
            const t = timers.setTimeout(resolve, Math.min(5, Math.max(1, remaining)));
            t?.unref?.();
          });
        }
        return true;
      };
      const settleEngineWork = async () => {
        while (now() < deadlineMs) {
          await engine.settle();
          const current = engine.gauges();
          if (current.jobs === 0 && current.tasks === 0 && current.commands === 0 && current.maintenanceWorkers === 0) {
            break;
          }
          await new Promise(resolve => setImmediate(resolve));
          const refreshed = engine.gauges();
          if (refreshed.jobs > 0 && refreshed.maintenanceWorkers === 0) {
            engine.step();
          }
          const after = engine.gauges();
          if (after.tasks === 0 && after.commands === 0 && after.maintenanceWorkers === 0 && after.reservationWorkers === 0) {
            break;
          }
        }
        return engine.gauges();
      };
      const dueOps = safetyCoordinator.unresolved({ dueOnly: true, limit: 1 }).length > 0;
      const dueSessions = sessionRuntime.unresolvedSessions({ dueOnly: true, limit: 1 }).length > 0;
      const settlement = Promise.allSettled([
        ...(dueOps || dueSessions ? [safetyCoordinator.reconcilePending().catch(() => {})] : []),
        safetyCoordinator.settle({ deadline: deadlineMs }).catch(() => {}),
        ...(retentionWorker ? [retentionWorker.shutdown({ deadline: deadlineMs }).catch(() => {})] : []),
        settleEngineWork().catch(() => {}),
        authDatabase.settle(),
        waitForAdmissionDrain()
      ]);
      const waited = await boundedWait(settlement, deadlineMs, { now, timers });

      // 4. Disconnect all gateway & legacy sockets and tear down Socket.IO / HTTP listeners cleanly.
      gateway.shutdown();
      const ioOutcome = await serverDrainer.drain(deadlineMs);

      const finalEngine = engine.shutdown();
      const prePoolDiag = collectDiagnostics({ timedOut: false, ioDrained: ioOutcome.drained, poolRequired: false });
      const allNonPoolDrained = finalEngine.drained && Object.values(prePoolDiag.components).every(Boolean);

      // 5. Close shared pool strictly within deadline ONLY when admission leases, DB work,
      //    workers, coordinator, unknown session obligations, Socket.IO, and HTTP listeners have genuinely settled.
      const safeToClosePool = prePoolDiag.components.databaseDrained
        && prePoolDiag.components.engineDrained
        && prePoolDiag.components.coordinatorDrained
        && prePoolDiag.components.retentionDrained
        && prePoolDiag.components.ioDrained
        && prePoolDiag.components.httpClosed
        && fences.recoveryGauges().unknown === 0;
      const poolSnap = safeToClosePool
        ? await poolCloser.close(deadlineMs)
        : poolCloser.snapshot();

      const timedOut = Boolean(
        ioOutcome.timedOut
        || poolSnap.timedOut
        || (!allNonPoolDrained && (waited.timedOut || now() >= deadlineMs))
      );
      lastShutdownTimedOut = timedOut;
      return collectDiagnostics({ timedOut, ioDrained: ioOutcome.drained, poolRequired: closePool });
    })();

    try {
      return await shutdownPromise;
    } finally {
      shutdownPromise = null;
    }
  }

  return Object.freeze({
    enabled: true,
    deploymentId,
    epoch: repository.epoch,
    pool,
    admission,
    fences,
    repository,
    sessions: sessionRuntime,
    authDatabase,
    service: safetyService,
    coordinator: safetyCoordinator,
    gateway,
    engine,
    rooms,
    retention: retentionWorker,
    app,
    httpServer,
    io,
    availability: () => (draining ? 'DRAINING' : engine.state.availability),
    status: () => {
      const diag = collectDiagnostics({
        timedOut: draining ? lastShutdownTimedOut : false,
        poolRequired: draining && closePool
      });
      return {
        enabled: true,
        phase: diag.availability,
        schemaVerified,
        started,
        listening: httpServer.listening,
        drained: diag.drained,
        timedOut: diag.timedOut,
        ioDrained: diag.ioDrained,
        httpClosed: diag.httpClosed,
        poolClosed: diag.poolClosed,
        poolCloseState: diag.poolCloseState,
        recoveryBatchesUsed,
        recoveryBudgetExhausted: diag.recoveryBudgetExhausted,
        lastStartErrorCode,
        lastStartCleanup
      };
    },
    gauges: () => collectDiagnostics({
      timedOut: draining ? lastShutdownTimedOut : false,
      poolRequired: draining && closePool
    }),
    admissionDrained,
    start,
    shutdown
  });
}
