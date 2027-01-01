import { test, expect } from '@playwright/test';
import {
  allocateFreePort,
  closeUnusedApplicationPool,
  fid,
  saveE2EScreenshot,
  startFaultInjectionServer,
  startRealBackend,
  startViteFrontend
} from './helpers/e2e-servers.js';

test.afterAll(closeUnusedApplicationPool);

test.describe('Section 2A & Section 3: Phase 0 Disabled Runtime & Real Browser Authentication', () => {
  test('Config A (real Phase 0 MATCHMAKING_ENABLED=false backend): homepage, real OTP sign-in, cookie/CORS, refresh, expiry 401, and zero matchmaking sockets', async ({ browser }) => {
    const vitePort = await allocateFreePort('127.0.0.1');
    const viteOrigin = `http://127.0.0.1:${vitePort}`;
    const backend = await startRealBackend({ enabled: false, webOrigins: [viteOrigin] });
    const vite = await startViteFrontend({ apiUrl: backend.baseUrl, port: vitePort });

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    try {
      const consoleErrors = [];
      page.on('pageerror', err => consoleErrors.push(err.message));

      // 1. Initial homepage without session
      await page.goto(vite.url, { waitUntil: 'networkidle' });
      await expect(page.locator('.hero-art')).toBeVisible();
      await expect(page.locator('.hero-caption')).toHaveText(/A vibrant, verified space for college students to connect\./);
      await expect(page.getByRole('button', { name: /Start chatting/i })).toBeVisible();
      expect(backend.socketStats.activeSocketIds.size).toBe(0);
      expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
      await saveE2EScreenshot(page, 'home-desktop-1280.png');

      // Also check mobile (320px, 375px) & tablet (768px) homepage viewports for zero overflow & 44px+ CTA touch height
      for (const width of [320, 375, 768, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        const ctaBtn = page.getByRole('button', { name: /Start chatting/i });
        await expect(ctaBtn).toBeVisible();
        const metrics = await page.evaluate(() => {
          const btn = document.querySelector('.hero-join')?.getBoundingClientRect();
          return {
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            ctaHeight: btn ? Math.round(btn.height) : 0
          };
        });
        expect(metrics.overflow, `Landing viewport ${width}px overflow`).toBe(false);
        expect(metrics.ctaHeight, `Landing CTA height at ${width}px`).toBeGreaterThanOrEqual(44);
      }
      await page.setViewportSize({ width: 320, height: 640 });
      await saveE2EScreenshot(page, 'home-mobile-320.png');
      await page.setViewportSize({ width: 1280, height: 900 });

      // 2. Existing college-email OTP sign-in UI with Escape close + focus restore, domain hint & resend countdown
      const triggerBtn = page.getByRole('button', { name: /Start chatting/i });
      await triggerBtn.click();
      await expect(page.getByRole('dialog', { name: /Join chatZy/i })).toBeVisible();
      await expect(page.locator('#displayName')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: /Join chatZy/i })).toHaveCount(0);
      await expect(triggerBtn).toBeFocused();

      await triggerBtn.click();
      await expect(page.getByRole('dialog', { name: /Join chatZy/i })).toBeVisible();
      await expect(page.locator('#collegeEmailHint')).toBeVisible();

      const email = 'e2e.phase0@college.test';
      await page.locator('#displayName').fill('Phase Zero Student');
      await page.locator('#collegeEmail').fill(email);
      await page.locator('.checkline input[type="checkbox"]').check();

      const otpRequestPromise = page.waitForResponse(r => r.url().endsWith('/api/auth/request-otp') && r.request().method() === 'POST');
      await page.getByRole('button', { name: /Send verification code/i }).click();
      const otpRequestRes = await otpRequestPromise;
      expect(otpRequestRes.status()).toBe(200);

      await expect(page.locator('#verificationCode')).toBeVisible();
      await expect(page.locator('#verificationCode')).toBeFocused();
      await expect(page.getByRole('button', { name: /Resend code \(\d+s\)/i })).toBeDisabled();
      const otp = backend.getLatestOtp(email);
      expect(otp).toMatch(/^\d{6}$/);

      // Reject wrong OTP first cleanly
      const wrongOtp = otp === '000000' ? '000001' : '000000';
      await page.locator('#verificationCode').fill(wrongOtp);
      await page.getByRole('button', { name: /Verify & continue/i }).click();
      await expect(page.getByRole('alert')).toContainText(/Incorrect code/i);

      // Verify valid OTP -> sets real HttpOnly session cookie across real CORS
      const verifyPromise = page.waitForResponse(r => r.url().endsWith('/api/auth/verify-otp') && r.request().method() === 'POST');
      await page.locator('#verificationCode').fill(otp);
      await page.getByRole('button', { name: /Verify & continue/i }).click();
      const verifyRes = await verifyPromise;
      expect(verifyRes.status()).toBe(200);

      // Verify HttpOnly session cookie exists in browser context
      const cookies = await context.cookies(backend.baseUrl);
      const sessionCookie = cookies.find(c => c.name === 'chatzy_session');
      expect(sessionCookie).toBeTruthy();
      expect(sessionCookie.httpOnly).toBe(true);
      expect(sessionCookie.sameSite).toBe('Lax');

      // 3. Disabled backend lands on Discover by default while keeping matchmaking status paused & non-intrusive
      await expect(page.locator('[data-profile-section="discover"]')).toBeVisible();
      await expect(page.getByText(/Phase Zero Student/)).toBeVisible();
      await expect(page.getByText(email)).toBeVisible();
      await expect(page.locator('.socket-row')).toContainText(/paused on server/i);
      await expect(page.getByRole('button', { name: 'Moderation', exact: true })).toHaveCount(0);

      // Opening Chats shows an honest unavailable state without implying live matching works
      await page.getByRole('button', { name: /Chats/i }).click();
      await expect(page.locator('[data-screen="disabled"]')).toBeVisible();
      await expect(page.getByText(/Live matching and 1:1 chats are currently unavailable on this server\./)).toBeVisible();
      await page.waitForTimeout(300);
      expect(backend.socketStats.activeSocketIds.size).toBe(0);
      await saveE2EScreenshot(page, 'phase0-disabled-1280.png');

      // Switch to My Profile and Settings / Privacy cleanly + verify responsive layout across 320/375/768/1280px
      await page.getByRole('button', { name: 'My Profile', exact: true }).click();
      await expect(page.locator('[data-profile-section="profile"]')).toBeVisible();
      await page.getByRole('button', { name: 'Settings / Privacy', exact: true }).click();
      await expect(page.locator('[data-profile-section="privacy"]')).toBeVisible();

      for (const width of [320, 375, 768, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        const wsCheck = await page.evaluate(() => {
          const navBtns = [...document.querySelectorAll('.workspace-nav-btn')].map(el => el.getBoundingClientRect());
          return {
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            minNavHeight: navBtns.length ? Math.min(...navBtns.map(r => Math.round(r.height))) : 0
          };
        });
        expect(wsCheck.overflow, `Workspace viewport ${width}px overflow`).toBe(false);
        expect(wsCheck.minNavHeight, `Workspace nav height at ${width}px`).toBeGreaterThanOrEqual(44);
      }
      await page.setViewportSize({ width: 1280, height: 900 });

      // 4. Refresh with existing session cookie restores authenticated Discover dashboard via /api/auth/me
      const meAfterReload = page.waitForResponse(r => r.url().endsWith('/api/auth/me'));
      await page.reload({ waitUntil: 'networkidle' });
      expect((await meAfterReload).status()).toBe(200);
      await expect(page.locator('[data-profile-section="discover"]')).toBeVisible();
      expect(backend.socketStats.activeSocketIds.size).toBe(0);

      // 5. Session expiration and HTTP 401 returns cleanly to signed-out homepage
      const sessionRow = [...backend.db.data.sessions.values()].find(s => {
        const u = backend.db.data.users.get(s.user_id);
        return u?.email === email;
      });
      expect(sessionRow).toBeTruthy();
      backend.expireSession(sessionRow.id);

      const expiredMePromise = page.waitForResponse(r => r.url().endsWith('/api/auth/me'));
      await page.reload({ waitUntil: 'networkidle' });
      expect((await expiredMePromise).status()).toBe(401);
      await expect(page.getByRole('button', { name: /Start chatting/i })).toBeVisible();
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
      await vite.stop();
      await backend.stop();
    }
  });

  test('Config B1 (real enabled offline-pool backend): authenticated session cookie + Socket.IO CORS/withCredentials, revocation revalidation, and logout', async ({ browser }) => {
    const vitePort = await allocateFreePort('127.0.0.1');
    const viteOrigin = `http://127.0.0.1:${vitePort}`;
    const backend = await startRealBackend({ enabled: true, webOrigins: [viteOrigin] });
    const vite = await startViteFrontend({ apiUrl: backend.baseUrl, port: vitePort });

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    try {
      // 3. Authenticate with an authorized local test session via real OTP route in browser
      const email = 'e2e.phase1@college.test';
      await page.goto(vite.url, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: /Start chatting/i }).click();
      await page.locator('#displayName').fill('Phase One User');
      await page.locator('#collegeEmail').fill(email);
      await page.locator('.checkline input[type="checkbox"]').check();
      await page.getByRole('button', { name: /Send verification code/i }).click();
      await expect(page.locator('#verificationCode')).toBeVisible();
      const otp = backend.getLatestOtp(email);
      await page.locator('#verificationCode').fill(otp);
      await page.getByRole('button', { name: /Verify & continue/i }).click();

      // Verify real Socket.IO authenticated connection established with cookie & CORS
      await expect(page.locator('[data-screen="idle_none"]')).toBeVisible();
      await expect(page.locator('.socket-row')).toContainText(/connected/i);
      expect(backend.socketStats.activeSocketIds.size).toBe(1);

      // 6. Session revocation -> Socket disconnects -> frontend revalidates via /api/auth/me -> returns to sign-in prompt
      const sessionRow = [...backend.db.data.sessions.values()].find(s => {
        const u = backend.db.data.users.get(s.user_id);
        return u?.email === email;
      });
      backend.revokeSessionInDb(sessionRow.id);
      // Force live socket disconnect without clearing browser cookie so re-auth / revocation revalidation path fires!
      const meWait = page.waitForResponse(r => r.url().endsWith('/api/auth/me') && r.status() === 401);
      for (const s of backend.runtime.io.of('/').sockets.values()) {
        s.disconnect(true);
      }
      // Or reconnect attempt / next check hits UNAUTHORIZED_SESSION -> triggers onAuthInvalidated -> /api/auth/me 401
      expect((await meWait).status()).toBe(401);
      await expect(page.getByRole('dialog', { name: 'Join chatZy' })).toBeVisible({ timeout: 20_000 });

      // Re-sign in using a second authorized local test session and verify clean logout (#9)
      const signed = backend.issueSessionCookie(1, 1099);
      await context.addCookies([{
        name: 'chatzy_session',
        value: signed.cookieValue,
        url: backend.baseUrl,
        httpOnly: true,
        sameSite: 'Lax'
      }]);
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('[data-screen="idle_none"]')).toBeVisible();
      expect(backend.socketStats.activeSocketIds.size).toBe(1);

      // 9. Successful logout -> clears cookie/auth, closes socket, stays signed out on reload
      const logoutRes = page.waitForResponse(r => r.url().endsWith('/api/auth/logout') && r.request().method() === 'POST');
      await page.getByRole('button', { name: /Sign out/i }).click();
      expect((await logoutRes).status()).toBe(200);
      await expect(page.getByRole('button', { name: /Start chatting/i })).toBeVisible();
      await page.waitForTimeout(200);
      expect(backend.socketStats.activeSocketIds.size).toBe(0);

      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.getByRole('button', { name: /Start chatting/i })).toBeVisible();
    } finally {
      await context.close();
      await vite.stop();
      await backend.stop();
    }
  });

  test('Config B2 (simulated fault server): socket identity mismatch, session conflict without silent switch, and HTTP 500 logout without restoring match', async ({ browser }) => {
    const vitePort = await allocateFreePort('127.0.0.1');
    const viteOrigin = `http://127.0.0.1:${vitePort}`;
    const server = await startFaultInjectionServer({ webOrigins: [viteOrigin] });
    const vite = await startViteFrontend({ apiUrl: server.baseUrl, port: vitePort });

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    try {
      // Seed active session for USER_A via test-login inside browser origin
      await page.goto(vite.url, { waitUntil: 'networkidle' });
      await page.evaluate(async apiUrl => {
        await fetch(`${apiUrl}/api/auth/test-login`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        });
      }, server.baseUrl);
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('[data-screen="idle_none"]')).toBeVisible();

      // Join -> auto-matched into active MATCHED state
      await page.getByRole('button', { name: /Start searching/i }).click();
      await expect(page.locator('[data-screen="matched"]')).toBeVisible();
      await expect(page.getByText('Verified partner', { exact: true })).toBeVisible();

      // 10. HTTP 500 logout failure purges active match immediately and does NOT restore previous match
      server.controls.logoutStatus = 500;
      const logout500 = page.waitForResponse(r => r.url().endsWith('/api/auth/logout'));
      await page.getByRole('button', { name: /Sign out/i }).click();
      expect((await logout500).status()).toBe(500);

      await expect(page.locator('.matchmaking-account-card')).toBeVisible();
      await expect(page.locator('.matchmaking-account-card [role="alert"]')).toContainText(/Logout temporarily unavailable/i);
      await expect(page.locator('[data-screen="matched"]')).toHaveCount(0);
      await expect(page.locator('.matchmaking-safety')).toHaveCount(0);

      // 7 & 8. Socket identity mismatch vs authenticated user (conflict WITHOUT silent account switching!)
      // Reset server state back to IDLE first, reconnect cleanly
      server.controls.logoutStatus = 200;
      server.setSnapshot({
        epoch: server.EPOCH_1,
        revision: 10,
        state: 'IDLE',
        ownership: 'none',
        availability: 'READY',
        search: null,
        match: null
      });
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('[data-screen="idle_none"]')).toBeVisible();

      // Inject socket identity mismatch where socket reports USER_B while /api/auth/me confirms USER_A still owns cookie!
      server.controls.socketIdentityOverride = server.USER_B;
      const reconnectMe = page.waitForResponse(r => r.url().endsWith('/api/auth/me'));
      for (const s of server.io.of('/').sockets.values()) {
        s.disconnect(true);
      }
      await expect(page.locator('.matchmaking-account-card [role="alert"]')).toContainText(
        /active account does not match the real-time connection/i,
        { timeout: 15_000 }
      );
      await reconnectMe;

      // Crucial check: App must remain on Synthetic 1 (USER_A) rather than silently switching to USER_B,
      // and socket must NOT keep trying to connect!
      await expect(page.locator('.matchmaking-account-card')).toContainText('synthetic-1@college.test');
      await expect(page.locator('.matchmaking-account-card')).not.toContainText('synthetic-2@college.test');
      await page.waitForTimeout(300);
      expect(server.metrics.activeSockets.size).toBe(0);
      // Verify what MatchmakingPanel displays while sessionConflict stopped autoConnect:
      const panelScreen = await page.locator('.matchmaking-card').getAttribute('data-screen');
      const connectionStatusText = await page.locator('.socket-row').innerText();
      // Record panel screen cleanly for inspection if needed (must NOT show MATCHED or search controls!):
      expect(['connecting', 'unavailable']).toContain(panelScreen);
      expect(connectionStatusText).not.toMatch(/\bconnected$/i);
    } finally {
      await context.close();
      await vite.stop();
      await server.stop();
    }
  });
});
