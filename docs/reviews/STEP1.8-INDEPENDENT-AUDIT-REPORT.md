# chatZy — Step 1.8 Independent Server Wiring Audit Report

- **Audit Date:** `2026-12-21`
- **Branch:** `feature/phase1-step1.6`
- **Base Commit:** `75a80864e7914ac93f26b0d2ddf56820e8cf586c` (+ uncommitted Step 1.8 files audited below)
- **Audited Artifacts:**
  - [backend/src/server.js](../../backend/src/server.js)
  - [backend/src/server-lifecycle.js](../../backend/src/server-lifecycle.js)
  - [backend/src/config.js](../../backend/src/config.js)
  - [backend/src/socket.js](../../backend/src/socket.js)
  - [backend/src/matchmaking/runtime.js](../../backend/src/matchmaking/runtime.js)
  - [backend/tests/step18-server-wiring.test.js](../../backend/tests/step18-server-wiring.test.js)
  - [docs/reviews/STEP1.8-SERVER-WIRING-IMPLEMENTATION-REPORT.md](STEP1.8-SERVER-WIRING-IMPLEMENTATION-REPORT.md)
- **Restrictions Honored:** Zero live database tests/connections, zero deployments, zero `.env` or production edits, zero matchmaking activation (`MATCHMAKING_ENABLED=false`), zero deadline/pool/admission limit changes, and zero git commits.

---

## 1. Final Audit Decision

**`STEP1.8_AUDIT_PASS_WITH_WARNINGS`**

All `12` audit priorities pass source-level verification and offline test execution (`855/855` backend, `90/90` frontend, Vite production build `PASS`, opt-in live suites cleanly skipped with zero database connections). During the audit, three targeted hardenings were applied cleanly without changing immutable production constraints:
1. Shared strict integer helper (`parseBoundedInteger`) in [config.js](../../backend/src/config.js) covering `TRUST_PROXY_HOPS` as well as `PORT`, `DB_PORT`, and `MATCHMAKING_SHUTDOWN_TIMEOUT_MS` (rejecting hex/scientific strings such as `'0x1'` or `'1e0'`).
2. `startFailed` single-start guard and an unref'd signal shutdown watchdog (`defaultShutdownTimeoutMs + 2000`) inside [server-lifecycle.js](../../backend/src/server-lifecycle.js).
3. New end-to-end subprocess regression test in [step18-server-wiring.test.js](../../backend/tests/step18-server-wiring.test.js) verifying that a real `src/server.js` child process with a permanently stalled DB request exits non-zero cleanly after bounded `SIGTERM` timeout rather than hanging indefinitely.

No blocking defects remain in the Step 1.8 server wiring itself. `PASS_WITH_WARNINGS` reflects strictly non-Step-1.8 operational/live-verification warnings carried forward prior to live deployment.

---

## 2. Priority-by-Priority Independent Verification (`1–12`)

| # | Audit Priority | Status | Verified Source & Test Evidence |
|---:|---|---|---|
| **1** | **Runtime starts exactly once** | **PASS** | [server.js](../../backend/src/server.js) invokes singleton `serverLifecycle.start()` once. [server-lifecycle.js](../../backend/src/server-lifecycle.js) caches `startPromise`, returns cloned `startReceipt` on subsequent calls, rejects post-shutdown or post-failure `start()` (`startFailed` -> `SERVICE_UNAVAILABLE`), and memoizes `runtime = buildRuntime()`. Verified by concurrent/repeated `start()` and failed-retry tests in `step18-server-wiring.test.js` (`buildCount === 1`). |
| **2** | **Failed startup releases all acquired resources** | **PASS** | Config errors throw cleanly at import before pool use. Synchronous `createRuntime()` errors in [server-lifecycle.js](../../backend/src/server-lifecycle.js) close `pool.end()` (`closePoolIfUnowned`), detach signal handlers, log only `safeErrorCode(error)`, and set `exitCode = 1`. Async startup failures (`MATCHMAKING_SCHEMA_MISSING`, `ECONNREFUSED`, `EADDRINUSE`) trigger `runtime.shutdown()`, close IO/HTTP/`pool.end()`, and exit `1`. Verified by real `src/server.js` subprocess tests (`ended: true`, `endCalls: 1`). |
| **3** | **Shutdown ordering is correct** | **PASS** | Both disabled and enabled runtimes in [runtime.js](../../backend/src/matchmaking/runtime.js) execute: (a) set `draining = true`, refuse new TCP connections (`serverDrainer.initiateHttpClose()`) and keep-alive API / Socket.IO handshakes; (b) invoke `safetyCoordinator.shutdown()` and `engine.shutdown()` (revoking rooms and emitting `server_shutdown` before socket disconnect); (c) await bounded due-reconciliation, `safetyCoordinator.settle()`, `engine.settle()`, `authDatabase.settle()`, and `waitForAdmissionDrain()`; (d) drain gateway/Engine.IO/HTTP listeners; (e) invoke `poolCloser.close()` only when all non-pool components and unknown recovery obligations are drained. |
| **4** | **HTTP requests are rejected during draining** | **PASS** | `serverDrainer.initiateHttpClose()` stops new TCP connections, while the post-`/api/health` middleware in `buildExpressApp()` ([runtime.js](../../backend/src/matchmaking/runtime.js)) returns `503` `{ error: 'Server shutting down' }` with `Connection: close` on non-health requests arriving on existing pipelined/keep-alive sockets. `/api/health` continues returning `200` (`availability: 'DRAINING'` when enabled). Verified directly over pipelined HTTP/1.1 raw sockets in `step18-server-wiring.test.js`. |
| **5** | **Socket.IO rejects new connections during draining** | **PASS** | [socket.js](../../backend/src/socket.js) enforces `isDraining()` both at entry to `io.use` (before cookie/session/DB access -> `'Server shutting down'`) and post-auth / inside `io.on('connection')`, while both disabled and enabled `io.engine.on('connection')` listeners in [runtime.js](../../backend/src/matchmaking/runtime.js) close transports immediately when `draining === true`. Verified against live loopback `socket.io-client` handshakes during shutdown. |
| **6** | **Active requests and database operations are handled safely** | **PASS** | Pre-shutdown in-flight HTTP handlers finish cleanly before `serverDrainer` closes `httpServer`. In-flight `SessionFences` / `SafetyCoordinator` / `MatchingEngine` / `authDatabase` work settles via `Promise.allSettled` within `deadlineMs`; if an operation remains incomplete past timeout, `poolCloser.close()` is skipped so active DB leases are not torn down out from under in-flight handlers (`drained: false, poolClosed: false`). Verified across both `runtime-composition.test.js` (`Cases 18, 19, 26, 27`) and `step18-server-wiring.test.js`. |
| **7** | **Shutdown timeout cannot leave the process hanging indefinitely** | **PASS** | `handleSignal()` ([server-lifecycle.js](../../backend/src/server-lifecycle.js)) enforces an unref'd watchdog timer (`defaultShutdownTimeoutMs + 2000`) alongside `runtime.shutdown({ timeoutMs })`'s bounded `deadlineMs` waits. When shutdown returns `!receipt.drained` (or hits watchdog), [server.js](../../backend/src/server.js) sets `exitCode = 1` and invokes `onForceExitTimeout` (`httpServer.closeAllConnections()` + unref'd `25 ms` `process.exit(1)`). Verified in a real `src/server.js` subprocess with a hung `session:read` DB request and `MATCHMAKING_SHUTDOWN_TIMEOUT_MS=80`: process exited `1` with `SHUTDOWN_TIMEOUT` in `669.70 ms`. |
| **8** | **Repeated `SIGTERM`/`SIGINT` signals cannot cause duplicate cleanup** | **PASS** | `handleSignal()` memoizes `signalPromise` and invokes `onForceExitTimeout` through a one-shot guard (`forced`); `shutdown()` memoizes `shutdownPromise` and caches `settledShutdownReceipt`; `createPoolCloser` runs `pool.end()` once; `engine.shutdown()` / `serverDrainer` are idempotent; signal listeners are detached (`signalsAttached: 0`). Verified for repeated `SIGTERM`/`SIGTERM`/`SIGINT` bursts in both in-process lifecycle tests and real `src/server.js` subprocesses (`endCalls: 1`). |
| **9** | **Authentication and admin authorization remain secure** | **PASS** | `config.js` enforces distinct `>= 32`-char `JWT_SECRET`/`OTP_HMAC_KEY`, optional non-enumerable `>= 32`-char `MATCHMAKING_CURSOR_SECRET`, strict production TLS, `devPrintOtp = false` in production, and empty default `SAFETY_ADMIN_USER_IDS=[]`. [runtime.js](../../backend/src/matchmaking/runtime.js) mounts `/api/admin/safety/*` only when `enabled === true` with `cookieActorReader` (now using injected `jwtSecret`), `SessionFences`, `Origin` verification, and transactional `repository.lockActors(..., { admin: true })` (`401` unauth/invalid JWT, `403 ADMIN_FORBIDDEN` for non-admins/empty allowlist, `403 ORIGIN_NOT_ALLOWED`, `200` for allowlisted active admins). Phase 0 `/api/auth` security regressions all pass. |
| **10** | **`DatabaseAdmission` is applied consistently** | **PASS** | When `MATCHMAKING_ENABLED=true`, all `/api/auth/*` endpoints use `createAuthDatabase(repository)` (`authentication` lane) and `sessionRuntime.revokeSession` (`critical-interactive`), schema verification runs in `critical-maintenance`, safety routes/events run in `foreground`, matchmaking reads/transactions run in `foreground`/`background`/`critical-*`, and queue bounds remain exact (`authentication: 2/32/250`, `foreground: 2/32/250`, `background: 2/16/250`, `critical-interactive: 1/32/1000`, `critical-maintenance: 1/32/1000`, `connectionTimeoutMs: 3000`, `connectionLimit: 8`). Verified `directQueries === 0` in enabled `src/server.js` subprocess and `BUSY` (`503`) rejection on the `35th` concurrent `authentication` acquire while `critical-interactive` `/api/auth/logout` still succeeds. |
| **11** | **Disabled matchmaking remains the default** | **PASS** | Omitting `MATCHMAKING_ENABLED` resolves to `config.matchmaking.enabled === false`; `backend/.env` retains `MATCHMAKING_ENABLED=false`; disabled `src/server.js` runs only Phase 0 health/session startup queries (`0` admitted matchmaking queries), serves `{ ok: true, service: 'chatzy-api' }` on `/api/health`, returns `404` on `/api/admin/safety/*`, emits `authenticated` without gateway events, and handles `SIGTERM` cleanly. Verified by `foundation-config.test.js`, `gateway-startup.test.js`, and `step18-server-wiring.test.js`. |
| **12** | **Configuration validation does not introduce regressions** | **PASS** | Existing suites `config.test.js` and `foundation-config.test.js` pass 100% unmodified (`MM-REG-009` still rejects incomplete `MATCHMAKING_ENABLED=true` without `MATCHMAKING_DEPLOYMENT_ID` and preserves exact JSON shape of `config.matchmaking`). Added strict integer checks for `PORT`, `DB_PORT`, `TRUST_PROXY_HOPS`, and `MATCHMAKING_SHUTDOWN_TIMEOUT_MS` plus whitespace checks on `ALLOWED_COLLEGE_DOMAINS` and optional `MATCHMAKING_CURSOR_SECRET` validation. |

---

## 3. Verification Results (Post-Final-Edit, Zero Live DB Connections)

| Suite / Check | Command | Outcome | Observed Counts & Timing |
|---|---|---|---|
| **Step 1.8 Targeted Suite** | `node --test backend/tests/step18-server-wiring.test.js` | **PASS** | **`8 / 8` PASS**, `0` fail, `0` skipped (`8,540.37 ms`) |
| **Full Backend Offline Suite** | `npm --prefix backend test` | **PASS** | **`855 / 855` PASS**, `0` fail, `0` skipped (`34,836.85 ms`) |
| **Full Frontend Offline Suite** | `npm --prefix frontend test` | **PASS** | **`90 / 90` PASS**, `0` fail, `0` skipped (`33,583.28 ms`) |
| **Frontend Production Build** | `npm --prefix frontend run build` | **PASS** | `vite v6.4.6` built `62` modules in `846 ms` (`dist/index.html` `0.59 kB`, CSS `15.11 kB`, JS `298.31 kB`) |
| **Live Opt-In Skip Guards** | `test:foundation:live`, `test:integration`, `test:matchmaking:live` | **PASS (Skipped)** | `2` skipped (`368.20 ms`), `13` skipped (`983.41 ms`), `6` skipped (`1,422.87 ms`); `0` failed, `0` DB connections |
| **Diff & Secret/Constraint Check** | `git diff --check` + SHA-256 + immutable diff | **PASS** | `DIFF_CHECK=0`; `IMMUTABLE_DIFF_EXIT=0` (`db.js`, `db-admission.js`, `deadline.js`, `schema.sql`, `migrations/`, `.env` untouched) |

---

## 4. Audit Warnings (Carried Pre-Deployment Items Outside Step 1.8)

1. **No Live TiDB Verification of Wired `src/server.js` with `MATCHMAKING_ENABLED=true`:** Under Step 1.8's offline restriction, live end-to-end execution of `src/server.js` (`MATCHMAKING_ENABLED=true`) against a disposable or staging TiDB instance has not been performed yet and requires separate live authorization before cutover.
2. **Production Mailer Credentials Remaining Optional at Config Boot:** `RESEND_API_KEY` and `EMAIL_FROM` remain optional in `config.js` so existing production-mode test harnesses without live Resend credentials continue passing; `mailer.js` fails OTP delivery with HTTP `503` in `NODE_ENV=production` until real mail credentials are provisioned.
3. **Operational & Phase 2 Scope Outside Step 1.8:** Staging non-disposable DB provisioning/grants, background execution of retention/OTP/session cleanup, Admin Moderation UI, deployment manifests, and multi-instance Redis coordination (if scaling beyond one Node worker) remain outside Step 1.8 scope. Also note [STEP1.8-SERVER-WIRING-IMPLEMENTATION-REPORT.md](STEP1.8-SERVER-WIRING-IMPLEMENTATION-REPORT.md) records the pre-audit `7/7` (`854/854`) implementation run, now superseded by this audit's post-hardening `8/8` (`855/855`) baseline.
