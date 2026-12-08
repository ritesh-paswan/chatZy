import { test, expect } from './helpers/browser-fixture.js';
import { saveE2EScreenshot } from './helpers/e2e-servers.js';

for (const width of [320, 375, 768, 1280]) {
  test(`B2 real Chromium ${width}px: safety form, readable labels, no horizontal overflow or overlapping controls`, async ({ scene }) => {
    await scene.page.setViewportSize({ width, height: 900 });
    await scene.match();
    await scene.page.getByRole('button', { name: 'Report partner', exact: true }).click();
    await expect(scene.page.getByRole('radio')).toHaveCount(7);
    for (const radio of await scene.page.getByRole('radio').all()) await expect(radio).toHaveAccessibleName(/\S/);
    const layout = await scene.page.evaluate(() => {
      const buttons = [...document.querySelectorAll('button')].map(el => el.getBoundingClientRect()).filter(r => r.width && r.height);
      let overlaps = 0;
      for (let a = 0; a < buttons.length; a++) for (let b = a + 1; b < buttons.length; b++) {
        if (Math.min(buttons[a].right, buttons[b].right) - Math.max(buttons[a].left, buttons[b].left) > 1
          && Math.min(buttons[a].bottom, buttons[b].bottom) - Math.max(buttons[a].top, buttons[b].top) > 1) overlaps++;
      }
      const offenders = [...document.querySelectorAll('.matchmaking-shell *')].filter(el => {
        const r = el.getBoundingClientRect(); return r.right > innerWidth + 1 || r.left < -1;
      }).slice(0, 20).map(el => ({ tag: el.tagName, className: String(el.className), width: Math.round(el.getBoundingClientRect().width) }));
      return { overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth, overlaps, offenders };
    });
    expect(layout.overflow, JSON.stringify(layout.offenders)).toBe(false);
    expect(layout.overlaps).toBe(0);
    await scene.privacy();
    await saveE2EScreenshot(scene.page, `safety-${width}.png`);
  });
}

test('B2 native radio keyboard navigation, Escape and focus restoration', async ({ scene }) => {
  await scene.match();
  const report = scene.page.getByRole('button', { name: 'Report partner', exact: true });
  await report.focus();
  await scene.page.keyboard.press('Enter');
  await expect(scene.page.locator('input[value="spam"]')).toBeFocused();
  await scene.page.keyboard.press('ArrowDown');
  await expect(scene.page.locator('input[value="harassment"]')).toBeChecked();
  await expect(scene.page.locator('input[value="harassment"]')).toBeFocused();
  await scene.page.keyboard.press('ArrowUp');
  await expect(scene.page.locator('input[value="spam"]')).toBeChecked();
  await scene.page.keyboard.press('Escape');
  await expect(report).toBeFocused();
  await expect(scene.page.getByRole('button', { name: 'Submit report', exact: true })).toHaveCount(0);
  expect(scene.events('safety:report')).toHaveLength(0);
});

test('B2 StrictMode mount/unmount releases all owned activity listeners, timers and physical sockets', async ({ scene }) => {
  const { page, server } = scene;
  server.controls.autoMatchOnJoin = false;
  await page.addInitScript(() => {
    const activity = new Map(), ownedTimers = new Set();
    const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
    function book(target, type) {
      if ((target !== window && target !== document) || !['focus', 'visibilitychange'].includes(type)) return null;
      const key = (target === window ? 'window:' : 'document:') + type;
      if (!activity.has(key)) activity.set(key, new Set());
      return activity.get(key);
    }
    EventTarget.prototype.addEventListener = function(type, listener, options) { book(this, type)?.add(listener); return add.call(this, type, listener, options); };
    EventTarget.prototype.removeEventListener = function(type, listener, options) { book(this, type)?.delete(listener); return remove.call(this, type, listener, options); };
    for (const [setName, clearName] of [['setTimeout', 'clearTimeout'], ['setInterval', 'clearInterval']]) {
      const schedule = window[setName].bind(window), clear = window[clearName].bind(window);
      window[setName] = (callback, delay, ...args) => {
        const owned = new Error().stack.includes('/src/matchmaking/');
        let id;
        const fn = typeof callback === 'function' ? (...values) => { if (setName === 'setTimeout') ownedTimers.delete(id); return callback(...values); } : callback;
        id = schedule(fn, delay, ...args);
        if (owned) ownedTimers.add(id);
        return id;
      };
      window[clearName] = id => { ownedTimers.delete(id); return clear(id); };
    }
    window.unit65Resources = () => ({ activityListeners: [...activity.values()].reduce((n, set) => n + set.size, 0), timers: ownedTimers.size });
  });
  // A real Vite-served document retains the standard preamble and Chromium's
  // verified loopback address space. No browser security permissions are relaxed.
  const params = new URLSearchParams({ api: server.baseUrl, user: server.USER_A });
  await page.goto(scene.vite.url + '/e2e/helpers/lifecycle.html?' + params);
  for (let cycle = 0; cycle < 3; cycle++) {
    if (cycle) await page.evaluate(() => window.unit65Lifecycle.mount());
    await expect(page.locator('[data-screen="idle_none"]')).toBeVisible();
    await expect.poll(() => server.metrics.activeSockets.size).toBe(1);
    expect(await page.evaluate(() => window.unit65Resources().activityListeners)).toBe(2);
    await page.getByRole('button', { name: 'Start searching for a peer match' }).click();
    await expect(page.locator('[data-screen="queued"]')).toBeVisible();
    expect(await page.evaluate(() => window.unit65Resources().timers)).toBeGreaterThan(0);
    await page.evaluate(() => window.unit65Lifecycle.unmount());
    await expect.poll(() => server.metrics.activeSockets.size).toBe(0);
    expect(await page.evaluate(() => window.unit65Resources())).toEqual({ activityListeners: 0, timers: 0 });
    server.setSnapshot({ ...server.controls.snapshot, revision: server.controls.snapshot.revision + 1, state: 'IDLE', ownership: 'none', search: null });
  }
  expect(server.metrics.peakSockets).toBe(1);
});
