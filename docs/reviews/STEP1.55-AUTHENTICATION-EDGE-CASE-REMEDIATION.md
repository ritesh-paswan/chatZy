# Step 1.55 — Authentication Edge-Case Remediation Report

**Remediation Date:** 2026-12-29  
**Reference Audit:** `docs/reviews/STEP1.54-INDEPENDENT-AUTHENTICATION-SECURITY-AUDIT.md`  
**Verdict:** **`STEP1.55_REMEDIATION_VERIFIED`**

> **Deployment Readiness Notice:** All code-level remediations requested in Step 1.55 are complete and verified under offline mocked suites. ChatZy remains blocked from public staging/production until live TiDB transactional locking, Resend sender domain deliverability, `TRUST_PROXY_HOPS`, metered TURN relay, and Git commit hygiene gates are executed against live infrastructure.

---

## 1. Executive Summary

Step 1.55 remediated the authentication and Socket.IO edge cases identified in Step 1.54 (`F-54-01`, `F-54-02`, and `F-54-04`) and documented an evidence-backed assessment of the synchronous email timing differential (`F-54-03`) without adding arbitrary sleep delays:

- **`F-54-01` (Socket.IO Origin, Fetch Metadata & Polling CSRF):** Hardened `hasUntrustedHttpOrigin` in `backend/src/http-errors.js` against missing-`Origin` browser metadata, external/malformed `Referer`s, and duplicate/array/empty/contradictory headers, and added Engine.IO `io.engine.use` + `io.use` enforcement in `backend/src/socket.js` covering both WebSocket upgrades and polling `GET`/`POST` requests targeting active `sid`s while preserving documented non-browser API/CLI and legacy Socket.IO clients.
- **`F-54-02` (`/verify-otp` Eligibility & Direct Router Scoping):** Updated `POST /api/auth/verify-otp` (`backend/src/auth-routes.js`) to enforce `status === 'active'`, `email_verified === 1`, `adult_attested === 1`, stored normalized `college_domain === emailDomain`, and `allowedDomains` membership **prior** to session creation (`403` + rollback with zero `auth_sessions` created), and updated `createAuthRouter` to validate explicit `collegeDomains` strictly and automatically wire scoped `createRequireAuth` for `/api/auth/me` when `sessions` is omitted.
- **`F-54-04` (Concurrent Initial OTP Requests):** Added deterministic handling in `POST /api/auth/request-otp` for primary-key insert conflicts (`!hadPriorRow && (ER_DUP_ENTRY || errno === 1062)`), rolling back cleanly and returning `429 'Wait 60 seconds before requesting another code.'` identically for registered, unknown, and registering emails without duplicate email delivery, while preserving `500` + rollback recoverability on genuine DB commit errors.
- **`F-54-03` (Timing-Channel Assessment):** Quantified and documented the ~134 ms external Resend HTTPS timing differential observed in Step 1.54 (`127.6–191.0 ms` active vs `4.4–9.7 ms` unknown under simulated 120 ms HTTPS RTT), its causes, mitigation role of existing IP + DB throttles, and why asynchronous out-of-band mail dispatch is required for full network timing flatness.

---

## 2. Root Cause Analysis

| Finding ID | Root Cause Prior to Step 1.55 |
| --- | --- |
| **F-54-01** | (1) `hasUntrustedHttpOrigin` returned immediately on `typeof origin === 'string'` without validating contradictory `Sec-Fetch-Site: none` / malformed Fetch Metadata / disallowed `Referer`, and silently ignored duplicate/array/empty headers (`typeof hdr !== 'string'`). (2) Engine.IO intercepts `/socket.io/*` ahead of Express middleware, so `io.use` checked only `if (origin && !origins.includes(origin))`, allowing missing-`Origin` WebSocket upgrades with `Sec-Fetch-Site: cross-site` / untrusted `Referer` and allowing cross-origin `POST /socket.io/?EIO=4&transport=polling&sid=...` packets to return HTTP `200`. |
| **F-54-02** | (1) `/verify-otp` queried only `SELECT id, status FROM users WHERE email=? FOR UPDATE`, checking `status !== 'active'` while omitting `email_verified`, `adult_attested`, and stored `college_domain` checks prior to calling `createSession()`. An active `adult_attested=0` row completing `mode: 'register'` received `200` + `auth_sessions` row before failing downstream at `inspectSession`. (2) Direct `createAuthRouter({ collegeDomains })` omitted whitespace/syntax validation and fell back to `defaultSessions.requireAuth` (global `config.collegeDomains`) on `GET /me`. |
| **F-54-04** | Under databases without missing-key gap locks (e.g., TiDB pessimistic point-get on absent `verification_otps`), two concurrent initial `/request-otp` transactions both observed `rows.length === 0`, raced into `INSERT INTO verification_otps`, and the second collided on `PRIMARY KEY (email)` (`ER_DUP_ENTRY`), bubbling into `next(error)` -> HTTP `500` instead of matching the active `429` cooldown contract. |
| **F-54-03** | While local database lookups and sentinel writes execute symmetrically, `mode: 'signin'` still awaits synchronous HTTPS `fetch('https://api.resend.com/emails')` only when an active, adult-attested account triggers `sendOtpEmail === true`. |

---

## 3. Exact Files Changed

### Application Source Files (Step 1.55 Scope)
1. [backend/src/http-errors.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/src/http-errors.js) — Added `readSingleHeader`, `VALID_FETCH_SITES`, strict non-string/empty/malformed Fetch Metadata & `Referer` checks, trusted-`Origin` contradiction rejection (`Sec-Fetch-Site: none`, invalid values, disallowed `Referer`), and explicit missing-`Origin` policy documentation (preserving bare non-browser/Undici `fetch` callers).
2. [backend/src/socket.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js) — Added `io.engine.use` guard enforcing `hasUntrustedHttpOrigin` on missing-`Origin`/contradictory handshakes, binding `sid`-targeted polling requests strictly to their opening `Origin`, and blocking HTML `<form>` `Content-Type`s (`application/x-www-form-urlencoded`, `multipart/form-data`) on polling `POST`s; updated `io.use` to enforce `hasUntrustedHttpOrigin(socket.request, origins)` before session work.
3. [backend/src/auth-routes.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js) — Added strict `collegeDomains` validation and scoped `createRequireAuth` wiring in `createAuthRouter`; expanded `/verify-otp` query to `SELECT id, status, college_domain, email_verified, adult_attested FROM users WHERE email=? FOR UPDATE` enforcing all eligibility invariants prior to `activeCreateSession`; mapped concurrent initial-insert `ER_DUP_ENTRY` (`1062`) after rollback to `429`.

### Test & Mock Helper Updates
4. [backend/tests/step155-auth-remediation.test.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step155-auth-remediation.test.js) — New dedicated offline test suite verifying `F-54-01`, `F-54-02`, and `F-54-04` across direct routers, enabled/disabled runtimes, WebSocket/polling transports, and deterministic concurrent PK collisions.
5. [backend/tests/auth-routes.test.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/tests/auth-routes.test.js), [backend/tests/step151-security-remediation.test.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step151-security-remediation.test.js), [backend/tests/step153-security-remediation.test.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step153-security-remediation.test.js), [backend/tests/runtime-composition.test.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/tests/runtime-composition.test.js), [backend/tests/phase0-local-remediation.test.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/tests/phase0-local-remediation.test.js), [backend/tests/helpers/gateway-database.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/gateway-database.js), [backend/tests/helpers/integrated-runtime.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/integrated-runtime.js), and [backend/tests/helpers/matchmaking-live.js](file:///C:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/matchmaking-live.js) — Aligned `SELECT id, status, college_domain, email_verified, adult_attested FROM users WHERE email=? FOR UPDATE` mock columns and live Stage 5 SQL allowlist cleanly (preserving legacy Stage 5 test assertions intact).
6. [docs/reviews/STEP1.55-AUTHENTICATION-EDGE-CASE-REMEDIATION.md](file:///C:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.55-AUTHENTICATION-EDGE-CASE-REMEDIATION.md) — This report.

*(Protected modules `backend/src/db-admission.js`, `backend/src/db.js`, `backend/src/config.js`, `backend/src/mailer.js`, `backend/fly.toml`, and `backend/Dockerfile` were untouched during Step 1.55.)*

---

## 4. Security Improvements & Documented Missing-`Origin` Policy

### Explicit Non-Browser vs Browser Missing-`Origin` Policy (`http-errors.js`, `socket.js`)
Missing `Origin` (`req.headers.origin === undefined`) is **never implicitly trusted**. A missing-`Origin` request is accepted **only** when zero untrusted or contradictory browser/CSRF signals are present:
- **Rejected (`403` / `'Forbidden origin'`):** Any missing-`Origin` request carrying `Sec-Fetch-Site` outside `same-origin | same-site`, `Sec-Fetch-Mode` (`navigate`, `no-cors`, `same-origin`, `websocket`) without `Sec-Fetch-Site`, `Sec-Fetch-Mode: cors | websocket` paired with `Sec-Fetch-Site`, `Sec-Fetch-Dest`/`Sec-Fetch-User` without `Sec-Fetch-Site`, any `Referer` outside `webOrigins` or unparseable, any array/empty security header (`Origin: ''`, `Referer: ''`, duplicate `Sec-Fetch-Site`), HTML `<form>` `Content-Type`s on `/api/*` (`application/x-www-form-urlencoded`, `multipart/form-data`, `text/plain`), or `application/x-www-form-urlencoded` / `multipart/form-data` on Engine.IO `POST`.
- **Polling Session Origin Binding (`socket.js`):** Every polling `GET` / `POST` referencing an active Engine.IO `sid` must present `req.headers.origin === client.request.headers.origin`; cross-origin or missing-`Origin` `POST`s targeting an `Origin`-bound or `Origin`-less `sid` are rejected `403` before `transport.onRequest`.
- **Permitted Non-Browser Clients:** Programmatic/Node/CLI API callers (including Node `fetch()` defaulting to bare `Sec-Fetch-Mode: cors` with no `Origin`/`Sec-Fetch-Site`/`Referer`/`Sec-Fetch-Dest` and JSON content types) and non-browser Node `socket.io-client` (`origin: null`, no Fetch Metadata/Referer) continue to function under read-only notification auth while `SocketGateway` keeps `match:join` gated on an allowlisted `Origin`.

---

## 5. Before-and-After Behavior

| Scenario | Before Step 1.55 | After Step 1.55 |
| --- | --- | --- |
| **WS upgrade w/ omitted `Origin` + `Sec-Fetch-Site: cross-site` or `Referer: https://evil.example`** | Authenticated (`{ ok: true }`) | Rejected pre-session (`connect_error` / `403`) with `0` DB queries |
| **Polling `POST` targeting active `sid` w/ `Origin: https://evil.example` or `Sec-Fetch-Site: cross-site` or form encoding** | Returned HTTP `200` from Engine.IO | Rejected HTTP `403 { "error": "Forbidden origin" }` before transport delivery |
| **Array / empty security headers (`Origin: ''`, `Sec-Fetch-Site: ['same-origin']`, contradictory `Origin` + `Sec-Fetch-Site: none`)** | Silently skipped / bypassed check | Rejected (`403` HTTP / `'Forbidden origin'` Socket.IO) |
| **`/verify-otp` on active `adult_attested=0`, `email_verified=0`, or domain-mismatched `users` row** | Minted `auth_sessions` row + `200 Set-Cookie` (blocked later at `/me`) | Rolled back `403 'This account is not active.'` with `0` sessions created |
| **Direct `createAuthRouter({ collegeDomains: ['IITB.AC.IN'] })` `/me`** | Checked global `config.collegeDomains` unless custom `sessions` injected | Automatically enforces `createRequireAuth({ collegeDomains: ['iitb.ac.in'] })` cleanly |
| **Concurrent initial `/request-otp` on absent `verification_otps` PK (no gap lock)** | `[200, 500]` (`ER_DUP_ENTRY` bubbled to `apiErrorHandler`) | `[200, 429]` (`'Wait 60 seconds...'`), `1` email sent, identical parity across registered/unknown/register |

---

## 6. Concurrency Evidence & TiDB Caveat

Deterministic concurrency simulations in `backend/tests/step155-auth-remediation.test.js` (`makeNonGapPool` with barrier-synchronized initial `SELECT`s and exclusive PK insert locks released on `commit`/`rollback`/`release`) established:
1. **Concurrent initial `signin` (registered active & unknown) and `register`:** Both settle identically to `[200, 429]` with `1` email emitted for active/register and `0` emails for unknown; loser rolls back before mailer invocation.
2. **Concurrent transient commit failure recovery:** When transaction 1 throws on `commit()` (`ER_LOCK_DEADLOCK`) and rolls back, its PK lock releases so concurrent transaction 2 proceeds to insert and commit cleanly (`[500, 200]`, `1` email sent); sequential retries after transient commit failure succeed (`500` -> `200`).
3. **Important TiDB Limitation:** Mocked JS lock barriers demonstrate code behavior when the DB throws `ER_DUP_ENTRY` (`1062`), **not** live TiDB Cloud Starter `FOR UPDATE` locking semantics, pessimistic write-conflict backoff (`errno 9007`), or TiKV latency under concurrent DDL/DML load. Live TiDB integration tests (`backend/tests/integration/*.test.js`) remain an external verification gate.

---

## 7. Timing-Channel Assessment (`F-54-03` — No Arbitrary Sleeps Added)

Per Phase 4 requirements, **zero artificial sleep delays** were introduced. Based on direct empirical measurements from Step 1.54 (`probe-step154.mjs`):
- **Measured Differences & Source:** In `NODE_ENV=production` (`DEV_PRINT_OTP=false`), mocked `120 ms` Resend HTTPS latency yielded **`127.56–190.98 ms`** for registered active `signin` (`await sendVerificationEmail(email, code)`) versus **`4.37–9.66 ms`** for unknown/ineligible `signin` (DB sentinel write + immediate return). Local DB read/write paths are symmetric; the `~120–180 ms` delta originates strictly from synchronous external `api.resend.com` HTTPS round-trips.
- **Exploitability & Existing Controls:** Because external network RTT on public Resend API calls has natural TLS/network jitter (`~50–400 ms+`), a single isolated probe can be noisy over WAN, **however**, an attacker averaging multiple requests **or** triggering slow provider routes still gains an exploitable statistical signal over `3` sends per `15m` / `5` requests per IP per `15m`. Existing per-email (`60s` cooldown, `3/15m` persisted in `verification_otps`) and per-IP (`5/15m` `otpRequestLimit`) rate limits restrict high-volume statistical sampling from one IP/target, while distributed attacker IPs querying distinct institutional emails remain partially exposed.
- **Verdict on Timing:** Complete timing-channel parity is **not claimed** and requires moving external Resend HTTP dispatch onto an asynchronous background queue/worker so HTTP responses always return immediately after `verification_otps` commit (future architectural milestone).

---

## 8. Regression & Offline Verification Results (Post-Final-Edit Runs)

| Suite / Check | Command | Exact Result | Notes |
| --- | --- | --- | --- |
| **Step 1.55 + Auth + Socket + Concurrency Suites** | `node --test backend/tests/auth-routes.test.js backend/tests/auth-utils.test.js backend/tests/delivery.test.js backend/tests/session.test.js backend/tests/session-fence.test.js backend/tests/session-fence-recovery.test.js backend/tests/socket.test.js backend/tests/socket-runtime-origins.test.js backend/tests/gateway-socket.test.js backend/tests/gateway-session.test.js backend/tests/matchmaking-concurrency.test.js backend/tests/http-errors.test.js backend/tests/config.test.js backend/tests/step151-security-remediation.test.js backend/tests/step152-adversarial-security-audit.test.js backend/tests/step153-security-remediation.test.js backend/tests/step155-auth-remediation.test.js` | **189/189 passed** (`0` failed, `0` skipped, `34,305.76 ms`, exit `0`) | Verified post-final-edit across all Phase 1–3 tests, Step 1.51–1.55, Socket.IO transports, and concurrency harnesses. |
| **Full Backend Offline Suite** | `npm --prefix backend test` | **952/952 passed** (`0` failed, `0` skipped, `48,178.15 ms`, exit `0`) | Note: on an earlier pre-cleanup full backend run (`task-15174`), `deploy-fly-single.test.js:1193` (unrelated Fly lock test) hit one transient multi-process lockfile metadata race (`DEPLOY_LOCK_INVALID_METADATA` vs `DEPLOY_LOCK_HELD`) under parallel load while isolated `deploy-fly-single.test.js` passed `8/8` and post-final-edit `npm --prefix backend test` passed **`952/952`** cleanly. |
| **Full Frontend Unit Suite** | `npm --prefix frontend test` | **146/146 passed** (`0` failed, `0` skipped, `33,779.52 ms`, exit `0`) | Verified post-final-edit offline React/SSR/loopback/build checks. |
| **Full Playwright E2E Suite** | `npm --prefix frontend run test:e2e` | **66/66 passed** (`0` failed, `0` skipped, `5.3m`, exit `0`) | Chromium & Edge loopback/mocked OTP/synthetic media; `API error: UNEXPECTED_ERROR` logged 3 times during expected fault tests in `01-phase0-and-auth.spec.js`. |
| **Diff Whitespace Hygiene** | `git diff --check` | **Passed (`FINAL_DIFF_CHECK=0`)** | Zero whitespace defects or conflict markers across the final working tree. |

---

## 9. Remaining Risks & External Verification Requirements

1. **Live TiDB Locking Verification (External Gate):** Verify `POST /api/auth/request-otp` concurrent initial inserts, `ER_DUP_ENTRY` (`1062`), and TiDB write-conflict errors (`9007`) against real TiDB Cloud Starter via controlled integration runs (`backend/tests/integration/*.test.js` remain unexecuted offline).
2. **External Mailer Timing Channel (`F-54-03`):** Synchronous `sendVerificationEmail()` leaves network-level latency exposure across distinct target emails until replaced by an asynchronous outbox/queue architecture.
3. **Production Deployment Blockers:** `TRUST_PROXY_HOPS` reverse-proxy IP calibration (`F-50-05`), verified Resend sender domain + institutional inbox delivery, metered TURN relay provisioning (`F-50-06`), custom same-site domain DNS/TLS, real iOS/Android/Firefox WebRTC checks, and clean multi-milestone Git commit history remain external prerequisites.

---

## 10. Git Status, Phase 6 Review & Decision

- **Phase 6 Integrity Confirmation:** Inspected modified files cleanly (`http-errors.js`, `socket.js`, `auth-routes.js`). Zero unrelated refactoring, zero persistent chat history or DM endpoints, zero changes to `db-admission.js`, `db.js`, `config.js`, `mailer.js`, `fly.toml`, or `Dockerfile`, zero `.env`/secret reads or live DB/email connections, `MATCHMAKING_ENABLED` remains `'false'` by default, and no Git commits/pushes were performed.
- **Step 1.55 Working Tree Additions/Updates:** Modified `backend/src/http-errors.js`, `backend/src/socket.js`, `backend/src/auth-routes.js`, `backend/tests/auth-routes.test.js`, `backend/tests/phase0-local-remediation.test.js`, `backend/tests/runtime-composition.test.js`, `backend/tests/step151-security-remediation.test.js`, `backend/tests/step153-security-remediation.test.js`, `backend/tests/helpers/gateway-database.js`, `backend/tests/helpers/integrated-runtime.js`, `backend/tests/helpers/matchmaking-live.js`; created `backend/tests/step155-auth-remediation.test.js` and `docs/reviews/STEP1.55-AUTHENTICATION-EDGE-CASE-REMEDIATION.md`.

**Final Decision:** **`STEP1.55_REMEDIATION_VERIFIED`**

Stopping here and waiting for your review before any further steps.
