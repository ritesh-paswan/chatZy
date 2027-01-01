# Step 1.57 — Targeted HTTP Header & OTP Concurrency Error Remediation Report

## 1. Executive Summary

Both Low (`P3`) findings from Step 1.56 (`docs/reviews/STEP1.56-INDEPENDENT-AUTHENTICATION-REGRESSION-AUDIT.md`) — **F-56-01** (duplicate/ambiguous HTTP security header and parser edge cases) and **F-56-02** (overly broad transaction-wide `ER_DUP_ENTRY` -> `429` catch scope in `POST /api/auth/request-otp`) — have been remediated and verified through targeted adversarial unit/TCP tests and full offline regression suites.

- **Phase A (`F-56-01`):** Closed duplicate header smuggling across `Origin`, `Referer`, `Content-Type`, and `Sec-Fetch-*` via `req.rawHeaders`, strict complete-input `Origin` validation, strict `Referer` multi-URL/whitespace/Origin-conflict validation, and strict unquoted-comma/parameter `Content-Type` parsing across Express CORS, API CSRF checks, Engine.IO polling `POST`, and WebSocket upgrades, while preserving multi-value proxy headers (`Via`, `X-Forwarded-For`) and non-browser API compatibility.
- **Phase B (`F-56-02`):** Scoped duplicate-key `HTTP 429` mapping in `POST /api/auth/request-otp` to an explicit `txPhase === 'insert-otp'` phase around the initial `INSERT INTO verification_otps` statement only, keeping `ER_DUP_ENTRY` errors from `select-otp`, `select-user`, `update-otp`, and `commit` fail-closed as `HTTP 500` with rollback and connection release.
- **Decision:** `STEP1.57_REMEDIATION_VERIFIED`

---

## 2. F-56-01 Root Cause and Correction

### Root Cause
1. Node.js collapses repeated `Referer` and `Content-Type` headers inside `IncomingMessage.headers` by retaining only the **first** value and discarding duplicates that remain visible in `IncomingMessage.rawHeaders`.
2. `new URL('https://app.chatzy.test/, https://evil.example/').origin` accepted comma-joined/trailing URL strings based on the leading URL, and `Origin` was checked against allowlists without enforcing full serialized origin structure everywhere pre-CORS.
3. Regex prefix anchors on `SIMPLE_FORM_CONTENT_TYPE` and `POLLING_DISALLOWED_FORM_TYPE` missed comma-joined multi-media headers (e.g. `application/x-www-form-urlencoded, application/json` and `text/plain, application/x-www-form-urlencoded`).
4. Express CORS (`cors()`) ran on `GET`/`OPTIONS` before strict duplicate-security-header detection, allowing a duplicate `Origin` pair (`Origin: <trusted>\r\nOrigin: <evil>`) to be checked only via Node's normalized header representation unless pre-screened via `req.rawHeaders`.

### Correction
- **`backend/src/http-errors.js`:**
  - Added `collectRawSecurityHeaders(req)` to inspect `req.rawHeaders` case-insensitively exclusively for the security-sensitive singleton headers (`origin`, `sec-fetch-site`, `sec-fetch-mode`, `sec-fetch-dest`, `sec-fetch-user`, `referer`, `content-type`), rejecting malformed `rawHeaders`, space-padded security header names, control/CR/LF/NUL/tab/non-ASCII whitespace characters, and duplicate occurrences — without blocking legitimate duplicate multi-value proxy/negotiation headers (`Via`, `X-Forwarded-For`, `Accept`).
  - Added `parseStrictOrigin(rawValue)` enforcing full-input RFC 6454 serialized `http:`/`https:` origin matching (`parsed.origin === rawValue`) and rejecting commas, `@`, paths, queries, fragments, ports not matching canonical origin, whitespace, and control characters.
  - Added `parseStrictRefererOrigin(rawValue)` rejecting whitespace, control chars, non-`http(s)` schemes, userinfo `@`, and comma-joined multi-URL patterns (`MULTI_URL_REFERER_PATTERN`), plus enforcing Origin/Referer equality (`origin.present && refOrigin !== originOrigin`) so conflicting allowlisted origins fail closed.
  - Added `parseContentTypeEssence(rawValue)` enforcing single RFC media-type token syntax (`type/subtype`), valid quoted/token parameters, and explicit rejection of any unquoted commas or unclosed quotes.
  - Exported `hasMalformedSecurityHeaders(req)` and `hasDisallowedPollingContentType(req)` alongside updated `hasUntrustedHttpOrigin(req, webOrigins, { rejectFormContentType })`.
- **`backend/src/socket.js`:**
  - Updated `io.engine.use` to reject `hasMalformedSecurityHeaders(req)` before session lookup/transport handling, parse strict `Origin` via `parseStrictOrigin`, and reject polling `POST` packets matching `hasDisallowedPollingContentType(req)`.
- **`backend/src/matchmaking/runtime.js`:**
  - Added pre-CORS middleware rejecting `hasMalformedSecurityHeaders(req)` with `403 { error: 'Forbidden origin' }` and tightened the `cors()` callback to require `parseStrictOrigin(origin)` before allowlist matching.

---

## 3. F-56-02 Root Cause and Correction

### Root Cause
In `backend/src/auth-routes.js`, `POST /api/auth/request-otp` tracked only `hadPriorRow = rows.length > 0` and evaluated `!hadPriorRow && (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062)` in the outer transaction `catch` block covering `SELECT ... FOR UPDATE`, `SELECT ... FROM users`, `INSERT`, and `conn.commit()`. An unexpected `ER_DUP_ENTRY` (`errno 1062`) anywhere else in that transaction while no OTP row existed would be misclassified as `HTTP 429`.

### Correction
- **`backend/src/auth-routes.js`:**
  - Replaced `hadPriorRow` ambiguity with an explicit transaction phase indicator `txPhase` updated at each step (`'begin'`, `'select-otp'`, `'select-user'`, `'update-otp'`, `'insert-otp'`, `'commit'`).
  - Narrowed the `429` catch condition to `if (txPhase === 'insert-otp' && (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062))`.
  - Duplicate-key errors in `select-otp`, `select-user`, `update-otp`, or `commit` (as well as non-duplicate-key errors during `insert-otp`) roll back safely (`if (!committed) await conn.rollback().catch(() => {})`), forward via `next(error)` (`500`), and always release the connection cleanly in `finally { conn.release(); }`.
  - Preserved neutral sign-in responses (`OTP_SIGNIN_RESPONSE`), cooldown parity across registered/unknown/registration flows, single-email concurrency guarantees, and transient commit retry recovery.

---

## 4. Adversarial Test Results

Executed offline in [backend/tests/step157-security-remediation.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step157-security-remediation.test.js) (`3` tests, `3` pass, `0` fail, `808.0556 ms` standalone, exit `0`):

1. **`Step 1.57 F-56-01: strict Origin, Referer, Content-Type, Fetch Metadata, and rawHeaders unit validation`:**
   - Verified `parseStrictOrigin` rejects paths, trailing slashes, queries, fragments, default ports (`:443`), uppercase schemes, userinfo, whitespace, tabs, control chars, commas, and `null`.
   - Verified duplicate `Origin`, `Referer`, `Content-Type`, `Sec-Fetch-Site`, `Sec-Fetch-Mode`, malformed/odd `rawHeaders`, padded names, and CTL-tainted headers fail closed while benign duplicate `Via` / `X-Forwarded-For` pass.
   - Verified conflicting allowlisted `Origin` + `Referer`, comma-joined/CTL `Referer`, and comma-joined/malformed `Content-Type` (`API` and polling `POST`) reject while valid query commas (`?tags=a,b`), `application/json; charset=utf-8`, polling `text/plain;charset=UTF-8`, and bare non-browser requests remain accepted.
2. **`Step 1.57 F-56-01: real TCP duplicate/ambiguous header smuggling blocked on HTTP, CORS, polling POST, and WebSocket upgrades`:**
   - Ran raw TCP sockets across both `enabled: false` and `enabled: true` runtimes: blocked duplicate `Referer` (both orders -> `403`), duplicate & comma-joined `Content-Type` (`POST /api/auth/logout` -> `403`), duplicate & comma-joined `Origin` (`GET /api/auth/me` -> `403` without `Access-Control-Allow-Origin`, polling `GET` -> `403`, WebSocket `Upgrade` -> `400`), missing `Origin` + `Sec-Fetch-Site: cross-site` WS upgrade (`400`), conflicting allowlisted `Origin` + `Referer` (`403` on HTTP/polling, `400` on WS upgrade), and polling `POST` with duplicate/comma/malformed `Content-Type` (`403`) — while preserving valid polling `POST` with duplicate `X-Forwarded-For`, bare non-browser WebSocket, and bare `POST /api/auth/logout` (`200`).
3. **`Step 1.57 F-56-02: only initial verification_otps INSERT ER_DUP_ENTRY maps to 429; all other phases fail closed 500 with rollback and release`:**
   - Injected `{ code: 'ER_DUP_ENTRY', errno: 1062 }` independently at `select-user` (`500`), `select-otp` (`500`), `update-otp` (`500`, preserving existing row), `insert-otp` (`429` for both `code` and `errno` variants across registered `signin`, unknown `signin`, and `register`; non-duplicate `ER_LOCK_DEADLOCK` at `insert-otp` -> `500`), and `commit` (`500` -> clean rollback, empty `otps`, subsequent retry -> `200`).
   - Verified rollback, connection release symmetry (`releases === acquisitions`), `<= 1` OTP email dispatched across concurrent initial races with registered vs unknown parity, and untouched `DatabaseAdmission` / pool limits.

---

## 5. Regression Test Results

All checks ran cleanly after the final code edit:

| Suite / Check | Scope / Command | Exact Counts | Duration / Exit Code |
| :--- | :--- | :--- | :--- |
| **Step 1.57 Standalone** | `node --test backend/tests/step157-security-remediation.test.js` | `3` tests: `3` pass, `0` fail, `0` skipped | `808.0556 ms` / Exit `0` |
| **Focused Security & Auth (18 files)** | `step151`, `step152`, `step153`, `step155`, `step157`, `auth-routes`, `auth-utils`, `delivery`, `session*`, `socket*`, `gateway-*`, `matchmaking-concurrency`, `http-errors`, `config` | `192` tests: `192` pass, `0` fail, `0` cancelled, `0` skipped, `0` todo | `34303.3768 ms` / Exit `0` |
| **Full Backend Suite (Initial)** | `npm --prefix backend test` | `955` tests: `954` pass, `1` fail (`tests/deploy-fly-single.test.js:1193` Scenario 3 at line `1297` `ENOENT` due to `300 ms` child-IPC timing race under parallel load; standalone passed `8/8` in `3523.1626 ms`) | `35142.0925 ms` / Exit `1` |
| **Full Backend Suite (Clean Rerun)** | `npm --prefix backend test` | `955` tests: `955` pass, `0` fail, `0` cancelled, `0` skipped, `0` todo | `35161.9741 ms` / Exit `0` |
| **Full Frontend Unit Suite** | `npm --prefix frontend test` | `146` tests: `146` pass, `0` fail, `0` cancelled, `0` skipped, `0` todo | `33189.0245 ms` / Exit `0` |
| **Full Frontend E2E Suite** | `npm --prefix frontend run test:e2e` (`playwright test`, 1 worker) | `66` tests: `66` passed, `0` failed, `0` skipped | `5.0m` / Exit `0` |
| **Diff Whitespace / Conflict Check** | `git diff --check` | Clean | Exit `0` |

---

## 6. Files Changed

Modified in Step 1.57:
- `backend/src/http-errors.js`
- `backend/src/socket.js`
- `backend/src/matchmaking/runtime.js`
- `backend/src/auth-routes.js`

Created in Step 1.57:
- `backend/tests/step157-security-remediation.test.js`
- `docs/reviews/STEP1.57-TARGETED-SECURITY-REMEDIATION-REPORT.md`

---

## 7. Remaining Limitations

- **Offline / Mocked DB & Mail Only:** Mock connection pools enforce JS-level serialization; actual TiDB Cloud Starter `FOR UPDATE` row-locking, `ER_DUP_ENTRY` collision codes under multi-writer load, and non-gap-locking contention still require live staging validation.
- **Timing Channel (`F-54-03`):** Rate limits and cooldowns restrict brute-force volume, while synchronous `await sendVerificationEmail` HTTPS calls continue to exhibit an external RTT difference unless decoupled to an async mail worker.
- **Edge Proxy Normalization (`TRUST_PROXY`):** Live Cloudflare/Render/Fly proxy forwarding and header merging/stripping behavior should be verified during staging deployment.
- **WebRTC Cross-NAT & Single-Instance State:** Cross-network STUN/TURN infrastructure and strict single-instance backend topology remain external deployment prerequisites if matchmaking is enabled later.

---

## 8. Infrastructure & Protected Settings Confirmation

- **Database Admission & Pool Untouched:** `backend/src/db-admission.js` and `backend/src/db.js` have zero modifications; `step157-security-remediation.test.js` verified `DatabaseAdmission` lanes (`authentication: 2/32/250`, `foreground: 2/32/250`, `background: 2/16/250`, `critical-interactive: 1/32/1000`, `critical-maintenance: 1/32/1000`), `connectionTimeoutMs === 3000`, `pool.config.connectionLimit === 8`, and `config.matchmaking.enabled === false`.
- **No External Operations Executed:** Zero `.env`/secret access, zero live DB/migration/Resend/cloud/DNS/Git commit/push actions performed.
- **Product Model Preserved:** Ephemeral 1:1 conversation model only; zero persistent DMs, chat history, or prior-partner lists introduced.

**Final Decision:** `STEP1.57_REMEDIATION_VERIFIED`
