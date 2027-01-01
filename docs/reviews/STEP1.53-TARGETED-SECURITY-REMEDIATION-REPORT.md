# Step 1.53 — Targeted Security Remediation Report

**Remediation Date:** 2026-12-29  
**Audit Reference:** `docs/reviews/STEP1.52-INDEPENDENT-SECURITY-REGRESSION-AUDIT.md`  
**Verdict:** **`STEP1.53_REMEDIATION_VERIFIED`**

---

## 1. Executive Summary

Step 1.53 remediated all three security findings confirmed in Step 1.52 (`F-52-01`, `F-52-02`, and `F-52-03`) without weakening any authentication, session, CSRF, `DatabaseAdmission`, privacy, or ephemeral-chat protections.

### Outcomes at a Glance
- **`F-52-01` (OTP Enumeration & Cooldown Consistency):** Closed runtime mailer delivery error oracles (`4xx`/`5xx`), database write/commit error asymmetry, router-recreation/process-restart throttle split-brain, and `/verify-otp` sentinel status mismatch by unifying eligible and ineligible `signin` transactions around persistent `verification_otps` sentinel records (`createHmac` unmatchable digest) and hash-scoped post-failure OTP invalidation (`UPDATE verification_otps SET otp_hash=? WHERE email=? AND otp_hash=?`).
- **`F-52-02` (Case-Sensitive API CSRF Path Matching):** Updated `buildExpressApp` in `backend/src/matchmaking/runtime.js:138` to `/^\/api(?:\/|$)/i` so mixed-case API routes (`/API/*`, `/Api/*`) enforce `rejectFormContentType` identically to lowercase `/api/*` while keeping Socket.IO HTTP long-polling (`text/plain`) and non-browser JSON API calls intact.
- **`F-52-03` (College-Domain Normalization Consistency):** Enforced uniform non-string, whitespace (`/\s/`), and `normalizeCollegeDomain` validation across `backend/src/matchmaking/runtime.js:75-78`, `backend/src/matchmaking/repository.js:15-18`, and `backend/src/profile-routes.js:57-63`, and propagated canonical `normalizeCollegeDomains(...)` arrays to `createAuthRouter`, `createProfileRouter`, `MatchmakingRepository`, and session validators while preserving `.ac.in` / `.edu.in` institutional domains.
- **Full Post-Edit Offline Verification:** `8/8` (`step152` + `step153` tests), `948/948` backend tests, `146/146` frontend tests, `66/66` Playwright E2E specs, and `git diff --check` exit `0` — all executed sequentially after the final edit with `0` failures and `0` skipped tests.

---

## 2. Scope & Strict Boundaries Observed

All mandatory boundaries remained intact throughout Step 1.53:
- `MATCHMAKING_ENABLED` remains disabled (`'false'`) by default.
- Zero real college-email OTP activation, zero Resend provider configuration, and zero live emails sent.
- Zero `.env` files, secrets, credentials, or tokens read or modified.
- Zero live database connections, schema changes, or migrations executed.
- `backend/src/db-admission.js`, `backend/src/db.js`, `backend/src/mailer.js`, `backend/fly.toml`, and `backend/Dockerfile` were not modified during Step 1.53 (`git diff --stat` confirms zero Step 1.53 changes to these files).
- No TURN/cloud provisioning, Git commits, Git pushes, persistent direct messages, chat history, or previous-partner features were introduced.

---

## 3. Detailed Remediation Analysis

### A. Finding `F-52-01` — OTP Sign-In Parity & Persistent Throttling (`backend/src/auth-routes.js`)

#### Root Cause Recap
1. On runtime `sendVerificationEmail()` failures in `mode: 'signin'`, registered active accounts returned `503` while unknown/ineligible accounts returned `200`.
2. Ineligible `signin` accounts rolled back database transactions and tracked cooldowns solely in process-local RAM (`requestThrottle` `Map`), causing cooldown loss across process restarts or router re-instantiation while active accounts retained persistent `verification_otps` cooldowns/windows (`429` vs `200`).
3. Skipping `INSERT`/`UPDATE`/`commit` for unknown accounts caused DB write/commit failures to diverge (`200` vs `500`), and the prior `40–80ms` synthetic sleep gave an unverified latency heuristic that did not match real HTTPS delivery latency.

#### Implemented Changes (`backend/src/auth-routes.js:18-206`)
1. **Removed Process-Local Split-Brain (`requestThrottle` Removed):** Removed `MAX_THROTTLE_ENTRIES`, `requestThrottle`, `pruneThrottle`, `recordThrottle`, `readEffectiveThrottle`, `requestThrottle.delete`, and the unsubstantiated `40–80ms` `randomInt` delay. Cooldown (`60s`) and window (`3` requests per `15m`) state for both eligible and ineligible requests is now read from and persisted to `verification_otps` inside the same `FOR UPDATE` transaction (`lines 82-104`).
2. **Pre-Lookup Production Delivery Guard Kept Uniform:** In `mode: 'signin'`, `!config.devPrintOtp && !config.emailDeliveryConfigured` still rolls back and returns `503` identically before any `users` query (`lines 106-110`).
3. **Unmatchable DB Sentinel Persistence (`lines 111-143`):**
   - When `isSignIn` encounters a missing, non-`active`, or un-attested user (`adult_attested !== 1`), `auth-routes.js` sets `effectiveDisplayName = 'Campus member'` and computes `storedHash = unusableSigninHash(email, config.otpHmacKey)` (`createHmac('sha256', key).update('unusable-signin:' + email + '\0' + randomUUID()).digest('hex')`), executing the same `INSERT INTO verification_otps` / `UPDATE verification_otps` and `await conn.commit()` before responding with `OTP_SIGNIN_RESPONSE` (`HTTP 200`).
   - Database write/commit errors now fail identically (`500` after `rollback()`) across registered active, banned, un-attested, and unknown accounts.
   - Using matching `expires_at = now + OTP_TTL_MS` and `attempts = 0` ensures `/verify-otp` also responds identically (`401 Incorrect code.`, escalating to `429` after `OTP_MAX_ATTEMPTS`) rather than leaking a `400` vs `401` oracle while `unusableSigninHash` keeps authentication cryptographically impossible.
4. **Runtime Mailer Failure Invalidation & Parity (`lines 150-169`):**
   - When `sendVerificationEmail(email, code)` throws in `mode: 'signin'` (e.g., Resend HTTP `422`, `502`, network/timeout errors), the handler logs only `safeErrorCode(error)` (`console.error('OTP delivery failed:', safeErrorCode(error))`), never exposing OTPs, secrets, emails, or upstream error messages.
   - Instead of returning `503` or deleting cooldown history, `isSignIn` executes `UPDATE verification_otps SET otp_hash=? WHERE email=? AND otp_hash=?` with a fresh `unusableSigninHash(email, config.otpHmacKey)`, preserving cooldown/window counters while permanently invalidating the unsent OTP (`verify-otp` rejects even the intercepted code with `401`), and returns `OTP_SIGNIN_RESPONSE` (`HTTP 200`).
   - In `mode: 'register'`, delivery failures retain the existing hash-scoped `DELETE FROM verification_otps WHERE email=? AND otp_hash=?` and `503` contract expected by `delivery.test.js`.
5. **Residual Timing Observation (No Unsupported Claims):** DB read/write execution paths are now locally symmetric between registered and unknown `signin` requests. External synchronous HTTPS calls to Resend (`api.resend.com`) on eligible `signin` accounts can still exhibit network round-trip latency variance relative to skipped HTTP calls on non-eligible accounts; true network-timing flattening would require an asynchronous background queue in a future milestone and is not claimed here.

---

### B. Finding `F-52-02` — Case-Insensitive API Form-CSRF Matching (`backend/src/matchmaking/runtime.js`)

#### Root Cause & Fix
- **Change (`backend/src/matchmaking/runtime.js:138`):** Changed `{ rejectFormContentType: /^\/api(?:\/|$)/.test(req.path || '') }` to `{ rejectFormContentType: /^\/api(?:\/|$)/i.test(req.path || '') }`.
- **Verification Effect:** Mixed-case Express API paths (`/API/auth/logout`, `/Api/Auth/Logout`, `/API/profile`) with missing browser `Origin` and HTML form `Content-Type` headers (`application/x-www-form-urlencoded`, `multipart/form-data`, `text/plain`) now fail closed with `403 Forbidden origin` without revoking sessions, matching `/api/*` behavior while preserving non-browser `application/json` API requests and Socket.IO HTTP long-polling (`POST /socket.io/?EIO=4&transport=polling` with `text/plain`).

---

### C. Finding `F-52-03` — Canonical College-Domain Validation & Propagation

#### Root Cause & Changes
1. **`backend/src/matchmaking/runtime.js` (`lines 75-78`, `576-589`, `952`, `1054-1065`):**
   - `validateNetworkAndDomains` now rejects any entry where `typeof d !== 'string' || /\s/.test(d) || normalizeCollegeDomain(d) === null` with `FOUNDATION_CONFIGURATION_INVALID`.
   - Both `createDisabledRuntime` and `createEnabledRuntime` now pass `[...normalizedDomains]` (produced via `normalizeCollegeDomains(collegeDomains)`) cleanly into `MatchmakingRepository`, `createAuthRouter`, `createProfileRouter`, and session validators (`phase0Sessions` / `sessionRuntime`).
2. **`backend/src/matchmaking/repository.js` (`lines 2`, `15-18`):**
   - `MatchmakingRepository` imports `normalizeCollegeDomain` and `normalizeCollegeDomains`, rejects whitespace-padded or syntactically invalid array elements with `FoundationError('FOUNDATION_CONFIGURATION_INVALID', 500)`, and stores lowercase canonical domains in `this.domains`.
3. **`backend/src/profile-routes.js` (`lines 4`, `57-63`):**
   - `createProfileRouter` validates direct `collegeDomains` arguments using `typeof d === 'string' && !/\s/.test(d) && normalizeCollegeDomain(d) !== null` and normalizes `allowedDomains` with `normalizeCollegeDomains(collegeDomains)`.
   - Valid institutional multi-label domains including `.ac.in`, `.edu.in`, and `.res.in` remain supported across all routers and runtime modes.

---

## 4. Files Changed in Step 1.53

| File | Step 1.53 Change Summary |
| --- | --- |
| `backend/src/auth-routes.js` | Replaced in-memory `requestThrottle` and synthetic sleep with `unusableSigninHash` DB sentinel persistence (`verification_otps`), identical `signin` DB failure handling, and runtime mailer failure `otp_hash` invalidation + neutral `200` response. |
| `backend/src/matchmaking/runtime.js` | Added `/i` flag to `/^\/api(?:\/|$)/i` form-CSRF check; rejected whitespace/non-string `collegeDomains` entries; propagated `normalizedDomains` to routers and `MatchmakingRepository`. |
| `backend/src/matchmaking/repository.js` | Added strict whitespace and `normalizeCollegeDomain` validation to `MatchmakingRepository` constructor and normalized `this.domains` via `normalizeCollegeDomains`. |
| `backend/src/profile-routes.js` | Validated direct `collegeDomains` inputs against whitespace and `normalizeCollegeDomain`, storing canonical lowercase `normalizeCollegeDomains` list. |
| `backend/tests/auth-routes.test.js` | Updated `hBlocked` assertion to verify neutral sentinel DB commit (`'Campus member'`, 64-char hex digest, `0` OTPs logged) replacing rollback assumption. |
| `backend/tests/step151-security-remediation.test.js` | Extended mock `db.execute` handler to process `UPDATE verification_otps SET otp_hash=? WHERE email=? AND otp_hash=?` invalidation queries cleanly. |
| `backend/tests/step153-security-remediation.test.js` | Added 4 comprehensive test suites covering `F-52-01` (Resend 422/502, DB failures, restart cooldown/window persistence, verify-otp parity), `F-52-02` (`/API/*` form-CSRF & Socket polling), and `F-52-03` (domain rejection & canonical parity). |
| `docs/reviews/STEP1.53-TARGETED-SECURITY-REMEDIATION-REPORT.md` | Created this Step 1.53 remediation verification report. |

---

## 5. Verification Results (Sequential Post-Edit Execution)

All commands below were executed sequentially **after** all Step 1.53 source and test edits concluded, in the offline workspace with zero live DB or external network dependencies:

| Verification Check | Command | Outcome | Details |
| --- | --- | --- | --- |
| **Step 1.52 + 1.53 Security Tests** | `node --test backend/tests/step152-adversarial-security-audit.test.js backend/tests/step153-security-remediation.test.js` | **Passed (`8/8`)** | `0` failed, `0` skipped (`1,071.38 ms`, exit `0`). Verified Resend `422`/`502` parity, unsent OTP invalidation, `500` DB commit/write parity, restart cooldown/window retention, mixed-case `/API` CSRF `403`, Socket.IO polling `200`, and domain rejection/normalization parity. |
| **Full Backend Offline Suite** | `npm --prefix backend test` | **Passed (`948/948`)** | `0` failed, `0` skipped (`45,641.93 ms`, exit `0`). Mocked DB/email delivery; no live TiDB or Resend connections. |
| **Full Frontend Unit Suite** | `npm --prefix frontend test` | **Passed (`146/146`)** | `0` failed, `0` skipped (`33,651.10 ms`, exit `0`). Offline React/SSR/loopback/bundle validation. |
| **Full Playwright E2E Suite** | `npm --prefix frontend run test:e2e` | **Passed (`66/66`)** | `0` failed, `0` skipped (`4.9m`, exit `0`). Chromium & Microsoft Edge local loopback browsers; `API error: UNEXPECTED_ERROR` appeared 3 times during intentional fault tests in `01-phase0-and-auth.spec.js`. |
| **Patch Whitespace Check** | `git diff --check` | **Passed (exit `0`)** | Zero whitespace or conflict-marker defects across the working tree. |

*(Supplemental pre-verification re-run of Step 1.52's local repro script terminated as expected with `FOUNDATION_CONFIGURATION_INVALID` when passing padded `[' college.test ']` to `createMatchmakingRuntime`.)*

---

## 6. Independent Diff & Regression Audit

Reviewed current `git status`, `git diff --stat`, and modified code ranges:
- **`DatabaseAdmission` & Pool Integrity:** `backend/src/db-admission.js` and `backend/src/db.js` have zero diffs; enabled-mode routes (`authDatabase`, `profileRouter`, `safetyRouter`, `MatchmakingRepository`) continue executing strictly through `DatabaseAdmission` lanes.
- **No Unintended Product Regressions:** Ephemeral text chat (`chat:send`), WebRTC audio/video calling, admin moderation isolation, and disabled-by-default matchmaking (`MATCHMAKING_ENABLED=false`) remain completely intact, confirmed by full backend (`948`), frontend (`146`), and Playwright (`66`) pass results (`1,160` checks total).
- **Remaining External / Staging Prerequisites (Unchanged Outside Step 1.53):** Live proxy hop calibration (`TRUST_PROXY_HOPS`), authenticated metered TURN relay provisioning, staging TiDB Starter schema/grants/`000`–`003` migrations, verified Resend sender domain + institutional inbox delivery, same-site custom domain DNS/TLS, real iOS Safari / Android Chrome / Firefox media checks, and multi-milestone Git commit hygiene remain open operational prerequisites before public staging or production launch.

---

## 7. Final Decision

**Decision:** **`STEP1.53_REMEDIATION_VERIFIED`**

Findings `F-52-01`, `F-52-02`, and `F-52-03` are verified fixed with targeted adversarial regression tests and full backend, frontend, and E2E suite validation (`1,160/1,160` total passing offline checks). Ready for final review before any Git staging/commit or external staging infrastructure steps.
