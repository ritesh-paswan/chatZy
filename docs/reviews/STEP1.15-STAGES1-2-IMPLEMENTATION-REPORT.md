# Step 1.15 — Offline Deployment Remediation Implementation Report (Stages 1–2)

**Date:** 2026-12-22  
**Branch:** `feature/phase1-step1.6`  
**Scope:** Stages 1 and 2 only from [`STEP1.14-DEPLOYMENT-SAFETY-REMEDIATION-PLAN.md`](./STEP1.14-DEPLOYMENT-SAFETY-REMEDIATION-PLAN.md)  
**Final Status:** **`STEP1.15_PASS`** *(Stages 1–2 offline implementation and verification passed; Stages 3–4 intentionally not started per Step 1.15 scope)*

---

## 1. Executive Summary

Step 1.15 implemented and offline-verified Stages 1 and 2 of the deployment safety remediation plan without modifying hosting containers (`Dockerfile`, `fly.toml`, `.dockerignore`), proxy/cookie settings (`config.js`, `session.js`), `.env` files, database schemas/grants, or cloud resources:

- **Stage 1 — Application Readiness (`GET /api/ready`):** Added an unauthenticated, zero-database, rate-limit-exempt readiness route distinguishing genuinely ready runtime states (`200 READY` / `200 DISABLED`) from `STARTING`, `RECOVERING`, `DRAINING`, `CLOSED`, and startup-failure `UNAVAILABLE` states (`503`), while preserving `GET /api/health` unchanged.
- **Stage 2 — Frontend Build Guard & Cloudflare `_headers` / CSP:** Prevented Vite production builds from silently falling back to `http://localhost:4000`, enforced fail-closed validation of missing/malformed/non-HTTPS/path-containing/loopback `VITE_API_URL` values, eliminated `localhost:4000` from production JS bundles via compile-time dead-code elimination, preserved local development and Playwright E2E `serve` defaults, and updated Cloudflare Pages `_headers` caching and CSP rules.

---

## 2. Stage 1 — Application Readiness Implementation

### 2.1 Files Modified

- [`backend/src/matchmaking/runtime.js`](../../backend/src/matchmaking/runtime.js)
- [`backend/tests/step18-server-wiring.test.js`](../../backend/tests/step18-server-wiring.test.js)

### 2.2 Implemented Behavior

1. **Zero-DB Readiness Route (`GET /api/ready`):**
   - Registered inside `buildExpressApp()` **before** the `/api` `rateLimit` middleware so platform/readiness polling cannot exhaust API rate limits.
   - Executes **zero database queries**.
   - Sets `Cache-Control: no-store`.
   - Sets `Connection: close` when `status === 'DRAINING'` to help close persistent HTTP keep-alive connections cleanly during draining.
   - Preserves existing `GET /api/health` response contracts untouched.

2. **Readiness Evaluation Logic:**
   - **Disabled matchmaking mode (`getDisabledReadiness()`):** Returns HTTP `200` (`{ ok: true, ready: true, status: 'DISABLED' }`) only when the runtime has started cleanly (`started && listenedOnce && !draining && !lastStartErrorCode`), and HTTP `503` otherwise (`STARTING`, `DRAINING`, `CLOSED`, `UNAVAILABLE`).
   - **Enabled matchmaking mode (`getEnabledReadiness()`):** Tracks `started`, `listenedOnce`, `schemaVerified`, `draining`, `lastStartErrorCode`, and `engine.state.availability`:
     - Returns HTTP `503` with `{ ok: false, ready: false, status: 'DRAINING' }` while draining.
     - Returns HTTP `503` with `{ ok: false, ready: false, status: 'UNAVAILABLE' }` if startup recorded `lastStartErrorCode` (without leaking internal error messages or stack traces).
     - Returns HTTP `503` with `{ ok: false, ready: false, status: 'STARTING' }` before listening/schema verification completes.
     - Returns HTTP `503` with `{ ok: false, ready: false, status: 'RECOVERING' }` while matchmaking recovery has not completed (`engine.state.availability === 'RECOVERING'`).
     - Returns HTTP `503` with `{ ok: false, ready: false, status: 'CLOSED' }` if engine/server state is closed or stopped cleanly.
     - Returns HTTP `200` with `{ ok: true, ready: true, status: 'READY' }` only when started, schema-verified, listening, not draining, and `engine.state.availability === 'READY'`.

3. **Stage 1 Lifecycle & Keep-Alive Verification Tests:**
   - Added `Stage 1 Readiness (disabled mode)` and `Stage 1 Readiness (enabled mode)` in [`backend/tests/step18-server-wiring.test.js`](../../backend/tests/step18-server-wiring.test.js), exercising:
     1. Pre-start (`503 STARTING` / `503 UNAVAILABLE` without DB queries).
     2. Boot-time `RECOVERING` (`listenBeforeRecovery: true` with exhausted recovery batch budget `recoveryBatchLimit: 1`, `maxRecoveryBatches: 1`: `/api/ready` returns `503 RECOVERING` while `/api/health` remains `200`).
     3. Healthy `READY` (`200 READY`), including `160` consecutive calls proving `/api` rate-limit exemption and zero additional database queries.
     4. Graceful `DRAINING` over pipelined HTTP keep-alive (`/api/ready` returns `503 DRAINING` with `Connection: close`, while `/api/health` returns `200` with `availability: "DRAINING"`).
     5. Startup failure (`503 UNAVAILABLE` with zero leaked internal error text).

---

## 3. Stage 2 — Frontend Build Guard & Cloudflare `_headers` / CSP

### 3.1 Files Created & Modified

- [`frontend/src/prod-origin.js`](../../frontend/src/prod-origin.js) *(new)*
- [`frontend/src/build-config.js`](../../frontend/src/build-config.js) *(new)*
- [`frontend/vite.config.js`](../../frontend/vite.config.js)
- [`frontend/public/_headers`](../../frontend/public/_headers)
- [`frontend/src/App.jsx`](../../frontend/src/App.jsx)
- [`frontend/src/matchmaking/useMatchmaking.js`](../../frontend/src/matchmaking/useMatchmaking.js)
- [`frontend/src/matchmaking/controller.js`](../../frontend/src/matchmaking/controller.js)
- [`frontend/tests/hosting-stage2.test.js`](../../frontend/tests/hosting-stage2.test.js) *(new)*

### 3.2 Implemented Behavior

1. **Strict `VITE_API_URL` Build Validation (`prod-origin.js` & `build-config.js`):**
   - `assertProdClientApiUrl(rawApiUrl)` fails closed with typed error codes:
     - `VITE_API_URL_MISSING` for missing/blank values.
     - `VITE_API_URL_MALFORMED` for unparseable URLs or URLs containing embedded username/password credentials.
     - `VITE_API_URL_HTTPS_REQUIRED` for non-HTTPS schemes (`http://`, `ws://`, etc.).
     - `VITE_API_URL_LOCALHOST` for loopback/local hostnames (`localhost`, `*.localhost`, `*.local`, `127.*`, `::1`, `[::1]`, `0.0.0.0`).
     - `VITE_API_URL_NOT_ORIGIN` for URLs containing path, query, or hash segments.
   - Normalized output is the bare origin (`parsed.origin`, trailing slashes stripped).

2. **Preserved Local Dev / E2E Serve Defaults & Zero Localhost Bundle Fallback:**
   - `validateBuildApiUrl({ command, apiUrl })` in [`frontend/vite.config.js`](../../frontend/vite.config.js) enforces `assertProdClientApiUrl` on `command === 'build'` while allowing `http://localhost:4000` (and valid explicit loopback `http://127.0.0.1:<port>` overrides) during `command === 'serve'`.
   - For `command === 'build'`, `vite.config.js` injects compile-time `define: { __CHATZY_PROD_API_URL__: JSON.stringify(resolvedApiOrigin) }`.
   - [`App.jsx`](../../frontend/src/App.jsx), [`useMatchmaking.js`](../../frontend/src/matchmaking/useMatchmaking.js), and [`controller.js`](../../frontend/src/matchmaking/controller.js) branch on `typeof __CHATZY_PROD_API_URL__ === 'string'`, enabling Vite/Rollup dead-code elimination to strip `resolveDevClientApiUrl()` and `'http://localhost:4000'` completely out of built production bundles, while keeping `import.meta.env && import.meta.env.VITE_API_URL` intact in `App.jsx` so Playwright E2E `startViteFrontend` source checks and Node ESM/esbuild unit tests continue passing.

3. **Cloudflare Pages `_headers` & Strict CSP:**
   - Static template in [`frontend/public/_headers`](../../frontend/public/_headers) and build-time writer `cloudflareHeadersPlugin(resolvedApiOrigin)` in [`frontend/vite.config.js`](../../frontend/vite.config.js) write `dist/_headers` during `vite build` with:
     - `/`: `Cache-Control: public, max-age=0, must-revalidate`
     - `/index.html`: `Cache-Control: public, max-age=0, must-revalidate`
     - `/chatzy-home.png` and `/chatzy-symbol.svg`: `Cache-Control: public, max-age=3600, must-revalidate`
     - `/assets/*`: `Cache-Control: public, max-age=31536000, immutable`
     - Security headers: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`
     - Strict CSP with zero `'unsafe-inline'` or `'unsafe-eval'`: `default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://<api-host> wss://<api-host>; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` (verified compatible with `styles.css` Google Fonts import, Socket.IO `polling` + `websocket` transports, and existing Step 1.12 hosting assertions).

---

## 4. Verification Results (Post-Final-Edit)

All automated checks below were executed **after the final code edit**:

| Check | Command | Outcome | Notes |
| --- | --- | --- | --- |
| Targeted backend Step 1.8 / readiness / hosting | `node --test backend/tests/step18-server-wiring.test.js backend/tests/hosting-config.test.js` | **14 / 14 PASS** (`0` fail, `0` skip, `8,953.48 ms`) | Covers disabled & enabled `/api/ready`, `/api/health`, keep-alive drain, rate-limit exemption, Step 1.12 hosting config |
| Full backend offline suite | `npm --prefix backend test` | **873 / 873 PASS** (`0` fail, `0` skip, `45,763.64 ms`) | Strictly offline; zero live DB ops |
| Targeted Stage 2 frontend tests | `node --test frontend/tests/hosting-stage2.test.js` | **6 / 6 PASS** (`0` fail, `0` skip, `4,304.87 ms`) | Covers URL validator, serve defaults, CSP/`_headers`, real `vite build` fail-closed + temp dist output, compiled `PROD` throw, and real `startViteFrontend` startup |
| Full frontend offline suite | `npm --prefix frontend test` | **96 / 96 PASS** (`0` fail, `0` skip, `33,250.70 ms`) | Covers Stage 2, UI selectors, controller, protocol, concurrent cleanup, and safety UI |
| Live opt-in skip guards (no flags) | `npm --prefix backend run test:foundation:live`, `test:integration`, `test:matchmaking:live` | **Exit 0 (`2`, `13`, `6` skipped cleanly)** | Confirmed live suites remain strictly gated |
| CLI Vite build (loopback/missing) | `vite build` with `http://localhost:4000` and unset env | **Exit 1 (`[VITE_API_URL_HTTPS_REQUIRED]`)** | Under Windows PowerShell, assigning empty string unsets env var so `vite.config.js` falls back to `frontend/.env` loopback URL and rejects it; explicit `VITE_API_URL=''` in Node throws `[VITE_API_URL_MISSING]` (verified in `hosting-stage2.test.js`) |
| CLI Vite build (valid staging origin) | `vite build --outDir <temp> --emptyOutDir` with `https://api-staging.example.invalid` | **Exit 0 (`863 ms`)** | Emitted pinned `dist/_headers`; temporary directory deleted after inspection |
| Diff hygiene & scope checks | `git diff --check`, targeted `git diff` | **Exit 0** | `backend/fly.toml`, `backend/Dockerfile`, `backend/.dockerignore`, `backend/src/session.js`, `backend/src/server-lifecycle.js`, `backend/.env`, `frontend/.env` untouched during Step 1.15 |

*(Note: No browser binary was launched in headless Playwright E2E; `startViteFrontend` dev binding against `GET /src/App.jsx` was exercised live on `127.0.0.1` inside `hosting-stage2.test.js`.)*

---

## 5. Preserved Restrictions & Remaining Work Before Deploy

- **Preserved Restrictions:** `backend/fly.toml`, `backend/Dockerfile`, `backend/.dockerignore`, `backend/src/session.js`, `backend/src/config.js`, `backend/.env`, `frontend/.env`, TiDB schemas/grants, and git history were not altered in Step 1.15. No live database, email, or cloud commands were run.
- **Remaining Stages (Out of Step 1.15 Scope):** Stages 3–5 of [`STEP1.14-DEPLOYMENT-SAFETY-REMEDIATION-PLAN.md`](./STEP1.14-DEPLOYMENT-SAFETY-REMEDIATION-PLAN.md) remain unimplemented and are required before public/staging rollout:
  - Updating `backend/fly.toml` HTTP healthcheck path to `/api/ready` alongside safe single-machine update settings.
  - Implementing guarded `deploy-fly-single` / overlapping-machine prevention checks.
  - Auditing/documenting `TRUST_PROXY_HOPS` and cross-origin cookie/Origin settings on Fly + Cloudflare Pages.
  - Live staging smoke verification once provisioned.
