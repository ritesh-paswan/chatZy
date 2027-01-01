# Step 1.23Q — No-Cost Staging Feasibility Reassessment

**Reassessment Date:** 2026-12-24  
**Baseline Audited:** Eight open live-provider blockers documented in [`STEP1.23P-INDEPENDENT-PHASE-A-FINAL-INTEGRITY-AUDIT.md`](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23P-INDEPENDENT-PHASE-A-FINAL-INTEGRITY-AUDIT.md)  
**Scope:** Strictly research-only reassessment of authoritative provider terms, free-tier caps, credit-card gates, DNS/email constraints, and alternatives without touching accounts, domains, DBs, code, or `.env` files  
**Final Decision:** **`STEP1.23Q_NO_VIABLE_CONTINUOUS_FREE_STAGING`**

> **Executive Summary:** A **continuously usable Phase 0 staging environment** (always-responsive, multi-user student OTP delivery, no payment method / credit card) is **not viable** under current provider policies:
> 1. **Every always-on container host with custom domains requires a payment card or paid tier** (`Koyeb` `$29` card hold, `Oracle Cloud Always Free` verification card, `Fly.io` card beyond 7-day `$1` starter credit, `Railway Free` forbids custom domains on container services without `$5/mo` Hobby), leaving only **Render Free**, which **spins down every `15` minutes of inactivity (`~1 min` cold wake)**, caps workspaces at `750 hrs/mo` & `5 GB/mo` outbound bandwidth, and overlaps deployments cleanly only when `MATCHMAKING_ENABLED=false`.
> 2. **External student OTP email (`Resend`, `Brevo`, `Mailjet`) and same-site `SameSite=Lax` auth cookies both require DNS control over a non-PSL domain** (`resend.dev` blocks external recipients with HTTP `403`), **yet current cardless domain options break continuity/reliability:** Step `1.23G.1`'s primary candidate (`.pp.ua` via `NIC.UA`) **requires linking a payment card for anti-fraud identity verification**, `EU.org` queues stall unpredictably (months to `>1` year), `DuckDNS`/`is-a.dev`/`afraid.org` fail DNS/ToS/PSL checks, and **DigitalPlat FreeDomain** (`dpdns.org`, `qzz.io`, `us.kg`) carries fluctuating GitHub/KYC key limits, no SLA, auto-suspension risk, and high unverified `.edu` M365/Google spam-filtering risk.
>
> *Distinction:* An **intermittent, experimental single-dev/limited-QA staging setup** remains *technically possible on paper* (`Cloudflare Pages Free + Render Free + TiDB Starter + Resend Free`) **only** if an eligible domain is supplied without violating card rules (e.g., DigitalPlat KYC passes and `.edu` accepts it, or an already-owned domain is reused) — **never** continuous always-on staging, and **still unverified live**.

---

## 1. Authoritative Provider Terms Matrix (Accessed `2026-12-24`)

### 1.1 Primary Architecture Stack + Alternative Comparison

| Layer & Provider *(Doc Source, Accessed `2026-12-24`)* | Credit Card Required? | Auto-Billing / Overages? | Expiry / Trial Caps | Sleep / Cold Start | Monthly Compute / Bandwidth Limits | Custom Domain & TLS | Database / DNS / Email Constraints | Verdict for Strictly Free, Cardless Staging |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Cloudflare Pages Free** (`developers.cloudflare.com`, `cloudflare.com`) | **No** | **None documented** on Free static CDN | **No expiry** | **Never sleeps** (edge static CDN) | **Unlimited** static bandwidth/requests; `500` builds/mo (`1` concurrent), `20,000` files, `20m` build timeout | **Yes:** up to **`100`** custom domains/project + auto TLS; subdomains via `CNAME` without moving apex DNS | Supports HTTP/3, `_headers` CSP/caching | **VIABLE** *(Best CDN/frontend layer)* |
| **Render Free Web Service** (`render.com`) | **No** | **No auto-billing** (hard service suspension when monthly cap exhausted) | **No expiry** | **Spins down after `15m` idle**; **`~1 min`** cold wake; memory wiped | **`750` instance hrs/mo** shared workspace; **`5 GB/mo`** outbound bandwidth; `512 MB` RAM, **`0.1` CPU**; `singapore` available | **Yes:** up to `2` custom domains/workspace + auto Let's Encrypt TLS | Diskless overlapping deploys (**`MATCHMAKING_ENABLED=false` mandatory**); requires custom `keepAliveTimeout` & `TRUST_PROXY_HOPS` probe behind LB | **INTERMITTENT ONLY** *(Fails continuous non-sleeping requirement)* |
| **TiDB Cloud Starter (MySQL)** (`docs.pingcap.com`, `pingcap.com`) | **No** *(for `<= 5` free Starter instances/org)* | **No auto-charge** at `$0` spend limit / no card (throttles & denies new connections at quota) | **No fixed expiry** *(free monthly renewal)* | Scales to zero idle; cold wake + **AWS Global Accelerator `340s` public idle cap** & **`30m` server connection termination** | Up to **`5` free Starter instances/org**, **`5 GiB` row + `5 GiB` columnar + `50M RUs/mo`** per instance (`25 GiB`/`250M RUs` org pool); **`400` max concurrent conns** | Built-in CA **Let's Encrypt TLS** (compatible with strict `verifyIdentity: true`) | **Fixed `1-day`** backup retention on `$0` tier (`1–30d` requires spend limit `> $0` + card); MySQL/`mysql2`/`FOR UPDATE` compatible; Singapore (`ap-southeast-1`) supported | **CONDITIONAL PASS** *(Viable within `<= 5` org instance cap + `400` conn / `1d` backup limits)* |
| **Resend Free** (`resend.com`) | **No** | **No overages** (returns `429` pause until reset) | **No expiry** | N/A | **`3,000/mo`**, hard **`100/day`** cap (UTC reset); `1,000` marketing contacts | Allows **up to `3` verified custom domains** | **`onboarding@resend.dev` sends ONLY to your own account email** (blocks externals `403`); external/student OTPs **strictly mandate verified custom domain** (`DKIM`+`SPF`+`MX`) | **BLOCKED WITHOUT CUSTOM DOMAIN** |
| **NIC.UA `.pp.ua`** (`nic.ua`, `pp.ua`, `https://apu.drs.ua/`) | **YES (NIC.UA anti-fraud card link)** | `$0` reg & yearly renewal (`0 UAH`) | Free renewals (`5-day` SMS/Telegram activation window) | N/A | Max **`3` domains per phone / 30 days**; mandatory public WHOIS (no privacy) | Full `NS` delegation to Cloudflare (`CNAME`, `TXT`, `MX`) | **NIC.UA mandates linking a payment card** for identity/anti-fraud (temporary `0–1` unit hold); alternative cardless `.pp.ua` registrars on `pp.ua` vary; `.edu` reputation unverified live | **FAILS NO-CARD AT NIC.UA** |
| **DigitalPlat FreeDomain** (`domain.digitalplat.org`, `dash.domain.digitalplat.org`) | **No** | `$0` *(free public-interest domain)* | No fixed fee *(subject to AUP enforcement)* | N/A | Community account limits; periodic **GitHub/KYC verification key shortages** | Full `NS` delegation to Cloudflare (`CNAME`, multi-`TXT`, `MX`) once active | Supports `.dpdns.org`, `.qzz.io`, `.us.kg`, `.xx.kg`; zero SLA, strict AUP auto-suspension, high free-registry abuse pressure harming `.edu` email deliverability | **CONDITIONAL / HIGH RISK** *(Zero SLA, volatile KYC, unverified `.edu` inbox)* |
| **EU.org** (`nic.eu.org`, `eu.org`) | **No** | `$0` (since 1996) | Free | N/A | Manual volunteer review queue | Full `NS` delegation *(requires active pre-configured `NS`/`SOA`)* | Unpredictable **weeks to `>1` year+ manual approval backlog**; no support SLA | **NON-VIABLE** *(Unbounded queue)* |

### 1.2 Disqualified / Blocked Alternatives Comparison

| Category | Provider (`Doc Source, 2026-12-24`) | Exact Blocker Violating Constraints |
| :--- | :--- | :--- |
| **Compute** | **Koyeb Free** (`koyeb.com`) | **Credit card required at signup** (`$29` temporary verification hold). |
| **Compute** | **Oracle Cloud Always Free** (`oracle.com`) | **Credit/debit card required** for account verification. |
| **Compute** | **Fly.io** (`fly.io`) | Cardless trial capped at **$1 credit for 7 days**; ongoing Free plan ($5/mo allowance) requires adding a credit card. |
| **Compute** | **Railway Free** (`docs.railway.com`, `railway.com`) | `$5/30d` trial -> ongoing Free gives only **`$1/mo` credit**, **`5–10m` serverless sleep**, and **no custom domains on containerized web services** without upgrading to Hobby (`$5/mo`). |
| **Email** | **Brevo Free** (`brevo.com`, `300/day`, no card) & **Mailjet Free** (`mailjet.com`, `6,000/mo`, `200/day`, no card) | Both still require **verified custom domain DNS (`SPF`/`DKIM`)** for reliable institutional `.edu`/M365/Google Workspace delivery **plus** rewriting [`backend/src/mailer.js`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js); neither resolves the domain blocker. |
| **Domains** | **DuckDNS**, **`is-a.dev`**, **FreeDNS (`afraid.org`)** | `DuckDNS` lacks arbitrary zone `CNAME`/separate multi-record `TXT` & `MX`; `is-a.dev` bans multi-user/SaaS apps; `afraid.org` shares un-isolated PSL reputation & cookies. |

---

## 2. Blocker-by-Blocker Reassessment (Step `1.23P` Categories 1–8)

| # | Step `1.23P` Blocker Category | Current Status (`2026-12-24`) | Cardless Feasibility & Exact Limiting Factors |
| :--- | :--- | :--- | :--- |
| **1** | **Domain registration & DNS delegation** (`G-01`, `AUD-H1`, `AUD-H3`) | **BLOCKED (Card / Availability Gap)** | `NIC.UA` requires linking a credit/debit card (`Step 1.23G1` assumption invalidated); `EU.org` queues stall months–years; `DigitalPlat` (`dpdns.org`/`qzz.io`) works without a card **only when KYC/GitHub verification slots are open**, carries zero SLA, and still requires unsigned DNSSEC (`no SERVFAIL`) + propagation verification before provider checks. |
| **2** | **Pages & Render custom-domain validation** (`G-01`, `B-02`, `AUD-H2`) | **BLOCKED (Depends on #1)** | Docs confirm Cloudflare Pages (`100` domains) and Render Free (`2` domains) accept custom subdomains (`app` -> Pages, `api` -> Render Grey-Cloud `CNAME`, zero `AAAA` on `api`). **Unverified live** against free registries (`.pp.ua` / `dpdns.org`). |
| **3** | **TLS issuance & browser cookie behavior** (`B-02`, `AUD-H5`) | **BLOCKED (Depends on #1–#2)** | Docs confirm Pages & Render auto-provision TLS and host-only `SameSite=Lax; Secure; HttpOnly` works under common non-PSL parent domains; **Chrome, Firefox ETP Strict, and Safari ITP (`7-day` CNAME rule) remain unverified live**. |
| **4** | **Resend verification & institutional inbox delivery** (`B-01`, `AUD-H4`, `AUD-H6`) | **BLOCKED (Custom Domain + Reputation)** | Cardless Resend Free (`100/day`, `3,000/mo`) works on verified custom domains (`resend.dev` blocks externals `403`), **but Resend anti-abuse acceptance (`403`) and `.edu`/`.ac.in` Microsoft 365 / Google Workspace Inbox placement on free community suffixes (`dpdns.org`/`qzz.io`/`pp.ua`) remain live-unverified and high-risk**. |
| **5** | **Real Render proxy-chain calibration** (`G-02`, `B-03`) | **BLOCKED (Live Probe Needed)** | Render appends visitor IPs to `X-Forwarded-For` through Cloudflare + Render LB (`render.com/docs`), requiring an empirical live RFC 5737 header probe on staging to calibrate exact `TRUST_PROXY_HOPS` (`1` vs `2`). |
| **6** | **Render LB timeout compatibility** (`G-03`, `B-04`) | **BLOCKED (Live LB Match Needed)** | Render documents `keepAliveTimeout` (`>= 65000 ms`, `headersTimeout > keepAliveTimeout`) to mitigate `502` races, matching local Step `1.23J` defaults (`65000`/`66000`); Render's exact LB idle constant remains unpublished and requires `> 2m` live verification. |
| **7** | **Isolated TiDB staging provisioning & migration** (`G-04`, `B-05`) | **BLOCKED (Org Quota & Provisioning)** | Cardless TiDB Starter allows **max `5` free MySQL instances org-wide** (`5 GiB` + `50M RUs` each, `400` conns, `1d` fixed backup, `340s` idle public-accelerator drop, `30m` conn lifetime). Must verify org has `< 5` clusters active before creating Singapore cluster, migrating `000`+`001`, and granting DML-only role. |
| **8** | **Cold-start & performance verification** (`G-05`, `B-05`) | **BLOCKED (Non-Continuous Sleep + Live Test)** | Render Free spins down every **`15` minutes** idle (`~1 min` cold wake), shares `0.1` vCPU, and fails always-on continuous availability. Live cold wake + TiDB TLS timing vs `cold-start.js` (`65s` GET / `75s` POST) and Playwright `test:integration` remain unverified live. |

---

## 3. Separation of Truth: Possible vs. Approved vs. Verified

1. **Technically Possible (Code & Architecture Layer):**
   - chatZy's Phase A code (`MATCHMAKING_ENABLED=false`, host-only `SameSite=Lax` cookies, `EMAIL_REQUIRED` fail-closed boot, HTTP `65000`/`66000`/`300000 ms` timeouts, `TRUST_PROXY_HOPS`, bounded `GET` cold-start recovery, strict `22` Node engine) supports separated `app.<domain>` (Cloudflare Pages) + `api.<domain>` (Render Docker) + TiDB Starter TLS + Resend.
2. **Provider-Approved on Paper (`$0` / No Payment Method):**
   - **Frontend (`Cloudflare Pages Free`), Database (`TiDB Starter <= 5 clusters`), Email (`Resend Free`), and Intermittent Compute (`Render Free` with `15m` sleep)** explicitly permit `$0` usage without a credit card under hard quotas.
   - **Domain (`Strict Zero-Card`)** does **NOT** have an approved SLA-backed continuous free option (`NIC.UA` requires a card; `EU.org` stalls in volunteer queues; `DigitalPlat` offers cardless developer sub-domains only subject to fluctuating KYC keys/AUP and community-domain email reputation risk).
3. **Actually Verified Live:**
   - **NONE** of the 8 external provider categories (DNS, TLS, browser ITP/ETP cookies, Resend domain acceptance, `.edu` inbox delivery, Render `TRUST_PROXY_HOPS`, Render LB `keepAliveTimeout`, TiDB staging provisioning, or Render `0.1` CPU cold wake) have been tested or verified live. **Staging and production readiness are NOT established.**

---

## 4. Final Decision & Recommended Next Safe Action

### Decision: **`STEP1.23Q_NO_VIABLE_CONTINUOUS_FREE_STAGING`**

- **Why:** Under strict **no-payment-card / $0** rules, there is no free hosting provider that stays continuously awake with custom domains without a card, and there is no reliable cardless domain registrar guaranteed to pass institutional `.edu`/`.ac.in` email authentication (`NIC.UA` requires a card; `EU.org` is stalled; `DigitalPlat` is volatile/zero-SLA/unverified for email trust).
- **Intermittent Caveat:** Only a **non-continuous, experimental Phase 0 staging smoke environment** (sleeping after `15m` idle, tolerant of `~1 min` cold wakes, zero SLA) can be attempted cardlessly if the user can register a clean DigitalPlat domain (`dpdns.org`/`qzz.io`) and if TiDB Starter org headroom (`< 5` free clusters) permits.

### Recommended Next Safe Action (Zero Spend, Non-Mutating First)

1. **Choose Explicit Hosting / Domain Policy Before Any Provisioning:**
   - **Option 1 (Stay Strictly Cardless — Experimental / Intermittent Smoke Only):** Check whether DigitalPlat (`domain.digitalplat.org`) currently permits cardless KYC domain registration AND verify TiDB Cloud Starter organization free-instance headroom (`< 5` clusters); proceed strictly to private single-tester smoke verification (`RESEND` -> self/consenting `.edu` check) before inviting anyone else.
   - **Option 2 (Zero-Dollar Usage Using Card-Verified Anti-Fraud / Owned Domain):** If an eligible domain is already owned, or if the user explicitly waives the *no-card-for-identity* constraint cleanly without purchasing paid plans (e.g., `NIC.UA` `.pp.ua` $0 verification card or `Oracle Always Free` card), proceed via [STEP1.23I-PHASE0-BLOCKER-CLOSURE-PLAN.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23I-PHASE0-BLOCKER-CLOSURE-PLAN.md) keeping `MATCHMAKING_ENABLED=false`.
   - **Option 3 (Freeze Locally):** Keep Phase A verified offline (`887/887` backend, `109/109` frontend, local Docker `Step 1.22A`) until staging domain/infrastructure prerequisites are ready.
2. **Integrity Confirmation:** Only [`docs/reviews/STEP1.23Q-NO-COST-STAGING-FEASIBILITY-REASSESSMENT.md`](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23Q-NO-COST-STAGING-FEASIBILITY-REASSESSMENT.md) was created; zero `.env` reads, zero code/config/prior-report modifications, zero DB/DNS/email/cloud/payment/Git operations occurred.
