# Step 1.52 — Independent Security Regression Audit

**Audit Date:** 2026-12-29  
**Audit Type:** Independent Adversarial Verification & Regression Audit (Zero Application Source Edits)  
**Primary Reference Reports:**
- `docs/reviews/STEP1.50-CONSOLIDATED-PRODUCT-SECURITY-AUDIT.md`
- `docs/reviews/STEP1.51-SECURITY-REMEDIATION-REPORT.md`  
**Final Decision:** `STEP1.52_SECURITY_AUDIT_PASS_WITH_BLOCKERS`

---

## 1. Executive Summary

An independent, adversarial security audit was carried out on the Step 1.51 remediations across OTP authentication, college-domain enforcement, Origin/CSRF guards, database admission paths, session authorization, and ephemeral conversation boundaries.

### Headline Outcomes
- **Zero Critical (`P0`) or High (`P1`) vulnerabilities** were discovered.
- **Step 1.51 Core Remediations Hold Under Standard Paths:** Same-process `signin` cooldown/window parity (`429` within 60s / after 3 codes in 15m), cross-mode `signin` <-> `register` parity, Indian academic domain enforcement (`.ac.in`, `.edu.in`), `GET /api/auth/me` revoked-domain rejection (`401`), lowercase `/api/*` HTML `<form>` CSRF denial (`403`), `DatabaseAdmission` enabled-mode isolation (`0` raw pool queries), and ephemeral zero-message-storage guarantees all passed direct adversarial testing.
- **Three Reproducible Findings Uncovered During Adversarial Probing:**
  1. **`F-52-01` (`P2` — Moderate):** Returning sign-in (`mode: 'signin'`) leaks registered active account existence when `sendVerificationEmail()` fails at runtime (`503` vs `200`) and across process restarts (`requestThrottle` in-memory loss vs DB `verification_otps`).
  2. **`F-52-02` (`P3` — Low):** Step 1.51's `/api` path regex (`/^\/api(?:\/|$)/.test(req.path || '')`) in `backend/src/matchmaking/runtime.js:133` is case-sensitive, letting `POST /API/auth/logout` bypass form-`Content-Type` CSRF checks (`200` instead of `403`, still gated by `COOKIE_SAMESITE=lax` in modern browsers).
  3. **`F-52-03` (`P3` — Low):** Replacing `/\s/.test(d)` with `normalizeCollegeDomain(d) === null` in `backend/src/matchmaking/runtime.js:76` allows whitespace-padded `collegeDomains` arrays (`[' college.test ']`) into `MatchmakingRepository.domains` untrimmed, causing `/api/auth/me` (`200`) and `/api/auth/request-otp` (`200`) to diverge from `/api/admin/safety` (`403`) and `repository.lockActors()` (`ACCOUNT_INELIGIBLE`); `createProfileRouter` also omits syntax checking on direct `collegeDomains` arguments.
- **Offline Regression Suites Pass (`1,156` checks):** `4/4` new adversarial security tests, `944/944` backend tests, `146/146` frontend tests, `66/66` Playwright E2E specs, and `git diff --check` exit `0`. No application source files were edited during Step 1.52.

---

## 2. Scope & Methodology

1. **Direct Source & Diff Inspection (Phase 1):** Inspected `git status`, `git diff` on all Step 1.51 files (`auth-routes.js`, `auth-utils.js`, `config.js`, `profile-service.js`, `http-errors.js`, `safety/routes.js`, `session.js`, `session-runtime.js`, `matchmaking/runtime.js`, `auth-routes.test.js`, `step151-security-remediation.test.js`), plus `db-admission.js`, `db.js`, `profile-routes.js`, `socket.js`, and `matchmaking/events.js`.
2. **Adversarial Exploitation Probing (Phase 2):** Executed reproducible out-of-tree scratch probes against unmodified Step 1.51 code covering areas A–F, plus added a non-destructive adversarial test file (`backend/tests/step152-adversarial-security-audit.test.js`).
3. **Full Offline Verification (Phase 3):** Executed `step152-adversarial-security-audit.test.js`, `npm --prefix backend test`, `npm --prefix frontend test`, `npm --prefix frontend run test:e2e`, and `git diff --check` sequentially.
4. **Boundaries Observed:** Zero live DB connections, zero real OTP/Resend emails, zero `.env`/secret inspection or edits, zero `src/` edits during audit, zero TURN/cloud deployments, `MATCHMAKING_ENABLED` kept `'false'`.

---

## 3. Step 1.51 Remediation Verification (Areas A–F)

| Audit Area | Step 1.51 Claim | Independent Adversarial Verification Result |
| --- | --- | --- |
| **A. OTP Enumeration (`F-50-01`)** | Uniform responses, cooldown/window parity, and pre-user unconfigured delivery check close account enumeration. | **Partially Verified (`F-52-01`):** Same-mode & cross-mode cooldowns/windows, casing/whitespace obfuscation (`  STUDENT@IITD.AC.IN  `), pre-DB invalid-email rejections, verify-otp throttle reset, and unconfigured-delivery `503` parity all hold under a single continuous process. **However**, runtime Resend failure (`422`/`502`) returns `503` for eligible `signin` vs `200` for unknown emails, and `requestThrottle` clears on restart while DB `verification_otps` persists (`429` vs `200`). Live HTTPS Resend latency remains longer than the `40–80ms` ineligible delay. |
| **B. College-Domain Policy (`F-50-03`)** | Single canonical policy across email parser, config, profile discovery, session `/me`, and matchmaking. | **Mostly Verified (`F-52-03`):** `.ac.in`, `.edu.in`, `.res.in`, mixed-case emails, Unicode homoglyphs (`іitb.ac.in`), punycode IDNs (`xn--...`), parent/subdomain spoofs (`sub.iitb.ac.in`), and revoked-domain `/api/auth/me` + `/api/profile` rejection (`401`) hold cleanly. **Edge defects:** padded `collegeDomains: [' college.test ']` diverges between `auth/me` (`200`) and `repository` (`403`/`ACCOUNT_INELIGIBLE`); direct `createProfileRouter({ collegeDomains: ['college..test'] })` bypasses `normalizeCollegeDomain`. |
| **C. Origin & CSRF (`F-50-04`)** | `hasUntrustedHttpOrigin` protects state-changing routes while preserving non-browser API & Socket polling clients. | **Mostly Verified (`F-52-02`):** Untrusted `Origin`, `Origin: 'null'`, uppercase scheme `HTTPS://...`, trailing slash `Origin`, credentials in URL, unknown/cross-site/duplicate `Sec-Fetch-Site`, malformed/cross-site `Referer`, lowercase `/api/auth/logout` form submissions (`403`), non-browser API `POST /api/auth/logout` (`200`), and Socket.IO polling `text/plain` (`200`) all behave properly. **Edge defect:** uppercase `POST /API/auth/logout` with form `Content-Type` bypasses `rejectFormContentType` (`200`). |
| **D. Database Admission (`F-50-02`)** | Enabled mode routes strictly through `DatabaseAdmission`; protected lanes/timeouts/limits unchanged. | **Verified:** `DatabaseAdmission` lanes (`authentication` 2/32/250ms, `foreground` 2/32/250ms, `background` 2/16/250ms, `critical-*` 1/32/1000ms), `connectionTimeoutMs: 3000`, and `db.js` `connectionLimit: 8` remain untouched; `db-admission.js` and `db.js` have zero Step 1.51–1.52 diffs; enabled mode issues 0 bypass queries. |
| **E. Auth & Session Regression** | Sessions, expiry, revocation, `/api/admin/safety` fail-closed access, and PII masking remain intact. | **Verified:** Revoked, expired, suspended, unverified, and removed-domain tokens fail cleanly across HTTP and Socket.IO; admin self-suspension (`409`) and `email`/`updatedAt`/hidden-year masking remain enforced. |
| **F. Ephemeral Conversations** | No chat history, DMs, previous partners, restoration, or content retention introduced. | **Verified:** Live matched `chat:send` in `step152-adversarial-security-audit.test.js` produces zero `INSERT`/`UPDATE`/`DELETE` SQL (only 1 read-only `SELECT u.id ... FROM auth_sessions` check), delivers ephemeral `partner` text cleanly without leaking user/session IDs, and safety reports remain isolated from message content. |

---

## 4. Adversarial Probe Execution & Reproduction Evidence

Executed via isolated Node probe script (`repro-step152.mjs`) against unmodified Step 1.51 source code:

1. **Case-Insensitive `/API/auth/logout` Form-CSRF Bypass (`F-52-02`):**
   - `POST /api/auth/logout` (`Cookie`, no `Origin`, `Content-Type: application/x-www-form-urlencoded`, body `x=1`) -> **`status: 403`**
   - `POST /API/auth/logout` (identical headers/body) -> **`status: 200`**, `body: {"message":"Signed out."}`, **`sessionRevokedAt: true`**
2. **Runtime Resend Delivery Failure Oracle (`F-52-01` Vector 1):**
   - Subprocess with `NODE_ENV=production`, `DEV_PRINT_OTP=false`, valid `RESEND_API_KEY`/`EMAIL_FROM`, mocked `https://api.resend.com/emails` returning HTTP `422`:
   - `POST /api/auth/request-otp` (`mode: 'signin'`, `unknown@college.ac.in`) -> **`status: 200`** (`{"message":"If an eligible verified account exists for this email, a sign-in code has been sent."}`)
   - `POST /api/auth/request-otp` (`mode: 'signin'`, `registered@college.ac.in`) -> **`status: 503`** (`{"error":"Verification email could not be sent. Please try later."}`)
3. **Process Restart Throttle Asymmetry (`F-52-01` Vector 2):**
   - Simulated Boot 1 -> Boot 2 (`createAuthRouter` re-instantiated over same DB state):
   - Boot 1: `active@college.test` -> **`200`**, `unknown@college.test` -> **`200`**
   - Boot 2 (`<60s` later): `active@college.test` -> **`429`** (DB `verification_otps`), `unknown@college.test` -> **`200`** (in-memory `requestThrottle` lost)
4. **Padded/Malformed Direct `collegeDomains` Mismatch (`F-52-03`):**
   - `createMatchmakingRuntime({ enabled: true, collegeDomains: [' college.test '], ... })`:
     `runtimeDomainsStoredInRepo: [" college.test "]`, `/api/auth/request-otp`: **`200`**, `/api/auth/me`: **`200`**, `/api/admin/safety/reports`: **`403`**, `repository.lockActors()`: **`ACCOUNT_INELIGIBLE`**.
   - `createProfileRouter({ collegeDomains: ['college..test'] })`: succeeded (`true`) without rejecting malformed `'college..test'`.

---

## 5. Finding-by-Finding Analysis & Classification

### Confirmed Findings

| Finding ID | Severity | Status | Component | Evidence Summary | Previously Known? | Recommended Remediation | Blocks Next Step? |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **F-52-01** | `P2` (Moderate) | **Confirmed** | `backend/src/auth-routes.js:22-88, 153-215` | (1) Runtime `sendVerificationEmail` errors in `mode: 'signin'` return `503` for active accounts vs `200` for unknown accounts. (2) Pure in-memory `requestThrottle` clears across process restarts/spin-downs (`200`) while active DB `verification_otps` persists (`429`). (3) Live Resend HTTPS latency exceeds the `40–80ms` ineligible delay. | Follow-up to `F-50-01` (newly reproduced) | In `mode: 'signin'`, return the uniform `200` neutral payload even if `sendVerificationEmail` fails unexpectedly at runtime (logging `safeErrorCode` and cleaning up the unsent OTP row); track uniform throttle state or maintain an always-on instance for consistent `<15m` behavior. | Conditional (`Yes` before live public staging email traffic; `No` for local code fix step) |
| **F-52-02** | `P3` (Low) | **Confirmed** | `backend/src/matchmaking/runtime.js:133` | `/^\/api(?:\/|$)/.test(req.path || '')` is case-sensitive while Express routes match `/API/auth/logout` case-insensitively (`200` + session revoked on form content-type vs `403` on `/api/auth/logout`). | Newly discovered Step 1.51 regression | Add the case-insensitive `/i` flag: `/^\/api(?:\/|$)/i.test(req.path || '')`. | No (`Step 1.53` fix) |
| **F-52-03** | `P3` (Low) | **Confirmed** | `backend/src/matchmaking/runtime.js:75-78`, `repository.js:15`, `profile-routes.js:57` | `validateNetworkAndDomains` lets whitespace-padded `collegeDomains` (`' college.test '`) pass `normalizeCollegeDomain`, storing untrimmed strings in `MatchmakingRepository.domains` and breaking auth/safety/matchmaking parity; `createProfileRouter` accepts `'college..test'` when called directly. | Partially newly discovered (`runtime.js`) / Pre-existing (`profile-routes.js`) | Reject raw domains containing leading/trailing whitespace (`normalizeCollegeDomain(d) !== d`) in `validateNetworkAndDomains` (or pass normalized domains uniformly) and validate `collegeDomains` with `normalizeCollegeDomains` in `createProfileRouter`. | No (`Step 1.53` fix) |

### In-Memory Throttling Assessment (Deployment Topology)
- **Single always-on backend (`Fly.io min_machines_running=1`):** In-memory `requestThrottle` aligns cleanly across requests between deployments because chatZy already requires strictly 1 active backend instance for process-local matchmaking.
- **Render Free idle spin-down / deploy restarts:** Restarts wipe `requestThrottle` within the 15-minute OTP window while TiDB `verification_otps` survives restarts (`F-52-01` Vector 2). Under low-volume Phase 0 staging this is moderate risk, strengthened further by uniform Resend error handling or uniform throttle persistence if Render Free restarts are common.

---

## 6. Offline Regression Test Results (Sequential After Audit Checks)

| Suite / Check | Command | Executed Scope | Exact Outcome | Notes |
| --- | --- | --- | --- | --- |
| **Step 1.52 Adversarial Tests** | `node --test backend/tests/step152-adversarial-security-audit.test.js` | Adversarial A–F boundaries | **4/4 passed**, `0` failed, `0` skipped (`738.04 ms`, exit `0`) | Covers casing/whitespace OTP bypass, Unicode/IDN/Indian academic domains, malformed `Origin`/Fetch Metadata/Socket polling, intact `DatabaseAdmission`, and zero chat DB writes. |
| **Backend Offline Suite** | `npm --prefix backend test` | `node --test tests/*.test.js` | **944/944 passed**, `0` failed, `0` skipped (`35,553.27 ms`, exit `0`) | Offline mocked DB & mocked email delivery; zero live TiDB/Resend connections. |
| **Frontend Offline Suite** | `npm --prefix frontend test` | `node --test tests/*.test.js` | **146/146 passed**, `0` failed, `0` skipped (`33,361.17 ms`, exit `0`) | Mocked `fetch`/timers, SSR views, bundle build checks, and local loopback sockets. |
| **Playwright E2E Suite** | `npm --prefix frontend run test:e2e` | `playwright test` (`workers: 1`, `retries: 0`) | **66/66 passed**, `0` failed, `0` skipped (`5.2m`, exit `0`) | Chromium & Edge loopback/mocked OTP/synthetic media; `API error: UNEXPECTED_ERROR` logged 3 times during expected fault tests in `01-phase0-and-auth.spec.js`. |
| **Git Patch Whitespace Check** | `git diff --check` | Full working tree | **Exit `0`** | Clean (`DIFF_CHECK_EXIT=0`). |

---

## 7. Remaining Security Risks & External Infrastructure Blockers

1. **Remediation Backlog (For Approved Step 1.53):** `F-52-01` (uniform `mode: 'signin'` error/timing/restart behavior), `F-52-02` (`/api` regex `/i` flag), `F-52-03` (strict whitespace/syntax rejection across `runtime.js` & `profile-routes.js`), and earlier Phase 0 `F-50-02` architectural decision on whether disabled mode should also wrap `DatabaseAdmission` / expose moderation.
2. **External Blockers (Mandatory Before Staging/Production):** Live proxy hop calibration (`F-50-05`: `TRUST_PROXY_HOPS`), authenticated metered TURN relay provisioning (`F-50-06`), TiDB Starter staging cluster/grants/`000`–`003` migrations, verified Resend sender domain + institutional inbox delivery, custom same-site domain DNS/TLS, real iOS Safari / Android Chrome / Firefox testing, and multi-step Git commit cleanup.

---

## 8. Git Status & Diff Summary

- **Zero application `src/` files modified during Step 1.52** (`auth-routes.js`, `auth-utils.js`, `config.js`, `db.js`, `db-admission.js`, `http-errors.js`, `matchmaking/*`, `profile-*`, `safety/*`, `session*`, `socket.js`, and `frontend/src/*` remain strictly unmodified relative to Step 1.51 exit state).
- **Files created in Step 1.52:**
  - `backend/tests/step152-adversarial-security-audit.test.js`
  - `docs/reviews/STEP1.52-INDEPENDENT-SECURITY-REGRESSION-AUDIT.md`
- **All Restrictions Confirmed:** `MATCHMAKING_ENABLED` remains `'false'` by default, zero real OTPs/emails sent, zero `.env`/secrets accessed or edited, zero live DBs touched, zero infra/TURN provisioned, zero commits/pushes executed.

---

## 9. Final Decision

**Decision:** **`STEP1.52_SECURITY_AUDIT_PASS_WITH_BLOCKERS`**

Step 1.51 remediations work cleanly across standard code paths (`1,156/1,156` offline tests passing), while adversarial testing confirmed three localized, non-critical edge weaknesses (`F-52-01` [`P2`], `F-52-02` [`P3`], `F-52-03` [`P3`]) alongside open external infrastructure gates. ChatZy is **not** production-ready. Stopping at Step 1.52 and awaiting approval before performing Step 1.53 remediation.
