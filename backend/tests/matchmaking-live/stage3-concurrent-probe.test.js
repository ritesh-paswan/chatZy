import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeLiveStage, runConcurrentConnectStressProbe } from '../helpers/matchmaking-live.js';

const probeEnabled = process.env.CHATZY_MATCHMAKING_LIVE === '1'
  && (process.env.CHATZY_MATCHMAKING_CONCURRENT_PROBE === '1' || process.env.CHATZY_MATCHMAKING_STAGE === '3-probe');

test(
  'Step 1.7B Stage 3 dedicated 4-socket simultaneous-connect admission stress probe',
  { skip: !probeEnabled },
  async () => {
    await executeLiveStage('stage3', async h => {
      const probe = await runConcurrentConnectStressProbe(h);
      const cleanupReceipt = await h.cleanup();
      assert.equal(probe.attempted, 4);
      return { ...cleanupReceipt, concurrentConnectProbe: probe };
    });
  }
);
