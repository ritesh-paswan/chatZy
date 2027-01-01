# Step 1.61 — Independent Retention & Legal/Safety Verification Audit

**Date:** 2026-12-30  
**Audit Type:** Strictly read-only, adversarial independent verification (`0` edits to source, tests, configs, schemas, migrations, or `.env`)  
**Audited Baseline:** `HEAD 75a80864e7914ac93f26b0d2ddf56820e8cf586c` (`192` pre-audit working-tree paths including Step 1.60 additions)  
**Primary Report Audited:** [STEP1.60-LOCAL-PRELAUNCH-COMPLETENESS-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.60-LOCAL-PRELAUNCH-COMPLETENESS-REPORT.md)  
**Final Verdict:** **`STEP1.61_INDEPENDENT_AUDIT_PASS_WITH_BLOCKERS`**

---

## 1. Executive Verdict

**`STEP1.61_INDEPENDENT_AUDIT_PASS_WITH_BLOCKERS`**

Independent source inspection, read-only adversarial in-memory boundary/shutdown probes, WCAG contrast verification, and sequential full-suite execution confirm that Step 1.60's core objectives—bounded background database retention ([retention-worker.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/retention-worker.js), [repository.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js), [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js)) and truthful Indian-context Legal & Safety documentation ([LegalSafetyPages.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx), [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx), [styles.css](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css))—are implemented safely, preserve all protected `DatabaseAdmission` / deadline / disabled-by-default invariants, and pass all Step 1.60 focused, frontend unit (`149/149`), and Playwright E2E (`68/68`) suites cleanly.

**Why the verdict is `PASS_WITH_BLOCKERS` rather than unconditional `PASS`:**
1. **Verified local findings (`2` Medium / P2, `4` Low / P3):**
   - `AUD-61-01` (`P2`): The clean uninterrupted `npm --prefix backend test` suite failed `1/960` (`BACKEND_EXIT=1`) on pre-existing Step 1.20E timing-sensitive concurrency test [deploy-fly-single.test.js#L1294](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/deploy-fly-single.test.js#L1294) (`Expected: 'error', Actual: 'acquired'`) under Windows multi-worker parallel test contention; the test file passed `8/8` when run in isolation.
   - `AUD-61-02` (`P2`): `otpRetentionCandidates()` ([repository.js#L447-L458](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js#L447-L458)) queries only `WHERE expires_at<=?` without pre-filtering `sent_window_started_at` and `last_sent_at`, causing unnecessary empty `'background'` `FOR UPDATE` transactions between minute `10` (`OTP_TTL_MS`) and minute `15` (`OTP_WINDOW_MS`) and permitting batch starvation when `>= batchLimit` rows share `expires_at` inside active quota windows.
   - Four Low (`P3`) legal/UI findings (`AUD-61-03` through `AUD-61-06`): unqualified retention schedule wording when `MATCHMAKING_ENABLED=false`, undefined `--accent-border` CSS custom property in [styles.css#L1527](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css#L1527), copy-pasted misindented `.card-bottom` legal snippet inside the signed-in sidebar ([App.jsx#L1143-L1166](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L1143-L1166)), and ARIA tablist `ArrowRight` focus shifting immediately onto `#legal-doc-heading` ([LegalSafetyPages.jsx#L357-L361](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx#L357-L361)).
2. **Unresolved architectural governance gap (`F-50-02`):** `MATCHMAKING_ENABLED=false` still omits `DatabaseAdmission`, `/api/admin/safety/*` (`404`), and `RetentionWorker` (`retention: null`).
3. **External infrastructure & legal gates:** Live TiDB Cloud Starter verification/migrations (`000`–`003`), Resend DNS/institutional OTP delivery, proxy `TRUST_PROXY_HOPS` (`F-50-05`), WebRTC TURN media relay (`F-50-06`), untested browsers/screen readers (Firefox, Android Chrome, iOS Safari, NVDA/VoiceOver), and placeholder Indian operator/Grievance Officer identity details keep production readiness blocked.

---

## 2. Audit Scope & Methodology

- **Restrictions Observed:** Zero modifications to application source, tests, build/CI config, SQL schemas/migrations, `.env`, or prior review reports; zero live database connections, OTP emails, cloud/DNS/TURN calls, matchmaking activation, or Git commits/pushes.
- **Files Inspected Directly:**
  - Report: [STEP1.60-LOCAL-PRELAUNCH-COMPLETENESS-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.60-LOCAL-PRELAUNCH-COMPLETENESS-REPORT.md)
  - Backend source: [retention-worker.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/retention-worker.js), [repository.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js), [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js), [validation.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/validation.js), [database-preflight.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/database-preflight.js), [events.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/events.js), [engine.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/engine.js), [auth-utils.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-utils.js), [auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js), [auth-database.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-database.js), [session.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session.js), [profile-service.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-service.js), [profile-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-routes.js), [safety/service.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/safety/service.js), [safety/routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/safety/routes.js), [server-lifecycle.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server-lifecycle.js)
  - Frontend source & config: [LegalSafetyPages.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx), [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx), [styles.css](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css), [Tabs.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/components/ui/Tabs.jsx), [ProfileDiscoveryPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/profile/ProfileDiscoveryPanel.jsx), [frontend/index.html](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/index.html), [frontend/public/_headers](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/public/_headers)
  - Tests & doubles: [retention-worker.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/retention-worker.test.js), [integrated-runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/integrated-runtime.js), [foundation-store.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/foundation-store.js), [step18-server-wiring.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step18-server-wiring.test.js), [step151-security-remediation.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step151-security-remediation.test.js), [deploy-fly-single.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/deploy-fly-single.test.js), [legal-safety-pages.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/legal-safety-pages.test.js), [10-legal-safety-pages.spec.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/e2e/10-legal-safety-pages.spec.js)
- **Independent Verification Performed:**
  - Read-only in-memory Node probes (`Probes 1–4`) testing millisecond retention boundaries, `runOnStart: true`, real hung-DB shutdown deadline safety, concurrent mid-flight session deletion, and same-expiry active-window starvation.
  - Programmatic WCAG relative-luminance contrast check against `:root` hex tokens.
  - Sequential test suite execution: focused backend (`101`), focused frontend (`16`), clean standalone full backend (`960`), isolated legacy Fly lock test (`8`), full frontend unit (`149`), and full Playwright E2E (`68`).

---

## 3. Git Diff & Unchanged-Invariant Verification

Verified directly against repository state before and after all audit runs:
- **HEAD:** `75a80864e7914ac93f26b0d2ddf56820e8cf586c`
- **Working Tree:** `192` total paths in `git status --short` (`144` untracked before adding this report, `193` total / `145` untracked after creating this report).
- **Pre-existing non-Step-1.60 dirty files preserved untouched:** [session-runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/session-runtime.js) and earlier Steps `1.8`–`1.59` files.
- **Protected Infrastructure & DB Constraints Confirmed Intact:**
  - `DatabaseAdmission` lanes (`2/32/250ms` normal, `1/32/1000ms` critical), `connectionLimit: 8`, `3s/5s/8s` deadlines, `MATCHMAKING_ENABLED=false` default, and [step18-server-wiring.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step18-server-wiring.test.js) / [step151-security-remediation.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/step151-security-remediation.test.js) disabled-mode assertions remain unmodified and passing.
  - Note: Test doubles (`integrated-runtime.js`) enforce an exact SQL prefix match; SQL strings added in `repository.js` match both real MySQL/TiDB SQL syntax and the SQLite-free in-memory handlers cleanly, though live TiDB query plans (`EXPLAIN`) remain unverified externally.

---

## 4. Retention Policy & Schema Consistency Analysis

| Data Category | Table & Index | Implemented Policy & Boundary | Exceptions / Holds | Verification Status |
|---|---|---|---|---|
| Chat content | *(None in schema)* | Strictly in-memory relay in [events.js#L543-L556](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/events.js#L543-L556); zero DB tables | None | **Verified** (`retention-worker.test.js` + `schema.sql` check) |
| Call audio / video | *(None)* | Peer-to-peer WebRTC media; never stored by server | Caller network IP visible to peer absent TURN | **Verified** |
| Verification OTPs | `verification_otps` (`idx_verification_expiry`) | Deleted on `verify-otp` (`auth-routes.js#L263`), failed `/register` delivery (`auth-routes.js#L191`), or `purgeExpiredOtps` when `expires_at <= now` AND `sent_window_started_at <= now - 15m` AND `last_sent_at <= now - 60s` (`repository.js#L482-L490`) | Held during 15m quota window & 60s resend cooldown (`F-52-01`) and in disabled mode (`retention: null`) | **Verified w/ `AUD-61-02`** |
| Auth sessions | `auth_sessions` (`idx_auth_sessions_expiry`) | Deleted in `purgeExpiredSessions` when `expires_at <= now` (`DURATION_MS = 7d` from `session.js#L10`) | Active sessions (`expires_at > now`); revoked sessions remain until `expires_at <= now` (avoids unindexed `revoked_at` scan & preserves `SESSION_REVOKED` audit) | **Verified** |
| Ended matches | `matches` (`idx_matches_retention`) | Deleted `30 * DAY` after `ended_at` when `deployment_id = scope`, `status = 'ENDED'`, `publication_state <> 'UNPUBLISHED'` (`repository.js#L401,L434-L438`) | Any `PENDING`/`ACTIVE`/`UNPUBLISHED` row, `< 30d`, or referenced by `user_reports` | **Verified** |
| Safety reports | `user_reports` (`idx_reports_review`, `idx_reports_context`) | Deleted `90 * DAY` after `created_at` when `status IN ('RESOLVED','DISMISSED')`; open/reviewing escalated at `7d` (`REVIEW_OVERDUE`) & `89d` (`RETENTION_REVIEW_REQUIRED`) (`repository.js#L400,L409,L427`) | `OPEN` / `REVIEWING` held indefinitely; `< 90d` retained | **Verified** |
| User blocks & profiles | `user_blocks`, `users`, `student_profiles` | Persistent across sessions (no automatic purge) | Account deletion UX not in current scope | **Verified** |

---

## 5. `MatchmakingRepository` Retention Query, Locking & Admission Review

Inspected [repository.js#L396-L544](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js#L396-L544) alongside [auth-routes.js#L93-L270](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L93-L270):

- **Admission & Cumulative Deadlines:** All candidate reads (`textProtocol = true`) and per-record deletions run inside `this.withDeadline({}, ...)` and `this.admission.run('background', ...)` (`2` slots / `250ms` max wait, `0` direct `pool` bypasses in enabled mode).
- **Canonical Lock Ordering (`K.1`) Verified:**
  - `purgeExpiredOtps`: Locks strictly `verification_otps WHERE email=? FOR UPDATE` inside `'background'` transaction. Safe against deadlocks with `/request-otp` (`verification_otps -> users` lock order) and `/verify-otp` (`verification_otps -> users -> auth_sessions` lock order) because OTP cleanup never locks `users` or `auth_sessions` and processes sorted unique emails sequentially (`uniqueEmails.sort()`).
  - `purgeExpiredSessions`: Reads initial `(id, user_id, expires_at)` outside transaction, then acquires locks in strict `users -> auth_sessions` order (`lockUsers(tx, [initial.user_id])` -> `lockSessions(tx, [sessionId])`), aborting with `409 RESOURCE_CHANGED` if `row.user_id` changed concurrently and rechecking `expires_at <= now` before deleting. Matches `SafetyService.review` (`account_suspended`) and `SessionRuntime` lock order identically.
- **Standalone Boundary & Concurrency Probes Observed:**
  - `Probe 1` confirmed exact millisecond boundaries: OTP at `expires_at === now`, `window === now - 15m`, `cooldown === now - 60s` purged cleanly (`deletedOtps: 1`), while rows `-1ms` short of `OTP_WINDOW_MS`, `-1ms` short of `OTP_RESEND_COOLDOWN_MS`, or `+1ms` before `expires_at` were all preserved. Sessions at `expires_at === now` (both active-expired and revoked-expired) purged cleanly (`deletedSessions: 6` including fixture stale rows), while `expires_at === now + 1` (active & revoked) remained intact.
  - `Probe 3` confirmed deleting a session row (`fid(201)`) between candidate selection and `FOR UPDATE` locking yields `0` failures and still completes remaining sibling deletions cleanly.
- **Finding Identified (`AUD-61-02`, Medium):** Because `otpRetentionCandidates(limit)` selects `WHERE expires_at<=? ORDER BY expires_at,email LIMIT ?` without filtering `sent_window_started_at <= ?` and `last_sent_at <= ?`, `Probe 4` demonstrated that `26` expired OTPs sitting inside an active `15m` quota window at equal `expires_at` completely filled `batchLimit = 25` (`deletedOtps: 0`), starving `'z99-deletable@college.test'` and forcing `25` wasted empty `'background'` `FOR UPDATE` transactions per cycle. Even in steady-state staggered sends, rows aged `10m..15m` waste `'background'` lock transactions until minute `15`.

---

## 6. `RetentionWorker` Scheduling, Concurrency, Shutdown & Logging Audit

Inspected [retention-worker.js#L1-L397](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/retention-worker.js#L1-L397) and [runtime.js#L931-L1519](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L931-L1519):

- **Parameter Validation & Side-Effect Safety:** `validateBoundedInt` bounds `intervalMs` (`50..86400000`), `batchLimit` (`1..100`), and `escalationLimit` (`1..100`). Importing the module creates no timers; `runtime.start()` is required when `retentionAutoStart` (`retentionOptions.enabled ?? true`) is enabled.
- **Non-Overlapping Recursive Timer Scheduling:** `scheduleNext()` invokes recursive `setTimeout` **only** after `runOnce()` settles and calls `timerHandle?.unref?.()`. Simultaneous `runOnce()` calls return `{ ran: false, skipped: true, reason: 'already_running' }`.
- **Error Isolation & Recovery:** `purgeIndividually()` wraps each single-item `execFn` in `try/catch`, incrementing `failedOperations` and recording `safeErrorCode(error)` (max `16` unique safe codes) without halting sibling records, sibling tables, or future scheduled ticks.
- **Graceful Shutdown & Pool Protection (`Probe 2`):**
  - `runtime.shutdown()` invokes `retentionWorker.beginShutdown()` before HTTP/IO teardown (immediately clearing pending timers and failing closed on new `runOnce()` with `reason: 'shutdown'`), and awaits `retentionWorker.shutdown({ deadline: deadlineMs })` in parallel settlement (`runtime.js#L1428`).
  - `Probe 2` hung an OTP `FOR UPDATE` lock (`otp:retention_lock`) past `shutdown({ timeoutMs: 35 })`: runtime accurately returned `{ drained: false, timedOut: true, poolClosed: false, components: { retentionDrained: false, databaseDrained: false }, statusDrained: false }`, refusing to close the shared MySQL pool under an active lock. After releasing the hung lock and awaiting the in-flight pass, a follow-up `shutdown({ timeoutMs: 500 })` returned `{ drained: true, timedOut: false, poolClosed: true, retentionDrained: true }`.
- **Minor Observation:** `runtime.status()` (`runtime.js#L1485-L1510`) omits the `retention` sub-object exposed by `runtime.gauges()`, though `status().drained` derives cleanly from `collectDiagnostics().drained` (which includes `components.retentionDrained`).
- **Zero-PII Structured Logging:** Verified in source and `task-15947.log` (`Probe 1`–`4`) — `logger.info` / `logger.warn` emit only `trigger`, numeric counts (`deletedReports`, `deletedMatches`, `deletedOtps`, `deletedSessions`, `overdueEscalations`, `retentionReviewRequired`, `failedOperations`), and allowlisted `safeErrorCode` arrays.

---

## 7. Legal & Safety Pages Factual Accuracy Review

Cross-checked every legal, technical, and numeric assertion in [LegalSafetyPages.jsx#L52-L263](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx#L52-L263) against backend and frontend implementation:

1. **Privacy Policy (`#legal/privacy-policy`):**
   - DPDP Act 2023 & IT Act 2000 referenced purely as intended alignment (no false compliance certifications); bracketed operator & Indian office placeholders preserved (`L95`).
   - Ephemeral chat / zero DB chat history / unrecorded P2P WebRTC claim matches [events.js#L543-L556](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/events.js#L543-L556), [schema.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/schema.sql), and [ProfileDiscoveryPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/profile/ProfileDiscoveryPanel.jsx).
   - Collected fields match `profile-service.js#L14-L17`: department (`<=80`), optional `showGraduationYear`, bio (`<=280`), up to `6` interests, default `'hidden'` visibility (`same_college` / `all_colleges`), email excluded from public projections.
   - Explicit limits & IP caveat (`L120`): truthfully disclaims absolute anonymity/security, discloses institutional email linkage & direct WebRTC ICE peer-IP visibility without TURN, and notes off-platform capture risk.
2. **Terms of Service (`#legal/terms`):**
   - Distinguishes live-matching-dependent features (`MATCHMAKING_ENABLED=true`) from paused Phase 0 (`MATCHMAKING_ENABLED=false`) and external prerequisites (email domain DNS, hosting, managed TURN, live DB).
   - Explicitly clarifies (`L137`) that college OTP + 18+ checkbox prove mailbox control and self-attestation only, **not** legal identity, government ID, verified age, or active enrollment.
3. **Community Guidelines (`#legal/guidelines`):**
   - Confirms private bidirectional block behavior (`Discover` + matching), 24-hour report window (`engine.js#L370`, `reportWindowEndsAt: ending.endedAt + 86400000`) subject to session/reload state, and exact 7 categories matching `validation.js#L12` (`spam`, `harassment`, `hate_or_discrimination`, `sexual_content`, `threat_or_safety`, `suspected_underage`, `other`).
4. **18+ Eligibility & Safety (`#legal/eligibility`):**
   - Accurately explains `suspected_underage` flags priority human review (`validation.js` / `safety/service.js`) without automatic sanction or counterparty notification (`L213`).
5. **Grievance & Reporting (`#legal/grievance`):**
   - Accurate `7d` overdue & `89d` before `90d` escalation explanation; bracketed placeholders for Grievance Officer, Operator, Email, Address, and SLA policy with zero fabricated entities, CINs, or emails.
6. **Minor Precision Gap (`AUD-61-03`, Low):** `RETENTION_SCHEDULE` (`L61-L75`) states 10m/15m OTP purge, 7-day session purge, and 90-day terminal report purge unconditionally even when `matchingEnabled=false` (`Live matching paused`), whereas [runtime.js#L807](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L807) disables `RetentionWorker` (`retention: null`) in `MATCHMAKING_ENABLED=false` mode.

---

## 8. Navigation, Accessibility, Contrast & Responsive UI Review

- **Navigation Preservation:** Signed-in workspace retains exact 4 primary nav buttons (`Discover`, `My Profile`/`Profile`, `Settings / Privacy`/`Privacy`, `Chats`), `#moderation` routing, auth modal controls (`displayName`, `collegeEmail`, `adultAttested`, `verificationCode`), and preserves the active WebSocket connection without teardown when browsing `#legal/*`.
- **Dirty Profile Protection (`App.jsx#L288-L300`, `L725-L743`, `L956-L975`):** Clicking footer links or `#legal/*` / `#moderation` hash changes while `profileDirty` is true on `profile` or `privacy` intercepts navigation and displays the `Unsaved profile changes` confirmation modal (`Keep editing` / `Discard changes`), verified end-to-end in Playwright.
- **WCAG Contrast Verification (Computed Directly from `styles.css` Hex Palette):**
  - `--text-primary` (`#f1f5fa`) on `--surface-1` (`#0e1524`): **`16.66:1`** (WCAG AAA)
  - `--text-secondary` (`#b7c7da`) on `--surface-1` (`#0e1524`): **`10.59:1`** / on `--surface-subtle` (`#0b1220`): **`10.87:1`** (WCAG AAA)
  - `--text-muted` (`#8ea5bf`) on `--bg-canvas` (`#090d16`): **`7.67:1`** / on `#0e1524`: **`7.20:1`** (WCAG AAA)
  - `--accent-primary` (`#6de3cf`) on `#090d16`: **`12.53:1`** / on `#0e1524`: **`11.76:1`** / on `--surface-2` (`#131d31`): **`10.85:1`** (WCAG AAA)
- **CSS & Component Findings (`AUD-61-04`, `AUD-61-05`, `AUD-61-06`, Low):**
  - `styles.css#L1527` references undefined `var(--accent-border)` instead of `var(--accent-soft-border)` (`styles.css#L67`).
  - `App.jsx#L1143-L1166` duplicates unindented `authCard` `.card-bottom` / `.auth-legal-inline` (`closeAuth: true`) inside the signed-in account sidebar directly above `<footer>`.
  - `LegalSafetyPages.jsx#L357-L361` focuses `headingRef` (`#legal-doc-heading`) on every `[section]` change, overriding `Tabs.jsx#L40` button focus on `ArrowRight`/`ArrowLeft` so consecutive arrow presses require re-Tabbing into the tablist (currently locked in by `10-legal-safety-pages.spec.js#L50-L53`).
- **CSP & Asset Integrity:** `frontend/public/_headers` (`script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`) and zero `dangerouslySetInnerHTML` verified cleanly. Responsive zero-overflow across `320px`, `375px`, `768px`, and `1280px` plus `>= 44px` (`--size-touch-min`) mobile/coarse touch targets (`styles.css#L3223-L3231`) passed Chromium E2E verification.

---

## 9. `F-50-02` Phase 0 Governance Assessment

Independent review of `createDisabledRuntime` ([runtime.js#L580-L810](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L580-L810)) confirms:
1. **Disabled Mode Serves Authenticated Multi-User Features:** Login/OTP (`/api/auth/*`), `7d` session restoration, profile mutations, and multi-college discovery (`/api/profile*`, honoring `user_blocks` when present) all execute when `MATCHMAKING_ENABLED=false`.
2. **Safety/Retention Gaps Remain Deliberately Unwired in Disabled Mode:** `/api/admin/safety/*` is intentionally unmounted (`404`, pinned by `step18-server-wiring.test.js#L364` & `step151-security-remediation.test.js#L520`), Phase 0 routers query raw `pool` (`connectionLimit: 8`, `admittedQueries.length === 0` pinned by `step18-server-wiring.test.js#L368`) without `DatabaseAdmission` concurrency shedding (`2` slots / `250ms`), and `runtime.retention` is `null`.
3. **Practical Operational Risk:** Acceptable strictly for low-concurrency pre-launch smoke testing, **unsuitable** for heavy Phase 0 student rollout or long-lived rollback (`MATCHMAKING_ENABLED: true -> false`) without either preserving admin/retention availability or adopting an explicit admission-wrapped Phase 0 architecture approved by project owners.

---

## 10. Automated Verification Matrix

All checks below ran strictly sequentially after inspection (zero `.env`, live TiDB, live email, or cloud changes; retries reported separately and never conflated with initial runs):

| Suite / Check | Exact Command | Total | Passed | Failed | Skipped | Exit Code & Duration | Outcome & Audit Notes |
|---|---|---|---|---|---|---|---|
| **Focused Backend (Retention + Security `1.51`–`1.57` + Wiring)** | `node --test backend/tests/retention-worker.test.js backend/tests/step18-server-wiring.test.js backend/tests/runtime-composition.test.js backend/tests/matchmaking-repository.test.js backend/tests/step151-security-remediation.test.js backend/tests/step152-adversarial-security-audit.test.js backend/tests/step153-security-remediation.test.js backend/tests/step155-auth-remediation.test.js backend/tests/step157-security-remediation.test.js` | `101` | `101` | `0` | `0` | `0` (`10.90s`) | All retention, admission, wiring, auth, header, & repo checks pass |
| **Focused Frontend (Legal + Brand + UI Primitives)** | `node --test frontend/tests/legal-safety-pages.test.js frontend/tests/brand-typography.test.js frontend/tests/ui-primitives.test.js` | `16` | `16` | `0` | `0` | `0` (`0.39s`) | All SSR, token, legal content, and `App` link checks pass |
| **Full Backend Suite (Clean Standalone Uninterrupted)** | `npm --prefix backend test` | `960` | `959` | `1` | `0` | `1` (`35.29s`) | **Failed `1`:** `tests/deploy-fly-single.test.js:1294:12` (`Actual: 'acquired'`, `Expected: 'error'`) under parallel Node test worker CPU contention (`AUD-61-01`). **All Step 1.60 & core suites passed (`959/959`)** |
| **Isolated Legacy Fly Lock Suite** | `node --test backend/tests/deploy-fly-single.test.js` | `8` | `8` | `0` | `0` | `0` (`3.69s`) | Scenario 3 passes cleanly when isolated from multi-file worker contention |
| **Full Frontend Unit Suite** | `npm --prefix frontend test` | `149` | `149` | `0` | `0` | `0` (`31.83s`) | Full offline React/SSR/WebRTC/state/cold-start/legal verification |
| **Full Playwright E2E Suite (`1` worker)** | `npm --prefix frontend run test:e2e` | `68` | `68` | `0` | `0` | `0` (`4m 33s`) | Zero retries; covers specs `01`–`09` (`66`) + `10-legal-safety-pages.spec.js` (`2`) |
| **Diff & Artifact Hygiene** | `git diff --check` + `Test-Path test-results`, `frontend/test-results` | — | Clean | `0` | — | `0` | `0` whitespace/conflict errors; `test-results=False`, `FE_TEST_RESULTS=False` |

---

## 11. Findings Register

| ID | Severity | File & Line | Evidence / Reproduction | Impact | Recommendation |
|---|---|---|---|---|---|
| **`AUD-61-01`** | **Medium (P2)** | [deploy-fly-single.test.js#L1278-L1300](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/deploy-fly-single.test.js#L1278-L1300) | Standalone `npm --prefix backend test` failed at `L1294` (`Actual: 'acquired'`, `Expected: 'error'`, exit `1`). Pre-existing Scenario 3 sleeps `pauseMs: 300` while spawning `workerB` in a separate Node child process; under Windows 35-file parallel worker load, spawning exceeds `300 ms`, so `workerA` exits first. Isolated run passed `8/8`. | Prevents clean uninterrupted `npm --prefix backend test` reliability on Windows without `-j` throttling or test stabilization. | Replace the fixed `300 ms` sleep in Scenario 3 with deterministic handshake/IPC barrier coordination (or increase bounded wait / signal after `workerB` enters lock retry). |
| **`AUD-61-02`** | **Medium (P2)** | [repository.js#L447-L458](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js#L447-L458) | `otpRetentionCandidates(limit)` filters only `WHERE expires_at<=?`. `Probe 4` seeded `26` rows with `expires_at <= now` & active `15m` quota window plus `'z99-deletable@college.test'` (`window` expired) at tied `expires_at`; `runOnce()` consumed all `batchLimit = 25` slots on skipped rows (`deletedOtps: 0`, `z99StillExists: true`). | Opens up to `batchLimit` unnecessary empty `'background'` `FOR UPDATE` transactions whenever `10m..15m` OTP rows exist; ties can starve older-window rows. | Add `AND sent_window_started_at <= ? AND last_sent_at <= ?` (`now - OTP_WINDOW_MS`, `now - OTP_RESEND_COOLDOWN_MS`) inside `otpRetentionCandidates` while retaining `idx_verification_expiry(expires_at)` range scan and existing `FOR UPDATE` rechecks in `purgeExpiredOtps` (plus matching handler update in `integrated-runtime.js`). |
| **`AUD-61-03`** | **Low (P3)** | [LegalSafetyPages.jsx#L61-L75](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx#L61-L75) vs [runtime.js#L807](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L807) | `RETENTION_SCHEDULE` describes automated 15m OTP, 7d session, and 90d terminal report cleanup without scoping to enabled runtime, whereas `createDisabledRuntime` sets `retention: null` (active only when `MATCHMAKING_ENABLED=true`). | Minor truthfulness discrepancy while running in Phase 0 disabled mode (`Live matching paused`). | Add an explicit parenthetical noting scheduled automated purges run only when full matchmaking/safety worker mode is enabled (alongside existing synchronous post-verify / delivery-failure OTP deletion). |
| **`AUD-61-04`** | **Low (P3)** | [styles.css#L1525-L1529](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css#L1525-L1529) | `.footer-legal-link[aria-current='page']` sets `border-color: var(--accent-border);`, which does not exist in `:root` (defined token at [styles.css#L67](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css#L67) is `--accent-soft-border`). Verified via `Select-String` (`1` match only). | Active legal footer pill falls back to `currentColor` (`#6de3cf`) border instead of translucent `rgba(109, 227, 207, 0.44)` token. | Replace `var(--accent-border)` with `var(--accent-soft-border)`. |
| **`AUD-61-05`** | **Low (P3)** | [App.jsx#L1143-L1166](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L1143-L1166) | Signed-in account sidebar duplicates unindented `<div className="card-bottom">` / `.auth-legal-inline` (`openLegalPage(..., { closeAuth: true })`) copy-pasted from `authCard`, directly above workspace `<footer>`. | Visual redundancy and minor code/indentation smell in authenticated workspace sidebar. | Remove duplicate `.card-bottom` from signed-in sidebar while keeping it inside `authCard` and the workspace `<footer>`. |
| **`AUD-61-06`** | **Low (P3)** | [LegalSafetyPages.jsx#L357-L361](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx#L357-L361), [Tabs.jsx#L38-L41](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/components/ui/Tabs.jsx#L38-L41) | `ArrowRight` in `TabGroup mode="tablist"` focuses the next tab, calls `onChange`, and triggers `LegalSafetyPages` `useEffect([section])` -> `headingRef.current?.focus()`, pulling focus out of the tablist after one keypress. | Interrupts standard WCAG APG consecutive `ArrowRight`/`ArrowLeft` roving inside the legal tablist. | Focus `headingRef` on initial legal entry / explicit footer/click navigation while leaving focus on the active `[role="tab"]` during arrow-key roving (and align `10-legal-safety-pages.spec.js`). |

---

## 12. Test Coverage Gaps Identified

1. **Backend (`retention-worker.test.js`):**
   - No automated test for `runOnStart: true` (`runtime.start()` startup run + DB error recovery + rescheduling) — verified only via ad-hoc `Probe 1`.
   - No real-timer test of `runtime.shutdown({ timeoutMs })` expiring *while* `retentionWorker` holds a DB lock (`drained: false, timedOut: true, components.retentionDrained: false, poolClosed: false`) — verified only via `Probe 2`.
   - No non-zero `REVIEW_OVERDUE` (`7d <= age < 89d`) counter test verifying distinction between `overdueEscalations` and `retentionReviewRequired` in `createRetentionWorker` summary/logs (`C1` tested only `91d`).
   - No test covering `> batchLimit` expired OTP rows inside active `15m` quota windows (which exposed `AUD-61-02`).
   - No concurrent transactional interleaving test running `/request-otp` + `/verify-otp` + `revokeSession` concurrently against `purgeExpiredOtps` / `purgeExpiredSessions`.
2. **Frontend & E2E (`legal-safety-pages.test.js`, `10-legal-safety-pages.spec.js`):**
   - Signed-in E2E runs exclusively under `enabled: false` with mocked `**/api/profile**`; no E2E test verifies `#legal/*` under `enabled: true` (`Live matching enabled` badge + active Socket.IO persistence).
   - No Playwright E2E test for browser Back/Forward `hashchange` transitions across `#legal/*` / `#moderation` or `hashchange` interception when `profileDirty === true`.

---

## 13. Remaining External & Governance Blockers

1. **`F-50-02` Phase 0 Runtime Governance:** Architectural approval required before multi-student Phase 0 rollout (`DatabaseAdmission`, `/api/admin/safety/*`, and `RetentionWorker` absent when `MATCHMAKING_ENABLED=false`).
2. **Real TiDB Cloud Starter & Schema Migrations (`000`–`003`):** Live pessimistic locking, index plan verification (`idx_verification_expiry`, `idx_auth_sessions_expiry`, `idx_matches_retention`, `idx_reports_review`), `9007` write-conflict retries, and `student_profiles` DDL remain unexecuted externally.
3. **External Email Delivery (`Resend` DNS & Deliverability) & `F-54-03`:** Unverified outside offline doubles (`EMAIL_REQUIRED` fails closed).
4. **Reverse-Proxy `TRUST_PROXY_HOPS` (`F-50-05`) & Always-On Single-Instance Hosting:** Requires live cloud proxy/compute setup (`MATCHMAKING_ENABLED=false` stays mandatory on sleeping free-tier compute).
5. **WebRTC TURN (`F-50-06`) & Multi-Device Browser Matrix:** Ephemeral metered TURN required for symmetric NAT / institutional firewalls; Firefox, Android Chrome, iOS Safari, and screen readers remain untested.
6. **Legal Entity & Grievance Officer Identity:** Bracketed placeholders in [LegalSafetyPages.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx) must be populated before public launch.
7. **Git Repository Hygiene:** Accumulated working-tree changes across Steps `1.8`–`1.61` should be reviewed, stabilized (`AUD-61-01`), and committed cleanly prior to CI/staging builds.

---

## 14. Cleanup, Diff Hygiene & Attestation

- Verified zero modifications to any existing repository source file, test file, SQL schema/migration, configuration, `.env`, or prior report (`0` unauthorized diffs; `git diff --check` exited `0`).
- Created exclusively this audit deliverable: [docs/reviews/STEP1.61-INDEPENDENT-RETENTION-LEGAL-SAFETY-AUDIT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.61-INDEPENDENT-RETENTION-LEGAL-SAFETY-AUDIT.md).
- Confirmed zero lingering background tasks or Playwright artifact directories (`test-results=False`, `frontend/test-results=False`).

---

## 15. Final Decision

**`STEP1.61_INDEPENDENT_AUDIT_PASS_WITH_BLOCKERS`**

Step 1.60's bounded database retention worker (`RetentionWorker` + `MatchmakingRepository` OTP/session/match/report cleanup under `'background'` admission) and accessible 5-section Indian-context Legal & Safety UI are cleanly implemented, verified by offline adversarial probes, `101/101` focused backend, `16/16` focused frontend, `149/149` full frontend unit, and `68/68` Playwright E2E suites without regressions. Completion to production remains gated by remediation of local findings `AUD-61-01`–`AUD-61-06` (`deploy-fly-single.test.js:1294` legacy parallel flake observed in `959/960` standalone backend run, `otpRetentionCandidates` pre-filter gap, and minor CSS/UI/copy polish), resolution of `F-50-02` Phase 0 governance, formal legal/Grievance Officer population, and unprovisioned external TiDB/Resend/proxy/TURN/device gates.
