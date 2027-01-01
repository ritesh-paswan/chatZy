# chatZy — Step 1.9 Production Email Readiness Assessment & Staging Verification Plan

- **Date:** `2026-12-21`
- **Branch:** `feature/phase1-step1.6`
- **Audit Scope:** Static inspection of OTP generation, hashing, rate limiting, Resend integration, configuration, error scrubbing, schema, and frontend UX; offline mailer hardening and regression tests (`857/857` backend PASS). **Zero real emails sent, zero API keys accessed/logged, zero `.env` changes, zero TiDB connections, and zero deployments/commits.**

---

## 1. Final Status

**`STEP1.9_READY_WITH_WARNINGS`**

The OTP lifecycle, cryptographic storage, fail-closed Resend integration, failure rollback, secret/PII redaction, and dev/test isolation are implemented cleanly and verified offline (`41/41` targeted email/auth tests, `857/857` full backend suite). Production email cutover carries operational prerequisites documented in Sections 3 and 7 (provisioning real Resend domain/API secrets, running the bounded staging inbox verification test, and operational warnings around first-signup concurrent `INSERT` races, OTP table expiry cleanup, and single-instance IP rate limiters).

---

## 2. End-to-End OTP & Resend Architecture Inspection

| Stage | Component | Verified Behavior |
|---|---|---|
| **1. Input Normalization & Domain Gate** | [auth-utils.js](../../backend/src/auth-utils.js), [auth-routes.js](../../backend/src/auth-routes.js) | `normalizeEmail()` trims/lowercases (`5–254` chars, local `<= 64`, no leading/trailing/consecutive dots, whitespace rejection). `isAllowedEmail()` checks exact domain membership in `ALLOWED_COLLEGE_DOMAINS` (preventing subdomain and suffix spoofing). `normalizeDisplayName()` enforces `2–60` valid chars without `<`, `>`, or control bytes; `adultAttested === true` is mandatory. Rejects invalid inputs (`400`) before acquiring a DB connection. |
| **2. OTP Generation & Cryptographic Hash** | [auth-utils.js](../../backend/src/auth-utils.js) | `generateOtp()` uses CSPRNG `crypto.randomInt(0, 1000000).padStart(6, '0')`. `otpHash()` computes `HMAC-SHA256(OTP_HMAC_KEY, "${email}\0${code}")` (domain-separated to email + exact code + key). Never stores plaintext OTPs in `verification_otps` or cookies/API JSON. |
| **3. Persistent OTP State & Transaction Locking** | [auth-routes.js](../../backend/src/auth-routes.js), [schema.sql](../../backend/schema.sql) | Inside `POST /api/auth/request-otp`, DB transaction locks `SELECT ... FROM verification_otps WHERE email=? FOR UPDATE`, enforces resend cooldown and window limits, writes `otp_hash`, commits, and releases the DB connection **before** making the external HTTP call to Resend (keeping external network I/O outside `DatabaseAdmission` and DB locks). |
| **4. Email Delivery Dispatch** | [mailer.js](../../backend/src/mailer.js) | In dev/test when `config.devPrintOtp === true`, logs `[DEVELOPMENT OTP] <email> — <otp>` cleanly and returns without network access. When `config.devPrintOtp === false` (always in `production`), validates non-empty, header-safe, non-placeholder `RESEND_API_KEY` & `EMAIL_FROM`, then executes `POST https://api.resend.com/emails` with `Authorization: Bearer ...`, plain-text verification code body (`10`-minute expiry), and `AbortSignal.timeout(10000)`. Cancels response body stream cleanly without reading/logging provider payloads. |
| **5. Delivery Failure Rollback & Error Scrubbing** | [auth-routes.js](../../backend/src/auth-routes.js), [mailer.js](../../backend/src/mailer.js), [http-errors.js](../../backend/src/http-errors.js) | Delivery failures log only `safeErrorCode(error)` (`EMAIL_NOT_CONFIGURED` or `EMAIL_PROVIDER_ERROR`), execute hash-scoped cleanup `DELETE FROM verification_otps WHERE email=? AND otp_hash=?` (preserving any newer OTP written concurrently), and return generic `503` `{ error: 'Verification email could not be sent. Please try later.' }`. Zero OTPs, API keys, emails, or Resend response bodies appear in logs or HTTP responses. |
| **6. Verification & Session Issuance** | [auth-routes.js](../../backend/src/auth-routes.js), [session.js](../../backend/src/session.js) | `POST /api/auth/verify-otp` validates 6 ASCII digits (`isValidOtp`) before acquiring a connection, checks strict expiry (`expires_at <= now` -> `400`), enforces `attempts < 5` (`429`), compares digests via `timingSafeEqual` (`safeHashEquals`), commits incremented `attempts` on mismatch (`401`), checks `users.status === 'active'` (`403` otherwise), creates user if new, inserts `auth_sessions` row + signs HS256 JWT `httpOnly` cookie, deletes `verification_otps` row for `email`, commits, and sets session cookie after commit. |

---

## 3. Required Production Configuration & Environment Isolation

### Required Production Variables (`backend/.env` remains untouched)

| Variable | Production Requirement | Enforcement & Failure Mode |
|---|---|---|
| `NODE_ENV` | `production` | Required by [config.js](../../backend/src/config.js); forces `config.devPrintOtp = false` regardless of `DEV_PRINT_OTP`. |
| `RESEND_API_KEY` | Non-empty valid Resend API key (no whitespace/control characters) | Checked on dispatch by [mailer.js](../../backend/src/mailer.js); missing/malformed fails closed (`503`, `EMAIL_NOT_CONFIGURED`) without outbound fetch. *(Keep secret-store only; never commit to Git.)* |
| `EMAIL_FROM` | Valid verified sender address/display-From containing `@`, no CR/LF/control bytes, **not** placeholder `@your-verified-domain.com` | Must belong to a domain verified in Resend (SPF + DKIM + DMARC aligned). Placeholder/control-char value fails closed (`EMAIL_NOT_CONFIGURED`) before external call. |
| `OTP_HMAC_KEY` | Unique secret `>= 32` chars, strictly distinct from `JWT_SECRET` and `MATCHMAKING_CURSOR_SECRET` | Enforced at boot in [config.js](../../backend/src/config.js). |
| `ALLOWED_COLLEGE_DOMAINS` | Exact lowercase institutional domains (CSV, no whitespace) | Enforced at boot in `config.js` and normalized exact domain lookup in `isAllowedEmail()`. |
| `DEV_PRINT_OTP` | Should be `false` cleanly in production config (`ignored` if accidentally `true`) | [config.js](../../backend/src/config.js) hardcodes `devPrintOtp: nodeEnv !== 'production' && process.env.DEV_PRINT_OTP === 'true'`. |

### Development & Test Workflow Preservation (Objective 6)

- In `development` and `test`, `DEV_PRINT_OTP=true` enables zero-credential local auth (`[DEVELOPMENT OTP]`), tested continuously by `auth-routes.test.js`, `live-auth.js`, and Vite browser integration tests.
- Leaving `RESEND_API_KEY` and `EMAIL_FROM` optional at [config.js](../../backend/src/config.js) module load preserves all existing production-mode offline tests (`config.test.js`, `production-proxy.test.js`, and `step18-server-wiring.test.js` startup checks), while [mailer.js](../../backend/src/mailer.js) fails closed (`503` `EMAIL_NOT_CONFIGURED`) if OTP sending is invoked in `production` without valid credentials.

---

## 4. Expiration, Rate Limiting, Resend & Duplicate-Request Analysis (Objectives 4 & 5)

| Control | Configured Limit | Verified Implementation & Edge Cases |
|---|---|---|
| **OTP Lifetime (`OTP_TTL_MS`)** | `10` minutes (`600,000 ms`) | Checked with strict boundary `Number(rows[0].expires_at) <= Date.now()` -> `400 Code expired or missing.` |
| **Per-Email Resend Cooldown (`OTP_RESEND_COOLDOWN_MS`)** | `60` seconds (`60,000 ms`) | Checked under `FOR UPDATE` row lock; retries within `60s` roll back cleanly and return `429`. Delivery failure clears `(email, otp_hash)` so failed sends do not trap legitimate users in a `60s` lock. |
| **Per-Email Window Quota (`OTP_MAX_PER_WINDOW` / `OTP_WINDOW_MS`)** | `3` sends per `15` minutes | Counter resets (`attempts = 0`, `sent_count = 1`) once window elapses; `4th` send within `15m` rolls back and returns `429`. Note: successful `/verify-otp` deletes `verification_otps WHERE email=?`, intentionally resetting per-email `sent_count` for a later session login. |
| **Per-Code Wrong-Attempt Lockout (`OTP_MAX_ATTEMPTS`)** | `5` attempts | Checks `attempts >= 5` -> `429 Too many attempts` (even if the `6th` guess supplies the right code). Wrong guesses commit `attempts = attempts + 1` cleanly (`401`). |
| **IP Middleware Rate Limits** | `/api`: `150 / 15m`; `/request-otp`: `5 / 15m`; `/verify-otp`: `20 / 15m` | In-memory `express-rate-limit` per worker (`draft-7` headers). `TRUST_PROXY_HOPS` validation in `config.js` prevents spoofed `X-Forwarded-For` bypass (`production-proxy.test.js`). Process-local only: shared Redis store needed only if scaling horizontally beyond `1` Node worker. |
| **Duplicate Concurrent Requests** | `FOR UPDATE` row serialization + `email` PK | **Existing `verification_otps` row:** `FOR UPDATE` serializes concurrent `/request-otp` requests (`1` succeeds `200`, concurrent duplicates hit `429` cooldown, sending only `1` email — verified in `delivery.test.js`). **First-ever brand-new email race:** Two concurrent inserts without a pre-existing row serialize/collide on `PRIMARY KEY (email)` (`ER_DUP_ENTRY`), causing the losing transaction to roll back (`500`) cleanly with at most `1` email dispatched. |

---

## 5. Offline Hardening & Test Verification (`2026-12-21`)

### Safe Hardening Added During Step 1.9
- **[mailer.js](../../backend/src/mailer.js):** Added pre-dispatch validation (`hasValidEmailDeliveryConfig`) rejecting empty keys, whitespace/control chars in `RESEND_API_KEY` (header-injection defense), CR/LF/control chars or missing `@` in `EMAIL_FROM`, and `.env.example` placeholder domain `@your-verified-domain.com`; wrapped network failures cleanly to strip internal `Error.cause` metadata; called `response?.body?.cancel?.()` on all provider responses; and attached allowlisted error codes (`EMAIL_NOT_CONFIGURED`, `EMAIL_PROVIDER_ERROR`) preserving external `503` client behavior.
- **[delivery.test.js](../../backend/tests/delivery.test.js):** Added offline unit tests for mocked Resend HTTPS delivery, bad/placeholder/injectable configs, 4xx/5xx & network-error redaction, and an isolated `NODE_ENV=production` + `DEV_PRINT_OTP=true` subprocess test confirming zero dev-OTP logs, safe `503` failure cleanup, and concurrent duplicate `/request-otp` serialization (`200` + `429`, `sendCount === 1`).

### Offline Test Results (Post-Final-Edit, Zero Live Emails or DB Connections)

| Suite / Command | Result | Observed Counts & Details |
|---|---|---|
| `node --test backend/tests/delivery.test.js backend/tests/auth-routes.test.js backend/tests/auth-utils.test.js` | **PASS** | **`41 / 41` PASS**, `0` fail, `0` skipped (`771.32 ms`) |
| `npm --prefix backend test` | **PASS** | **`857 / 857` PASS**, `0` fail, `0` skipped (`34,708.24 ms`) |
| `npm --prefix backend run test:foundation:live` *(no flags)* | **PASS (Skipped)** | `2` skipped, `0` failed (`362.33 ms`) |
| `npm --prefix backend run test:integration` *(no flags)* | **PASS (Skipped)** | `13` skipped, `0` failed (`956.08 ms`) |
| `npm --prefix backend run test:matchmaking:live` *(no flags)* | **PASS (Skipped)** | `6` skipped, `0` failed (`1,331.98 ms`) |
| `git diff --check` | **PASS** | Exit code `0` (`0` whitespace defects) |

---

## 6. Safe Staging Email Verification Procedure (Before Production Cutover)

Execute only in an isolated **staging** environment (using verified Resend domain + non-production TiDB staging DB — never test on `chatzy-db` or personal unverified domains):

1. **DNS & Resend Domain Prerequisites:**
   - Add and verify a dedicated sending domain or subdomain (e.g., `mail.<chatzy-domain>`) in Resend with valid SPF, DKIM, and DMARC records (`p=quarantine` or `p=reject`).
   - Generate a scoped Resend API key restricted to email sending only (`Sending access`), stored strictly in the staging secret manager (`RESEND_API_KEY`) alongside `EMAIL_FROM="chatZy <verify@mail.<chatzy-domain>>"`.
2. **Staging Process Environment Confirmation:**
   - Confirm `NODE_ENV=production`, `DB_SSL=true`, `DEV_PRINT_OTP=false`, distinct `>= 32`-char `JWT_SECRET` & `OTP_HMAC_KEY`, and `ALLOWED_COLLEGE_DOMAINS` restricted to operator/controlled institutional test mailbox domain(s) (or temporary controlled staging domain).
3. **Controlled Delivery Smoke Checks (`1–2` Real Institutional Test Inboxes Max):**
   - Trigger **one** `POST /api/auth/request-otp` for an operator-controlled mailbox in an allowlisted college domain; confirm `200` JSON response contains no OTP/key, confirm **zero** `[DEVELOPMENT OTP]` lines or secrets appear in server logs, verify email arrives promptly in inbox (check SPF/DKIM/DMARC headers pass on the institutional mail gateway, not spam/quarantine).
   - Submit wrong 6-digit OTP once -> `401`; submit genuine OTP -> `200`, `HttpOnly` cookie issued, `GET /api/auth/me` returns user profile (`200`), `POST /api/auth/logout` clears session (`200`, subsequent `/me` `401`).
   - Trigger immediate second resend (`< 60s`) -> confirm `429` cooldown without a second Resend API log entry.
4. **Failure-Mode Staging Drill (Invalid Key Simulation or Revoked Temp Key):**
   - Temporarily test a revoked/restricted invalid key in staging **only** and send one `POST /api/auth/request-otp`: confirm `503` generic error, log prints only sanitized `OTP delivery failed: EMAIL_PROVIDER_ERROR`, `verification_otps` row is removed by hash-scoped cleanup, and immediate recovery succeeds once valid key is restored.

---

## 7. Known Gaps & Warnings Before Full Public Launch

1. **Provisioning & Deliverability Untested Live:** `RESEND_API_KEY` and verified custom `EMAIL_FROM` are not yet provisioned; institutional mail gateways (Microsoft 365 / Google Workspace university relays) can rate-limit or quarantine unverified new domains, making real staging inbox testing mandatory.
2. **Resend Free/Tier Quotas & Resilience:** Resend enforces per-second (`req/s`) and monthly/daily volume caps; there is no secondary SMTP/SES fallback provider or outbound queue retry worker if Resend experiences an outage (`503` fails cleanly while preserving DB safety).
3. **Startup Validation Policy vs Optional Boot:** Leaving `RESEND_API_KEY`/`EMAIL_FROM` optional in `config.js` lets processes start for health/non-OTP tests, meaning missing email config surfaces as `503 EMAIL_NOT_CONFIGURED` on first OTP request rather than failing process boot unless an explicit staging startup probe/flag is checked.
4. **First-Signup Simultaneous Insert Race & Abandoned Row Purge:** Simultaneous first-time requests for the exact same unstored email serialize at DB insert and return `500` on the duplicate losing write (still safe against duplicate emails); abandoned expired OTP rows rely on future scheduled cleanup using `idx_verification_expiry`.
5. **Single-Instance IP Quotas:** `express-rate-limit` is memory-backed per Node instance.
