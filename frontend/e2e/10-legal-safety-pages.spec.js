import { test, expect } from '@playwright/test';
import {
  allocateFreePort,
  closeUnusedApplicationPool,
  startRealBackend,
  startViteFrontend
} from './helpers/e2e-servers.js';

test.afterAll(closeUnusedApplicationPool);

const EXPECTED_PAGES = [
  { key: 'privacy-policy', linkName: 'Privacy Policy', heading: 'Privacy Policy', bodyCheck: /Digital Personal Data Protection Act, 2023/i },
  { key: 'terms', linkName: 'Terms of Service', heading: 'Terms of Service', bodyCheck: /do NOT establish legal identity/i },
  { key: 'guidelines', linkName: 'Community Guidelines', heading: 'Community Guidelines & Safety Rules', bodyCheck: /24 hours after an observed match ends/i },
  { key: 'eligibility', linkName: '18+ & Safety Notice', heading: '18+ Eligibility & Safety Notice', bodyCheck: /Neither mechanism verifies government-issued identity/i },
  { key: 'grievance', linkName: 'Grievance & Reporting', heading: 'Grievance & Reporting Information', bodyCheck: /\[GRIEVANCE OFFICER NAME — PLACEHOLDER PENDING APPOINTMENT\]/ }
];

test.describe('Step 1.60 Phase E: Legal & safety pages E2E navigation, responsive layout, and keyboard accessibility', () => {
  test('Signed-out landing & auth modal legal navigation, keyboard tablist, and responsive layouts pass cleanly', async ({ browser }) => {
    const vitePort = await allocateFreePort('127.0.0.1');
    const viteOrigin = `http://127.0.0.1:${vitePort}`;
    const backend = await startRealBackend({ enabled: false, webOrigins: [viteOrigin] });
    const vite = await startViteFrontend({ apiUrl: backend.baseUrl, port: vitePort });

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    try {
      const pageErrors = [];
      page.on('pageerror', err => pageErrors.push(err.message));

      await page.goto(vite.url, { waitUntil: 'networkidle' });
      const legalNav = page.getByRole('navigation', { name: 'Legal and safety information' });
      await expect(legalNav).toBeVisible();

      // Open Privacy Policy from footer link and confirm URL hash + heading focus + truthful content.
      await legalNav.getByRole('link', { name: 'Privacy Policy' }).click();
      await expect(page.locator('#legal-doc-heading')).toHaveText('Privacy Policy');
      await expect(page.locator('#legal-doc-heading')).toBeFocused();
      expect(page.url()).toContain('#legal/privacy-policy');
      await expect(page.locator('[data-legal-section="privacy-policy"]')).toContainText(/Never stored in the database/i);

      // Keyboard navigation across the legal document tablist (ArrowRight / ArrowLeft / Home / End) keeps tab focus coherent.
      const privacyTab = page.getByRole('tab', { name: 'Privacy Policy' });
      const termsTab = page.getByRole('tab', { name: 'Terms of Service' });
      const rulesTab = page.getByRole('tab', { name: 'Safety Rules' });
      const grievanceTab = page.getByRole('tab', { name: 'Grievance Info' });
      await privacyTab.focus();
      await page.keyboard.press('ArrowRight');
      await expect(termsTab).toBeFocused();
      await expect(termsTab).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('#legal-doc-heading')).toHaveText('Terms of Service');
      expect(page.url()).toContain('#legal/terms');

      // Second consecutive ArrowRight must advance seamlessly without re-Tabbing.
      await page.keyboard.press('ArrowRight');
      await expect(rulesTab).toBeFocused();
      await expect(rulesTab).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('#legal-doc-heading')).toHaveText('Community Guidelines & Safety Rules');

      // End / Home / ArrowLeft wrapping and Space activation preserve selected + focused state.
      await page.keyboard.press('End');
      await expect(grievanceTab).toBeFocused();
      await page.keyboard.press('Home');
      await expect(privacyTab).toBeFocused();
      await page.keyboard.press('ArrowLeft');
      await expect(grievanceTab).toBeFocused();
      await page.keyboard.press('Space');
      await expect(grievanceTab).toBeFocused();
      await expect(page.locator('#legal-doc-heading')).toHaveText('Grievance & Reporting Information');
      await expect(page.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'legal-tab-grievance');

      // Visit every page via footer links cleanly across desktop and narrow viewports; footer nav moves focus to top heading.
      for (const spec of EXPECTED_PAGES) {
        const footerLink = page.getByRole('navigation', { name: 'Legal and safety information' }).getByRole('link', { name: spec.linkName });
        await footerLink.click();
        await expect(footerLink).toHaveAttribute('aria-current', 'page');
        await expect(footerLink).toHaveCSS('border-top-color', 'rgba(109, 227, 207, 0.44)');
        await expect(page.locator('#legal-doc-heading')).toHaveText(spec.heading);
        await expect(page.locator('#legal-doc-heading')).toBeFocused();
        await expect(page.locator(`[data-legal-section="${spec.key}"]`)).toContainText(spec.bodyCheck);

        for (const width of [320, 375, 768, 1280]) {
          await page.setViewportSize({ width, height: 800 });
          const layout = await page.evaluate(() => ({
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
          }));
          expect(layout.overflow, `Legal page ${spec.key} overflow at ${width}px`).toBe(false);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
      }

      // Back button returns cleanly to landing hero and restores focus to primary CTA.
      await page.getByRole('button', { name: /Back to home/i }).click();
      await expect(page.getByRole('button', { name: /Start chatting/i })).toBeVisible();
      await expect(page.getByRole('button', { name: /Start chatting/i })).toBeFocused();
      expect(page.url()).not.toContain('#legal/');

      // Auth modal legal link closes dialog cleanly without breaking auth state or trapping UI.
      await page.getByRole('button', { name: /Start chatting/i }).click();
      await expect(page.getByRole('dialog', { name: 'Join chatZy' })).toBeVisible();
      await page.getByRole('dialog', { name: 'Join chatZy' }).getByRole('link', { name: '18+ & Safety' }).click();
      await expect(page.getByRole('dialog', { name: 'Join chatZy' })).toHaveCount(0);
      await expect(page.locator('#legal-doc-heading')).toHaveText('18+ Eligibility & Safety Notice');

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      await vite.stop();
      await backend.stop();
    }
  });

  test('Signed-in workspace preserves Discover/Profile/Privacy/Chats nav, enforces dirty-profile guard, and leaves auth session intact', async ({ browser }) => {
    const vitePort = await allocateFreePort('127.0.0.1');
    const viteOrigin = `http://127.0.0.1:${vitePort}`;
    const backend = await startRealBackend({ enabled: false, webOrigins: [viteOrigin] });
    const vite = await startViteFrontend({ apiUrl: backend.baseUrl, port: vitePort });

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    try {
      await context.route('**/api/profile**', async route => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith('/api/profile/discover')) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              profiles: [],
              total: 0,
              limit: 20,
              offset: 0,
              hasMore: false,
              participatingColleges: ['college.test'],
              suggestedInterests: ['coding', 'ai', 'design', 'research', 'startups', 'music', 'photography', 'sports']
            })
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            profile: {
              id: '00000000-0000-4000-8000-000000000001',
              displayName: 'Synthetic 1',
              email: 'synthetic-1@college.test',
              collegeDomain: 'college.test',
              department: null,
              graduationYear: null,
              bio: null,
              interests: [],
              visibility: 'hidden',
              showGraduationYear: false,
              updatedAt: null
            },
            participatingColleges: ['college.test'],
            suggestedInterests: ['coding', 'ai', 'design', 'research', 'startups', 'music', 'photography', 'sports'],
            schemaReady: true
          })
        });
      });

      const signed = backend.issueSessionCookie(1, 1601);
      await context.addCookies([{
        name: 'chatzy_session',
        value: signed.cookieValue,
        url: backend.baseUrl,
        httpOnly: true,
        sameSite: 'Lax'
      }]);

      await page.goto(vite.url, { waitUntil: 'networkidle' });
      await expect(page.locator('[data-profile-section="discover"]')).toBeVisible();

      // Workspace primary 4 nav tabs remain intact and unchanged.
      for (const tabLabel of ['Discover', 'My Profile', 'Settings / Privacy', 'Chats']) {
        await expect(page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('button', { name: new RegExp(tabLabel) })).toBeVisible();
      }

      // Sidebar account card must not duplicate auth-card legal links right above workspace footer (AUD-61-05).
      await expect(page.locator('.matchmaking-account-card .auth-legal-inline')).toHaveCount(0);

      // Navigate via workspace footer link cleanly while signed in; disabled Phase 0 copy states cleanup is paused.
      await page.getByRole('navigation', { name: 'Legal and safety information' }).getByRole('link', { name: 'Privacy Policy' }).click();
      await expect(page.locator('#legal-doc-heading')).toHaveText('Privacy Policy');
      await expect(page.locator('#legal-doc-heading')).toBeFocused();
      await expect(page.locator('.legal-status-notice')).toContainText(/automated background database retention sweeps are inactive/i);

      await page.getByRole('navigation', { name: 'Legal and safety information' }).getByRole('link', { name: 'Grievance & Reporting' }).click();
      await expect(page.locator('#legal-doc-heading')).toHaveText('Grievance & Reporting Information');
      await expect(page.getByRole('button', { name: /Back to workspace/i })).toBeVisible();

      // Returning cleanly via Back preserves session and restores focus inside #workspace-main without disconnecting.
      await page.getByRole('button', { name: /Back to workspace/i }).click();
      await expect(page.locator('[data-profile-section="discover"]')).toBeVisible();
      await expect(page.locator('#workspace-main')).toBeFocused();
      expect(page.url()).not.toContain('#legal/');

      // Dirty profile edit guard protects edits when clicking a legal footer link.
      await page.getByRole('button', { name: 'My Profile', exact: true }).click();
      await expect(page.locator('[data-profile-section="profile"]')).toBeVisible();
      const bioField = page.getByLabel(/Short campus intro/i);
      await bioField.fill('Unsaved legal navigation test bio');
      await page.getByRole('navigation', { name: 'Legal and safety information' }).getByRole('link', { name: 'Privacy Policy' }).click();
      await expect(page.getByRole('dialog', { name: 'Unsaved profile changes' })).toBeVisible();
      await page.getByRole('button', { name: 'Keep editing' }).click();
      await expect(bioField).toHaveValue('Unsaved legal navigation test bio');
      await page.getByRole('navigation', { name: 'Legal and safety information' }).getByRole('link', { name: 'Privacy Policy' }).click();
      await page.getByRole('dialog', { name: 'Unsaved profile changes' }).getByRole('button', { name: 'Discard changes' }).click();
      await expect(page.locator('#legal-doc-heading')).toHaveText('Privacy Policy');

      // Reload directly on #legal/guidelines keeps session intact and renders guidelines cleanly.
      await page.goto(`${vite.url}/#legal/guidelines`, { waitUntil: 'networkidle' });
      await expect(page.locator('#legal-doc-heading')).toHaveText('Community Guidelines & Safety Rules');
      await expect(page.locator('.matchmaking-account-card')).toContainText('synthetic-1@college.test');
    } finally {
      await context.close();
      await vite.stop();
      await backend.stop();
    }
  });
});
