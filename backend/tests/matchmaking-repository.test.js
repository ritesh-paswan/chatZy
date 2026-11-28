import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foundationStore, fid } from './helpers/foundation-store.js';
import { CATEGORIES, DAY, matchRow, reportRow } from '../src/matchmaking/validation.js';

const rejects = (promise, code) => assert.rejects(promise, error => error.code === code);
const request = (operationId = fid(900), version = 0, status = 'RESOLVED', resolution = 'no_action') => ({ operationId, expectedReviewVersion: version, status, resolution });
async function reported(f, users) { const m = f.match({ users }); return (await f.repository.report(f.actor(1), m.id, 'spam')).report; }
function lockOrder(log) {
  const resources = log.filter(entry => /FOR UPDATE/.test(entry.sql));
  const users = resources.filter(entry => entry.sql.includes('FROM users WHERE')).map(entry => entry.values[0]);
  const sessions = resources.filter(entry => entry.sql.includes('FROM auth_sessions WHERE')).map(entry => entry.values[0]);
  assert.deepEqual(users, [...new Set(users)].sort()); assert.deepEqual(sessions, [...new Set(sessions)].sort());
  const ranks = resources.map(entry => entry.sql.includes('FROM users WHERE') ? 0 : entry.sql.includes('FROM auth_sessions WHERE') ? 1 : 2);
  assert.deepEqual(ranks, [...ranks].sort()); assert.equal(log.some(entry => /verification_otps/i.test(entry.sql)), false);
}

test('MM-DB-005/010 canonical stable creation, activation, publication and first terminal writer', async () => {
  const f = foundationStore({ publicationProof: () => true });
  const input = { id: fid(200), creationKey: fid(201), actors: [f.actor(2), f.actor(1)] };
  const pending = await f.repository.createPending(input); assert.equal(pending.user_a_id, fid(1)); assert.equal(pending.status, 'PENDING');
  assert.deepEqual(await f.repository.createPending(input), pending);
  await rejects(f.repository.createPending({ ...input, id: fid(202) }), 'OPERATION_ID_REUSED');
  await rejects(f.repository.createPending({ ...input, creationKey: fid(203), id: fid(204) }), 'ACCOUNT_ALREADY_PENDING_OR_ACTIVE');
  await f.repository.activate(pending.id, input.actors); await f.repository.markPublished(pending.id);
  const ended = await f.repository.terminate(pending.id, 'left'); f.state.now++;
  assert.deepEqual(await f.repository.terminate(pending.id, 'disconnect'), ended);
  await rejects(f.repository.activate(pending.id, input.actors), 'INVALID_STATE');
  const again = await f.repository.createPending({ ...input, id: fid(205), creationKey: fid(206) }); assert.equal(again.status, 'PENDING');
  assert.equal(f.state.active, 0);
});

test('MM-DB-004 scope and immutable context validation', async () => {
  const f = foundationStore(), m = f.match({ scope: fid(52) });
  assert.equal(await f.repository.getMatch(m.id), null);
  await rejects(f.repository.report(f.actor(1), m.id, 'spam'), 'MATCH_NOT_FOUND');
  const local = f.match();
  f.state.hook = (sql, _values, data) => { if (sql.includes('FROM users WHERE')) data.matches.get(local.id).creation_key = fid(999); };
  await rejects(f.repository.block(f.actor(1), local.id), 'RESOURCE_CHANGED');
  assert.equal(f.data.blocks.size, 0);
});

test('MM-DB-006/016 canonical actor/admin union then sessions then resources, no OTP lock', async () => {
  const f = foundationStore(), receipt = await reported(f); f.state.log = [];
  await f.repository.review(f.actor(3), receipt.reportId, request(fid(800), 0, 'RESOLVED', 'account_suspended'));
  lockOrder(f.state.log); assert.equal(f.data.users.get(fid(2)).status, 'disabled');
  assert.notEqual(f.data.sessions.get(fid(12)).revoked_at, null); assert.equal(f.data.sessions.get(fid(11)).revoked_at, null);
});

const changes = [
  ['revoked session', f => { f.data.sessions.get(fid(11)).revoked_at = f.state.now; }, 'UNAUTHORIZED_SESSION'],
  ['expired session', f => { f.data.sessions.get(fid(11)).expires_at = f.state.now; }, 'UNAUTHORIZED_SESSION'],
  ['wrong session owner', f => { f.data.sessions.get(fid(11)).user_id = fid(2); }, 'UNAUTHORIZED_SESSION'],
  ['missing session', f => { f.data.sessions.delete(fid(11)); }, 'UNAUTHORIZED_SESSION'],
  ['disabled account', f => { f.data.users.get(fid(1)).status = 'disabled'; }, 'ACCOUNT_INELIGIBLE'],
  ['unverified account', f => { f.data.users.get(fid(1)).email_verified = 0; }, 'ACCOUNT_INELIGIBLE'],
  ['unattested account', f => { f.data.users.get(fid(1)).adult_attested = 0; }, 'ACCOUNT_INELIGIBLE'],
  ['ineligible domain', f => { f.data.users.get(fid(1)).college_domain = 'other.test'; }, 'ACCOUNT_INELIGIBLE']
];
for (const [name, change, code] of changes) test('MM-SEC-005/RACE-027 fresh transactional safety authorization: ' + name, async () => {
  const f = foundationStore(), m = f.match(); change(f);
  await rejects(f.repository.block(f.actor(1), m.id), code);
  await rejects(f.repository.report(f.actor(1), m.id, 'spam'), code);
  assert.equal(f.data.blocks.size + f.data.reports.size, 0); assert.equal(f.state.active, 0);
});

test('MM-RACE-027 injected session fence and expiry immediately before COMMIT roll back the safety write', async () => {
  for (const kind of ['fence', 'expiry']) {
    let allowed = true; const f = foundationStore({ actorGuard: () => allowed }), m = f.match();
    f.state.hook = sql => { if (sql.startsWith('INSERT INTO user_blocks')) { if (kind === 'fence') allowed = false; else f.state.now += 2 * DAY; } };
    await rejects(f.repository.block(f.actor(1), m.id), kind === 'fence' ? 'SERVICE_UNAVAILABLE' : 'UNAUTHORIZED_SESSION');
    assert.equal(f.data.blocks.size, 0);
  }
});

for (const disposition of ['ABORTED', 'UNCERTAIN']) test('MM-SAFE-008/022 rejects ' + disposition + ' despite started_at and trusted proof', async () => {
  const f = foundationStore({ publicationProof: () => true }), m = f.match({ status: 'ENDED', publication: disposition, endedAt: f.state.now - 1 });
  await rejects(f.repository.block(f.actor(1), m.id), 'BLOCK_NOT_PERMITTED');
  await rejects(f.repository.report(f.actor(1), m.id, 'spam'), 'REPORT_NOT_PERMITTED');
});

test('MM-SAFE-008 trusted same-epoch proof promotes atomically; absent/old proof fails closed', async () => {
  const f = foundationStore(), m = f.match({ publication: 'UNPUBLISHED' });
  await rejects(f.repository.block(f.actor(1), m.id), 'BLOCK_NOT_PERMITTED');
  const proven = f.makeRepository({ publicationProof: () => true });
  await proven.report(f.actor(1), m.id, 'suspected_underage'); assert.equal(f.data.matches.get(m.id).publication_state, 'PUBLISHED');
  const old = f.match({ publication: 'UNPUBLISHED', epoch: fid(99) });
  await rejects(proven.report(f.actor(1), old.id, 'spam'), 'REPORT_NOT_PERMITTED');
});

test('MM-SAFE-009 exact post-end window minus 1ms and at deadline', async () => {
  for (const action of ['block', 'report']) {
    const f = foundationStore(), m = f.match({ status: 'ENDED', createdAt: f.state.now - 2 * DAY, endedAt: f.state.now - DAY + 1 });
    await f.repository[action](f.actor(1), m.id, 'spam'); f.state.now++;
    await rejects(f.repository[action](f.actor(1), m.id, 'spam'), action === 'block' ? 'BLOCK_NOT_PERMITTED' : 'REPORT_NOT_PERMITTED');
  }
});

test('MM-SAFE-001/002/003 concurrent directed blocks preserve timestamp and reciprocal exclusion after new repository', async () => {
  const f = foundationStore(), m = f.match();
  const results = await Promise.all([f.repository.block(f.actor(1), m.id), f.repository.block(f.actor(1), m.id)]);
  assert.equal(results.filter(row => row.created).length, 1); const before = results[0].createdAt; f.state.now++;
  assert.equal((await f.makeRepository().block(f.actor(1), m.id)).createdAt, before);
  assert.equal(await f.repository.reciprocalBlock(fid(2), fid(1)), true);
  await f.repository.block(f.actor(2), m.id); assert.equal(f.data.blocks.size, 2);
  await f.repository.terminate(m.id, 'left');
  await rejects(f.repository.createPending({ id: fid(800), creationKey: fid(801), actors: [f.actor(1), f.actor(2)] }), 'PAIR_BLOCKED');
});

test('MM-SAFE-013 1000 outgoing blocks cap permits duplicates and preserves prior data', async () => {
  const f = foundationStore(), m = f.match();
  for (let n = 10000; n < 11000; n++) f.data.blocks.set(fid(1) + ':' + fid(n), { blocker_id: fid(1), blocked_id: fid(n), created_at: 10 });
  await rejects(f.repository.block(f.actor(1), m.id), 'BLOCK_LIMIT_REACHED'); assert.equal(f.data.blocks.size, 1000);
  f.data.blocks.delete(fid(1) + ':' + fid(10000)); await f.repository.block(f.actor(1), m.id);
  assert.equal((await f.repository.block(f.actor(1), m.id)).created, false); assert.equal(f.data.blocks.size, 1000);
});

for (const category of CATEGORIES) test('MM-SAFE-013 exact report category accepted without sanction: ' + category, async () => {
  const f = foundationStore(), m = f.match(); const result = await f.repository.report(f.actor(1), m.id, category);
  assert.equal(result.report.category, category); assert.equal(f.data.blocks.size, 0);
  assert.equal(f.data.users.get(fid(2)).status, 'active'); assert.equal(f.data.matches.get(m.id).status, 'ACTIVE');
  assert.equal(f.data.reports.values().next().value.subject_id, fid(2));
});

test('MM-SAFE-010/011/DB-008 concurrent reports return original receipt; stranger and invalid category denied', async () => {
  const f = foundationStore(), m = f.match();
  const results = await Promise.all([f.repository.report(f.actor(1), m.id, 'spam'), f.repository.report(f.actor(1), m.id, 'other')]);
  assert.equal(f.data.reports.size, 1); assert.deepEqual(results[0].report, results[1].report);
  await rejects(f.repository.report(f.actor(3), m.id, 'spam'), 'MATCH_NOT_FOUND');
  await rejects(f.repository.report(f.actor(1), m.id, 'free text'), 'INVALID_PAYLOAD');
});

test('MM-SAFE-012 persisted rolling quotas survive session rotation and repository restart; duplicates exempt', async () => {
  const f = foundationStore(); let first;
  for (let n = 0; n < 3; n++) { const m = f.match(); first ??= m; await f.repository.report(f.actor(1), m.id, 'spam'); }
  const other = f.match(); await rejects(f.makeRepository().report(f.actor(1), other.id, 'spam'), 'RATE_LIMIT_EXCEEDED');
  f.data.sessions.set(fid(21), { id: fid(21), user_id: fid(1), expires_at: f.state.now + DAY, revoked_at: null });
  await rejects(f.repository.report({ ...f.actor(1), sessionId: fid(21) }, other.id, 'spam'), 'RATE_LIMIT_EXCEEDED');
  assert.equal((await f.repository.report(f.actor(1), first.id, 'other')).created, false);
  f.state.now += 600000;
  for (let n = 3; n < 10; n++) { const m = f.match(); await f.makeRepository().report(f.actor(1), m.id, 'other'); f.state.now += 600000; }
  await rejects(f.repository.report(f.actor(1), f.match().id, 'spam'), 'RATE_LIMIT_EXCEEDED');
  f.state.now += DAY; for (const s of f.data.sessions.values()) s.expires_at = f.state.now + DAY;
  await f.repository.report(f.actor(1), f.match().id, 'other'); assert.equal(f.data.reports.size, 11);
});

test('MM-SAFE-015/016/021 default deny, versioned lifecycle, duplicate key and concurrent decisions', async () => {
  const f = foundationStore(), receipt = await reported(f);
  await rejects(f.makeRepository({ adminUserIds: [] }).listReports(f.actor(3)), 'ADMIN_FORBIDDEN');
  await rejects(f.repository.review(f.actor(1), receipt.reportId, request()), 'ADMIN_FORBIDDEN');
  const reviewing = request(fid(901), 0, 'REVIEWING', null);
  assert.equal((await f.repository.review(f.actor(3), receipt.reportId, reviewing)).report.reviewVersion, 1);
  assert.equal((await f.repository.review(f.actor(3), receipt.reportId, reviewing)).applied, false);
  const competing = await Promise.allSettled([f.repository.review(f.actor(3), receipt.reportId, request(fid(902), 1)), f.repository.review(f.actor(3), receipt.reportId, request(fid(903), 1, 'DISMISSED', 'dismissed'))]);
  assert.equal(competing.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(competing.find(r => r.status === 'rejected').reason.code, 'REVIEW_CONFLICT');
  await rejects(f.repository.review(f.actor(3), receipt.reportId, request(fid(904), 2, 'REVIEWING', null)), 'INVALID_STATE');
  await rejects(f.repository.review(f.actor(3), receipt.reportId, reviewing), 'REVIEW_CONFLICT');
});

test('MM-SAFE-015/RACE-028 revoked administrator and self-suspension are rejected atomically', async () => {
  const f = foundationStore(), receipt = await reported(f, [fid(1), fid(3)]);
  await rejects(f.repository.review(f.actor(3), receipt.reportId, request(fid(905), 0, 'RESOLVED', 'account_suspended')), 'SELF_SUSPENSION_NOT_ALLOWED');
  f.data.sessions.get(fid(13)).revoked_at = f.state.now;
  await rejects(f.repository.review(f.actor(3), receipt.reportId, request()), 'UNAUTHORIZED_SESSION');
  assert.equal(f.data.reports.get(receipt.reportId).review_version, 0); assert.equal(f.data.users.get(fid(3)).status, 'active');
});

test('MM-SAFE-018 suspension failure rolls back subject, all sessions and review', async () => {
  const f = foundationStore(), receipt = await reported(f);
  f.state.hook = sql => { if (sql.startsWith('UPDATE user_reports')) throw new Error('private SQL diagnostic'); };
  await rejects(f.repository.review(f.actor(3), receipt.reportId, request(fid(906), 0, 'RESOLVED', 'account_suspended')), 'SERVICE_UNAVAILABLE');
  assert.equal(f.data.users.get(fid(2)).status, 'active'); assert.equal(f.data.sessions.get(fid(12)).revoked_at, null);
  assert.equal(f.data.reports.get(receipt.reportId).review_version, 0);
});

for (const fault of ['commit-before', 'commit-after']) test('MM-RACE-014/DB-007 fenced creation reconciliation: ' + fault, async () => {
  const f = foundationStore(), input = { id: fid(300), creationKey: fid(301), actors: [f.actor(1), f.actor(2)] }; f.state.fault = fault;
  await rejects(f.repository.createPending(input), 'WRITE_OUTCOME_UNKNOWN'); f.state.log = [];
  const result = await f.repository.reconcileCreation({ creationKey: input.creationKey, userIds: [fid(2), fid(1)] });
  assert.equal(result.outcome, fault === 'commit-after' ? 'PRESENT' : 'ABSENT'); lockOrder(f.state.log);
  assert.equal(f.data.matches.size, fault === 'commit-after' ? 1 : 0); assert.equal(f.state.active, 0);
});

for (const action of ['block', 'report']) test('MM-SAFE-019/020/DB-019 committed ' + action + ' survives actor revocation; reconciliation grants no new write', async () => {
  const f = foundationStore(), m = f.match(); f.state.fault = 'commit-after'; let operation;
  await assert.rejects(f.repository[action](f.actor(1), m.id, 'spam'), error => { operation = error.details.operation; return error.code === 'WRITE_OUTCOME_UNKNOWN'; });
  f.data.sessions.get(fid(11)).revoked_at = f.state.now;
  assert.equal((await f.repository.reconcileSafety(operation)).outcome, 'PRESENT');
  await rejects(f.repository[action](f.actor(1), m.id, 'spam'), 'UNAUTHORIZED_SESSION');
  assert.equal(action === 'block' ? f.data.blocks.size : f.data.reports.size, 1);
});

test('MM-DB-019 unknown review resolves PRESENT then SUPERSEDED without stale overwrite', async () => {
  const f = foundationStore(), receipt = await reported(f); f.state.fault = 'commit-after'; let operation;
  await assert.rejects(f.repository.review(f.actor(3), receipt.reportId, request(fid(910), 0, 'REVIEWING', null)), error => { operation = error.details.operation; return error.code === 'WRITE_OUTCOME_UNKNOWN'; });
  assert.equal((await f.repository.reconcileSafety(operation)).outcome, 'PRESENT');
  await f.repository.review(f.actor(3), receipt.reportId, request(fid(911), 1));
  f.data.sessions.get(fid(13)).revoked_at = f.state.now;
  assert.equal((await f.repository.reconcileSafety(operation)).outcome, 'SUPERSEDED');
  await rejects(f.repository.review(f.actor(3), receipt.reportId, request(fid(912), 2)), 'UNAUTHORIZED_SESSION');
});

test('MM-DB-015 scoped stale history: pending abort, ambiguous active uncertain, published remains published', async () => {
  const f = foundationStore(), pending = f.match({ epoch: fid(55), status: 'PENDING', publication: 'UNPUBLISHED' });
  const active = f.match({ epoch: fid(55), publication: 'UNPUBLISHED' }), published = f.match({ epoch: fid(55) });
  const other = f.match({ epoch: fid(55), scope: fid(56) }), current = f.match();
  assert.deepEqual(new Set(await f.repository.staleCandidates()), new Set([pending.id, active.id, published.id]));
  assert.equal((await f.repository.classifyInterrupted(pending.id)).publication_state, 'ABORTED');
  assert.equal((await f.repository.classifyInterrupted(active.id)).publication_state, 'UNCERTAIN');
  assert.equal((await f.repository.classifyInterrupted(published.id)).publication_state, 'PUBLISHED');
  await rejects(f.repository.classifyInterrupted(current.id), 'CURRENT_EPOCH_NOT_STALE');
  assert.equal(f.data.matches.get(other.id).status, 'ACTIVE');
});

test('MM-DB-011/012/SAFE-023 bounded local retention, exact boundaries, holds and escalation', async () => {
  const f = foundationStore(); const old = f.state.now - 100 * DAY;
  const context = f.match({ status: 'ENDED', createdAt: old - 1, endedAt: old });
  const unresolved = { id: fid(500), match_id: context.id, reporter_id: fid(1), subject_id: fid(2), category: 'suspected_underage', status: 'OPEN', created_at: old, reviewed_at: null, reviewed_by: null, resolution: null, review_version: 0, last_review_key: null };
  f.data.reports.set(unresolved.id, unresolved);
  const terminal = { ...unresolved, id: fid(501), status: 'RESOLVED', resolution: 'no_action', created_at: f.state.now - 90 * DAY, reviewed_at: f.state.now - DAY, reviewed_by: fid(3), review_version: 1, last_review_key: fid(800) };
  f.data.reports.set(terminal.id, terminal);
  const expired = f.match({ status: 'ENDED', createdAt: f.state.now - 31 * DAY, endedAt: f.state.now - 30 * DAY });
  const young = f.match({ status: 'ENDED', createdAt: f.state.now - 31 * DAY, endedAt: f.state.now - 30 * DAY + 1 });
  const candidates = await f.repository.retentionCandidates(100); assert.deepEqual(candidates.reportIds, [terminal.id]); assert.deepEqual(candidates.matchIds, [expired.id]);
  assert.equal((await f.repository.escalationCandidates())[0].escalation, 'RETENTION_REVIEW_REQUIRED');
  assert.deepEqual(await f.repository.purgeRetention({ reportIds: [terminal.id, unresolved.id], matchIds: [context.id, expired.id, young.id] }), { deletedReports: 1, deletedMatches: 1 });
  assert.equal(f.data.matches.has(context.id), true); assert.equal(f.data.reports.has(unresolved.id), true);
  f.data.reports.get(unresolved.id).created_at = f.state.now - 7 * DAY + 1;
  assert.deepEqual(await f.repository.escalationCandidates(), []); f.state.now++;
  assert.equal((await f.repository.escalationCandidates())[0].escalation, 'REVIEW_OVERDUE');
  await rejects(f.repository.retentionCandidates(101), 'INVALID_PAYLOAD');
  await rejects(f.repository.purgeRetention({ matchIds: Array(101).fill(expired.id) }), 'INVALID_PAYLOAD');
});

test('MM-DB-015 invalid logical match/report relationships and state metadata fail at repository boundary', async () => {
  const f = foundationStore(), m = f.match();
  assert.throws(() => matchRow({ ...m, user_b_id: m.user_a_id }));
  assert.throws(() => matchRow({ ...m, ended_at: f.state.now }));
  const receipt = await f.repository.report(f.actor(1), m.id, 'spam'), row = f.data.reports.get(receipt.report.reportId);
  for (const patch of [{ subject_id: row.reporter_id }, { category: 'nonsense' }, { review_version: 1 }, { status: 'RESOLVED' }]) assert.throws(() => reportRow({ ...row, ...patch }));
});

test('MM-RACE-015 an absence lookup waits for the original transaction to resolve under its account fence', async () => {
  const f = foundationStore(); let enter, release;
  const inserted = new Promise(resolve => { enter = resolve; }), hold = new Promise(resolve => { release = resolve; });
  f.state.hook = async sql => { if (sql.startsWith('INSERT INTO matches')) { enter(); await hold; } };
  const writing = f.repository.createPending({ id: fid(950), creationKey: fid(951), actors: [f.actor(1), f.actor(2)] }); await inserted;
  let resolved = false;
  const reading = f.repository.reconcileCreation({ creationKey: fid(951), userIds: [fid(1), fid(2)] }).then(result => { resolved = true; return result; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(resolved, false);
  release(); await writing; assert.equal((await reading).outcome, 'PRESENT'); assert.equal(f.data.matches.size, 1);
});

test('MM-SAFE-006/020 unconfirmed rollback remains unknown and is reconciled without new authority', async () => {
  const f = foundationStore(), m = f.match(); f.state.fault = 'rollback-before'; let operation;
  f.state.hook = sql => { if (sql.startsWith('INSERT INTO user_blocks')) throw new Error('injected query response loss'); };
  await assert.rejects(f.repository.block(f.actor(1), m.id), error => { operation = error.details?.operation; return error.code === 'WRITE_OUTCOME_UNKNOWN'; });
  f.state.hook = null; f.data.sessions.get(fid(11)).revoked_at = f.state.now; f.state.log = [];
  assert.equal((await f.repository.reconcileSafety(operation)).outcome, 'ABSENT'); lockOrder(f.state.log);
  assert.ok(f.state.log.some(entry => entry.sql.includes('FROM auth_sessions WHERE') && entry.values[0] === fid(11)));
  await rejects(f.repository.block(f.actor(1), m.id), 'UNAUTHORIZED_SESSION'); assert.equal(f.state.active, 0);
});

test('MM-SEC-002/005 exact JWT expiry and disabled participant prevent creation/activation', async () => {
  const f = foundationStore();
  await rejects(f.repository.currentEligibility([{ ...f.actor(1), tokenExpiresAt: f.state.now }]), 'UNAUTHORIZED_SESSION');
  const m = await f.repository.createPending({ id: fid(960), creationKey: fid(961), actors: [f.actor(1), f.actor(2)] });
  f.data.users.get(fid(2)).status = 'disabled';
  await rejects(f.repository.activate(m.id, [f.actor(1), f.actor(2)]), 'ACCOUNT_INELIGIBLE');
  assert.equal(f.data.matches.get(m.id).status, 'PENDING');
});

test('MM-DB-015 publication proof loss before commit rolls back both marker and safety row; abort is irreversible', async () => {
  let proof = true; const f = foundationStore({ publicationProof: () => proof }), m = f.match({ publication: 'UNPUBLISHED' });
  f.state.hook = sql => { if (sql.startsWith('INSERT INTO user_reports')) proof = false; };
  await rejects(f.repository.report(f.actor(1), m.id, 'spam'), 'PUBLICATION_PROOF_REQUIRED');
  assert.equal(f.data.reports.size, 0); assert.equal(f.data.matches.get(m.id).publication_state, 'UNPUBLISHED'); f.state.hook = null;
  await f.repository.terminate(m.id, 'activation_failed', { disposition: 'ABORTED' }); proof = true;
  await rejects(f.repository.markPublished(m.id), 'PUBLICATION_PROOF_REQUIRED');
  await rejects(f.repository.terminate(m.id, 'left', { disposition: 'UNCERTAIN' }), 'INVALID_STATE');
  assert.equal(f.data.matches.get(m.id).publication_state, 'ABORTED');
});

test('MM-RACE-028 admin loses local authorization immediately before commit: suspension fully rolls back', async () => {
  let eligible = true; const f = foundationStore({ actorGuard: () => eligible }), r = await reported(f);
  f.state.hook = sql => { if (sql.startsWith('UPDATE user_reports')) eligible = false; };
  await rejects(f.repository.review(f.actor(3), r.reportId, request(fid(970), 0, 'RESOLVED', 'account_suspended')), 'SERVICE_UNAVAILABLE');
  assert.equal(f.data.users.get(fid(2)).status, 'active'); assert.equal(f.data.sessions.get(fid(12)).revoked_at, null);
  assert.equal(f.data.reports.get(r.reportId).status, 'OPEN');
});

test('MM-DB-017 explicitly shortened parent budget is cumulative and checked before COMMIT', async () => {
  let monotonic = 0; const f = foundationStore({ monotonicNow: () => monotonic, operationDeadlineMs: 3000 }), m = f.match();
  f.state.hook = sql => { if (sql.startsWith('INSERT INTO user_blocks')) monotonic = 3000; };
  await rejects(f.repository.block(f.actor(1), m.id), 'DB_OPERATION_TIMEOUT');
  assert.equal(f.data.blocks.size, 0); assert.equal(f.state.log.some(row => row.sql === 'COMMIT'), false);
  assert.equal(f.state.active, 0);
});

test('MM-DB-006 changed immutable relationships abort outcome lookup and retention instead of extending the lock set', async () => {
  for (const operation of ['outcome', 'retention']) {
    const f = foundationStore(), m = f.match({ status: 'ENDED', createdAt: f.state.now - 40 * DAY, endedAt: f.state.now - 31 * DAY });
    f.state.hook = sql => { if (sql.includes('FROM users WHERE')) f.data.matches.get(m.id).user_b_id = fid(4); };
    await rejects(operation === 'outcome'
      ? f.repository.reconcileSafety({ kind: 'block', matchId: m.id, blockerId: fid(1), blockedId: fid(2) })
      : f.repository.purgeRetention({ matchIds: [m.id] }), 'RESOURCE_CHANGED');
    assert.equal(f.data.matches.has(m.id), true); assert.equal(f.state.active, 0);
  }
});

test('MM-SEC-023 authentication SQL errors fail closed before any safety mutation and omit diagnostics', async () => {
  for (const table of ['users', 'auth_sessions']) {
    const f = foundationStore(), m = f.match();
    f.state.hook = sql => { if (sql.includes('FROM ' + table + ' WHERE')) throw new Error('private fixture diagnostic'); };
    await assert.rejects(f.repository.report(f.actor(1), m.id, 'spam'), error => error.code === 'SERVICE_UNAVAILABLE' && !error.message.includes('private fixture'));
    assert.equal(f.data.reports.size, 0); assert.equal(f.state.active, 0);
  }
});
