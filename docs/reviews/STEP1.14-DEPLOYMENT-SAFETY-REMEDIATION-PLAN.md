# chatZy — Step 1.14 Deployment Safety Remediation Plan

- **Date:** `2026-12-22`
- **Branch:** `feature/phase1-step1.6`
- **Scope:** Planning and technical investigation only, addressing all blockers (`B1–B3`) and warnings (`W1–W4`) identified in [STEP1.13-INDEPENDENT-DEPLOYMENT-AUDIT-REPORT.md](STEP1.13-INDEPENDENT-DEPLOYMENT-AUDIT-REPORT.md).
- **Strict Safety Rules Honored:** Zero edits to application code, Dockerfiles, `.dockerignore`, `fly.toml`, `wrangler.toml`, `_headers`, frontend files, tests, schemas/grants, or `.env` files; zero TiDB connections; zero cloud provisioning, emails, deployments, or Git commits. *(Note: [runtime.js](../../backend/src/matchmaking/runtime.js) is the actual runtime module; `backend/src/runtime.js` does not exist in this repository.)*

---

## 1. Executive Summary & Final Status

### Final Status: **`STEP1.14_PLAN_READY_WITH_WARNINGS`**

The remediation plan below resolves every architectural deployment blocker (`B1`, `B2`, `B3`) and hardening warning (`W1–W4`) identified in Step 1.13 across six cohesive areas (`Areas A–F`):

- **Area A (Readiness vs Liveness):** Introduce unauthenticated read-only `GET /api/ready` (zero DB queries) distinguishing `READY` (`200`) from `RECOVERING`, `DRAINING`, and startup/unready states (`503`), while leaving `GET /api/health` unchanged for browser `controller.js` notices. Update Fly HTTP checks and Docker `HEALTHCHECK` (with explicit timeout) to probe `/api/ready`.
- **Area B (Guaranteed Stop-Old-Before-Start-New Single Instance):** Replace `fly.toml` `rolling`/`max_unavailable = 1` reliance with `strategy = "immediate"` **plus** a dedicated idempotent stop-before-start deploy script enforcing a deploy lock, `machines <= 1` assertion (`--ha=false`), `fly machine stop` + `fly machine wait --state stopped`, external `/api/ready` non-200 confirmation before starting the replacement, image update/start on the single Machine, and post-deploy `/api/ready` + 1-Machine invariant verification.
- **Area C (Docker Build Hardening):** Convert [backend/.dockerignore](../../backend/.dockerignore) to recursive deny-by-default/explicit-allowlist (`**/.env*`, `**/*.cfg`, etc.) and exclude CLI migration/test-helper modules from runtime image copies after dependency trace verification.
- **Area D (Fail-Closed `VITE_API_URL`):** Validate `VITE_API_URL` cleanly inside [frontend/vite.config.js](../../frontend/vite.config.js) on `command === 'build'` so `vite build` fails with a diagnostic error when `VITE_API_URL` is omitted or resolves to `localhost`, while keeping `npm run dev` and local Playwright E2E untouched.
- **Area E (Cloudflare Headers & CSP):** Add `Cache-Control: public, max-age=0, must-revalidate` for `/` alongside `/index.html`, explicit public asset rules, and a verified Content-Security-Policy permitting Google Fonts (`fonts.googleapis.com` / `fonts.gstatic.com`), `'self'` Vite assets, and per-environment `https:` + `wss:` API origins.
- **Area F (Cookies, `WEB_ORIGINS`, Proxy Trust & Origin Lockdown):** Enforce same-site staging subdomains (`app-staging.<domain>` + `api-staging.<domain>`) with host-only `HttpOnly; Secure; SameSite=lax` cookies, `TRUST_PROXY_HOPS="1"` for DNS-only Fly Proxy TLS, and mandatory origin lockdown before ever enabling `TRUST_PROXY_HOPS="2"` behind Cloudflare proxy.

`READY_WITH_WARNINGS` reflects three remaining external-CLI items that cannot execute offline on this host prior to implementation/CI verification: local Docker image execution, `flyctl` JSON/exit-code exact behavior against live Fly Machines API v2, and live Cloudflare Pages custom header/CSP inspection on staging.

---

## 2. Evidence, Step 1.13 Findings & Root Causes

| ID | Step 1.13 Finding | Observed Code / Config Evidence | Root Cause |
|---|---|---|---|
| **B1** | Health checks treat `RECOVERING` and `DRAINING` containers as healthy | In [runtime.js](../../backend/src/matchmaking/runtime.js#L126-L134), `app.get('/api/health', ...)` sits **above** the `isDraining()` middleware and returns HTTP `200` with JSON `{ ok: true, service: 'chatzy-api', availability }`. [fly.toml](../../backend/fly.toml) `[[http_service.checks]]` and [Dockerfile](../../backend/Dockerfile) `HEALTHCHECK` test only HTTP `2xx` status. | `/api/health` intentionally serves machine-readable JSON states over HTTP `200` so `controller.js` `classifyHealthResponse` can inform browser users; using the same endpoint as an infrastructure load-balancer/container readiness probe leaves `RECOVERING` and `DRAINING` treated as `200` healthy. |
| **B2** | Fly config cannot prevent overlapping backend processes during deploys or HA launch | [fly.toml](../../backend/fly.toml) uses `[deploy] strategy = "rolling"`, `max_unavailable = 1`, `min_machines_running = 1`. Meanwhile `fly launch`/`fly deploy` defaults to `--ha=true` (`2` Machines), and `runtime.js` holds queues/rooms/rate limits in RAM and runs startup epoch recovery (`idx_matches_recovery`). | `fly.toml` has no `max_machines = 1` schema field (`min_machines_running` is only a lower bound). With `>= 2` Machines, `max_unavailable = 1` intentionally keeps `(N - 1)` old instances serving traffic concurrently while booting replacements; even `strategy = "immediate"` updates existing multi-machine fleets and skips post-start health waits unless wrapped by an external single-instance orchestrator. |
| **B3** | Container & provider CLI verification unexecuted locally | `docker`, `fly`/`flyctl`, and `wrangler` CLIs are absent from the local Windows host ([STEP1.13-INDEPENDENT-DEPLOYMENT-AUDIT-REPORT.md](STEP1.13-INDEPENDENT-DEPLOYMENT-AUDIT-REPORT.md)). | Offline Windows workstation lacked container daemon and provider CLIs, leaving built Alpine `USER node` runtime checks, `npm ci` inside Linux, and `fly config validate` unverified. |
| **W1** | Root `/` cache control & CSP absent in Cloudflare `_headers` | [frontend/public/_headers](../../frontend/public/_headers) defines `Cache-Control: no-cache` on `/index.html`, omitting `/`, and sets `nosniff`, `DENY`, and `Referrer-Policy` without `Content-Security-Policy`. Note [styles.css](../../frontend/src/styles.css#L1) `@import`s Google Fonts CSS (`fonts.googleapis.com` -> `fonts.gstatic.com`). | `_headers` rules match literal request paths; browser visits to `/` do not match `/index.html`. CSP must also permit `styles.css`'s Google Fonts import and environment-specific REST/WebSocket URLs. |
| **W2** | Silent `localhost` fallback in Vite production builds | [App.jsx](../../frontend/src/App.jsx#L5), [controller.js](../../frontend/src/matchmaking/controller.js#L22), and [useMatchmaking.js](../../frontend/src/matchmaking/useMatchmaking.js#L8-L10) fall back to `'http://localhost:4000'` when `VITE_API_URL` is undefined; [vite.config.js](../../frontend/vite.config.js) performs zero build validation. | Vite statically injects `import.meta.env.VITE_API_URL` (undefined -> fallback) without build-time validation, allowing misconfigured Cloudflare Pages deploys to exit `0` shipping `localhost:4000`. |
| **W3** | `COOKIE_SAMESITE = "lax"` breaks cross-site `pages.dev` + `fly.dev` staging auth | [session.js](../../backend/src/session.js#L13-L19) sets host-only `httpOnly`, `secure: nodeEnv === 'production'`, `sameSite: config.cookieSameSite`. [fly.toml](../../backend/fly.toml) sets `COOKIE_SAMESITE = "lax"`. | `.pages.dev` and `.fly.dev` are distinct Public Suffix List domains; browsers withhold `SameSite=lax` cookies on cross-site `fetch(..., { credentials: 'include' })` and Socket.IO polling/WS requests until same-site custom subdomains exist. |
| **W4** | Proxy hop mismatch & `.fly.dev` origin bypass risk; `.dockerignore` depth | `fly.toml` sets `TRUST_PROXY_HOPS = "1"` and `[env]` sets `MATCHMAKING_ENABLED = "false"`; `.dockerignore` uses non-recursive globs and `Dockerfile` `COPY src ./src` includes CLI migration/preflight helpers; note Fly `secrets` override `[env]`. | `TRUST_PROXY_HOPS = "1"` breaks rate-limiting IP extraction under Cloudflare proxy (needs `"2"` + origin firewall blocking direct `*.fly.dev` bypass); mixing `MATCHMAKING_ENABLED` across `[env]` and `fly secrets` creates precedence confusion. |

---

## 3. Area A — Application Readiness Design (`GET /api/ready`)

### Behavioral Matrix Across Lifecycle States

Verify exact source state behavior from [runtime.js](../../backend/src/matchmaking/runtime.js#L580-L710) (disabled runtime) and [runtime.js](../../backend/src/matchmaking/runtime.js#L1085-L1355) (enabled runtime) plus [server-lifecycle.js](../../backend/src/server-lifecycle.js):

| Lifecycle State | Disabled Mode (`enabled=false`) | Enabled Mode (`enabled=true`) | `GET /api/health` *(Preserved)* | **`GET /api/ready` *(New)*** |
|---|---|---|---|---|
| **Boot / DB Verify / Recovering** *(before `started = true` or `availability === 'RECOVERING'`)* | `started=false`, `phase='STOPPED'` | `availability='RECOVERING'` (including startup retry / exhausted recovery budget when `listenBeforeRecovery=true` or `!preflightClean`) | HTTP `200` (`availability` JSON or basic `{ ok: true }`) | **HTTP `503`** `{ ok: false, ready: false, status: 'RECOVERING' }` (or `'STARTING'`) |
| **Normal Active Service** | `started=true`, `phase='DISABLED'`, `!draining`, `listening` | `started=true`, `availability='READY'`, `!draining`, `listening` | HTTP `200` (`availability: 'READY'` or disabled JSON) | **HTTP `200`** `{ ok: true, ready: true, mode: enabled ? 'matchmaking' : 'phase0' }` |
| **Startup Failure (`startFailed`)** | `draining=true`, `phase='DRAINING' -> 'CLOSED'` | `draining=true`, `availability='DRAINING'` | HTTP `200` if reachable momentarily before close | **HTTP `503`** `{ ok: false, ready: false, status: 'DRAINING' }` |
| **Graceful Drain (`SIGTERM`/`SIGINT`)** | `isDraining() === true`, `phase='DRAINING'` | `isDraining() === true`, `availability='DRAINING'` | HTTP `200` (`availability: 'DRAINING'`) *(browser UI uses this)* | **HTTP `503`** with `Connection: close`, `{ ok: false, ready: false, status: 'DRAINING' }` |

### Readiness Definition Distinction (Matchmaking Availability vs HTTP Availability)
- **Why `GET /api/ready` MUST reflect `READY` (not merely HTTP listening) when `MATCHMAKING_ENABLED=true`:**
  - When `enabled === true` and `engine.state.availability === 'RECOVERING'` (e.g., `start()` caught a recoverable recovery batch boundary with `requireReadyOnStart = false`), Express is listening for auth calls **but** matchmaking joins, safety actions, and active room creation fail/hold in `RECOVERING`. Treating `RECOVERING` as `200 READY` causes deployment verification scripts and load balancers to falsely pass deployments whose startup recovery never completed!
  - Conversely, when `enabled === false` (`MATCHMAKING_ENABLED=false`, Phase 0 fallback mode), `matchmaking` is intentionally absent (`phase === 'DISABLED'`), so HTTP/auth readiness (`started && !isDraining() && httpServer.listening`) IS the ready state (`200`).
- **Zero DB Queries & Zero Secret Exposure:**
  - `GET /api/ready` reads ONLY in-memory closures (`isDraining()`, `isReady()` boolean helper inspecting `started`, `httpServer.listening`, `phase` / `getAvailability()`). It **never** acquires a pool connection or calls `admission`, never executes SQL, and never echoes error codes, deployment IDs, hostnames, env vars, or stack traces.
- **Route Ordering in `buildExpressApp()` ([runtime.js](../../backend/src/matchmaking/runtime.js#L126-L135)):**
  - Mount `app.get('/api/health', ...)` first (preserving exact JSON contract for frontend `controller.js`).
  - Mount `app.get('/api/ready', ...)` directly alongside `/api/health` (before the generic `503 Server shutting down` draining middleware) so `GET /api/ready` returns deterministic `200` / `503` `{ ok, ready, status }` JSON cleanly even on keep-alive connections!
- **Docker & Fly Health-Check Updates:**
  - **[Dockerfile](../../backend/Dockerfile):** Update `HEALTHCHECK` command to target `/api/ready` with explicit request timeout (`signal: AbortSignal.timeout(4000)`) and matching `--timeout=5s --start-period=15s --interval=30s --retries=3` (`exec` node `fetch`). Failure triggers container unhealthy status without touching running app state unless orchestrator intervenes.
  - **[fly.toml](../../backend/fly.toml):** Update `[[http_service.checks]]` `path = "/api/ready"`, `grace_period = "15s"`, `interval = "15s"`, `timeout = "5s"`. Notice if `stop-before-start` boots a new Machine that remains stuck in `RECOVERING`, `fly machine wait --state settled` will fail the readiness check instead of routing users into broken traffic.

---

## 4. Area B — Guaranteed Single-Instance Deployment Procedure

### Verified Official Fly.io Behavior vs Unverified CLI Details

Inspected from official `fly.io/docs`:
- **`fly launch` / `fly deploy` `--ha` default:** Provisions `2` Machines (`--ha=true`) unless **`--ha=false`** is passed explicitly. `fly.toml` supports no `max_machines` cap (`min_machines_running = 1` sets only a minimum).
- **`[deploy] strategy = "rolling"` & `max_unavailable = 1`:** Controls batch outage tolerance across existing Machines; whenever `>= 2` Machines exist, `max_unavailable = 1` keeps `(N - 1)` old Machines **running simultaneously** while replacements start — **unsafe** for chatZy.
- **`[deploy] strategy = "immediate"`:** Replaces all existing Machines immediately without waiting for staggered health checks (`canary` and `bluegreen` explicitly boot parallel Machines and are strictly unsafe). However, **`strategy = "immediate"` alone still does not guarantee `count === 1`**, still does not block overlapping CLI/CI runs, and skips post-start health check gating!
- **`fly machine list --json` (or `fly machines list --json`):** Returns JSON array of all Machine objects (IDs, regions, states: `created`, `started`, `stopped`, `replacing`, etc.).
- **`fly machine stop <id>` + `fly machine wait <id> --state stopped --wait-timeout <duration>`:** `fly machine stop` issues `kill_signal` (`SIGTERM`) asynchronously and returns before exit unless followed by `fly machine wait --state stopped`.
- **`fly deploy --build-only --push` & `fly deploy --image <ref>`:** Separates remote Docker image build + push to `registry.fly.io/<app>` from runtime Machine replacement.
- **`fly machine update <id> --image <ref> --skip-start` & `fly machine start <id>` + `fly machine wait <id> --state settled`:** Updates image/config cleanly on a `stopped` Machine (`--skip-start`), then starts that single Machine explicitly (`fly machine start`), then blocks until started and HTTP checks pass (`--state settled`). *(Note: Verify exact non-interactive flags/JSON fields `--image-label` and `fly machine update --skip-start --yes` against the target `flyctl` version during CI script implementation.)*
- **`fly scale count 1`:** Enforces Machine count when scaling down/adjusting regions.

### Four-Layer State Distinction (Never Conflate)

| Layer | Definition on Fly.io | What Can Go Wrong If Unchecked |
|---|---|---|
| **1. Desired Machine count** | Single-process architectural invariant (`1`) documented for `chatzy-api` | `fly.toml` has no `max_machines = 1` setting; human error or default `--ha=true` breaks it. |
| **2. Machines that exist** | Total rows returned by `fly machines list --json` (including `stopped`, `created`, `replacing`) | An extra `stopped` standby Machine can auto-wake on deploy or manual `fly machine start` and boot a `2nd` live epoch! |
| **3. Machines that are started** | Machines whose state is not `stopped`/`destroyed` (`started`, `starting`, `stopping`) | During `SIGTERM` drain (`kill_timeout = "15s"`), an old `stopping` Machine is still running Node + holding TiDB connections/epoch locks until state === `'stopped'`. |
| **4. Processes actually serving traffic** | Started Machine passing Fly Proxy routing/HTTP checks (or still completing in-flight drain) | Starting Machine B before Machine A finishes closing TiDB pool/sockets guarantees two live processes accessing the same `MATCHMAKING_DEPLOYMENT_ID` simultaneously! |

### Guaranteed Stop-Old-Before-Start-New Deployment Sequence

Implemented via a dedicated repo deployment wrapper script (e.g., future `scripts/deploy-fly-single.mjs` or `.github/workflows` job calling `flyctl` sequentially with **`concurrency: { group: "fly-deploy-<env>", cancel-in-progress: false }`** so a concurrent deploy waits/queues instead of cancelling mid-stop!):

```mermaid
flowchart TD
  S1["1. Acquire single-flight CI/local lock (no cancel-in-progress)"] --> S2["2. Build & push immutable image only (fly deploy --build-only --push)"]
  S2 --> S3["3. Inspect fleet: fly machines list --json"]
  S3 -->|"count > 1 (or unexpected state)"| ABORT["ABORT FAIL-CLOSED (Zero changes made)"]
  S3 -->|"count == 0 (first bootstrap)"| BOOT["Bootstrap 1 Machine: fly deploy --ha=false --image <ref> --strategy immediate"]
  S3 -->|"count == 1 (existing machine id)"| STOP["4. Graceful stop: fly machine stop <id>"]
  STOP --> WAIT_STOP["5. Block until state == stopped: fly machine wait <id> --state stopped"]
  WAIT_STOP --> VERIFY_OFF["6. Verify 0 started machines + /api/ready unavailable"]
  VERIFY_OFF --> UPD["7. Update stopped machine cleanly: fly machine update <id> --image <ref> --skip-start --yes"]
  UPD --> START["8. Start single machine: fly machine start <id>"]
  BOOT --> WAIT_READY["9. Wait settled + poll HTTPS GET /api/ready == 200"]
  START --> WAIT_READY
  WAIT_READY -->|"timeout / 503"| RB_ALERT["HALT & trigger single-instance rollback using stopped->previous-digest"]
  WAIT_READY -->|"200 READY & fly machines list == 1"| OK["Deployment COMPLETE"]
```

### Numbered Enforcement & Rollback Design
1. **Mutual Exclusion:** CI workflow sets `cancel-in-progress: false` per target app (`chatzy-api-staging`), plus local operator wrapper checks/acquires advisory lock so two operators cannot interleave `stop` and `start`.
2. **Pre-Build Before Downtime:** `fly deploy --build-only --push` compiles & pushes the image **before** stopping the live student session Machine, keeping outage strictly bounded to `drain (~5-7s) + start (~5s)` instead of minutes of `npm ci` build time!
3. **Hard `count > 1` Abort:** If `fly machines list --json` returns `> 1` Machine (any state) OR non-`sin` region, the script aborts immediately without stopping or starting anything (`MACHINE_COUNT_VIOLATION`).
4. **Zero-Overlap Gate:** Only after `fly machine wait <id> --state stopped --wait-timeout 45s` succeeds AND a fresh `fly machines list --json` confirms all existing Machines have `state === 'stopped'` + `curl`/`fetch /api/ready` fails/returns non-200 does Step 7 update/start the replacement!
5. **Single-Instance Safe Rollback (Never Two Active Machines):**
   - *Kill-Switch:* `fly machine stop <id>` -> `wait stopped` -> update `MATCHMAKING_ENABLED=false` -> `fly machine start <id>` -> confirm `/api/ready` `200`.
   - *Previous Digest Rollback:* `fly machine stop <id>` -> `wait stopped` -> `fly machine update <id> --image <previous_known_good_image> --skip-start --yes` -> `fly machine start <id>` -> confirm `/api/ready` `200` and `fly machines list` length `=== 1`.
6. **Interruption Safety:** If deploy script aborts between Step 5 (`stopped`) and Step 8 (`start`), the fail-closed state leaves **`0` active Machines** (brief maintenance outage, **zero split-brain DB corruption**) — operator simply retries `start`/rollback after checking why the step aborted.

---

## 5. Area C — Docker Build Security Remediation

1. **Recursive `.dockerignore` Hardening ([backend/.dockerignore](../../backend/.dockerignore)):**
   - Replace flat entries with recursive glob coverage (`**/.env`, `**/.env.*`, `**/*.cfg`, `**/*.pem`, `**/*.key`, `**/*.p12`, `**/*.pfx`, `**/*.log`, `**/*.md`, `**/*.patch`, `**/tests/**`, `**/scripts/**`, `**/migrations/**`, `**/docs/**`, `**/coverage/**`, `node_modules`) so nested secrets or test fixtures anywhere in build context are excluded at Docker client upload time.
2. **Verify & Trim Unnecessary Modules Copied Into Runtime Image:**
   - **Verified Runtime Import Graph (`node src/server.js`):**
     - `server.js` -> `config.js`, `db.js`, `server-lifecycle.js`
     - `server-lifecycle.js` -> `matchmaking/runtime.js`, `matchmaking/validation.js`, `http-errors.js`, `session-cookie.js`
     - `matchmaking/runtime.js` -> all `src/matchmaking/*` (excluding `database-preflight.js`), all `src/safety/*`, `auth-routes.js`, `auth-database.js`, `auth-utils.js`, `mailer.js`, `session.js`, `session-fence.js`, `session-runtime.js`, `db-admission.js`, `socket.js`, `config.js`, `db.js`, `http-errors.js`, `session-cookie.js`.
   - **Modules NOT imported anywhere by `server.js` runtime graph:**
     - `src/test-db-env.js`, `src/staging-migration-env.js`, `src/staging-migration-sql.js`, `src/staging-migrator.js`, `src/matchmaking/database-preflight.js` (used solely by CLI scripts `scripts/*.js`, `tests/*.test.js`, and offline migration runners!).
   - **Remediation:** Keep them **excluded in Docker runtime stage** via explicit multi-stage copy or `.dockerignore` exclusions (`src/test-db-env.js`, `src/staging-migration-*.js`, `src/staging-migrator.js`, `src/matchmaking/database-preflight.js`) **only if** verified by an automated image-startup test (`node src/server.js` boot smoke check inside container + `hosting-config.test.js` AST/dependency trace check proving `server.js` never dynamically imports any excluded file).
3. **Preserve Container Invariants:** Keep `FROM node:22-alpine`, `tini`, `ca-certificates`, `npm ci --omit=dev --ignore-scripts`, `USER node` (UID `1000`), read-only `/app` (`u=rwX,go=rX`), `/tmp` available cleanly for Node, `ENV NODE_ENV=production DEV_PRINT_OTP=false`, and `HEALTHCHECK` updated to `/api/ready` with `AbortSignal.timeout(4000)`. *(Note: keep `dotenv` in `package.json` because `config.js:1` statically `import dotenv from 'dotenv'`, while no `.env` exists in image and `CHATZY_DISABLE_DOTENV=1` can additionally be set in container `ENV` for defense-in-depth).*

---

## 6. Area D — Frontend API Configuration Remediation

- **Problem:** [vite.config.js](../../frontend/vite.config.js) does not validate `VITE_API_URL`, while [App.jsx](../../frontend/src/App.jsx#L5), [controller.js](../../frontend/src/matchmaking/controller.js#L22), and [useMatchmaking.js](../../frontend/src/matchmaking/useMatchmaking.js#L8-L10) default cleanly to `'http://localhost:4000'`.
- **Proposed Remediation:**
  1. Extract a pure helper (e.g., `frontend/src/build-config.js` -> `resolveBuildApiOrigin({ command, mode, envApiUrl })`) imported by `frontend/vite.config.js` (`defineConfig(({ command, mode }) => ...)` using `loadEnv(mode, process.cwd(), 'VITE_')` with `process.env.VITE_API_URL` precedence):
     - **When `command === 'serve'`** (`npm run dev` and Playwright E2E `startViteFrontend()`): preserve default `'http://localhost:4000'` behavior uninterrupted.
     - **When `command === 'build'` (`vite build`):**
       - Reject missing/blank `VITE_API_URL` (`ERR_VITE_API_URL_MISSING`).
       - Reject non-URLs, query strings, hashes, userinfo (`user:pass@host`), non-root paths (`/api` suffix mistakes — `App.jsx` already appends `/api`), and trailing slashes cleanly (`URL` parse check).
       - Reject `localhost`, `127.0.0.1`, `::1`, `0.0.0.0`, `*.local`, and non-`https:` schemes (`http:` forbidden) with explicit diagnostic message: *"Production/staging builds require an explicit HTTPS VITE_API_URL origin and must not embed localhost."* (Add an explicit opt-in escape hatch ONLY if strictly needed for local `vite preview` testing, e.g., never defaulted on and rejecting CI/Pages unless absent!).
  2. Add direct Vitest/Node unit tests (`frontend/tests/vite-build-config.test.js`) covering missing, whitespace, `localhost`, `http://`, path/query suffix, and valid staging/prod `https://api...` origins, plus a child-process `vite build` negative test confirming non-zero exit when `VITE_API_URL` is absent or `http://localhost:4000`!

---

## 7. Area E — Cloudflare Headers, Caching & CSP Remediation ([frontend/public/_headers](../../frontend/public/_headers))

### Cache Policy Design
Verify every emitted asset class in `frontend/dist/`:
- **`/` AND `/index.html`:** Set `Cache-Control: public, max-age=0, must-revalidate` on BOTH **`/`** and **`/index.html`** (so both root navigation `/` and direct `/index.html` fetches revalidate immediately on every deploy, picking up new hashed `/assets/*` filenames; note Cloudflare Pages matches path rules literally and does not reuse `/index.html` header rules automatically for `/`).
- **`/assets/*` (`index-*.js`, `index-*.css`):** Retain `Cache-Control: public, max-age=31536000, immutable` (Vite content-hashes filenames).
- **`/chatzy-home.png`, `/chatzy-symbol.svg`:** Unhashed static branding assets in `public/`; assign moderate short cache (`Cache-Control: public, max-age=3600, must-revalidate`) so updated visuals roll out cleanly within 1 hour rather than lingering indefinitely in browser caches.

### Content-Security-Policy Analysis Against Actual Frontend Architecture
Inspected [frontend/index.html](../../frontend/index.html), [frontend/src/App.jsx](../../frontend/src/App.jsx), [frontend/src/styles.css](../../frontend/src/styles.css), [MatchmakingPanel.jsx](../../frontend/src/matchmaking/MatchmakingPanel.jsx), [SafetyActions.jsx](../../frontend/src/matchmaking/SafetyActions.jsx), and [controller.js](../../frontend/src/matchmaking/controller.js):
- **Scripts:** Pure bundled Vite module scripts from `/assets/*` — zero inline `<script>`, zero `eval()` -> `script-src 'self'`.
- **Styles:** Local `/assets/*.css` PLUS Google Fonts CSS `@import` in `styles.css:1` (`https://fonts.googleapis.com/css2?...`) — zero React inline `style=` attributes found in scan -> `style-src 'self' https://fonts.googleapis.com`.
- **Fonts:** Loaded by Google Fonts CSS from `https://fonts.gstatic.com` -> `font-src 'self' https://fonts.gstatic.com`.
- **Images:** `/chatzy-home.png`, `/chatzy-symbol.svg` (`'self'`) + `data:` allowance if needed by Vite SVG/UI CSS -> `img-src 'self' data:`.
- **API & WebSockets (`connect-src`):** Must allow exact backend origin for BOTH `https:` (REST + Socket.IO `polling`) AND `wss:` (Socket.IO `websocket` upgrade)! Because Staging (`https://api-staging.<domain>`) and Production (`https://api.<domain>`) use different API origins, **do NOT hardcode production API host into shared git `_headers` OR inject `https:` wildcard unnecessarily** — instead generate dist `_headers` cleanly via a Vite build hook/plugin using the validated `VITE_API_URL` (`https://<api-host>` + `wss://<api-host>`) so staging `_headers` pins strictly to `api-staging.<domain>` and production `_headers` pins strictly to `api.<domain>`!
- **Full Generated CSP Header:**
  ```text
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://<api-host> wss://<api-host>; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
  ```
- **Framing & Referrer:** Keep `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, and add `Permissions-Policy: camera=(), microphone=(), geolocation=()` (matching Phase 1 text-only scope; widen cleanly in Phase 2 WebRTC). Staging validation checklist: open DevTools Console & Network during login, OTP verify, Socket.IO `polling -> websocket` upgrade, and font load to confirm `0` CSP violations!

---

## 8. Area F — Cookies, CORS (`WEB_ORIGINS`) & Proxy Trust Remediation

*(Note: ChatZy configures CORS origins via environment variable **`WEB_ORIGINS`** in [config.js](../../backend/src/config.js#L69), not `CORS_ORIGIN`.)*

| Topology Stage | Domains & Edge Path | Valid Backend Cookie / Proxy Settings | Rate-Limit & CSRF Security Impact |
|---|---|---|---|
| **Recommended Staging Topology (DNS-Only -> Fly Proxy)** | Frontend: `https://app-staging.<domain>` (Cloudflare Pages). API: `https://api-staging.<domain>` (Cloudflare DNS **grey cloud / DNS-only** -> Fly Proxy TLS -> Express `:8080`). | `COOKIE_SAMESITE=lax`, `NODE_ENV=production` (`Secure: true`, `HttpOnly: true`, host-only no `Domain`), `WEB_ORIGINS=https://app-staging.<domain>`, **`TRUST_PROXY_HOPS=1`**. | **1 exact proxy hop (`Fly Proxy -> Express`)**: `express-rate-limit` sees exact real client IP cleanly; host-only `chatzy_session` cookie stays bound solely to `api-staging.<domain>` while qualifying as first-party same-site under `<domain>` (`SameSite=lax` succeeds in Safari/Chrome/Firefox!). |
| **Optional WAF Topology (Cloudflare Proxy + Fly Proxy)** | API proxied via Cloudflare orange-cloud -> Fly Proxy -> Express `:8080`. | `COOKIE_SAMESITE=lax`, `WEB_ORIGINS=https://app-staging.<domain>`, **`TRUST_PROXY_HOPS=2`** **ONLY IF direct access to `*.fly.dev` / Fly Anycast IP is blocked!** | **Bypass Risk If Unprotected:** Leaving `*.fly.dev` directly reachable lets attackers forge `X-Forwarded-For` (`1` hop injected before Fly Proxy) to evade `request-otp` (`5/15m`) & `/api` (`150/15m`) rate limits. Must enforce **Cloudflare Authenticated Origin Pulls (mTLS)** or Fly custom edge/app guard rejecting requests lacking Cloudflare cryptographic verification before setting `TRUST_PROXY_HOPS=2`. |
| **Invalid / Pre-Custom-Domain (`*.pages.dev` + `*.fly.dev`)** | Cross-site Public Suffix List domains (`*.pages.dev` vs `*.fly.dev`). | `COOKIE_SAMESITE=lax` **BREAKS AUTHENTICATION COMPLETELY** on XHR/Socket.IO. (`COOKIE_SAMESITE=none` temporary fallback fails in third-party cookie-blocking browsers like Safari.) | Must treat custom same-site domain provisioning (`app-staging.<domain>` + `api-staging.<domain>`) as a mandatory gate before staging functional sign-off or production launch. |

Additional hardening for `fly.toml` `[env]` vs `fly secrets`: Remove environment-specific flags like `MATCHMAKING_ENABLED` from `fly.toml` `[env]` (or document strict secret/env precedence, noting Fly `secrets` override `[env]`) so staging rollout toggles (`MATCHMAKING_ENABLED=false` -> `true`) live cleanly in one managed surface (`fly secrets`) without conflicting TOML defaults! Also add startup config validation / secret sync checks confirming `WEB_ORIGINS` matches exact `VITE_API_URL` counterpart (`app-staging` <-> `api-staging`).

---

## 9. Comprehensive Test, Failure-Injection & Verification Plan

| # | Requirement / Failure Scenario | Target Files & Change | Verification Layer & Pass Criteria |
|---:|---|---|---|
| **1** | **Readiness during startup (`STOPPED` / pre-listen)** | [runtime.js](../../backend/src/matchmaking/runtime.js) (`GET /api/ready` + unit test in [step18-server-wiring.test.js](../../backend/tests/step18-server-wiring.test.js)) | Unit + subprocess HTTP check with stalled DB/pre-listen probe (`listenBeforeRecovery=true`): `/api/ready` returns **`503`**, `{ ok: false, ready: false }` without querying DB. |
| **2** | **Readiness during `RECOVERING`** | `runtime.js` + [step18-server-wiring.test.js](../../backend/tests/step18-server-wiring.test.js) | Inject exhausted/paused recovery (`availability === 'RECOVERING'` with `httpServer.listening=true`): `GET /api/ready` returns **`503`**, `GET /api/health` preserves HTTP `200` `{ availability: 'RECOVERING' }`. |
| **3** | **Readiness during normal operation (`READY` / `DISABLED`)** | `runtime.js` + [step18-server-wiring.test.js](../../backend/tests/step18-server-wiring.test.js) | Real `server.js` subprocesses (`MATCHMAKING_ENABLED=false` and `MATCHMAKING_ENABLED=true`): `GET /api/ready` returns **`200`** `{ ok: true, ready: true }` with `0` SQL queries executed during the request (`admission` idle). |
| **4** | **Readiness during `DRAINING`** | `runtime.js` + [step18-server-wiring.test.js](../../backend/tests/step18-server-wiring.test.js) | Pipelined keep-alive HTTP request sent **after** `SIGTERM` / `shutdown()` begins: `GET /api/ready` immediately returns **`503`** + `Connection: close` (`status: 'DRAINING'`), while `GET /api/health` preserves `200` `{ availability: 'DRAINING' }`. |
| **5** | **Readiness after startup failure** | `runtime.js` + `server-lifecycle.test` | Mock startup schema failure (`MATCHMAKING_SCHEMA_MISSING`) / fail cleanup race: readiness transitions/stays **`503`**, process cleans pool and exits non-zero. |
| **6** | **Old Machine stopped before replacement starts** | New deploy script (e.g. `backend/scripts/deploy-fly-single.mjs`) + unit test with mocked CLI runner | Assert ordered CLI trace: `fly deploy --build-only --push` -> `fly machines list --json` (`len === 1`) -> `fly machine stop <id>` -> `fly machine wait <id> --state stopped` -> `fly machines list --json` (`state === 'stopped'`) -> `fly machine update --skip-start` -> `fly machine start <id>` -> `/api/ready` `200`. |
| **7** | **Deployment interruption recovery safety** | Deploy script unit + failure-injection tests | Simulate process abort/error immediately after `fly machine wait --state stopped` or mid-`update`: `0` extra Machines created, existing Machine stays `stopped` (`0` concurrent instances!), subsequent run handles existing `stopped` single Machine cleanly without aborting erroneously. |
| **8** | **Failed replacement health check / rollback** | Deploy script failure-injection tests | Simulate `/api/ready` timing out at `503`: script exits non-zero, does **not** spawn a 2nd Machine, and provides/executes stop-then-rollback to previous digest while preserving `count === 1`. |
| **9** | **Prevention of accidental second Machine & concurrency** | Deploy script unit test + CI concurrency config | Inject `fly machines list --json` returning `2` Machines (`[m1, m2]`): script aborts immediately (`MACHINE_COUNT_VIOLATION`) before calling `stop`/`update`/`start`; workflow file verified with `cancel-in-progress: false`. |
| **10** | **Production Vite build without / invalid `VITE_API_URL`** | `frontend/vite.config.js` + `frontend/src/build-config.js` + `frontend/tests/vite-build-config.test.js` | Unit tests + `spawnSync('vite', ['build'])` assert non-zero failure for empty, `http://localhost:4000`, `http://`, `/api`-suffixed URLs, and pass for `https://api-staging.example.invalid`, while `dev` / E2E `serve` keeps `http://localhost:4000`. |
| **11** | **Docker secret exclusion & runtime container check** | [Dockerfile](../../backend/Dockerfile), [.dockerignore](../../backend/.dockerignore), [hosting-config.test.js](../../backend/tests/hosting-config.test.js) | Offline AST/context simulation checks + **Docker CI/host gate**: `docker build`, inspect image layers (`docker run --rm --entrypoint sh ... -c 'find /app -maxdepth 3'` -> zero `.env`, tests, migrations), verify `id` is `uid=1000(node)`, verify container boots cleanly & fails `HEALTHCHECK` when DB unavailable. |
| **12** | **Cookies, `WEB_ORIGINS`, `_headers` CSP & proxy trust** | `frontend/vite.config.js` `_headers` generation, `backend/tests/production-proxy.test.js` / `hosting-config.test.js` | Unit verify generated `dist/_headers` includes `/` + `/index.html` `must-revalidate`, accurate `connect-src https://<host> wss://<host>`, `fonts.googleapis.com` / `fonts.gstatic.com`; staging live test verifies cookie delivery under `SameSite=lax` on same-site subdomains & `express-rate-limit` real IP extraction. |

---

## 10. Ordered Implementation Stages & Go / No-Go Criteria

### Ordered Stages (Next Execution Steps)
1. **Stage 1 (Backend Readiness + Tests — Offline):** Implement `GET /api/ready` in [runtime.js](../../backend/src/matchmaking/runtime.js), add lifecycle/readiness tests `1–5` in [step18-server-wiring.test.js](../../backend/tests/step18-server-wiring.test.js), run full backend test suite.
2. **Stage 2 (Frontend Build Guard & Dynamic `_headers`/CSP — Offline):** Implement `VITE_API_URL` fail-closed build validator + generated environment-pinned CSP & root `/` cache headers in `frontend/vite.config.js`, add unit/CLI build tests `10` & `12`, run full frontend test suite + temp staging `vite build`.
3. **Stage 3 (Docker Hardening, Fly Config & Stop-Before-Start Deploy Script — Offline):** Update [Dockerfile](../../backend/Dockerfile) (`HEALTHCHECK /api/ready`, timeout), [.dockerignore](../../backend/.dockerignore) recursive globs + verify non-runtime module exclusions, switch [fly.toml](../../backend/fly.toml) `strategy = "immediate"` + `/api/ready` check + remove TOML/secret conflicts, implement `deploy-fly-single` orchestrator + tests `6–9`, update [hosting-config.test.js](../../backend/tests/hosting-config.test.js).
4. **Stage 4 (External CLI Container & Provider Validation):** Execute real `docker build` + non-root `id`/layer audit + `fly config validate` on a Docker/Fly-enabled host or CI runner (**completing B3**).
5. **Stage 5 (Staging Provisioning & Verification):** Only after Stages 1–4 pass: run [STEP1.11](STEP1.11-DATABASE-MIGRATION-TOOLING-REPORT.md) `db:migrate:staging`, configure custom DNS (`app-staging` + `api-staging` DNS-only or origin-locked proxy), deploy strictly 1 Fly Machine via `deploy-fly-single`, deploy Pages, and execute [STEP1.9](STEP1.9-EMAIL-READINESS-REPORT.md) Section 6 & live socket/CSP staging tests.

### Explicit Go / No-Go Criteria for Moving from Step 1.14 (Planning) to Implementation
- **GO to Stage 1 Implementation when:** Operator reviews and approves this plan (`B1–B2`, `/api/ready` contract preserving `/api/health`, `strategy = "immediate"` + external stop-before-start deploy wrapper, Vite `VITE_API_URL` build fail-closed validation, `_headers` + CSP spec, and same-site DNS requirement).
- **NO-GO for Live Cloud Provisioning / Staging Deploy until:** All Stages `1–4` pass 100% offline tests **AND** a real `docker build` + non-root `/app` content inspection + `fly config validate` succeeds (`B3` closed) **AND** same-site staging domain DNS strategy + proxy hop topology (`1` vs `2` with origin lockdown) are decided.

---

## 11. Risks & Unresolved Operational Questions

1. **Exact `flyctl` Machine Update/Tag Flags on Target Release:** Exact interactive/non-interactive flags across installed `flyctl` versions (e.g., `--build-only --push --image-label` + `fly machine update <id> --image ... --skip-start --yes` vs `fly deploy --ha=false --strategy immediate` after explicit `fly machine stop` + `wait stopped`) must be verified cleanly in Stage 4 with a real `flyctl` binary.
2. **Nginx / Cloudflare Origin Lockdown Choice:** Operator must decide prior to Stage 5 whether staging starts with **Cloudflare DNS grey-cloud (`DNS-only` -> Fly Proxy, `TRUST_PROXY_HOPS="1"`)** or **Cloudflare orange-cloud WAF (`TRUST_PROXY_HOPS="2"` requiring Authenticated Origin Pulls / custom origin certificate enforcement)**.
3. **Google Fonts Dependency Under Strict Campus Networks:** `styles.css` depends externally on `https://fonts.googleapis.com` / `fonts.gstatic.com`. Self-hosting `DM Sans` and `Manrope` WOFF2 files later removes two external CSP origins cleanly.
