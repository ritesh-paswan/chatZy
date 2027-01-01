# Step 1.16 — Independent Audit of Stage 1 and Stage 2 Remediation

**Date:** 2026-12-22  
**Branch:** `feature/phase1-step1.6`  
**Primary Audited Report:** [`STEP1.15-STAGES1-2-IMPLEMENTATION-REPORT.md`](./STEP1.15-STAGES1-2-IMPLEMENTATION-REPORT.md)  
**Planning Reference:** [`STEP1.14-DEPLOYMENT-SAFETY-REMEDIATION-PLAN.md`](./STEP1.14-DEPLOYMENT-SAFETY-REMEDIATION-PLAN.md)  
**Audit Nature:** Strictly read-only independent code, build, header, and test verification (zero edits to source, tests, containers, or config)  

---

## 1. Executive Decision

### Final Audit Status: **`STEP1.16_AUDIT_PASS_WITH_WARNINGS`**

Stage 1 (`GET /api/ready` backend readiness) and Stage 2 (Vite production `VITE_API_URL` fail-closed validation, dead-code removal of `localhost:4000`, and Cloudflare Pages `_headers`/CSP generation) satisfy all core Step 1.14 and Step 1.15 security and safety goals cleanly and pass all independent offline test suites (`873/873` backend, `96/96` frontend).

No blocking defects prevent moving forward to **Step 1.17 (Stage 3)**. The verdict is **`PASS_WITH_WARNINGS`** due to three verified non-blocking findings:
- **W1 (Low — Code Reachability & Report Precision):** On startup failure, both `getDisabledReadiness()` and `getEnabledReadiness()` check `draining` / `CLOSED` before `lastStartErrorCode`, making the `'UNAVAILABLE'` status branch unreachable (returns `503 CLOSED` / `503 DRAINING` instead); the Step 1.15 report overclaimed `status: 'UNAVAILABLE'`.
- **W2 (Low — Trailing-Dot Loopback Hostname Edge Case & Redundant Dev Helper):** `isDisallowedBuildHost()` does not strip trailing DNS dots (`https://localhost.` passes build validation), and `resolveDevApiUrl` in `build-config.js` is redundant with `resolveDevClientApiUrl` in `prod-origin.js`.
- **W3 (Operational / Offline Boundary):** Cloudflare Pages header merging and Chromium Google Fonts + Socket.IO `wss://` enforcement are validated only from generated config and static scans offline; container/Fly wiring (`Dockerfile`, `fly.toml` still checking `/api/health`) intentionally awaits Stage 3.

---

## 2. Independent Findings Summary

| ID | Area | Severity | Verified Observation | Impact |
|---|---|---|---|---|
| **W1** | Stage 1 Readiness & Report Accuracy | Low | In [`runtime.js`](../../backend/src/matchmaking/runtime.js#L564-L575) (`getDisabledReadiness`) and [`runtime.js`](../../backend/src/matchmaking/runtime.js#L863-L873) (`getEnabledReadiness`), `start()` error handlers (`L675-676`, `L1247-1248`) set `draining = true` immediately before setting `lastStartErrorCode`. Because `if (draining ...)` executes first, `lastStartErrorCode !== null` (`status: 'UNAVAILABLE'`) is never reached. Independent probe confirmed `503 {"ok":false,"ready":false,"status":"CLOSED"}` (disabled) and `503 {"ok":false,"ready":false,"status":"DRAINING"}` (enabled). [`STEP1.15-STAGES1-2-IMPLEMENTATION-REPORT.md`](./STEP1.15-STAGES1-2-IMPLEMENTATION-REPORT.md#L41-L57) inaccurately stated `'UNAVAILABLE'` was returned and tested (`step18-server-wiring.test.js:1027` checks `503` and `ready === false`, without asserting `'UNAVAILABLE'` or testing enabled startup failure). | Functionally safe (`503`, `ready: false`, zero error leak), minor diagnostic/report inconsistency. |
| **W2** | Stage 2 URL Validation & Code Hygiene | Low | In [`prod-origin.js`](../../frontend/src/prod-origin.js#L9-L16), `isDisallowedBuildHost()` does not strip trailing DNS dots before comparing `LOCAL_HOSTS` or `.endsWith('.localhost')`; independent check showed `validateBuildApiUrl({ command: 'build', apiUrl: 'https://localhost.' })` succeeded (`OK: https://localhost.`). Unspecified IPv6 `https://[::]` and IPv4-mapped `https://[::ffff:127.0.0.1]` are also not matched. Additionally, `resolveDevApiUrl` in [`build-config.js`](../../frontend/src/build-config.js#L39) duplicates `resolveDevClientApiUrl` in `prod-origin.js` and is only called in tests. | Edge-case FQDN trailing-dot bypass; benign redundant export. |
| **W3** | Offline Validation Boundary & Stage 3 Scope | Informational | Real browser Google Fonts load (`fonts.googleapis.com` -> `fonts.gstatic.com`), live Socket.IO `polling` -> `wss://` upgrade under Cloudflare CSP, and Cloudflare Pages edge header behavior on preview/custom domains cannot be verified offline. Additionally, [`Dockerfile`](../../backend/Dockerfile) and [`fly.toml`](../../backend/fly.toml) remain pointed at `/api/health` (`strategy = "rolling"`) as required by Step 1.15 restrictions. | External Stage 4/5 validation and Stage 3 wiring still required before live staging traffic. |

---

## 3. Readiness Lifecycle Audit (`GET /api/ready`)

Inspected [`backend/src/matchmaking/runtime.js`](../../backend/src/matchmaking/runtime.js), [`backend/src/matchmaking/engine.js`](../../backend/src/matchmaking/engine.js), [`backend/src/server-lifecycle.js`](../../backend/src/server-lifecycle.js), [`backend/src/server.js`](../../backend/src/server.js), [`backend/src/http-errors.js`](../../backend/src/http-errors.js), and [`backend/tests/step18-server-wiring.test.js`](../../backend/tests/step18-server-wiring.test.js):

1. **Ready vs Unready Gating:**
   - **Disabled mode (`MATCHMAKING_ENABLED=false`, `getDisabledReadiness` at `runtime.js:564-575`):** Returns HTTP `200` `{ ok: true, ready: true, status: 'DISABLED' }` **only** when `!draining && phase === 'DISABLED' && started && (!listenedOnce || httpServer.listening)`. Pre-start returns `503 STARTING`; draining returns `503 DRAINING`; completed shutdown returns `503 CLOSED`.
   - **Enabled mode (`MATCHMAKING_ENABLED=true`, `getEnabledReadiness` at `runtime.js:863-873`):** Returns HTTP `200` `{ ok: true, ready: true, status: 'READY' }` **only** when `!draining && lastStartErrorCode === null && schemaVerified && started && (!listenedOnce || httpServer?.listening) && engine.state.availability === 'READY'`. Startup returns `503 STARTING`/`503 RECOVERING`; exhausted/incomplete boot recovery returns `503 RECOVERING`; draining/post-shutdown returns `503 DRAINING`; any non-`READY` `engine.state.availability` returns `503`.
2. **Startup Failure Behavior:**
   - Both disabled and enabled `start()` `catch` blocks (`L675`, `L1247`) set `draining = true` synchronously and run bounded `shutdown()`. Independent offline probes verified `503 {"ok":false,"ready":false,"status":"CLOSED"}` (disabled) and `503 {"ok":false,"ready":false,"status":"DRAINING"}` (enabled) with zero error strings/stack traces leaked.
3. **Race Conditions Between Transitions & Readiness:**
   - In both runtimes, `httpServer.listen()` completes **before** `started = true` (`L661-670`, `L1228-1233`). Requests arriving on the bound port during the async continuation before `started = true` (or while `listenBeforeRecovery: true` runs recovery) cleanly observe `started === false` and receive `503`.
   - In `shutdown()` (`L692`, `L1270`), `draining = true` is set synchronously before the first `await`, and `shutdown()` guards inside `start()` (`L651, L653, L666, L1157, L1165, L1171, L1192, L1209, L1229`) reject concurrent `start()` completion and keep `draining === true` so `/api/ready` cannot flip back to `200`.
4. **Zero DB Queries, Zero Secret Leaks, Security Controls & `/api/health` Preservation:**
   - `GET /api/ready` (`L121-133`) reads only in-memory closure booleans and `engine.state.availability`; it acquires zero pool connections or admission lanes.
   - Mounted **before** `express.json()`, `cookieParser()`, and `/api` `rateLimit` (`L137-144`), but **after** `app.disable('x-powered-by')`, `helmet()`, `cors(...)`, and the non-`GET/HEAD/OPTIONS` Origin check (`L97-117`), so it avoids body/cookie parsing DoS and avoids `429` self-outages while retaining CORS/Origin/Helmet protections (`160` consecutive calls passed cleanly with `0` DB queries). Note: because `/api/ready` is unauthenticated and exempt from rate limiting (by design for infrastructure probes), edge/Fly network protections remain the rate control for flood traffic; O(1) memory reads keep CPU cost minimal.
   - `GET /api/health` (`L146-149`) retains its exact JSON response (`{ ok: true, service: 'chatzy-api' }` or `{ ok: true, service: 'chatzy-api', availability }`) across `RECOVERING` and `DRAINING` (`200` confirmed in pipelined keep-alive test).
5. **Keep-Alive & `Connection: close` During Draining:**
   - When draining, `GET /api/ready` sets `Cache-Control: no-store` and `Connection: close` (`L129-130`) before returning `503`. Pipelined raw TCP test (`step18-server-wiring.test.js:1119-1142`) verified `HTTP/1.1 503 Service Unavailable` + `Connection: close` cleanly terminates persistent connections while allowing `/api/health` on the concurrent socket to finish draining cleanly.

---

## 4. Frontend Production Build Audit

Inspected [`frontend/src/prod-origin.js`](../../frontend/src/prod-origin.js), [`frontend/src/build-config.js`](../../frontend/src/build-config.js), [`frontend/vite.config.js`](../../frontend/vite.config.js), [`frontend/src/App.jsx`](../../frontend/src/App.jsx), [`frontend/src/matchmaking/useMatchmaking.js`](../../frontend/src/matchmaking/useMatchmaking.js), [`frontend/src/matchmaking/controller.js`](../../frontend/src/matchmaking/controller.js), [`frontend/e2e/helpers/e2e-servers.js`](../../frontend/e2e/helpers/e2e-servers.js), and [`frontend/tests/hosting-stage2.test.js`](../../frontend/tests/hosting-stage2.test.js):

1. **URL Validation Coverage (`assertProdClientApiUrl` & `validateBuildApiUrl`):**
   - Verified directly via CLI builds and Node edge-case harness:
     - Missing / blank / empty (`""` in `process.env`): fails build (`exit 1`, `VITE_API_URL_MISSING`). Note under Windows PowerShell specifically, setting `$env:VITE_API_URL=""` removes the env var from the child environment so `vite.config.js` reads local `frontend/.env` (`http://localhost:4000`) and still fails closed (`exit 1`, `VITE_API_URL_HTTPS_REQUIRED`).
     - HTTP origin (`http://api-staging.example.invalid`, `http://localhost:4000`): fails build (`exit 1`, `VITE_API_URL_HTTPS_REQUIRED`).
     - Loopback HTTPS (`https://localhost:4000`, `127.0.0.1`, `::1`, `[::1]`, `0.0.0.0`, `*.local`): fails build (`VITE_API_URL_LOCALHOST`). *(Exception: `https://localhost.` trailing-dot edge case — see W2.)*
     - Paths, multiple slashes, query strings, fragments (`/api`, `///`, `/?a=1`, `/#h`): fails (`VITE_API_URL_NOT_ORIGIN`).
     - Embedded credentials (`https://u:p@api-staging.example.invalid`): fails (`VITE_API_URL_MALFORMED`).
     - Valid HTTPS with single trailing slash (`https://api-staging.example.invalid/`) or default port (`:443`) or non-default port (`:8443`): normalized cleanly via `parsed.origin` (`https://api-staging.example.invalid` / `:8443`), and CSP header preserves explicit port (`https://host:8443 wss://host:8443`).
2. **Production Bundle Localhost Removal & Compile-Time Integrity:**
   - During `command === 'build'`, `vite.config.js:34-39` validates `rawApiUrl` **before** bundling and injects `define: { __CHATZY_PROD_API_URL__: JSON.stringify(resolvedApiOrigin) }`.
   - `App.jsx:6-8`, `useMatchmaking.js:9-11`, and `controller.js:44-47` resolve via `typeof __CHATZY_PROD_API_URL__ === 'string' ? assertProdClientApiUrl(__CHATZY_PROD_API_URL__) : resolveDevClientApiUrl(...)`.
   - Vite statically substitutes `__CHATZY_PROD_API_URL__` with the literal string, dead-code-eliminating `resolveDevClientApiUrl` and `'http://localhost:4000'` completely out of built bundles.
   - Because `__CHATZY_PROD_API_URL__` is compiled away into a string literal (`typeof "..." === "string"`), runtime globals or unsafe `window` properties cannot override it, and unsafe `VITE_API_URL` env values fail `vite.config.js` before bundling even if set alongside `.env` (`process.env.VITE_API_URL !== undefined ? process.env.VITE_API_URL : loaded.VITE_API_URL`).
   - Direct inspection of fresh production bundle output (`dist/assets/index-CynR3gnp.js`, `299.48 kB`) confirmed:
     - `localhost:4000` = **`false`**
     - `http://localhost` = **`false`**
     - `https://api-staging.example.invalid` = **`true`**
     - Only `localhost`/`127.0.0.1` tokens in the bundle originate from `assertProdClientApiUrl`'s validation blocklist (`LOCAL_HOSTS` / `.endsWith(".localhost")`) and `socket.io-client`'s `location.hostname` browser check.
3. **API & Socket.IO Origin Consistency:**
   - [`App.jsx`](../../frontend/src/App.jsx#L10-L120) uses `API_URL` both in `fetch(\`${API_URL}/api${path}\`)` and in `useMatchmaking({ apiUrl: API_URL, ... })`.
   - [`useMatchmaking.js`](../../frontend/src/matchmaking/useMatchmaking.js#L9-L19) defaults `apiUrl = DEFAULT_API_URL`, passing it to `createMatchmakingController`, which calls `io(baseUrl, { transports: ['polling', 'websocket'], withCredentials: true, ... })` and `fetch(\`${baseUrl}/api/health\`)`. Both REST and Socket.IO use the identical validated origin.
4. **Dev / E2E / Node / `esbuild` Compatibility:**
   - Dev (`command === 'serve'`): `validateBuildApiUrl` permits empty (`http://localhost:4000`) and explicit bare HTTP/HTTPS loopback origins (`http://127.0.0.1:49999`), preserving `npm run dev` and `startViteFrontend` (`GET /src/App.jsx` still contains bound `VITE_API_URL`, verified in `hosting-stage2.test.js:150`).
   - Node ESM & `esbuild` tests: verified across `96/96` frontend tests (native Node ESM where `import.meta.env` is `undefined`, `esbuild` with `VITE_API_URL: 'http://localhost:4000'`, and `esbuild` with `PROD: true` missing `VITE_API_URL` throwing `VITE_API_URL_MISSING`).

---

## 5. CSP and Cloudflare Headers Audit

Inspected [`frontend/public/_headers`](../../frontend/public/_headers), built temp `dist/_headers`, [`frontend/wrangler.toml`](../../frontend/wrangler.toml), [`frontend/index.html`](../../frontend/index.html), [`frontend/src/styles.css`](../../frontend/src/styles.css), and scanned all files under `frontend/src` & `frontend/public`:

1. **Exact Emitted Production `dist/_headers` (`VITE_API_URL=https://api-staging.example.invalid`):**
   - `/*`: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://api-staging.example.invalid wss://api-staging.example.invalid; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
   - `/`: `Cache-Control: public, max-age=0, must-revalidate`
   - `/index.html`: `Cache-Control: public, max-age=0, must-revalidate`
   - `/chatzy-home.png`: `Cache-Control: public, max-age=3600, must-revalidate`
   - `/chatzy-symbol.svg`: `Cache-Control: public, max-age=3600, must-revalidate`
   - `/assets/*`: `Cache-Control: public, max-age=31536000, immutable`
2. **Audit Checks:**
   - **Cache Behavior:** Both `/` and `/index.html` force browser revalidation (`max-age=0, must-revalidate`), all emitted files (`assets/*`, `chatzy-home.png`, `chatzy-symbol.svg`, `index.html`, `_headers`) have matching rules, and no `404.html` exists so Cloudflare Pages preserves native SPA fallback (`wrangler.toml` clean). Note: because chatZy has no client-side multi-route paths today, `/` + `/index.html` cover navigation; if sub-routes are added later, arbitrary paths served via SPA fallback would only match `/*` unless covered explicitly.
   - **CSP Tightness:** Zero `'unsafe-inline'`, zero `'unsafe-eval'`, zero wildcard `*`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`, `form-action 'self'`, and CSP line length is well under Cloudflare Pages' 2,000-character header-line ceiling.
   - **Compatibility With Frontend Assets:**
     - `frontend/index.html` loads only `/chatzy-symbol.svg` and `/src/main.jsx` (`<script type="module">`, bundled to `/assets/*.js`).
     - Static scan across `frontend/src` and `frontend/index.html` found zero `style=`, `style={{...}}`, `dangerouslySetInnerHTML`, `eval(`, or `new Function(`.
     - `styles.css:1` imports Google Fonts CSS (`https://fonts.googleapis.com/css2?...`), which references WOFF2 files from `https://fonts.gstatic.com`, matching `style-src 'self' https://fonts.googleapis.com` and `font-src 'self' https://fonts.gstatic.com`.
     - Socket.IO `transports: ['polling', 'websocket']` (`controller.js:341`) requires both `https://<api-host>` and `wss://<api-host>` in `connect-src`; committed `frontend/public/_headers` intentionally holds `connect-src 'self'` while `vite build` injects the environment-specific API origin into `dist/_headers`.
   - **Offline vs Live Validation Boundary:** Header syntax and static DOM/CSS compatibility are verified offline; live Cloudflare Pages edge response headers and Chromium runtime execution (fonts + XHR + WebSocket upgrade with 0 CSP violations) require live staging verification in Stage 5.

---

## 6. Independent Regression Test Results

All checks below were executed directly during this audit on unmodified workspace code:

| Check | Command | Observed Output |
|---|---|---|
| Targeted backend readiness & hosting | `node --test backend/tests/step18-server-wiring.test.js backend/tests/hosting-config.test.js` | **Exit 0 — `14/14` pass (`0` fail, `0` skipped, `8,784.72 ms`)** |
| Targeted frontend Stage 2 hosting | `node --test frontend/tests/hosting-stage2.test.js` | **Exit 0 — `6/6` pass (`0` fail, `0` skipped, `4,059.66 ms`)** |
| Full backend offline suite | `npm --prefix backend test` | **Exit 0 — `873/873` pass (`0` fail, `0` skipped, `46,517.63 ms`)** |
| Full frontend offline suite | `npm --prefix frontend test` | **Exit 0 — `96/96` pass (`0` fail, `0` skipped, `32,905.93 ms`)** |
| Live opt-in suites (no live flags) | `test:foundation:live`, `test:integration`, `test:matchmaking:live` | **Exit 0 — skipped cleanly (`2`, `13`, `6` skipped)** |
| Vite CLI build — valid HTTPS staging | `VITE_API_URL=https://api-staging.example.invalid` (`vite build` to temp `--outDir`) | **Exit 0 (`878 ms`)**; `dist/_headers` emitted cleanly; `localhost:4000=false`, `http://localhost=false` in JS/CSS/HTML |
| Vite CLI build — missing (`""`) | `spawnSync vite build` with `VITE_API_URL: ''` | **Exit 1** (`VITE_API_URL_MISSING: true`) |
| Vite CLI build — HTTP URL | `spawnSync vite build` with `VITE_API_URL: 'http://api-staging.example.invalid'` | **Exit 1** (`VITE_API_URL_HTTPS_REQUIRED: true`) |
| URL validation & CSP port probe | Direct `node -e` against `validateBuildApiUrl` + `renderCloudflareHeaders` | Verified `empty`, `http`, `localhttps`, `slash`, `multislash`, `path`, `query`, `frag`, `creds`, `port443`, `port8443`, `servlocal`, `servempty`; exposed `trailingdot` (`https://localhost.`) gap |
| Diff hygiene | `git diff --check` | **Exit 0** |

---

## 7. Security & Scope Verification

Verified directly via `git status --short`, targeted `git diff`, filesystem timestamps, and report scan:
- **Untouched Restricted Files:** `backend/Dockerfile`, `backend/.dockerignore`, `backend/fly.toml`, `backend/src/session.js`, `backend/src/server-lifecycle.js`, `backend/src/db.js`, `backend/migrations/`, `frontend/wrangler.toml`, `backend/.env` (`LastWriteTimeUtc 18-11-2026 12:42:40`, `934` bytes), and `frontend/.env` (`LastWriteTimeUtc 18-11-2026 11:21:17`, `35` bytes) have zero changes. *(Prior uncommitted Step 1.8–1.14 files remain in working tree alongside Step 1.15 files; Step 1.15 touched only its scoped Stage 1–2 files.)*
- **Zero Side Effects:** Zero live DB connections, zero schema/grant changes, zero emails/OTPs dispatched, zero cloud provisioning or deployments, zero commits/pushes, and zero secrets or infrastructure identifiers leaked in reports.

---

## 8. Remaining Warnings

1. **Startup-Failure Status Enum (`W1`):** `/api/ready` returns `503 CLOSED` (disabled) or `503 DRAINING` (enabled) instead of `503 UNAVAILABLE` after `start()` fails; Step 1.15 report wording should not be relied on verbatim for `'UNAVAILABLE'`.
2. **Trailing-Dot Loopback DNS & Duplicate Helper (`W2`):** `https://localhost.` / `https://127.0.0.1.` (with trailing root dot) is not stripped in `isDisallowedBuildHost()`; `resolveDevApiUrl` in `build-config.js` duplicates `resolveDevClientApiUrl`.
3. **Offline Verification Limits (`W3`):** Real Cloudflare Pages `_headers` execution, Chromium live CSP verification (Google Fonts + Socket.IO upgrade), and real `docker`/`flyctl` Stage 3/4 checks remain unexecuted offline.

---

## 9. Recommended Corrections (Optional Before / With Step 1.17 — Not Modified Here)

1. **`backend/src/matchmaking/runtime.js` (`L565-570`, `L864-866`) + `backend/tests/step18-server-wiring.test.js` & `docs/reviews/STEP1.15-STAGES1-2-IMPLEMENTATION-REPORT.md`:**
   - Either check `if (lastStartErrorCode !== null) return { ready: false, status: 'UNAVAILABLE' };` **before** checking `draining` (or after `phase === 'CLOSED'`) so `'UNAVAILABLE'` is genuinely reachable when startup fails, AND add an explicit enabled-mode startup-failure HTTP `/api/ready` test + assert the exact status string; OR remove the unreachable `'UNAVAILABLE'` branch and align docs/tests to `'DRAINING'`/`'CLOSED'`.
2. **`frontend/src/prod-origin.js` (`L9-16`) & `frontend/src/build-config.js` (`L39-42`) & `frontend/tests/hosting-stage2.test.js`:**
   - Normalize trailing DNS dots cleanly inside `isDisallowedBuildHost()` (`String(hostname || '').trim().toLowerCase().replace(/\.+$/, '')`) and reject `::` / `[::]` and IPv4-mapped loopback (`[::ffff:127....]`), adding `'https://localhost.'` and `'https://127.0.0.1.'` to `hosting-stage2.test.js`.
   - Remove redundant `resolveDevApiUrl` from `build-config.js` by re-exporting `resolveDevClientApiUrl` from `prod-origin.js` (or consolidating cleanly).

---

## 10. Recommendation for Step 1.17

**Proceed to Step 1.17 (Stage 3 — Offline Docker Hardening, Fly Single-Instance Config & `deploy-fly-single` Orchestrator)** cleanly. Step 1.15 Stages 1–2 provide a sound, well-tested foundation (`873/873` backend, `96/96` frontend). Fold the minor `W1`/`W2` polish fixes above into Step 1.17 (or a tiny pre-Stage-3 hygiene pass) before running Stage 3's `Dockerfile` (`/api/ready` `HEALTHCHECK`) and `fly.toml` (`strategy = "immediate"`, `/api/ready` check) implementation and Stage 4 Docker/Fly CLI validation.
