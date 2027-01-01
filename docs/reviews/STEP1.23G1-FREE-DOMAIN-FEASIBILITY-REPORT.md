# Step 1.23G.1 — Independent Free Same-Site Domain Feasibility Recheck

**Date:** 2026-12-24  
**Branch:** `feature/phase1-step1.6`  
**Audit Scope:** Strictly Read-Only Reinvestigation of Blocker `G-01` from [STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md)  
**Actions Taken:** Read-only official documentation verification, Public Suffix List (PSL) / RFC 6265bis same-site analysis, and local auth/cookie/origin inspection only. Zero registrations, DNS modifications, cloud configurations, emails, `.env` accesses, source edits, or Git commits/pushes were performed. [STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md) was not modified.  

**Final Decision:** **`STEP1.23G1_FEASIBLE_WITH_BLOCKERS`**

> **Key Technical Correction & Executive Summary:**  
> Having a parent suffix on the **Public Suffix List (`publicsuffix.org`) does NOT make a registered domain under it unusable for same-site cookies.** The exact opposite is true: PSL inclusion designates the parent suffix (`eu.org`, `pp.ua`, `dpdns.org`, etc.) as an effective TLD (`eTLD`), making a registered child like `chatzy.eu.org` or `chatzy.pp.ua` an independent **registrable domain (`eTLD+1`)**. Consequently, `https://app.chatzy.eu.org` and `https://api.chatzy.eu.org` are **schemefully same-site** (sharing `eTLD+1` and scheme `https`) and natively support ChatZy's existing host-only `HttpOnly; Secure; SameSite=Lax` cookie ([session.js:13-19](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L13-L19)) **without weakening any cookie, CSRF, or session security settings**.  
>  
> Even so, free zero-card domain paths remain **`STEP1.23G1_FEASIBLE_WITH_BLOCKERS`** rather than unconditionally ready:
> - **DuckDNS (`*.duckdns.org`)** is technically blocked (`A`/`AAAA`/single cascading `TXT` only; no `CNAME`, `MX`, or `NS` delegation).
> - **`deSEC` (`*.dedyn.io`)** new registrations are suspended; **`is-a.dev`** and **`js.org`** reject general commercial/multi-user apps by policy.
> - **EU.org (`chatzy.eu.org` / `chatzy.in.eu.org`)** meets every *technical* DNS and same-site requirement once active via delegated nameservers, **but** suffers from an unpredictable/heavily stalled manual approval queue with zero SLA and discourages commercial services as *"only as a very last resort"*.
> - **`.pp.ua` (`nic.ua`)** and **DigitalPlat (`dpdns.org` / `qzz.io`)** are active `$0` cardless `NS`-delegated PSL namespaces capable of arbitrary `CNAME`/`TXT`/`MX` records via Cloudflare or external DNS, **but** carry external phone/Telegram (`.pp.ua`) or GitHub verification steps, zero-SLA / hobby AUP terms, **and unverified live Resend acceptance + institutional `.edu`/`.ac.in` inbox deliverability**.

---

## 1. Technical Correction — Browser Cookies, PSL Boundaries, and Same-Site vs. Same-Origin

Under **RFC 6265bis**, browsers do not judge cookie boundaries by dot count; they consult the **Public Suffix List (`public_suffix_list.dat`)** to compute the **effective TLD (`eTLD`)** and the **registrable domain (`eTLD+1`)**:

### 1.1 Explicit Three-Way Distinction

| Host Pair Evaluated | `eTLD` (Public Suffix) | Registrable Domains (`eTLD+1`) | Origin Relationship | Site Relationship (Schemeful) | Browser `SameSite=Lax` Cookie Outcome |
|---|---|---|---|---|---|
| `https://chatzy.pages.dev` & `https://chatzy-api.onrender.com` | `pages.dev` & `onrender.com` | `chatzy.pages.dev` != `chatzy-api.onrender.com` (**Different registrable domains**) | Cross-Origin | **Cross-Site** | **Blocked** on XHR/`fetch`/WebSocket requests with `credentials: 'include'`. |
| `https://site1.eu.org` & `https://site2.eu.org` | `eu.org` | `site1.eu.org` != `site2.eu.org` (**Different registrable domains**) | Cross-Origin | **Cross-Site** | **Isolated:** Neither tenant can read or set cookies for the other (PSL blocks `.eu.org` supercookies). |
| **`https://app.chatzy.eu.org` & `https://api.chatzy.eu.org`** | **`eu.org`** | **`chatzy.eu.org` == `chatzy.eu.org` (Different subdomains under ONE registrable domain)** | **Cross-Origin** (different hostnames) | **Same-Site** (same `https` scheme + same `eTLD+1`) | **Allowed:** `SameSite=Lax` cookies ARE stored and sent on cross-origin same-site API & Socket.IO calls. |
| `http://app.chatzy.eu.org` & `https://api.chatzy.eu.org` | `eu.org` | `chatzy.eu.org` == `chatzy.eu.org` | Cross-Origin (different schemes) | **Schemefully Cross-Site** | **Blocked:** Scheme mismatch breaks same-site under RFC 6265bis (`https` mandatory on both ends). |

### 1.2 Verification Against ChatZy's Existing Codebase (Zero Security Relaxations Needed)
- **Cookie Security ([backend/src/session.js:13-19](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js#L13-L19), [config.js:83-86](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L83-L86)):**
  - `cookieOptions` sets `httpOnly: true`, `secure: config.nodeEnv === 'production'`, `sameSite: config.cookieSameSite` (default `'lax'`), `path: '/'`, and **omits `Domain`**.
  - Because `Domain` is omitted, the browser creates a **host-only cookie** bound strictly to `api.chatzy.<suffix>`. Keeping it host-only is *strictly safer* than setting `Domain=chatzy.<suffix>` (JavaScript or sibling assets on `app.chatzy.<suffix>` never become eligible for the cookie, and public suffixes themselves like `.eu.org` cannot receive `Domain=` cookies).
  - When `https://app.chatzy.<suffix>` calls `https://api.chatzy.<suffix>` (`fetch(..., { credentials: 'include' })` or Socket.IO polling/WebSocket), the initiator site `(https, chatzy.<suffix>)` matches the API target site `(https, chatzy.<suffix>)`, and the destination hostname matches the host-only cookie on `api.chatzy.<suffix>` -> **`SameSite=Lax` transmits the session cookie across Chrome, Safari, and Firefox without weakening security.**
- **CORS & Mutation Origin Check ([runtime.js:99-115](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L99-L115)):**
  - Because `app` and `api` subdomains are **cross-origin**, `WEB_ORIGINS=https://app.chatzy.<suffix>` cleanly authorizes CORS `credentials: true` and passes ChatZy's explicit `Origin` check on non-`GET/HEAD/OPTIONS` mutations.
- **Frontend Production Origin Check ([frontend/src/prod-origin.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/prod-origin.js#L38)):**
  - `assertProdClientApiUrl('https://api.chatzy.eu.org')` passes `https:`, non-loopback `isDisallowedBuildHost`, and bare origin checks with no code changes.
- **Important PSL Completeness Caveat:** Same-site partitioning requires the parent suffix *itself* to appear in the browser's and CDN/ESP's PSL snapshot. Well-established entries (`eu.org`, `in.eu.org`, `net.eu.org`, `pp.ua`, `dpdns.org`, `us.kg`, `dynu.net`) are integrated or maintained on `public_suffix_list.dat`; newer unintegrated community suffixes or sub-levels missing from a vendor's PSL snapshot can trigger cross-tenant isolation flaws or Cloudflare Error `1099` (`"Please ensure you are providing the root domain and not any subdomains"`).

---

## 2. Investigation 1 — EU.org Deep Evaluation

| Evaluation Criterion | Verified Official / Operational Fact (`2026-12-24`) | Impact on ChatZy Phase 0 |
|---|---|---|
| **Cost & Card Requirement** | **Genuinely `$0`**, no recurring renewal fees (since 1996), no credit card. | **PASS** |
| **Commercial Multi-User Apps** | Official general policy (`nic.eu.org/genpolicy.html`) targets individuals and non-profits; **small commercial sites are technically accepted**, but applicants are *"VERY STRONGLY asked to do so only as a very last resort"* and encouraged to use paid ICANN registrars. | **CONDITIONAL / MISALIGNED FOR SAAS:** Tolerated for free student/academic QA staging; unsuitable as a long-term commercial production identity with zero SLA. |
| **Registration from India** | **Explicitly permitted.** Policy welcomes non-European sites; **`in.eu.org`** exists specifically for India (`net.eu.org` also open; `org.eu.org` does **not** exist). Community reports show direct root `*.eu.org` applications outside the EU often face heavier delays/rejections than `in.eu.org` or institutional-email applicants. | **CONDITIONAL PASS** *(prefer `in.eu.org` or `net.eu.org` if applying from India, verifying target suffix PSL inclusion)*. |
| **Nameserver (`NS`) Delegation** | **Yes.** `nic.eu.org` provides pure **NS delegation** only (no hosted DNS editor). Before submitting an application, your chosen external nameservers **must already answer authoritatively (`SOA` + `NS`)** for the domain. | **PASS (Technical Setup Order Matters):** Must pre-create the zone on an external authoritative DNS host (e.g., Hurricane Electric `dns.he.net`, deSEC BYO zone, or ClouDNS) before submitting to `nic.eu.org`. |
| **Post-Delegation DNS Control (`CNAME`, `TXT`, `MX`)** | **Full control** at your delegated external DNS host (`A`, `AAAA`, `CNAME`, `TXT`, `MX`). | **PASS** |
| **Cloudflare DNS Zone Compatibility** | Adding `<name>.eu.org` to Cloudflare Free works **only after** external NS/SOA resolution exists and Cloudflare's PSL lookup recognizes the suffix; otherwise users report Cloudflare Error `1099` / `1110` (`failed to lookup registrar and hosting`). **Crucially, Cloudflare Pages does NOT require Cloudflare DNS (`NS`)** for custom subdomains (`developers.cloudflare.com/pages/configuration/custom-domains/`). | **PASS WITH EXTERNAL DNS (or Cloudflare post-propagation):** Host DNS cleanly on e.g. `dns.he.net` -> point `app` `CNAME` to `<site>.pages.dev` (+ validation `TXT`) and `api` `CNAME` to `<app>.onrender.com` (no `AAAA`). |
| **Render Custom Domain Compatibility** | Render accepts external `CNAME` custom subdomains (`api.<name>.eu.org -> <app>.onrender.com`), issuing automatic Let's Encrypt TLS once `AAAA` records are absent. | **PASS** *(Note: Render Free allows 2 custom domains per workspace)*. |
| **Resend Verification Compatibility** | Technically **DNS-capable** (external DNS supports arbitrary `DKIM` `TXT`, `SPF` `TXT`/`MX`, `_dmarc` `TXT` on e.g. `mail.<name>.eu.org`). **Unverified:** Resend docs do not publish a blocklist naming `.eu.org`, but ESP automated anti-abuse policies and strict university mail servers may throttle/reject free public-registry domains. | **LIVE UNVERIFIED RISK** |
| **Approval Process & Timeline** | **Human manual review with zero SLA and no support desk.** Reports across `2024–2026` document severe backlogs from automated spam floods, leaving many new requests pending for months or years. | **PRIMARY OPERATIONAL BLOCKER FOR NEW REGISTRATIONS** |

---

## 3. Investigation 2 — DuckDNS Technical Verification

Based on DuckDNS official specification (`duckdns.org/spec.jsp` / `faqs.jsp`):

| Capability | Official DuckDNS Behavior | Required by ChatZy Phase 0 Architecture? | Result |
|---|---|---|---|
| `A` / `AAAA` records | Supported for `<subname>.duckdns.org`. | Cannot use static IP `A` records reliably for dynamic-IP Cloudflare Pages & Render Free targets. | Insufficient |
| **`CNAME` records inside zone** | **Not supported.** You cannot create `app.<name>.duckdns.org` or `api.<name>.duckdns.org` `CNAME` records pointing to `<site>.pages.dev` or `<app>.onrender.com`. (Only external domains can `CNAME` *to* `<name>.duckdns.org`.) | **Required** for Cloudflare Pages + Render custom subdomains. | **HARD FAIL** |
| **`TXT` records** | One global `TXT` parameter API (`&txt=`) shared/cascading across `<subname>.duckdns.org` and all `*.<subname>.duckdns.org` sub-subdomains. | **Incompatible:** Resend requires distinct `DKIM` (`resend._domainkey`), `SPF`, and `_dmarc` `TXT` records, plus Cloudflare validation `TXT`. | **HARD FAIL** |
| **`MX` records** | No custom `MX` editor; FAQ states `MX` resolves to the domain's `A` record. | Required if Resend subdomain verification needs `MX` alongside `SPF`. | **HARD FAIL** |
| **`NS` delegation** | **Not allowed.** Locked to `ns1.duckdns.org`–`ns9.duckdns.org`. | Required to outsource DNS zone control if registry lacks records. | **HARD FAIL** |
| **Account cap** | Historically capped at `5` subnames per account. | N/A | Reject |

**DuckDNS Conclusion:** **Definitively disqualified (`NO-GO`)** on hard DNS protocol grounds, independent of PSL behavior.

---

## 4. Investigation 3 — Other Credible Free Namespaces Comparison

| Free Namespace / Provider | $0 & No Card? | Parent Suffix on PSL? | Arbitrary `CNAME`, Multiple `TXT`, `MX`, or `NS` Delegation? | Commercial / Multi-User SaaS Terms & India Eligibility | Operational Blockers & Status | Verdict |
|---|---|---|---|---|---|---|
| **`.pp.ua`** *(via `nic.ua` / registry)* | **Yes** (`$0` reg & annual renewal via NIC.UA; max `3`/mo per phone; **5-day activation deadline**) | **Yes** (`pp.ua` in `public_suffix_list.dat` Ukraine section) | **Full `NS` delegation** to Cloudflare (`100%` DNS zone support once active), Hurricane Electric, or deSEC -> full `CNAME`, `TXT`, `MX` | Intended for private individuals; current rules allow individuals/orgs to run commercial sites without registry prohibition; India usable (SMS or `@ppuabot` Telegram activation if SMS drops). | Public WHOIS; mandatory mobile + SMS/Telegram KYC; zero commercial SLA; **live-unverified** Resend verification & `.edu`/`.ac.in` email reputation. | **CONDITIONAL CANDIDATE** *(Best immediate $0 test path if Resend + Cloudflare verify cleanly live)* |
| **DigitalPlat FreeDomain** (`dpdns.org`, `qzz.io`, `xx.kg`, `us.kg`, `qd.je`) | **Yes** (`$0`, no card; requires GitHub/account verification loops; quota/KYC availability fluctuates) | `dpdns.org`, `us.kg` tracked in PSL *(newer suffixes risk lag)* | **Full `NS` delegation** to Cloudflare, deSEC, or HE.net -> full `CNAME`, `TXT`, `MX` once active | Open-source/learning/student focus; governed by EdgeAlphix LLC AUP (automated suspension on suspected spam/abuse; unsuitable for long-term commercial SaaS without SLA). | High spam/phishing pressure on free registries increases risk of Cloudflare `1099` PSL lag, AUP automated suspension, and **ESP/university email blocks (`Live Unverified`)**. | **CONDITIONAL / HIGHER ABUSE-REPUTATION RISK** *(Phase 0 throwaway QA only; weak for email trust)* |
| **EU.org** (`eu.org`, `in.eu.org`, `net.eu.org`) | **Yes** (`$0`, no card) | **Yes** (`eu.org`, `in.eu.org`, `net.eu.org`) | **Full `NS` delegation** (`he.net` / deSEC / Cloudflare post-delegation) | Non-profits/individuals preferred; commercial accepted *"only as a very last resort"*; India permitted (`in.eu.org` / `net.eu.org`). | **Human manual approval backlog** (months to years / effectively stalled for many new signups); zero SLA; Resend delivery unverified live. | **BLOCKED FOR TIMELY STAGING SETUP** *(Viable only if domain already approved)* |
| **deSEC (`*.dedyn.io`)** | Previously `$0`, no card | **Yes** (`dedyn.io`) | Supported sub-subdomain `CNAME`/`TXT`/`MX` natively | Non-profit DDNS service; `6`-month inactivity stale purge (`4`-week warning). | **New `.dedyn.io` free domain registrations are officially suspended until further notice.** | **UNAVAILABLE** |
| **Dynu (`*.dynu.net`, etc.)** | **Yes** (free subnames; paid tiers add SLAs) | `dynu.net` in PSL (`dynu.com` excluded) | Supports `CNAME`/`TXT`/`MX` in Dynu UI/API; **no external `NS` delegation** on free subnames | Free tier aimed at personal/testing setups; commercial SLAs require paid plans. | Dynamic DNS extensions face elevated spam/reputation filtering on institutional email gateways; no Cloudflare zone control. | **NOT RECOMMENDED** |
| **ClouDNS Free** (`cloudns.org`, `cloudns.nz`, etc.) | **Yes** (`Free DNS`, unicast) | Shared zone PSL varies | Standard `CNAME`/`TXT`/`MX` records supported in Free DNS | Free DNS runs on **unicast with zero uptime SLA**; commercial production routed to paid Anycast plans. | Shared free DDNS reputation and unicast availability mismatch. | **NOT RECOMMENDED** |
| **FreeDNS (`afraid.org`)** | **Yes** | Many user-shared domains lack uniform PSL isolation | Supports `CNAME`/`TXT` on free sub-subdomains; no full zone control | Community pool without SLAs; co-tenants' spam/phishing behavior contaminates shared parent domain reputation. | **Unsafe** for auth cookies (where parent is absent from PSL) and **unsafe** for Resend OTP reputation. | **REJECTED** |
| **`is-a.dev`** | **Yes** | **Yes** (`is-a.dev`) | Supports JSON `CNAME`/`TXT`; **heavily restricts `NS` delegation** | **Prohibits commercial/SaaS multi-user apps** and organization accounts (personal developer sites/open-source only). | Policy prohibition against ChatZy multi-user app. | **REJECTED (ToS)** |
| **`js.org`** | **Yes** | Public suffix / GitHub Pages scoped | Primarily `CNAME` to GitHub Pages | Restricted to JavaScript open-source ecosystem projects. | Scope prohibition against ChatZy. | **REJECTED (ToS)** |

---

## 5. Investigation 5 — Resend Domain Verification & Institutional OTP Deliverability

- **What Can Be Established Offline (`PASS` at DNS Protocol Layer):**
  - Any `NS`-delegated subdomain on **`.pp.ua`**, **DigitalPlat (`dpdns.org`)**, or an already-approved **`.eu.org`** zone hosted on Cloudflare DNS (grey-clouded records) or Hurricane Electric DNS supports all records documented by Resend (`resend.com/docs/dashboard/domains/verify-domain`):
    1. **Subdomain Isolation Recommended:** Verify e.g. `mail.chatzy.<suffix>` or `send.chatzy.<suffix>` rather than the zone apex (`EMAIL_FROM=ChatZy <noreply@mail.chatzy.<suffix>>`), cleanly passing [mailer.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js#L9).
    2. **Required Records:** `DKIM` `TXT` (`resend._domainkey`), `SPF` `TXT` + `MX` (or Resend `CNAME` return-path target, **never Cloudflare orange-cloud proxied**), and `_dmarc` `TXT` (`v=DMARC1; p=none; ...`).
- **What Cannot Be Guaranteed Without Live Testing (`BLOCKED / UNVERIFIED` Layer):**
  1. **Resend Provider Anti-Abuse Screening:** Resend validates domains against anti-abuse, PSL, and reputation heuristics (`403` / rejection risk varies by free suffix history and account standing). While Resend docs do not publish an explicit blocklist enumerating `.pp.ua` or `.eu.org`, third-party ESPs routinely apply stricter checks or deny high-abuse free registries.
  2. **College / University Mail Gateways (`.edu`, `.ac.in` on Microsoft 365 / Google Workspace):** Even with `PASS` on `SPF` + `DKIM` + `DMARC`, institutional spam filters heavily penalize brand-new domains under free dynamic/public-registry suffixes (`dpdns.org`, `us.kg`, `pp.ua`, `eu.org`) compared to standard ICANN TLDs (`.com`, `.in`, `.org`, `.me`). Delivering OTPs reliably to external student inboxes without landing in Quarantine/Spam remains **live unverified**.

---

## 6. Final Verdict & Concrete Next Options (Without Modifying Any Security Settings)

**Verdict:** **`STEP1.23G1_FEASIBLE_WITH_BLOCKERS`**

1. **Same-Site Cookie Architecture Works on PSL Child Domains:** The Step 1.23G assumption that PSL parent inclusion alone breaks same-site cookies is **corrected**. `https://app.<name>.<suffix>` and `https://api.<name>.<suffix>` under a PSL suffix (`<name>.<suffix>` as `eTLD+1`) ARE schemefully same-site and preserve `SameSite=Lax; Secure; HttpOnly` host-only cookies cleanly.
2. **Minimum Operational Path If Strictly `$0` / Zero-Card Continues:**
   - **Viable Free Candidate to Test (If No Pre-Approved `.eu.org` Exists):** Try **`.pp.ua`** (`nic.ua`, `$0`, phone + Telegram `@ppuabot` activation) **or** DigitalPlat **`dpdns.org`** (delegated to Cloudflare or `dns.he.net`). Confirm live in staging preflight **without sending test blasts to students** that: (a) Cloudflare DNS / Pages + Render custom subdomains verify and issue TLS cleanly, (b) `api` sets host-only `SameSite=Lax` cookie accepted across Chrome/Safari/Firefox, and (c) Resend accepts DNS verification and delivers a single smoke OTP to a real mailbox outside Resend's sandbox.
   - **Do NOT Wait On EU.org** unless you already possess an approved `.eu.org` domain, and **do NOT use DuckDNS, `is-a.dev`, `js.org`, `dedyn.io`, `afraid.org`, or `COOKIE_SAMESITE=none`**.
   - **Carry Forward Technical Blockers `G-02`–`G-05`:** Live `TRUST_PROXY_HOPS` probe (`G-02`), Node `keepAliveTimeout` adjustment (`G-03`), isolated TiDB Starter staging provisioning (`G-04`), and `0.1` vCPU cold-wake validation (`G-05`) from [STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md) remain mandatory prerequisites before external QA access.

---

## 7. Official & Primary Source References (Accessed `2026-12-24`)

1. **Public Suffix List Specification & Registry Data:** https://publicsuffix.org/list/public_suffix_list.dat and https://github.com/publicsuffix/list
2. **EU.org Policies (`genpolicy.html` / `policy.html`) & Registry:** https://nic.eu.org/ , https://nic.eu.org/genpolicy.html , https://nic.eu.org/policy.html
3. **DuckDNS Specification & FAQ:** https://www.duckdns.org/ , https://www.duckdns.org/spec.jsp
4. **deSEC Status (`.dedyn.io` Registration Suspension Notice):** https://desec.io/
5. **DigitalPlat FreeDomain Project & Terms:** https://digitalplat.org , https://github.com/DigitalPlatDev/FreeDomain
6. **`.pp.ua` Registry & NIC.UA:** https://pp.ua , https://nic.ua
7. **Other Namespace Policies:** https://is-a.dev , https://js.org , https://afraid.org , https://www.dynu.com , https://www.cloudns.net
8. **Cloudflare Pages Custom Subdomains (`CNAME` without Cloudflare zone) & DNS Lookup Error 1099:** https://developers.cloudflare.com/pages/configuration/custom-domains/
9. **Render Custom Domains:** https://render.com/docs/custom-domains
10. **Hurricane Electric Free DNS:** https://dns.he.net
11. **Resend Domain Verification (`SPF`/`DKIM`/`DMARC`):** https://resend.com/docs/dashboard/domains/verify-domain
