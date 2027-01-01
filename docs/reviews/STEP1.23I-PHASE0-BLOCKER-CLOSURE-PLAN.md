# Step 1.23I — Phase 0 Blocker Closure and Verification Plan

**Date:** 2026-12-24  
**Branch:** `feature/phase1-step1.6`  
**Audit Inputs:**  
- [STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md)  
- [STEP1.23G1-FREE-DOMAIN-FEASIBILITY-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G1-FREE-DOMAIN-FEASIBILITY-REPORT.md)  
- [STEP1.23G2-DOMAIN-EMAIL-ARCHITECTURE-PLAN.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G2-DOMAIN-EMAIL-ARCHITECTURE-PLAN.md)  
- [STEP1.23H-INDEPENDENT-DOMAIN-SECURITY-AUDIT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23H-INDEPENDENT-DOMAIN-SECURITY-AUDIT.md)  
**Restrictions Honored:** Read-only inspection and planning only. Zero edits to source, tests, deployment config, `.env`, or prior reports; zero domains registered; zero DNS/NS/cloud/database/email actions; zero software installed; zero payments; zero Git commits/pushes; zero secrets, cluster IDs, tenant prefixes, or real hostnames/IPs exposed.  

**Final Decision:** **`STEP1.23I_PLAN_READY_WITH_BLOCKERS`**

> **Plan Summary & Next Smallest Safe Step:**  
> This document defines the complete, dependency-ordered verification and closure sequence for every live blocker (`B-01`–`B-05`) and audit refinement (`AUD-H1`–`AUD-H7`). No external blocker is treated as resolved merely by planning: **every blocker remains open until verified by explicit objective evidence.**  
> **Smallest Safe Next Step:** Authorize a **local-only offline code & test remediation step** (no cloud/domain/DB calls) to resolve the concrete backend runtime & regression-test gaps documented in Section 2 (`keepAliveTimeout`/`headersTimeout`, startup email-config observability/guard, `TRUST_PROXY_HOPS` rate-limit unit verification, `AbortError`/`TimeoutError` coverage, and host-only `Set-Cookie` HTTP assertions) *prior* to requesting external domain registration or cloud provisioning authorization.

---

## 1. Consolidated Blocker & Audit Inventory

No item below is resolved solely because a mitigation has been designed; each remains **OPEN** until its explicit Verification Method passes.

| ID | Blocker / Finding | Current Evidence | What Remains Unknown | Locally Verifiable? | Required Verification Method | Dependencies | Risk If Unresolved | Solvable at `$0` Without Card? |
|---|---|---|---|---|---|---|---|---|
| **B-01** | Resend domain acceptance & institutional `.edu`/`.ac.in` inbox delivery | [mailer.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js) syntax/payload validated offline; DNS record compatibility documented | Whether Resend accepts `.pp.ua` / `dpdns.org` verification (`403`/anti-abuse) and whether university M365/Google gateways deliver to Inbox vs. Quarantine/Spam | **No** *(mocked HTTP only)* | Add domain in Resend free account -> publish Grey-Cloud `DKIM`/`SPF`/`MX`/`_dmarc` -> Resend DNS `Verified` status -> single smoke OTP to real external + institutional test inbox | Authorized free domain (`.pp.ua` or `dpdns.org`) + external DNS | Students cannot receive OTP codes (`503` or Spam drop), blocking Phase 0 QA | **Conditional Yes** *(Resend Free & `.pp.ua` are `$0` cardless; blocked if all free suffixes fail deliverability, forcing paid ICANN domain)* |
| **B-02** | Live TLS issuance & cross-browser host-only cookie persistence | Cookie/CSP/origin logic verified in `session.js`, `prod-origin.js`, `build-config.js`, and tests; PSL rules verified via docs | Actual Pages DCV TLS + Render Let's Encrypt issuance on `.pp.ua` / `dpdns.org`; real **Safari ITP (CNAME cap)**, **Firefox ETP Strict**, and **Chrome** session persistence across reload/logout | **Partial** *(static headers/cookie tests only)* | Verify valid `https://` certs on `app` & `api`; confirm live login -> reload -> `/api/auth/me` (`200`) -> `/logout` (`401`) in Chrome, Firefox ETP Strict, & Safari | Registered domain + DNS + Pages & Render deploys | Auth sessions fail or drop silently across browsers | **Yes** *(Cloudflare Free + Render Free TLS are `$0` cardless)* |
| **B-03** | Render reverse proxy chain & `TRUST_PROXY_HOPS` calibration (`G-02`) | `config.js:81` defaults `0`; `runtime.js:98` enables `app.set('trust proxy', N)` only when `production && N > 0`; `express-rate-limit` uses `req.ip` | Exact right-to-left hop count added by Render's ingress/LB (and whether client `X-Forwarded-For` is appended or stripped) | **No** *(proxy behavior tested only at `0`)* | Controlled live staging probe sending fake left-side `X-Forwarded-For` (RFC 5737 test IP) under DNS-only (`Grey Cloud`) on `api`; confirm `req.ip` matches real client IP without spoofing + `req.protocol === 'https'` | Live Render service + `api.<domain>` DNS-only `CNAME` | `0` causes global single-IP quota lockout (`/api`, `/request-otp`, `/verify-otp`); wrong non-zero `N` permits rate-limit bypass | **Yes** |
| **B-04** | Node `keepAliveTimeout` (`5s` default) behind Render LB (`G-03`) | `runtime.js:581,1026` calls `createServer(app)` with unmodified Node 22 defaults (`5000 ms` keep-alive, `60000 ms` headers); `closeIdleConnections()` exists on drain (`L448`) | Exact unpublished Render LB idle socket timeout and empirical `502` / `ECONNRESET` rate under reused keep-alive connections | **Partial** *(setting timeouts >`65s`/`120s` + drain safety testable offline; LB match needs live)* | Update server timeouts locally (`keepAliveTimeout >= 120000`, `headersTimeout > keepAliveTimeout`) + test graceful drain locally, then verify concurrent repeated requests over >2m against Render LB | Local Node fix authorization -> live Render deploy | Intermittent `502 Bad Gateway` / dropped logins behind Render proxy | **Yes** |
| **B-05** | Isolated Singapore TiDB & Render `0.1` vCPU cold-wake check (`G-04`, `G-05`) | Cold-start client (`cold-start.js`) + migrations (`000`, `001`) + Stage 1.22A Docker verified offline | Whether existing org stays `<= 5` free Starter clusters; Render Singapore egress CIDR/TLS reachability; real `0.1` vCPU cold boot & TiDB cold TLS latency vs `65s` GET / `75s` POST bounds | **Partial** *(offline mocked cold-start & local Docker)* | Provision isolated TiDB Starter cluster (`ap-southeast-1`), migrate `000`+`001`, create `.stage_app` role; run bounded `>15m` idle wake + `test:integration` against deployed Render | TiDB Free org slot check + Render staging deploy | Database isolation violation, cold boot > `65s` frontend timeout, or DB TLS timeout | **Yes** *(within 5-cluster free Starter limit)* |
| **AUD-H1** | `.pp.ua` vs Cloudflare/DNSSEC chain mismatch (`SERVFAIL`) | Documented NIC.UA DRS / upstream `DS` vs zone `DNSKEY` behavior | Whether registrar leaves default `DS` or auto-enables DNSSEC upon delegation | **No** | Inspect public `DNSKEY`/`DS` lookup (`dig +dnssec` / DoH) showing unsigned clean delegation (`DS` absent) on both NIC.UA and Cloudflare initially | Authorized `.pp.ua` registration | Complete domain resolution `SERVFAIL` across web, API, and email | **Yes** |
| **AUD-H2** | `AAAA` record removal precision (`api` only vs `app`) | Documented Render IPv4-only constraint vs Cloudflare Pages IPv6 support | Exact DNS records generated on onboarding (`api` must have zero `AAAA`; `app` may retain IPv6) | **No** | Query `AAAA` on `api.<candidate-domain>` (`empty / NOERROR zero answers`) prior to Render verification | DNS zone created | Render Let's Encrypt validation failure or routing loop | **Yes** |
| **AUD-H3** | DNS TTL & premature-verification `NXDOMAIN` caching | Standard DNS SOA minimum caching rules documented | Actual `.pp.ua` parent `NS` propagation delay after Telegram activation | **No** | Use `300s`/Auto DNS-only TTLs and confirm authoritative propagation across multiple public resolvers *before* clicking Verify in Pages, Render, or Resend | DNS delegation active | Verification stuck waiting out stale negative cache (`NXDOMAIN`) | **Yes** |
| **AUD-H4** | RFC 7208 single-SPF `PermError` & Relaxed DMARC alignment | RFC 7208 / Resend subdomain SPF+DKIM+DMARC specs verified | Exact TXT host/selector format issued by Resend dashboard + accidental default registrar records | **No** | Verify exactly **one** `v=spf1` record exists on `<send-sub>`, `<= 10` DNS lookups, no `aspf=s`/`adkim=s` strict override if `From:` uses root org domain | Resend domain onboarding + DNS control | `PermError` / DMARC fail routing all OTPs to spam/reject | **Yes** |
| **AUD-H5** | Safari WebKit ITP `7-day` CNAME cookie cap parity | Verified `session.js:9` `DURATION_MS = 7d` matches documented 7-day ITP server-set CNAME cap | Whether WebKit enforces stricter heuristics on `<name>.pp.ua` -> `onrender.com` `CNAME` | **No** | Live Safari login test waiting across reload / navigation windows | Live `app` + `api` subdomains (`B-02`) | Premature unexpected session expiry for Safari users | **Yes** |
| **AUD-H6** | Silent missing-email-env boot (`RESEND_API_KEY` / `EMAIL_FROM` optional) | Observed directly in `config.js:101-102` + `hosting-config.test.js` (`/api/ready` returns `200` without Resend env) | Decision on fail-closed staging guard vs keeping `/api/ready` decoupled from email config | **Yes** *(code & unit tests)* | Audit decision + local unit test (see Section 2.1–2.2) + Render deployment env checklist before deploy | Local code remediation gate | Container passes `/api/ready = 200` in staging while every `/request-otp` returns `503` | **Yes** |
| **AUD-H7** | Offline test edge gaps (`AbortError`/`TimeoutError`, proxy trust, HTTP cookies, keep-alive) | Inspected `delivery.test.js`, `config.test.js`, `auth-routes.test.js`, `security-privacy-regression.test.js`, `step18-server-wiring.test.js` | Explicit unit behavior under `TimeoutError`/`AbortError`, `TRUST_PROXY_HOPS > 0`, host-only `Set-Cookie` headers, and keep-alive timeout config | **Yes** *(100% locally testable)* | Add targeted offline backend tests verifying exact error scrubbing, headers, rate-limit proxy parsing, and timeout bounds | Local test remediation authorization | Undetected regression before staging deployment | **Yes** |

---

## 2. Local Code and Test Gaps (Inspected Against Actual Repo Files)

Inspected [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js), [mailer.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js), [auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js), [session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js), [socket.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js), [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js), [delivery.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/delivery.test.js), [config.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/config.test.js), [auth-routes.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/auth-routes.test.js), [hosting-config.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/hosting-config.test.js), [security-privacy-regression.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/security-privacy-regression.test.js), [socket-runtime-origins.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/socket-runtime-origins.test.js), and [step18-server-wiring.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step18-server-wiring.test.js):

### 2.1 Detailed Architectural Assessment of Gaps

1. **Missing Email Config at Production Startup & Readiness Separation (`config.js:101-102`, `runtime.js:119-148`):**
   - **Observed Behavior:** `config.js` sets `resendApiKey` and `emailFrom` to `''` when absent without throwing, even under `NODE_ENV=production`. Consequently, Render boots with `/api/ready` returning HTTP `200` (`DISABLED`) and `/api/health` returning `200 { ok: true, service: 'chatzy-api' }`, while every user OTP request returns HTTP `503` (`EMAIL_NOT_CONFIGURED`).
   - **Should `/api/ready` fail on missing/down email delivery? NO — keep them separate:**
     - [hosting-config.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/hosting-config.test.js) and the Docker container check ([runtime.js:117-130](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L117-L130)) explicitly require `/api/ready` to be an O(1), zero-DB, zero-network **process lifecycle probe** (also intentionally bootable in Docker smoke without Resend secrets). Tying `/api/ready` to live Resend reachability would also cause Render/Docker to crash-loop healthy auth sessions on a temporary email outage.
     - **Safe Improvement to Plan:** Preserve `/api/ready` as strictly process lifecycle readiness, while exposing a **non-secret boolean** (`emailDeliveryConfigured` computed strictly in-memory via `hasValidEmailDeliveryConfig(config)`, no network/DB calls) or startup warning code + optional `EMAIL_REQUIRED=true` boot fail-closed flag for staging Render deploys so missing `RESEND_API_KEY`/`EMAIL_FROM` is immediately visible without breaking Docker offline validation.
2. **Resend Timeout & Abort Error Handling (`mailer.js:27-44`, `delivery.test.js:99-118`):**
   - **Observed Behavior:** `mailer.js` uses `AbortSignal.timeout(10000)` and catches all rejections uniformly (`EMAIL_PROVIDER_ERROR`). `delivery.test.js` covers `422`, `502`, and a generic `throw new Error(...)` containing a fake key/email, **but has zero tests exercising a real `TimeoutError` (`DOMException`), `AbortError`, or HTTP `429`/`403` error paths**.
3. **Cookie Configuration & Cross-Origin HTTP Auth Serialization (`session.js:13-19`, `auth-routes.js:167,183-184`, `auth-routes.test.js`):**
   - **Observed Behavior:** `config.test.js` checks `cookieOptions` object fields (`secure`, `sameSite`), and `auth-routes.test.js` checks `cookie.startsWith('chatzy_session=;')` on logout. **Gap:** No integration/route test verifies the **raw HTTP `Set-Cookie` header** produced by `/api/auth/verify-otp` under `NODE_ENV=production` contains `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, and explicitly **lacks `Domain=`** (proving host-only cookie enforcement), nor that `/api/auth/*` preserves `Access-Control-Allow-Credentials: true` + `Access-Control-Allow-Origin` for a custom origin.
4. **CORS & Mutation Origin Enforcement (`runtime.js:99-115`, `security-privacy-regression.test.js:168-192`):**
   - **Observed Behavior:** `security-privacy-regression.test.js` verifies HTTP `403` for disallowed `GET` `/api/auth/me` and admin `Origin`, and `socket-runtime-origins.test.js` checks polling/WebSocket origins. **Gap:** No direct regression test sends a disallowed cross-origin `POST /api/auth/request-otp` / `POST /api/auth/logout` (verifying `runtime.js:109-115` mutation guard rejects foreign origins even before route handling) alongside an allowed cross-origin subdomain request (`https://app.<candidate>` -> `https://api.<candidate>`).
5. **Express Proxy Trust Runtime Enforcement (`config.js:81`, `runtime.js:98`, `config.test.js:30-34`):**
   - **Observed Gap:** While `config.test.js` checks integer bounds parsing (`0..10`), **zero tests exercise `app.set('trust proxy', N)` on live Express routing (`N = 0` vs `1` vs `2`)**—failing to verify offline that (a) `trustProxyHops = 0` ignores spoofed `X-Forwarded-For` headers cleanly in development/test, (b) `NODE_ENV=production && N > 0` configures `express-rate-limit` to key off the exact `N`-th IP from the right rather than attacker-prepended left-side `X-Forwarded-For` headers, and (c) `req.protocol` reflects `X-Forwarded-Proto` when enabled.
6. **Node HTTP `keepAliveTimeout` & `headersTimeout` (`runtime.js:581,1026`):**
   - **Observed Gap:** Unmodified Node 22 defaults (`5000 ms` keep-alive, `60000 ms` headersTimeout) remain untouched in both runtimes (`runtime.js:581,1026`). Zero source config or tests verify higher reverse-proxy-safe bounds (`headersTimeout > keepAliveTimeout`) or prove `serverDrainer` `closeIdleConnections()` still terminates idle keep-alive sockets within `shutdownTimeoutMs` (`5000 ms`).
7. **WebSocket Disabled Mode (`runtime.js:502-640`, `socket.js`, `socket-runtime-origins.test.js`, `matchmaking-controller.test.js`):**
   - **Observed Coverage:** Both server auth-only Socket.IO (`socket-runtime-origins.test.js`) and client-side Socket.IO suppression (`matchmaking-controller.test.js` when `/api/health` omits `availability`) are well tested separately. **Remaining small gap:** No disabled subprocess integration check verifies that an authenticated WebSocket connecting while `MATCHMAKING_ENABLED=false` emits `'authenticated'` cleanly with `match:*` handlers unmounted and drains inside deadline under `sigterm`.

### 2.2 Proposed Missing Tests & Exact Acceptance Criteria (Plan Only — Do Not Implement)

| Proposed Test Target | Required Acceptance Criteria |
|---|---|
| **Missing Email Startup & Health Diagnostics** (`config.test.js` / `delivery.test.js` / `step18`) | 1. Without `EMAIL_REQUIRED=true`, `NODE_ENV=production` boots cleanly with `/api/ready = 200` and `/request-otp` cleanly returning `503` (zero OTP/secret leakage).<br>2. Non-secret `emailDeliveryConfigured` status (and optional `EMAIL_REQUIRED=true` fail-closed boot guard) passes deterministically with zero external network calls.<br>3. `res` / `error` never expose `RESEND_API_KEY`, `EMAIL_FROM`, or DB info. |
| **Mailer `AbortError` / `TimeoutError` / `403` / `429`** (`delivery.test.js`) | Rejects `DOMException(..., 'TimeoutError')` and `'AbortError'` as scrubbed `EMAIL_PROVIDER_ERROR`; confirms HTTP `403` & `429` status codes trigger `.body.cancel()`, hash-scoped DB cleanup, and HTTP `503` response without leaking recipient/OTP/key. |
| **Production Cookie & Auth CORS Headers** (`auth-routes.test.js` / `step18`) | Under `NODE_ENV=production` + allowed `WEB_ORIGINS=https://app.example.test`, `POST /api/auth/verify-otp` emits `Set-Cookie` containing `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, and **no `Domain=` attribute**; `Access-Control-Allow-Origin` and `Access-Control-Allow-Credentials: true` match allowed origin while disallowed `Origin` `POST /logout` and `POST /request-otp` fail HTTP `403`. |
| **Express `trust proxy` Right-to-Left Hop Parsing** (`security-privacy-regression.test.js` or `step18`) | With `NODE_ENV=production`, `TRUST_PROXY_HOPS=1` resolves client IP behind 1 proxy hop and ignores forged left-side `X-Forwarded-For: 198.51.100.5` for `express-rate-limit` (`2` distinct clients behind same proxy get independent quotas; single client injecting shifting spoofed left-side IPs still hits rate limit); `TRUST_PROXY_HOPS=0` keeps proxy trust off even if `NODE_ENV=production`. |
| **HTTP `keepAliveTimeout` & Drain Parity** (`step18-server-wiring.test.js`) | Verifies production HTTP server sets configured `keepAliveTimeout` (`>= 120000 ms`) with `headersTimeout > keepAliveTimeout` strictly enforced, AND verifies an idle keep-alive TCP socket completes graceful `SIGTERM` drain (`drained: true`) well below `5000 ms` via `closeIdleConnections()`. |

---

## 3. Safe DNS & Domain Verification Sequence (Future Authorized Execution)

Execute strictly in order; **stop immediately** on any failed step before invoking external verifications:

1. **Step 1 — Verify Domain Registration & Activation Eligibility (`No Payment / Card`):**
   - Confirm `$0` registration path on primary `.pp.ua` (`nic.ua`, no fee-charging reseller) and complete mandatory phone/Telegram (`@ppuabot`) activation within the `5`-day registry window (or fallback `dpdns.org` GitHub verification if `.pp.ua` activation fails).
2. **Step 2 — Pre-Configure DNS Zone & Verify Authoritative `NS` + Unsigned `DNSSEC` (`AUD-H1`):**
   - Create zone `<candidate-domain>` on Cloudflare Free DNS (or external `dns.he.net` if Cloudflare returns `1099` before delegation) **with DNSSEC explicitly OFF**.
   - Delegate upstream `NS` at NIC.UA / DigitalPlat to the exact assigned nameservers (`<ns1>`, `<ns2>`), ensuring zero `DS` records exist upstream (`AUD-H1` no `SERVFAIL` risk).
3. **Step 3 — Publish DNS Records at Conservative TTLs (`300s` / Auto Unproxied, `AUD-H2`, `AUD-H3`, `AUD-H4`):**
   - Set low TTL (`300s` where configurable). Ensure **zero `AAAA` records on `api`** (and `@` if ever pointed to Render) (`AUD-H2`).
   - Leave `api` `CNAME` (`<render-service>.onrender.com`), all `TXT` records, and all `MX` records strictly **DNS-Only (Grey Cloud)**. Publish **strictly zero** `v=spf1` duplicates (`AUD-H4`).
4. **Step 4 — Verify Public Resolver Propagation *Before* Clicking Verify (`AUD-H3`):**
   - Independently query at least two public resolvers (`dig` / DoH across different networks) for `NS`, `DNSSEC` (`no SERVFAIL`), `CNAME` on `app`/`api`, zero `AAAA` on `api`, and Resend `TXT`/`MX` records. **Never trigger Cloudflare Pages, Render, or Resend verification before resolvers return the exact new answers** (prevents stale `NXDOMAIN` negative caching).
5. **Step 5 — Verify Cloudflare Pages Custom-Domain Ownership:**
   - Add `app.<candidate-domain>` in Cloudflare Pages; publish external DCV validation `TXT` if using non-Cloudflare DNS; confirm domain reaches **Active** before proceeding. Ensure Cloudflare SSL/TLS overview is **Full** or **Full (Strict)**.
6. **Step 6 — Verify Render Custom-Domain Ownership & IPv4 Routing:**
   - Add `api.<candidate-domain>` in Render Web Service settings (`Grey Cloud`, zero `AAAA`); click Verify and confirm custom domain verifies without routing loops.
7. **Step 7 — Verify Managed TLS Issuance:**
   - Confirm valid HTTPS certificates (exact subject/SAN coverage, zero browser warnings, HTTP->HTTPS redirect active) on **both** `https://app.<candidate-domain>` and `https://api.<candidate-domain>`.
8. **Step 8 — Verify Browser Cookie Behavior & Security Headers:**
   - Confirm CSP `_headers` served on `https://app.<candidate-domain>` allows `connect-src 'self' https://api.<candidate-domain> wss://api.<candidate-domain>`, confirms `Set-Cookie` on `api` is host-only `HttpOnly; Secure; SameSite=Lax`, and verifies login -> page reload -> logout persistence across **Chrome**, **Firefox ETP Strict**, and **Safari ITP**.

---

## 4. Safe Email Verification Sequence

Keep **DNS protocol validation** strictly separated from **real mailbox deliverability**:

1. **Resend Domain Acceptance:** Add `<candidate-domain>` (or isolated `<send-sub>.<candidate-domain>`, keeping alignment consistent) in Resend Dashboard. Confirm provider does not reject the suffix with anti-abuse denial (`403`).
2. **DKIM DNS Verification:** Publish exact provider DKIM `TXT` (`resend._domainkey...`, Grey Cloud), verify propagation via `dig`, and confirm `DKIM: Verified` in Resend.
3. **Single SPF Policy Verification (`RFC 7208`):** Confirm only **one** `v=spf1` record exists on `<send-sub>` (and none conflicting), lookup count <= `10`, and `MX` bounce host matches Resend's exact priority/host (`Grey Cloud`).
4. **DMARC Alignment Check:** Publish `_dmarc.<candidate-domain>` with `v=DMARC1; p=none; rua=mailto:<ops-mailbox>;` leaving `aspf=r; adkim=r` Relaxed alignment (`AUD-H4`); avoid strict `=s` if `From:` uses `@<candidate-domain>` while bounce `SPF` lives on `send.<candidate-domain>`.
5. **Sender-Domain Alignment Config:** Set `EMAIL_FROM` strictly matching the verified Resend domain (`chatZy <noreply@<send-sub>.<candidate-domain>>`) and verify `NODE_ENV=production` keeps `DEV_PRINT_OTP=false`.
6. **Failure Rollback Check (Before Real Student Exposure):** Confirm via one controlled invalid-key or temporary pause check (or offline harness verification + log check) that failed `/request-otp` delivery returns HTTP `503`, logs only safe error code, and cleans up `verification_otps` (`WHERE email=? AND otp_hash=?`) without deleting sibling OTPs.
7. **Single-Inbox OTP Delivery & Expiry Smoke:** Send **exactly one** controlled verification OTP to an operator-owned test address on an eligible domain, verify receipt within TTL (`10m`), test `/verify-otp` completion (`200`) and single-use deletion.
8. **Institutional Inbox Placement Gate (`.edu` / `.ac.in`):** Test delivery (with consenting test student/institutional mailbox only; zero bulk sends) across target **Microsoft 365** and **Google Workspace** college gateways to check Inbox vs. Spam/Quarantine classification and raw header `Authentication-Results` (`dkim=pass`, `spf=pass`, `dmarc=pass`). If rejected/quarantined systematically due to free-domain reputation, treat institutional email delivery as **BLOCKED** and require standard ICANN domain migration before public student QA.

---

## 5. Render Proxy & Runtime Verification Procedure

Never infer proxy hops from generic blog/documentation CIDR blocks; prove runtime behavior directly against the live staging container:

1. **Pre-Calibration Safe State:** Deploy Render staging initially with **`TRUST_PROXY_HOPS=0`** (`private` / unpublicized staging access only) so unauthorized actors cannot use staged testing yet.
2. **Real Proxy Chain & Spoofed-Forwarding-Header Probe:**
   - Send controlled requests from two known distinct operator client networks carrying intentionally forged headers (`X-Forwarded-For: 198.51.100.77` and different forged IPs) directly to `https://api.<candidate-domain>` (`Grey Cloud`).
   - Using temporary non-sensitive structured server diagnostics (or bounded rate-limit header behavior + anonymized proxy hop count inspection—**zero PII/secrets logged publicly**), determine:
     - Whether Render's edge strips client-supplied `X-Forwarded-For` or prepends/appends hops on the right.
     - Exact integer `N` from right-to-left where the true client IP sits consistently across requests.
   - Apply `TRUST_PROXY_HOPS=N` on Render; re-run spoofed `X-Forwarded-For: 198.51.100.77` quota burst test (`6` OTP attempts / per-IP limit check) to confirm spoofed left-side headers **cannot bypass rate limits** and two distinct client IPs receive **independent rate-limit buckets**.
3. **HTTPS Detection Check (`X-Forwarded-Proto`):**
   - Confirm requests arriving from TLS edge resolve `req.protocol === 'https'`, `req.secure === true` (after setting calibrated `TRUST_PROXY_HOPS`), and `Set-Cookie` preserves `Secure; HttpOnly; SameSite=Lax`.
4. **WebSocket Upgrade Verification:**
   - **Phase 0 Disabled Mode (`MATCHMAKING_ENABLED=false`):** Confirm `App.jsx` receives `200 { ok: true, service: 'chatzy-api' }` without `availability`, keeps client sockets at `0`, and confirms an explicit authenticated Socket.IO handshake against `wss://api.<candidate-domain>` upgrades cleanly to `101 Switching Protocols` when `Origin === https://app.<candidate-domain>` while rejecting mismatched `Origin` (`403` / refused).
5. **Keep-Alive & Connection-Reset Stability Check:**
   - After applying Phase A timeout fix (`keepAliveTimeout >= 120000 ms`, `headersTimeout > keepAliveTimeout`), run intermittent burst-pause-burst HTTP `GET /api/health` cycles (`0s`, `5s`, `30s`, `65s`, `120s` intervals) across existing pooled client connections behind Render LB to confirm zero `502 Bad Gateway` or `ECONNRESET` races.
6. **Cold-Start (`15m+` Idle) & Readiness Check:**
   - Wait >`15 minutes` idle until Render spins down; capture exact HTTP response status/content-type returned during waking window, verify `/api/ready` transitions cleanly (`503`/`~30–60s` wake -> `200 DISABLED`), verify [frontend/src/cold-start.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/cold-start.js) recovers `/api/auth/me` within `65s` budget cleanly, and run `test:integration` privately to confirm `0.1` vCPU + Singapore TiDB cold TLS latency stability.

---

## 6. Zero-Cost Eligibility Gate

| Future Action | Verify Without Account? | Requires Free Account? | Requires Payment Method / Card? | Auto-Billing / Paid Usage Risk? | Status Under Current `$0` / No-Card Rules |
|---|---|---|---|---|---|
| Public DNS / `DNSSEC` / `CNAME` / `AAAA` / `TXT` lookups (`dig`, DoH) | **Yes** | No | No | None | **PERMITTED (post-registration)** |
| Register `.pp.ua` directly via eligible `$0` NIC.UA / `.pp.ua` path | No | **Yes** (NIC.UA + phone/Telegram) | **No** *(avoid any fee-charging third-party registrar)* | None (annual `$0` renewal if activated) | **PERMITTED WITH OPERATOR CONSENT** *(third-party paid registrars PROHIBITED)* |
| Fallback DigitalPlat (`dpdns.org`) registration | No | **Yes** (GitHub verification) | **No** | None | **PERMITTED AS FALLBACK** |
| Authorize Cloudflare Free DNS & Cloudflare Pages | No | **Yes** | **No** | Static CDN unlimited; `500` builds/mo cap | **PERMITTED WITH AUTHORIZATION** |
| Provision Render Free Web Service (`singapore`) | No | **Yes** | **NO — adding any card creates `$0.15/GB` paid overage** | **None without card** (`suspends` at `750h`/`5GB`) | **PERMITTED ONLY WITHOUT PAYMENT METHOD** |
| Provision isolated TiDB Cloud Starter staging cluster (`ap-southeast-1`) | No | **Yes** (`<= 5` free clusters/org) | **NO** | **None** (`$0` spend limit / no card throttles at cap) | **PERMITTED IF ORG `< 5` CLUSTERS** |
| Onboard custom domain on Resend Free | No | **Yes** | **No** | **None** (pauses at `100/day`, `3000/mo`) | **PERMITTED WITH AUTHORIZATION** |
| **Purchase ICANN domain (`.com`/`.in`/`.org`) or Namecheap Student `.me` requiring checkout card verification** | No | Yes | **YES** (payment / checkout card) | Paid registration / Year-2 paid renewal | **PROHIBITED** *(requires explicit user policy waiver / budget approval)* |

---

## 7. Dependency-Ordered Execution Sequence & Explicit Gates

```text
[Phase A: Local-Only Code & Test Remediation]
   |-- Gate 1: All backend + frontend offline tests pass with keep-alive, trust-proxy,
   |           email-config readiness guard, AbortError/TimeoutError, and host-only cookie tests
   v
[Phase B: Provider Policy Check Confirmation (No Changes Needed if Fresh from 1.23G-I)]
   |-- Gate 2: Explicit user authorization to register $0 free domain + zero-card cloud services
   v
[Phase C: Domain Registration & Authoritative DNS Verification (.pp.ua primary; DNSSEC OFF)]
   |-- Gate 3: Public resolvers cleanly show NS, unsigned DNSSEC, low TTL, zero AAAA on `api`,
   |           single SPF on `<send-sub>`, and Grey Cloud targets BEFORE clicking Verify anywhere
   v
[Phase D: Isolated Database Setup (TiDB Cloud Starter ap-southeast-1; <= 5 org quota)]
   |-- Gate 4: `000_phase0_core.sql` + `001_auth_sessions.sql` applied; least-privilege `.stage_app` role;
   |           strict TLS verified; protected `chatzy-db` untouched
   v
[Phase E: Cloud Deployment & TLS Verification (Cloudflare Pages + Render Free Singapore)]
   |-- Gate 5: Both HTTPS certs live; `/api/ready = 200`; `TRUST_PROXY_HOPS` calibrated live via RFC 5737 probe;
   |           `keepAliveTimeout` no-502 burst check & >15m cold-wake recovery pass privately
   v
[Phase F: Email & Transactional OTP Verification (Resend DNS Verified + Single Inbox Smoke)]
   |-- Gate 6: DKIM/SPF/DMARC verified; `503` rollback safe; single OTP delivered & verified cleanly
   |           including consenting institutional M365/Google test inbox (or blocked -> escalate domain change)
   v
[Phase G: Multi-Browser E2E & Security Confirmation (Chrome, Safari ITP, Firefox ETP Strict)]
   |-- Gate 7: Host-only `SameSite=Lax` persistence, logout clearing, Origin/CORS `403`,
   |           `0` WebSockets in Phase 0, and `test:integration` pass -> Ready for Limited Student QA Authorization
```

### Phase Breakdown by Category
1. **Local-Only Remediation (`Phase A`):** `keepAliveTimeout`/`headersTimeout` configuration + `emailDeliveryConfigured` / optional strict boot guard + missing unit tests (`Section 2.2`). Zero network/account dependencies.
2. **Documentation / Provider Research (`Phase B`):** Completed cleanly in Steps 1.23G–1.23I (`2026-12-24`); re-verify pricing/limits only if >30 days pass before provisioning.
3. **Domain-Dependent Verification (`Phase C`):** `.pp.ua` (or fallback `dpdns.org`) activation, Cloudflare/HE.net `NS` delegation, unsigned `DNSSEC`, zero `AAAA` on `api`, public resolver verification.
4. **Database-Dependent Verification (`Phase D`):** TiDB Cloud Starter staging creation (`ap-southeast-1`), `000`+`001` migrations, `.stage_app` grants, Render Singapore outbound connectivity.
5. **Cloud-Dependent Verification (`Phase E` & `Phase F`):** Pages custom domain + `VITE_API_URL` build, Render custom domain (`Grey Cloud`), `TRUST_PROXY_HOPS` calibration, LB keep-alive stability, cold wake, Resend verification & single-OTP/inbox placement check.
6. **Browser-Dependent Verification (`Phase G`):** Chrome, Safari ITP, Firefox ETP Strict cookie lifecycle, CSRF/`Origin` rejections, CSP violation zero-console checks, and disabled-mode `0`-socket verification.

---

## 8. Final Decision & Next Smallest Safe Step

- **Final Decision:** **`STEP1.23I_PLAN_READY_WITH_BLOCKERS`**
  - *Justification:* Every open engineering, DNS, proxy, timeout, cookie, email, and zero-cost boundary blocker from Steps `1.23G`–`1.23H` is mapped to concrete evidence requirements, offline remediation targets, and gated live verification procedures. Staging cannot be authorized yet because the local runtime/test gaps (`keepAliveTimeout`, `TRUST_PROXY_HOPS` tests, email boot diagnostics, `AbortError`/`TimeoutError`, HTTP cookie header tests) and external live blockers (`B-01`–`B-05`) remain open.
- **Smallest Safe Next Step:**  
  Authorize **Phase A (Local-Only Code and Test Remediation)**:
  1. Add reverse-proxy-safe `keepAliveTimeout` (`120000 ms`) & `headersTimeout` (`120500 ms` / `> keepAliveTimeout`) on Express `httpServer` creation while verifying `closeIdleConnections()` drain bounds.
  2. Add non-secret email configuration readiness visibility (plus optional fail-closed staging env flag) without coupling `/api/ready` to external Resend uptime.
  3. Add offline regression tests for `AbortError`/`TimeoutError`, `TRUST_PROXY_HOPS > 0` right-to-left `X-Forwarded-For` quota isolation, raw host-only `Set-Cookie` headers, and cross-origin mutation `Origin` rejections.
  4. Re-run `npm --prefix backend test` and `npm --prefix frontend test` cleanly before requesting any domain or cloud authorization.
