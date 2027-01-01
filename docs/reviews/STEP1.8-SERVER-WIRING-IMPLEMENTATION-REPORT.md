# chatZy — Step 1.8 Production Server Wiring and Runtime Integration Report

- **Date:** `2026-12-21`
- **Branch:** `feature/phase1-step1.6`
- **Base Commit:** `75a80864e7914ac93f26b0d2ddf56820e8cf586c`
- **Scope & Safety Compliance:** Offline implementation, source integration, and mocked/subprocess verification only. **Zero database connections, zero deployments, zero modifications to environment files (`.env`), zero production matchmaking activation (`MATCHMAKING_ENABLED` remains `false`), zero deadline/pool/admission limit changes, and zero git commits.**

---

## 1. Final Status

**`STEP1.8_IMPLEMENTATION_PASS_WITH_WARNINGS`**

Normal `chatZy` backend startup ([server.js](../../backend/src/server.js)) is now wired through [server-lifecycle.js](../../backend/src/server-lifecycle.js) and [createMatchmakingRuntime()](../../backend/src/matchmaking/runtime.js) with validated configuration ([config.js](../../backend/src/config.js)), conditional Phase 0 vs Phase 1 initialization, `/api/admin/safety/*` mounting and authorization, `DatabaseAdmission` integration across enabled authentication/matchmaking/safety/preflight paths, draining request/socket rejection guards ([socket.js](../../backend/src/socket.js), [runtime.js](../../backend/src/matchmaking/runtime.js)), and single-execution bounded `SIGTERM`/`SIGINT` graceful shutdown.

All offline test suites pass after the final edit (`854/854` backend including `7/7` new Step 1.8 tests, `90/90` frontend, Vite production build `PASS`, `git diff --check` clean, and all live suites cleanly skipped with zero database sockets opened). The `WITH_WARNINGS` classification reflects pre-cutover operational prerequisites outside Step 1.8's offline scope (live Resend email configuration, live TiDB `MATCHMAKING_ENABLED=true` verification of `src/server.js`, non-disposable staging DB migration tooling, automated retention execution, and single-instance deployment packaging).

---

## 2. Architecture & Integration Design

```text
config.js (fail-closed env validation; MATCHMAKING_ENABLED=false default)
   │
   ▼
server.js (thin singleton entrypoint)
   │
   ▼
server-lifecycle.js (createServerLifecycle)
   ├─ Guards against duplicate initialization & concurrent start() calls
   ├─ Attaches single-execution SIGTERM / SIGINT handlers & cleans up listeners on exit/failure
   └─ Instantiates createMatchmakingRuntime(...) ONCE with pool, config, shutdownTimeoutMs
         │
         ├─── enabled = false (Default Phase 0 Mode)
         │      ├─ GET /api/health -> { ok: true, service: 'chatzy-api' }
         │      ├─ Draining middleware -> 503 + Connection: close on non-health routes when draining
         │      ├─ /api/auth -> Phase 0 createAuthRouter({ database: pool }) + health queries only
         │      ├─ /api/admin/safety/* -> unmounted (404)
         │      ├─ Socket.IO -> authenticated self-only + draining handshake guard
         │      └─ shutdown() -> refuse new traffic, close IO/HTTP, end pool within deadline
         │
         └─── enabled = true (Requires valid canonical UUID v4 MATCHMAKING_DEPLOYMENT_ID)
                ├─ DatabaseAdmission (unchanged slots/queues/waits, max 8 pool connections)
                ├─ MatchmakingRepository (3s / 5s / 8s deadlines preserved) + SessionFences
                ├─ /api/health -> { ok: true, service: 'chatzy-api', availability }
                ├─ Draining middleware -> 503 + Connection: close on new keep-alive requests
                ├─ /api/auth -> authRouter wrapped via createAuthDatabase(repository) & sessionRuntime
                ├─ /api/admin/safety/* -> createSafetyRouter (JWT + SessionFence + adminUserIds allowlist)
                ├─ Socket.IO -> SocketGateway + RoomManager + isDraining() handshake refusal
                ├─ start() -> verifyEnabledSchema() via 'critical-maintenance' + prior-epoch recovery + engine.boot/start
                └─ shutdown() -> stop HTTP/IO handshakes, SafetyCoordinator & MatchingEngine shutdown,
                                 bounded drain & due reconciliation, close IO/HTTP, conditional pool.end()
```

### Key Runtime Behaviors Integrated

1. **Conditional Matchmaking Initialization (`A` & `E`):**
   - Replaced the blanket throw on `MATCHMAKING_ENABLED=true` in [config.js](../../backend/src/config.js) with fail-closed validation requiring `MATCHMAKING_DEPLOYMENT_ID` (canonical lowercase UUID v4) whenever `MATCHMAKING_ENABLED=true`.
   - Added strict integer validation for `PORT` (`0..65535`, default `4000`), `DB_PORT` (`1..65535`, default `4000`), `MATCHMAKING_SHUTDOWN_TIMEOUT_MS` (`1..60000`, default `5000`), college-domain whitespace rejection, and optional `MATCHMAKING_CURSOR_SECRET` (`>= 32` chars, distinct from `JWT_SECRET`/`OTP_HMAC_KEY`, attached non-enumerably so secrets never JSON-serialize).
   - Preserved `MATCHMAKING_ENABLED=false` as default, empty `SAFETY_ADMIN_USER_IDS=[]` (default-deny admin policy), and exact `{ enabled, deploymentId, adminUserIds }` structure on `config.matchmaking`.
2. **Duplicate Init & Startup Failure Hygiene (`A`):**
   - [server-lifecycle.js](../../backend/src/server-lifecycle.js) coalesces concurrent/repeated `start()` calls onto a single runtime instance, refuses `start()` after shutdown (`SERVICE_UNAVAILABLE`), detaches signal listeners on failure, ensures `pool.end()` runs even if runtime construction throws synchronously before `runtime` exists, logs only `safeErrorCode(error)` (zero secrets), and sets `process.exitCode = 1`.
3. **Safety Administration Routes (`B`):**
   - When `MATCHMAKING_ENABLED=true`, `/api/admin/safety/reports` and `/api/admin/safety/reports/:reportId/review` mount via `createSafetyRouter` with `cookieActorReader`, `SessionFences` verification (`401 UNAUTHORIZED_SESSION` / `403 ACCOUNT_INELIGIBLE`), `Origin` enforcement (`403 ORIGIN_NOT_ALLOWED`), transactional `repository.lockActors(..., { admin: true })` (`403 ADMIN_FORBIDDEN` for ordinary users or empty `SAFETY_ADMIN_USER_IDS`), and coordinator-tracked CAS reviews.
   - When `MATCHMAKING_ENABLED=false`, `/api/admin/safety/*` remains unmounted (`404`).
4. **Database Admission Integration (`C`):**
   - In `enabled: true` mode, ALL startup schema inspection (`critical-maintenance`), matchmaking transactions (`background`/`foreground`/`critical-*`), safety moderation (`foreground`), Socket.IO authentication (`authentication` + `critical-interactive`), and `/api/auth/*` routes (`createAuthDatabase(repository)` using `authentication` + `sessionRuntime.revokeSession` using `critical-interactive`) flow exclusively through `DatabaseAdmission`, leaving `db-admission.js` lane limits, `deadline.js` `3s/5s/8s` bounds, and `db.js` 8-connection pool limit completely untouched.
   - In `enabled: false` mode, existing Phase 0 behavior is preserved untouched (matching existing startup/schema-independence contracts).
5. **Graceful Shutdown & Drain Guards (`D`):**
   - [server-lifecycle.js](../../backend/src/server-lifecycle.js) handles `SIGTERM` and `SIGINT` idempotently (`handleSignal` deduplicates repeated/mixed signals onto one shutdown execution and detaches listeners cleanly).
   - Added `isDraining()` request refusal in both [runtime.js](../../backend/src/matchmaking/runtime.js) (`buildExpressApp`, returning `503` + `Connection: close` for non-health routes while `/api/health` continues reporting `availability: 'DRAINING'`) and [socket.js](../../backend/src/socket.js) (rejecting new Socket.IO handshakes immediately before database session lookup or gateway registration, aligned across both disabled and enabled modes).
   - [server.js](../../backend/src/server.js) closes lingering HTTP connections and schedules an unref'd exit fallback (`code 1`) only if a bounded shutdown times out (`!receipt.drained`); normal drained shutdowns allow clean natural process exit (`code 0`).

---

## 3. Files Changed

| File | Action | Purpose |
|---|---|---|
| [backend/src/config.js](../../backend/src/config.js) | Modified | Validate `MATCHMAKING_ENABLED` + required `MATCHMAKING_DEPLOYMENT_ID` when enabled, `PORT`, `DB_PORT`, `MATCHMAKING_SHUTDOWN_TIMEOUT_MS`, domain formatting, and optional non-enumerable `MATCHMAKING_CURSOR_SECRET` while preserving disabled-by-default behavior. |
| [backend/src/socket.js](../../backend/src/socket.js) | Modified | Add `isDraining()` check in `io.use` and `io.on('connection')` to reject/close new Socket.IO connections immediately during shutdown drain. |
| [backend/src/matchmaking/runtime.js](../../backend/src/matchmaking/runtime.js) | Modified | Reject new non-health HTTP requests on existing sockets with `503` (`Connection: close`) when draining, close disabled-mode Engine.IO transports during drain, pass `isDraining` into `attachSocketServer`, and honor injected `jwtSecret` parameter in `cookieActorReader`. |
| [backend/src/server-lifecycle.js](../../backend/src/server-lifecycle.js) | Created | Reusable idempotent server lifecycle controller (`start`, `shutdown`, `handleSignal`, `detachSignals`) with duplicate-init/signal coalescing, early-failure pool cleanup, and bounded shutdown handling. |
| [backend/src/server.js](../../backend/src/server.js) | Modified | Replace standalone Phase 0 HTTP/pool wiring with singleton `createServerLifecycle({ config, pool, ... })` startup and timeout fallback. |
| [backend/tests/step18-server-wiring.test.js](../../backend/tests/step18-server-wiring.test.js) | Created | `7` unit and real `src/server.js` subprocess tests covering config validation, startup failure (`MATCHMAKING_SCHEMA_MISSING` & `ECONNREFUSED`), disabled default mode, enabled wiring (`/api/health`, `/api/admin/safety/*` `401`/`403`/`200`, `DatabaseAdmission` auth, Socket.IO gateway, `SIGTERM`/`SIGINT` deduplication), duplicate-start prevention, bounded admission queue saturation (`BUSY` rejection at queue cap `32`), keep-alive `503` rejection, and bounded shutdown timeout behavior. |
| [docs/reviews/STEP1.8-SERVER-WIRING-IMPLEMENTATION-REPORT.md](STEP1.8-SERVER-WIRING-IMPLEMENTATION-REPORT.md) | Created | This implementation and verification report. |

---

## 4. Verification Evidence (Post-Final-Edit, Strictly Offline)

| Verification Command | Result | Observed Counts & Details |
|---|---|---|
| `node --test backend/tests/step18-server-wiring.test.js` | **PASS** | **`7 / 7` PASS**, `0` fail, `0` skipped (`4,891.36 ms`); real `src/server.js` child processes exited cleanly with mocked pools (`0` live DB connections). |
| `npm --prefix backend test` | **PASS** | **`854 / 854` PASS**, `0` fail, `0` skipped (`44,755.00 ms`); includes all existing auth, config, foundation, deadline, admission, coordinator, engine, gateway, security, and runtime-composition regression suites plus Step 1.8. |
| `npm --prefix frontend test` | **PASS** | **`90 / 90` PASS**, `0` fail, `0` skipped (`33,995.73 ms`). |
| `npm --prefix frontend run build` | **PASS** | `vite v6.4.6` built `62` modules in `806 ms` (`dist/index.html` `0.59 kB`, CSS `15.11 kB`, JS `298.31 kB`). |
| `npm --prefix backend run test:foundation:live` *(no flags)* | **PASS (Skipped)** | `2` skipped, `0` failed (`313.28 ms`). |
| `npm --prefix backend run test:integration` *(no flags)* | **PASS (Skipped)** | `13` skipped, `0` failed (`994.42 ms`). |
| `npm --prefix backend run test:matchmaking:live` *(no flags)* | **PASS (Skipped)** | `6` skipped, `0` failed (`1,337.41 ms`). |
| `git diff --check` | **PASS** | Exit code `0` (`0` whitespace issues). |

### Immutable Production Constraint Audit

Verified zero diff (`IMMUTABLE_DIFF_EXIT=0`) on:
- [backend/src/db.js](../../backend/src/db.js) (`connectionLimit: 8` preserved)
- [backend/src/db-admission.js](../../backend/src/db-admission.js) (exact 5-lane limits/waits/queues preserved)
- [backend/src/matchmaking/deadline.js](../../backend/src/matchmaking/deadline.js) (`3,000 ms` / `5,000 ms` / `8,000 ms` deadlines preserved)
- [backend/schema.sql](../../backend/schema.sql) and `backend/migrations/*` (schemas and grants untouched)
- [backend/.env](../../backend/.env) and `frontend/.env` (byte-identical SHA-256 checksums; `MATCHMAKING_ENABLED=false` preserved)

---

## 5. Failure Handling & Remaining Deployment Blockers / Warnings

### Failure Handling Implemented
- **Invalid/Incomplete Env Configuration:** Process fails synchronously at import in `config.js` before pool creation or socket bind, logging no secrets.
- **Unreachable DB or Schema Conflict on Enabled Startup:** `runtime.start()` aborts before HTTP `listen()`, tears down IO/runtime, closes `pool.end()`, detaches `SIGTERM`/`SIGINT` listeners, logs only `safeErrorCode(error)` (e.g. `ECONNREFUSED`, `MATCHMAKING_SCHEMA_MISSING`), and exits with code `1`.
- **Bounded Shutdown Under Stuck Leases or Active Requests:** `shutdown()` closes listening sockets, rejects keep-alive API calls (`503`) and new Socket.IO handshakes, preserves `pool` open rather than terminating mid-lease if non-pool drain times out (`drained: false, timedOut: true`), logs `SHUTDOWN_TIMEOUT`, sets `exitCode = 1`, closes residual HTTP sockets, and avoids hanging indefinitely via an unref'd exit timer on OS termination signals.

### Remaining Pre-Deployment Blockers / Warnings
1. **Unconfigured Transactional Email Delivery (`RESEND_API_KEY` / `EMAIL_FROM`):** [config.js](../../backend/src/config.js) intentionally keeps `RESEND_API_KEY` and `EMAIL_FROM` optional at boot to preserve `config.test.js` and `production-proxy.test.js` test suites; however, in `NODE_ENV=production` (`devPrintOtp: false`), [mailer.js](../../backend/src/mailer.js) fails all OTP sends (`503`) until valid Resend credentials and a verified sender domain are configured and live-tested.
2. **Untested Live `src/server.js` Process with `MATCHMAKING_ENABLED=true` on TiDB:** Only mocked-pool offline subprocesses verified `src/server.js` in Step 1.8 (per Step 1.8's offline restriction). A separately authorized staging/disposable live run of `src/server.js` (`MATCHMAKING_ENABLED=true`) against TiDB Cloud remains required before cutover.
3. **Staging Database Provisioning & Least-Privilege Grants:** Existing `db:bootstrap:phase0` and migration CLI scripts reject non-disposable targets via `test-db-env.js`; a reviewed staging SQL provisioning runbook and least-privilege non-DDL runtime credentials remain prerequisites before deployment.
4. **Operational & Product Gaps Outside Step 1.8:** No scheduled worker invokes bounded `repository.retentionCandidates()` / `purgeRetention()` or purges expired `verification_otps` / `auth_sessions`; no deployment container/reverse-proxy/alerting manifests or frontend Admin Moderation UI exist; and state remains single-process (`NODE` in-memory queue/fences/rate maps) with Phase 2 user messaging/A-V unbuilt.
