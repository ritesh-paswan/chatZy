import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { foundationLive } from '../helpers/foundation-live.js';
import { DAY } from '../../src/matchmaking/validation.js';
import { settledConcurrent } from '../helpers/foundation-tracker.js';

test('Step 1.2 real TLS TiDB isolated correctness', { skip: process.env.CHATZY_FOUNDATION_INTEGRATION !== '1' }, async t => {
  const h = await foundationLive(); let active, receipt;
  async function check(name, fn) {
    let failed;
    await t.test(name, async () => { try { await fn(); } catch (error) { failed = error; throw error; } });
    if (failed) throw new Error('Stopping remaining live subchecks after failure; exact fixture cleanup follows.');
  }
  try {
    await check('MM-DB-005/010 real canonical stable PENDING, conditional ACTIVE and trusted publication', async () => {
      const m = await h.create(); active = m.id;
      const same = await h.repository.createPending({ id: m.id, creationKey: m.creation_key, actors: [h.actor(1), h.actor(0)] }); assert.equal(same.id, active);
      assert.ok(m.user_a_id < m.user_b_id);
      await h.repository.activate(active, [h.actor(0), h.actor(1)]);
      await assert.rejects(h.repository.markPublished(active), { code: 'PUBLICATION_PROOF_REQUIRED' });
      await h.makeRepository({ publicationProof: row => row.id === active }).markPublished(active);
      assert.equal((await h.repository.getMatch(active)).publication_state, 'PUBLISHED');
      assert.equal(await h.makeRepository({ deploymentId: randomUUID() }).getMatch(active), null);
    });
    await check('MM-DB-008/SAFE-010/011 concurrent real report uniqueness, original category and no sanction', async () => {
      const results = await settledConcurrent([() => h.report(active, 'spam'), () => h.report(active, 'other')]); receipt = results[0].report;
      assert.deepEqual(results[0].report, results[1].report); assert.equal(results.filter(row => row.created).length, 1);
      const rows = await h.sql('SELECT id FROM user_reports WHERE reporter_id=? AND match_id=?', [h.users[0].id, active]); assert.equal(rows.length, 1);
      await assert.rejects(h.report(active, 'spam', 2), { code: 'MATCH_NOT_FOUND' });
      assert.equal((await h.repository.getMatch(active)).status, 'ACTIVE');
    });
    await check('MM-SAFE-015/016/021 real competing admin versions and private projection', async () => {
      await assert.rejects(h.makeRepository({ adminUserIds: [] }).listReports(h.actor(2)), { code: 'ADMIN_FORBIDDEN' });
      const request = h.reviewRequest(0, 'REVIEWING', null);
      await h.repository.review(h.actor(2), receipt.reportId, request);
      assert.equal((await h.repository.review(h.actor(2), receipt.reportId, request)).applied, false);
      const results = await Promise.allSettled([h.repository.review(h.actor(2), receipt.reportId, h.reviewRequest(1)), h.repository.review(h.actor(3), receipt.reportId, h.reviewRequest(1, 'DISMISSED', 'dismissed'))]);
      assert.equal(results.filter(row => row.status === 'fulfilled').length, 1); assert.equal(results.find(row => row.status === 'rejected').reason.code, 'REVIEW_CONFLICT');
      const list = await h.repository.listReports(h.actor(2), { limit: 25 });
      assert.equal(list.reports.length, 1); assert.equal(JSON.stringify(list).includes(h.users[0].id), false);
    });
    await check('MM-DB-009/SAFE-001/002/003 real concurrent block uniqueness and immutable first timestamp', async () => {
      const results = await settledConcurrent([() => h.block(active), () => h.block(active)]); assert.equal(results.filter(row => row.created).length, 1);
      const original = results[0].createdAt; h.state.now++;
      assert.equal((await h.block(active)).createdAt, original);
      assert.equal(await h.repository.reciprocalBlock(h.users[1].id, h.users[0].id), true);
      const end = await h.repository.terminate(active, 'left'); h.state.now++;
      assert.equal((await h.repository.terminate(active, 'disconnect')).ended_at, end.ended_at);
      assert.equal((await h.repository.getMatch(active)).end_reason, 'left');
    });
    await check('MM-RACE-014/015 real committed reply loss and fenced exact-key read, no replacement write', async () => {
      // A separate exact pair of synthetic admins avoids the intentional persisted block.
      const owned = h.ownMatch([h.users[2].id, h.users[3].id]); h.state.loseCommitReply = true;
      let operation;
      await assert.rejects(h.repository.createPending({ id: owned.id, creationKey: owned.creationKey, actors: [h.actor(2), h.actor(3)] }), error => { operation = error.details?.operation; return error.code === 'WRITE_OUTCOME_UNKNOWN'; });
      const result = await h.repository.reconcileCreation({ creationKey: operation.creationKey, userIds: operation.userIds });
      assert.equal(result.outcome, 'PRESENT'); assert.equal(result.match.id, owned.id);
      h.tracker.reconcile({ kind: 'create', creationKey: operation.creationKey, userIds: operation.userIds }, result.outcome);
      await h.repository.terminate(owned.id, 'activation_failed', { disposition: 'ABORTED' });
      await assert.rejects(h.report(owned.id, 'spam', 2), { code: 'REPORT_NOT_PERMITTED' });
    });
    await check('MM-SAFE-017/018 real report-derived suspension atomically revokes all subject sessions', async () => {
      const second = await h.report(active, 'suspected_underage', 1);
      const subject = h.users[0];
      const request = h.reviewRequest(0, 'RESOLVED', 'account_suspended');
      const reviewed = await h.repository.review(h.actor(2), second.report.reportId, request);
      assert.equal(reviewed.report.resolution, 'account_suspended');
      assert.equal((await h.sql('SELECT status FROM users WHERE id=?', [subject.id]))[0].status, 'disabled');
      const rows = await h.sql('SELECT revoked_at FROM auth_sessions WHERE user_id=?', [subject.id]); assert.ok(rows.length && rows.every(row => row.revoked_at !== null));
      await assert.rejects(h.block(active), { code: 'UNAUTHORIZED_SESSION' });
      const result = await h.repository.reconcileSafety({ kind: 'report', matchId: active, reporterId: subject.id, subjectId: h.users[1].id }); assert.equal(result.outcome, 'PRESENT');
    });
    await check('MM-DB-011/012/SAFE-023 local exact-ID retention respects report context and never expires blocks', async () => {
      h.state.now += 90 * DAY;
      const candidates = await h.repository.retentionCandidates(); assert.equal(candidates.reportIds.length, 2);
      assert.equal(candidates.matchIds.includes(active), false);
      const purged = await h.repository.purgeRetention(candidates); assert.equal(purged.deletedReports, 2);
      const next = await h.repository.retentionCandidates(); assert.ok(next.matchIds.includes(active));
      const ended = await h.repository.purgeRetention(next); assert.ok(ended.deletedMatches >= 1);
      assert.equal(await h.repository.reciprocalBlock(h.users[0].id, h.users[1].id), true);
    });
  } finally { await h.cleanup(); }
});
