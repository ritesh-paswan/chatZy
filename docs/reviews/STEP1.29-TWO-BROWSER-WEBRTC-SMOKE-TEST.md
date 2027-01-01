# Step 1.29 — Controlled Two-Browser WebRTC Audio/Video Smoke Test Report

**Date:** 2026-12-24  
**Branch:** `feature/phase1-step1.6`  
**Scope:** Controlled local two-browser WebRTC smoke test of Step 1.27 and Step 1.28 audio/video calling  
**Final Classification:** `STEP1.29_SMOKE_TEST_PASS` *(local loopback & synthetic browser media scope; cross-network STUN/TURN and physical hardware remain out of scope)*

---

## 1. Executive Summary

The controlled two-browser WebRTC audio and video smoke test passed locally across all 4 automated Playwright end-to-end test scenarios (`frontend/e2e/07-webrtc-calling.spec.js`), confirming both signaling and genuine encrypted peer-to-peer RTP/RTCP media exchange between two isolated authenticated browser sessions running in headless Chromium (`HeadlessChrome/159.0.8154.6`).

- **Signaling vs. actual media verified:** Both browsers moved beyond Socket.IO state transitions to genuine `RTCPeerConnection` `connected` / `iceConnectionState: connected` / `signalingState: stable` states, negotiated SDP `offer`/`answer`, selected `udp` `host`/`host` ICE candidate pairs, and exchanged live inbound and outbound audio packets and decoded `640x480` video frames.
- **Zero-cost architecture & offline boundaries preserved:** No new packages were installed, `.env` files were neither read nor modified, no live TiDB database was contacted, `MATCHMAKING_ENABLED` remains disabled by default in `backend/src/config.js`, and no paid TURN servers were introduced (`DEFAULT_ICE_SERVERS` uses `stun:stun.l.google.com:19302` only).
- **Important scope limit:** Because this test ran on a single Windows host with Chromium's built-in fake media capture (`--use-fake-device-for-media-stream`), it validates signaling, permission boundaries, real browser WebRTC media pipelines, and local `host`/`host` loopback transport—**not** physical microphone/camera hardware, WAN STUN `srflx` reflexivity, or TURN `relay` traversal across symmetric NATs or institutional firewalls.

---

## 2. Phase 1 — Environment & Configuration Inspection

| Component | Verified Artifact / Configuration | Result |
|---|---|---|
| Backend startup scripts | `backend/package.json`: `"dev": "node --watch src/server.js"`, `"start": "node src/server.js"` | Verified; default `MATCHMAKING_ENABLED` remains `false` in runtime config |
| Frontend startup & E2E scripts | `frontend/package.json`: `"dev": "vite --host 127.0.0.1"`, `"test": "node --test tests/*.test.js"`, `"test:e2e": "playwright test"` | Verified |
| Local E2E test harness | `frontend/e2e/helpers/e2e-servers.js`: `startRealBackend({ enabled: true, webOrigins })` + `startViteFrontend({ apiUrl, port })` | Uses in-process `createIntegratedPool()` (offline store, zero TiDB contact) and `getLatestOtp()` for real OTP auth |
| Browser automation | `@playwright/test` `^1.65.2` already installed in `frontend/node_modules`; preinstalled Chromium (`HeadlessChrome/159.0.8154.6`) | Already present; zero package installations performed |
| WebRTC ICE config | `frontend/src/matchmaking/call-protocol.js`: `DEFAULT_ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }]` | Free public STUN only; no paid TURN credentials |
| Media device emulation | Granted contexts: `['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']`; constrained & permission-denied contexts omit `--use-fake-ui-for-media-stream` | Avoids mocking `RTCPeerConnection` or `getUserMedia` error logic |

---

## 3. Phase 2 & Phase 3 — Two-Browser Functional & Negative Verification

Executed via:
`npm --prefix frontend run test:e2e -- e2e/07-webrtc-calling.spec.js`

Observed suite result: **`4 passed (35.7s)`**, exit code `0`. Note: Tests were split cleanly across isolated ephemeral `startRealBackend` instances (at most 2 students per backend) so production IP OTP rate limiting stayed enabled (`rateLimitEnabled: true`) without triggering 429 cross-test exhaustion.

### 3.1 Functional Lifecycle (Phase 2)

1. **Authenticated match join & zero upfront permissions:** Two separate `BrowserContext` sessions (`ctxA`, `ctxB`) completed OTP sign-in, queued, and reached `[data-screen="matched"]` with `0` `getUserMedia()` calls prior to calling and `0` `getUserMedia()` calls on callee B while `[data-call-status="INCOMING"]` was ringing.
2. **Audio call + bidirectional media + mic toggle + teardown:**
   - Student A initiated audio call (`OUTGOING`), Student B received `INCOMING` and accepted.
   - Both reached `CONNECTED` with live `audio` tracks (`readyState: "live"`, `enabled: true`), non-paused remote `<audio>` elements (`hasSrcObject: true`), and active inbound/outbound audio RTP packet/byte counts on both sessions.
   - Student A muted (`enabled: false`) and unmuted (`enabled: true`) the microphone track cleanly.
   - Ending the call transitioned both sessions to `ENDED`, closed both `RTCPeerConnection` instances (`connectionState: "closed"`), stopped all local tracks (`readyState: "ended"`), and returned backend `gateway.calls.gauges().active` to `0`.
3. **Sequential video call after prior call + camera toggle + cleanup:**
   - After dismissing `ENDED`, Student A initiated a video call on the same match (`Start video call`), Student B accepted, and both reached `CONNECTED` (`pcCount: 2`).
   - Both browsers rendered remote (`muted: false`) and local preview (`muted: true`) `<video>` elements at `640x480` with `paused: false` and live audio+video RTP transmission and decoded frames.
   - Student A toggled camera off (`enabled: false`) and back on (`enabled: true`).
   - Ending the call transitioned both peers to `ENDED`, closed both `RTCPeerConnection`s, stopped all tracks (`ended`), and logged `0` uncaught `pageerror` exceptions.

### 3.2 Negative & Failure Cases (Phase 3)

| Case | Scenario Exercised | Observed Behavior & Assertions Verified | Outcome |
|---|---|---|---|
| 1. Incoming rejection | B clicks `Decline incoming call` while `INCOMING` | Both A & B transition to `ENDED`; server `calls.gauges().active === 0` | Pass |
| 2a. Genuine browser permission denial | Full Chromium (`channel: 'chromium'`, headless, no fake UI flag) with CDP `Browser.setPermission` (`microphone` -> `denied`) | Chromium raises genuine `NotAllowedError: Permission denied` without JS error mocking; UI shows `FAILED` (`"Microphone or camera permission was denied..."`), preserves `[data-screen="matched"]`, and `active === 0` | Pass |
| 2b. Constrained headless environment | `chrome-headless-shell` (`headless: true`, no `--use-fake-ui-for-media-stream`) attempts `Start audio call` | Chromium raises `NotSupportedError: Not supported`; UI shows `FAILED` (`"Could not access microphone or camera. Check permissions and try again."`), preserves match, and `active === 0` | Pass |
| 3. Peer browser closes mid-call | During active `CONNECTED` video call, peer B executes `ctxB.close()` and `browserB.close()` abruptly without clicking End/Leave | Surviving peer A cleanly moves to `[data-screen="ended_idle"]`, `pc.connectionState === "closed"`, all local tracks transition to `ended`, server `calls.gauges().active === 0`, and `errorsA === []` | Pass |
| 4. Match ends during active call | During active `CONNECTED` video call, Student A clicks `Leave current match` | Both A & B transition to `[data-screen="ended_idle"]`, both `RTCPeerConnection`s become `"closed"`, all local tracks end, and `calls.gauges().active === 0` | Pass |
| 5. Repeated end-call action | Simultaneous double click on `End active call` during active video call | Idempotent single termination to `ENDED` on both sides, `closed` PCs, `ended` tracks, `0` page errors | Pass |
| 6. Socket disconnect during signaling | Re-matched pair; A clicks `Start audio call` -> A `OUTGOING`, B `INCOMING` -> server disconnects `sockA.disconnect(true)` | B cleanly transitions to `[data-screen="ended_idle"]`, A local tracks are `ended`, `calls.gauges().active === 0` | Pass |
| 7. New call after prior call ends | Audio call completes (`ENDED`) -> Dismiss -> Video call initiated & accepted on same match | New `RTCPeerConnection` (`pcCount: 2`), `CONNECTED`, live tracks and decoded `640x480` frames | Pass |

---

## 4. Phase 4 — Sanitized Media & Network Diagnostics

Telemetry was collected directly inside `07-webrtc-calling.spec.js` via `RTCPeerConnection.getStats()` and HTMLMediaElement inspection without logging SDP text, ICE candidate strings, ufrag/pwd credentials, local ports/IPs, tokens, or personal data.

### 4.1 Observed Audio Call Snapshot (`CONNECTED`, Test 1)

| Metric | Caller A (`DIAG_AUDIO_A`) | Callee B (`DIAG_AUDIO_B`) |
|---|---|---|
| Browser Engine (`navigator.userAgent`) | `HeadlessChrome/159.0.8154.6` (Windows x64) | `HeadlessChrome/159.0.8154.6` (Windows x64) |
| PeerConnection States | `connectionState: "connected"`, `iceConnectionState: "connected"`, `signalingState: "stable"` | `connectionState: "connected"`, `iceConnectionState: "connected"`, `signalingState: "stable"` |
| SDP Negotiation | `localDescType: "offer"`, `remoteDescType: "answer"` | `localDescType: "answer"`, `remoteDescType: "offer"` |
| Selected ICE Candidate Pair | `state: "succeeded"`, `nominated: true`, `host` -> `host`, `protocol: "udp"` | `state: "succeeded"`, `nominated: true`, `host` -> `host`, `protocol: "udp"` |
| Local Audio Track | `kind: "audio"`, `readyState: "live"`, `enabled: true` | `kind: "audio"`, `readyState: "live"`, `enabled: true` |
| Remote `<audio>` Element | `paused: false`, `hasSrcObject: true`, remote `audio` track `live` (`enabled: true`) | `paused: false`, `hasSrcObject: true`, remote `audio` track `live` (`enabled: true`) |
| Inbound RTP (`inbound-rtp.audio`) | `packetsReceived: 32`, `bytesReceived: 1433` | `packetsReceived: 33`, `bytesReceived: 1575` |
| Outbound RTP (`outbound-rtp.audio`) | `packetsSent: 32`, `bytesSent: 1534` | `packetsSent: 33`, `bytesSent: 1473` |

### 4.2 Observed Video Call Snapshot (`CONNECTED`, Test 1 — Second Call on Same Match)

| Metric | Caller A (`DIAG_VIDEO_A`) | Callee B (`DIAG_VIDEO_B`) |
|---|---|---|
| `pcCount` / Call State | `pcCount: 2`, `callStatus: "CONNECTED"` | `pcCount: 2`, `callStatus: "CONNECTED"` |
| Prior Call Tracks vs. Active Tracks | 1 prior `audio` track `ended`; active `audio` & `video` tracks `live` (`enabled: true`) | 1 prior `audio` track `ended`; active `audio` & `video` tracks `live` (`enabled: true`) |
| PeerConnection & Negotiation | `connected` / `connected` / `stable` (`offer` / `answer`) | `connected` / `connected` / `stable` (`answer` / `offer`) |
| Selected ICE Candidate Pair | `state: "succeeded"`, `nominated: true`, `host` -> `host`, `protocol: "udp"` | `state: "succeeded"`, `nominated: true`, `host` -> `host`, `protocol: "udp"` |
| `<video>` Rendering | Remote (`muted: false`) & Local (`muted: true`): `paused: false`, `hasSrcObject: true`, `640x480` | Remote (`muted: false`) & Local (`muted: true`): `paused: false`, `hasSrcObject: true`, `640x480` |
| Inbound Audio / Video RTP | Audio: `7` pkts / `241` B; Video: `12` pkts / `6280` B / `framesDecoded: 2` | Audio: `7` pkts / `241` B; Video: `12` pkts / `6280` B / `framesDecoded: 2` |
| Outbound Audio / Video RTP | Audio: `7` pkts / `241` B; Video: `12` pkts / `6280` B / `framesSent: 2` | Audio: `7` pkts / `241` B; Video: `12` pkts / `6280` B / `framesSent: 2` |

### 4.3 Verified vs. Unverified Media/Network Scope

- **Verified:** End-to-end Socket.IO room-scoped call signaling, SDP offer/answer exchange, ICE candidate relay & caps, genuine Chromium WebRTC DTLS/SRTP encryption, Opus audio packet exchange, `640x480` bidirectional video frame encode/decode, lazy permission prompts, mute/camera track toggling, and deterministic teardown across disconnects, browser closure, match termination, and permission failures.
- **Not Verified Locally (Requires Physical Devices / Multi-Network Staging):**
  1. Real physical microphone/camera hardware capture, acoustic echo cancellation, and hardware driver behavior under OS constraints.
  2. Public STUN server-reflexive (`srflx`) candidate resolution between browsers on two separate external networks.
  3. Symmetric NAT / campus-firewall traversal (which STUN-only cannot guarantee without a future TURN `relay` server).

---

## 5. Regression Verification & Workspace Checks

All checks below were executed cleanly after the final edit to `frontend/e2e/07-webrtc-calling.spec.js`:

| Check Command | Scope | Result |
|---|---|---|
| `npm --prefix frontend run test:e2e -- e2e/07-webrtc-calling.spec.js` | Step 1.29 two-browser WebRTC Playwright suite | **4 passed, 0 failed** (`35.7s`, exit `0`) |
| `npm --prefix frontend test` | Complete offline frontend unit/UI/WebRTC suite | **128 passed, 0 failed** (`34.3s`, exit `0`) |
| `npm --prefix backend test` | Complete offline backend suite | **923 passed, 0 failed** (`35.6s`, exit `0`) |
| Temporary run artifacts check (`git status --short test-results`) | Ensure no temporary Playwright output directories remain in repository | Clean (empty output) |

---

**Final Status:** `STEP1.29_SMOKE_TEST_PASS`
