# Step 1.56 — Independent Authentication Regression & Adversarial Security Audit

## 1. Executive Summary

An independent, read-only security and regression audit was conducted against the Step 1.55 authentication edge-case remediation (`docs/reviews/STEP1.55-AUTHENTICATION-EDGE-CASE-REMEDIATION.md`), evaluating findings **F-54-01**, **F-54-02**, **F-54-03**, and **F-54-04** from Step 1.54 together with broader authentication, session, Socket.IO, and matchmaking boundaries.

- **Overall Offline Result:** **No Critical (`P0`), High (`P1`), or Moderate (`P2`) vulnerabilities were identified.**
- **New Findings Identified:** **2 Low (`P3`) hardening observations**:
  - **F-56-01 (`P3` — Low):** Duplicate and comma-folded `Referer` / `Content-Type` header smuggling bypasses `readSingleHeader()` because Node's `IncomingMessage.headers` keeps only the first `referer` / `content-type` value (ignoring subsequent duplicates present in `req.rawHeaders`), `new URL('https://app.chatzy.test/, https://evil.example/').origin` resolves to the trusted first origin, and comma-joined multi-media `Content-Type` headers evade regex prefix anchors.
  - **F-56-02 (`P3` — Low):** The outer `catch` block in `POST /api/auth/request-otp` translates any `ER_DUP_ENTRY` (`errno 1062`) when `!hadPriorRow` into `HTTP 429` across the entire transaction (`SELECT ... FOR UPDATE`, `INSERT`, `commit`) rather than scoping the catch strictly to the OTP `INSERT` + commit phase.
- **Tracked Design Limitation:** **F-54-03** remains mitigated only at the volume layer (no artificial sleep delays exist in `auth-routes.js`), while synchronous `await sendVerificationEmail` still produces an observable external HTTPS latency gap between delivery-triggering and non-delivery paths.
- **Verification Coverage:** All offline suites executed cleanly after inspection (`189/189` focused security tests, `952/952` backend tests, `146/146` frontend unit tests, `66/66` Playwright E2E tests), and the pre-audit working tree remained completely unmodified (`BASELINE_DIFF_COUNT=0`, `DIFF_CHECK_EXIT=0`) aside from authoring this report.

**Decision:** `STEP1.56_SECURITY_AUDIT_PASS_WITH_BLOCKERS`

---

## 2. Audit Scope, Methodology, and Restrictions

This audit adhered strictly to the Step 1.56 read-only boundaries:
- **Zero Code Changes:** No application source files, tests, configs, workflows, or database schemas were created, edited, deleted, or formatted.
- **Baseline Integrity:** Pre-audit `git status --short` was captured before running probes or tests and verified afterward against post-test `git status --short` (`BASELINE_DIFF_COUNT=0`, `CURRENT_STATUS_COUNT=181` pre-existing entries, `DIFF_CHECK_EXIT=0`).
- **Offline Simulation Only:** No `.env` files or secrets were accessed; no live TiDB Cloud connections, live Resend emails, cloud deployments, DNS changes, or TURN allocations occurred; `MATCHMAKING_ENABLED=false` remained the default baseline.
- **Primary Inspected Files:**
  - `docs/reviews/STEP1.54-INDEPENDENT-AUTHENTICATION-SECURITY-AUDIT.md`
  - `docs/reviews/STEP1.55-AUTHENTICATION-EDGE-CASE-REMEDIATION.md`
  - `backend/src/http-errors.js`
  - `backend/src/socket.js`
  - `backend/src/auth-routes.js`
  - `backend/src/auth-utils.js`
  - `backend/src/session.js`
  - `backend/src/session-runtime.js`
  - `backend/src/server.js`
  - `backend/src/server-lifecycle.js`
  - `backend/src/config.js`
  - `backend/src/mailer.js`
  - `backend/schema.sql`
  - `backend/src/matchmaking/events.js`
  - `backend/tests/step155-auth-remediation.test.js`
- **Adversarial Verification:** Two in-memory `node --input-type=module -e` probe suites (zero disk writes) sent raw TCP HTTP/1.1 requests with duplicate headers, Engine.IO WebSocket upgrades, Socket.IO polling `POST`s, mid-verification account suspension mutations, and injected `ER_DUP_ENTRY` database faults.

---

## 3. Section A — Socket.IO & Engine.IO Transport Security (`F-54-01`)

### 3.1 Implementation Review
Inspection of `backend/src/socket.js` and `backend/src/http-errors.js` confirms substantial defense-in-depth at both Engine.IO HTTP entry (`io.engine.use`) and Socket.IO handshake authorization (`io.use`):
- **Engine.IO Pre-Session Middleware (`io.engine.use`):**
  - Evaluates `rawOrigin = req.headers?.origin` before session lookup.
  - When `Origin` is absent or present as an allowlisted string (`origins.includes(rawOrigin)`), invokes `hasUntrustedHttpOrigin(req, origins)` to inspect Fetch Metadata (`Sec-Fetch-Site`, `Sec-Fetch-Mode`) and `Referer`.
  - Rejects untrusted HTTP requests via `rejectEngineRequest`: returns `HTTP 403` JSON (`{ error: 'Forbidden origin' }`) for plain HTTP/polling requests without an `upgrade` header, or passes `new Error('Forbidden origin')` to abort WebSocket upgrades (which Node HTTP / Engine.IO surfaces as `400 Bad Request`).
  - Pins existing Engine.IO sessions (`req._query?.sid` matching an active `io.engine.clients[sid]` entry) so subsequent polling requests must carry the exact same `rawOrigin === clientOrigin`.
  - Rejects `POST` polling packets carrying form-submittable `Content-Type` headers matching `POLLING_DISALLOWED_FORM_TYPE` (`/^(?:application\/x-www-form-urlencoded|multipart\/form-data)(?:\s*;|$)/i`) or non-string values. Note `text/plain` remains permitted for `socket.io` XHR polling payloads while still gated by `Origin`/Fetch Metadata/`sid` origin binding.
- **Socket.IO Middleware (`io.use`):**
  - Enforces server draining (`isDraining()` -> `'Server shutting down'`) and re-checks `hasUntrustedHttpOrigin(socket.request, origins)` before completing session authorization.
- **Non-Browser Callers:**
  - Server-side or CLI clients omitting `Origin`, `Referer`, and cross-site Fetch Metadata headers (e.g., programmatic Node clients without cross-site headers) can still connect if carrying a valid signed session cookie, while browser-triggered cross-site upgrade/polling vectors (`Origin: null`, `Sec-Fetch-Site: cross-site`, `Sec-Fetch-Site: none`, `Sec-Fetch-Mode: websocket` without trusted `Origin`, or untrusted `Referer`) are rejected.
  - Additionally, `SocketGateway` in `backend/src/matchmaking/events.js` (`roomAuthority`) checks `this.origins.has(r.socket.handshake.headers.origin)`, preventing non-Origin sockets from participating in browser-origin-scoped room authority when matchmaking is active.

### 3.2 Edge Cases & Adversarial Findings
Adversarial Probe 1 and Probe 2 confirmed that standard duplicate `Origin`, duplicate `Sec-Fetch-Site`, evil-Origin WebSocket upgrade, and cross-site WebSocket upgrade paths fail closed (`403 Forbidden` or `400 Bad Request`). However, raw TCP smuggling probes uncovered **F-56-01 (`P3` — Low)**:
1. **Duplicate Header Retention in Node.js:** Node collapses duplicate `Referer` and `Content-Type` headers in `req.headers` by retaining only the **first** value and discarding later headers, unlike duplicate `Origin` or `Sec-Fetch-*` headers (or array-typed headers) unless `req.rawHeaders` is inspected.
   - Sending `Referer: https://app.chatzy.test/\r\nReferer: https://evil.example/\r\n` returned `200 OK`, whereas reversing them returned `403 Forbidden`.
   - Sending `POST /api/auth/logout` with `Content-Type: application/json\r\nContent-Type: application/x-www-form-urlencoded\r\n` returned `200 OK`, whereas placing `application/x-www-form-urlencoded` first returned `403 Forbidden`.
   - Sending `POST /socket.io/?EIO=4&transport=polling&sid=<sid>` with `Content-Type: text/plain\r\nContent-Type: application/x-www-form-urlencoded\r\n` returned `200 OK`.
2. **Comma-Joined `Referer` & `Content-Type`:**
   - `hasUntrustedHttpOrigin({ headers: { referer: 'https://app.chatzy.test/, https://evil.example/' } }, ['https://app.chatzy.test'])` returned `false` because `new URL('https://app.chatzy.test/, https://evil.example/').origin` resolves to `'https://app.chatzy.test'`.
   - `hasUntrustedHttpOrigin({ headers: { 'content-type': 'application/x-www-form-urlencoded, application/json' } }, ['https://app.chatzy.test'], { rejectFormContentType: true })` returned `false` because `SIMPLE_FORM_CONTENT_TYPE` requires `;` or end-of-string (`(?:\s*;|$)`).

Note: Browsers do not allow forged duplicate headers or arbitrary comma-separated multi-header smuggling over standard Fetch/XHR/WebSocket APIs, keeping exploitability low (`P3`), though strict proxy normalization and `req.rawHeaders` enforcement remain worthwhile hardening.

---

## 4. Section B — OTP Verification & Session Creation (`F-54-02`)

- **Pre-Session Eligibility Locking (`/verify-otp`):**
  - `backend/src/auth-routes.js` executes `SELECT id, status, college_domain, email_verified, adult_attested FROM users WHERE email=? FOR UPDATE` inside the OTP verification transaction.
  - Before invoking `activeCreateSession`, it verifies:
    - `status === 'active'`
    - `email_verified === 1`
    - `adult_attested === 1`
    - canonical normalized `userDomain === emailDomain`
    - `allowedDomains.includes(userDomain)`
  - Any mismatch rolls back cleanly and returns `403` without issuing a session row or cookie.
  - **Probe 2 Verification:** Suspending an account mid-verification prior to the `FOR UPDATE` read returned `403` with `0` rows inserted in `sessions` (`verMidSuspendStatus: 403`, `sessionsAfterMidSuspend: 0`).
- **Router & Runtime Domain Consistency:**
  - `createAuthRouter` validates `collegeDomains` whenever `collegeDomains !== null` (requiring a non-empty array of strings containing no whitespace and passing `normalizeCollegeDomain(d) !== null`).
  - When `sessions` is `null` (standalone router mode), `createAuthRouter` wires `createRequireAuth({ collegeDomains: normalizedDomains })`, closing the Step 1.54 gap where direct router `/me` did not enforce runtime college domain membership. Full server composition via `createServerLifecycle` -> `createMatchmakingRuntime` and `createSessionRuntime` shares identical normalized allowlists across HTTP, `/me`, and Socket.IO.
- **SQL / TiDB Semantic Caveat:**
  - Locking relies on InnoDB/TiDB pessimistic `FOR UPDATE` row locks on the `users(email)` unique index and `verification_otps(email)` primary key. Offline unit mocks enforce JS async lock serialization; exact TiDB Cloud Starter contention, lock-wait errors, and retry behavior remain unverified offline (Section 11).

---

## 5. Section C — Concurrent Initial OTP Requests (`F-54-04`)

- **Collision & Idempotency Analysis:**
  - When no `verification_otps` row exists initially (`hadPriorRow = rows.length > 0` is `false`), concurrent first-time requests on non-gap-locked engines can both pass `SELECT ... FOR UPDATE` and race on `INSERT INTO verification_otps`.
  - On `ER_DUP_ENTRY` (`errno 1062`), `auth-routes.js` rolls back, releases the DB connection, and maps `!hadPriorRow && (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062)` to `429` (`'Wait 60 seconds before requesting another code.'`).
  - Only a single winning transaction commits an OTP row and dispatches a single verification email; losers send zero emails.
  - Unknown accounts in `signin` mode follow identical OTP upsert + mail-gating logic with `unusableSigninHash`, preserving registered vs unknown cooldown parity without account enumeration.
  - Unsent OTP cleanup / invalidation and transient commit error handling preserve clean rollback and retry boundaries (verified in `step155-auth-remediation.test.js`).
- **Code Hardening Finding (`F-56-02` — `P3` Low):**
  - **Probe 2 Verification:** Injecting `{ code: 'ER_DUP_ENTRY', errno: 1062 }` during `SELECT display_name... FROM users` inside `/request-otp`'s outer `try/catch` yielded `HTTP 429` (`reqUnrelatedDupStatus: 429`) instead of `HTTP 500`.
  - In production `schema.sql`, no DDL/INSERT occurs before `INSERT INTO verification_otps` and no other unique key write participates in `/request-otp`, so practical exploitability is low (`P3`); however, narrowing the `ER_DUP_ENTRY` handler with an explicit `insertingOtp` phase flag strictly around the OTP `INSERT` + commit prevents accidental error masking during future schema or query changes.
- **TiDB Caveat:**
  - Exact TiDB optimistic/pessimistic write-conflict errnos (beyond standard `1062` duplicate key) and network-drop behavior on initial concurrent inserts remain unverified against a live TiDB cluster.

---

## 6. Section D — Timing-Channel Assessment (`F-54-03`)

- **No Artificial Delay Compensation:** Inspected `backend/src/auth-routes.js` completely (`1-286`): zero `setTimeout`, timer sleeps, or synthetic delay padding routines are present.
- **External Network Timing Differential:**
  - As established in `backend/src/auth-routes.js` and `backend/src/mailer.js`, `POST /api/auth/request-otp` awaits `sendVerificationEmail` synchronously inside the HTTP request lifecycle before sending the response.
  - Consistent with the Step 1.54 timing benchmark (`127.6–191.0 ms` when hitting Resend delivery vs `4.4–9.7 ms` on immediate local rejection/cooldown paths), remote HTTPS latency inherently differentiates requests that trigger outbound mail delivery from paths blocked locally by validation or cooldown.
- **Assessment of Existing Mitigations:**
  - Per-IP rate limiting, 60-second resend cooldowns, 3-per-window caps, and persistent `verification_otps` tracking bound brute-force probing volume, **but do not eliminate** the per-request timing oracle while outbound Resend HTTP calls execute synchronously inline. Full mitigation requires decoupling email dispatch into a background/async worker queue if threat models prioritize eliminating timing-based existence/cooldown signals across unauthenticated callers.

---

## 7. Section E — Regression & Compatibility Analysis

- **Authentication, OTP, and Logout:**
  - Validated registration and `signin`-mode OTP request, verification, `/me` session checks, and `/logout` revocation across direct `createAuthRouter`, `createSessionRuntime`, and full app wiring (`auth-routes.test.js`, `session.test.js`, `session-fence.test.js`, `step151–155` suites).
- **Socket.IO & Matchmaking Boundaries:**
  - `MATCHMAKING_ENABLED=false` remains default and enforced cleanly (`01-phase0-and-auth.spec.js` confirms Phase 0 disabled runtime emits zero matchmaking sockets).
  - Matchmaking-enabled mode enforces `SocketGateway` origin pinning, session revocation disconnect (`session-fence.test.js`), WebRTC signaling quotas, and ephemeral zero-persistence guarantees.
- **Browser vs Non-Browser Compatibility:**
  - Browsers with legitimate `WEB_ORIGINS`, same-origin `Sec-Fetch-Site`, or valid polling `text/plain` POSTs work seamlessly (verified across Chromium and Microsoft Edge E2E specs).
  - Non-browser API callers without browser headers (`Origin` / cross-site `Sec-Fetch-*` / `Referer`) retain compatibility for HTTP auth endpoints, while Socket.IO matchmaking room authority remains origin-pinned.

---

## 8. Confirmed Findings Register

| ID | Severity | Area | Summary | Impact & Recommended Fix |
| :--- | :--- | :--- | :--- | :--- |
| **F-56-01** | `P3` (Low) | `http-errors.js`, `socket.js` | Duplicate `Referer` / `Content-Type` headers collapsed by Node `req.headers` (retaining first value only) + comma-joined `Referer` (`new URL(...).origin` keeps first URL) and comma-joined `Content-Type` values bypass `readSingleHeader` / `POLLING_DISALLOWED_FORM_TYPE`. | Low practical exploitability from standard browsers (which disallow arbitrary duplicate/smuggled `Referer` and `Content-Type` framing), but violates strict parser parity behind reverse proxies. **Future fix:** inspect `req.rawHeaders` to reject duplicate `origin`, `referer`, `content-type`, and `sec-fetch-*` headers; reject commas/whitespace anomalies in `referer`; reject any comma-separated or form media types in `Content-Type`. |
| **F-56-02** | `P3` (Low) | `auth-routes.js` | Outer `catch` in `/request-otp` maps any `ER_DUP_ENTRY` (`1062`) when `!hadPriorRow` to `429` across the entire transaction (`SELECT` + `INSERT` + `commit`). Probe 2 demonstrated `429` instead of `500` when `SELECT ... FROM users` injected `ER_DUP_ENTRY`. | Low risk given current schema (`verification_otps` `INSERT` is the sole insert in `/request-otp`), but risks hiding bugs if queries expand. **Future fix:** track an `insertingOtp` phase flag around the OTP `INSERT` and `commit` steps only. |
| **F-54-03** (Tracked) | Info / Design | `auth-routes.js`, `mailer.js` | Synchronous `await sendVerificationEmail` causes observable RTT differences (`127.6–191.0 ms` vs `4.4–9.7 ms` in Step 1.54 reference probe); rate limits restrict volume without providing constant-time responses. | Accepted Phase 0 limitation under process-local/simple deployment; resolve via asynchronous outbox/worker mail queue if strict constant-time OTP responses become a requirement. |

---

## 9. Adversarial Probe Execution Evidence

All probes ran in memory via `node --input-type=module -e` with zero workspace file edits:

| Probe | Target / Vector | Observed Result | Verdict |
| :--- | :--- | :--- | :--- |
| **Probe 1 (`rDupOrigin`)** | Duplicate `Origin` headers over raw TCP | `HTTP/1.1 403 Forbidden` | Rejected cleanly |
| **Probe 1 (`rDupReferer1`)** | `Referer: https://app.chatzy.test/` followed by `Referer: https://evil.example/` | `HTTP/1.1 200 OK` | Reproduces **F-56-01** |
| **Probe 1 (`rDupReferer2`)** | `Referer: https://evil.example/` followed by `Referer: https://app.chatzy.test/` | `HTTP/1.1 403 Forbidden` | Rejected cleanly |
| **Probe 1 (`rDupSfs`)** | Duplicate `Sec-Fetch-Site` headers | `HTTP/1.1 403 Forbidden` | Rejected cleanly |
| **Probe 1 (`rDupCtApi`)** | `Content-Type: application/x-www-form-urlencoded` then `application/json` | `HTTP/1.1 403 Forbidden` | Rejected cleanly |
| **Probe 1 (`rPollDupCt`)** | Polling `POST` with `application/x-www-form-urlencoded` then `text/plain` | `HTTP/1.1 403 Forbidden` | Rejected cleanly |
| **Probe 1 (`rUpgradeEvilOrigin`)** | WebSocket `Upgrade` with untrusted `Origin` | `HTTP/1.1 400 Bad Request` | Aborted pre-handshake |
| **Probe 1 (`rUpgradeCrossSite`)** | WebSocket `Upgrade` without `Origin` + `Sec-Fetch-Site: cross-site` | `HTTP/1.1 400 Bad Request` | Aborted pre-handshake |
| **Probe 1 (`refEdge1`)** | `hasUntrustedHttpOrigin` with `'https://app.chatzy.test/, https://evil.example/'` | `false` | Reproduces **F-56-01** |
| **Probe 1 (`ctCommaBypass`)** | `hasUntrustedHttpOrigin` (`rejectFormContentType: true`) with `'application/x-www-form-urlencoded, application/json'` | `false` | Reproduces **F-56-01** |
| **Probe 2 (`rDupCtJsonFirstApi`)** | `POST /api/auth/logout` with `Content-Type: application/json` then `application/x-www-form-urlencoded` | `HTTP/1.1 200 OK` | Reproduces **F-56-01** |
| **Probe 2 (`rDupCtTextFirstPoll`)** | Polling `POST` (`sid` valid) with `Content-Type: text/plain` then `application/x-www-form-urlencoded` | `HTTP/1.1 200 OK` | Reproduces **F-56-01** |
| **Probe 2 (`verMidSuspendStatus`)** | User suspended right before `/verify-otp` `FOR UPDATE` read | `403`, `sessionsAfterMidSuspend: 0` | Verified fail-closed |
| **Probe 2 (`reqUnrelatedDupStatus`)** | Mocked `ER_DUP_ENTRY` (`1062`) thrown on `SELECT display_name... FROM users` | `429` (instead of `500`) | Reproduces **F-56-02** |

---

## 10. Verification & Test Evidence

All verification runs executed sequentially in isolation after completing source review and in-memory probing:

| Suite / Check | Scope / Command | Exact Counts | Duration / Exit Code |
| :--- | :--- | :--- | :--- |
| **Focused Security & Auth Regression** | 17 files (`auth-routes`, `auth-utils`, `delivery`, `session`, `session-fence`, `session-fence-recovery`, `socket`, `socket-runtime-origins`, `gateway-socket`, `gateway-session`, `matchmaking-concurrency`, `http-errors`, `config`, `step151`, `step152`, `step153`, `step155`) | `189` tests: `189` pass, `0` fail, `0` cancelled, `0` skipped, `0` todo | `34595.1907 ms` / Exit `0` |
| **Full Backend Suite** | `npm --prefix backend test` (`node --test tests/*.test.js`) | `952` tests: `952` pass, `0` fail, `0` cancelled, `0` skipped, `0` todo | `51342.1508 ms` / Exit `0` |
| **Full Frontend Unit Suite** | `npm --prefix frontend test` (`node --test tests/*.test.js`) | `146` tests: `146` pass, `0` fail, `0` cancelled, `0` skipped, `0` todo | `33637.5401 ms` / Exit `0` |
| **Full Frontend E2E Suite** | `npm --prefix frontend run test:e2e` (`playwright test`, 1 worker) | `66` tests: `66` passed, `0` failed, `0` skipped | `5.4m` (`5m24s` task wall) / Exit `0` |
| **Working Tree Integrity** | `git diff --check` & `git status --short` vs pre-audit baseline | `BASELINE_DIFF_COUNT=0` (`CURRENT_STATUS_COUNT=181`) | `DIFF_CHECK_EXIT=0` |

---

## 11. Remaining External & Infrastructure Blockers

Consistent with Phase A infrastructure audits and Step 1.56 offline boundaries, live deployment remains blocked on external provider verification outside offline unit/E2E simulation:
1. **TiDB Cloud Starter Concurrency & Locking:** Actual `SELECT ... FOR UPDATE` row-locking, `ER_DUP_ENTRY` collision semantics, write-conflict errnos, and connection-pool/TLS behavior have not been verified against a live non-disposable TiDB Cloud cluster.
2. **Resend Live Delivery & Timing Characteristics:** Live API TLS delivery, DKIM/SPF/DMARC institutional acceptance, bounce handling, and production HTTPS round-trip variance remain untested.
3. **Reverse-Proxy Header Normalization & `TRUST_PROXY`:** Real proxy behavior (Cloudflare / Render / Fly edge header merging vs forwarding, exact trusted proxy hop count, real client IP extraction for OTP rate limits) requires live staging validation.
4. **WebRTC & Single-Instance Infrastructure:** Cross-NAT ICE/TURN relay infrastructure and single-instance deployment guarantees (for process-local matchmaking state if matchmaking is later enabled) remain external infrastructure prerequisites.

---

## 12. Final Decision

**`STEP1.56_SECURITY_AUDIT_PASS_WITH_BLOCKERS`**

Step 1.55's authentication and Socket.IO/Engine.IO remediations successfully resolve **F-54-01**, **F-54-02**, and **F-54-04** for offline execution with zero `P0`/`P1`/`P2` vulnerabilities, full regression parity across backend (`952/952`), frontend unit (`146/146`), and Playwright E2E (`66/66`) suites, and zero side effects on the working tree. Two `P3` Low hardening items (**F-56-01**, **F-56-02**), the architectural timing-channel caveat (**F-54-03**), and live TiDB/Resend/proxy/infrastructure blockers remain for subsequent targeted hardening and staging validation before production launch.
