# chatZy — Step 1.10 Staging Infrastructure Readiness Assessment

- **Date:** `2026-12-21`
- **Branch:** `feature/phase1-step1.6`
- **Assessment Mode:** Strictly read-only architectural, configuration, hosting, database, network, backup, and rollback assessment. **Zero cloud resources created/modified, zero TiDB connections, zero emails sent, zero `.env`/source/schema/grant changes, and zero deployments or Git commits.**
- **Upstream References:** [STEP1.8-INDEPENDENT-AUDIT-REPORT.md](STEP1.8-INDEPENDENT-AUDIT-REPORT.md) (`STEP1.8_AUDIT_PASS_WITH_WARNINGS`), [STEP1.9-EMAIL-READINESS-REPORT.md](STEP1.9-EMAIL-READINESS-REPORT.md) (`STEP1.9_READY_WITH_WARNINGS`)

---

## 1. Final Status

**`STEP1.10_BLOCKED`** *(Staging infrastructure architecture and execution plan are complete; live staging deployment is currently blocked until concrete pre-deploy engineering and provisioning items in Section 9 are resolved.)*

Offline application wiring (`Step 1.8`) and production email safety hardening (`Step 1.9`) are verified in the codebase, and the staging topology defined below resolves the critical latency, cookie, TLS, and single-instance constraints uncovered in inspection. However, **actual staging deployment cannot proceed safely today** because the repository does not yet contain deployment packaging (`Dockerfile`/service manifests), does not contain a non-disposable incremental DB migration script (`bootstrap-phase0.js`, `migrate-sessions.js`, and `migrate-matchmaking-safety.js` intentionally reject non-disposable targets), and staging cloud resources/secrets (`chatzy-staging-db`, Resend verified sending domain/API key, DNS subdomains, Singapore compute service) have not yet been provisioned.

---

## 2. Deployment Requirements Analysis (Objective 1)

| Layer | Runtime & Build Profile | Key Codebase Constraints Driving Infrastructure |
|---|---|---|
| **Backend (`chatzy-api`)** | Node `>= 20` (`"type": "module"`, [backend/package.json](../../backend/package.json)), entrypoint `node src/server.js` ([server.js](../../backend/src/server.js)) | Always-on stateful single Node process running HTTP (`express`, `helmet`, `cors`, `cookie-parser`, `express-rate-limit`) and `Socket.IO` (`transports: ['websocket', 'polling']`, `maxHttpBufferSize: 10000` in [socket.js](../../backend/src/socket.js)). Listens on `HOST` (any valid IP in `production` via [config.js](../../backend/src/config.js), e.g., `0.0.0.0`) and `PORT`. Outbound connections: TCP+TLSv1.2+ (`verifyIdentity: true`, `rejectUnauthorized: true`) to TiDB (`DB_PORT=4000`, `pool connectionLimit: 8`, `maxIdle: 4`, `idleTimeout: 60000`, `timezone: 'Z'` in [db.js](../../backend/src/db.js)) + HTTPS (`443`) to `https://api.resend.com/emails` ([mailer.js](../../backend/src/mailer.js)). |
| **Database Latency Sensitivity** | Immutable deadline/admission constants | [deadline.js](../../backend/src/matchmaking/deadline.js) enforces `3,000 ms` `sqlCall`, `5,000 ms` reservation, and `8,000 ms` operation deadlines; [db-admission.js](../../backend/src/db-admission.js) caps wait times (`authentication: 2/32/250ms`, `foreground: 2/32/250ms`, `background: 2/16/250ms`, `critical-interactive: 1/32/1000ms`, `critical-maintenance: 1/32/1000ms`, `connectionTimeoutMs: 3000`). Earlier Stage 1B WAN measurements from India to Singapore measured `159.42 ms` p50, `273.18 ms` p95, and `443.74–641.73 ms` lock probes. **Staging and production backend compute MUST run in Singapore (`sin` / AWS `ap-southeast-1`)** adjacent to TiDB Cloud Starter so network RTT stays single-digit milliseconds and leaves full headroom under the `3,000 ms` SQL deadline. |
| **Frontend (`chatzy-web`)** | Static React 18 + Vite SPA (`vite build` -> `dist/`), [frontend/package.json](../../frontend/package.json) | Compiles purely static assets (`index.html`, CSS, JS — observed `~314 kB` across `62` modules in Step 1.8). Requires **zero** Node SSR process. `VITE_API_URL` ([frontend/.env.example](../../frontend/.env.example), [useMatchmaking.js](../../frontend/src/matchmaking/useMatchmaking.js)) is embedded at **build time**, so staging and production require separate Vite builds. Uses `fetch(..., { credentials: 'include' })` and `socket.io-client` (`transports: ['polling', 'websocket']`, `withCredentials: true` in [controller.js](../../frontend/src/matchmaking/controller.js)). |
| **Repository Packaging Gap** | Currently absent | No `Dockerfile`, `.dockerignore`, `fly.toml`, `render.yaml`, reverse-proxy config, or `.github/` deployment workflows currently exist in the repository root. |

---

## 3. Recommended Staging Architecture & Hosting Options (Objectives 2, 6, 7, 10)

### Topology Overview

Deploy **frontend + backend behind first-party subdomains under one controlled custom domain** so browser authentication cookies (`chatzy_session`) remain strictly first-party (`SameSite=lax`) while keeping staging completely isolated from both `chatzy-db` (local dev) and `chatzy-step17b-test` (CI/disposable test sandbox):

```text
  Student Test Browser
   ├── HTTPS static assets ───────────► Cloudflare Pages (chatzy-web-staging)
   │                                    Domain: https://app-staging.<domain>
   │                                    Build:  VITE_API_URL=https://api-staging.<domain>
   │
   └── HTTPS REST + WSS Socket.IO ────► Edge Proxy / Cloudflare DNS (HTTPS + WS Upgrade)
        (Credentials / HttpOnly cookie)   │  (Forwarded: Origin, Cookie, Host, X-Forwarded-For)
                                          ▼
                                      Single Always-On Backend Machine (Singapore: sin / ap-southeast-1)
                                      chatzy-api-staging (Fly.io 1x Machine OR Render Starter)
                                      NODE_ENV=production, MATCHMAKING_ENABLED=true, exactly 1 replica
                                          ├── TLSv1.2+ (port 4000, strict CA + hostname) ──► TiDB Cloud Starter: chatzy-staging-db (ap-southeast-1)
                                          └── HTTPS (port 443, 10s timeout) ────────────────► Resend API (staging domain / scoped Sending key)
```

### Minimum-Cost Hosting Matrix (Student-Budget Analysis — Objective 2)

| Layer | Option 1: True Zero-Spend Trial (`$0/mo`) | Option 2: Reliable Always-On Student Staging (**Recommended**) | Key Technical & Commercial Caveats |
|---|---|---|---|
| **Frontend Static Hosting** | **Cloudflare Pages Free (`$0/mo`)** *(also best for prod)* | **Cloudflare Pages Free (`$0/mo`)** | Unlimited static bandwidth, `500` builds/month, `20,000` files max, `25 MiB`/file max; commercial student use permitted. *(Alternative: **Vercel Hobby** is `$0/mo` for non-commercial staging only, hard `100 GB/mo` transfer pause; Pro `$20/seat/mo` if commercialized or exceeded.)* |
| **Backend (`chatzy-api`)** | **Render Free Web Service (`$0/mo`)** | **Fly.io Single Machine (`sin`) (`~$3.69–$4.50/mo` at `512 MB` RAM, or `~$2.19–$2.79/mo` at `256 MB` RAM)** *(note: Fly PAYG requires credit card; eligible personal orgs may offset up to `$5/mo` allowance)* **OR Render Starter (`$7/mo` flat, `0.5` CPU, `512 MB` RAM, Singapore)** | **Render Free** includes `750 hrs/mo` and `5 GB` workspace egress (`$0.15/GB` overage) **but sleeps after `15` min idle (`~1 min` cold start)** — breaking always-on Socket.IO UX unless kept manually warm during tests. **Fly.io `sin`** co-locates in Singapore, never auto-sleeps if configured without autostop, supports explicit `kill_signal`/`kill_timeout` and `strategy = "immediate"`, and APAC egress is `$0.04/GB`. *(Railway Hobby charges `$5/mo` minimum credit against continuous RAM/CPU meters at `$10/GB-mo` + `$20/vCPU-mo` + `$0.05/GB` egress, making 24/7 `512 MB` residency roughly `$5+/mo` without as clean Singapore proximity.)* |
| **Database (`chatzy-staging-db`)** | **TiDB Cloud Starter (`$0/mo`, `$0` spend limit)** | **TiDB Cloud Starter (`$0/mo`, `$0` spend limit for staging; consider spend limit `> $0` before public launch for configurable backups)** | Org free tier shares `25 GiB` row storage (`~5 GiB` per free instance cap), `25 GiB` columnar, `250M RUs/mo` across up to `5` clusters (overage `$0.10/1M RUs`, `$0.20/GiB-mo`). **Backup catch:** `$0` Starter keeps **fixed `1`-day** snapshot only (no PITR); paid Starter configures `1–30` days (default `14`). |
| **Transactional Email** | **Resend Free (`$0/mo`)** | **Resend Free (`$0/mo`)** *(upgrade to Pro `$20/mo` at launch if `> 100` OTPs/day)* | `3,000` emails/month capped strictly at **`100` emails/day** (hard stop at daily cap until midnight UTC), up to `3` verified domains. Sufficient for staging & small campus pilot (`<= 100` OTP requests/day); Pro unlocks `50,000/mo` with no daily cap. |
| **Custom Domain DNS** | `*.pages.dev` + `*.fly.dev` / `*.onrender.com` (`$0/mo`, **browser cookie caveat**) | Custom domain DNS (`~$10–$15/yr` registrar amortized **`~$1/mo`** + Cloudflare DNS `$0/mo`) | **Strongly recommended:** Cross-site domains (`pages.dev` -> `fly.dev`) force `COOKIE_SAMESITE=none`, which browsers increasingly restrict via third-party cookie blocking. `app-staging.<domain>` + `api-staging.<domain>` keep `chatzy_session` first-party (`SameSite=lax`). |

### Estimated Monthly Costs

| Budget Tier | Monthly Software/Cloud Estimate | What You Get & Growth Trigger |
|---|---:|---|
| **Stage A — Zero-Bill Dev/Smoke Only** | **`$0/mo`** | Cloudflare Pages Free + TiDB Starter `$0` + Resend Free + Render Free *(suffers `15m` idle spin-down / `~1m` cold start; ephemeral smoke sessions only)*. |
| **Stage B — Reliable Always-On Staging (Recommended)** | **`~$1–$5.50/mo`** *(or `~$8/mo` on Render Starter flat)* | Cloudflare Pages (`$0`) + TiDB Starter (`$0`) + Resend Free (`$0`) + Fly.io `512 MB` Singapore (`~$3.7–$4.5/mo`, partially/mostly offset if within Fly `$5` org credit) + optional custom domain (`~$1/mo`). Zero spin-down, Singapore low latency, `512 MB` safe RAM headroom (given Step 1.7A's `22.15 MiB` RSS growth at `250` mock users + V8 baseline). |
| **Stage C — Early Public Campus Pilot** | **`~$8–$28+/mo`** | Fly `512 MB`/`1 GB` or Render Starter (`$4–$8.50/mo`) + TiDB Starter paid backup retention (`>$0` spend limit, pay-as-you-go RUs/storage above free tier) + Resend Pro (`$20/mo` triggered immediately once signups exceed **`100` OTPs/day** or `3,000/mo`). |

---

## 4. Environment Separation & Variable Specification (Objectives 3 & 5)

### Required Services & Isolation Matrix

Do **NOT** reuse any secret, database cluster, domain, or UUID between environments:

| Resource / Setting | Local Dev (`backend/.env`) | CI / Disposable Tests | **Staging (`staging`)** | **Production (`prod`)** |
|---|---|---|---|---|
| **Backend URL / Host Binding** | `HOST=127.0.0.1`, `PORT=4000` | Ephemeral loopback (`PORT=0`) | `https://api-staging.<domain>`, `HOST=0.0.0.0` | `https://api.<domain>`, `HOST=0.0.0.0` |
| **Frontend URL (`VITE_API_URL`)** | `http://localhost:4000` | Local test origin | `https://app-staging.<domain>` (`VITE_API_URL=https://api-staging.<domain>`) | `https://app.<domain>` (`VITE_API_URL=https://api.<domain>`) |
| **TiDB Instance & Gateway Prefix** | Protected dev cluster `chatzy-db` *(untouched)* | Disposable `chatzy-step17b-test` *(isolated via `test-db-env.js`)* | **New dedicated `chatzy-staging-db`** (Singapore `ap-southeast-1`, distinct tenant prefix) | **New dedicated `chatzy-prod-db`** (Singapore `ap-southeast-1`, distinct tenant prefix) |
| **Node Env & SSL** | `NODE_ENV=development` | `NODE_ENV=test` / controlled `'production'` subprocesses | `NODE_ENV=production`, `DB_SSL=true` | `NODE_ENV=production`, `DB_SSL=true` |
| **Matchmaking Deployment ID** | Disabled (`MATCHMAKING_ENABLED=false`) | Test UUIDs | Dedicated Staging UUID v4 (`MATCHMAKING_ENABLED=true`) | Dedicated Production UUID v4 (must differ from staging) |
| **Auth / Crypto Secrets** | Local dev secrets (`backend/.env`) | Deterministic test-only secrets | Independent CSPRNG `>= 32`-byte staging `JWT_SECRET`, `OTP_HMAC_KEY`, `MATCHMAKING_CURSOR_SECRET` | Independent CSPRNG `>= 32`-byte prod secrets (zero reuse from dev/staging) |
| **Email (`Resend`)** | `DEV_PRINT_OTP=true` (console only) | Mocked fetch / `DEV_PRINT_OTP` | `DEV_PRINT_OTP=false` (forced), staging `RESEND_API_KEY`, `EMAIL_FROM="chatZy Staging <verify@staging-mail.<domain>>"` | `DEV_PRINT_OTP=false` (forced), prod `RESEND_API_KEY`, `EMAIL_FROM="chatZy <verify@mail.<domain>>"` |
| **Allowed Domains & Admins** | Local test domains, `[]` admins | Synthetic test domains | Restricted QA/operator institutional domain(s); staging admin UUID(s) in `SAFETY_ADMIN_USER_IDS` | Launched student college domains; production moderator UUID(s) |

### Complete Backend & Frontend Variable Reference ([config.js](../../backend/src/config.js), [mailer.js](../../backend/src/mailer.js), [frontend/.env.example](../../frontend/.env.example))

| Variable | Where Set | Required in Staging/Prod? | Exact Constraints & Safe Configuration Notes |
|---|---|---|---|
| `NODE_ENV` | Backend Secret/Env | **Yes (`production`)** | Forces `DB_SSL=true`, `devPrintOtp=false`, enables `trustProxyHops > 0`, enables `Secure` cookies ([session.js](../../backend/src/session.js)). |
| `HOST` | Backend Env | **Yes (`0.0.0.0`)** | Must pass `isIP(host)`. Staging/prod containers bind `0.0.0.0`; non-prod rejects non-`127.0.0.1`. |
| `PORT` | Backend Env | Yes (`4000` or platform port) | Bounded integer `0..65535` (strict decimal digits checked in `config.js`). |
| `TRUST_PROXY_HOPS` | Backend Env | **Yes (exact proxy count, e.g., `1` or `2`)** | Integer `0..10`. Must match actual hops before Express (`1` = Fly/Render edge only; `2` = Cloudflare proxy + PaaS edge) so `express-rate-limit` uses real client IP and cannot be spoofed via `X-Forwarded-For`. |
| `WEB_ORIGINS` | Backend Env | **Yes** | Exact scheme+host CSV (`https://app-staging.<domain>`). No wildcard `*`, no trailing slash. Checked by Express `cors`, state-changing Origin CSRF filter, `socket.js`, and `safety/routes.js`. |
| `COOKIE_SAMESITE` | Backend Env | Yes (`lax` recommended) | `lax`, `strict`, or `none`. Keep `lax` with same-site subdomains (`app-staging` + `api-staging`). (`none` requires HTTPS `NODE_ENV=production` and suffers third-party browser cookie blocking.) |
| `ALLOWED_COLLEGE_DOMAINS` | Backend Env | **Yes** | Lowercase institutional domain CSV without whitespace; normalized by exact domain match in `isAllowedEmail()`. |
| `JWT_SECRET` | **Backend Secret Store** | **Yes (`>= 32` chars)** | CSPRNG secret (`>= 32` chars), strictly distinct from `OTP_HMAC_KEY` and `MATCHMAKING_CURSOR_SECRET`. Signs HS256 `chatzy_session` cookies (`7d` TTL). |
| `OTP_HMAC_KEY` | **Backend Secret Store** | **Yes (`>= 32` chars)** | CSPRNG secret (`>= 32` chars), distinct from `JWT_SECRET` & `MATCHMAKING_CURSOR_SECRET`. Keys `HMAC-SHA256` OTP hashes (`verification_otps`). |
| `MATCHMAKING_CURSOR_SECRET` | **Backend Secret Store** | Strongly recommended (`>= 32` chars) | CSPRNG secret distinct from `JWT_SECRET` and `OTP_HMAC_KEY`; stored non-enumerable in `config` (`config.js`). Required if consistent HMAC cursor verification across restarts for admin report pagination is desired. |
| `MATCHMAKING_ENABLED` | Backend Env | `true` for live staging / rollback toggle `false` | `'true'` or `'false'` (default `'false'`). Acts as instant runtime kill-switch back to Phase 0 `/api/auth` only. |
| `MATCHMAKING_DEPLOYMENT_ID` | Backend Env | **Yes when `MATCHMAKING_ENABLED=true`** | Canonical lowercase UUID v4. Distinct per environment (`staging` != `prod`). Used to scope DB matches and startup recovery queries. |
| `MATCHMAKING_SHUTDOWN_TIMEOUT_MS` | Backend Env | Optional (`5000` default) | Integer `1..60000`. Must satisfy `platform_kill_timeout >= MATCHMAKING_SHUTDOWN_TIMEOUT_MS + 2000` (e.g., `12s` kill timeout for `5000 ms` config). |
| `SAFETY_ADMIN_USER_IDS` | Backend Env | Optional (`[]` default) | Canonical UUID v4 CSV (non-admin/empty returns `403 ADMIN_FORBIDDEN` on `/api/admin/safety/*`). |
| `DB_HOST`, `DB_PORT`, `DB_NAME` | Backend Env | **Yes (`DB_PORT=4000`, `DB_NAME=chatzy`)** | Dedicated staging/prod TiDB Cloud Singapore (`ap-southeast-1`) host (distinct tenant prefix per cluster); `DB_NAME` must be `chatzy`. |
| `DB_USER`, `DB_PASSWORD` | **Backend Secret Store** | **Yes (`<tenant>.stage_app`)** | Must use least-privilege app DML role only — **never** `.root` or `.stage_ddl`. |
| `DB_SSL` | Backend Env | **Yes (`true`)** | Mandatory `'true'` in `production` (`minVersion: 'TLSv1.2'`, `rejectUnauthorized: true`, `verifyIdentity: true`). |
| `RESEND_API_KEY` | **Backend Secret Store** | **Yes for OTP flow** | `Sending access`-scoped Resend key (no whitespace/control bytes). Optional at boot in `config.js`, fails closed with HTTP `503 EMAIL_NOT_CONFIGURED` on `/api/auth/request-otp` if missing/malformed. |
| `EMAIL_FROM` | Backend Env | **Yes for OTP flow** | Verified domain From address (no CR/LF/control chars, not placeholder `@your-verified-domain.com`), SPF/DKIM/DMARC aligned. |
| `DEV_PRINT_OTP` | Backend Env | Explicit `'false'` (enforced anyway) | Forced `false` when `NODE_ENV=production`. Never rely on omitting `NODE_ENV=production`. |
| `VITE_API_URL` | Frontend Build Env (CI/Pages) | **Yes** | Public origin URL of backend (`https://api-staging.<domain>`); baked into Vite static bundle at build time (no trailing slash needed; `controller.js` strips trailing `/`). |

### Credential Storage & Handling Rules (Objective 5)
- **Zero Repo Secrets:** Never commit `.env`, `.cfg`, `.pem` private keys, or API keys. Only `.env.example` stays tracked.
- **Secret Store Only:** Inject `JWT_SECRET`, `OTP_HMAC_KEY`, `MATCHMAKING_CURSOR_SECRET`, `DB_PASSWORD`, and `RESEND_API_KEY` exclusively through provider secret vaults (`fly secrets set` / Render encrypted Secret Env Vars). Keep `.stage_ddl` / `.root` TiDB credentials completely out of the runtime web app container environment.
- **Rotation Policy:** Maintain documented rotation runbooks: rotating `OTP_HMAC_KEY` expires in-flight 10-minute OTPs; rotating `JWT_SECRET` invalidates all active 7-day sessions cleanly; rotating `RESEND_API_KEY` uses create-new -> update secret -> verify -> revoke-old overlap.
- **TiDB Network Allowlisting:** Standard free/shared PaaS tiers (`Fly` dynamic shared IPv4 or `Render` shared outbound pools) rotate egress IPs, whereas locking TiDB IP Access Lists down prevents exposure from leaked DB credentials. On Fly/Render, either add dedicated egress IP / static outbound CIDR ranges to TiDB's firewall (paid add-on) or lock TiDB Access List explicitly to known platform outbound CIDR blocks with least-privilege `.stage_app` DML roles and mandatory TLSv1.2+ identity verification — avoid unrestricted `0.0.0.0/0` where static egress IPs can be budgeted.

---

## 5. Non-Disposable Staging TiDB Migration & Grant Design (Objective 4)

### Why Existing Migration Scripts Cannot Be Used Directly on Staging

All three existing scripts — [bootstrap-phase0.js](../../backend/scripts/bootstrap-phase0.js), [migrate-sessions.js](../../backend/scripts/migrate-sessions.js), and [migrate-matchmaking-safety.js](../../backend/scripts/migrate-matchmaking-safety.js) — explicitly enforce `resolveIsolatedTestDbConfig()` (`CHATZY_DISPOSABLE_TEST_DB=1` + `assertApprovedDisposableTargetProof()`), and `bootstrap-phase0.js` + `migrate-matchmaking-safety.js` abort unless the database has zero pre-existing tables (`requireEmpty: true`). **Do NOT weaken [test-db-env.js](../../backend/src/test-db-env.js)** to force those disposable-only test scripts onto persistent staging/prod clusters.

### Recommended Non-Disposable Migration & Role Architecture

1. **Dedicated Incremental Migration Tooling (Pre-Deploy Blocker to Build Before Staging Launch):**
   - Introduce a clean, separate production-grade migration CLI (e.g., future `backend/scripts/migrate-deploy.js`) independent of `test-db-env.js` that:
     - Requires explicit non-disposable target confirmation + TLS (`minVersion: 'TLSv1.2'`, `rejectUnauthorized: true`, `verifyIdentity: true`), `tidb_txn_mode = 'pessimistic'`, and `DB_NAME === 'chatzy'`.
     - Maintains a tracked `schema_migrations (version VARCHAR(64) PRIMARY KEY, checksum CHAR(64), applied_at BIGINT)` table so initial DDL (`000_phase0` / `001_auth_sessions` / `002_matchmaking_safety`) and future additive `003+` SQL migrations apply cleanly on non-empty databases without touching existing user/session rows.
     - Runs schema parity validation matching [schema.js](../../backend/src/matchmaking/schema.js) (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports` — including `CHARACTER SET ascii COLLATE ascii_bin` UUID PKs/FKs and exact secondary indexes).
   - **Initial Schema Note:** [schema.sql](../../backend/schema.sql) already consolidates all 6 tables idempotently (`CREATE TABLE IF NOT EXISTS ...`) and explicitly instructs non-cascading logical FK checks via repositories; `CREATE DATABASE IF NOT EXISTS chatzy CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;` must initialize the database first.

2. **Two-Account Least-Privilege TiDB Role Separation:**

| Account Identity | Usage Context | Exact Privileges (`chatzy.*` only) | Explicitly Prohibited Privileges |
|---|---|---|---|
| `<tenant>.stage_ddl` | Human/CI release migration step **only** (never present in web app env) | `SELECT`, `SHOW VIEW`, `CREATE`, `ALTER`, `INDEX` on `chatzy.*` (and `INSERT` on `chatzy.schema_migrations` once introduced) | `SUPER`, `GRANT OPTION`, `PROCESS`, `DROP` / `TRUNCATE` in routine deploys, cluster-wide `*.*` writes |
| `<tenant>.stage_app` | Runtime web app (`DB_USER` in `api-staging` secret store) | `SELECT`, `SHOW VIEW` on `chatzy.*` (required by `verifyEnabledSchema()` startup `information_schema` inspection + `SELECT ... LIMIT 0`); `INSERT`, `UPDATE`, `DELETE` scoped solely to `users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports` | **Zero** `CREATE`, `ALTER`, `DROP`, `INDEX`, `TRUNCATE`, `GRANT OPTION`, `REFERENCES`, or administrative grants |

---

## 6. HTTPS, WebSocket/Socket.IO, Reverse Proxy & Health/Lifecycle Requirements (Objectives 6 & 7)

### HTTPS, Proxy Headers, CORS & Socket.IO Verification Checklist

1. **TLS Termination & HSTS:** Enforce external HTTPS-only (`443`) + `wss://` at Cloudflare/Fly/Render edge; backend continues emitting `helmet()` headers (`app.disable('x-powered-by')` in [runtime.js](../../backend/src/matchmaking/runtime.js)).
2. **WebSocket + Polling Compatibility:** Because [controller.js](../../frontend/src/matchmaking/controller.js) connects with `transports: ['polling', 'websocket']` and `withCredentials: true`, and [socket.js](../../backend/src/socket.js) binds `transports: ['websocket', 'polling']`:
   - Reverse proxy MUST support HTTP/1.1 `Upgrade: websocket` and `Connection: upgrade` on `/socket.io/*`.
   - Reverse proxy read/idle timeout MUST be `>= 120s` (exceeding Socket.IO Engine.IO ping cycle) and must NOT buffer streaming responses or strip `Origin` / `Cookie` / `Sec-WebSocket-*` headers.
3. **Strict Origin & CSRF Protection:** `WEB_ORIGINS` must list exact scheme+host origins (no wildcard `*`). [runtime.js](../../backend/src/matchmaking/runtime.js), [socket.js](../../backend/src/socket.js), and [safety/routes.js](../../backend/src/safety/routes.js) reject non-matching browser `Origin` headers with `403`.
4. **Verified `TRUST_PROXY_HOPS`:** Must equal exact trusted proxy hop count before Express (`1` if Fly/Render edge connects directly to Node; `2` if Cloudflare proxy sits in front of Fly/Render edge). **If Cloudflare proxy is enabled in front of PaaS**, configure origin firewall/Authenticated Origin Pulls so attackers cannot bypass Cloudflare directly to `api-staging` origin and spoof `X-Forwarded-For` against `/api/auth/request-otp` (`5/15m`), `/verify-otp` (`20/15m`), or `/api` (`150/15m`) rate limits.

### Health Checks, Graceful Shutdown & Restart Recovery (`server-lifecycle.js` & `runtime.js`)

| Lifecycle Mechanism | Verified Code Behavior | Required Infrastructure / Proxy Setting |
|---|---|---|
| **Health Endpoint (`GET /api/health`)** | Registered before draining middleware ([runtime.js](../../backend/src/matchmaking/runtime.js)): returns HTTP `200` `{ ok: true, service: 'chatzy-api' }` (disabled) or `{ ok: true, service: 'chatzy-api', availability }` (`READY`, `RECOVERING`, `DRAINING`). HTTP `503` `{ error: 'Server shutting down' }` applies to all other HTTP routes once draining starts. | Configure PaaS HTTP probe against `GET /api/health`; **important:** because `/api/health` intentionally returns HTTP `200` with `availability: "DRAINING"` during shutdown, readiness checks verifying cutover should assert JSON `ok === true && availability === 'READY'` rather than HTTP status `200` alone. |
| **Graceful Shutdown & Watchdog** | [server-lifecycle.js](../../backend/src/server-lifecycle.js) catches `SIGTERM`/`SIGINT` once (`signalPromise`), runs `runtime.shutdown({ timeoutMs })` (default `5,000 ms`), and arms an unref'd watchdog at `defaultShutdownTimeoutMs + 2000` (`7,000 ms`), triggering `onForceExitTimeout()` (`httpServer.closeAllConnections()` + `25 ms` `process.exit(1)`) if drain hangs. | Platform grace timeout (`kill_timeout` on Fly / stop grace on Render) **MUST exceed `MATCHMAKING_SHUTDOWN_TIMEOUT_MS + 2000`** — set e.g. **`kill_timeout = "12s"`** for default `5,000 ms` config so active DB transactions finish cleanly before any platform `SIGKILL`. |
| **Startup Epoch Recovery** | When `MATCHMAKING_ENABLED=true`, boot verifies all 6 schema tables (`critical-maintenance` lane -> fatal exit `1` if missing), sets `availability = 'RECOVERING'`, settles interrupted prior-epoch `matches` up to `recoveryBatchLimit: 100` x `maxRecoveryBatches: 20` (**max `2,000` rows per restart**), then transitions `READY` (`runtime.js`). | Use **single-instance replace (`strategy = "immediate"` / stop-old-then-start-new)** on deploy! Never allow two replicas to overlap with the same `MATCHMAKING_DEPLOYMENT_ID` during rolling restarts (see Section 8). |

---

## 7. Automated Database Backup, Recovery & Deployment Rollback Plans (Objectives 8 & 9)

### Backup & Disaster Recovery Strategy (Objective 8)

- **TiDB Cloud Starter Baseline Limits:**
  - At **`$0` spending limit (Free Starter)**, TiDB Cloud performs **only 1 fixed daily snapshot at a random time with `1`-day retention and NO Point-in-Time Recovery (PITR)** (`RPO <= 24h`).
  - Increasing spending limit `> $0` unlocks configurable Starter daily snapshot retention (`1–30` days, default `14` days; still snapshot-only, no PITR; PITR requires Dedicated/Essential tiers).
  - Starter cluster restores always spin up a **new cluster** rather than restoring in place.
- **Required Staging/Pre-Launch Supplement:**
  1. Schedule an isolated encrypted daily `mysqldump --single-transaction --routines=false` job over strict TLS using a read-only backup account (`SELECT`, `SHOW VIEW` on `chatzy.*`), exporting compressed encrypted dumps to private object storage (e.g., Cloudflare R2 free `10 GB` storage) with `14`-day retention.
  2. Before promoting from staging to public launch, perform one real staging snapshot restore drill into a fresh temporary cluster and verify table checksums / row counts + app boot connectivity.
  3. Add scheduled database retention cleanup for expired rows on `verification_otps` (`idx_verification_expiry`), expired/revoked `auth_sessions` (`idx_auth_sessions_expiry`), and aged ended `matches` (`idx_matches_retention`) before unbounded table growth hits the `~5 GiB` Starter per-instance free ceiling.

### Deployment Rollback Procedure (Objective 9)

**Prerequisite Rule (Expand-and-Contract):** All DB migrations applied to staging/production MUST be strictly **additive and backward-compatible** with the immediately preceding `N-1` app release (never drop or rename live columns/indexes in the same deployment as code changes).

1. **Instant Safety Kill-Switch (`< 30s`, Zero Code Change):**
   - If matchmaking or safety routes misbehave under staging load while auth/health remain healthy, set `MATCHMAKING_ENABLED=false` in the backend secret/env store and restart the single instance -> reverts cleanly to Phase 0 REST auth + `authenticated` socket without altering schema or losing `users`/`auth_sessions`.
2. **Backend Rollback (Compute):**
   - Trigger on unexpected `5xx` spikes, crash-loops, `/api/health` failing `READY` after boot, or WebSocket disconnect storms:
   - Re-deploy/promote the prior known-good immutable container image tag/release (`fly releases rollback` / Render Deploy History -> Rollback) using single-instance stop-then-start replacement.
   - Verify startup completes schema check + prior-epoch recovery (`availability === "READY"`), zero stuck `WRITE_OUTCOME_UNKNOWN` errors, and normal login/socket handshake.
3. **Frontend Rollback (Static CDN):**
   - In Cloudflare Pages, promote/rollback to the immediately preceding successful deployment preview (`1`-click instant atomic pointer switch for `app-staging.<domain>`). Confirm `VITE_API_URL` matches backend version.
4. **Database Failure Rollback:**
   - Because DDL in TiDB is not transactionally rolled back automatically and additive migrations stay `N-1` compatible, **do NOT run hasty `DROP TABLE`/`DROP COLUMN` rollback scripts against live data**. If a schema/data incident corrupts state, stop backend traffic (`scale 0` / maintenance mode), provision a restored snapshot cluster from TiDB Backup + recent logical dump into a replacement instance, update `DB_HOST`/`DB_USER`/`DB_PASSWORD` secrets cleanly, and restart single instance.

---

## 8. Single-Instance Limitations & Scaling Boundaries (Objective 10)

**Architectural Reality:** chatZy Phase 1 is intentionally engineered as a **strictly single-process stateful backend**. Do **NOT** scale horizontally (`> 1` backend instance/worker) or enable multi-node zero-downtime rolling overlaps without first re-architecting cross-node coordination (Redis + distributed pub/sub + distributed locks + distributed Socket.IO adapter):

| Subsystem | Verified Single-Process / Capacity Bound | What Breaks If `> 1` Concurrent Instance Runs |
|---|---|---|
| **Epoch Recovery & Queue Split** | [runtime.js](../../backend/src/matchmaking/runtime.js) generates one per-process `serverEpoch` UUID; [policy.js](../../backend/src/matchmaking/policy.js) holds local memory queue (`capacity: 1000`, `onlineAccounts: 2000`, `connections: 4000`, `connectionsPerAccount: 4`, `retainedAccounts: 5000`, `reservationWorkers: 4`, `commands: 16`, `searchMs: 120000`, `offlineMs: 300000`). | Waiting students on Instance A cannot match with students on Instance B; worse, Instance B starting with `MATCHMAKING_ENABLED=true` against the same `MATCHMAKING_DEPLOYMENT_ID` runs prior-epoch startup recovery (`idx_matches_recovery`) and **cancels live active matches still running on Instance A**! |
| **Socket.IO Polling->WS Sticky Sessions** | Client begins on HTTP `polling` before upgrading to `websocket` ([controller.js](../../frontend/src/matchmaking/controller.js)). | Without sticky sessions + Socket.IO Redis adapter, HTTP `polling` requests and WS upgrades hit different nodes and fail `Session ID unknown`. |
| **Session Fence & Logout Push** | [session.js](../../backend/src/session.js) uses process-local `EventEmitter` (`sessionEvents`); `SessionFences` caps at `1,000` sessions / `4,096` contexts (returning `503` if exceeded). | `POST /api/auth/logout` on Node A fails to push real-time disconnect to open sockets on Node B. |
| **Rate Limits & Safety Ledgers** | `express-rate-limit` (`/api`: `150/15m`, `/request-otp`: `5/15m`, `/verify-otp`: `20/15m`), `RequestLedger` (`20,000` entries), `GatewayRates`/`SafetyService` (`5,000` actors) use in-memory maps/stores. | Per-IP and per-account abuse limits dilute `1/N` across replicas; idempotent `operationId`/`creation_key` in-memory dedup diverges. |
| **DB Pool Multiplication** | [db.js](../../backend/src/db.js) uses `connectionLimit: 8` aligned 1:1 with [db-admission.js](../../backend/src/db-admission.js) lanes (`2/2/2/1/1` = `8` max slots). | `N` instances multiply total idle/active DB connections by `8x` without cross-node admission awareness. |
| **Live Throughput Verification Bound** | Live TiDB Stage 6 verified **up to `10` paced synthetic students** (`<= 10/s`, `2` concurrent writers), whereas Step 1.7A's `250`-client benchmark ran only against mocked offline DB (`22.15 MiB` peak RSS growth). | Real-world Singapore co-located concurrency above small pilots (`10–50+` simultaneous live matchmakers against TiDB Starter RU limits) has **not** yet been benchmarked live. |

---

## 9. Deployment Sequence, Security Checklist & Outstanding Blockers

### Recommended Staging Deployment Sequence (Once Blockers Are Resolved)

1. **Resolve Code & Packaging Blockers (Offline Prep):** Add root `.dockerignore`, Node `20` `Dockerfile`, single-instance PaaS config (`fly.toml` in `sin` with `kill_timeout = "12s"`, `strategy = "immediate"`), and dedicated non-disposable `migrate-deploy.js` (keeping `test-db-env.js` disposable-only!).
2. **Provision Staging Database (`chatzy-staging-db`):** Create dedicated TiDB Cloud Starter instance in `ap-southeast-1` (`$0` limit initially), create `chatzy` database (`utf8mb4_bin`), provision separated `.stage_ddl` and `.stage_app` accounts, configure IP Access List rules.
3. **Run Controlled Staging Schema Migration:** Execute the new non-disposable migration script once using `.stage_ddl` over strict TLS; verify all 6 tables + indexes match [schema.js](../../backend/src/matchmaking/schema.js); retire `.stage_ddl` credentials from compute env.
4. **Configure DNS & Email (`Resend`):** Point `app-staging.<domain>` (Cloudflare Pages) and `api-staging.<domain>` (Fly/Render edge); verify `staging-mail.<domain>` SPF/DKIM/DMARC in Resend and generate `Sending access` API key.
5. **Provision Backend & Inject Secrets:** Deploy `chatzy-api-staging` container image to Singapore (`MATCHMAKING_ENABLED=false` first or controlled smoke, `NODE_ENV=production`, `DB_SSL=true`, `TRUST_PROXY_HOPS` verified, `WEB_ORIGINS=https://app-staging.<domain>`, unique staging secrets). Confirm `GET /api/health` returns `200` cleanly.
6. **Build & Deploy Frontend (`chatzy-web-staging`):** Build Vite bundle with `VITE_API_URL=https://api-staging.<domain>` on Cloudflare Pages (`app-staging.<domain>`).
7. **Live Staging Verification Gates (Ordered):**
   - Enable `MATCHMAKING_ENABLED=true` with staging UUID `MATCHMAKING_DEPLOYMENT_ID`; confirm startup schema check passes and `/api/health` reports `availability: "READY"`.
   - Execute [STEP1.9-EMAIL-READINESS-REPORT.md](STEP1.9-EMAIL-READINESS-REPORT.md) Section 6 bounded OTP email test against 1–2 controlled institutional inboxes (`DEV_PRINT_OTP=false` confirmed in logs, zero secret leakage).
   - Verify end-to-end UI flow over HTTPS + `wss://` Socket.IO (`POLLING -> WS` upgrade, `HttpOnly; Secure; SameSite=lax` cookie persistence, two-tab ownership/matchmaking, cancel/leave, logout instant socket disconnect, `POST /api/admin/safety` auth boundaries).
   - Run controlled Singapore-to-Singapore latency & `SIGTERM` graceful-drain test matching `kill_timeout > 7s`.

### Pre-Deploy Security Checklist

- [ ] Separate TiDB cluster (`chatzy-staging-db`), distinct tenant prefix, distinct secrets (`JWT_SECRET`, `OTP_HMAC_KEY`, `MATCHMAKING_CURSOR_SECRET`, `MATCHMAKING_DEPLOYMENT_ID`) from dev, CI, and future prod.
- [ ] `NODE_ENV=production`, `DB_SSL=true` (`TLSv1.2+`, `verifyIdentity: true`), `DEV_PRINT_OTP=false`.
- [ ] App uses least-privilege `.stage_app` DML role only (`SELECT`/`SHOW VIEW` + `INSERT`/`UPDATE`/`DELETE` on the 6 tables; zero DDL/admin grants).
- [ ] TiDB IP Access List restricted as tightly as compute static/CIDR egress permits (never leave open casually if dedicated egress is used).
- [ ] Exact `WEB_ORIGINS` (`https://app-staging.<domain>`, zero wildcard), first-party subdomain cookie (`COOKIE_SAMESITE=lax`, `Secure`, `HttpOnly`), and verified `TRUST_PROXY_HOPS` with origin-bypass blocked.
- [ ] `ALLOWED_COLLEGE_DOMAINS` restricted to staging operator/QA test institutional domains until public launch; `SAFETY_ADMIN_USER_IDS` scoped only to staging admin UUIDs.
- [ ] Platform deploy configured strictly as **single machine / stop-then-start replacement** with `kill_timeout >= 12s`.

### Outstanding Blockers

| ID | Blocker | Severity | Required Action Before Staging Deploy |
|---|---|---|---|
| **B1** | **No non-disposable DB migration CLI/tracker** | **Blocking** | Build an explicit non-disposable incremental migration script (`schema_migrations` tracking + `schema.js` parity verify) without modifying `test-db-env.js` disposable guards. |
| **B2** | **No container / platform deployment manifests** | **Blocking** | Create Node `20` `Dockerfile`, `.dockerignore`, single-instance PaaS spec (`fly.toml`/`render.yaml` with `sin` region, `strategy = "immediate"`, `kill_timeout >= 12s`), and Pages build config. |
| **B3** | **Unprovisioned cloud infrastructure & secrets** | **Blocking** | Provision `chatzy-staging-db` + `.stage_ddl`/`.stage_app` roles, custom domain subdomains (`app-staging`/`api-staging`), Resend verified domain + `RESEND_API_KEY` + `EMAIL_FROM`, and Singapore compute app. |
| **B4** | **Unverified live wired `server.js` + real Resend cutover** | **Blocking (pre-open-staging)** | Once B1–B3 are ready, execute live smoke tests for `server.js` (`MATCHMAKING_ENABLED=true`) against staging TiDB and real institutional inbox delivery (`Step 1.8` & `Step 1.9` carried warnings). |
| **B5** | **Operational pre-launch items (outside Phase 1 staging baseline)** | **Launch Warning** | Scheduled expired OTP/session/match retention purge, encrypted logical `mysqldump` backup automation + monthly restore test, Admin Moderation UI (`safety/routes.js` has backend APIs only), `> 10`-user Singapore co-located load benchmark, and Redis clustering if future scale exceeds single-instance limits (`1,000` queue / `2,000` accounts). |
