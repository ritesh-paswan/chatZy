# Step 1.17 — Readiness Edge-Case Corrections and Docker Hardening Report

**Date:** 2026-12-22  
**Branch:** `feature/phase1-step1.6`  
**References:** [`STEP1.16-INDEPENDENT-STAGES1-2-AUDIT-REPORT.md`](./STEP1.16-INDEPENDENT-STAGES1-2-AUDIT-REPORT.md), [`STEP1.15-STAGES1-2-IMPLEMENTATION-REPORT.md`](./STEP1.15-STAGES1-2-IMPLEMENTATION-REPORT.md), [`STEP1.14-DEPLOYMENT-SAFETY-REMEDIATION-PLAN.md`](./STEP1.14-DEPLOYMENT-SAFETY-REMEDIATION-PLAN.md)  
**Final Status:** **`STEP1.17_PASS_WITH_WARNINGS`** *(Stages A, B, and D passed completely offline; Stage C live container build/runtime checks could not execute locally because Docker CLI/daemon is absent on this host)*

---

## 1. Executive Summary

Step 1.17 resolved Step 1.16 audit warnings **W1** and **W2** and hardened the production backend container configuration (**Stage B**) without modifying [`backend/fly.toml`](../../backend/fly.toml), [`frontend/wrangler.toml`](../../frontend/wrangler.toml), proxy/cookie settings (`config.js`, `session.js`), `.env` files, database schemas, or cloud resources:

- **W1 Fixed:** Startup failures in both matchmaking-disabled and matchmaking-enabled runtimes now return HTTP `503` `{ ok: false, ready: false, status: 'UNAVAILABLE' }` without breaking `STARTING`, `RECOVERING`, `DRAINING`, `CLOSED`, `READY`, or `DISABLED`.
- **W2 Fixed:** Production `VITE_API_URL` validation now rejects trailing-dot loopback/local DNS hostnames (`https://localhost.`, `https://127.0.0.1.`, etc.), double-dot malformed hosts (`https://localhost..`), IPv6 unspecified/mapped-loopback forms (`[::]`, `[::ffff:127.0.0.1]`), and `.localdomain` variants, while removing duplicate `resolveDevApiUrl` helper logic in favor of shared `resolveDevClientApiUrl`.
- **Stage B Complete:** Traced the complete static ESM import graph from `src/server.js`, preserved all `35` required runtime modules (notably `src/matchmaking/database-preflight.js` and `src/test-db-env.js`, which are statically imported by `runtime.js`), hardened recursive exclusions in `.dockerignore`, stripped the `3` unreachable staging CLI migrator modules (`src/staging-migrator.js`, `src/staging-migration-env.js`, `src/staging-migration-sql.js`), added `CHATZY_DISABLE_DOTENV=1`, updated `Dockerfile` `HEALTHCHECK` to `/api/ready` with `AbortSignal.timeout(4000)`, and verified lockfile/permission checks.
- **Stage C Blocked Externally (`Docker Unavailable`):** `docker`, `dockerd`, and `podman` are absent on this host (`DOCKER_BIN_EXISTS=False`), so actual container image execution checks are explicitly deferred to a Docker-capable CI runner/host (**Stage 4**).

---

## 2. Stage A — W1 and W2 Corrections

### 2.1 W1 — Startup Failure Readiness (`UNAVAILABLE` vs `DRAINING` / `CLOSED`)

- **Files Modified:**
  - [`backend/src/matchmaking/runtime.js`](../../backend/src/matchmaking/runtime.js)
  - [`backend/tests/step18-server-wiring.test.js`](../../backend/tests/step18-server-wiring.test.js)
- **Fix Details:**
  - Added dedicated `startFailed` tracking (set only when `start()` catches an error prior to `draining === true`) in both `createDisabledRuntime` and `createMatchmakingRuntime`.
  - Updated `getDisabledReadiness()` and `getEnabledReadiness()` to evaluate `if (startFailed) return { ready: false, status: 'UNAVAILABLE' };` ahead of `draining`/`phase === 'CLOSED'` checks, while keeping `if (isDraining() || ...)` in `GET /api/ready` so `Connection: close` is still sent during failure cleanup.
  - Preserved all existing statuses cleanly: `STARTING`, `RECOVERING`, `DRAINING`, `CLOSED` (explicitly verified in disabled shutdown test), `READY`, and `DISABLED`.
- **Regression Coverage Added:**
  - Disabled mode: verified `503 { ok: false, ready: false, status: 'CLOSED' }` post-shutdown and `503 { ok: false, ready: false, status: 'UNAVAILABLE' }` on failed startup with zero error leaks.
  - Enabled mode: added Test 5 verifying `503 { ok: false, ready: false, status: 'UNAVAILABLE' }` on failed schema startup with zero leaked internal error text.

### 2.2 W2 — Trailing-Dot Hostname & Duplicate Resolver Fix

- **Files Modified:**
  - [`frontend/src/prod-origin.js`](../../frontend/src/prod-origin.js)
  - [`frontend/src/build-config.js`](../../frontend/src/build-config.js)
  - [`frontend/tests/hosting-stage2.test.js`](../../frontend/tests/hosting-stage2.test.js)
- **Fix Details:**
  - Normalized trailing DNS root dots (`hostname.replace(/\.+$/, '')`) inside `isDisallowedBuildHost()` and added `localhost.localdomain`, `::`, `[::]`, `[::ffff:7f00:1]`, `[::ffff:0:0]`, `.localhost.localdomain`, `.localdomain`, and `/^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\]$/i` checks.
  - Rejected empty or double-dot hostnames (`parsed.hostname.includes('..')`, e.g., `https://localhost..`) as `VITE_API_URL_MALFORMED`.
  - Removed redundant `resolveDevApiUrl` from `build-config.js`, exporting shared `DEFAULT_DEV_API_URL` and `resolveDevClientApiUrl` from `prod-origin.js` while re-exporting `resolveDevClientApiUrl` from `build-config.js`.
  - Preserved legitimate HTTPS staging/production origins (including custom ports such as `https://api.example.com:8443` and single trailing slashes normalized via `parsed.origin`), `vite dev`, and Playwright `startViteFrontend` behavior.
- **Regression Coverage Added:**
  - Added tests in `hosting-stage2.test.js` for `https://localhost..` (`VITE_API_URL_MALFORMED`) and `https://localhost.`, `https://localhost.:8443/`, `https://sub.localhost.`, `https://127.0.0.1.`, `https://[::]`, `https://[::ffff:127.0.0.1]`, `https://0.0.0.0.`, `https://chatzy.local.`, `https://localhost.localdomain`, and `https://api.localdomain.` (`VITE_API_URL_LOCALHOST`), plus `https://api.example.com:8443`.

---

## 3. Stage B — Backend Runtime Dependency Graph & Docker Hardening

### 3.1 Complete `src/server.js` Static ESM Dependency Analysis

Programmatic traversal of static and dynamic ES module imports starting at `backend/src/server.js`:

- **Reachable & Required Production Modules (`35` files under `backend/src/`):**
  - Core server & config: `src/server.js`, `src/server-lifecycle.js`, `src/config.js`, `src/db.js`, `src/db-admission.js`, `src/http-errors.js`, `src/mailer.js`, `src/socket.js`
  - Auth & sessions: `src/auth-database.js`, `src/auth-routes.js`, `src/auth-utils.js`, `src/session.js`, `src/session-cookie.js`, `src/session-fence.js`, `src/session-runtime.js`
  - Matchmaking & safety runtime: `src/matchmaking/runtime.js`, `src/matchmaking/candidate-reader.js`, `src/matchmaking/deadline.js`, `src/matchmaking/engine.js`, `src/matchmaking/events.js`, `src/matchmaking/gateway-contract.js`, `src/matchmaking/gateway-policy.js`, `src/matchmaking/policy.js`, `src/matchmaking/repository.js`, `src/matchmaking/response-deadline.js`, `src/matchmaking/rooms.js`, `src/matchmaking/schema.js`, `src/matchmaking/state.js`, `src/matchmaking/validation.js`, `src/safety/coordinator.js`, `src/safety/routes.js`, `src/safety/service.js`
  - **Retained Required Transitive Runtime Dependencies:**
    - `src/matchmaking/database-preflight.js` (statically imported by `src/matchmaking/runtime.js:30` for `inspectDatabase`)
    - `src/test-db-env.js` (statically imported by `src/matchmaking/database-preflight.js:8` for `assertApprovedDisposableTargetProof` and `toMysqlConnectionOptions`)
    *(Omitting either file would break ESM module resolution of `node src/server.js` on startup.)*
- **Unreachable Non-Runtime Modules Excluded From Container Image (`3` files under `src/` + non-`src/` dirs):**
  - `src/staging-migrator.js`, `src/staging-migration-env.js`, `src/staging-migration-sql.js` (used exclusively by CLI scripts `scripts/migrate-staging.js` and `tests/staging-migration.test.js`)
  - Outside `src/`: `**/tests`, `**/scripts`, `**/migrations`, `**/*.sql`, `**/*.md`, `**/*.patch`, `**/docs`, `**/coverage`, `**/.env`, `**/.env.*`, `**/*.cfg`, `**/*.pem`, `**/*.key`, `**/*.p12`, `**/*.pfx`, `**/*.crt`, `**/*.csr`
- **External Production Dependencies (`backend/package.json` & `package-lock.json`):**
  - `cookie-parser`, `cors`, `dotenv`, `express`, `express-rate-limit`, `helmet`, `jsonwebtoken`, `mysql2`, `socket.io` (`0` `devDependencies`; `package-lock.json` root dependencies match `package.json` identically; `npm --prefix backend ci --omit=dev --ignore-scripts --dry-run` exited `0`).

### 3.2 Changes Made to Docker Files & Hosting Tests

1. [`backend/.dockerignore`](../../backend/.dockerignore):
   - Switched flat globs to recursive `**/` patterns for `node_modules`, `npm-debug.log*`, `.env`, `.env.*`, `*.cfg`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.crt`, `*.csr`, `*.log`, `*.md`, `*.patch`, `*.sql`, `tests`, `scripts`, `migrations`, `docs`, `coverage`, `.git`, `.gitignore`, `.DS_Store`, `.vscode`.
   - Explicitly excluded `src/staging-migrator.js`, `src/staging-migration-env.js`, `src/staging-migration-sql.js`, `fly.toml`, `Dockerfile`, `Dockerfile.*`, `.dockerignore`.
2. [`backend/Dockerfile`](../../backend/Dockerfile):
   - Preserved `FROM node:22-alpine`, `tini`, `ca-certificates`, `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=8080`, `DEV_PRINT_OTP=false`, `npm ci --omit=dev --ignore-scripts && npm cache clean --force`, `COPY --chown=root:node`, `chmod -R u=rwX,go=rX /app`, `USER node`, `ENTRYPOINT ["/sbin/tini", "--"]`, and `CMD ["node", "src/server.js"]`.
   - Added `CHATZY_DISABLE_DOTENV=1` so `config.js` skips `dotenv.config()` even defensively inside containers.
   - Added explicit removal and verification checks inside image build (`rm -f /app/src/staging-migrator.js /app/src/staging-migration-env.js /app/src/staging-migration-sql.js`, `test -r /app/src/server.js`, negative existence checks on excluded files/extensions).
   - Updated `HEALTHCHECK` (`--interval=30s --timeout=5s --start-period=15s --retries=3`) to probe `http://127.0.0.1:${PORT:-8080}/api/ready` with `AbortSignal.timeout(4000)`.
3. [`backend/tests/hosting-config.test.js`](../../backend/tests/hosting-config.test.js):
   - Updated Dockerfile assertions for `/api/ready`, `AbortSignal.timeout(4000)`, `CHATZY_DISABLE_DOTENV=1`, `chmod -R u=rwX,go=rX /app`, staging-helper removal, and zero `/api/health` reference.
   - Added live static ESM dependency-graph verification (`collectServerRuntimeImports('src/server.js')`) confirming every runtime import remains included in `/app/src`, confirming excluded staging modules are absent from the runtime graph, and confirming `package.json` / `package-lock.json` production consistency.

---

## 4. Stage C — Docker CLI Verification Status

- **Checked Host Binaries:** `Get-Command docker, dockerd, podman, fly, flyctl` returned empty (`0` matches); `Test-Path 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'` returned **`False`**.
- **Unexecuted Live Container Checks (Required Before Live Staging Deploy):**
  1. `docker build -f backend/Dockerfile backend`
  2. Built-image layer and `/app` filesystem scan (`find /app`) confirming zero `.env`/credentials/`tests`/`scripts`/`migrations`/`staging-migrator*`
  3. Container non-root `id` check (`uid=1000(node)`, `gid=1000(node)`) and `/app` read/traverse vs read-only permissions
  4. Container `node src/server.js` startup + `tini` `SIGTERM` graceful drain verification
  5. Live Docker `HEALTHCHECK` transition verification against `/api/ready` (`healthy` on `200`, `unhealthy` on `503`/DB outage)

---

## 5. Stage D — Verification Results (Post-Final-Edit)

All automated offline checks below executed **after the final code edit**:

| Check | Command | Observed Result |
|---|---|---|
| Readiness & Docker/hosting offline suite | `node --test backend/tests/step18-server-wiring.test.js backend/tests/hosting-config.test.js` | **Exit 0 — `14/14` pass (`0` fail, `0` skipped, `9,082.61 ms`)** |
| Stage 2 frontend hosting & URL validation | `node --test frontend/tests/hosting-stage2.test.js` | **Exit 0 — `6/6` pass (`0` fail, `0` skipped, `4,154.25 ms`)** |
| Full backend offline test suite | `npm --prefix backend test` | **Exit 0 — `873/873` pass (`0` fail, `0` skipped, `46,130.31 ms`)** |
| Full frontend offline test suite | `npm --prefix frontend test` | **Exit 0 — `96/96` pass (`0` fail, `0` skipped, `33,649.78 ms`)** |
| Lockfile production dependency dry-run | `npm --prefix backend ci --omit=dev --ignore-scripts --dry-run` | **Exit 0 (`up to date in 387ms`)** |
| Vite CLI build — valid HTTPS staging | `VITE_API_URL=https://api-staging.example.invalid` (`--outDir <temp>`) | **Exit 0**; `has_localhost_4000: false`, `has_headers: true` (temp dir cleaned) |
| Vite CLI build — missing / HTTP / trailing-dot | `VITE_API_URL` `""`, `http://api-staging.example.invalid`, `https://localhost.` | **Exit 1** (`VITE_API_URL_MISSING`, `VITE_API_URL_HTTPS_REQUIRED`, `VITE_API_URL_LOCALHOST`) |
| Diff hygiene & protected scope check | `git diff --check`, targeted `git diff`, file timestamps | **Exit 0**; `backend/fly.toml`, `frontend/wrangler.toml`, `backend/src/session.js`, `backend/.env`, `frontend/.env` untouched |

---

## 6. Remaining Warnings & Environment Hygiene

- **Remaining Warning:** Real container execution checks (Stage C) remain unverified locally due to absent Docker daemon/CLI and must pass on a Docker-enabled runner (Stage 4 of [`STEP1.14`](./STEP1.14-DEPLOYMENT-SAFETY-REMEDIATION-PLAN.md)) prior to deployment. Also note `backend/src/test-db-env.js` and `backend/src/matchmaking/database-preflight.js` remain inside the image because `runtime.js` statically imports `inspectDatabase` from `database-preflight.js` (`L30`).
- **Environment & Repo Hygiene:** Zero `.env` changes (`backend/.env` `LastWriteTimeUtc 18-11-2026 12:42:40`, `frontend/.env` `LastWriteTimeUtc 18-11-2026 11:21:17`), zero `fly.toml` / `wrangler.toml` / proxy / cookie edits, zero live DB connections, zero emails dispatched, zero cloud actions, and zero commits/pushes.
