# Step 1.23G.2 — Free Domain Architecture and Email Compatibility Planning

**Date:** 2026-12-24  
**Branch:** `feature/phase1-step1.6`  
**Inputs:**  
- [STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md) (`STEP1.23G_FEASIBLE_WITH_BLOCKERS`)  
- [STEP1.23G1-FREE-DOMAIN-FEASIBILITY-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G1-FREE-DOMAIN-FEASIBILITY-REPORT.md) (`STEP1.23G1_FEASIBLE_WITH_BLOCKERS`)  
**Restrictions Honored:** Planning and read-only source inspection only. Zero domains registered; zero DNS/NS changes; zero Cloudflare/Resend/Render/TiDB actions; zero emails sent; zero source or `.env` modifications; zero payment entries; zero Git commits or pushes.  

**Final Status:** **`STEP1.23G2_PLAN_READY_WITH_BLOCKERS`**

> **Executive Summary:**  
> ChatZy's codebase already supports a decoupled `app.<candidate-domain>` + `api.<candidate-domain>` deployment topology **with zero application code changes** and **zero weakening of `HttpOnly`, `Secure`, `SameSite=Lax`, CORS, CSP, or Origin protections**. Under this plan, **`.pp.ua`** (`nic.ua` free registry) is selected as the **primary zero-cost staging candidate** and **DigitalPlat FreeDomain (`dpdns.org`)** as the **fallback**, delegated to **Cloudflare Free DNS** (or external DNS such as Hurricane Electric `dns.he.net` if needed).  
> The architecture plan is complete and reproducible (`PLAN_READY`), **but go-live remains gated (`WITH_BLOCKERS`)** on live provider-side verification of Resend anti-abuse domain acceptance, institutional (`.edu`/`.ac.in`) inbox deliverability, Render `TRUST_PROXY_HOPS` / `keepAliveTimeout` calibration, and isolated TiDB Starter staging provisioning.

---

## 1. Proposed Hostname & Runtime Architecture (Task 1)

### 1.1 Hostname Topology (No Provider Acceptance Assumed)

Let `<candidate-domain>` be the registered second-level label on a PSL-recognized suffix (primary: `<name>.pp.ua`; fallback: `<name>.dpdns.org`):

| Logical Component | Proposed Hostname | Target Platform | `eTLD+1` / Origin Relationship | Documented vs. Unverified Status |
|---|---|---|---|---|
| **Web Frontend** | `https://app.<candidate-domain>` | Cloudflare Pages Free (`<pages-project>.pages.dev`) | Registrable domain `<candidate-domain>`; **Cross-Origin / Schemefully Same-Site** with API | **Documented:** Pages allows custom subdomain via Cloudflare DNS or external DNS `CNAME`. **Unverified live:** SSL DCV completion under chosen free suffix. |
| **API & WebSocket Backend** | `https://api.<candidate-domain>` (`wss://api.<candidate-domain>`) | Render Free (`<render-service>.onrender.com`, `singapore`) | Registrable domain `<candidate-domain>`; **Cross-Origin / Schemefully Same-Site** with Web | **Documented:** Render allows custom subdomain via `CNAME`, zero `AAAA` records, DNS-only initially, auto Let's Encrypt TLS. **Unverified live:** Render domain verification on `.pp.ua` / `dpdns.org`, LB timeouts, `TRUST_PROXY_HOPS`. |
| **Transactional Email Sender** | `<send-sub>.<candidate-domain>` (e.g., `send.<candidate-domain>`) or `<candidate-domain>` | Resend Free (`https://api.resend.com/emails`) | Aligned organizational domain (`<candidate-domain>`) | **Documented:** Subdomain `DKIM` (`TXT`) + Bounce/SPF (`MX` + `TXT`) + `_dmarc` (`TXT`). **Unverified live:** Resend anti-abuse acceptance of `.pp.ua` / `dpdns.org` and `.edu` inbox placement. |

### 1.2 Exact Configuration Contract

- **Cloudflare Pages Custom Domain:**
  - Connect custom domain `app.<candidate-domain>` in the Cloudflare Pages project dashboard.
  - **Preferred DNS Mode (Cloudflare Free Zone):** Delegate `<candidate-domain>` `NS` records to Cloudflare's assigned nameservers (`<ns1>`, `<ns2>`), then let Pages manage or point `app` `CNAME -> <pages-project>.pages.dev`. Ensure Cloudflare SSL/TLS overview is **Full** or **Full (Strict)** (never *Flexible*, which breaks HTTPS or causes redirect loops).
  - **External DNS Mode (Fallback if Cloudflare zone addition raises Error `1099`):** Keep `<candidate-domain>` authoritative on an external free DNS provider (e.g., `dns.he.net`), point `app` `CNAME -> <pages-project>.pages.dev`, and add Cloudflare's DCV/ownership validation `TXT` token (`developers.cloudflare.com/pages/configuration/custom-domains/`).
- **Render Custom Domain:**
  - Add `api.<candidate-domain>` in Render Service Settings -> Custom Domains (`Render Free` allows up to `2` custom domains/workspace).
  - Point `api` `CNAME -> <render-service>.onrender.com` with **zero `AAAA` records** anywhere on `<candidate-domain>` or `api.<candidate-domain>` (Render does not support IPv6).
  - Leave `api` **DNS-only (Grey Cloud)** during verification so Render's TLS-ALPN/HTTP validation reaches Render directly; **keep `api` Grey Cloud after verification in Phase 0** so Cloudflare proxy/O2O does not shift rightmost `X-Forwarded-For` proxy hops unexpectedly.
- **Frontend Build & CSP (`VITE_API_URL`):**
  - Build command sets `VITE_API_URL=https://api.<candidate-domain>` (bare `https://` origin, no path/trailing slash).
  - Validated fail-closed by `validateBuildApiUrl()` / `assertProdClientApiUrl()` ([prod-origin.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/prod-origin.js#L38), [build-config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/build-config.js#L18-L39)).
  - At bundle time, `cloudflareHeadersPlugin` ([vite.config.js:11-26](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/vite.config.js#L11-L26)) runs `renderCloudflareHeaders({ apiOrigin })` ([build-config.js:44-87](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/build-config.js#L44-L87)), writing `dist/_headers` with `connect-src 'self' https://api.<candidate-domain> wss://api.<candidate-domain>`, `script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, `max-age=0, must-revalidate` on `/` & `/index.html`, and immutable `/assets/*` caching.
- **Backend Environment Variables (Render Phase 0):**
  - `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=<render-injected>`, `DB_SSL=true`, `MATCHMAKING_ENABLED=false` ([config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L14-L39)).
  - `WEB_ORIGINS=https://app.<candidate-domain>` ([config.js:76](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L76)).
  - `COOKIE_SAMESITE=lax` ([config.js:83](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L83)).
  - `TRUST_PROXY_HOPS=<live-calibrated-integer>` *(currently `0` default; live probe required before multi-user access)*.
  - `ALLOWED_COLLEGE_DOMAINS=<comma-separated-staging-college-domains>`.
  - `RESEND_API_KEY=<resend-secret-api-key>`, `EMAIL_FROM=<display-name> <noreply@<send-sub>.<candidate-domain>>`.
  - Dedicated staging `JWT_SECRET`, `OTP_HMAC_KEY` (each >= 32 chars and distinct), and staging TiDB credentials (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`).

---

## 2. DNS Record Plan (Task 2)

Every value enclosed in `<...>` is provider-generated at setup time (do not invent targets).

### 2.1 Parent Registry Delegation (`nic.ua` / `.pp.ua` or DigitalPlat)

| Record Plane | Name / Zone | Type | Target / Value | Notes |
|---|---|---|---|---|
| **Authoritative Delegation** | `<candidate-domain>` | `NS` | `<provider-ns-1>` ... `<provider-ns-n>` *(e.g. Cloudflare assigned `ns1`/`ns2`, or HE.net `ns1..ns5.he.net`)* | At `.pp.ua`, activate via SMS/Telegram within `5` days of registration (`nic.ua`); ensure `DNSSEC` starts disabled unless deliberately configured end-to-end. |

### 2.2 Authoritative DNS Zone Records (`<candidate-domain>` Zone)

| Purpose | Record Type | Host / Name *(relative to `<candidate-domain>`)* | Value / Target | Priority | Cloudflare Proxy Status *(if Cloudflare DNS used)* | Why Proxy Rule Applies |
|---|---|---|---|---|---|---|
| **IPv6 Removal (Render Safety)** | `AAAA` | `@`, `app`, `api` | *(Must have ZERO `AAAA` records on Render-routed names)* | — | N/A | Render does not support IPv6; stray `AAAA` records break verification & cause routing loops. |
| **Frontend Custom Subdomain** | `CNAME` | `app` | `<pages-project>.pages.dev` | — | **Proxied (Orange)** *(optional once Cloudflare Pages custom domain finishes validating)* or DNS-Only on external DNS | Connects `app.<candidate-domain>` to Cloudflare Pages edge. |
| **Frontend DCV / ACME TXT** *(if using external DNS for Pages)* | `TXT` | `<provider-generated-host, e.g. _cf-custom-hostname.app / _acme-challenge.app>` | `<provider-generated-validation-token>` | — | **DNS-Only (Unproxied)** | Required only if zone is hosted on external non-Cloudflare DNS during Pages validation. |
| **Backend Custom Subdomain** | `CNAME` | `api` | `<render-service>.onrender.com` | — | **DNS-Only (Grey Cloud) — MANDATORY initially & recommended continuously** | Required so Render TLS-ALPN/HTTP cert validation hits Render LB directly; keeping Grey Cloud preserves deterministic `TRUST_PROXY_HOPS`. |
| **Resend DKIM Auth** | `TXT` | `<provider-generated, e.g. resend._domainkey or resend._domainkey.<send-sub>>` | `<provider-generated-p=DKIM-public-key>` | — | **DNS-Only (Grey Cloud)** | Cryptographic DKIM signature verification fails or stalls if masked behind proxy assumptions / wrong host scope. |
| **Resend Bounce / Return-Path** | `MX` | `<provider-generated-send-subdomain, e.g. send>` | `<provider-generated, e.g. feedback-smtp.<region>.amazonses.com>` | `<provider-generated, e.g. 10>` | **DNS-Only (Grey Cloud)** | Mail routing records (`MX`) cannot be HTTP-proxied; must resolve directly for Resend verification & bounce processing. |
| **Resend SPF Authorization** | `TXT` | `<provider-generated-send-subdomain, e.g. send>` | `<provider-generated, e.g. v=spf1 include:amazonses.com ~all>` | — | **DNS-Only (Grey Cloud)** | Must match exact Resend return-path host so SPF passes and aligns for subdomains. |
| **DMARC Policy** | `TXT` | `_dmarc` *(and optionally `_dmarc.<send-sub>` if isolating reporting/strictness)* | `v=DMARC1; p=none; rua=mailto:<ops-dmarc-mailbox>;` | — | **DNS-Only (Grey Cloud)** | Initial monitoring policy (`p=none`) avoids unintended bounce while proving DKIM/SPF alignment; tighten to `quarantine`/`reject` after verification. |
| **Resend Link/Open Tracking** *(Recommend: OFF)* | `CNAME` | `<optional, e.g. links>` | `<provider-generated-tracking-target>` | — | **DNS-Only (Grey Cloud)** | Recommend keeping click/open tracking **disabled** on OTP emails to minimize phishing/link-rewriting flags; if enabled, must stay Grey Cloud. |

---

## 3. Email Compatibility Plan (Task 3)

Inspected [backend/src/mailer.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js), [backend/src/config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js), [backend/src/auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js), and [backend/tests/delivery.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/delivery.test.js):

### 3.1 Adapter & Environment Compatibility
- **Existing Resend Adapter Support:** `sendVerificationEmail(email, otp)` ([mailer.js:18-45](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js#L18-L45)) is **domain-agnostic** and requires zero code changes for `.pp.ua` or `dpdns.org`. It calls `https://api.resend.com/emails` via `POST` (`10,000 ms` `AbortSignal.timeout`), rejecting placeholder `@your-verified-domain.com`, missing `@`, whitespace/control characters in `RESEND_API_KEY`, or CR/LF injection in `EMAIL_FROM` (`hasValidEmailDeliveryConfig`, [mailer.js:9-16](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js#L9-L16)).
- **Required Variables:** `RESEND_API_KEY` and `EMAIL_FROM` ([config.js:101-102](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L101-L102)). Note `DEV_PRINT_OTP` is unconditionally ignored in production ([config.js:103](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L103): `nodeEnv !== 'production' && ...`, and `Dockerfile` sets `DEV_PRINT_OTP=false`).
- **Sender Alignment Rule:**
  - `EMAIL_FROM` **must** use the verified domain or subdomain configured in Resend (e.g., `chatZy <noreply@<send-sub>.<candidate-domain>>` if `<send-sub>.<candidate-domain>` is verified, or `@<candidate-domain>` if the domain root is verified with a `send` subdomain for SPF/MX). Mismatched `From:` triggers Resend `403`.
  - **SPF / DKIM / DMARC Alignment:**
    - When Resend signs DKIM for `<send-sub>.<candidate-domain>` (or `<candidate-domain>`) and sets the Return-Path to `send.<candidate-domain>`, **both DKIM and SPF align organizationally under DMARC** (`<candidate-domain>` matches across `From:`, `DKIM d=`, and Return-Path `MX`/`SPF`), provided `_dmarc.<candidate-domain>` exists (`p=none` initially) and Cloudflare DNS proxy is **Grey Cloud**.

### 3.2 Error Handling & Failure Safety ([auth-routes.js:96-112](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L96-L112))
- `/api/auth/request-otp` commits the HMAC-SHA256 OTP row inside a `FOR UPDATE` transaction (`60s` cooldown, `5/15m` route rate limit, window cap) **before** calling `sendVerificationEmail(email, code)`.
- If Resend returns non-2xx or times out:
  1. `mailer.js` cancels the response stream and throws scrubbed `EMAIL_PROVIDER_ERROR` (status code only; never logs OTP, API key, or recipient email).
  2. `auth-routes.js` logs only `safeErrorCode(error)` (`EMAIL_NOT_CONFIGURED` or `EMAIL_PROVIDER_ERROR`), executes hash-scoped cleanup `DELETE FROM verification_otps WHERE email=? AND otp_hash=?` (never deleting a concurrent newer OTP), and responds with HTTP **`503`** (`Verification email could not be sent. Please try later.`).

### 3.3 Offline Tests Available Without Sending Email
- **Existing Email Delivery & Auth Contract Tests (`npm --prefix backend test` / [delivery.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/delivery.test.js)):**
  1. `hasValidEmailDeliveryConfig()` rejects empty config, control/newline header injection, missing `@`, and `@your-verified-domain.com` cleanly (`EMAIL_NOT_CONFIGURED`, zero outbound `fetch` calls).
  2. Valid candidate-domain `EMAIL_FROM` (e.g., `chatZy <verify@send.<candidate-domain>>`) passes payload formatting assertions (`Bearer` auth header, JSON body, `AbortSignal`, stream `.cancel()`, scrubbed errors).
  3. Subprocess production test confirms `NODE_ENV=production` disables `DEV_PRINT_OTP` even when overridden in env, verifies `503` + hash-scoped DB cleanup on Resend `502`, and proves `FOR UPDATE` lock serialization prevents duplicate sends under concurrent `/request-otp` requests (`200` + `429`).
- **Additional Offline Pre-Authorization Checks (Zero Live Email / Zero DB):**
  - Run `config.test.js` assertions against candidate env shape (`WEB_ORIGINS`, `COOKIE_SAMESITE=lax`, `EMAIL_FROM`, `MATCHMAKING_ENABLED=false`).
  - Run `frontend` production build validation against `VITE_API_URL=https://api.<candidate-domain>` (similar to `hosting-stage2.test.js`) to inspect the emitted `_headers` CSP (`connect-src 'self' https://api.<candidate-domain> wss://api.<candidate-domain>`) and verify zero localhost strings in the bundle.

---

## 4. Authentication & Browser Security Compatibility (Task 4)

Verified directly across [session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js), [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js), [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js), [socket.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js), [prod-origin.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/prod-origin.js), [build-config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/build-config.js), and [controller.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/controller.js):

1. **Session Cookie Security (`session.js:13-19`, `config.js:83-86`):**
   - `COOKIE_SAMESITE=lax` (`httpOnly: true`, `secure: true` under `NODE_ENV=production`, `path: '/'`, `maxAge: 7d`, **no `Domain` attribute**).
   - Stored as a **host-only cookie** on `api.<candidate-domain>` — unreachable to client JavaScript on `app.<candidate-domain>` and isolated from other PSL tenants (`other.<suffix>`).
   - Because `app.<candidate-domain>` and `api.<candidate-domain>` share `eTLD+1 = <candidate-domain>` and `https://` scheme, browsers classify API `fetch(..., { credentials: 'include' })` and Socket.IO calls as **schemefully same-site** and transmit the cookie without requiring `SameSite=None` or setting `Domain=`.
   - `POST /api/auth/logout` revokes `auth_sessions` in DB first and clears the cookie with identical attributes (`auth-routes.js:180-185`).
2. **CORS & CSRF / Origin Defense (`runtime.js:99-115`):**
   - `cors` allows only exact origins in `WEB_ORIGINS` (`https://app.<candidate-domain>`) with `credentials: true`. Unexpected origins trigger HTTP `403` (`Forbidden origin`).
   - Explicit middleware rejects any non-`GET/HEAD/OPTIONS` request carrying an `Origin` header not in `webOrigins` (`403`), reinforcing `SameSite=Lax` + JSON `Content-Type` CSRF boundaries.
3. **WebSocket / Socket.IO Transport (`socket.js:6-44`, `controller.js:505-516`):**
   - Client connects to `https://api.<candidate-domain>` using `transports: ['polling', 'websocket']`, `withCredentials: true`, `forceNew: true`, `retries: 0`.
   - Server enforces `cors: { origin: webOrigins, credentials: true }`, checks `socket.handshake.headers.origin` against `origins` (`Forbidden origin`), extracts the host-only session cookie via `readCookie(socket.handshake.headers.cookie, COOKIE_NAME)`, and authenticates against `auth_sessions`.
   - **Phase 0 Note:** While `MATCHMAKING_ENABLED=false`, `/api/health` omits `availability` (`runtime.js:146`), so `controller.js` (`checkHealth()` / `ensureConnected()`) keeps active WebSockets at `0` (`disabled` screen). When `wss://api.<candidate-domain>` *is* used, both `_headers` CSP (`connect-src 'self' https://api.<candidate-domain> wss://api.<candidate-domain>`) and Cloudflare/Render WebSocket upgrades permit it cleanly without weakening security headers (`X-Frame-Options: DENY`, `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`).
4. **Proxy Trust Preservation (`config.js:81`, `runtime.js:98`):**
   - Keeping `TRUST_PROXY_HOPS` unset/`0` offline avoids accidental local loosening; setting the exact live-verified right-to-left hop integer on Render (`TRUST_PROXY_HOPS=N` under `NODE_ENV=production`) activates per-IP `/api` (`150/15m`), `/request-otp` (`5/15m`), and `/verify-otp` (`20/15m`) quotas safely.

---

## 5. Domain Selection Comparison & Decision (Task 5)

| Criterion | `.pp.ua` *(Primary Staging Candidate)* | DigitalPlat `dpdns.org` *(Fallback)* | EU.org `in.eu.org` / `eu.org` *(Deferred)* |
|---|---|---|---|
| **Registration Reliability** | Deterministic (`nic.ua`: max `3`/mo per phone; SMS or Telegram `@ppuabot` within `5` days) | Moderate (free GitHub verification / KYC loops fluctuate by extension availability) | Low/Non-deterministic (manual volunteer queue routinely pending months to years) |
| **Commercial SaaS Permission** | Allowed for individuals/orgs without registry ban (`public WHOIS`, zero SLA) | Hobby/open-source/student AUP (`EdgeAlphix LLC` automated suspension risk; unsuitable for production SaaS) | Commercial accepted *"only as a very last resort"* (`nic.eu.org/genpolicy.html`) |
| **DNS Delegation (`NS`)** | Full external `NS` delegation | Full external `NS` delegation | Full external `NS` delegation *(requires active `NS`/`SOA` before request)* |
| **Cloudflare Compatibility** | Strong (established PSL suffix under `ua`; supports Cloudflare DNS zone + Pages + DCV) | Conditional (`dpdns.org` on PSL; newer extensions risk Cloudflare `1099` PSL lag) | Conditional (requires external `NS`/`SOA` first; periodic Error `1099` reports) |
| **Render Compatibility** | `CNAME` + Let's Encrypt TLS once `AAAA` omitted *(live verification needed)* | `CNAME` + Let's Encrypt TLS once `AAAA` omitted *(live verification needed)* | `CNAME` + Let's Encrypt TLS once active *(live verification needed)* |
| **Resend Compatibility** | Full `DKIM`/`SPF`/`DMARC`/`MX` DNS capability *(Resend acceptance & `.edu` deliverability live unverified)* | Full DNS capability after `NS` delegation *(higher abuse-reputation filtering risk; live unverified)* | Full DNS capability after `NS` delegation *(live unverified)* |
| **Reputation & Suspension Risk** | Moderate (free registry carries non-zero `.edu`/M365 spam-folder risk & public WHOIS; zero SLA) | Elevated (free community registry targets heavy abuse -> AUP revoke / ISP blacklist risk) | Low-Moderate registry abuse, but non-existent support & zero SLA |
| **Long-Term Reliability** | **Staging/QA only** (not recommended for public production SaaS launch) | **Staging fallback only** (not suitable for long-term production) | **Not reliable** unless already approved & non-commercial |

- **Selected Primary Candidate (Zero-Cost Phase 0 Staging):** **`.pp.ua`** via `nic.ua` (deterministic registration path, PSL isolation, full Cloudflare DNS + Pages + Render compatibility on paper, no ToS ban).
- **Selected Fallback:** **DigitalPlat `dpdns.org`** (use only if `.pp.ua` phone/Telegram activation fails in operator's region or `.pp.ua` faces provider rejection).
- **Critical Production Caveat:** Neither `.pp.ua` nor `dpdns.org` provides commercial registrable ownership, registrar support, or strong `.edu`/`.ac.in` sender reputation. If staging reveals Resend domain rejection or college inbox quarantine, purchase a standard ICANN domain (e.g., `.in` / `.com` / `.org`); migrating the config requires zero application code changes.

---

## 6. Provider-Specific Uncertainties, Rollback Plan & Pre-Authorization Prerequisites (Task 6)

### 6.1 Unverified Provider Behaviors (Must Be Verified Live Only)
1. **Resend Domain Acceptance & College Deliverability:** Whether Resend accepts `.pp.ua` (or fallback `dpdns.org`) verification without `403`/anti-abuse rejection, and whether university Microsoft 365 / Google Workspace gateways deliver OTPs to Inbox rather than Junk/Quarantine.
2. **Cloudflare / Render Zone & TLS Provisioning:** Exact issuance of Pages custom-domain cert and Render Let's Encrypt cert on `<name>.pp.ua` / `dpdns.org`.
3. **Render Proxy & Runtime Behavior (`G-02`, `G-03`, `G-05`):** Exact `TRUST_PROXY_HOPS` count, Node `keepAliveTimeout` (`5s` default) `502` behavior under Render LB, and Render Free `0.1` vCPU cold-wake latency (`STEP1.23G`).

### 6.2 Clean Rollback Plan (Domain, DNS, Email, App Config)
If primary `.pp.ua` verification, TLS provisioning, Resend acceptance, or institutional inbox deliverability fails:
1. **Do NOT relax cookie or Origin security** (never set `COOKIE_SAMESITE=none`, never enable `DEV_PRINT_OTP`, never widen `WEB_ORIGINS` to `*` or `.pages.dev`).
2. **Switch Domain Namespace cleanly via config only:**
   - Pause/remove custom domains (`app`, `api`) in Cloudflare Pages & Render; remove domain entry in Resend.
   - Re-run the exact same architecture with **Fallback `dpdns.org`** (or a standard ICANN domain if Resend/`.edu` spam filters reject all free PSL suffixes):
     - Delegate `<fallback-domain>` DNS `NS` -> recreate `app`, `api`, and Resend `TXT`/`MX` records -> re-attach `app` (Pages) & `api` (Render) -> verify Resend domain -> rebuild frontend with `VITE_API_URL=https://api.<fallback-domain>` -> update Render `WEB_ORIGINS=https://app.<fallback-domain>` and `EMAIL_FROM`.
3. **Total App Fallback Safety:** Because `MATCHMAKING_ENABLED=false`, there are zero sticky matchmaking rooms or persisted host ties; all DB tables store neutral `users.email`, `users.college_domain`, `verification_otps`, and `auth_sessions` rows decoupled from the API host name.

### 6.3 Exact Prerequisites Before Requesting Staging Authorization
1. **Operator Choice & Ownership Check:** Confirm operator consent to register/activate `.pp.ua` via `nic.ua` (phone + Telegram `@ppuabot`) or fallback `dpdns.org` (GitHub), OR choose to supply an owned ICANN domain directly.
2. **Code/Runtime Prerequisite Fixes Ready (`G-02` + `G-03`):**
   - Agree on `keepAliveTimeout` / `headersTimeout` policy ([STEP1.23G](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md)) and live RFC 5737 `X-Forwarded-For` calibration procedure for `TRUST_PROXY_HOPS`.
3. **Isolated TiDB & Secrets Prepared (`G-04`):**
   - Dedicated Singapore TiDB Cloud Starter staging database (within 5-cluster org limit), migrated via `000_phase0_core.sql` + `001_auth_sessions.sql` with least-privilege runtime role, fresh `JWT_SECRET` / `OTP_HMAC_KEY`, and `RESEND_API_KEY`.
4. **Offline Gate Clean:** Confirm `backend` (`npm --prefix backend test`) and `frontend` (`npm --prefix frontend test`) suites pass before any staging rollout step begins.
5. **Single-Tester Private Verification First:** Verify TLS certs, `Set-Cookie` (`SameSite=Lax; Secure; HttpOnly`), Resend domain verification, single non-bulk OTP inbox delivery, `/api/ready`, and cold-start flow privately before opening staging to any external student testers.
