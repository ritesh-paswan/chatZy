# Step 1.30 — Real-Device WebRTC Compatibility and Cross-Network Readiness Audit

**Date:** 2026-12-25  
**Branch:** `feature/phase1-step1.6`  
**Scope:** Beyond-localhost real-browser, physical-hardware, STUN candidate-gathering, and reliability validation  
**Final Decision:** `STEP1.30_READINESS_PASS_WITH_BLOCKERS` *(desktop Chrome/Edge/Chromium, local physical device streaming, Wi-Fi STUN `srflx` gathering, and 3 reliability fixes verified locally; multi-device cross-network calls, Firefox/Android/iOS testing, and TURN relay remain unverified blockers for public launch)*

---

## 1. Devices and Browser Versions Actually Tested

All browser and device checks ran locally on the available Windows x64 workstation (`MediaTek MT7921 Wi-Fi 6` adapter, integrated Windows audio/camera endpoints). No external mobile phones or macOS/Linux hosts were connected (`ADB: none`).

| Target Platform / Browser | Availability & Exact Version Observed | Test Coverage & Disposition |
|---|---|---|
| Google Chrome (Desktop) | Installed: `159.0.8154.110` (`HeadlessChrome/159.0.0.0`) | **Tested** — Interop with Edge, physical hardware capture -> Edge decode, real `RTCRtpSender.replaceTrack`, STUN `srflx` gathering, permission revocation, offline reconnect |
| Microsoft Edge (Desktop) | Installed: `159.0.4402.78` (`Edg/159.0.0.0`) | **Tested** — Cross-browser caller & callee against Chrome, audio/video RTP & frame decoding, STUN `srflx` gathering, repeated calls, reconnect recovery |
| Chromium (`playwright`) | Installed: `159.0.8154.6` | **Tested** — Step 1.29 + Step 1.30 regression suites (`07-webrtc-calling.spec.js`) |
| Mozilla Firefox | Not installed locally | **Untested** — Support cannot be claimed |
| Android Chrome | Unavailable (`ADB: none`, no physical Android device attached) | **Untested** — Support cannot be claimed |
| iOS Safari | Unavailable (Windows workstation, no iPhone/macOS available) | **Untested** — Support cannot be claimed |

---

## 2. Physical Media Test Results

Read-only Windows device inventory confirmed desktop privacy consent (`microphone: Allow`, `webcam: Allow`) and active OS endpoints (default audio input array at `48000 Hz`, audio output speaker, integrated FHD webcam + configured Windows camera device at `1280x720`). Zero audio/video content was recorded or retained.

| Physical Media Check | Method & Browser | Observed Result |
|---|---|---|
| Local microphone & camera permission & track health | Chrome `159` & Edge `159` (`--use-fake-ui-for-media-stream`, no fake device flag) | Both opened `audio` (`readyState: "live"`, `sampleRate: 48000`) and `video` (`readyState: "live"`, `1280x720`) cleanly |
| Physical capture -> Remote cross-browser playback/decode | Chrome real physical mic+cam (`1280x720`, `48000 Hz`) calling Edge (`08` / scratch real-device run `task-11324`) | Connected (`pcConn: connected`); Chrome sent `225` audio pkts (`10,839` B) & `149` video pkts (`15,407` B, `133` frames); Edge decoded `225` audio pkts, `149` video pkts, `133` video frames (`320x180` initial scaling) |
| Mute / unmute & camera on / off | Chromium/Chrome/Edge `webrtc-call.js` & Playwright E2E | `track.enabled` toggled cleanly without dropping peer connections |
| Mid-call permission revocation & recovery | Chrome `grantPermissions([])` + CDP `Browser.setPermission('microphone', 'denied')` during `CONNECTED` video call (`task-11440` Test 6) | Browser fired native `'ended'` on tracks; UI transitioned cleanly to `FAILED` (`MEDIA_DEVICE_LOST`), stopped tracks, closed PC, moved Edge to `ENDED`, `active === 0`; re-grant allowed immediate new call |
| Physical USB unplug during active call | Cannot autonomously unplug soldered/internal workstation hardware | **Partially covered via proxy** (`track.ended` listener + real Chrome revocation firing native `'ended'`; manual external USB unplug remains untested) |

---

## 3. Network Combinations Tested

| Network Configuration | Executed? | Sanitized Result |
|---|---|---|
| Localhost loopback (`127.0.0.1`) Chrome <-> Edge & Chromium <-> Chromium | Yes | Passed — `CONNECTED` audio/video RTP media (`host` -> `host`, `udp`) |
| Single workstation Wi-Fi (`MediaTek MT7921 Wi-Fi 6`) public STUN probe (`stun:stun.l.google.com:19302`) | Yes (gathering only) | Chrome `159` and Edge `159` both gathered `srflx udp` candidates (`total: 18` each), exposing ICE budget starvation Defect #1 |
| Same Wi-Fi across two separate physical devices | **No** | Untested (single workstation only) |
| Different Wi-Fi networks | **No** | Untested — cross-network support **not** claimed |
| Wi-Fi to mobile hotspot | **No** | Untested — cross-network support **not** claimed |
| Cellular / mobile carrier network | **No** | Untested — cross-network support **not** claimed |

---

## 4. ICE Candidate Types Observed

Strictly sanitized candidate types only (no IP addresses, ports, SDPs, ICE ufrag/pwd, or auth tokens recorded):

- **Google Chrome `159` STUN gathering (`18` candidates observed for audio+video):**
  - Candidates `#1–#8`: `host` (`udp`)
  - Candidates `#9–#16`: `host` (`tcp`)
  - Candidates `#17–#18`: `srflx` (`udp`)
- **Microsoft Edge `159` STUN gathering (`18` candidates observed for audio+video):**
  - Candidates `#1–#8`: `host` (`udp`)
  - Candidates `#9–#10`: `srflx` (`udp`)
  - Candidates `#11–#18`: `host` (`tcp`)
- **Live local Chrome <-> Edge connection pair selected:** `host` -> `host` (`udp`, `state: succeeded`).
- **`relay` (TURN):** Not observed (no TURN server configured in free architecture).

---

## 5. Connection & Reliability Results

| Reliability Scenario | Verification Scope | Observed Result |
|---|---|---|
| Cross-browser Chrome <-> Edge audio & video (`host` UDP) | `e2e/08-webrtc-cross-browser.spec.js` Test 5 | Connected bidirectionally (`Chrome`: `59` audio / `66` video pkts, `22` frames; `Edge`: `60` audio / `77` video pkts, `23` frames; `0` errors) |
| Sibling tab creation / focus switch | Chrome opens foreground sibling `about:blank` tab via `bringToFront()` for `1s` during active video call | Connection stayed `CONNECTED`; inbound video packets continued incrementing smoothly (`task-11440`) |
| Temporary network loss + Socket.IO disconnect/reconnect recovery | `ctxA.setOffline(true)` + server `disconnect(true)` on active call -> `ctxA.setOffline(false)` -> re-match & new Edge->Chrome call (`task-11440` Test 6) | Active call/match cleaned up cleanly (`ended_idle`, `active === 0`), client recovered socket state when online, re-matched and completed fresh `CONNECTED` audio call |
| Joint `connectionState` / `iceConnectionState` interruption & recovery | `frontend/tests/webrtc-call.test.js` unit test | `iceConnectionState: 'disconnected'` surfaces `"Connection interrupted…"` even if `connectionState` lags at `'connected'`, recovers on `'connected'`, and fails cleanly on `'failed'` |
| Call termination during connection recovery | `endCall()` while interrupted/recovering (`CONNECTING`/`CONNECTED`) | Checked via Step 1.29/unit coverage: `endCall()` stops tracks, closes PC, emits `call:end`, transitions cleanly to `ENDED` |
| Audio/video track replacement (`RTCRtpSender.replaceTrack`) | Real Chrome -> Edge `sender.replaceTrack` (`task-11430`) + `webrtc-call.test.js` `manager.replaceTrack` | Real Chrome stayed `connected`, old track stopped (`ended`), Edge decoded frames grew `20 -> 40`; `manager.replaceTrack` swaps senders without renegotiation while preserving mute/camera state |
| Repeated calls (3 calls on one match) | `08-webrtc-cross-browser.spec.js` Test 5 (`Call 1` -> `Call 2` -> 10.5s window -> `Call 3`) | Exposes backend `GatewayRates.packet()` 20-packet/10s burst limit when >2 calls fire inside 10s (Section 6); passes cleanly when spaced past the 10s window |

---

## 6. Confirmed Defects, Corrections, and Operational Findings

### 6.1 Fixed Code Defects

1. **Defect #1 (High — Cross-Network STUN `srflx` Candidate Starvation):**
   - **Evidence:** On real Chrome `159`, `host udp` (#1–#8) + `host tcp` (#9–#16) consumed all `12` FIFO slots in `MAX_ICE_CANDIDATES_PER_CALL = 12` before `srflx` (#17–#18) arrived, which would drop 100% of external `srflx`/`relay` candidates on multi-adapter hosts.
   - **Correction (`frontend/src/matchmaking/call-protocol.js`, `frontend/src/matchmaking/webrtc-call.js`):** Added `parseIceCandidateMeta()` and ICE budget reservation (`MAX_HOST_ICE_CANDIDATES_PER_CALL = 8`, `MAX_HOST_TCP_ICE_CANDIDATES_PER_CALL = 2`, skipping redundant `host tcp` when `host udp` exists), reserving at least `4` dedicated slots for `srflx`/`prflx`/`relay` inside `MAX_ICE_CANDIDATES_PER_CALL = 12` without weakening backend limits.

2. **Defect #2 (High — Unhandled Mid-Call Device Loss & Permission Revocation + No `replaceTrack`):**
   - **Evidence:** Revoking browser permission in real Chrome fired `'ended'` on active `MediaStreamTrack`s (`permM:denied` -> `ended:audio`, `ended:video`), leaving the old call UI falsely stuck in `CONNECTED`.
   - **Correction (`frontend/src/matchmaking/webrtc-call.js`, `frontend/src/matchmaking/useMatchmaking.js`):** Added `attachLocalTrackListeners` with `intentionallyStoppedTracks` tracking so unexpected `'ended'` cleanly emits `call:end` (`reason: 'failed'`), stops all remaining tracks, closes the `RTCPeerConnection`, and shows `FAILED` (`MEDIA_DEVICE_LOST`). Added safe mid-call `replaceTrack(kind, constraints)` using `sender.replaceTrack()`.

3. **Defect #3 (Medium — `iceConnectionState` Divergence & Autoplay Handling):**
   - **Evidence:** `handleConnectionChange()` used `pc.connectionState || pc.iceConnectionState`, masking `iceConnectionState === 'disconnected'`/`'failed'` when `connectionState` lagged; `<audio>` lacked `playsInline` and guarded `.play()` invocation on dynamic `srcObject` binding.
   - **Correction (`frontend/src/matchmaking/webrtc-call.js`, `frontend/src/matchmaking/CallPanel.jsx`):** Evaluated `connectionState` and `iceConnectionState` jointly; added `playsInline` on `<audio>` and guarded `Promise.resolve(el.play()).catch(() => {})` on local/remote `srcObject` updates.

### 6.2 Observed Operational Findings Left Unchanged (Security Preservation)

- **Finding #4 — `GatewayRates.packet()` (`backend/src/matchmaking/gateway-policy.js:80`) Burst Cap (`20 packets / 10s`):** Confirmed in `task-11380` when `Call 1` + `Call 2` + `Call 3` ran inside ~6 seconds: Edge exceeded `20` packets in `10s`, triggering `server namespace disconnect` (`socket.disconnect(true)`). Even a single heavy ICE + active chat burst within 10s approaches 20 packets while individual limits allow `'call:ice': [[15, 10000]]` and `'chat:send': [[12, 10000]]`. Preserved intentionally to respect the Step 1.30 non-weakening security rule; recommend calibrating non-abuse WebRTC signaling packet accounting before broad multi-user rollout.
- **Playwright Windows Headless Capture Note:** Full Chrome/Edge `--headless=new` with `MediaFoundationD3D11VideoCapture` intermittently killed synthetic `fake_device_0` video streams across back-to-back launches until `--disable-gpu --disable-features=MediaFoundationD3D11VideoCapture` was supplied in `08-webrtc-cross-browser.spec.js`.

---

## 7. Untested Scenarios

The following remain unverified and block an unconditional production WebRTC sign-off:

1. End-to-end two-device media calls over **distinct Wi-Fi networks, Wi-Fi-to-mobile hotspot, same-Wi-Fi dual hardware, and cellular mobile networks**.
2. Actual `srflx` <-> `srflx` or `relay` <-> `relay` connected `RTCPeerConnection` calls between separate remote NAT hosts.
3. **Mozilla Firefox** desktop calling interoperability.
4. **Android Chrome** and **iOS Safari** real mobile calling, hardware orientation/backgrounding, OS interruption (incoming phone call), and mobile autoplay policies.
5. Physical manual unplugging of external USB headset/webcam mid-call.

---

## 8. Technical Assessment: Is TURN Required?

- **Localhost & single tested Wi-Fi NAT:** On the tested Windows Wi-Fi network, Google STUN (`stun:stun.l.google.com:19302`) returned `srflx udp` candidates cleanly, indicating a permissive cone NAT where STUN-only *can* traverse peer-to-peer if the remote peer is also behind a permissive cone/full-cone NAT.
- **Cross-network student launch reality (Yes — TURN is technically required):** Campus Wi-Fi networks frequently restrict arbitrary external UDP, and mobile carrier CGNAT / symmetric NAT routers drop unsolicited peer UDP packets (`srflx` fails `ICE` connectivity checks -> `WEBRTC_CONNECTION_FAILED`). Therefore, **a free or provisioned TURN (`relay`) server is technically required** for reliable cross-network calling across universities and mobile networks before enabling calling publicly.

---

## 9. Verification Runs (Post-Edit)

| Check | Outcome | Exact Totals |
|---|---|---|
| `npm --prefix frontend run test:e2e -- e2e/07-webrtc-calling.spec.js e2e/08-webrtc-cross-browser.spec.js` | **Pass** | **6 passed, 0 failed** (`1.2m`, exit `0`) |
| `npm --prefix frontend test` | **Pass** | **129 passed, 0 failed, 0 skipped** (`FE_EXIT=0`) |
| `npm --prefix backend test` | **Pass** | **923 passed, 0 failed, 0 skipped** (`BE_EXIT=0`) |
| Real Chrome -> Edge `RTCRtpSender.replaceTrack` live test (`scratch`) | **Pass** | `connState: "connected"`, old track `ended`, decoded frames `20 -> 40` |

---

**Final Decision:** `STEP1.30_READINESS_PASS_WITH_BLOCKERS`
