import { test, expect, chromium } from '@playwright/test';
import {
  allocateFreePort,
  closeUnusedApplicationPool,
  startRealBackend,
  startViteFrontend
} from './helpers/e2e-servers.js';

test.afterAll(closeUnusedApplicationPool);

function installSanitizedWebRtcProbe() {
  return () => {
    const telemetry = { pcs: [], localStreams: [], iceTypes: [] };
    window.__step130E2e = telemetry;
    if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
      const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async constraints => {
        const stream = await orig(constraints);
        telemetry.localStreams.push(stream);
        return stream;
      };
    }
    if (typeof window.RTCPeerConnection === 'function') {
      const OrigPC = window.RTCPeerConnection;
      window.RTCPeerConnection = function WrappedRTCPeerConnection(...args) {
        const pc = new OrigPC(...args);
        pc.addEventListener('icecandidate', ev => {
          if (!ev.candidate?.candidate) return;
          const parts = ev.candidate.candidate.split(' ');
          const idx = parts.indexOf('typ');
          telemetry.iceTypes.push({
            type: idx >= 0 ? parts[idx + 1] : 'unknown',
            protocol: parts[2] || 'unknown'
          });
        });
        telemetry.pcs.push(pc);
        return pc;
      };
      window.RTCPeerConnection.prototype = OrigPC.prototype;
    }
  };
}

async function authenticateViaOtp(page, backend, { displayName, email }) {
  await page.getByRole('button', { name: /Start chatting/i }).click();
  await expect(page.getByRole('dialog', { name: /Join chatZy/i })).toBeVisible();
  await page.locator('#displayName').fill(displayName);
  await page.locator('#collegeEmail').fill(email);
  await page.locator('.checkline input[type="checkbox"]').check();

  const reqP = page.waitForResponse(r => r.url().endsWith('/api/auth/request-otp') && r.request().method() === 'POST');
  await page.getByRole('button', { name: /Send verification code/i }).click();
  expect((await reqP).status()).toBe(200);

  const otp = backend.getLatestOtp(email);
  expect(otp).toMatch(/^\d{6}$/);

  const verP = page.waitForResponse(r => r.url().endsWith('/api/auth/verify-otp') && r.request().method() === 'POST');
  await page.locator('#verificationCode').fill(otp);
  await page.getByRole('button', { name: /Verify & continue/i }).click();
  expect((await verP).status()).toBe(200);

  await expect(page.locator('[data-screen="idle_none"]')).toBeVisible();
}

async function collectSanitizedStats(page) {
  return await page.evaluate(async () => {
    const t = window.__step130E2e;
    const pc = t?.pcs?.at(-1) ?? null;
    const latestStream = t?.localStreams?.at(-1) ?? null;
    const localTracks = latestStream?.getTracks?.().map(tr => ({ kind: tr.kind, readyState: tr.readyState, enabled: tr.enabled })) ?? [];
    const inbound = {};
    const outbound = {};
    let selectedPair = null;
    if (pc) {
      const stats = await pc.getStats();
      const byId = new Map();
      for (const r of stats.values()) byId.set(r.id, r);
      for (const r of stats.values()) {
        if (r.type === 'candidate-pair' && (r.selected || r.nominated)) {
          const lc = byId.get(r.localCandidateId);
          const rc = byId.get(r.remoteCandidateId);
          selectedPair = {
            state: r.state,
            localType: lc?.candidateType ?? null,
            remoteType: rc?.candidateType ?? null,
            protocol: lc?.protocol ?? null
          };
        }
        if (r.type === 'inbound-rtp') {
          inbound[r.kind] = {
            packetsReceived: r.packetsReceived ?? 0,
            bytesReceived: r.bytesReceived ?? 0,
            framesDecoded: r.framesDecoded ?? 0
          };
        }
        if (r.type === 'outbound-rtp') {
          outbound[r.kind] = {
            packetsSent: r.packetsSent ?? 0,
            bytesSent: r.bytesSent ?? 0,
            framesSent: r.framesSent ?? 0
          };
        }
      }
    }
    return {
      userAgent: navigator.userAgent,
      callStatus: document.querySelector('[data-call-status]')?.getAttribute('data-call-status') ?? null,
      pcCount: t?.pcs?.length ?? 0,
      connState: pc?.connectionState ?? null,
      iceState: pc?.iceConnectionState ?? null,
      localTracks,
      selectedPair,
      inbound,
      outbound
    };
  });
}

async function openMatchedCrossBrowsers({ browserA, browserB, backend, vite, prefix }) {
  const ctxA = await browserA.newContext();
  const ctxB = await browserB.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  await pageA.addInitScript(installSanitizedWebRtcProbe());
  await pageB.addInitScript(installSanitizedWebRtcProbe());

  const errorsA = [];
  const errorsB = [];
  pageA.on('pageerror', e => errorsA.push(e.message));
  pageB.on('pageerror', e => errorsB.push(e.message));

  await pageA.goto(vite.url, { waitUntil: 'networkidle' });
  await pageB.goto(vite.url, { waitUntil: 'networkidle' });

  await authenticateViaOtp(pageA, backend, { displayName: `Chrome ${prefix}`, email: `xb.a.${prefix}@college.test` });
  await authenticateViaOtp(pageB, backend, { displayName: `Edge ${prefix}`, email: `xb.b.${prefix}@college.test` });

  await pageA.getByRole('button', { name: 'Start searching for a peer match' }).click();
  await expect(pageA.locator('[data-screen="queued"]')).toBeVisible();
  await pageB.getByRole('button', { name: 'Start searching for a peer match' }).click();

  await expect(pageA.locator('[data-screen="matched"]')).toBeVisible();
  await expect(pageB.locator('[data-screen="matched"]')).toBeVisible();

  return { ctxA, ctxB, pageA, pageB, errorsA, errorsB };
}

test('Step 1.30 Cross-Browser Interop: Google Chrome <-> Microsoft Edge audio/video, repeated calls, and sibling tab switch', async () => {
  const port = await allocateFreePort('127.0.0.1');
  const backend = await startRealBackend({ enabled: true, webOrigins: [`http://127.0.0.1:${port}`] });
  let vite;
  let chromeBrowser;
  let edgeBrowser;

  try {
    vite = await startViteFrontend({ apiUrl: backend.baseUrl, port });
    const launchArgs = [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--disable-gpu',
      '--disable-features=MediaFoundationD3D11VideoCapture'
    ];
    chromeBrowser = await chromium.launch({ channel: 'chrome', headless: true, args: launchArgs });
    edgeBrowser = await chromium.launch({ channel: 'msedge', headless: true, args: launchArgs });

    const { ctxA, ctxB, pageA, pageB, errorsA, errorsB } = await openMatchedCrossBrowsers({
      browserA: chromeBrowser,
      browserB: edgeBrowser,
      backend,
      vite,
      prefix: 'interop'
    });

    try {
      // Call 1: Chrome -> Edge Audio call
      await pageA.getByRole('button', { name: 'Start audio call' }).click();
      await expect(pageB.locator('[data-call-status="INCOMING"]')).toBeVisible();
      await pageB.getByRole('button', { name: 'Accept incoming call' }).click();
      await expect(pageA.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="CONNECTED"]')).toBeVisible();

      await expect.poll(async () => {
        const sA = await collectSanitizedStats(pageA);
        const sB = await collectSanitizedStats(pageB);
        return (sA.inbound.audio?.packetsReceived ?? 0) > 0 && (sB.inbound.audio?.packetsReceived ?? 0) > 0;
      }, { timeout: 10_000 }).toBe(true);

      const audioChrome = await collectSanitizedStats(pageA);
      const audioEdge = await collectSanitizedStats(pageB);
      console.log('STEP130_CHROME_AUDIO:', JSON.stringify(audioChrome));
      console.log('STEP130_EDGE_AUDIO:', JSON.stringify(audioEdge));

      await pageA.getByRole('button', { name: 'End active call' }).click();
      await expect(pageA.locator('[data-call-status="ENDED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="ENDED"]')).toBeVisible();

      // Call 2: Edge -> Chrome Video call + sibling tab focus switch
      await pageA.getByRole('button', { name: 'Dismiss call notice' }).click();
      await pageB.getByRole('button', { name: 'Dismiss call notice' }).click();
      await pageB.getByRole('button', { name: 'Start video call' }).click();
      await expect(pageA.locator('[data-call-status="INCOMING"]')).toBeVisible();
      await pageA.getByRole('button', { name: 'Accept incoming call' }).click();
      await expect(pageA.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="CONNECTED"]')).toBeVisible();

      await expect.poll(async () => {
        const sA = await collectSanitizedStats(pageA);
        const sB = await collectSanitizedStats(pageB);
        return (sA.inbound.video?.framesDecoded ?? 0) > 0 && (sB.inbound.video?.framesDecoded ?? 0) > 0;
      }, { timeout: 12_000 }).toBe(true);

      const beforeBg = await collectSanitizedStats(pageA);
      const bgTab = await ctxA.newPage();
      await bgTab.goto('about:blank');
      await bgTab.bringToFront();
      await pageA.waitForTimeout(1000);
      const afterBg = await collectSanitizedStats(pageA);
      await pageA.bringToFront();
      await bgTab.close();
      expect(afterBg.callStatus).toBe('CONNECTED');
      expect(afterBg.inbound.video?.packetsReceived ?? 0).toBeGreaterThan(beforeBg.inbound.video?.packetsReceived ?? 0);

      console.log('STEP130_CHROME_EDGE_VIDEO:', JSON.stringify({
        chromeInbound: afterBg.inbound,
        edgeInbound: (await collectSanitizedStats(pageB)).inbound
      }));

      await pageB.getByRole('button', { name: 'End active call' }).click();
      await expect(pageA.locator('[data-call-status="ENDED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="ENDED"]')).toBeVisible();

      // Call 3: Repeated call #3 runs immediately within the same 10s window (Step 1.31 verification)
      await pageA.getByRole('button', { name: 'Dismiss call notice' }).click();
      await pageB.getByRole('button', { name: 'Dismiss call notice' }).click();
      await pageA.getByRole('button', { name: 'Start audio call' }).click();
      await expect(pageB.locator('[data-call-status="INCOMING"]')).toBeVisible();
      await pageB.getByRole('button', { name: 'Accept incoming call' }).click();
      await expect(pageA.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await pageA.getByRole('button', { name: 'End active call' }).click();
      await expect(pageA.locator('[data-call-status="ENDED"]')).toBeVisible();
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);
      expect(errorsA).toEqual([]);
      expect(errorsB).toEqual([]);
    } finally {
      await ctxA.close().catch(() => {});
      await ctxB.close().catch(() => {});
    }
  } finally {
    await edgeBrowser?.close().catch(() => {});
    await chromeBrowser?.close().catch(() => {});
    await vite?.stop();
    await backend.stop();
  }
});

test('Step 1.30 Reliability: Mid-call permission revocation recovery and offline reconnect recovery', async () => {
  const port = await allocateFreePort('127.0.0.1');
  const backend = await startRealBackend({ enabled: true, webOrigins: [`http://127.0.0.1:${port}`] });
  let vite;
  let chromeBrowser;
  let edgeBrowser;

  try {
    vite = await startViteFrontend({ apiUrl: backend.baseUrl, port });
    const launchArgs = [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--disable-gpu',
      '--disable-features=MediaFoundationD3D11VideoCapture'
    ];
    chromeBrowser = await chromium.launch({ channel: 'chrome', headless: true, args: launchArgs });
    edgeBrowser = await chromium.launch({ channel: 'msedge', headless: true, args: launchArgs });

    const { ctxA, ctxB, pageA, pageB, errorsA, errorsB } = await openMatchedCrossBrowsers({
      browserA: chromeBrowser,
      browserB: edgeBrowser,
      backend,
      vite,
      prefix: 'recover'
    });

    try {
      // 1. Mid-call permission revocation on Chrome -> FAILED(MEDIA_DEVICE_LOST), Edge -> ENDED, zero active calls
      await pageA.getByRole('button', { name: 'Start video call' }).click();
      await expect(pageB.locator('[data-call-status="INCOMING"]')).toBeVisible();
      await pageB.getByRole('button', { name: 'Accept incoming call' }).click();
      await expect(pageA.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="CONNECTED"]')).toBeVisible();

      const cdpA = await ctxA.newCDPSession(pageA);
      await ctxA.grantPermissions([], { origin: vite.url });
      await cdpA.send('Browser.setPermission', { origin: vite.url, permission: { name: 'microphone' }, setting: 'denied' });

      await expect(pageA.locator('[data-call-status="FAILED"]')).toBeVisible({ timeout: 5000 });
      await expect(pageA.locator('.matchmaking-call')).toContainText(/disconnected or permission was revoked/i);
      await expect(pageB.locator('[data-call-status="ENDED"]')).toBeVisible({ timeout: 5000 });
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);

      // Re-grant permission cleanly & verify recovery on same match
      await cdpA.send('Browser.setPermission', { origin: vite.url, permission: { name: 'microphone' }, setting: 'granted' });
      await cdpA.send('Browser.setPermission', { origin: vite.url, permission: { name: 'camera' }, setting: 'granted' });
      await pageA.getByRole('button', { name: 'Dismiss call notice' }).click();
      await pageB.getByRole('button', { name: 'Dismiss call notice' }).click();

      await pageA.getByRole('button', { name: 'Start audio call' }).click();
      await expect(pageB.locator('[data-call-status="INCOMING"]')).toBeVisible();
      await pageB.getByRole('button', { name: 'Accept incoming call' }).click();
      await expect(pageA.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="CONNECTED"]')).toBeVisible();

      // 2. Temporary network interruption & Socket.IO disconnect -> reconnect -> clean re-match & call
      await ctxA.setOffline(true);
      const sockIds = [...backend.socketStats.activeSocketIds];
      for (const sid of sockIds) {
        const s = backend.runtime.io.of('/').sockets.get(sid);
        if (s?.handshake?.headers?.['user-agent'] && !String(s.handshake.headers['user-agent']).includes('Edg/')) {
          s.disconnect(true);
        }
      }
      await expect(pageB.locator('[data-screen="ended_idle"]')).toBeVisible({ timeout: 8000 });
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);

      await ctxA.setOffline(false);
      await expect(pageA.locator('[data-screen="ended_idle"], [data-screen="idle_none"]')).toBeVisible({ timeout: 10_000 });

      await pageA.getByRole('button', { name: 'Start searching for a peer match' }).click();
      await pageB.getByRole('button', { name: 'Start searching for a peer match' }).click();
      await expect(pageA.locator('[data-screen="matched"]')).toBeVisible();
      await expect(pageB.locator('[data-screen="matched"]')).toBeVisible();

      await pageB.getByRole('button', { name: 'Start audio call' }).click();
      await expect(pageA.locator('[data-call-status="INCOMING"]')).toBeVisible();
      await pageA.getByRole('button', { name: 'Accept incoming call' }).click();
      await expect(pageA.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect.poll(async () => {
        const sA = await collectSanitizedStats(pageA);
        return (sA.inbound.audio?.packetsReceived ?? 0) > 0;
      }, { timeout: 10_000 }).toBe(true);

      await pageA.getByRole('button', { name: 'End active call' }).click();
      await expect(pageA.locator('[data-call-status="ENDED"]')).toBeVisible();
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);
      expect(errorsA).toEqual([]);
      expect(errorsB).toEqual([]);
    } finally {
      await ctxA.close().catch(() => {});
      await ctxB.close().catch(() => {});
    }
  } finally {
    await edgeBrowser?.close().catch(() => {});
    await chromeBrowser?.close().catch(() => {});
    await vite?.stop();
    await backend.stop();
  }
});
