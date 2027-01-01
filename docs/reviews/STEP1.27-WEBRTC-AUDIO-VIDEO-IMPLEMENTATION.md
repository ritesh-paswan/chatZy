# Step 1.27 — WebRTC Audio/Video Calling Architecture and Implementation

## 1. Executive Summary

Step 1.27 implements **real-time 1:1 audio and video calling** between actively matched users on top of chatZy's authenticated Socket.IO matchmaking infrastructure and browser-native WebRTC (`RTCPeerConnection` + `MediaStream`).

All offline backend and frontend regression suites pass after the final edit (`922/922` backend, `127/127` frontend, `0` skipped, `git diff --check` exit code `0`). Live cross-network browser-to-browser RTP/ICE media flow remains unverified in this offline milestone and is explicitly separated below from verified Socket.IO signaling and state-machine behavior.

**Final Decision:** `STEP1.27_IMPLEMENTED`

---

## 2. Phase 1 — Existing Architecture Reused

- **Authentication, Origin, & Session Fences (`backend/src/socket.js`, `backend/src/matchmaking/events.js`):**
  - Reuses cookie-authenticated Socket.IO handshakes (`sessionFromToken`), per-Origin checks (`WEB_ORIGINS`), live `SessionFences` revocation/eligibility checks, DB-backed `#authorize(r)` checks inside `#within(...)`, drain rejection (`isDraining()`), and `GatewayRates` packet-flood protection (`20` packets per `10s`).
- **Match & Room Authority (`backend/src/matchmaking/engine.js`, `backend/src/matchmaking/rooms.js`):**
  - Reuses `SocketGateway.#verifiedPartner(r, matchId)` (shared between ephemeral chat and WebRTC call signaling), verifying active account ownership (`OWNERSHIP_CONFLICT` vs `STALE_MATCH`), matching server `epoch`, `RoomManager.verifyActiveMatch`, `roomAuthority`, and distinct user/session participants.
- **No Matchmaking/Chat Rebuild:**
  - Existing matchmaking (`match:*`), safety (`safety:*`), and ephemeral chat (`chat:send` / `chat:message`) events and tests (`CLIENT_EVENTS`, `SERVER_EVENTS`, `RequestLedger`) were kept completely intact.

---

## 3. Event Contracts & Bounds (`backend/src/matchmaking/call-signaling.js`, `frontend/src/matchmaking/call-protocol.js`)

Call signaling uses dedicated non-persisted events separate from `RequestLedger` so SDP offers/answers are never buffered for 120s and never written to storage or diagnostics.

### 3.1 Client -> Server Events (Require Acknowledgement)

| Event | Required Exact Keys | Bounds & Rules | Server Ack Codes |
|---|---|---|---|
| `call:invite` | `{ callId, matchId, epoch, mediaType }` | `<= 1024 B`; UUIDv4 IDs; `mediaType` in `'audio' \| 'video'` | `CALL_INVITED`, `INVALID_STATE`, `STALE_CALL`, `STALE_MATCH`, `RATE_LIMIT_EXCEEDED` |
| `call:accept` | `{ callId, matchId, epoch, mediaType }` | `<= 1024 B`; callee only from `RINGING`; matching `mediaType` | `CALL_ACCEPTED`, `INVALID_STATE`, `STALE_CALL` |
| `call:reject` | `{ callId, matchId, epoch, reason }` | `<= 1024 B`; callee only from `RINGING`; `'declined' \| 'busy' \| 'unsupported' \| 'permission_denied'` | `CALL_REJECTED`, `INVALID_STATE`, `STALE_CALL` |
| `call:offer` | `{ callId, matchId, epoch, sdp }` | `<= 16384 B`; caller only once in `CONNECTING`; `sdp.type === 'offer'`, `1..12288` chars (`v=0` + `m=`) | `CALL_SIGNAL_RELAYED`, `INVALID_PAYLOAD`, `INVALID_STATE`, `STALE_CALL` |
| `call:answer` | `{ callId, matchId, epoch, sdp }` | `<= 16384 B`; callee only once after offer; `sdp.type === 'answer'`, `1..12288` chars | `CALL_SIGNAL_RELAYED`, `INVALID_PAYLOAD`, `INVALID_STATE`, `STALE_CALL` |
| `call:ice` | `{ callId, matchId, epoch, candidate }` | `<= 2048 B`; `{ candidate (1..1024 chars), sdpMid (<=64\|null), sdpMLineIndex (0..16\|null) }`; `CONNECTING \| CONNECTED` only | `CALL_SIGNAL_RELAYED`, `INVALID_PAYLOAD`, `INVALID_STATE`, `RATE_LIMIT_EXCEEDED` |
| `call:end` | `{ callId, matchId, epoch, reason }` | `<= 1024 B`; `'hangup' \| 'cancel' \| 'failed' \| 'timeout' \| 'disconnect'` | `CALL_ENDED`, `STALE_CALL` |

`backend/src/socket.js` sets `maxHttpBufferSize: 24576` (`24 KB`) to carry real browser WebRTC SDPs cleanly while capping transport memory.

### 3.2 Server -> Client Events (Zero Identity/Room Leakage)

- `call:incoming`: `{ callId, matchId, mediaType }`
- `call:accepted`: `{ callId, matchId, mediaType }`
- `call:rejected`: `{ callId, matchId, reason }`
- `call:offer`: `{ callId, matchId, sdp }`
- `call:answer`: `{ callId, matchId, sdp }`
- `call:ice`: `{ callId, matchId, candidate }`
- `call:ended`: `{ callId, matchId, reason }`

### 3.3 Rate Limits (`backend/src/matchmaking/gateway-policy.js`)

- Shared socket packet ceiling: `20` packets / `10s` (closes offending socket after `3` violations).
- Shared account limit: `60` operations / `60s`.
- Per-event call quotas: `call:invite` (`4/10s`, `12/60s`), `call:accept` (`6/10s`), `call:reject` (`6/10s`), `call:offer` (`4/10s`), `call:answer` (`4/10s`), `call:ice` (`15/10s`), `call:end` (`8/10s`).
- Client enforces `MAX_ICE_CANDIDATES_PER_CALL = 12` so normal browser ICE gathering stays below both `call:ice` (`15/10s`) and packet-flood (`20/10s`) limits.

---

## 4. Call State Machine (`frontend/src/matchmaking/webrtc-call.js`)

Implemented states:
- `IDLE`: Ready in active match; shows **Audio call** and **Video call** buttons without touching `getUserMedia`.
- `OUTGOING`: Caller acquired local tracks and transmitted `call:invite`; waiting on `call:accepted` or `45s` ring timeout.
- `INCOMING`: Callee received `call:incoming`; shows **Accept call** / **Decline** without requesting camera/mic permissions yet.
- `CONNECTING`: Callee accepted + acquired local tracks / Caller received `call:accepted`; `RTCPeerConnection` created, SDP offer/answer exchanged, buffered pre-description remote ICE flushed on `setRemoteDescription`.
- `CONNECTED`: `pc.connectionState === 'connected'` (or `iceConnectionState === 'connected' | 'completed'`); local/remote audio & video live; supports `Mute mic` / `Unmute mic` and `Camera off` / `Camera on` via `MediaStreamTrack.enabled`.
- `ENDING`: Transitional state during local hangup or decline (`stopStreamTracks`, `closePeerConnectionSafe`).
- `ENDED`: Call terminated cleanly (`Decline`, `End call`, peer `call:rejected`/`call:ended`, or ring timeout); offers `Retry`, mode switch, or `Dismiss`.
- `FAILED`: Permission denied (`PERMISSION_DENIED`), missing/busy device (`DEVICE_NOT_FOUND`, `DEVICE_BUSY`), unsupported browser (`WEBRTC_UNSUPPORTED`), WebRTC ICE/DTLS failure (`WEBRTC_CONNECTION_FAILED`), or signaling failure (`SIGNALING_DISCONNECTED`).

---

## 5. Security Controls & Cleanup Verification

1. **Authorization & Room Binding:**
   - Every `call:*` packet is authenticated, origin-checked, session-fence checked, deadline-checked, and room-verified against active matched owners via `#verifiedPartner` and `RoomManager.verifyActiveMatch`.
   - Client payloads cannot specify target rooms, sockets, users, callers, or custom object prototypes/getters.
2. **State, Role, & Bounded Memory:**
   - Backend `CallCoordinator` holds up to `2000` active match calls and `4000` retired `callId`s (120s TTL), swept incrementally via `maintenance` and on `process()`, retiring abandoned `RINGING`/`CONNECTING` calls after `45000ms`.
   - `CallCoordinator` NEVER stores SDP offers/answers or ICE candidates; payloads are validated and transiently emitted directly to the verified partner socket.
3. **Lifecycle Cleanup:**
   - Backend clears call records automatically on `call:reject`, `call:end`, `match:ended` (including `skip` and `leave`), `#pause`, `detach`, session revocation, ring timeout, and `shutdown`.
   - Frontend stops all `MediaStreamTrack`s, clears `srcObject`, closes `RTCPeerConnection`, and resets state on `endCall`, `rejectCall`, `match:ended`, match change, `logout`, `identity_mismatch`, socket disconnect, and component unmount.
4. **CSP & Permissions-Policy (`frontend/public/_headers`, `frontend/src/build-config.js`):**
   - Updated `Permissions-Policy` to `camera=(self), microphone=(self), geolocation=()` so user-triggered camera/mic calls are allowed on same-origin Cloudflare Pages deployments without relaxing `script-src`, `object-src`, or `frame-ancestors 'none'`.

---

## 6. Infrastructure Constraints, Testing Scope, & Limitations

- **Media Transport & ICE/NAT Limitations:**
  - Configured strictly with browser-native `RTCPeerConnection` and free public STUN (`stun:stun.l.google.com:19302`). Zero paid TURN services or credentials were introduced.
  - Peer-to-peer STUN connectivity cannot traverse all symmetric NATs or restrictive campus/corporate firewalls. Reliable production cross-network media delivery will require configuring an authenticated TURN relay later.
- **Locally Tested vs. Live Media Verification:**
  - **Directly verified offline in this step:**
    - Protocol validation, state transitions, auth/origin/session-revocation fencing, room tampering rejection, stale `callId`/role/duplicate rejections, rate & size limits, large (>4 KB) SDP relay over real Socket.IO loopback, zero identity/SDP/ICE persistence, and disconnect/match-end/logout cleanup using real Express/Socket.IO (`backend/tests/gateway-calls.test.js`) and mocked `getUserMedia` / `RTCPeerConnection` (`frontend/tests/webrtc-call.test.js`).
  - **Not tested against live networks:**
    - Actual hardware microphone/camera capture in physical browsers, acoustic echo cancellation quality, and real peer-to-peer UDP/RTP NAT traversal across external networks.

---

## 7. Verification Results

All test suites ran offline after the final edits:

| Command | Scope | Result |
|---|---|---|
| `npm --prefix backend test` | Full backend test suite (`gateway-calls.test.js` + existing tests) | `922/922` passed, `0` failed, `0` skipped (`46197.11ms`, exit `0`) |
| `npm --prefix frontend test` | Full frontend test suite (`webrtc-call.test.js`, `hosting-stage2.test.js` + existing tests) | `127/127` passed, `0` failed, `0` skipped (`35191.56ms`, exit `0`) |
| `git diff --check` | Trailing whitespace & conflict check | Passed (`exit 0`) |

---

## 8. Files Created / Modified in Step 1.27

- Created: `backend/src/matchmaking/call-signaling.js`
- Modified: `backend/src/socket.js`
- Modified: `backend/src/matchmaking/gateway-policy.js`
- Modified: `backend/src/matchmaking/events.js`
- Created: `backend/tests/gateway-calls.test.js`
- Created: `frontend/src/matchmaking/call-protocol.js`
- Created: `frontend/src/matchmaking/webrtc-call.js`
- Created: `frontend/src/matchmaking/CallPanel.jsx`
- Modified: `frontend/src/matchmaking/controller.js`
- Modified: `frontend/src/matchmaking/useMatchmaking.js`
- Modified: `frontend/src/matchmaking/MatchmakingPanel.jsx`
- Modified: `frontend/public/_headers`
- Modified: `frontend/src/build-config.js`
- Modified: `frontend/src/styles.css`
- Modified: `frontend/tests/hosting-stage2.test.js`
- Created: `frontend/tests/webrtc-call.test.js`
- Created: `docs/reviews/STEP1.27-WEBRTC-AUDIO-VIDEO-IMPLEMENTATION.md`
