# Step 1.23C — Render Free Phase 0 Remediation Plan

**Date:** 2026-12-23  
**Branch:** `feature/phase1-step1.6`  
**Mode:** Strictly Offline & Read-Only Remediation Planning  
**Target Scope:** Phase 0 Limited Staging (`MATCHMAKING_ENABLED=false`) on Render Free (`singapore`) + Cloudflare Pages + Separate TiDB Cloud Starter Staging + Resend  
**Changes Made in This Step:** Only this planning document was created; zero source, configuration, test, `.env`, database, or cloud changes occurred.  
**Plan Status:** **`STEP1.23C_READY_FOR_IMPLEMENTATION`** *(for Phase 0 remediation implementation + pre-exposure staging verification gates; Phase 1 matchmaking remains NO-GO on Render Free)*

---

## 1. Verified Facts vs. Unverified Assumptions

### 1.1 Directly Verified Facts (Code & Official Render Documentation)
1. **Backend Container & Startup Env ([Dockerfile](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/Dockerfile#L1-L40), [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L4-L117)):**
   - [Dockerfile](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/Dockerfile#L10-L40) runs `node:22-alpine`, installs `tini` + `ca-certificates`, sets `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=8080`, `DEV_PRINT_OTP=false`, `CHATZY_DISABLE_DOTENV=1`, runs as `USER node`, deletes `staging-*` migrator files, and starts `/sbin/tini -- node src/server.js`.
   - [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L25-L113) parses dynamic `PORT` (`0..65535`), enforces `DB_SSL=true` (`{ minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true }`) in `production`, defaults `MATCHMAKING_ENABLED` to `'false'`, defaults `TRUST_PROXY_HOPS` to `0`, and defaults `COOKIE_SAMESITE` to `'lax'`.
   - [db.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js#L1-L12) uses `connectionLimit: 8`, `maxIdle: 4`, `idleTimeout: 60000`, `enableKeepAlive: true`, `timezone: 'Z'` (must remain unchanged).
2. **Backend HTTP/Socket Lifecycle ([runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js), [server-lifecycle.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server-lifecycle.js)):**
   - `buildExpressApp` ([runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L85-L163)) sets `app.set('trust proxy', trustProxyHops)` only when `nodeEnv === 'production' && trustProxyHops > 0`, applies `helmet()`, exact-list `WEB_ORIGINS` CORS (`credentials: true`), non-`GET/HEAD/OPTIONS` `Origin` checks, zero-DB `GET /api/ready` (`Cache-Control: no-store`) prior to `/api` rate limiting (`150 / 15m`), `GET /api/health`, draining `503`, `/api/auth` (`authRouter`), and conditional `/api/admin/safety` (`enabled && safetyRouter`).
   - `createDisabledRuntime` ([runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L502-L750)) does **not** mount `SafetyCoordinator`, `MatchingEngine`, `RoomManager`, or `MatchmakingRepository`; its `start()` ([L643-L657](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L643-L657)) runs `SELECT 1 AS ok` and `SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0` before binding `httpServer.listen(port, host)`.
   - Both `createDisabledRuntime` ([L581](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L581)) and `createMatchmakingRuntime` ([L1026](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L1026)) create `httpServer = createServer(app)` without overriding Node's default `keepAliveTimeout` (`5,000 ms`) or `headersTimeout` (`60,000 ms`).
   - `createServerDrainer.drain()` ([runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L448)) already invokes `httpServer.closeIdleConnections?.()` before `initiateHttpClose()`, and `createServerLifecycle.handleSignal()` ([server-lifecycle.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server-lifecycle.js#L202-L216)) enforces `defaultShutdownTimeoutMs = 5000` with a `+2000 ms` watchdog.
3. **Frontend Cold-Start & Origin Behavior ([App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx), [controller.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js), [useMatchmaking.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/useMatchmaking.js), [prod-origin.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/prod-origin.js), [build-config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/build-config.js)):**
   - `App.jsx` `api()` ([L10-L25](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L10-L25)) has no fetch timeout, silently treats non-JSON responses (including HTML cold-start interstitials) via `.json().catch(() => ({}))`, and fires `api('/auth/me')` once on mount (`L47-L53`) with no wake retry. `requestCode()`, `verifyCode()`, and `signOut()` guard duplicate manual clicks via `busy`.
   - `controller.js` sets `DEFAULT_HEALTH_TIMEOUT_MS = 4000` and `DEFAULT_INITIAL_STATE_TIMEOUT_MS = 3000` (`L23-L24`), aborting `checkHealth()` (`L705-L785`) once after `4s` with zero retry; when `/api/health` succeeds with `enabled` absent (`enabled === false`), `controller.js` tears down any Socket.IO connection cleanly (`L738-L743`).
   - `validateBuildApiUrl()` / `assertProdClientApiUrl()` fail closed on missing/non-HTTPS/localhost/trailing-dot/path `VITE_API_URL` and inject `connect-src 'self' https://<host> wss://<host>` into Cloudflare `_headers` via `vite.config.js`.
4. **Render Platform Mechanics (`render.com/docs`):**
   - **Free Specs:** `512 MB` RAM, `0.1` shared CPU, `singapore` supported, `750` free workspace hours/month (paused when spun down), `5 GB/month` Free/Hobby workspace outbound bandwidth (no card required; limits suspend rather than charge overages).
   - **Idle Spin-Down:** `15` minutes without inbound HTTP requests or inbound WebSocket messages triggers container shutdown (`~30–60s` cold wake). HTTP response timeout is `100` minutes (`render.com/docs`).
   - **Zero-Downtime Overlapping Deploys:** All diskless Render web services boot `v2` alongside `v1`, verify `v2`'s health check, shift traffic, then send `SIGTERM` (`30s` default grace configurable up to `300s` via `maxShutdownDelaySeconds`). Persistent disks (`the only built-in option disabling zero-downtime overlap`) and `preDeployCommand` are **unavailable on Free**; Free instances may also be restarted by Render at any time.
   - **Proxy & Outbound IP Model:** Public requests traverse Cloudflare-backed edge + Render LB appending `X-Forwarded-For` (`CF-Connecting-IP` and `True-Client-IP` also forwarded). Outbound connections use shared dynamic regional CIDR blocks (visible under `Connect -> Outbound` in the Render Dashboard); static outbound IPs are Pro+. Custom domains using Cloudflare DNS require **DNS only (gray cloud)** without `AAAA` records and Cloudflare **SSL/TLS = Full** initially for TLS certificate validation.

### 1.2 Explicit Assumptions & Gaps Carrying Residual Risk
- **`0.1` Shared vCPU Latency Under Real Concurrency:** Never tested live on Render (`Step 1.22A` Docker and `Stage 6` TiDB ran on multi-core Windows workstation hardware). Multi-user signup/login spikes on `0.1` CPU cannot be assumed performant without live measurement.
- **Exact `TRUST_PROXY_HOPS` Integer:** Exact rightmost `X-Forwarded-For` hop count (`1`, `2`, or `3`) depends on Cloudflare orange-cloud vs gray-cloud DNS topology and Render O2O forwarding and **cannot be finalized offline**.
- **Exact Render Loading Page HTTP Signature:** While Render documents showing an automated HTML loading page to browsers on Free wake (~1 min) and passing `/api/ready` HTTP `5s` checks, exact `status` code + headers delivered to cross-origin `fetch()` calls from Cloudflare Pages during wake must be observed live on staging.
- **TiDB Staging Outbound CIDR Width:** Exact Render Singapore CIDR count/stability can change operationally and requires verification in `Connect -> Outbound`.

---

## 2. Identified Issues & Severity Matrix

| ID | Issue | Severity | Summary of Impact |
|---|---|---|---|
| **R-01** | **Frontend Cold-Start Failures (`4s` timeout & un-retried `/api/auth/me`)** | **HIGH** | Render `~30–60s` wake trips `controller.js` `4,000 ms` `checkHealth()` (`"Matchmaking service is temporarily unreachable."`) and risks confusing HTML interstitial / `503` failures on initial `/api/auth/me`, causing users to retry or reload unnecessarily. |
| **R-02** | **Duplicate-Mutation Hazard if Naively Retrying Auth Requests** | **HIGH** | Auto-retrying `POST /api/auth/request-otp` or `POST /api/auth/verify-otp` on slow cold wakes triggers false `429` cooldowns (`60s`), burns `OTP_MAX_PER_WINDOW` (`3/15m`) or `OTP_MAX_ATTEMPTS`, sends duplicate OTP emails, or converts committed OTP consumption into `400 Code expired`. |
| **R-03** | **Cross-Site Cookie Rejection Without Same-Site Custom Subdomains** | **HIGH** | Default `COOKIE_SAMESITE=lax` fails between `*.pages.dev` and `*.onrender.com` (Public Suffix List mismatch); `COOKIE_SAMESITE=none` is rejected by Safari/Firefox privacy controls. |
| **R-04** | **`TRUST_PROXY_HOPS=0` Collapses IP Rate Limits Behind Render Proxy** | **HIGH** | Leaving default `0` (`config.js:81`) causes `runtime.js:98` to skip `app.set('trust proxy', ...)`, attributing all users to Render's proxy IP and turning `/api`, `/request-otp` (`5/15m`), and `/verify-otp` (`20/15m`) into shared-bucket outages. Conversely, guessing too high enables `X-Forwarded-For` spoofing bypass. |
| **R-05** | **Node Default `5s` `keepAliveTimeout` Upstream `502` Race** | **MEDIUM** | `runtime.js` creates `httpServer` with Node's `5,000 ms` default `keepAliveTimeout`, triggering `502 Bad Gateway` / `ECONNRESET` races documented by Render (`render.com/docs/troubleshooting-deploys`) when Render LB reuses pooled connections. |
| **R-06** | **Render Free Cannot Enforce Automated Stop-Before-Start Deploys** | **MEDIUM (Phase 0) / BLOCKER (Phase 1)** | Free services lack persistent disks and disallow `preDeployCommand`, so platform deploys always overlap `v1`+`v2` briefly and platform restarts can occur at any time. **Safe only while `MATCHMAKING_ENABLED=false`** (with brief IP rate-limiter / pool `2x8` split); **permanently unsafe for `MATCHMAKING_ENABLED=true`**. |
| **R-07** | **Dynamic Shared Regional Outbound IPs to TiDB** | **MEDIUM** | Render Free provides shared regional outbound CIDRs rather than a static IPv4 `/32`, requiring regional Render CIDR allowlisting + strict `TLSv1.2+` + least-privilege `.stage_app` role on a dedicated staging TiDB cluster. |
| **R-08** | **Monorepo `Root Directory` & `750h` / `0.1 CPU` Operational Bounds** | **MEDIUM / LOW** | Defaulting Render to repo root misses `backend/.dockerignore`; adding a 2nd Free workspace service or keep-warm pinger risks monthly `750h` exhaustion; `0.1` CPU latency under concurrency is unbenchmarked. |

---

## 3. Exact Remediation Design & Affected Targets (Future Step 1.23D Implementation)

> **Preservation invariants:** Keep `MATCHMAKING_ENABLED=false`, preserve `db.js` pool settings (`8`/`4`/`60000`), preserve `deadline.js` (`3s`/`5s`/`8s`) and `DatabaseAdmission`, preserve `config.test.js` default assertions (`TRUST_PROXY_HOPS` default `0` in offline env), and preserve instant local/unit test execution (`0` added delays in default tests).

### 3.1 Remediation 1 — Safe Cold-Start Recovery & Anti-Duplication (`R-01`, `R-02`)
**Files & Functions Requiring Changes:**
1. **`frontend/src/App.jsx`:**
   - `api(path, options)` (`L10-L25`):
     - Enforce `Content-Type` verification (`application/json` expected on JSON endpoints; treat HTTP `200`/`502`/`503`/`504` non-JSON HTML cold-start responses explicitly as transient `WAKE_RETRYABLE` error with `error.transient = true` instead of parsing `{}` as logged-out user!).
     - Add bounded per-request `AbortSignal` (`timeoutMs` default `15,000 ms` per `GET` wake probe, or `75,000 ms` for non-retried user-submitted `POST` auth calls so slow wakes don't fail prematurely while still preventing hung spinners), propagating `AbortController` cleanup cleanly on unmount (`useEffect` cleanup).
   - Mount `useEffect` (`/auth/me`, `L47-L53`) & `handleAuthInvalidated` (`L59-L110`):
     - Extract a bounded helper (e.g., `fetchWithColdStartRetry(fn, { maxWaitMs, backoffMs, signal })` in a small helper module such as `frontend/src/cold-start.js`) used **exclusively for idempotent `GET /api/auth/me`**.
     - **Bounds:** Only retry when an explicit build/config gate allows wake retries (e.g., when running against remote `https://` origin or `coldStartMaxWaitMs > 0`; default `0 ms` wait/0 retries in unit tests unless opted in, `<= 70,000 ms` cumulative cap / max `5` attempts with delays `2000, 4000, 8000, 15000, 15000 ms` in staging). Stop immediately on `200 JSON`, `400`, `401`, `403`, `404`, `429`, component unmount, or signal abort.
     - Surface a non-error waking notice while retrying (e.g., `wakingNotice: "Connecting to campus server (may take up to ~60s on first visit)…"` while `checking === true`) rather than showing an error card during normal wake.
   - `requestCode()`, `verifyCode()`, `signOut()` (`L119-L170`):
     - **Strictly NO automatic retry on `POST` mutations.** Keep `busy = true` throughout the active `AbortSignal`-bounded `POST` call; display explicit cold-wake wait text (`"Submitting request — if the server was asleep this can take up to ~60s…"`). Only allow manual retry after the bounded `POST` settles or times out cleanly (`>= 75s`).
     - *(Optional lightweight pre-warm while keeping `750h` safe):* When an anonymous user clicks **"Start chatting →"** (`setAuthOpen(true)` at `L297`), if the last successful API response was `> 10` minutes ago and no wake probe is running, trigger a single deduplicated idempotent `GET /api/ready` warm-up fetch (`AbortSignal` tied to dialog/mount lifecycle) so Render warms while the user types their name and email—without pinging Render for passive landing-page visitors!
2. **`frontend/src/matchmaking/controller.js` & `frontend/src/matchmaking/useMatchmaking.js`:**
   - `createMatchmakingController()` / `checkHealth()` (`controller.js:L23-L24,L705-L785`) and `useMatchmaking()` (`useMatchmaking.js:L22-L26`):
     - **Important ordering guard:** Currently `App.jsx` keeps `checking = true` until initial `/api/auth/me` settles (`useMatchmaking` receives `authStatus = 'checking'` -> `controller` skips `checkHealth()` until `authStatus === 'authenticated'`). Preserve this serialization so mount doesn't double-fire `/api/auth/me` and `/api/health` concurrently during wake!
     - Add optional bounded wake recovery parameters (defaulting cleanly to `healthTimeoutMs = 4000`, `healthMaxWaitMs = 0` so all `96` existing controller tests and offline/E2E runs behave **100% identically**!): when staging cold-start mode is enabled (`healthTimeoutMs = 10000`, `healthMaxWaitMs = 70000`), allow `checkHealth()` to retry **only idempotent `GET /api/health`** across capped backoff steps (`2s, 4s, 8s, 15s`) strictly gated by `mySeq === healthSeq`, `startedAuthGen === state.connectionGen`, and `!destroyed`. Reject non-JSON interstitials (`text/html`) as transient unreachable wakes rather than accepting malformed health bodies.
     - Keep `retries: 0` on Socket.IO commands and keep `4xx` / `ORIGIN_NOT_ALLOWED` / `invalidatePendingHealth()` non-retryable.

**Proposed Offline Regression Tests (`frontend/tests/`):**
- Add `frontend/tests/cold-start-recovery.test.js`:
  - `GET /api/auth/me` & `GET /api/health` recover after simulated `503` / `502` / `text/html` `200` loading page / network timeout within bounded attempt/time ceiling.
  - Exhausting `maxWaitMs` / attempt cap stops cleanly (**no infinite loop**) and emits clear recoverable message.
  - `401` / `400` / `403` / `429` stops retries on attempt 1 (**0 duplicate requests**).
  - Unmount / `controller.destroy()` / `setAuth('anonymous')` mid-backoff aborts active `AbortController` and fires **0 subsequent requests**.
  - Duplicate-mutation guard test verifying `POST /api/auth/request-otp` and `POST /api/auth/verify-otp` execute **at most 1 request per submit** even on slow `503`/timeout (plus optional dialog open pre-warm dedup test).

---

### 3.2 Remediation 2 — Node HTTP `keepAliveTimeout` & `headersTimeout` (`R-05`)
**Supporting Official Provider Documentation:** Render's *Troubleshooting Your Deploy* (`render.com/docs/troubleshooting-deploys`) recommends increasing Node.js/Express `http.Server` `keepAliveTimeout` and `headersTimeout` beyond Render's load-balancer idle timeout to eliminate intermittent `502 Bad Gateway` and `ECONNRESET` errors (Render docs illustrate `65,000 ms` / `66,000 ms` and `120,000 ms`, noting `headersTimeout` must be strictly greater than `keepAliveTimeout`).

**Files & Functions Requiring Changes:**
1. **`backend/src/matchmaking/runtime.js`:**
   - Add one shared helper `configureHttpServerTimeouts(httpServer, { nodeEnv, keepAliveTimeoutMs, headersTimeoutMs })` called immediately after `createServer(app)` in **both** `createDisabledRuntime` (`L581`) and `createMatchmakingRuntime` (`L1026`).
   - Recommended validated production settings: `httpServer.keepAliveTimeout = 65_000` (or `120_000` when configured) and `httpServer.headersTimeout = 66_000` (always enforcing `headersTimeout > keepAliveTimeout`, e.g., `keepAliveTimeoutMs + 5_000`, so Node's HTTP server invariant is never violated!).
   - Verify shutdown compatibility: [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L448) (`createServerDrainer.drain`) already executes `httpServer.closeIdleConnections?.()`, preventing idle keep-alive sockets from delaying `shutdown({ timeoutMs: 5000 })`.
2. **`backend/src/config.js` *(optional if runtime-configurable, otherwise fixed per `nodeEnv === 'production'` in `runtime.js`)*:**
   - If exposed as env vars (`HTTP_KEEP_ALIVE_TIMEOUT_MS`, `HTTP_HEADERS_TIMEOUT_MS`), use `parseBoundedInteger` defaulting safely (keeping `headersTimeoutMs > keepAliveTimeoutMs` enforced at boot). Setting safe constants in `runtime.js` for `nodeEnv === 'production'` avoids adding env boilerplate while keeping `config.test.js` untouched.

**Proposed Offline Regression Tests (`backend/tests/step18-server-wiring.test.js`):**
- Assert `httpServer.keepAliveTimeout >= 65000` and `httpServer.headersTimeout > httpServer.keepAliveTimeout` when `nodeEnv === 'production'` across both `enabled: false` and `enabled: true` runtimes.
- Assert graceful `shutdown({ timeoutMs: 5000 })` completes well under `5,000 ms` even with an open idle HTTP keep-alive socket connected (`closeIdleConnections()` terminates idle socket cleanly).

---

### 3.3 Remediation 3 — Verified `TRUST_PROXY_HOPS` Configuration Protocol (`R-04`)
**Files & Functions Inspected (No Guessing Allowed):**
- [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L81): `trustProxyHops = parseBoundedInteger('TRUST_PROXY_HOPS', 0, 0, 10)`
- [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L98): `if (nodeEnv === 'production' && trustProxyHops > 0) app.set('trust proxy', trustProxyHops)`
- [config.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/config.test.js#L34-L38): Explicitly tests that empty `TRUST_PROXY_HOPS` defaults to `0` even when `NODE_ENV=production`.

**Remediation Plan:**
1. **Do NOT alter `config.js` default `0`** (preserves `config.test.js` and non-proxied localhost `NODE_ENV=production` Docker validation).
2. **Add an explicit deployment guard / verification check** in runbook documentation (and optionally a non-breaking startup log warning in `server-lifecycle.js:logListening` when `config.nodeEnv === 'production' && config.host !== '127.0.0.1' && config.trustProxyHops === 0` so logs immediately flag missing proxy configuration without breaking existing tests!).
3. **Live Topology Calibration Procedure (Mandatory Before External QA Access):**
   - Do **not** assume `1`, `2`, or `3` hops offline, because Render public traffic already passes Cloudflare + Render LB (`>= 1–2` appended hops) and adding user-side Cloudflare Orange-Cloud / O2O adds another layer.
   - During initial private staging bring-up: keep Cloudflare DNS **gray-clouded (DNS Only)** initially (per Render custom-domain docs), capture the exact rightmost proxy chain appended to a single controlled test request carrying a synthetic RFC 5737 test value `X-Forwarded-For: 203.0.113.250`, count exact appended Render hops `N`, set `TRUST_PROXY_HOPS=N` in Render env, and verify that `req.ip` equals the real client IP while forged leftmost `X-Forwarded-For` headers do **not** bypass `otpRequestLimit` (`5/15m`) or `otpVerifyLimit` (`20/15m`). Repeat verification if ever toggling Cloudflare orange-cloud proxy later.

**Proposed Offline Regression Tests (`backend/tests/hosting-config.test.js` or `step18-server-wiring.test.js`):**
- Verify `app.get('trust proxy')` is unset when `trustProxyHops = 0` and equals exact `N` (`1`, `2`, `3`) when configured in `production`, and verify `rateLimit` extracts the `N`-th rightmost XFF entry cleanly (blocking leftmost client-spoofed header values).

---

### 3.4 Remediation 4 — Render Deployment Overlap & Phase 0 Process-State Assessment (`R-06`, `R-07`, `R-08`)

#### A. Deployment Overlap & Single-Instance Safety Verdict
- **Independent Provider Finding:** On Render Free Tier (no persistent disks, no `preDeployCommand`, platform restarts possible anytime), Render **cannot prevent zero-downtime overlapping instances (`v1` + `v2`) during deployments**.
- **Phase 0 State Audit (`createDisabledRuntime`, `MATCHMAKING_ENABLED=false`):**
  - **TiDB State (Safe Under Brief Overlap):** `users`, `verification_otps` (`FOR UPDATE` transactions), and `auth_sessions` (`revoked_at` timestamps) serialize cleanly in TiDB across two containers.
  - **Process-Local State Affected Briefly:** `express-rate-limit` memory buckets split across `v1`/`v2` during deploy seconds; `phase0Sessions.onSessionRevoked` (`localEvents` in `runtime.js:520`) wouldn't notify `v1` on a `/logout` sent to `v2`, **mitigated** in Phase 0 because [controller.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js#L738-L743) receives `enabled: false` from `/api/health` and keeps zero Socket.IO connections open; TiDB pool ceiling briefly doubles `2 x 8 = 16` connections until `v1` drains (`serverDrainer` `<= 5s`).
  - **Operational Stop-Before-Start Protocol for Phase 0 Deploys:** Operators requiring zero overlap during manual staging updates should use **Suspend -> verify `/api/ready` unreachable -> Deploy -> Resume** in Render Dashboard (acknowledging Render's own platform restarts remain outside operator control). **Never flip `MATCHMAKING_ENABLED=true` on Render Free.**

#### B. Process-Local State Lost on 15-Minute Idle Spin-Down
- **Lost:** `express-rate-limit` IP memory maps (`15m` window; note `15m` idle spin-down naturally equals the `15m` `windowMs`, so attackers actively hammering endpoints keep the service awake and **cannot** trigger spin-down resets!), `localEvents`, and HTTP sockets.
- **Preserved in TiDB:** `users`, `auth_sessions`, and `verification_otps` (`60s` resend cooldown, `3 / 15m` send cap, `OTP_MAX_ATTEMPTS` lockouts).
- **Result:** Phase 0 security & authentication integrity remains **intact across 15m spin-downs**.

#### C. Render Dashboard / CI / TiDB / Cloudflare Setup Checklist (Zero Code Changes)
- **Render Web Service (`chatzy-api-staging`):**
  - Region: **`singapore`**
  - Plan: **Free** (`$0`, no credit card)
  - Root Directory: **`backend`** | Dockerfile Path: **`Dockerfile`**
  - Health Check Path: **`/api/ready`**
  - Explicit Env Vars: `NODE_ENV=production`, `HOST=0.0.0.0`, `DB_SSL=true`, `DB_PORT=4000`, `MATCHMAKING_ENABLED=false`, `COOKIE_SAMESITE=lax`, `WEB_ORIGINS=https://app-staging.<domain>`, `ALLOWED_COLLEGE_DOMAINS=<exact staging college domain(s)>`, `TRUST_PROXY_HOPS=<live-verified N>`, `JWT_SECRET` (`>=32` chars), `OTP_HMAC_KEY` (distinct `>=32` chars), `RESEND_API_KEY`, `EMAIL_FROM` (verified domain sender), staging TiDB `.stage_app` creds (`DB_HOST`, `DB_USER`, `DB_PASSWORD`, `DB_NAME=chatzy`), optional `NODE_OPTIONS=--max-old-space-size=384`. *(Do NOT set `PORT`; let Render inject it. Do NOT reuse protected `chatzy-db` or disposable `chatzy-step17b-test` creds!)*
  - Auto-Deploy safeguard: Disable or gate auto-deploys if manual Suspend-before-Deploy workflow is used; allow **zero** other Free web services/workers in the same Render workspace (`750h/mo` shared pool).
- **TiDB Cloud Staging Cluster:**
  - Region: **Singapore (`ap-southeast-1`)**; separate non-disposable staging cluster; allowlist Render's published Singapore **Outbound CIDR blocks** (`Connect -> Outbound`) alongside strict `TLSv1.2+` verification and `.stage_app` DML-only grants (`SELECT`, `SHOW VIEW`, `INSERT`, `UPDATE`, `DELETE` — no DDL/admin grants).
- **Cloudflare Pages + DNS:**
  - Same-site subdomains: `app-staging.<domain>` -> Cloudflare Pages (`dist`, build env `VITE_API_URL=https://api-staging.<domain>`), `api-staging.<domain>` -> Render `CNAME` (`gray cloud / DNS Only` first, zero `AAAA` records, Cloudflare SSL mode **`Full`** until Render issues cert; re-test `TRUST_PROXY_HOPS` if switching to orange-cloud proxy).

---

## 4. Provider-Dependent Items Requiring Live Staging Verification

No live Render/TiDB checks were performed here. Execute **all** of these during the controlled Phase 0 bring-up step (before sharing staging externally):

1. **Rightmost `X-Forwarded-For` Hop Measurement:** Probe deployed Render custom domain + TLS endpoint with a single diagnostic request to establish exact integer `TRUST_PROXY_HOPS` (`1`, `2`, or `3`) and verify `req.ip` rate-limit enforcement.
2. **Cold-Wake HTTP Interstitial Behavior:** Wait `> 15` minutes for Render Free idle spin-down, load Cloudflare Pages frontend cleanly, and record exact HTTP status, `Content-Type`, latency (`~30–60s`), and `/api/auth/me` + `/api/health` recovery behavior.
3. **Custom Domain TLS + `SameSite=lax` Cookie Round-Trip:** Verify `Set-Cookie: chatzy_session=...; HttpOnly; Secure; SameSite=Lax` succeeds across Chromium + Safari/Firefox from `https://app-staging.<domain>` to `https://api-staging.<domain>` (`/request-otp` -> `/verify-otp` -> `/me` -> `/logout`).
4. **Upstream Keep-Alive Stability:** Run bounded authenticated HTTP burst tests against staging to confirm `keepAliveTimeout` + `headersTimeout` eliminate `502` / `ECONNRESET` drops.
5. **Render Singapore Egress & TiDB TLSv1.2+ Handshake:** Record Render `Connect -> Outbound` CIDRs in staging TiDB IP Access List and confirm `/api/ready` reaches `200 DISABLED` over verified TiDB TLS cleanly within startup timeout on `0.1` CPU.
6. **`750h/mo` & `5 GB/mo` Telemetry Check:** Confirm workspace contains only `1` Free web service and no keep-warm `<15m` pollers keep container awake `24/7`.

---

## 5. Explicit GO / NO-GO Checklist (Before Any Phase 0 Deploy Authorization)

- [ ] **Implementation PR merged & tested offline (`Step 1.23D`):** Frontend cold-start `GET`-only bounded retry (`maxWaitMs <= 70s`, non-JSON interstitial safe, zero `POST` retry), backend `keepAliveTimeout` (`>= 65,000 ms`) + `headersTimeout` (`> keepAliveTimeout`), and regression tests pass with `0` failures.
- [ ] **Zero Phase 1 Creep:** `MATCHMAKING_ENABLED=false` enforced in container/Render env; `deploy-fly-single.mjs`, `db.js` pool limits, and `deadline.js` (`3s`/`5s`/`8s`) untouched.
- [ ] **Database Isolation:** Separate non-disposable staging TiDB cluster in Singapore using `.stage_app` least-privilege DML role (never `chatzy-db` or `chatzy-step17b-test`); Render Singapore outbound CIDRs allowlisted.
- [ ] **Same-Site Subdomains Ready:** Custom domain mapped to `app-staging.<domain>` (Cloudflare Pages, `VITE_API_URL=https://api-staging.<domain>`) and `api-staging.<domain>` (Render `CNAME`, DNS-only initially, `AAAA` removed, SSL `Full`); `COOKIE_SAMESITE=lax` & `WEB_ORIGINS` exact match.
- [ ] **Render Monorepo & Health Check Verified:** `Root Directory = backend`, `Dockerfile Path = Dockerfile`, `Region = singapore`, `Health Check Path = /api/ready`.
- [ ] **Billing Guardrail Confirmed:** Free tier only (`$0`), no payment card attached, single Free service in workspace (`<= 750h/mo`, `<= 5 GB/mo`), Resend `100/day` email limit respected.
- [ ] **Post-Deploy Live Gates Passed (Before Inviting QA Testers):** `TRUST_PROXY_HOPS` calibrated live (never `0` in production proxy path), cold-wake recovery verified across `> 15m` sleep, and OTP rate limits confirmed working per real IP.

**Phase 0 GO / NO-GO Criteria:**
- **GO (Phase 0 Implementation -> Controlled Live Bring-up):** Once all remediation items in Section 3 are implemented and tested offline, followed by live completion of Section 4 gates.
- **NO-GO (Immediate Stop):** If cross-site cookies without a custom domain (`COOKIE_SAMESITE=none`) are unacceptable in target browsers, if automated stop-before-start guarantees are required for unexpected restarts, or if `MATCHMAKING_ENABLED=true` is requested on Render Free Tier.
