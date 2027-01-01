# Step 1.54 — Independent Authentication Security Audit

**Audit Date:** 2026-12-29  
**Audit Type:** Strictly Read-Only Independent Adversarial Authentication Audit (Zero Application Source Edits)  
**Primary Reports Inspected:**
- `docs/reviews/STEP1.50-CONSOLIDATED-PRODUCT-SECURITY-AUDIT.md`
- `docs/reviews/STEP1.51-SECURITY-REMEDIATION-REPORT.md`
- `docs/reviews/STEP1.52-INDEPENDENT-SECURITY-REGRESSION-AUDIT.md`
- `docs/reviews/STEP1.53-TARGETED-SECURITY-REMEDIATION-REPORT.md`  
**Final Decision:** **`STEP1.54_AUTH_AUDIT_PASS_WITH_BLOCKERS`**

---

## 1. Executive Summary

An independent, read-only adversarial audit of chatZy's complete authentication and session lifecycle was performed across Steps 1.51–1.53 without modifying application source code, database schemas, `.env` files, or external provider configurations.

### Key Conclusions
- **Zero Critical (`P0`), High (`P1`), or Moderate (`P2`) authentication bypasses or account-enumeration status/error oracles** were found.
- **Step 1.51–1.53 Core Controls Hold:**
  - `unusableSigninHash` DB sentinel storage (`verification_otps`) closes restart cooldown divergence, router-recreation asymmetry, DB write/commit failure discrepancies (`500` parity), runtime mailer failure `503` vs `200` oracles, and `/verify-otp` sentinel status differentiation (`401` x5 -> `429` -> `400` after expiry), while never auto-creating users or authenticating any guessed 6-digit code.
  - Hash-scoped post-failure invalidation (`UPDATE verification_otps SET otp_hash=? WHERE email=? AND otp_hash=?`) neutralizes unsent `signin` OTPs without erasing cooldown state or overwriting newer OTPs.
  - Session creation (`randomUUID` 122-bit CSPRNG `jti`, HS256 JWT with >=32-char `JWT_SECRET`), `httpOnly` / `sameSite` / production `secure` cookie flags, expiration checks, domain revocation enforcement (`inspectSession`, `/api/auth/me`, `/api/profile`, Socket.IO, `safety`), logout revocation (even for signed expired JWTs), and new-session minting (zero session fixation across logins) all hold cleanly.
- **Four Low (`P3`) / Architectural Findings & Explicit External Blockers Remain:**
  1. **`F-54-01` (`P3` — Low):** Engine.IO intercepts `/socket.io/*` before Express middleware (`hasUntrustedHttpOrigin`), and `backend/src/socket.js:24-25` validates `origin` only if present without checking `Sec-Fetch-Site` or `Referer` on omitted-`Origin` WebSocket/polling requests (`wsCrossSiteNoOrigin: { ok: true }` under omitted `Origin` + `Sec-Fetch-Site: cross-site`). Standard browsers mitigate this via WebSocket `Origin` headers, CORS polling `sid` protection, and `COOKIE_SAMESITE=lax`.
  2. **`F-54-02` (`P3` — Low):** `POST /api/auth/verify-otp` (`backend/src/auth-routes.js:206-212`) verifies only `status !== 'active'` on pre-existing `users` rows before inserting an `auth_sessions` row, allowing an existing `active` row with `adult_attested=0` completing `mode: 'register'` to mint an unusable session (`200`), which is then immediately rejected (`401 ACCOUNT_INELIGIBLE`) at `/api/auth/me` via `inspectSession`. Also, direct `createAuthRouter({ collegeDomains })` invocation without injected `sessions` leaves default `/me` checking `config.collegeDomains` rather than router-local domains (not reachable through `createMatchmakingRuntime`, which wires normalized `sessions` explicitly).
  3. **`F-54-03` (`P3` / Architectural Constraint — Timing Channel):** DB query/write work is now locally symmetric, **but** synchronous `await sendVerificationEmail()` creates a measurable network-latency differential when live HTTPS delivery executes (`~127.6–191.0 ms` under simulated `120ms` Resend RTT vs `~4.4–9.7 ms` skipped send on unknown emails). Complete timing parity cannot be claimed without asynchronous background email queuing.
  4. **`F-54-04` (`P3` — Informational PK Race):** Without missing-key gap locking (modeling TiDB pessimistic point-get on absent `verification_otps`), two simultaneous initial `/request-otp` requests hit `ER_DUP_ENTRY` (`[200, 500]` parity, `1` email sent, zero account leakage or duplicate OTP).
- **Offline Regression & Adversarial Evidence Passes:** `165/165` focused auth/Step 1.51–1.53 tests, `948/948` backend tests, `146/146` frontend tests, `66/66` Playwright E2E specs, and `git diff --check` exit `0` all passed in clean sequential runs using offline mocked dependencies. Live database/email integration tests (`backend/tests/integration/*.test.js`) remain skipped offline and constitute an external gate alongside proxy hop calibration, Resend verification, and TURN provisioning.

---

## 2. Phase-by-Phase Independent Audit Findings

### Phase 1 — OTP Lifecycle (`auth-routes.js`, `auth-utils.js`, `mailer.js`, `schema.sql`)

| Lifecycle Stage | Inspected Implementation Evidence | Assessment |
| --- | --- | --- |
| **1. Generation** | `generateOtp()` (`auth-utils.js:76-78`) uses `node:crypto` `randomInt(0, 1000000)` padded to 6 ASCII digits (`000000`–`999999`); `isValidOtp` requires `/^\d{6}$/` string. | **Secure** |
| **2. Hashing & Comparison** | `otpHash` computes HMAC-SHA256 over `` `${email}\0${code}` `` keyed by `config.otpHmacKey` (>=32 chars, distinct from `JWT_SECRET`); `safeHashEquals` (`auth-utils.js:84-88`) validates exact 64 hex chars on both operands before `timingSafeEqual`. | **Secure** |
| **3. Storage** | `verification_otps` (`schema.sql:14-24`) stores normalized `email` PK (`VARCHAR(254)`), `display_name` (`VARCHAR(60)`), 64-char `otp_hash` (`CHAR(64)`), `expires_at`, `attempts`, `sent_count`, `sent_window_started_at`, `last_sent_at`. Plaintext OTPs are never returned in JSON API bodies. | **Secure** |
| **4. Expiration** | `OTP_TTL_MS = 600000` (10 min). `verify-otp` (`auth-routes.js:187-190`) rejects `!rows.length || Number(rows[0].expires_at) <= Date.now()` before checking attempts/hashes (`400 Code expired or missing.`). | **Secure** |
| **5. Verification & Reuse Prevention** | `verify-otp` wraps OTP read (`FOR UPDATE`), user lookup/insert (`FOR UPDATE`), `createSession`, and `DELETE FROM verification_otps WHERE email=?` inside a single DB transaction prior to `conn.commit()` and `res.cookie()`. Verified empirically: replay immediately returns `400`. | **Secure** |
| **6. Failed Attempts** | `OTP_MAX_ATTEMPTS = 5`. Reaching 5 increments blocks subsequent checks with `429 Too many attempts. Request a new code.` (`auth-routes.js:191-195`). Wrong code commits `attempts=attempts+1` cleanly and returns `401`. | **Secure** |
| **7. Cooldown & Window** | `OTP_RESEND_COOLDOWN_MS = 60000` (`60s`) and `OTP_WINDOW_MS = 900000` (`15m`, max `3`) are enforced from DB `verification_otps` (`FOR UPDATE`) prior to checking `users`, persisting across process restarts and router recreation; IP rate limiters (`5/15m` request, `20/15m` verify) remain enforced in Express middleware. | **Secure** |
| **8. Runtime Mailer Failure Invalidation** | On `sendVerificationEmail` exception in `mode: 'signin'`, `UPDATE verification_otps SET otp_hash=? WHERE email=? AND otp_hash=?` replaces the unsent OTP hash with a fresh `unusableSigninHash`, keeping cooldown/window columns intact while returning `200`; `mode: 'register'` deletes `WHERE email=? AND otp_hash=?` and returns `503`. | **Secure** |
| **9. Sign-In vs Registration Edge** | `mode: 'register'` validates `displayName` (`2–60` valid chars) and `adultAttested === true` pre-DB and never overwrites an existing user's stored `display_name`. However, `verify-otp` checks `users[0].status !== 'active'` without re-checking `adult_attested`/`email_verified` on pre-existing DB rows (`F-54-02`, caught cleanly at `/api/auth/me` via `inspectSession`). | **Low Note (`F-54-02`)** |
| **10. Transactions & `auth-database.js`** | All connection acquisition, rollback, and `finally { conn.release(); }` cleanup paths verified across `auth-routes.js` and `auth-database.js` (`enabled: true` routes via `authentication` admission lane). | **Secure** |

---

### Phase 2 — Sentinel Security (`unusableSigninHash`)

Inspected `unusableSigninHash(email, config.otpHmacKey)` (`auth-routes.js:20-24`) and tested empirically in scratch probe `probe-step154.mjs`:
- **Format & Cryptographic Strength:** `createHmac('sha256', key).update('unusable-signin:' + email + '\0' + randomUUID()).digest('hex')` outputs a valid 64-character hex digest with domain separation `'unusable-signin:'` + 122-bit CSPRNG `randomUUID()` under HMAC-SHA256. Across 10,000 tested codes in `probe-step154.mjs`, `0` matched `otpHash` (theoretical match chance in 5 guesses is $5 / 2^{256}$).
- **No Unknown Account Auth or Auto-Creation:** Exhausting 5 wrong `/verify-otp` guesses against an unknown `signin` sentinel yielded `[401, 401, 401, 401, 401, 429]`, matching active-account failure responses, while `users.has('unknown@college.test')` remained `false`.
- **Cross-User & Cross-State Isolation:** Attacking or exhausting attempts on `unknown@college.test` had zero effect on `active@college.test`'s pending OTP (`activeVerifyStillSucceededAfterSentinelAttacks: 200`, `activeReplayStatus: 400`).
- **Pending Register Overwrite Semantics:** Because `verification_otps` uses `email` as `PRIMARY KEY`, calling `mode: 'signin'` for an unregistered email overwrites any stale pending `mode: 'register'` row after the 60s cooldown (within 60s it returns `429`), matching the existing cooldown-gated rotation behavior of repeated `mode: 'register'` calls with zero privilege escalation.
- **Malformed Input Parity:** Non-string `code` (`123456`, `{}`), newline/short strings, invalid domains, and invalid modes are rejected `400` pre-DB before touching `attempts` or sentinel state.

---

### Phase 3 — Concurrency & Transaction Safety

Tested via `probe-step154.mjs` and `probe-step154-2.mjs` modeling serialized InnoDB locks, non-gap-locking TiDB primary-key point-gets, and async mailer overlap:
1. **Simultaneous `/request-otp` (existing row / InnoDB gap lock):** Serializes cleanly via `FOR UPDATE`; winner returns `200` (`1` email sent), second hits cooldown `429`.
2. **Simultaneous `/request-otp` (absent row, TiDB non-gap-locking model, `probe-step154-2.mjs`):** With simulated 20ms DB RTT prior to `INSERT`, both registered (`[200, 500]`) and unknown (`[200, 500]`) collisions behave identically — winner inserts (`200`, `otpsRegDelta: 1` email), loser fails `ER_DUP_ENTRY`, rolls back cleanly, and sends `0` duplicate emails (`F-54-04`).
3. **Simultaneous `/verify-otp` (`probe-step154.mjs`):** Serialized on `SELECT ... FROM verification_otps ... FOR UPDATE` with 15ms async delay; across 3 concurrent requests with the valid OTP, statuses returned `[200, 400, 400]` and `sessionsCreated: 1` (single session minted, zero double-use).
4. **Concurrent Invalidation vs Replacement (`WHERE email=? AND otp_hash=?`):** Verified in `delivery.test.js`, `step153-security-remediation.test.js`, and code inspection: failed `sendVerificationEmail` only updates/deletes when both `email` AND its own `hash` match (`affectedRows: 0` if superseded by a newer OTP, never clobbering active `hash2`).
5. **DB Connection, Begin, Rollback & Commit Failures:** Verified in `auth-routes.test.js` and `step153-security-remediation.test.js`: both registered active and unknown `signin` execute identical SQL write/commit calls, returning `500` on write/commit failures and freeing DB connections via `finally { conn.release(); }`.
6. **Router Recreation / Restart:** Cooldown and 3-per-15m limits persist strictly in `verification_otps` cleanly across `createAuthRouter` restarts without in-memory drift.

---

### Phase 4 — Session Security (`session.js`, `session-runtime.js`, `socket.js`, `config.js`)

| Security Property | Observed Evidence | Status |
| --- | --- | --- |
| **Token & Entropy** | `createSession` mints UUIDv4 (`randomUUID()`) `jti` inside HS256 JWT (`issuer: 'chatzy-api'`, `audience: 'chatzy-web'`, integer `exp = Math.floor(now/1000) + 604800`); `JWT_SECRET` required `>= 32` chars and distinct from `OTP_HMAC_KEY` / `MATCHMAKING_CURSOR_SECRET`. | **Verified** |
| **Cookie Attributes** | `httpOnly: true`, `path: '/'`, `maxAge: 7d`, `secure: config.nodeEnv === 'production'`, `sameSite: config.cookieSameSite` (`lax` default; `'none'` blocked outside `production`). | **Verified** |
| **Expiration & DB Revocation** | `inspectSession` enforces JWT signature + claim shapes + `exp*1000 > now` + DB `revoked_at IS NULL` + `expires_at > now` + `status === 'active'` + `email_verified === 1` + `adult_attested === 1` + normalized active domain membership. `socket.js:58` enforces `setTimeout` disconnect at `session.expiresAt - Date.now()` (`7d < 2^31 - 1` max safe timeout). | **Verified** |
| **Logout & Renewal** | `POST /api/auth/logout` invokes `revokeSession` BEFORE `res.clearCookie(...)` (`auth-routes.js:247-249`), returning `500` without clearing cookies if DB revocation fails. `revokeSession` uses `ignoreExpiration = true` so expired signed tokens still revoke `auth_sessions` and emit revocation to disconnect active sockets. `/verify-otp` always mints a brand-new session ID (`jti`), preventing session fixation. | **Verified** |
| **Domain Revocation** | Revoked college domains fail closed across `/api/auth/me` (`401`), `/api/profile/*` (`401`), `/api/admin/safety/*` (`403`), and Socket.IO handshakes (`disconnect`/refusal in both disabled `phase0Sessions` and enabled `gateway.attach`). Direct `createAuthRouter` default-session quirk noted cleanly as `F-54-02`. | **Verified (Low Note)** |
| **Socket.IO Auth & Race Safety** | `socket.js:50-56` joins `session:${id}` room BEFORE re-checking `sessionFromToken(token)` (`isDraining() || !session -> disconnect(true)`), closing handshake-to-join revocation races; `sessionRuntime.revokeSession` transitions `SessionFences` immediately before/during DB write. However, `socket.js` does not run `hasUntrustedHttpOrigin` for omitted-`Origin` handshakes (`F-54-01`). | **Low Note (`F-54-01`)** |

---

### Phase 5 — Privacy, Enumeration Parity & Measured Timing (`probe-step154.mjs`)

| Dimension (`mode: 'signin'`) | Active Eligible vs Unknown / Banned / Un-attested | Audit Outcome |
| --- | --- | --- |
| **HTTP Status & JSON Body** | Identical `200` (`OTP_SIGNIN_RESPONSE`), identical `400` pre-DB rejections, identical `429` cooldown/window messages, identical `503` unconfigured-delivery message, identical `500` DB write/commit error messages. | **Indistinguishable** |
| **Mailer Failure (`4xx`/`5xx`)** | Registered `signin` encountering Resend `422`/`502`/timeout invalidates OTP (`UPDATE ... WHERE email=? AND otp_hash=?`) and returns identical `200`; `safeErrorCode` omits recipient emails, keys, and OTPs from logs. | **Indistinguishable** |
| **Follow-up `/verify-otp`** | Invalid OTPs (`'000000'`) return `401 Incorrect code.` x5 -> `429` on 6th attempt -> `400` after `10m` identically across active, active-failed-send, banned, minor, and unknown accounts. | **Indistinguishable** |
| **Response Timing (Empirically Measured)** | Subprocess measurement (`probe-step154.mjs`, simulated `120ms` Resend HTTPS RTT in `NODE_ENV=production`, `DEV_PRINT_OTP=false`): active `signin` = **`[190.98, 127.56, 129.86, 132.49, 129.05, 129.27] ms`**, unknown `signin` = **`[9.66, 5.93, 4.37, 5.83, 7.18, 4.84] ms`**. | **Timing Differential Exists (`F-54-03`)** |

---

## 3. Finding Register

| Finding ID | Severity | Location | Reproducible Evidence | Impact & Remediation Path |
| --- | --- | --- | --- | --- |
| **F-54-01** | `P3` (Low) | `backend/src/socket.js:24-25`, `backend/src/matchmaking/runtime.js:136-141` | `probe-step154-2.mjs` (`rawHttp` & `socket.io-client`): `GET` WebSocket upgrade omitting `Origin` with `Sec-Fetch-Site: cross-site` succeeded (`{ ok: true }`); `POST /socket.io/?EIO=4&transport=polling` bypassed Express `hasUntrustedHttpOrigin` (`200` on `Sec-Fetch-Site: cross-site`, `Referer: https://evil.example`, and even `Origin: https://evil.example` after unauthenticated `GET` `sid`) because Engine.IO handles `/socket.io/*` ahead of Express routes. | Defense-in-depth gap for non-browser or Origin-stripping clients (browsers remain protected by WebSocket `Origin`, CORS on polling `GET`, and `COOKIE_SAMESITE=lax`). Could harden via Engine.IO `allowRequest` invoking `hasUntrustedHttpOrigin` cleanly if `Origin` stripping proxies are used. |
| **F-54-02** | `P3` (Low) | `backend/src/auth-routes.js:29-33, 206-212` | `probe-step154.mjs`: active `minor@college.test` (`adult_attested=0`) completing `mode: 'register'` received `verify-otp` `200` + cookie before failing `/api/auth/me` with `401 ACCOUNT_INELIGIBLE`; direct `createAuthRouter({ collegeDomains: ['custom.ac.in'] })` without `sessions` fell back to `config.collegeDomains` on default `/me`. | No privilege escalation (`inspectSession` blocks downstream API/socket access). Optionally check `adult_attested`/`email_verified` in `/verify-otp` and build scoped `defaultSessions` when custom `collegeDomains` are passed directly. |
| **F-54-03** | `P3` (Architectural Constraint) | `backend/src/auth-routes.js:146-153` | `probe-step154.mjs`: active `signin` awaiting simulated `120ms` Resend HTTPS response averaged `~139.9 ms` (`127.6–191.0 ms`) vs `~6.3 ms` (`4.4–9.7 ms`) for unknown `signin`. | Live Resend network latency remains observable via timing side-channel; full mitigation requires decoupled asynchronous email queueing. |
| **F-54-04** | `P3` (Info Race) | `backend/src/auth-routes.js:82-141` | `probe-step154-2.mjs` (staggered 20ms pre-INSERT RTT): two simultaneous initial `request-otp` requests hit `[200, 500]` for both registered and unknown `signin`, sending `1` email. | Symmetric fail-closed (`500` on duplicate PK insert race when `verification_otps` row does not yet exist); zero enumeration leakage or duplicate OTP. |

---

## 4. Phase 6 Verification Results (Clean Sequential Runs)

All verification ran against unmodified Step 1.53 source code using offline mocks and synthetic test data (`integration/*.test.js` requiring live TiDB remained skipped cleanly; `repro` / `probe-step154` scripts stayed in the conversation scratch directory outside the repository):

| Suite / Check | Command | Exact Result | Notes |
| --- | --- | --- | --- |
| **Focused Auth + Steps 1.51–1.53** | `node --test backend/tests/auth-routes.test.js backend/tests/auth-utils.test.js backend/tests/delivery.test.js backend/tests/session.test.js backend/tests/session-fence.test.js backend/tests/session-fence-recovery.test.js backend/tests/socket.test.js backend/tests/socket-runtime-origins.test.js backend/tests/gateway-session.test.js backend/tests/http-errors.test.js backend/tests/config.test.js backend/tests/step151-security-remediation.test.js backend/tests/step152-adversarial-security-audit.test.js backend/tests/step153-security-remediation.test.js` | **165/165 passed** (`0` failed, `0` skipped, `12,237.86 ms`, exit `0`) | Verified OTP lifecycle, sentinel persistence, `F-52-01`..`F-52-03`, config TLS/secrets guards, CSRF, Socket.IO auth, and session revocation. |
| **Full Backend Offline Suite** | `npm --prefix backend test` | **948/948 passed** (`0` failed, `0` skipped, `35,270.16 ms`, exit `0`) | Mocked DB/mailer only; zero live TiDB or Resend connections. |
| **Full Frontend Unit Suite** | `npm --prefix frontend test` | **146/146 passed** (`0` failed, `0` skipped, `31,978.84 ms`, exit `0`) | Offline React/SSR/loopback/bundle validation. |
| **Full Playwright E2E Suite** | `npm --prefix frontend run test:e2e` | **66/66 passed** (`0` failed, `0` skipped, `4.9m` / `4m56s`, exit `0`) | Chromium & Edge loopback/mocked OTP/synthetic media; `API error: UNEXPECTED_ERROR` logged 3 times during expected fault tests in `01-phase0-and-auth.spec.js`. |
| **Patch Hygiene Check** | `git diff --check` | **Exit `0`** (`FINAL_DIFF_CHECK=0`) | Zero whitespace errors or merge conflict markers. |

---

## 5. Remaining Risks & External Staging Blockers

1. **Live TiDB & Resend Verification Not Executed:** `backend/tests/integration/*.test.js` (live TiDB transactional locking, `FOR UPDATE` PK collision behavior on TiDB Starter, and real Resend inbox delivery to `.edu` / `.ac.in` addresses) could not run offline and remains a pre-staging blocker.
2. **External Staging Infrastructure Gates:** `TRUST_PROXY_HOPS` proxy IP calibration (`F-50-05`), metered TURN relay provisioning (`F-50-06`), TiDB Cloud Starter grants/migrations `000`–`003`, custom same-site domain DNS/TLS, real mobile Safari/Android/Firefox media verification, and repository commit cleanup remain required before public deployment.
3. **Timing Parity Limitation (`F-54-03`):** Synchronous Resend HTTPS latency remains distinguishable from unknown-email timing under production configuration unless deferred behind an asynchronous mail queue.

---

## 6. Explicit Compliance Verification

- Zero application source files, configuration files, schemas, `.env` files, or tests inside the repository were created or modified during Step 1.54 (only `docs/reviews/STEP1.54-INDEPENDENT-AUTHENTICATION-SECURITY-AUDIT.md` was added in the repository).
- Zero live TiDB queries, live email deliveries, real OTP activations, TURN/cloud provisioning, UI changes, persistent chat features, or Git commits/pushes were performed.
- `MATCHMAKING_ENABLED` remains `'false'` by default.

---

## 7. Final Decision

**Decision:** **`STEP1.54_AUTH_AUDIT_PASS_WITH_BLOCKERS`**

ChatZy's authentication, OTP sentinel, CSRF, and session subsystems enforce strong fail-closed security invariants with **zero Critical, High, or Moderate defects** across `1,160` offline test checks (`948` backend, `146` frontend, `66` Playwright E2E). Four low/defense-in-depth observations (`F-54-01` through `F-54-04`) and mandatory external infrastructure/live-provider gates (`TiDB Starter`, `Resend`, `TRUST_PROXY_HOPS`, `TURN`) prevent production launch until staged verification completes. Stopping at Step 1.54 for review.
