# Step 1.48 — Regression Remediation Report

**Status / Verdict:** `STEP1.48_REMEDIATION_VERIFIED`  
**Date:** 2026-12-27  
**Baseline:** [STEP1.47-FULL-REGRESSION-INTEGRATION-AUDIT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.47-FULL-REGRESSION-INTEGRATION-AUDIT.md)  
**Product & Safety Constraints Preserved:** Strictly ephemeral random 1:1 text/audio/video chat; no persistent DMs, inbox, or conversation history; `MATCHMAKING_ENABLED` defaults to `'false'`; zero edits to `.env`, schemas, migrations, admission lanes, database pools, or external cloud/email configuration.

---

## 1. Executive Summary

All verified `P2` (`REG-P2-1` through `REG-P2-3`) and `P3` (`REG-P3-1` through `REG-P3-5`) findings from Step 1.47 have been remediated across the frontend application, verified through real Chromium browser automation, and confirmed by sequential post-edit execution of all three test suites:

- **Frontend unit/integration suite (`npm --prefix frontend test`):** `146/146` passed (`0` failed, `0` skipped, `33.7s`)
- **Backend unit/integration suite (`npm --prefix backend test`):** `935/935` passed (`0` failed, `0` skipped, `45.2s`)
- **Full Playwright Chromium E2E suite (`npm --prefix frontend run test:e2e`):** `66/66` passed (`0` failed, `0` skipped, `0` retries, `5.5m`)

---

## 2. Remediated Findings & Technical Implementation

### `REG-P2-1` — Preserve Chat DOM & Scroll Position Across Call Transitions [P2]
- **Root Cause:** `MatchmakingPanel.jsx` previously switched JSX child order between `{chatSection}{callSection}` (`IDLE`) and `{callSection}{chatSection}` (`INCOMING`/`OUTGOING`/`CONNECTING`/`CONNECTED`/`ENDED`), causing React to tear down and remount `.matchmaking-chat-log` whenever `callStatus` entered or exited `IDLE`.
- **Fix:**
  - [MatchmakingPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/MatchmakingPanel.jsx#L728-L731): Wrapped `{chatSection}{callSection}` inside `<div className="matchmaking-matched-stack">` (with `is-call-elevated` toggled when `callStatus !== 'IDLE'`), keeping component order in the React tree invariant.
  - [styles.css](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css#L1970-L1986): Configured CSS Flexbox visual ordering (`.matchmaking-chat { order: 1; }`, `.matchmaking-call { order: 2; }`, `.is-call-elevated .matchmaking-call { order: 0; }`) and mobile `10px` stacking gap at `@media (max-width: 600px)` ([styles.css](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css#L3098-L3100)).
- **Verification:** Chromium E2E (`09-student-journeys.spec.js:1360`) verified the exact `.matchmaking-chat-log` DOM node identity (`sameNode: true`) and untouched `scrollTop` across rejected incoming call, accepted incoming video call (`INCOMING -> CONNECTING -> CONNECTED -> ENDED -> IDLE`), and outgoing audio call (`OUTGOING -> CONNECTING -> CONNECTED -> ENDED -> IDLE`) at both `1280px` and `375px`, plus SSR class toggling in [matchmaking-chat.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/matchmaking-chat.test.js).

### `REG-P2-2` — Pending `interestInput` Included in Dirty State Across Sections [P2]
- **Root Cause:** `ProfileDiscoveryPanel.jsx` omitted typed but un-added `interestInput` text from `isDirty` and previously gated `isDirty` on `activeSection === 'profile'`, silently dropping typed tags on tab switches or sign-out.
- **Fix:** [ProfileDiscoveryPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/profile/ProfileDiscoveryPanel.jsx#L951-L955) updates `isDirty` to `(!areProfileDraftsEqual(draft, savedBaseline) || Boolean(interestInput.trim()))` without gating on `activeSection === 'profile'`. Empty/whitespace input leaves the form clean.
- **Verification:** Chromium E2E (`09-student-journeys.spec.js:1168`) confirmed whitespace in `#draftInterest` stays clean, non-empty `#draftInterest` shows `You have unsaved changes`, switching to `Settings / Privacy` keeps `You have unsaved changes`, `Chats` triggers the discard guard, and `Sign out` offers `Keep editing` vs `Sign out & discard`.

### `REG-P2-3` — Auth `tablist` Keyboard & Pointer Focus Preservation [P2]
- **Root Cause:** `App.jsx` included `authMode` changes inside the dialog focus `useEffect`, yanking focus out of `Returning student` / `New student` `[role="tab"]` into `#collegeEmail` immediately after keyboard `ArrowRight`/`ArrowLeft` or pointer selection.
- **Fix:** [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx) removed automatic refocus on `authMode` switches while preserving initial dialog focus (`authOpen`/`checking`/`step`). Updated the stale Step 1.46 E2E assertion in [09-student-journeys.spec.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/e2e/09-student-journeys.spec.js#L936-L941) from `#collegeEmail` to `[role="tab"]` (`Returning student`) focus verification.
- **Verification:** Confirmed in `cold-start-recovery.test.js` Test 15 (`ArrowRight`, `ArrowLeft`, and tab click focus) and real Chromium keyboard navigation (`ArrowRight`, `ArrowLeft`, `End`, `Home`, `Enter`/`Space`) in `09-student-journeys.spec.js:1168`.

### `REG-P3-1` — Admin Moderation Confirmation Outcome Focus Restoration [P3]
- **Root Cause:** Confirming or retrying an admin moderation action unmounted the inline `.admin-confirm-box` without directing focus to a surviving interactive control, leaving focus on `document.body`.
- **Fix:** [AdminModerationPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/safety/AdminModerationPanel.jsx#L592-L634) added `headerRefreshRef`, `closeBtnRef`, `selectedReportRowRef`, `retryActionBtnRef`, `pendingOutcomeFocusRef`, and a post-settlement `useEffect` spanning both `onConfirmAction` and `onRetryUncertain`. Focus moves deterministically to the first surviving enabled control (`retryActionBtnRef` -> `actionButtonRefs[actionKey]` -> `selectedReportRowRef` -> `headerRefreshRef` -> `closeBtnRef`).
- **Verification:** Verified in [admin-moderation.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/admin-moderation.test.js) (`self_suspend` rejection, `503` uncertain `Retry with same operation ID`, and `RESOLVED` terminal action) and Chromium E2E (`09-student-journeys.spec.js:1168`).

### `REG-P3-2` — Clear Stale Auth Inputs & Guard Dirty-Profile Sign-Out [P3]
- **Root Cause:** Signing out could leave previously typed `displayName`, `email`, and `adultAttested` populated when reopening the auth modal, and signing out while editing an unsaved profile lacked the deliberate discard choice.
- **Fix:** [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L601-L645) extracted `executeSignOut()` to clear `displayName`, `email`, `adultAttested`, `code`, `resendAvailableAt`, and reset `authMode: 'register'` / `step: 'email'` alongside `verifyCode()` and `handleAuthInvalidated()` (`401`). `signOut()` checks `profileDirtyRef.current` and opens the `Unsaved profile changes` dialog (`kind: 'signout'`, heading `'Sign out with unsaved profile changes?'`, `'Keep editing'` vs `'Sign out & discard'` — [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L1035-L1083)).
- **Verification:** Verified in `cold-start-recovery.test.js` Test 15 and Chromium E2E (`09-student-journeys.spec.js:1168`).

### `REG-P3-3` — Preserve Pinned Bottom Scroll Across Viewport Reflow [P3]
- **Root Cause:** Narrowing/widening the viewport wrapped existing messages and changed `.matchmaking-chat-log` height while `pinnedToBottomRef` stayed `true`, leaving scroll offset above the bottom edge until a new message arrived.
- **Fix:** [MatchmakingPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/MatchmakingPanel.jsx#L916-L930) attaches a `ResizeObserver` to `chatLogRef` keyed by `activeMatchId`. When `pinnedToBottomRef.current` is `true`, resize invokes `scrollChatToBottom()`; when the user intentionally scrolled up to read older messages, resize updates `prevScrollHeightRef.current` without yanking scroll position.
- **Verification:** Chromium E2E (`09-student-journeys.spec.js:1360`) verified older reading position survives mobile reflow (`375px`), message send snaps under `prefers-reduced-motion: 'reduce'`, and resizing `375px -> 1280px -> 375px` while pinned stays anchored within `<= 8px` of the bottom.

### `REG-P3-4` — Selective Button Primitive Standardization [P3]
- **Fix:** Standardized remaining action buttons using `getButtonClasses()` alongside legacy `matchmaking-btn*` layout hooks in [MatchmakingPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/MatchmakingPanel.jsx), [SafetyActions.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/SafetyActions.jsx), [ProfileDiscoveryPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/profile/ProfileDiscoveryPanel.jsx), and [AdminModerationPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/safety/AdminModerationPanel.jsx). Visual layout, contrast, and focus styling preserved without breaking existing E2E or unit selectors.

### `REG-P3-5` — Browser E2E Coverage for Remediated Behaviors [P3]
- **Added Specs in [09-student-journeys.spec.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/e2e/09-student-journeys.spec.js):**
  1. `Step 1.48 E2E (Auth keyboard, Profile dirty interestInput & SignOut, Admin outcome focus, Responsive 320-1280px)` (`L1168`): auth tab keyboard navigation (`ArrowRight`, `ArrowLeft`, `Home`, `End`), dirty `#draftInterest` across `My Profile` & `Settings / Privacy`, `Keep editing` / `Sign out & discard` guard, sign-out clearing stale inputs, admin outcome focus across failure/retry/`RESOLVED`, and `320/375/768/860/1024/1280px` zero-overflow checks.
  2. `Step 1.48 E2E (Call transitions chat scroll persistence, reflow, and reduced-motion)` (`L1360`): incoming rejected call, incoming accepted video call (`CONNECTING -> CONNECTED -> ENDED -> IDLE`), outgoing audio call (`OUTGOING -> CONNECTING -> CONNECTED -> ENDED -> IDLE`), mid-call partner message without auto-scroll yank, `prefers-reduced-motion: 'reduce'`, and `ResizeObserver` bottom pin stability.

---

## 3. Verification Results (Sequential Runs After Final Edit)

All three suites ran sequentially after the final code/test edit with zero skipped tests and zero Playwright retries:

| Check | Command | Outcome | Counts & Duration |
| :--- | :--- | :--- | :--- |
| Frontend unit/integration | `npm --prefix frontend test` | Pass | `146/146` passed, `0` failed, `0` skipped (`33690.6ms`) |
| Backend unit/integration | `npm --prefix backend test` | Pass | `935/935` passed, `0` failed, `0` skipped (`45171.3ms`) |
| Playwright Chromium E2E | `npm --prefix frontend run test:e2e` | Pass | `66/66` passed, `0` failed, `0` skipped, `0` retries (`5.5m`) |
| Diff hygiene | `git diff --check` | Pass | Exit code `0` |
| Matchmaking default safety | `backend/src/config.js` | Verified | `MATCHMAKING_ENABLED ?? 'false'` |

> [!NOTE]
> During an earlier pre-final-edit `npm --prefix backend test` run under parallel worker contention, legacy `backend/tests/deploy-fly-single.test.js` (Step 1.20E Scenario 3, untouched in Step 1.48) hit one `300ms` child-process spawn timing failure (`934/935`). Running `deploy-fly-single.test.js` standalone passed `8/8`, and two subsequent sequential `npm --prefix backend test` runs passed `935/935`.

### Responsive & Visual Verification (`320` – `1280px`)
Checked rendered DOM layout and overflow across `320`, `375`, `768`, `860`, `1024`, and `1280px` viewports and visually inspected Chromium captures during an elevated incoming video call with 10 ephemeral chat messages:

- `320px`: `overflow: false`, `callTop: 726 < chatTop: 1102`
- `375px`: `overflow: false`, `callTop: 521 < chatTop: 828`
- `768px`: `overflow: false`, `callTop: 455 < chatTop: 695`
- `860px`: `overflow: false`, `callTop: 455 < chatTop: 679`
- `1024px`: `overflow: false`, `callTop: 369 < chatTop: 612`
- `1280px`: `overflow: false`, `callTop: 369 < chatTop: 612`

No leftover `test-results` directories exist in repository root or `frontend/`.

---

## 4. Remaining External / Infrastructure Blockers

External staging/production prerequisites documented in earlier milestones remain unchanged (out of scope for offline Step 1.48):

1. Separate non-disposable TiDB Cloud staging database provisioning and credential configuration.
2. Live Resend domain verification and transactional OTP email delivery verification.
3. Zero-cost single-instance backend hosting and same-site custom domain DNS setup.
4. Production TURN relay provisioning for strict-NAT WebRTC traversal beyond local/STUN testing.

---

## 5. Final Verdict

**`STEP1.48_REMEDIATION_VERIFIED`** — All `P2` and `P3` Step 1.47 regression findings (`REG-P2-1`–`REG-P2-3`, `REG-P3-1`–`REG-P3-5`) are implemented cleanly, visually inspected, and verified end-to-end with `146/146` frontend, `935/935` backend, and `66/66` Playwright Chromium E2E tests passing sequentially after the final edit.
