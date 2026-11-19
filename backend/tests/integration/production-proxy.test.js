import { test } from 'node:test';
import assert from 'node:assert/strict';
import { integrationEnabled, liveAuth } from '../helpers/live-auth.js';

test('Stage 4: production rejects rate-limit bypass through untrusted forwarding headers', { skip: !integrationEnabled }, async () => {
  const h = await liveAuth({ nodeEnv: 'production' });
  try {
    assert.equal(h.listenHost, '127.0.0.1');
    for (let index = 0; index < 5; index++) assert.equal((await h.request('/auth/request-otp', { method: 'POST', body: {}, headers: { 'X-Forwarded-For': `203.0.113.${index + 1}` } })).status, 400);
    assert.equal((await h.request('/auth/request-otp', { method: 'POST', body: {}, headers: { 'X-Forwarded-For': '203.0.113.99' } })).status, 429);
  } finally { await h.cleanup(); }
});
