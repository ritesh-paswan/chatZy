# Step 1.23F — Independent Render Phase 0 Readiness Audit

**Date:** 2026-12-24  
**Branch:** `feature/phase1-step1.6`  
**Audit Scope:** Strictly Read-Only Independent Verification of Steps 1.23B–1.23E, source code, tests, Dockerfiles, migrations, and hosting configuration (`cloudflare`, `render`, `tidb`, `resend`).  
**Actions Taken:** Zero source, configuration, `.env`, database, DNS, Render, email, payment, or Git changes beyond creating this report.  
**Authorization Note:** Nothing in this report authorizes provisioning cloud resources or deploying to staging or production.  
**Final Verdict:** **`STEP1.23F_READY_WITH_BLOCKERS`** *(Codebase and offline verification cleanly support moving to controlled staging preparation; explicit security, keep-alive, proxy, domain, and unprovisioned infrastructure blockers prevent Phase 0 staging go-live until resolved.)*

---

## 1. Evidence Classification Matrix (Offline Verified vs. Provider Documented vs. Live Unverified)

| Category | Status | Exact Verified Basis & Limits |
|---|---|---|
| **Offline Verified** *(Proven directly in repo code & tests)* | **Verified** | Bounded `GET`-only cold-start retry (`65s` / `6` attempts, per-instance `ownCoordinatorRef` + `authEpochRef`, HTML rejection, `submitInFlightRef` + `75s` single-attempt `POST`), auth/OTP HMAC transactions, HS256 JWT + `HttpOnly`/`Secure`/`SameSite` cookies, `WEB_ORIGINS` CORS + Origin mutation checks, `MATCHMAKING_ENABLED=false` runtime/UI locks, Dockerfile/`tini`/non-root/`.dockerignore` graph, Vite `VITE_API_URL` CSP injection, `wrangler.toml`, and `109/109` frontend + `881/881` backend + fresh `40/40` targeted tests. |
| **Provider Documented** *(Verified via `render.com/docs`, not executed live here)* | **Documented** | Render Free (`512 MB` RAM, `0.1` CPU, `singapore`, `750` workspace hrs/mo, `5 GB/mo` outbound bandwidth, no card/auto-suspend over cap); `15m` idle spin-down (`~30–60s` wake); zero-downtime overlapping deploys without persistent disks (`v2` boots before `v1` gets `SIGTERM`); `30s` default termination grace; `keepAliveTimeout` (`502`) troubleshooting; dynamic regional outbound CIDRs; Cloudflare DNS-only initial cert setup without `AAAA`. |
| **Live Unverified** *(Requires authorized staging bring-up)* | **Unverified** | Exact rightmost `X-Forwarded-For` hop count (`TRUST_PROXY_HOPS`), real Render `0.1` CPU cold boot & TiDB cold TLS latency, actual Render HTTP interstitial headers/status during `~30–60s` wake, live `keepAliveTimeout` (`502`) behavior under Render LB pooling, real custom-subdomain `SameSite=Lax` round-trip in Chrome/Safari/Firefox, isolated TiDB staging migration (`000`+`001`), Resend real delivery, and Playwright `test:integration` against deployed Render. |

---

## 2. Independent Audit Findings (Requirements 1–8)

### 2.1 Cold-Start Recovery Safety (Requirement 1) — **PASS**
- Inspected [frontend/src/cold-start.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/cold-start.js), [frontend/src/App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx), [frontend/src/matchmaking/controller.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js), [frontend/src/matchmaking/useMatchmaking.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/useMatchmaking.js), and [frontend/src/main.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/main.jsx) (`<React.StrictMode>`):
  - **Method & Deadline Bounds:** `runBoundedGetWithColdStartRetry()` refuses non-`GET` calls synchronously (`NON_IDEMPOTENT_RETRY_BLOCKED`) and clamps both `attemptTimeoutMs` and exponential backoff delays (`1.5s..12s`) inside `maxWaitMs = 65_000 ms` and `maxAttempts = 6`. Uncooperative slow fetches are raced against both `timeoutPromise` and caller `abortPromise` (`AbortSignal` settles immediately without timer leaks).
  - **Session & Deduplication Safety:** `App` defaults to per-instance `ownCoordinatorRef` (`createSingleFlightCoordinator()`) keyed by `#epoch=${epoch}` (`authEpochRef` increments on `verify-otp`, `logout`, `401`/`403` resets), preventing cross-instance leakage and stale `/api/auth/me` overwrites. Partial subscriber aborts do not cancel sibling waiters; unmounting/destroying aborts timers immediately.
  - **HTML & `POST` Mutation Safety:** `parseSafeJsonResponse()` rejects HTML/XML (`text/html`, `<...`), malformed JSON, and spoofed `200 {}` sessions (`INVALID_SESSION_PAYLOAD`), retrying only transient `GET` failures (`network`, `502`/`503`/`504`, `200` non-JSON) while halting immediately on `4xx`/`429`/`500 JSON`. `POST` mutations (`/request-otp`, `/verify-otp`, `/logout`, and fallback `controller.logout()`) execute **1 attempt only** under `submitInFlightRef` + `disabled={busy}` with `75_000 ms` timeout and non-cancelling uncertain-outcome messages. Opportunistic `/api/ready` warm-up on dialog open is gated by `12m` idle + `60s` cooldown + `<= 2` attempts.

### 2.2 Auth, OTP, Logout, Cookie, CORS & Session Integrity (Requirement 2) — **PASS (Config-Dependent)**
- Inspected [auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js), [session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js), [session-cookie.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session-cookie.js), [mailer.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js), [http-errors.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/http-errors.js), [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js), [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js), and [socket.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js):
  - College domain enforcement, 18+ attestation, transactional `verification_otps` (`FOR UPDATE`, HMAC-SHA256 hash, `60s` cooldown, `3/15m` send limit, `attempts` lockout, rollback/cleanup on failed Resend delivery), HS256 JWT backed by TiDB `auth_sessions` (`expires_at`, `revoked_at`), cookie attributes (`httpOnly: true`, `secure: nodeEnv === 'production'`, `sameSite: config.cookieSameSite`, `path: '/'`, matching `clearCookie` after DB revocation), `helmet()`, exact `WEB_ORIGINS` CORS (`credentials: true`), and non-`GET/HEAD/OPTIONS` `Origin` rejection are verified intact.

### 2.3 Matchmaking Disabled Guarantee (Requirement 3) — **PASS**
- [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L39-L48) defaults `MATCHMAKING_ENABLED` to `'false'` and fails startup if `'true'` without valid UUIDv4 `MATCHMAKING_DEPLOYMENT_ID`.
- When disabled, `createDisabledRuntime` ([runtime.js:502-750](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L502-L750)) mounts **only** auth routes, `/api/ready` (`200 DISABLED`), `/api/health` (`{ ok: true, service: 'chatzy-api' }`), and auth-only socket wiring (`gateway: null`).
- Frontend `controller.js` (`checkHealth()`) disconnects/suppresses Socket.IO (`getSocketCount() === 0`) and renders `data-screen="disabled"` (`phase 0 · disabled`) whenever `/api/health` omits `availability`.

### 2.4 Docker Compatibility with Render (Requirement 4) — **PASS (Monorepo Setting Required)**
- [Dockerfile](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/Dockerfile) (`node:22-alpine`, `tini` PID 1, `ca-certificates`, `USER node`, `CHATZY_DISABLE_DOTENV=1`, `DEV_PRINT_OTP=false`, dynamic `PORT` override on `0.0.0.0`) and [backend/.dockerignore](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/.dockerignore) match Render's Docker Web Service runtime, **provided** Render sets **Root Directory = `backend`** and **Dockerfile Path = `Dockerfile`** so `backend/.dockerignore` protects the build context.

### 2.5 Same-Site Custom Domain Topology & Frontend Build (Requirement 7) — **PASS (DNS Prerequisites Open)**
- [frontend/wrangler.toml](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/wrangler.toml) (`pages_build_output_dir = "./dist"`, zero hardcoded env URLs, no `404.html`), [frontend/index.html](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/index.html) (no inline scripts/styles), [build-config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/build-config.js), [prod-origin.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/prod-origin.js), and [vite.config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/vite.config.js) enforce bare `https://` `VITE_API_URL` and inject `connect-src 'self' https://<host> wss://<host>` into `_headers`.
- Mapping `app-staging.<domain>` (Cloudflare Pages) and `api-staging.<domain>` (Render `CNAME`, DNS-only gray cloud + zero `AAAA` records + Cloudflare `SSL = Full` initially for cert issuance) satisfies browser same-site rules for `COOKIE_SAMESITE=lax` while maintaining exact CORS isolation via `WEB_ORIGINS=https://app-staging.<domain>`. Default `.pages.dev` + `.onrender.com` hosts fail `SameSite=lax` under Public Suffix List isolation.

### 2.6 Deployment Overlap, Spin-Down & Resource Limits (Requirement 6) — **PASS WITH WARNINGS (Phase 0 Only)**
- **Overlap & Stop-Before-Start:** Render Free cannot attach persistent disks or run `preDeployCommand`, so platform deploys always overlap `v1`+`v2` briefly and Render may restart instances anytime. In **Phase 0 (`MATCHMAKING_ENABLED=false`)**, TiDB transactional state stays consistent and zero persistent WebSocket rooms are held (`controller.js` disconnects on `enabled: false`), leaving only momentary `express-rate-limit` memory splitting and brief `2 x 8 = 16` DB pool expansion. Automated stop-before-start cannot be natively guaranteed on Render Free (manual Suspend->Deploy->Resume covers operator updates only; Phase 1 `MATCHMAKING_ENABLED=true` remains **permanently NO-GO**).
- **15m Spin-Down & Quotas:** Idle sleep resets in-memory `express-rate-limit` buckets cleanly (`15m` sleep `>= 15m` window; active traffic resets idle timer). Single-service intermittent QA fits safely under `750h/mo` and `5 GB/mo` (static bundle served by Cloudflare Pages), provided zero other Free services or `<15m` keep-warm pollers share the Render workspace. **`0.1` shared vCPU latency remains untested live.**

---

## 3. Remaining Blockers & Required Provider Configuration (Requirements 5 & 8)

All **code-level** cold-start/POST safety audit items are clean, but the following **security, availability, and provisioning blockers prevent opening Phase 0 staging** until resolved:

| Blocker ID | Severity | Classification | Exact Issue & Why It Blocks Phase 0 Staging Go-Live | Required Resolution |
|---|---|---|---|---|
| **B-01** | **HIGH (Security)** | **Live Unverified / Config** | **`TRUST_PROXY_HOPS` defaults to `0`** ([config.js:81](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L81)): Behind Render proxies, `req.ip` collapses to Render's edge IP—allowing any user to exhaust `/api` (`150/15m`), `/request-otp` (`5/15m`), and `/verify-otp` (`20/15m`) quotas globally, while guessing too high enables `X-Forwarded-For` spoofing bypass. | Keep `0` offline; calibrate exact integer `N` via live RFC 5737 `X-Forwarded-For` probe on private Render bring-up and set `TRUST_PROXY_HOPS=N` before exposing staging. |
| **B-02** | **HIGH (Security/Auth)** | **Provider / DNS Prerequisite** | **Same-site custom domain unprovisioned:** `.pages.dev` -> `.onrender.com` rejects `COOKIE_SAMESITE=lax` cookies across all browsers. | Provision custom subdomains `app-staging.<domain>` (Cloudflare Pages) & `api-staging.<domain>` (Render `CNAME`, DNS-only gray cloud initially, no `AAAA`, SSL `Full`), `COOKIE_SAMESITE=lax`, `WEB_ORIGINS=https://app-staging.<domain>`, `VITE_API_URL=https://api-staging.<domain>`. |
| **B-03** | **MEDIUM (Availability)** | **Deferred Code / Provider** | **Node HTTP `keepAliveTimeout` (`5,000 ms`) unadjusted** ([runtime.js:581,1026](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L581)): Intentionally deferred in Step 1.23D; creates documented `502 Bad Gateway` / `ECONNRESET` race risk behind Render's LB. | Decide & apply `keepAliveTimeout >= 65_000` (`headersTimeout > keepAliveTimeout`, e.g. `66_000` or `120_000`/`125_000`) or confirm stability empirically behind Render LB before student QA (`serverDrainer` `closeIdleConnections()` already preserves `5s` shutdown). |
| **B-04** | **HIGH (Infra/Security)** | **Unprovisioned External** | **Isolated TiDB & Resend staging unprovisioned:** Render requires a non-disposable Singapore staging TiDB DB ([000_phase0_core.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/000_phase0_core.sql) + `001_auth_sessions.sql`), Render Singapore outbound CIDRs allowlisted, `.stage_app` DML-only role, verified Resend sender (`EMAIL_FROM`), and distinct secrets. | Provision separate staging TiDB & Resend config cleanly (never reuse `chatzy-db` or `chatzy-step17b-test` creds), plus Render `Root Directory = backend`, `Region = singapore`, `Health Check Path = /api/ready`, `MATCHMAKING_ENABLED=false`. |
| **B-05** | **MEDIUM (Availability/Ops)** | **Provider Unverified** | **Live cold-wake HTML interstitial & `0.1` CPU unverified:** Exact Render loading-page HTTP status/headers on cross-origin `fetch` and multi-user login response under `0.1` CPU remain untested live. | Verify `>15m` idle wake + `0.1` CPU latency during private bring-up (`test:integration` / smoke probe) prior to external QA invites. |

---

## 4. Verification of Offline Test Evidence (Requirement 9)

Inspected test definitions and independently executed fresh verification alongside Step 1.23E's full post-final-edit test runs (zero source changes since Step 1.23E):

| Scope | Source Timing | Exact Observed Result | Coverage & Limits Audit |
|---|---|---|---|
| **Targeted Config, Docker, Stage 2 & Cold-Start Re-Run** (`config.test.js`, `hosting-config.test.js`, `hosting-stage2.test.js`, `cold-start-recovery.test.js`) | **Fresh in Step 1.23F** | **`40` passed**, `0` failed, `0` skipped (`9,900.13 ms`, `TESTS_EXIT=0`, `DIFF_CHECK_EXIT=0`) | Verified offline config bounds, Dockerfile/graph exclusions, Wrangler/CSP output, Vite prod build, and all 13 cold-start/POST/StrictMode tests using Node subprocesses, `esbuild`, `React 18` MiniDOM, and fake clocks/mocks. |
| **Complete Frontend Suite** (`npm --prefix frontend test`) | **Post-final-edit (Step 1.23E)** | **`109` passed**, `0` failed, `0` skipped (`33,238.42 ms`) | Verified reducer state machines, SafetyActions, UI selectors (`U1`–`U9`), loopback Socket.IO controller (`E1`–`E12`), Stage 2 hosting, and cold-start safety without live browser/Render network calls. |
| **Complete Backend Offline Suite** (`npm --prefix backend test`) | **Post-final-edit (Step 1.23E)** | **`881` passed**, `0` failed, `0` skipped (`45,515.76 ms`) | Verified Phase 0 auth SQL/transactions (mocked pool), session tokens, server wiring, `/api/ready`, migrations dry-run logic, and hosting guards without connecting to TiDB, Render, or Resend. |

**Assessment of Claims:** Offline test evidence genuinely substantiates all **code-level** claims made in Reports 1.23D and 1.23E. It does **not** prove Render LB behavior (`502` / `X-Forwarded-For`), real Render HTML wake pages, real `0.1` CPU load throughput, or cross-domain Chrome/Safari cookie behavior—which remain accurately marked **Live Unverified**.

---

## 5. Workspace Integrity & Final Verdict

- **Clean State Verified:** Zero source, test config, hosting config, or `.env` files were modified in Step 1.23F ([backend/.env](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/.env) `934 B` `18-11-2026`, [frontend/.env](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/.env) `35 B` `18-11-2026`, `git diff --check` exit `0`); zero live TiDB, Render, DNS, or Resend actions and zero commits/pushes occurred.
- **Final Verdict:** **`STEP1.23F_READY_WITH_BLOCKERS`**
  *(Offline application code, Docker packaging, Cloudflare build config, and all `990` combined offline tests cleanly justify entering **controlled staging preparation** when explicitly authorized, subject to resolving Blockers **B-01 through B-05** before opening Phase 0 staging. This audit does not authorize deployment.)*
