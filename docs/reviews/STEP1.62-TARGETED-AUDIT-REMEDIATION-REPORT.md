# Step 1.62 — Targeted Audit Remediation Verification Report

**Date:** 2026-12-30  
**Scope:** Targeted local remediation of Step 1.61 findings `AUD-61-01` through `AUD-61-06` (`0` live DB/OTP/cloud/DNS/TURN actions, `MATCHMAKING_ENABLED=false` preserved, `F-50-02` untouched)  
**Source Audit:** [STEP1.61-INDEPENDENT-RETENTION-LEGAL-SAFETY-AUDIT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.61-INDEPENDENT-RETENTION-LEGAL-SAFETY-AUDIT.md)  
**Final Verdict:** **`STEP1.62_TARGETED_AUDIT_REMEDIATION_VERIFIED`**

> [!NOTE]
> This milestone verifies **local code and test remediation only** and does **not** constitute production readiness. `F-50-02` Phase 0 governance and external infrastructure gates (live TiDB Cloud Starter verification, Resend email DNS/delivery, proxy `TRUST_PROXY_HOPS`, managed WebRTC TURN, cross-device/screen-reader testing, and formal operator/Grievance details) remain out of scope for Step 1.62.

---

## 1. Initial Baseline & Invariants Preserved

Captured before Step 1.62 edits:
- **HEAD:** `75a80864e7914ac93f26b0d2ddf56820e8cf586c`
- **Working Tree:** `193` total entries (`145` untracked, matching post-Step 1.61 state); `194` total (`146` untracked) once this report is added.
- **Diff Check:** `git diff --check` exited `0`.
- **Protected Invariants Verified Unmodified in Step 1.62:**
  - Database deadlines (`3s`/`5s`/`8s` in [deadline.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/deadline.js)).
  - `DatabaseAdmission` normal (`2` slots / `250ms`) and critical (`1` slot / `1000ms`) lanes ([db-admission.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db-admission.js)).
  - Pool `connectionLimit: 8` ([db.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/db.js)) and `MATCHMAKING_ENABLED=false` default ([config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js)).
  - `createDisabledRuntime` / `F-50-02` governance boundary ([runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js)), Fly TOML/CI configs, `.env`, and unrelated working-tree files.

---

## 2. Remediations Implemented (`AUD-61-01` to `AUD-61-06`)

### 2.1 `AUD-61-02` (P2) — OTP Retention Candidate Pre-Filtering & Starvation Prevention
- **Original Evidence:** [repository.js#L449-L458](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js#L449-L458) queried `SELECT email FROM verification_otps WHERE expires_at<=? ORDER BY expires_at,email LIMIT ?` while `purgeExpiredOtps` required both `sent_window_started_at + OTP_WINDOW_MS <= now` (`15m`) and `last_sent_at + OTP_RESEND_COOLDOWN_MS <= now` (`60s`). In Step 1.61 `Probe 4`, `26` expired rows still inside active quota windows consumed `batchLimit = 25` slots (`deletedOtps: 0`) and starved eligible rows sharing `expires_at`.
- **Root Cause:** Missing quota-window and resend-cooldown cutoffs in `otpRetentionCandidates()` forced candidate selection to return ineligible rows (aged `10m..15m`) and triggered unnecessary empty `'background'` `FOR UPDATE` transactions.
- **Exact Correction:**
  - Updated `otpRetentionCandidates(limit)` in [repository.js#L449-L460](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js#L449-L460) to query `SELECT email FROM verification_otps WHERE expires_at<=? AND sent_window_started_at<=? AND last_sent_at<=? ORDER BY expires_at,email LIMIT ?` with `[now, now - OTP_WINDOW_MS, now - OTP_RESEND_COOLDOWN_MS, limit]` under `idx_verification_expiry(expires_at)` and `'background'` admission.
  - Preserved transactional `FOR UPDATE` timestamp rechecks and `DELETE ... WHERE email=? AND expires_at<=? AND sent_window_started_at<=? AND last_sent_at<=?` inside `purgeExpiredOtps()` so concurrent `/request-otp` updates cannot be overwritten or deleted prematurely.
  - Updated the corresponding mock handler in [integrated-runtime.js#L320-L335](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/integrated-runtime.js#L320-L335).
- **New Adversarial Tests Added ([retention-worker.test.js#L434-L660](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/retention-worker.test.js#L434-L660)):**
  - Exact millisecond boundary purge (`expires_at === now`, `window === now - 15m`, `cooldown === now - 60s`) vs `+1ms` OTP expiry retention.
  - Expired OTP preserved `-1ms` before `OTP_WINDOW_MS` completion and `-1ms` before `OTP_RESEND_COOLDOWN_MS` completion.
  - `30` ineligible expired rows (`sent_window_started_at` / `last_sent_at` still active) ahead of `3` eligible rows under `batchLimit = 5`: all `3` eligible rows purged in one pass and `otp:retention_lock` incremented strictly by `3` (`0` wasted TXs on the `30` ineligible rows).
  - Multi-batch exhaustion (`12` eligible under `batchLimit = 5` -> `[5, 5, 2, 0]`).
  - Concurrent `/api/auth/request-otp` interleavings: (A) refresh commits between candidate `SELECT` and `FOR UPDATE` (`deletedOtps === 0`), (B) `/request-otp` queues behind held `otp:retention_lock`, plus `429` rate-limit enforcement intact on quota-held accounts; existing `C1`–`C4` cover `runOnce()` overlap skip, rollback, and DB outage recovery.

### 2.2 `AUD-61-01` (P2) — Deterministic Synchronization in `deploy-fly-single.test.js` Scenario 3
- **Original Evidence:** Standalone `npm --prefix backend test` failed `1/960` at [deploy-fly-single.test.js#L1294](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/deploy-fly-single.test.js#L1294) (`Expected: 'error', Actual: 'acquired'`) under Windows parallel worker load.
- **Root Cause:** Scenario 3 paused `workerA` inside `onBeforeReleaseUnlink` using a fixed `pauseMs: 300` sleep while spawning `workerB` in a separate OS Node process. Under multi-worker CPU load, spawning `workerB` could exceed `300ms`, allowing `workerA` to finish unlinking before `workerB` reached `acquireDeployLock`.
- **Exact Correction:**
  - Extended `onBeforeReleaseUnlink` in [fly-lock-worker.js#L47-L61](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/fly-lock-worker.js#L47-L61) to support a deterministic `releaseGoFile` barrier (`while (!fs.existsSync(cfg.releaseGoFile) && Date.now() < deadline) waitUntilMs(5)`), retaining a bounded `15000ms` ceiling so crashed runs cannot hang.
  - Updated Scenario 3 in [deploy-fly-single.test.js#L1276-L1308](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/deploy-fly-single.test.js#L1276-L1308) to pass `releaseGoFile`, register `t.after` cleanup (`fs.writeFileSync(releaseGoFile, '1')` + existing `SIGKILL` safety net in `spawnLockWorker`), keep `workerA` deterministically inside `release()` until `workerB` exits non-zero with `DEPLOY_LOCK_ACTIVE` / `DEPLOY_LOCK_BREAK_CONTENTION` and `'rel-owner-a'` ownership is verified, and only then release `workerA` (`0` production code changes).

### 2.3 `AUD-61-03` (P3) — Accurate Retention Schedule Disclosure for Disabled Phase 0 Mode
- **Original Evidence:** `RETENTION_SCHEDULE` in [LegalSafetyPages.jsx#L61-L75](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx#L61-L75) presented automated OTP, session, match, and terminal report purges unqualified even though `createDisabledRuntime` sets `retention: null` ([runtime.js#L807](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L807)).
- **Exact Correction:** Updated `RETENTION_SCHEDULE` and the runtime status `<Alert>` in [LegalSafetyPages.jsx#L61-L79](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx#L61-L79) & [L321-L327](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx#L321-L327) to explicitly distinguish enabled scheduled worker sweeps from paused Phase 0 mode (where synchronous verification/failed-registration OTP deletion still applies, while background `RetentionWorker`, match-scoped safety reporting, and `/api/admin/safety` moderation routes remain inactive).

### 2.4 `AUD-61-04` (P3) — Replace Undefined `--accent-border` CSS Token
- **Original Evidence:** [styles.css#L1527](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css#L1527) used `border-color: var(--accent-border);` instead of the defined `:root` token `--accent-soft-border` ([styles.css#L67](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css#L67)).
- **Exact Correction:** Updated `.footer-legal-link[aria-current='page']` in [styles.css#L1525-L1529](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css#L1525-L1529) to `border-color: var(--accent-soft-border);`. Verified computed border color `rgba(109, 227, 207, 0.44)` in Chromium E2E and zero remaining `--accent-border` occurrences via unit test.

### 2.5 `AUD-61-05` (P3) — Remove Duplicated `.card-bottom` Block in Signed-In Sidebar
- **Original Evidence:** [App.jsx#L1143-L1166](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L1143-L1166) contained an unindented copy of `authCard`'s `<div className="card-bottom">` / `.auth-legal-inline` block (`openLegalPage(..., { closeAuth: true })`) inside the signed-in `.matchmaking-account-card` sidebar directly above the workspace `<footer>`.
- **Exact Correction:** Removed the accidental sidebar duplicate while preserving `authCard`'s `.card-bottom` links (`App.jsx#L901-L931`) and the full 5-link `<footer>` on both landing (`L1296-L1316`) and workspace (`L1170-L1189`) views.

### 2.6 `AUD-61-06` (P3) — Legal Tablist ARIA Semantics & Arrow-Key Focus Coherence
- **Original Evidence:** Switching sections via `ArrowRight`/`ArrowLeft` in `<TabGroup mode="tablist">` triggered `headingRef.current?.focus()` in [LegalSafetyPages.jsx#L357-L361](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx#L357-L361), pulling focus off `[role="tab"]` onto `#legal-doc-heading` after a single keypress.
- **Exact Correction:**
  - Wired deterministic tab/tabpanel ARIA linkage in [LegalSafetyPages.jsx#L303-L338](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx#L303-L338) (`id="legal-tab-<key>"`, `aria-controls="legal-panel-<key>"`, `<article id="legal-panel-<key>" role="tabpanel" aria-labelledby="legal-tab-<key>">`).
  - Added `tabInteractionRef` guard inside `LegalSafetyPages` (`L354-L380`) so focus moves to `#legal-doc-heading` upon initial entry or footer/external navigation while keeping focus cleanly on the active `[role="tab"]` across consecutive `ArrowRight`/`ArrowLeft`/`Home`/`End`/`Space`/`Enter` interactions (`Tabs.jsx#L38-L41`). Preserved `← Back to home` -> `Start chatting` and `← Back to workspace` -> `#workspace-main` focus restoration.

---

## 3. Changed-File Inventory (Step 1.62 Scope Only)

| File | Action | Finding |
|---|---|---|
| [backend/src/matchmaking/repository.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/repository.js) | Modified (`+2/-2`) | `AUD-61-02`: pre-filter quota/cooldown timestamps in `otpRetentionCandidates` |
| [backend/tests/helpers/integrated-runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/integrated-runtime.js) | Modified (`+9/-2`) | `AUD-61-02`: support 4-param `verification_otps` retention SQL in test double |
| [backend/tests/retention-worker.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/retention-worker.test.js) | Modified | `AUD-61-02`: added boundary, window/cooldown hold, 30-row starvation, multi-batch, & concurrent `/request-otp` tests |
| [backend/tests/helpers/fly-lock-worker.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/fly-lock-worker.js) | Modified | `AUD-61-01`: deterministic `releaseGoFile` barrier inside `onBeforeReleaseUnlink` |
| [backend/tests/deploy-fly-single.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/deploy-fly-single.test.js) | Modified | `AUD-61-01`: replaced `pauseMs: 300` race in Scenario 3 with `releaseGoFile` + `t.after` cleanup |
| [frontend/src/legal/LegalSafetyPages.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/legal/LegalSafetyPages.jsx) | Modified (`+31/-7`) | `AUD-61-03`, `AUD-61-06`: disabled/enabled schedule disclosures, ARIA `tabpanel`/`aria-controls`, `tabInteractionRef` focus coherence |
| [frontend/src/styles.css](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css) | Modified (`+1/-1`) | `AUD-61-04`: replaced `--accent-border` with `--accent-soft-border` |
| [frontend/src/App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx) | Modified (`-25`) | `AUD-61-05`: removed duplicate sidebar `.card-bottom` / `.auth-legal-inline` block |
| [frontend/tests/legal-safety-pages.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/legal-safety-pages.test.js) | Modified (`+20/-0`) | `AUD-61-03`, `AUD-61-04`, `AUD-61-06`: added unit assertions for enabled/disabled copy, CSS token check, & ARIA attributes |
| [frontend/e2e/10-legal-safety-pages.spec.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/e2e/10-legal-safety-pages.spec.js) | Modified (`+44/-8`) | `AUD-61-03`–`06`: real Chromium assertions for multi-step `ArrowRight`/`ArrowLeft`/`Home`/`End`/`Space` focus, computed `rgba(109, 227, 207, 0.44)` border, zero sidebar duplicate, & `#workspace-main` Back focus |
| [docs/reviews/STEP1.62-TARGETED-AUDIT-REMEDIATION-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.62-TARGETED-AUDIT-REMEDIATION-REPORT.md) | Created | This remediation verification report |

---

## 4. Verification & Full Regression Results

All commands ran sequentially after final source and test edits (zero `.env`, live TiDB, Resend, or cloud actions; zero isolated retries used to conceal full-suite failures):

| Verification Run | Exact Command | Total | Passed | Failed | Skipped | Exit Code & Duration | Notes |
|---|---|---|---|---|---|---|---|
| **Focused Backend** | `node --test backend/tests/retention-worker.test.js backend/tests/matchmaking-repository.test.js backend/tests/step18-server-wiring.test.js backend/tests/step151-security-remediation.test.js` | `68` | `68` | `0` | `0` | `0` (`10.36s`) | Covers all new OTP starvation, concurrent refresh, quota, repo, & Phase 0 wiring tests |
| **Isolated Fly Lock Stability (5x)** | `1..5` consecutive `node --test backend/tests/deploy-fly-single.test.js` | `40` (`8×5`) | `40` | `0` | `0` | `0` | Zero failures or orphaned worker subprocesses |
| **Focused Frontend Unit** | `node --test frontend/tests/legal-safety-pages.test.js frontend/tests/ui-primitives.test.js frontend/tests/brand-typography.test.js frontend/tests/admin-moderation.test.js` | `23` | `23` | `0` | `0` | `0` (`0.54s`) | Covers SSR copy modes, token check, ARIA tablist/tabpanel, UI & admin specs |
| **Focused Legal Playwright E2E** | `npx --prefix frontend playwright test e2e/10-legal-safety-pages.spec.js` | `2` | `2` | `0` | `0` | `0` (`9.8s`) | Verified Chromium tab roving, CSS computed border, sidebar fix, dirty-guard, & focus restoration |
| **Complete Backend Suite (Clean Uninterrupted)** | `npm --prefix backend test` | **`962`** | **`962`** | **`0`** | **`0`** | **`0`** (`35.25s`) | Clean first-try pass across full offline backend (`+2` new `AUD-61-02` tests) |
| **Complete Frontend Unit Suite** | `npm --prefix frontend test` | **`150`** | **`150`** | **`0`** | **`0`** | **`0`** (`33.37s`) | Clean first-try pass (`+1` new `AUD-61-03..06` test) |
| **Complete Playwright E2E Suite (`1` worker)** | `npm --prefix frontend run test:e2e` | **`68`** | **`68`** | **`0`** | **`0`** | **`0`** (`4m 36s`) | Zero retries across `01`–`10` specs |
| **Git & Hygiene Check** | `git diff --check` + `Test-Path test-results`, `frontend/test-results` | — | Clean | `0` | — | `0` | `test-results=False`, `frontend/test-results=False` (removed transient `.last-run.json` from root direct Playwright check) |

---

## 5. Remaining Limitations & Next Governance Step (`Step 1.63`)

- **Remaining Limitations (Non-Step-1.62 Blockers):**
  1. `RetentionWorker` & `MatchmakingRepository` fixes ran against offline mocked TiDB pools (`integrated-runtime.js`); real TiDB Cloud Starter query plans (`EXPLAIN` on `idx_verification_expiry`), pessimistic lock wait timeouts, `9007` conflict handling, and migrations `000`–`003` remain unverified live.
  2. External gates remain open: Resend DNS/institutional inbox delivery (`F-54-03`), live reverse-proxy `TRUST_PROXY_HOPS` (`F-50-05`), metered ephemeral WebRTC TURN (`F-50-06`), untested Firefox/Android Chrome/iOS Safari/screen-reader accessibility, and bracketed operator/Grievance placeholders in `LegalSafetyPages.jsx`.
  3. Repo hygiene: pre-existing and Step `1.8`–`1.62` local changes await clean review and commit prior to CI/staging builds.
- **Unchanged Boundary (`F-50-02`) -> Planned Step 1.63 Governance Milestone:**
  `createDisabledRuntime` ([runtime.js#L580-L810](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js#L580-L810)) intentionally keeps raw `pool` access, omits `/api/admin/safety/*` (`404`), and sets `retention: null`. Evaluate disabled-mode `DatabaseAdmission`, moderation routing, retention availability, and safe Phase 0 operational architecture separately in **Step 1.63**.

---

## 6. Final Verdict

**`STEP1.62_TARGETED_AUDIT_REMEDIATION_VERIFIED`**

All six Step 1.61 audit findings (`AUD-61-01`–`AUD-61-06`) are cleanly resolved, covered by targeted regression tests, and verified without errors or retries across the complete sequential backend (`962/962`), frontend unit (`150/150`), and Playwright E2E (`68/68`) suites while preserving every protected invariant and `F-50-02` untouched.
