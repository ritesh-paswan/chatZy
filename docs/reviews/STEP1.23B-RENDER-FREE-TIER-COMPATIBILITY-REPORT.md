# Step 1.23B — Render Free-Tier Compatibility Audit

**Date:** 2026-12-23  
**Branch:** `feature/phase1-step1.6`  
**Audit Mode:** Strictly Read-Only Compatibility, Security, Runtime, and Cost Assessment  
**Cloud Actions Taken:** None (zero Render accounts/services created, zero GitHub integrations, zero deployments, zero DNS/payment/DB/email/source/`.env` changes)  
**Final Verdict:** **`STEP1.23B_PASS_WITH_WARNINGS`**  
**Deployment Decision:**
- **Phase 0 Limited Staging (`MATCHMAKING_ENABLED=false` + custom same-site subdomains):** **CONDITIONAL GO (Manual / Smoke Staging Only)**
- **Phase 1 Live Matchmaking (`MATCHMAKING_ENABLED=true`) OR Cross-Site `.pages.dev` + `.onrender.com` Cookies:** **NO-GO on Render Free Tier**

---

## 1. Executive Summary

Render's Free Web Service (`512 MB` RAM, `0.1` shared CPU, `750` free workspace hours/month, `5 GB/month` free workspace outbound bandwidth, no credit card required, Singapore region supported) can boot chatZy's existing [backend Dockerfile](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/Dockerfile) with `MATCHMAKING_ENABLED=false`, listen on Render's injected `PORT`, answer `/api/ready`, connect over `TLSv1.2+` to TiDB Cloud Singapore, and avoid Fly.io's 5-minute unbilled hard stop documented in [STEP1.22C-FLY-READINESS-AUDIT-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.22C-FLY-READINESS-AUDIT-REPORT.md).

However, **four hard architectural and operational incompatibilities** govern how Render Free can (and cannot) be used:

1. **Zero-Downtime Overlapping Deploys (Critical Blocker for `MATCHMAKING_ENABLED=true`):** Diskless Render Web Services—and Render Free does not support persistent disks—always boot replacement container `v2` **before** draining/stopping `v1` (`v1` stays live while `v2` boots, passes `/api/ready`, receives traffic, and only then receives `SIGTERM`). Because [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L1148-L1190) runs prior-epoch startup recovery before opening its listening port (`listenBeforeRecovery = false`), starting `v2` with `MATCHMAKING_ENABLED=true` against the same `MATCHMAKING_DEPLOYMENT_ID` immediately cancels active matches running on `v1`, splits queues/rooms/fences, and doubles connection pool usage (`2 x 8 = 16`).
2. **15-Minute Idle Spin-Down & `~30–60s` Cold Wake vs Frontend `4s`/`3s` Timeouts:** Render Free suspends services after `15` minutes with no inbound HTTP requests or inbound WebSocket messages, wiping all process-local state (`express-rate-limit`, `SessionFences`, queues, rooms, `sessionEvents`), then takes `~30–60s` (`~1 min`) to cold boot on the next hit. On cold wake, [controller.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js#L23-L24) enforces `DEFAULT_HEALTH_TIMEOUT_MS = 4000` (`4s`) and `DEFAULT_INITIAL_STATE_TIMEOUT_MS = 3000` (`3s`), causing `"Matchmaking service is temporarily unreachable."` failures and initial [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L47-L51) `/auth/me` stalls until the service finishes booting.
3. **Cross-Site Cookie Breakage Without Custom Domain:** [session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L13-L19) defaults to `COOKIE_SAMESITE=lax` (`COOKIE_SAMESITE` configured in [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L83-L86)). Separate `*.pages.dev` and `*.onrender.com` origins are cross-site under the browser Public Suffix List, so `SameSite=lax` session cookies will be rejected/omitted unless you map same-site custom subdomains (`app-staging.<domain>` and `api-staging.<domain>`).
4. **Missing `TRUST_PROXY_HOPS` & Node `keepAliveTimeout` Hardening + `0.1` CPU Budget:** Default `TRUST_PROXY_HOPS=0` disables Express proxy parsing behind Cloudflare/Render proxies, collapsing IP rate limiting onto the proxy IP; Node's default `5,000 ms` `keepAliveTimeout` risks intermittent upstream `502` / `ECONNRESET` responses behind Render's load balancer; and `0.1` shared vCPU leaves tighter latency headroom against TiDB's unchanged `3,000 ms` `sqlCall` hard ceiling under concurrent load bursts.

---

## 2. Official Render Free-Tier Platform Reference

Verified against current official Render documentation (`render.com/docs/free`, `render.com/docs/web-services`, `render.com/docs/docker`, `render.com/docs/deploys`):

| Render Free Constraint | Official Behavior | Impact on chatZy |
|---|---|---|
| **Compute & RAM** | **`512 MB` RAM**, **`0.1` CPU** (`shared`) | Ample RAM (`82.70 MiB` live Stage 6 peak RSS); tight CPU budget during TLS/cold JIT/bursts |
| **Region Support** | **`singapore`** supported *(plus Oregon, Ohio, Frankfurt, Virginia)* | Co-locates cleanly with TiDB Cloud Starter Singapore |
| **Monthly Compute Cap** | **`750` free instance hours/month per workspace** *(consumed only while actively running; spun-down hours = `0`)* | Exceeding `750h` suspends all Free services until next calendar month (**no charges / no card required**) |
| **Outbound Bandwidth** | **`5 GB/month`** per Free/Hobby workspace *(inbound & same-region private network free)* | Low usage via JSON/WS if frontend static assets stay on Cloudflare Pages (`$0.15/GB` applies only with paid billing) |
| **Idle Spin-Down** | Spins down after **`15` minutes** with zero inbound HTTP requests or inbound WebSocket messages; cold wake **`~30–60s`** | Wipes all memory; exceeds `controller.js` `4s` health check timeout on cold wake; `~1 min` browser loading page or API wait |
| **Docker & Port** | Injects `PORT` env var (default `10000`); ignores Dockerfile `HEALTHCHECK` in favor of Render HTTP Health Check Path (`2xx`/`3xx`, `5s` timeout) | Compatible with `config.js` `PORT` binding on `0.0.0.0` + `/api/ready`; requires configuring monorepo `Root Directory = backend` |
| **Deployment Overlap** | Diskless Web Services (including Free tier) **always perform zero-downtime overlapping deploys** (`v2` boots beside `v1` before `SIGTERM` with `60s` grace) | **Fatal overlap once `MATCHMAKING_ENABLED=true`** (breaks single-instance invariant & triggers epoch cancellation of `v1` matches); acceptable only briefly in Phase 0 |
| **Persistent Disks & Static Egress IPs** | **Not supported on Free tier** | Cannot hold SQLite/disk locks or disable zero-downtime deploy; dynamic regional outbound CIDRs must be used for TiDB access |
| **WebSockets & TLS** | Managed TLS (`Let's Encrypt` / `Google Trust Services`), custom domains supported (`CNAME`, remove `AAAA`), public `wss://` upgrade supported with no max WS lifetime cap | Compatible with Socket.IO `['polling', 'websocket']`; Engine.IO 25s ping/pong counts as WS activity while any tab stays connected |

---

## 3. Compatibility Audit Findings (Tasks 1–12)

### 3.1 Dockerfile, Dependency Graph & Render Build Model (Tasks 1–2)
- **Container & Runtime Cleanliness:** [backend/Dockerfile](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/Dockerfile#L1-L40) uses `node:22-alpine` (`engines.node >= 20` in [backend/package.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/package.json)), installs `tini` and `ca-certificates`, runs `npm ci --omit=dev --ignore-scripts` (`116` packages total from `9` direct runtime deps, `0` devDeps), deletes `src/staging-*`, enforces `USER node` (`uid=1000`), and sets `CHATZY_DISABLE_DOTENV=1` + `DEV_PRINT_OTP=false` + `NODE_ENV=production`. Step 1.22A Docker verification ([STEP1.22-DOCKER-FLY-VALIDATION-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.22-DOCKER-FLY-VALIDATION-REPORT.md)) confirmed **`261 MB`** disk / **`64.8 MB`** image content, PID 1 `/sbin/tini`, non-root `uid=1000`, and clean `771 ms` `SIGTERM` exit.
- **Exclusion Guarantees (`backend/.dockerignore`):** [backend/.dockerignore](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/.dockerignore#L1-L33) excludes `.env*`, `*.cfg`, `*.pem`, `*.key`, `*.sql`, `tests`, `scripts`, `migrations`, `docs`, `fly.toml`, `Dockerfile*`, and `src/staging-*`.
- **CRITICAL BUILD PATH REQUIREMENT:** Render defaults to looking for `./Dockerfile` at repository root. Deploying chatZy cleanly on Render **requires** setting **Root Directory = `backend`** (and Dockerfile Path = `Dockerfile`) in Render service settings. Using repo root as Docker build context with `Dockerfile Path = backend/Dockerfile` instead would mismatch `COPY package.json` paths and risk bypassing `backend/.dockerignore`.

### 3.2 `PORT`, `0.0.0.0` Binding & Node `keepAliveTimeout` (Task 3)
- [backend/Dockerfile](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/Dockerfile#L17-L20) sets `HOST=0.0.0.0` and fallback `PORT=8080`. [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js) reads `process.env.PORT` (`0..65535`) and [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L655) / [L1139](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L1139) bind `httpServer.listen(port, host)`. Render's injected `PORT` (typically `10000`) overrides Dockerfile `PORT=8080` at container start cleanly.
- **Unconfigured `keepAliveTimeout` (`5,000 ms` Node Default):** Search across `backend/src/` confirmed **zero** settings for `httpServer.keepAliveTimeout` or `httpServer.headersTimeout`. Render documentation explicitly warns that Node's `5,000 ms` default `keepAliveTimeout` can close idle pooled TCP sockets simultaneously with Render load-balancer reuse, causing sporadic HTTP **`502 Bad Gateway`** or `ECONNRESET` errors unless increased (`keepAliveTimeout >= 65000`, `headersTimeout >= 66000`).

### 3.3 `/api/ready` Health Check & Startup Sequence (Task 4)
- [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L119-L132) serves `GET /api/ready` **before** `/api` rate limiting with `Cache-Control: no-store`, zero DB calls, and `O(1)` memory inspection (`200` for `DISABLED`/`READY`, `503` for `STARTING`/`RECOVERING`/`DRAINING`/`CLOSED`/`UNAVAILABLE`).
- Render's HTTP Health Check Path `/api/ready` (`5s` per-probe timeout) matches this contract cleanly.
- **Cold-Boot Order Caveat:** Both `createDisabledRuntime.start()` ([runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L643-L657)) and enabled `start({ listenBeforeRecovery = false })` ([runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L1148-L1231)) execute TiDB SQL checks (`SELECT 1` + `auth_sessions LIMIT 0`, plus prior-epoch recovery when enabled) **before** calling `httpServer.listen(port, host)`. Under `0.1` CPU + TiDB cold TLS connect, port binding lags a few seconds behind process start, though once open `/api/ready` responds immediately in `< 1 ms`.

### 3.4 WebSockets & Socket.IO Handling (Task 5)
- [socket.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js#L7-L11) enables `transports: ['websocket', 'polling']`, `10,000`-byte `maxHttpBufferSize`, and exact `origins` checks. [controller.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js#L480-L489) opens connections with `transports: ['polling', 'websocket']`, `withCredentials: true`, and `retries: 0`.
- Render supports public WebSocket upgrades without fixed lifetime caps.
- **Two Operational Effects:**
  1. In Phase 0 (`MATCHMAKING_ENABLED=false`), [controller.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js#L738-L743) queries `GET /api/health`, sees `enabled !== true`, and **immediately disconnects/suppresses Socket.IO** (`teardownSocket`), meaning WebSockets are unused during Phase 0 staging!
  2. When `MATCHMAKING_ENABLED=true`, Socket.IO's polling-first upgrade can fail mid-handshake if traffic splits across `v1`/`v2` during Render's overlapping deploy window (no sticky session routing when replacing instances). Furthermore, active Engine.IO heartbeats (25s default `pingInterval`) count as inbound WS traffic on Render Free, preventing 15-minute idle spin-down whenever any client tab remains open.

### 3.5 Idle Spin-Down, Matchmaking Restart Impact & Single-Instance Safety (Tasks 6–7)
- **Single-Instance Requirement vs Mandatory Overlapping Deploys (`BLOCKER` for Phase 1):**
  - ChatZy's queues, `RoomManager` rooms, `SessionFences`, `RequestLedger`, `SafetyCoordinator`, and `sessionEvents` live exclusively in process memory ([policy.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/policy.js), [session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L93-L106)).
  - Render Free lacks persistent disks, forcing **zero-downtime overlapping deploys** on every deploy or rebuild: `v2` starts and runs startup logic **before** `v1` receives `SIGTERM` (after `/api/ready` succeeds on `v2`).
  - With `MATCHMAKING_ENABLED=true`, `v2` executes `staleCandidates`/`classifyInterrupted` against `MATCHMAKING_DEPLOYMENT_ID` **before** `/api/ready` even starts serving ([runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L1148-L1231)), immediately aborting `v1`'s live in-progress matches while students are still active on `v1`, splitting matchmaking pools across two nodes, and doubling TiDB pool demand (`2 x 8 = 16`).
  - While `server-lifecycle.js` drains cleanly inside `5–7s` (well inside Render's `60s` `SIGTERM -> SIGKILL` grace window), Render's overlap happens at startup *before* draining `v1`, so graceful shutdown of `v1` cannot prevent dual-instance epoch collision.
  - Even with `MATCHMAKING_ENABLED=false`, overlapping deploys briefly split `express-rate-limit` counters across `v1`/`v2` and prevent cross-instance `onSessionRevoked` notifications (safe on Phase 0 API routes because `/api/auth/me` and DB tokens validate directly against TiDB `auth_sessions`). Manual workaround on Free deploys: explicitly suspend the service (`Settings -> Suspend`), wait for drain, and redeploy—unsuitable for automated CI pushes or crash restarts.
- **Idle Spin-Down Impact:** After `15` minutes idle, Render destroys container RAM cleanly—wiping in-memory IP rate limits, `SessionFences`, queues, rooms, and forcing `~30–60s` wake times on the next hit. Cold wakes trigger [controller.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js#L23-L24)'s `4,000 ms` `/api/health` and `3,000 ms` initial-state timeouts (reporting `"Matchmaking service is temporarily unreachable."`) and hang [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L47-L51)'s un-retried `/api/auth/me` check until a reload occurs post-boot.

### 3.6 Memory (`512 MB` RAM) & `0.1` Shared CPU Assessment (Task 8)
- **Measured Offline & Live RSS Footprint:**
  - **Live 10-student Stage 6 runtime (`TiDB` TLS pool active):** Post-warmup **`79.75 MiB`** (`83,628,032 B`), peak **`82.70 MiB`** (`86,720,512 B`, `+2.95 MiB` delta) in [STEP1.7B-STAGE6-LIVE-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.7B-STAGE6-LIVE-REPORT.md#L116-L117). Leaves **`~429 MiB` (`>83%`)** free margin under Render's `512 MB` limit.
  - **Single-process 250-client stress benchmark (server + 250 mock clients in one Node heap):** Peak RSS **`308.1211 MiB`** ([STEP1.7A-250-DIAGNOSTIC-RESULT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.7A-250-DIAGNOSTIC-RESULT.md#L20)) / `306.46 MB` (`unit6` fresh telemetry run), confirming memory bounds are well-contained even at extreme synthetic load.
- **`0.1` Shared vCPU Bottleneck:** Render Free gives `10%` of one CPU core (`0.1` CPU). Combined with `connectionLimit: 8` ([db.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js)) and strict `3,000 ms` `sqlCall` / `5,000 ms` reservation / `8,000 ms` handler deadlines ([deadline.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/deadline.js)), cold V8 JIT compilation, TLS handshakes, and JSON/JWT surges can stall the event loop much sooner than RAM fills. CPU throttling—not `512 MB` RAM—is the primary performance constraint on Render Free.

### 3.7 TiDB Cloud TLS Connectivity & Egress IP Security (Task 9)
- `node:22-alpine` includes `ca-certificates` ([Dockerfile](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/Dockerfile#L6)), and [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js) enforces `DB_SSL='true'` (`minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true`) in production. Render's `singapore` region pairs cleanly with TiDB Cloud Singapore (`ap-southeast-1`) over low single-digit millisecond regional links.
- **Dynamic Outbound Egress IPs:** Render Free uses shared dynamic regional outbound IP pools (static outbound IPs are a paid add-on). TiDB Cloud staging firewall rules must therefore allow Render's published Singapore outbound IP ranges rather than a single static `/32` IP, relying on mandatory strict TLS verification + isolated `.stage_app` least-privilege DML credentials + strict separation from protected `chatzy-db` and disposable `chatzy-step17b-test`.

### 3.8 Cookies (`COOKIE_SAMESITE`), CORS, CSRF & `TRUST_PROXY_HOPS` (Task 10)
- **Same-Site vs Cross-Site Cookies:** [session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L13-L19) sends `HttpOnly`, `Secure` (production), `Path=/`, `Max-Age=7d`, and `SameSite=config.cookieSameSite` (`lax` default in [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L83-L86); cleared identically on `/logout` in [auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L183-L185)).
  - Because `pages.dev` and `onrender.com` are on the Public Suffix List, **`COOKIE_SAMESITE=lax` breaks authentication on raw default domains (`*.pages.dev` calling `*.onrender.com`)**.
  - **Required fix:** Use same-site custom subdomains (`app-staging.<domain>` -> Cloudflare Pages, `api-staging.<domain>` -> Render) with `COOKIE_SAMESITE=lax`. Using `COOKIE_SAMESITE=none` without custom domains fails in Safari/Firefox/privacy-hardened Chrome third-party cookie blocking and weakens CSRF cookie isolation.
- **CORS & Origin Mutation Guards:** [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L99-L115), [socket.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js#L8,L23), and [safety/routes.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/src/safety/routes.js#L29-L32) validate `WEB_ORIGINS` strictly with `credentials: true` and block browser non-`GET/HEAD/OPTIONS` mutations whose `Origin` mismatches `WEB_ORIGINS`. Works identically behind Render proxies.
- **`TRUST_PROXY_HOPS` Misconfiguration Risk:** [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js) defaults `TRUST_PROXY_HOPS=0`, so [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L98) skips `app.set('trust proxy', ...)` and attributes all traffic to Render's reverse-proxy IP—breaking `/api` (`150/15m`), `/request-otp` (`5/15m`), and `/verify-otp` (`20/15m`) IP quotas (`one user exhausts quota for everyone`). Because Render routes public requests through Cloudflare and Render's load balancer (adding external Cloudflare proxy if orange-clouded), `TRUST_PROXY_HOPS` (`1`, `2`, or `3` depending on DNS-only vs Cloudflare proxied custom domain + Render internal proxy layers) **must be verified empirically against live response/audit headers on staging before opening access**, avoiding both `0` (shared quota DoS) and over-trust (client `X-Forwarded-For` spoofing).

### 3.9 Frontend Cloudflare Pages, `VITE_API_URL` & CSP `_headers` (Task 11)
- [frontend/vite.config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/vite.config.js), [prod-origin.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/prod-origin.js), [build-config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/build-config.js), and [frontend/public/_headers](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/public/_headers#L1-L21) validate `VITE_API_URL` (`https://...` bare origin, rejecting localhost/paths/queries) and rewrite `connect-src 'self'` -> `connect-src 'self' https://<api-host> wss://<api-host>` at Vite build time.
- **Cold-Wake UX Gap:** No automatic retry or waking-state handler exists in [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L10-L24,L47-L51) (`api('/auth/me')`) or [controller.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js#L23-L24) (`DEFAULT_HEALTH_TIMEOUT_MS = 4000`) to handle Render Free's `~30–60s` cold-start window gracefully.

### 3.10 Monthly `750`-Hour Compute Quota & `5 GB` Bandwidth Risks (Task 12)
- **`750` Free Instance Hours / Month:**
  - `1` month = `720h` (`30d`) to `744h` (`31d`). A single service sleeping after `15m` idle uses roughly `50–150h/mo` during sporadic QA testing—well below `750h`.
  - **Workspace Exhaustion Vectors:** (a) The `750h` pool is **shared across every Free web service/worker/cron in the Render workspace** (`2` active services can hit `750h` in ~`15.6` days and suspend **all** free services until month-end); (b) Open idle tabs with active Engine.IO `pong` packets (`MATCHMAKING_ENABLED=true`) or external keep-warm pings (`<15m`) hold uptime near `720–744h/mo`, leaving virtually zero margin (`<= 6h` in 31-day months) for any other workspace Free service.
- **Outbound Bandwidth (`5 GB/mo` Free/Hobby Workspace):** Static frontend bundles stay on **Cloudflare Pages Free** (unlimited static bandwidth per [STEP1.21-STAGING-INFRASTRUCTURE-READINESS-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.21-STAGING-INFRASTRUCTURE-READINESS-REPORT.md#L177)), restricting Render outbound transfer to JSON auth payloads and `<= 10 KB` WS messages (`very low <1 GB/mo` risk under controlled student QA; unthrottled abuse could exhaust `5 GB`, suspending free services without overage charges while no payment method is linked).

---

## 4. Required Changes Identified (Not Implemented in Step 1.23B)

All items below are documented for future implementation/authorization **only**; zero source, config, `.env`, or cloud edits were performed in this audit.

| Category | Exact Target | Required Change | Required For |
|---|---|---|---|
| **Render Dashboard / Blueprint** | Service Settings | Set **Root Directory = `backend`**, **Dockerfile Path = `Dockerfile`**, **Region = `singapore`**, **Health Check Path = `/api/ready`** | Phase 0 & any Render deploy |
| **Render Env & Domain** | `WEB_ORIGINS`, `VITE_API_URL`, `COOKIE_SAMESITE` | Provision same-site custom subdomains (`app-staging.<domain>`, `api-staging.<domain>`) with `COOKIE_SAMESITE=lax`, `WEB_ORIGINS=https://app-staging.<domain>`, and matching `VITE_API_URL` *(or temporary `COOKIE_SAMESITE=none` if temporarily using `.pages.dev` + `.onrender.com`)* | Phase 0 login cookies |
| **Render Env Proxy Hop Count** | `TRUST_PROXY_HOPS` | Set verified integer hop count (`1`, `2`, or `3` based on live staging `X-Forwarded-For` inspection; **never leave `0`** in prod behind Render proxies) | Phase 0 rate limiting integrity |
| **TiDB Cloud Staging Firewall** | Staging IP Access List | Allowlist Render Singapore regional outbound IP CIDRs (not static single IP) for staging cluster only | Phase 0 TiDB connectivity |
| **Backend HTTP Keep-Alive** | [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js) / [server.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server.js) | Set `httpServer.keepAliveTimeout = 65000` (or `120000`) and `httpServer.headersTimeout = 66000` (`> keepAliveTimeout`) to stop upstream `502` races | Reliability under Render proxy |
| **Frontend Cold-Wake UX** | [controller.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js#L23-L24), [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L47-L51) | Add cold-start retry/waking state or extend initial cold-wake health wait past `4,000 ms` / `3,000 ms` on Free spin-down environments | Free tier usability after `15m` sleep |
| **Phase 1 Matchmaking Host / Architecture** | Deployment Host OR Distributed State | **Cannot be solved by Render Free env tweaks:** Either host `MATCHMAKING_ENABLED=true` on a single-instance stop-before-start always-on compute target (e.g., paid Fly Machine with `deploy-fly-single.mjs` or single VM) OR migrate queues/rooms/`SessionFences`/rate-limits/epoch coordination to shared external state (Redis) | Enabling `MATCHMAKING_ENABLED=true` |

---

## 5. Offline Verification Executed After Inspection

No source or configuration files were modified; offline test suites confirmed clean workspace baseline compatibility:

| Command | Result | Exact Counts / Duration |
|---|---|---|
| `npm --prefix backend test` | **PASS** (`exit 0`) | **`881` passed**, `0` failed, `0` skipped (`46,923.348 ms`), including `hosting-config.test.js` & `step18-server-wiring.test.js` |
| `npm --prefix frontend test` | **PASS** (`exit 0`) | **`96` passed**, `0` failed, `0` skipped (`33,056.336 ms`), including `hosting-stage2.test.js` & controller tests |

*(Note: `MATCHMAKING_ENABLED=false` remains preserved across repository defaults; `backend/.env` and `frontend/.env` remain unmodified; zero TiDB/Render/Resend connections occurred.)*

---

## 6. Final Audit Decision

- **Final Status:** **`STEP1.23B_PASS_WITH_WARNINGS`**
- **GO / NO-GO Breakdown:**
  1. **GO (Conditional — Limited Phase 0 Staging Only):** Render Free (`singapore`, `Root Directory = backend`, `/api/ready`, `MATCHMAKING_ENABLED=false`, custom same-site subdomains, verified `TRUST_PROXY_HOPS`, Render Singapore TiDB CIDR allowlist, and future `keepAliveTimeout >= 65s` fix) is a viable **`$0` no-card staging environment** for verifying Docker boot, TiDB connectivity, OTP/session auth, and Cloudflare Pages integration—provided the team explicitly accepts `~30–60s` cold starts (`4s` client timeout failures until reloaded after wake) and avoids overlapping workspace Free services.
  2. **NO-GO (Phase 1 Matchmaking Staging & Production):** Render Free is **unsafe and incompatible when `MATCHMAKING_ENABLED=true`** because diskless overlapping deploys execute prior-epoch recovery in `v2` while `v1` is still serving active matches, `15`-minute spin-downs destroy in-memory queues/rooms/`SessionFences`, and `0.1` shared CPU heightens deadline timeout risk under concurrent matchmaking load.
