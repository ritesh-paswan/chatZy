import { test } from 'node:test';
import { executeLiveStage } from '../helpers/matchmaking-live.js';
import { runStage6Validation } from '../helpers/matchmaking-stage6.js';

const stage6LiveEnabled =
  process.env.CHATZY_MATCHMAKING_LIVE === '1' &&
  process.env.CHATZY_MATCHMAKING_STAGE6_LIVE === '1';

test('Phase 1 Step 1.7B Stage 6: bounded 10-student live TiDB load check (MM-PERF-001)', { skip: !stage6LiveEnabled }, async () => {
  await executeLiveStage('stage6', runStage6Validation);
});
