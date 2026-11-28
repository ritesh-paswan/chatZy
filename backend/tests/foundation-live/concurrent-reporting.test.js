import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foundationLive } from '../helpers/foundation-live.js';
import { settledConcurrent } from '../helpers/foundation-tracker.js';

test('Targeted MM-DB-008/SAFE-010/011 concurrent reporting', { skip: process.env.CHATZY_FOUNDATION_INTEGRATION !== '1' }, async () => {
  const h = await foundationLive();
  try {
    const match = await h.create();
    await h.repository.activate(match.id, [h.actor(0), h.actor(1)]);
    await h.makeRepository({ publicationProof: row => row.id === match.id }).markPublished(match.id);
    const results = await settledConcurrent([() => h.report(match.id, 'spam'), () => h.report(match.id, 'other')]);
    assert.equal(results.filter(r => r.created).length, 1);
    assert.deepEqual(results[0].report, results[1].report);
    const rows = await h.sql('SELECT id,category FROM user_reports WHERE reporter_id=? AND match_id=?', [h.users[0].id, match.id]);
    assert.equal(rows.length, 1); assert.equal(rows[0].category, results[0].report.category);
    await assert.rejects(h.report(match.id, 'spam', 2), { code: 'MATCH_NOT_FOUND' });
    assert.equal((await h.repository.getMatch(match.id)).status, 'ACTIVE');
    console.info(JSON.stringify({ targetedReporting: 'PASS', concurrentRequests: results.map(r => r.created ? 'COMMITTED_INSERT' : 'AUTHORIZED_DUPLICATE'), durableReports: rows.length }));
  } finally { await h.cleanup(); }
});
