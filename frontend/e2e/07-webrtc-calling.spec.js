import { test, expect, chromium } from '@playwright/test';
import {
  allocateFreePort,
  closeUnusedApplicationPool,
  startRealBackend,
  startViteFrontend
} from './helpers/e2e-servers.js';

test.afterAll(closeUnusedApplicationPool);

function installTelemetryScript() {
  return () => {
    const telemetry = {
      gUMCalls: [],
      localStreams: [],
      pcs: []
    };
    window.__chatzyCallTelemetry = telemetry;

    if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
      const origGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async constraints => {
        telemetry.gUMCalls.push({
          audio: Boolean(constraints?.audio),
          video: Boolean(constraints?.video)
        });
        const stream = await origGum(constraints);
        telemetry.localStreams.push(stream);
        return stream;
      };
    }

    if (typeof window.RTCPeerConnection === 'function') {
      const OrigPC = window.RTCPeerConnection;
      window.RTCPeerConnection = function WrappedRTCPeerConnection(...args) {
        const pc = new OrigPC(...args);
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

  const verifyP = page.waitForResponse(r => r.url().endsWith('/api/auth/verify-otp') && r.request().method() === 'POST');
  await page.locator('#verificationCode').fill(otp);
  await page.getByRole('button', { name: /Verify & continue/i }).click();
  expect((await verifyP).status()).toBe(200);

  await expect(page.locator('[data-screen="idle_none"]')).toBeVisible();
}

async function collectSanitizedWebRtcDiagnostics(page) {
  return await page.evaluate(async () => {
    const t = window.__chatzyCallTelemetry;
    const latestPc = t?.pcs?.at(-1) ?? null;
    const latestLocal = t?.localStreams?.at(-1) ?? null;
    const videos = [...document.querySelectorAll('video')].map(v => ({
      muted: v.muted,
      paused: v.paused,
      hasSrcObject: Boolean(v.srcObject),
      videoWidth: v.videoWidth,
      videoHeight: v.videoHeight,
      remoteTracks: v.srcObject?.getTracks?.().map(tr => ({ kind: tr.kind, readyState: tr.readyState, enabled: tr.enabled })) ?? []
    }));
    const audios = [...document.querySelectorAll('audio')].map(a => ({
      paused: a.paused,
      hasSrcObject: Boolean(a.srcObject),
      remoteTracks: a.srcObject?.getTracks?.().map(tr => ({ kind: tr.kind, readyState: tr.readyState, enabled: tr.enabled })) ?? []
    }));

    let selectedPair = null;
    const inboundRtp = {};
    const outboundRtp = {};

    if (latestPc) {
      const stats = await latestPc.getStats();
      const byId = new Map();
      for (const report of stats.values()) byId.set(report.id, report);

      for (const report of stats.values()) {
        if (report.type === 'candidate-pair' && (report.selected || report.nominated || report.state === 'succeeded')) {
          const localCand = byId.get(report.localCandidateId);
          const remoteCand = byId.get(report.remoteCandidateId);
          selectedPair = {
            state: report.state,
            nominated: Boolean(report.nominated),
            localCandidateType: localCand?.candidateType ?? null,
            remoteCandidateType: remoteCand?.candidateType ?? null,
            protocol: localCand?.protocol ?? null
          };
          if (report.selected || report.nominated) break;
        }
      }
      for (const report of stats.values()) {
        if (report.type === 'inbound-rtp') {
          inboundRtp[report.kind] = {
            packetsReceived: report.packetsReceived ?? 0,
            bytesReceived: report.bytesReceived ?? 0,
            framesDecoded: report.framesDecoded ?? 0
          };
        }
        if (report.type === 'outbound-rtp') {
          outboundRtp[report.kind] = {
            packetsSent: report.packetsSent ?? 0,
            bytesSent: report.bytesSent ?? 0,
            framesSent: report.framesSent ?? 0
          };
        }
      }
    }

    return {
      userAgent: navigator.userAgent,
      callStatus: document.querySelector('[data-call-status]')?.getAttribute('data-call-status') ?? null,
      gUMCalls: [...(t?.gUMCalls ?? [])],
      pcCount: t?.pcs?.length ?? 0,
      pc: latestPc ? {
        connectionState: latestPc.connectionState,
        iceConnectionState: latestPc.iceConnectionState,
        signalingState: latestPc.signalingState,
        localDescType: latestPc.localDescription?.type ?? null,
        remoteDescType: latestPc.remoteDescription?.type ?? null
      } : null,
      allLocalTracks: (t?.localStreams ?? []).flatMap(s => s.getTracks().map(tr => ({ kind: tr.kind, readyState: tr.readyState, enabled: tr.enabled }))),
      latestLocalTracks: latestLocal?.getTracks?.().map(tr => ({ kind: tr.kind, readyState: tr.readyState, enabled: tr.enabled })) ?? [],
      videos,
      audios,
      selectedPair,
      inboundRtp,
      outboundRtp
    };
  });
}

async function openMatchedPair({ browserA, browserB = browserA, backend, vite, prefix }) {
  const ctxA = await browserA.newContext();
  const ctxB = await browserB.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  await pageA.addInitScript(installTelemetryScript());
  await pageB.addInitScript(installTelemetryScript());

  const errorsA = [];
  const errorsB = [];
  pageA.on('pageerror', e => errorsA.push(e.message));
  pageB.on('pageerror', e => errorsB.push(e.message));

  await pageA.goto(vite.url, { waitUntil: 'networkidle' });
  await pageB.goto(vite.url, { waitUntil: 'networkidle' });

  await authenticateViaOtp(pageA, backend, { displayName: `Student A ${prefix}`, email: `smoke.a.${prefix}@college.test` });
  await authenticateViaOtp(pageB, backend, { displayName: `Student B ${prefix}`, email: `smoke.b.${prefix}@college.test` });

  await pageA.getByRole('button', { name: 'Start searching for a peer match' }).click();
  await expect(pageA.locator('[data-screen="queued"]')).toBeVisible();
  await pageB.getByRole('button', { name: 'Start searching for a peer match' }).click();

  await expect(pageA.locator('[data-screen="matched"]')).toBeVisible();
  await expect(pageB.locator('[data-screen="matched"]')).toBeVisible();

  return { ctxA, ctxB, pageA, pageB, errorsA, errorsB };
}

test('Step 1.29 Phase 2 & 4: Two browsers authenticate via OTP, match, run audio + video calls with real RTP media, and release resources', async () => {
  const port = await allocateFreePort('127.0.0.1');
  const backend = await startRealBackend({ enabled: true, webOrigins: [`http://127.0.0.1:${port}`] });
  let vite;
  let mediaBrowser;

  try {
    vite = await startViteFrontend({ apiUrl: backend.baseUrl, port });
    mediaBrowser = await chromium.launch({
      headless: true,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
    });

    const { ctxA, ctxB, pageA, pageB, errorsA, errorsB } = await openMatchedPair({
      browserA: mediaBrowser,
      backend,
      vite,
      prefix: 'av'
    });

    try {
      expect((await collectSanitizedWebRtcDiagnostics(pageA)).gUMCalls).toHaveLength(0);
      expect((await collectSanitizedWebRtcDiagnostics(pageB)).gUMCalls).toHaveLength(0);

      // 1. Audio call: A calls -> B stays prompt-free until Accept -> CONNECTED -> audio RTP + mic mute -> End -> cleanup
      await pageA.getByRole('button', { name: 'Start audio call' }).click();
      await expect(pageA.locator('[data-call-status="OUTGOING"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="INCOMING"]')).toBeVisible();
      expect((await collectSanitizedWebRtcDiagnostics(pageB)).gUMCalls).toHaveLength(0);

      await pageB.getByRole('button', { name: 'Accept incoming call' }).click();
      await expect(pageA.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="CONNECTED"]')).toBeVisible();

      await expect.poll(async () => {
        const dA = await collectSanitizedWebRtcDiagnostics(pageA);
        const dB = await collectSanitizedWebRtcDiagnostics(pageB);
        return (dA.inboundRtp.audio?.packetsReceived ?? 0) > 0 && (dB.inboundRtp.audio?.packetsReceived ?? 0) > 0;
      }, { timeout: 10_000 }).toBe(true);

      const audioDiagA = await collectSanitizedWebRtcDiagnostics(pageA);
      const audioDiagB = await collectSanitizedWebRtcDiagnostics(pageB);
      console.log('DIAG_AUDIO_A:', JSON.stringify(audioDiagA));
      console.log('DIAG_AUDIO_B:', JSON.stringify(audioDiagB));

      expect(audioDiagA.pc.connectionState).toBe('connected');
      expect(audioDiagB.pc.connectionState).toBe('connected');
      expect(audioDiagA.latestLocalTracks.some(t => t.kind === 'audio' && t.readyState === 'live')).toBe(true);
      expect(audioDiagB.audios[0]?.hasSrcObject).toBe(true);

      await pageA.getByRole('button', { name: 'Mute microphone' }).click();
      expect((await collectSanitizedWebRtcDiagnostics(pageA)).latestLocalTracks.find(t => t.kind === 'audio')?.enabled).toBe(false);
      await pageA.getByRole('button', { name: 'Unmute microphone' }).click();
      expect((await collectSanitizedWebRtcDiagnostics(pageA)).latestLocalTracks.find(t => t.kind === 'audio')?.enabled).toBe(true);

      await pageA.getByRole('button', { name: 'End active call' }).click();
      await expect(pageA.locator('[data-call-status="ENDED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="ENDED"]')).toBeVisible();
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);

      const postAudioA = await collectSanitizedWebRtcDiagnostics(pageA);
      const postAudioB = await collectSanitizedWebRtcDiagnostics(pageB);
      expect(postAudioA.pc.connectionState).toBe('closed');
      expect(postAudioB.pc.connectionState).toBe('closed');
      expect(postAudioA.allLocalTracks.every(t => t.readyState === 'ended')).toBe(true);
      expect(postAudioB.allLocalTracks.every(t => t.readyState === 'ended')).toBe(true);

      // 2. New video call on same match after previous call ends + camera toggle + repeated end-call safety
      await pageB.getByRole('button', { name: 'Dismiss call notice' }).click();
      await pageA.getByRole('button', { name: 'Dismiss call notice' }).click();
      await pageA.getByRole('button', { name: 'Start video call' }).click();
      await expect(pageA.locator('[data-call-status="OUTGOING"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="INCOMING"]')).toBeVisible();

      await pageB.getByRole('button', { name: 'Accept incoming call' }).click();
      await expect(pageA.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="CONNECTED"]')).toBeVisible();

      await expect.poll(async () => {
        const dA = await collectSanitizedWebRtcDiagnostics(pageA);
        const dB = await collectSanitizedWebRtcDiagnostics(pageB);
        const remoteVidA = dA.videos.find(v => !v.muted);
        const remoteVidB = dB.videos.find(v => !v.muted);
        return (remoteVidA?.videoWidth ?? 0) > 0
          && (remoteVidB?.videoWidth ?? 0) > 0
          && (dA.inboundRtp.video?.framesDecoded ?? 0) > 0
          && (dB.inboundRtp.video?.framesDecoded ?? 0) > 0;
      }, { timeout: 15_000 }).toBe(true);

      const videoDiagA = await collectSanitizedWebRtcDiagnostics(pageA);
      const videoDiagB = await collectSanitizedWebRtcDiagnostics(pageB);
      console.log('DIAG_VIDEO_A:', JSON.stringify(videoDiagA));
      console.log('DIAG_VIDEO_B:', JSON.stringify(videoDiagB));

      await pageA.getByRole('button', { name: 'Turn camera off' }).click();
      expect((await collectSanitizedWebRtcDiagnostics(pageA)).latestLocalTracks.find(t => t.kind === 'video')?.enabled).toBe(false);
      await pageA.getByRole('button', { name: 'Turn camera on' }).click();
      expect((await collectSanitizedWebRtcDiagnostics(pageA)).latestLocalTracks.find(t => t.kind === 'video')?.enabled).toBe(true);

      await pageA.getByRole('button', { name: 'End active call' }).evaluate(el => { el.click(); el.click(); });
      await expect(pageA.locator('[data-call-status="ENDED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="ENDED"]')).toBeVisible();

      const postVideoA = await collectSanitizedWebRtcDiagnostics(pageA);
      const postVideoB = await collectSanitizedWebRtcDiagnostics(pageB);
      expect(postVideoA.pc.connectionState).toBe('closed');
      expect(postVideoB.pc.connectionState).toBe('closed');
      expect(postVideoA.allLocalTracks.every(t => t.readyState === 'ended')).toBe(true);
      expect(postVideoB.allLocalTracks.every(t => t.readyState === 'ended')).toBe(true);
      expect(errorsA).toEqual([]);
      expect(errorsB).toEqual([]);
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  } finally {
    await mediaBrowser?.close();
    await vite?.stop();
    await backend.stop();
  }
});

test('Step 1.29 Phase 3A Negative Cases: Incoming rejection, match ending during active call, and socket disconnect during signaling', async () => {
  const port = await allocateFreePort('127.0.0.1');
  const backend = await startRealBackend({ enabled: true, webOrigins: [`http://127.0.0.1:${port}`] });
  let vite;
  let mediaBrowser;

  try {
    vite = await startViteFrontend({ apiUrl: backend.baseUrl, port });
    mediaBrowser = await chromium.launch({
      headless: true,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
    });

    const { ctxA, ctxB, pageA, pageB, errorsA, errorsB } = await openMatchedPair({
      browserA: mediaBrowser,
      backend,
      vite,
      prefix: 'neg1'
    });

    try {
      // 1. Incoming rejection
      await pageA.getByRole('button', { name: 'Start audio call' }).click();
      await expect(pageB.locator('[data-call-status="INCOMING"]')).toBeVisible();
      await pageB.getByRole('button', { name: 'Decline incoming call' }).click();
      await expect(pageA.locator('[data-call-status="ENDED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="ENDED"]')).toBeVisible();
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);

      // 2. Match ending during CONNECTED video call
      await pageB.getByRole('button', { name: 'Dismiss call notice' }).click();
      await pageA.getByRole('button', { name: 'Dismiss call notice' }).click();
      await pageA.getByRole('button', { name: 'Start video call' }).click();
      await expect(pageB.locator('[data-call-status="INCOMING"]')).toBeVisible();
      await pageB.getByRole('button', { name: 'Accept incoming call' }).click();
      await expect(pageA.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="CONNECTED"]')).toBeVisible();

      await pageA.getByRole('button', { name: 'Leave current match' }).click();
      await expect(pageA.locator('[data-screen="ended_idle"]')).toBeVisible();
      await expect(pageB.locator('[data-screen="ended_idle"]')).toBeVisible();
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);

      const postLeaveA = await collectSanitizedWebRtcDiagnostics(pageA);
      const postLeaveB = await collectSanitizedWebRtcDiagnostics(pageB);
      expect(postLeaveA.pc.connectionState).toBe('closed');
      expect(postLeaveB.pc.connectionState).toBe('closed');
      expect(postLeaveA.allLocalTracks.every(t => t.readyState === 'ended')).toBe(true);
      expect(postLeaveB.allLocalTracks.every(t => t.readyState === 'ended')).toBe(true);

      // 3. Re-match & disconnect socket mid-signaling (after B accepts -> CONNECTING negotiation window)
      await pageA.getByRole('button', { name: 'Start searching for a peer match' }).click();
      await pageB.getByRole('button', { name: 'Start searching for a peer match' }).click();
      await expect(pageA.locator('[data-screen="matched"]')).toBeVisible();
      await expect(pageB.locator('[data-screen="matched"]')).toBeVisible();

      await pageA.getByRole('button', { name: 'Start audio call' }).click();
      await expect(pageA.locator('[data-call-status="OUTGOING"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="INCOMING"]')).toBeVisible();
      const sockIds = [...backend.socketStats.activeSocketIds];
      const sockA = backend.runtime.io.of('/').sockets.get(sockIds[0]);
      sockA.disconnect(true);

      await expect(pageB.locator('[data-screen="ended_idle"]')).toBeVisible();
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);
      const postDiscA = await collectSanitizedWebRtcDiagnostics(pageA);
      expect(postDiscA.allLocalTracks.every(t => t.readyState === 'ended')).toBe(true);
      expect(errorsA).toEqual([]);
      expect(errorsB).toEqual([]);
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  } finally {
    await mediaBrowser?.close();
    await vite?.stop();
    await backend.stop();
  }
});

test('Step 1.29 Phase 3B Negative Case: Closing one browser mid-call cleans up active media and call state', async () => {
  const port = await allocateFreePort('127.0.0.1');
  const backend = await startRealBackend({ enabled: true, webOrigins: [`http://127.0.0.1:${port}`] });
  let vite;
  let browserA;
  let browserB;

  try {
    vite = await startViteFrontend({ apiUrl: backend.baseUrl, port });
    browserA = await chromium.launch({
      headless: true,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
    });
    browserB = await chromium.launch({
      headless: true,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
    });

    const { ctxA, ctxB, pageA, pageB, errorsA } = await openMatchedPair({
      browserA,
      browserB,
      backend,
      vite,
      prefix: 'closemid'
    });

    try {
      await pageA.getByRole('button', { name: 'Start video call' }).click();
      await expect(pageB.locator('[data-call-status="INCOMING"]')).toBeVisible();
      await pageB.getByRole('button', { name: 'Accept incoming call' }).click();
      await expect(pageA.locator('[data-call-status="CONNECTED"]')).toBeVisible();
      await expect(pageB.locator('[data-call-status="CONNECTED"]')).toBeVisible();

      // Close peer browser mid-call without clicking End or Leave
      await ctxB.close();
      await browserB.close();

      await expect(pageA.locator('[data-screen="ended_idle"]')).toBeVisible({ timeout: 10_000 });
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);

      const postCloseA = await collectSanitizedWebRtcDiagnostics(pageA);
      expect(postCloseA.pc.connectionState).toBe('closed');
      expect(postCloseA.allLocalTracks.every(t => t.readyState === 'ended')).toBe(true);
      expect(errorsA).toEqual([]);
    } finally {
      await ctxB.close().catch(() => {});
      await ctxA.close().catch(() => {});
    }
  } finally {
    await browserB?.close().catch(() => {});
    await browserA?.close().catch(() => {});
    await vite?.stop();
    await backend.stop();
  }
});

test('Step 1.29 Phase 3C Negative Cases: Genuine browser permission denial and constrained environment', async () => {
  const port = await allocateFreePort('127.0.0.1');
  const backend = await startRealBackend({ enabled: true, webOrigins: [`http://127.0.0.1:${port}`] });
  let vite;
  let deniedBrowser;
  let constrainedBrowser;

  try {
    vite = await startViteFrontend({ apiUrl: backend.baseUrl, port });
    deniedBrowser = await chromium.launch({
      channel: 'chromium',
      headless: true,
      args: ['--use-fake-device-for-media-stream']
    });
    constrainedBrowser = await chromium.launch({
      headless: true,
      args: ['--use-fake-device-for-media-stream']
    });

    const { ctxA: ctxDenied, ctxB: ctxConstrained, pageA: pageDenied, pageB: pageConstrained } = await openMatchedPair({
      browserA: deniedBrowser,
      browserB: constrainedBrowser,
      backend,
      vite,
      prefix: 'negperm'
    });

    try {
      // 1. Genuine browser permission denial via CDP Browser.setPermission -> NotAllowedError -> PERMISSION_DENIED
      const cdp = await ctxDenied.newCDPSession(pageDenied);
      await cdp.send('Browser.setPermission', {
        origin: vite.baseUrl,
        permission: { name: 'microphone' },
        setting: 'denied'
      });

      await pageDenied.getByRole('button', { name: 'Start audio call' }).click();
      await expect(pageDenied.locator('[data-call-status="FAILED"]')).toBeVisible();
      await expect(pageDenied.locator('.matchmaking-call')).toContainText(/permission was denied/i);
      await expect(pageDenied.locator('[data-screen="matched"]')).toBeVisible();
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);

      // 2. Genuine constrained headless environment (no UI prompt handler) -> NotSupportedError -> MEDIA_ERROR
      await pageConstrained.getByRole('button', { name: 'Start audio call' }).click();
      await expect(pageConstrained.locator('[data-call-status="FAILED"]')).toBeVisible();
      await expect(pageConstrained.locator('.matchmaking-call')).toContainText(/Could not access microphone or camera/i);
      await expect(pageConstrained.locator('[data-screen="matched"]')).toBeVisible();
      await expect.poll(() => backend.runtime.gateway.calls.gauges().active).toBe(0);
    } finally {
      await ctxConstrained.close().catch(() => {});
      await ctxDenied.close().catch(() => {});
    }
  } finally {
    await constrainedBrowser?.close().catch(() => {});
    await deniedBrowser?.close().catch(() => {});
    await vite?.stop();
    await backend.stop();
  }
});
