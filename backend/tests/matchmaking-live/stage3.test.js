import { test } from 'node:test';
import { executeLiveStage, runStage3Validation } from '../helpers/matchmaking-live.js';

const stageSelected = !process.env.CHATZY_MATCHMAKING_STAGE || process.env.CHATZY_MATCHMAKING_STAGE === '3';

test(
  'Step 1.7B Stage 3 isolated live TiDB two-student matchmaking validation (2 users, 2 sessions each)',
  { skip: process.env.CHATZY_MATCHMAKING_LIVE !== '1' || !stageSelected },
  async () => {
    await executeLiveStage('stage3', runStage3Validation);
  }
);
