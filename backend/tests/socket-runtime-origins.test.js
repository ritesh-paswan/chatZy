import './helpers/unit-env.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { createIntegratedHarness } from './helpers/integrated-runtime.js';
import { pool as unusedPool } from '../src/db.js';

after(() => unusedPool.end());

for (const enabled of [false, true]) {
  test(`Unit 6.5 runtime origin composition (${enabled ? 'enabled' : 'disabled'}) preserves polling CORS and authenticated transport restrictions`, async t => {
    const origin = 'http://127.0.0.1:45679';
    assert.equal(config.webOrigins.includes(origin), false, 'The regression requires an origin different from global config.');
    const h = createIntegratedHarness(t, { enabled, webOrigins: [origin], useRealClock: true, rateLimitEnabled: true });
    await h.runtime.start({ listen: true });
    const base = `http://127.0.0.1:${h.runtime.httpServer.address().port}`;
    const response = await fetch(`${base}/socket.io/?EIO=4&transport=polling`, { headers: { Origin: origin } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
    const transport = JSON.parse((await response.text()).slice(1));
    h.runtime.io.engine.clients[transport.sid]?.close(true);
    for (const transport of ['polling', 'websocket']) {
      const valid = await h.connect({ origin, transport });
      assert.equal(valid.ok, true);
      valid.client.disconnect();
      const unauthenticated = await h.connect({ origin, transport, tok: null });
      assert.equal(unauthenticated.ok, false);
      const forbidden = await h.connect({ origin: 'http://127.0.0.1:45680', transport });
      assert.equal(forbidden.ok, false);
    }
    assert.equal(config.matchmaking.enabled, false);
  });
}
