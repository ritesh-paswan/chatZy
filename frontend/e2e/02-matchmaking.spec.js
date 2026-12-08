import { test, expect, PARTNER, acknowledgement, outbound, e2eUuid } from './helpers/browser-fixture.js';

test('B2 real UI: IDLE -> QUEUED -> MATCHING -> MATCHED -> Skip -> Cancel -> IDLE', async ({ scene }) => {
  const { page, server } = scene;
  server.controls.autoMatchOnJoin = false;
  await scene.open();
  await page.getByRole('button', { name: 'Start searching for a peer match' }).click();
  await expect(page.locator('[data-screen="queued"]')).toBeVisible();
  const queued = server.controls.snapshot;
  server.broadcastState(scene.snapshot({ state: 'MATCHING' }));
  await expect(page.locator('[data-screen="matching"]')).toBeVisible();
  const matchId = e2eUuid(401);
  const snapshot = server.setSnapshot(scene.snapshot({ state: 'MATCHED', search: null, match: { matchId, mode: 'text', partner: PARTNER } }));
  server.io.emit('match:found', outbound('match:found', { matchId, mode: 'text', partner: PARTNER, snapshot }));
  await expect(page.locator('[data-screen="matched"]')).toBeVisible();
  await scene.privacy();
  await page.getByRole('button', { name: 'Skip current partner and start a new search' }).click();
  await expect(page.locator('[data-screen="queued"]')).toBeVisible();
  expect(server.controls.snapshot.search.searchId).not.toBe(queued.search.searchId);
  await page.getByRole('button', { name: 'Cancel active matchmaking search' }).click();
  await expect(page.locator('[data-screen="ended_idle"]')).toBeVisible();
  expect(server.controls.snapshot).toMatchObject({ state: 'IDLE', ownership: 'none', search: null, match: null });
  expect(scene.events('match:skip')).toHaveLength(1);
  expect(scene.events('match:cancel')).toHaveLength(1);
});

test('B2 pre-ack Join cancellation sends null-resource Leave and never guesses a search ID', async ({ scene }) => {
  scene.server.controls.onClientEvent = ({ event }) => event === 'match:join';
  await scene.open();
  await scene.page.getByRole('button', { name: 'Start searching for a peer match' }).click();
  await scene.page.getByRole('button', { name: 'Cancel pending search request' }).click();
  await expect.poll(() => scene.events('match:leave').length).toBe(1);
  expect(scene.events('match:leave')[0].payload).toMatchObject({ searchId: null, matchId: null });
  expect(scene.events('match:cancel')).toHaveLength(0);
  await expect(scene.page.locator('[data-screen="idle_none"]')).toBeVisible();
});

test('B2 idle ownership release and matched Leave use the real UI', async ({ scene }) => {
  await scene.open();
  scene.server.broadcastState(scene.snapshot({ ownership: 'self' }));
  await scene.page.getByRole('button', { name: 'Release idle session ownership' }).click();
  await expect(scene.page.locator('[data-screen="idle_none"]')).toBeVisible();
  await scene.page.getByRole('button', { name: 'Start searching for a peer match' }).click();
  await expect(scene.page.locator('[data-screen="matched"]')).toBeVisible();
  await scene.page.getByRole('button', { name: /Leave current match/ }).click();
  await expect(scene.page.locator('[data-screen="ended_idle"]')).toBeVisible();
  expect(scene.events('match:leave')).toHaveLength(2);
});

test('B2 server search timeout releases the queue without an automatic Join replay', async ({ scene }) => {
  scene.server.controls.autoMatchOnJoin = false;
  await scene.open();
  await scene.page.getByRole('button', { name: 'Start searching for a peer match' }).click();
  await expect(scene.page.locator('[data-screen="queued"]')).toBeVisible();
  const searchId = scene.server.controls.snapshot.search.searchId;
  const snapshot = scene.server.setSnapshot(scene.snapshot({ state: 'IDLE', ownership: 'none', search: null }));
  scene.server.io.emit('match:timeout', outbound('match:timeout', { searchId, code: 'SEARCH_TIMEOUT', snapshot }));
  await expect(scene.page.locator('[data-screen="idle_none"]')).toBeVisible();
  await expect(scene.page.locator('.matchmaking-notice')).toContainText(/expired/i);
  expect(scene.events('match:join')).toHaveLength(1);
});

test('B2 lost acknowledgement becomes uncertain at the real 10-second boundary and retries the same intent once', async ({ scene }) => {
  scene.server.controls.autoMatchOnJoin = false;
  let joins = 0;
  scene.server.controls.onClientEvent = ({ event }) => event === 'match:join' && ++joins === 1;
  await scene.open();
  await scene.page.clock.install();
  await scene.page.getByRole('button', { name: 'Start searching for a peer match' }).click();
  await expect.poll(() => scene.events('match:join').length).toBe(1);
  await scene.page.clock.fastForward(10_001);
  const retry = scene.page.getByRole('button', { name: /Retry.*request/i }).first();
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect(scene.page.locator('[data-screen="queued"]')).toBeVisible();
  expect(scene.events('match:join')).toHaveLength(2);
  expect(scene.events('match:join')[1].payload).toEqual(scene.events('match:join')[0].payload);
});

test('B2 initial status sync timeout has explicit manual recovery', async ({ scene }) => {
  const { page, server } = scene;
  server.controls.omitInitialState = true;
  server.controls.onClientEvent = ({ event }) => event === 'match:status';
  await page.clock.install();
  await scene.open({ ready: false });
  await expect.poll(() => server.metrics.activeSockets.size).toBe(1);
  await page.clock.fastForward(3_001);
  await expect.poll(() => scene.events('match:status').length).toBe(1);
  await page.clock.fastForward(10_001);
  await expect(page.locator('[data-screen="status_timeout"]')).toBeVisible();
  server.controls.onClientEvent = null;
  await page.getByRole('button', { name: 'Retry status synchronization' }).click();
  await expect(page.locator('[data-screen="idle_none"]')).toBeVisible();
});

for (const availability of ['RECOVERING', 'DRAINING']) {
  test(`B2 ${availability} disables new work until READY`, async ({ scene }) => {
    await scene.open();
    scene.server.broadcastState(scene.snapshot({ availability }));
    await expect(scene.page.getByRole('button', { name: 'Start searching for a peer match' })).toBeDisabled();
    await expect(scene.page.locator('.matchmaking-banner')).toContainText(new RegExp(availability, 'i'));
    scene.server.broadcastState(scene.snapshot({ availability: 'READY' }));
    await expect(scene.page.getByRole('button', { name: 'Start searching for a peer match' })).toBeEnabled();
    expect(scene.events('match:join')).toHaveLength(0);
  });
}

test('B2 network reconnect establishes a fresh idle generation and never replays an offline mutation', async ({ scene }) => {
  scene.server.controls.onClientEvent = ({ event }) => event === 'match:join';
  await scene.open();
  await scene.page.getByRole('button', { name: 'Start searching for a peer match' }).click();
  await expect.poll(() => scene.events('match:join').length).toBe(1);
  await scene.context.setOffline(true);
  await expect.poll(() => scene.server.metrics.activeSockets.size).toBe(0);
  await scene.context.setOffline(false);
  await expect(scene.page.locator('[data-screen="idle_none"]')).toBeVisible();
  expect(scene.events('match:join')).toHaveLength(1);
  expect(scene.server.metrics.peakSockets).toBe(1);
});

test('B2 foreign epochs, stale and duplicate events cannot replace a current match; status alone can synchronize epoch', async ({ scene }) => {
  await scene.match();
  const original = scene.server.controls.snapshot;
  scene.server.io.emit('match:state', { snapshot: { ...original, epoch: scene.server.EPOCH_2, revision: 100, state: 'IDLE', match: null } });
  scene.server.io.emit('match:state', { snapshot: { ...original, revision: 0, state: 'IDLE', match: null } });
  scene.server.io.emit('match:found', outbound('match:found', { matchId: original.match.matchId, mode: 'text', partner: PARTNER, snapshot: original }));
  await expect(scene.page.locator('[data-screen="matched"]')).toBeVisible();
  scene.server.controls.onClientEvent = ({ event, payload, ack }) => {
    if (event !== 'match:status') return false;
    ack(acknowledgement(payload.requestId, 'STATE', { snapshot: { ...original, epoch: scene.server.EPOCH_2, revision: 1, state: 'IDLE', ownership: 'none', match: null } }));
    return true;
  };
  await scene.page.getByRole('button', { name: /Refresh.*status/i }).click();
  await expect(scene.page.locator('[data-screen="idle_none"]')).toBeVisible();
  await scene.privacy();
});

for (const status of [401, 403]) {
  test(`B2 HTTP ${status} during explicit session revalidation clears authentication and safety state`, async ({ scene }) => {
    await scene.match();
    await scene.page.getByRole('button', { name: 'Report partner', exact: true }).click();
    scene.server.controls.meStatus = status;
    for (const socket of scene.server.io.of('/').sockets.values()) socket.disconnect(true);
    await expect(scene.page.getByRole('dialog', { name: 'Join chatZy' })).toBeVisible();
    await expect(scene.page.locator('.matchmaking-safety')).toHaveCount(0);
    await expect.poll(() => scene.server.metrics.activeSockets.size).toBe(0);
  });
}

for (const healthMode of ['unreachable', 'hang_request', 'hang_body']) {
  test(`B2 bounded ${healthMode} health failure permits manual recovery`, async ({ scene }) => {
    scene.server.controls.healthMode = healthMode;
    await scene.page.clock.install();
    await scene.open({ ready: false });
    await expect.poll(() => scene.server.metrics.healthRequests).toBeGreaterThan(0);
    if (healthMode !== 'unreachable') await scene.page.clock.fastForward(4_001);
    await expect(scene.page.locator('[data-screen="unavailable"]')).toBeVisible();
    scene.server.controls.healthMode = 'enabled';
    await scene.page.getByRole('button', { name: 'Retry connection to matchmaking' }).click();
    await expect(scene.page.locator('[data-screen="idle_none"]')).toBeVisible();
  });
}
