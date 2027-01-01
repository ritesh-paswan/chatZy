# Step 1.38 — Student Discovery Privacy, Blocking & Backend Contract Audit

- **Date:** 2026-12-25
- **Branch:** `feature/phase1-step1.6`
- **Decision:** **`STEP1.38_AUDIT_PASS_WITH_BLOCKERS`**
- **Execution Boundary:** Strictly offline inspection, targeted remediation, and local/mock/loopback/Playwright regression verification (no live database access, no executed DB migrations, no `.env` access/edits, no deployment, no real OTPs/emails, `MATCHMAKING_ENABLED=false` preserved by default, no commits or pushes).

---

## 1. Executive Summary

This independent audit examined student profile and campus discovery privacy, bidirectional block enforcement, frontend/backend interest validation, migration `003_student_profiles.sql` readiness, and OTP resend security after Step 1.37.

### Resolved Findings
1. **F1 [HIGH] — Blocking bypass when matchmaking disabled (`runtime.js`, `profile-routes.js`):** Fixed `createDisabledRuntime` (`backend/src/matchmaking/runtime.js`) and `createProfileRouter` default (`backend/src/profile-routes.js`) from `includeBlocksFilter: false` to `includeBlocksFilter: true`. Bidirectional `user_blocks` exclusion now applies cleanly across `GET /api/profile/discover` and `GET /api/profile/:profileId` regardless of whether live matchmaking is enabled or disabled.
2. **F2 [MEDIUM] — Overbroad missing-table classification masking missing `user_blocks` (`profile-routes.js`):** Fixed `isMissingProfileTableError()` to inspect table names via `isMissingTableError(error, tableName)` and fail closed with HTTP `503` whenever `user_blocks` is missing instead of falling through to `schemaReady: false` or `404`.
3. **F3 [MEDIUM] — Frontend/backend `SUGGESTED_INTERESTS` mismatch & storage edge cases (`profile-service.js`, `profile-routes.js`):** Removed `'gaming'` from backend `SUGGESTED_INTERESTS` and aligned defaults identically with frontend (`coding, ai, design, research, startups, music, photography, sports`) while preserving existing valid `'gaming'` user tags cleanly (`parseStoredInterests`, `PUT /api/profile`, `?interest=gaming`). Unified array vs JSON-string interest parsing, added `MAX_GRADUATION_YEAR` upper bounds on profile projections, and tightened SQL interest matching from `%ai%` to JSON-quoted `%"ai"%`.
4. **F4 [LOW] — Auth dialog close erasing active OTP cooldown (`App.jsx`):** Stopped resetting `resendAvailableAt` in `closeAuthModal()` while preserving timer cleanup on `!authOpen`, and refreshed clock baseline in `openAuthModal()` so reopening the verification dialog retains the remaining 60s cooldown instead of encouraging an avoidable server `429`.
5. **F5 [LOW] — Schema & API documentation lag for `003_student_profiles.sql` (`README.md`):** Updated `README.md` to document `000`–`003` incremental migrations, `db:migrate:staging`, pre-`003` fail-safe behavior, and `/api/profile*` routes cleanly alongside `backend/schema.sql` and `backend/src/staging-migrator.js`.

### Post-Edit Regression Summary
- **Backend targeted (`profile-routes.test.js`, `auth-routes.test.js`, `staging-migration.test.js`):** `49/49` passed (`0` failed, `0` skipped, exit `0`).
- **Frontend targeted (`profile-discovery.test.js`, `cold-start-recovery.test.js`):** `18/18` passed (`0` failed, `0` skipped, exit `0`).
- **Backend full offline suite (`npm --prefix backend test`):** `932/932` passed (`0` failed, `0` skipped, `35.29s`, exit `0`; real TiDB live suites remain opt-in skipped offline).
- **Frontend full offline suite (`npm --prefix frontend test`):** `132/132` passed (`0` failed, `0` skipped, `33.46s`, exit `0`).
- **Playwright real-browser E2E (`npm --prefix frontend run test:e2e`):** `56/56` passed (`0` failed, `0` skipped, `3m26s`, exit `0`).
- **Diff hygiene (`git diff --check`):** exit `0`.

Not production-ready: external database migration execution (`003_student_profiles.sql`), staging DB grant verification across all 7 application tables (`SELECT, INSERT, UPDATE` on `student_profiles`), pre-login domain allowlist endpoint, admin UI capability hint, and live email/hosting/TURN setup remain open blockers.

---

## 2. Detailed Findings & Remediation Matrix

| ID | Severity | Area | Finding Before Fix | Remediation & Regression Coverage |
| :--- | :--- | :--- | :--- | :--- |
| **AUD-138-1** | **HIGH** | Phase 1 — Discovery & Lookup Blocking | `createDisabledRuntime` (`runtime.js:579`) passed `includeBlocksFilter: false` and `createProfileRouter` (`profile-routes.js:41`) defaulted to `false`. Because Step 1.37 routes disabled-mode sign-ins directly onto Discover, any blocked users recorded in `user_blocks` (from prior Phase 1 usage or seeded data) could discover and open each other's profiles while matchmaking was disabled. | Enabled `includeBlocksFilter: true` in both `createDisabledRuntime` and `createProfileRouter` default; added bidirectional block assertions (blocker->blocked & blocked->blocker) across `/discover` and `/:profileId` in both enabled and `enabled: false` runtimes (`profile-routes.test.js`). |
| **AUD-138-2** | **MEDIUM** | Phase 1 & 3 — Fail-Closed Missing Table Detection | `isMissingProfileTableError(error)` returned `true` for any `ER_NO_SUCH_TABLE` regardless of table name, risking misclassifying missing `user_blocks` as `schemaReady: false` on `/api/profile` or `404` on `/api/profile/:profileId`. | Replaced with explicit `isMissingTableError(error, tableName)` checks. Missing `student_profiles` preserves safe pre-003 behavior (`schemaReady: false` on `GET /api/profile`, `503` on `PUT` & `/discover`, `404` on peer `/:id`); missing `user_blocks` fails closed with `503 Safety block filtering is unavailable on this server.` (`profile-routes.test.js`). |
| **AUD-138-3** | **MEDIUM** | Phase 2 — Interest Consistency & Filtering | `backend/src/profile-service.js` `SUGGESTED_INTERESTS` included `'gaming'` and omitted `'research'`; `parseStoredInterests()` dropped full arrays if an array item was invalid while filtering JSON strings item-by-item; SQL `LIKE '%ai%'` matched `'painting'` before `LIMIT ? OFFSET ?`; graduation year projections checked lower bound only. | Aligned backend `SUGGESTED_INTERESTS` to `['coding','ai','design','research','startups','music','photography','sports']`; preserved existing valid `'gaming'` tags cleanly; unified array/JSON-string parsing; bounded `MIN..MAX_GRADUATION_YEAR` on projections; narrowed SQL `LIKE` pattern to `%"tag"%` alongside JS exact-tag filtering (`profile-routes.test.js`, `profile-discovery.test.js`). |
| **AUD-138-4** | **LOW** | Phase 4 — OTP Resend Dialog Cooldown | `closeAuthModal()` zeroed `resendAvailableAt` on dialog dismiss, discarding the active 60s countdown UI if reopened while still on `step === 'verify'` for the same address, causing premature clickable Resend -> avoidable server `429`. | Removed `setResendAvailableAt(0)` from `closeAuthModal()` (timer cleanup already runs on `!authOpen`), refreshed clock state in `openAuthModal()`, kept `Change email`/`verifyCode`/`signOut`/`401` resets, and verified `429`/`503` error paths in `cold-start-recovery.test.js` Test 14. |
| **AUD-138-5** | **LOW** | Phase 3 — Schema & Migration Docs | `backend/schema.sql` and `staging-migrator.js` already matched `003_student_profiles.sql`, whereas `README.md` still reflected only `001`/`002` and omitted `003_student_profiles.sql`, `/api/profile*`, and pre-003 fail-safe behavior. | Updated `README.md` Sections 2 & 5 cleanly without breaking any schema/migration test invariants. |
| **AUD-138-6** | **INFO** | Phase 1–3 — Residual Known Limits | (a) `peer` lookup pre-003 returns `404` rather than `503`; (b) OTP per-email counter row resets when verified (`DELETE FROM verification_otps`), leaving cross-login frequency governed only by IP limiter (`5/15m`, in-memory single-process); (c) `e2e-servers.js` offline pool mock lacks `student_profiles` rows (returning HTTP `500` handled gracefully by Discover UI in `Config A`); (d) `student_profiles.user_id` uses `ascii_bin` while `users.id` uses default charset (`utf8mb4_bin` coercible subset, identical to `002_matchmaking_safety.sql`). | Documented accurately as non-blocking design/blocker notes; zero speculative backend redesign introduced. |

---

## 3. Phase-by-Phase Audit Verification

### Phase 1 — Privacy, Visibility & Blocking
Verified across [profile-service.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-service.js), [profile-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-routes.js), and [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js):
- **Server-side visibility (`hidden` / `same_college` / `all_colleges`):** Enforced both in SQL `WHERE` clauses (`GET /api/profile/discover`) and in `canViewProfile()` for both `/discover` and direct `GET /api/profile/:profileId`. Direct UUID lookup returns uniform `404 { error: 'Profile not found.' }` for `hidden`, cross-college `same_college`, suspended/unverified/underage accounts, non-existent UUIDs, and bidirectionally blocked pairs.
- **Zero private-field leakage:** `GET /discover` and peer `GET /:profileId` do not select `u.email`, `u.status`, or `p.updated_at`; `projectPublicProfile()` emits only `{ id, displayName, collegeDomain, verifiedCollegeEmail, adultAttested, department, graduationYear, bio, interests, visibility }`, redacting `graduationYear` to `null` whenever `show_graduation_year = 0` or outside `2020..2035`. Search `q` matches `display_name`, `department`, and `interests_json` only (never `email`).
- **Owner-only mutations:** `PUT /api/profile` derives `userId` from verified JWT/DB session (`req.user.id`), rejects unknown/ownership keys (`id`, `userId`, `email`, `collegeDomain`, `__proto__`) with `400`, rolls back cleanly on any failure, and refuses all write/delete methods on `/api/profile/:profileId` with `403`.
- **Disabled vs enabled blocking parity:** With `includeBlocksFilter: true` fixed in `createDisabledRuntime` and `createProfileRouter`, bidirectional `user_blocks` exclusion (`blocker_id -> blocked_id` and `blocked_id -> blocker_id`) is identically enforced whether `MATCHMAKING_ENABLED=false` or `true`.

### Phase 2 — Interest Consistency & Data Preservation
Verified across [profile-service.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-service.js), [profile-api.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/profile/profile-api.js), and [ProfileDiscoveryPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/profile/ProfileDiscoveryPanel.jsx):
- **Canonical defaults:** Frontend and backend `SUGGESTED_INTERESTS` now export the identical 8 tags: `['coding', 'ai', 'design', 'research', 'startups', 'music', 'photography', 'sports']`.
- **Validation boundaries:** Client (`normalizeInterestTag`, `validateProfileDraft`) and server (`normalizeInterestTag`, `normalizeInterests`) enforce identical bounds: `<= 6` tags, `2..24` chars, pattern `/^[a-z0-9][a-z0-9 +.&-]{0,22}[a-z0-9]$/`, lowercase trimmed/collapsed whitespace, deduplicated, rejecting control chars & `<`/`>` HTML brackets with `400`.
- **Legacy `'gaming'` preservation:** Because `'gaming'` satisfies `INTEREST_TAG_PATTERN`, removing `'gaming'` from default suggestions does NOT reject, strip, or overwrite existing `student_profiles.interests_json` data or `?interest=gaming` filters (`profile-routes.test.js` & `profile-discovery.test.js`).

### Phase 3 — Migration `003_student_profiles.sql` Persistence Readiness
Verified across [003_student_profiles.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/migrations/003_student_profiles.sql), [schema.sql](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/schema.sql), [staging-migrator.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/staging-migrator.js), and [staging-migration.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/staging-migration.test.js):
- **Additive & safe DDL:** `003_student_profiles.sql` executes a single idempotent `CREATE TABLE IF NOT EXISTS student_profiles (...)` statement with zero `ALTER`, `DROP`, `FOREIGN KEY`, `CHECK`, or DML statements, passing `staging-migration-sql.js` DDL checks cleanly and preserving existing Phase 0/Phase 1 parity checks (`PHASE0_REQUIRED_TABLES`, `TABLES`).
- **Schema vs service parity:** Column definitions match all backend validators (`department VARCHAR(80)`, `graduation_year INT`, `bio VARCHAR(280)`, `interests_json VARCHAR(512)` >= max serialized 6-tag array ~165 bytes, `visibility VARCHAR(20)`, `show_graduation_year TINYINT(1)`, `updated_at BIGINT`) and discovery sort/filter indexes (`PRIMARY (user_id)`, `idx_student_profiles_discovery (visibility, updated_at, user_id)`, `idx_student_profiles_year (visibility, graduation_year, updated_at)`). Statement checksums match `backend/schema.sql` verbatim (`staging-migration.test.js`), and `STUDENT_PROFILE_TABLE_SPEC` enforces post-migration schema verification when `003` is applied.
- **Missing-migration fail-safety:** Before `003` is applied live, `GET /api/profile` returns `200 { ..., schemaReady: false }` (`visibility: 'hidden'`); `PUT /api/profile` rolls back atomically (so `users.display_name` is never partially updated) and returns `503`; `GET /api/profile/discover` returns `503`; `GET /api/profile/:profileId` (for non-self UUIDs) returns `404`.
- **Live execution constraint:** Zero live DB connections or migrations were executed in this audit.

### Phase 4 — OTP Resend Verification
Verified across [auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js), [auth-utils.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-utils.js), [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx), [cold-start.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/cold-start.js), [auth-routes.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/auth-routes.test.js), and [cold-start-recovery.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/cold-start-recovery.test.js):
- **Authoritative server limits:** `POST /api/auth/request-otp` enforces IP limiter (`5 / 15m` -> `429`), transactional `FOR UPDATE` per-email resend cooldown (`60s` -> `429 'Wait 60 seconds before requesting another code.'`), and per-email window cap (`3 / 15m` -> `429 'Maximum codes requested. Try again in 15 minutes.'`), resetting attempts (`attempts=0`) cleanly only when a new OTP actually commits.
- **Safe frontend handling & accurate errors:** `resendCode()` prevents concurrent duplicate submissions (`submitInFlightRef` / `busy` / `resendSecondsLeft > 0`), uses single-attempt `executeMutationRequest` (never auto-retrying OTP requests), clears prior `notice` cleanly before sending, advances countdown only after HTTP `200`, surfaces server `429` / `503` or uncertain timeout warnings cleanly without implying delivery succeeded, preserves cooldown while modal closes & reopens on `verify`, and resets cooldown on `Change email`, verification success, sign-out, and session invalidation.
- **Security & enumeration protections preserved:** Uniform `200 { message: 'Verification code sent, if delivery is configured.' }` avoids leaking whether an account existed; invalid domain/name/attestation fails `400` before DB acquisition; failed email delivery cleans only the newly created `otp_hash` row (`WHERE email=? AND otp_hash=?`) and returns `503`.

---

## 4. Exact Files Changed in Step 1.38

| File | Summary of Step 1.38 Change |
| :--- | :--- |
| [profile-service.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-service.js) | Aligned `SUGGESTED_INTERESTS` (`'research'` replacing `'gaming'`), unified array/string `parseStoredInterests`, bounded `MAX_GRADUATION_YEAR` on profile projections. |
| [profile-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/profile-routes.js) | Changed `includeBlocksFilter` default to `true`, split `isMissingTableError(error, tableName)` so missing `user_blocks` fails closed (`503`), tightened SQL `interest` LIKE filter to JSON-quoted `%"tag"%`. |
| [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js) | Enabled `includeBlocksFilter: true` in `createDisabledRuntime` so blocking remains active when `MATCHMAKING_ENABLED=false`. |
| [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx) | Preserved `resendAvailableAt` across modal dismiss/reopen on `verify` while refreshing `resendClockNow` on open (all timers still stop cleanly when closed). |
| [README.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/README.md) | Documented `003_student_profiles.sql` (`student_profiles`), `db:migrate:staging`, pre-`003` behavior, and `/api/profile*` API endpoints. |
| [profile-routes.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/profile-routes.test.js) | Added bidirectional block tests, disabled-runtime block enforcement + missing-`user_blocks` `503` tests, interest/legacy `'gaming'` preservation, out-of-range year bounds, and SQL `%"tag"%` query checks. |
| [profile-discovery.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/profile-discovery.test.js) | Added exact `SUGGESTED_INTERESTS` equality check and legacy `'gaming'` tag UI preservation verification. |
| [cold-start-recovery.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/cold-start-recovery.test.js) | Extended Test 14 to cover modal close/reopen cooldown retention, server `429`/`503` resend failures (zero false notice), and `Change email` reset. |
| [STEP1.38-STUDENT-DISCOVERY-PRIVACY-BACKEND-AUDIT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.38-STUDENT-DISCOVERY-PRIVACY-BACKEND-AUDIT.md) | This audit report. |

---

## 5. Exact Test Commands & Observed Results (After Final Code/Test Edit)

| Check / Suite | Command | Observed Result | Notes |
| :--- | :--- | :--- | :--- |
| **Targeted Backend (Profile, Auth, Migrations)** | `node --test backend\tests\profile-routes.test.js backend\tests\auth-routes.test.js backend\tests\staging-migration.test.js` | **`49` tests, `49` passed, `0` failed, `0` skipped** (`703.40ms`, exit `0`) | Covers blocking in disabled/enabled modes, missing `user_blocks`/`student_profiles`, interests/legacy tags, OTP quotas/failures, and `000`–`003` migration parity. |
| **Targeted Frontend (Profile & OTP/Cold-Start)** | `node --test frontend\tests\profile-discovery.test.js frontend\tests\cold-start-recovery.test.js` | **`18` tests, `18` passed, `0` failed, `0` skipped** (`473.24ms`, exit `0`) | Covers non-gaming defaults + legacy `'gaming'` preservation, modal close/reopen cooldown, `429`/`503` resend error UI, and timer cleanup. |
| **Full Backend Offline Suite** | `npm --prefix backend test` | **`932` tests, `932` passed, `0` failed, `0` skipped** (`35.29s`, exit `0`) | Live TiDB suites remain opt-in skipped when offline flags are unset. |
| **Full Frontend Offline Suite** | `npm --prefix frontend test` | **`132` tests, `132` passed, `0` failed, `0` skipped** (`33.46s`, exit `0`) | Includes SSR, mini-DOM, build/origin validation, profile, moderation, chat, and WebRTC suites. |
| **Playwright Chromium/Chrome/Edge E2E** | `npm --prefix frontend run test:e2e` | **`56` passed, `0` failed, `0` skipped** (`3m26s`, exit `0`) | Real browser verification across all 8 specs (`01`–`08`); `Config A` logs expected `API error: UNEXPECTED_ERROR` on mock pool lacking `student_profiles` while page renders error alert with zero page errors. |
| **Patch Hygiene** | `git diff --check` | **Exit `0`** | Verified clean diff formatting (`LF`/`CRLF` Git notices only). |

---

## 6. Migration `003_student_profiles.sql` & Runtime Readiness Checklist

- [x] `003_student_profiles.sql` is idempotent (`CREATE TABLE IF NOT EXISTS`), additive, and free of forbidden DDL/DML/FKs.
- [x] `backend/schema.sql` and `backend/src/staging-migrator.js` (`STUDENT_PROFILE_TABLE_SPEC`) match `003_student_profiles.sql` columns, types, nullability, and indexes.
- [x] Pre-`003` missing-table behavior verified offline (`GET /api/profile` -> `schemaReady: false`, `PUT` / `/discover` -> `503`, peer `/:id` -> `404`), and missing `user_blocks` fails closed (`503`).
- [x] Staging runtime app DB role (`<tenant>.stage_app`) grant checklist: must include `SELECT, INSERT, UPDATE, DELETE` on `student_profiles` alongside existing 6 tables (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`) once `003` is applied cleanly via `db:migrate:staging`. *(Pending live execution — not run offline.)*

---

## 7. Remaining Blockers

1. **Unapplied Live `003_student_profiles.sql` Migration & Grant Update:** Migration `003` and corresponding runtime `student_profiles` grants have not been applied to a live TiDB staging database.
2. **Pre-login Campus Domain Allowlist & Admin Flag Contracts (Backend Scope Deferred):** No public `GET /api/auth/domains` endpoint or `/api/auth/me` `isAdmin` UI visibility boolean exists yet (Step 1.37 UX blockers remain unchanged).
3. **E2E Disabled-Backend Mock Pool Coverage:** `backend/tests/helpers/integrated-runtime.js` throws on unmocked `student_profiles`/`user_blocks` SQL in `Config A` (`enabled: false`), meaning real `student_profiles` persistence is tested in isolated unit/integrated runtime tests (`profile-routes.test.js`) rather than headless Playwright browser clicks until `e2e-servers.js` or staging runs cover it live.
4. **Cross-Instance & Post-Verification Rate Limiting:** As documented in `README.md`, `express-rate-limit` uses single-process memory and `verification_otps` rows are deleted upon successful login; external staging infrastructure, TURN relay, custom-domain email/DNS, and physical cross-device verification remain pending.
