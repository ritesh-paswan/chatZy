# chatZy — Complete Project Completion & Public Launch Audit

**Audit Date:** 2026-12-19  
**Branch / Scope:** `feature/phase1-step1.6` (strictly read-only repository audit; zero source, schema, grant, deadline, admission, or environment changes; zero live DB execution during audit)  
**Verified Offline Baselines:** Backend `832/832 PASS`, Frontend `89/89 PASS`, live TiDB Stages 1–5 (`STAGE_5_PASS`, `0` leftovers on disposable `chatzy-step17b-test`), Stage 6 (`STAGE_6_NOT_READY`), historical Dec 8 Chromium E2E `50/50 PASS` (not re-run since Dec 8).

---

## 1. Overall Completion Assessment

**chatZy is NOT ready for public launch.**

- **What is strong:** Phase 0 authentication (`request-otp`, `verify-otp`, revocable `auth_sessions` + HttpOnly HS256 JWTs) and Phase 1 random-matchmaking backend/frontend state machines (`DatabaseAdmission`, pessimistic `MatchmakingRepository`, `SocketGateway`, `RoomManager`, `MatchingEngine`, `SafetyCoordinator`, `MatchmakingPanel`, `SafetyActions`) are **deeply engineered, race-hardened, and verified** (`832/832` backend offline, `89/89` frontend offline, and live TiDB Stages 1A–1D and 2–5 passing on disposable `chatzy-step17b-test`).
- **Why launch is blocked:**
  1. **No actual user communication exists:** Real-time **text messaging**, **1:1 audio**, and **1:1 video** are **0% implemented**. Once two verified students match today, the UI literally stops at: *"Live text messaging opens in Phase 2."* ([MatchmakingPanel.jsx:531-533](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/MatchmakingPanel.jsx#L531-L533)).
  2. **Matchmaking is hard-disabled in the main server:** [config.js:29-31](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L29-L31) throws an error if `MATCHMAKING_ENABLED=true`, and [server.js:45-56](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server.js#L45-L56) mounts **only** Phase 0 `/api/health`, `/api/auth`, and bare `attachSocketServer(httpServer)` — `createMatchmakingRuntime()` is composed only inside test harnesses.
  3. **Production email, admin UI, ops, and retention are missing:** `RESEND_API_KEY` is empty in `backend/.env`; there is no admin moderation dashboard UI for `/api/admin/safety/*`; there are no automated TTL retention/cleanup jobs, legal pages, Docker/CI/proxy/TURN configs, `SIGTERM` shutdown wiring in `server.js`, or Stage 6 live load verification.

### Completion Snapshot by V1 Pillar

| V1 Pillar | Est. Completion | Practical Status |
|---|---:|---|
| College-email auth & session security | **~90%** | Works offline & in Stage 3–5 DB checks; needs Resend domain/key + bounded `test:integration` live run + DB session retention |
| 1:1 Random matchmaking & safety state machine | **~85%** | Engine, safety, gateway, and student UI verified through Stage 5; **not wired into `server.js`**, Stage 6 unbuilt, no admin UI |
| Real-time text chat | **0%** | Deferred to Phase 2 (`mode: 'text'` placeholder only) |
| 1:1 Audio & video calling (WebRTC + TURN) | **0%** | Zero signaling, media UI, or ICE/TURN infrastructure |
| Production deploy, legal, CI/CD, retention & scaling | **~15%** | Env/TLS/helmet/CORS guards exist; zero deploy manifests, reverse-proxy config, cron cleanup, legal docs, or telemetry |
| **Overall Full V1 Public Launch Readiness** | **~45–50%** | Strong foundation and safety core; **Phase 2 communication + server integration + ops stack remain** |

---

## 2. Feature-by-Feature Status Matrix

*(Classifications strictly follow: `COMPLETE AND VERIFIED`, `IMPLEMENTED BUT NOT FULLY TESTED`, `PARTIALLY IMPLEMENTED`, `NOT IMPLEMENTED`.)*

| Feature / Area | Classification | Directly Observed Evidence & Gaps |
|---|---|---|
| **1. Landing Page & Auth UI** (`App.jsx`, `styles.css`, `chatzy-home.png`) | **`COMPLETE AND VERIFIED`** | Hero landing, 2-step OTP dialog, signed-in dashboard card, identity/disconnect recovery, logout HTTP 500 preservation verified (`89/89` frontend unit tests PASS today; Vite build & `50/50` Playwright passed Dec 8, re-run needed after future Phase 2 edits). |
| **2. College-Email Auth & Revocable Sessions** (`auth-routes.js`, `auth-utils.js`, `session.js`, `mailer.js`) | **`IMPLEMENTED BUT NOT FULLY TESTED`** | Exact domain allowlist, HMAC-SHA256 6-digit OTPs, cooldowns/quotas, transactional `users`+`auth_sessions` creation, and HttpOnly HS256 cookies verified (`832/832` offline; `verify-otp`/logout verified in live Stage 5). **Gaps:** `RESEND_API_KEY` empty in `backend/.env` (live email delivery untested); bounded `test:integration` (`13` harnesses) not yet run on `chatzy-step17b-test`; OTP counters reset on OTP deletion (`auth-routes.js:164`). |
| **3. Production Server & Feature Gate** (`server.js`, `config.js`) | **`PARTIALLY IMPLEMENTED`** | `config.js:31` forbids `MATCHMAKING_ENABLED=true`. `server.js` mounts only `/api/auth`, `/api/health`, and `attachSocketServer()` without `createMatchmakingRuntime()`, `SocketGateway`, `/api/admin/safety`, `DatabaseAdmission` for auth, or `SIGTERM`/`SIGINT` clean drain. |
| **4. Database Schema, Migrations & Safety Foundation** (`schema.sql`, `001`/`002`, `repository.js`, `db-admission.js`, `test-db-env.js`) | **`COMPLETE AND VERIFIED`** | 6-table schema, pessimistic transactions, idempotency keys (`creation_key`, `uq_reports_reporter_match`, `last_review_key`), 5-lane `DatabaseAdmission`, and disposable isolation verified offline (`832/832`) + live TiDB Stages 1–5 (`0` residue). **Caveat:** Protected dev/target `chatzy-db` schema state is untouched and unverified. |
| **5. 1:1 Random Matchmaking & Student Dashboard** (`engine.js`, `events.js`, `rooms.js`, `runtime.js`, `useMatchmaking.js`, `MatchmakingPanel.jsx`) | **`IMPLEMENTED BUT NOT FULLY TESTED`** | Full queue, 5s reservation, `RoomManager`, `skip`/`cancel`/`leave`, ownership fencing, lost-ACK recovery, and 2-slot concurrent cleanup verified (`832/832` backend, `89/89` frontend, live Stages 2–5). **Gaps:** Not mounted in `server.js`; Stage 6 (`10`-client live load) & `test:foundation:live` (`2` files) unexecuted; single-process cap (`2,000` accounts / `4,000` sockets). |
| **6. Real-Time Text Messaging (V1 Core)** | **`NOT IMPLEMENTED`** | `gateway-contract.js:62` only emits `{ matchId, mode: 'text' }`; `MatchmakingPanel.jsx:532` explicitly disables messaging (*"Live text messaging opens in Phase 2"*). Zero chat events, message composer/history UI, payload limits/sanitization, typing/read states, or abuse rate limits exist. |
| **7. One-to-One Audio & Video Calling (V1 Core)** | **`NOT IMPLEMENTED`** | Zero WebRTC (`RTCPeerConnection`, `getUserMedia`), SDP/ICE Socket.IO signaling, mute/camera/device controls, media permission recovery, or STUN/TURN infrastructure exist anywhere in `frontend/` or `backend/`. |
| **8. Multi-College Architecture** (`config.js`, `auth-utils.js`, `policy.js`, `candidate-reader.js`) | **`PARTIALLY IMPLEMENTED`** | Server-side CSV `ALLOWED_COLLEGE_DOMAINS` exact match + `users.college_domain` indexing work, and cross-college pairing is supported in engine logic without exposing partner domain/email. **Gaps:** `backend/.env.example` configures only one example domain (`iiita.ac.in`); no campus verification/onboarding directory, no UI listing supported colleges, no optional same-college vs any-college preference, no campus-level moderation/quota partitioning. |
| **9. Presence & Notifications** (`engine.js`, `socket.js`, `MatchmakingPanel.jsx`) | **`PARTIALLY IMPLEMENTED`** | Socket presence (`OFFLINE`/`IDLE`/`QUEUED`/`MATCHING`/`MATCHED`), tab-focus deadline checks, and accessible `aria-live` UI notices exist inside isolated matchmaking. **Gaps:** Inactive in `server.js`; zero Web Notifications/sound cues when a match arrives in a background tab, zero typing/media activity indicators, no privacy-safe server demand indicator. |
| **10. Student Safety Actions: Block, Report, Skip, Leave** (`SafetyActions.jsx`, `safety/service.js`, `safety/coordinator.js`) | **`IMPLEMENTED BUT NOT FULLY TESTED`** | 7-category reporting (`suspected_underage` caveat intact), transactional blocking, active + 24h post-match reporting, uncertain-ACK reconciliation, and `partner_left` privacy masking verified offline and live Stages 4–5 (`STAGE_5_PASS`). **Gaps:** Unmounted in `server.js`; post-match safety reference lives in client memory and clears on page refresh (`architecture.md:570`). |
| **11. Admin Moderation & Suspension System** (`safety/routes.js`, `safety/service.js`) | **`PARTIALLY IMPLEMENTED`** | Backend `/api/admin/safety/reports` (AES-GCM cursor pagination) & `/reports/:id/review` (CAS `review_version`, immediate socket disconnect on `account_suspended`) passed live Stages 4–5. **Gaps:** Not mounted in `server.js`; **0% frontend Admin UI**; `SAFETY_ADMIN_USER_IDS` empty by default; no account reactivation/unban endpoint, reporter appeal flow, or audit export. |
| **12. Security Controls & Rate Limiting** (`server.js`, `auth-routes.js`, `socket.js`, `gateway-policy.js`, `safety/routes.js`) | **`IMPLEMENTED BUT NOT FULLY TESTED`** | Helmet, exact `WEB_ORIGINS` CORS + mutation Origin checks, HttpOnly/SameSite cookies, HMAC OTPs, `16kb`/`2kb`/`10KB` payload caps, per-IP HTTP limit (`150/15m`, OTP `5` & `20`), Socket.IO `GatewayRates` + `120s` `RequestLedger` verified offline. **Gaps:** Phase 0 auth routes in `server.js` use `pool` directly outside `DatabaseAdmission`; all rate limiters are single-process in-memory; missing `Origin` header permits non-browser clients to reach Socket.IO handshake (relying cleanly on cookie session auth). |
| **13. Automated Data Retention & DB Cleanup Jobs** | **`NOT IMPLEMENTED`** | `schema.sql` includes `idx_verification_expiry`, `idx_auth_sessions_expiry`, and `idx_matches_retention`, **but zero scheduled cleanup/escalation workers exist** (`README.md:113`, `architecture.md:561`) for expired OTPs, revoked sessions, old matches (>24h/30d), or 90-day report retention/escalation. |
| **14. Deployment, CI/CD, Observability & Legal Pages** | **`NOT IMPLEMENTED`** | Zero `Dockerfile`, reverse-proxy/TLS config, process runner config, `.github/workflows` CI, structured error/RU metrics alerts, or Terms of Service / Privacy Policy / Grievance pages (`App.jsx:206` has a single 18+ checkbox only). |

---

## 3. Broken or Incomplete User Journeys & Missing Integrations

1. **Signed-in Student -> Dead End After Matching:** Signing in works, and in isolated test mode matching transitions to `MATCHED`, **but** today's `MATCHED` card only displays *"Verified partner"* badge + *"Live text messaging opens in Phase 2."* plus Skip/Leave/Block/Report — users **cannot talk, video-call, or send text** (`MatchmakingPanel.jsx:514-569`).
2. **Production Server Ignores Matchmaking & Safety APIs:** Running `npm --prefix backend start` exposes Phase 0 auth only (`server.js:45-51`); client `useMatchmaking` probes `/api/health`, receives no `availability` field, enters `phase 0 · disabled` mode cleanly, and never starts matchmaking or mounts `/api/admin/safety/*`.
3. **Headless Admin Moderation Workflow:** `/api/admin/safety/reports` and `/review` exist in `safety/routes.js`, but administrators have **no frontend UI or CLI workflow** to list open reports, inspect `suspected_underage`/harassment queues, suspend offending students, or reactivate mistakenly suspended accounts.
4. **Local-Only OTP Delivery Configuration:** `backend/.env` has `RESEND_API_KEY=<EMPTY>` and `DEV_PRINT_OTP` set; if `NODE_ENV=production` is deployed without configuring a verified Resend sending domain (`MAILER` throws `Email delivery not configured` at `mailer.js:8-10` and `request-otp` returns `503`), no student receives verification codes.
5. **Unverified Target Database (`chatzy-db`) Schema State:** All Stage 1–5 live schema bootstrap (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`) ran exclusively on disposable `chatzy-step17b-test`; protected `chatzy-db` was never altered or inspected here.

---

## 4. Infrastructure, Performance & Scalability Risks

### Required External Services & Infrastructure
- **Compute / Backend Host (Single-Instance initially):** 1 Node.js `>=20` container/VM behind HTTPS reverse proxy (`HOST=0.0.0.0` or `::`, `NODE_ENV=production`, `TRUST_PROXY_HOPS` verified, WebSocket upgrade support, TLS termination). **Important:** Sticky/multi-instance load balancing will break Socket.IO rooms, `SessionFences`, and in-memory queue state until Redis/distributed coordination is added (`architecture.md:536`).
- **Frontend Hosting:** Static SPA CDN (Cloudflare Pages, Vercel, or nginx) built via `vite build`, same-site domain strongly recommended (`COOKIE_SAMESITE=lax`, `api.<domain>` + `app.<domain>` or `/api` proxy to avoid third-party cookie blocking when `SameSite=none`).
- **Managed Database (`TiDB Cloud`):** Must verify production `chatzy-db` tier/RU limits. Notice **measured latency telemetry on `chatzy-step17b-test` (TiDB Cloud Starter, Singapore)** showed `p50 = 164.12 ms`, `p95 = 335.69 ms`, **`max = 2,474.73 ms`** (Stage 5 live, `618` queries), plus a `1,509.93 ms` 6-table outlier in Stage 1B and `ER_TABLEACCESS_DENIED_ERROR` on `SLOW_QUERY`. Running real multi-user production load on a free Starter cluster risks RU throttling pushing queries past `sqlCall`'s `3,000 ms` deadline unless Starter/Dedicated RU headroom is monitored and sized appropriately.
- **Transactional Email (`Resend`):** Custom verified sending domain with SPF/DKIM/DMARC records and bounce/complaint monitoring.
- **WebRTC Media Relay (`STUN/TURN`):** Mandatory before Audio/Video launch (campus firewalls/symmetric NATs regularly block P2P ICE, requiring coturn or managed TURN + short-lived HMAC TURN credentials).
- **Observability & Alerting:** Error tracking (scrubbed of PII/emails/report text), DB latency/RU alerts, uptime health probe (`/api/health`).

### Key Scalability & Concurrency Bottlenecks Already Observed
1. **Single-Process Architectural Ceiling (`policy.js:5`, `architecture.md:153, 536`):** Hard caps of `1,000` queued/held accounts, `2,000` online accounts, `4,000` sockets, `connectionLimit: 8` DB pool connections (`<= 2` `authentication`, `2` `foreground`, `2` `background` slots at `250 ms` wait). In Stage 4 offline burst tests (`CONCURRENCY_BURST_TELEMETRY`), simultaneous bursts of `4` or `8` socket handshakes at `75–100 ms` WAN RTT caused `50%`–`62.5%` expected `DB_ADMISSION_TIMEOUT` rejections cleanly before DB saturation; live Stage 5 sequential connects took `1.12–1.38 s` each.
2. **TiDB WAN Tail Latency vs `3s / 5s / 8s` Deadlines:** `sqlCall`'s `3,000 ms` whole-call ceiling and `DatabaseAdmission`'s `250 ms` permit wait prioritize fail-closed safety over queue tolerance. Un-warmed connections (`COM_STMT_PREPARE` + `Execute` = `2` RTTs) or TiDB Starter RU throttling leave narrow headroom under simultaneous user joins.
3. **24h Post-Match Safety Context Volatility (`architecture.md:570`):** If a student refreshes or loses the `match:ended` packet while eligible within 24h, frontend `recentSafety` disappears (no history list endpoint exists in Phase 1).

---

## 5. First Public Launch Scope vs Post-Launch Backlog

### Must Have for First Public Launch (V1 MVP)
1. Production server wiring (`server.js` + `config.js` runtime enablement + `SIGTERM` graceful shutdown via `runtime.shutdown()`).
2. Real-time **text chat** inside matched rooms (`Phase 2A` — client/server message events, strict rate limit, payload validation, ephemeral teardown on `leave`/`skip`/`disconnect`/`suspend`, UI composer + scroll + copy).
3. Verified college email delivery (`Resend` domain + multi-college domain configuration + live `test:integration`).
4. Minimal **Admin Moderation UI** consuming existing `/api/admin/safety/*` endpoints + basic unban/audit workflow + `SAFETY_ADMIN_USER_IDS` operational runbook.
5. Stage 6 live validation (`test:matchmaking:live:stage6` + Plan §E abort monitors) and `test:foundation:live` / bounded `test:integration` sign-off.
6. Automated OTP/session/match/report retention job, Legal/Privacy/Terms/18+ pages, reverse-proxy HTTPS + WebSocket deployment config, RU/latency alerting.
7. **Decision gate on Audio/Video:** Either launch **Text-First V1 Public Beta** (recommended lower risk/cost), OR include **1:1 WebRTC Audio/Video** (`Phase 2B`) in V1 if launch requires full multimodal calling from Day 1.

### Can Wait Until After Initial Launch (V1.1 / Growth)
- Multi-instance Redis state, shared rate limits, and horizontal scaling (only needed once concurrent campus demand approaches single-node ~`500–2,000` users or high HA requirements).
- College-specific filters / "same college vs cross-college" matching toggle & self-service college onboarding portal.
- Browser Push/Audio alerts, typing indicators, richer profile bios/interests (optional).
- Automated AI content/image moderation & automated appeals portal.

---

## 6. Prioritized Remaining Tasks & Estimated Effort

*(Estimates assume 1 experienced full-stack engineer; parallelizing Frontend/Backend/DevOps trims calendar time by ~30–35%.)*

| Priority | Task | Scope & Acceptance | Est. Effort |
|---|---|---|---:|
| **P0** | **Production Runtime Wiring & Graceful Shutdown** | Wire `createMatchmakingRuntime()` conditionally into `server.js` + safe `MATCHMAKING_ENABLED=true` gate in `config.js`, route Phase 0 `/api/auth` through `authDatabase`/`DatabaseAdmission` when enabled, add `SIGTERM`/`SIGINT` drain, update/verify offline + startup tests. | **2–3 days** |
| **P0** | **Real-Time Ephemeral Text Chat (`Phase 2A`)** | Extend Socket.IO contract (`chat:send`, `chat:message`, optional `chat:typing`), enforce active `MATCHED` + `RoomManager` + `GatewayRates` + length/control-char validation, keep zero durable chat DB storage (or explicit policy), build React chat panel in `MatchmakingPanel`, add unit + Playwright + live stage tests. | **4–6 days** |
| **P0** | **1:1 WebRTC Audio & Video Calling (`Phase 2B`)** *(if mandatory in Day-1 V1)* | Provision STUN/TURN + short-lived ICE token endpoint, implement Socket.IO WebRTC signaling (`offer`/`answer`/`ice`) bound strictly to `RoomManager` pairs, React local/remote media UI + mute/cam toggles + device error UX + clean media teardown on `skip`/`leave`/`block`/`suspend`, cross-browser E2E tests. | **8–12 days** *(or defer to V1.1)* |
| **P0** | **Stage 6 (`10`-Client) + Pending Stage 5 Sibling Live Runs** | Implement `stage6.test.js`, `test:matchmaking:live:stage6`, Plan §E sliding-window abort monitors, paced connection ramp, reconcile precheck in `800` cap, run offline tests, execute `test:foundation:live`, bounded `test:integration` + live Stage 6 on `chatzy-step17b-test`. | **3–4 days** |
| **P0** | **Minimal Admin Moderation UI & Operational Runbook** | Protected React `/admin` (or modal/sub-app) calling `/api/admin/safety/reports` + `/review`, safe confirmation for `account_suspended`, cursor pagination, admin allowlist setup docs; consider simple manual reactivation SQL/admin procedure. | **2–3 days** |
| **P0** | **Email Delivery (`Resend`), Target DB Cutover & Multi-College Setup** | Verify sender DNS (`EMAIL_FROM`, `RESEND_API_KEY`), finalize initial `ALLOWED_COLLEGE_DOMAINS`, verify/migrate production `chatzy-db` via guarded scripts, size TiDB tier/RU budget & alerts. | **1–2 days** |
| **P0** | **Automated Data Retention Cron + Legal Pages + Production Infra** | Add bounded scheduled cleanup for expired OTPs/sessions/old matches & 90d report escalation, add Privacy Policy / Terms / 18+ & Safety notice routes, add `Dockerfile` / HTTPS Nginx or Caddy reverse-proxy config / CI pipeline (`github actions`), health monitoring, and run fresh Chromium + security checks. | **4–6 days** |
| **P1** | **Match Found Sound/Notification & UX Polish** | Optional Web Notification / opt-in chime when matched in background tab, clearer supported-colleges help copy, multi-domain onboarding docs. | **1–2 days** |
| **P2** | **Horizontal Scaling (`Redis` + Shared Admission/Rooms)** | Replace process-local `SocketGateway`/`Engine`/`RoomManager`/`SessionFences`/`rateLimit` with distributed leases only when approaching single-node capacity. | **2–3 weeks** *(post-launch)* |

---

## 7. Deployment & Pre-Launch Checklist

- [ ] **Auth & Email:** Configure verified Resend domain (`RESEND_API_KEY`, `EMAIL_FROM`), set `DEV_PRINT_OTP=false`, test real inbox OTP round-trip & rate limits.
- [ ] **Database (`chatzy-db`):** Confirm TiDB tier RU/billing quotas, verify TLS 1.2+ cert verification (`DB_SSL=true`), run empty/safe preflight and apply missing `001_auth_sessions.sql` / `002_matchmaking_safety.sql` migrations, restrict DB runtime app user to least-privilege DML (`0` DDL on prod runtime user).
- [ ] **Secrets & Config:** Generate unique 32+ char `JWT_SECRET`, `OTP_HMAC_KEY`, distinct admin UUIDs (`SAFETY_ADMIN_USER_IDS`), pinned `MATCHMAKING_DEPLOYMENT_ID` UUID v4, exact `WEB_ORIGINS` (`https://...`), `ALLOWED_COLLEGE_DOMAINS`, `COOKIE_SAMESITE=lax` (same-site HTTPS preferred), `HOST=0.0.0.0` (ingress restricted to proxy), `TRUST_PROXY_HOPS` verified.
- [ ] **Backend Wiring & Tests:** `npm --prefix backend test` PASS, `npm --prefix frontend test` PASS, `npm --prefix frontend run build` PASS, Playwright E2E PASS (`01..06` + Phase 2 chat/A-V specs), live `test:foundation:live`, bounded `test:integration`, and `Stage 6` (`10`-client) PASS on disposable TiDB.
- [ ] **Infrastructure & Ops:** HTTPS reverse proxy (`WebSocket` `Upgrade` headers, proxy timeouts >= `120s`, strict `X-Forwarded-For` stripping), `SIGTERM` drain tested, TURN/STUN verified (if A/V enabled), retention cleanup job active, uptime/latency/5xx alerts enabled, Terms/Privacy/18+/Safety guidelines published.

---

## 8. Realistic Estimated Launch Timeline

- **Path A — Text-First Public Beta Launch** *(Verified Auth + Matchmaking + Real-Time Text Chat + Safety + Admin UI + Production Deploy & Stage 6)*:
  - **~3 to 4 weeks** (1 full-stack engineer; ~**2–3 weeks** with 2 engineers):
    - *Week 1:* Wire `server.js` runtime + graceful shutdown + Stage 6 harness/monitors + run Stage 6 / `foundation:live` / `integration` live gates.
    - *Week 2:* Build Phase 2A real-time text chat (backend Socket.IO events + rate/content safety + React chat UI + E2E tests).
    - *Week 3:* Build Admin Moderation UI + data-retention job + Legal/Trust pages + Resend DNS + production proxy/Docker/CI setup.
    - *Week 4:* Staging soak test on TiDB Cloud, Playwright & security audit pass, soft campus beta launch (initial 1–3 Indian college domains).

- **Path B — Complete V1 Public Launch Including 1:1 Audio & Video** *(adds WebRTC Signaling + TURN/STUN + Media UX + Network/Mobile E2E)*:
  - **~6 to 8 weeks** total (1 engineer; ~**4–6 weeks** small team):
    - Includes all Text-First MVP work above **plus 2–4 weeks** for coturn/managed TURN provisioning, WebRTC call state machine (`call` / mute / camera / ICE restart / cleanup on skip-block-suspend), cross-browser & campus-NAT testing, and extended Stage 6/soak testing.
