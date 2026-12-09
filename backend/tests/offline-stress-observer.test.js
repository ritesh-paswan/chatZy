import './helpers/unit-env.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readRecoveryGauges, RecoveryObservations, ResponseObservations } from './helpers/stress-observer.js';
import { createStressRuntime, closeUnusedPool } from './helpers/offline-stress.js';

after(closeUnusedPool);
const ack = (code = 'SERVICE_UNAVAILABLE') => ({ code, ok: false });
function runtimeDouble() {
  const values = { held: 4, allocated: 7, pendingOps: 3, attempts: 9, unknown: 2, sessionAttempts: 5 };
  return { values,
    engine: { gauges: () => ({ held: values.held, allocated: values.allocated, jobs: 80 }) },
    coordinator: { gauges: () => ({ pendingOps: values.pendingOps, attempts: values.attempts, workerActive: 1 }),
      unresolved: () => Array.from({ length: values.pendingOps }, (_, n) => ({ attempts: n })) },
    fences: { gauges: () => ({ unknown: values.unknown }), recoveryGauges: () => ({ attempts: values.sessionAttempts, activeRecoveries: 1 }),
      unresolved: () => Array.from({ length: values.unknown }, (_, n) => ({ attempts: n })) }
  };
}

test('Stress evidence: direct gauges distinguish unknown durability, pending reconciliation, actual retries and H allocations', () => {
  const r = readRecoveryGauges(runtimeDouble());
  assert.equal(r.sessionUnknownDurable, 2); assert.equal(r.coordinatorPendingReconciliation, 3);
  assert.equal(r.coordinatorPendingRetriedRecords, 2); assert.equal(r.sessionPendingRetriedRecords, 1);
  assert.equal(r.coordinatorReconciliationAttempts, 9); assert.equal(r.sessionReconciliationAttempts, 5);
  assert.equal(r.heldAllocationObligations, 4); assert.equal(r.allocatedCapacity, 7);
  for (const field of ['safetyUnknownDurable', 'engineUnknownDurable', 'totalUnknownDurable', 'enginePendingReconciliation', 'activeRetryExecutions', 'unknownOnlyAllocationObligations']) {
    assert.equal(r[field].value, 'UNKNOWN'); assert.ok(r[field].reason.length > 30);
  }
});

test('Stress evidence: current values return to zero while direct peaks remain; missing observations never become estimated peaks', () => {
  const runtime = runtimeDouble(), observations = new RecoveryObservations(); observations.capture(runtime);
  runtime.values.held = 6; observations.capture(runtime); runtime.values.held = 0; runtime.values.unknown = 0; observations.capture(runtime);
  assert.equal(observations.result().current.heldAllocationObligations, 0); assert.equal(observations.result().peak.heldAllocationObligations, 6);
  assert.equal(observations.result().peak.sessionUnknownDurable, 2);
  runtime.values.held = undefined; observations.capture(runtime); runtime.values.held = 1; observations.capture(runtime);
  assert.equal(observations.result().current.heldAllocationObligations, 1); assert.equal(observations.result().peak.heldAllocationObligations.value, 'UNKNOWN');
});

test('Stress evidence: incomplete retry enumeration stays UNKNOWN instead of using attempts or pendingOps as an estimate', () => {
  const r = runtimeDouble(); r.coordinator.unresolved = () => [{ attempts: 50 }];
  assert.equal(readRecoveryGauges(r).coordinatorPendingRetriedRecords.value, 'UNKNOWN');
});

test('Stress evidence: injected cause diagnosis preserves the original uncontrolled unexpected classification and monotonic clock', () => {
  let time = 100; const observer = new ResponseObservations({ now: () => time });
  const entry = observer.begin('private-key', 'match:join', 'controlled-scenarios', 'READY');
  observer.injectedCandidateFailure(); observer.run('private-key', () => {
    observer.joinStarted(); observer.accountRead({ availability: 'RECOVERING', userId: 'never-export' }); observer.joinReturned(); observer.joinFailed({ code: 'SERVICE_UNAVAILABLE' });
  });
  time = 123; const r = observer.response(entry, ack(), 'unexpected', false);
  assert.equal(r.event, 'match:join'); assert.equal(r.code, 'SERVICE_UNAVAILABLE'); assert.equal(r.phase, 'controlled-scenarios');
  assert.equal(r.classification, 'uncontrolled'); assert.equal(r.originalOutcome, 'unexpected'); assert.equal(r.observedAtMs, 23);
  assert.equal(r.knownInjectedFault, true); assert.equal(r.cause, 'ENGINE_JOIN_ACCOUNT_NOT_READY');
  assert.equal(observer.result().unexpectedResponseCauses.length, 1); observer.end('private-key'); assert.equal(observer.pending, 0);
});

test('Stress evidence: later SQL or an unobserved branch is not attributed to the pre-authorization availability guard', () => {
  const o = new ResponseObservations(), e = o.begin('one', 'match:join', 'steady', 'READY');
  o.run('one', () => { o.joinStarted(); o.accountRead({ availability: 'RECOVERING' }); o.eligibilityEntered(); o.joinReturned(); o.joinFailed({ code: 'SERVICE_UNAVAILABLE' }); });
  assert.equal(o.response(e, ack(), 'unexpected', false).cause, 'UNKNOWN');
  const second = o.begin('two', 'match:leave', 'churn', 'READY');
  const response = o.response(second, ack(), 'expected-fault', true);
  assert.equal(response.classification, 'controlled'); assert.equal(response.knownInjectedFault, false);
});

test('Stress evidence: concurrent asynchronous command contexts remain correlated without exporting their private keys', async () => {
  const o = new ResponseObservations(); let release; const gate = new Promise(resolve => { release = resolve; });
  const first = o.begin('first-private-request', 'match:join', 'steady', 'READY'), second = o.begin('second-private-request', 'match:leave', 'churn', 'READY');
  const a = o.run('first-private-request', async () => { await gate; o.joinStarted(); o.accountRead({ availability: 'RECOVERING' }); o.joinReturned(); o.joinFailed({ code: 'SERVICE_UNAVAILABLE' }); });
  await o.run('second-private-request', async () => { await Promise.resolve(); o.authorized({ code: 'SESSION_REVOKED', token: 'never-export' }); }); release(); await a;
  assert.equal(o.response(first, ack(), 'unexpected', false).cause, 'ENGINE_JOIN_ACCOUNT_NOT_READY');
  assert.equal(o.response(second, ack('SESSION_REVOKED'), 'unexpected', false).cause, 'SESSION_AUTHORIZATION_DENIED');
  assert.doesNotMatch(JSON.stringify(o.result()), /first-private|second-private|never-export/);
});

test('Stress evidence: response storage is bounded and private payload, SQL, tokens and arbitrary values cannot be exported', () => {
  const o = new ResponseObservations({ maximum: 1 }), e = o.begin('secret-request', 'match:join', 'ramp', 'secret-email');
  o.response(e, { ...ack(), requestId: 'secret-request', token: 'secret-token', sql: 'secret-sql' }, 'unexpected', false);
  assert.throws(() => o.response(e, ack(), 'unexpected', false), /OBSERVATION_RESPONSE_BOUND/); assert.equal(o.result().overflow, true);
  assert.doesNotMatch(JSON.stringify(o.result()), /secret-/); assert.throws(() => new ResponseObservations({ maximum: 257 }));
  assert.throws(() => o.begin('key', 'private-event', 'ramp', 'READY'));
});

test('Stress evidence: private pending correlation storage has a fixed ceiling and releases owned entries', () => {
  const o = new ResponseObservations(); for (let n = 0; n < 16; n++) o.begin(String(n), 'match:join', 'steady', 'READY');
  assert.throws(() => o.begin('overflow', 'match:join', 'steady', 'READY'), /OBSERVATION_PENDING_BOUND/);
  for (let n = 0; n < 16; n++) o.end(String(n)); assert.equal(o.pending, 0);
});

test('Stress evidence: a missing acknowledgement is recorded without inventing its server code or durable result', () => {
  const o = new ResponseObservations(), e = o.begin('private', 'safety:report', 'steady', 'READY');
  const r = o.timeout(e, 'churn'); assert.equal(r.code, 'UNKNOWN'); assert.equal(r.cause, 'NO_ACK_OBSERVED');
  assert.equal(r.phase, 'steady'); assert.equal(r.observationPhase, 'churn'); assert.equal(r.classification, 'uncontrolled');
  assert.equal(r.knownInjectedFault, false); assert.doesNotMatch(JSON.stringify(o.result()), /rollback|committed/i);
});

test('Stress evidence: real gateway correlation identifies injected read-outage join rejection without suppressing the unexpected count', { timeout: 15000 }, async () => {
  const h = await createStressRuntime({ count: 10, seed: 170705 });
  try {
    await h.runtime.start({ listen: true }); h.setPhase('controlled-scenarios');
    const a = await h.connect(h.actors[0]), b = await h.connect(h.actors[1]), observer = await h.connect(h.actors[2]);
    let injected = false;
    h.db.hooks.set('candidate:eligibility', () => { h.db.hooks.delete('candidate:eligibility'); injected = true; h.responseObservations.injectedCandidateFailure(); throw new Error('Controlled model read failure'); });
    await h.command(a, 'match:join'); await h.command(b, 'match:join');
    const end = performance.now() + 5000;
    while ((!injected || h.runtime.availability() !== 'RECOVERING') && performance.now() < end) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(injected, true); assert.equal(h.runtime.availability(), 'RECOVERING');
    const before = h.stats.unexpectedTotal, result = await h.command(observer, 'match:join', {}, { raw: true });
    assert.equal(result.code, 'SERVICE_UNAVAILABLE'); assert.equal(h.stats.unexpectedTotal, before + 1);
    const last = h.responseObservations.result().unexpectedResponseCauses.at(-1);
    assert.equal(last.cause, 'ENGINE_JOIN_ACCOUNT_NOT_READY'); assert.equal(last.knownInjectedFault, true);
    assert.equal(last.classification, 'uncontrolled'); assert.equal(last.authorizationCode, 'AUTHORIZED');
    assert.equal(h.recoveryObservations.result().current.sessionUnknownDurable, 0);
  } finally { try { assert.equal((await h.cleanup()).drained, true); } catch (error) { await h.disposeFailedModel(); throw error; } }
});
