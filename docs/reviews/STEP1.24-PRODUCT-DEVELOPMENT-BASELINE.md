# Step 1.24 — ChatZy Product Development Baseline & Ephemeral Text Messaging Implementation

**Decision:** `STEP1.24_IMPLEMENTED`
**Date:** 2026-12-24
**Branch:** `feature/phase1-step1.6`
**Execution Boundary:** Offline application implementation and verification only (no database connections, no `.env` edits, no migrations, no cloud/DNS/email operations, no Git commits/pushes, `MATCHMAKING_ENABLED=false` preserved by default in deployment/runtime defaults).

---

## 1. Executive Summary

Following completion of Phase A local infrastructure readiness (`Steps 1.23B–1.23Q`), Step 1.24 audited the full chatZy product surface and selected the single highest-value unfinished core user feature: **real-time ephemeral 1:1 text messaging (`Phase 2A`)**.

Before Step 1.24, two college-verified students who joined matchmaking and paired (`state === 'MATCHED'`) reached a placeholder wall (`"Live text messaging opens in Phase 2..."`) despite the backend already establishing an authenticated, exclusive two-owner Socket.IO room (`RoomManager`, `match:<epoch>:<roomKey>`). Step 1.24 completes the end-to-end two-student text chat loop across the backend gateway, room verifier, rate limiter, frontend protocol/reducer/controller/React hook, and accessible UI panel—without touching the 6-table database schema, SQL admission pools, or production deadlines.

All offline verification suites pass after the final edit:
- **Backend (`npm --prefix backend test`):** `907` tests, `907` passed, `0` failed, `0` skipped (`46.95s`).
- **Frontend (`npm --prefix frontend test`, including Vite production bundling):** `112` tests, `112` passed, `0` failed, `0` skipped (`33.32s`).
- **Whitespace / patch integrity (`git diff --check`):** exit `0`.

---

## 2. Product Baseline Inventory (Inspected Repository State)

| Feature Area | Current Status | Evidence / Key Files | Notes & Gaps |
| :--- | :--- | :--- | :--- |
| College email OTP signup & login | Implemented & locally verified | `backend/src/auth-routes.js`, `auth-utils.js`, `mailer.js`, `frontend/src/App.jsx` | College domain allowlist, 6-digit HMAC OTP, 18+ self-attestation, cold-start GET retries & single-attempt POST safety. Live Resend delivery untested locally without provider setup. |
| Session cookies, JWT & revocation fence | Implemented & locally verified | `backend/src/session.js`, `session-fence.js`, `session-runtime.js` | `HttpOnly` cookie, Origin enforcement (`403`), DB-backed session revocation, Socket.IO handshake & mid-session disconnect propagation. |
| 1:1 Random matchmaking engine & gateway | Implemented & locally verified | `backend/src/matchmaking/engine.js`, `state.js`, `events.js`, `rooms.js`, `gateway-contract.js`, `gateway-policy.js`, `runtime.js` | Conditionally wired in `server-lifecycle.js` (`MATCHMAKING_ENABLED=false` default in `config.js` & `fly.toml`). Process-local queue/match state verified through Step 1.7B Stage 6. |
| Matchmaking UI, multi-tab ownership & resync | Implemented & locally verified | `frontend/src/matchmaking/protocol.js`, `state.js`, `controller.js`, `useMatchmaking.js`, `MatchmakingPanel.jsx` | Handles `OFFLINE`/`IDLE`/`QUEUED`/`MATCHING`/`MATCHED`, 10s ACK uncertainty, single same-`requestId` retry, secondary-tab read-only isolation. |
| **Real-time ephemeral 1:1 text messaging** | **Newly implemented in Step 1.24 (locally verified)** | `gateway-contract.js`, `gateway-policy.js`, `rooms.js`, `events.js`, `runtime.js`, `protocol.js`, `state.js`, `controller.js`, `useMatchmaking.js`, `MatchmakingPanel.jsx`, `styles.css` | End-to-end Socket.IO `chat:send` + `chat:message` over verified active match rooms; strictly in-memory ephemeral, auto-wiped on exit/skip/leave/logout/new match. |
| Student blocking & reporting (User UI + DB) | Implemented & locally verified | `backend/src/safety/service.js`, `coordinator.js`, `frontend/src/matchmaking/SafetyActions.jsx` | Pair block enforcement (`user_blocks`), 7 fixed report categories (`user_reports`), 24h post-match report window. |
| Admin moderation review API (`/api/admin/safety/*`) | API implemented; UI missing | `backend/src/safety/routes.js`, `service.js`, `coordinator.js` | `GET /api/admin/safety/reports` and `POST /api/admin/safety/reports/:reportId/review` work cleanly with cookie/admin checks, but no frontend moderation dashboard exists yet. |
| Student profiles & preferences | Minimal (display name + 18+ attestation only) | `backend/src/auth-routes.js`, `frontend/src/App.jsx` | No editable bio, interests, or matching preference controls. |
| College/institution scoping UI | Backend domain allowlist only | `config.js` (`ALLOWED_COLLEGE_DOMAINS`) | No same-campus vs cross-campus matching filter yet; global verified pool only. |
| 1:1 Audio / Video calling (WebRTC) | Not implemented | Placeholder contract `mode: 'text'` only | Requires WebRTC signaling events + external STUN/TURN infrastructure. |
| Automated data retention / cleanup job | Not implemented | Schema tables `verification_otps`, `auth_sessions`, `matches`, `user_reports` | No scheduled pruning worker for expired OTPs, revoked sessions, or aged records. |
| Deployment, Docker & readiness baseline | Local configs complete; live deploy paused | `backend/Dockerfile`, `fly.toml`, `scripts/deploy-fly-single.mjs`, `frontend/vite.config.js`, `_headers` | `/api/ready` fail-closed readiness; Vite strict `VITE_API_URL` build check; no live cloud resources provisioned. |

---

## 3. Feature Selection & Rationale

**Selected Feature:** **Real-Time Ephemeral 1:1 Text Messaging (`Phase 2A`)**

Why this feature won over alternatives:
1. **Highest user-facing importance:** Completing `MATCHED -> live conversation` turns chatZy from a queue-and-disconnect demo into a usable student chat product. Currently, two paired students hit a dead-end notice (`Live text messaging opens in Phase 2`).
2. **Maximum readiness of existing modules:** `RoomManager`, `SocketGateway`, `GatewayRates`, `RequestLedger`, `gateway-contract.js`, and the frontend reducer/controller architecture were already built specifically for private room-bound 1:1 chat (`mode: 'text'`).
3. **Zero infrastructure or schema risk:** Strictly ephemeral in-memory Socket.IO relay adds **0 database queries**, **0 DDL changes**, **0 DB connection-pool contention**, and **0 external paid services** (unlike WebRTC A/V, which requires TURN servers).
4. **High local testability:** Fully deterministic and integration-testable over real local HTTP/Socket.IO loopbacks with fake clocks, `RoomManager` verification, privacy assertions, and SSR/controller UI tests.

Alternatives deferred to subsequent steps:
- **Admin Moderation Dashboard UI** (next recommended after chat): unlocks operational review of `user_reports` without manual HTTP requests.
- **Data Retention Cleanup Worker**: important prior to production launch, low urgency during offline feature building.
- **WebRTC Audio/Video (`Phase 2B`)**: depends on text chat foundation and TURN/ICE infrastructure decisions.

---

## 4. Implementation Summary & Security Controls

### 4.1 Wire Contract & Validation (`gateway-contract.js`, `protocol.js`)
- Added `'chat:send'` to `CLIENT_EVENTS` (`8` total client events) and `'chat:message'` to `SERVER_EVENTS` (`8` total server events).
- Added `'MESSAGE_SENT'` (`ok: true`, `'Message sent.'`) to server & client `ACK_DEFINITIONS` (`37` total codes, `13` success codes).
- Defined `MAX_CHAT_TEXT_LENGTH = 400` and symmetric `normalizeChatText(value)`:
  - Normalizes `\r\n` / `\r` line breaks to `\n`.
  - Rejects ASCII C0/C1 control characters (`[\u0000-\u0009\u000B-\u001F\u007F-\u009F]`, allowing `\n`).
  - Trims leading/trailing whitespace and requires `1..400` characters.
  - Combined with the enforced `2048` UTF-8 byte ceiling on every client & server JSON frame (even 400 characters of multi-byte text stays bounded).
- Client envelope `chat:send`: exact own-enumerable plain object `{ requestId, epoch, knownRevision, matchId, text }` with ack callback required (`__proto__`, `userId`, `partnerId`, `room` fields rejected as `INVALID_PAYLOAD`).
- Server envelope `chat:message`: exact `{ messageId, matchId, sender, text, sentAt }` where `sender` is strictly `'self' | 'partner'`—**zero `userId`, `sessionId`, `socketId`, `email`, `roomKey`, or `requestId` values ever cross the wire**.

### 4.2 Server Authorization, Room Enforcement & Rate Limiting (`gateway-policy.js`, `rooms.js`, `runtime.js`, `events.js`)
- **`GatewayRates` (`gateway-policy.js`):** Added `'chat:send': [[12, 10000]]` alongside global `account: [[60, 60000]]`. Setting the chat limit below the connection packet-flood ceiling (`20/10s`) ensures fast chatters receive clean recoverable `RATE_LIMIT_EXCEEDED` acknowledgements rather than abrupt packet-flood socket disconnects.
- **`RoomManager.verifyActiveMatch(matchId, senderConnectionId)` (`rooms.js`):** Read-only check verifying:
  - Room record is active, non-revoked, non-disposed, and free of pending joins/cleanups.
  - Both owner sockets are distinct, connected, and the adapter room `match:<epoch>:<roomKey>` contains **strictly those two socket IDs** (any tampered/foreign adapter socket fails closed).
  - Both owners pass live `roomAuthority()` matching exact `userId`, `sessionId`, `connectionGeneration`, `engineGeneration`, `ownerGeneration`, and `state === 'MATCHED'`, `matchId === matchId`, `reservationId === null`.
- **`SocketGateway` (`events.js`, wired to `roomsAdapter.verifyActive` in `runtime.js`):**
  - Every `chat:send` executes fresh session authorization (`#authorize`), origin & fence checks, `epoch` / `knownRevision` validation, `OWNERSHIP_CONFLICT` guard, `MATCHED` & `READY` resource checks, `RequestLedger` replay/reuse protection (same `requestId` replays `MESSAGE_SENT` without duplicate partner relay; mutated payload returns `REQUEST_ID_REUSED`), and `#writable` backpressure guards on both sockets before synchronous dual-delivery of `chat:message`.

### 4.3 Frontend State, Controller & Ephemeral UI (`state.js`, `controller.js`, `useMatchmaking.js`, `MatchmakingPanel.jsx`, `styles.css`)
- **Non-blocking chat channel (`state.js`, `controller.js`):** `state.chat` (`{ matchId, messages, pendingSend, error }`) operates independently of `pendingIntent` / `cleanupIntent`, so sending or retrying a message **never blocks `match:skip`, `match:leave`, `safety:block`, or `safety:report`**.
- **Bounded & self-clearing memory:** Transcript caps at `MAX_CHAT_MESSAGES = 200` deduplicated entries and automatically wipes to `EMPTY_CHAT` across every exit/reset transition (`match:ended`, `match:found` with new `matchId`, `SOCKET_DISCONNECTED`, `LOGOUT_REQUESTED`, `LOGOUT_SUCCEEDED`, `LOGOUT_FAILED`, `STALE_EPOCH`, `AUTH_*`, `HEALTH_CLASSIFIED` disabled). `MatchmakingPanel` also clears its local draft whenever `activeMatchId` changes or ends.
- **Accessible Chat Workspace (`MatchmakingPanel.jsx`, `styles.css`):** Replaces the Phase 1 dead-end notice inside `matched` screen with:
  - Ephemeral privacy disclosure plus preserved college-email / 18+ self-attestation disclosure.
  - `role="log"` `aria-live="polite"` transcript distinguishing `You` vs `Verified partner`.
  - `<textarea>` composer (`Enter` sends, `Shift+Enter` inserts newline), `0/400` character counter, `"Send message"` submit button, and uncertain/error `"Retry send"` + `"Dismiss"` controls.

---

## 5. Exact Files Changed

### Backend Source
- `backend/src/matchmaking/gateway-contract.js`
- `backend/src/matchmaking/gateway-policy.js`
- `backend/src/matchmaking/rooms.js`
- `backend/src/matchmaking/runtime.js`
- `backend/src/matchmaking/events.js`

### Frontend Source
- `frontend/src/matchmaking/protocol.js`
- `frontend/src/matchmaking/state.js`
- `frontend/src/matchmaking/controller.js`
- `frontend/src/matchmaking/useMatchmaking.js`
- `frontend/src/matchmaking/MatchmakingPanel.jsx`
- `frontend/src/styles.css`

### Tests & Documentation
- `backend/tests/gateway-contract.test.js` (updated client event matrix & `chat:send` quota window assertion)
- `backend/tests/gateway-chat.test.js` (**new** — 5 tests covering unmatched rejection, 12/10s rate cooldown/reset, ledger replay vs `REQUEST_ID_REUSED`, full Socket.IO loopback bidirectional chat + RoomManager tampering refusal + secondary/stranger isolation + payload/control-char fuzzing + privacy checks + zero-residue teardown, and mid-match session revocation)
- `frontend/tests/matchmaking-state.test.js` (updated Phase 2A event/ack count assertions)
- `frontend/tests/matchmaking-ui.test.js` (updated `matched` assertion for active ephemeral chat UI while keeping `ended_idle` input-free check)
- `frontend/tests/matchmaking-chat.test.js` (**new** — 3 tests covering text/LF/emoji/schema validation, non-blocking safety/skip actions, 10s uncertain timeout & retry, 200-message cap, exit/logout transcript clearing, real Socket.IO loopback, and uncertain UI retry/dismiss wiring)
- `docs/reviews/STEP1.24-PRODUCT-DEVELOPMENT-BASELINE.md` (this baseline & execution report)

---

## 6. Offline Verification Evidence

All commands executed locally after the final code/test edit:

| Check | Command | Result | Details |
| :--- | :--- | :--- | :--- |
| Backend full offline suite | `npm --prefix backend test` | **PASS** (exit `0`) | `907` tests, `907` passed, `0` failed, `0` skipped (`46949.55ms`) |
| Frontend full offline suite + Vite build checks | `npm --prefix frontend test` | **PASS** (exit `0`) | `112` tests, `112` passed, `0` failed, `0` skipped (`33323.08ms`) |
| Patch/whitespace sanity | `git diff --check` | **PASS** (exit `0`) | Clean (`CRLF`/`LF` working-copy warnings only, zero whitespace errors) |

*(No live TiDB tests, no browser Playwright E2E against a live DB, no real email sends, and no cloud provisioning were executed.)*

---

## 7. Remaining Limitations & Recommended Next Product Steps

1. **Multi-tab notice continuity & UX polish (low risk):** Only the active `ownership === 'self'` tab can read or write ephemeral messages (secondary tabs remain read-only per architecture invariants). Page reload mid-match clears in-memory browser history by design because messages are ephemeral.
2. **Untested live infrastructure steps:** Full live staging deployment, Resend external deliverability, and Playwright E2E with real TiDB remain pending external infrastructure readiness (`Step 1.23Q`).
3. **Unfinished post-text-chat features:**
   - **Recommended Step 1.25:** **Admin Moderation Dashboard UI** wired to `/api/admin/safety/reports` and `/review` so moderation works without custom API calls, plus **Data Retention Cleanup Worker** for expired OTPs, revoked sessions, and aged records.
   - **Later Phase 2B / Phase 3:** Typing indicators / disconnect-grace polish, WebRTC 1:1 Audio/Video signaling (`mode: 'video'` with STUN/TURN), and multi-college campus preference filters.

---

**Final Status:** `STEP1.24_IMPLEMENTED`
