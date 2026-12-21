import { test } from 'node:test';
import { executeLiveStage, runStage5Validation } from '../helpers/matchmaking-live.js';

const stage5LiveEnabled =
  process.env.CHATZY_MATCHMAKING_LIVE === '1' &&
  process.env.CHATZY_MATCHMAKING_STAGE5_LIVE === '1';

test('Phase 1 Step 1.7B Stage 5: live TiDB controlled failure recovery', { skip: !stage5LiveEnabled }, async () => {
  await executeLiveStage('stage5', runStage5Validation);
});
