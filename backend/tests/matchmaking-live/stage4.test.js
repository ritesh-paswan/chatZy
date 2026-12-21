import { test } from 'node:test';
import { executeLiveStage, runStage4Validation } from '../helpers/matchmaking-live.js';

const stageSelected = !process.env.CHATZY_MATCHMAKING_STAGE || process.env.CHATZY_MATCHMAKING_STAGE === '4';

test(
  'Step 1.7B Stage 4 isolated live TiDB safety & admin moderation validation (2 participants, 2 admins)',
  { skip: process.env.CHATZY_MATCHMAKING_LIVE !== '1' || !stageSelected },
  async () => {
    await executeLiveStage('stage4', runStage4Validation);
  }
);
