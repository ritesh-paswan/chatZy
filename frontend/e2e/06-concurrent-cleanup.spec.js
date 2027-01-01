import { test, expect, acknowledgement, outbound, e2eUuid, REPORT_WINDOW_MS } from './helpers/browser-fixture.js';
import { saveE2EScreenshot } from './helpers/e2e-servers.js';

for (const context of ['active-match-leave', 'previous-match-cancel']) for (const order of ['safety-first', 'cleanup-first']) {
  test(`B2 real Chromium Report overlaps ${context}, ${order}, retaining receipt and both pending outcomes`, async ({ scene }) => {
    const { page, server } = scene;
    const active = context === 'active-match-leave';
    let target = await scene.match();
    if (!active) {
      target = (await scene.end()).matchId;
      server.controls.autoMatchOnJoin = false;
      await page.getByRole('button', { name: 'Start searching for a peer match' }).click();
      await expect(page.locator('[data-screen="queued"]')).toBeVisible();
    }
    const originalSnapshot = server.controls.snapshot;
    const cleanupEvent = active ? 'match:leave' : 'match:cancel';
    let safety, cleanup;
    server.controls.onClientEvent = request => {
      if (request.event === 'safety:report') { safety = request; return true; }
      if (request.event === cleanupEvent) { cleanup = request; return true; }
      return false;
    };
    await page.getByRole('button', { name: active ? 'Report partner' : 'Report previous partner', exact: true }).click();
    await page.locator('input[value="harassment"]').check();
    await page.getByRole('button', { name: 'Submit report', exact: true }).click();
    await expect.poll(() => scene.events('safety:report').length).toBe(1);
    const cleanupButton = page.getByRole('button', { name: active ? 'Leave current match' : 'Cancel active matchmaking search' });
    await expect(cleanupButton).toBeEnabled();
    await cleanupButton.click();
    await expect.poll(() => scene.events(cleanupEvent).length).toBe(1);
    await expect(cleanupButton).toBeDisabled();
    await expect(page.locator('.matchmaking-safety')).toContainText('Submitting report');
    await expect(page.locator('.matchmaking-banner-info')).toContainText(/Waiting for server confirmation/i);
    expect(safety.payload.matchId).toBe(target);
    expect(active ? cleanup.payload.matchId : cleanup.payload.searchId).toBe(active ? target : originalSnapshot.search.searchId);
    const completeSafety = () => safety.ack(acknowledgement(safety.payload.requestId, 'REPORTED', { snapshot: originalSnapshot, reportId: e2eUuid(881) }));
    const completeCleanup = () => {
      const snapshot = server.setSnapshot(scene.snapshot({ state: 'IDLE', ownership: 'none', search: null, match: null }));
      if (active) {
        const endedAt = Date.now();
        server.io.emit('match:ended', outbound('match:ended', { matchId: target, reason: 'left', endedAt, reportWindowEndsAt: endedAt + REPORT_WINDOW_MS, snapshot }));
      }
      cleanup.ack(acknowledgement(cleanup.payload.requestId, active ? 'LEFT' : 'CANCELLED', { snapshot }));
    };
    if (order === 'safety-first') {
      completeSafety();
      await expect(page.locator('.matchmaking-safety')).toContainText('Report submitted for restricted human review.');
      await expect(cleanupButton).toBeDisabled();
      await expect(page.locator('.matchmaking-banner-info')).toBeVisible();
      completeCleanup();
    } else {
      completeCleanup();
      await expect(page.locator('[data-screen="ended_idle"]')).toBeVisible();
      await expect(page.locator('.matchmaking-safety')).toContainText('Submitting report');
      await expect(page.locator('.matchmaking-safety')).not.toContainText('Report submitted for restricted human review.');
      completeSafety();
    }
    await expect(page.locator('[data-screen="ended_idle"]')).toBeVisible();
    await expect(page.locator('.matchmaking-safety')).toContainText('Report submitted for restricted human review.');
    await expect(page.locator('.matchmaking-safety-flags')).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Previous partner reported', exact: true })
    ).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Start searching for a peer match' })).toBeEnabled();
    expect(scene.events('safety:report')).toHaveLength(1);
    expect(scene.events(cleanupEvent)).toHaveLength(1);
    await scene.privacy();
    await saveE2EScreenshot(page, `concurrent-${context}-${order}.png`);
  });
}

test('B2 real Chromium lost Report ACK after successful Leave remains uncertain after status and retries the exact original request', async ({ scene }) => {
  const { page, server } = scene;
  await scene.match();
  await page.clock.install();
  let reports = 0;
  server.controls.onClientEvent = ({ event }) => event === 'safety:report' && ++reports === 1;
  await page.getByRole('button', { name: 'Report partner', exact: true }).click();
  await page.locator('input[value="spam"]').check();
  await page.getByRole('button', { name: 'Submit report', exact: true }).click();
  await expect.poll(() => scene.events('safety:report').length).toBe(1);
  await page.getByRole('button', { name: 'Leave current match' }).click();
  await expect(page.locator('[data-screen="ended_idle"]')).toBeVisible();
  await page.clock.fastForward(10_001);
  await expect.poll(() => scene.events('match:status').length).toBe(1);
  await expect(page.locator('.matchmaking-safety')).toContainText(/report submission has not been confirmed/i);
  await expect(page.locator('.matchmaking-safety')).not.toContainText('Report submitted for restricted human review.');
  await page.getByRole('button', { name: 'Retry unconfirmed safety request using same request identifier' }).click();
  await expect(page.locator('.matchmaking-safety')).toContainText('Report submitted for restricted human review.');
  expect(scene.events('safety:report')).toHaveLength(2);
  expect(scene.events('safety:report')[1].payload).toEqual(scene.events('safety:report')[0].payload);
  await scene.privacy();
});
