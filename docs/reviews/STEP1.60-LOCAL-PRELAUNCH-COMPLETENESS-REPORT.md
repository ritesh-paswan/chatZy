# Step 1.60 — Local Pre-Launch Completeness Report

**Date:** 2026-12-29  
**Execution Mode:** Strictly local / offline (`0` live database connections, `0` OTP emails, `0` `.env` access or edits, `0` cloud/DNS/TURN provisioning, `MATCHMAKING_ENABLED=false` default preserved)  
**Deliverable:** `docs/reviews/STEP1.60-LOCAL-PRELAUNCH-COMPLETENESS-REPORT.md`  
**Final Decision:** **`STEP1.60_PARTIALLY_VERIFIED_WITH_BLOCKERS`**

---

## 1. Initial Git Baseline

Captured before any Step 1.60 source or test modifications:
- **Branch HEAD:** `75a80864e7914ac93f26b0d2ddf56820e8cf586c` (`feat: complete Step 1.7B database safety and matchmaking validation`)
- **Pre-Step-1.60 Working Tree:** `186` pre-existing uncommitted paths (Steps `1.8`–`1.59`, including `STEP1.59-CONSOLIDATED-SECURITY-CLOSURE-AUDIT.md`) — preserved untouched unless explicitly listed in Section 11.
- **Post-Step-1.60 Working Tree:** `192` paths (`186` baseline + `5` new Step 1.60 source/test files/`frontend/src/legal/` directory + this report); `4` modified tracked files edited cleanly (`repository.js`, `runtime.js`, `integrated-runtime.js`, `App.jsx`, `styles.css` — note `styles.css` + `integrated-runtime.js` + `App.jsx` + `repository.js` + `runtime.js` were already part of the `186`-entry uncommitted baseline before Step 1.60).
- **Protected Invariants Verified Unchanged:** `backend/src/db.js` (`connectionLimit: 8`), `backend/src/db-admission.js` (`authentication/foreground/background/critical-*` slot & wait bounds and `3,000 ms` connection timeout), `backend/src/matchmaking/deadline.js` (`3s/5s/8s` deadlines), `backend/src/config.js` (`MATCHMAKING_ENABLED=false` default), `backend/fly.toml`, and `.github/workflows/deploy-backend-single.yml` were untouched during Step 1.60.

---

## 2. Files Inspected

- **Roadmaps & Audit Baselines:** [STEP1.59-CONSOLIDATED-SECURITY-CLOSURE-AUDIT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.59-CONSOLIDATED-SECURITY-CLOSURE-AUDIT.md), [STEP1.50-CONSOLIDATED-PRODUCT-SECURITY-AUDIT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.50-CONSOLIDATED-PRODUCT-SECURITY-AUDIT.md), [STEP1.7B-COMPLETION-PRODUCTION-READINESS-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.7B-COMPLETION-PRODUCTION-READINESS-REPORT.md), [CHATZY-FINAL-COMPLETION-AUDIT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/CHATZY-FINAL-COMPLETION-AUDIT.md), [phase0-auth-validation.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/phase0-auth-validation.md), [phase1-architecture.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/phase1-architecture.md), [phase1-step1.2-validation.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/phase1-step1.2-validation.md)
- **Schema & Migrations:** [backend/schema.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/schema.sql), [000_phase0_core.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/000_phase0_core.sql), [001_auth_sessions.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/001_auth_sessions.sql), [002_matchmaking_safety.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/002_matchmaking_safety.sql), [003_student_profiles.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/003_student_profiles.sql)
- **Backend Runtime, Auth, DB & Safety:** [repository.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js), [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js), [db.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js), [db-admission.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db-admission.js), [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js), [server.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server.js), [server-lifecycle.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server-lifecycle.js), [auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js), [auth-utils.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-utils.js), [auth-database.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-database.js), [session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js), [session-runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session-runtime.js), [profile-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-routes.js), [safety/service.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/safety/service.js), [safety/routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/safety/routes.js), [safety/coordinator.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/safety/coordinator.js)
- **Backend Tests & Doubles:** [step18-server-wiring.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step18-server-wiring.test.js), [step151-security-remediation.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step151-security-remediation.test.js), [runtime-composition.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/runtime-composition.test.js), [matchmaking-repository.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/matchmaking-repository.test.js), [matchmaking-schema.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/matchmaking-schema.test.js), [security-privacy-regression.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/security-privacy-regression.test.js), [integrated-runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/integrated-runtime.js), [foundation-store.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/foundation-store.js)
- **Frontend & Tests:** [frontend/src/App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx), [frontend/src/styles.css](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css), [frontend/index.html](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/index.html), [Modal.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/components/ui/Modal.jsx), [ProfileDiscoveryPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/profile/ProfileDiscoveryPanel.jsx), [breakpoints.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles/breakpoints.js), [matchmaking-ui.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/matchmaking-ui.test.js), [brand-typography.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/brand-typography.test.js), [hosting-stage2.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/hosting-stage2.test.js), [01-phase0-and-auth.spec.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/e2e/01-phase0-and-auth.spec.js), [09-student-journeys.spec.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/e2e/09-student-journeys.spec.js)

---

## 3. Existing Retention Implementation Findings (Phase A)

1. **Already implemented in `MatchmakingRepository` (`backend/src/matchmaking/repository.js#L396-L445`):**
   - `retentionCandidates(limit = 100)` selected terminal `RESOLVED` / `DISMISSED` `user_reports` (`created_at <= now - 90 * DAY`, scoped by `matches.deployment_id`) plus unreferenced `ENDED` matches (`publication_state <> 'UNPUBLISHED'`, `ended_at <= now - 30 * DAY`, `NOT EXISTS user_reports`).
   - `escalationCandidates(limit = 25)` projected `OPEN` / `REVIEWING` overdue reports (`>= 7 * DAY` -> `REVIEW_OVERDUE`, `>= 89 * DAY` -> `RETENTION_REVIEW_REQUIRED`).
   - `purgeRetention({ reportIds, matchIds })` rechecked preconditions inside bounded `'background'` per-record `FOR UPDATE` transactions respecting `users -> matches -> user_reports` lock ordering.
   - Synchronous OTP deletion occurred only on successful `verify-otp` (`auth-routes.js#L263`) or failed `register` delivery (`auth-routes.js#L191`).
2. **Incomplete prior to Step 1.60:**
   - Zero automated worker or scheduler executed `retentionCandidates`, `purgeRetention`, or `escalationCandidates`.
   - Zero cleanup existed for expired/abandoned `verification_otps` rows (including `F-52-01` cooldown sentinel rows after rate-limit expiration) or expired/revoked `auth_sessions` rows.
   - No runtime shutdown coordination drained scheduled cleanup passes.
3. **Existing tables and available columns/indexes:**
   - Only `users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`, and `student_profiles` exist (no dedicated `escalations` table and **no** chat messages/transcript tables).
   - Indexing available for bounded scans without table scans: `idx_verification_expiry(expires_at)` on `verification_otps`, `idx_auth_sessions_expiry(expires_at)` on `auth_sessions` (`revoked_at` is intentionally unindexed), `idx_matches_retention(deployment_id, ended_at, id)` on `matches`, and `idx_reports_review(status, created_at, id)` / `idx_reports_context(match_id, created_at)` on `user_reports`.

---

## 4. Implemented Retention Behavior (Phase B)

Implemented cleanly across [repository.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js), [retention-worker.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/retention-worker.js), and enabled runtime composition in [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js):

- **Verification OTP retention (`otpRetentionCandidates` / `purgeExpiredOtps`):**
  - Bounded indexed read (`LIMIT <= 100`) on `idx_verification_expiry`: `SELECT email FROM verification_otps WHERE expires_at<=? ORDER BY expires_at,email LIMIT ?`.
  - Per-email `'background'` transaction (`FOR UPDATE`) verifies BOTH verification expiry (`expires_at <= now`) **AND** full OTP lifecycle rate-limit expiry (`sent_window_started_at + OTP_WINDOW_MS <= now` [15m] and `last_sent_at + OTP_RESEND_COOLDOWN_MS <= now` [60s]) so persistent `F-52-01` cooldown/window quotas are never bypassed early.
  - Operation metadata omits `email` completely (`{ kind: 'retain-otp' }`).
- **Auth session retention (`sessionRetentionCandidates` / `purgeExpiredSessions`):**
  - Bounded indexed read (`LIMIT <= 100`) on `idx_auth_sessions_expiry`: `SELECT id FROM auth_sessions WHERE expires_at<=? ORDER BY expires_at,id LIMIT ?`.
  - Per-session `'background'` transaction follows canonical K.1 lock order (`users` -> `auth_sessions` via `lockUsers` + `lockSessions`), confirms `user_id` parity and `expires_at <= now`, and deletes safely. Active sessions (`expires_at > now`) and unexpired revoked sessions (`expires_at > now`, preserved for `SESSION_REVOKED` audit/reconciliation and avoiding an unindexed table scan on `revoked_at`) remain untouched until session expiration (`DURATION_MS = 7d`).
- **Match, report, and escalation execution:**
  - Reuses existing `retentionCandidates(batchLimit)`, `purgeRetention(...)`, and `escalationCandidates(escalationLimit)` per-item in sequential single-slot `'background'` calls.
- **Worker lifecycle, concurrency, shutdown & logging (`createRetentionWorker`):**
  - Default `intervalMs = 15 * 60 * 1000` (scheduled recursively via `timers.setTimeout` only *after* a run completes; `timer.unref?.()` applied; zero automatic runs on module import; zero runs before `runtime.start()`).
  - Concurrent `runOnce()` mutex skips overlapping invocations (`skipped: true, reason: 'already_running'`).
  - `beginShutdown()` cancels pending timers immediately and blocks new executions (`reason: 'shutdown'`); loop checks `shouldStop()` (`closed || isDraining()`) before every category read and before every per-record transaction; `createIntegratedRuntime.shutdown()` drains in-flight retention work inside `deadlineMs` (`components.retentionDrained`) before `poolCloser.close()`.
  - Partial item/category failures roll back their single transaction, record `safeErrorCode`, and allow sibling items/categories to complete and retry idempotently on DB recovery.
  - Structured logs record only numeric counters and `safeErrorCode` values — zero emails, OTP hashes/codes, JWTs, session IDs, user IDs, or report IDs/categories.
- **Disabled Phase 0 boundary (`createDisabledRuntime`):**
  - Intentionally leaves `retention: null` in disabled mode (`MATCHMAKING_ENABLED=false`) rather than bypassing `DatabaseAdmission` on raw `pool` or requiring unverified `002_matchmaking_safety.sql` (`matches` / `user_reports`) tables. Documented explicitly under Section 8 and Section 10.

---

## 5. Retention Policy & Schema Verification

| Data Category | Table & Index Used | Enforced Retention Rule | Protected / Preserved Records |
|---|---|---|---|
| Verification OTPs | `verification_otps` (`idx_verification_expiry`) | Delete when `expires_at <= now`, `sent_window_started_at + 15m <= now`, and `last_sent_at + 60s <= now` | Unexpired OTPs (`expires_at > now`) and expired OTPs whose 15-minute `F-52-01` rate-limit window is still active |
| Auth sessions | `auth_sessions` (`idx_auth_sessions_expiry`) | Delete after `expires_at <= now` (`7d` `DURATION_MS` lifetime, covering expired and expired+revoked sessions) | Active sessions (`expires_at > now`) and unexpired revoked sessions (preserving `SESSION_REVOKED` audit without unindexed scans) |
| Random matches | `matches` (`idx_matches_retention`) | Delete `30 * DAY` after `ended_at` for `ENDED`, non-`UNPUBLISHED` rows of configured `deployment_id` | Active/pending matches, `UNPUBLISHED` matches awaiting reconciliation, matches within 30d, and any match referenced by a report |
| Safety reports | `user_reports` (`idx_reports_review`, `idx_reports_context`) | Delete `RESOLVED` / `DISMISSED` reports at `created_at <= now - 90 * DAY` | `OPEN` / `REVIEWING` reports held indefinitely for review (escalated at `7d` / `89d`), reports `< 90d` |
| Account blocks | `user_blocks` | Permanent (zero expiry) | All directed `user_blocks` rows preserved across discovery and matchmaking |
| Profiles & accounts | `users`, `student_profiles` | Retained for account lifecycle | All account and profile rows preserved |
| Chat transcripts | *(None in schema)* | Strictly in-memory only (`0` persisted messages) | Zero chat history tables exist anywhere in `schema.sql` or migrations |

---

## 6. Legal and Safety Pages Completed (Phase D)

Created [frontend/src/legal/LegalSafetyPages.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx), integrated across landing, authentication modal, and signed-in workspace footers in [frontend/src/App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx) and [frontend/src/styles.css](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css):

1. **Privacy Policy (`#legal/privacy-policy`):** Covers Indian DPDP Act 2023 & IT Act 2000 compliance context without false certifications, minimal collected data, strict ephemeral chat/non-recorded P2P audio/video boundaries, full separate retention table, explicit non-anonymity/WebRTC ICE peer-IP/screen-capture caveats, and placeholder operator identity.
2. **Terms of Service (`#legal/terms`):** Distinguishes verified product behavior vs. paused live matching (`MATCHMAKING_ENABLED=false`) & external deployment prerequisites, specifies adult eligibility without overstating domain OTP/checkbox verification as legal identity/enrollment proof, outlines abuse prohibitions, moderation suspension, and placeholder Indian governing jurisdiction.
3. **Community Guidelines / Safety Rules (`#legal/guidelines`):** Documents campus conduct rules, private bidirectional blocking (`Discover` + `Matchmaking`), 7-category 24-hour reporting workflow, restricted review queue, and A/V permission etiquette.
4. **18+ Eligibility & Safety Notice (`#legal/eligibility`):** Explains adult-only eligibility, limits of email OTP & self-attestation, non-sanction priority review handling for `suspected_underage`, and direct peer media risk disclosures.
5. **Grievance & Reporting Information (`#legal/grievance`):** Explains in-product Block/Report first-line escalation alongside placeholder Intermediary Grievance Officer fields (`[GRIEVANCE OFFICER NAME — PLACEHOLDER PENDING APPOINTMENT]`, placeholder email/address/SLA) with zero fabricated names, corporate registrations, emails, or addresses.

---

## 7. Accessibility and Navigation Results

- **Consistent Navigation Without Disrupting Core Flows:** Preserved the exact 4 signed-in workspace nav tabs (`Discover`, `My Profile`/`Profile`, `Settings / Privacy`/`Privacy`, `Chats`), `#moderation`, `Auth` modal inputs (`#displayName`, `#collegeEmail`, `.checkline`, `#verificationCode`), and live WebSocket lifecycle cleanly; switching to `#legal/*` while signed in keeps `useMatchmaking` alive without tearing down sockets.
- **Dirty Profile Protection:** Clicking any footer legal link while editing `My Profile` or `Settings / Privacy` triggers the `Unsaved profile changes` confirmation dialog (`Keep editing` / `Discard changes`), verified end-to-end in Playwright (`10-legal-safety-pages.spec.js`).
- **Keyboard & Focus Management:** Verified `Tab` navigation to footer links, `ArrowLeft`/`ArrowRight`/`Home`/`End` roving tab switching in `<TabGroup mode="tablist">`, heading focus landing on `#legal-doc-heading`, focus return on `← Back to home` (to `Start chatting`) / `← Back to workspace` (to `#workspace-main`), and auto-dismissing the auth dialog when navigating from modal legal links.
- **Responsive Viewports & Touch Targets (`320px`, `375px`, `768px`, `1280px`):** Zero horizontal overflow (`scrollWidth <= clientWidth`) verified across all 5 legal pages at all 4 breakpoints in Chromium (`10-legal-safety-pages.spec.js`) with `>= 44px` touch targets under `<= 860px` / coarse pointers.

---

## 8. `F-50-02` Phase 0 Governance Review Findings (Phase F)

Inspected `createDisabledRuntime` vs `createIntegratedRuntime` in [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js), [db.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js), [db-admission.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db-admission.js#L14), [safety/routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/safety/routes.js), [profile-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-routes.js), [step18-server-wiring.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step18-server-wiring.test.js#L364-L370), [step151-security-remediation.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step151-security-remediation.test.js#L503-L520), and [security-privacy-regression.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/security-privacy-regression.test.js#L473):

1. **Meaningful Phase 0 Student Traffic:** **Yes.** Since Step 1.37 defaulted disabled-mode logins to `Discover` and `My Profile`, a `MATCHMAKING_ENABLED=false` backend serves real OTP sign-ins, session restores, profile mutations, and multi-college discovery queries.
2. **Safety Reporting & Moderation in Phase 0:** User reporting/blocking inside chat is strictly match-scoped (`matches` + Socket.IO `safety:*`) and inactive when matchmaking is off; `user_blocks` discovery filtering already operates in disabled mode since Step 1.38. However, `/api/admin/safety/*` is intentionally unmounted (`404`) when `MATCHMAKING_ENABLED=false` because `SafetyService`/`MatchmakingRepository` depend on `MATCHMAKING_DEPLOYMENT_ID` (optional/unset in Phase 0) and `002_matchmaking_safety.sql` (`matches`, `user_reports`, unverified in disabled startup). Existing tests explicitly pin `404` on `/api/admin/safety/*` (`step18-server-wiring.test.js:364`, `step151:503`).
3. **Raw Pool Access Acceptability:** `db-admission.js:14` and `step18-server-wiring.test.js:368` (`snap.admittedQueries.length === 0`) intentionally keep Phase 0 routes on raw `pool` (`connectionLimit: 8`, `waitForConnections: true`) bounded only by per-IP `express-rate-limit` (`5/15m` OTP, `20/15m` verify, `120/15m` / `30/15m` profile, `150/15m` `/api`). This is acceptable **only** for low-concurrency staging smoke tests; under slow TiDB latency spikes or high concurrent student load, raw `pool` lacks `DatabaseAdmission`'s `2 slots / 250ms` fail-fast queue bounds and `3s`/`8s` deadlines.
4. **Intentional Separation vs. Governance Gap:** It is an **intentional architectural separation that creates real Phase 0 operational governance gaps** whenever:
   - Disabled Phase 0 experiences high concurrent discovery/login traffic without `DatabaseAdmission` shedding.
   - An operator flips `MATCHMAKING_ENABLED=true -> false` as a kill switch (`STEP1.7B`) while historical `OPEN`/`REVIEWING` Phase 1 reports remain unreviewed (`#moderation` returns `404`).
   - Phase 0 runs long-term without running the enabled runtime's `RetentionWorker` (`retention: null` in disabled mode to avoid raw-pool admission bypasses and missing `002` table failures).
5. **Local Code Correction Determination:** **No runtime modification was made to `createDisabledRuntime`.** Rewiring disabled mode blindly to `DatabaseAdmission` or mounting `/api/admin/safety` violates pinned Phase 0 test contracts (`step18-server-wiring.test.js:364,368`, `step151-security-remediation.test.js:503`) and breaks pure Phase 0 (`000+001+003`) deployments lacking `002` tables or `MATCHMAKING_DEPLOYMENT_ID`. Resolving `F-50-02` requires an explicit future architectural approval specifying whether Phase 0 must require `002` schemas / `DatabaseAdmission` / `MATCHMAKING_DEPLOYMENT_ID` or introduce a dedicated admission-wrapped Phase 0 moderation/maintenance composition.

---

## 9. Tests Executed & Exact Counts

All checks below ran sequentially after the final source and test edits (zero `.env`, live TiDB, Resend, or cloud invocations):

| Check / Suite | Exact Command | Total | Passed | Failed | Skipped | Exit Code & Duration | Notes |
|---|---|---|---|---|---|---|---|
| **Focused Backend (Retention + Security `1.51`–`1.57`)** | `node --test backend/tests/retention-worker.test.js backend/tests/step151-security-remediation.test.js backend/tests/step152-adversarial-security-audit.test.js backend/tests/step153-security-remediation.test.js backend/tests/step155-auth-remediation.test.js backend/tests/step157-security-remediation.test.js` | `25` | `25` | `0` | `0` | Exit `0` (`2.03s`) | Offline DB substitutes, loopback HTTP/WS, TCP frame checks |
| **Focused Frontend Legal Unit Suite** | `node --test frontend/tests/legal-safety-pages.test.js` | `3` | `3` | `0` | `0` | Exit `0` (`0.37s`) | SSR all 5 legal pages, placeholders, Indian context, zero banned phrasing |
| **Full Backend Suite (Chained Initial Run)** | `npm --prefix backend test` *(chained inside `task-15823`)* | `960` | `959` | `1` | `0` | Exit `1` (`35.39s`) | Transient parallel CPU IPC timing failure at legacy `tests/deploy-fly-single.test.js:1297` (`ENOENT` on 300ms pause lock handoff) |
| **Full Backend Suite (Clean Sequential Rerun)** | `npm --prefix backend test` | `960` | `960` | `0` | `0` | Exit `0` (`35.31s`) | Clean pass across all offline unit/integration suites (live TiDB suites require opt-in flags & stayed unexecuted) |
| **Full Frontend Unit Suite** | `npm --prefix frontend test` | `149` | `149` | `0` | `0` | Exit `0` (`33.44s`) | Covers `146` existing + `3` Step 1.60 legal SSR/route checks |
| **Full Playwright Chromium/Chrome/Edge E2E Suite** | `npm --prefix frontend run test:e2e` | `68` | `68` | `0` | `0` | Exit `0` (`4.8m` / `0` retries) | Covers `01`–`09` regressions (`66`) + `10-legal-safety-pages.spec.js` (`2`: landing/modal/keyboard/responsive `320–1280px` + signed-in workspace/dirty guard/hash reload) |
| **Diff & Artifact Hygiene** | `git diff --check` + `Test-Path frontend/test-results` | — | Clean | `0` | — | Exit `0` | `frontend/test-results = False`, `test-results = False` |

---

## 10. Failures and Limitations

1. **Chained initial `npm --prefix backend test` flake (`tests/deploy-fly-single.test.js:1297`):** Pre-existing child-process `300 ms` lock timing race failed once under heavy chained CPU load (`959/960`) and passed cleanly at `960/960` on clean sequential rerun.
2. **Offline test doubles vs. real TiDB Starter:** Verification used in-memory/loopback doubles (`createIntegratedPool`, mock `student_profiles` routes in Playwright E2E) rather than live TiDB Cloud Starter TCP+TLS queries.
3. **Disabled Phase 0 (`MATCHMAKING_ENABLED=false`) runtime limitation:** `RetentionWorker` (`runtime.retention === null`) and `/api/admin/safety` do not execute in disabled Phase 0 mode because `createDisabledRuntime` omits `DatabaseAdmission`, `MATCHMAKING_DEPLOYMENT_ID`, and `002_matchmaking_safety.sql` table verification.
4. **Placeholder legal entity/Grievance fields:** Organizational legal name, registered office address, Grievance Officer name, grievance email, and disposal SLA remain explicit bracketed placeholders until real legal entity/domain/staffing details exist.
5. **Untested browser/assistive platforms:** Screen readers (`NVDA`/`VoiceOver`), Desktop Firefox, Android Chrome, and iOS Safari remain untested locally (`Chromium 159`, `Chrome 159`, `Edge 159` desktop/viewport emulation only).

---

## 11. Changed-File Inventory (Step 1.60 Scope)

| File | Action | Purpose |
|---|---|---|
| [backend/src/matchmaking/repository.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js) | Modified | Added index-backed `otpRetentionCandidates`, `purgeExpiredOtps` (with OTP window/cooldown guards), `sessionRetentionCandidates`, and `purgeExpiredSessions` (`users -> sessions` lock order) under `'background'` admission |
| [backend/src/matchmaking/retention-worker.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/retention-worker.js) | Created | Added bounded non-overlapping `createRetentionWorker` scheduler with error isolation, draining aborts, graceful shutdown, and zero-PII logging |
| [backend/src/matchmaking/runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js) | Modified | Mounted `retentionWorker` on enabled runtime lifecycle (`start`, `shutdown`, `collectDiagnostics().retentionDrained`) while keeping disabled runtime `retention: null` |
| [backend/tests/helpers/integrated-runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/integrated-runtime.js) | Modified | Added SQL mock handlers for `verification_otps` / `auth_sessions` retention queries and forwarded `retentionOptions` |
| [backend/tests/retention-worker.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/retention-worker.test.js) | Created | Added 5 Phase C test scenarios covering all retention rules, window/held/block preservation, batch limits, overlap lock, rollbacks/outage recovery, graceful shutdown, zero PII logs, and disabled-mode boundary |
| [frontend/src/legal/LegalSafetyPages.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx) | Created | Added SSR-safe accessible React views & hash route helpers for Privacy Policy, Terms of Service, Community Guidelines, 18+ & Safety Notice, and Grievance & Reporting |
| [frontend/src/App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx) | Modified | Added `#legal/*` hash routing, footer legal nav across landing and signed-in views, inline auth card legal links, dirty-profile discard protection, and Back focus return |
| [frontend/src/styles.css](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css) | Modified | Added Obsidian Scholar styling and `<= 860px` / coarse-pointer touch targets for `.landing-footer`, `.footer-legal-nav`, `.legal-card`, `.legal-retention-list`, and `.auth-legal-inline` |
| [frontend/tests/legal-safety-pages.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/legal-safety-pages.test.js) | Created | Added 3 Phase E unit/SSR tests covering routing, truthful disclaimers, placeholders, zero banned phrasing, and `App` footer links |
| [frontend/e2e/10-legal-safety-pages.spec.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/e2e/10-legal-safety-pages.spec.js) | Created | Added 2 Playwright E2E specs verifying landing/modal/workspace legal navigation, `ArrowRight` keyboard tabs, `320–1280px` zero-overflow layouts, dirty-edit guard, and hash reload |
| [docs/reviews/STEP1.60-LOCAL-PRELAUNCH-COMPLETENESS-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.60-LOCAL-PRELAUNCH-COMPLETENESS-REPORT.md) | Created | This verification report |

---

## 12. Security Implications

- **Protected Admission & Locking Invariants Preserved:** All new retention queries/deletes run through `MatchmakingRepository`'s existing `DatabaseAdmission` `'background'` lane (`2 slots / 250ms`), `3s/8s` deadlines, `FOR UPDATE` revalidation, and `users -> sessions -> matches -> user_reports` K.1 lock ordering.
- **Abuse/Rate-Limit Continuity (`F-52-01`):** Retaining `verification_otps` rows until BOTH `expires_at` (`10m`) AND `sent_window_started_at + 15m` / `last_sent_at + 60s` expire ensures cleanup never prematurely resets active OTP quotas or `signin` cooldown sentinels.
- **Session Audit Continuity:** Retaining revoked `auth_sessions` until `expires_at` (`7d`) prevents full-table scans on unindexed `revoked_at` while preserving `'SESSION_REVOKED'` classification and `reconcile` truthfulness for live tokens.
- **Zero PII/Transcript Leakage:** Retention worker logs strictly emit counts and `safeErrorCode` strings; chat transcripts remain completely unpersisted; Legal/safety UI avoids XSS (`dangerouslySetInnerHTML`), preserves `_headers` CSP compliance, and discloses honest privacy/WebRTC/email-control boundaries accurately.

---

## 13. Remaining External & Governance Blockers

1. **`F-50-02` Phase 0 Runtime Governance (Architectural Decision Required Before Multi-Student Phase 0 Traffic):** Decide whether `MATCHMAKING_ENABLED=false` stays low-concurrency raw-pool without moderation/retention OR receives a future approved admission-wrapped + moderation/maintenance Phase 0 architecture.
2. **Real TiDB Cloud Starter Verification & Migrations (`000`–`003`):** Live `FOR UPDATE` locking, index usage on `idx_verification_expiry`/`idx_auth_sessions_expiry`/`idx_matches_retention`, `9007` write conflicts, least-privilege grants, and `003_student_profiles.sql` execution remain external prerequisites.
3. **Real Email Delivery (`Resend` DNS & `.edu`/`.ac.in` Deliverability) & `F-54-03`:** Unverified externally (`DEV_PRINT_OTP` disabled in production; `EMAIL_REQUIRED` fails closed until verified).
4. **Reverse-Proxy `TRUST_PROXY_HOPS` (`F-50-05`) & Hosting Model:** Needs live proxy calibration and single always-on Singapore compute enforcement (`MATCHMAKING_ENABLED=false` stays mandatory on sleeping free hosts).
5. **WebRTC TURN (`F-50-06`) & Real Cross-Device/Browser Coverage:** STUN-only calling remains blocked on symmetric NATs/university firewalls without metered ephemeral TURN; Firefox, Android Chrome, and iOS Safari remain untested.
6. **Legal Entity & Grievance Officer Publication:** Replace bracketed organizational placeholders in `LegalSafetyPages.jsx` once formal operator identity, Indian registered address, domain email, and Grievance Officer details are approved.
7. **Repository Hygiene:** Review and commit accumulated uncommitted working-tree work (`192` entries above `HEAD 75a8086`) cleanly before tagged CI/staging deployment.

---

## 14. Final Decision

**`STEP1.60_PARTIALLY_VERIFIED_WITH_BLOCKERS`**

Local bounded data retention (`MatchmakingRepository`, `createRetentionWorker`, enabled `runtime.js` lifecycle integration, and `5/5` comprehensive offline retention tests) and accessible, truthful Indian-context Legal & Safety pages (`LegalSafetyPages.jsx`, `#legal/*` integration in `App.jsx`/`styles.css`, `3/3` unit tests, and `2/2` Playwright E2E specs) are implemented and verified alongside full offline regression suites (`960/960` backend, `149/149` frontend, `68/68` Playwright E2E, `git diff --check` exit `0`). Overall status stays **`STEP1.60_PARTIALLY_VERIFIED_WITH_BLOCKERS`** because `F-50-02` Phase 0 governance (`DatabaseAdmission` bypass / absent `/api/admin/safety` / inactive `RetentionWorker` when `MATCHMAKING_ENABLED=false`) cannot be resolved locally without an explicit architectural change to Phase 0 contracts, legal entity/Grievance Officer identity details remain placeholders, and live TiDB/Resend/proxy/TURN/multi-device external gates remain unprovisioned.
