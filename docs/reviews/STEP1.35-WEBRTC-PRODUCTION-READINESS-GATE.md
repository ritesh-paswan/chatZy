# Step 1.35 — Independent WebRTC Production-Readiness Gate Report

- **Date:** 2026-12-25
- **Branch:** `feature/phase1-step1.6`
- **Executive Decision:** **`STEP1.35_LOCAL_VERIFICATION_PASS`**
- **Go / No-Go Verdict:**
  - **Local / Offline Verification:** **GO (`PASS`)**
  - **Controlled Staging Calling Readiness:** **NO-GO (Blocked pending live infrastructure, TURN relay, single-instance host, and cross-network validation)**
  - **Real Users / Public Production Release:** **NO-GO (`NOT READY`)**

---

## 1. Executive Summary

Across Steps 1.27 through 1.34, chatZy's 1:1 WebRTC audio/video calling system underwent feature implementation (`1.27`), independent security/lifecycle remediation (`1.28`: `F-1.28-1..6`), local two-browser Chromium RTP smoke testing (`1.29`), same-host Chrome <-> Edge interop and ICE slot reservation remediation (`1.30`), signaling flood-bucket recalibration (`1.31`), independent rate-limit security hardening (`1.32`: `F-1.32-1..3`), 14-scenario concurrency remediation (`1.33`: `F-1.33-1..3`), and 14-area privacy, retention, and shutdown hardening (`1.34`: `F-1.34-1..2`).

All code-level and local loopback verification criteria pass cleanly (`930/930` backend, `131/131` frontend, `6/6` Chromium/Chrome/Edge WebRTC E2E, `git diff --check` exit `0`). However, passing offline and single-host loopback tests does **not** establish staging or production readiness. Current calling uses public STUN only (no TURN relay), has zero multi-network or mobile/Firefox test evidence, and relies on strictly process-local server state alongside Phase A infrastructure blockers (no provisioned non-sleeping always-on single-instance host, isolated staging DB, verified custom domain, or external student email delivery).

Accordingly, this gate classifies WebRTC calling as **`STEP1.35_LOCAL_VERIFICATION_PASS`** and issues an explicit **NO-GO for both live staging calling claims and production user rollout** until the external infrastructure and cross-network/device blockers in Sections 5–9 are closed and re-verified live.

---

## 2. Independent Verification of Core Audit Criteria (Items 1–12)

| # | Audit Area | Observed Source & Runtime Evidence | Local Status | Staging / Production Gap |
| :-: | :--- | :--- | :---: | :--- |
| 1 | **Authentication & match ownership** | `backend/src/socket.js` authenticates WebSocket handshakes via `HttpOnly` JWT cookie; `events.js` `#authorize` validates DB session freshness; `events.js` `roomAuthority` & `#verifiedPartner` enforce `MatchState` single active owner socket (`OWNERSHIP_CONFLICT` vs `STALE_MATCH`) and distinct user/session IDs. | **Verified** | Requires live non-disposable TiDB & production `WEB_ORIGINS`/cookie setup. |
| 2 | **Signaling auth & Origin checks** | `backend/src/matchmaking/events.js` enforces `this.origins.has(origin)` on Socket.IO handshake & packet paths, `SessionFences` `status === 'OPEN'`, and `server.epoch` equality; `frontend/src/build-config.js` emits strict CSP `connect-src 'self' https://<api> wss://<api>` and `Permissions-Policy: camera=(self), microphone=(self), geolocation=()`. | **Verified** | Live Cloudflare Pages + Render/Fly TLS custom domain & cookie ITP/ETP behavior remain unverified (`Step 1.23Q`). |
| 3 | **ICE & global packet quotas** | `backend/src/matchmaking/gateway-policy.js` enforces `CONTROL_PACKETS_PER_10S = 20`, `ICE_PACKETS_PER_10S = 32` (entered strictly after synchronous `parseCallEvent('call:ice')` + active matched-owner check in `events.js`), `GLOBAL_PACKETS_PER_10S = 48`, shared `violations >= 3` disconnect escalation, and `'account': [[60, 60000]]`. Client caps gathering at `MAX_ICE_CANDIDATES_PER_CALL = 12` (reserving `>= 4` slots for `srflx`/`prflx`/`relay`). | **Verified** | Multi-network call/chat saturation under real packet loss/restarts needs live observation. |
| 4 | **Simultaneous-call handling** | `CallCoordinator.process()` (`call-signaling.js`) serializes concurrent `call:invite` attempts atomically (`CALL_INVITED` vs `INVALID_STATE`). Client `F-1.33-1` (`webrtc-call.js`) clears superseded `activePermissionEpoch` when `call:incoming` arrives mid-`getUserMedia()` and discards late prompt tracks as `stale_context`. | **Verified** | Cross-network glare over real RTT latency remains unverified. |
| 5 | **Disconnect, reconnect, logout, match termination** | `controller.js` `clearCallSignalTimers()` (`F-1.28-1`), `webrtc-call.js` `handleStateUpdate()` `IDLE` `activePermissionEpoch` reset (`F-1.33-2`), `events.js` `#pause`/`detach`/`notify('match:ended')` call clearing, `#retiredCallIds` non-reuse (`120s` TTL), and connection/epoch fencing terminate stale calls cleanly. | **Verified** | Real cellular/Wi-Fi handoff drops need separate-network field validation. |
| 6 | **Media permissions & device failures** | `call:incoming` triggers zero `getUserMedia` calls until explicit `acceptCall()`. CDP `Browser.setPermission` (`NotAllowedError`), missing-device errors, `localTrack` `'ended'` revocation recovery (`MEDIA_DEVICE_LOST`), and `RTCRtpSender.replaceTrack()` verified (`07`, `08`, `webrtc-call.test.js`). | **Verified (Proxy/Desktop)** | Live OS permission UX and physical external USB device hot-unplugging remain unverified across OSes/mobile. |
| 7 | **Resource cleanup & gateway shutdown** | `F-1.34-1` (`webrtc-call.js`) stops sender/receiver/transceiver tracks + clears `view` refs in `destroy()`. `F-1.34-2` (`events.js`, `runtime.js`) emits `call:ended` (`disconnect`) prior to `#closed = true` in `SocketGateway.shutdown()` and requires zero `calls` residue in `gatewayDrained`. `CallCoordinator`/`GatewayRates`/`RoomManager` enforce hard capacity caps and sweeps. | **Verified** | Long-duration memory/FD stability under sustained live production load not tested. |
| 8 | **Privacy & transient signaling data** | `backend/schema.sql` has zero WebRTC columns; `CallCoordinator` holds zero SDP/ICE text; `RequestLedger` is bypassed; repo scan + live spy tests confirm zero SDP/ICE/token/device leaks in DB, console, error responses, or browser storage. | **Verified** | Hosting provider proxy access logs remain subject to hosting operational config. |
| 9 | **Moderation & account suspension termination** | Verified over Socket.IO + HTTP in `webrtc-privacy-resource.test.js`: both `safety:block` (`SafetyCoordinator` -> `engine.fencePair` -> `match:ended`) and admin `account_suspended` (`#beginAccount` / `#afterSuspension` -> `disconnectAccount`) immediately drop `calls.active` to `0` and disconnect suspended clients. | **Verified** | Requires staged DB + admin account provisioning. |
| 10 | **Browser compatibility** | Tested cleanly locally on desktop Chrome `159`, Edge `159`, and Chromium `159` on Windows x64. **Firefox**, **Android Chrome**, and **iOS Safari** remain completely untested. | **Partial** | **Blocker:** Firefox, Android Chrome, and iOS Safari verification missing. |
| 11 | **STUN / TURN requirements** | Configured exclusively with `stun:stun.l.google.com:19302` (`call-protocol.js`). No TURN server or ephemeral TURN credential API exists. Single-host Wi-Fi gathered `srflx`, proving STUN discovery only on permissive cone NAT. | **STUN-Only** | **Blocker:** TURN relay required for symmetric NAT, strict campus Wi-Fi, and carrier CGNAT. |
| 12 | **Deployment architecture constraints** | `MatchState`, `CallCoordinator`, `RoomManager`, `SessionFences`, `SafetyCoordinator`, and `GatewayRates` are **strictly process-local in memory** (`MATCHMAKING_ENABLED=false` default in `config.js`). Running `>1` backend instance or overlapping zero-downtime deploys splits queues, breaks room authority, and triggers prior-epoch match termination (`fly.toml`). | **Architecture Hard-Pinned** | **Blocker:** Render Free sleeps after `15m` & overlaps deploys (mandates `MATCHMAKING_ENABLED=false`); Fly.io requires payment card past 7-day `$1` starter credit & strict `deploy-fly-single.mjs` execution. |

---

## 3. Reconciled Step 1.27–1.35 Test Evidence & Simulation Boundaries

### 3.1 Fresh Step 1.35 Test Runs Executed on Current Working Tree

All checks below ran cleanly against the post-Step-1.34 codebase (zero source edits during Step 1.35):

| Command | Scope | Total | Passed | Failed | Skipped | Exit Code | Execution Notes |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `npm --prefix frontend test` | Complete frontend unit/UI/WebRTC suite (`task-11820`) | `131` | `131` | `0` | `0` | `0` | Mocked DOM/PC/`getUserMedia`/sockets (`32.1s`). |
| `npm --prefix frontend run test:e2e -- e2e/07-webrtc-calling.spec.js e2e/08-webrtc-cross-browser.spec.js` | Playwright Chromium (`07`) & Chrome<->Edge (`08`) E2E WebRTC (`task-11820`) | `6` | `6` | `0` | `0` | `0` | Real RTP media over localhost UDP loopback with Chromium fake-device flags (`55.4s`). |
| `npm --prefix backend test` (Initial multi-suite batch `task-11820`) | Complete backend suite under combined multi-suite load | `930` | `929` | `1` | `0` | `1` | Transient timing failure in unrelated `tests/deploy-fly-single.test.js:1297` (`Step 1.20E` child-process spawn raced past `workerA` `300ms` release pause under parallel CPU contention); all WebRTC/matchmaking tests passed. |
| `npm --prefix backend test` (Clean rerun `task-11832`) | Complete backend offline & loopback suite (`backend/tests/*.test.js`) | `930` | `930` | `0` | `0` | `0` | Clean standalone verification (`35.3s`). |
| `git diff --check` + `Test-Path frontend/test-results` (`task-11832`) | Whitespace/conflict markers & leftover Playwright output check | — | — | — | — | `0` | Clean (`test-results` absent). |

### 3.2 Historical Reconciliation Across Steps 1.27–1.34

- **Step 1.27 (`STEP1.27_IMPLEMENTED`):** Initial implementation verified `922/922` backend, `127/127` frontend.
- **Step 1.28 (`STEP1.28_AUDIT_PASS_WITH_BLOCKERS`):** Resolved `F-1.28-1..6`; `923/923` backend, `128/128` frontend.
- **Step 1.29 (`STEP1.29_SMOKE_TEST_PASS`):** Introduced `07-webrtc-calling.spec.js` (`4/4` Chromium loopback RTP audio/video).
- **Step 1.30 (`STEP1.30_READINESS_PASS_WITH_BLOCKERS`):** Introduced `08-webrtc-cross-browser.spec.js` (`2/2` Chrome<->Edge), STUN `srflx` reservation (`>=4` slots), `MEDIA_DEVICE_LOST` recovery, and `replaceTrack()`; `923/923` BE, `129/129` FE, `6/6` E2E.
- **Step 1.31 (`STEP1.31_AUDIT_PASS_WITH_BLOCKERS`):** Added `ICE_PACKETS_PER_10S = 32` & `'call:ice': [[30, 10000]]`, removing artificial waits on consecutive calls; `925/925` BE, `129/129` FE, `6/6` E2E.
- **Step 1.32 (`STEP1.32_AUDIT_PASS_WITH_BLOCKERS`):** Resolved `F-1.32-1..3` (`parseCallEvent('call:ice')` + active-match gating before ICE bucket, `GLOBAL_PACKETS_PER_10S = 48`, bounded `#packets`); `925/925` BE, `129/129` FE, `6/6` E2E.
- **Step 1.33 (`STEP1.33_AUDIT_PASS_WITH_BLOCKERS`):** Resolved `F-1.33-1..3` (glare `activePermissionEpoch`, `IDLE` permission reset on logout/rematch, streamless remote track replacement) + `webrtc-concurrency.test.js`; `927/927` BE, `130/130` FE, `6/6` E2E.
- **Step 1.34 (`STEP1.34_AUDIT_PASS_WITH_BLOCKERS`):** Resolved `F-1.34-1..2` (PC sender/receiver/transceiver + `view` cleanup in `destroy()`, `SocketGateway.shutdown()` `call:ended` ordering + `gatewayDrained` call checks) + `webrtc-privacy-resource.test.js`; `930/930` BE, `131/131` FE, `6/6` E2E.

### 3.3 Identification of Tests Simulating Hardware or Network Behavior

| Test Layer | Real Components Exercised | Simulated / Mocked Components | What It Does **Not** Prove |
| :--- | :--- | :--- | :--- |
| **`backend/tests/*.test.js`** (`gateway-calls`, `gateway-contract`, `webrtc-concurrency`, `webrtc-privacy-resource`) | Express + Socket.IO server/client over real `127.0.0.1` sockets, JSON/UTF-8 frame parsing, `CallCoordinator`, `GatewayRates`, `RoomManager`, `SafetyCoordinator`. | `createIntegratedPool()` in-memory SQL store (no live TiDB TLS), fake monotonic clocks (`clock.advance`), deterministic SDP/ICE strings (no browser ICE engine). | Real browser media codecs, WAN RTT jitter, STUN/TURN NAT traversal, live TiDB RU contention. |
| **`frontend/tests/webrtc-call.test.js`** | `createCallManager`, `call-protocol.js`, `controller.js`, `state.js`, React `CallPanel` + `MatchmakingPanel` DOM binding. | Mock `RTCPeerConnection`, mock `navigator.mediaDevices.getUserMedia`, fake `MediaStream`/tracks, fake `MediaStream` fallback, fake timers, mock sockets. | Actual DTLS/SRTP crypto, OS audio/video device permissions, hardware encoding/decoding. |
| **`frontend/e2e/07-webrtc-calling.spec.js` & `08-webrtc-cross-browser.spec.js`** | Real Chromium `159`, Google Chrome `159`, Microsoft Edge `159` WebRTC stacks + real Opus/VP8 RTP encryption & frame decoding + real `createMatchmakingRuntime` + Vite server + real CDP permission revocation (`Browser.setPermission`). | Capture via `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`; single-host `127.0.0.1` UDP (`host` -> `host` candidates); `ctx.setOffline` + `createIntegratedPool` mock DB (note: Step 1.30 also ran a one-time scratch live physical Windows camera/mic Chrome->Edge test on the same host). | Separate-network STUN `srflx` connectivity, symmetric NAT / campus firewall / CGNAT traversal (`relay`), multi-hop packet loss, real USB hot-unplug, Firefox/Android/iOS behavior. |

---

## 4. Browser & Device Compatibility Matrix

| Browser / Platform | Tested Version | Verified Capabilities | Support Status |
| :--- | :--- | :--- | :--- |
| **Google Chrome (Desktop Windows)** | `159.0.8154.110` | Auth/signaling, Opus audio, `640x480` video interop w/ Edge, 3 consecutive calls `<10s`, CDP permission revocation recovery, STUN `srflx` gathering, scratch local physical hardware capture, `replaceTrack()`. | **Locally Verified (Loopback Only)** — External network untested |
| **Microsoft Edge (Desktop Windows)** | `159.0.4402.78` | Cross-browser caller/callee with Chrome, audio/video RTP decoding, STUN `srflx` gathering, sibling tab focus switch, offline reconnect recovery. | **Locally Verified (Loopback Only)** — External network untested |
| **Chromium (`playwright`)** | `159.0.8154.6` | Bidirectional audio/video calls, reject/hangup/leave cleanup, abrupt browser closure, CDP permission denial (`NotAllowedError`), constrained shell fallback. | **Locally Verified (Loopback Only)** |
| **Mozilla Firefox (Desktop)** | Not installed | SDP `offer`/`answer` dialect interop (`Chrome <-> Firefox`), mDNS/host/STUN/TURN handling, autoplay & `getUserMedia` UX. | **Untested — Support Not Claimed** |
| **Android Chrome** | Unavailable (`ADB: none`) | Mobile WebRTC media capture, bluetooth/earpiece routing, backgrounding/screen-lock lifecycle, cellular CGNAT/TURN traversal. | **Untested — Support Not Claimed** |
| **iOS Safari / WebKit** | Unavailable (No Apple/macOS hardware) | iOS `playsInline` autoplay gesture policies, Safari ITP cookie rules across custom subdomains, WebKit ICE/H.264 interop, OS call interruption recovery. | **Untested — Support Not Claimed** |

---

## 5. Verified Capabilities

- Cookie-authenticated, origin-restricted, session-fenced WebRTC signaling scoped strictly to the two currently matched active sockets (`#verifiedPartner` + `RoomManager.verifyActiveMatch`).
- Bounded signaling schemas, byte limits (`24 KB` Socket.IO buffer, `16 KB` offer/answer, `2 KB` ICE, `1 KB` control), and three-layer rate protection (`20/10s` control, `32/10s` verified `call:ice`, `48/10s` global, `60/60s` per-account) resilient against both legitimate multi-call bursts and malformed/idle/secondary-tab floods.
- Deterministic client concurrency safety across glare invites (`F-1.33-1`), logout/rematch mid-permission races (`F-1.33-2`), remote track replacement (`F-1.33-3`), rapid repeated `endCall`/`rejectCall`, and unexpected PC/socket/unmount teardown (`F-1.34-1`).
- Strict zero-persistence privacy guarantee (no SDP/ICE in DB, logs, analytics, errors, or browser storage) plus immediate call termination on `safety:block`, admin suspension, logout, session revocation, match switch, and gateway shutdown (`F-1.34-2`).

---

## 6. Missing Infrastructure & External Deployment Blockers

1. **No TURN (`relay`) Infrastructure (STUN-Only Calling):**
   - `DEFAULT_ICE_SERVERS` points only to `stun:stun.l.google.com:19302`. Real student calls across symmetric NATs, university Wi-Fi firewalls blocking arbitrary UDP, and carrier CGNAT will fail without an authenticated TURN (`relay`) server + ephemeral REST credential API (`username`/`credential` minted strictly for matched active callers).
2. **Process-Local State Requires Strictly Single-Instance Backend Hosting (`STEP1.23Q` Blockers Open):**
   - `MatchState`, `CallCoordinator`, `RoomManager`, and `GatewayRates` reside strictly in single-process memory. Deploying `>1` instance or overlapping rolling deploys breaks call/match authority and triggers prior-epoch match termination (`fly.toml`).
   - Current zero-cost staging candidates do not satisfy always-on calling: **Render Free** sleeps after `15m` idle and performs overlapping deployments (requiring `MATCHMAKING_ENABLED=false`), while **Fly.io** requires a payment method beyond its 7-day `$1` starter credit and relies on `deploy-fly-single.mjs` operator discipline.
3. **Unprovisioned Non-Disposable Staging Prerequisites (`Step 1.23Q` Categories 1–8):**
   - No live isolated staging TiDB cluster migrated via `migrate-staging.js`, no verified non-PSL custom domain (`app.<domain>` / `api.<domain>`), no live `Resend` institutional `.edu` inbox delivery validation, and no live `TRUST_PROXY_HOPS` / load-balancer timeout calibration exist yet.
4. **No Multi-Network or Unsupported-Client Validation:**
   - Zero actual separate-network calls (Wi-Fi <-> distinct Wi-Fi, Wi-Fi <-> cellular hotspot, dual mobile) and zero Firefox / Android Chrome / iOS Safari calls have ever executed.

---

## 7. Security Findings Disposition

All local security, privacy, isolation, and rate-limit defects surfaced across Steps 1.28–1.34 (`F-1.28-1..6`, `F-1.32-1..3`, `F-1.33-1..3`, `F-1.34-1..2`) are **remediated and regression-tested** with zero open code vulnerabilities locally. Operational security considerations remaining for staging/production:
- TURN credential provisioning (when added) must generate short-lived per-user HMAC TURN credentials only for authenticated active calls—never static shared credentials embedded in the frontend bundle.
- Production `MATCHMAKING_ENABLED` must remain `false` until dedicated single-instance deployment controls, live database admission budgets, and TURN connectivity are proven.

---

## 8. Explicit Go / No-Go Recommendation

| Target Stage | Recommendation | Basis |
| :--- | :---: | :--- |
| **Offline Development & Local Verification** | **GO (`STEP1.35_LOCAL_VERIFICATION_PASS`)** | `930/930` backend, `131/131` frontend, `6/6` Chrome/Edge/Chromium loopback WebRTC E2E pass; zero open code defects. |
| **Controlled Staging (with WebRTC Enabled)** | **NO-GO Today** | Do not enable `MATCHMAKING_ENABLED=true` or advertise staging calling without (a) single-instance non-sleeping compute host, (b) isolated migrated TiDB staging DB + custom domain/Resend, and (c) external cross-network smoke verification. |
| **Production / Real Users** | **NO-GO (`NOT READY`)** | Blocked by missing TURN relay for symmetric NATs/campus firewalls, untested Firefox/Android/iOS clients, unverified separate-network RTP telemetry, and single-instance vertical architecture limits. |

---

## 9. Exact Next Actions Required Before Real Users Can Use Calling

1. **Provision Phase 0 Single-Instance Staging Infrastructure (Keep `MATCHMAKING_ENABLED=false` Initially):**
   - Secure an approved domain (`app.<domain>`, `api.<domain>`), provision a dedicated non-sleeping single-instance backend host (`Fly.io` `chatzy-api-staging` enforced via `deploy-fly-single.mjs`, or equivalent strictly 1-instance host — **never** multi-instance or `Render Free` overlapping deploy for matchmaking), migrate an isolated TiDB staging database via `migrate-staging.js`, configure Resend custom-domain OTP delivery, and calibrate live `TRUST_PROXY_HOPS` and HTTP timeouts.
2. **Deploy & Integrate Authenticated Ephemeral TURN Infrastructure:**
   - Provision a low-latency regional TURN server (e.g., coturn with time-bounded HMAC `turn:` / `turns:` TLS 443 relay support) and add an authenticated backend endpoint delivering short-lived `iceServers` only to active verified callers without caching credentials in browser storage.
   - Update Cloudflare Pages CSP (`connect-src`) if signaling or ICE telemetry endpoints change, without loosening `script-src` or `frame-ancestors`.
3. **Execute Controlled Closed-Beta Cross-Network & Cross-Device Matrix:**
   - Run real two-device calling verification across **separate physical networks**: Wi-Fi <-> Wi-Fi, Wi-Fi <-> cellular hotspot, cellular <-> symmetric NAT / strict university firewall (`relay` candidate verification in `getStats()`), confirming DTLS/SRTP stability, echo cancellation, and CPU/RAM footprint on real `1` vCPU / `512 MB` backend container limits (`fly.toml`).
4. **Verify Currently Untested Browsers & Physical Hardware Scenarios:**
   - Execute real-device tests on **Mozilla Firefox (Desktop)**, **Android Chrome**, and **iOS Safari**, including backgrounding/screen-lock, cellular handoffs, Safari `7-day` cookie/autoplay behavior, and physical USB headset/webcam hot-unplugging mid-call.
5. **Pass a Post-TURN Live Pre-Launch Gate Before Enabling `MATCHMAKING_ENABLED=true` for Users:**
   - Obtain empirical call setup success rate, TURN relay usage, crash-free teardown telemetry, and rollback drill verification on live staging before granting access to real students.
