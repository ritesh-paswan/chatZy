import { test, expect } from '@playwright/test';
import { allocateFreePort, closeUnusedApplicationPool, startRealBackend, startViteFrontend } from './helpers/e2e-servers.js';

test.afterAll(closeUnusedApplicationPool);

async function realFixture(browser, run) {
  const port = await allocateFreePort();
  const backend = await startRealBackend({ enabled: true, webOrigins: [`http://127.0.0.1:${port}`] });
  let vite;
  const contexts = [];
  try {
    vite = await startViteFrontend({ apiUrl: backend.baseUrl, port });
    async function account(user, session) {
      const context = await browser.newContext();
      contexts.push(context);
      const signed = backend.issueSessionCookie(user, session);
      await context.addCookies([{ name: 'chatzy_session', value: signed.cookieValue, url: backend.baseUrl, httpOnly: true, sameSite: 'Lax' }]);
      const page = await context.newPage();
      await page.goto(vite.url, { waitUntil: 'networkidle' });
      return page;
    }
    await run({ backend, vite, account });
  } finally {
    try { for (const context of contexts) await context.close(); } finally {
      try { await vite?.stop(); } finally { await backend.stop(); }
    }
  }
}

test('B1 real runtime/offline pool: two authenticated browsers pair, publish privately, leave durably and restore only idle after refresh', async ({ browser }) => {
  await realFixture(browser, async ({ backend, account }) => {
    const a = await account(1, 9001), b = await account(2, 9002);
    await expect(a.locator('[data-screen="idle_none"]')).toBeVisible();
    await expect(b.locator('[data-screen="idle_none"]')).toBeVisible();
    await a.getByRole('button', { name: 'Start searching for a peer match' }).click();
    await expect(a.locator('[data-screen="queued"]')).toBeVisible();
    await b.getByRole('button', { name: 'Start searching for a peer match' }).click();
    await expect(a.locator('[data-screen="matched"]')).toBeVisible();
    await expect(b.locator('[data-screen="matched"]')).toBeVisible();
    expect([...backend.db.data.matches.values()].filter(m => m.status === 'ACTIVE' && m.publication_state === 'PUBLISHED')).toHaveLength(1);
    await expect.poll(() => Object.values(backend.runtime.io.engine.clients).every(c => c.transport.name === 'websocket')).toBe(true);
    await a.getByRole('button', { name: 'Leave current match' }).click();
    await expect(a.locator('[data-screen="ended_idle"]')).toBeVisible();
    await expect(b.locator('[data-screen="ended_idle"]')).toBeVisible();
    await expect.poll(() => [...backend.db.data.matches.values()].filter(m => m.status === 'ENDED').length).toBe(1);
    await a.reload({ waitUntil: 'networkidle' });
    await expect(a.locator('[data-screen="idle_none"]')).toBeVisible();
    await expect(a.locator('.matchmaking-safety')).toHaveCount(0);
    expect(backend.socketStats.activeSocketIds.size).toBe(2);
  });
});

test('B1 real runtime/offline pool: another tab is read-only, receives no private resource, and can acquire after Cancel releases ownership', async ({ browser }) => {
  await realFixture(browser, async ({ account }) => {
    const owner = await account(1, 9101);
    await expect(owner.locator('[data-screen="idle_none"]')).toBeVisible();
    await owner.getByRole('button', { name: 'Start searching for a peer match' }).click();
    await expect(owner.locator('[data-screen="queued"]')).toBeVisible();
    const secondary = await account(1, 9102);
    await expect(secondary.locator('[data-screen="other_owner"]')).toBeVisible();
    await expect(secondary.getByRole('button', { name: 'Start searching for a peer match' })).toHaveCount(0);
    expect(await secondary.locator('.matchmaking-card').innerHTML()).not.toMatch(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i);
    await owner.getByRole('button', { name: 'Cancel active matchmaking search' }).click();
    await expect(secondary.locator('[data-screen="idle_none"]')).toBeVisible();
    await secondary.getByRole('button', { name: 'Start searching for a peer match' }).click();
    await expect(secondary.locator('[data-screen="queued"]')).toBeVisible();
    await expect(owner.locator('[data-screen="other_owner"]')).toBeVisible();
    await secondary.getByRole('button', { name: 'Cancel active matchmaking search' }).click();
    await expect(secondary.locator('[data-screen="idle_none"]')).toBeVisible();
  });
});
