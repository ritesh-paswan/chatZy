# Step 1.23G — Zero-Cost Phase 0 Infrastructure Feasibility Audit

**Date:** 2026-12-24  
**Branch:** `feature/phase1-step1.6`  
**Audit Scope:** Strictly Read-Only Research & Architecture Feasibility Assessment (`$0` Budget, No Credit Card) following [STEP1.23F-INDEPENDENT-PHASE0-READINESS-AUDIT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23F-INDEPENDENT-PHASE0-READINESS-AUDIT.md) (`STEP1.23F_READY_WITH_BLOCKERS`)  
**Actions Taken:** Read-only official provider documentation verification and repository inspection only. Zero source, test, configuration, `.env`, database, email, DNS, Render, TiDB, Cloudflare, or Git changes were executed beyond creating this report.  
**Authorization Note:** This report performs feasibility evaluation only and does not authorize provisioning cloud resources, sending live emails, connecting to databases, or deploying to staging/production.  

**Final Decision:** **`STEP1.23G_FEASIBLE_WITH_BLOCKERS`**

> **Executive Answer (Plain Language):**  
> ChatZy's Phase 0 compute, CDN, TLS, database, and transactional email layers (**Cloudflare Pages Free + Render Free Singapore + TiDB Cloud Starter + Resend Free**) can operate at **$0/month with no credit card** and hard-stop/throttle at free caps instead of auto-billing. However, **end-to-end multi-user Phase 0 staging cannot currently go live at strictly $0 with zero already-owned domain and no credit card**, because **two independent production requirements both mandate DNS control over a non-PSL custom domain**: (1) cross-browser `SameSite=Lax` authentication cookies between Cloudflare Pages and Render, and (2) verified `SPF`/`DKIM`/`DMARC` identity for Resend/Brevo/Mailjet to deliver OTP emails to external users and institutional college inboxes. Even if a domain is obtained, Phase 0 staging remains blocked by **three technical/provisioning prerequisites**: live `TRUST_PROXY_HOPS` calibration, Node `keepAliveTimeout` adjustment behind Render's load balancer, and provisioning an isolated staging TiDB database and runtime secrets.

---

## 1. Full $0 Feasibility Model Matrix

| Component / Area | Evaluated Free Option | Monthly Cost | Credit Card Required? | Auto-Billing Risk on Overage | Hard Limits & Operational Behavior | Status |
|---|---|---|---|---|---|---|
| **Frontend Static Hosting & CDN** | Cloudflare Pages Free | **$0** | **No** | **None documented on Free** *(static CDN unlimited bandwidth)* | Unlimited bandwidth/requests; `500` builds/month (`1` concurrent); `100` custom domains/project; subdomain `CNAME` supported without moving apex DNS. | **PASS** *(if custom domain owned)* |
| **Backend API Service** | Render Free (`singapore` region) | **$0** | **No** | **None** *(no card = hard service suspension until next monthly cycle)* | `512 MB` RAM, `0.1` vCPU, `750` workspace hrs/mo, `5 GB/mo` outbound bandwidth, `2` custom domains + auto TLS; `15m` idle spin-down (`~1 min` wake); zero-downtime overlapping deploy on update. | **CONDITIONAL** *(proxy hops, keep-alive, `0.1` CPU cold boot unverified live; Phase 0 only)* |
| **Separate Staging Database** | TiDB Cloud Starter (`ap-southeast-1`) | **$0** | **No** *(up to 5 free Starter clusters/org)* | **None** *(without card & spend limit > $0, exceeding RU denies/throttles until reset)* | MySQL/TiDB compatible (`mysql2`); up to `5` free Starter instances/org; per instance `5 GiB` row + `5 GiB` columnar + `50M` RUs/mo, `400` conns; built-in third-party CA TLS; fixed `1-day` automatic daily backup retention; auto scales to zero when idle. | **CONDITIONAL** *(PASS on specs; depends on org staying within 5-cluster free cap & CIDR/connectivity from Render Singapore)* |
| **OTP Transactional Email** | Resend Free (`mailer.js` native) | **$0** | **No** | **None** *(pauses / returns rate-limit cap error; no auto-upgrade)* | `3,000` emails/month, `100` emails/day, `3` verified domains, `30-day` log retention. **Default `resend.dev` cannot send live OTPs to external testers/students.** Alternatives (Brevo/Mailjet) also reject `@gmail.com` senders and require domain DKIM/DMARC + code changes. | **BLOCKED WITHOUT DOMAIN** *(PASS only for owner-only self-smoke via `resend.dev`)* |
| **Same-Site Custom Domain Topology** | Custom subdomain pair (`app-staging.<domain>` + `api-staging.<domain>`) vs free PSL subdomains | **$0 only if user already owns domain** *(~year-1 promo caveats below)* | Free subdomains: **No**; Student Pack `.me` Yr 1: **Often Yes at checkout** | PSL subdomains: **None**; `.me` Yr 2 renewal: **Paid auto-renew unless cancelled** | `.pages.dev` & `.onrender.com` are on Public Suffix List (`SameSite=Lax` breaks). `duckdns.org` lacks custom `CNAME`/multi-TXT; `is-a.dev` bans SaaS/multi-user apps; `eu.org` has weeks-to-year+ manual review backlog. | **BLOCKED AT STRICT $0 / NO-DOMAIN** |
| **Render Reverse Proxy Rate-Limit Safety** | `TRUST_PROXY_HOPS` ([config.js:81](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L81), [runtime.js:98](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L98)) | N/A | N/A | N/A | Default `0` disables `trust proxy` (all users share Render edge IP -> global quota DoS); guessing wrong `N` risks `X-Forwarded-For` spoofing bypass. Requires live probe on Render. | **UNKNOWN / SECURITY BLOCKER** |
| **Node HTTP Keep-Alive vs Render LB** | `http.createServer(app)` ([runtime.js:581,1026](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L581)) | N/A | N/A | N/A | Node default `keepAliveTimeout = 5000 ms`, `headersTimeout = 60000 ms`. Render docs flag `502` / reset races with low Node timeouts and suggest e.g. `120000`/`120500`, without publishing exact LB idle timeout constant. | **UNKNOWN / AVAILABILITY RISK** |

---

## 2. Investigation 1 — Separate Staging Database ($0, No Card, Compatibility, TLS, Backups)

### 2.1 Candidate Comparison

| Provider & Plan | Engine & `mysql2` Compatibility | $0 Free Tier? | No Credit Card? | Zero Auto-Billing Guarantee | TLS / Render Singapore Reachability | Backups & Persistence on Free Tier | Verdict for ChatZy Phase 0 |
|---|---|---|---|---|---|---|---|
| **TiDB Cloud Starter** | TiDB (MySQL-compatible; native `mysql2`, `?` params, `FOR UPDATE`, existing [000_phase0_core.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/000_phase0_core.sql) & `001_auth_sessions.sql`) | **Yes** (`5 GiB` row + `5 GiB` columnar + `50M RUs/mo`, `400` conns, up to **5 free Starter instances/org**) | **Yes** | **Yes** (throttles/denies at free cap when spend limit is `$0` / no card) | Built-in public third-party CA TLS (compatible with [config.js:107](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L107) strict TLS); AWS Singapore (`ap-southeast-1`) supported | **Fixed 1-day** automatic daily backup retention (`1–30` days requires spending limit > `$0`) | **RECOMMENDED / CONDITIONAL PASS** *(best fit; verify org has `< 5` Starter instances active)* |
| **PlanetScale** | MySQL / Vitess | **No** (Hobby free plan discontinued; lowest paid tier starts at `$5/mo`) | **No** | Paid plan | Paid plan | Paid automated backups | **FAIL ($0 violated)** |
| **Aiven Free** | **PostgreSQL only** (Free MySQL **retired**; MySQL starts at `$5/mo`) | **PostgreSQL: Yes** (`1 GB`, `20` conns); **MySQL: No** | **Yes** (for Postgres Free) | Postgres suspends when idle | N/A (`pg` incompatible) | No HA; single node auto-powers off on idle | **FAIL (MySQL paid; Postgres incompatible)** |
| **Neon Free** | **PostgreSQL only** | **Yes** (`1 GB` total storage, `100 CUh/mo`, scales to zero after `5m`) | **Yes** | Usage capped on Free | TLS included | Native branching / PITR history window on Postgres | **FAIL (Incompatible engine; requires full SQL/driver rewrite)** |
| **Supabase Free** | **PostgreSQL only** | **Yes** (`500 MB` DB, pauses after `7` days inactivity) | **Yes** | Usage capped | TLS included | **None** on Free (backups start on Pro) | **FAIL (Incompatible engine + no free backups + 7d pause)** |
| **Turso Free** | **SQLite / libSQL only** | **Yes** (`5 GB`, `100` DBs) | **Yes** | Quota capped | HTTP/libSQL client | Platform recovery options | **FAIL (Incompatible engine + transaction locking mismatch)** |
| **Railway Free** | Self-deployed MySQL template | **Trial `$5` (30d) -> `$1/mo` non-rollover credit** | Trial: **No** (upgrade needs card) | Sleeps / stops when `$1` exhausted | Container proxy | No managed TiDB-style scheduled point-in-time/daily SaaS backups | **NOT VIABLE** (`$1/mo` credit & un-managed persistence vs TiDB Starter) |
| **Clever Cloud DEV MySQL** | MySQL | **Yes** (`10 MB` cap via `DEV` add-on / free credits) | **Yes** | Stops at cap | Standard | **None** (`DEV` plans explicitly exclude backups) | **FAIL (`10 MB` cap + zero backups)** |
| **Koyeb Free** | **PostgreSQL only** (`50` active hrs/mo, `1 GB`) | **Yes** | **No** (credit card required for account verification) | Hard cap (`50 hrs/mo`) | TLS included | Ephemeral/sleep limit | **FAIL (Card required + Postgres only + `50h/mo` cap)** |

### 2.2 Technical Conclusion — Database
- **TiDB Cloud Starter (`ap-southeast-1` Singapore) is the only viable `$0` cardless staging database** that preserves ChatZy's tested `mysql2` driver, strict TLS verification ([config.js:107](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L107)), transactional row locking (`FOR UPDATE`), and existing `staging-migrator.js` workflow without rewriting the persistence layer.
- **Org Cluster Cap Note:** Official docs cap cardless accounts at **5 free Starter instances per organization**. If the existing `chatzy-db` (protected dev) and `chatzy-step17b-test` (disposable QA) reside in the same org (`2/5` used), creating `1` isolated staging cluster remains inside the `5`-cluster limit (still leaving room; retiring disposable `chatzy-step17b-test` after live Stage 6 preserves `2/5` permanent + staging).
- **Backup Limitation:** Fixed **1-day automatic backup retention** is strictly minimal (acceptable for Phase 0 QA/staging, risky if treated as long-term recoverable user history without periodic logical exports).

---

## 3. Investigation 2 — OTP Email Delivery Without Payment Method

### 3.1 Provider Evaluation

| Provider | Free Allowance ($0, No Card) | Auto-Billing Behavior | Domain Verification Requirement | External / Institutional Delivery Reality (`.edu` / `.ac.in` / M365 / Google Workspace) | Application Code Impact | Status |
|---|---|---|---|---|---|---|
| **Resend Free** | `3,000`/month, `100`/day, `3` domains, `30`-day log retention | Sending pauses at limit (no auto-charge without upgrade) | DNS **`SPF` + `DKIM` + `DMARC`** required to verify any custom domain | Default `resend.dev` test setup restricts delivery to the account owner's email / test sinks (`delivered@resend.dev`, etc.). Cannot send live OTPs to external students without verifying a custom domain. | Native support in [mailer.js:18-45](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js#L18-L45) (`api.resend.com/emails`, `10s` timeout) | **PASS with custom domain / BLOCKED without domain** |
| **Brevo Free** | `300`/day (~`9,000`/mo at steady max), no card | Hard daily pause (resets daily) | **Blocks `@gmail.com` / free webmail senders**; requires custom domain `DKIM` + `DMARC` DNS setup | University Google/Microsoft gateways reject/spam unaligned webmail senders; Brevo branding footer included on free emails. | Requires rewriting `backend/src/mailer.js` + env config | **No advantage without domain** |
| **Mailjet Free** | `6,000`/month, `200`/day, `1,000` contacts, no card | Hard cap pause | **Blocks webmail senders**; custom domain `DKIM` + `DMARC` (and optional custom Return-Path subdomain for strict `SPF` alignment) needed | Free tier includes Mailjet branding; DMARC compliance on strict college mail servers still mandates custom-domain DNS verification. | Requires rewriting `backend/src/mailer.js` + env config | **No advantage without domain** |

### 3.2 Critical Security & Staging Conclusion — Email
- **`DEV_PRINT_OTP` Prohibition:** Enabling `DEV_PRINT_OTP` outside strictly offline local development logs raw OTP tokens into platform logs (disqualified for Phase 0 staging, and already forced off by `ENV DEV_PRINT_OTP=false` in `backend/Dockerfile`).
- **Real OTP Testing Verdict:** Switching from Resend to Brevo or Mailjet **does not bypass custom domain ownership**, because major mailbox providers (Google, Yahoo, Microsoft/institutional gateways) enforce `SPF`/`DKIM`/`DMARC` alignment and Mailjet/Brevo themselves forbid consumer `@gmail.com` `From:` addresses. Without DNS control over a verified domain, **multi-user staging OTP testing is blocked** (only single-developer self-testing to the Resend account owner's address via `resend.dev` is available).

---

## 4. Investigation 3 — Same-Site Custom Domain & Free Subdomain Analysis

### 4.1 Why `.pages.dev` + `.onrender.com` Breaks Session Auth
- In [backend/src/session.js:13-19](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L13-L19) and [backend/src/config.js:83-86](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L83-L86), `COOKIE_SAMESITE` defaults to `'lax'` (`httpOnly: true`, `secure: nodeEnv === 'production'`, `path: '/'`, host-only cookie with no `Domain`).
- Both `pages.dev` and `onrender.com` appear on Mozilla's Public Suffix List (`publicsuffix.org/list/public_suffix_list.dat`), causing browsers to treat `<site>.pages.dev` and `<app>.onrender.com` as **cross-site**. On cross-site `fetch(..., { credentials: 'include' })` requests (`GET /api/auth/me`, `POST /api/auth/verify-otp`, etc.), `SameSite=Lax` cookies are withheld by the browser.

### 4.2 Zero-Cost Domain / Architectural Alternatives Evaluated

| Approach | PSL / Same-Site Cookie Behavior | Custom Subdomain / DNS Compatibility (Pages + Render) | Monetary / Card / Policy Catch | Verdict |
|---|---|---|---|---|
| **Subdomains under owned apex (`app-staging.<domain>` + `api-staging.<domain>`)** | **Same-site (`eTLD+1` = `<domain>`)** -> `SameSite=Lax` works across all browsers cleanly; `Domain` not needed (`api-staging.<domain>` host-only cookie sent on XHR/fetch with `credentials: 'include'`). | Pages custom subdomain works via external `CNAME -> <site>.pages.dev` (apex not required on Cloudflare); Render requires `CNAME -> <app>.onrender.com`, no `AAAA` records, DNS-only gray cloud initially for cert verification, Cloudflare SSL `Full`/`Full Strict`. | Requires paying `~$1–$12/yr` for a real domain if not already owned (**violates strict $0 if starting with zero domains**). | **TECHNICAL GOLD STANDARD (Requires domain)** |
| **GitHub Student Developer Pack (Namecheap `.me` offer)** | Same-site once delegated to DNS (e.g., Cloudflare DNS). | Full DNS (`CNAME`, `TXT`, `SPF`/`DKIM`/`DMARC`). | **Free for Year 1 only** (renews at regular commercial price in Year 2); **registrars typically require a credit card / payment method at checkout** for identity/abuse verification even at `$0`. | **CONDITIONAL / FAILS STRICT NO-CARD & PERMANENT-$0 RULE** |
| **`duckdns.org` Free Subdomain** | Listed on Public Suffix List (`<name>.duckdns.org` would be its own registrable domain). | **Fails:** DuckDNS **does not support custom `CNAME` records**, limits accounts to `5` subdomains, and exposes only a single global `TXT` record API (cannot point distinct `app-staging` + `api-staging` hosts to Pages/Render or manage multi-record Resend DKIM + SPF + DMARC cleanly). | $0, no card. | **NOT VIABLE (DNS protocol gap)** |
| **`is-a.dev` Free Subdomain** | Listed on PSL; `<name>.is-a.dev` JSON supports `CNAME` and `TXT`. | Sub-subdomain wiring under external Pages + Render + Resend `SPF`/`DKIM` PR reviews is fragile. | **Explicit Terms violation:** `is-a.dev` restricts subdomains to **individual developers' personal portfolios/open-source developer sites** and bans multi-user/SaaS product deployments & organization accounts; subject to revocation. | **NOT VIABLE (Policy / ToS prohibition)** |
| **`eu.org` Free Subdomain** | Listed on PSL; delegates NS to Cloudflare/deSEC so DNS records would work *if approved*. | Needs active authoritative DNS (`NS`) pre-configured *before* applying. | **Manual approval queue is unpredictable (days to weeks, months, or >1 year stalling/pending)** — cannot serve as a deterministic Phase 0 readiness dependency. | **NOT VIABLE (Unbounded approval blocker)** |
| **Bypass A: `COOKIE_SAMESITE=none` across `.pages.dev` & `.onrender.com`** | Weakens CSRF posture (`SameSite=None`) and relies on cross-site third-party cookie support. | Uses default hostnames directly. | Chrome/Safari ITP/Firefox ETP Strict increasingly block/partition cross-site unpartitioned cookies (`SameSite=None` without CHIPS); **still leaves Resend multi-user OTP email blocked without a custom domain**. | **REJECTED (Browser breakage + CSRF degradation + still fails OTP)** |
| **Bypass B: Single-Origin Render Hosting (serve `frontend/dist` from Express)** | Eliminates cross-site cookie issue (`app` and `/api` share `<app>.onrender.com`, `SameSite=Lax` works). | Single host only; loses Cloudflare Pages CDN & custom `frontend/public/_headers` CSP delivery pipeline unless rewritten in Express. | 1) **Bandwidth risk:** `frontend/public/chatzy-home.png` alone measures **`2,088,850` bytes (~`1.99 MiB`)**—just ~`2,400` uncached loads consume Render's entire **`5 GB/mo` workspace outbound limit**, suspending the backend! 2) Cold start hits the user with Render's `~1 min` interstitial on root HTML load instead of instant Cloudflare UI + cold-start banner (`Step 1.23D`). 3) Requires backend code/build refactor. 4) **Still fails Resend external OTP email verification without a custom domain!** | **REJECTED FOR MULTI-USER STAGING (Viable only as ad-hoc single-dev workaround if refactored, still email-limited)** |

---

## 5. Investigation 4 — Render Reverse Proxy & Rate-Limit Security

### 5.1 Official Behavior vs. ChatZy Runtime (`TRUST_PROXY_HOPS`)
- **Verified Proxy Topology:** Incoming client traffic to Render passes through Render's edge/CDN layer (`Cloudflare` + `Render LB`) before reaching the Express container. Render passes `X-Forwarded-For`, `X-Forwarded-Proto`, `CF-Ray`, `CF-Connecting-IP`, and `True-Client-IP`.
- **Current ChatZy Runtime ([config.js:81](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L81), [runtime.js:98](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L98)):**
  - `TRUST_PROXY_HOPS` validates `0..10` and **defaults to `0`**.
  - Express proxy trust is enabled **only** when `nodeEnv === 'production' && trustProxyHops > 0` (`app.set('trust proxy', trustProxyHops)`).
- **Exact Security Risks:**
  1. **Too Low (`TRUST_PROXY_HOPS=0`, current default):** `req.ip` equals Render's internal reverse proxy IP for *every* user. Any single tester triggering `/api` (`150/15m`, [runtime.js:136-142](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L136-L142)), `/api/auth/request-otp` (`5/15m`, [auth-routes.js:23-30](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L23-L30)), or `/api/auth/verify-otp` (`20/15m`) locks out **all staging students globally**.
  2. **Blind Boolean (`trust proxy = true`, NOT used in ChatZy):** Express's `Behind Proxies` guide warns that `true` resolves the **leftmost** `X-Forwarded-For` entry—trivially spoofable if any proxy in front appends rather than strips untrusted client-injected `X-Forwarded-For` headers.
  3. **Numeric Hops Ambiguity (`1` vs `2`):** Express counts numeric `trust proxy = N` **from right to left** (stripping `N` trusted proxy hops on the right). While one Render doc snippet illustrates `app.set('trust proxy', 1)`, Render traffic traverses both edge and load-balancer layers (and adds another hop if Cloudflare Orange Cloud / O2O proxy is enabled later). **An off-by-one hop setting either reads a proxy IP (breaking isolation) or lets a client inject a fake IP into the left side of `X-Forwarded-For` and bypass OTP rate limits.**
  4. **Mandatory Live Calibration:** Prior to allowing external users onto staging, an operator must send a controlled live probe carrying a spoofed test `X-Forwarded-For` header (e.g., RFC 5737 `203.0.113.99`) against Render and inspect the resolved right-to-left chain to prove exact `TRUST_PROXY_HOPS` (`1` vs `2`) under **both** DNS-only and proxied modes. *(Keep Cloudflare DNS-only / gray cloud on `api-staging.<domain>` unless O2O hop behavior is explicitly re-calibrated.)*

---

## 6. Investigation 5 — Node HTTP `keepAliveTimeout` & Upstream LB Timeout Analysis

- **Observed ChatZy Code ([runtime.js:581, 1026](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L581)):** Both disabled and matchmaking runtimes instantiate `createServer(app)` with **unmodified Node.js 22 defaults**:
  - `server.keepAliveTimeout = 5000 ms` (`5s`)
  - `server.headersTimeout = 60000 ms` (`60s`)
  - Graceful shutdown already executes `httpServer.closeIdleConnections?.()` ([runtime.js:448](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L448)), closing idle keep-alive sockets immediately on drain rather than waiting for timeout expiry.
- **Official Node.js & Render Guidance:**
  - Node.js docs require `server.headersTimeout > server.keepAliveTimeout` strictly (misconfigured equal values cause Node errors / premature request timeout failures).
  - Render's deployment troubleshooting docs explicitly identify short default Node `keepAliveTimeout` (`5s`) behind Render's load balancer as a root cause of intermittent **`502 Bad Gateway` / `Connection reset by peer`** errors (race where Render's proxy reuses a pooled upstream socket at the exact moment Node closes it at 5s), and show increasing both timeouts (e.g., `server.keepAliveTimeout = 120000; server.headersTimeout = 120500;`).
- **Critical Gap / Unverified Item:** Render's public documentation **does not publish an exact, guaranteed upstream LB idle socket timeout constant**. Raising `keepAliveTimeout` above `65s`–`120s` (with `headersTimeout` set `> keepAliveTimeout`, e.g., `120500 ms` or `125000 ms`, verified not to stall shutdown because `closeIdleConnections()` tears down idle sockets immediately) eliminates the known `5s` race, but **exact zero-`502` behavior behind Render's LB requires live staging verification**.

---

## 7. Evidence Separation & Remaining Blockers Summary

### 7.1 Strictly Verified Official Facts (Accessed `2026-12-24`)
- **Cloudflare Pages Free:** `$0`, no credit card required, unlimited bandwidth/requests, `500` builds/month (`1` concurrent), `100` custom domains/project, external subdomain `CNAME` supported without Cloudflare nameservers (`pages.dev` listed on PSL).
- **Render Free:** `$0`, no credit card required; `750` free instance hrs/mo across workspace; `5 GB/mo` workspace outbound bandwidth; exceeding caps without a card **suspends free services** until next month (`$0.15/GB` overage applies only when a payment card is attached); spins down after `15m` inactivity (`~1 min` wake); `2` custom domains + auto TLS; zero-downtime deploy overlaps old/new instances; Node `5s` `keepAliveTimeout` can trigger LB `502` races.
- **TiDB Cloud Starter:** `$0`, no credit card required for up to **`5` free Starter instances/org**; per-instance `5 GiB` row + `5 GiB` columnar storage, `50M RUs/mo`, `400` concurrent connections; AWS `ap-southeast-1` (Singapore) supported; built-in public CA TLS; free MySQL-compatible Starter backup retention fixed at **`1` day**; exceeding cap throttles/denies when spend limit is `$0`/cardless.
- **Resend Free:** `$0`, no credit card required; `3,000`/mo, `100`/day, `3` domains, `30`-day log retention; pauses when capped; external sends require verified custom domain (`SPF`/`DKIM`/`DMARC`); unverified `resend.dev` limited to owner address / test sinks.
- **Brevo & Mailjet Free:** `$0`, no credit card (`Brevo`: `300/day` + branding; `Mailjet`: `200/day`, `6,000/mo` + branding); both block consumer webmail senders (`@gmail.com`) and require custom-domain `DKIM`/`DMARC` DNS verification for inbox deliverability.
- **Free Subdomains & PSL:** `.pages.dev`, `.onrender.com`, `.duckdns.org`, `.eu.org`, and `.is-a.dev` are listed on `publicsuffix.org`. `duckdns` lacks `CNAME` records (`5` subdomain limit, `1` API TXT); `is-a.dev` Terms prohibit commercial/SaaS/non-personal-dev services; `eu.org` uses volunteer manual approval with unbounded delays and requires pre-configured NS; GitHub Student Pack Namecheap `.me` is free Year 1 only and registrars typically require card verification at checkout.
- **Codebase Facts Observed Directly:** `backend/src/config.js` defaults (`TRUST_PROXY_HOPS=0`, `COOKIE_SAMESITE='lax'`, `MATCHMAKING_ENABLED='false'`), `backend/src/session.js` host-only cookies, `backend/src/matchmaking/runtime.js` `createServer(app)` defaults + `closeIdleConnections()`, `frontend/public/chatzy-home.png` (`2,088,850` B), and `STEP1.23F` `990` combined offline tests (`881` backend + `109` frontend).

### 7.2 Technical Conclusions & Assumptions
- **Technical Conclusions:**
  1. ChatZy's infrastructure core (`Cloudflare Pages Free + Render Free + TiDB Cloud Starter + Resend Free`) has **zero mandatory monthly compute/storage/email cost** and **no silent auto-billing trap** without a card.
  2. However, for **multi-user external Phase 0 staging**, the system **requires a controllable non-PSL custom domain**—solving both `SameSite=Lax` cookies (`Pages` + `Render`) and `SPF`/`DKIM`/`DMARC` OTP delivery in one prerequisite. Free PSL subdomains fail via DNS capability, ToS restrictions, or manual queue risk.
  3. Changing email providers (`Brevo`/`Mailjet`) or moving frontend static serving to Render fails to eliminate the custom-domain requirement for real student OTP QA and harms bandwidth/cold-start UX.
- **Explicit Assumptions:**
  - Phase 0 only (`MATCHMAKING_ENABLED=false`; Phase 1 on Render Free remains permanently NO-GO due to deployment overlap and spin-down).
  - Only **one** Render Free web service shares the workspace `750h/mo` and `5 GB/mo` caps, with no `<15m` keep-warm pollers.
  - Organization's existing TiDB account has `< 5` active free Starter clusters (or can retire `chatzy-step17b-test` after Step 1.7B closure if needed).
  - Render/Cloudflare/TiDB/Resend free-tier pricing and limits remain unchanged from `2026-12-24` documentation.

### 7.3 Unverified Items (Live Only)
- Exact Render rightmost `X-Forwarded-For` proxy hop count (`TRUST_PROXY_HOPS`).
- Render's exact unpublished upstream LB idle timeout and actual `502`/ECONNRESET rate once `keepAliveTimeout` is raised.
- Render Free `0.1` shared vCPU cold boot time (`~30–60s`), TiDB cold TLS latency from Render Singapore, and exact cross-origin Render wake interstitial behavior against [frontend/src/cold-start.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/cold-start.js).
- Live Resend inbox placement into real university `.edu`/`.ac.in` M365/Google Workspace tenants.
- Cross-browser cookie persistence on real custom subdomains (`Chrome`, `Safari ITP`, `Firefox ETP Strict`).

### 7.4 Remaining Security & Readiness Blockers

| Blocker | Severity | Description | Minimum Prerequisite Before Staging Opens |
|---|---|---|---|
| **G-01: Custom Domain & DNS Control** | **HIGH** *(Auth + Email)* | Needed simultaneously for same-site cookies (`Pages` <-> `Render`) and verified `SPF`/`DKIM`/`DMARC` OTP delivery to students. Not available reliably at `$0` cardless forever unless user already owns an eligible domain (or uses Student Pack Year-1 `.me` accepting checkout verification + Year-2 cancellation/spend). | Acquire/assign controllable domain; configure `app-staging.<domain>` (`Pages` `CNAME`) & `api-staging.<domain>` (`Render` `CNAME`, DNS-only initially, no `AAAA`, SSL `Full`) + Resend DNS records. |
| **G-02: `TRUST_PROXY_HOPS=0` Calibration** | **HIGH** *(Security)* | Default `0` exposes `/api` (`150/15m`) and OTP routes (`5/15m`, `20/15m`) to shared-IP global lockout; unverified non-zero guess risks `X-Forwarded-For` spoofing. | Perform live RFC 5737 `X-Forwarded-For` hop probe on private Render bring-up and set verified exact `TRUST_PROXY_HOPS`. |
| **G-03: Node `keepAliveTimeout` (`5s`) Race** | **MEDIUM** *(Availability)* | Default `5000 ms` risks Render LB `502` / socket reset errors under persistent pooling. | Set `keepAliveTimeout` (`>= 65000` / `120000 ms`) with `headersTimeout > keepAliveTimeout` (keeping `closeIdleConnections()` shutdown) and validate empirically live. |
| **G-04: Isolated Staging TiDB & Secrets** | **HIGH** *(Infra/Isolation)* | Dedicated non-disposable TiDB staging DB (`ap-southeast-1`), `000`+`001` migrations, `.stage_app` DML role, Render Singapore outbound CIDRs, and distinct secrets not yet provisioned. | Provision isolated TiDB Starter staging cluster cleanly (`<= 5` org quota); never reuse `chatzy-db` or `chatzy-step17b-test` creds; verify `MATCHMAKING_ENABLED=false` + `DEV_PRINT_OTP=false`. |
| **G-05: Live `0.1` CPU & Cold-Wake Verification** | **MEDIUM** *(Availability)* | Cold-wake HTML/status handling, DB warm latency, and multi-user auth on `0.1` vCPU untested outside mocks. | Run private cold-start smoke + live `test:integration` against deployed staging before inviting external QA testers. |

---

## 8. Official Source Index (Accessed `2026-12-24`)

1. **Render Free Tier Limits, Idle Spin-Down, Bandwidth & No-Card Suspension:** https://render.com/docs/free
2. **Render Custom Domains:** https://render.com/docs/custom-domains
3. **Render Cloudflare DNS Configuration (`CNAME`, Gray Cloud, No `AAAA`, SSL `Full`):** https://render.com/docs/configure-cloudflare-dns
4. **Render Deployment Troubleshooting (Node `keepAliveTimeout` / `headersTimeout` / `502`):** https://render.com/docs/troubleshooting-deploys
5. **Express.js Behind Proxies (`trust proxy`, Right-to-Left Hop Parsing & Spoofing Warning):** https://expressjs.com/en/guide/behind-proxies.html
6. **Node.js `http.Server` (`keepAliveTimeout` & `headersTimeout` Rules):** https://nodejs.org/api/http.html#serverkeepalivetimeout
7. **Cloudflare Pages Platform Limits (`500` builds/mo, unlimited bandwidth, `100` domains):** https://developers.cloudflare.com/pages/platform/limits
8. **Cloudflare Pages Custom Domains (Subdomain `CNAME` vs Apex Zone Requirement):** https://developers.cloudflare.com/pages/configuration/custom-domains/
9. **Public Suffix List (`pages.dev`, `onrender.com`, `duckdns.org`, `eu.org`, `is-a.dev`):** https://publicsuffix.org/list/public_suffix_list.dat
10. **TiDB Cloud Starter Pricing & Free Quotas (`5` instances/org, `50M RUs`, `5 GiB`, no auto-bill):** https://docs.pingcap.com/tidbcloud/tidb-cloud-starter-pricing-details
11. **TiDB Cloud Tier Selection (`ap-southeast-1` Singapore Support):** https://docs.pingcap.com/tidbcloud/select-cluster-tier
12. **TiDB Cloud Starter Backup Retention (`1 day` free fixed):** https://docs.pingcap.com/tidbcloud/backup-and-restore-starter-or-essential
13. **TiDB Cloud Starter TLS Connections:** https://tidbcloud.com/docs/tls-connection-to-tidb-cloud-starter-or-essential
14. **Resend Pricing & Free Quota (`3,000/mo`, `100/day`, no overage billing):** https://resend.com/pricing
15. **Resend Domain Verification (`SPF` / `DKIM` / `DMARC`):** https://resend.com/docs/dashboard/domains/verify-domain
16. **Brevo Pricing (Free `300/day`, branding, domain sender rules):** https://www.brevo.com/pricing/
17. **Mailjet Pricing (Free `6,000/mo`, `200/day`):** https://www.mailjet.com/pricing/
18. **PlanetScale Pricing (Free tier retired):** https://planetscale.com/pricing
19. **Aiven Pricing (Free Postgres only; MySQL paid):** https://aiven.io/pricing
20. **Neon Pricing (Postgres only):** https://neon.tech/pricing
21. **Supabase Pricing (Postgres only, no free backups, `7d` pause):** https://supabase.com/pricing
22. **Turso Pricing (SQLite/libSQL only):** https://turso.tech/pricing
23. **Railway Pricing (`$5` 30d trial -> `$1/mo` credit):** https://railway.com/pricing
24. **Clever Cloud Pricing & MySQL (`DEV` `10 MB`, no backups):** https://www.clever.cloud/pricing/ and https://www.clever.cloud/doc/mysql/
25. **Koyeb Pricing (Postgres free tier, card required):** https://www.koyeb.com/pricing
26. **GitHub Student Developer Pack (Year-1 Namecheap `.me`):** https://education.github.com/pack
27. **Free Subdomain Registry References:** https://www.duckdns.org/ , https://nic.eu.org/ , https://is-a.dev
