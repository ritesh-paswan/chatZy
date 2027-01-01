# Step 1.25 — Student Profiles & Campus Discovery Implementation Report

**Decision:** `STEP1.25_IMPLEMENTED`
**Date:** 2026-12-24
**Branch:** `feature/phase1-step1.6`
**Execution Boundary:** Offline implementation and testing only (no `.env` access, no live database connections, no executed migrations, no real emails, no cloud provisioning, no Git commits/pushes; `MATCHMAKING_ENABLED=false` preserved by default in runtime config and `fly.toml`).

---

## 1. Existing Feature Inventory (Phase 1 Audit)

| Capability | State Before Step 1.25 | Source / Schema Evidence | Step 1.25 Action |
| :--- | :--- | :--- | :--- |
| Student signup & college email OTP verification | Complete locally | `backend/src/auth-routes.js`, `auth-utils.js`, `migrations/000_phase0_core.sql` (`users`, `verification_otps`) | Preserved untouched (`GET /api/auth/me` key contract kept exact). |
| Session cookies, JWT & revocation fence | Complete locally | `backend/src/session.js`, `session-runtime.js`, `session-fence.js`, `migrations/001_auth_sessions.sql` | Reused for profile auth, Origin/CORS protection, and active-eligibility checks. |
| 1:1 Matchmaking, ephemeral text chat & user safety | Complete locally | `backend/src/matchmaking/*`, `safety/*`, `frontend/src/matchmaking/*` | Preserved untouched; `user_blocks` reused in enabled-runtime discovery filtering. |
| **Student profile completion & editing** | **Missing (0%)** | `users` had immutable signup `display_name` only; no bio, department, class year, interests, or completion state | **Implemented** (`GET`/`PUT /api/profile`, completion tracker, `student_profiles` additive migration `003`). |
| **Profile privacy & directory visibility controls** | **Missing (0%)** | No visibility setting; no public card projection separating private `email` from public campus identity | **Implemented** (opt-in `hidden` default, `same_college`, `all_colleges`, `showGraduationYear`, strict anti-enumeration & zero email leaks). |
| **Participating-college & interest discovery** | **Missing (0%)** | `config.collegeDomains` existed for OTP allowlisting only; no browseable student directory | **Implemented** (`GET /api/profile/discover` with college scope, domain filter, exact interest tag filter, wildcard-safe search, and paginated cards). |
| Admin moderation UI & retention worker | Pending (deferred) | `backend/src/safety/routes.js` API exists without UI; no cleanup scheduler | Deferred cleanly out of Step 1.25 scope. |

---

## 2. Selected Feature & Design Rationale

**Selected Feature:** **Student Profile Completion, Privacy Visibility & Participating-College / Interest Discovery**

Rationale against Step 1.25 priorities:
1. Addresses Priorities 1–4 cohesively in one minimal vertical slice: students can complete and edit their campus profile, control whether they stay completely hidden (`hidden` default) or appear only to their college (`same_college`) / participating colleges (`all_colleges`), and browse verified peers across enabled domains and interest tags.
2. Preserves strict compatibility with existing Phase 0 / Phase 1 DB preflight checks (`PHASE0_REQUIRED_TABLES` in `database-preflight.js` and `TABLES` in `schema.js`): instead of altering `users` (which would fail `LEGACY_SCHEMA_CONFLICT`), `student_profiles` is prepared as an **additive, idempotent DDL migration** (`003_student_profiles.sql`) without executing it against any live database.
3. Enforces privacy by construction: opt-in visibility (`hidden` default), never exposing student email addresses to other users, never permitting cross-user modification or enumeration of hidden/restricted accounts, and respecting bidirectional `user_blocks` when matchmaking safety tables are enabled.

---

## 3. Files Changed

### Database Migration & Parity (Prepared Only — Not Executed)
- `backend/migrations/003_student_profiles.sql` (**new** — idempotent `CREATE TABLE IF NOT EXISTS student_profiles` with ASCII binary PK `user_id` and visibility/year indexes; zero foreign keys or forbidden DDL)
- `backend/schema.sql` (mirrored `student_profiles` DDL cleanly at tail)
- `backend/src/staging-migrator.js` (added `STUDENT_PROFILE_TABLE_SPEC` and non-destructive `003` verification in `verifyApplicationSchema()`, keeping `000`–`002` checks backward-compatible)

### Backend Implementation
- `backend/src/profile-service.js` (**new** — strict plain-object validators, HTML/control-char rejection, normalized tag parser `normalizeInterests`, `validateProfileUpdatePayload`, `validateDiscoveryQuery`, wildcard-safe `escapeSqlLikePattern`, `computeProfileCompletion`, `canViewProfile`, `projectSelfProfile`, and redacted `projectPublicProfile`)
- `backend/src/profile-routes.js` (**new** — rate-limited authenticated router providing `GET /api/profile`, transactional `PUT /api/profile`, `GET /api/profile/discover`, `GET /api/profile/:profileId`, and explicit `403` refusal on cross-user writes `ALL /api/profile/:profileId`)
- `backend/src/matchmaking/runtime.js` (mounted `/api/profile` in both `createDisabledRuntime` and enabled `createMatchmakingRuntime` with Origin `403`, `/api` rate limiting, drain `503` protection, and `DatabaseAdmission` + `user_blocks` filtering when enabled)

### Frontend Implementation
- `frontend/src/profile/profile-api.js` (**new** — client validators, draft mappers, bounded cold-start `GET` wrappers via `runBoundedGetWithColdStartRetry`, single-attempt non-retried `PUT` wrapper via `executeMutationRequest`)
- `frontend/src/profile/ProfileDiscoveryPanel.jsx` (**new** — accessible `Profile & privacy` editor with completion bar, email-privacy reminder, tag editor, visibility/graduation-year controls, and `Explore campuses` filterable directory)
- `frontend/src/App.jsx` (added `@collegeDomain` badge + on-demand `Profile & privacy` / `Explore campuses` controls without firing background requests on initial sign-in load and while keeping all existing Phase 0 / Stage 2 / integration selectors intact)
- `frontend/src/styles.css` (added responsive dark-mode styles for profile completion, interest chips, visibility fieldset, and discovery grid)

### Tests Updated & Added
- `backend/tests/matchmaking-schema.test.js` (scoped `002_matchmaking_safety.sql` slice boundary cleanly before `003_student_profiles.sql`)
- `backend/tests/staging-migration.test.js` (added `003_student_profiles.sql` mock DDL/column/index parity & verify-only checks across all `8` tables)
- `backend/tests/profile-routes.test.js` (**new** — `7` tests covering unauthenticated denial, default hidden privacy + completion calculation, input/HTML/`__proto__`/HPP/extra-field rejection, discovery scope/college/exact-interest/keyword/block/anti-enumeration enforcement, zero cross-user email leakage, pre-`003` missing-table graceful fallback/503 fail-closed handling, PUT rate limiting, and full wired `createIntegratedHarness` runtime integration with Origin `403`, session revocation, and zero-residue teardown)
- `frontend/tests/profile-discovery.test.js` (**new** — `4` tests covering client validators, cold-start `GET` retry & single-attempt `PUT` safety, `renderProfileDiscoveryView` completion/privacy/email redaction/tag-filter interactions, `App.jsx` UI compatibility, and loopback HTTP `GET`/`PUT`/discover calls)
- `docs/reviews/STEP1.25-STUDENT-PROFILE-DISCOVERY-IMPLEMENTATION.md` (this report)

---

## 4. Key Security & Privacy Enforcements Verified

1. **Authenticated Self-Only Ownership:** `PUT /api/profile` derives identity strictly from verified cookie JWT + active DB session (`req.user.id`). Unsupported fields (`userId`, `id`, `email`, `collegeDomain`, `__proto__`) reject with HTTP `400`, and any write/delete attempt on `/api/profile/:profileId` returns HTTP `403`.
2. **Strict Input Sanitization:** Control characters and HTML angle brackets (`<`, `>`) are rejected in `displayName`, `department`, `bio`, interest tags, and search queries; lengths are strictly bounded (`displayName` 2–60, `department` <= 80, `graduationYear` 2020–2035 or `null`, `bio` <= 280, `interests` <= 6 deduplicated tags of 2–24 chars, `q` <= 40, `limit` 1–24, `offset` 0–500).
3. **Zero Cross-User Email Leakage & Anti-Enumeration:** Discovery and `GET /api/profile/:profileId` exclude `email`, apply active college/18+ eligibility filters, enforce `hidden` / `same_college` / `all_colleges` visibility and `showGraduationYear`, exclude blocked pairs (`user_blocks`), and return uniform `404` for hidden, blocked, suspended, restricted cross-college, or missing profiles.
4. **TiDB & Runtime Safety Preserved:** Uses `database.query` (text protocol) cleanly for `LIMIT ? OFFSET ?` discovery pagination, shares `authDatabase` / `DatabaseAdmission` `'authentication'` lane in enabled runtime, enforces Origin `403` and draining `503`, and keeps `MATCHMAKING_ENABLED=false` untouched in deployed configs.

---

## 5. Exact Offline Test Results

Executed locally after the final edit:

| Suite / Check | Command | Result | Exact Counts / Timing |
| :--- | :--- | :--- | :--- |
| Backend full offline suite | `npm --prefix backend test` | **PASS** (exit `0`) | `914` tests, `914` passed, `0` failed, `0` skipped (`46223.77ms`) |
| Frontend full offline suite (including Vite build tests) | `npm --prefix frontend test` | **PASS** (exit `0`) | `116` tests, `116` passed, `0` failed, `0` skipped (`33518.39ms`) |
| Diff/whitespace hygiene | `git diff --check` | **PASS** (exit `0`) | Zero whitespace/conflict issues |

---

## 6. Remaining Limitations & Recommended Next Feature

### Remaining Limitations
1. **Unapplied live migration:** `backend/migrations/003_student_profiles.sql` is prepared and offline-verified via `staging-migrator.js` tests, **not executed** against any TiDB instance under Step 1.25 safety boundaries. Until applied via the staging migration workflow, `GET /api/profile` reports `schemaReady: false` with default hidden state, and `PUT /api/profile` / `GET /api/profile/discover` fail closed with HTTP `503`.
2. **Read-only directory cards:** Discovered profiles intentionally do not initiate unsolicited direct DMs outside the anonymous 1:1 matchmaking engine yet.
3. **Cold-start initial mount behavior:** `App.jsx` opens profile/discovery lazily when the user clicks `Profile & privacy` or `Explore campuses`, avoiding extra background requests on initial session bootstrap.

### Recommended Next Step (`Step 1.26`)
Implement **Interest-Aligned / Campus-Scoped Matchmaking Preferences OR Admin Moderation Dashboard UI + Retention Cleanup**:
- Either extend the 1:1 matchmaking queue cleanly to honor optional campus preference (`same_college` vs participating colleges) or interest overlap prioritization (connecting discovery preferences directly to live 1:1 chat),
- Or implement the frontend Admin Moderation UI for `/api/admin/safety/*` and an automated DB retention cleanup job ahead of staging launch.

---

**Final Decision:** `STEP1.25_IMPLEMENTED`
