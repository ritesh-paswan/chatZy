# Step 1.65 — Independent Phase 0 Database Admission Architecture and Security Regression Audit

**Date:** 2026-12-30  
**Audit Type:** Strictly Read-Only Independent Adversarial Architecture & Security Audit  
**Primary Implementation Audited:** [STEP1.64-PHASE0-DATABASE-ADMISSION-REMEDIATION-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.64-PHASE0-DATABASE-ADMISSION-REMEDIATION-REPORT.md)  
**Previous Architecture Review:** [STEP1.63-PHASE0-ARCHITECTURE-GOVERNANCE-REVIEW.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.63-PHASE0-ARCHITECTURE-GOVERNANCE-REVIEW.md)  
**Final Verdict:** **`STEP1.65_AUDIT_FINDINGS_REQUIRE_REMEDIATION`**

> [!CAUTION]
> **Not Production-Ready:** Core disabled-mode request/session database admission enforcement is implemented and passes all offline backend, frontend, and Playwright E2E regression suites with zero `P0`/`P1` vulnerabilities. However, independent adversarial testing identified a **`P2` unbounded startup-probe & shutdown race (`AUD-65-01`)**, three **`P3` findings (`AUD-65-02`..`04`)**, and one **`INFO` documentation discrepancy (`AUD-65-05`)**, alongside unresolved external infrastructure blockers (live TiDB Cloud Starter migrations/testing, live Resend DNS/deliverability, `TRUST_PROXY_HOPS`, metered TURN, cross-browser/device validation, and operator legal disclosures).

---

## 1. Executive Summary

An independent, read-only architecture and security audit was conducted against Step 1.64's remediation of finding **F-50-02** (Option B from Step 1.63). All modified source modules, admission/deadline primitives, authentication/profile/session/socket handlers, migration files, Step 1.64 diffs, and regression test suites were inspected directly and verified empirically through full offline test execution and targeted adversarial runtime probes.

Key audit conclusions:
1. **Ordinary request and WebSocket paths pass through `DatabaseAdmission`:** Every ordinary disabled-mode runtime operation (`/api/auth/request-otp`, `/api/auth/verify-otp`, `/api/auth/me`, `/api/auth/logout`, `/api/profile`, `PUT /api/profile`, `/api/profile/discover`, `/api/profile/:id`, Socket.IO authentication, and session revocation) executes exclusively through lane-scoped `createAdmittedDatabase` instances backed by a single shared `DatabaseAdmission` coordinator in `createDisabledRuntime()`. No ordinary request path uses the raw `mysql2` pool or falls back silently to raw pool calls.
2. **Admission lanes, limits, and deadlines are faithfully enforced:** Enabled and disabled runtimes preserve `connectionLimit: 8`, `authentication` (`2 / 32 / 250ms`), `foreground` (`2 / 32 / 250ms`), `background` (`2 / 16 / 250ms`), `critical-interactive` (`1 / 32 / 1000ms`), `critical-maintenance` (`1 / 32 / 1000ms`), `connectionTimeoutMs: 3000`, `3s` SQL call timeouts, and `8s` overall deadlines. Saturating both `authentication (2/2)` and `foreground (2/2)` still permits `POST /api/auth/logout` on `critical-interactive`.
3. **One `P2` startup/shutdown defect (`AUD-65-01`) confirmed empirically:** Unlike `verifyEnabledSchema()`, `createDisabledRuntime.start()` runs direct `pool.query('SELECT 1 AS ok')` and `pool.query('SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0')` without any `3s`/`8s` timeout bound (`sqlCall`/`withDeadline`) and outside `admission`/`databaseDrained()` tracking. An empirical adversarial probe (`Probe A`) reproduced a hung startup `SELECT 1 AS ok` allowing concurrent `shutdown()` to report `databaseDrained: true` and invoke `pool.end()` while the unbounded probe remained active (`endCalledWhileProbeHung: true`).
4. **Phase 0 boundaries and enabled-mode semantics remain intact:** `MATCHMAKING_ENABLED=false` stays default, `/api/admin/safety` remains unmounted (`404`), `retention` stays `null`, enabled-mode `createAuthDatabase(repository)` delegates cleanly with `preserveReadDriverErrors: false`, and full regression suites pass (`250/250` focused backend, `965/965` total backend, `150/150` frontend, `68/68` Playwright E2E).

---

## 2. Git Baseline & Uncommitted Change Inventory

Captured before and re-verified after all audit commands (`0` modifications to source, tests, configs, migrations, `.env`, or prior reports; only this Step 1.65 audit report created):

- **`HEAD` commit:** `75a80864e7914ac93f26b0d2ddf56820e8cf586c`
- **Pre-audit working tree (`git status --short`):** `199` total entries (`49` modified tracked files, `1` deleted tracked file `frontend/public/chatzy-home.png`, `149` untracked files including `phase0-database-admission.test.js` and `STEP1.64-PHASE0-DATABASE-ADMISSION-REMEDIATION-REPORT.md`).
- **Step 1.64 tracked diff stats:**
  - [auth-database.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-database.js): `177` lines changed in `git diff --stat` (`+141/-36` exact numstat)
  - [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js): `411` lines changed in `git diff --stat` (`+328/-83` exact numstat)
  - [disabled-startup.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/disabled-startup.js): `30` lines changed in `git diff --stat` (`+25/-5` exact numstat)
- **Step 1.64 untracked files modified/created (`git status --short`):**
  - Updated existing untracked test files: [phase0-local-remediation.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/phase0-local-remediation.test.js), [profile-routes.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/profile-routes.test.js), [step18-server-wiring.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step18-server-wiring.test.js)
  - Created in Step 1.64: [phase0-database-admission.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/phase0-database-admission.test.js) (`560` lines), [STEP1.64-PHASE0-DATABASE-ADMISSION-REMEDIATION-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.64-PHASE0-DATABASE-ADMISSION-REMEDIATION-REPORT.md) (`99` lines)
- **Pre-existing uncommitted changes preserved:** All pre-existing working tree changes across backend (`src/`, `migrations/`, `scripts/`, `tests/`), frontend (`src/`, `public/`, `e2e/`, `tests/`), `.github/`, `README.md`, and prior `docs/reviews/*` reports were preserved untouched (`git diff --check` exit `0`).

---

## 3. Independent Source Inspection

Inspected complete source code of:
- **Database admission & adapter layer:** [auth-database.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-database.js) (`158` lines), [db-admission.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db-admission.js) (`111` lines), [deadline.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/deadline.js) (`97` lines), [db.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js) (`12` lines), [validation.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/validation.js) (`68` lines).
- **Runtime, server lifecycle & HTTP security:** [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js) (`1585` lines), [server.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server.js) (`19` lines), [server-lifecycle.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server-lifecycle.js) (`262` lines), [http-errors.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/http-errors.js) (`303` lines), [repository.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js) (`1-250` of `545` lines).
- **Auth, profile, session & WebSocket layers:** [auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js) (`290` lines), [profile-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-routes.js) (`412` lines), [session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js) (`134` lines), [session-runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session-runtime.js) (`118` lines), [socket.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js) (`113` lines).
- **Migrations & regression tests:** [000_phase0_core.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/000_phase0_core.sql), [001_auth_sessions.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/001_auth_sessions.sql), [002_matchmaking_safety.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/002_matchmaking_safety.sql), [003_student_profiles.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/003_student_profiles.sql), plus `phase0-database-admission.test.js`, `db-admission.test.js`, `deadline.test.js`, `auth-routes.test.js`, `session.test.js`, `profile-routes.test.js`, `step18-server-wiring.test.js`, `retention-worker.test.js`, `runtime-composition.test.js`, `gateway-startup.test.js`, `disabled-startup.js`, `phase0-local-remediation.test.js`, `step151`, `step153`.

Verification against source search (`Select-String` across `backend/src/**/*.js` for `pool.` / `getConnection(` and `authRouter` / `createAuthRouter` / `requireAuth` / `sessionFromToken` / `revokeSession`):
- `server.js` constructs `createServerLifecycle({ config, pool })`, which delegates strictly to `createMatchmakingRuntime` ([runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js)).
- Default raw-pool module exports (`authRouter` at [auth-routes.js#L290](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L290) and `requireAuth` / `revokeSession` / `sessionFromToken` at [session.js#L96-L134](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L96-L134)) are **not** imported or mounted by `server.js`, `server-lifecycle.js`, or `createMatchmakingRuntime()`.

---

## 4. DatabaseAdmission Enforcement Matrix (Audit A)

| Call Site / Database Handle | Code Path & File/Line | Admission Control / Lane | Direct Raw-Pool Calls & Classification |
|---|---|---|---|
| `createAdmittedDatabase` validation & timeouts | [auth-database.js#L40-L54](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-database.js#L40-L54) | Enforces `VALID_LANES`, `sqlTimeout <= 3000`, `opDeadline <= 8000`; throws `INVALID_DB_LANE` (`400`) or `INVALID_DEADLINE` (`500`) | Throws `FOUNDATION_CONFIGURATION_INVALID` if neither valid `admission` nor `pool.getConnection` is given |
| `createAuthRouter` (`POST /request-otp`, `POST /verify-otp`) | [runtime.js#L598-L605](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L598-L605), [auth-routes.js#L80, L184, L191, L207, L262](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L80) | Injected `database = authDatabase` (`authentication`); `getConnection()` + post-delivery `pool.execute` cleanup use `authDatabase`; `createSession(userId, conn)` reuses TX `conn` (no nested lease) | None (`0` raw pool calls) |
| `phase0Sessions.requireAuth` (`GET /api/auth/me`, all `/api/profile*`) | [runtime.js#L587-L594](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L587-L594), [auth-routes.js#L277](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L277) | Calls `inspectSession(token, { executor: authDatabase })` (`authentication`) | None |
| `phase0Sessions.revokeSession` (`POST /api/auth/logout`) | [runtime.js#L578-L586](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L578-L586), [auth-routes.js#L279-L286](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L279-L286) | Uses `criticalSessionDatabase.execute(...)` (`critical-interactive`) before emitting `'revoked'` and clearing cookie | None *(note `AUD-65-03` on DML via `runAdmittedRead`)* |
| `phase0Sessions.createSession` fallback | [runtime.js#L572](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L572) | `createSession(userId, executor ?? authDatabase)` (`authentication`) | None |
| `createProfileRouter` (`GET /`, `PUT /`, `GET /discover`, `GET /:profileId`) | [runtime.js#L607-L614](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L607-L614), [profile-routes.js#L88, L99, L153, L270, L325](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-routes.js#L88) | Auth middleware -> `authentication`; router queries/TXs -> `profileDatabase` (`foreground`) with `preserveReadDriverErrors: true` | None |
| Socket.IO handshake & post-join re-verification | [runtime.js#L653-L660](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L653-L660), [socket.js#L73, L98](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js#L73) | `phase0Sessions.sessionFromToken` -> `authDatabase.execute` (`authentication`) twice per connection (`io.use` + `io.on('connection')`) | None |
| Disabled boot health & session table probe | [runtime.js#L724, L727](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L724) | **Direct `pool.query('SELECT 1 AS ok')` and `pool.query('... FROM auth_sessions LIMIT 0')`** | **Startup-only** *(unbounded & untracked in `databaseDrained()`, see `AUD-65-01`)* |
| Pool teardown (`createPoolCloser` & fallback) | [runtime.js#L276](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L276), [server-lifecycle.js#L87](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server-lifecycle.js#L87) | `pool.end()` gated on `ioOutcome.drained && dbSettled` in `shutdown()` *(or pre-runtime construction fallback)* | **Shutdown / Infrastructure** |
| Standalone module exports (`authRouter`, `requireAuth`, `revokeSession`, `createSession` default arg) | [auth-routes.js#L290](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L290), [session.js#L21, L60, L109, L134](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L21) | Retain `sharedPool` default only when directly invoked in standalone unit/legacy tests; **unused** by runtime/server | Test/Legacy default (not reachable in server runtime) |

Additional Audit A checks verified from source:
- **No silent raw-pool fallback:** `createAdmittedDatabase` refuses configuration lacking both `admission` and `pool.getConnection`; `admission.run` enforces `ownership` via `AsyncLocalStorage`, rejecting nested leases (`NESTED_DB_LEASE` `500`, tested in `db-admission.test.js#L43-L46`). No double-counting occurs (`readFn` bypasses `activeAdmission.run` in enabled mode; `verify-otp` reuses TX `conn` in `createSession`; post-mailer OTP invalidation/cleanup runs after `finally { conn.release(); }` and network await, outside `ownership`).
- **SQL error normalization:** When `preserveReadDriverErrors: true`, `BENIGN_SQL_DRIVER_CODES` (`ER_NO_SUCH_TABLE`, `ER_DUP_ENTRY`) skip `control.destroy()` so pooled connections stay healthy, while unexpected SQL errors destroy the tainted connection and rethrow; `apiErrorHandler` ([http-errors.js#L290-L299](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/http-errors.js#L290-L299)) redacts error logs via `safeErrorCode` and returns generic `500` JSON (verified in `Probe C`). In `getConnection()`, transaction `INSERT`/`UPDATE`/`DELETE` sets `wrote = true` and `commit()` sets `phase = 'commit'`, classifying lost/timed-out commits or disposed writes as `WRITE_OUTCOME_UNKNOWN` (`503`).

---

## 5. Admission Lane Verification (Audit B)

Verified exact defaults directly from `new DatabaseAdmission(...)` ([db-admission.js#L6-L12](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db-admission.js#L6-L12), `#L17`) and disabled-runtime handle construction ([runtime.js#L541-L614](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L541-L614)):

| Operation / Resource | Assigned Adapter & Lane | Slots / Queue / Wait Limit | Audit Assessment |
|---|---|---|---|
| OTP request, OTP verify, TX session creation | `authDatabase` -> `authentication` | `2` slots / `32` queue / `250ms` | Correct — interactive auth boundary isolated from profile traffic |
| Session validation (`requireAuth`, `/api/auth/me`, WS auth) | `authDatabase` -> `authentication` | `2` slots / `32` queue / `250ms` | Correct (`auth` TX + reads share `2` slots, bounded `3s/8s`) |
| Profile `GET /`, `PUT /`, `GET /discover`, `GET /:id` | `profileDatabase` -> `foreground` | `2` slots / `32` queue / `250ms` | Correct — heavy `LIKE` discovery saturation cannot starve `/logout` or block free `authentication` permits |
| Background lane | Reserved (`DatabaseAdmission` default; unused in disabled mode since `retention: null`) | `2` slots / `16` queue / `250ms` | Limit verified unchanged (`2 / 16 / 250ms`) |
| Session revocation (`POST /api/auth/logout`) | `criticalSessionDatabase` -> `critical-interactive` | `1` slot / `32` combined critical queue / `1000ms` | Correct — stays responsive when both `authentication (2/2)` & `foreground (2/2)` are saturated |
| Critical maintenance (enabled startup/termination/reconcile) | `critical-maintenance` | `1` slot / `32` combined critical queue / `1000ms` | Untouched *(disabled startup probes bypass this lane per `AUD-65-01`)* |
| Shared `mysql2` pool limit | `pool` ([db.js#L7](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js#L7)) | `connectionLimit: 8` (`2+2+2+1+1 = 8`) | Exact 8-connection sum preserved |

---

## 6. Startup & Shutdown Safety Analysis (Audit C)

### 6.1 Startup Probes (`SELECT 1 AS ok`, `auth_sessions LIMIT 0`) — [runtime.js#L724-L727](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L724-L727)

- **Execute only during startup?** **Yes.** Invoked exclusively inside `createDisabledRuntime.start()` before `httpServer.listen()` (`L729`). Repeated concurrent `start()` calls share `startPromise`; subsequent `start()` after startup returns early (`L717`).
- **Have bounded execution?** **No (`AUD-65-01` [P2]).** Unlike `verifyEnabledSchema()`, neither `pool.query('SELECT 1 AS ok')` nor `pool.query('SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0')` passes `{ sql, timeout }` or runs under `sqlCall` / `withDeadline` / `DatabaseAdmission`. A silently stalled DB socket hangs `start()` indefinitely until external OS/TCP failure or process kill.
- **Can overlap with application traffic?** **No.** `httpServer.listen()` and Socket.IO client traffic occur strictly after both probes finish (`L729`).
- **Can leak connections?** On normal completion or SQL error, `mysql2` `pool.query()` returns its connection cleanly. If hung silently, the socket remains held until terminated or timed out by OS/pool closure.
- **Can continue after startup failure?** **No.** On `ok?.ok !== 1` or query error, `catch` (`L748-L756`) sets `startFailed = true`, `draining = true`, runs `shutdown({ timeoutMs: 5000 })`, and rethrows. Subsequent `/api/ready` returns `503 UNAVAILABLE` (`L628`), and subsequent `start()` fails `503 SERVICE_UNAVAILABLE`.
- **Can create runtime request admission bypass?** **No**, once `start()` has resolved.

### 6.2 Shutdown Drain & Pool Closure — [runtime.js#L761-L839](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L761-L839)

- **Admission & transaction draining:** Sets `draining = true`, `phase = 'DRAINING'`, initiates HTTP close, awaits `Promise.allSettled([authDatabase.settle(), profileDatabase.settle(), criticalSessionDatabase.settle(), waitForAdmissionDrain()])` bounded by `deadlineMs = now() + timeoutMs`, checking `databaseDrained()` (`owned === 0 && admissionDrained()`).
- **Pool closure ordering:** `safeToClosePool = ioOutcome.drained && dbSettled`. If an admitted query or TX connection remains in flight past `timeoutMs`, `poolClosed` remains `false`, `phase` stays `'DRAINING'`, `shutdownResult` stays `null` (allowing retry once queries settle), and `shutdown()` returns `{ drained: false, timedOut: true, databaseDrained: false, poolClosed: false }` cleanly (verified by `phase0-database-admission.test.js` Test 3).
- **Repeated shutdown calls:** Concurrent calls coalesce on `shutdownPromise`; post-drain calls return `{ ...shutdownResult }` idempotently.
- **Verified concurrency gap (`AUD-65-01`):** Because `databaseDrained()` only inspects admitted `owned` leases and `admission.snapshot()`, calling `shutdown()` *while a startup `pool.query` probe is hung* evaluates `dbSettled === true` and invokes `poolCloser.close()` (`pool.end()`) prematurely underneath the pending startup query (`Probe A: endCalledWhileProbeHung: true`).
- **Secondary `settle()` nuance (`AUD-65-03`):** `createAdmittedDatabase.execute()`/`.query()` promises are tracked via `admission.snapshot()` (`admissionDrained()`), not in `owned` (`gauges().owned` / `settle()`), though `createDisabledRuntime` shutdown still awaits `waitForAdmissionDrain()`.

---

## 7. Authentication & Session Security Analysis (Audit D)

Traced end-to-end across [auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js), [session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js), [socket.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js), [http-errors.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/http-errors.js), and [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js):

- **OTP Request & Verification:** Validation (email format, allowlist domain, displayName, adultAttested, sign-in mode) occurs pre-DB-acquisition; rate limiters (`5/15m` `/request-otp`, `20/15m` `/verify-otp`) remain unchanged. `request-otp` and `verify-otp` run `FOR UPDATE` transactions via `authDatabase.getConnection()` (`authentication`), rolling back cleanly in all failure/cooldown/exhaustion branches (`finally { conn.release(); }`). Register vs signin sentinel anti-enumeration, timing-safe HMAC digest check (`safeHashEquals`), `ER_DUP_ENTRY` `insert-otp`-only `429` mapping, and `unusableSigninHash` invalidation on failed delivery remain unchanged.
- **Session Creation & Validation:** `createSession(userId, conn)` reuses the `verify-otp` TX connection, storing JWT (`HS256`, `iss: 'chatzy-api'`, `aud: 'chatzy-web'`, UUIDv4 `jti`, 7d `exp`) row in `auth_sessions` and setting host-only `HttpOnly` cookie only *after* `conn.commit()`. `inspectSession` / `phase0Sessions.sessionFromToken` / `requireAuth` check expiry, `revoked_at`, `status === 'active'`, `email_verified`, `adult_attested`, and normalized `collegeDomains` via `authDatabase`.
- **Logout & Revocation:** `POST /logout` does not block behind `requireAuth` and routes through `criticalSessionDatabase.execute(...)` (`critical-interactive`, `1` slot / `1000ms`), emitting `localEvents.emit('revoked', actor.sessionId)` (disconnecting Socket.IO rooms `session:<id>`) and clearing cookie only after DB resolution; DB/admission errors propagate cleanly as `500` without clearing the cookie (`auth-routes.js#L281`). Note `AUD-65-03` regarding non-TX DML reporting `DB_OPERATION_TIMEOUT` vs `WRITE_OUTCOME_UNKNOWN`.
- **Socket Authentication:** `io.engine.use` and `io.use` enforce `hasMalformedSecurityHeaders` and `hasUntrustedHttpOrigin` (including Fetch Metadata, Referer, `sid` binding, polling Content-Type CSRF) unchanged. Both `io.use` and `io.on('connection')` re-verify sessions via `authDatabase`, fail closed with generic `'Authentication required'`, and run zero matchmaking handlers (`gateway: null`).
- **No secret leakage or extra persistence:** OTP/session schemas untouched; `apiErrorHandler` logs only regex-whitelisted `safeErrorCode` and emits generic JSON (`Probe C`). Note pre-existing `apiErrorHandler` `503 -> 500` flattening (`AUD-65-02`).

---

## 8. Phase 0 Compatibility (Audit E)

Verified against [000_phase0_core.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/000_phase0_core.sql), [001_auth_sessions.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/001_auth_sessions.sql), [002_matchmaking_safety.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/002_matchmaking_safety.sql), [003_student_profiles.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/003_student_profiles.sql), `createDisabledRuntime()`, and `Probe D`:

- **Boot & Core Auth/Self-Profile (`000+001+003`, zero `002`, `deploymentId: null`):**
  - `createDisabledRuntime` requires zero `MATCHMAKING_DEPLOYMENT_ID`, `MatchingEngine`, `SocketGateway`, `RoomManager`, `SafetyService`, `RetentionWorker`, or `002` tables (`matches`, `user_blocks`, `user_reports`).
  - `/api/admin/safety/*` is unmounted (`404`, guarded by `if (enabled && safetyRouter)` at [runtime.js#L180](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L180)).
  - `rt.retention` is `null` ([runtime.js#L869](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L869)).
  - Pre-`003` (`student_profiles` absent) still returns `200 { schemaReady: false }` on `GET /api/profile` and `503` on `PUT /api/profile`, without destroying pooled connections (`Probe D`: `rPre003: { status: 200, schemaReady: false, destroyed: 0 }`).
- **Discovery / Cross-User Lookup Safety Boundary (`002` `user_blocks`):**
  - As designed in Step 1.38 (`includeBlocksFilter: true`), `GET /api/profile/discover` and `GET /api/profile/:otherId` query `user_blocks` (`002`) and intentionally fail closed with **`503 { "error": "Safety block filtering is unavailable on this server." }`** when `user_blocks` does not exist (`Probe D` verified `status: 503, destroyed: 0`). Thus pure `000+001+003` supports auth + self-profile cleanly without `002`, while cross-student discovery intentionally requires `user_blocks` (`002`).

---

## 9. Enabled-Mode Regression Analysis (Audit F)

Verified via [auth-database.js#L143-L157](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-database.js#L143-L157), [runtime.js#L950-L1585](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L950-L1585), and full offline suites:
- Enabled `createAuthDatabase(repository)` delegates to `createAdmittedDatabase(...)` passing `admission: repository.admission`, `readLane: 'authentication'`, `transactionLane: 'authentication'`, `sqlOperationTimeoutMs: repository.timeout ?? 3000`, `operationDeadlineMs: repository.operationDeadlineMs ?? 8000`, `monotonicNow: repository.monotonicNow`, `timers: repository.timers`, `withDeadlineFn: repository.withDeadline`, `readFn: repository.read`, and default `preserveReadDriverErrors: false`.
- **Minor positive normalization:** Inside `getConnection()`, `sqlCall` now forwards explicit `timeoutMs: sqlTimeout` (`repository.timeout ?? 3000`) instead of relying solely on `sqlCall`'s `3000ms` default, matching `repository.read` and `repository.transaction`.
- **Zero semantic drift:** `MatchmakingRepository`, `DatabaseAdmission`, `SessionFences`, `createSessionRuntime`, `SafetyService`, `SafetyCoordinator`, `createSafetyRouter`, `RetentionWorker`, `MatchingEngine`, `SocketGateway`, and enabled `start()`/`shutdown()` ordering remain unchanged, confirmed by 100% pass across all enabled-mode backend and Playwright suites.

---

## 10. Adversarial Test & Regression Suite Results (Audit G)

Executed cleanly offline in this audit session with zero source/test edits and zero live infrastructure:

| Verification Run | Exact Command | Results | Duration & Exit |
|---|---|---|---|
| **Focused Audit G Backend Suites (`24` files)** | `node --test backend/tests/phase0-database-admission.test.js backend/tests/db-admission.test.js backend/tests/deadline.test.js backend/tests/deadline-completion.test.js backend/tests/auth-routes.test.js backend/tests/auth-utils.test.js backend/tests/runtime-composition.test.js backend/tests/gateway-startup.test.js backend/tests/profile-routes.test.js backend/tests/session.test.js backend/tests/session-fence.test.js backend/tests/session-fence-recovery.test.js backend/tests/step18-server-wiring.test.js backend/tests/retention-worker.test.js backend/tests/phase0-local-remediation.test.js backend/tests/socket.test.js backend/tests/step151-security-remediation.test.js backend/tests/step152-adversarial-security-audit.test.js backend/tests/step153-security-remediation.test.js backend/tests/step155-auth-remediation.test.js backend/tests/step157-security-remediation.test.js backend/tests/security-privacy-regression.test.js backend/tests/foundation-config.test.js backend/tests/config.test.js` | **`250 passed, 0 failed, 0 cancelled, 0 skipped`** | `15.68s` (`15675.18ms`), Exit `0` |
| **Complete Backend Suite** | `npm --prefix backend test` | **`965 passed, 0 failed, 0 cancelled, 0 skipped`** | `35.29s` (`35292.12ms`), Exit `0` |
| **Complete Frontend Unit Suite** | `npm --prefix frontend test` | **`150 passed, 0 failed, 0 cancelled, 0 skipped`** | `33.28s` (`33280.01ms`), Exit `0` |
| **Complete Playwright E2E Suite** | `npm --prefix frontend run test:e2e` | **`68 passed, 0 failed`** | `4.9m`, Exit `0` |
| **Independent Adversarial Probes (`Probe A/C/D`)** | Inline `node --input-type=module` (read-only against runtime) | Confirmed `Probe A` hung-startup shutdown race (`endCalledWhileProbeHung: true`), `Probe C` redacted `ER_BAD_FIELD_ERROR` (`500`, `destroyed: 1`), `Probe D` pre-`003` (`200 schemaReady:false`, `destroyed: 0`) & missing-`002` blocks (`503`, `destroyed: 0`) | Exit `0` |

*(Per audit restrictions, live TiDB suites `tests/integration/*.test.js`, `tests/foundation-live/*.test.js`, and `tests/matchmaking-live/*.test.js` remain unexecuted.)*

---

## 11. Protected Invariant Verification (Audit H)

Verified directly from source files, live `DatabaseAdmission` instantiation, and git/workspace inspection:
- `MATCHMAKING_ENABLED`: Defaults to `'false'` ([config.js#L51](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L51)) — `matchmakingDefaultFalse: true`.
- Pool limit: `connectionLimit: 8` ([db.js#L7](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js#L7)) — `connectionLimit8: true`.
- Admission lanes & waits ([db-admission.js#L6-L12](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db-admission.js#L6-L12)):
  - `authentication`: `slots: 2, queue: 32, wait: 250`
  - `foreground`: `slots: 2, queue: 32, wait: 250`
  - `background`: `slots: 2, queue: 16, wait: 250`
  - `critical-interactive`: `slots: 1, queue: 32, wait: 1000`
  - `critical-maintenance`: `slots: 1, queue: 32, wait: 1000`
  - `connectionTimeoutMs: 3000`
- Deadlines ([deadline.js#L23, L27, L67](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/deadline.js#L23)): `3000ms` SQL / `5000ms` reservation / `8000ms` operation — `deadline8sCheck: true`.
- No `.env` accessed or modified; no migrations modified; no real OTP delivery, cloud provisioning, DNS, TURN, matchmaking activation, commits, or pushes performed.
- `git diff --check`: Exit `0`. Zero `test-results` residue (`Test-Path test-results` = `False`, `Test-Path frontend/test-results` = `False`).

---

## 12. Findings and Severity Classification

### `AUD-65-01` (`P2 — Moderate`) — Unbounded direct `pool.query` startup probes and premature `pool.end()` race on concurrent disabled `shutdown()`
- **Exact Location:** [runtime.js#L724-L727](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L724-L727) (`start()`) and [runtime.js#L774-L820](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L774-L820) (`shutdown()`), plus loose pool check at [runtime.js#L538](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L538).
- **Evidence / Reproduction:** Inspected `createDisabledRuntime.start()`, which runs `await pool.query('SELECT 1 AS ok')` and `await pool.query('SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0')` with no `{ sql, timeout }`, `sqlCall`, or `withDeadline`. Independent `Probe A` hung `SELECT 1 AS ok` in `start({ listen: false })` and immediately invoked `shutdown({ timeoutMs: 50 })`: `shutdown()` observed `databaseDrained: true` and invoked `pool.end()` (`endCalledWhileProbeHung: true`, `{ drained: true, timedOut: false, poolClosed: true, phase: 'CLOSED' }`).
- **Impact:** Under a silently hung DB socket during disabled boot, `start()` lacks a `3s`/`8s` timeout ceiling and can stall until OS TCP/process timeout; concurrent `SIGTERM`/`shutdown()` treats `databaseDrained` as `true` and initiates `pool.end()` before the direct startup probe settles.
- **Origin:** Pre-existing direct `pool.query` probes retained by Step 1.64 (`L724-L727`), combined with Step 1.64's `shutdown()` drain gate (`L774-L820`) checking only admitted `DatabaseAdmission` / `owned` operations.
- **Recommended Correction:** Route disabled startup probes through `critical-maintenance` + bounded `3s`/`8s` `sqlCall`/`withDeadline` (updating remaining lightweight boot fixtures to provide `getConnection`), or apply a strict timeout wrapper (`Promise.race` + `{ sql, timeout }` / startup-probe in-flight tracking) so `shutdown()` cannot mark `databaseDrained: true` or call `pool.end()` while startup probes are active. Also enforce `typeof pool.getConnection === 'function'` in `createDisabledRuntime` construction once boot-only fixtures supply `getConnection`.

### `AUD-65-02` (`P3 — Low`) — Overload/timeout `FoundationError` (`503`) surfaced as HTTP `500` by `apiErrorHandler`
- **Exact Location:** [http-errors.js#L290-L296](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/http-errors.js#L290-L296) (observed via [phase0-database-admission.test.js#L317](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/phase0-database-admission.test.js#L317)).
- **Evidence / Reproduction:** `DatabaseAdmission` and `deadline.js` emit `FoundationError` with `status: 503` (`BUSY`, `DB_ADMISSION_TIMEOUT`, `DB_CONNECTION_TIMEOUT`, `DB_OPERATION_TIMEOUT`). `apiErrorHandler` handles only `403`, `entity.parse.failed` (`400`), and `entity.too.large` (`413`), returning HTTP `500 { error: 'Internal server error' }` for `503` admission/timeout errors.
- **Impact:** Logs and response bodies stay cleanly redacted (and `500` JSON avoids `cold-start.js` GET retry amplification during DB saturation), **but** external health/proxy telemetry sees HTTP `500` rather than `503` during queue shedding.
- **Origin:** Pre-existing behavior in `http-errors.js`, newly reachable on disabled Phase 0 routes now that disabled mode uses `DatabaseAdmission`.
- **Recommended Correction:** Either explicitly preserve `500` across both modes (and document it as intentional anti-retry shedding) or emit `503` selectively for admission/timeout codes only with matching frontend retry suppression (`Retry-After` / code awareness).

### `AUD-65-03` (`P3 — Low`) — `createAdmittedDatabase.execute()` / `.query()` omitted from `owned`/`settle()`, and disabled `revokeSession()` executes DML via `runAdmittedRead`
- **Exact Location:** [auth-database.js#L62-L87, L135-L139](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-database.js#L62-L87) and [runtime.js#L578-L586](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L578-L586).
- **Evidence / Reproduction:** Inspected `createAdmittedDatabase`: only `getConnection()` pushes into `owned`, so standalone `adapter.settle()` does not await active `execute()`/`.query()` calls (though `createDisabledRuntime.shutdown()` remains safe because `databaseDrained()` checks both `owned === 0` and `admissionDrained()`). Additionally, `phase0Sessions.revokeSession` runs `UPDATE auth_sessions SET revoked_at=...` via `criticalSessionDatabase.execute(...)` (`runAdmittedRead`) rather than a `getConnection()` write transaction, so timed-out revocation reports `DB_OPERATION_TIMEOUT` instead of `WRITE_OUTCOME_UNKNOWN` (still fails closed with `500` without clearing cookie or emitting `'revoked'`).
- **Impact:** Low operational impact in `createDisabledRuntime` (idempotent `COALESCE(revoked_at, ?)` update + `admissionDrained()` wait during shutdown), minor contract inconsistency for direct `adapter.settle()` consumers and write telemetry.
- **Origin:** Newly introduced in Step 1.64.
- **Recommended Correction:** Track `runAdmittedRead` promises in `owned` (or explicitly document `settle()` vs `admission` scope) and consider executing `revokeSession` via transactional `getConnection()` on `criticalSessionDatabase` for uniform `WRITE_OUTCOME_UNKNOWN` semantics.

### `AUD-65-04` (`P3 — Low`) — Missing `002` `user_blocks` fails discovery `503` in `000+001+003`, and one updated profile test fixture omits raw bypass poison guard
- **Exact Location:** [runtime.js#L611](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L611), [profile-routes.js#L254, L297, L320, L340](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-routes.js#L254), and [profile-routes.test.js#L570](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/profile-routes.test.js#L570).
- **Evidence / Reproduction:** `Probe D` verified `GET /api/profile/discover` returns `503 Safety block filtering is unavailable on this server.` when `002` (`user_blocks`) is not applied, while `GET /api/profile` returns `200`. In `profile-routes.test.js#L570`, Step 1.64 wrapped `pool.getConnection()` via `...db.pool` without overriding `pool.execute`/`pool.query` to throw on bypass (unlike `disabled-startup.js`, `phase0-local-remediation.test.js`, and `phase0-database-admission.test.js`).
- **Impact:** Fail-closed `503` protects user safety when `002` is missing cleanly, though staging discovery requires `user_blocks`; `profile-routes.test.js` passes via `getConnection()` cleanly, slightly less defensive against future regression without a raw-bypass throw guard (already covered by `phase0-database-admission.test.js`).
- **Origin:** Pre-existing Step 1.38 policy (`profile-routes.js`) and Step 1.64 fixture update (`profile-routes.test.js`).
- **Recommended Correction:** Keep fail-closed `user_blocks` checking (`apply 002` before enabling discovery in staging) and optionally poison `pool.execute`/`pool.query` post-boot in `profile-routes.test.js#L570`.

### `AUD-65-05` (`INFO — Informational`) — Documentation and comment accuracy nits in Step 1.64 artifacts
- **Exact Location:** [STEP1.64-PHASE0-DATABASE-ADMISSION-REMEDIATION-REPORT.md#L36](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.64-PHASE0-DATABASE-ADMISSION-REMEDIATION-REPORT.md#L36) and [runtime.js#L777-L778](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L777-L778).
- **Evidence:** Step 1.64 report states `throwing INVALID_DB_LANE (500) on invalid lanes`, whereas [auth-database.js#L41](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-database.js#L41) throws `new FoundationError('INVALID_DB_LANE', 400)`. Also `runtime.js#L777-L778` places the comment explaining direct startup `pool.query` probes inside `shutdown()` above `serverDrainer.initiateHttpClose()` rather than at `start()` (`L724`).
- **Impact:** None at runtime; minor clarity inaccuracy.
- **Origin:** Newly introduced in Step 1.64.
- **Recommended Correction:** Correct documentation/status note (`400`) and relocate the comment to `start()` alongside `AUD-65-01` cleanup.

---

## 13. Residual Risks

1. **Disabled-mode moderation & retention gap:** As explicitly scoped by Option B governance in Step 1.63, `MATCHMAKING_ENABLED=false` leaves `/api/admin/safety` unmounted (`404`) and `retention: null` (expired OTPs/sessions accumulate unless externally swept or switched to a future Option C maintenance mode).
2. **Stalled DB startup edge case (`AUD-65-01`):** Until bounded/tracked, a hung startup DB probe has no JS deadline ceiling and can overlap with concurrent `shutdown()` pool closure.
3. **Accumulated uncommitted worktree:** `199` uncommitted repository entries (`75a8086` base) remain unreviewed as a single clean commit prior to staging/CI deployment.

---

## 14. Production-Readiness Limitations & Final Verdict

Offline verification does **not** establish production readiness. Production deployment remains blocked on:
- Remediating **`AUD-65-01`** (`P2`) and addressing applicable `P3` items.
- Executing real **TiDB Cloud Starter** migrations (`000`–`003`) and live integration/concurrency/lock-timeout tests.
- Configuring live **Resend** domain verification, SPF/DKIM/DMARC, and verifying institutional email deliverability (`F-54-03`).
- Verifying deployment ingress `TRUST_PROXY_HOPS` (`F-50-05`), metered **WebRTC TURN** infrastructure (`F-50-06`), cross-device browser coverage (Firefox, Android Chrome, iOS Safari), and formal operator/Grievance details in legal pages.

**Final Verdict:** **`STEP1.65_AUDIT_FINDINGS_REQUIRE_REMEDIATION`**
