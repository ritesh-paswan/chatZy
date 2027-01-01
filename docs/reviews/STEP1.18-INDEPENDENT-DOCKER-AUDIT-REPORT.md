# Step 1.18 — Independent Docker Hardening and Readiness Audit Report

**Date:** 2026-12-22  
**Branch:** `feature/phase1-step1.6`  
**Audited Implementation:** Step 1.17 ([`STEP1.17-DOCKER-HARDENING-IMPLEMENTATION-REPORT.md`](./STEP1.17-DOCKER-HARDENING-IMPLEMENTATION-REPORT.md))  
**Audit Nature:** Strictly read-only independent inspection, semantics analysis, CLI detection, and regression verification  

---

## 1. Executive Decision

### Final Audit Status: **`STEP1.18_AUDIT_PASS_WITH_WARNINGS`**

All offline readiness corrections (**Audit A**), Docker configuration hardening checks (**Audit B**), and regression test/build checks (**Audit D**) passed cleanly against the actual source files:
- Startup failures in both matchmaking-disabled and matchmaking-enabled runtimes return `503 { ok: false, ready: false, status: 'UNAVAILABLE' }`, zero DB queries run on `/api/ready`, `/api/health` is preserved, and `CLOSED` / `DRAINING` distinction works in disabled mode.
- Recursive `.dockerignore` patterns, selective `COPY`, `CHATZY_DISABLE_DOTENV=1`, explicit staging CLI helper removal, non-root `USER node`, `root:node` `u=rwX,go=rX` `/app` permissions, `tini` signal forwarding, and bounded `/api/ready` `HEALTHCHECK` (`AbortSignal.timeout(4000)`) are configured cleanly without dropping any `src/server.js` runtime dependency.
- Independent offline verification passed: `873/873` backend, `96/96` frontend, `14/14` targeted backend/Docker tests, `6/6` Stage 2 frontend tests, Vite build matrix, `npm ci --omit=dev --ignore-scripts --dry-run`, and `git diff --check`.

The status is **`PASS_WITH_WARNINGS`** because **Audit C (live container build & execution)** could not run locally (neither Windows nor WSL Ubuntu has `docker`, `dockerd`, `podman`, or `nerdctl`), alongside two low-severity code observations (`O2`, `O3`) documented below.

---

## 2. Audit A — Readiness Corrections Verification

Inspected [`backend/src/matchmaking/runtime.js`](../../backend/src/matchmaking/runtime.js) (`L121-150`, `L553-715`, `L856-879`, `L1149-1280`) and [`backend/tests/step18-server-wiring.test.js`](../../backend/tests/step18-server-wiring.test.js) (`L950-1174`):

| Check | Verdict | Verified File & Line Evidence |
|---|---|---|
| 1. Startup failures return `503 UNAVAILABLE` | **PASS** | `createDisabledRuntime` (`runtime.js:557, 567-569, 675`) and `createMatchmakingRuntime` (`runtime.js:860, 868, 1252`) set `if (!draining) startFailed = true` in `start()` `catch`, checked **first** in `getDisabledReadiness()` (`L567`) and `getEnabledReadiness()` (`L868`), returning `503 { ok: false, ready: false, status: 'UNAVAILABLE' }`. Concurrent deliberate `SIGTERM` (`draining === true` before failure) preserves `'DRAINING'` rather than misclassifying shutdown as startup failure. |
| 2. Enabled & disabled modes behave cleanly | **PASS** | Disabled returns `200 DISABLED` only when `!startFailed && !draining && started && phase === 'DISABLED' && (!listenedOnce \|\| httpServer.listening)` (`L567-576`); enabled returns `200 READY` only when `!startFailed && !draining && schemaVerified && started && (!listenedOnce \|\| httpServer?.listening) && engine.state.availability === 'READY'` (`L868-878`). Verified across startup, `RECOVERING`, `READY`/`DISABLED`, `DRAINING`, and startup failure (`step18-server-wiring.test.js:950-1169`). |
| 3. `CLOSED` vs `DRAINING` states distinguishable | **PASS (with note O2)** | Disabled mode transitions `phase` `'DRAINING'` (`L694`) -> `'CLOSED'` (`L703`) when `drained`, and `getDisabledReadiness()` (`L570-571`) returns `'DRAINING'` vs `'CLOSED'` distinctly (verified at `step18-server-wiring.test.js:968-984`). *(Note O2: Enabled mode `getEnabledReadiness()` at `L869` has no post-shutdown `'CLOSED'` distinction and continues returning `'DRAINING'` `503` after `shutdown()` completes while `httpServer` is closed.)* |
| 4. `/api/health` preserved unchanged | **PASS** | `runtime.js:146-149` unchanged (`{ ok: true, service: 'chatzy-api' }` / `{ ok: true, service: 'chatzy-api', availability }`), returning `200` during `RECOVERING` and `DRAINING` (`step18-server-wiring.test.js:1066-1068, 1142`). |
| 5. Zero DB queries on readiness checks | **PASS** | `runtime.js:121-133, 566-577, 867-879` inspect only synchronous in-memory flags and `engine.state.availability`; verified by `160` requests past `/api` rate limit with zero direct/admitted DB queries (`step18-server-wiring.test.js:957-965, 1087-1097`). |

---

## 3. Audit B — Docker Security & Configuration Verification

Inspected [`backend/.dockerignore`](../../backend/.dockerignore), [`backend/Dockerfile`](../../backend/Dockerfile), [`backend/src/config.js`](../../backend/src/config.js), [`backend/src/server-lifecycle.js`](../../backend/src/server-lifecycle.js), [`backend/src/matchmaking/database-preflight.js`](../../backend/src/matchmaking/database-preflight.js), [`backend/src/test-db-env.js`](../../backend/src/test-db-env.js), and [`backend/tests/hosting-config.test.js`](../../backend/tests/hosting-config.test.js):

| Requirement | Verdict | Verified File & Line Evidence |
|---|---|---|
| 1. Recursive `.dockerignore` patterns & `COPY` interaction | **PASS (with note O3)** | [`.dockerignore:2-29`](../../backend/.dockerignore#L2-L29) uses recursive `**/` globs (`**/.env`, `**/.env.*`, `**/*.cfg`, `**/*.pem`, `**/*.key`, `**/*.p12`, `**/*.pfx`, `**/*.crt`, `**/*.csr`, `**/*.log`, `**/*.md`, `**/*.patch`, `**/*.sql`, `**/tests`, `**/scripts`, `**/migrations`, `**/docs`, `**/coverage`, `**/.git`, `**/.gitignore`, `**/.DS_Store`, `**/.vscode`). Under Docker `patternmatcher`, `**/name` matches both root and nested paths, excluding files before context upload. Furthermore, [`Dockerfile:17,21`](../../backend/Dockerfile#L17-L21) copies only `package.json package-lock.json` and `src ./src` (never `COPY . .`), preventing root non-runtime files from entering regardless. |
| 2. Required runtime modules remain available | **PASS** | All `35` modules in the static ESM import graph of `src/server.js` (including `src/matchmaking/database-preflight.js` via `runtime.js:30` and `src/test-db-env.js` via `database-preflight.js:8`) remain included in `/app/src` (`hosting-config.test.js:211-225`). |
| 3. Staging CLI modules excluded safely | **PASS** | `src/staging-migrator.js`, `src/staging-migration-env.js`, and `src/staging-migration-sql.js` are confirmed unreachable from `src/server.js` (`hosting-config.test.js:212-227`), ignored by [`.dockerignore:31-33`](../../backend/.dockerignore#L31-L33), removed defensively in [`Dockerfile:22`](../../backend/Dockerfile#L22), and verified absent (`test ! -e`, `L24-26`). |
| 4. Production dependencies match lockfile | **PASS** | `backend/package.json` has `0` `devDependencies` (`9` production dependencies matching `package-lock.json` `packages[''].dependencies`), [`Dockerfile:18`](../../backend/Dockerfile#L18) runs `npm ci --omit=dev --ignore-scripts && npm cache clean --force`, and `npm --prefix backend ci --omit=dev --ignore-scripts --dry-run` exited `0` (`up to date in 385ms`). |
| 5. `CHATZY_DISABLE_DOTENV=1` blocks dotenv loading | **PASS** | [`Dockerfile:14`](../../backend/Dockerfile#L14) sets `ENV CHATZY_DISABLE_DOTENV=1`; [`backend/src/config.js:5-11`](../../backend/src/config.js#L5-L11) sets `isolatedTestMode = process.env.CHATZY_DISABLE_DOTENV === '1' \|\| ...` and executes `if (!isolatedTestMode) { dotenv.config(); }`, preventing dotenv file loading while relaxing zero production TLS/secret/proxy validations (`DOTENV_GUARD_OK: true`). |
| 6. Non-root execution configured | **PASS** | [`Dockerfile:35`](../../backend/Dockerfile#L35) switches to `USER node` cleanly prior to `ENTRYPOINT`/`CMD`. |
| 7. Application permissions sufficient for runtime | **PASS** | [`Dockerfile:17,21,23`](../../backend/Dockerfile#L17-L23) sets `--chown=root:node` and `chmod -R u=rwX,go=rX /app` with `test -r /app/src/server.js` (`L23`), giving group `node` read/traverse access across `/app`, `/app/src`, and `/app/node_modules` while preventing writes to code/deps. Normal server runtime performs zero writes to `/app`. |
| 8. `tini` supervisor configured | **PASS** | [`Dockerfile:6,37-38`](../../backend/Dockerfile#L6-L38) installs `tini` (`ca-certificates` for TLS) and uses exec-form `ENTRYPOINT ["/sbin/tini", "--"]` + `CMD ["node", "src/server.js"]`. |
| 9. `SIGTERM` reaches Node & graceful shutdown works | **PASS** | Exec-form `tini -- node src/server.js` delivers `SIGTERM` to PID `node`; [`server-lifecycle.js:29,53-62,177-218`](../../backend/src/server-lifecycle.js#L53-L62) handles `SIGTERM`/`SIGINT` idempotently, calls `runtime.shutdown()`, and drains within `SHUTDOWN_TIMEOUT_MS` + watchdog (`step18-server-wiring.test.js` subprocess tests verify exit behavior offline; live Alpine container signal test pending Audit C). |
| 10. Health check uses `/api/ready` with bounded timeout | **PASS** | [`Dockerfile:31-32`](../../backend/Dockerfile#L31-L32) uses exec-form `node -e` with `fetch('http://127.0.0.1:' + (process.env.PORT \|\| 8080) + '/api/ready', { signal: AbortSignal.timeout(4000) })`, bounded within `--timeout=5s`, `--interval=30s`, `--start-period=15s`, `--retries=3`. |

*(Also checked Step 1.17 frontend W2 files [`frontend/src/prod-origin.js`](../../frontend/src/prod-origin.js) (`L1-79`) and [`frontend/src/build-config.js`](../../frontend/src/build-config.js) (`L1-87`): trailing-dot stripping `replace(/\.+$/, '')` and shared `resolveDevClientApiUrl` consolidation verified cleanly.)*

---

## 4. Audit C — Container Runtime Verification Status

Verified container runtime availability directly on both Windows and WSL:
- Windows binaries (`Get-Command docker, dockerd, podman, nerdctl` and `C:\Program Files\Docker\Docker\resources\bin\docker.exe`, `C:\Program Files\RedHat\Podman\podman.exe`): **not installed (`False`)**.
- WSL Ubuntu distribution (`wsl -d Ubuntu -- sh -c "command -v docker podman"`): **empty (`docker` and `podman` absent)**.

Therefore, **no container build or runtime verification was executed locally**, and the following checks remain pending for a Docker-capable CI/staging runner (**no runtime claim is made**):
1. Actual `docker build -f backend/Dockerfile backend`
2. Built-image `/app` content & `.env`/credential/secret scan
3. Runtime `id` non-root UID/GID (`node`) and Linux permission check
4. Running `node src/server.js` inside container, polling `/api/ready`, and testing live `SIGTERM` shutdown under `tini`

---

## 5. Audit D — Independent Regression Verification

All checks below ran directly during Step 1.18 without any workspace modifications:

| Check | Command | Observed Result |
|---|---|---|
| Full backend offline suite | `npm --prefix backend test` | **Exit 0 — `873/873` pass (`0` fail, `0` skipped, `35,090.53 ms`)** |
| Full frontend offline suite | `npm --prefix frontend test` | **Exit 0 — `96/96` pass (`0` fail, `0` skipped, `33,506.74 ms`)** |
| Targeted readiness & Docker/hosting tests | `node --test backend/tests/step18-server-wiring.test.js backend/tests/hosting-config.test.js` | **Exit 0 — `14/14` pass (`0` fail, `0` skipped, `8,874.87 ms`)** |
| Targeted Stage 2 frontend tests | `node --test frontend/tests/hosting-stage2.test.js` | **Exit 0 — `6/6` pass (`0` fail, `0` skipped, `4,408.97 ms`)** |
| Production dependency lockfile dry-run | `npm --prefix backend ci --omit=dev --ignore-scripts --dry-run` | **Exit 0 (`up to date in 385ms`)** |
| Production Vite builds | Valid `https://api-staging.example.invalid`, empty `""`, `http://`, `https://localhost.` | Valid **Exit 0** (`has_localhost_4000: false`, `has_headers: true`); invalid **Exit 1** (`VITE_API_URL_MISSING`, `VITE_API_URL_HTTPS_REQUIRED`, `VITE_API_URL_LOCALHOST`) |
| Diff hygiene & untouched scope | `git diff --check`, targeted `git diff`, file timestamps | **Exit 0**; `backend/fly.toml`, `frontend/wrangler.toml`, `backend/src/config.js`, `backend/src/session.js`, `backend/.env`, `frontend/.env` untouched |

---

## 6. Documented Findings (`O1–O3`) & Scope Confirmation

1. **O1 (External Dependency — Audit C Unexecuted Locally):** No Docker/Podman runtime exists on Windows or WSL Ubuntu; live Alpine container checks must be executed on a Docker-enabled runner before staging deployment.
2. **O2 (Low — Enabled-Mode Post-Shutdown `CLOSED` vs `DRAINING`, [`runtime.js:867-869`](../../backend/src/matchmaking/runtime.js#L867-L869)):** Disabled mode distinguishes `'CLOSED'` from `'DRAINING'` after `shutdown()` completes (`L570, L703`), whereas enabled mode continues reporting `'DRAINING'` (`503`) if `app` is queried post-shutdown (though the HTTP server listener is closed once drained). Optional low-priority cleanup if `'CLOSED'` parity in enabled mode is desired.
3. **O3 (Low — Minor `.dockerignore` / Transitive Runtime Scope Notes, [`.dockerignore:4-5,22-25`](../../backend/.dockerignore#L4-L5), [`Dockerfile:21-27`](../../backend/Dockerfile#L21-L27)):** Adding `**/.env*` (alongside `**/.env` and `**/.env.*`) and `**/fly.toml`, `**/Dockerfile*` makes ignore globs uniform even for non-dot-prefixed `.env-*` filenames or nested Dockerfiles; additionally `src/test-db-env.js` stays in `/app/src` due to static import from `database-preflight.js:8` (verified safe with `CHATZY_DISABLE_DOTENV=1` and zero side effects on import).
4. **Restrictions Honored:** Zero edits to application source, Docker files, frontend files, tests, `fly.toml`, `wrangler.toml`, or `.env` files; zero DB/cloud/email/git operations.
