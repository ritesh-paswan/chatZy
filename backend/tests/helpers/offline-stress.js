import './unit-env.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import jwt from 'jsonwebtoken';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { config } from '../../src/config.js';
import { pool as unusedPool } from '../../src/db.js';
import { createMatchmakingRuntime } from '../../src/matchmaking/runtime.js';
import { createIntegratedPool, assertRuntimeInvariants, assertZeroResidue, clientIO } from './integrated-runtime.js';
import { createInitialMatchmakingState, reduceMatchmakingState, canSubmitCommand } from '../../../frontend/src/matchmaking/state.js';
import { parseAcknowledgement, parseServerEvent } from '../../../frontend/src/matchmaking/protocol.js';
import { AbortGuard, boundedPush, distribution, seededRandom, PHASE_MS, MAX_OPERATIONS } from './stress-metrics.js';
import {
  ResponseObservations,
  RecoveryObservations,
  GcTelemetry,
  PhaseTimeline,
  SamplingContinuityTracker,
  ConnectionLifecycleObserver,
  TELEMETRY_BOUNDS,
  UNKNOWN_REASON_CODES,
  readMemoryComponents,
  readV8HeapTelemetry,
  readHarnessRetention,
  captureMemoryBoundary,
  unknown
} from './stress-observer.js';

const ORIGIN = 'http://127.0.0.1:5173';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const expected = new Set(['OWNERSHIP_CONFLICT', 'ALREADY_MATCHED', 'STALE_MATCH', 'STALE_SEARCH', 'SKIP_COOLDOWN', 'RATE_LIMIT_EXCEEDED', 'INVALID_STATE', 'SEARCH_TIMEOUT', 'REQUEST_ID_REUSED', 'BUSY']);
export const closeUnusedPool = () => unusedPool.end();

/** Real runtime, repository, admission, rooms, auth and Socket.IO; only SQL is modelled. */
export async function createStressRuntime({ count, seed, manifestDirectory = os.tmpdir() }) {
  const random = seededRandom(seed), runId = randomUUID(), scope = randomUUID(), epoch = randomUUID(), domain = `stress-${runId}.test`;
  const manifestPath = path.join(manifestDirectory, `chatzy-step17a-fixtures-${runId}.json`);
  const actors = Array.from({ length: count }, (_, index) => ({ index, userId: randomUUID(), sessionId: randomUUID() }));
  const ids = Array.from({ length: 20_000 }, () => randomUUID()); let idAt = 0;
  const nextId = () => { if (idAt >= ids.length) throw new Error('IDENTITY_BUDGET'); return ids[idAt++]; };
  const intents = new Set();
  const manifest = () => ({ offlineOnly: true, runId, scope, epoch, actors, reservedIds: ids, reportIntents: [...intents] });
  let manifestTail = Promise.resolve();
  const save = () => manifestTail = manifestTail.then(async () => {
    await fs.writeFile(manifestPath + '.tmp', JSON.stringify(manifest()), { mode: 0o600 });
    await fs.rename(manifestPath + '.tmp', manifestPath);
  });
  await save(); // Ownership is durable before the first synthetic fixture mutation.
  const db = createIntegratedPool({ users: [] });
  for (const map of Object.values(db.data)) map.clear(); // Newly created, isolated model only.
  const users = new Set(actors.map(a => a.userId)), sessions = new Set(actors.map(a => a.sessionId));
  for (const a of actors) {
    db.data.users.set(a.userId, { id: a.userId, email: `actor-${a.index}@${domain}`, display_name: 'Synthetic stress actor', college_domain: domain, email_verified: 1, adult_attested: 1, status: 'active' });
    db.data.sessions.set(a.sessionId, { id: a.sessionId, user_id: a.userId, expires_at: Date.now() + 3_600_000, revoked_at: null });
  }
  // One mutually incompatible waiter and an additional reciprocal blocked pair.
  for (let i = 1; i < actors.length; i++) for (const [a, b] of [[actors[0], actors[i]], [actors[i], actors[0]]]) {
    db.data.blocks.set(`${a.userId}:${b.userId}`, { blocker_id: a.userId, blocked_id: b.userId, created_at: Date.now() });
  }
  if (count > 3) for (const [a, b] of [[actors[1], actors[2]], [actors[2], actors[1]]]) db.data.blocks.set(`${a.userId}:${b.userId}`, { blocker_id: a.userId, blocked_id: b.userId, created_at: Date.now() });
  // Existing doubles keep SQL/parameters for assertions. Bound that PRIVATE
  // in-memory ring; export operation labels/durations, never SQL or parameters.
  db.state.log.push = function (...rows) { Array.prototype.push.apply(this, rows); if (this.length > 64) this.splice(0, this.length - 64); return this.length; };
  const stats = { modelSQL: [], operationCounts: {}, transactions: { begin: 0, commit: 0, rollback: 0 }, inFlightSQL: 0, peakSQL: 0,
    acknowledgements: [], outcomes: {}, recentOutcomes: [], lostAcknowledgements: 0, disconnects: 0, reconnects: 0,
    connections: 0, peakConnections: 0, pendingRequests: 0, peakRequests: 0, faults: [], unexpectedTotal: 0, invariantChecks: 0, fatal: null };
  let stopping = false, phase = 'setup';
  const responseObservations = new ResponseObservations(), recoveryObservations = new RecoveryObservations();
  let captureRecovery = () => {};
  const fail = code => { stats.fatal ??= code; stopping = true; };
  const originalGet = db.pool.getConnection.bind(db.pool);
  db.pool.getConnection = async () => {
    const connection = await originalGet(); let depth = 0;
    for (const method of ['execute', 'query']) {
      const original = connection[method].bind(connection);
      connection[method] = async (input, values = []) => {
        if (depth) return original(input, values);
        const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        const label = /^(?:START TRANSACTION|BEGIN)/.test(sql) ? 'begin' : sql === 'COMMIT' ? 'commit' : sql === 'ROLLBACK' ? 'rollback' : sql.startsWith('SELECT') ? 'read' : sql.startsWith('SHOW') ? 'schema' : 'write';
        if (stats.modelSQL.length >= MAX_OPERATIONS) throw new Error('MODEL_OPERATION_BUDGET');
        if (sql.startsWith('INSERT INTO user_reports')) { intents.add(values[0]); await save(); }
        const at = performance.now(); depth++; stats.inFlightSQL++; stats.peakSQL = Math.max(stats.peakSQL, stats.inFlightSQL); db.state.now = Date.now();
        stats.operationCounts[label] = (stats.operationCounts[label] ?? 0) + 1;
        if (label in stats.transactions) stats.transactions[label]++;
        let failed = false;
        try { return await original(input, values); }
        catch (error) { failed = true; throw error; }
        finally { depth--; stats.inFlightSQL--; boundedPush(stats.modelSQL, { at, ms: performance.now() - at, label, failed, phase }); captureRecovery(); }
      };
    }
    return connection;
  };
  const ownedTimers = new Set();
  const timers = {
    setTimeout(fn, ms) { const timer = setTimeout(() => { ownedTimers.delete(timer); fn(); }, ms); ownedTimers.add(timer); return timer; },
    clearTimeout(timer) { ownedTimers.delete(timer); clearTimeout(timer); }
  };
  const runtime = createMatchmakingRuntime({ enabled: true, pool: db.pool, deploymentId: scope, serverEpoch: epoch,
    collegeDomains: [domain], adminUserIds: [actors[1].userId], webOrigins: [ORIGIN], port: 0,
    jwtSecret: config.jwtSecret, cursorSecret: randomBytes(32), now: () => performance.now(), wall: Date.now,
    timers, id: nextId, randomIndex: random, autoStartEngine: true, rateLimitEnabled: true, shutdownTimeoutMs: PHASE_MS.cleanup });
  const searches = new Map(), reservations = new Map(), activation = [], queue = { matched: [], cancelled: [], timeout: [], disconnected: [], censored: [] };
  const state = runtime.engine.state;
  captureRecovery = () => { try { return recoveryObservations.capture(runtime); } catch { fail('OBSERVATION_GAUGE_FAILURE'); } };
  const handle = runtime.gateway.handle.bind(runtime.gateway);
  runtime.gateway.handle = (receiver, event, payload, ack) => responseObservations.run(payload?.requestId, () => handle(receiver, event, payload, ack));
  const account = state.account.bind(state);
  state.account = (...args) => { const value = account(...args); responseObservations.accountRead(value); return value; };
  const setAvailability = state.setAvailability.bind(state);
  state.setAvailability = value => { const result = setAvailability(value); responseObservations.stateAvailability(value); captureRecovery(); return result; };
  const join = runtime.engine.join.bind(runtime.engine);
  runtime.engine.join = (...args) => {
    responseObservations.joinStarted();
    try {
      const result = join(...args); responseObservations.joinReturned();
      result.then(() => captureRecovery(), error => { responseObservations.joinFailed(error); captureRecovery(); });
      return result;
    } catch (error) { responseObservations.joinReturned(); responseObservations.joinFailed(error); throw error; }
  };
  const eligibility = runtime.repository.currentEligibility.bind(runtime.repository);
  runtime.repository.currentEligibility = (...args) => {
    responseObservations.eligibilityEntered(); const result = eligibility(...args);
    result.then(() => captureRecovery(), error => { responseObservations.eligibilityFailed(error); captureRecovery(); }); return result;
  };
  const authorize = runtime.sessions.authorize.bind(runtime.sessions);
  // The real provider is immutable. Decorate only the gateway's test-instance
  // reference, forwarding the exact original promise and all other methods.
  runtime.gateway.sessions = Object.freeze({ ...runtime.sessions, authorize(...args) {
    const result = authorize(...args); result.then(value => responseObservations.authorized(value), () => {}); return result;
  } });
  const reconcile = runtime.coordinator.reconcilePending.bind(runtime.coordinator);
  runtime.coordinator.reconcilePending = (...args) => { captureRecovery(); const result = reconcile(...args); captureRecovery();
    result.then(() => captureRecovery(), () => captureRecovery()); return result; };
  const finishSearch = (id, outcome) => { const entry = searches.get(id); if (entry && !entry.outcome) { entry.outcome = outcome; boundedPush(queue[outcome], performance.now() - entry.at); } };
  const enqueue = state.enqueue.bind(state);
  state.enqueue = (...args) => { responseObservations.enqueueEntered(); const result = enqueue(...args); if (result.code === 'JOINED') searches.set(result.search.searchId, { at: result.search.enqueuedAt }); captureRecovery(); return result; };
  const reserve = state.reserve.bind(state);
  state.reserve = (...args) => { const result = reserve(...args); if (result) reservations.set(result.id, { at: performance.now(), captures: result.captures, published: false }); captureRecovery(); return result; };
  const publish = state.publish.bind(state);
  state.publish = (...args) => { const result = publish(...args), observation = reservations.get(args[0]); assert.ok(observation); observation.published = true;
    boundedPush(activation, performance.now() - observation.at); for (const capture of observation.captures) finishSearch(capture.searchId, 'matched'); captureRecovery(); return result; };
  const cancel = state.cancel.bind(state);
  state.cancel = (id, searchId, reason) => { const result = cancel(id, searchId, reason); finishSearch(searchId, reason === 'search_timeout' ? 'timeout' : 'cancelled'); return result; };
  const disconnect = state.disconnect.bind(state);
  state.disconnect = (...args) => { const c = state.connection(args[0]), before = c && state.account(c.userId); const result = disconnect(...args); if (before?.search) finishSearch(before.search.searchId, 'disconnected'); return result; };
  const connections = new Set(), active = new Map(), inFlight = new Set();
  const connectionObserver = new ConnectionLifecycleObserver({ expectedCohort: count });
  const plannedDisconnects = new WeakMap();
  runtime.io.on('connection', serverSocket => {
    serverSocket.once('disconnect', reason => {
      connectionObserver.recordServerDisconnect({ reason });
    });
  });
  function disconnectClient(c, cause = 'churn-reconnect') {
    if (!c?.socket) return;
    plannedDisconnects.set(c.socket, { planned: true, cause });
    c.socket.disconnect();
  }
  const reduce = (c, action) => { c.view = reduceMatchmakingState(c.view, { connectionGen: c.view.connectionGen, now: Date.now(), ...action }); };
  const privacy = (c, event, payload) => {
    const decoded = parseServerEvent(event, payload), parsed = decoded.payload ?? decoded;
    if (event === 'authenticated') { assert.equal(parsed.userId, c.actor.userId); return; }
    const walk = value => { if (!value || typeof value !== 'object') return; for (const [key, item] of Object.entries(value)) { assert.doesNotMatch(key, /^(?:userId|user_a_id|user_b_id|sessionId|email|roomKey|socketId|subject_id|reporter_id|category)$/i); walk(item); } };
    walk(parsed);
    const snapshot = parsed.snapshot;
    if (snapshot?.ownership === 'other') { assert.equal(snapshot.search, null); assert.equal(snapshot.match, null); assert.equal(event, 'match:state'); }
    if (event === 'match:found') {
      const match = state.active(parsed.matchId); assert.ok(match); const ownerIndex = match.users.indexOf(c.actor.userId); assert.ok(ownerIndex >= 0); assert.equal(match.owners[ownerIndex], c.socket.id);
    }
    if (event === 'safety:confirmed') assert.ok(c.requests.has(parsed.requestId), 'Safety notification must target its initiating connection.');
  };
  async function connect(actor, { secondary = false, reconnect = false } = {}) {
    if (stopping) throw new Error('ADMISSIONS_STOPPED');
    const token = jwt.sign({}, config.jwtSecret, { subject: actor.userId, issuer: 'chatzy-api', audience: 'chatzy-web', jwtid: actor.sessionId, expiresIn: '1h' });
    const socket = clientIO(`http://127.0.0.1:${runtime.httpServer.address().port}`, { transports: ['websocket'], autoConnect: false, reconnection: false, forceNew: true, timeout: 8000, extraHeaders: { Origin: ORIGIN, Cookie: `chatzy_session=${token}` } });
    const c = { actor, socket, secondary, requests: new Set(), view: createInitialMatchmakingState({ authStatus: 'authenticated', userId: actor.userId }) };
    reduce(c, { type: 'SOCKET_CONNECTING' }); connections.add(c);
    socket.onAny((event, payload) => { try { privacy(c, event, payload); if (!(c.dropSafetyNotification && event === 'safety:confirmed')) reduce(c, { type: 'SERVER_EVENT', event, payload }); } catch { fail('WIRE_PRIVACY_OR_CONTRACT'); } });
    socket.on('disconnect', reason => {
      stats.disconnects++;
      const mark = plannedDisconnects.get(socket);
      plannedDisconnects.delete(socket);
      connectionObserver.recordDisconnect({
        atMs: performance.now() - startAtMs,
        phase,
        planned: Boolean(mark?.planned),
        reason,
        cause: mark?.cause ?? 'unplanned',
        connectedSocketsAfter: Math.max(0, runtime.io?.engine?.clientsCount ?? 0),
        secondary
      });
      reduce(c, { type: 'SOCKET_DISCONNECTED', reason: reason || 'transport close' });
    });
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('SYNTHETIC_CONNECT_TIMEOUT')), 8000);
        socket.once('match:state', () => { clearTimeout(timeout); resolve(); });
        socket.once('connect_error', err => { clearTimeout(timeout); reject(Object.assign(new Error('SYNTHETIC_CONNECT_ERROR'), { cause: err })); });
        socket.connect();
      });
    } catch (error) {
      if (reconnect) {
        connectionObserver.recordReconnect({
          atMs: performance.now() - startAtMs,
          phase,
          ok: false,
          connectedSocketsAfter: Math.max(0, runtime.io?.engine?.clientsCount ?? 0),
          errorCode: /^[A-Z0-9_]+$/.test(error?.message) ? error.message : 'SYNTHETIC_CONNECT_ERROR'
        });
      }
      throw error;
    }
    if (!secondary) active.set(actor.index, c);
    stats.connections++; stats.peakConnections = Math.max(stats.peakConnections, runtime.io.engine.clientsCount);
    if (reconnect) {
      connectionObserver.recordReconnect({
        atMs: performance.now() - startAtMs,
        phase,
        ok: true,
        connectedSocketsAfter: runtime.io.engine.clientsCount
      });
    }
    assert.equal(c.view.transport, 'ready'); return c;
  }
  function command(c, event, params = {}, { raw = false, payload: supplied = null, dropAck = false, delayAckMs = 0, controlledCodes = [] } = {}) {
    if (stopping) return Promise.resolve({ local: 'admissions-stopped' });
    if (!c.socket.connected) return Promise.resolve({ local: 'disconnected' });
    let payload = supplied;
    if (!payload && !raw && event !== 'match:status') {
      if (!canSubmitCommand(c.view, event, Date.now())) return Promise.resolve({ local: 'policy' });
      reduce(c, { type: 'CMD_START', event, params, requestId: nextId() });
      payload = [c.view.pendingIntent, c.view.cleanupIntent].find(p => p?.event === event)?.payload;
      assert.ok(payload);
    } else if (!payload) {
      const snapshot = c.view.snapshot;
      payload = event === 'match:status' ? { requestId: nextId(), epoch: snapshot?.epoch ?? null }
        : { requestId: nextId(), epoch: snapshot.epoch, knownRevision: snapshot.revision, ...params };
    }
    c.requests.add(payload.requestId);
    const responseEntry = responseObservations.begin(payload.requestId, event, phase, c.view.snapshot?.availability);
    captureRecovery();
    const at = performance.now(); stats.pendingRequests++; stats.peakRequests = Math.max(stats.peakRequests, stats.pendingRequests);
    const work = new Promise(resolve => {
      c.socket.timeout(10_000).emit(event, payload, async (error, ack) => {
        try {
          if (error) { stats.lostAcknowledgements++; stats.unexpectedTotal++; boundedPush(stats.recentOutcomes, 'unexpected', 1000); responseObservations.timeout(responseEntry, phase); fail('UNEXPECTED_ACK_LOSS'); return resolve({ lost: true }); }
          parseAcknowledgement(ack); boundedPush(stats.acknowledgements, performance.now() - at);
          stats.outcomes[ack.code] = (stats.outcomes[ack.code] ?? 0) + 1;
          const outcome = ack.ok ? 'success' : expected.has(ack.code) ? 'policy' : controlledCodes.includes(ack.code) ? 'expected-fault' : 'unexpected';
          if (outcome === 'unexpected') stats.unexpectedTotal++;
          responseObservations.response(responseEntry, ack, outcome, controlledCodes.includes(ack.code), phase);
          captureRecovery();
          stats.recentOutcomes.push(outcome); if (stats.recentOutcomes.length > 100) stats.recentOutcomes.shift();
          if (dropAck) { stats.lostAcknowledgements++; return resolve({ lost: true, payload }); }
          if (delayAckMs) await sleep(delayAckMs);
          if (!raw && event !== 'match:status') reduce(c, { type: 'ACK_RECEIVED', event, ack });
          return resolve(ack);
        } catch { stats.unexpectedTotal++; fail('ACK_CONTRACT_OR_CORRELATION'); resolve({ invalid: true }); }
      });
    }).finally(() => { stats.pendingRequests--; inFlight.delete(work); responseObservations.end(payload.requestId); captureRecovery(); });
    inFlight.add(work); return work;
  }
  function invariants() {
    runtime.engine.assertInvariants(); assert.ok(db.stats.peak <= 8); assert.ok(runtime.io.engine.clientsCount <= count); assert.ok(stats.pendingRequests <= 16);
    // ACTIVE SQL history alone is not an active local pairing. During a valid
    // fenced compensation it can precede its terminal write. Check actual local
    // assignments continuously; apply the older stable-checkpoint DB helper only
    // when all connected accounts are READY and database work has settled.
    let ready = db.stats.held === 0;
    for (const a of actors) if (state.account(a.userId)?.availability === 'RECOVERING') ready = false;
    for (const row of db.data.matches.values()) if (state.active(row.id)) {
      assert.equal(db.data.blocks.has(`${row.user_a_id}:${row.user_b_id}`) || db.data.blocks.has(`${row.user_b_id}:${row.user_a_id}`), false);
    }
    if (ready) assertRuntimeInvariants(runtime, db);
    for (const c of connections) {
      if (c.view.cleanupIntent) assert.notEqual(c.view.cleanupIntent.requestId, c.view.pendingIntent?.requestId);
      if (c.view.snapshot?.ownership === 'other') { assert.equal(c.view.snapshot.match, null); assert.equal(c.view.snapshot.search, null); }
    }
    stats.invariantChecks++;
  }
  const startAtMs = performance.now();
  const phaseTimeline = new PhaseTimeline({ initialPhase: 'setup', startedAtMs: startAtMs });
  const snapshotRetention = ({ samples: currentSamples = null } = {}) => readHarnessRetention({
    connections,
    active,
    intents,
    searches,
    reservations,
    stats,
    db,
    runtime,
    ownedTimers,
    inFlight,
    samples: currentSamples,
    activation,
    queue,
    responseObservations,
    recoveryObservations,
    reservedIdentityPoolTotal: ids.length,
    reservedIdentitiesConsumed: idAt
  });

  async function cleanup() {
    const cleanupStarted = performance.now(); stopping = true; db.hooks.clear(); db.state.hook = null;
    // Right-censor still-waiting searches at measurement end, before teardown
    // disconnects. Do not misclassify teardown time as a user cancellation.
    for (const [id, observation] of searches) if (!observation.outcome) finishSearch(id, 'censored');
    phase = 'cleanup';
    for (const c of connections) disconnectClient(c, 'cleanup');
    await Promise.allSettled([...inFlight]);
    const receipt = await runtime.shutdown({ timeoutMs: Math.max(1, Math.floor(PHASE_MS.cleanup - (performance.now() - cleanupStarted))) });
    assert.equal(receipt.drained, true, 'Offline runtime did not drain.'); assertZeroResidue(runtime, db);
    const runtimeDrainageBoundary = captureMemoryBoundary('runtimeDrainage', {
      startAtMs,
      retention: snapshotRetention(),
      details: {
        drained: receipt.drained,
        socketsRemaining: runtime.io.engine.clientsCount,
        note: 'Logical runtime/sockets/engine drained; synthetic fixture rows and closure histories remain until exactFixtureCleanup.'
      }
    });
    for (const [id, observation] of searches) if (!observation.outcome) finishSearch(id, 'censored');
    for (const row of db.data.matches.values()) assert.ok(row.deployment_id === scope && users.has(row.user_a_id) && users.has(row.user_b_id), 'Cleanup match ownership mismatch.');
    for (const row of db.data.reports.values()) assert.ok(db.data.matches.has(row.match_id) && users.has(row.reporter_id) && users.has(row.subject_id), 'Cleanup report ownership mismatch.');
    for (const row of db.data.blocks.values()) assert.ok(users.has(row.blocker_id) && users.has(row.blocked_id), 'Cleanup block ownership mismatch.');
    for (const [name, allowed] of [['sessions', sessions], ['users', users]]) for (const id of db.data[name].keys()) assert.ok(allowed.has(id), 'Cleanup identity ownership mismatch.');
    for (const name of ['reports', 'blocks', 'matches', 'sessions', 'otps', 'users']) for (const id of [...db.data[name].keys()]) db.data[name].delete(id);
    for (const map of Object.values(db.data)) assert.equal(map.size, 0);
    assert.equal(ownedTimers.size, 0); assert.equal(stats.inFlightSQL, 0); assert.equal(inFlight.size, 0);
    assert.equal(responseObservations.pending, 0); captureRecovery();
    await manifestTail; await fs.unlink(manifestPath); connections.clear(); active.clear();
    const exactFixtureCleanupBoundary = captureMemoryBoundary('exactFixtureCleanup', {
      startAtMs,
      retention: snapshotRetention(),
      details: {
        syntheticRowsRemaining: 0,
        recoveryManifestRemoved: true,
        retainedAccountRecordsAtShutdown: receipt.engine.accounts,
        note: 'All fixture rows, connections, and manifest removed; logical cleanup does not imply immediate OS RSS reduction.'
      }
    });
    return {
      drained: true,
      syntheticRowsRemaining: 0,
      modelLeases: db.stats.held,
      runtimeTimers: ownedTimers.size,
      requests: inFlight.size,
      sockets: runtime.io.engine.clientsCount,
      recoveryManifestRemoved: true,
      retainedAccountRecordsAtShutdown: receipt.engine.accounts,
      boundaries: { runtimeDrainage: runtimeDrainageBoundary, exactFixtureCleanup: exactFixtureCleanupBoundary }
    };
  }
  async function disposeFailedModel() {
    // Only a failed OFFLINE model: keep its credential-free recovery manifest,
    // do not claim settlement, and prevent the diagnostic worker hanging forever.
    stopping = true; phase = 'cleanup'; runtime.engine.stop(); db.hooks.clear(); db.state.hook = null;
    for (const c of connections) disconnectClient(c, 'failed-disposal');
    runtime.io.disconnectSockets(true); runtime.io.close(); runtime.httpServer.closeAllConnections(); runtime.httpServer.close();
    for (const timer of ownedTimers) clearTimeout(timer); ownedTimers.clear();
  }
  return { runtime, db, actors, stats, random, connect, disconnectClient, command, active, connections, inFlight, ownedTimers, invariants, cleanup, disposeFailedModel,
    responseObservations, recoveryObservations, captureRecovery, snapshotRetention, startAtMs, phaseTimeline, connectionObserver,
    dispatch: reduce, fail, get stopping() { return stopping; }, get phase() { return phase; }, setPhase(value) { phase = value; phaseTimeline.enter(value); }, manifestPath,
    results: () => ({ activationMs: distribution(activation), queueMs: Object.fromEntries(Object.entries(queue).map(([k, v]) => [k, distribution(v)])),
      attemptedPairings: reservations.size, successfulMatches: activation.length, failedPairings: [...reservations.values()].filter(r => !r.published).length }) };
}

export async function networkScenarios(h, observe = () => {}) {
  const records = [];
  const done = (name, expectedState) => { records.push({ name, expected: expectedState, observed: expectedState, result: 'PASS' }); observe(name); };
  const wait = async predicate => { const end = performance.now() + 8000; while (!predicate()) { if (h.stopping || performance.now() >= end) throw new Error('SCENARIO_WAIT_EXPIRED'); await sleep(5); } };
  const matched = async () => {
    for (const c of h.active.values()) if (c.actor.index !== 0 && c.view.snapshot?.state === 'IDLE' && c.view.snapshot.availability === 'READY') await h.command(c, 'match:join');
    await wait(() => [...h.active.values()].some(c => c.view.snapshot?.state === 'MATCHED' && !c.view.pendingIntent));
    return [...h.active.values()].find(c => c.view.snapshot?.state === 'MATCHED' && !c.view.pendingIntent);
  };
  // Commit truth is real within the SQL model. Only callback delivery is delayed.
  let owner = await matched(), before = h.stats.outcomes.REPORTED ?? 0;
  let report = h.command(owner, 'safety:report', { category: 'spam' }, { delayAckMs: 500 });
  await wait(() => (h.stats.outcomes.REPORTED ?? 0) > before);
  assert.equal(owner.view.pendingIntent.event, 'safety:report');
  let [ack, cleanup] = await Promise.all([report, h.command(owner, 'match:leave')]);
  assert.equal(ack.code, 'REPORTED'); assert.equal(cleanup.ok, true); assert.equal(owner.view.safetyOutcome.reportId, ack.reportId);
  done('report-leave-delayed-ack', 'confirmed report receipt retained independently of Leave');

  owner = await matched();
  const spare = [...h.active.values()].find(c => c !== owner && c.actor.index !== 0);
  const spareId = spare.socket.id; h.disconnectClient(spare, 'controlled-scenario'); await wait(() => !h.runtime.engine.state.connection(spareId));
  const secondary = await h.connect(owner.actor, { secondary: true });
  assert.equal(secondary.view.snapshot.ownership, 'other'); assert.equal(secondary.view.snapshot.match, null);
  assert.equal((await h.command(secondary, 'match:join', {}, { raw: true })).code, 'OWNERSHIP_CONFLICT');
  h.disconnectClient(secondary, 'controlled-scenario-secondary'); await sleep(110);
  const restored = await h.connect(spare.actor, { reconnect: true }); h.stats.reconnects++; assert.equal(restored.view.snapshot.state, 'IDLE');
  done('secondary-tab-and-restore', 'secondary denied/private fields absent; disconnected account reconnects IDLE');

  owner = await matched(); owner.dropSafetyNotification = true;
  const priorReports = h.db.data.reports.size;
  const lost = await h.command(owner, 'safety:report', { category: 'harassment' }, { dropAck: true });
  assert.equal(lost.lost, true); const original = owner.view.pendingIntent;
  assert.ok(original); await sleep(Math.max(0, original.lastSentAt + 10_005 - Date.now()));
  h.dispatch(owner, { type: 'CMD_ACK_TIMEOUT_10S', requestId: original.requestId, attempt: 0 });
  assert.equal(owner.view.pendingIntent.phase, 'uncertain');
  assert.equal((await h.command(owner, 'match:status', {}, { raw: true })).code, 'STATE');
  assert.equal(owner.view.safetyOutcome, null, 'Generic status cannot prove a report was saved.');
  h.dispatch(owner, { type: 'CMD_RETRY' });
  const replay = await h.command(owner, original.event, {}, { raw: true, payload: original.payload });
  h.dispatch(owner, { type: 'ACK_RECEIVED', event: original.event, ack: replay }); owner.dropSafetyNotification = false;
  assert.equal(replay.code, 'REPORTED'); assert.equal(owner.view.safetyOutcome.reportId, replay.reportId); assert.equal(h.db.data.reports.size, priorReports + 1);
  done('lost-ack-duplicate-exact-retry', '10-second uncertainty; same-ID cached receipt, one model row; status not success');
  const oldSnapshot = owner.view.snapshot;
  h.disconnectClient(owner, 'controlled-scenario'); await sleep(110); const fresh = await h.connect(owner.actor, { reconnect: true }); h.stats.reconnects++;
  assert.equal(fresh.view.snapshot.state, 'IDLE'); assert.equal(fresh.view.pendingIntent, null);
  assert.equal((await h.command(fresh, original.event, {}, { raw: true, payload: original.payload })).code, 'REQUEST_ID_REUSED');
  h.dispatch(fresh, { type: 'SERVER_EVENT', event: 'match:state', payload: { snapshot: oldSnapshot }, connectionGen: fresh.view.connectionGen - 1 });
  assert.equal(fresh.view.snapshot.state, 'IDLE');
  done('reconnect-old-replay-delayed-event', 'no automatic replay; old-connection command rejected; old-generation state ignored');

  owner = await matched(); await h.command(owner, 'match:leave');
  const previousMatch = owner.view.recentMatch?.matchId; assert.ok(previousMatch);
  h.runtime.engine.stop();
  try {
    assert.equal((await h.command(owner, 'match:join')).code, 'JOINED');
    before = h.stats.outcomes.REPORTED ?? 0;
    report = h.command(owner, 'safety:report', { category: 'other' }, { delayAckMs: 500 });
    await wait(() => (h.stats.outcomes.REPORTED ?? 0) > before);
    const pending = owner.view.pendingIntent; assert.equal(pending.payload.matchId, previousMatch);
    [ack, cleanup] = await Promise.all([report, h.command(owner, 'match:cancel')]);
    assert.equal(ack.code, 'REPORTED'); assert.equal(cleanup.code, 'CANCELLED'); assert.equal(owner.view.safetyOutcome.reportId, ack.reportId);
    assert.equal(owner.view.snapshot.state, 'IDLE');
  } finally { h.runtime.engine.start(); }
  done('previous-report-new-search-cancel', 'original previous-match report survives independent cancellation of newer search');

  owner = await matched();
  const block = h.command(owner, 'safety:block', {}, { delayAckMs: 500, controlledCodes: ['SERVICE_UNAVAILABLE'] });
  const leave = h.command(owner, 'match:leave', {}, { controlledCodes: ['SERVICE_UNAVAILABLE'] }); const [blocked, left] = await Promise.all([block, leave]);
  // A truly concurrent cleanup may win current authorization. Both definitive
  // rejection and confirmed block are valid; neither may fabricate success.
  assert.ok(blocked.ok || ['SERVICE_UNAVAILABLE', 'INVALID_STATE', 'BUSY'].includes(blocked.code));
  assert.ok(left.ok || ['SERVICE_UNAVAILABLE', 'STALE_MATCH', 'BUSY'].includes(left.code));
  assert.equal(owner.view.pendingIntent, null); assert.equal(owner.view.cleanupIntent, null);
  assert.equal(owner.view.safetyOutcome.code, blocked.code);
  done('concurrent-block-leave', blocked.ok ? 'authoritative block retained after cleanup' : 'definitive fail-closed block outcome retained after cleanup');

  // Fail a real repository candidate read at its in-memory SQL boundary. The
  // engine must stop selection/admission and recover via its existing backoff.
  let injected = false;
  h.db.hooks.set('candidate:eligibility', () => { h.db.hooks.delete('candidate:eligibility'); injected = true; h.responseObservations.injectedCandidateFailure(); throw Object.assign(new Error('Controlled offline read failure'), { code: 'MODEL_READ_FAILURE' }); });
  for (const c of h.active.values()) if (c.actor.index !== 0 && c.view.snapshot?.state === 'IDLE') await h.command(c, 'match:join');
  await wait(() => injected); await wait(() => h.runtime.availability() === 'READY');
  h.invariants(); done('candidate-read-failure-recovery', 'controlled failed model read; bounded recovery; no false activation');
  return records;
}

export async function runTier({
  count,
  seed,
  progress = () => {},
  readMemoryFn = () => process.memoryUsage(),
  createGcTelemetry = options => new GcTelemetry(options),
  phaseMs = PHASE_MS,
  runScenarios = true,
  onBeforeChurn = null,
  manifestDirectory = os.tmpdir(),
  monotonicNow = () => performance.now()
}) {
  const h = await createStressRuntime({ count, seed, manifestDirectory }), started = monotonicNow(), guard = new AbortGuard();
  const samples = [], phases = [], scenarioResults = [];
  let baselineRSS = null, baselineMemory = null, cleanupResult = null, verdict = 'INCOMPLETE', errorCode = null;
  let lastWorkloadSample = null, cleanupEntryBoundary = null;
  let cleanupStartedAtMs = null;
  const continuityTracker = new SamplingContinuityTracker();
  const loop = monitorEventLoopDelay({ resolution: 10 });
  let sampler = null;
  let gcTelemetry = null;
  let gcStartupFailed = false;
  let workloadStarted = false;
  let cpuAt = process.cpuUsage(), windowAt = monotonicNow(), sqlAt = 0, nextSample = monotonicNow() + 1000, nextAction = 0, sampleNumber = 0;
  const recordScenario = (name, expectedState, observed) => { assert.ok(observed, 'Scenario did not satisfy its expected outcome.'); scenarioResults.push({ name, expected: expectedState, observed: expectedState, result: 'PASS' }); };
  const inspect = () => {
    h.invariants(); h.captureRecovery(); const at = monotonicNow(); if (at < nextSample) return; nextSample = at + 1000;
    const memory = readMemoryFn(), g = h.runtime.engine.gauges(), admission = h.runtime.admission.snapshot();
    const memoryComponents = readMemoryComponents(memory);
    const v8Heap = readV8HeapTelemetry();
    const retention = h.snapshotRetention({ samples });
    const windowReady = at - windowAt >= 10_000; let cpu = null, lag = null, sql = null;
    if (windowReady) {
      const used = process.cpuUsage(cpuAt); cpu = (used.user + used.system) / ((at - windowAt) * 1000) * 100; lag = loop.percentile(95) / 1e6;
      sql = distribution(h.stats.modelSQL.slice(sqlAt).map(x => x.ms)).p95; sqlAt = h.stats.modelSQL.length; cpuAt = process.cpuUsage(); windowAt = at; loop.reset();
    }
    const reason = guard.check({ rss: memory.rss, baselineRSS, cpuPercent: cpu ?? 0, loopP95: lag ?? 0,
      modelSQLP95: sql, modelTimeoutsLastMinute: h.stats.modelSQL.filter(x => x.at >= at - 60_000 && x.ms >= 3000).length,
      outcomes: h.stats.recentOutcomes, operations: h.stats.modelSQL.length + 4000, elapsedMs: at - started, ceilingMs: 360_000 });
    if (reason) h.fail(reason);
    const connectedSockets = h.runtime.io.engine.clientsCount;
    const gatewayConnections = h.runtime.gateway.gauges().connections;
    const elapsedMs = at - started;
    const sampleEntry = { second: ++sampleNumber, elapsedMs, phase: h.phase, rss: memory.rss, heapUsed: memory.heapUsed,
      memory: memoryComponents, v8Heap, retention,
      cpuOneCorePercent: cpu, eventLoopP95Ms: lag, modelSQLP95: sql,
      slowModelWindows: guard.slowWindows, sockets: connectedSockets, queue: g.queued, heldAllocations: g.held, allocated: g.allocated, reservations: g.reservations,
      reservationWorkers: g.reservationWorkers, commands: g.commands, engineTasks: g.tasks, runtimeTimers: h.ownedTimers.size, pendingRequests: h.stats.pendingRequests,
      clientAckCallbacks: [...h.connections].reduce((n, c) => n + Object.keys(c.socket.acks).length, 0), admission, candidateStatements: g.metrics.candidateStatements, passes: g.metrics.passes,
      recovery: h.recoveryObservations.current };
    continuityTracker.recordSample({ second: sampleEntry.second, elapsedMs, phase: h.phase });
    h.connectionObserver.recordSample({ phase: h.phase, connectedSockets, gatewayConnections });
    boundedPush(samples, sampleEntry, 400);
    if (h.phase !== 'cleanup') {
      lastWorkloadSample = sampleEntry;
    }
  };
  async function workload(churn) {
    if (h.inFlight.size >= 4) return;
    const index = 1 + h.random(count - 1), c = h.active.get(index); if (!c?.socket.connected || c.view.pendingIntent || c.view.cleanupIntent) return;
    const s = c.view.snapshot; if (!s || s.availability !== 'READY') return;
    let promise;
    if (s.state === 'IDLE') promise = h.command(c, 'match:join');
    else if (['QUEUED', 'MATCHING'].includes(s.state)) promise = h.command(c, 'match:cancel');
    else if (s.state === 'MATCHED') {
      const pick = h.random(churn ? 4 : 8);
      if (pick === 0) promise = h.command(c, 'match:leave');
      else if (pick === 1) promise = h.command(c, 'match:skip');
      else if (pick === 2 && churn) {
        h.disconnectClient(c, 'churn-reconnect'); await sleep(110); const fresh = await h.connect(c.actor, { reconnect: true }); h.stats.reconnects++;
        assert.equal(fresh.view.snapshot.state, 'IDLE'); assert.equal(fresh.view.pendingIntent, null); assert.equal(fresh.view.cleanupIntent, null);
        recordScenario('reconnect-no-replay', 'fresh IDLE, no automatic search/match', true); return;
      }
    }
    if (promise) promise.catch(() => h.fail('WORKLOAD_EXCEPTION'));
  }
  async function phase(name, duration) {
    h.setPhase(name); const at = monotonicNow(); progress({ phase: name, tier: count }); phases.push({ phase: name, targetMs: duration, startedMs: at - started });
    while (monotonicNow() < at + duration && !h.stopping) { inspect(); if (monotonicNow() >= nextAction) { nextAction = monotonicNow() + 500; await workload(name === 'churn'); } await sleep(50); }
    phases.at(-1).actualMs = monotonicNow() - at; if (h.stopping) throw new Error(h.stats.fatal ?? 'ABORTED');
  }
  try {
    loop.enable();
    sampler = setInterval(() => { try { inspect(); } catch { h.fail('SAFETY_INVARIANT'); } }, 1000);
    await h.runtime.start({ listen: true });
    try {
      gcTelemetry = createGcTelemetry({ originMs: started, phaseTimeline: h.phaseTimeline });
      gcTelemetry.start();
    } catch (err) {
      gcStartupFailed = true;
      throw err;
    }
    h.setPhase('ramp'); progress({ phase: 'ramp', tier: count });
    for (const actor of h.actors) {
      if (h.stopping) throw new Error('RAMP_ABORTED');
      const at = monotonicNow(), c = await h.connect(actor); await h.command(c, 'match:join'); inspect();
      await sleep(Math.max(0, 110 - (monotonicNow() - at))); // <=10 admissions/second, also during reconnect.
    }
    workloadStarted = true;
    h.connectionObserver.recordTransition('warmupEntry', {
      atMs: monotonicNow() - started,
      connectedSockets: h.runtime.io.engine.clientsCount,
      gatewayConnections: h.runtime.gateway.gauges().connections
    });
    await phase('warmup', phaseMs.warmup);
    const baselineRaw = readMemoryFn();
    baselineMemory = captureMemoryBoundary('postWarmupBaseline', {
      now: monotonicNow,
      startAtMs: started,
      includeV8Heap: false,
      retention: h.snapshotRetention({ samples }),
      memory: baselineRaw
    });
    baselineRSS = baselineMemory.memory.rss;
    h.connectionObserver.recordTransition('warmupExit', {
      atMs: monotonicNow() - started,
      connectedSockets: h.runtime.io.engine.clientsCount,
      gatewayConnections: h.runtime.gateway.gauges().connections
    });
    if (runScenarios) {
      h.setPhase('controlled-scenarios');
      scenarioResults.push(...await networkScenarios(h));
      h.connectionObserver.recordTransition('scenariosExit', {
        atMs: monotonicNow() - started,
        connectedSockets: h.runtime.io.engine.clientsCount,
        gatewayConnections: h.runtime.gateway.gauges().connections
      });
    }
    // Existing real backend/room/auth invariants are checked throughout each phase.
    h.connectionObserver.recordTransition('steadyEntry', {
      atMs: monotonicNow() - started,
      connectedSockets: h.runtime.io.engine.clientsCount,
      gatewayConnections: h.runtime.gateway.gauges().connections
    });
    await phase('steady', phaseMs.steady);
    if (runScenarios) {
      recordScenario('real-expiring-blocked-search', 'unmatched blocked waiter expires without activation', h.results().queueMs.timeout.n > 0 && h.runtime.engine.state.account(h.actors[0].userId).matchId === null);
      const owner = [...h.active.values()].find(c => c.view.snapshot?.state === 'MATCHED' && !c.view.pendingIntent);
      assert.ok(owner, 'Compatible cohort must actually publish a match.');
    }
    if (onBeforeChurn) {
      await onBeforeChurn({ h, gcTelemetry, continuityTracker });
    }
    h.connectionObserver.recordTransition('steadyToChurn', {
      atMs: monotonicNow() - started,
      connectedSockets: h.runtime.io.engine.clientsCount,
      gatewayConnections: h.runtime.gateway.gauges().connections
    });
    await phase('churn', phaseMs.churn);
    h.connectionObserver.recordTransition('churnExit', {
      atMs: monotonicNow() - started,
      connectedSockets: h.runtime.io.engine.clientsCount,
      gatewayConnections: h.runtime.gateway.gauges().connections
    });
    await Promise.allSettled([...h.inFlight]); h.invariants(); verdict = 'PASS';
  } catch (error) {
    errorCode = h.stats.fatal ?? (/^[A-Z0-9_]+$/.test(error?.message) ? error.message : gcStartupFailed ? 'GC_OBSERVER_STARTUP_FAILURE' : 'ASSERTION_OR_HARNESS_FAILURE');
    verdict = 'FAIL';
  }
  finally {
    h.setPhase('cleanup'); progress({ phase: 'cleanup', tier: count }); const at = monotonicNow();
    cleanupStartedAtMs = at;
    try {
      cleanupEntryBoundary = captureMemoryBoundary('cleanupEntry', {
        now: monotonicNow,
        startAtMs: started,
        retention: h.snapshotRetention({ samples }),
        memory: readMemoryFn()
      });
    } catch {
      cleanupEntryBoundary = unknown(
        'Cleanup entry boundary could not be captured before drainage.',
        UNKNOWN_REASON_CODES.CLEANUP_FAILURE_SKIPPED_BOUNDARY
      );
    }
    try { cleanupResult = await h.cleanup(); }
    catch {
      verdict = 'INCOMPLETE'; errorCode ??= 'CLEANUP_UNRESOLVED'; cleanupResult = { drained: false, recoveryManifestRetained: true };
      try { await h.disposeFailedModel(); } catch {}
    } finally {
      if (sampler !== null) clearInterval(sampler);
      try { loop.disable(); } catch {}
      try { gcTelemetry?.disconnect(); } catch {}
    }
    phases.push({ phase: 'cleanup', targetMs: phaseMs.cleanup, actualMs: monotonicNow() - at });
  }
  const gcResult = gcTelemetry ? gcTelemetry.result() : {
    passiveOnly: true,
    forcedGC: false,
    active: false,
    disconnected: true,
    disconnectCount: 0,
    startupFailed: true,
    maxEvents: TELEMETRY_BOUNDS.gcEventsMax,
    observedCount: 0,
    retainedCount: 0,
    droppedEvents: 0,
    overflow: false,
    overflowReasonCode: null,
    totalDurationMs: 0,
    countsByKind: {},
    durationMsByKind: {},
    countsByPhase: {},
    durationMsByPhase: {},
    events: []
  };
  const continuityResult = continuityTracker.evaluate({
    phaseDurations: phases,
    tailElapsedMs: workloadStarted && !h.stats.fatal && cleanupStartedAtMs !== null ? cleanupStartedAtMs - started : null
  });
  const attritionResult = h.connectionObserver.evaluate({ expectedCohort: count });
  const diagnosticFailureCodes = [];
  if (h.stats.fatal) {
    verdict = 'FAIL';
    errorCode ??= h.stats.fatal;
    diagnosticFailureCodes.push(h.stats.fatal);
  }
  if (gcStartupFailed) {
    diagnosticFailureCodes.push('GC_OBSERVER_STARTUP_FAILURE');
  }
  if (gcResult.overflow) {
    const overflowCode = gcResult.overflowReasonCode ?? 'GC_OBSERVATION_BUFFER_OVERFLOW';
    diagnosticFailureCodes.push(overflowCode);
    if (verdict === 'PASS') verdict = 'FAIL';
    errorCode ??= overflowCode;
  }
  if (workloadStarted && !h.stats.fatal && !continuityResult.valid) {
    for (const v of continuityResult.violations) diagnosticFailureCodes.push(v);
    if (verdict === 'PASS') verdict = 'INCOMPLETE';
    errorCode ??= continuityResult.failureCode;
  }
  if (workloadStarted && !h.stats.fatal && !attritionResult.valid) {
    for (const v of attritionResult.violations) diagnosticFailureCodes.push(v);
    if (verdict === 'PASS') verdict = 'FAIL';
    errorCode ??= attritionResult.failureCode;
  }
  const postCleanupRaw = readMemoryFn();
  const postCleanupComponents = readMemoryComponents(postCleanupRaw);
  const lastActiveWorkloadBoundary = lastWorkloadSample
    ? {
        boundary: 'lastActiveWorkloadSample',
        monotonicElapsedMs: lastWorkloadSample.elapsedMs,
        phase: lastWorkloadSample.phase,
        sampleSecond: lastWorkloadSample.second,
        memory: lastWorkloadSample.memory,
        v8Heap: lastWorkloadSample.v8Heap,
        retention: lastWorkloadSample.retention
      }
    : unknown('No active-workload periodic sample completed before exit/abort.', UNKNOWN_REASON_CODES.NO_ACTIVE_WORKLOAD_SAMPLE);

  const skippedCleanupBoundary = unknown(
    'Cleanup failed before this drainage/cleanup boundary completed.',
    UNKNOWN_REASON_CODES.CLEANUP_FAILURE_SKIPPED_BOUNDARY
  );

  const result = {
    measurementVersion: 'step1.7a-offline-v3-telemetry', tier: count, seed, verdict, errorCode, diagnosticFailureCodes,
    persistence: 'in-memory SQL boundary; real SQL/network/locks NOT VERIFIED', durationMs: monotonicNow() - started,
    resources: { postWarmupRSS: baselineRSS, afterCleanup: { rss: postCleanupComponents.rss, heapUsed: postCleanupComponents.heapUsed } },
    memoryTelemetry: {
      unit: 'bytes',
      bounds: { ...TELEMETRY_BOUNDS, samplesMax: 400 },
      baseline: baselineMemory ?? unknown('Post-warm-up baseline was not reached before workload ended/aborted.', UNKNOWN_REASON_CODES.METRIC_UNAVAILABLE),
      phaseTimeline: h.phaseTimeline.spans(),
      gc: gcResult,
      samplingContinuity: continuityResult,
      connectionLifecycle: attritionResult,
      boundaries: {
        lastActiveWorkloadSample: lastActiveWorkloadBoundary,
        cleanupEntry: cleanupEntryBoundary,
        runtimeDrainage: cleanupResult?.boundaries?.runtimeDrainage ?? skippedCleanupBoundary,
        exactFixtureCleanup: cleanupResult?.boundaries?.exactFixtureCleanup ?? skippedCleanupBoundary,
        resultConstruction: null,
        serializationCompletion: unknown('Result has not been JSON-serialized yet inside runTier(); measured immediately after serialization.', UNKNOWN_REASON_CODES.RESULT_NOT_SERIALIZED_YET)
      },
      note: 'Logical resource cleanup/zeroing does not imply immediate GC or OS RSS reduction.'
    },
    modelStatementBudget: { total: MAX_OPERATIONS, reservedForCleanup: 4000 },
    phases, ...h.results(), ackLatencyMs: distribution(h.stats.acknowledgements), modelSQLLatencyMs: distribution(h.stats.modelSQL.map(x => x.ms)),
    outcomes: h.stats.outcomes, unexpectedErrors: h.stats.unexpectedTotal, unexpectedWindowDefinition: 'last 100 outcomes, minimum 50 for abort',
    responseDiagnostics: h.responseObservations.result(), recoveryBacklog: h.recoveryObservations.result(),
    lostAcknowledgements: h.stats.lostAcknowledgements, disconnects: h.stats.disconnects, reconnects: h.stats.reconnects,
    modelOperations: h.stats.operationCounts, modelTransactions: h.stats.transactions, peakModelLeases: h.db.stats.peak, peakModelSQL: h.stats.peakSQL,
    peakRequests: h.stats.peakRequests, peakConnections: h.stats.peakConnections, invariantChecks: h.stats.invariantChecks,
    samples, scenarios: scenarioResults,
    cleanup: cleanupResult?.boundaries ? (({ boundaries: _b, ...rest }) => rest)(cleanupResult) : cleanupResult,
    realDatabaseCriteria: 'PENDING separate authorization; no live database accessed'
  };

  result.memoryTelemetry.boundaries.resultConstruction = captureMemoryBoundary('resultConstruction', {
    now: monotonicNow,
    startAtMs: started,
    memory: readMemoryFn()
  });

  return result;
}
