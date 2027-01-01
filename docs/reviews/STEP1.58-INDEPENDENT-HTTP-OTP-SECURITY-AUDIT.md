# Step 1.58 — Independent HTTP Header & OTP Transaction Security Audit

## 1. Executive Summary

An independent, strictly read-only security audit was conducted on the Step 1.57 remediation (`docs/reviews/STEP1.57-TARGETED-SECURITY-REMEDIATION-REPORT.md`), examining raw HTTP header parsing, Express CORS and middleware ordering, Engine.IO polling/WebSocket transport protections, the `txPhase` duplicate-key state machine in `POST /api/auth/request-otp`, account-enumeration parity, and full offline regression results.

- **Findings Classification:** Zero **P0** (Critical), Zero **P1** (High), Zero **P2** (Moderate). Two **P3** (Informational / hardening notes: standalone `createSafetyRouter` JSON-before-origin ordering and Engine.IO single-header disallowed-Origin polling `sid` compatibility), plus tracked synchronous-mail timing caveat (`F-54-03`).
- **Verification Results (Post-Step-1.57):** All suites executed cleanly (`192/192` Step 1.51–1.57 & auth/Socket.IO tests, `955/955` backend tests, `146/146` frontend unit tests, `66/66` Playwright E2E tests), independent in-memory TCP and OTP fault probes confirmed all invariants, and the pre-audit working tree remained completely unmodified (`BASELINE_DIFF_COUNT=0`, `DIFF_CHECK_EXIT=0`).
- **Final Decision:** `STEP1.58_SECURITY_AUDIT_PASS_WITH_BLOCKERS` (offline code verified with zero P0–P2 vulnerabilities; live external TiDB, Resend, reverse-proxy, and TURN validations remain open staging blockers).

---

## 2. Source-Level Execution-Path Analysis

### 2.1 HTTP Express Stack (`server.js` -> `server-lifecycle.js` -> `matchmaking/runtime.js`)
Inspecting actual server startup paths confirms both `MATCHMAKING_ENABLED=false` (disabled) and `MATCHMAKING_ENABLED=true` (enabled) instantiate `buildExpressApp` cleanly via `createServerLifecycle` -> `createMatchmakingRuntime`:
1. `app.disable('x-powered-by')`
2. Conditional `app.set('trust proxy', trustProxyHops)` when `nodeEnv === 'production' && trustProxyHops > 0`
3. `app.use(helmet())`
4. Pre-CORS guard: `if (hasMalformedSecurityHeaders(req)) return res.status(403).json({ error: 'Forbidden origin' });`
5. `app.use(cors({ origin(origin, callback) { ... parseStrictOrigin(origin) && webOrigins.includes(parsedOrigin) ... }, credentials: true }))`
6. Mutating CSRF/Origin guard: `if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && hasUntrustedHttpOrigin(req, webOrigins, { rejectFormContentType: /^\/api(?:\/|$)/i.test(req.path || '') })) return res.status(403).json({ error: 'Forbidden origin' });`
7. `/api/ready` (zero-DB readiness probe)
8. `express.json({ limit: '16kb', type: 'application/json' })` and `cookieParser()`
9. Optional `/api` rate limiter
10. `/api/health`, draining `503` guard, `/api/auth`, `/api/profile`, conditional `/api/admin/safety`, `404`, `apiErrorHandler`

All HTTP routes sit strictly behind steps 4–6; no alternate HTTP route bypasses header validation or CORS controls before JSON parsing.

### 2.2 Raw Header Normalization (`backend/src/http-errors.js`)
- `collectRawSecurityHeaders(req)` scans `req.rawHeaders` case-insensitively across `origin`, `sec-fetch-site`, `sec-fetch-mode`, `sec-fetch-dest`, `sec-fetch-user`, `referer`, and `content-type`. It fails closed on malformed `rawHeaders`, padded header names (`'Origin '`), duplicates of any of those 7 singleton headers, or CTL/tab/non-ASCII whitespace (`HAS_CONTROL_OR_NON_ASCII_WS`, `\t`), while ignoring benign multi-value headers (`Via`, `X-Forwarded-For`, `Accept`).
- `readSingleHeader` compares `rawHeaders` against `req.headers` (`rawVal.trim() !== headerVal.trim()` fails closed) so checked and consumed header values cannot diverge.
- `parseStrictOrigin` rejects `'null'`, commas, `@`, whitespace, control chars, non-`http(s)` protocols, userinfo, and any string where `new URL(rawValue).origin !== rawValue` (blocking `:443`, `/`, paths, queries, `#frag`, uppercase scheme).
- `parseStrictRefererOrigin` rejects whitespace, control chars, non-`http(s)` schemes, authority `@`, and `,https://`/`,//` multi-URL strings; `hasUntrustedHttpOrigin` further rejects any case where both `Origin` and `Referer` are present and `refOrigin !== originOrigin`.
- `parseContentTypeEssence` scans quote state character-by-character, rejecting any unquoted comma, unclosed quote, malformed media type token, or invalid parameter before comparing against `SIMPLE_FORM_MEDIA_TYPES` / `POLLING_DISALLOWED_MEDIA_TYPES`.

### 2.3 Socket.IO & Engine.IO Stack (`backend/src/socket.js`)
- `io.engine.use` runs before Engine.IO transport/CORS handling: checks `hasMalformedSecurityHeaders(req)` -> checks `parseStrictOrigin` + `hasUntrustedHttpOrigin(req, origins)` when `!hasOrigin || originAllowed` -> pins existing `req._query.sid` to `client.request.headers.origin` (`rawOrigin !== clientOrigin`) and enforces `hasDisallowedPollingContentType(req)` on `POST`.
- `io.use` checks `isDraining()` and re-checks `hasUntrustedHttpOrigin(socket.request, origins)` prior to `sessions.beginSocket` / `sessions.sessionFromToken(token)`.

---

## 3. Raw HTTP Adversarial Test Results

Executed independently in memory (`node --input-type=module -e`, zero file edits) across both disabled (`dis`) and enabled (`en`) runtimes with `webOrigins: ['https://app.chatzy.test', 'https://admin.chatzy.test']`:

| Probe Vector | Disabled Runtime | Enabled Runtime | Verification Outcome |
| :--- | :--- | :--- | :--- |
| `OPTIONS /api/auth/logout` (valid single `Origin`) | `204 No Content`, ACAO: `true` | `204 No Content`, ACAO: `true` | Legitimate CORS preflight preserved |
| `OPTIONS /api/auth/logout` (`Origin` duplicated) | `403 Forbidden`, ACAO: `false` | `403 Forbidden`, ACAO: `false` | Pre-CORS blocked before reflection |
| `OPTIONS /api/auth/logout` (`Origin: https://evil.example`) | `403 Forbidden` | `403 Forbidden` | Rejected cleanly |
| `POST /api/auth/logout` (mixed-case duplicate `Referer` / `REFERER`) | `403 Forbidden` | `403 Forbidden` | Case-insensitive `rawHeaders` caught |
| `POST /api/auth/logout` (mixed-case duplicate `Content-Type` / `CONTENT-TYPE`) | `403 Forbidden` | `403 Forbidden` | Case-insensitive `rawHeaders` caught |
| `POST /api/auth/logout` (duplicate `Sec-Fetch-Dest` / `Sec-Fetch-User`) | `403 Forbidden` | `403 Forbidden` | Fetch Metadata duplicate caught |
| `POST /api/auth/logout` (`Origin: https://app.chatzy.test:443`) | `403 Forbidden` | `403 Forbidden` | Non-canonical port rejected |
| `POST /api/auth/logout` (`Origin: https://app.chatzy.test#frag`) | `403 Forbidden` | `403 Forbidden` | Complete-input Origin validated |
| `GET /api/ready` (`Referer: https://google.com/search?q=a,b`, no `Origin`) | `200 OK` | `200 OK` | Benign external GET preserved |

Existing unit/TCP vectors verified in `step157-security-remediation.test.js` additionally confirmed rejection of duplicate `Origin`, comma-joined `Origin`, whitespace/CTL chars, conflicting allowlisted `Origin` + `Referer`, and compatibility with duplicate `Via`/`X-Forwarded-For` and bare non-browser HTTP/WS requests.

---

## 4. CORS and Runtime Configuration Comparison

Comparing `disabled` vs `enabled` configurations in `backend/src/matchmaking/runtime.js`:
- **Pre-CORS & CORS Parity:** Identical `buildExpressApp` factory enforces `hasMalformedSecurityHeaders` -> `cors()` -> `hasUntrustedHttpOrigin` regardless of `enabled`.
- **Disabled vs Enabled Socket.IO:** Both call the exact same `attachSocketServer` with `origins: [...webOrigins]` and `isDraining: () => draining`, differing only in `gateway` (`null` when disabled vs `SocketGateway` when enabled) and `sessions` (`phase0Sessions` vs `sessionRuntime`).
- **Router Consistency:** `createAuthRouter`, `createProfileRouter`, and `createSafetyRouter` receive normalized `[...normalizedDomains]` / `[...webOrigins]` when wired in `runtime.js`; `createSafetyRouter` also enforces `hasUntrustedHttpOrigin` internally.

---

## 5. Engine.IO Transport Findings

Adversarial transport and handshake checks across disabled (`dis`) and enabled (`en`) runtimes:
- **Polling `POST` with mixed-case disallowed type (`APPLICATION/X-WWW-FORM-URLENCODED`):** `403 Forbidden` on both runtimes.
- **Polling `POST` on active `sid` with swapped allowlisted `Origin` (`https://admin.chatzy.test` on `https://app.chatzy.test` `sid`):** `403 Forbidden` on both runtimes.
- **Polling-to-WebSocket `Upgrade` on existing `sid` with swapped `Origin`:** `400 Bad Request` abort on both runtimes.
- **WebSocket `Upgrade` with mixed-case duplicate `Sec-Fetch-Site` / `sec-fetch-site`:** `400 Bad Request` abort on both runtimes.
- **Matching Polling-to-WebSocket `Upgrade` (`Origin: https://app.chatzy.test`, valid cookie):** `101 Switching Protocols`; closing transport left `clientsAfterClose === 0`.
- **Zero-DB Rejection & Cleanup Probe (Probe C on enabled runtime):** Attempting WebSocket connections with `Origin: https://evil.example` (`'Forbidden origin'`), `Origin` + evil `Referer` (`'websocket error'`), and missing `Origin` + `Sec-Fetch-Site: cross-site` (`'websocket error'`) produced `qDelta === 0` (zero DB queries) and `clientsLeft === 0`.

---

## 6. OTP Transaction Phase Analysis (`backend/src/auth-routes.js`)

Direct source inspection of `/request-otp` (`lines 80-166`) and independent OTP fault probes verified every invariant:
- **Phase Assignments:** Exact sequential transitions inside per-request `async (req, res, next)` closure:
  `txPhase = 'begin'` -> `'select-otp'` -> (cooldown `429` / max-window `429` / unconfigured-signin `503` rollback exits) -> `'select-user'` (`isSignIn` only) -> `'update-otp'` OR `'insert-otp'` -> `'commit'` -> `committed = true`.
- **State Isolation (`D.3`):** Reusing the same mounted router cleanly reset per-request `txPhase`: `insert-otp` dup (`429`) immediately followed by `select-user` dup (`500`) and `commit` dup (`500`).
- **Rollback Error Safety (`D.8`):**
  - If `insert-otp` fails (`ER_DUP_ENTRY`) and `conn.rollback()` also throws, `.catch(() => {})` prevents masking and returns `429` cleanly without emailing or releasing twice.
  - If `conn.rollback()` throws during the early cooldown `429` branch (`line 101`), the outer `catch` transitions execution to `next(error)` -> `500 { error: 'Internal server error' }`, never falsely returning `200` or `429`.
- **Connection & Response Integrity (`D.6`, `D.7`):** `conn.release()` executes strictly once in `finally` (`stats.acq === stats.rel`, zero `DOUBLE_RELEASE` throws across all success/error/rollback-failure paths); `res.*` cannot fire twice before `catch`/`next`.

---

## 7. Account-Enumeration Assessment

- **Neutral External Parity:** Independent probe verified identical `HTTP 200` and exact body `{"message":"If an eligible verified account exists for this email, a sign-in code has been sent."}` across `suspended@college.test` (inactive), `unknown@college.test`, and `active@college.test`, with verification email dispatched only for `active@college.test`.
- **Zero Synthetic Delays:** Confirmed zero `setTimeout`/sleep padding in `backend/src/auth-routes.js`.
- **Tracked Timing Limitation (`F-54-03`):** Synchronous `await sendVerificationEmail` still produces an external network latency gap between mail-sending paths (`active` eligible / new signup) and local sentinel/cooldown paths, mitigated only in request volume via rate limits and persistent OTP cooldowns.

---

## 8. Regression Test Counts and Exit Codes

All offline verification suites ran cleanly against the unmodified Step 1.57 tree:

| Check / Suite | Scope / Command | Exact Counts | Duration / Exit Code |
| :--- | :--- | :--- | :--- |
| **Step 1.51–1.57 & Focused Security (18 files)** | `node --test` (`auth-routes`, `auth-utils`, `delivery`, `session*`, `socket*`, `gateway-*`, `matchmaking-concurrency`, `http-errors`, `config`, `step151–157`) | `192` tests: `192` pass, `0` fail, `0` cancelled, `0` skipped, `0` todo | `34372.6717 ms` / Exit `0` |
| **Full Backend Suite** | `npm --prefix backend test` (`node --test tests/*.test.js`) | `955` tests: `955` pass, `0` fail, `0` cancelled, `0` skipped, `0` todo | `48949.5703 ms` / Exit `0` |
| **Full Frontend Unit Suite** | `npm --prefix frontend test` (`node --test tests/*.test.js`) | `146` tests: `146` pass, `0` fail, `0` cancelled, `0` skipped, `0` todo | `33755.8341 ms` / Exit `0` |
| **Full Playwright E2E Suite** | `npm --prefix frontend run test:e2e` (`playwright test`, 1 worker) | `66` tests: `66` passed, `0` failed, `0` skipped | `5.2m` (`5m12s` wall) / Exit `0` |

---

## 9. Findings Classified (P0 / P1 / P2 / P3)

- **P0 (Critical):** None (`0`).
- **P1 (High):** None (`0`).
- **P2 (Moderate):** None (`0`).
- **P3 (Low / Informational Observations):**
  1. **`O-58-01` (P3 / Info — Standalone `createSafetyRouter` JSON ordering):** In `backend/src/safety/routes.js`, `express.json({ limit: '2kb' })` precedes the router's internal `hasUntrustedHttpOrigin` middleware. Production `runtime.js` mounts `safetyRouter` after `buildExpressApp`'s pre-body-parser security guards, so production routes remain protected pre-parse; direct standalone callers are slightly looser on JSON body parse ordering.
  2. **`O-58-02` (P3 / Info — Single disallowed-Origin polling `GET` handshake `sid` allocation):** In `backend/src/socket.js`, single syntactically valid non-allowlisted `Origin` polling `GET` requests bypass `io.engine.use` intentionally (preserved for `tests/socket.test.js` packet `'Forbidden origin'` contract) and are stopped in `io.use` with `0` DB queries and no `Access-Control-Allow-Origin` header.
  3. **`F-54-03` (Tracked — Synchronous Email RTT Differential):** Remains mitigated at rate/cooldown layer; requires async worker mail dispatch for strict constant-time parity.

---

## 10. External Limitations

Offline verification does not validate external production infrastructure prerequisites:
1. Live TiDB Cloud Starter `FOR UPDATE` lock contention, write-conflict errnos, and `ER_DUP_ENTRY` collision behavior.
2. Live Resend API TLS delivery, DKIM/SPF/DMARC acceptance, and real network latency distribution.
3. Staging reverse-proxy `Origin`/`Referer`/`Content-Type` header normalization/stripping and `TRUST_PROXY_HOPS` accuracy.
4. Cross-NAT WebRTC TURN infrastructure and single-instance deployment enforcement if matchmaking is enabled.

---

## 11. Working Tree Integrity

- Captured `git status --short` baseline before probes/tests (`184` pre-existing entries) and ran `git diff --check` (`BASELINE_DIFF_CHECK_EXIT=0`).
- Re-verified after all probes and test suites completed:
  - `DIFF_CHECK_EXIT=0`
  - `BASELINE_DIFF_COUNT=0` (`CURRENT_STATUS_COUNT=184`)
- Zero project source files, tests, configs, or schemas were modified during Step 1.58 prior to creating this report.

---

## 12. Final Decision

**`STEP1.58_SECURITY_AUDIT_PASS_WITH_BLOCKERS`**

Step 1.57's HTTP security-header validation and OTP transaction-phase classification remediate `F-56-01` and `F-56-02` with zero P0–P2 vulnerabilities, complete offline test parity, and intact infrastructure boundaries. Staging/production readiness remains gated on live TiDB, Resend, reverse-proxy, and TURN validations.
