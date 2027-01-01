# Step 1.50 — Consolidated Product Quality & Security Audit

**Audit Date:** 2026-12-29  
**Audit Mode:** Strictly Read-Only Independent Verification (No Source, Config, Schema, or Infrastructure Edits)  
**Target Branch:** `feature/phase1-step1.6` (with uncommitted local Steps 1.8–1.49 worktree changes)  
**Verdict:** `STEP1.50_SECURITY_AUDIT_PASS_WITH_BLOCKERS`

---

## 1. Executive Summary

An independent, read-only security, privacy, lifecycle, and product-integrity audit was conducted across the current **chatZy** backend, frontend, schema/migrations, Docker/deployment configuration, and Playwright end-to-end suite following Steps 1.45–1.49.

### Overall Assessment
- **Zero Critical (`P0`) or High (`P1`) local code vulnerabilities** were confirmed in the audited source files.
- **Core product integrity holds cleanly:** chatZy enforces random, strictly ephemeral 1:1 text, audio, and video conversations with zero persistent direct messages, zero stored chat/SDP/ICE payloads, zero previous-partner lists or inbox UI, and complete client-side chat/media clearing on logout, match end, and account switch.
- **Matchmaking remains fail-closed disabled by default** (`MATCHMAKING_ENABLED ?? 'false'` in `backend/src/config.js`), and both Docker (`backend/fly.toml`) and CI (`.github/workflows/deploy-backend-single.yml`) explicitly pin `MATCHMAKING_ENABLED="false"` for staging Phase 0.
- **Offline verification suites pass cleanly (sequential runs after read-only checks):** `146/146` frontend unit tests, `935/935` backend tests, and `66/66` Playwright Chromium/Edge E2E specs (`0` skipped, `0` failed, `retries: 0`).
- **Confirmed Local Findings:** Three `P2` findings (returning student sign-in OTP account enumeration, disabled-mode omission of `DatabaseAdmission` and `/api/admin/safety`, and STUN-only NAT traversal failure without TURN) plus three `P3` hardening observations (`GET /api/auth/me` domain allowlist check, optional `Origin` header on non-GET HTTP/Socket handshakes, and proxy hop calibration).
- **External Provider Blockers Remain Open:** Live TiDB Starter connectivity/grants/migrations, Resend sender domain verification and college inbox deliverability, custom same-site domain DNS/TLS, live Fly/Render single-instance deployment overlap testing, TURN media relay provisioning, and physical iOS Safari / Android Chrome / Firefox WebRTC validation have not been executed against live infrastructure.

---

## 2. Audit Scope & Methodology

1. **Direct Source Inspection (Not Trusting Prior Reports Alone):**
   - **Auth, Session & Admission:** `backend/src/config.js`, `backend/src/db.js`, `backend/src/auth-routes.js`, `backend/src/session.js`, `backend/src/session-cookie.js`, `backend/src/session-runtime.js`.
   - **Profiles & Discovery:** `backend/src/profile-routes.js`, `backend/src/profile-service.js`.
   - **Safety, Moderation & Matchmaking:** `backend/src/safety/routes.js`, `backend/src/safety/service.js`, `backend/src/safety/coordinator.js`, `backend/src/socket.js`, `backend/src/matchmaking/runtime.js`, `backend/src/matchmaking/state.js`, `backend/src/matchmaking/rooms.js`, `backend/src/matchmaking/engine.js`, `backend/src/matchmaking/events.js`, `backend/src/matchmaking/call-signaling.js`, `backend/src/matchmaking/gateway-policy.js`.
   - **Database & Schema (Static Only):** `backend/schema.sql`, `backend/migrations/003_student_profiles.sql`.
   - **Frontend Application & WebRTC:** `frontend/index.html`, `frontend/vite.config.js`, `frontend/src/App.jsx`, `frontend/src/prod-origin.js`, `frontend/src/build-config.js`, `frontend/src/profile/ProfileDiscoveryPanel.jsx`, `frontend/src/safety/AdminModerationPanel.jsx`, `frontend/src/matchmaking/MatchmakingPanel.jsx`, `frontend/src/matchmaking/state.js`, `frontend/src/matchmaking/controller.js`, `frontend/src/matchmaking/call-protocol.js`, `frontend/src/matchmaking/webrtc-call.js`.
   - **Hosting & Deploy Configs (Static Only):** `backend/Dockerfile`, `backend/.dockerignore`, `backend/fly.toml`, `backend/scripts/deploy-fly-single.mjs`, `.github/workflows/deploy-backend-single.yml`, `frontend/wrangler.toml`, `frontend/public/_headers`, `frontend/playwright.config.js`.
2. **Prohibitions Observed:**
   - Zero source, configuration, migration, or `.env` files were modified or read.
   - Zero connections were opened to any live TiDB instance; no emails were sent; no cloud resources or TURN relays were provisioned; `MATCHMAKING_ENABLED` was never turned on globally; no commits or pushes were created.
3. **Sequential Test Execution:**
   - Ran `git diff --check`, `git status --short`, `npm --prefix frontend test`, `npm --prefix backend test`, and `npm --prefix frontend run test:e2e` strictly one at a time.

---

## 3. Product Integrity & Ephemeral Conversation Verification

| Invariant | Verified Implementation Evidence | Status |
| --- | --- | --- |
| **No persistent direct messages / chat storage** | `#sendChatMessage` in `backend/src/matchmaking/events.js` relays `chat:message` exclusively in memory to verified connected peer sockets (`r.socket` and `partnerConn.socket`) without any database write; `backend/schema.sql` contains no messages table (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`, `student_profiles`). | **VERIFIED** |
| **No chat history / conversation restoration** | `frontend/src/matchmaking/state.js` resets `chat: EMPTY_CHAT` and clears `recentMatch`/`snapshot` across `AUTH_ANONYMOUS`, `AUTH_AUTHENTICATED` (on identity change or re-login), `HEALTH_CLASSIFIED` (disabled), and `logout`; `MatchmakingController.logout()` disconnects sockets and clears state without match restoration. | **VERIFIED** |
| **No DM initiation from student directory** | `frontend/src/profile/ProfileDiscoveryPanel.jsx` detail modal explicitly renders read-only student details with copy: *"Directory cards are read-only for privacy. Direct peer invitations and messaging from directory cards are not yet enabled on the server."* No DM/invite endpoint exists in `profile-routes.js`. | **VERIFIED** |
| **Zero SDP/ICE signaling persistence** | `CallCoordinator` in `backend/src/matchmaking/call-signaling.js` holds only in-memory `callId`, `matchId`, connection IDs, phase, and timestamps (`#byMatch`, `#byConnection`, `#retiredCallIds`), relaying `sdp` and `candidate` synchronously without DB writes or logging. | **VERIFIED** |
| **Safety/moderation records separate from chat content** | `user_reports` in `backend/schema.sql` stores category/status/resolution/version metadata (`reporter_id`, `subject_id`, `match_id`, `category`, `status`, `resolution`, `review_version`) with zero conversation transcripts. | **VERIFIED** |

---

## 4. Security Domain Findings & Analysis

### 4.1 Authentication & Account Security
- **Verified Strong Controls:**
  - `backend/src/config.js`: Rejects non-loopback `HOST` outside `NODE_ENV=production`; requires separate `JWT_SECRET` and `OTP_HMAC_KEY` of `>=32` chars (`MATCHMAKING_CURSOR_SECRET` must also be `>=32` chars and distinct); enforces `DB_SSL=true` in production; `DEV_PRINT_OTP` is strictly gated on `nodeEnv !== 'production'`.
  - `backend/src/auth-routes.js`: Pre-DB validation rejects malformed emails, unsupported college domains (`isAllowedEmail`), invalid modes, missing adult attestation (`adultAttested === true` in `register`), and invalid display names (`2–60` chars). Uses 15-minute IP rate limiters (`5` requests for `/request-otp`, `20` attempts for `/verify-otp`), `OTP_MAX_ATTEMPTS`, constant-time `safeHashEquals` over HMAC-SHA256 digests, single-use OTP deletion inside the verification transaction, and active account check (`status === 'active'`).
  - `backend/src/session.js`: Issues HS256 JWTs (`issuer: 'chatzy-api'`, `audience: 'chatzy-web'`, `jti` UUIDv4, 7-day expiry) backed by `auth_sessions`; `inspectSession` verifies signature, expiry, DB `revoked_at IS NULL`, `status === 'active'`, `email_verified === 1`, and `adult_attested === 1`; `cookieOptions` enforces `httpOnly: true`, `secure: config.nodeEnv === 'production'`, and `sameSite: config.cookieSameSite`.
  - `backend/src/auth-routes.js` & `frontend/src/App.jsx`: Returning student sign-in reuses existing `users` row without overwriting `display_name`; `verifyCode()` triggers fresh `GET /api/auth/me` with `authEpochRef` fencing.
- **Confirmed Finding — `F-50-01` [`P2`]: Account Enumeration Oracle via Cooldown & Delivery Timing on `POST /api/auth/request-otp` (`mode: 'signin'`)**
  - **File / Lines:** `backend/src/auth-routes.js:68-137`.
  - **Details:** In `mode === 'signin'`, the route checks `SELECT display_name, adult_attested, status FROM users WHERE email=? FOR UPDATE` *before* reading/updating `verification_otps`. If `!existing || existing.status !== 'active' || Number(existing.adult_attested) !== 1`, it rolls back and returns `HTTP 200` immediately without writing `verification_otps` or calling `sendVerificationEmail(email, code)`. For an eligible active user, it writes `last_sent_at = now` to `verification_otps` and awaits `sendVerificationEmail`.
  - **Confirmed Consequences:**
    1. Two rapid calls (`<60s` apart within `OTP_RESEND_COOLDOWN_MS`) return `200` then `429` (`"Wait 60 seconds before requesting another code."`) for registered active adult-attested emails, vs `200` then `200` (up to the 5/15m IP limiter) for unregistered, suspended, or unattested emails.
    2. Delivery failure returns `HTTP 503` for eligible accounts vs `HTTP 200` for ineligible/unknown accounts, and external Resend network RTT creates a measurable timing discrepancy (`await sendVerificationEmail`).
    3. Existing test `returning signin mode requests OTP with email only while preserving stored identity and preventing enumeration` (`backend/tests/auth-routes.test.js`) asserts single-call parity rather than consecutive calls inside the 60s window.
- **Confirmed Finding — `F-50-03` [`P3`]: `GET /api/auth/me` Omits Active `ALLOWED_COLLEGE_DOMAINS` Check**
  - **File / Lines:** `backend/src/auth-routes.js:207`, `backend/src/session.js:84-90`, `backend/src/session-runtime.js:69-73`.
  - **Details:** `requireAuth` resolves `sessionFromToken(token)`, which calls `inspectSession(token)` with `collegeDomains = null`. Meanwhile `createProfileRouter` and enabled matchmaking enforce `allowedDomains` on every request (`403`). If a campus domain is removed from `ALLOWED_COLLEGE_DOMAINS`, existing 7-day cookie holders remain logged in on `/api/auth/me` (`200`) while Profile/Discovery/Matchmaking fail (`403`).

### 4.2 Matchmaking Security & Integrity
- **Verified Strong Controls:**
  - `backend/src/config.js:51-61`: `MATCHMAKING_ENABLED` defaults to `'false'`; setting `'true'` requires a canonical UUIDv4 `MATCHMAKING_DEPLOYMENT_ID`.
  - `backend/src/matchmaking/state.js`: Synchronous invariant verification (`#finish` / `assertInvariants()`) enforces `#queue.size + #held.size === #allocations.size`, capacity bounds, and `#matchByAccount.size === 2 * #matches.size`. Exclusive single-tab ownership (`a.owner.connectionId`), atomic search/reservation invalidation on disconnect/revoke, and non-identifying partner snapshot (`{ label: 'Verified partner', collegeEmailVerified: true, adultAttested: true }`).
  - `backend/src/matchmaking/rooms.js`: `verifyActiveMatch(matchId, senderConnectionId)` rejects `revoked`, `disposed`, `cleanupPending`, or `preparing` rooms, requires `members.size === 2` owning exact `a` and `b`, and validates `connectionGeneration`, `engineGeneration`, `ownerGeneration`, `state === 'MATCHED'`, and `reservationId === null` across both room and gateway authorities.
  - `backend/src/matchmaking/events.js` & `gateway-policy.js`: `RequestLedger` validates SHA-256 `(event, payload)` fingerprints against `(userId, requestId, connectionGeneration)` (`REQUEST_ID_REUSED` on mismatch) with bounded `perAccount: 128` / `maximum: 20000` / `ttl: 120000`; `GatewayRates` enforces per-account windows (`match:join` 6/10s, `chat:send` 12/10s, `safety:report` 3/10m & 10/24h, etc.) plus per-connection caps (`CONTROL_PACKETS_PER_10S = 20`, `ICE_PACKETS_PER_10S = 32`, `GLOBAL_PACKETS_PER_10S = 48`).

### 4.3 WebRTC & Calling Security
- **Verified Strong Controls:**
  - `backend/src/matchmaking/call-signaling.js` & `events.js`:
    - `CallCoordinator` caps active calls (`capacity: 2000`), retires terminated `callId`s into `#retiredCallIds` (`maxRetired: 4000`, `retiredTtlMs: 120000`) preventing call resurrection (`STALE_CALL`), and enforces exact caller/callee roles (`offer` only by caller, `answer` only by callee, `accept`/`reject` only by callee, etc.).
    - Strict plain-data property descriptor checks (`assertOwnPlainData`), `MAX_SDP_LENGTH = 12288` (`MAX_SDP_PAYLOAD_BYTES = 16384`), SDP header check (`^v=0` + `m=`), control-character rejection, `MAX_ICE_CANDIDATE_LENGTH = 1024` (`MAX_ICE_PAYLOAD_BYTES = 2048`), and ACK sanitization via `callAcknowledgement`.
    - `handleCall` verifies handshake `Origin` (`this.origins.has(...)`), `SessionFences` open status, token expiry, `STALE_EPOCH`, active `#verifiedPartner` (`verifyActiveMatch`), per-user/packet quotas, and deadline-bounded execution. `clearMatch` / `clearConnection` / `shutdown` tear down active calls on disconnect, block, suspension, match end, or server shutdown.
  - `frontend/src/matchmaking/webrtc-call.js` & `call-protocol.js`:
    - Enforces explicit state machine (`IDLE`, `OUTGOING`, `INCOMING`, `CONNECTING`, `CONNECTED`, `ENDING`, `ENDED`, `FAILED`), permission epoch fencing against logout/match change during async `getUserMedia()`, `remoteStream` track deduplication/stop on replacement, connection-state & ICE-state divergence handling (`iceConnectionState` `failed`/`closed`), ICE caps (`12` total / `8` host / `2` host-tcp per call), and full track/PC release on `destroy()`, `auth !== 'authenticated'`, `loggingOut`, or connection generation change.
- **Confirmed Finding — `F-50-06` [`P2` / Environmental]: STUN-Only Configuration Without TURN Relay Causes Real-World Strict-NAT Failures**
  - **File / Lines:** `frontend/src/matchmaking/call-protocol.js:68-70`, `frontend/src/matchmaking/webrtc-call.js:387-398`.
  - **Details:** `DEFAULT_ICE_SERVERS` configures only `stun:stun.l.google.com:19302` (`"Standard free public STUN configuration only. No paid TURN credentials are embedded."`). As `webrtc-call.js:394` notes explicitly in its error message, direct STUN cannot traverse symmetric NATs or strict institutional/cellular firewalls without a TURN relay.

### 4.4 Ephemeral Chat, Profiles & Data Privacy
- **Verified Strong Controls:**
  - `backend/src/profile-routes.js` & `profile-service.js`:
    - Strict ownership: all self endpoints operate on `req.user.id` (`isUuidV4`), `writeLimiter` caps profile updates (`30/15m`), and `router.all('/:profileId', authenticate, ...)` explicitly returns `403` to block cross-user mutations/deletions.
    - Privacy boundaries: `projectPublicProfile` omits `email`, `updatedAt`, and hides `graduationYear` when `show_graduation_year` is false; `canViewProfile` enforces `status === 'active'`, `email_verified === 1`, `adult_attested === 1`, active `collegeDomains` allowlist, and `hidden` / `same_college` / `all_colleges` rules on both `/discover` and `/:profileId` (returning `404` rather than leaking existence for hidden/out-of-scope users).
    - Block exclusion: SQL queries include bidirectional `NOT EXISTS (SELECT 1 FROM user_blocks ...)` AND fail closed with `503` if `user_blocks` table is missing (`isMissingBlocksTableError`), preventing silent unblocked discovery leaks.
    - SQL safety: queries use parameterized `?` placeholders plus `escapeSqlLikePattern` (`ESCAPE '\\'`) and post-query `parseStoredInterests().includes(...)` exact-tag verification.

### 4.5 Blocking, Reporting & Moderation
- **Verified Strong Controls:**
  - `backend/src/safety/routes.js`, `service.js`, `coordinator.js`:
    - `createSafetyRouter` applies `express.json({ limit: '2kb' })`, `8000ms` handler deadline, strict `Origin` header check (`ORIGIN_NOT_ALLOWED`), cookie signature verification via `cookieActorReader` followed by transactional DB admin verification (`#admins` Set from `SAFETY_ADMIN_USER_IDS` verified with canonical UUIDv4 regex in `config.js`).
    - Admin report pagination uses AES-256-GCM cursors (`encodeCursor` / `decodeCursor`) with AAD binding `['v1', scope, actor.userId, options.status, options.limit]` and 15-minute expiry (`900000ms`).
    - Moderation actions validate `expectedReviewVersion`, `operationId` UUIDv4, allowed status transitions, self-suspension prohibition (`SELF_SUSPENSION_NOT_ALLOWED` 409), and per-admin `mutationLimit` (`10` distinct `operationId`s per `60000ms`, capped at `5000` tracked admins).
  - `frontend/src/App.jsx` & `frontend/src/safety/AdminModerationPanel.jsx`:
    - Moderation workspace is not linked in student navigation (`NAV_ITEMS`) and opens strictly on `#moderation`, never calling `/api/admin/safety/*` for regular users on mount; resets all queue/filter/confirmation state on `user?.id` switch (`prevUserIdRef`); focuses Cancel by default inside confirmation dialogs to prevent accidental suspensions; enforces keyboard `Escape` and dialog `Tab` trap.
- **Confirmed Finding — `F-50-02` [`P2` — Availability & Phase 0 Governance]: Disabled Mode (`MATCHMAKING_ENABLED=false`) Bypasses `DatabaseAdmission` and Does Not Mount `/api/admin/safety`**
  - **File / Lines:** `backend/src/matchmaking/runtime.js:567-604` vs `1045-1071`, `backend/src/db.js:4-12`.
  - **Details:** In `createDisabledRuntime`, `authRouter` and `profileRouter` pass raw `database: pool` (`connectionLimit: 8`) directly rather than the `DatabaseAdmission`-bounded `authDatabase` adapter used in `createEnabledRuntime`, and `safetyRouter` is omitted completely (returning 404 on `/api/admin/safety/*` whenever matchmaking is paused).
  - **Impact:** Heavy Phase 0 directory `LIKE '%...%'` queries share the raw 8-connection pool with OTP authentication without lane isolation/priority budgets; additionally, admins have no API moderation path while matchmaking is toggled `false`.

### 4.6 API & Backend Security
- **Verified Strong Controls:**
  - `buildExpressApp` in `backend/src/matchmaking/runtime.js`: Uses `helmet()`, `cors({ origin, credentials: true })` (rejecting disallowed origins with 403), `16kb` global JSON cap (`2kb` on safety router), global `/api` limiter (`150/15m`), non-blocking `GET /api/ready` (`503` during `STARTING`, `RECOVERING`, `DRAINING`, `CLOSED`, `UNAVAILABLE`; `200` when `READY` or `DISABLED` without DB queries), and HTTP keep-alive/headers/request timeouts (`65s` / `66s` / `300s` defaults in `config.js`).
  - `server-lifecycle.js` & `runtime.js:1325-1410`: Coalesces concurrent `start()` / `shutdown()`, deduplicates `SIGTERM`/`SIGINT`, closes HTTP/Socket.IO entrypoints during `draining = true` (`503` new HTTP, Socket handshake refusal), notifies matched sockets (`server_shutdown`), settles bounded admission work before closing the DB pool, and applies a force-exit watchdog (`shutdownTimeoutMs + 2000`).
- **Confirmed Finding — `F-50-04` [`P3`]: Omitted `Origin` Header Permitted on Non-GET HTTP Routes and Initial Socket Handshake**
  - **File / Lines:** `backend/src/matchmaking/runtime.js:133-138`, `backend/src/socket.js:24-25`, `backend/src/config.js:93-97`.
  - **Details:** Express Origin middleware rejects state-changing requests only when `origin` is truthy (`origin && !webOrigins.includes(origin)`), and `socket.js:24` mirrors `if (origin && !origins.includes(origin))`. Meanwhile `MatchmakingGateway.handleCall` (`events.js:561`) requires `this.origins.has(origin)`. With default `COOKIE_SAMESITE=lax` on same-site subdomains, browsers block cross-site credentialed POSTs; however, `config.js:93` allows `COOKIE_SAMESITE=none` in production, and `POST /api/auth/logout` accepts an empty body without checking `Content-Type: application/json`.
  - **Risk:** Defense-in-depth weakness if `COOKIE_SAMESITE=none` were ever enabled for cross-site hosting and an unusual client/proxy stripped `Origin`.
- **Confirmed Finding — `F-50-05` [`P3`]: `express-rate-limit` Relies on Accurate `TRUST_PROXY_HOPS` Calibration & Single-Instance Memory**
  - **File / Lines:** `backend/fly.toml:42`, `backend/src/config.js:92`, `backend/src/matchmaking/runtime.js:118`.
  - **Details:** Express IP rate limiters depend on `trust proxy` (`TRUST_PROXY_HOPS`). `fly.toml` correctly configures `"1"` for direct Fly Proxy, noting `"2"` would be needed only behind origin-locked Cloudflare Proxy + Fly Proxy. Misconfiguration (e.g., enabling Cloudflare proxy with `TRUST_PROXY_HOPS=1`, or setting hops too high) causes either shared-proxy lockout across all users or `X-Forwarded-For` spoofing on OTP/profile limiters. Furthermore, in-memory `express-rate-limit` assumes strictly single-instance deployment.

### 4.7 Database & Data Isolation (Source-Level Only)
- **Verified Strong Controls:**
  - `backend/src/config.js:24-27, 128`: Production mode enforces `DB_SSL=true` with `{ minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true }`.
  - `backend/schema.sql` & `backend/migrations/003_student_profiles.sql`: Tables isolate concerns cleanly without cascading foreign keys (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`, `student_profiles`) and index high-frequency lookups (`idx_blocks_reverse`, `uq_reports_reporter_match`, `uq_reports_review_key`, `idx_student_profiles_discovery`).
  - `backend/Dockerfile:18-24` & `.dockerignore:31-33`: Staging migration helpers (`staging-migrator.js`, `staging-migration-env.js`, `staging-migration-sql.js`) and `migrations/*.sql` are excluded from the runtime container image so runtime containers carry zero migration scripts.
  - **Limitation:** Zero live queries, grants, or schema migrations were run against any TiDB instance during Step 1.50.

### 4.8 Frontend Security & UI Safety
- **Verified Strong Controls:**
  - **XSS / DOM Injection:** Workspace scan across `frontend/src/` confirmed **zero** occurrences of `dangerouslySetInnerHTML`, `innerHTML`, `eval(`, `localStorage`, `sessionStorage`, or `indexedDB`. Only standard JSX text rendering and an internal `<a href="#workspace-main">` skip link exist.
  - **Production API Origin Validation & CSP:** `frontend/src/prod-origin.js` and `build-config.js` reject missing, malformed, plain `http://`, credential-bearing, path-containing, and loopback/trailing-dot origins (`localhost.`, `127.*`, `[::1]`, `.local`) at `vite build` time; `vite.config.js` dynamically generates `dist/_headers` with strict CSP (`default-src 'self'`, `script-src 'self'`, pinned `connect-src 'self' https://<apiHost> wss://<apiHost>`, `object-src 'none'`, `frame-ancestors 'none'`, `Permissions-Policy: camera=(self), microphone=(self), geolocation=()`).
  - **Account-Switch & Cold-Start Safety:**
    - `frontend/src/App.jsx`: Uses monotonic `authEpochRef` to fence stale `/api/auth/me` cold-start responses; resets nav, moderation hash, dirty flags, OTP fields, and user state on sign-out or session invalidation (`401`/`403`).
    - `frontend/src/profile/ProfileDiscoveryPanel.jsx:857-880` and `frontend/src/safety/AdminModerationPanel.jsx:713-728`: Both explicitly watch `user?.id` changes and wipe previous user drafts, discovery lists, moderation queues, cursors, and dialogs cleanly even without component unmount.
    - Cold-start retry layer (`cold-start.js` used in `App.jsx` and API modules) strictly retries idempotent `GET` requests while guaranteeing `POST`/`PUT` mutations execute at most once (`executeMutationRequest`).

### 4.9 Infrastructure & Deployment Assumptions (Static Only)
- **Verified Strong Controls:**
  - `backend/Dockerfile`: Builds on `node:22-alpine`, installs `tini` (PID 1 signal forwarding) and `ca-certificates`, runs `npm ci --omit=dev --ignore-scripts`, removes staging migrator modules, switches to unprivileged `USER node`, sets `DEV_PRINT_OTP=false` and `CHATZY_DISABLE_DOTENV=1`, and uses bounded `/api/ready` Docker healthcheck (`4000ms` timeout).
  - `backend/.dockerignore`: Excludes `**/.env`, `**/.env.*`, `**/*.pem`, `**/*.key`, `**/tests`, `**/scripts`, `**/migrations`, `**/docs`, `**/*.sql`, `fly.toml`, and `staging-migrator*`.
  - `backend/fly.toml`: Pins Singapore region (`sin`), `kill_signal = "SIGTERM"`, `kill_timeout = "15s"` (exceeding `MATCHMAKING_SHUTDOWN_TIMEOUT_MS=5000` + `2000ms` watchdog), `auto_stop_machines = "off"`, `auto_start_machines = false`, `min_machines_running = 1`, `strategy = "immediate"`, and `MATCHMAKING_ENABLED = "false"`.
  - `.github/workflows/deploy-backend-single.yml` & `backend/scripts/deploy-fly-single.mjs`: Enforces `concurrency` serialization, validates `MATCHMAKING_ENABLED = "false"` in `fly.toml`, requires HTTPS `/api/ready` check, and explicitly documents that `os.tmpdir()` deploy locks remain local to a single runner/host.
  - `frontend/wrangler.toml`: Defers `VITE_API_URL` to Cloudflare Pages dashboard env vars per environment and omits `404.html` so Cloudflare native SPA fallback serves `/index.html`.
- **Operational Caveat:** As documented inside `backend/fly.toml:8-13`, repository config alone cannot block manual raw `flyctl` multi-machine deployments (`--ha=true` default on `fly deploy`) or cross-runner deployments outside GitHub workflow serialization.

---

## 5. Offline Test Verification Results

All suites ran sequentially after read-only inspection (`git diff --check` exit code `0`):

| Suite / Check | Command | Executed Scope | Exact Outcome | Notes / Limitations |
| --- | --- | --- | --- | --- |
| **Whitespace / Patch Integrity** | `git diff --check` | Full working tree | **Exit `0`** | Clean (`DIFF_CHECK_EXIT=0`); `git status --short` confirms zero `.env` changes (`STATUS_EXIT=0`). |
| **Frontend Unit & Component Suite** | `npm --prefix frontend test` | `node --test tests/*.test.js` | **146/146 passed**, `0` failed, `0` skipped (`32,972.65 ms`, exit `0`) | Uses Node test runner with mocked `fetch`/timers, SSR views, compiled bundle inspection, and real local loopback HTTP/Socket.IO mocks. |
| **Backend Unit & Integration Suite** | `npm --prefix backend test` | `node --test tests/*.test.js` | **935/935 passed**, `0` failed, `0` skipped (`46,990.11 ms`, exit `0`) | Offline simulated/mocked DB, email delivery, and subprocess lifecycle tests; zero live TiDB or Resend connections. |
| **Playwright E2E Suite** | `npm --prefix frontend run test:e2e` | `playwright test` (`workers: 1`, `retries: 0`) | **66/66 passed**, `0` failed, `0` skipped (`5m12s` / `5.2m`, exit `0`) | Headless Chromium & local Microsoft Edge on Windows with offline pool/mocked OTP/fake media streams (`API error: UNEXPECTED_ERROR` printed 3 times during expected fault tests in `01-phase0-and-auth.spec.js`). Real internet/NAT, Firefox, Android, iOS, and live TiDB/Resend not covered. |

---

## 6. Consolidated Findings Register (`P0`–`P3`)

| ID | Severity | Status | Component | Summary | Recommended Action (Future Step) |
| --- | --- | --- | --- | --- | --- |
| **F-50-01** | `P2` | **Confirmed** | `backend/src/auth-routes.js:68-137` | Returning sign-in `mode: 'signin'` checks `users` before `verification_otps` cooldown & awaits `sendVerificationEmail`, leaking active account existence on 2nd request (`429` vs `200`), delivery failure (`503` vs `200`), and response latency. | Record cooldown state consistently or apply uniform constant-response/async dispatch handling without disclosing account state, and add multi-call E2E/unit regression tests. |
| **F-50-02** | `P2` | **Confirmed** | `backend/src/matchmaking/runtime.js:567-604` vs `1045-1071`, `db.js:4-12` | `MATCHMAKING_ENABLED=false` wires `authRouter` and `profileRouter` directly to raw 8-connection `pool` without `DatabaseAdmission` lanes, and omits `/api/admin/safety` routing entirely. | Explicitly decide whether Phase 0 needs `/api/admin/safety` triage and/or wrap disabled-mode routers in bounded `DatabaseAdmission` lanes before multi-student discovery load grows. |
| **F-50-06** | `P2` | **Confirmed (Env Blocker)** | `frontend/src/matchmaking/call-protocol.js:68-70`, `webrtc-call.js:387-398` | STUN-only ICE config (`stun:stun.l.google.com:19302`) cannot connect calls across symmetric NATs or strict campus/mobile firewalls without a TURN server. | Keep Phase 0 calling disabled; provision an authenticated, TLS/UDP TURN relay with short-lived dynamic credentials before enabling production audio/video calls. |
| **F-50-03** | `P3` | **Confirmed** | `backend/src/session.js:84-90`, `auth-routes.js:207`, `session-runtime.js:69-73` | `GET /api/auth/me` passes `collegeDomains: null` into `inspectSession`, allowing existing cookies from removed domains to load the workspace even though Profile/Matchmaking reject them (`403`). | Pass active `collegeDomains` into `inspectSession` across `sessionFromToken` and disabled-mode `sessionRuntime` so revoked campus domains fail closed consistently. |
| **F-50-04** | `P3` | **Confirmed** | `backend/src/matchmaking/runtime.js:133-138`, `socket.js:24-25`, `config.js:93-97` | Non-GET HTTP middleware and `socket.js` permit omitted `Origin` headers; `/api/auth/logout` accepts empty body without `Content-Type: application/json`; `COOKIE_SAMESITE=none` is allowed in prod. | Keep same-site domain topology with `COOKIE_SAMESITE=lax`, or require `Origin` / `Sec-Fetch-Site` + `Content-Type: application/json` / custom CSRF header on cookie mutations if cross-site hosting is ever adopted. |
| **F-50-05** | `P3` | **Confirmed** | `backend/fly.toml:42`, `config.js:92`, `runtime.js:118` | In-memory Express rate limiters rely strictly on accurate `TRUST_PROXY_HOPS` (`1` vs `2`) matching live edge proxy chain. | Verify observed `req.ip` against proxy chain (`TRUST_PROXY_HOPS`) before opening staging/production traffic and keep DNS proxy settings matching hop config. |

---

## 7. Unverified External Dependencies & Open Infrastructure Blockers

The following items cannot be proven by local code inspection or offline tests and **remain mandatory gates before staging or production launch**:
1. **Managed Database (TiDB Starter):** Dedicated non-disposable staging cluster/prefix, minimal runtime vs migration grants, TLS verification (`verifyIdentity: true`), and executed `000`–`003` migrations.
2. **Production Email Delivery (Resend):** Custom sender domain DNS verification (DKIM/SPF/DMARC), removal of onboarding sandbox limits, and deliverability testing to real university `.edu` / `.ac.in` filters.
3. **Domain, Same-Site Cookies & DNS Routing:** Owned/registered domain hosting `app.<domain>` (Cloudflare Pages) and `api.<domain>` (Render/Fly) as same-site hosts so `COOKIE_SAMESITE=lax` holds reliably, plus verified Cloudflare Pages `_headers` CSP enforcement at the edge.
4. **Live Single-Instance Hosting & Cold Start Behavior:** Validated Render/Fly live container health, `/api/ready` checks, verified zero overlapping instances during deploy/restart, and calibrated `TRUST_PROXY_HOPS`.
5. **WebRTC TURN Infrastructure & Cross-Platform Hardware Validation:** Provisioned metered TURN relay, plus real-device network testing on Firefox, Android Chrome, and iOS Safari across symmetric/cellular NATs.
6. **Repository Hygiene:** Uncommitted multi-step worktree (`git status --short` lists Steps 1.8–1.50 edits and `chatzy-unit6.1-corrections.patch`) should be cleanly reviewed and committed under normal Git review once appropriate.

---

## 8. Readiness Verdict & Decision

- **Local Code & Product Security:** **`PASS WITH MINOR FINDINGS (3× P2, 3× P3, 0× P0/P1)`** — Offline architecture, authentication foundations (aside from `signin` enumeration), matchmaking ownership/room fencing, WebRTC signaling authorization, ephemeral zero-storage guarantees, profile privacy/blocks, admin moderation authorization, and React/CSP/CORS hygiene are solid and verified across `1,147` automated offline checks (`146` frontend + `935` backend + `66` E2E).
- **Live Staging / Production Readiness:** **`BLOCKED ON EXTERNAL INFRASTRUCTURE + P2 REMEDIATIONS`** (`STEP1.50_SECURITY_AUDIT_PASS_WITH_BLOCKERS`).
- **Recommended Next Step Order:**
  1. Remediate `F-50-01` (uniform `mode: 'signin'` OTP cooldown/response handling + regression test) and `F-50-03` (`collegeDomains` enforcement on `/api/auth/me`).
  2. Confirm Phase 0 decision on `F-50-02` (bounded `DatabaseAdmission` / admin moderation availability when `MATCHMAKING_ENABLED=false`) and verify `F-50-04`/`F-50-05` hardening rules.
  3. Complete Git hygiene/commit review, then proceed through controlled external provider provisioning (TiDB staging migrations, Resend domain verification, same-site domain/edge proxy check, single-instance deploy test, and TURN provisioning prior to enabling `MATCHMAKING_ENABLED=true`).
