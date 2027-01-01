import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { chromium } from '@playwright/test';
import '../../backend/tests/helpers/unit-env.js';
import { config } from '../../backend/src/config.js';
import { createMatchmakingRuntime } from '../../backend/src/matchmaking/runtime.js';
import { createIntegratedPool, fid, tokenFor } from '../../backend/tests/helpers/integrated-runtime.js';
import { outbound } from '../../backend/src/matchmaking/gateway-contract.js';
import {
  allocateFreePort,
  closeUnusedApplicationPool,
  startViteFrontend
} from './helpers/e2e-servers.js';
import { test, expect, acknowledgement, PARTNER } from './helpers/browser-fixture.js';

test.afterAll(closeUnusedApplicationPool);

function installTelemetryScript() {
  return () => {
    const telemetry = { gUMCalls: [], localStreams: [], pcs: [] };
    window.__chatzyJourneyTelemetry = telemetry;
    if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
      const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async constraints => {
        telemetry.gUMCalls.push({ audio: Boolean(constraints?.audio), video: Boolean(constraints?.video) });
        const stream = await orig(constraints);
        telemetry.localStreams.push(stream);
        return stream;
      };
    }
    if (typeof window.RTCPeerConnection === 'function') {
      const OrigPC = window.RTCPeerConnection;
      window.RTCPeerConnection = function WrappedPC(...args) {
        const pc = new OrigPC(...args);
        telemetry.pcs.push(pc);
        return pc;
      };
      window.RTCPeerConnection.prototype = OrigPC.prototype;
    }
  };
}

/**
 * Starts an authentic local Express + Socket.IO + Auth + Profile + Matchmaking runtime
 * wired to an offline in-memory DB fixture supporting `student_profiles` and `user_blocks`.
 * Zero live database connections, zero .env edits, and zero real email delivery.
 */
async function startJourneyBackend({
  enabled = false,
  collegeDomains = ['college.test', 'campus.edu'],
  webOrigins = [],
  missingProfileTable = false
} = {}) {
  const port = await allocateFreePort('127.0.0.1');
  const db = createIntegratedPool({ users: [1, 2, 3, 4, 5, 6] });
  const profiles = new Map();
  const capturedOtps = new Map();
  const origConsoleInfo = console.info;

  console.info = (...args) => {
    const line = args.map(String).join(' ');
    const match = /^\[DEVELOPMENT OTP\]\s+(\S+)\s+—\s+(\d{6})$/.exec(line);
    if (match) {
      capturedOtps.set(match[1].toLowerCase(), match[2]);
      return;
    }
    origConsoleInfo.apply(console, args);
  };

  function handleProfileSql(clean, values = []) {
    if (clean.startsWith('SELECT id, email, display_name, college_domain, email_verified, adult_attested, status FROM users WHERE id=?')) {
      const u = db.data.users.get(values[0]);
      return [u ? [structuredClone(u)] : [], []];
    }
    if (clean.startsWith('UPDATE users SET display_name=? WHERE id=? AND status=?')) {
      const [displayName, userId, status] = values;
      const u = db.data.users.get(userId);
      if (!u || u.status !== status) return [{ affectedRows: 0 }, []];
      u.display_name = displayName;
      return [{ affectedRows: 1 }, []];
    }
    if (clean.includes('FROM student_profiles') && clean.includes('WHERE user_id=?')) {
      if (missingProfileTable) {
        throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
      }
      const p = profiles.get(values[0]);
      return [p ? [structuredClone(p)] : [], []];
    }
    if (clean.startsWith('INSERT INTO student_profiles')) {
      if (missingProfileTable) {
        throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
      }
      const [user_id, department, graduation_year, bio, interests_json, visibility, show_graduation_year, updated_at] = values;
      profiles.set(user_id, {
        user_id, department, graduation_year, bio, interests_json, visibility, show_graduation_year, updated_at
      });
      return [{ affectedRows: 1 }, []];
    }
    if (clean.includes('FROM student_profiles p') && clean.includes('WHERE u.id = ?')) {
      if (missingProfileTable) {
        throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
      }
      const targetId = values[0];
      const u = db.data.users.get(targetId);
      const p = profiles.get(targetId);
      if (!u || !p) return [[], []];
      if (clean.includes('FROM user_blocks') && values.length >= 3) {
        const viewerId = values[1];
        if (db.data.blocks.has(`${viewerId}:${targetId}`) || db.data.blocks.has(`${targetId}:${viewerId}`)) {
          return [[], []];
        }
      }
      return [[{ ...structuredClone(u), ...structuredClone(p) }], []];
    }
    if (clean.includes('FROM student_profiles p') && clean.includes('LIMIT ? OFFSET ?')) {
      if (missingProfileTable) {
        throw Object.assign(new Error("Table 'chatzy.student_profiles' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
      }
      const viewerId = values[0];
      const limitPlusOne = Number(values.at(-2));
      const offset = Number(values.at(-1));
      const viewer = db.data.users.get(viewerId);
      const viewerDomain = viewer?.college_domain?.toLowerCase() ?? '';
      const hasBlocksFilter = clean.includes('FROM user_blocks');

      const rows = [];
      for (const [id, p] of profiles.entries()) {
        const u = db.data.users.get(id);
        if (!u || id === viewerId) continue;
        if (u.status !== 'active' || Number(u.email_verified) !== 1 || Number(u.adult_attested) !== 1) continue;
        if (!collegeDomains.includes(String(u.college_domain || '').toLowerCase())) continue;
        if (hasBlocksFilter && (db.data.blocks.has(`${viewerId}:${id}`) || db.data.blocks.has(`${id}:${viewerId}`))) {
          continue;
        }
        if (p.visibility !== 'all_colleges' && !(p.visibility === 'same_college' && u.college_domain.toLowerCase() === viewerDomain)) {
          continue;
        }
        rows.push({ ...structuredClone(u), ...structuredClone(p) });
      }
      rows.sort((a, b) => (b.updated_at - a.updated_at) || a.id.localeCompare(b.id));
      return [rows.slice(offset, offset + limitPlusOne), []];
    }
    return null;
  }

  const baseGetConn = db.pool.getConnection.bind(db.pool);
  const baseQuery = db.pool.query.bind(db.pool);
  const baseExec = db.pool.execute.bind(db.pool);

  const wrappedPool = {
    ...db.pool,
    async getConnection() {
      const conn = await baseGetConn();
      const origExec = conn.execute.bind(conn);
      const origQuery = conn.query.bind(conn);
      conn.execute = async (input, values = []) => {
        const clean = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        const handled = handleProfileSql(clean, values);
        return handled ?? origExec(input, values);
      };
      conn.query = async (input, values = []) => {
        const clean = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        const handled = handleProfileSql(clean, values);
        return handled ?? origQuery(input, values);
      };
      return conn;
    },
    async execute(input, values = []) {
      const clean = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      const handled = handleProfileSql(clean, values);
      return handled ?? baseExec(input, values);
    },
    async query(input, values = []) {
      const clean = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      const handled = handleProfileSql(clean, values);
      return handled ?? baseQuery(input, values);
    }
  };

  let runtime;
  const socketStats = { activeSocketIds: new Set() };
  try {
    runtime = createMatchmakingRuntime({
      enabled,
      pool: wrappedPool,
      deploymentId: enabled ? fid(50) : null,
      serverEpoch: fid(51),
      collegeDomains,
      adminUserIds: enabled ? [fid(3)] : [],
      webOrigins: webOrigins.length ? webOrigins : ['http://127.0.0.1:5173'],
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      cursorSecret: randomBytes(32),
      port,
      now: () => performance.now(),
      wall: Date.now,
      timers: { setTimeout, clearTimeout },
      autoStartEngine: enabled,
      closePool: true,
      requireReadyOnStart: false,
      shutdownTimeoutMs: 2500,
      rateLimitEnabled: false
    });
    if (runtime.repository) {
      runtime.repository.now = Date.now;
    }
    runtime.io.on('connection', socket => {
      socketStats.activeSocketIds.add(socket.id);
      socket.once('disconnect', () => socketStats.activeSocketIds.delete(socket.id));
    });
    await runtime.start({ listen: true });
  } catch (err) {
    console.info = origConsoleInfo;
    throw err;
  }

  return {
    baseUrl: `http://127.0.0.1:${runtime.httpServer.address().port}`,
    db,
    profiles,
    runtime,
    socketStats,
    getLatestOtp(email) {
      return capturedOtps.get(String(email).trim().toLowerCase()) ?? null;
    },
    async stop() {
      try {
        for (const s of runtime.io.of('/').sockets.values()) s.disconnect(true);
        const receipt = await runtime.shutdown({ timeoutMs: 2500 });
        runtime.httpServer.closeAllConnections?.();
        assert.equal(receipt.drained, true);
        assert.equal(db.stats.held, 0);
      } finally {
        console.info = origConsoleInfo;
      }
    },
    issueSessionCookie(userNum = 1, sessionNum = 1000 + userNum) {
      const userId = fid(userNum);
      const sessionId = fid(sessionNum);
      db.data.sessions.set(sessionId, {
        id: sessionId,
        user_id: userId,
        created_at: Date.now(),
        expires_at: Date.now() + 7200_000,
        revoked_at: null
      });
      const token = tokenFor(userId, { jwtid: sessionId, expiresIn: 7200 });
      return { userId, sessionId, cookieValue: token };
    }
  };
}

async function checkResponsiveLayout(page, widths = [320, 375, 768, 1280], label = 'view', { rootSelector = 'body' } = {}) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 860 });
    const check = await page.evaluate(sel => {
      const scope = document.querySelector(sel) || document.body;
      const buttons = [...scope.querySelectorAll('button')]
        .filter(el => !el.classList.contains('overlay-backdrop'))
        .map(el => el.getBoundingClientRect())
        .filter(r => r.width > 0 && r.height > 0);
      let overlaps = 0;
      for (let a = 0; a < buttons.length; a += 1) {
        for (let b = a + 1; b < buttons.length; b += 1) {
          if (Math.min(buttons[a].right, buttons[b].right) - Math.max(buttons[a].left, buttons[b].left) > 1
            && Math.min(buttons[a].bottom, buttons[b].bottom) - Math.max(buttons[a].top, buttons[b].top) > 1) {
            overlaps += 1;
          }
        }
      }
      const offenders = [...document.querySelectorAll('body *')].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.right > window.innerWidth + 1 || r.left < -1);
      }).slice(0, 10).map(el => ({
        tag: el.tagName,
        cls: String(el.className),
        right: Math.round(el.getBoundingClientRect().right),
        innerWidth: window.innerWidth
      }));
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        overlaps,
        offenders
      };
    }, rootSelector);
    expect(check.overflow, `${label} horizontal overflow at ${width}px: ${JSON.stringify(check.offenders)}`).toBe(false);
    expect(check.overlaps, `${label} overlapping buttons at ${width}px`).toBe(0);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

test('Phase 1-3 E2E (disabled mode): OTP signup, profile create/validation/reload persistence, multi-college privacy, bidirectional blocking, and private-field safety', async ({ browser }) => {
  const vitePort = await allocateFreePort('127.0.0.1');
  const viteOrigin = `http://127.0.0.1:${vitePort}`;
  const backend = await startJourneyBackend({
    enabled: false,
    collegeDomains: ['college.test', 'campus.edu'],
    webOrigins: [viteOrigin]
  });
  const vite = await startViteFrontend({ apiUrl: backend.baseUrl, port: vitePort });

  // Seed directory peers on offline DB fixture before Alice logs in.
  backend.db.data.users.set(fid(10), { id: fid(10), email: 'bob@college.test', display_name: 'Bob SameAll', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'active' });
  backend.db.data.users.set(fid(11), { id: fid(11), email: 'carol@campus.edu', display_name: 'Carol CrossAll', college_domain: 'campus.edu', email_verified: 1, adult_attested: 1, status: 'active' });
  backend.db.data.users.set(fid(12), { id: fid(12), email: 'dave@campus.edu', display_name: 'Dave CampusOnly', college_domain: 'campus.edu', email_verified: 1, adult_attested: 1, status: 'active' });
  backend.db.data.users.set(fid(13), { id: fid(13), email: 'eve@college.test', display_name: 'Eve SecretHidden', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'active' });
  backend.db.data.users.set(fid(14), { id: fid(14), email: 'frank@college.test', display_name: 'Frank BlockedPeer', college_domain: 'college.test', email_verified: 1, adult_attested: 1, status: 'active' });

  backend.profiles.set(fid(10), { user_id: fid(10), department: 'Robotics', graduation_year: 2027, bio: 'Builds rovers', interests_json: '["ai","coding"]', visibility: 'all_colleges', show_graduation_year: 0, updated_at: 100 });
  backend.profiles.set(fid(11), { user_id: fid(11), department: 'Architecture', graduation_year: 2028, bio: 'Campus studios', interests_json: '["design","research"]', visibility: 'all_colleges', show_graduation_year: 1, updated_at: 200 });
  backend.profiles.set(fid(12), { user_id: fid(12), department: 'Physics', graduation_year: 2027, bio: 'Should stay same-college', interests_json: '["research"]', visibility: 'same_college', show_graduation_year: 1, updated_at: 300 });
  backend.profiles.set(fid(13), { user_id: fid(13), department: 'HiddenLab', graduation_year: 2026, bio: 'Must stay hidden', interests_json: '["ai"]', visibility: 'hidden', show_graduation_year: 1, updated_at: 400 });
  backend.profiles.set(fid(14), { user_id: fid(14), department: 'Law', graduation_year: 2027, bio: 'Blocked peer bio', interests_json: '["ai"]', visibility: 'all_colleges', show_graduation_year: 1, updated_at: 500 });

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  try {
    await page.goto(vite.url, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Start chatting/i }).click();
    const aliceEmail = 'alice.journey@college.test';
    await page.locator('#displayName').fill('Alice Journey');
    await page.locator('#collegeEmail').fill(aliceEmail);
    await page.locator('.checkline input[type="checkbox"]').check();
    await page.getByRole('button', { name: /Send verification code/i }).click();
    await expect(page.locator('#verificationCode')).toBeVisible();
    const otp = backend.getLatestOtp(aliceEmail);
    await page.locator('#verificationCode').fill(otp);
    await page.getByRole('button', { name: /Verify & continue/i }).click();

    await expect(page.locator('[data-profile-section="discover"]')).toBeVisible();
    const aliceRow = [...backend.db.data.users.values()].find(u => u.email === aliceEmail);
    expect(aliceRow).toBeTruthy();

    // Reverse block from Frank -> Alice: even with MATCHMAKING_ENABLED=false, Frank must never appear!
    backend.db.data.blocks.set(`${fid(14)}:${aliceRow.id}`, { blocker_id: fid(14), blocked_id: aliceRow.id, created_at: Date.now() });

    // Edit My Profile + trigger client validation cleanly before saving valid values
    await page.getByRole('button', { name: 'My Profile', exact: true }).click();
    await expect(page.locator('[data-profile-section="profile"]')).toBeVisible();
    await expect(page.getByText(/Profile completion: 20%/)).toBeVisible();

    await page.locator('input[id^=":"][placeholder*="robotics"], input[placeholder*="robotics"]').fill('bad!');
    await page.getByRole('button', { name: 'Add tag', exact: true }).click();
    await expect(page.locator('.profile-form [role="alert"]')).toContainText(/letters or numbers/i);

    await page.getByLabel('Display name').fill('Alice Verified');
    await page.getByLabel(/Department/i).fill('Computer Science');
    await page.getByLabel(/Graduation year/i).selectOption('2027');
    await page.getByLabel(/Short campus intro/i).fill('Studying distributed systems and clubs');
    await page.getByRole('button', { name: '+ ai' }).click();
    await page.getByRole('button', { name: '+ research' }).click();
    await page.getByRole('button', { name: 'Save profile', exact: true }).click();
    await expect(page.getByText(/Profile saved\./)).toBeVisible();
    await expect(page.getByText(/Profile completion: 100%/)).toBeVisible();
    await expect(page.locator('.matchmaking-account-card')).toContainText('Alice Verified');

    // Update Settings / Privacy -> same_college + hide graduation year
    await page.getByRole('button', { name: 'Settings / Privacy', exact: true }).click();
    await expect(page.locator('[data-profile-section="privacy"]')).toBeVisible();
    await page.locator('input[type="radio"][value="same_college"]').check();
    await page.getByLabel(/Show my graduation year/i).uncheck();
    await page.getByRole('button', { name: 'Save privacy settings', exact: true }).click();
    await expect(page.getByText(/Profile saved\./)).toBeVisible();

    // Reload browser and confirm persisted values from mock DB fixture
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'My Profile', exact: true }).click();
    await expect(page.getByLabel('Display name')).toHaveValue('Alice Verified');
    await expect(page.getByLabel(/Department/i)).toHaveValue('Computer Science');
    await expect(page.getByLabel(/Graduation year/i)).toHaveValue('2027');
    await page.getByRole('button', { name: 'Settings / Privacy', exact: true }).click();
    await expect(page.locator('input[type="radio"][value="same_college"]')).toBeChecked();
    await expect(page.getByLabel(/Show my graduation year/i)).not.toBeChecked();

    // Responsive check on Profile & Privacy forms across 320/375/768/1280
    await checkResponsiveLayout(page, [320, 375, 768, 1280], 'Privacy settings');
    await page.getByRole('button', { name: 'My Profile', exact: true }).click();
    await checkResponsiveLayout(page, [320, 375, 768, 1280], 'Profile form');

    // Discovery privacy check: sees Bob (no year!) & Carol (Class of 2028), NEVER Dave, Eve, Frank, or emails
    await page.getByRole('button', { name: 'Discover', exact: true }).click();
    const discoverGrid = page.locator('[aria-label="Discovered campus profiles"]');
    await expect(discoverGrid).toContainText('Bob SameAll');
    await expect(discoverGrid).toContainText('Carol CrossAll');
    await expect(discoverGrid).toContainText('Class of 2028');
    await expect(discoverGrid).not.toContainText('Class of 2027');
    await expect(discoverGrid).not.toContainText('Dave CampusOnly');
    await expect(discoverGrid).not.toContainText('Eve SecretHidden');
    await expect(discoverGrid).not.toContainText('Frank BlockedPeer');
    const html = await discoverGrid.innerHTML();
    for (const privEmail of ['bob@college.test', 'carol@campus.edu', 'dave@campus.edu', 'eve@college.test', 'frank@college.test']) {
      expect(html).not.toContain(privEmail);
    }

    // Scope toggle "My campus only" -> shows Bob only; back to all -> open Carol detail modal + responsive check + Escape close
    await page.getByRole('button', { name: 'My campus only', exact: true }).click();
    await expect(discoverGrid).toContainText('Bob SameAll');
    await expect(discoverGrid).not.toContainText('Carol CrossAll');

    await page.getByRole('button', { name: 'All participating colleges', exact: true }).click();
    await expect(discoverGrid).toContainText('Carol CrossAll');
    await checkResponsiveLayout(page, [320, 375, 768, 1280], 'Discover directory');

    const viewCarolBtn = page.getByRole('button', { name: 'View profile for Carol CrossAll' });
    await viewCarolBtn.click();
    const detailDialog = page.locator('.profile-detail-dialog');
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog).toContainText('Campus studios');
    expect(await detailDialog.innerHTML()).not.toContain('carol@campus.edu');
    await expect(detailDialog.getByRole('button', { name: 'Close profile dialog' })).toBeFocused();
    await checkResponsiveLayout(page, [320, 375, 768, 1280], 'Detail modal', { rootSelector: '.profile-detail-dialog' });
    await page.keyboard.press('Escape');
    await expect(detailDialog).toHaveCount(0);
    await expect(viewCarolBtn).toBeFocused();

    // Direct lookup against hidden (Eve), cross-college same_college (Dave), and blocked (Frank) returns uniform 404
    const directStatuses = await page.evaluate(async ([apiUrl, ids]) => {
      const results = [];
      for (const id of ids) {
        const res = await fetch(`${apiUrl}/api/profile/${id}`, { credentials: 'include' });
        results.push({ id, status: res.status });
      }
      return results;
    }, [backend.baseUrl, [fid(12), fid(13), fid(14)]]);
    expect(directStatuses.every(r => r.status === 404)).toBe(true);
    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
    await vite.stop();
    await backend.stop();
  }
});

test('Phase 3 pre-003 missing student_profiles table fails cleanly in browser UI without crashing', async ({ browser }) => {
  const vitePort = await allocateFreePort('127.0.0.1');
  const viteOrigin = `http://127.0.0.1:${vitePort}`;
  const backend = await startJourneyBackend({
    enabled: false,
    collegeDomains: ['college.test'],
    webOrigins: [viteOrigin],
    missingProfileTable: true
  });
  const vite = await startViteFrontend({ apiUrl: backend.baseUrl, port: vitePort });

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  try {
    await page.goto(vite.url, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Start chatting/i }).click();
    const email = 'pre003@college.test';
    await page.locator('#displayName').fill('Pre Migration Student');
    await page.locator('#collegeEmail').fill(email);
    await page.locator('.checkline input[type="checkbox"]').check();
    await page.getByRole('button', { name: /Send verification code/i }).click();
    await expect(page.locator('#verificationCode')).toBeVisible();
    const otp = backend.getLatestOtp(email);
    expect(otp).toMatch(/^\d{6}$/);
    await page.locator('#verificationCode').fill(otp);
    await page.getByRole('button', { name: /Verify & continue/i }).click();

    await expect(page.locator('[data-profile-section="discover"]')).toBeVisible();
    await expect(page.locator('.profile-workspace [role="alert"]')).toContainText(/not yet initialized/i);

    await page.getByRole('button', { name: 'My Profile', exact: true }).click();
    await expect(page.locator('.matchmaking-banner-warning')).toContainText(/Extended campus profile storage is not enabled yet/i);
    await page.getByRole('button', { name: 'Save profile', exact: true }).click();
    await expect(page.locator('.profile-form [role="alert"]')).toContainText(/migration is pending/i);
    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
    await vite.stop();
    await backend.stop();
  }
});

test('Phase 3-6 E2E (enabled mode): live 2-browser ephemeral chat, block -> Discover exclusion, mid-call logout cleanup, and full-journey responsiveness', async () => {
  const port = await allocateFreePort('127.0.0.1');
  const viteOrigin = `http://127.0.0.1:${port}`;
  const backend = await startJourneyBackend({
    enabled: true,
    collegeDomains: ['college.test', 'campus.edu'],
    webOrigins: [viteOrigin]
  });
  let vite;
  let mediaBrowser;

  try {
    vite = await startViteFrontend({ apiUrl: backend.baseUrl, port });
    mediaBrowser = await chromium.launch({
      headless: true,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
    });
    const ctxA = await mediaBrowser.newContext({ viewport: { width: 1280, height: 900 } });
    const ctxB = await mediaBrowser.newContext({ viewport: { width: 1280, height: 900 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    await pageA.addInitScript(installTelemetryScript());
    await pageB.addInitScript(installTelemetryScript());
    const errorsA = [];
    const errorsB = [];
    pageA.on('pageerror', e => errorsA.push(e.message));
    pageB.on('pageerror', e => errorsB.push(e.message));

    try {
      async function signInAndPublishProfile(page, { displayName, email }) {
        await page.goto(vite.url, { waitUntil: 'networkidle' });
        await page.getByRole('button', { name: /Start chatting/i }).click();
        await page.locator('#displayName').fill(displayName);
        await page.locator('#collegeEmail').fill(email);
        await page.locator('.checkline input[type="checkbox"]').check();
        await page.getByRole('button', { name: /Send verification code/i }).click();
        await expect(page.locator('#verificationCode')).toBeVisible();
        const otp = backend.getLatestOtp(email);
        expect(otp).toMatch(/^\d{6}$/);
        await page.locator('#verificationCode').fill(otp);
        await page.getByRole('button', { name: /Verify & continue/i }).click();
        await expect(page.locator('[data-screen="idle_none"]')).toBeVisible();

        await page.getByRole('button', { name: 'My Profile', exact: true }).click();
        await page.getByRole('button', { name: 'Settings / Privacy', exact: true }).click();
        await page.locator('input[type="radio"][value="all_colleges"]').check();
        await page.getByRole('button', { name: 'Save privacy settings', exact: true }).click();
        await expect(page.getByText(/Profile saved\./)).toBeVisible();
      }

      await signInAndPublishProfile(pageA, { displayName: 'Journey Alpha', email: 'alpha@college.test' });
      await signInAndPublishProfile(pageB, { displayName: 'Journey Beta', email: 'beta@campus.edu' });

      // Both see each other in Discover before blocking
      await pageA.getByRole('button', { name: 'Discover', exact: true }).click();
      await expect(pageA.locator('[aria-label="Discovered campus profiles"]')).toContainText('Journey Beta');

      // Switch to Chats -> pair -> real ephemeral messaging + responsive live chat + video call across 320/375/768/1280px
      await pageA.getByRole('button', { name: /Chats/i }).click();
      await pageB.getByRole('button', { name: /Chats/i }).click();
      await pageA.getByRole('button', { name: 'Start searching for a peer match' }).click();
      await pageB.getByRole('button', { name: 'Start searching for a peer match' }).click();
      await expect(pageA.locator('[data-screen="matched"]')).toBeVisible();
      await expect(pageB.locator('[data-screen="matched"]')).toBeVisible();

      const inputA = pageA.locator('.matchmaking-chat-input');
      const inputB = pageB.locator('.matchmaking-chat-input');
      await inputA.fill('Hello Beta from Alpha!');
      await pageA.getByRole('button', { name: 'Send message to verified partner' }).click();
      await expect(pageA.locator('.matchmaking-chat-log')).toContainText('Hello Beta from Alpha!');
      await expect(pageB.locator('.matchmaking-chat-log')).toContainText('Hello Beta from Alpha!');

      await inputB.fill('Hey Alpha, ready for a video check!');
      await pageB.getByRole('button', { name: 'Send message to verified partner' }).click();
      await expect(pageA.locator('.matchmaking-chat-log')).toContainText('Hey Alpha, ready for a video check!');

      // Start video call -> check responsive layout on pageA across all 4 viewports with active chat + call streams mounted
      await pageA.getByRole('button', { name: 'Start video call' }).click();
      await expect(pageB.locator('[data-call-status="INCOMING"]')).toBeVisible();
      await pageB.getByRole('button', { name: 'Accept incoming call' }).click();
      await expect(pageA.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await checkResponsiveLayout(pageA, [320, 375, 768, 1280], 'Matched active video call + chat');

      // Logout mid-call on Page A -> closes PC, ends tracks, closes peer match, clears call state
      await pageA.getByRole('button', { name: 'Sign out', exact: true }).click();
      await expect(pageA.getByRole('dialog', { name: 'Join chatZy' })).toBeVisible();
      await expect(pageB.locator('[data-screen="ended_idle"]')).toBeVisible({ timeout: 10_000 });
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);
      const cleanupA = await pageA.evaluate(() => {
        const t = window.__chatzyJourneyTelemetry;
        return {
          closedPcs: t.pcs.every(pc => pc.connectionState === 'closed'),
          endedTracks: t.localStreams.flatMap(s => s.getTracks()).every(tr => tr.readyState === 'ended')
        };
      });
      expect(cleanupA).toEqual({ closedPcs: true, endedTracks: true });

      // Sign Alpha back in -> pair again -> Block partner -> verify ephemeral chat wipes & BOTH A and B exclude each other in Discover
      await pageA.locator('#verificationCode').waitFor({ state: 'detached' }).catch(() => {});
      await pageA.locator('#displayName').fill('Journey Alpha');
      await pageA.locator('#collegeEmail').fill('alpha@college.test');
      await pageA.locator('.checkline input[type="checkbox"]').check();
      await pageA.getByRole('button', { name: /Send verification code/i }).click();
      await expect(pageA.locator('#verificationCode')).toBeVisible();
      const otpA2 = backend.getLatestOtp('alpha@college.test');
      expect(otpA2).toMatch(/^\d{6}$/);
      await pageA.locator('#verificationCode').fill(otpA2);
      await pageA.getByRole('button', { name: /Verify & continue/i }).click();
      await expect(pageA.locator('[data-screen="idle_none"]')).toBeVisible();

      await pageA.getByRole('button', { name: 'Start searching for a peer match' }).click();
      await pageB.getByRole('button', { name: 'Start searching for a peer match' }).click();
      await expect(pageA.locator('[data-screen="matched"]')).toBeVisible();
      await expect(pageB.locator('[data-screen="matched"]')).toBeVisible();

      await pageA.locator('.matchmaking-chat-input').fill('Ephemeral pre-block line');
      await pageA.getByRole('button', { name: 'Send message to verified partner' }).click();
      await expect(pageB.locator('.matchmaking-chat-log')).toContainText('Ephemeral pre-block line');

      await pageA.getByRole('button', { name: 'Block partner', exact: true }).click();
      await pageA.getByRole('button', { name: 'Confirm block', exact: true }).click();
      await expect(pageA.locator('[data-screen="ended_idle"]')).toBeVisible();
      await expect(pageB.locator('[data-screen="ended_idle"]')).toBeVisible();
      await expect(pageA.locator('.matchmaking-chat-log')).toHaveCount(0);
      await expect(pageB.locator('.matchmaking-chat-log')).toHaveCount(0);

      // Bidirectional block exclusion enforced in Discover for BOTH blocker (Alpha) and blocked (Beta)!
      await pageA.getByRole('button', { name: 'Discover', exact: true }).click();
      await pageA.getByRole('button', { name: 'Search directory', exact: true }).click();
      await expect(pageA.locator('[data-profile-section="discover"]')).toContainText(/No classmates match/i);

      await pageB.getByRole('button', { name: 'Discover', exact: true }).click();
      await pageB.getByRole('button', { name: 'Search directory', exact: true }).click();
      await expect(pageB.locator('[data-profile-section="discover"]')).toContainText(/No classmates match/i);

      expect(errorsA).toEqual([]);
      expect(errorsB).toEqual([]);
    } finally {
      await ctxA.close().catch(() => {});
      await ctxB.close().catch(() => {});
    }
  } finally {
    await mediaBrowser?.close().catch(() => {});
    await vite?.stop().catch(() => {});
    await backend.stop();
  }
});

test('Phase 4 deterministic fault E2E: live chat ACK timeout retry with same requestId, RATE_LIMIT_EXCEEDED error dismiss, and leave wipe', async ({ scene }) => {
  const { page, server } = scene;
  const matchId = await scene.match();
  let chatSends = 0;

  server.controls.onClientEvent = ({ socket, event, payload, ack }) => {
    if (event !== 'chat:send') return false;
    chatSends += 1;
    if (chatSends === 1) {
      return true; // Drop ACK for first attempt -> triggers 10s uncertain state + manual Retry send
    }
    if (chatSends === 2) {
      const msg = {
        messageId: randomUUID(),
        matchId,
        sender: 'self',
        text: payload.text,
        sentAt: Date.now()
      };
      socket.emit('chat:message', msg);
      ack(acknowledgement(payload.requestId, 'MESSAGE_SENT', { snapshot: server.controls.snapshot }));
      return true;
    }
    ack(acknowledgement(payload.requestId, 'RATE_LIMIT_EXCEEDED', {
      retryAfterMs: 3000,
      snapshot: server.controls.snapshot
    }));
    return true;
  };

  await page.clock.install();
  await page.locator('.matchmaking-chat-input').fill('Retryable campus hello');
  await page.getByRole('button', { name: 'Send message to verified partner' }).click();
  await expect.poll(() => scene.events('chat:send').length).toBe(1);

  await page.clock.fastForward(10_001);
  const retryBtn = page.getByRole('button', { name: 'Retry send', exact: true });
  await expect(retryBtn).toBeVisible();
  await expect(page.locator('.matchmaking-actions')).toContainText(/Leave match/i);

  await retryBtn.click();
  await expect.poll(() => scene.events('chat:send').length).toBe(2);
  expect(scene.events('chat:send')[1].payload).toEqual(scene.events('chat:send')[0].payload);
  await expect(page.locator('.matchmaking-chat-log')).toContainText('Retryable campus hello');

  // Server rate-limit rejection surfaces clear error & Dismiss clears it without adding duplicate bubble
  await page.locator('.matchmaking-chat-input').fill('Blocked by rate limit');
  await page.getByRole('button', { name: 'Send message to verified partner' }).click();
  await expect(page.locator('.matchmaking-chat-status')).toContainText(/retry later/i);
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(page.locator('.matchmaking-chat-status')).toHaveCount(0);

  // Leave match wipes chat log cleanly
  await page.getByRole('button', { name: /Leave current match/ }).click();
  await expect(page.locator('[data-screen="ended_idle"]')).toBeVisible();
  await expect(page.locator('.matchmaking-chat-log')).toHaveCount(0);
});

test('Step 1.44 E2E (6 breakpoints): mobile workspace hierarchy, 44px interest remove targets, isolated detail modal Tab trap & focus restore, and disabled tokens', async ({ browser }) => {
  const vitePort = await allocateFreePort('127.0.0.1');
  const viteOrigin = `http://127.0.0.1:${vitePort}`;
  const backend = await startJourneyBackend({
    enabled: false,
    collegeDomains: ['college.test', 'campus.edu'],
    webOrigins: [viteOrigin]
  });
  const vite = await startViteFrontend({ apiUrl: backend.baseUrl, port: vitePort });

  backend.db.data.users.set(fid(20), {
    id: fid(20),
    email: 'bob.remediation@college.test',
    display_name: 'Bob Remediation',
    college_domain: 'college.test',
    email_verified: 1,
    adult_attested: 1,
    status: 'active'
  });
  backend.profiles.set(fid(20), {
    user_id: fid(20),
    department: 'Human-Computer Interaction',
    graduation_year: 2027,
    bio: 'Keyboard navigation & inclusive design',
    interests_json: '["design","ai"]',
    visibility: 'all_colleges',
    show_graduation_year: 1,
    updated_at: 200
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  try {
    await page.goto(vite.url, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Start chatting/i }).click();
    const email = 'alice.remediation@college.test';
    await page.locator('#displayName').fill('Alice Remediation');
    await page.locator('#collegeEmail').fill(email);
    await page.locator('.checkline input[type="checkbox"]').check();
    await page.getByRole('button', { name: /Send verification code/i }).click();
    await expect(page.locator('#verificationCode')).toBeVisible();
    const otp = backend.getLatestOtp(email);
    await page.locator('#verificationCode').fill(otp);
    await page.getByRole('button', { name: /Verify & continue/i }).click();
    await expect(page.locator('[data-profile-section="discover"]')).toBeVisible();

    // 1. Verify workspace layout hierarchy across all 6 required widths: 320, 375, 768, 860, 1024, 1280
    for (const width of [320, 375, 768, 860, 1024, 1280]) {
      await page.setViewportSize({ width, height: 820 });
      const metrics = await page.evaluate(() => {
        const nav = document.querySelector('.workspace-nav-shell')?.getBoundingClientRect();
        const primary = document.querySelector('#workspace-main')?.getBoundingClientRect();
        const account = document.querySelector('.matchmaking-account-card')?.getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          nav,
          primary,
          account
        };
      });
      expect(metrics.overflow, `Overflow at ${width}px`).toBe(false);
      if (width <= 860) {
        expect(metrics.nav.bottom, `Nav above primary at ${width}px`).toBeLessThanOrEqual(metrics.primary.top + 2);
        expect(metrics.primary.bottom, `Primary above account card at ${width}px`).toBeLessThanOrEqual(metrics.account.top + 2);
      } else {
        expect(metrics.nav.bottom, `Nav above account card on desktop ${width}px`).toBeLessThanOrEqual(metrics.account.top + 2);
        expect(metrics.nav.right, `Sidebar nav left of primary at ${width}px`).toBeLessThanOrEqual(metrics.primary.left + 2);
        expect(metrics.account.right, `Account card left of primary at ${width}px`).toBeLessThanOrEqual(metrics.primary.left + 2);
      }
    }

    // 2. Profile Detail Modal keeps Tab/Shift+Tab inside .profile-detail-dialog (never .overlay-backdrop) and restores focus
    await page.setViewportSize({ width: 1280, height: 820 });
    const viewProfileBtn = page.getByRole('button', { name: /View profile for Bob Remediation/i });
    await viewProfileBtn.focus();
    await viewProfileBtn.click();
    await expect(page.locator('.profile-detail-dialog')).toBeVisible();

    for (const key of ['Tab', 'Tab', 'Shift+Tab', 'Shift+Tab']) {
      await page.keyboard.press(key);
      const focusState = await page.evaluate(() => {
        const active = document.activeElement;
        const dlg = document.querySelector('.profile-detail-dialog');
        return {
          inDialog: Boolean(dlg && active && dlg.contains(active)),
          isBackdrop: Boolean(active?.classList?.contains('overlay-backdrop'))
        };
      });
      expect(focusState).toEqual({ inDialog: true, isBackdrop: false });
    }
    await page.keyboard.press('Escape');
    await expect(page.locator('.profile-detail-dialog')).toHaveCount(0);
    await expect(viewProfileBtn).toBeFocused();

    // 3. Mobile 375px My Profile: >=44x44 non-overlapping interest remove buttons + crisp disabled suggested tokens at max 6 tags
    await page.setViewportSize({ width: 375, height: 812 });
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    for (const tag of ['coding', 'ai', 'design', 'research', 'startups', 'music']) {
      await page.getByRole('button', { name: `+ ${tag}`, exact: true }).click();
    }
    const chipAudit = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('.profile-interest-chip--editable button')];
      const rects = btns.map(b => b.getBoundingClientRect());
      let overlaps = 0;
      for (let a = 0; a < rects.length; a += 1) {
        for (let b = a + 1; b < rects.length; b += 1) {
          if (Math.min(rects[a].right, rects[b].right) - Math.max(rects[a].left, rects[b].left) > 1
            && Math.min(rects[a].bottom, rects[b].bottom) - Math.max(rects[a].top, rects[b].top) > 1) {
            overlaps += 1;
          }
        }
      }
      const disabledBtn = document.querySelector('.profile-suggested-btn:disabled');
      return {
        count: rects.length,
        minW: Math.min(...rects.map(r => r.width)),
        minH: Math.min(...rects.map(r => r.height)),
        overlaps,
        disabledOpacity: disabledBtn ? getComputedStyle(disabledBtn).opacity : null,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
      };
    });
    expect(chipAudit.count).toBe(6);
    expect(chipAudit.minW).toBeGreaterThanOrEqual(43.5);
    expect(chipAudit.minH).toBeGreaterThanOrEqual(43.5);
    expect(chipAudit.overlaps).toBe(0);
    expect(chipAudit.disabledOpacity).toBe('1');
    expect(chipAudit.overflow).toBe(false);
    expect(pageErrors).toEqual([]);
  } finally {
    await context.close().catch(() => {});
    await vite.stop();
    await backend.stop();
  }
});

test('Step 1.44 E2E: CallPanel announces incoming call arrival via discrete role=status live region without duplicate ring chatter', async ({ scene }) => {
  const { page, server } = scene;
  const matchId = await scene.match();
  const callId = randomUUID();
  const liveStatus = page.locator('[data-call-status] p.matchmaking-sr-only[role="status"]');
  await expect(liveStatus).toHaveText('');

  server.io.emit('call:incoming', {
    callId,
    matchId,
    mediaType: 'audio'
  });
  await expect(page.locator('[data-call-status="INCOMING"]')).toBeVisible();
  await expect(liveStatus).toHaveText('Incoming audio call from partner.');

  // Unrelated render (incoming chat message) does not alter or re-chatter the incoming-call live string
  server.io.emit('chat:message', outbound('chat:message', {
    messageId: randomUUID(),
    matchId,
    sender: 'partner',
    text: 'Unrelated render test',
    sentAt: Date.now()
  }));
  await expect(page.locator('.matchmaking-chat-log')).toContainText('Unrelated render test');
  await expect(liveStatus).toHaveText('Incoming audio call from partner.');

  server.io.emit('call:ended', {
    callId,
    matchId,
    reason: 'cancel'
  });
  await expect(page.locator('[data-call-status="ENDED"]')).toBeVisible();
  await expect(liveStatus).toHaveText('');
});

test('Step 1.46 E2E (enabled + disabled): returning sign-in vs registration, profile error isolation, unsaved modal, mobile topbar 320-860px, and admin moderation keyboard confirmation', async ({ browser }) => {
  const vitePort = await allocateFreePort('127.0.0.1');
  const viteOrigin = `http://127.0.0.1:${vitePort}`;
  const backend = await startJourneyBackend({
    enabled: true,
    collegeDomains: ['college.test'],
    webOrigins: [viteOrigin]
  });
  const vite = await startViteFrontend({ apiUrl: backend.baseUrl, port: vitePort });

  // Seed a realistic moderation match + OPEN report in backend mock store for Admin user fid(3).
  const matchId = fid(9501);
  const reportId = fid(9601);
  backend.db.data.matches.set(matchId, {
    id: matchId,
    creation_key: fid(9502),
    deployment_id: fid(50),
    server_epoch: fid(51),
    user_a_id: fid(1),
    user_b_id: fid(2),
    status: 'ENDED',
    publication_state: 'PUBLISHED',
    created_at: Date.now() - 300_000,
    started_at: Date.now() - 290_000,
    ended_at: Date.now() - 60_000,
    end_reason: 'left'
  });
  backend.db.data.reports.set(reportId, {
    id: reportId,
    match_id: matchId,
    reporter_id: fid(1),
    subject_id: fid(2),
    category: 'harassment',
    status: 'OPEN',
    created_at: Date.now() - 50_000,
    reviewed_at: null,
    reviewed_by: null,
    resolution: null,
    review_version: 0,
    last_review_key: null
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  let adminContext = null;
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  try {
    // 1. New student registration -> create profile bio -> verify Returning student email-only login preserves DB name
    await page.goto(vite.url, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Start chatting/i }).click();
    await expect(page.getByRole('tab', { name: 'New student' })).toHaveAttribute('aria-selected', 'true');
    const studentEmail = 'returning.journey@college.test';
    await page.locator('#displayName').fill('Original Campus Name');
    await page.locator('#collegeEmail').fill(studentEmail);
    await page.locator('.checkline input[type="checkbox"]').check();
    await page.getByRole('button', { name: /Send verification code/i }).click();
    const regOtp = backend.getLatestOtp(studentEmail);
    await page.locator('#verificationCode').fill(regOtp);
    await page.getByRole('button', { name: /Verify & continue/i }).click();
    await expect(page.locator('.matchmaking-account-card')).toContainText('Original Campus Name');

    // Navigate to My Profile and save initial bio before signing out
    await page.getByRole('button', { name: 'My Profile', exact: true }).click();
    await page.getByLabel(/Short campus intro/i).fill('Saved research bio');
    await page.getByRole('button', { name: 'Save profile', exact: true }).click();
    await expect(page.getByText(/Profile saved\./)).toBeVisible();

    await page.getByRole('button', { name: /Sign out/i }).click();
    await expect(page.getByRole('dialog', { name: 'Join chatZy' })).toBeVisible();

    // Switch to Returning student tab -> no #displayName or age checkbox -> email-only OTP restores Original Campus Name!
    const returningTab = page.getByRole('tab', { name: 'Returning student' });
    await returningTab.click();
    await expect(page.locator('#displayName')).toHaveCount(0);
    await expect(page.locator('.checkline input[type="checkbox"]')).toHaveCount(0);
    await expect(returningTab).toBeFocused();
    await page.locator('#collegeEmail').fill(studentEmail);

    const signInReqP = page.waitForResponse(r => r.url().endsWith('/api/auth/request-otp') && r.request().method() === 'POST');
    await page.getByRole('button', { name: /Send sign-in code/i }).click();
    const signInReq = await signInReqP;
    expect(signInReq.request().postDataJSON()).toEqual({ email: studentEmail, mode: 'signin' });

    const signInOtp = backend.getLatestOtp(studentEmail);
    expect(signInOtp).toMatch(/^\d{6}$/);
    await page.locator('#verificationCode').fill(signInOtp);
    await page.getByRole('button', { name: /Verify & continue/i }).click();
    await expect(page.locator('.matchmaking-account-card')).toContainText('Original Campus Name');

    // 2. Profile validation error isolation (My Profile error does NOT bleed into Privacy)
    await page.getByRole('button', { name: 'My Profile', exact: true }).click();
    await page.locator('input[placeholder*="robotics"]').fill('x');
    await page.getByRole('button', { name: 'Add tag', exact: true }).click();
    await expect(page.locator('.profile-form [role="alert"]')).toContainText(/2-24 letters or numbers/i);

    await page.getByRole('button', { name: 'Settings / Privacy', exact: true }).click();
    await expect(page.locator('[data-profile-section="privacy"]')).toBeVisible();
    await expect(page.locator('.profile-form [role="alert"]')).toHaveCount(0);

    // 3. Unsaved profile changes warning -> Keep editing preserves typed bio; Discard changes restores saved DB bio
    await page.getByRole('button', { name: 'My Profile', exact: true }).click();
    const bioField = page.getByLabel(/Short campus intro/i);
    await bioField.fill('Unsaved edited draft bio');
    await expect(page.locator('.profile-dirty-banner')).toContainText(/unsaved changes/i);

    await page.getByRole('button', { name: /Chats/i }).click();
    const dirtyModal = page.getByRole('dialog', { name: 'Unsaved profile changes' });
    await expect(dirtyModal).toBeVisible();
    await expect(dirtyModal.getByRole('button', { name: 'Keep editing', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dirtyModal).toHaveCount(0);
    await expect(page.locator('[data-profile-section="profile"]')).toBeVisible();
    await expect(bioField).toHaveValue('Unsaved edited draft bio');

    await page.getByRole('button', { name: /Chats/i }).click();
    await expect(dirtyModal).toBeVisible();
    await dirtyModal.getByRole('button', { name: 'Discard changes' }).click();
    await expect(page.locator('[data-screen="idle_none"]')).toBeVisible();

    await page.getByRole('button', { name: 'My Profile', exact: true }).click();
    await expect(page.getByLabel(/Short campus intro/i)).toHaveValue('Saved research bio');

    // 4. Mobile workspace controls across 320, 375, 768, 860px (topbar identity, status, >=44px Sign out, single visible Sign out)
    for (const width of [320, 375, 768, 860]) {
      await page.setViewportSize({ width, height: 812 });
      await expect(page.locator('.topbar-mobile-session')).toBeVisible();
      const topbarMetrics = await page.evaluate(() => {
        const sessionBar = document.querySelector('.topbar-mobile-session');
        const signOutBtns = [...document.querySelectorAll('button')].filter(b => /sign out/i.test(b.textContent || '') && b.offsetParent !== null);
        const topSignOut = document.querySelector('.topbar-signout-btn')?.getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          barText: sessionBar?.innerText?.trim() || '',
          barTop: topSignOut ? Math.round(topSignOut.top) : -1,
          signOutHeight: topSignOut ? Math.round(topSignOut.height) : 0,
          visibleSignOutCount: signOutBtns.length
        };
      });
      expect(topbarMetrics.overflow, `Mobile topbar overflow at ${width}px`).toBe(false);
      expect(topbarMetrics.barText).toContain('Original Campus Name');
      expect(topbarMetrics.visibleSignOutCount, `Single accessible Sign out at ${width}px`).toBe(1);
      expect(topbarMetrics.barTop).toBeLessThan(180);
      expect(topbarMetrics.signOutHeight).toBeGreaterThanOrEqual(44);
    }

    // Also verify mobile Sign out works cleanly
    await page.setViewportSize({ width: 375, height: 812 });
    await page.getByRole('button', { name: /Sign out/i }).click();
    await expect(page.getByRole('dialog', { name: 'Join chatZy' })).toBeVisible();

    // 5. Admin moderation confirmation UI, DOM order, Tab/Shift+Tab, Escape focus restoration, and action review
    adminContext = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const adminPage = await adminContext.newPage();
    adminPage.on('pageerror', err => pageErrors.push(err.message));
    const adminCookie = backend.issueSessionCookie(3, 1003);
    await adminContext.addCookies([{
      name: 'chatzy_session',
      value: adminCookie.cookieValue,
      url: backend.baseUrl,
      httpOnly: true,
      sameSite: 'Lax'
    }]);
    await adminPage.goto(`${vite.url}/#moderation`, { waitUntil: 'networkidle' });
    await expect(adminPage.locator('.admin-report-row')).toHaveCount(1);

    const suspendBtn = adminPage.getByRole('button', { name: 'Resolve · Suspend account', exact: true });
    await suspendBtn.focus();
    await suspendBtn.click();

    const confirmBox = adminPage.locator('.admin-confirm-box');
    await expect(confirmBox).toBeVisible();
    await expect(confirmBox.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await adminPage.keyboard.press('Tab');
    await expect(confirmBox.getByRole('button', { name: 'Confirm Resolve · Suspend account', exact: true })).toBeFocused();
    await adminPage.keyboard.press('Shift+Tab');
    await expect(confirmBox.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();

    await adminPage.keyboard.press('Escape');
    await expect(confirmBox).toHaveCount(0);
    await expect(suspendBtn).toBeFocused();

    // Resolve · No action submits real POST review cleanly
    await adminPage.getByRole('button', { name: 'Resolve · No action', exact: true }).click();
    await expect(confirmBox).toBeVisible();
    await confirmBox.getByRole('button', { name: 'Confirm Resolve · No action', exact: true }).click();
    await expect(adminPage.locator('.admin-detail-pane')).toContainText(/New status: RESOLVED/i);

    expect(pageErrors).toEqual([]);
  } finally {
    await adminContext?.close().catch(() => {});
    await context.close().catch(() => {});
    await vite.stop();
    await backend.stop();
  }
});

test('Step 1.46 E2E (MATCHED UX): smart chat auto-scroll, reading older messages with Jump pill, mobile layout, and duplicate report prevention', async ({ scene }) => {
  const { page, server } = scene;
  const matchId = await scene.match();

  // Emit 10 messages -> verify auto-scroll pins cleanly to bottom at desktop 1280px AND mobile 375px
  for (let i = 1; i <= 10; i += 1) {
    server.io.emit('chat:message', outbound('chat:message', {
      messageId: randomUUID(),
      matchId,
      sender: i % 2 === 0 ? 'self' : 'partner',
      text: `Message #${i}: checking smart auto-scroll pinning.`,
      sentAt: Date.now()
    }));
  }
  await expect(page.locator('.matchmaking-chat-log')).toContainText('Message #10:');

  const desktopScroll = await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    return {
      maxScroll: log.scrollHeight - log.clientHeight,
      scrollTop: Math.round(log.scrollTop),
      pinned: Math.abs((log.scrollHeight - log.clientHeight) - log.scrollTop) <= 8
    };
  });
  expect(desktopScroll.maxScroll).toBeGreaterThan(200);
  expect(desktopScroll.pinned).toBe(true);

  // Scroll UP intentionally to read Message #1 -> incoming partner message #11 must NOT yank scrollTop!
  await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    log.scrollTop = 0;
    log.dispatchEvent(new Event('scroll'));
  });
  server.io.emit('chat:message', outbound('chat:message', {
    messageId: randomUUID(),
    matchId,
    sender: 'partner',
    text: 'Message #11: arrived while reading earlier history.',
    sentAt: Date.now()
  }));

  const jumpBtn = page.getByRole('button', { name: /Jump to latest \(1 new\)/i });
  await expect(jumpBtn).toBeVisible();
  const heldAtTop = await page.evaluate(() => document.querySelector('.matchmaking-chat-log').scrollTop);
  expect(heldAtTop).toBeLessThan(10);

  // Clicking Jump to latest pins back to Message #11 cleanly
  await jumpBtn.click();
  await expect(jumpBtn).toHaveCount(0);
  const jumpedState = await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    return Math.abs((log.scrollHeight - log.clientHeight) - log.scrollTop) <= 8;
  });
  expect(jumpedState).toBe(true);

  // Sending own message while scrolled up also brings user cleanly back to latest
  await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    log.scrollTop = 0;
    log.dispatchEvent(new Event('scroll'));
  });
  server.controls.onClientEvent = ({ socket, event, payload, ack }) => {
    if (event !== 'chat:send') return false;
    socket.emit('chat:message', outbound('chat:message', {
      messageId: randomUUID(),
      matchId,
      sender: 'self',
      text: payload.text,
      sentAt: Date.now()
    }));
    ack(acknowledgement(payload.requestId, 'MESSAGE_SENT', { snapshot: server.controls.snapshot }));
    return true;
  };
  await page.locator('.matchmaking-chat-input').fill('Message #12: self send snaps to bottom');
  await page.getByRole('button', { name: 'Send message to verified partner' }).click();
  await expect(page.locator('.matchmaking-chat-log')).toContainText('Message #12:');
  const selfPin = await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    return Math.abs((log.scrollHeight - log.clientHeight) - log.scrollTop) <= 8;
  });
  expect(selfPin).toBe(true);

  // Mobile 375x812 MATCHED layout check: chat appears comfortably above idle CallPanel without overflow
  await page.setViewportSize({ width: 375, height: 812 });
  const mobileMatchMetrics = await page.evaluate(() => {
    const chatRect = document.querySelector('.matchmaking-chat')?.getBoundingClientRect();
    const callRect = document.querySelector('.matchmaking-call')?.getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      chatTop: chatRect ? Math.round(chatRect.top) : 9999,
      callTop: callRect ? Math.round(callRect.top) : 0
    };
  });
  expect(mobileMatchMetrics.overflow).toBe(false);
  expect(mobileMatchMetrics.chatTop).toBeLessThan(mobileMatchMetrics.callTop);
  expect(mobileMatchMetrics.chatTop).toBeLessThan(550);

  // Duplicate report prevention: submitting Report partner shows single confirmation alert, disables Partner reported button, keeps Block enabled
  await page.getByRole('button', { name: 'Report partner', exact: true }).click();
  await page.locator('input[type="radio"][value="spam"]').check();
  await page.getByRole('button', { name: 'Submit report', exact: true }).click();
  await expect(page.locator('.matchmaking-safety')).toContainText('Report submitted for restricted human review.');
  await expect(page.locator('.matchmaking-safety-flags')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Partner reported', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Block partner', exact: true })).toBeEnabled();
});

test('Step 1.48 E2E (Auth keyboard, Profile dirty interestInput & SignOut, Admin outcome focus, Responsive 320-1280px)', async ({ browser }) => {
  const vitePort = await allocateFreePort('127.0.0.1');
  const viteOrigin = `http://127.0.0.1:${vitePort}`;
  const backend = await startJourneyBackend({
    enabled: true,
    collegeDomains: ['college.test'],
    webOrigins: [viteOrigin]
  });
  const vite = await startViteFrontend({ apiUrl: backend.baseUrl, port: vitePort });

  const matchId = fid(9701);
  const reportId = fid(9801);
  backend.db.data.matches.set(matchId, {
    id: matchId,
    creation_key: fid(9702),
    deployment_id: fid(50),
    server_epoch: fid(51),
    user_a_id: fid(1),
    user_b_id: fid(2),
    status: 'ENDED',
    publication_state: 'PUBLISHED',
    created_at: Date.now() - 300_000,
    started_at: Date.now() - 290_000,
    ended_at: Date.now() - 60_000,
    end_reason: 'left'
  });
  backend.db.data.reports.set(reportId, {
    id: reportId,
    match_id: matchId,
    reporter_id: fid(1),
    subject_id: fid(2),
    category: 'spam',
    status: 'OPEN',
    created_at: Date.now() - 50_000,
    reviewed_at: null,
    reviewed_by: null,
    resolution: null,
    review_version: 0,
    last_review_key: null
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  let adminContext = null;
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  try {
    await page.goto(vite.url, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Start chatting/i }).click();

    // 1. REG-P2-3: ArrowRight/ArrowLeft/Enter/Space keep focus cleanly inside tablist without yanking into #collegeEmail
    const newTab = page.getByRole('tab', { name: 'New student' });
    const returningTab = page.getByRole('tab', { name: 'Returning student' });
    await newTab.focus();
    await page.keyboard.press('ArrowRight');
    await expect(returningTab).toHaveAttribute('aria-selected', 'true');
    await expect(returningTab).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(newTab).toHaveAttribute('aria-selected', 'true');
    await expect(newTab).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect(returningTab).toHaveAttribute('aria-selected', 'true');
    await expect(returningTab).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Space');
    await expect(newTab).toHaveAttribute('aria-selected', 'true');
    await expect(newTab).toBeFocused();

    // 2. Register, save profile, sign out -> REG-P3-2 verifies reopened modal has cleared inputs
    const email = 'step148.student@college.test';
    await page.locator('#displayName').fill('Step148 Student');
    await page.locator('#collegeEmail').fill(email);
    await page.locator('.checkline input[type="checkbox"]').check();
    await page.getByRole('button', { name: /Send verification code/i }).click();
    await page.locator('#verificationCode').fill(backend.getLatestOtp(email));
    await page.getByRole('button', { name: /Verify & continue/i }).click();
    await expect(page.locator('.matchmaking-account-card')).toContainText('Step148 Student');

    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Join chatZy' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'New student' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#displayName')).toHaveValue('');
    await expect(page.locator('#collegeEmail')).toHaveValue('');
    await expect(page.locator('.checkline input[type="checkbox"]')).not.toBeChecked();

    // Sign back in cleanly via Returning student email-only flow
    await page.getByRole('tab', { name: 'Returning student' }).click();
    await page.locator('#collegeEmail').fill(email);
    await page.getByRole('button', { name: /Send sign-in code/i }).click();
    await page.locator('#verificationCode').fill(backend.getLatestOtp(email));
    await page.getByRole('button', { name: /Verify & continue/i }).click();
    await expect(page.locator('.matchmaking-account-card')).toContainText('Step148 Student');

    // 3. REG-P2-2 & REG-P3-2: Empty/whitespace tag is NOT dirty; pending tag stays dirty across Privacy, Chats, Sign out, Escape, Discard, beforeunload
    await page.getByRole('button', { name: 'My Profile', exact: true }).click();
    const interestBox = page.getByPlaceholder(/Add a campus interest/i);
    await interestBox.fill('   ');
    await expect(page.locator('.profile-dirty-banner')).toHaveCount(0);
    await page.getByRole('button', { name: /Chats/i }).click();
    await expect(page.getByRole('dialog', { name: 'Unsaved profile changes' })).toHaveCount(0);

    await page.getByRole('button', { name: 'My Profile', exact: true }).click();
    await interestBox.fill('robotics');
    await expect(page.locator('.profile-dirty-banner')).toBeVisible();
    await page.getByRole('button', { name: 'Settings / Privacy', exact: true }).click();
    await expect(page.locator('.profile-dirty-banner')).toBeVisible();

    await page.getByRole('button', { name: /Chats/i }).click();
    const dirtyModal = page.getByRole('dialog', { name: 'Unsaved profile changes' });
    await expect(dirtyModal).toBeVisible();
    await dirtyModal.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await page.getByRole('button', { name: 'My Profile', exact: true }).click();
    await expect(interestBox).toHaveValue('robotics');

    // Check beforeunload calls preventDefault while pending tag dirty
    const beforeUnloadBlocked = await page.evaluate(() => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(beforeUnloadBlocked).toBe(true);

    // Discard restores clean baseline and removes beforeunload guard
    await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
    await expect(interestBox).toHaveValue('');
    await expect(page.locator('.profile-dirty-banner')).toHaveCount(0);
    const beforeUnloadAfterDiscard = await page.evaluate(() => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(beforeUnloadAfterDiscard).toBe(false);

    // Dirty Sign-out opens explicit confirmation, Escape stays signed in, "Sign out & discard" signs out cleanly
    await interestBox.fill('quantum');
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(dirtyModal).toContainText('Sign out with unsaved profile changes?');
    await page.keyboard.press('Escape');
    await expect(dirtyModal).toHaveCount(0);
    await expect(page.locator('[data-profile-section="profile"]')).toBeVisible();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await dirtyModal.getByRole('button', { name: 'Sign out & discard', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Join chatZy' })).toBeVisible();

    // 4. REG-P3-1 + Responsive 320-1280px Admin Moderation outcome focus restoration
    adminContext = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const adminPage = await adminContext.newPage();
    adminPage.on('pageerror', err => pageErrors.push(err.message));
    const adminCookie = backend.issueSessionCookie(3, 1003);
    await adminContext.addCookies([{
      name: 'chatzy_session',
      value: adminCookie.cookieValue,
      url: backend.baseUrl,
      httpOnly: true,
      sameSite: 'Lax'
    }]);
    await adminPage.goto(`${vite.url}/#moderation`, { waitUntil: 'networkidle' });
    await expect(adminPage.locator('.admin-report-row')).toHaveCount(1);

    for (const width of [320, 375, 768, 860, 1024, 1280]) {
      await adminPage.setViewportSize({ width, height: 812 });
      if (width <= 860) await expect(adminPage.locator('.topbar-mobile-session')).toBeVisible();
      const metrics = await adminPage.evaluate(() => ({
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        visibleSignOutCount: [...document.querySelectorAll('button')].filter(b => /sign out/i.test(b.textContent || '') && b.offsetParent !== null).length
      }));
      expect(metrics.overflow, `Admin overflow at ${width}px`).toBe(false);
      expect(metrics.visibleSignOutCount, `Single Sign out at ${width}px`).toBe(1);
    }

    await adminPage.setViewportSize({ width: 1280, height: 860 });
    await adminPage.getByRole('button', { name: 'Resolve · No action', exact: true }).click();
    await adminPage.getByRole('button', { name: 'Confirm Resolve · No action', exact: true }).click();
    await expect(adminPage.locator('.admin-detail-pane')).toContainText(/New status: RESOLVED/i);
    const activeAfterConfirm = await adminPage.evaluate(() => ({
      tag: document.activeElement?.tagName,
      isButton: document.activeElement?.tagName === 'BUTTON'
    }));
    expect(activeAfterConfirm.tag).not.toBe('BODY');
    expect(activeAfterConfirm.isButton).toBe(true);

    expect(pageErrors).toEqual([]);
  } finally {
    await adminContext?.close().catch(() => {});
    await context.close().catch(() => {});
    await vite.stop();
    await backend.stop();
  }
});

test('Step 1.48 E2E (Call transitions chat scroll persistence, reflow, and reduced-motion)', async ({ scene }) => {
  const { page, server } = scene;
  await page.addInitScript(() => {
    function createSyntheticStream({ video = false } = {}) {
      const stream = new MediaStream();
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          const osc = ctx.createOscillator();
          const dst = ctx.createMediaStreamDestination();
          osc.frequency.value = 440;
          osc.connect(dst);
          osc.start();
          for (const tr of dst.stream.getAudioTracks()) stream.addTrack(tr);
        }
      } catch { /* noop */ }
      if (video) {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 32;
          canvas.height = 32;
          const g = canvas.getContext('2d');
          if (g) {
            g.fillStyle = '#0d9488';
            g.fillRect(0, 0, 32, 32);
          }
          const cap = canvas.captureStream(1);
          for (const tr of cap.getVideoTracks()) stream.addTrack(tr);
        } catch { /* noop */ }
      }
      return stream;
    }

    if (!navigator.mediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', { value: {}, configurable: true });
    }
    navigator.mediaDevices.getUserMedia = async constraints => (
      createSyntheticStream({ video: Boolean(constraints?.video) })
    );

    let peerPc = null;
    let peerCandidates = [];
    window.__step148WebRtc = {
      async createOffer({ video = false } = {}) {
        if (peerPc) { try { peerPc.close(); } catch { /* noop */ } }
        peerCandidates = [];
        peerPc = new RTCPeerConnection({ iceServers: [] });
        peerPc.onicecandidate = evt => {
          if (evt.candidate && evt.candidate.candidate) {
            peerCandidates.push({
              candidate: evt.candidate.candidate,
              sdpMid: evt.candidate.sdpMid ?? null,
              sdpMLineIndex: evt.candidate.sdpMLineIndex ?? null
            });
          }
        };
        const stream = createSyntheticStream({ video });
        for (const tr of stream.getTracks()) peerPc.addTrack(tr, stream);
        const offer = await peerPc.createOffer();
        await peerPc.setLocalDescription(offer);
        await new Promise(resolve => {
          if (peerPc.iceGatheringState === 'complete') return resolve();
          const timer = setTimeout(resolve, 250);
          peerPc.onicegatheringstatechange = () => {
            if (peerPc.iceGatheringState === 'complete') {
              clearTimeout(timer);
              resolve();
            }
          };
        });
        return {
          sdp: { type: peerPc.localDescription.type, sdp: peerPc.localDescription.sdp },
          candidates: peerCandidates
        };
      },
      async answerOffer(offerSdp, { video = false } = {}) {
        if (peerPc) { try { peerPc.close(); } catch { /* noop */ } }
        peerCandidates = [];
        peerPc = new RTCPeerConnection({ iceServers: [] });
        peerPc.onicecandidate = evt => {
          if (evt.candidate && evt.candidate.candidate) {
            peerCandidates.push({
              candidate: evt.candidate.candidate,
              sdpMid: evt.candidate.sdpMid ?? null,
              sdpMLineIndex: evt.candidate.sdpMLineIndex ?? null
            });
          }
        };
        const stream = createSyntheticStream({ video });
        for (const tr of stream.getTracks()) peerPc.addTrack(tr, stream);
        await peerPc.setRemoteDescription(offerSdp);
        const answer = await peerPc.createAnswer();
        await peerPc.setLocalDescription(answer);
        await new Promise(resolve => {
          if (peerPc.iceGatheringState === 'complete') return resolve();
          const timer = setTimeout(resolve, 250);
          peerPc.onicegatheringstatechange = () => {
            if (peerPc.iceGatheringState === 'complete') {
              clearTimeout(timer);
              resolve();
            }
          };
        });
        return {
          sdp: { type: peerPc.localDescription.type, sdp: peerPc.localDescription.sdp },
          candidates: peerCandidates
        };
      },
      async applyAnswer(answerSdp) {
        if (peerPc) await peerPc.setRemoteDescription(answerSdp);
      },
      async addIce(cand) {
        if (peerPc && cand) {
          try { await peerPc.addIceCandidate(cand); } catch { /* noop */ }
        }
      },
      close() {
        if (peerPc) { try { peerPc.close(); } catch { /* noop */ } peerPc = null; }
        peerCandidates = [];
      }
    };
  });

  const matchId = await scene.match();
  const callEvents = [];
  const attachedSockets = new WeakSet();
  let outgoingCallId = null;

  const attachCallHandlers = sock => {
    if (!sock || attachedSockets.has(sock)) return;
    attachedSockets.add(sock);
    const callAckCodes = {
      'call:invite': 'CALL_INVITED',
      'call:accept': 'CALL_ACCEPTED',
      'call:reject': 'CALL_REJECTED',
      'call:offer': 'CALL_SIGNAL_RELAYED',
      'call:answer': 'CALL_SIGNAL_RELAYED',
      'call:ice': 'CALL_SIGNAL_RELAYED',
      'call:end': 'CALL_ENDED'
    };
    for (const callEv of ['call:invite', 'call:accept', 'call:reject', 'call:offer', 'call:answer', 'call:ice', 'call:end']) {
      sock.on(callEv, (payload, ack) => {
        callEvents.push({ event: callEv, payload });
        if (callEv === 'call:invite') outgoingCallId = payload?.callId ?? outgoingCallId;
        ack?.({
          callId: payload?.callId ?? null,
          ok: true,
          code: callAckCodes[callEv],
          message: 'OK',
          retryAfterMs: null
        });
        if (callEv === 'call:end' && payload?.callId) {
          const endReason = payload?.reason === 'cancel' ? 'cancel' : 'hangup';
          server.io.emit('call:ended', { callId: payload.callId, matchId, reason: endReason });
        }
      });
    }
  };
  for (const sock of server.io.sockets.sockets.values()) attachCallHandlers(sock);
  server.io.on('connection', attachCallHandlers);

  server.controls.onClientEvent = ({ event, payload, ack }) => {
    if (event === 'chat:send') {
      server.io.emit('chat:message', outbound('chat:message', {
        messageId: randomUUID(),
        matchId,
        sender: 'self',
        text: payload.text,
        sentAt: Date.now()
      }));
      ack(acknowledgement(payload.requestId, 'MESSAGE_SENT', { snapshot: server.controls.snapshot }));
      return true;
    }
    return false;
  };

  for (let i = 1; i <= 14; i += 1) {
    server.io.emit('chat:message', outbound('chat:message', {
      messageId: randomUUID(),
      matchId,
      sender: i % 2 === 0 ? 'self' : 'partner',
      text: `Message #${i}: verifying scroll persistence across call transitions and viewport reflows.`,
      sentAt: Date.now()
    }));
  }
  await expect(page.locator('.matchmaking-chat-log')).toContainText('Message #14:');

  // Pin initial DOM identity + pinned scrollTop
  const beforeCall = await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    window.__step148ChatLog = log;
    return {
      maxScroll: Math.round(log.scrollHeight - log.clientHeight),
      scrollTop: Math.round(log.scrollTop)
    };
  });
  expect(beforeCall.maxScroll).toBeGreaterThan(80);
  expect(Math.abs(beforeCall.maxScroll - beforeCall.scrollTop)).toBeLessThanOrEqual(8);

  // 1. Incoming video call elevates CallPanel WITHOUT remounting chat or resetting pinned scrollTop
  const rejectedCallId = randomUUID();
  server.io.emit('call:incoming', { callId: rejectedCallId, matchId, mediaType: 'video' });
  await expect(page.getByRole('button', { name: 'Accept incoming call' })).toBeVisible();

  const duringIncoming = await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    const chatRect = document.querySelector('.matchmaking-chat').getBoundingClientRect();
    const callRect = document.querySelector('.matchmaking-call').getBoundingClientRect();
    return {
      sameNode: log === window.__step148ChatLog,
      scrollTop: Math.round(log.scrollTop),
      maxScroll: Math.round(log.scrollHeight - log.clientHeight),
      chatTop: Math.round(chatRect.top),
      callTop: Math.round(callRect.top)
    };
  });
  expect(duringIncoming.sameNode).toBe(true);
  expect(duringIncoming.callTop).toBeLessThan(duringIncoming.chatTop);
  expect(Math.abs(duringIncoming.maxScroll - duringIncoming.scrollTop)).toBeLessThanOrEqual(8);

  // Reject incoming call -> ENDED keeps same chat DOM + pinned scroll; Dismiss returns chat above CallPanel cleanly
  await page.getByRole('button', { name: 'Decline incoming call' }).click();
  await expect(page.locator('[data-call-status="ENDED"]')).toBeVisible();
  expect(await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    return {
      sameNode: log === window.__step148ChatLog,
      nearBottom: Math.abs((log.scrollHeight - log.clientHeight) - log.scrollTop) <= 8
    };
  })).toEqual({ sameNode: true, nearBottom: true });

  await page.getByRole('button', { name: 'Dismiss call notice' }).click();
  await expect(page.locator('[data-call-status="IDLE"]')).toBeVisible();

  // 2. Scroll UP intentionally to read older messages -> accepted incoming video call (INCOMING -> CONNECTING -> CONNECTED -> ENDED -> IDLE) preserves scrollTop
  await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    log.scrollTop = 90;
    log.dispatchEvent(new Event('scroll'));
  });
  const olderTargetTop = await page.evaluate(() => Math.round(document.querySelector('.matchmaking-chat-log').scrollTop));
  expect(olderTargetTop).toBeGreaterThanOrEqual(85);

  const acceptedCallId = randomUUID();
  const baseAcceptCount = callEvents.filter(e => e.event === 'call:accept').length;
  const baseAnswerCount = callEvents.filter(e => e.event === 'call:answer').length;
  server.io.emit('call:incoming', { callId: acceptedCallId, matchId, mediaType: 'video' });
  await expect(page.getByRole('button', { name: 'Accept incoming call' })).toBeVisible();
  await page.getByRole('button', { name: 'Accept incoming call' }).click();
  await expect(page.locator('[data-call-status="CONNECTING"]')).toBeVisible();
  await expect.poll(() => callEvents.filter(e => e.event === 'call:accept').length).toBeGreaterThan(baseAcceptCount);
  expect(await page.evaluate(() => ({
    same: document.querySelector('.matchmaking-chat-log') === window.__step148ChatLog,
    top: Math.round(document.querySelector('.matchmaking-chat-log').scrollTop)
  }))).toEqual({ same: true, top: olderTargetTop });

  const incomingOffer = await page.evaluate(() => window.__step148WebRtc.createOffer({ video: true }));
  server.io.emit('call:offer', { callId: acceptedCallId, matchId, sdp: incomingOffer.sdp });
  await expect.poll(() => callEvents.filter(e => e.event === 'call:answer').length).toBeGreaterThan(baseAnswerCount);
  const answerEv = callEvents.filter(e => e.event === 'call:answer').at(-1);
  await page.evaluate(sdp => window.__step148WebRtc.applyAnswer(sdp), answerEv.payload.sdp);
  for (const cand of incomingOffer.candidates) {
    server.io.emit('call:ice', { callId: acceptedCallId, matchId, candidate: cand });
  }
  await expect.poll(async () => {
    const iceEvents = callEvents.filter(e => e.event === 'call:ice' && e.payload?.callId === acceptedCallId);
    for (const ev of iceEvents) {
      await page.evaluate(c => window.__step148WebRtc.addIce(c), ev.payload.candidate);
    }
    return await page.locator('[data-call-status]').getAttribute('data-call-status');
  }, { timeout: 10_000 }).toBe('CONNECTED');

  expect(await page.evaluate(() => ({
    same: document.querySelector('.matchmaking-chat-log') === window.__step148ChatLog,
    top: Math.round(document.querySelector('.matchmaking-chat-log').scrollTop)
  }))).toEqual({ same: true, top: olderTargetTop });

  // Also check mobile (375px) layout with active connected call preserves scrollTop and has zero horizontal overflow
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForTimeout(100);
  const mobileActiveCall = await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    const chatRect = document.querySelector('.matchmaking-chat').getBoundingClientRect();
    const callRect = document.querySelector('.matchmaking-call').getBoundingClientRect();
    return {
      same: log === window.__step148ChatLog,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      top: Math.round(log.scrollTop),
      max: Math.round(log.scrollHeight - log.clientHeight),
      callAboveChat: callRect.top < chatRect.top
    };
  });
  expect(mobileActiveCall.same).toBe(true);
  expect(mobileActiveCall.overflow).toBe(false);
  expect(mobileActiveCall.callAboveChat).toBe(true);
  expect(mobileActiveCall.top).toBeLessThan(mobileActiveCall.max - 50);

  await page.getByRole('button', { name: 'End active call' }).click();
  await page.evaluate(() => window.__step148WebRtc.close());
  await expect(page.locator('[data-call-status="ENDED"]')).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss call notice' }).click();
  await expect(page.locator('[data-call-status="IDLE"]')).toBeVisible();

  // Restore desktop width and keep user reading older position before Outgoing -> CONNECTING -> CONNECTED -> ENDED flow
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(100);
  await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    log.scrollTop = 90;
    log.dispatchEvent(new Event('scroll'));
  });

  const baseOfferCount = callEvents.filter(e => e.event === 'call:offer').length;
  await page.getByRole('button', { name: 'Start audio call' }).click();
  await expect(page.locator('[data-call-status="OUTGOING"]')).toBeVisible();
  expect(await page.evaluate(() => ({
    same: document.querySelector('.matchmaking-chat-log') === window.__step148ChatLog,
    top: Math.round(document.querySelector('.matchmaking-chat-log').scrollTop)
  }))).toEqual({ same: true, top: 90 });

  server.io.emit('call:accepted', { callId: outgoingCallId, matchId, mediaType: 'audio' });
  await expect(page.locator('[data-call-status="CONNECTING"]')).toBeVisible();
  await expect.poll(() => callEvents.filter(e => e.event === 'call:offer').length).toBeGreaterThan(baseOfferCount);
  const offerEv = callEvents.filter(e => e.event === 'call:offer').at(-1);
  const outgoingAnswer = await page.evaluate(sdp => window.__step148WebRtc.answerOffer(sdp, { video: false }), offerEv.payload.sdp);
  server.io.emit('call:answer', { callId: outgoingCallId, matchId, sdp: outgoingAnswer.sdp });
  for (const cand of outgoingAnswer.candidates) {
    server.io.emit('call:ice', { callId: outgoingCallId, matchId, candidate: cand });
  }
  await expect.poll(async () => {
    const iceEvents = callEvents.filter(e => e.event === 'call:ice' && e.payload?.callId === outgoingCallId);
    for (const ev of iceEvents) {
      await page.evaluate(c => window.__step148WebRtc.addIce(c), ev.payload.candidate);
    }
    return await page.locator('[data-call-status]').getAttribute('data-call-status');
  }, { timeout: 10_000 }).toBe('CONNECTED');

  // Incoming partner message while reading older messages in an active call must NOT auto-scroll & must surface Jump to latest
  server.io.emit('chat:message', outbound('chat:message', {
    messageId: randomUUID(),
    matchId,
    sender: 'partner',
    text: 'Message #15: arrives while reading older history during active call.',
    sentAt: Date.now()
  }));
  await expect(page.getByRole('button', { name: /Jump to latest/ })).toBeVisible();
  expect(await page.evaluate(() => ({
    same: document.querySelector('.matchmaking-chat-log') === window.__step148ChatLog,
    top: Math.round(document.querySelector('.matchmaking-chat-log').scrollTop)
  }))).toEqual({ same: true, top: 90 });

  await page.getByRole('button', { name: 'End active call' }).click();
  await page.evaluate(() => window.__step148WebRtc.close());
  await expect(page.locator('[data-call-status="ENDED"]')).toBeVisible();
  expect(await page.evaluate(() => ({
    same: document.querySelector('.matchmaking-chat-log') === window.__step148ChatLog,
    top: Math.round(document.querySelector('.matchmaking-chat-log').scrollTop)
  }))).toEqual({ same: true, top: 90 });

  await page.getByRole('button', { name: 'Dismiss call notice' }).click();
  await expect(page.locator('[data-call-status="IDLE"]')).toBeVisible();
  expect(await page.evaluate(() => ({
    same: document.querySelector('.matchmaking-chat-log') === window.__step148ChatLog,
    top: Math.round(document.querySelector('.matchmaking-chat-log').scrollTop)
  }))).toEqual({ same: true, top: 90 });

  // 3. REG-P3-3 & REG-P3-5: Viewport reflow while reading older stays near older position; pinned reflow stays pinned; reduced-motion send snaps cleanly
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForTimeout(100);
  const olderAfterMobileReflow = await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      top: Math.round(log.scrollTop),
      max: Math.round(log.scrollHeight - log.clientHeight)
    };
  });
  expect(olderAfterMobileReflow.overflow).toBe(false);
  expect(olderAfterMobileReflow.top).toBeLessThan(olderAfterMobileReflow.max - 50);

  // Send message under prefers-reduced-motion: 'reduce' -> snaps cleanly to bottom on mobile, then resize back to desktop keeps pinned!
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('.matchmaking-chat-input').fill('Message #16: reduced motion pin test');
  await page.getByRole('button', { name: 'Send message to verified partner' }).click();
  await expect(page.locator('.matchmaking-chat-log')).toContainText('Message #16:');

  await page.setViewportSize({ width: 1280, height: 860 });
  await page.waitForTimeout(100);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForTimeout(100);
  const pinnedAfterReflow = await page.evaluate(() => {
    const log = document.querySelector('.matchmaking-chat-log');
    return {
      sameNode: log === window.__step148ChatLog,
      nearBottom: Math.abs((log.scrollHeight - log.clientHeight) - log.scrollTop) <= 8
    };
  });
  expect(pinnedAfterReflow).toEqual({ sameNode: true, nearBottom: true });
});
