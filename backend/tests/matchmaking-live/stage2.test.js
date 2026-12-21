import { test } from 'node:test';
import { executeLiveStage, runStage2Validation } from '../helpers/matchmaking-live.js';

const stageSelected = !process.env.CHATZY_MATCHMAKING_STAGE || process.env.CHATZY_MATCHMAKING_STAGE === '2';

test(
  'Step 1.7B Stage 2 isolated live TiDB matchmaking validation (1 user, 2 tabs)',
  { skip: process.env.CHATZY_MATCHMAKING_LIVE !== '1' || !stageSelected },
  async () => {
    await executeLiveStage('stage2', runStage2Validation);
  }
);
