# Step 1.23N — Runtime Compatibility Closure and Phase A Exit Review

**Review Date:** 2026-12-24  
**Scope:** Read-only runtime compatibility resolution (`AUD-M1`–`AUD-M4`) and consolidated Phase A exit review across [`STEP1.23B`](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23B-RENDER-FREE-TIER-COMPATIBILITY-REPORT.md)–[`STEP1.23M`](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23M-INDEPENDENT-LOCAL-READINESS-AUDIT.md)  
**Deliverable Created:** [`docs/reviews/STEP1.23N-RUNTIME-COMPATIBILITY-AND-PHASE-A-EXIT-REVIEW.md`](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.23N-RUNTIME-COMPATIBILITY-AND-PHASE-A-EXIT-REVIEW.md) *(only file created; zero edits to source, tests, configs, `.env`, or prior reports)*  
**Final Decision:** **`STEP1.23N_PHASE_A_READY_WITH_BLOCKERS`**

> **Executive Conclusion:** **Phase A's local engineering and offline test scope is complete** with zero blocking source, security, or test defects (`887/887` backend, `109/109` frontend, `77/77` targeted suite). `AUD-M1`–`AUD-M4` require no emergency code patches or fallback shims for deployed targets (`Node 22 LTS`). However, live **staging readiness** and **production readiness** remain strictly blocked on the eight external provider, DNS, email, proxy, timeout, database, and browser verification categories listed below (`_WITH_BLOCKERS`). **Offline verification does not establish live provider, staging, or production readiness.**

---

## 1. Runtime Compatibility Closure (`AUD-M1`)

### 1.1 Inspected Runtime & Infrastructure Evidence

| Artifact | Verified Configuration / API Usage | Minimum Node Requirement | Notes |
| :--- | :--- | :--- | :--- |
| [`backend/src/mailer.js#L36-L37`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js#L36-L37) | `AbortSignal.any([signal, timeoutSignal])` | **Node `>= 20.3.0`** | **Highest runtime API floor in `backend/src/`.** Needed only when optional caller `signal` is supplied; Node `20.0.0–20.2.0` throw `TypeError` on `AbortSignal.any`. |
| [`backend/src/mailer.js#L36`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js#L36) | `AbortSignal.timeout(timeoutMs)` | Node `>= 17.3.0` | Stable across Node `20`, `22`, and `25`. |
| [`backend/src/mailer.js#L17,L40`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js#L17) | Global `fetch`, `Response.body.cancel()` | Node `>= 18.0.0` (`>= 21` unflagged stable) | Works unflagged across Node `20`, `22`, and `25`. |
| [`backend/src/matchmaking/runtime.js#L466`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L466), [`backend/src/server.js#L9`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server.js#L9) | `httpServer.closeIdleConnections?.()`, `closeAllConnections?.()` | Node `>= 18.2.0` | Optional-chained cleanly; active in Node `20`/`22`/`25`. |
| [`backend/src/matchmaking/*.js`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/state.js#L7), [`test-db-env.js#L540`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/test-db-env.js#L540) | `structuredClone()`, `Object.hasOwn()`, `fileURLToPath(new URL(..., import.meta.url))` | Node `>= 17.0.0` | Satisfied cleanly across Node `20`/`22`/`25`. |
| [`backend/package.json#L5`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/package.json#L5) | `"engines": { "node": ">=20" }` | Declares `>= 20.0.0` | **Slightly looser than `mailer.js` (`>= 20.3.0`).** |
| [`backend/Dockerfile#L3`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/Dockerfile#L3) | `FROM node:22-alpine` | **Node 22 LTS** | Production/staging container target exceeds `>= 20.3.0`. |
| [`deploy-backend-single.yml#L57`](file:///c:/Users/Ritesh%20PASWAN/chatZy/.github/workflows/deploy-backend-single.yml#L57) | `actions/setup-node` `node-version: '22'` | **Node 22 LTS** | CI workflow matches container baseline (`Node 22`). |
| Local Verification Environment | `node -v` | **`Node v25.6.1`** | Observed directly during Step `1.23M` offline verification. |

### 1.2 `AUD-M1` Disposition & Recommendation (No Files Changed Here)

- **Minimum Required Node Version:** **`>= 20.3.0`** (driven exclusively by `AbortSignal.any()` in `mailer.js#L37`; production container & CI standardize on **Node `22` LTS**).
- **Declared `engines.node` Gap:** `backend/package.json` (`>=20`) admits `20.0.0–20.2.0`, creating a documentation/metadata mismatch rather than an operational defect on Node 22 targets (`Dockerfile`, CI) or Node 25 local environments.
- **Recommendation (Preferred Over Fallback Shim):** **Tighten `backend/package.json` `"engines.node"` to `">=22"`** (matching `backend/Dockerfile` and `.github/workflows/deploy-backend-single.yml`, with `">=20.3.0"` as the strict minimum if legacy Node 20 hosts remain targeted) in a future authorized cleanup commit — **do not** add custom manual `AbortController` listener-forwarding fallback shims in `mailer.js`, which would introduce listener-leak risk solely to support deprecated early Node `20.0–20.2` builds.

---

## 2. Disposition of Informational Findings (`AUD-M2`–`AUD-M4`)

| ID | Summary & Source Location | Practical Risk Assessment (Security / Compatibility / Lifecycle) | Concrete Future Remediation (Without Weakening Controls) | Phase A Blocking? |
| :--- | :--- | :--- | :--- | :--- |
| **`AUD-M2`** | Outward normalization in [`mailer.js#L32-L37,L54-L56`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js#L32-L37): `AbortError` vs `TimeoutError` differ on `fetch` `init.signal.reason.name`, while thrown `sendVerificationEmail` errors normalize both to scrubbed `EMAIL_PROVIDER_ERROR` (`'Email delivery request failed'`). `AbortSignal.any` also keeps the `10,000 ms` deadline unbypassable. | **Zero security risk / Beneficial safety design.** Prevents raw `fetch`/error strings from leaking OTPs, keys, or recipient emails into HTTP responses or logs (`auth-routes.js#L103`). Callers passing an external `signal` can inspect `signal.aborted`. | Only if separate timeout vs abort metrics become needed post-Phase 0, distinguish via a fixed non-PII `code` (e.g., `EMAIL_TIMEOUT` vs `EMAIL_ABORTED`) without ever forwarding raw error messages. | **No** |
| **`AUD-M3`** | `jwtSecret`, `otpHmacKey`, and `db.password` remain enumerable on [`config.js#L120-L132`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L120-L132) (`resendApiKey` & `emailFrom` are non-enumerable at `L136-L142`). | **Low immediate risk / Moderate future regression guard.** Zero runtime paths log or `JSON.stringify(config)`; keeping them enumerable is required today because [`db.js#L5`](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js#L5) spreads `...config.db` and offline test harnesses spread `{ ...config, ... }` (`step18-server-wiring.test.js#L575`, `phase0-local-remediation.test.js#L260`, `latency-diagnostic.test.js#L269`). | In a future post-Phase 0 refactor, construct `mysql2` pool options explicitly in `db.js` without `...config.db`, refactor test overrides to a factory helper, and make `jwtSecret`, `otpHmacKey`, and `db.password` `enumerable: false`. | **No** |
| **`AUD-M4`** | Asymmetric sequential memoization (`runtime.js#L702` cached vs `L1292` idempotent re-run) & Express 4 `app._router.stack` test probe helper (`phase0-local-remediation.test.js#L504-L507`). | **Zero production risk.** Both disabled and enabled runtimes coalesce concurrent shutdown calls, close pools strictly once (`poolCloser` `L249-L280`), and `server-lifecycle.js#L169` caches `settledShutdownReceipt` for both. `app._router.stack` is confined strictly to the `/api/_test-proxy-probe` test helper (`express ^4.21.2`), while rate limits run on untouched routes. | Optionally cache `shutdownResult` inside `createIntegratedRuntime.shutdown()` (`L1292`) and update the test probe helper if migrating to Express 5 later. | **No** |

---

## 3. Phase A Exit Assessment (Steps `1.23B`–`1.23M` Consolidation)

### 3.1 Readiness Boundaries (Local vs. Staging vs. Production)

| Stage | Current Status | Basis |
| :--- | :--- | :--- |
| **Phase A — Local Implementation & Offline Verification** | **COMPLETE Locally (`READY_WITH_BLOCKERS` for downstream phases)** | All planned Phase A controls and audit closures (`1.23D`–`1.23E`, `1.23J`–`1.23M`) pass offline (`77/77` targeted, `887/887` backend, `109/109` frontend) with zero Critical/High/Medium code defects. |
| **Phase 0 Staging Readiness (Free Tier)** | **NOT READY (`BLOCKED`)** | Gated on all 8 live-provider blocker categories below (domain/DNS, Pages/Render custom domains, TLS/cookies, Resend/inbox delivery, `TRUST_PROXY_HOPS` live probe, Render LB keep-alive parity, TiDB staging provisioning/migration, cold-wake performance). |
| **Public / Production Readiness** | **NOT READY (`NO-GO`)** | Unverified live staging stack; Render Free idle spin-down and overlapping rollouts remain structurally incompatible with Phase 1 process-local matchmaking (`MATCHMAKING_ENABLED=false` mandatory in Phase 0), and `.pp.ua` / `dpdns.org` carry free-registry reputation/no-SLA limits unsuitable for public SaaS launch. |

### 3.2 Consolidated Local Coverage & Remaining Local Limitations

- **Confirmed Local Coverage (`1.23B`–`1.23M`):**
  - **Frontend Cold-Start & Origin/CSP Safety (`1.23D`–`1.23E`, `1.15`–`1.17`):** Bounded `GET`-only wake retry (`65s` / `6` attempts, per-instance `ownCoordinatorRef` + `authEpochRef`, HTML interstitial rejection), strictly single-attempt `POST` mutations (`75s`, `submitInFlightRef`, non-cancelling uncertain-outcome messages), non-localhost HTTPS `VITE_API_URL` validation (`prod-origin.js`, `build-config.js`), `_headers` dynamic `connect-src` / `wss://` CSP, and `MATCHMAKING_ENABLED=false` UI lock.
  - **Backend Email, Timeouts, Proxy, Cookies & Shutdown (`1.8`–`1.9`, `1.15`–`1.22A`, `1.23J`–`1.23M`):** `email-config.js` separation, `EMAIL_REQUIRED` fail-closed guard without secret leaks, `mailer.js` bounded `AbortSignal` / native `TimeoutError` / HTTP `403`/`429` `.cancel()` / error scrubbing + `503` hash-scoped OTP rollback, non-enumerable `resendApiKey`/`emailFrom`, uniform HTTP server timeouts (`65000`/`66000`/`300000 ms`) across disabled and enabled runtimes, `closeIdleConnections()`, deadline/watchdog/idempotent shutdown parity, production-only bounded `TRUST_PROXY_HOPS` rate limiting, host-only `HttpOnly; Secure; SameSite=Lax; Path=/` cookies without `Domain=`, Mutation `Origin` `403` defense, and non-root `node:22-alpine` + `tini` Docker image.
- **Remaining Local Limitations:**
  - `backend/package.json` `engines.node` remains `">=20"` rather than `">=22"` / `">=20.3.0"` (`AUD-M1`, unchanged in read-only Steps `1.23M`–`1.23N`).
  - `jwtSecret`, `otpHmacKey`, `db.password` remain enumerable on `config` (`AUD-M3`).
  - Offline suites mock DB pools, Resend HTTP endpoints, and proxy headers; Playwright live end-to-end tests (`test:integration`) require real running staging endpoints + DB.
  - **No `$0`/no-card guarantee is breached:** Free zero-card architecture assumes Cloudflare Pages Free + Render Free + TiDB Starter (`<= 5` org clusters, `$0` cap) + Resend Free **only** if a controllable domain satisfies DNS + institutional inbox verification without paid acquisition.

### 3.3 Consolidated Live-Provider Blocker Register (8 Categories from `STEP1.23M`)

| # | Blocker Category | IDs | What Is Locally Verified | Exact Unverified Live Prerequisites Before Phase 0 Staging Opens |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **Domain registration & DNS delegation** | `G-01`, `AUD-H1`, `AUD-H3` | App/CORS/cookie architecture works with same-site subdomains (`app.<domain>` + `api.<domain>`); DuckDNS/`is-a.dev`/`eu.org` rejected. | Acquire/authorize controllable non-PSL domain (owned ICANN domain, `.pp.ua` via NIC.UA, or `dpdns.org` fallback); verify unsigned DNSSEC (`zero SERVFAIL`) and global resolver `NS` propagation before provider verification (`300s` TTL). |
| **2** | **Pages & Render custom-domain validation** | `G-01`, `B-02`, `AUD-H2` | Frontend `build-config.js`/`prod-origin.js`/`_headers` enforce non-loopback `https://` custom origin without `.pages.dev`+`.onrender.com` mismatch. | Complete Cloudflare Pages DCV + Render custom-domain `CNAME` verification on chosen suffix and confirm zero `AAAA` records on `api.<domain>`. |
| **3** | **TLS issuance & browser cookie behavior** | `B-02`, `AUD-H5` | Host-only `HttpOnly; Secure; SameSite=Lax; Path=/` (no `Domain=`, `maxAge=7d`) and CORS/credentials headers verified in Node Express tests. | Confirm live Cloudflare Pages & Render Let's Encrypt HTTPS certs and end-to-end login -> reload (`/api/auth/me`) -> logout persistence in Chrome, Firefox ETP Strict, and Safari ITP (CNAME cap check). |
| **4** | **Resend verification & `.edu`/`.ac.in` inbox delivery** | `B-01`, `AUD-H4`, `AUD-H6` | Resend payload format, `.cancel()`, bounded `AbortSignal`/timeout, `EMAIL_REQUIRED` fail-closed startup, and `503` OTP rollback verified offline. | Confirm Resend accepts the domain (no `403`/anti-abuse block), publish single RFC 7208 `v=spf1` + DKIM + MX + relaxed DMARC (`adkim=r; aspf=r`), verify Render env (`RESEND_API_KEY`, `EMAIL_FROM`, `EMAIL_REQUIRED=true`), and confirm Inbox placement in external + consenting `.edu`/`.ac.in` M365/Google test mailboxes. |
| **5** | **Real Render proxy-chain calibration** | `G-02`, `B-03` | `TRUST_PROXY_HOPS` defaults `0` (`0..10`) and blocks forged left-side XFF bypass in `express-rate-limit` subprocess tests. | Execute private RFC 5737 `X-Forwarded-For` header probe against live Render service behind Grey-Cloud `CNAME` to establish exact hop integer (`1` vs `2`) prior to external access. |
| **6** | **Render LB timeout compatibility** | `G-03`, `B-04` | Bounded `65000 / 66000 / 300000 ms` server timeouts + `closeIdleConnections()` drain verified locally. | Measure persistent keep-alive requests across `> 2 min` behind Render's LB (raising `HTTP_KEEP_ALIVE_TIMEOUT_MS` up to `120000` via env if `502`/reset races occur). |
| **7** | **Isolated TiDB staging provisioning & migration** | `G-04`, `B-05` | Strict TLSv1.2+ config (`rejectUnauthorized`, `verifyIdentity`), `000_phase0_core.sql` + `001` migrations, and `staging-migrator.js` verified offline. | Confirm TiDB Starter org has `< 5` clusters, provision separate Singapore (`ap-southeast-1`, `$0` spend limit) cluster, apply migrations, and create least-privilege DML runtime credentials (**never** reusing `chatzy-db` or `chatzy-step17b-test`). |
| **8** | **Cold-start & performance verification** | `G-05`, `B-05` | Frontend `65s` GET cold-start recovery, single-shot `75s` POST handling, and Docker SIGTERM/healthcheck (`1.22A`) verified locally. | Measure `0.1` vCPU `>15m` idle wake + cold TiDB TLS handshake against `cold-start.js` envelopes and execute live `test:integration` against deployed Render staging before tester invites. |

---

## 4. Permitted Local Checks vs. Prohibited Operations

### 4.1 Checks Available Locally Without Accounts, Payment Methods, Provisioning, or External Mutations
1. Rerun offline backend and frontend regression suites (`npm --prefix backend test`, `npm --prefix frontend test`, targeted `node --test` files) and inspect `git diff --check`.
2. In a separate authorized local edit/commit pass: align `backend/package.json` `"engines.node"` to `">=22"` (or `">=20.3.0"`) per `AUD-M1`, run local `vite build` (`VITE_API_URL=https://api.example.test`) artifact inspection, and optionally rerun local isolated Docker container build/SIGTERM checks (`Step 1.22A` procedure, no external DB/email creds).
3. Review/stage clean Git commits locally **only** upon explicit authorization.

### 4.2 Strictly Prohibited Without Explicit Provider Phase Authorization (Zero-Cost / No-Card Guard Preserved)
- Creating, modifying, or connecting to staging TiDB clusters, `chatzy-db`, or `chatzy-step17b-test`.
- Registering domains, altering DNS/DNSSEC/nameservers, adding Resend domains, or sending live emails.
- Creating Render services or Cloudflare Pages deployments, entering credit cards/payment methods, enabling paid plans/trials, or switching `MATCHMAKING_ENABLED=true`.

---

## 5. Offline Test Evidence & Workspace Integrity

Verified workspace state directly during Step `1.23N` (`git diff --check` exit `0`, zero modifications to code/tests/reports/`.env` since Step `1.23M`):

| Evidence Check | Timing / Command | Result | Integrity Status |
| :--- | :--- | :--- | :--- |
| **Targeted 8-file backend offline suite** | Step `1.23M` clean run (`node --test delivery.test.js phase0-local-remediation.test.js hosting-config.test.js config.test.js auth-routes.test.js step18-server-wiring.test.js security-privacy-regression.test.js socket-runtime-origins.test.js`) | **77 pass, 0 fail, 0 skipped, 0 todo** (`exit 0`, `9,828.9 ms`) | Files unmodified since run |
| **Full backend offline suite** | Step `1.23M` clean run (`npm --prefix backend test`) | **887 pass, 0 fail, 0 skipped, 0 todo** (`exit 0`, `46,554.8 ms`) | Files unmodified since run |
| **Full frontend offline suite** | Step `1.23M` clean run (`npm --prefix frontend test`) | **109 pass, 0 fail, 0 skipped, 0 todo** (`exit 0`, `33,635.2 ms`) | Files unmodified since run |
| **Skip/TODO scan (`delivery.test.js`, `phase0-local-remediation.test.js`)** | Step `1.23M` `Select-String` scan | **0 matches** | Files unmodified since run |
| **Diff hygiene & file timestamps** | Step `1.23N` (`git diff --check`, `Get-Item`) | `DIFF_EXIT=0`; `backend/.env` (`934 B`, `2026-11-18`), `frontend/.env` (`35 B`, `2026-11-18`), and `STEP1.23B`–`STEP1.23M` reports untouched | Only `STEP1.23N-...md` created; zero DB/cloud/DNS/email/Git ops |

---

## Final Decision & Exact Boundary Notice

**`STEP1.23N_PHASE_A_READY_WITH_BLOCKERS`**

- **Phase A Local Milestone:** Locally complete and verified offline; ready to exit Phase A once authorized to begin non-production provider planning/headroom checks (and optionally tighten `backend/package.json` `engines.node` to `">=22"` locally).
- **Non-Transferable Offline Disclaimer:** **Offline verification does not establish live provider, staging, or production readiness.** Multi-user Phase 0 staging cannot open until all eight live-provider blocker categories above pass verification on the deployed stack at `$0` / no credit card.
