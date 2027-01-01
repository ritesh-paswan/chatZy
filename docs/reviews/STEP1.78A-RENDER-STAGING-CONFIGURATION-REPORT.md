# Step 1.78A — Render Staging Configuration Report

**Date:** 2027-01-01  
**Branch / Verified Base Commit:** `feature/phase1-step1.6` @ `e78cd1672d679e9e75ca0d5259a542788323e853`  
**Scope:** Staging-only Render Docker Blueprint (`render.yaml`), focused configuration/lifecycle tests, and operational setup documentation — zero deployments, no Render/cloud changes, no database/DNS/OTP changes, and no Git commits/pushes.

---

## 1. Backend Container, Startup, Graceful Shutdown & `/api/ready` Inspection

1. **Docker Build Context & `rootDir: backend` Compatibility ([backend/Dockerfile](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/Dockerfile), [backend/.dockerignore](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/.dockerignore)):**
   - `backend/Dockerfile` executes `COPY --chown=root:node package.json package-lock.json ./` and `COPY --chown=root:node src ./src` (`./`-relative to `backend/`), excludes dev/secret/migration files via `backend/.dockerignore` (`.env*`, `migrations/`, `scripts/`, `tests/`, `docs/`, `fly.toml`, `src/staging-*`), targets `node:22-alpine` ([backend/package.json#L6](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/package.json#L6) `"engines": {"node": ">=22"}`), and runs `"node", "src/server.js"` under non-root `USER node` and `ENTRYPOINT ["/sbin/tini", "--"]`.
   - Setting `rootDir: backend` with `dockerfilePath: Dockerfile` and `dockerContext: .` in [render.yaml](file:///c:/Users/Ritesh%20PASWAN/chatZy/render.yaml) scopes Render's Docker build strictly to `backend/`, ensures `backend/.dockerignore` sits at context root, omits `frontend/` and `docs/` from Docker builds, and preserves the exact `Dockerfile` startup command without setting `dockerCommand` or `preDeployCommand`.
2. **`PORT` & `HOST` Handling ([config.js#L21,L41](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L21)):**
   - `Dockerfile` sets `HOST=0.0.0.0` and default `PORT=8080`. Render dynamically injects `PORT` (typically `10000`) at container launch, which overrides `8080` cleanly in `config.port` (`0..65535`). `render.yaml` intentionally omits `PORT` so Render's injected port applies without conflict.
3. **Graceful Shutdown ([server-lifecycle.js#L202-L216](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server-lifecycle.js#L202-L216), [runtime.js#L448](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L448)):**
   - `/sbin/tini` forwards Render `SIGTERM` cleanly to `serverLifecycle.handleSignal`, closing idle keep-alive connections (`closeIdleConnections()`) and draining within `MATCHMAKING_SHUTDOWN_TIMEOUT_MS = "5000"` (`+2000ms` watchdog = `7s`), inside Render's default `30s` `maxShutdownDelaySeconds`.
4. **Readiness Endpoint (`/api/ready`, [runtime.js#L119-L132,L617-L629](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L119-L132)):**
   - Unauthenticated, zero-DB, `O(1)` probe mounted *before* `/api` rate limiting with `Cache-Control: no-store`.
   - Returns HTTP `503` during `STARTING`, `RECOVERING`, `DRAINING` (`Connection: close`), `CLOSED`, and `UNAVAILABLE`, and HTTP `200 {"ok":true,"ready":true,"status":"DISABLED"}` only after DB boot checks (`SELECT 1`, `auth_sessions LIMIT 0`) finish and `httpServer` is listening. Appropriately models container readiness for Render `healthCheckPath: /api/ready`.

---

## 2. Deliverables Created

1. **[render.yaml](file:///c:/Users/Ritesh%20PASWAN/chatZy/render.yaml):**
   - Single `type: web` service `chatzy-api-staging` (`runtime: docker`, `repo: https://github.com/ritesh-paswan/chatZy.git`, `branch: feature/phase1-step1.6`, `rootDir: backend`, `dockerfilePath: Dockerfile`, `dockerContext: .`, `region: singapore`, `plan: free`, `healthCheckPath: /api/ready`, `autoDeployTrigger: off`).
   - Preserves all safety locks (`MATCHMAKING_ENABLED="false"`, `COOKIE_SAMESITE="lax"`, `NODE_ENV="production"`, `HOST="0.0.0.0"`, `DEV_PRINT_OTP="false"`, `CHATZY_DISABLE_DOTENV="1"`, `DB_SSL="true"`, `DB_PORT="4000"`, `DB_NAME="chatzy"`, `EMAIL_REQUIRED="false"`, `MATCHMAKING_SHUTDOWN_TIMEOUT_MS="5000"`, `HTTP_KEEP_ALIVE_TIMEOUT_MS="65000"`, `HTTP_HEADERS_TIMEOUT_MS="66000"`, `HTTP_REQUEST_TIMEOUT_MS="300000"`).
   - Leaves all sensitive/environment-specific keys (`DB_HOST`, `DB_USER`, `DB_PASSWORD`, `JWT_SECRET`, `OTP_HMAC_KEY`, `WEB_ORIGINS`, `ALLOWED_COLLEGE_DOMAINS`, `TRUST_PROXY_HOPS`, `RESEND_API_KEY`, `EMAIL_FROM`) set to `sync: false` with **zero secrets or placeholder domain values embedded**.
   - Preserves unchanged `db.js` pool limit (`8`) & `DatabaseAdmission` bounds and includes no auto-migration command.
2. **[backend/tests/render-blueprint.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/render-blueprint.test.js):**
   - Parses `render.yaml` strictly and verifies schema properties, `rootDir`/Dockerfile/startup preservation, absent `dockerCommand`/`preDeployCommand`/`PORT`/secret literals, subprocess disabled boot on Render `PORT=10000` + `0.0.0.0` + `/api/ready` (`200 DISABLED`) + `/api/admin/safety/reports` (`404`) + `cookieOptions` (`httpOnly: true, secure: true, sameSite: 'lax'`) + keep-alive timeouts + `SIGTERM` drain, and Fly/Cloudflare non-interference.

---

## 3. Render Dashboard Setup, Environment Variables, Deployment & Rollback Guide

### 3.1 Dashboard Blueprint Onboarding (When Authorized)
1. **Apply Blueprint Manually:** In Render Dashboard, select **New -> Blueprint**, connect `ritesh-paswan/chatZy`, branch `feature/phase1-step1.6`, and confirm the single `chatzy-api-staging` web service in `singapore` (`plan: free`).
2. **Supply Required Environment Variables (`sync: false`, Names Only):**
   - `DB_HOST`, `DB_USER` (`<stagingPrefix>.stage_app`), `DB_PASSWORD` (isolated staging TiDB Singapore DML account; **not** dev DB or `.root`). Allowlist Render Singapore outbound CIDRs in TiDB Cloud staging IP Access List.
   - `JWT_SECRET`, `OTP_HMAC_KEY` (distinct random strings `>= 32` chars).
   - `WEB_ORIGINS` (exact HTTPS web origin on a **same-site custom domain**, e.g. `https://app.<domain>`, matching `VITE_API_URL=https://api.<domain>` — **never weaken `COOKIE_SAMESITE` to `none`** for raw `.pages.dev` / `.onrender.com` cross-site testing).
   - `ALLOWED_COLLEGE_DOMAINS` (verified staging allowlist).
   - `TRUST_PROXY_HOPS` (calibrate empirically behind Render's LB with DNS-only `api` CNAME using an RFC 5737 `X-Forwarded-For` test before multi-user access; avoid leaving `0` in production behind proxies).
   - `RESEND_API_KEY`, `EMAIL_FROM` (set alongside flipping `EMAIL_REQUIRED=true` manually once Resend sender domain verification completes; keep `EMAIL_REQUIRED=false` initially until domain/email activation is authorized).
3. **Database Migrations (Strictly Manual Out-of-Band):** Run `db:migrate:staging:dry-run`, `db:migrate:staging`, and `db:migrate:staging:verify` separately before serving user traffic (never via Render `preDeployCommand` or container startup).

### 3.2 Manual Deploy, Health Checks & Rollback
- **Deploy Trigger (`autoDeployTrigger: off`):** Pushes to `feature/phase1-step1.6` do not auto-deploy. Trigger builds explicitly via Render Dashboard **Manual Deploy** (`Deploy latest commit` or `Clear build cache & deploy`). Confirm `/api/ready` reports HTTP `200` (`status: "DISABLED"`) and logs confirm no startup migration or matchmaking runtime (`retention: null`).
- **Rollback Procedure:** Render retains previous build/image revisions in **Events / Deploys**. To roll back cleanly in Dashboard, select the last healthy deploy revision and click **Rollback to this deploy** (note: if rolling back across any schema change, verify `backend/migrations/` compatibility first — all current `000`–`003` migrations remain strictly additive). Because `plan: free` sleeps after `15m` idle and overlaps replacement containers at deploy time, keep `MATCHMAKING_ENABLED="false"` permanently on Free plan.

---

## 4. Non-Interference & Targeted Verification Evidence

- **Fly.io & Cloudflare Pages Untouched:** Verified directly that [backend/fly.toml](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/fly.toml), [.github/workflows/deploy-backend-single.yml](file:///c:/Users/Ritesh%20PASWAN/chatZy/.github/workflows/deploy-backend-single.yml) (`workflow_dispatch` manual only, no `push:` trigger), [frontend/wrangler.toml](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/wrangler.toml), [frontend/vite.config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/vite.config.js), and [frontend/public/\_headers](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/public/_headers) remain completely unmodified.
- **Targeted Tests Run After Final Config/Test Edits (`0` failures, `0` skipped):**
  - `node --test tests/render-blueprint.test.js tests/hosting-config.test.js` (in `backend/`): **`8/8` passed** (`exit 0`, `655.88 ms`).
  - `node --test tests/hosting-stage2.test.js` (in `frontend/`): **`6/6` passed** (`exit 0`, `4783.84 ms`, including temp-dir production Vite build & `_headers` CSP verification).
