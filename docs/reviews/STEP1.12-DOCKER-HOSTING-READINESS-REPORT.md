# chatZy — Step 1.12 Docker and Hosting Readiness Report

- **Date:** `2026-12-21`
- **Branch:** `feature/phase1-step1.6`
- **Scope:** Production backend Docker packaging (`backend/`), Fly.io Singapore single-machine configuration (`backend/fly.toml`), Cloudflare Pages frontend build/routing configuration (`frontend/`), and offline verification. **Zero cloud resources created, zero live TiDB connections, zero real emails sent, zero `.env`/schema/grant changes, and zero deployments or Git commits/pushes.**

---

## 1. Final Status

**`STEP1.12_PASS_WITH_WARNINGS`**

All container, Fly.io, and Cloudflare Pages configuration artifacts are implemented, statically validated (`4/4` hosting config tests), built (`vite build` verified cleanly across both default and staging `VITE_API_URL` targets), and regression-tested across **`871/871` backend** and **`90/90` frontend** offline tests (`0` failures, `0` skipped; live test suites skipped cleanly with zero DB connections).

`PASS_WITH_WARNINGS` reflects honest environment/operational boundaries: `docker`, `flyctl`, and `wrangler` CLIs were not installed on this Windows host (so local `docker build` container layer creation and `fly config validate` could not run locally and must be checked when Docker/Fly CLI runs), single-machine safety on Fly.io depends on passing `--ha=false` / `fly scale count 1`, and staging secrets/log shipping remain to be provisioned externally.

---

## 2. Backend Containerization ([backend/Dockerfile](../../backend/Dockerfile) & [backend/.dockerignore](../../backend/.dockerignore))

| Requirement | Implementation | Verified Behavior |
|---|---|---|
| **Supported Node.js LTS** | `FROM node:22-alpine` | Node `22` LTS (*Jod*, maintained through April 2027), exceeding `engines.node >= 20` ([backend/package.json](../../backend/package.json)) with small Alpine attack surface and `ca-certificates` for strict TLSv1.2+ to TiDB and Resend. |
| **Production Deps Only** | `COPY package.json package-lock.json ./` + `RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force` | Installs strictly production dependencies from the lockfile without running untrusted install scripts or bundling `devDependencies`. |
| **Secret & Dev Exclusion** | Explicit `.dockerignore` + strict `COPY src ./src` allowlist scope | `.dockerignore` strips `.env`, `.env.*`, `node_modules`, `tests/`, `scripts/`, `migrations/`, `schema.sql`, `docs/`, `*.cfg`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.log`, `*.md`, `*.patch`, `.git`, `.gitignore`, `fly.toml`, `Dockerfile`. Even `package.json` + `package-lock.json` + `src/**` simulation verified `0` secret/test/doc files included. |
| **Non-Root Execution** | `RUN chmod -R u=rwX,go=rX /app` + `USER node` | Runs strictly unprivileged as built-in Alpine UID/GID `1000` (`node`) with read-only permissions on `/app/src` and `node_modules`. |
| **Signal Forwarding & Graceful Shutdown** | `apk add --no-cache tini` + `ENTRYPOINT ["/sbin/tini", "--"]` + `CMD ["node", "src/server.js"]` | Executes Node directly under PID `1` `tini` init (avoiding shell `sh -c` signal swallowing), ensuring `SIGTERM` reaches [server-lifecycle.js](../../backend/src/server-lifecycle.js) at every startup/runtime stage without blocking bounded drain/watchdog exit. |
| **Zero-Dep Healthcheck** | `HEALTHCHECK` using built-in Node `fetch('http://127.0.0.1:' + (process.env.PORT \|\| 8080) + '/api/health')` | No `curl`/`wget` image bloat; honors `NODE_ENV=production` & `DEV_PRINT_OTP=false` cleanly. |

---

## 3. Fly.io Single-Machine Configuration ([backend/fly.toml](../../backend/fly.toml))

| Requirement | Setting in `fly.toml` | Verification & Operational Rationale |
|---|---|---|
| **Singapore Region** | `primary_region = "sin"` | Co-locates compute with TiDB Cloud Starter Singapore (`ap-southeast-1`) so RTT fits safely inside [deadline.js](../../backend/src/matchmaking/deadline.js)'s `3,000 ms` `sqlCall` limit and [db-admission.js](../../backend/src/db-admission.js) lane waits. |
| **One Machine Only & Stop-Old-Before-Start-New** | `[deploy] strategy = "rolling"`, `max_unavailable = 1`, `auto_stop_machines = "off"`, `auto_start_machines = false`, `min_machines_running = 1`, `[[vm]] shared-cpu-1x / 512mb` | **Critical constraint:** `canary` and `bluegreen` strategies (and Fly's default `2`-machine `--ha=true` creation) boot concurrent replicas, which causes the booting replica's prior-epoch startup recovery (`MATCHMAKING_DEPLOYMENT_ID` / [runtime.js](../../backend/src/matchmaking/runtime.js)) to cancel active matches on the old instance. Initial deploy MUST run **`fly deploy backend -c backend/fly.toml --ha=false`** (and keep **`fly scale count 1`**); on a single Machine, `strategy = "rolling"` stops the single old Machine before starting the replacement and still enforces `/api/health` verification. |
| **Graceful Shutdown Window** | `kill_signal = "SIGTERM"`, `kill_timeout = "15s"`, `MATCHMAKING_SHUTDOWN_TIMEOUT_MS = "5000"` | `15s` exceeds `MATCHMAKING_SHUTDOWN_TIMEOUT_MS (5000ms) + 2000ms` watchdog (`7s`) in [server-lifecycle.js](../../backend/src/server-lifecycle.js), allowing clean TiDB drain/socket closing before any `SIGKILL`. |
| **HTTP Health Check** | `[[http_service.checks]] GET /api/health` (`port 8080`, `grace_period = "15s"`, `interval = "15s"`, `timeout = "5s"`) | Probes `/api/health` continuously over private VM HTTP (`force_https = true` at edge proxy). Also verify JSON `availability === "READY"` externally after deploys (`MATCHMAKING_ENABLED=true`). |
| **Socket.IO / WebSocket Compatibility** | `[http_service.concurrency] type = "connections"`, `soft_limit = 2000`, `hard_limit = 4000` | Avoids Fly Proxy's low default (`20` concurrent connections) so long-lived Socket.IO (`polling` + `websocket` upgrade) clients map cleanly up to [policy.js](../../backend/src/matchmaking/policy.js) `4,000` socket ceiling. |
| **Persistent Runtime Logs** | `stdout` / `stderr` sanitized JSON/text logging | Fly captures stdout/stderr via Vector/NATS (`fly logs`, ~7-day indexed retention); attach `fly-log-shipper` externally (R2/Logtail/etc.) if durable >7-day archival is required. Never write local container disk logs. |

---

## 4. Cloudflare Pages Frontend Configuration ([frontend/wrangler.toml](../../frontend/wrangler.toml) & [frontend/public/_headers](../../frontend/public/_headers))

### Build & Routing Specification

| Item | Configuration | Verified Details |
|---|---|---|
| **Root Directory (Pages Dashboard)** | `frontend` | `npm ci` + build execute cleanly inside `frontend/`. |
| **Build Command** | `npm run build` (`vite build`) | Verified cleanly (`vite v6.4.6`, `62` modules built in `870 ms`). Also verified temporary `VITE_API_URL=https://api-staging.example.invalid` build bakes target URL cleanly into JS bundle without altering `frontend/.env`. |
| **Output Directory** | `dist` (`pages_build_output_dir = "./dist"`) | Outputs `index.html` (`588 B`), `_headers` (`215 B`), `assets/*.css` (`15.11 kB`), `assets/*.js` (`298.31 kB`), `chatzy-symbol.svg` (`802 B`), `chatzy-home.png` (`2.09 MB`, within Cloudflare Pages `25 MiB`/file cap). |
| **Build-Time Env Vars** | `NODE_VERSION = "22"` (Dashboard), **`VITE_API_URL`** per environment | Set `VITE_API_URL=https://api-staging.<domain>` in Staging Pages Project/Preview and `VITE_API_URL=https://api.<domain>` in Production Pages Project. Keep `wrangler.toml` free of hardcoded API URLs so staging/prod stay strictly separated. |
| **SPA Fallback Routing** | Native Cloudflare Pages SPA fallback (no `404.html` generated) | Verified `HAS_404_HTML=False`; unmatched navigation requests serve `/index.html` with `200` automatically without redirect loops. `_headers` marks `/assets/*` `immutable` (`1 yr`), `/index.html` `no-cache`, and adds `nosniff` / `DENY` / `strict-origin-when-cross-origin`. |
| **CORS & Cookie Alignment** | Same registrable domain subdomains (`app-staging.<domain>` + `api-staging.<domain>`) | Matches [session.js](../../backend/src/session.js) `COOKIE_SAMESITE=lax` (`HttpOnly; Secure`), `WEB_ORIGINS=https://app-staging.<domain>` ([config.js](../../backend/src/config.js)), `fetch(..., { credentials: 'include' })` ([App.jsx](../../frontend/src/App.jsx)), and Socket.IO `withCredentials: true` (`['polling', 'websocket']` in [controller.js](../../frontend/src/matchmaking/controller.js)). Avoid `pages.dev` -> `fly.dev` cross-site origins in production because `SameSite=none` faces browser third-party cookie restrictions. |

---

## 5. Offline Verification Results (Post-Final-Edit, Zero Cloud Changes)

| Check / Command | Outcome | Observed Result |
|---|---|---|
| `node --test backend/tests/hosting-config.test.js` | **PASS** | **`4 / 4` PASS**, `0` fail, `0` skipped (`115.88 ms`) — validates Dockerfile LTS/non-root/`tini`/zero-secret rules, `.dockerignore` build-context exclusions, `fly.toml` TOML syntax & constraints, and Cloudflare Pages config. |
| `npm --prefix backend test` | **PASS** | **`871 / 871` PASS**, `0` fail, `0` skipped (`34,899.84 ms`). |
| `npm --prefix frontend test` | **PASS** | **`90 / 90` PASS**, `0` fail, `0` skipped (`33,252.10 ms`). |
| `npm --prefix frontend run build` | **PASS** | Vite `62` modules built in `870 ms` (`index.html`, CSS, JS, `_headers`, SVG, PNG present; zero `404.html`). |
| Staging Temp Build Check (`VITE_API_URL=https://api-staging.example.invalid`) | **PASS** | Built cleanly (`1.03 s`); verified `STAGING_VITE_API_URL_BAKED=True`, `HAS_404_HTML=False`, `HAS_HEADERS=True` (`temp` dir cleaned up immediately; `frontend/.env` untouched). |
| Opt-In Live Skip Guards *(no flags)* | **PASS (Skipped)** | `test:foundation:live` (`2` skipped, `0` fail), `test:integration` (`13` skipped, `0` fail), `test:matchmaking:live` (`6` skipped, `0` fail). |
| Hygiene & Integrity Checks | **PASS** | `git diff --check` exited `0`; `backend/.env` & `frontend/.env` SHA-256 unchanged; zero source runtime logic, schemas, or database admission/deadline limits modified. |
| **Local Tool Availability Note** | **Not Run (Tool Absent)** | `docker`, `fly`/`flyctl`, and `wrangler` binaries were not installed on this workstation; run `docker build -t chatzy-api backend` + non-root layer inspection (`docker run --rm chatzy-api id && docker run --rm chatzy-api ls -la /app`) and `fly config validate -c backend/fly.toml` in CI or on an operator host with Docker/Fly CLI before deploy. |

---

## 6. Operator Checklist Before First Fly.io & Pages Deploy

1. Run container build & verification on a host with Docker/Fly CLI installed:
   - `docker build -t chatzy-api-staging backend`
   - Verify container user (`docker run --rm --entrypoint id chatzy-api-staging` -> `uid=1000(node)`) and inspect `/app` files (only `package.json`, `package-lock.json`, `node_modules/`, `src/`).
   - `fly config validate -c backend/fly.toml`
2. Run [STEP1.11](STEP1.11-DATABASE-MIGRATION-TOOLING-REPORT.md) `db:migrate:staging:dry-run` -> `db:migrate:staging` against provisioned `chatzy-staging-db`.
3. Provision secrets cleanly via `fly secrets set -a chatzy-api-staging`: `JWT_SECRET`, `OTP_HMAC_KEY`, `MATCHMAKING_CURSOR_SECRET`, `MATCHMAKING_DEPLOYMENT_ID` (fresh UUID v4), `WEB_ORIGINS=https://app-staging.<domain>`, `ALLOWED_COLLEGE_DOMAINS`, `SAFETY_ADMIN_USER_IDS`, `DB_HOST`, `DB_USER` (`.stage_app`), `DB_PASSWORD`, `RESEND_API_KEY`, `EMAIL_FROM`. Verify `TRUST_PROXY_HOPS` matches actual proxy topology (`1` direct Fly Proxy; `2` only behind origin-locked Cloudflare Proxy + Fly Proxy).
4. Create and deploy strictly as one Machine (`--ha=false`, `fly scale count 1`), verify `/api/health`, then promote `MATCHMAKING_ENABLED=true` and run live staging smoke verification.
