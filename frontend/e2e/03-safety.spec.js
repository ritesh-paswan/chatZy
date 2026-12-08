import { test, expect, PARTNER, acknowledgement, outbound, e2eUuid, REPORT_WINDOW_MS } from './helpers/browser-fixture.js';

const categories = ['spam', 'harassment', 'hate_or_discrimination', 'sexual_content', 'threat_or_safety', 'suspected_underage', 'other'];

test('B2 Block confirmation cancellation, double-click prevention and fast successful acknowledgement', async ({ scene }) => {
  await scene.match();
  const trigger = scene.page.getByRole('button', { name: 'Block partner', exact: true });
  await trigger.click();
  await expect(scene.page.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await scene.page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  expect(scene.events('safety:block')).toHaveLength(0);
  await trigger.click();
  await scene.page.getByRole('button', { name: 'Confirm block', exact: true }).dblclick();
  await expect(scene.page.locator('[data-screen="ended_idle"]')).toBeVisible();
  await expect(scene.page.locator('.matchmaking-safety')).toContainText(/blocked/i);
  expect(scene.events('safety:block')).toHaveLength(1);
  await scene.privacy();
});

for (const category of categories) {
  test(`B2 Report category ${category}: exact payload, fast success, no sanction and released submission guard`, async ({ scene }) => {
    const matchId = await scene.match();
    await scene.page.getByRole('button', { name: 'Report partner', exact: true }).click();
    await expect(scene.page.getByRole('radio')).toHaveCount(7);
    await expect(scene.page.getByRole('button', { name: 'Submit report', exact: true })).toBeDisabled();
    await scene.page.locator(`input[type="radio"][value="${category}"]`).check();
    await scene.page.getByRole('button', { name: 'Submit report', exact: true }).dblclick();
    await expect(scene.page.locator('.matchmaking-safety')).toContainText('Report submitted for restricted human review.');
    expect(scene.events('safety:report')).toHaveLength(1);
    expect(scene.events('safety:report')[0].payload).toMatchObject({ category, matchId });
    await expect(scene.page.locator('[data-screen="matched"]')).toBeVisible();
    await expect(scene.page.getByRole('button', { name: 'Block partner', exact: true })).toBeEnabled();
    expect(scene.events('safety:block')).toHaveLength(0);
    await scene.privacy();
  });
}

for (const action of ['block', 'report']) {
  test(`B2 rejected ${action} is never presented as a saved action`, async ({ scene }) => {
    await scene.match();
    scene.server.controls.onClientEvent = ({ event, payload, ack }) => {
      if (event !== `safety:${action}`) return false;
      ack(acknowledgement(payload.requestId, action === 'block' ? 'BLOCK_NOT_PERMITTED' : 'REPORT_NOT_PERMITTED', { snapshot: scene.server.controls.snapshot }));
      return true;
    };
    await scene.page.getByRole('button', { name: action === 'block' ? 'Block partner' : 'Report partner', exact: true }).click();
    if (action === 'report') await scene.page.locator('input[value="spam"]').check();
    await scene.page.getByRole('button', { name: action === 'block' ? 'Confirm block' : 'Submit report', exact: true }).click();
    await expect(scene.page.locator('.matchmaking-safety [role="alert"]')).toContainText(/not available/i);
    await expect(scene.page.locator('[data-screen="matched"]')).toBeVisible();
    await expect(scene.page.getByRole('button', { name: 'Block partner', exact: true })).toBeEnabled();
  });

  test(`B2 authorized duplicate ${action} acknowledgement is recognized without exposing the receipt`, async ({ scene }) => {
    await scene.match();
    scene.server.controls.onClientEvent = ({ event, payload, ack }) => {
      if (event !== `safety:${action}`) return false;
      const snapshot = scene.server.controls.snapshot;
      const reportId = action === 'report' ? e2eUuid(880) : null;
      scene.server.io.emit('safety:confirmed', outbound('safety:confirmed', {
        requestId: payload.requestId, action, matchId: payload.matchId, result: 'already_exists', reportId, snapshot
      }));
      ack(acknowledgement(payload.requestId, action === 'block' ? 'BLOCK_ALREADY_EXISTS' : 'DUPLICATE_REPORT', { snapshot, reportId }));
      return true;
    };
    await scene.page.getByRole('button', { name: action === 'block' ? 'Block partner' : 'Report partner', exact: true }).click();
    if (action === 'report') await scene.page.locator('input[value="other"]').check();
    await scene.page.getByRole('button', { name: action === 'block' ? 'Confirm block' : 'Submit report', exact: true }).click();
    await expect(scene.page.locator('.matchmaking-safety')).toContainText(action === 'block' ? 'already blocked' : 'already recorded');
    expect(scene.events(`safety:${action}`)).toHaveLength(1);
    await scene.privacy();
  });

  test(`B2 uncertain ${action} remains unconfirmed after status and retries the identical requestId`, async ({ scene }) => {
    await scene.match();
    let count = 0;
    scene.server.controls.onClientEvent = ({ event }) => event === `safety:${action}` && ++count === 1;
    await scene.page.clock.install();
    await scene.page.getByRole('button', { name: action === 'block' ? 'Block partner' : 'Report partner', exact: true }).click();
    if (action === 'report') await scene.page.locator('input[value="spam"]').check();
    await scene.page.getByRole('button', { name: action === 'block' ? 'Confirm block' : 'Submit report', exact: true }).click();
    await expect.poll(() => scene.events(`safety:${action}`).length).toBe(1);
    await scene.page.clock.fastForward(10_001);
    await expect(scene.page.locator('.matchmaking-safety')).toContainText(/not been confirmed/i);
    await expect(scene.page.getByRole('button', { name: 'Retry unconfirmed safety request using same request identifier' })).toBeEnabled();
    await expect.poll(() => scene.events('match:status').length).toBe(1);
    await scene.page.getByRole('button', { name: 'Retry unconfirmed safety request using same request identifier' }).click();
    await expect.poll(() => scene.events(`safety:${action}`).length).toBe(2);
    expect(scene.events(`safety:${action}`)[1].payload).toEqual(scene.events(`safety:${action}`)[0].payload);
    await expect(scene.page.locator('.matchmaking-safety')).toContainText(action === 'block' ? /blocked/i : /Report submitted/i);
    await scene.privacy();
  });
}

test('B2 previous-match report targets the ended match while a newer search remains untouched', async ({ scene }) => {
  await scene.match();
  const previous = await scene.end();
  scene.server.controls.autoMatchOnJoin = false;
  await scene.page.getByRole('button', { name: 'Start searching for a peer match' }).click();
  await expect(scene.page.locator('[data-screen="queued"]')).toBeVisible();
  const searchId = scene.server.controls.snapshot.search.searchId;
  await scene.page.getByRole('button', { name: 'Report previous partner', exact: true }).click();
  await scene.page.locator('input[value="harassment"]').check();
  await scene.page.getByRole('button', { name: 'Submit report', exact: true }).click();
  await expect(scene.page.locator('.matchmaking-safety')).toContainText('Report submitted');
  expect(scene.events('safety:report')[0].payload.matchId).toBe(previous.matchId);
  expect(scene.server.controls.snapshot.search.searchId).toBe(searchId);
  await expect(scene.page.locator('[data-screen="queued"]')).toBeVisible();
  await scene.privacy();
});

test('B2 a new match closes the previous target form and requires a fresh category choice', async ({ scene }) => {
  await scene.match();
  await scene.end();
  await scene.page.getByRole('button', { name: 'Report previous partner', exact: true }).click();
  await scene.page.locator('input[value="spam"]').check();
  const matchId = e2eUuid(991);
  const snapshot = scene.server.setSnapshot(scene.snapshot({ state: 'MATCHED', match: { matchId, mode: 'text', partner: PARTNER } }));
  scene.server.io.emit('match:found', outbound('match:found', { matchId, mode: 'text', partner: PARTNER, snapshot }));
  await expect(scene.page.getByRole('button', { name: 'Submit report', exact: true })).toHaveCount(0);
  await scene.page.getByRole('button', { name: 'Report partner', exact: true }).click();
  await expect(scene.page.locator('input[type="radio"]:checked')).toHaveCount(0);
  await expect(scene.page.getByRole('button', { name: 'Submit report', exact: true })).toBeDisabled();
  expect(scene.events('safety:report')).toHaveLength(0);
});

test('B2 exact 24-hour boundary removes previous-match controls and an open form', async ({ scene }) => {
  await scene.match();
  const previous = await scene.end();
  await scene.page.clock.install();
  await scene.page.clock.setFixedTime(new Date(previous.deadline - 1));
  await scene.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await scene.page.getByRole('button', { name: 'Report previous partner', exact: true }).click();
  await expect(scene.page.getByRole('button', { name: 'Submit report', exact: true })).toBeVisible();
  await scene.page.clock.setFixedTime(new Date(previous.deadline));
  await scene.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(scene.page.locator('[data-safety-target="previous_match"]')).toHaveCount(0);
  expect(scene.events('safety:report')).toHaveLength(0);
});

test('B2 logout during an open safety form clears the form, socket and private state', async ({ scene }) => {
  await scene.match();
  await scene.page.getByRole('button', { name: 'Report partner', exact: true }).click();
  await scene.page.locator('input[value="sexual_content"]').check();
  await scene.page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(scene.page.getByRole('dialog', { name: 'Join chatZy' })).toBeVisible();
  await expect(scene.page.locator('.matchmaking-safety')).toHaveCount(0);
  await expect.poll(() => scene.server.metrics.activeSockets.size).toBe(0);
  expect(scene.events('safety:report')).toHaveLength(0);
});

test('B2 HTTP-confirmed session change clears the old form and never submits for the previous account', async ({ scene }) => {
  await scene.match();
  await scene.page.getByRole('button', { name: 'Report partner', exact: true }).click();
  await scene.page.locator('input[value="spam"]').check();
  await scene.context.addCookies([{ name: 'chatzy_session', value: scene.server.USER_B, url: scene.server.baseUrl, httpOnly: true, sameSite: 'Lax' }]);
  scene.server.controls.activeAuthUserId = scene.server.USER_B;
  scene.server.controls.socketIdentityOverride = scene.server.USER_B;
  for (const socket of scene.server.io.of('/').sockets.values()) socket.disconnect(true);
  await expect(scene.page.locator('.matchmaking-account-card')).toContainText(/session changed|could not be verified|connection ended/i);
  await expect(scene.page.getByRole('button', { name: 'Submit report', exact: true })).toHaveCount(0);
  expect(scene.events('safety:report')).toHaveLength(0);
  await scene.privacy();
});
