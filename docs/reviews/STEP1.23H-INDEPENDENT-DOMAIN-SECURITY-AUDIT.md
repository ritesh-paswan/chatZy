# Step 1.23H — Independent Domain Architecture and Security Audit

**Date:** 2026-12-24  
**Branch:** `feature/phase1-step1.6`  
**Audit Method:** Adversarial, read-only verification of [STEP1.23G](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md), [STEP1.23G1](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G1-FREE-DOMAIN-FEASIBILITY-REPORT.md), and [STEP1.23G2](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G2-DOMAIN-EMAIL-ARCHITECTURE-PLAN.md) against actual repository code, tests, RFC standards, and provider docs.  
**Restrictions Honored:** Read-only only. Zero domains registered, DNS/NS records modified, cloud resources touched, emails sent, DB connections opened, source/config/`.env` files altered, payments entered, or Git commits/pushes made.  

**Final Decision:** **`STEP1.23H_AUDIT_PASS_WITH_BLOCKERS`**

> **Independent Audit Verdict Summary:**  
> The Step 1.23G.2 architecture (`app.<candidate-domain>` on Cloudflare Pages + `api.<candidate-domain>` DNS-only on Render + host-only `HttpOnly; Secure; SameSite=Lax` cookies + Resend verified sender) is **cryptographically and architecturally sound (`PASS` at design level)**, requiring **zero weakening of security controls**.  
> However, this audit surfaces **seven specific plan/implementation refinements (`AUD-H1`–`AUD-H7`)** (DNSSEC mismatch handling, `AAAA` precision, premature-verification negative caching, RFC 7208 single-SPF & DMARC alignment guardrails, Safari ITP / CNAME cookie-lifetime parity, silent missing-email-env boot risk, and offline test-edge boundaries) alongside **five mandatory live-provider / runtime blockers (`B-01`–`B-05`)** that must pass before opening staging to external testers.

---

## Audit 1 — DNS Correctness

### 1.1 Independent Verification of Requirements
1. **`.pp.ua` Delegation & Registrar Requirements (`PASS WITH GUARDRAILS`):**
   - Verified via NIC.UA / `.pp.ua` docs: domains require SMS or Telegram (`@ppuabot`) DRS activation within **5 days** (dropped unactivated domains still count against the `3`-domain / 30-day phone quota). Supports updating upstream `NS` records to external providers (Cloudflare Free DNS default, or Hurricane Electric `dns.he.net`). Third-party registrars may levy processing fees, so direct `$0` `.pp.ua` registration (NIC.UA eligible path) must be confirmed before ordering.
2. **Cloudflare Pages & Render Custom-Domain DNS (`PASS WITH REFINEMENT AUD-H2/H3`):**
   - Pages custom subdomain `app.<candidate-domain> -> <pages-project>.pages.dev` works cleanly via Cloudflare Free DNS (in-zone `CNAME`) OR external DNS `CNAME` + DCV validation `TXT` (`_cf-custom-hostname` / `_acme-challenge`, DNS-only).
   - Render custom domain `api.<candidate-domain> -> <render-service>.onrender.com` requires **Grey Cloud (DNS-Only)** initially so Render's TLS-ALPN/HTTP validation reaches Render's ingress directly, and **requires absence of `AAAA` records on `api.<candidate-domain>`** (and `@` if `@` ever targets Render), because Render is IPv4-only.
   - **Audit Refinement `AUD-H2` (`AAAA` Scope):** [STEP1.23G2](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G2-DOMAIN-EMAIL-ARCHITECTURE-PLAN.md) listed `AAAA` removal across `@, app, api`. In fact, Cloudflare Pages supports IPv6 (`AAAA`) natively on `app`; eliminating `AAAA` is strictly required on `api.<candidate-domain>` (plus `@` only if `@` points to Render).
3. **DNSSEC, Propagation & Negative-Caching Race (`Audit Finding AUD-H1` & `AUD-H3`):**
   - **`AUD-H1` (DNSSEC Chain Mismatch Risk):** If `NIC.UA` publishes upstream `DS` records that do not match Cloudflare/external `DNSKEY`s (or vice versa), recursive resolvers return **`SERVFAIL`**, breaking site access, TLS validation, and email verification simultaneously. **Plan rule:** keep DNSSEC disabled on **both** NIC.UA and Cloudflare initially until full NS delegation stabilizes.
   - **`AUD-H3` (TTL & Premature Verification Caching):** Registry `NS` updates at `.pp.ua` inherit parent-zone TTLs (propagation takes minutes to hours). Triggering "Verify" in Cloudflare Pages, Render, or Resend before `dig`/public DoH resolvers reflect new `NS`/`CNAME`/`TXT`/`MX` records causes negative caching (`NXDOMAIN`) up to the zone `SOA` minimum TTL. **Plan rule:** set low authoritative TTLs (`300s` / Cloudflare `Auto` unproxied) and verify global resolver propagation *before* running provider verification clicks.
4. **Resend DNS Records, Proxy Rules & RFC 7208 SPF Integrity (`Audit Finding AUD-H4`):**
   - **Mandatory DNS-Only (Never Proxied) Records:** `api` `CNAME`, all Resend `DKIM` (`TXT`), `SPF` (`TXT`), Return-Path (`MX`), `_dmarc` (`TXT`), optional Resend tracking `CNAME`, and any external Pages DCV/ACME `TXT` records **must remain DNS-only (Grey Cloud)**.
   - **`AUD-H4` (RFC 7208 Duplicate SPF `PermError` & DMARC Alignment Mode):**
     - RFC 7208 (Sections 3 & 4.5) strictly forbids publishing two or more `v=spf1` `TXT` records on the same owner name; doing so (e.g., forgetting a registrar default SPF record while adding Resend's) produces an immediate **`PermError`**, breaking SPF validation (exceeding `10` DNS lookups also causes `PermError`).
     - If sending `EMAIL_FROM` from `@<candidate-domain>` while placing Resend `MX`/`SPF` on `send.<candidate-domain>`, `_dmarc.<candidate-domain>` **must keep default Relaxed alignment** (`aspf=r`, `adkim=r`) — setting Strict (`aspf=s`) would cause DMARC SPF alignment failure (`send.<candidate-domain>` != `<candidate-domain>`). Furthermore, if root `@` never sends mail itself, publishing `v=spf1 -all` at `@` (separate owner name from `send`) later prevents root apex SPF spoofing without conflicting with `send.<candidate-domain>`.

### 1.2 Records Requiring Provider-Generated Values (Must Never Be Invented)
Every value below is uniquely issued by the provider dashboard during setup:
1. Authoritative Cloudflare nameserver hostnames (`<ns1>`, `<ns2>`) assigned for `<candidate-domain>`.
2. Pages target `<pages-project>.pages.dev` and (if using external DNS) Pages DCV/ACME `TXT` host/token.
3. Render target `<render-service>.onrender.com`.
4. Resend DKIM `TXT` selector name (e.g., `resend._domainkey` / `resend._domainkey.<send-sub>`) and RSA/cryptographic `p=...` value.
5. Resend Return-Path `MX` host (`<send-sub>`), target (`feedback-smtp.<region>.amazonses.com`), and priority (`e.g., 10`).
6. Resend SPF `TXT` value matching the exact Return-Path subdomain (`v=spf1 include:... ~all`).
7. Optional Resend tracking `CNAME` host/target (plan recommends keeping open/click tracking disabled for OTPs).

---

## Audit 2 — Cookie and Browser Security

Inspected [session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L9-L19), [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L76-L86), [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L96-L116), [socket.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js#L6-L31), [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L106-L169), [prod-origin.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/prod-origin.js#L38-L66), and [build-config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/build-config.js#L44-L87):

1. **PSL Registrable Domain & Schemeful Same-Site (`PASS`):**
   - `pp.ua` (primary) and `dpdns.org` (fallback) are parent suffixes in `public_suffix_list.dat`, making `<name>.pp.ua` / `<name>.dpdns.org` the registrable `eTLD+1`.
   - `https://app.<candidate-domain>` and `https://api.<candidate-domain>` share scheme `https` and identical `eTLD+1` (`schemefully same-site` under RFC 6265bis). Unrelated tenants (`other.pp.ua`) have distinct `eTLD+1` and cannot read or plant cross-tenant cookies.
2. **Host-Only `HttpOnly; Secure; SameSite=Lax` Cookie Security (`PASS`):**
   - `cookieOptions` ([session.js:13-19](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L13-L19)) enforces `httpOnly: true`, `secure: true` (`NODE_ENV=production`), `sameSite: 'lax'`, `path: '/'`, `maxAge: 7d`, and **omits `Domain`**.
   - The session cookie is **host-only on `api.<candidate-domain>`** — client scripts on `app.<candidate-domain>` cannot read it via `document.cookie`, yet browsers transmit it on cross-origin **same-site** `fetch(..., { credentials: 'include' })` calls (verified across every `/api/auth/me`, `/api/ready`, `/auth/request-otp`, `/auth/verify-otp`, `/auth/logout` call in [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L106-L169)) and Socket.IO handshakes (`withCredentials: true`, [controller.js:511](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js#L511)).
   - Logout revokes the DB record first and calls `clearCookie` with identical scope (`Domain`-free, `httpOnly`, `secure`, `sameSite: 'lax'`, [auth-routes.js:182-184](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L182-L184)).
3. **CORS & CSRF / Origin Defense (`PASS`):**
   - Express `cors` ([runtime.js:99-106](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L99-L106)) and mutation `Origin` guard ([runtime.js:109-115](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L109-L115)) require exact `WEB_ORIGINS` (`https://app.<candidate-domain>`) match, rejecting foreign-origin state changes with HTTP `403`. `express.json({ type: 'application/json' })` rejects non-JSON CSRF forms where bodies are required, reinforced by `SameSite=Lax`.
4. **Browser Compatibility Edge Case — Safari ITP & CNAME Routing (`Finding AUD-H5 / Live Unverified`):**
   - Safari WebKit Intelligent Tracking Prevention caps `Set-Cookie` lifetimes to **7 days** when a subdomain uses a DNS `CNAME` to different third-party infrastructure (`api.<candidate-domain> -> <render>.onrender.com`, "CNAME cloaking" heuristic). Because ChatZy's session TTL in [session.js:9](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L9) is **already 7 days** (`7 * 24 * 60 * 60 * 1000`), ITP's 7-day ceiling matches existing session policy—**however**, real login round-trip persistence in **Safari ITP, Firefox ETP Strict, and Chrome** on the chosen `.pp.ua` / `dpdns.org` pair remains **Live Unverified**. *(HTTPS mismatch must also never occur, e.g., redirect `http://` -> `https://` uniformly so schemeful same-site holds.)*

---

## Audit 3 — Email and OTP Security

Inspected [mailer.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js), [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L99-L103), [auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L35-L113), [http-errors.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/http-errors.js), and [delivery.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/delivery.test.js):

1. **Adapter & Failure Handling (`PASS`):**
   - [mailer.js:9-45](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js#L9-L45) rejects `@your-verified-domain.com`, missing `@`, control-char header injection, enforces `10,000 ms` timeout, cancels response streams, scrubs provider bodies, and never leaks OTPs or keys.
   - [auth-routes.js:97-111](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L97-L111) releases the transactional `mysql2` connection **before** invoking `sendVerificationEmail()` (avoiding pool starvation during slow API calls), executes hash-scoped cleanup (`DELETE FROM verification_otps WHERE email=? AND otp_hash=?`) on failure without erasing newer OTPs, and returns HTTP `503`.
   - `NODE_ENV=production` unconditionally prevents `DEV_PRINT_OTP` ([config.js:103](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L103)).
2. **Audit Findings (`AUD-H6` Operational Boot Gap & `AUD-H7` Offline Test Boundaries):**
   - **`AUD-H6` (Missing Email Env Does Not Fail Startup):** `RESEND_API_KEY` and `EMAIL_FROM` default to `''` ([config.js:101-102](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L101-L102)). If omitted on Render staging, Node boots cleanly and `/api/ready` returns **`200`**, failing only when users hit `/api/auth/request-otp` (`EMAIL_NOT_CONFIGURED` -> HTTP `503`). **Mitigation:** mandatory Render deployment checklist verifying both variables + private post-deploy smoke verification before opening staging.
   - **`AUD-H7` (Offline Test Coverage Audit — [delivery.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/delivery.test.js)):** Offline tests solidly verify config scrubbing, exact Resend API format, stream cancellation, `503` hash-scoped rollback (including cleanup-error handling), `NODE_ENV=production` forcing `devPrintOtp=false`, and `FOR UPDATE` single-send concurrency. **Observed test boundaries:** tests simulate synchronous `fetchFn` throw rather than an `AbortError`/`TimeoutError` specifically, check `422`/`502` rather than explicit `429`/`403` Resend codes (same non-2xx handler applies), and **cannot test live Resend anti-abuse rejection or institutional `.edu`/`.ac.in` inbox placement** on `.pp.ua` / `dpdns.org`.
   - **Suffix Rejection & Deliverability Verdict:** Shared/free registries (`pp.ua`, `dpdns.org`) carry materially higher spam-scoring / anti-abuse filtering risk at university M365/Google Workspace gateways than standard ICANN domains. Even with aligned `SPF`+`DKIM`+`DMARC`, Resend acceptance and institutional Inbox placement remain **Live Unverified Blocker `B-01`**.

---

## Audit 4 — Render and Cloudflare Proxy Topology

1. **Actual Request Path (`DNS-Only` vs `Proxied`):**
   - Under `STEP1.23G2`'s recommended **DNS-Only (`Grey Cloud`)** configuration for `api.<candidate-domain> -> <render-service>.onrender.com`, client DNS resolves directly to Render's ingress edge (**Render routes incoming HTTP/WSS traffic through Render's Cloudflare layer and Load Balancer** before passing requests to Node).
   - **Critical Verification:** Switching `api` to Cloudflare **Proxied (`Orange Cloud` / O2O)** introduces an *additional* Cloudflare proxy hop (`cf-connecting-o2o: 1`), altering the right-to-left proxy chain length. Therefore **`api.<candidate-domain>` MUST remain Grey Cloud** during TLS verification and Phase 0 operation unless proxy hops are explicitly re-calibrated.
2. **`X-Forwarded-For`, `X-Forwarded-Proto` & `TRUST_PROXY_HOPS` (`CRITICAL BLOCKER B-03`):**
   - `config.js:81` defaults `TRUST_PROXY_HOPS=0`, keeping `app.set('trust proxy', ...)` **disabled** ([runtime.js:98](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L98)).
   - While `cookieOptions.secure` (`NODE_ENV=production`) does **not** depend on `X-Forwarded-Proto` ([session.js:15](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L15)), `req.ip` (and all `express-rate-limit` limits: `/api` `150/15m`, `/request-otp` `5/15m`, `/verify-otp` `20/15m`) collapses every client onto Render's proxy IP while `TRUST_PROXY_HOPS=0`.
   - Conversely, guessing `1` vs `2` without probing could fail to trust client IP or enable **`X-Forwarded-For` leftmost-IP spoofing** if an off-by-one hop exposes client-injected `X-Forwarded-For` headers. **Audit does NOT guess hop count:** exact `TRUST_PROXY_HOPS` integer must be proven via live RFC 5737 `X-Forwarded-For` probe on Render before multi-user testing. *(Note: `express-rate-limit` `^7.5.1` permits numeric `trust proxy` integers while rejecting unsafe boolean `true`.)*
3. **WebSocket Upgrade Behavior (`PASS FOR PHASE 0 / BLOCKED FOR PHASE 1`):**
   - Client connects via `transports: ['polling', 'websocket']` (`withCredentials: true`, [controller.js:507-511](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js#L507-L511)) to `api.<candidate-domain>`; [socket.js:6-31](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js#L6-L31) enforces `cors.origin === WEB_ORIGINS`, handshake `origin` check, cookie auth, and session revocation. Render LB passes `wss://` upgrades natively.
   - In **Phase 0 (`MATCHMAKING_ENABLED=false`)**, `/api/health` omits `availability` ([runtime.js:146](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L146)), so the client opens **0 WebSockets**. Future Phase 1 on Render Free remains unsafe due to overlapping zero-downtime deployments breaking `polling -> websocket` affinity and process-local rooms.

---

## Audit 5 — Rollback & Failure Scenarios Verification

| Failure Scenario | Expected Blast Radius / Behavior | Safe Recovery / Rollback Path | Security / Schema Preserved? |
|---|---|---|---|
| **1. Failed TLS Issuance** | Browser rejects Pages (`app`) or Render (`api`) HTTPS. | Verify `Grey Cloud` on `api`, zero `AAAA` on `api`, SSL `Full`/`Full (Strict)` on Pages, low TTL; revert DNS/custom domain cleanly if unissued. | **Yes** (never downgrade HTTPS to `http://` or Cloudflare *Flexible*). |
| **2. DNS Propagation / `.pp.ua` DNSSEC `SERVFAIL`** | Domain fails resolution globally or stalls on cached `NXDOMAIN`. | Disable DNSSEC on both registrar & DNS host; verify `NS`/`CNAME`/`TXT` via external resolver before retrying verification clicks; keep TTL low (`300s`). | **Yes** |
| **3. Pages Verification Failure** | `app.<candidate-domain>` unavailable; `.pages.dev` remains cross-site. | Switch to External DNS DCV TXT flow (e.g., HE.net) OR fallback namespace (`dpdns.org`) if Cloudflare rejects zone. Never open CORS to `.pages.dev`. | **Yes** |
| **4. Render Verification Failure** | `api.<candidate-domain>` refuses traffic; `app` cold-start UI shows unreachable. | Inspect/remove `AAAA` records, ensure `api` Grey Cloud; detach custom domain & rollback to fallback namespace if needed. | **Yes** |
| **5. Resend Domain Rejection (`403`/Anti-Abuse)** | Auth OTP requests return HTTP `503` cleanly with hash-scoped DB cleanup. | Remove Resend domain entry & swap `<candidate-domain>` config to fallback (`dpdns.org` or ICANN domain); zero schema change. | **Yes** (`DEV_PRINT_OTP` never enabled). |
| **6. OTP Runtime Failure (e.g., Missing Env / `429` Cap)** | `/api/ready` stays `200`, but `/request-otp` returns `503` cleanly & rolls back row. | Fix env config / wait UTC quota reset; inspect safe `EMAIL_*` log codes (`no OTP/PII logged`). | **Yes** (`verification_otps` stays clean). |
| **7. Cookie Auth Failure (`401` on `/api/auth/me`)** | User returns to unauthenticated state cleanly; WebSocket stays disconnected. | Verify exact HTTPS scheme parity, host-only `Set-Cookie`, `COOKIE_SAMESITE=lax`, PSL inclusion; rollback domain if browser blocks suffix. | **Yes** (`SameSite=Lax`/`Secure`/`HttpOnly` preserved). |
| **8. WebSocket Failure (`connect_error`)** | Controller falls back cleanly / triggers `handleAuthInvalidated`; zero leak. | Check `Origin === WEB_ORIGINS`, `_headers` `wss://` CSP, `Phase 0` expected `0`-socket disabled mode; suspend Render on abuse/loop. | **Yes** |

**Rollback Integrity Confirmation:** All eight scenarios recover purely via DNS/domain/environment updates with **zero database migrations or schema modifications** (`users`, `auth_sessions`, `verification_otps` store zero coupled hostnames) and **zero cookie/CSRF/Origin security relaxations**.

---

## Audit 6 — Facts, Assumptions, Unknowns & Blocking Preconditions

### 6.1 Evidence Separation
- **Confirmed Facts:**
  - Codebase host-only cookie (`SameSite=Lax`, `Secure`, `HttpOnly`, no `Domain`), CORS/`Origin` checks, Resend adapter + DB connection release ordering, hash-scoped OTP failure cleanup, `NODE_ENV=production` `DEV_PRINT_OTP=false` lock, and Vite `VITE_API_URL` + `_headers` `wss://` CSP generation are implemented and tested offline.
  - `.pp.ua` and `dpdns.org` appear on `public_suffix_list.dat`, making `app.<name>.<suffix>` and `api.<name>.<suffix>` cross-origin yet schemefully same-site under RFC 6265bis.
  - `pp.ua` (`nic.ua`, SMS/Telegram activation within 5d, `NS` delegation) and Cloudflare/Render/Resend DNS mechanics are documented officially (`access date 2026-12-24`).
- **Explicit Assumptions:**
  - Phase 0 strictly keeps `MATCHMAKING_ENABLED=false`, single Render Free service (`<= 750h/mo`, `<= 5 GB/mo` egress, zero `<15m` keep-warm pollers), and clean DNSSEC disabled at start.
  - NIC.UA / direct `$0` `.pp.ua` registration path accepts operator's phone/Telegram activation in India without paid registrar intermediary fees.
  - All `backend` (`npm --prefix backend test`) and `frontend` (`npm --prefix frontend test`) suites pass cleanly before staging changes.
- **Live-Provider Unknowns:**
  - Resend runtime anti-abuse acceptance of `.pp.ua` / `dpdns.org`.
  - Real institutional inbox delivery rates (`.edu`, `.ac.in` on M365 / Google Workspace).
  - Real Render + `.pp.ua` / `dpdns.org` Let's Encrypt issuance, Cloudflare Pages validation, and Safari ITP / Firefox ETP Strict multi-request cookie persistence.
  - Exact Render rightmost `X-Forwarded-For` proxy hop count (`TRUST_PROXY_HOPS`), unpublished upstream LB idle timeout (`keepAliveTimeout`), and Render Free `0.1` vCPU cold-wake behavior.

### 6.2 Required Pre-Registration Refinements & Live Blockers

| Item | Gate Type | Exact Requirement Before Opening Staging |
|---|---|---|
| **`AUD-H1..H4` DNS Runbook Checks** | **Before Domain / DNS Setup** | Disable DNSSEC on both registrar and Cloudflare; confirm `NS`/record propagation (`300s` TTL) *before* clicking Verify; remove `AAAA` on `api` (and Render targets only); enforce strictly one `v=spf1` record on `<send-sub>` + keep DMARC `adkim=r; aspf=r` relaxed alignment. |
| **`AUD-H6` Missing-Email-Env Guard** | **Before Staging Exposure** | Explicitly verify `RESEND_API_KEY` and `EMAIL_FROM` are populated on Render before verification (since missing values do not fail `/api/ready`). |
| **`B-01` Live Resend & Inbox Check** | **Live Blocker (Staging Bring-Up)** | Confirm Resend verifies `.pp.ua` (or fallback `dpdns.org`) and delivers single non-bulk smoke OTP to an external + institutional test inbox without Spam/Quarantine drop. |
| **`B-02` TLS & Cross-Browser Cookie Check** | **Live Blocker (Staging Bring-Up)** | Confirm live HTTPS TLS on `app` & `api` + host-only `SameSite=Lax` cookie round-trip in Chrome, Safari ITP, and Firefox ETP Strict. |
| **`B-03` Live `TRUST_PROXY_HOPS` Calibration** | **Security Blocker (`G-02`)** | Probe live `api` endpoint with RFC 5737 `X-Forwarded-For` test header to determine exact integer `TRUST_PROXY_HOPS` before enabling external testers (`never guess`). |
| **`B-04` Node `keepAliveTimeout` (`5s` Race)** | **Availability Blocker (`G-03`)** | Apply/validate `keepAliveTimeout > render LB timeout` (`headersTimeout > keepAliveTimeout`, keeping `closeIdleConnections()` shutdown) to prevent LB `502` races. |
| **`B-05` Isolated TiDB & Cold-Wake Check** | **Infra Blocker (`G-04`, `G-05`)** | Provision separate Singapore TiDB Starter cluster (`000`+`001` migrations, `.stage_app` role, distinct secrets) and verify `0.1` vCPU cold wake privately (`test:integration` / smoke) prior to external QA invites. |

**Final Audit Decision:** **`STEP1.23H_AUDIT_PASS_WITH_BLOCKERS`**
