# Step 1.51 — Prioritized Security Remediation Report

**Date:** 2026-12-29  
**Branch:** `feature/phase1-step1.6`  
**Reference Report Inspected:** `docs/reviews/STEP1.50-CONSOLIDATED-PRODUCT-SECURITY-AUDIT.md` *(Note: prompt referenced `docs/reviews/STEP1.50-SECURITY-AUDIT-REPORT.md`; the actual report present in `docs/reviews/` is `STEP1.50-CONSOLIDATED-PRODUCT-SECURITY-AUDIT.md`)*  
**Final Decision:** `STEP1.51_PARTIAL_REMEDIATION_WITH_BLOCKERS`

> **Production Readiness Statement:** This step resolves local code-level defects only under offline/mocked verification. ChatZy is **not** production-ready and remains blocked on external infrastructure, live provider verification, proxy/NAT testing, and repository commit hygiene.

---

## 1. Executive Summary

An independent code-level verification and narrowly scoped remediation pass was performed for findings **`F-50-01` through `F-50-06`** from Step 1.50 while preserving all protected boundaries:

- **Code-Level Remediations Implemented (`F-50-01`, `F-50-03`, `F-50-04`):**
  - **`F-50-01` (Account Enumeration):** Reordered `POST /api/auth/request-otp` in `backend/src/auth-routes.js` so DB `verification_otps` and bounded per-router cooldown/window throttling run **before** `users` eligibility inspection across both same-mode (`signin` -> `signin`) and cross-mode (`signin` <-> `register`) requests, checked global email-delivery readiness cleanly before user lookup in `signin`, and added bounded timing parity when live email delivery is configured.
  - **`F-50-03` (College-Domain Consistency):** Consolidated canonical domain syntax normalization (`normalizeCollegeDomain`, `normalizeCollegeDomains`) in `backend/src/auth-utils.js` across email parsing (`normalizeEmail`), domain allowlisting (`isAllowedEmail`), `backend/src/config.js`, `backend/src/profile-service.js`, `backend/src/session.js`, and `backend/src/matchmaking/runtime.js`, and aligned `GET /api/auth/me` (`sessionFromToken`, `createRequireAuth`, `session-runtime.js` `requireAuth`, and disabled-runtime sessions) with active `ALLOWED_COLLEGE_DOMAINS` / runtime `collegeDomains`. Preserved Indian `.ac.in` / `.edu.in` college domains and made zero name/gender assumptions from emails.
  - **`F-50-04` (Origin & Browser CSRF Hardening):** Extracted `hasUntrustedHttpOrigin` in `backend/src/http-errors.js` and enforced it in `backend/src/matchmaking/runtime.js` (`buildExpressApp` non-GET/HEAD/OPTIONS routes) and `backend/src/safety/routes.js` (`/api/admin/safety/*`) to block untrusted `Origin` (`https://evil.example`, `'null'`), cross-site/missing-origin `Sec-Fetch-Site: cross-site` / `none`, disallowed `Referer` origins, and HTML `<form>` `Content-Type` submissions on `/api/*` state-changing routes (such as `/api/auth/logout`) while keeping legitimate non-browser API clients intact.
- **Verified Architectural / External Items (`F-50-02`, `F-50-05`, `F-50-06`):**
  - **`F-50-02`:** Confirmed **zero** `DatabaseAdmission` bypasses exist in enabled mode (`MATCHMAKING_ENABLED=true`). Disabled mode (`MATCHMAKING_ENABLED=false`) uses direct `pool` per the explicit Phase 0 contract (`backend/src/db-admission.js:14`, omitting `/api/admin/safety/*` where Step 1.7B tables need not exist yet); changing protected lanes/deadlines/pool limits or rewriting Phase 0 pool mocks is out of scope and documented as an architectural follow-up.
  - **`F-50-05` & `F-50-06`:** `TRUST_PROXY_HOPS` (`0` default in `config.js`, `"1"` in `backend/fly.toml`) and missing STUN-only TURN relay (`DEFAULT_ICE_SERVERS`) remain environment/infrastructure-dependent items verified statically and documented cleanly.

All regression suites passed sequentially after the final edit: `5/5` new Step 1.51 security tests, `940/940` backend tests, `146/146` frontend tests, `66/66` Playwright E2E tests, and `git diff --check` exit `0`.

---

## 2. Finding-by-Finding Verification

| ID | Classification | Affected Files & Functions | Reproducible Behavior (Pre-Fix) | Security Impact | Disposition |
| --- | --- | --- | --- | --- | --- |
| **F-50-01** | **Confirmed Code Defect (`P2`)** | `backend/src/auth-routes.js` (`createAuthRouter`, `/request-otp`, `/verify-otp`) | `mode: 'signin'` queried `users` before `verification_otps`, skipping cooldown/window writes and `sendVerificationEmail` when the account was unknown, banned, or unattested (`200` on repeat calls vs `429` for registered active accounts; `200` on unconfigured delivery vs `503`; instant response vs email RTT; `signin` -> `register` cross-mode differential). | Active account existence enumeration on college email addresses. | **Remediated** in `backend/src/auth-routes.js` + regression tested. |
| **F-50-02** | **Confirmed Architectural Design / Follow-up (`P2` Behavioral, `No Enabled-Mode Bypass`)** | `backend/src/matchmaking/runtime.js` (`createDisabledRuntime`, `createEnabledRuntime`), `backend/src/auth-database.js`, `backend/src/db-admission.js`, `backend/src/db.js` | Enabled mode routes auth, profile, session, and safety strictly through `DatabaseAdmission` (`0` bypasses). Disabled mode (`MATCHMAKING_ENABLED=false`) passes raw `pool` (`connectionLimit: 8`) per `db-admission.js:14` and leaves `/api/admin/safety/*` unmounted (`404`). | In Phase 0 disabled mode, concurrent `/api/profile/discover` queries share the raw 8-connection pool with OTP auth without bounded `DatabaseAdmission` slot wait/timeouts; `/api/admin/safety` is unavailable while matchmaking is off. | **Verified & Documented** without changing protected deadlines, lanes, or pool limits; enabled-mode admission-path regression test added. |
| **F-50-03** | **Confirmed Code Defect (`P3`)** | `backend/src/auth-utils.js`, `config.js`, `profile-service.js`, `session.js`, `session-runtime.js`, `matchmaking/runtime.js` | (1) `normalizeEmail` checked local-part dots/length but accepted malformed domain labels (`college..edu`, `.college.edu`, `college-.edu`) and `config.js` checked only `/\s/`. (2) `session.js` `inspectSession` defaulted `collegeDomains = null` and `session-runtime.js:requireAuth` passed `matchmaking: false`, so `GET /api/auth/me` returned `200` for removed college domains while `profile-routes` and enabled matchmaking returned `403`. | Inconsistent domain enforcement and broken session loop when an institution domain is disabled/removed; malformed domain acceptance in env parsing/email normalization. | **Remediated** cleanly across parser, config, profile discovery, `session.js`, `session-runtime.js`, and disabled runtime. |
| **F-50-04** | **Confirmed Defense-in-Depth Gap (`P3`)** | `backend/src/matchmaking/runtime.js` (`buildExpressApp`), `backend/src/safety/routes.js`, `backend/src/http-errors.js` | State-changing HTTP routes allowed missing `Origin` without inspecting browser Fetch Metadata (`Sec-Fetch-Site`), `Referer`, or simple HTML `<form>` `Content-Type`s (such as `/api/auth/logout` accepting empty/form bodies); safe while `COOKIE_SAMESITE=lax`, weaker if `COOKIE_SAMESITE=none` were ever used. | Potential browser form/CSRF surface on cookie-authenticated POST routes if `COOKIE_SAMESITE=none` were enabled and `Origin` were absent/stripped. | **Remediated** with `hasUntrustedHttpOrigin` preserving legitimate non-browser callers (`curl`/Node/Socket polling). |
| **F-50-05** | **Environment / Deployment Dependent (`P3`)** | `backend/src/config.js` (`trustProxyHops`), `backend/src/matchmaking/runtime.js` (`app.set('trust proxy', ...)`), `backend/fly.toml` (`TRUST_PROXY_HOPS = "1"`) | Express `express-rate-limit` derives client IP from `req.ip`; default `TRUST_PROXY_HOPS` is `0` (`config.js:92`), `fly.toml` sets `"1"` for Fly Proxy and documents `"2"` only for origin-locked Cloudflare Proxy + Fly Proxy. | Cannot verify actual live reverse-proxy hop count offline; mis-matched hops cause either shared proxy rate-limit lockouts or `X-Forwarded-For` spoofing. | **Verified Statically & Documented** (no live guess introduced). |
| **F-50-06** | **Confirmed External Infrastructure Blocker (`P2` / Env)** | `frontend/src/matchmaking/call-protocol.js` (`DEFAULT_ICE_SERVERS`), `frontend/src/matchmaking/webrtc-call.js` | Only `stun:stun.l.google.com:19302` is configured (`no TURN`). Direct host/srflx candidates pass localhost Chromium/Edge tests but fail behind symmetric NATs or restrictive campus/mobile firewalls. | Cross-network real-world calling unreliable without a metered TURN relay. | **Confirmed External Blocker** (TURN intentionally not provisioned). |

---

## 3. Confirmed vs. Unconfirmed / Architectural Findings

- **Confirmed Remediable Code Issues Fixed in Step 1.51:**
  - `F-50-01` (OTP sign-in account enumeration across repeat calls, cross-mode `signin`<->`register`, and unconfigured delivery status/timing).
  - `F-50-03` (Domain syntax edge cases in `normalizeEmail`/`ALLOWED_COLLEGE_DOMAINS` + `/api/auth/me` & disabled Socket.IO missing active `collegeDomains` policy check).
  - `F-50-04` (Browser CSRF signals when `Origin` is omitted: `Sec-Fetch-Site`, `Referer`, and simple HTML `<form>` content types on `/api/*` non-GET endpoints and `/api/admin/safety/*`).
- **Confirmed Non-Bypass Architectural Design (`F-50-02`):**
  - Enabled mode has **zero** `DatabaseAdmission` bypasses (all auth, profile, session, safety, and matchmaking operations run inside admission lanes).
  - Disabled mode (`MATCHMAKING_ENABLED=false`) raw `pool` access is the intentional Phase 0 wiring (`backend/src/db-admission.js:14`) verified by Phase 0 tests using stub `pool.query`/`pool.execute` mocks, and `/api/admin/safety` is intentionally omitted until matchmaking schema (`002_matchmaking_safety.sql`) is present.
- **Infrastructure / External Provider Blockers (`F-50-05`, `F-50-06`):**
  - Verified statically as environment-dependent (`TRUST_PROXY_HOPS`, live TURN relay); no production assumption guessed locally.

---

## 4. Exact Files Changed in Step 1.51

### Modified Files (Step 1.51 Scope Only)
1. [backend/src/auth-utils.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-utils.js) — Added `normalizeCollegeDomain` and `normalizeCollegeDomains`; enforced strict DNS label validation in `normalizeEmail` and `isAllowedEmail`.
2. [backend/src/config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js) — Validated and normalized `ALLOWED_COLLEGE_DOMAINS` entries with `normalizeCollegeDomain` at startup.
3. [backend/src/profile-service.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-service.js) — Reused `normalizeCollegeDomain` / `normalizeCollegeDomains` in `validateDiscoveryQuery`, `isEligibleUserRow`, and `canViewProfile`.
4. [backend/src/session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js) — Defaulted `inspectSession` and `sessionFromToken` to normalized `config.collegeDomains` and exported `createRequireAuth({ collegeDomains })`.
5. [backend/src/session-runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session-runtime.js) — Updated `runtime.requireAuth` to pass `matchmaking: true` (`repository.domains`) while preserving `sessionFromToken` Socket handshake fence compatibility (`gateway.attach` still enforces `repository.domains`).
6. [backend/src/http-errors.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/http-errors.js) — Added `hasUntrustedHttpOrigin` helper enforcing `Origin`, `Sec-Fetch-Site`, `Referer`, and form `Content-Type` CSRF checks cleanly.
7. [backend/src/matchmaking/runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js) — Tightened `validateNetworkAndDomains` with `normalizeCollegeDomain`; replaced non-GET Origin middleware with `hasUntrustedHttpOrigin`; wired runtime `collegeDomains` into disabled-mode `phase0Sessions`.
8. [backend/src/safety/routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/safety/routes.js) — Applied `hasUntrustedHttpOrigin` middleware across `/api/admin/safety/*`.
9. [backend/src/auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js) — Added bounded `requestThrottle` state synchronized with `verification_otps` checks before user lookup; enforced pre-user delivery readiness on `mode: 'signin'`, timing smoothing when live delivery is enabled, and throttle cleanup on `/verify-otp`.
10. [backend/tests/auth-routes.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/auth-routes.test.js) — Aligned mock DB query queue order in `returning signin mode...` with the anti-enumeration `verification_otps`-first query order.

### New Files Added in Step 1.51
1. [backend/tests/step151-security-remediation.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step151-security-remediation.test.js) — Dedicated offline regression suite covering `F-50-01`, `F-50-02`, `F-50-03`, and `F-50-04`.
2. [docs/reviews/STEP1.51-SECURITY-REMEDIATION-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.51-SECURITY-REMEDIATION-REPORT.md) — This report.

*(Zero protected infrastructure files — `db-admission.js`, `db.js`, `auth-database.js`, `fly.toml`, `Dockerfile`, `.env`, `wrangler.toml`, CI workflows — were modified.)*

---

## 5. Remediation Details

### `F-50-01` — Returning Student Sign-In Enumeration
- `POST /api/auth/request-otp` now checks DB `verification_otps` AND a bounded in-memory `requestThrottle` map (`MAX_THROTTLE_ENTRIES = 10000`, pruned by `OTP_WINDOW_MS = 15m`) **prior to querying `users`**.
- Unknown, suspended (`banned`/`disabled`), and unattested (`adult_attested = 0`) accounts in `mode: 'signin'` record the exact same cooldown/window metadata in memory before calling `conn.rollback()` and returning the neutral `200` message (`"If an eligible verified account exists for this email, a sign-in code has been sent."`), closing repeat-request (`429` within 60s / after 3 codes in 15m) and cross-mode (`signin` <-> `register`) enumeration oracles without polluting `verification_otps` with fake rows.
- In `mode: 'signin'`, global unconfigured delivery (`!config.devPrintOtp && !config.emailDeliveryConfigured`) fails identically (`503`) before querying `users`, and when live email delivery is configured, ineligible `signin` paths apply a small jittered floor (`40–80ms`) after releasing the DB connection. Completing `/verify-otp` clears `requestThrottle.delete(email)`.

### `F-50-03` — Unified College-Domain Validation & Session Consistency
- `normalizeCollegeDomain` enforces ASCII domain syntax (`4..253` chars, `>=2` DNS labels, no `..`, no leading/trailing `.` or `-`, alphabetic final TLD `[a-z]{2,63}`), supporting standard Indian domains (`.ac.in`, `.edu.in`) while blocking malformed strings cleanly across `auth-utils.js`, `config.js`, `profile-service.js`, and `matchmaking/runtime.js`.
- `inspectSession`, `sessionFromToken`, `createRequireAuth`, disabled-mode `phase0Sessions`, and `sessionRuntime.requireAuth` consistently reject sessions whose `college_domain` is no longer present in active `ALLOWED_COLLEGE_DOMAINS` / runtime `collegeDomains`. (`sessionRuntime.sessionFromToken` keeps Socket.IO handshake compatibility with `gateway.attach` per existing Unit 6 session-fence recovery guarantees.)

### `F-50-04` — Browser CSRF & Origin Hardening Without Breaking API Clients
- `hasUntrustedHttpOrigin(req, webOrigins, { rejectFormContentType })` rejects:
  - Any explicit `Origin` header not strictly present in `webOrigins` (including `'null'`),
  - Missing `Origin` when `Sec-Fetch-Site` is present and not `'same-origin'` or `'same-site'`,
  - Missing `Origin` when `Referer` parses outside `webOrigins` or is malformed,
  - HTML `<form>` `Content-Type` headers (`application/x-www-form-urlencoded`, `multipart/form-data`, `text/plain`) on `/api/*` non-GET/HEAD/OPTIONS routes and `/api/admin/safety/*` POST routes (protecting cookie-authenticated endpoints such as `POST /api/auth/logout`).
- Non-browser API/CLI/health/test clients with no `Origin` and no cross-site browser metadata/form headers remain accepted safely (`COOKIE_SAMESITE=lax` remains enforced outside explicit prod overrides).

---

## 6. Tests Executed & Exact Results

All verification ran sequentially on Windows against local offline/mocked environments after the final code edit:

1. **Targeted Security Regression Suite (`backend/tests/step151-security-remediation.test.js`):**
   - Command: `node --test backend/tests/step151-security-remediation.test.js`
   - Outcome: **5/5 passed**, `0` failed, `0` skipped (`2003.336 ms`, exit `0`).
2. **Full Backend Offline Suite (`npm --prefix backend test`):**
   - Command: `npm --prefix backend test`
   - Outcome: **940/940 passed**, `0` failed, `0` skipped (`49084.324 ms`, exit `0`) — includes all existing 935 backend unit/integration/security/compliance tests + 5 new Step 1.51 tests (mocked/offline DB and mocked email delivery; zero live TiDB or Resend connections).
3. **Full Frontend Offline Suite (`npm --prefix frontend test`):**
   - Command: `npm --prefix frontend test`
   - Outcome: **146/146 passed**, `0` failed, `0` skipped (`33115.8801 ms`, exit `0`).
4. **Full Playwright E2E Suite (`npm --prefix frontend run test:e2e`):**
   - Command: `npm --prefix frontend run test:e2e` (`workers: 1`, `retries: 0`)
   - Outcome: **66/66 passed**, `0` failed, `0` skipped (`5.3m` / `5m23s`, exit `0`; headless Chromium & local Edge against offline local loopback servers, mocked OTP, and synthetic media tracks; note `API error: UNEXPECTED_ERROR` logged 3 times during expected fault tests in `01-phase0-and-auth.spec.js`).
5. **Diff Whitespace / Conflict Integrity:**
   - Command: `git diff --check`
   - Outcome: **Exit `0`** (`DIFF_CHECK_EXIT=0`).

---

## 7. Remaining Risks & External Dependencies

1. **Proxy Hop Calibration (`F-50-05`):** Live staging edge proxy configuration (`Fly Proxy` `TRUST_PROXY_HOPS="1"` vs `"2"` behind Cloudflare proxy) must be verified by inspecting live `req.ip` before opening public student traffic.
2. **Phase 0 Disabled Mode DB Admission (`F-50-02` follow-up):** If high concurrent Phase 0 `/api/profile/discover` traffic is expected while `MATCHMAKING_ENABLED=false`, evaluate wrapping disabled-mode routers in bounded `DatabaseAdmission` lanes (and deciding Phase 0 `/api/admin/safety` moderation needs) in a dedicated infrastructure step.
3. **TURN Relay Provisioning (`F-50-06`):** Real-world cross-network audio/video calling requires a provisioned, authenticated TURN relay outside localhost STUN.
4. **External Provider Activation Gates:** Managed TiDB Starter cluster grants & `000`–`003` migrations, Resend verified sender domain & institutional `.edu`/`.ac.in` deliverability, same-site custom domain DNS/TLS (`COOKIE_SAMESITE=lax`), live single-instance Render/Fly container rollout verification, and physical iOS/Android/Firefox testing remain external prerequisites.

---

## 8. Explicit Confirmation of Strict Boundaries

- **Real OTP / Email Delivery:** `RESEND_API_KEY`, `EMAIL_FROM`, and `EMAIL_REQUIRED` were not configured or enabled; zero real OTPs or emails were sent.
- **Secrets / Live Databases:** Zero `.env` files were opened or edited; zero connections were made to live TiDB instances; no migrations were run.
- **Protected DB Admission & Pool Settings:** `backend/src/db-admission.js` (`lanes`, `waitMs`, `connectionTimeoutMs: 3000`), `backend/src/db.js` (`connectionLimit: 8`), `auth-database.js`, deadlines, and schemas were completely untouched.
- **Matchmaking / Ephemeral Guarantees:** `MATCHMAKING_ENABLED` remains `'false'` by default in `config.js` and `fly.toml`; zero persistent chat history, DMs, or previous-conversation lists were added.
- **Infrastructure / Git:** No cloud resources, TURN relays, deployments, commits, or pushes were executed.

---

## 9. Git Status & Diff Summary

- Modified tracked files in Step 1.51: `backend/src/auth-routes.js`, `backend/src/auth-utils.js`, `backend/src/config.js`, `backend/src/http-errors.js`, `backend/src/matchmaking/runtime.js`, `backend/src/safety/routes.js`, `backend/src/session-runtime.js`, `backend/src/session.js`, `backend/tests/auth-routes.test.js` (alongside existing Step 1.25 untracked `backend/src/profile-service.js` update).
- Added in Step 1.51: `backend/tests/step151-security-remediation.test.js`, `docs/reviews/STEP1.51-SECURITY-REMEDIATION-REPORT.md`.
- Note: Pre-existing uncommitted Steps 1.8–1.50 changes remain in the working tree as requested (zero Git commits/pushes made).

---

## 10. Final Decision

**Decision:** **`STEP1.51_PARTIAL_REMEDIATION_WITH_BLOCKERS`**

Code-level security defects `F-50-01`, `F-50-03`, and `F-50-04` are remediated and verified across `1,152` automated offline checks (`940` backend + `146` frontend + `66` Playwright E2E) with `git diff --check` exit `0`. Progression toward staging remains gated on live external provider verification (`F-50-05`, `F-50-06`, TiDB/Resend/DNS/TURN) and architectural sign-off on Phase 0 `F-50-02` follow-up scope.
