# chatZy — Step 1.21 Staging Infrastructure Readiness Review

**Date:** `2026-12-22`  
**Branch:** `feature/phase1-step1.6`  
**Review Type:** Strictly Read-Only Infrastructure, Security, Governance & Cost Readiness Assessment  
**Upstream Baselines:** [STEP1.10](./STEP1.10-STAGING-INFRASTRUCTURE-READINESS-REPORT.md), [STEP1.11](./STEP1.11-DATABASE-MIGRATION-TOOLING-REPORT.md), [STEP1.16](./STEP1.16-INDEPENDENT-STAGES1-2-AUDIT-REPORT.md), [STEP1.18](./STEP1.18-INDEPENDENT-DOCKER-AUDIT-REPORT.md), [STEP1.20F](./STEP1.20F-INDEPENDENT-LOCK-AUDIT-REPORT.md) (`STEP1.20F_AUDIT_PASS_WITH_WARNINGS`)  

> [!IMPORTANT]
> **Read-Only Guarantee & Non-Assumption Rule:** Zero Fly CLI commands, zero cloud provisioning actions, zero TiDB connections/migrations, zero email dispatches, zero DNS changes, zero `.env` reads/edits, and zero Git commits/pushes were performed. No provider resource (Fly.io app/Machine, staging TiDB cluster, Cloudflare Pages project, Resend domain, custom domain, or GitHub Environment rule) is assumed to exist live today.

---

## Executive Summary

- **Proposed Architecture Code Readiness:** **Sound for single-instance staging.** All repo-side packaging blockers identified in Step 1.10 (`B1`, `B2`) now exist in the repository (`staging-migrator.js`, `Dockerfile`, `.dockerignore`, `fly.toml`, `deploy-fly-single.mjs`, `deploy-backend-single.yml`, `wrangler.toml`, `public/_headers`, `vite.config.js`, `/api/ready`).
- **Final Verdict:** **`STEP1.21_READY_WITH_WARNINGS`** — Repository artifacts are ready for controlled staging rollout prerequisites, **subject to** completing external provisioning/RBAC setup, live Docker container verification (`Audit C`), first live `flyctl` Machine schema inspection (`F-20F-5`), Fly.io `$5` billing cliff verification, and post-deploy smoke checks.

---

## 1. Architecture Assessment

The proposed six-part staging architecture fits chatZy's Phase 1 runtime constraints cleanly:

| Component | Architectural Role | Why Codebase Requires This Exact Choice | Current Status |
|---|---|---|---|
| **1. Cloudflare Pages (`chatzy-web`)** | Static SPA CDN (`dist/`) | `vite build` outputs static React assets with build-time `VITE_API_URL` and edge `dist/_headers` CSP/caching rules. No SSR compute required. | Configured in repo; Pages project unprovisioned externally |
| **2. Fly.io Single Machine (`chatzy-api-staging`, `sin`)** | Always-on Node 22 backend | Matchmaking queue, `serverEpoch` startup recovery, `SessionFences`, `RequestLedger`, Socket.IO state, and `express-rate-limit` are strictly **process-local**. Singapore (`sin`) keeps RTT low enough for `3,000 ms` SQL / `5,000 ms` reservation / `8,000 ms` operation deadlines (`deadline.js`). | Configured in repo (`fly.toml`, `Dockerfile`, `deploy-fly-single.mjs`); Fly app/Machine unprovisioned |
| **3. Separate TiDB Cloud Starter Staging DB** | Dedicated `chatzy` cluster (`ap-southeast-1`) | Avoids contaminating dev `chatzy-db` or disposable `chatzy-step17b-test`; satisfies `pessimistic` mode + `ascii_bin` UUID PKs/FKs + `connectionLimit: 8` admission matching. | Migration CLI ready (`db:migrate:staging`); staging cluster unprovisioned |
| **4. Resend** | HTTPS OTP mailer (`api.resend.com`) | `mailer.js` enforces production `devPrintOtp = false`, header/placeholder checks, `10s` timeout, and sanitized `503` rollback on failure. | Integrated in code; verified domain & key unprovisioned |
| **5. Same-Site Subdomains (`app-staging.<domain>`, `api-staging.<domain>`)** | First-party origin boundary | Browser cookies (`chatzy_session`) default to `COOKIE_SAMESITE=lax`, `HttpOnly`, `Secure` (host-only, no `Domain` attribute). Same eTLD+1 subdomains avoid cross-site Public Suffix List (`*.pages.dev` <-> `*.fly.dev`) third-party cookie rejection. | Custom domain & DNS records unprovisioned |
| **6. GitHub Actions (`deploy-backend-single.yml`)** | Serialized deploy orchestrator | Enforces workflow-level mutual exclusion (`cancel-in-progress: false`) across ephemeral CI runners, preventing concurrent stop-before-start overlap while `os.tmpdir()` locks remain host-local. | Workflow YAML in repo; GitHub `staging` Environment RBAC & secrets unconfigured |

### Key Architecture Boundaries
- **Strictly Single-Instance Only:** As established in [`STEP1.10` Section 8](./STEP1.10-STAGING-INFRASTRUCTURE-READINESS-REPORT.md#L201-L208), scaling beyond `1` Fly Machine with matchmaking enabled (`MATCHMAKING_ENABLED=true`) splits local queues/sessions/rate-limits and causes a booting second Machine's epoch recovery to cancel live matches on the first Machine.
- **Keep `MATCHMAKING_ENABLED=false` Initially on First Boot (Recommended Rollout Guard):** Deploy container + verify `/api/ready` (`200 DISABLED`), DNS, TLS, cookies, and Resend OTP delivery before enabling `MATCHMAKING_ENABLED=true` with a unique staging UUIDv4 `MATCHMAKING_DEPLOYMENT_ID`.

---

## 2. Provider-by-Provider Readiness (`Reviews A–F`)

### Review A — Fly.io Readiness

Inspected [`backend/fly.toml`](../../backend/fly.toml), [`backend/Dockerfile`](../../backend/Dockerfile), [`backend/.dockerignore`](../../backend/.dockerignore), [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs), [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml), [`backend/src/config.js`](../../backend/src/config.js), [`backend/src/server-lifecycle.js`](../../backend/src/server-lifecycle.js), and [`STEP1.20F`](./STEP1.20F-INDEPENDENT-LOCK-AUDIT-REPORT.md).

| Area | Verified Configuration | Readiness & Gaps |
|---|---|---|
| **App Naming & Region** | `app = "chatzy-api-staging"`, `primary_region = "sin"` (`fly.toml`). Matches staging Singapore co-location with TiDB `ap-southeast-1`. | Ready in repo; Fly app name must be available and created explicitly via Fly org/dashboard. |
| **One-Machine Invariant** | `[http_service]` `auto_stop_machines = "off"`, `auto_start_machines = false`, `min_machines_running = 1`, `processes = ["app"]`; `[deploy] strategy = "immediate"`, `wait_timeout = "5m"`. `deploy-fly-single.mjs` inspects Machines, rejects `> 1` or unexpected regions/process groups, stops old Machine, confirms stopped + `/api/health` unreachable (`non-200`/timeout), then updates/creates single Machine and verifies image digest + `fly.toml` parity. | Ready in repo; **external gap**: direct manual `fly deploy` outside `deploy-fly-single.mjs` can still bypass orchestrator protections. |
| **Health & Readiness Probes** | **Fly proxy check (`fly.toml`):** `GET /api/ready`, `grace_period = "15s"`, `interval = "15s"`, `timeout = "5s"`. **Docker `HEALTHCHECK` (`Dockerfile:31-32`):** exec-form `node -e` `fetch('http://127.0.0.1:' + (process.env.PORT \|\| 8080) + '/api/ready', { signal: AbortSignal.timeout(4000) })`. | `/api/ready` returns `200` only when `DISABLED` or `READY` (`RECOVERING`, `STARTING`, `DRAINING`, `CLOSED`, startup failure all return `503`), performs zero DB queries, sits before `/api` rate limits (`runtime.js`), and emits `Connection: close` when draining. |
| **CPU, Memory & Concurrency** | `[[vm]] size = "shared-cpu-1x"`, `memory = "512mb"`; `[http_service.concurrency]` `type = "connections"`, `soft_limit = 2000`, `hard_limit = 4000`. | Fits Node baseline + Step 1.7A `250`-mock-client RSS benchmark (`22.15 MiB` growth). Note **$5 Fly Free plan cliff** under Review G when running `512mb` 24/7 in `sin`. |
| **SIGTERM & Shutdown Timing** | `Dockerfile` uses `tini` (`ENTRYPOINT ["/sbin/tini", "--"]`, `CMD ["node", "src/server.js"]`, `USER node`). `fly.toml` sets `kill_signal = "SIGTERM"`, `kill_timeout = "15s"`. `server-lifecycle.js` arms watchdog force exit at `MATCHMAKING_SHUTDOWN_TIMEOUT_MS + 2000` (`5000 + 2000 = 7000 ms`), leaving an `8s` buffer below Fly's `15s` `SIGKILL`. | Ready in code/config; **runtime container signal behavior untested locally** (`Audit C` blocked by absence of local Docker/Podman). |
| **Non-Secret Env (`fly.toml`)** | Sets `NODE_ENV="production"`, `HOST="0.0.0.0"`, `PORT="8080"`, `DEV_PRINT_OTP="false"`, `DB_PORT="4000"`, `DB_NAME="chatzy"`, `DB_SSL="true"`, `TRUST_PROXY_HOPS="1"`, `COOKIE_SAMESITE="lax"`, `MATCHMAKING_ENABLED="false"`, `MATCHMAKING_SHUTDOWN_TIMEOUT_MS="5000"`. | **Critical Proxy Caveat:** `TRUST_PROXY_HOPS="1"` assumes **direct DNS-only traffic to Fly Proxy**. If Cloudflare Proxy (orange cloud) sits in front of `api-staging.<domain>`, `TRUST_PROXY_HOPS` **MUST** be raised to `"2"` and direct origin bypass blocked. |
| **Required Fly Secrets (`fly secrets set`)** | `JWT_SECRET`, `OTP_HMAC_KEY`, `MATCHMAKING_CURSOR_SECRET` (all `>= 32` chars, strictly distinct), `WEB_ORIGINS`, `ALLOWED_COLLEGE_DOMAINS`, `DB_HOST`, `DB_USER`, `DB_PASSWORD`, `RESEND_API_KEY`, `EMAIL_FROM`, `MATCHMAKING_DEPLOYMENT_ID` (UUIDv4, required once `MATCHMAKING_ENABLED="true"`), optional `SAFETY_ADMIN_USER_IDS` (UUIDv4 CSV). | Keep `DB_USER` strictly `.stage_app` (never `.root` or `.stage_ddl`). `.env` & staging migrator modules are excluded via `.dockerignore`, selective `COPY`, `Dockerfile` `rm -f`, and `CHATZY_DISABLE_DOTENV=1`. |

#### Step 1.20F Warnings Carried Into Fly.io Review A
1. **Subprocess Termination (`F-20F-3`):** On `SIGINT`/`SIGTERM` abort, `defaultRunCommandAsync()` forwards `child.kill('SIGTERM')` and waits on child `'close'` before releasing `deploy.lock`. However, there is **no bounded `SIGKILL` escalation timer** if a wedged `flyctl` subprocess ignores `SIGTERM`, which would delay exit past workflow/CLI expectations (`check` after pre-boot probes also awaits the immediately next `assertNotInterrupted()` inside `execFly`).
2. **Manual Lock Recovery Contention (`F-20F-1`):** `SIGKILL` during the narrow `.op-recover.lock` recovery window (`deploy-fly-single.mjs:1112-1168`) fails closed safely (`DEPLOY_LOCK_BREAK_CONTENTION`) and requires manual inspection/cleanup on that runner host.
3. **Host Filesystem Identity & Lock Scope (`F-20F-4`):** Non-Linux hosts (`win32`/`darwin`) lack Linux `boot_id`/`pidns`, so two separate VMs sharing identical `os.hostname()` on shared SMB storage with a shared `--lock-dir` evaluate `verifiedSameLocalOs = true`. Default `os.tmpdir()` locking is strictly **single-host**; it does **not** lock across GitHub-hosted runners and operator laptops.
4. **Live Provider Parity (`F-20F-5`):** Fly Machine JSON Go `omitempty` handling (`min_machines_running`, `autostop: "off"`, `ports[]`, `stop_config.timeout`) and `fly deploy` stdout digest parsing are verified against mocked structures/specs only until the first live `flyctl` inspection on `chatzy-api-staging`.

---

### Review B — TiDB Staging Readiness

Inspected [`backend/src/staging-migration-env.js`](../../backend/src/staging-migration-env.js), [`backend/src/staging-migration-sql.js`](../../backend/src/staging-migration-sql.js), [`backend/src/staging-migrator.js`](../../backend/src/staging-migrator.js), [`backend/scripts/migrate-staging.js`](../../backend/scripts/migrate-staging.js), [`backend/src/db.js`](../../backend/src/db.js), [`backend/src/config.js`](../../backend/src/config.js), [`backend/schema.sql`](../../backend/schema.sql), and [`STEP1.11`](./STEP1.11-DATABASE-MIGRATION-TOOLING-REPORT.md).

| Area | Verified Implementation | Readiness & Requirements |
|---|---|---|
| **Target & Disposable Isolation** | `resolveStagingMigrationConfig()` + `assertApprovedStagingTargetProof()` enforce `CHATZY_MIGRATION_TARGET_ENV=staging` (rejects `prod`/`production`), `CHATZY_MIGRATION_CONFIRM_HOST`, `CHATZY_MIGRATION_TENANT_PREFIX`, `NAME=chatzy`, `SSL=true`, and reject `.root`, disposable account names (`stage1_*`, `*disposable*`, `*step17*`, `sandbox`, `smoke_test`), runtime app account names (`app`, `runtime`, `web`, `api`, `*_dml`, `*_ro`), in-repo or `.env*` config files, and any host/prefix/credential overlap with `backend/.env` (`chatzy-db`) or disposable env vars/files. | **Fail-closed isolation verified.** Out-of-repo credential file (`CHATZY_STAGING_MIGRATION_ENV_FILE`) recommended over inline env vars. *(Note: operator must pass disposable env files explicitly via config or avoid prefix reuse.)* |
| **Database Pre-Creation Gap** | `staging-migrator.js` connects directly to `database: 'chatzy'` (`DB_NAME='chatzy'`), while `staging-migration-sql.js` `FORBIDDEN_SQL_PATTERN` blocks `CREATE DATABASE` / `CREATE SCHEMA` / `USE`. | **Prerequisite:** Create `CREATE DATABASE IF NOT EXISTS chatzy CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;` once during staging TiDB provisioning before running `db:migrate:staging`. |
| **Separated Least-Privilege Accounts** | **1. Staging Migration DDL User (`<tenant>.staging_ddl`):** `SELECT`, `SHOW VIEW`, `CREATE`, `ALTER`, `INDEX` on `chatzy.*`; `INSERT`, `UPDATE`, `DELETE` on `chatzy.schema_migrations` and `chatzy.schema_migration_lock` (evaluated strictly by `evaluateMigrationGrants()`, forbidding `*.*` global privs, `GRANT OPTION`, `SUPER`, `SHUTDOWN`).<br>**2. Staging Runtime App User (`<tenant>.stage_app`):** `SELECT`, `SHOW VIEW` on `chatzy.*` (needed for startup `information_schema` inspection in `verifyEnabledSchema()` and `LIMIT 0` checks); `INSERT`, `UPDATE`, `DELETE` scoped solely to `users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`. | Runtime container **must never** possess `.root` or `.staging_ddl` credentials; `.staging_ddl` **must never** be placed in Fly runtime secrets. |
| **TLS & TiDB Session Requirements** | App `config.js` (`production` `DB_SSL=true`) and `staging-migrator.js` both enforce `{ minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true }`. Migrator further validates stream `encrypted && authorized`, `DATABASE() === 'chatzy'`, TiDB engine string, `tidb_txn_mode === 'pessimistic'`, and `ascii_bin` collation. | Ready; TiDB Cloud Starter defaults (`ap-southeast-1`, TLSv1.2+/v1.3, pessimistic txns) align with prior live disposable validation (`Stages 1B–6`). |
| **Pool & Admission Alignment** | `db.js` configures `connectionLimit: 8`, `maxIdle: 4`, `idleTimeout: 60000`, `waitForConnections: true`, `enableKeepAlive: true`, `timezone: 'Z'`, aligned `1:1` with `DatabaseAdmission`'s `8` max slots across `5` lanes (`2/2/2/1/1`). | Safe for single Fly Machine (`<= 8` connections well under TiDB Starter's `400` free concurrent connection ceiling). |
| **Migration Mechanics & Prerequisites** | Migrations `000_phase0_core.sql`, `001_auth_sessions.sql`, `002_matchmaking_safety.sql` apply idempotently under dual TiDB `GET_LOCK('chatzy:staging:schema_migrations', 1)` + persistent `schema_migration_lock` lease (`15m` TTL) with per-statement progress and LF-normalized SHA-256 checksums (`schema_migrations`). Supports `--dry-run`, `--verify-only`, `--reconcile-version=NNN`. | **Live caveat:** `GET_LOCK` + `schema_migration_lock` have passed offline unit tests (`867/867`) but await their first live staging TiDB execution (`Step 1.11` warning); future `003+` schema changes must update `schema.js`/`database-preflight.js` in tandem. |
| **Backup & Recovery Assumptions** | `$0`-spend TiDB Cloud Starter retains **only 1 daily fixed snapshot (`24h` RPO)**, **zero PITR**, and restores only by creating a **new cluster** (not in-place). Paid Starter (`>$0`) unlocks `1–30` day snapshots (default `14`), still without PITR. | Run scheduled external TLS `mysqldump --single-transaction` backups + expired-row purge jobs before accumulating persistent staging/launch data (`~5 GiB` free cap). |

---

### Review C — Cloudflare Pages Readiness

Inspected [`frontend/wrangler.toml`](../../frontend/wrangler.toml), [`frontend/public/_headers`](../../frontend/public/_headers), [`frontend/src/build-config.js`](../../frontend/src/build-config.js), [`frontend/src/prod-origin.js`](../../frontend/src/prod-origin.js), [`frontend/vite.config.js`](../../frontend/vite.config.js), [`frontend/src/App.jsx`](../../frontend/src/App.jsx), [`frontend/src/matchmaking/controller.js`](../../frontend/src/matchmaking/controller.js), [`frontend/index.html`](../../frontend/index.html), and [`STEP1.16`](./STEP1.16-INDEPENDENT-STAGES1-2-AUDIT-REPORT.md).

| Area | Verified Implementation | Readiness & Remaining Live Tests |
|---|---|---|
| **Build & Output Config** | `wrangler.toml`: `name = "chatzy-web"`, `compatibility_date = "2026-12-21"`, `pages_build_output_dir = "./dist"`. Root directory for Pages build = `frontend`, build command = `npm ci && npm run build` (or `npm --prefix frontend run build`), build env var **`VITE_API_URL=https://api-staging.<domain>`** required per environment (Preview vs Production). | Fails closed at Vite config time (`VITE_API_URL_MISSING`, `VITE_API_URL_HTTPS_REQUIRED`, `VITE_API_URL_LOCALHOST`, `VITE_API_URL_NOT_ORIGIN`, `VITE_API_URL_MALFORMED`), strips trailing dots (`https://localhost.` rejected as of Step 1.17), and removes `localhost:4000` dead code via `__CHATZY_PROD_API_URL__`. *(Note `STEP1.16`: IPv6 `[::]` and IPv4-mapped `[::ffff:127.0.0.1]` URL edge inputs rely on HTTPS + non-target checks rather than blocklist match.)* |
| **CSP & Security Headers** | `vite.config.js` transforms `public/_headers` `connect-src 'self'` into `connect-src 'self' https://<apiHost> wss://<apiHost>` inside `dist/_headers`. Enforces `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, strict CSP (`script-src 'self'`, Google Fonts `style-src` + `font-src`, `img-src 'self' data:`, `object-src 'none'`, `frame-ancestors 'none'`, zero `'unsafe-inline'`/`'unsafe-eval'`). | Ready offline; `_headers` header count/character limits fit Cloudflare Pages limits (`< 2,000` chars/line). |
| **SPA Routing & Cache Policy** | Zero `404.html` file in `public/`/`dist/` so Cloudflare Pages preserves native SPA fallback (`200` `/index.html`). `/` and `/index.html` serve `public, max-age=0, must-revalidate`; `/chatzy-home.png` & `/chatzy-symbol.svg` serve `max-age=3600, must-revalidate`; `/assets/*` serve `max-age=31536000, immutable`. | Ready for single-route UI; if client sub-routes are added later, arbitrary SPA paths inherit `/*` headers without explicit HTML `no-store`/`must-revalidate` unless matched. |
| **Client API & Socket.IO** | `App.jsx` calls `fetch('${API_URL}/api...', { credentials: 'include' })`; `controller.js` opens `io(baseUrl, { transports: ['polling', 'websocket'], withCredentials: true })` against the identical normalized origin. | Expects TLS + WebSocket upgrade end-to-end and first-party cookies. |

**Remaining Live Browser & Cloudflare Pages Tests Required Post-Deploy:**
1. Verify live HTTP response headers on `https://app-staging.<domain>/`, `/index.html`, and `/assets/*.js` match built `dist/_headers` (confirming Cloudflare Pages merges/applies `dist/_headers` without stripping CSP or cache rules).
2. Confirm Google Fonts stylesheet (`fonts.googleapis.com`) and WOFF2 fonts (`fonts.gstatic.com`) render in Chromium/Firefox/Safari with **zero CSP violations** in DevTools Console.
3. Verify live Socket.IO connects cleanly via HTTPS `polling` handshake followed by `101 Switching Protocols` upgrade to `wss://api-staging.<domain>/socket.io/?EIO=4&transport=websocket`.
4. Verify OTP sign-in sets `chatzy_session` and transmits it across `fetch` + Socket.IO in Chrome, Safari (ITP enabled), and Firefox (Strict ETP) with zero third-party cookie rejections.
5. Verify Cloudflare Pages Preview deployments are either restricted/disabled or handled intentionally (preview URLs on `*.pages.dev` would violate `WEB_ORIGINS` and cross-site `SameSite=lax` cookie policy unless `app-staging.<domain>` is used).

---

### Review D — Resend Readiness

Inspected [`backend/src/mailer.js`](../../backend/src/mailer.js), [`backend/src/auth-routes.js`](../../backend/src/auth-routes.js), [`backend/src/config.js`](../../backend/src/config.js), [`backend/src/http-errors.js`](../../backend/src/http-errors.js), and [`STEP1.9`](./STEP1.9-EMAIL-READINESS-REPORT.md).

- **Required Secrets (`fly secrets set`):**
  - `RESEND_API_KEY`: Scoped **`Sending access`** API key only (validated non-empty, zero whitespace/control bytes).
  - `EMAIL_FROM`: Verified sender header (e.g., `chatZy Staging <verify@mail.<domain>>` or `staging-mail.<domain>`), containing `@`, no CR/LF/control bytes, and **not** `@your-verified-domain.com`.
- **Sender Domain, SPF, DKIM & DMARC Prerequisites:**
  - Verify dedicated subdomain (`staging-mail.<domain>` / `mail.<domain>`) in Resend before staging OTP tests.
  - Publish Resend-supplied **SPF** (`TXT` on return-path subdomain / `amazonses` include per Resend DNS instructions), **DKIM** (`TXT` selector records), and root/subdomain **DMARC** (`_dmarc.<domain>` TXT with aligned `p=quarantine` or `p=reject` once verified, starting at `p=none` only during brief initial verification if preferred).
  - Use a dedicated sending subdomain so any test bounce/complaint traffic never harms root domain email reputation.
- **Production Email Restrictions (`config.js` + `mailer.js` + `auth-routes.js`):**
  - `NODE_ENV=production` unconditionally forces `config.devPrintOtp = false` (never prints OTPs to logs even if `DEV_PRINT_OTP=true`).
  - `config.js` does not fail boot if `RESEND_API_KEY`/`EMAIL_FROM` are omitted (supporting offline/disabled-route tests), so missing config fails closed on first `/api/auth/request-otp` with `503` and sanitized log code `EMAIL_NOT_CONFIGURED`.
  - External Resend `fetch('https://api.resend.com/emails')` runs **outside** the `verification_otps` `FOR UPDATE` DB lock/transaction with `AbortSignal.timeout(10000)` and cancels response stream bodies without logging payloads (`EMAIL_PROVIDER_ERROR`).
- **Rate Limits & Failure Behavior:**
  - **IP rate limits (`express-rate-limit`, in-memory per Fly Machine):** `/api` `150 / 15m`, `/api/auth/request-otp` `5 / 15m`, `/api/auth/verify-otp` `20 / 15m`.
  - **Per-email DB limits (`auth-routes.js`):** `60s` resend cooldown, `3` sends per `15m` window, `10m` OTP expiry, `5` verify attempts before `429`.
  - **Delivery rollback:** Failed Resend calls execute hash-scoped cleanup `DELETE FROM verification_otps WHERE email=? AND otp_hash=?` so transient mail errors do not lock users inside a `60s` cooldown.
  - **Resend provider quotas:** Free tier caps strictly at **`100` emails/day** (UTC reset) and **`3,000`/month**; exceeding hits `daily_quota_exceeded` (surfaced as `503 Verification email could not be sent`). No secondary email fallback exists.
  - **Known code caveat (`STEP1.9` Section 7):** First-ever concurrent `/request-otp` inserts for an unstored email race on `PRIMARY KEY (email)` and return `500` on the losing write (sending `<= 1` email safely).
- **Required Live Staging Verification Tests:** Follow [`STEP1.9` Section 6](./STEP1.9-EMAIL-READINESS-REPORT.md#L76-L98): controlled OTP delivery to 1–2 real operator/institutional mailboxes (confirming SPF/DKIM/DMARC `PASS`, zero `[DEVELOPMENT OTP]` log lines, OTP login + cookie + `/me` + `/logout`), `< 60s` resend `429` check, and invalid-key `503` rollback drill.

---

### Review E — Domain and DNS Assessment

Architecture uses first-party custom subdomains under one controlled Apex domain (`app-staging.<domain>` + `api-staging.<domain>`).

| Component | Recommended DNS Record Strategy | TLS & Proxy Implications |
|---|---|---|
| **`app-staging.<domain>` (Frontend)** | `CNAME app-staging.<domain> -> <pages-project>.pages.dev` on Cloudflare DNS (**Proxied / Orange Cloud** standard for Cloudflare Pages custom domain). | Cloudflare issues/renews edge SSL cert automatically; `Full (Strict)` SSL mode at zone level. Preserves `dist/_headers` HSTS/CSP/cache behavior. |
| **`api-staging.<domain>` (Backend — Preferred Simple Path: DNS-Only to Fly Proxy)** | Cloudflare DNS `A` + `AAAA` pointing to Fly Anycast shared IPv4 + IPv6 for `chatzy-api-staging` (`CNAME _acme-challenge.api-staging.<domain>` -> Fly ACME target, **DNS-only / Grey Cloud**). | Fly Edge terminates TLSv1.2+/v1.3 directly, sends `X-Forwarded-For` with **1 proxy hop** (`fly.toml` **`TRUST_PROXY_HOPS="1"`** matches without modification!), and handles Socket.IO HTTP `Upgrade: websocket` natively with zero double-proxy timeout interference. |
| **`api-staging.<domain>` (Alternative Path: Cloudflare Proxied / Orange Cloud)** | Cloudflare DNS proxied `CNAME api-staging.<domain> -> chatzy-api-staging.fly.dev` (requires `Full (Strict)` TLS + Fly TLS cert issued on Fly side). | **Config Change Required If Enabled:** Must change `TRUST_PROXY_HOPS="2"` (Cloudflare Edge + Fly Edge) **AND** enforce Fly-level origin restriction / Authenticated Origin Pulls so attackers cannot bypass Cloudflare directly to `<app>.fly.dev` and spoof `X-Forwarded-For`. Also verify Cloudflare WebSockets = ON and timeout > Socket.IO ping cycle (`~25s` interval + `20s` timeout default in Engine.IO v4). |
| **Sending Subdomain (`staging-mail.<domain>`)** | Resend verification **DKIM `TXT`**, **SPF `TXT`/`MX`** on Resend bounce subdomain, and **`_dmarc` `TXT`** at root/subdomain (strictly **DNS-only** for `MX`/`TXT`). | Zero conflict with HTTP/WebSocket traffic on `app-staging`/`api-staging`. |

#### Cookie, CORS, CSRF & WebSocket Proxy Compatibility
- **Cookie Compatibility (`SameSite=lax`):** `session.js` issues `chatzy_session` as a host-only (`Domain` omitted) `HttpOnly; Secure; SameSite=lax; Path=/` cookie on responses from `api-staging.<domain>`. Because `app-staging.<domain>` and `api-staging.<domain>` share the same registrable domain (`eTLD+1`), browsers classify `https://app-staging.<domain>` requests to `https://api-staging.<domain>` as **same-site**, sending the `SameSite=lax` cookie on both `fetch(..., { credentials: 'include' })` and Socket.IO polling/WSS handshakes (while isolating cookies from reaching `app-staging` JS or sibling subdomains). Avoid serving production staging auth across `*.pages.dev` -> `*.fly.dev`, which are cross-site under the Public Suffix List and fail with `COOKIE_SAMESITE=lax`.
- **CORS & Origin CSRF Guard:** Setting `WEB_ORIGINS=https://app-staging.<domain>` enforces strict origin validation in Express `cors`, non-`GET/HEAD/OPTIONS` Origin middleware (`runtime.js`), `safety/routes.js`, and Socket.IO `io.use` (`socket.js`). Note: state-changing requests **with** an `Origin` header from untrusted domains receive `403`. *(Known behavior: requests lacking an `Origin` header rely on `SameSite=lax` browser protection + curl/non-browser CSRF irrelevance for cookie auth; never add `COOKIE_SAMESITE=none` on this setup.)*
- **WebSocket Proxy Requirements:** Any proxy hop in front of Node (`Fly Proxy`, plus Cloudflare if orange-clouded) must preserve `Origin`, `Cookie`, `Host`, `X-Forwarded-For`, `Upgrade: websocket`, `Connection: upgrade`, and `Sec-WebSocket-*` headers and allow idle WebSocket connections `>= 120s`.

---

### Review F — GitHub Deployment Governance

Inspected [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml) and [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs).

| Control Domain | **Repository-Controlled Settings (Verified Present)** | **External GitHub UI / RBAC Settings (Currently Unconfigured / Unverified)** |
|---|---|---|
| **Trigger & Branch Control** | Manual `workflow_dispatch` only (`confirm_single_instance`, `rollback_image`, `app_name`, `ready_url`); no push/PR auto-deploy trigger (`deploy-backend-single.yml`). Inputs validated fail-closed via `env:` vars without Bash interpolation. | Enforce GitHub **Deployment Branch Policy** on Environment `staging` allowing only designated protected branch(es) (`main` / release branch); otherwise anyone with repo write permissions could dispatch the workflow from an arbitrary feature branch unless branch-restricted! |
| **Token & Action Supply Chain** | Minimal `permissions: { contents: read }`; all 3 actions (`actions/checkout`, `actions/setup-node`, `superfly/flyctl-actions/setup-flyctl`) pinned to 40-char commit SHAs; `npm --prefix backend ci --ignore-scripts` blocks lifecycle scripts; runs `hosting-config.test.js` + `deploy-fly-single.test.js` + `flyctl config validate` before deploy. | Dependabot / periodic SHA review and organization third-party Action allowlist must be configured in GitHub UI. |
| **Concurrency & Lock Exclusion** | Workflow `concurrency: { group: fly-backend-staging, cancel-in-progress: false }` serializes concurrent CI runs cleanly without mid-stop cancellation. Runs `deploy-fly-single.mjs` with per-run `${{ runner.temp }}/chatzy-fly-lock`. | GitHub concurrency does **NOT** coordinate with a human running `flyctl` or `deploy:fly:single` locally from a developer laptop! Requires operational rule + scoped credentials. |
| **Environment Gate & Secrets** | References `environment: staging` and `${{ secrets.FLY_API_TOKEN }}`. | **Must configure in GitHub UI:** (1) Create `staging` Environment, (2) Require `1+` manual **Required Reviewers**, (3) Scope `FLY_API_TOKEN` exclusively as an **App-scoped deploy token** for `chatzy-api-staging` (not a full personal/org admin token!) stored under Environment `staging` secrets rather than global repo secrets. |
| **Bypass Risks** | Local script prevents overlapping Machines when invoked through CI/CLI. | **Direct `flyctl` CLI bypass:** Any holder of an org-wide `FLY_API_TOKEN` could run `fly deploy` or `fly machine clone` directly and spawn a `2nd` Machine. Mitigate with least-privilege per-app Fly tokens, restricting interactive human Fly access, and audit logging. |

---

## 3. Consolidated Security Gaps

| ID | Category | Finding & Actual Exposure | Recommended Control / Mitigation |
|---|---|---|---|
| **SG-1** | **CI / Deploy Governance** | GitHub Environment `staging` (required reviewers, protected deployment branches) and app-scoped `FLY_API_TOKEN` live only in GitHub UI — repo YAML alone cannot prevent dispatching from an unapproved branch or direct `flyctl` CLI bypass if an org-wide token exists. | Configure `staging` Environment with Required Reviewers + protected branch policy, issue a dedicated app-scoped `FLY_API_TOKEN`, and prohibit direct `fly deploy` against `chatzy-api-staging`. |
| **SG-2** | **Network Proxy / Rate-Limit Spoofing Risk** | `fly.toml` hardcodes `TRUST_PROXY_HOPS="1"`. Enabling Cloudflare orange-cloud proxy in front of `api-staging` without updating `TRUST_PROXY_HOPS="2"` and blocking direct `<app>.fly.dev` bypass lets attackers forge `X-Forwarded-For` to bypass `express-rate-limit` (`5/15m` OTP requests). | Use **DNS-only** (grey cloud) on `api-staging.<domain>` targeting Fly Proxy cleanly (`TRUST_PROXY_HOPS="1"`), OR enforce Cloudflare origin firewall + `TRUST_PROXY_HOPS="2"`. |
| **SG-3** | **Local Container & Fly Parity Unverified** | Live Alpine Docker image build/run/`SIGTERM` (`Audit C`) and real `fly machine list --json` / `fly deploy` field serialization (`F-20F-5`) have never run yet against real binaries. | Execute local/CI Docker build + `/api/ready` + `SIGTERM` test on a Docker runner and run read-only `fly machine list --json` audit immediately after staging app provisioning. |
| **SG-4** | **TiDB Network Allowlist vs Dynamic PaaS Egress** | Fly Machines without a paid static egress IP share regional outbound IPs. Overly broad TiDB IP Access Lists (e.g., `0.0.0.0/0` fallback) weaken defense-in-depth if `.stage_app` creds ever leaked (mitigated partially by mandatory TLS identity verification and zero DDL grants). | Keep separate `.staging_ddl` out of Fly completely, enforce strict TLS `verifyIdentity: true`, rotate DB passwords periodically, and restrict TiDB IP Access List as tightly as Fly regional/egress options allow. |
| **SG-5** | **DoS / Abuse Bounds on Unauthenticated Endpoints & In-Memory State** | `/api/ready` is intentionally exempt from `/api` rate limiting (`O(1)` memory read, safe CPU, no DB queries), and IP/OTP rate limits live in per-process memory (`express-rate-limit` resets on restart). Matchmaking concurrency is only live-tested to `10` synthetic students (`Stage 6`). | Rely on Fly edge limits (`hard_limit = 4000` connections) + Resend `100/day` hard ceiling + `ALLOWED_COLLEGE_DOMAINS` QA domain restriction during staging before opening to public campus domains. |
| **SG-6** | **Admin Moderation UI & Data Retention** | `safety/routes.js` (`GET /reports`, `POST /reports/:reportId/review`) requires CLI/REST calls gated by `SAFETY_ADMIN_USER_IDS`; there is no admin moderation web UI and no automated job purging expired OTPs, revoked sessions, or old `matches`. | Keep `SAFETY_ADMIN_USER_IDS` limited to staging admin UUIDs and schedule row retention purge + encrypted backup jobs before opening staging to persistent user testing. |

---

## 4. Cost Assessment (`Review G` — Student-Budget Monthly Estimate)

Pricing below references official public documentation checked on **`2026-12-22`** (`fly.io`, `pingcap.com`, `developers.cloudflare.com`, `resend.com`, `cloudflare.com/registrar`). Exact invoice lines remain **subject to live provider dashboard verification** during provisioning.

| Service | Free Allowance | Fixed / Subscription Charge | Usage-Based / Variable Charges | Indicative Staging Estimate (`$/mo`) | Student-Budget Gotchas |
|---|---|---|---|---:|---|
| **Fly.io** (`chatzy-api-staging`, `sin`, always-on) | New accounts w/ CC: **$5/mo Free plan allowance** *(1 member, up to 3 shared Machines, <=5GB volumes)*. No-CC trial: **$1 / 7d** only (auto-stops every 5m). *(Legacy pre-Oct-2024 accounts vary.)* | `$0` platform fee; Shared IPv4/IPv6 = **$0**; Optional Dedicated IPv4 = **$2.00/mo** | `shared-cpu-1x` (`256 MB` base) = **$2.19/mo** US base (`~$2.78/mo` est. w/ `~27%` Singapore adjustment); Extra RAM (`512 MB` adds `+256 MB`) **~$6.00/GB-mo** -> `512 MB` `sin` continuous compute est. **`~$5.00–$8.50/mo`** *(verify exact `sin` SKU in Fly Dashboard)*; APAC outbound egress = **$0.04/GB**; Persistent Volumes (unused here) = `$0.15/GB-mo` | **`$5.00–$9.00/mo`** *(or **`$0.00/mo`** ONLY if `256 MB` fits strictly under `$5` allowance — must be verified!)* | **All-or-Nothing `$5` Cliff:** On Fly's current Free plan, **exceeding `$5.00` total in a billing cycle bills the entire month from `$0.01`** (not just overage!). Because `fly.toml` selects `512 MB` always-on in `sin`, compute + egress will likely cross `$5` — assume **`~$5–$9/mo`** paid spend unless downsized/verified inside Fly billing preview! |
| **TiDB Cloud Starter** (`chatzy-staging-db`) | **50M RUs/mo + 5 GiB row + 5 GiB columnar** per free instance (up to `5` free instances / `250M RUs` + `25 GiB` org quota); no CC required at `$0` spend limit; `400` max concurrent conns | **$0/mo** at `$0` spending limit | Pay-as-you-go above free quota once spend limit `> $0`: starting at **$0.10 / 1M RUs**, **$0.20 / GiB-mo** row storage | **`$0.00/mo`** *(staging @ `$0` spend limit)* | At `$0` spend limit, exhausting `50M RUs` throttles/rejects connections AND backup retention is locked to **1 daily snapshot (zero PITR)**. Raising spend limit `> $0` before public launch unlocks `1–30` day snapshots (`5,000` conn limit). |
| **Cloudflare Pages + DNS** (`chatzy-web`) | **Unlimited** static bandwidth & requests, `500` builds/mo, `1` concurrent build, `<= 20,000` files, `<= 25 MiB`/file, up to `100` custom domains, DNS `$0` | **$0.00/mo** | Static frontend has `$0` usage charge (`Functions/SSR` quota unused: `100k req/day`) | **`$0.00/mo`** | Zero surprise bandwidth bills on Cloudflare Pages Free for static Vite output. |
| **Resend** (Transactional OTP email) | **`3,000` emails/mo**, strictly capped at **`100` emails/day** (UTC), up to `3` domains | **$0.00/mo** (Free); Pro upgrade = **$20.00/mo** (`50,000/mo`, no daily cap) | Pro overage = `$0.90 / 1,000` emails | **`$0.00/mo`** | Daily hard cap (`100 OTPs/day`) pauses sending cleanly (`daily_quota_exceeded` -> HTTP `503`) rather than charging overages; Pro (`$20/mo`) needed only when pilot/launch exceeds `100` signups/day. |
| **Custom Domain Registration** (1 domain shared for staging + prod) | WHOIS privacy + DNSSEC at `$0` via Cloudflare Registrar | Wholesale registry + `$0.20` ICANN fee (e.g., **`.com` `~$11.17/yr`**, **`.org` `~$8.50/yr` yr 1 / `~$11.20/yr`**, **`.dev` `~$8.20/yr` yr 1 / `~$12.20/yr`**) | Registry exchange/renewal variance; requires yearly renewal | **`~$0.70–$1.05/mo`** amortized (`~$8.50–$12/yr` upfront) | Strictly shared with future prod (`app.<domain>` + `api.<domain>`) — cheapest path to avoid `SameSite=lax` cross-site failures across `.pages.dev` & `.fly.dev`. |
| **Total Staging Estimate** | — | — | — | **`~$5.70–$10.05/mo`** *(w/ Fly `512 MB` `sin` + domain)* | Upfront annual domain payment (`~$10–$12`) + Fly credit card on file required. Live Fly dashboard billing preview must confirm exact `sin` `512 MB` rate vs `$5` waiver threshold. |

---

## 5. External Configuration Requirements Summary

None of these exist in code or automation yet; every item lives in external provider consoles:
1. **Domain Registrar & Cloudflare Zone:** Register `<domain>`, delegate nameservers to Cloudflare, configure `app-staging` -> Pages `CNAME`, `api-staging` -> Fly DNS-only `A`/`AAAA` + `_acme-challenge`, and Resend DNS records (`SPF`, `DKIM`, `DMARC` TXT).
2. **TiDB Cloud Staging Organization/Cluster:** Create separate `chatzy-staging-db` (`ap-southeast-1`, Starter, `$0` limit), execute `CREATE DATABASE IF NOT EXISTS chatzy CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;`, create `.staging_ddl` & `.stage_app` least-privilege accounts, and set IP Access List rules.
3. **Fly.io Organization & App:** Add billing method, confirm `sin` `shared-cpu-1x` (`512 MB`) estimate, create `chatzy-api-staging` in `sin`, configure Fly app-scoped `FLY_API_TOKEN`, allocate shared IPv4/IPv6 + TLS certificate for `api-staging.<domain>`, and populate all runtime Fly secrets (`JWT_SECRET`, `OTP_HMAC_KEY`, `MATCHMAKING_CURSOR_SECRET`, `DB_*`, `WEB_ORIGINS`, `ALLOWED_COLLEGE_DOMAINS`, `RESEND_API_KEY`, `EMAIL_FROM`).
4. **Cloudflare Pages Project:** Create `chatzy-web` connected to Vite `frontend` directory, set Production/Staging custom domain `app-staging.<domain>`, and configure **`VITE_API_URL=https://api-staging.<domain>`** in Pages build settings.
5. **Resend Account:** Add & verify `staging-mail.<domain>`, confirm SPF/DKIM/DMARC `Verified`, generate `Sending access` API key, and record `EMAIL_FROM`.
6. **GitHub Repository Settings:** Create `staging` Environment with Required Reviewers + protected deployment branch rule, and store app-scoped `FLY_API_TOKEN` inside `staging` Environment secrets.

---

## 6. Deployment Authorization Checklist (`Review H`)

Do **not** authorize live staging deployment until every prerequisite gate below is checked off:

### 6.1 Provider Accounts & Billing Guardrails
- [ ] Separate staging accounts/projects authenticated: **Fly.io**, **TiDB Cloud**, **Cloudflare (Pages + DNS)**, **Resend**, **GitHub repo admin**.
- [ ] TiDB staging cluster spend limit explicitly confirmed at **`$0`**; Fly billing alert/plan cap reviewed against `512 MB` `sin` `$5` allowance threshold; domain registered.

### 6.2 Staging Resource Creation & Isolation
- [ ] **TiDB `chatzy-staging-db`** provisioned in `ap-southeast-1` (distinct cluster & tenant prefix from `chatzy-db` and `chatzy-step17b-test`); empty `chatzy` database created.
- [ ] Separated accounts created on staging TiDB: `<staging-tenant>.staging_ddl` (DDL + tracking tables only) and `<staging-tenant>.stage_app` (app CRUD only; zero DDL/admin).
- [ ] **Fly app `chatzy-api-staging`** created in `sin` (`0` Machines before first managed deploy); **Cloudflare Pages `chatzy-web`** created with `VITE_API_URL=https://api-staging.<domain>`.

### 6.3 Domain & Email Verification
- [ ] DNS records live for `app-staging.<domain>` (Cloudflare Pages SSL active), `api-staging.<domain>` (Fly edge cert verified; `TRUST_PROXY_HOPS` matches actual hop count `1` or `2`), and `staging-mail.<domain>`.
- [ ] Resend sender domain shows **Verified** (`SPF` + `DKIM` + `DMARC` green).

### 6.4 Secrets Configuration
- [ ] Fresh CSPRNG `>= 32`-byte `JWT_SECRET`, `OTP_HMAC_KEY`, `MATCHMAKING_CURSOR_SECRET` (zero reuse from dev/test), plus unique staging UUIDv4 `MATCHMAKING_DEPLOYMENT_ID` (reserved for Stage 2 enablement).
- [ ] Out-of-repo ACL-restricted staging migration file prepared for `db:migrate:staging` (containing `.staging_ddl`, never inside Git workspace and never `.env*` filename).
- [ ] Fly secrets populated (`fly secrets set`) using `.stage_app` (never `.staging_ddl` or `.root`), exact `WEB_ORIGINS=https://app-staging.<domain>`, and restricted QA `ALLOWED_COLLEGE_DOMAINS`.

### 6.5 Database Migration Approval
- [ ] Separate operator authorization obtained for staging schema migration.
- [ ] Dry-run preflight passed (`npm --prefix backend run db:migrate:staging:dry-run` -> `dryRun: true`, `ddlExecuted: false`, `canApplyDDL: true`).
- [ ] Initial migrations (`000`–`002`) applied (`db:migrate:staging`) and read-only verified (`db:migrate:staging:verify` -> `schemaVerified: true`, 6 app tables + `schema_migrations`).

### 6.6 Docker, Fly CLI & Deployment Workflow Approval
- [ ] Real Docker container build & runtime `Audit C` passed on a Docker-enabled runner (`docker build`, non-root `USER node`, zero `.env`/migration files inside image, live `/api/ready`, live `SIGTERM` shutdown).
- [ ] Local/CI **`flyctl` availability** verified (`flyctl version`) and **GitHub `staging` Environment** configured with Required Reviewers, branch policy, and app-scoped `FLY_API_TOKEN`.
- [ ] Deployment workflow approved for initial boot with **`MATCHMAKING_ENABLED=false`** first (smoke check auth/health/TLS/email before enabling `MATCHMAKING_ENABLED=true`).

### 6.7 Single-Machine Verification & Rollback Readiness
- [ ] First live `flyctl` inspect (`fly machine list --json`) verifies real Fly Machine JSON fields match `FLY_PARITY_ASSUMPTIONS` (`F-20F-5`: `min_machines_running`, `autostop: "off"`, `ports[]`, `stop_config.timeout`).
- [ ] Post-deploy `fly machine list --json` confirms **exact count = `1`** running Machine in `sin` (`app` process group), `GET /api/ready` HTTP `200`, and `deploy-fly-single.test.js` rollback path validated against a known-good immutable image ref (plus documented instant `MATCHMAKING_ENABLED=false` kill-switch).

---

## 7. Remaining Warnings Summary

1. **[Blocking Pre-Live Ops] External Infrastructure & Governance Unprovisioned:** Fly app, TiDB staging cluster, Cloudflare Pages site, custom domain DNS, Resend domain/keys, and GitHub `staging` Environment RBAC/secrets are not yet provisioned (`Step 1.21` prerequisite).
2. **[Blocking Pre-Live Verification] Container Runtime Verification Unexecuted (`Step 1.18 Audit C`):** Docker/Podman are unavailable locally; container build, image contents scan, non-root filesystem behavior, and `tini` -> Node `SIGTERM` drain inside Alpine remain unverified live.
3. **[Provider-Dependent Parity] Live Fly Machine JSON & `$5` Billing Cliff (`Step 1.20F F-20F-5` & Review G):** Go `omitempty` JSON fields on real Fly Machines need one live inspect confirmation, and `512 MB` `sin` continuous usage likely triggers paid billing above Fly's `$5` all-or-nothing Free allowance threshold.
4. **[Deployment Script Operational Notes] Step 1.20F `F-20F-1`, `F-20F-2`, `F-20F-3`, `F-20F-4`:** Local-host `os.tmpdir()` locking does not span multiple runners/laptops; no `SIGKILL` escalation timer exists if an aborted `flyctl` child ignores `SIGTERM`; `SIGKILL` inside `.op-recover.lock` strands manual recovery; non-Linux SMB `--lock-dir` shares hostname identity.
5. **[Migration Tooling Warnings] Step 1.11 Notes:** Live `GET_LOCK` + `schema_migration_lock` have not yet run against a live staging TiDB instance; manual `CREATE DATABASE chatzy` is required beforehand; future `003+` SQL migrations must update `schema.js`/`database-preflight.js` schema expectations together.
6. **[Runtime & Mail Warnings] Step 1.9 / Step 1.10 / Step 1.18 `O2`:** Resend Free caps at `100/day` (`daily_quota_exceeded`), no secondary email provider exists, concurrent brand-new email `/request-otp` hits duplicate-PK `500` safely, TiDB Free Starter keeps only `1`-day non-PITR snapshots requiring external `mysqldump` + retention jobs before public launch, and enabled-mode post-shutdown `/api/ready` reports `DRAINING` (`503`) rather than `CLOSED` (`O2`).

---

## 8. Exact Source References & Verification Basis

### Code & Configuration Inspected
- **Fly / Container / Deploy Orchestration:** [`backend/fly.toml`](../../backend/fly.toml) (`L1-72`), [`backend/Dockerfile`](../../backend/Dockerfile) (`L1-40`), [`backend/.dockerignore`](../../backend/.dockerignore) (`L1-33`), [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs) (`FLY_PARITY_ASSUMPTIONS` `L22-37`, `defaultRunCommandAsync` `L777-808`, lock/release/exec `L878-1760`), [`backend/package.json`](../../backend/package.json) (`L1-41`), [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml) (`L1-136`)
- **Backend Runtime, Auth, Email, Sockets, Safety & Shutdown:** [`backend/src/config.js`](../../backend/src/config.js) (`L1-117`), [`backend/src/db.js`](../../backend/src/db.js) (`L1-12`), [`backend/src/mailer.js`](../../backend/src/mailer.js) (`L1-53`), [`backend/src/server.js`](../../backend/src/server.js) (`L1-19`), [`backend/src/server-lifecycle.js`](../../backend/src/server-lifecycle.js) (`L1-258`), [`backend/src/session-cookie.js`](../../backend/src/session-cookie.js) (`L1-12`), [`backend/src/session.js`](../../backend/src/session.js) (`L1-100`), [`backend/src/auth-routes.js`](../../backend/src/auth-routes.js) (`L1-191`), [`backend/src/socket.js`](../../backend/src/socket.js) (`L1-74`), [`backend/src/http-errors.js`](../../backend/src/http-errors.js) (`L1-11`), [`backend/src/safety/routes.js`](../../backend/src/safety/routes.js) (`L1-65`), [`backend/src/matchmaking/runtime.js`](../../backend/src/matchmaking/runtime.js) (`L1-200`, `L553-715`, `L856-879`, `L1149-1280` via `STEP1.18`), [`backend/.env.example`](../../backend/.env.example) (`L1-38`)
- **TiDB Schema & Staging Migration Tooling:** [`backend/schema.sql`](../../backend/schema.sql) (`L1-87`), `backend/migrations/000_phase0_core.sql`, `001_auth_sessions.sql`, `002_matchmaking_safety.sql`, [`backend/scripts/migrate-staging.js`](../../backend/scripts/migrate-staging.js) (`L1-9`), [`backend/src/staging-migration-env.js`](../../backend/src/staging-migration-env.js) (`L1-425`), [`backend/src/staging-migration-sql.js`](../../backend/src/staging-migration-sql.js) (`L1-243`), [`backend/src/staging-migrator.js`](../../backend/src/staging-migrator.js) (`L1-551`)
- **Cloudflare Pages & Frontend Client:** [`frontend/wrangler.toml`](../../frontend/wrangler.toml) (`L1-11`), [`frontend/public/_headers`](../../frontend/public/_headers) (`L1-21`), [`frontend/src/build-config.js`](../../frontend/src/build-config.js) (`L1-87`), [`frontend/src/prod-origin.js`](../../frontend/src/prod-origin.js) (`L1-79`), [`frontend/vite.config.js`](../../frontend/vite.config.js) (`L1-46`), [`frontend/index.html`](../../frontend/index.html) (`L1-14`), [`frontend/.env.example`](../../frontend/.env.example) (`L1`), [`frontend/src/App.jsx`](../../frontend/src/App.jsx) (`L1-100`), [`frontend/src/matchmaking/controller.js`](../../frontend/src/matchmaking/controller.js) (`L1-80`, `L181-280`, `L467-490`, `L721-920`)

### Prior Review & Offline Verification Evidence Cited (Not Re-Executed Here)
- [`STEP1.9-EMAIL-READINESS-REPORT.md`](./STEP1.9-EMAIL-READINESS-REPORT.md) (`STEP1.9_READY_WITH_WARNINGS`)
- [`STEP1.10-STAGING-INFRASTRUCTURE-READINESS-REPORT.md`](./STEP1.10-STAGING-INFRASTRUCTURE-READINESS-REPORT.md) (`STEP1.10_BLOCKED`)
- [`STEP1.11-DATABASE-MIGRATION-TOOLING-REPORT.md`](./STEP1.11-DATABASE-MIGRATION-TOOLING-REPORT.md) (`STEP1.11_PASS_WITH_WARNINGS`)
- [`STEP1.16-INDEPENDENT-STAGES1-2-AUDIT-REPORT.md`](./STEP1.16-INDEPENDENT-STAGES1-2-AUDIT-REPORT.md) (`STEP1.16_AUDIT_PASS_WITH_WARNINGS`)
- [`STEP1.18-INDEPENDENT-DOCKER-AUDIT-REPORT.md`](./STEP1.18-INDEPENDENT-DOCKER-AUDIT-REPORT.md) (`STEP1.18_AUDIT_PASS_WITH_WARNINGS`)
- [`STEP1.20F-INDEPENDENT-LOCK-AUDIT-REPORT.md`](./STEP1.20F-INDEPENDENT-LOCK-AUDIT-REPORT.md) (`STEP1.20F_AUDIT_PASS_WITH_WARNINGS`, recording `880/880` backend tests, `96/96` frontend tests, and `21/21` targeted deploy/hosting/readiness tests passing offline)

---

## 9. Final Verdict

### **`STEP1.21_READY_WITH_WARNINGS`**

All repository code, container packaging, readiness gating, single-Machine Fly configuration, GitHub deployment workflow, incremental staging migration tooling, Resend safety checks, and Cloudflare Pages build/CSP controls are aligned, offline-verified (`Step 1.20F`), and ready to enter **controlled external staging provisioning prerequisites**. Live deployment remains **gated externally** behind Section 6's checklist (`Review H`) — specifically cloud resource creation, `CREATE DATABASE chatzy` + least-privilege TiDB users, custom domain DNS + Resend verification, GitHub `staging` Environment RBAC + app-scoped `FLY_API_TOKEN`, Docker runtime `Audit C`, first live Fly Machine JSON check (`F-20F-5`), and Fly `$5` billing limit confirmation.
