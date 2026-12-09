import './helpers/unit-env.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { AbortGuard } from './helpers/stress-metrics.js';
import { createStressRuntime, closeUnusedPool } from './helpers/offline-stress.js';

after(closeUnusedPool);

test('MM-PERF-008 threshold boundaries are inclusive of the approved safe side', () => {
  const guard = new AbortGuard();
  const observation = { rss: 512 * 1024 ** 2, baselineRSS: 384 * 1024 ** 2, cpuPercent: 85, loopP95: 100,
    outcomes: [...Array(49).fill('success'), 'unexpected'], modelTimeoutsLastMinute: 4, modelSQLP95: 1000 };
  for (let window = 0; window < 3; window++) assert.equal(guard.check(observation), null);
});

test('MM-PERF-008 integrated resource abort blocks further connections and privileged commands, but exact cleanup still settles', { timeout: 15000 }, async () => {
  const h = await createStressRuntime({ count: 10, seed: 170704 });
  try {
    await h.runtime.start({ listen: true });
    const connection = await h.connect(h.actors[0]);
    const reason = new AbortGuard().check({ rss: 513 * 1024 ** 2, cpuPercent: 0, loopP95: 0 });
    assert.equal(reason, 'RSS_ABSOLUTE'); h.fail(reason);
    await assert.rejects(h.connect(h.actors[1]), /ADMISSIONS_STOPPED/);
    const statements = h.stats.modelSQL.length;
    const result = await h.command(connection, 'match:join');
    assert.deepEqual(result, { local: 'admissions-stopped' });
    assert.equal(h.stats.modelSQL.length, statements, 'No new authorization or mutation SQL may be dispatched after abort.');
    assert.equal(h.runtime.engine.gauges().allocated, 0);
  } finally {
    try { const receipt = await h.cleanup(); assert.equal(receipt.drained, true); assert.equal(receipt.syntheticRowsRemaining, 0); }
    catch (error) { await h.disposeFailedModel(); throw error; }
  }
});
