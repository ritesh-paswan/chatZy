# Step 1.33 — Independent WebRTC Lifecycle and Concurrency Audit Report

- **Date:** 2026-12-25
- **Branch:** `feature/phase1-step1.6`
- **Decision:** **`STEP1.33_AUDIT_PASS_WITH_BLOCKERS`**
- **Scope:** Adversarial offline/local concurrency, race-condition, cleanup, stale-signaling, and cross-match isolation audit across backend and frontend WebRTC calling modules (`CallCoordinator`, Socket.IO gateway, `RoomManager`, `MatchEngine`, `createCallManager`, `createMatchmakingController`, `useMatchmaking`, and `CallPanel`).

---

## 1. Executive Summary

An independent lifecycle and concurrency review of the chatZy WebRTC audio/video calling implementation across backend signaling (`backend/src/matchmaking/call-signaling.js`, `events.js`, `gateway-policy.js`, `rooms.js`, `engine.js`, `state.js`) and frontend call orchestration (`frontend/src/matchmaking/webrtc-call.js`, `call-protocol.js`, `controller.js`, `state.js`, `useMatchmaking.js`, `CallPanel.jsx`) verified that server-side state, room ownership, retired `callId` fencing (`#retiredCallIds`), and match-end cleanup prevent cross-match/cross-tab/revived-call attacks, while uncovering **three real client-side concurrency/lifecycle defects (`F-1.33-1`, `F-1.33-2`, `F-1.33-3`)**.

All three client defects were fixed in `frontend/src/matchmaking/webrtc-call.js` with deterministic regression tests added in `frontend/tests/webrtc-call.test.js` and integrated Socket.IO concurrency tests added in `backend/tests/webrtc-concurrency.test.js`. Post-remediation verification passed across targeted backend (`143/143`), targeted frontend (`8/8`), full backend (`927/927`), full frontend (`130/130`), and Playwright Chromium/Chrome/Edge WebRTC E2E (`6/6`) suites.

The audit finishes as **`STEP1.33_AUDIT_PASS_WITH_BLOCKERS`** rather than unconditional pass solely because cross-network NAT traversal (no TURN infrastructure) and non-Chromium/hardware environments (Firefox, Android Chrome, iOS Safari, and physical USB media device hot-unplugging) remain unverified in this offline local environment.

---

## 2. Findings & Applied Remediations

| Finding | Severity | Scenario(s) | Root Cause Observed | Fix Applied | Verification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`F-1.33-1`** | **Medium** | Simultaneous call glare (`1`) | In `frontend/src/matchmaking/webrtc-call.js`, `handleServerSignal('call:incoming')` bumped `callEpochSeq += 1` when interrupting an `IDLE` `startCall()` awaiting `getUserMedia()`, but left `activePermissionEpoch` pointing to the superseded prompt. Calling `acceptCall()` before the superseded prompt settled failed immediately with `invalid_state`. | Cleared `activePermissionEpoch = null;` immediately inside `call:incoming` transition alongside `callEpochSeq += 1;`. Late resolution of the superseded prompt sees `isContextActive` return `false` (`stale_context`), stops acquired tracks, and does not overwrite `activePermissionEpoch`. | `frontend/tests/webrtc-call.test.js` (`F-1.33-1` glare case). |
| **`F-1.33-2`** | **Medium** | Logout / match change during `getUserMedia()` (`4`, `10`) | In `frontend/src/matchmaking/webrtc-call.js`, `handleStateUpdate()` skipped calling `resetToIdle()` when `view.status === 'IDLE'`, `localStream === null`, `activePc === null`, and `boundMatchId === null`, even if `activePermissionEpoch !== null` (`startCall()` awaiting `getUserMedia()`). Logout or `match:ended` followed by rapid rematch left `activePermissionEpoch` set. | Expanded `handleStateUpdate()` teardown guard to include `\|\| activePermissionEpoch !== null` so `resetToIdle()` bumps `callEpochSeq` and clears `activePermissionEpoch = null` immediately. | `frontend/tests/webrtc-call.test.js` (`F-1.33-2` logout & IDLE match-end rematch cases). |
| **`F-1.33-3`** | **Medium** | Remote track replacement (`11`) | In `frontend/src/matchmaking/webrtc-call.js`, streamless `pc.ontrack` (`evt.streams = []`) appended `remoteStream.addTrack(evt.track)` without removing or stopping an earlier track of the same `kind`, allowing superseded video/audio tracks to accumulate in `remoteStream`. | Updated streamless `pc.ontrack` handling (both `MediaStream` and fallback wrapper modes) to stop and remove existing `remoteStream` tracks of the same `kind` (`t !== evt.track && t.kind === evt.track.kind`), construct a fresh `MediaStream` when replacing a same-kind track, and increment `remoteStreamVersion`. | `frontend/tests/webrtc-call.test.js` (`F-1.33-3` `MediaStream` + `CallPanel` `<video>.srcObject` & wrapper fallback). |

---

## 3. Adversarial Scenario Verification Matrix (Scenarios 1–14)

| # | Scenario | Backend Behavior & Evidence | Frontend Behavior & Evidence | Result |
| :-: | :--- | :--- | :--- | :--- |
| 1 | Both users initiate calls simultaneously (glare) | Concurrent `call:invite` serializes synchronously in `CallCoordinator`: strictly one returns `CALL_INVITED` (`active: 1`), loser receives `INVALID_STATE`; retired winner `callId` cannot be reused (`webrtc-concurrency.test.js` Test 1). | Incoming invite clears superseded `activePermissionEpoch` (`F-1.33-1`), allowing immediate `acceptCall()`; late `startCall()` `getUserMedia` resolution stops tracks and yields `{ ok: false, reason: 'stale_context' }` (`webrtc-call.test.js` Test 8). | **PASS** |
| 2 | One accepts while the other rejects / cancels | Concurrent `call:accept` vs `call:end(cancel)` and `call:reject` serialize cleanly in `CallCoordinator`; retired call refuses subsequent `call:offer`/`call:accept`/`call:end` and leaves `active: 0` (`webrtc-concurrency.test.js` Test 1). | `rejectCall()` / `endCall()` bumps `callEpochSeq`, clears `activePermissionEpoch`, stops late tracks on `getUserMedia` settle, and suppresses duplicate outbound signals (`webrtc-call.test.js` Test 8). | **PASS** |
| 3 | Match ends during ICE gathering | `events.js` clears match calls (`calls.clearMatch`) on `match:ended`; late `call:ice` rejects closed (`gateway-calls.test.js`, `webrtc-concurrency.test.js` Test 2). | `handleStateUpdate()` detects match loss/`match:ended`, calls `resetToIdle()`, stops tracks, closes `RTCPeerConnection`, and clears ICE/ring timers (`webrtc-call.test.js` Test 4 & Test 6; `07-webrtc-calling.spec.js` Test 2). | **PASS** |
| 4 | Logout during `getUserMedia` permission prompt | Auth/session invalidation terminates active sockets and clears connection calls (`gateway-calls.test.js`). | With `F-1.33-2`, `controller.logout()` triggers `resetToIdle()` even from `IDLE` while `getUserMedia` awaits; late stream tracks stop immediately, zero `call:invite` is emitted, and call stays `IDLE` (`webrtc-call.test.js` Test 8). | **PASS** |
| 5 | Socket disconnect during offer/answer negotiation | `u3.client.io.engine.close()` mid-offer immediately triggers `match:ended` (`partner_left`) to surviving peer `u1`, drops `calls.gauges().active` to `0`, and rejects post-reconnect `call:answer`/`call:ice` for old `callId` (`webrtc-concurrency.test.js` Test 2). | `sock.disconnect()` closes active `RTCPeerConnection`, stops local/remote tracks, clears call timers, and returns call state cleanly (`webrtc-call.test.js` Test 8). | **PASS** |
| 6 | Reconnect while old ICE packets remain queued | Reconnected socket or old match partner emitting stale `call:ice` is rejected (`ok: false`) without emitting packets to current call peers (`webrtc-concurrency.test.js` Test 2). | Reconnected session ignores stale `call:ice` for prior `callId`/`matchId`; subsequent call starts with `addedIce.length === 0` (`webrtc-call.test.js` Test 8; `08-webrtc-cross-browser.spec.js` Test 6). | **PASS** |
| 7 | Old call ends after a new call has started | Emitting `call:end` carrying retired `c1` while `cid` is active rejects closed (`ok: false`) and leaves `cid` undisturbed (`active: 1`) (`webrtc-concurrency.test.js` Test 2). | Incoming `call:ended` / `call:rejected` with non-matching `callId` or `matchId` is ignored while `CALL_B` stays `INCOMING` (`webrtc-call.test.js` Test 8). | **PASS** |
| 8 | Rapid repeated End and Reject actions | Concurrent `Promise.all([call:reject, call:reject])` emits `CALL_REJECTED` strictly once; duplicate rejects fail closed and subsequent `call:end` cannot act (`webrtc-concurrency.test.js` Test 1). | Concurrent `Promise.all([endCall(), endCall()])` and `Promise.all([rejectCall(), rejectCall()])` emit `call:end` / `call:reject` once each via in-flight dedupe (`webrtc-call.test.js` Test 8). | **PASS** |
| 9 | Multiple tabs attempt calls for the same account | Secondary tab (`session 1021` for `user 1`) receives `OWNERSHIP_CONFLICT` on `call:offer`/`call:ice`/`call:end` and receives zero call events; active call stays intact (`webrtc-concurrency.test.js` Test 1; `gateway-calls.test.js`). | Passive sibling tabs (`ownership !== 'self'`) have `currentMatchId === null`, keeping calling controls inert (`webrtc-call.js`, `08-webrtc-cross-browser.spec.js` Test 5). | **PASS** |
| 10 | User switches matches while a call is active | `u1` executes `match:skip` mid-call on `match1`, immediately dropping `calls.gauges().active` to `0`, pairs with `u3` into `match2`, and completes 5 calls while `u2`'s old `match1`/`c1` signals fail closed (`webrtc-concurrency.test.js` Test 2). | Direct snapshot switch `MATCH_A -> MATCH_B` while `CONNECTED` immediately closes `pcGlare`, stops local/remote audio+video tracks, and permits immediate calling on `MATCH_B` (`webrtc-call.test.js` Test 8). | **PASS** |
| 11 | Remote track replacement during active playback | Media track replacement is peer-to-peer over existing negotiated call (`gateway-calls.test.js`). | With `F-1.33-3`, streamless `ontrack` replaces and stops older same-`kind` track, keeps opposite kind live, bumps `remoteStreamVersion`, and updates `<video>.srcObject` in `CallPanel` (`webrtc-call.test.js` Test 8). | **PASS** |
| 12 | Browser tab closes unexpectedly | Tab termination / transport close triggers `match:ended` (`partner_left`), clears active calls (`active: 0`), and leaves zero residue (`webrtc-concurrency.test.js` Test 2, `07-webrtc-calling.spec.js` Test 3). | Component unmount (`useMatchmaking` -> `manager.destroy()` + `controller.destroy()`) clears all timers (`timers.tasks.size === 0`), stops all media tracks, and closes all `RTCPeerConnection`s (`webrtc-call.test.js` Test 8). | **PASS** |
| 13 | Device permission revoked during an active call | Peer receives `call:ended` (`hangup`/`failed`) and call retires cleanly (`gateway-calls.test.js`). | Simulated `localTrack` `'ended'` handler automatically ends active call, stops remaining tracks, and closes PC (`webrtc-call.test.js` Test 7, `08-webrtc-cross-browser.spec.js` Test 6). Physical hardware unplug remains a proxy check. | **PASS (Proxy)** |
| 14 | Repeated calls do not leak tracks, PCs, timers, listeners, or rooms | 5 consecutive calls on `match2` (`webrtc-concurrency.test.js` Test 2) and 10 calls in `gateway-calls.test.js` end with `calls.gauges().active === 0`, `rates.gauges().connections === 0`, and `assertZeroResidue(h.runtime, db)`. | Repeated call cycles across unit suite + Chromium/Edge E2E finish with `timers.tasks.size === 0`, all PCs `.closed === true`, and all local/remote tracks `.stopped === true` (`webrtc-call.test.js` Test 8, `08-webrtc-cross-browser.spec.js` Test 5). | **PASS** |

---

## 4. Security & Isolation Verification Summary

- **No retired `callId` reuse:** `#retiredCallIds` (TTL 120s, bounded size 4,000) prevents replay/revival of cancelled, rejected, or ended calls across both backend unit and Socket.IO loopback suites.
- **No stale ICE leak or injection:** Backend rejects ICE for retired/unmatched calls before queuing; frontend ignores non-matching `callId`/`matchId` before `bufferedRemoteIce` / `addIceCandidate`.
- **Cross-match, cross-account, and unauthorized-socket isolation:** Verified via `RoomManager.verifyActiveMatch`, `MatchState` ownership enforcement (`OWNERSHIP_CONFLICT`), `#verifiedPartner`, and session-bound socket context (`gateway-calls.test.js` + `webrtc-concurrency.test.js`).
- **Complete disconnect & shutdown teardown:** `assertZeroResidue` verified `engineDrained`, `roomsDrained`, `coordinatorDrained`, `sessionsDrained`, `gatewayDrained`, `databaseDrained`, and `engine.matches === 0` after concurrent Socket.IO runs.

---

## 5. Post-Remediation Verification Results

All final verification commands ran **after** the last edits to `frontend/src/matchmaking/webrtc-call.js`, `frontend/tests/webrtc-call.test.js`, and `backend/tests/webrtc-concurrency.test.js`:

| Check | Command | Outcome | Notes |
| :--- | :--- | :--- | :--- |
| Targeted backend call/contract/concurrency | `node --test backend/tests/gateway-calls.test.js backend/tests/gateway-contract.test.js backend/tests/webrtc-concurrency.test.js` | **143/143 passed** (`0` failed) | Covers `parseCallEvent`, `CallCoordinator`, `gateway-policy`, multi-tab isolation, glare, match switch, repeated calls, transport close. |
| Targeted frontend call/concurrency | `node --test frontend/tests/webrtc-call.test.js` | **8/8 passed** (`0` failed) | Covers protocol, call lifecycle, UI DOM binding, Step 1.30 reliability, and Step 1.33 `F-1.33-1/2/3` + concurrency cases. |
| Full backend offline suite | `npm --prefix backend test` | **927/927 passed** (`0` failed) | Clean re-run passed all 927 tests (`BACKEND_RC=0`). *(Note: an earlier high-contention parallel run encountered 1 unrelated child-process lock-file `ENOENT` timing failure in `tests/deploy-fly-single.test.js`.)* |
| Full frontend offline suite | `npm --prefix frontend test` | **130/130 passed** (`0` failed) | Clean pass (`FRONTEND_RC=0`). |
| Playwright WebRTC E2E (Steps 1.29 & 1.30) | `npm --prefix frontend run test:e2e -- e2e/07-webrtc-calling.spec.js e2e/08-webrtc-cross-browser.spec.js` | **6/6 passed** (`59.6s`) | Verified Chromium 159 (`07` suite) + Google Chrome 159 <-> Microsoft Edge 159 interop (`08` suite) with live RTP audio/video packets and frames decoded. |

---

## 6. Unverified Scope & Remaining Blockers

1. **Cross-network NAT / TURN traversal:** Only `stun:stun.l.google.com:19302` is configured (no TURN relay server). Calls across symmetric NATs or restrictive campus/corporate firewalls remain blocked pending future TURN provisioning and ephemeral credential minting.
2. **Untested browsers & physical hardware devices:** Firefox, Android Chrome, and iOS Safari were not tested locally. Physical USB microphone/camera hot-unplugging and OS-level live hardware permission revocation were approximated via synthetic `MediaStreamTrack` `'ended'` and Chromium/Edge fake-media hooks rather than real hardware interruption.
3. **Production configuration:** `MATCHMAKING_ENABLED` remains disabled by default; no live TiDB connection, migration, email send, or cloud deployment was performed.
