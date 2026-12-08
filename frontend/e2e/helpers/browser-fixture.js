import { test as base, expect } from '@playwright/test';
import { allocateFreePort, startFaultInjectionServer, startViteFrontend, e2eUuid, REPORT_WINDOW_MS, closeUnusedApplicationPool } from './e2e-servers.js';
import { acknowledgement, outbound } from '../../../backend/src/matchmaking/gateway-contract.js';

export { expect, acknowledgement, outbound, e2eUuid, REPORT_WINDOW_MS };
export const PARTNER = Object.freeze({ label: 'Verified partner', collegeEmailVerified: true, adultAttested: true });

base.afterAll(closeUnusedApplicationPool);

export const test = base.extend({
  scene: async ({ browser }, use) => {
    const port = await allocateFreePort();
    const origin = `http://127.0.0.1:${port}`;
    const server = await startFaultInjectionServer({ webOrigins: [origin] });
    let vite, context;
    const errors = [];
    try {
      vite = await startViteFrontend({ apiUrl: server.baseUrl, port });
      context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
      // The browser fixture has no external network dependency, including fonts.
      await context.route('**/*', route => {
        const u = new URL(route.request().url());
        return ['127.0.0.1', 'localhost', '::1'].includes(u.hostname) || !/^https?:$/.test(u.protocol)
          ? route.continue() : route.abort('blockedbyclient');
      });
      await context.addCookies([{ name: 'chatzy_session', value: server.USER_A, url: server.baseUrl, httpOnly: true, sameSite: 'Lax' }]);
      const page = await context.newPage();
      page.on('pageerror', error => errors.push(error.message));
      const scene = {
        page, context, server, vite,
        async open({ ready = true } = {}) {
          await page.goto(vite.url, { waitUntil: 'networkidle' });
          if (ready) await expect(page.locator('[data-screen="idle_none"]')).toBeVisible();
        },
        async match() {
          await scene.open();
          await page.getByRole('button', { name: 'Start searching for a peer match' }).click();
          await expect(page.locator('[data-screen="matched"]')).toBeVisible();
          return server.controls.snapshot.match.matchId;
        },
        events(event) { return server.metrics.clientEvents.filter(e => e.event === event); },
        async privacy() {
          const html = await page.locator('.matchmaking-card').innerHTML();
          expect(html).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|chatzy_session|eyJ[A-Za-z0-9_-]+\./i);
        },
        snapshot(overrides = {}) { return { ...server.controls.snapshot, revision: server.controls.snapshot.revision + 1, ...overrides }; },
        async end(reason = 'left') {
          const matchId = server.controls.snapshot.match.matchId;
          const endedAt = Date.now();
          const snapshot = server.setSnapshot(scene.snapshot({ state: 'IDLE', ownership: 'self', search: null, match: null }));
          server.io.emit('match:ended', outbound('match:ended', { matchId, reason, endedAt, reportWindowEndsAt: endedAt + REPORT_WINDOW_MS, snapshot }));
          await expect(page.locator('[data-safety-target="previous_match"]')).toBeVisible();
          return { matchId, endedAt, deadline: endedAt + REPORT_WINDOW_MS };
        }
      };
      await use(scene);
    } finally {
      try { await context?.close(); } finally {
        try { await vite?.stop(); } finally { await server.stop(); }
      }
      expect(errors).toEqual([]);
    }
  }
});
