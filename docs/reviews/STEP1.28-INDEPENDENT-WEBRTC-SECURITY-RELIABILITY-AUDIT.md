# Step 1.28 — Independent WebRTC Security, Reliability & Lifecycle Audit

## 1. Executive Summary

This report documents an independent adversarial audit of chatZy's Step 1.27 WebRTC audio/video calling implementation across backend Socket.IO signaling, frontend call lifecycle management, browser permissions/CSP headers, and offline automated tests.

Six confirmed concurrency, cleanup, and pre-parse validation defects (`F-1.28-1` through `F-1.28-6`) were identified during code inspection and adversarial race testing, remediated immediately in source files, and re-verified against the full backend (`923/923` passed, `0` skipped) and frontend (`128/128` passed, `0` skipped) offline suites with `git diff --check` exiting `0`.

No local security, authorization, state-machine, or leak defect remains unresolved. Live browser hardware capture and cross-network peer-to-peer media connectivity remain unverified offline (`B-1.28-1`, `B-1.28-2`).

**Final Decision:** `STEP1.28_AUDIT_PASS_WITH_BLOCKERS`

---

## 2. Files Inspected

### Backend
- `backend/src/matchmaking/call-signaling.js` (`L1-516`)
- `backend/src/matchmaking/events.js` (`L1-180`, `L475-605`)
- `backend/src/matchmaking/gateway-policy.js` (`L50-113`)
- `backend/src/socket.js` (`L1-74`)
- `backend/src/matchmaking/rooms.js` and `backend/src/matchmaking/engine.js` (inspected in full lifecycle context)

### Frontend & Security Headers
- `frontend/src/matchmaking/call-protocol.js` (`L1-256`)
- `frontend/src/matchmaking/webrtc-call.js` (`L1-783`)
- `frontend/src/matchmaking/CallPanel.jsx` (`L1-268`)
- `frontend/src/matchmaking/controller.js` (`L680-790`, `L1085-1230`)
- `frontend/src/matchmaking/useMatchmaking.js` (`L1-175`)
- `frontend/public/_headers` and `frontend/src/build-config.js`

---

## 3. Audit Findings

### 3.1 Confirmed Defects (Remediated in This Audit)

| ID | Severity | Area & Location | Finding Description & Evidence |
|---|---|---|---|
| `F-1.28-1` | **HIGH** | `frontend/src/matchmaking/controller.js` (`rebindForReconnect`, `disconnect`, `connect_error`, `logout`) | Socket disconnect/reconnect/error handlers cleared `ackTimers`, `statusTimer`, and `initialStateTimer`, and `logout()` cleared those timers on entry, but **`clearCallSignalTimers()` was omitted on those paths** (called only inside `teardownSocket()`/`destroy()`). Verified via adversarial disconnect test during pending `call:accept` ACK where `acceptCall()` hung awaiting the `10_000ms` timer instead of settling immediately on `disconnect`. |
| `F-1.28-2` | **HIGH** | `frontend/src/matchmaking/webrtc-call.js` (`startCall`, `acceptCall`, `rejectCall`, `endCall`) | A bare boolean lock (`actionInFlight`) spanned both async `getUserMedia()` and async `emitSignal()`. Cancelling or rejecting mid-prompt and immediately initiating another call allowed the older cancelled promise's `finally` block to reset `actionInFlight = false` prematurely for the newer attempt. In addition, `rejectCall()` and `endCall()` did not advance `callEpochSeq` before `await emitSignal`, leaving a window before terminal resolution, and late `SIGNAL_TIMEOUT` ACKs could fail calls where `call:accepted`/`call:offer` had already progressed negotiation. |
| `F-1.28-3` | **MEDIUM** | `frontend/src/matchmaking/webrtc-call.js` (`handleServerSignal` `call:answer` catch branch) | Error handling for `setRemoteDescription(payload.sdp)` on `call:answer` compared `view.callId === view.callId` (tautology) instead of `view.callId === callId`, and failed to emit `call:end` (`reason: 'failed'`) to notify the peer of negotiation failure. |
| `F-1.28-4` | **MEDIUM** | `frontend/src/matchmaking/webrtc-call.js` (`pc.ontrack`) & `frontend/src/matchmaking/CallPanel.jsx` | When an updated `MediaStream` replaced an earlier `remoteStream`, superseded tracks from the replaced stream were not stopped (`prevTrack.stop()`). In addition, mutating `remoteStream` in-place via fallback `addTrack` kept the same object reference so `CallPanel` `useEffect` (`[call?.remoteStream]`) might not re-bind updated tracks unless `remoteStreamVersion` changed. |
| `F-1.28-5` | **MEDIUM** | `backend/src/matchmaking/call-signaling.js` (`parseCallEvent`) | `Buffer.byteLength(JSON.stringify(value), 'utf8')` ran on `call:offer`, `call:answer`, and `call:ice` before checking `sdp` / `candidate` exact-key string types, allowing a direct caller bypassing `maxHttpBufferSize` to serialize arbitrarily nested non-string `sdp`/`candidate` objects prior to rejection. |
| `F-1.28-6` | **LOW** | `frontend/src/matchmaking/webrtc-call.js` (`call:accepted`, `call:offer` async checkpoints) | Post-`await` guards checked `activePc !== pc` and `myEpoch !== callEpochSeq` cleanly, but omitted explicit `view.callId !== callId` verification before submitting offer/answer signals. |

### 3.2 Verified Non-Defects & Theoretical Observations (Informational)

- **Backend authorization, room exclusivity, and session fencing (`events.js`, `rooms.js`, `socket.js`):**
  - Every `call:*` packet enforces `Origin`, live `SessionFences.status`, token expiration check, `#authorize(r)` session validation inside `#within`, `snapshot.epoch` matching, active account ownership (`OWNERSHIP_CONFLICT` vs `STALE_MATCH`), `RoomManager.verifyActiveMatch`, `roomAuthority`, and distinct `userId`/`sessionId`. Arbitrary room/target injection via payload keys (`userId`, `partnerId`, `room`, `socketId`, `__proto__`) fails closed with `INVALID_PAYLOAD`.
- **Call ID lifecycle & role enforcement (`call-signaling.js`):**
  - Simultaneous `call:invite` attempts serialize cleanly at `CallCoordinator.process` (`INVALID_STATE` for the second invite); retired `callId`s are rejected via `#retiredCallIds` (`STALE_CALL`, bounded `maxRetired: 4000`, `120_000ms` TTL) and absent `#byMatch` lookups; offers/answers/ICE strictly check caller/callee role and phase (`sdpOffered` / `sdpAnswered` single-use flags).
- **Zero persistence & zero PII/secret leakage:**
  - `CallCoordinator` holds no SDP or ICE strings (validated transiently and dropped immediately); `grep` scan across `call-signaling.js`, `events.js`, `webrtc-call.js`, `call-protocol.js`, and `CallPanel.jsx` found zero `console.*`, `localStorage`, `sessionStorage`, or `dangerouslySetInnerHTML` usage.
- **Browser security headers (`_headers`, `build-config.js`):**
  - `Permissions-Policy: camera=(self), microphone=(self), geolocation=()` permits camera/mic capture strictly for the first-party origin only when user actions call `getUserMedia()`, while preserving strict `CSP` (`script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`) and `X-Frame-Options: DENY`.
- **Theoretical note (`gatewayFixture` timing in `backend/tests/gateway-calls.test.js`):**
  - When a partner disconnects abruptly (`a.socket.disconnect()`), `engine` sets pending end-job cleanup until driven, causing `SocketGateway.#verifiedPartner` to fail closed immediately with `SERVICE_UNAVAILABLE` and transition to `STALE_MATCH` once match settlement finishes. Neither window permits signaling delivery.

---

## 4. Corrections Applied

1. **`backend/src/matchmaking/call-signaling.js`:** Validated strict `sdp` (`validateSdp`) and `candidate` (`validateIceCandidate`) schemas prior to `Buffer.byteLength(JSON.stringify(value), 'utf8')` size enforcement in `parseCallEvent`.
2. **`frontend/src/matchmaking/controller.js`:** Added `clearCallSignalTimers()` inside `logout()`, `rebindForReconnect()`, socket `disconnect`, and socket `connect_error` handlers.
3. **`frontend/src/matchmaking/webrtc-call.js` & `frontend/src/matchmaking/CallPanel.jsx`:**
   - Replaced `actionInFlight` boolean with `activePermissionEpoch` locking.
   - Advanced `callEpochSeq += 1` immediately upon entry to `rejectCall()` and `endCall()`, and cleared `activePermissionEpoch`.
   - Guarded `SIGNAL_TIMEOUT` in `startCall`/`acceptCall` when negotiation has already progressed (`CONNECTING`/`CONNECTED` or `remoteDescSet`).
   - Fixed `view.callId === callId` check in `call:answer` error recovery + added peer `call:end` `'failed'` notification, plus `view.callId !== callId` checks in `call:accepted`/`call:offer`.
   - Stopped replaced remote tracks inside `pc.ontrack` and tracked `remoteStreamVersion` cleanly in `CallPanel` `useEffect` dependencies.

---

## 5. Tests Added for Step 1.28

- **`backend/tests/gateway-calls.test.js`** (`6` total tests, added `'audit: simultaneous async call invitations serialize deterministically and cross-call ICE fails closed'`):
  - Concurrent `call:invite` race under an async `gateway:authorization` promise barrier proving deterministic serialization (`CALL_INVITED` + `INVALID_STATE`).
  - Retired `callId` re-invite rejection (`STALE_CALL`), cross-call `call:ice` rejection without relaying to partner, mid-offer/answer disconnect cleanup + `STALE_MATCH` rejection after match end settlement, and O(1) rejection of deeply nested non-string `sdp` payloads.
- **`frontend/tests/webrtc-call.test.js`** (`6` total tests, added `'audit: async media permission races, simultaneous invite glare, late ICE, repeated actions, stream replacement, and unmount cleanup'`):
  - Controlled deferred `getUserMedia` tests for: match termination mid-permission (late tracks stopped, zero `call:invite` sent), simultaneous incoming invite overriding pending outgoing permission prompt, duplicate `startCall` locking (`reason: 'busy'`), and `rejectCall` cancelling pending `acceptCall` permission capture.
  - Repeated `rejectCall` / `endCall` idempotent refusal (`invalid_state`, single emit).
  - Socket disconnect during `CONNECTING` (`acceptCall` awaiting ACK) settling cleanly with `timers.tasks.size === 0`, stopped tracks, and closed `RTCPeerConnection`.
  - Remote stream replacement stopping superseded tracks and updating `<video>.srcObject` via `remoteStreamVersion`, plus `CallPanel` unmount cleanup (`srcObject = null`).
  - Late ICE targeting retired `call2Id` ignored cleanly during subsequent active Call 3.
  - Pending async `/auth/logout` HTTP teardown stopping tracks and closing `RTCPeerConnection` immediately.
  - Full mounted React `useMatchmaking` component `root.unmount()` test verifying live `OUTGOING` call tracks stop and socket disconnects cleanly.

---

## 6. Full Regression Results

All commands executed offline cleanly after final edits:

| Command | Passed | Failed | Cancelled | Skipped | Duration | Exit Code |
|---|---|---|---|---|---|---|
| `npm --prefix backend test` | `923` | `0` | `0` | `0` | `35596.35ms` | `0` |
| `npm --prefix frontend test` | `128` | `0` | `0` | `0` | `34669.99ms` | `0` |
| `git diff --check` | — | — | — | — | — | `0` |

---

## 7. Remaining Live-Validation Blockers

These gaps require real browser & network validation outside the offline mock boundary:
1. **`B-1.28-1` — Live Browser Hardware & WebRTC Stack Interoperability:** Real microphone/camera `getUserMedia` hardware selection, echo cancellation, DTLS/SRTP handshakes, and Chromium/Firefox/Safari SDP negotiation have not been exercised end-to-end against live browsers (`webrtc-call.test.js` uses deterministic mocked `MediaStream` and `RTCPeerConnection` doubles).
2. **`B-1.28-2` — Cross-Network NAT Traversal (STUN-Only Limitation):** Current configuration uses free public STUN (`stun:stun.l.google.com:19302`) with no TURN relay service. Real calls across symmetric NATs or restrictive campus/enterprise firewalls will require deploying and validating authenticated TURN relay connectivity before claiming reliable universal call completion.

---

## 8. Final Verdict

`STEP1.28_AUDIT_PASS_WITH_BLOCKERS`
