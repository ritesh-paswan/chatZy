// Diagnostic only. Run from repository root. Never imports a real database pool,
// opens a socket, starts the load driver, or requests garbage collection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance, PerformanceObserver } from 'node:perf_hooks';
import v8 from 'node:v8';
import net from 'node:net';

net.Socket.prototype.connect = function () { throw new Error('DIAGNOSTIC_NETWORK_FORBIDDEN'); };
const root = process.cwd();
const load = file => import(pathToFileURL(path.join(root, file)));
const { RecoveryObservations, ResponseObservations } = await load('backend/tests/helpers/stress-observer.js');
const { SessionFences } = await load('backend/src/session-fence.js');
const { MatchState } = await load('backend/src/matchmaking/state.js');
const { SafetyCoordinator } = await load('backend/src/safety/coordinator.js');
const { foundationStore, fid } = await load('backend/tests/helpers/foundation-store.js');
const cases = ['public-reads', 'recovery-capture', 'recovery-samples', 'response-control', 'response-observed', 'response-bound', 'model-empty', 'model-populated'];
const mode = process.argv[2], target = process.argv[3];
assert.ok(cases.includes(mode) && target);
assert.equal(fs.existsSync(target), false, 'Never overwrite diagnostics');
assert.equal(typeof global.gc, 'undefined', 'Forced GC is forbidden in this diagnostic');
const started = performance.now(), initial = process.memoryUsage();
let gcCount = 0, gcDurationMs = 0;
const gcKinds = {}, samples = [];
const gc = new PerformanceObserver(list => {
  for (const entry of list.getEntries()) {
    gcCount++; gcDurationMs += entry.duration;
    const kind = String(entry.detail?.kind ?? 'UNKNOWN');
    gcKinds[kind] = (gcKinds[kind] ?? 0) + 1;
  }
});
gc.observe({ entryTypes: ['gc'] });
function sample(phase, completed) {
  const memory = process.memoryUsage(), heap = v8.getHeapStatistics();
  assert.ok(samples.length < 32, 'Diagnostic sample bound');
  assert.ok(performance.now() - started < 20000, 'Diagnostic time ceiling');
  assert.ok(memory.rss <= 512 * 1024 ** 2 && memory.rss - initial.rss <= 128 * 1024 ** 2, 'Diagnostic memory ceiling');
  samples.push({ phase, completed, monotonicMs: performance.now() - started, ...memory,
    heapSizeLimit: heap.heap_size_limit, totalPhysicalHeap: heap.total_physical_size,
    nativeContexts: heap.number_of_native_contexts, detachedContexts: heap.number_of_detached_contexts,
    heapSpaces: v8.getHeapSpaceStatistics().map(s => ({ name: s.space_name, size: s.space_size, used: s.space_used_size, physical: s.physical_space_size })) });
}
const turn = () => new Promise(resolve => setImmediate(resolve));
const operations = mode.startsWith('model-') ? 1000 : mode === 'response-bound' ? 256 : 20000;
const batch = Math.ceil(operations / 5);
let fixture = null, observer = null, response = null, model = null, checksum = 0, extra = {};
sample('before-setup', 0);
if (['public-reads', 'recovery-capture', 'recovery-samples'].includes(mode)) {
  const state = new MatchState({ epoch: fid(900001), scope: fid(900002) }), fences = new SessionFences();
  const guards = [];
  for (let n = 1; n <= 250; n++) {
    const identity = { userId: fid(n), sessionId: fid(1000 + n), tokenExpiresAt: Date.now() + 3600000 };
    state.register('synthetic-' + n, identity); guards.push(fences.capture(identity));
  }
  const service = { repository: { monotonicNow: () => performance.now() }, block() {}, report() {}, review() {} };
  const coordinator = new SafetyCoordinator({ service, sessions: { fences } });
  // Empty engine-job fields are irrelevant to readRecoveryGauges. The state,
  // coordinator and session enumeration below are actual production classes.
  fixture = { engine: { gauges: () => state.gauges() }, coordinator, fences,
    retained: [], close() { for (const guard of guards) guard.release(); return coordinator.shutdown(); } };
  observer = new RecoveryObservations();
} else if (mode.startsWith('response-')) {
  response = mode === 'response-control' ? null : new ResponseObservations();
} else {
  model = foundationStore();
  for (const map of Object.values(model.data)) map.clear();
  model.data.otps = new Map();
  model.state.log.push = function (...items) {
    Array.prototype.push.apply(this, items);
    if (this.length > 64) this.splice(0, this.length - 64);
    return this.length;
  };
  if (mode === 'model-populated') {
    for (let n = 1; n <= 250; n++) {
      model.data.users.set(fid(n), { id: fid(n), status: 'active', college_domain: 'synthetic.invalid', email_verified: 1, adult_attested: 1 });
      model.data.sessions.set(fid(1000 + n), { id: fid(1000 + n), user_id: fid(n), expires_at: 3600000, revoked_at: null });
    }
    for (let n = 2; n <= 250; n++) for (const [a, b] of [[1, n], [n, 1]]) model.data.blocks.set(fid(a) + ':' + fid(b), { blocker_id: fid(a), blocked_id: fid(b), created_at: 1 });
    for (const [a, b] of [[2, 3], [3, 2]]) model.data.blocks.set(fid(a) + ':' + fid(b), { blocker_id: fid(a), blocked_id: fid(b), created_at: 1 });
    for (let n = 0; n < 150; n++) model.match({ id: fid(2000 + n), users: [fid(2), fid(3)] });
  }
}
sample('after-setup', 0);
const cpu = process.cpuUsage(), workloadAt = performance.now();
for (let i = 0; i < operations; i++) {
  if (mode === 'public-reads') {
    checksum += fixture.engine.gauges().accounts + fixture.coordinator.gauges().pendingOps + fixture.fences.gauges().contexts;
    checksum += fixture.fences.recoveryGauges().attempts + fixture.coordinator.unresolved({ limit: 1000 }).length + fixture.fences.unresolved({ limit: 1000 }).length;
  } else if (mode.startsWith('recovery-')) {
    observer.capture(fixture); checksum += observer.current.allocatedCapacity;
    if (mode === 'recovery-samples' && i % 50 === 0) fixture.retained.push({ elapsedMs: i, recovery: observer.current });
  } else if (mode === 'response-control') {
    await Promise.resolve().then(() => { checksum++; });
  } else if (mode.startsWith('response-')) {
    const entry = response.begin('recycled-private-key', 'match:join', 'steady', 'READY');
    await response.run('recycled-private-key', async () => {
      await Promise.resolve(); response.authorized({ session: true });
      response.joinStarted(); response.accountRead({ availability: 'READY' });
      response.eligibilityEntered(); response.enqueueEntered(); response.joinReturned();
    });
    response.response(entry, { ok: mode !== 'response-bound', code: mode === 'response-bound' ? 'INVALID_STATE' : 'JOINED' }, mode === 'response-bound' ? 'unexpected' : 'success', false);
    response.end('recycled-private-key'); checksum++;
  } else {
    const connection = await model.pool.getConnection();
    await connection.query('START TRANSACTION'); await connection.query('COMMIT'); connection.release(); checksum++;
  }
  if ((i + 1) % batch === 0 || i + 1 === operations) { await turn(); sample('work-batch', i + 1); }
}
const cpuUsed = process.cpuUsage(cpu), workloadMs = performance.now() - workloadAt;
if (fixture) {
  extra = { captureCount: observer.observations, retainedSampleCount: fixture.retained.length,
    sessionCountBeforeRelease: fixture.fences.gauges().sessions, pendingCoordinator: fixture.coordinator.gauges().pendingOps };
  if (fixture.retained.length) {
    const reasonObjects = fixture.retained.flatMap(s => Object.values(s.recovery).filter(v => typeof v === 'object'));
    extra.unknownReferences = reasonObjects.length; extra.uniqueUnknownObjects = new Set(reasonObjects).size;
    extra.serializedSampleBytes = Buffer.byteLength(JSON.stringify(fixture.retained));
  }
  extra.coordinatorDrained = fixture.close().drained;
  extra.sessionCountAfterRelease = fixture.fences.gauges().sessions;
} else if (response) {
  assert.equal(response.pending, 0);
  extra = { pending: response.pending, responseCount: response.responses.length,
    serializedObservationBytes: Buffer.byteLength(JSON.stringify(response.result())) };
  if (mode === 'response-bound') {
    const entry = response.begin('private-bound-check', 'match:join', 'steady', 'READY');
    assert.throws(() => response.response(entry, { ok: false, code: 'INVALID_STATE' }, 'unexpected', false), /OBSERVATION_RESPONSE_BOUND/);
    response.end('private-bound-check'); extra.overflowRejected = true;
  }
} else if (model) {
  extra = { dataRows: Object.fromEntries(Object.entries(model.data).map(([name, rows]) => [name, rows.size])), activeConnections: model.state.active,
    privateLogRecords: model.state.log.length, clonedTransactions: operations, modelCommands: operations * 2 };
  assert.equal(model.state.active, 0); assert.equal(model.state.log.length, 64);
}
await turn(); sample('after-work-and-release', operations);
// Passive idle observation only: no global.gc(), snapshots or heap sampling
// APIs that request collection. Roots intentionally stay reachable to measure
// the bounded retained diagnostics separately from logical resource release.
await new Promise(resolve => setTimeout(resolve, 1500));
await turn(); await turn(); sample('after-passive-idle', operations);
gc.disconnect();
const result = { diagnostic: 'step1.7a-rss', version: 1, mode, operations, node: process.version, v8: process.versions.v8,
  workloadMs, cpuMs: { user: cpuUsed.user / 1000, system: cpuUsed.system / 1000 }, checksum,
  naturalGC: { count: gcCount, durationMs: gcDurationMs, numericKindCounts: gcKinds },
  networkConnections: 0, liveDatabaseAccess: false, socketsCreated: 0, fullTierExecuted: false, forcedGC: false,
  ceilings: { operations, elapsedMs: 20000, absoluteRSSMiB: 512, rssGrowthMiB: 128, samples: 32 },
  scope: 'Isolated fixed-size units, not acceptance workload or a root-cause attribution. Startup/imports precede initial memory snapshot. Peaks are observed snapshots only; no extrapolated allocation byte count.',
  extra, samples };
fs.writeFileSync(target, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ mode, operations, workloadMs, naturalGC: gcCount, peakObservedRSSMiB: Math.max(...samples.map(s => s.rss)) / 1024 ** 2, resultWritten: true }));
