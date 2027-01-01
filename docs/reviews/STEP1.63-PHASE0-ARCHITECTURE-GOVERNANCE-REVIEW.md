# Step 1.63 — `F-50-02` Phase 0 Governance & Database Admission Architecture Review

**Date:** 2026-12-30  
**Audit Type:** Strictly read-only architecture, threat, and governance review (`0` edits to source, tests, schemas, migrations, config, or `.env`)  
**Audited Baseline:** `HEAD 75a80864e7914ac93f26b0d2ddf56820e8cf586c` (`194` working-tree entries prior to creating this report)  
**Target Finding:** **`F-50-02` (`P2`)** — Disabled `MATCHMAKING_ENABLED=false` Phase 0 mode passes the raw database pool directly instead of using `DatabaseAdmission` and omits `/api/admin/safety` routing  
**Phase D Governance Decision:** **`APPROVE_FUTURE_ARCHITECTURAL_REMEDIATION`**  
**Final Verdict:** **`STEP1.63_REMEDIATION_PROPOSAL_REQUIRED`**

> [!CAUTION]
> **Not Production-Ready:** Local security, retention, and audit checks are verified offline only. Full staging/production deployment remains blocked on both an approved future architectural remediation for `F-50-02` (Option B + scoped Option C maintenance mode) and external TiDB Cloud Starter, Resend DNS/deliverability, `TRUST_PROXY_HOPS`, metered WebRTC TURN, cross-device/browser, and legal entity gates.

---

## 1. Executive Summary

An independent, read-only architecture and security governance review was performed on **`F-50-02`**, the intentionally deferred boundary in [db-admission.js#L14](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db-admission.js#L14) and [runtime.js#L552-L810](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L552-L810) where `MATCHMAKING_ENABLED=false` routes `/api/auth*`, `/api/profile*`, and session validation directly through the raw `mysql2` pool ([db.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js)) while omitting `/api/admin/safety` (`404`) and `RetentionWorker` (`retention: null`).

Key architectural conclusions confirmed by source inspection and empirical offline testing:
1. **`DatabaseAdmission` has zero matchmaking dependencies:** [db-admission.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db-admission.js) and [deadline.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/deadline.js) depend solely on Node `AsyncLocalStorage`, `FoundationError`, and `pool` — not `MatchingEngine`, `SocketGateway`, `MATCHMAKING_DEPLOYMENT_ID`, or `002_matchmaking_safety.sql` (`matches`, `user_blocks`, `user_reports`). Raw-pool bypass exists in disabled mode only because [auth-database.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-database.js) (`createAuthDatabase`) currently expects a `MatchmakingRepository` instance (`deploymentId` required) and Phase 0 callers were explicitly left unrewired.
2. **Real operational risk under multi-user Phase 0 traffic:** Since Step 1.37 elevated `Discover` and `My Profile` into the primary post-login workspace when matching is paused, disabled Phase 0 serves real OTP logins, profile updates, and multi-join `LIKE` discovery searches. Without `DatabaseAdmission`, `mysql2`'s `waitForConnections: true` / unlimited waiter queue lacks `250ms` fail-fast admission bounds, `3000ms` connection/SQL timeouts, `8000ms` cumulative deadlines, and `critical-interactive` lane isolation for `POST /api/auth/logout` (confirmed empirically via disabled-mode slow-query probe).
3. **Unconditional `/api/admin/safety` mounting in pure Phase 0 is unsafe:** `SafetyService` and `MatchmakingRepository` join `user_reports` against `matches` filtered by `MATCHMAKING_DEPLOYMENT_ID`, both absent in pure `000+001+003` Phase 0 databases and explicitly pinned to `404` across seven regression test suites. However, leaving moderation + retention completely off (`404`, `retention: null`) when flipping `MATCHMAKING_ENABLED: true -> false` as an incident kill switch creates an operational moderation and cleanup blind spot.
4. **Governance Decision (`APPROVE_FUTURE_ARCHITECTURAL_REMEDIATION`):** Recommend **Option B** (a matchmaking-independent `DatabaseAdmission` layer + optional Phase 0 OTP/session cleanup in disabled mode) as the primary approved architecture for multi-student Phase 0, followed by an explicitly opt-in/schema-gated **Option C** kill-switch maintenance capability (`MATCHMAKING_DEPLOYMENT_ID` + `002` tables verified -> mount `/api/admin/safety` + `RetentionWorker` without live matching). Pure low-concurrency smoke staging may temporarily rely on **Option A** compensating controls until the remediation proposal (Section 7.2) is approved and scheduled.

---

## 2. Git Baseline & Protected Invariants

Captured prior to and verified after Phase E test runs:
- **Branch HEAD:** `75a80864e7914ac93f26b0d2ddf56820e8cf586c`
- **Pre-Review Working Tree:** `194` entries in `git status --short` (`146` untracked), matching post-Step 1.62 state.
- **Post-Review Working Tree:** `195` entries (`147` untracked — adding only this report), `git diff --check` exit `0`, zero modifications to any source, test, schema, migration, CI, or `.env` file.
- **Immutable Protected Settings Verified Untouched:**
  - `MATCHMAKING_ENABLED=false` default ([config.js#L51](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L51))
  - Database pool `connectionLimit: 8` ([db.js#L7](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js#L7))
  - Deadlines `3s` SQL / `5s` reservation / `8s` op ([deadline.js#L24,L28,L67](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/deadline.js#L24))
  - Admission lanes: `authentication` (`2/32/250ms`), `foreground` (`2/32/250ms`), `background` (`2/16/250ms`), `critical-interactive` (`1/32/1000ms`), `critical-maintenance` (`1/32/1000ms`), `connectionTimeoutMs: 3000` ([db-admission.js#L7-L16](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db-admission.js#L7-L16))

---

## 3. Architecture & Request Flow Reconstruction (Phase A)

```mermaid
flowchart LR
  Client["Browser / API Client"] --> Guard["Helmet + Malformed Header + CORS + Origin/CSRF Guard"]
  Guard --> Ready["GET /api/ready (Zero DB, O1)"]
  Guard --> JSON["express.json 16kb + /api Rate Limit 150/15m"]
  JSON --> Auth["/api/auth/* (5/15m request, 20/15m verify)"]
  JSON --> Prof["/api/profile/* (120/15m read, 30/15m write)"]
  JSON --> Safety["/api/admin/safety/* (2kb JSON, Origin check)"]
  Client --> EIO["Engine.IO + Socket.IO (Origin/FetchMeta/sid check)"]

  subgraph Disabled["Disabled Mode (MATCHMAKING_ENABLED=false)"]
    D_Pool["Raw mysql2 Pool (connectionLimit: 8, unbounded queue, no 3s/8s deadline)"]
    Auth --> D_Pool
    Prof --> D_Pool
    EIO -->|"sessionFromToken, gateway=null"| D_Pool
    Safety -->|"Not mounted"| S404["HTTP 404"]
    D_Ret["RetentionWorker: null"]
  end

  subgraph Enabled["Enabled Mode (MATCHMAKING_ENABLED=true)"]
    E_Adm["DatabaseAdmission (2/2/2/1/1 slots, 250ms/1000ms wait, 3s SQL, 8s op)"]
    E_Pool["mysql2 Pool (connectionLimit: 8)"]
    Auth -->|"authDatabase (authentication)"| E_Adm
    Prof -->|"authDatabase (authentication reads + conn)"| E_Adm
    Safety -->|"SafetyService + SafetyCoordinator (foreground / critical-interactive)"| E_Adm
    EIO -->|"sessionRuntime (authentication / fences / critical-interactive)"| E_Adm
    E_Ret["RetentionWorker (background lane, 15m schedule)"] -->|"MatchmakingRepository"| E_Adm
    E_Adm --> E_Pool
  end
```

### Raw-Pool Dependencies & Omitted Components in Disabled Mode
- **Direct Raw `pool` Callers (`createDisabledRuntime`, [runtime.js#L552-L810](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L552-L810)):**
  - `createAuthRouter({ database: pool, ... })`: calls `pool.getConnection()` for `/request-otp` and `/verify-otp` transactions, and `pool.execute(...)` for post-delivery failure cleanup/invalidation ([auth-routes.js#L186,L191](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L186)).
  - `createProfileRouter({ database: pool, includeBlocksFilter: true, ... })`: calls `pool.execute(...)` (`GET /`, `GET /:profileId`), `pool.query(...)` (`GET /discover` multi-table join + `LIKE` + `NOT EXISTS user_blocks`), and `pool.getConnection()` (`PUT /` transaction).
  - `phase0Sessions`: calls `pool.execute(...)` inside `inspectSession`, `createSession`, `revokeSession`, and `requireAuth` (without `SessionFences` unknown-revocation reconciliation).
  - `attachSocketServer` (`gateway: null`): authenticates upgrades via `phase0Sessions.sessionFromToken(token)` on raw `pool` without `beginSocket()` 8s deadline tracking; joins `session:<id>` room solely for logout disconnects (`0` matchmaking/chat/call handlers attached).
  - Startup probes: `pool.query('SELECT 1 AS ok')` and `pool.query('SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0')` ([runtime.js#L692-L695](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L692-L695)).
- **Omitted Routes & Workers in Disabled Mode:**
  - `/api/admin/safety/*` is omitted in `buildExpressApp` (`if (enabled && safetyRouter)` at [runtime.js#L180](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L180)), returning `404`.
  - `MatchingEngine`, `SocketGateway`, `RoomManager`, `SafetyService`, `SafetyCoordinator`, and `RetentionWorker` (`retention: null` at [runtime.js#L807](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L807)) are omitted.

### Tests Explicitly Enforcing Disabled-Mode Contracts
- [step18-server-wiring.test.js#L364-L370](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step18-server-wiring.test.js#L364-L370): pins `/api/admin/safety/reports` -> `404` and **`snap.admittedQueries.length === 0`**.
- [step151-security-remediation.test.js#L503-L520](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step151-security-remediation.test.js#L503-L520): pins disabled `/api/admin/safety/reports` -> `404` with `includeMatchmakingTables: false`.
- [runtime-composition.test.js#L508-L515](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/runtime-composition.test.js#L508-L515): pins `deploymentId: null`, `includeMatchmakingTables: false`, zero queries against `matches`/`user_blocks`/`user_reports`, and `404` on `/api/admin/safety/reports`.
- [retention-worker.test.js#L417-L432](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/retention-worker.test.js#L417-L432): pins `rtDis.retention === null` and `directQueries.length <= 2`.
- [foundation-config.test.js#L42](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/foundation-config.test.js#L42), [gateway-socket.test.js#L94](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/gateway-socket.test.js#L94), and [gateway-startup.test.js#L21](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/gateway-startup.test.js#L21): all assert `/api/admin/safety/reports` returns `404`.

---

## 4. Enabled vs. Disabled Runtime Comparison

| Dimension | Disabled Mode (`MATCHMAKING_ENABLED=false`) | Enabled Mode (`MATCHMAKING_ENABLED=true`) |
|---|---|---|
| **Required Config** | Phase 0 vars only (`deploymentId: null`, `cursorSecret` & `adminUserIds` optional) | Adds mandatory UUIDv4 `MATCHMAKING_DEPLOYMENT_ID` & non-colliding `cursorSecret` |
| **Startup DB Verification** | Direct `SELECT 1` + `auth_sessions LIMIT 0` (`student_profiles`/`002` unchecked at boot) | `verifyEnabledSchema` via `'critical-maintenance'` lane checking Phase 0 + `matches`, `user_blocks`, `user_reports` |
| **Pool Wrapper & Lanes** | Raw `pool` (`connectionLimit: 8`, `waitForConnections: true`, unbounded queue) | `DatabaseAdmission` (`2/2/2/1/1` slots, bounded `32`/`16` waiters, `250ms`/`1000ms` wait) |
| **SQL / Op Deadlines** | None beyond outer Node HTTP `requestTimeout` (`300s`) | `3000ms` conn acquire, `3000ms` SQL timeout (`sqlCall` + socket `destroy()`), `8000ms` op deadline |
| **Priority Isolation** | None (`logout` shares raw queue with slow `/api/profile/discover` searches) | Dedicated `critical-interactive` (`1` slot / `1000ms`) isolates logout & suspensions from `authentication`/`foreground` saturation |
| **Profile & Discovery** | Active (`user_blocks` filter returns `503` if table missing) | Active through `authDatabase` (`authentication` lane) |
| **Matchmaking & Calls** | Disabled (`gateway: null`, `Socket.IO` `authenticated` only) | Active `MatchingEngine`, `RoomManager`, `SocketGateway` (chat, audio/video WebRTC, `safety:block/report`) |
| **Admin Safety (`/api/admin/safety`)** | Omitted (`404`) | Mounted with strict Origin, cookie JWT + `FOR UPDATE` admin allowlist, AES-GCM cursors, `SafetyCoordinator` |
| **Background Retention** | Inactive (`retention: null`) | Active `RetentionWorker` (`15m` recursive schedule, `25`-row batches via `'background'` lane) |
| **Health & Readiness** | `/api/health` -> `{ ok: true, service }`; `/api/ready` -> `STARTING`/`DISABLED`/`DRAINING`/`CLOSED`/`UNAVAILABLE` | `/api/health` includes `availability`; `/api/ready` -> `STARTING`/`RECOVERING`/`READY`/`DRAINING`/`UNAVAILABLE` |
| **Graceful Shutdown** | `serverDrainer.drain()` -> `poolCloser.close()` if `ioDrained` (no admission wait) | `retention.beginShutdown()`, coordinator/engine drain, `settlement` + `waitForAdmissionDrain()`, `serverDrainer`, gated `poolCloser` |

---

## 5. Security & Operational Threat Analysis (Phase B)

Empirical read-only probe against `createMatchmakingRuntime({ enabled: false })` verified: `meStatus: 200`, `adminStatus: 404`, `directDelta: 2`, `admittedDelta: 0`, `retention: null`, a `400ms` hung `session:read` waited cleanly past `250ms` to return `200`, and `shutdown({ timeoutMs: 30 })` during that active read returned `{ drained: false, timedOut: true, poolClosed: false }` before recovering `{ drained: true, timedOut: false, poolClosed: true }` once released.

1. **Security & Reliability Risks from Raw-Pool Bypass *(Demonstrated Reliability Gap Under Load/Latency)*:**
   - Because [db.js#L6](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js#L6) configures `waitForConnections: true` with `mysql2`'s default `queueLimit: 0` (unlimited) and raw `pool` bypasses `DatabaseAdmission` and `sqlCall`, disabled mode enforces **no** `250ms` queue wait cap, **no** `3000ms` connection/SQL statement timeout, **no** stuck-socket disposal (`control.destroy()`), and **no** `8000ms` operation ceiling. Slow DB queries hold pool connections indefinitely up to Express `300s` `requestTimeout`, cascading across unrelated requests.
   - *Mitigating Factors:* Per-IP Express rate limiters (`150/15m` `/api`, `5/15m` `/request-otp`, `20/15m` `/verify-otp`, `120/15m` & `30/15m` `/profile`) curb single-client floods, keeping low-concurrency dev/smoke staging stable.
2. **Database Pool Exhaustion in Disabled Mode *(Realistic Multi-Student Load Risk; Low Risk in Single-Operator Smoke Staging)*:**
   - Under concurrent multi-college traffic (campus NAT sharing or multi-user discovery spikes) combined with transient TiDB Starter latency (`> 300ms`), `8` long `/api/profile/discover` `LIKE` searches or `/request-otp` transactions exhaust all `8` raw pool connections. Unbounded waiters queue in Node memory while `POST /api/auth/logout` and Socket.IO auth starve behind them instead of failing fast with `503 BUSY`/`DB_ADMISSION_TIMEOUT`.
3. **Can `/api/admin/safety` Safely Operate Without Matchmaking? *(Schema- & `deploymentId`-Dependent)*:**
   - **Technically yes when `002` + `deploymentId` exist:** [SafetyCoordinator](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/safety/coordinator.js#L64-L629) already supports `engine = null, gateway = null` (`this.engine?.now?.()`, `this.gateway?.disconnectAccount?.(...)`), and `SafetyService` review mutations work without `MatchingEngine`. However, two gaps exist: (a) **pure Phase 0** (`000+001+003`, `MATCHMAKING_DEPLOYMENT_ID` unset) lacks `matches` and `user_reports` tables, without which `listReports` and `review` fail on missing SQL tables (`repository.js#L291,L307`); and (b) in disabled mode (`gateway: null`), `account_suspended` revokes DB sessions synchronously but would not immediately disconnect already-connected idle Phase 0 Socket.IO clients unless `sessionRuntime`/`SessionFences` emits per-`sessionId` events to `attachSocketServer`.
4. **Unintended Exposure from Registering `/api/admin/safety` in Disabled Mode:**
   - Security exposure is minimal (fail-closed `401`/`403`/empty admin allowlist deny), **but** unconditional registration breaks Phase 0 schema separation (`ER_NO_SUCH_TABLE` if `002` unapplied), creates ephemeral random `cursorSecret` invalidation if `MATCHMAKING_CURSOR_SECRET` is omitted, and breaks 7 pinned disabled-mode tests asserting `404`.
5. **Does `DatabaseAdmission` Depend on Matchmaking? *(Confirmed NO)*:**
   - Inspected directly in [db-admission.js#L1-L4](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db-admission.js#L1-L4) and [deadline.js#L1-L3](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/deadline.js#L1-L3). Neither references matchmaking tables, `deploymentId`, `engine`, `rooms`, or `gateway`. Only the compatibility wrapper `createAuthDatabase(repository)` ([auth-database.js#L7](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-database.js#L7)) currently accepts `MatchmakingRepository` instead of taking `{ admission, sqlTimeoutMs, operationDeadlineMs, monotonicNow, timers }` directly.
6. **Database Saturation & Shutdown Behavior:**
   - Enabled mode sheds saturated callers fast (`250ms` / `32` queue), drops hung SQL drivers at `3000ms`, protects `/auth/logout` on `critical-interactive`, and gates `poolCloser.close()` on `admissionDrained()`. Disabled mode queues behind `8` raw connections until request completion or `300s` HTTP timeout, lacks `critical-interactive` protection for logout, and relies on `httpServer.close()` waiter drainage (`serverDrainer.drain(deadlineMs)`) rather than explicit `admissionDrained()` accounting.
7. **Risk of Violating Phase 0 Isolation Guarantees:**
   - High if disabled mode tries to reuse `MatchmakingRepository` or `verifyEnabledSchema()` (breaks `deploymentId: null` and schema-less `002` deployments). Safe **only** if `DatabaseAdmission` wiring stays decoupled from `002_matchmaking_safety.sql` and `MATCHMAKING_DEPLOYMENT_ID`.

---

## 6. Option-by-Option Evaluation (Phase C)

| Criterion | **Option A:** Unchanged + Compensating Controls | **Option B:** Matchmaking-Independent `DatabaseAdmission` in Disabled Mode | **Option C:** Separate Restricted Safety & Maintenance Mode (Plus Admitted Phase 0) |
|---|---|---|---|
| **Security Impact** | Retains CSRF/CORS/Origin/OTP controls; no `/api/admin/safety` exposure; weak DoS isolation against slow-DB starvation | Enforces `3s`/`8s` bounds, stuck-socket disposal, & `critical-interactive` isolation for `/logout` cleanly; keeps `/api/admin/safety` `404` on pure Phase 0 | Same DB hardening as Option B + enables incident triage (`account_suspended` & OTP/session/report retention) when matching is paused |
| **Reliability Impact** | Vulnerable to 8-conn raw pool exhaustion & logout starvation under TiDB latency spikes or high student concurrency | Eliminates unbounded waiter queuing, `300s` hangs, and logout starvation for all Phase 0 (`Auth`/`Profile`/`Discover`/`Sessions`) | Eliminates raw-pool exhaustion AND kill-switch moderation/retention blackouts; adds third config matrix to operate |
| **Architectural Complexity** | Lowest (`0` code changes) | Low–Moderate: decouple `createAuthDatabase` from `MatchmakingRepository` (`createAdmittedDatabase({ pool, admission, ... })`); pass into `authRouter`/`profileRouter`/`sessionRuntime`/`socket` + optional OTP/session-only background cleaner | Highest: adds split schema preflight (`000/001/003` vs optional `002`), gated `/api/admin/safety` + `SafetyCoordinator` (`engine: null`), disabled-mode socket suspension push, and deterministic `cursorSecret` enforcement when safety active |
| **Existing Test Compatibility** | 100% compatible today | Requires updating pinned assertions expecting `admittedQueries.length === 0` (`step18-server-wiring.test.js#L369`, `retention-worker.test.js#L431`) and verifying `503 BUSY` error shapes in Phase 0 tests | Requires updating both `admittedQueries` assertions AND conditional `/api/admin/safety` `404` vs `401/200` test expectations |
| **Operational Consequences** | Restricts disabled Phase 0 strictly to tiny staging traffic; forbids `true -> false` kill switch with open reports | Safe for public multi-student Phase 0 (`Discover` + `Profiles` + `Auth`) without requiring Phase 1 tables; still lacks moderation if flipping matching `true -> false` | Full operational parity for paused Phase 1 kill-switch incidents & long-lived staging while keeping greenfield `000+001+003` working |
| **Migration Requirements** | None (`000`+`001`+`003`) | None (`000`+`001`+`003` sufficient; existing `user_blocks` check unchanged) | Conditional: `002_matchmaking_safety.sql` + `MATCHMAKING_DEPLOYMENT_ID` required whenever safety/moderation maintenance mode is enabled |
| **Regression Risk** | Zero code risk; high operational availability risk at scale | Low–Moderate: `createProfileRouter` executes `pool.query` (`GET /discover` text protocol), `pool.execute`, and `pool.getConnection()`; all 3 methods fit cleanly into a decoupled `createAdmittedDatabase` (`foreground` reads/writes vs `authentication` login/session) with careful transaction/connection timeout testing | Moderate–High if shipped in one leap (risk of conflating pure Phase 0 startup with Phase 1 schema rules or subtle `SafetyCoordinator` `engine: null` edge cases) |

---

## 7. Recommended Governance Decision & Separate Remediation Proposal (Phase D)

### 7.1 Governance Decision
- **Decision:** **`APPROVE_FUTURE_ARCHITECTURAL_REMEDIATION`**
- **Recommended Strategy:** **Option B (Primary) + Phased Option C Extension (Secondary Stage)**
  1. **Before Multi-Student Phase 0 Access (Step 1.64 Proposal — Option B Core):** Wire `DatabaseAdmission` (`authentication`, `foreground`, `critical-interactive`, `background`) + `withDeadline` (`3s/8s`) into `createDisabledRuntime` for `authRouter`, `profileRouter` (note: separate `foreground` lane for profile/discovery vs `authentication` lane for OTP/sessions so heavy `/discover` scans cannot saturate OTP logins or `/logout`!), disabled session/socket revocation, and shutdown `waitForAdmissionDrain()`, plus optional OTP/session retention cleanup (`background` lane), **without** requiring `002_matchmaking_safety.sql` or `MATCHMAKING_DEPLOYMENT_ID`.
  2. **Before Enabling Live Matchmaking in Staging/Prod (Stage 2 Extension — Scoped Option C):** Add an explicit maintenance/safety toggle (e.g. active when `MATCHMAKING_DEPLOYMENT_ID` + optional `SAFETY_MODERATION_ENABLED=true` and `002` schema pass verified preflight while `MATCHMAKING_ENABLED=false`) so operators hitting the `MATCHMAKING_ENABLED=true -> false` kill switch retain `/api/admin/safety` moderation, full `RetentionWorker`, and synchronous suspension socket disconnects without resuming live random chat.
  3. **Interim Compensating Controls (Strict Low-Concurrency Smoke Testing Only — Option A Guardrail):** While un-remediated (`STEP1.63` read-only state), `createDisabledRuntime` may be used **only** for single-developer / tiny smoke tests under Express rate limits, zero shared TiDB latency pressure, and zero unreviewed `OPEN`/`REVIEWING` safety report backlog.

### 7.2 Separate Remediation Proposal for Approval (Not Implemented Here)
If approved in the next milestone (**Step 1.64**):
1. **Refactor Adapter (`backend/src/auth-database.js` & `profile-routes.js` lane separation):** Extract `createAdmittedDatabase({ pool, admission, readLane = 'foreground', txLane = 'foreground', sqlTimeoutMs = 3000, opDeadlineMs = 8000, monotonicNow, timers })` cleanly from `MatchmakingRepository` (zero dependency on `deploymentId` or `matches`), keeping `createAuthDatabase` (`authentication` lane) as a thin preset and passing `foreground` preset to `createProfileRouter` + `authentication`/`critical-interactive` session wrapper to `phase0Sessions`.
2. **Preserve Exact Phase 0 Startup & `404` Default:** Keep pure Phase 0 startup free of `002_matchmaking_safety.sql`, keep `MATCHMAKING_DEPLOYMENT_ID` optional when `MATCHMAKING_ENABLED=false`, and keep `/api/admin/safety/*` returning `404` unless separate Stage-2 maintenance governance is opted in.
3. **Update Pinned Tests & Add Saturation Tests:** Update [step18-server-wiring.test.js#L369](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step18-server-wiring.test.js#L369) (`admittedQueries > 0`, `directQueries` startup-only `<= 2` -> `0`) and add disabled-mode tests proving `GET /api/profile/discover` saturation sheds cleanly at `250ms` while `POST /api/auth/logout` succeeds on `critical-interactive`.
4. **Stage-2 Kill-Switch Moderation Extension (Separate Approval Gate):** Mount `safetyRouter` + `SafetyCoordinator` + `RetentionWorker` cleanly in paused-matching maintenance mode only when `MATCHMAKING_DEPLOYMENT_ID`, `MATCHMAKING_CURSOR_SECRET`, and `002` tables are explicitly present, updating `SessionFences` / `attachSocketServer` to broadcast session revocations on suspension even when `gateway === null`.

---

## 8. Regression Verification Evidence (Phase E)

All tests ran offline cleanly after inspection (`0` source/test modifications, `0` live DB/OTP/cloud actions):

| Verification Run | Exact Command | Total | Passed | Failed | Skipped | Exit Code & Duration |
|---|---|---|---|---|---|---|
| **Empirical Disabled Probe** | Read-only `node --input-type=module -e` (`enabled: false`, slow `400ms` hang, hung shutdown `30ms`) | — | Verified | — | — | Exit `0` |
| **Focused Phase E Offline Suites (15 files)** | `node --test backend/tests/db-admission.test.js backend/tests/deadline.test.js backend/tests/deadline-completion.test.js backend/tests/runtime-composition.test.js backend/tests/step18-server-wiring.test.js backend/tests/foundation-config.test.js backend/tests/config.test.js backend/tests/safety-admin-moderation.test.js backend/tests/safety-service.test.js backend/tests/profile-routes.test.js backend/tests/retention-worker.test.js backend/tests/step151-security-remediation.test.js backend/tests/security-privacy-regression.test.js backend/tests/gateway-socket.test.js backend/tests/gateway-startup.test.js` | **`154`** | **`154`** | **`0`** | **`0`** | **`0`** (`13.67s`) |
| **Complete Backend Suite (`npm --prefix backend test`)** | `npm --prefix backend test` | **`962`** | **`962`** | **`0`** | **`0`** | **`0`** (`47.69s`) |
| **Git & Workspace Hygiene** | `git diff --check` | — | Clean | `0` | — | **`0`** |

*(Live TiDB suites `tests/integration/*.test.js`, `tests/foundation-live/*.test.js`, and `tests/matchmaking-live/*.test.js` remain unexecuted per Section 2 restrictions.)*

---

## 9. Residual Risks & Required Future Work

- **Residual Local Risk Until Step 1.64 Implemented:** Multi-user `Phase 0` discovery/auth traffic remains unguarded by `DatabaseAdmission` lanes and `3s`/`8s` SQL/operation timeouts; disabled-mode cleanup (`retention: null`) stays inactive; flipping `MATCHMAKING_ENABLED: true -> false` hides pending reports (`404`).
- **Required Sequence Before Public Launch:**
  1. Review and approve **Section 7.2 Remediation Proposal** (Option B disabled-mode `DatabaseAdmission` + Stage-2 kill-switch safety/retention mode).
  2. Complete external infrastructure & provider gates: real TiDB Cloud Starter migrations (`000`–`003`) & query-plan/lock-timeout tests, Resend domain DNS & `.edu`/`.ac.in` deliverability (`F-54-03`), live proxy `TRUST_PROXY_HOPS` (`F-50-05`), dynamic TURN media relay (`F-50-06`), Firefox/Android Chrome/iOS Safari/screen-reader testing, and formal operator/Grievance details in [LegalSafetyPages.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx).
  3. Cleanly review and commit the accumulated local worktree changes prior to CI/staging builds.

---

## 10. Explicit Production-Readiness Limitations & Final Verdict

ChatZy's **enabled** runtime already isolates every database, authentication, profile, safety, and retention path strictly through `DatabaseAdmission` (`962/962` offline backend tests passing). However, **`F-50-02` cannot be closed responsibly by documentation alone for real multi-student Phase 0 usage or operational kill-switch rollbacks**, because raw `mysql2` pool queuing (`waitForConnections: true`, unbounded queue, absent `3s/8s` deadlines) exposes `/api/auth`, `/api/profile/discover`, and `/api/auth/logout` to cross-feature starvation and latency cascading, while kill-switch rollbacks drop moderation and scheduled retention.

**Final Verdict:** **`STEP1.63_REMEDIATION_PROPOSAL_REQUIRED`**
