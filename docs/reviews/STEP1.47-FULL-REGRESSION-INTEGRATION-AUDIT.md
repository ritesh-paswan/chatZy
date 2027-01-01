# Step 1.47 — Full Regression & Integration Audit Report

**Milestone:** Step 1.47 — Full Regression & Integration Audit (Read-Only)  
**Target:** chatZy Application Code, Tests, and Integrations Post-Step 1.46  
**Final Decision:** **`STEP1.47_AUDIT_PASS_WITH_BLOCKERS`**

---

## 1. Executive Summary

An independent, read-only regression and cross-feature integration audit was conducted across ChatZy after Step 1.46. All existing automated suites pass cleanly when run sequentially, zero **`P0`** security/data-leak/ephemeral-boundary defects and zero **`P1`** core functional/safety failures were found, and core Step 1.46 improvements (returning email-only OTP sign-in, admin confirmation focus trap/`Escape` dismissal, mobile topbar session controls, deduplicated safety report confirmation, and base chat auto-scroll) operate cleanly across `320px–1280px`.

However, skeptical source inspection and targeted adversarial Playwright probes surfaced **`3` verified `P2` cross-feature integration / keyboard-accessibility defects** and **`5` `P3` minor issues**:

1. **`REG-P2-1`:** Promoting `CallPanel` on `call.status !== 'IDLE'` uses unkeyed swapped JSX fragments in `MatchmakingPanel`, remounting `<section class="matchmaking-chat">` and resetting `.matchmaking-chat-log.scrollTop` from `712` straight back to `0` (`Message #1`) during an incoming or outgoing call.
2. **`REG-P2-2`:** `ProfileDiscoveryPanel` restricts `interestInput.trim()` dirty tracking to `activeSection === 'profile'`, silently dropping dirty status on `Settings / Privacy` and allowing navigation to `Chats` to discard un-added interest text without warning.
3. **`REG-P2-3`:** `App.jsx`'s `[authMode]` `useEffect` steals keyboard focus out of the `New student` / `Returning student` `[role="tablist"]` into `#collegeEmail` immediately on `ArrowRight`, breaking subsequent `ArrowLeft` tab switching.

Combined with open external infrastructure and assistive-technology/device gaps carried from Steps 1.35 and 1.45, the audit decision is **`STEP1.47_AUDIT_PASS_WITH_BLOCKERS`**. No code modifications were made during Step 1.47.

---

## 2. Audit Scope, Constraints & Exclusions

- **Preserved Product & Security Boundaries:** Verified `MATCHMAKING_ENABLED` remains disabled (`'false'`) by default ([config.js:55](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js#L55)), zero `.env` or secret files were accessed or altered, zero database schema/grant/pool/admission-lane edits occurred, and strictly ephemeral 1:1 text/audio/video behavior remains intact with zero persistent inbox or partner-history features.
- **Explicit Exclusions:** Physical mobile/tablet hardware, screen readers (`NVDA`, `JAWS`, `VoiceOver`), non-Chromium desktop/mobile browsers (`Firefox`, `Android Chrome`, `iOS Safari`), external WAN NAT/STUN/TURN traversal, and live cloud/database/email providers (`TiDB`, `Resend`, `Fly.io`/`Render`, `Cloudflare`) remain untested in this local offline audit.

---

## 3. Step 1.46 Independent Verification (Areas A–G)

| Area | Verification Outcome | Verified Source & Notes |
| :--- | :--- | :--- |
| **A. Authentication** | **Pass (with `P2` Tablist & `P3` Logout Form Hygiene)** | [auth-routes.js:43-170](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js#L43-L170), [App.jsx:540-805](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L540-L805). Unknown `mode` fails closed `400` pre-pool; `mode: 'signin'` requires only college email, verifies active `adult_attested = 1` user, preserves DB `display_name`, prevents enumeration with neutral `200`, and creates zero accounts on `signin`. See `REG-P2-3` & `REG-P3-2`. |
| **B. Chat Auto-Scroll** | **Partial Pass (`P2` Call Remount & `P3` Resize Defects)** | [MatchmakingPanel.jsx:583-625, 895-969](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/MatchmakingPanel.jsx#L895-L969). Initial messages, self-sent messages, near-bottom incoming messages (`<= 48px`), upward-reading protection + `Jump to latest (N new)`, match-switch reset, and `prefers-reduced-motion` work as designed—**except** remount on call status transition (`REG-P2-1`) and viewport reflow without scroll events (`REG-P3-3`). |
| **C. Profile State** | **Partial Pass (`P2` `interestInput` Gap & `P3` Sign-Out Trade-Off)** | [ProfileDiscoveryPanel.jsx:424-453, 868-1055](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/profile/ProfileDiscoveryPanel.jsx#L868-L1055), [App.jsx:577-611, 814-830, 990-1021](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L814-L830). Section-scoped `feedbackBySection`, `Save profile`, `Discard changes`, `beforeunload`, and `Unsaved profile changes` `<Modal>` (`Discover`/`Chats`/`#moderation`) work cleanly. Fails on un-added `interestInput` via `Privacy` (`REG-P2-2`); `signOut()` drops dirty edits immediately (`REG-P3-2`). |
| **D. Admin Moderation** | **Pass (with `P3` Post-Confirm Focus Loss)** | [AdminModerationPanel.jsx:412-520, 584-596, 915-935](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/safety/AdminModerationPanel.jsx#L412-L520). Confirm box renders after `.admin-action-grid`, defaults initial focus to `Cancel`, traps `Tab`/`Shift+Tab`, restores focus to trigger button on `Escape`, and cleanly separates `secondary`/`ghost`/`danger` card hierarchy. Post-confirmation completion drops focus to `<body>` (`REG-P3-1`). |
| **E. Mobile Workspace (`320–860px`)** | **Pass** | [App.jsx:130-154, 842-876](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L842-L876), [styles.css:3002-3105](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/styles.css#L3002-L3105). Verified `0px` horizontal overflow, single visible `Sign out` (`>= 44px`), accessible `.topbar-mobile-session` + status pill, `chatTop: 521 < callTop: 995` on `MATCHED` (`375px`), and `callTop: 521 < chatTop: 828` on `INCOMING` calls (`step147-matched-incoming-375.png`). |
| **F. Safety Reporting** | **Pass** | [SafetyActions.jsx:150-368, 515-655](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/SafetyActions.jsx#L515-L655). Confirmed reports show single alert notice, suppress `.matchmaking-safety-flags`, disable `Partner reported` / `Previous partner reported`, retain disabled state across match end, allow retry on `RATE_LIMIT_EXCEEDED` / failure (`reportBtnEnabled: true`), and create zero persistent chat history. |
| **G. UI Consistency** | **Partial Pass (`P3` Raw Button Adoption Leftovers)** | `<TextInput>`, `<SelectField>`, `<TextArea>`, `<Alert>`, `<Modal>`, `<Badge>`, `<TabGroup>`, and `<Card>` work consistently, though `38` legacy `<button className="matchmaking-btn ...">` elements omit `getButtonClasses()` (`REG-P3-4`). |

---

## 4. Cross-Feature Integration Findings

Evaluated all nine integration seams required for Step 1.47:

1. **Auth <-> Profile state:** Verified cleanly; sign-in sets `user`, profile loads/updates `displayName` via `onUserUpdated`, and `user?.id` changes reset profile/discovery/detail state (`ProfileDiscoveryPanel.jsx:845-866`). Minor flaw: auth modal form inputs persist in `App.jsx` after `Sign out` (`REG-P3-2`).
2. **Profile editing <-> Navigation:** Protected across `Discover`, `Chats`, and `#moderation` hash changes (`App.jsx:297-312, 814-830`) except un-added `interestInput` lost through `Settings / Privacy` (`REG-P2-2`) and immediate `Sign out` (`REG-P3-2`).
3. **Matchmaking <-> Chat lifecycle:** Active messages remain isolated per `matchId` and wipe synchronously with `<textarea>` removal upon `match:ended` or `IDLE` reset (`matchmaking-chat.test.js:410-424`, `09-student-journeys.spec.js:631-675`).
4. **Chat lifecycle <-> Auto-scroll & Audio/Video calls (Seams 4 & 5):** **Defect `REG-P2-1`** — transitioning `call.status` (`IDLE` <-> `INCOMING`/`OUTGOING`/`CONNECTING`/`CONNECTED`/`ENDED`) unmounts/remounts `{chatSection}` and `{callSection}`, resetting `.matchmaking-chat-log.scrollTop` to `0`. Layout positioning itself promotes `CallPanel` above chat cleanly on `INCOMING` (`callTop: 521 < chatTop: 828` on `375px`).
5. **Reporting <-> Conversation termination:** Confirmed in `06-concurrent-cleanup.spec.js` (`5/5` passed) and live probe: concurrent `safety:report` + `match:leave` / `match:cancel` preserve safety outcome without duplicate report UI (`Partner reported` -> `Previous partner reported` disabled) while wiping ephemeral chat cleanly.
6. **Moderation confirmation <-> Action execution:** Action execution locks out double-submit (`submitLockRef`), transitions conflicts (`409`) safely, disables terminal report buttons, and isolates `503` uncertain retry; focus drops to `<body>` when `.admin-confirm-box` unmounts upon `RESOLVED`/`DISMISSED` (`REG-P3-1`).
7. **Sign-out <-> Ephemeral cleanup & Responsive workspace state (Seams 8 & 9):** `matchmaking.logout()` clears socket, call streams, chat state, safety state, `#moderation` route, and `profileDirty`; responsive header toggles `.topbar-mobile-session` cleanly via `matchMedia('(max-width: 860px)')` + `resize`. Remaining form-state leak on `email`/`displayName`/`adultAttested` noted in `REG-P3-2`.

---

## 5. Classified Findings (`P0`–`P3`)

- **`P0` (Critical):** `0`
- **`P1` (Major):** `0`
- **`P2` (Significant):** `3`
- **`P3` (Minor / Polish):** `5`

### `REG-P2-1` — Unkeyed Fragment Swap on Call Transition Remounts Chat Log & Resets Scroll to Top
- **Severity:** `P2`
- **Source References:** [MatchmakingPanel.jsx:567-576](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/MatchmakingPanel.jsx#L567-L576), [MatchmakingPanel.jsx:727-739](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/MatchmakingPanel.jsx#L727-L739), [MatchmakingPanel.jsx:926-956](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/MatchmakingPanel.jsx#L926-L956)
- **Reproduction:**
  1. Match two users and exchange 10+ chat messages so `.matchmaking-chat-log` overflows and auto-scrolls (`scrollTop: 712`).
  2. Emit an incoming call (`call:incoming`) or initiate an outgoing call (`call.status !== 'IDLE'`).
- **Actual Behavior:** React destroys and recreates `<section class="matchmaking-chat">` (plus `<CallPanel>`) because `{elevateCallAboveChat ? <>{callSection}{chatSection}</> : <>{chatSection}{callSection}</>}` swaps element positions across conditional fragments. Because `activeMatchId`, `chatMessages.length`, and `lastChatMsgId` remain unchanged, the scroll effect does not run and `.matchmaking-chat-log` resets to `scrollTop: 0` (Message #1).
- **Expected Behavior:** Reordering via CSS (`order` on a flex container with stable sibling keys) or restoring `scrollTop` after elevation preserves scroll position without tearing down either subtree.
- **Evidence:** Chromium `step147_audit_probe.mjs` `probeC`: `beforeCall: { scrollTop: 712, maxScrollTop: 712 }` -> `duringIncomingCall: { scrollTop: 0, maxScrollTop: 712 }`, visually confirmed in [step147-matched-incoming-375.png](file:///C:/Users/Ritesh%20PASWAN/.gemini/antigravity/brain/bb611e18-677d-459a-9606-a5aacdf8eeeb/scratch/step147-matched-incoming-375.png).
- **Recommended Remediation:** Render `<CallPanel>` and `<section className="matchmaking-chat">` in fixed DOM order inside a flex container and toggle visual precedence with CSS `order` when `elevateCallAboveChat` is true (keeping a stable key and zero remounts), or preserve pinned scroll state if layout changes.

### `REG-P2-2` — Un-Added `interestInput` Text Silently Loses Dirty State Across `My Profile` → `Settings / Privacy`
- **Severity:** `P2`
- **Source References:** [ProfileDiscoveryPanel.jsx:947-951](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/profile/ProfileDiscoveryPanel.jsx#L947-L951), [App.jsx:814-824, 907](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L814-L824)
- **Reproduction:**
  1. Open `My Profile` with clean saved data and type `'robotics'` in `#interestInput` without clicking `Add tag`.
  2. Click `Settings / Privacy`, then click `Chats`, then click `My Profile`.
- **Actual Behavior:** `.profile-dirty-banner` renders on `My Profile` (`dirtyOnProfileWithPendingTag: 1`), disappears on `Settings / Privacy` (`dirtyOnPrivacyWithPendingTag: 0`) because `isDirty` checks `activeSection === 'profile' && Boolean(interestInput.trim())`, and switching to `Chats` proceeds with no unsaved modal (`modalTriggeredForPendingTag: 0`), unmounting `ProfileDiscoveryPanel` and discarding `'robotics'` (`pendingTagValueAfterReturn: ""`).
- **Expected Behavior:** Pending `interestInput.trim()` remains dirty on both `profile` and `privacy` tabs so switching to `Discover`/`Chats`/`#moderation` or closing the tab warns consistently.
- **Evidence:** Chromium `step147_audit_probe.mjs` `probeB` verbatim output (`dirtyOnProfileWithPendingTag: 1`, `dirtyOnPrivacyWithPendingTag: 0`, `modalTriggeredForPendingTag: 0`, `pendingTagValueAfterReturn: ""`).
- **Recommended Remediation:** Remove the `activeSection === 'profile' &&` gate on `isDirty` so `Boolean(interestInput.trim())` counts whenever the shared profile/privacy editor is ready.

### `REG-P2-3` — Auth Mode `TabGroup` Arrow-Key Navigation Yanks Focus Out of `tablist`
- **Severity:** `P2`
- **Source References:** [App.jsx:417-433, 696-709](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L417-L433), [Tabs.jsx:45-48](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/components/ui/Tabs.jsx#L45-L48)
- **Reproduction:**
  1. Open the `Join chatZy` modal via `Start chatting`.
  2. Focus the `New student` `[role="tab"]` button, press `ArrowRight`, then immediately press `ArrowLeft`.
- **Actual Behavior:** Switching `authMode` triggers `App.jsx:421` (`prevAuthModeRef.current !== authMode`) and moves focus onto `<input id="collegeEmail">` (`afterArrowRight: { role: null, id: "collegeEmail", tag: "INPUT" }`). The subsequent `ArrowLeft` moves the text input caret instead of returning to `New student` (`activeTabAfterArrowLeft: "Returning student"`).
- **Expected Behavior:** `ArrowRight`/`ArrowLeft`/`Home`/`End` inside `role="tablist"` should keep keyboard focus on the selected `[role="tab"]` control per WAI-ARIA `tablist` pattern while letting `Tab` advance into `#collegeEmail`.
- **Evidence:** Chromium `step147_audit_probe.mjs` `probeA`.
- **Recommended Remediation:** Focus initial modal inputs on `authOpen` or `step` changes only (or only on explicit click transitions), leaving keyboard focus on `[role="tab"]` during `keydown` roving tab switches.

### `REG-P3-1` — Confirming Admin Moderation Drops Focus to `document.body` When Confirm Dialog Unmounts
- **Severity:** `P3`
- **Source References:** [AdminModerationPanel.jsx:735-755](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/safety/AdminModerationPanel.jsx#L735-L755), [AdminModerationPanel.jsx:923-931](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/safety/AdminModerationPanel.jsx#L923-L931)
- **Reproduction:** Trigger `Resolve · No action` in `#moderation`, `Tab` to `Confirm Resolve · No action`, and press `Enter`/click.
- **Actual Behavior:** `setPendingConfirm(null)` unmounts `.admin-confirm-box` without reassigning focus, leaving `document.activeElement` on `BODY` (`postConfirmFocus.tag === 'BODY'`).
- **Expected Behavior:** Restore focus to the detail status alert, trigger control, or heading after action confirmation completes.
- **Evidence:** Chromium `step147_audit_probe.mjs` `probeD.postConfirmFocus`.
- **Recommended Remediation:** Focus the action status alert or triggering action button (matching `onCancelConfirm`) once `executeAction` finishes.

### `REG-P3-2` — Sign-Out Preserves Previous Student Auth Form Inputs & Discards Dirty Profile State Immediately
- **Severity:** `P3`
- **Source References:** [App.jsx:111-114, 577-611](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx#L577-L611)
- **Reproduction:** Sign up with `'Alice Probe'` / `'alice@college.test'` and checked age box, edit profile bio on `My Profile` without saving (`dirtyBeforeSignout: 1`), then click `Sign out`.
- **Actual Behavior:** Sign-out succeeds immediately (`signoutWarningModalCount: 0` — avoiding trapping users who need immediate logout on shared computers) and drops unsaved bio changes silently; simultaneously, the re-opened `Join chatZy` modal displays `displayName: "Alice Probe"`, `email: "alice@college.test"`, and `adultChecked: true` retained in React state.
- **Expected Behavior:** Clear `displayName` and `adultAttested` (and `email` or default cleanly) on `verifyCode` / `signOut` so another person using the same browser tab never inherits pre-checked age attestation or identity strings.
- **Evidence:** Chromium `step147_audit_probe.mjs` `probeA.postLogoutForm` & `probeB`.
- **Recommended Remediation:** Clear `displayName`, `email`, and `adultAttested` in `signOut()` (and reset `adultAttested`/`displayName` after `verifyCode()`), and optionally mention in mobile topbar/profile UX if non-blocking logout intentionally discards edits.

### `REG-P3-3` — Responsive Viewport Narrowing Reflows Wrapped Chat Messages Above Bottom Without Re-Pinning
- **Severity:** `P3`
- **Source References:** [MatchmakingPanel.jsx:908-969](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/MatchmakingPanel.jsx#L908-L969)
- **Reproduction:** Hold 10 wrapped chat messages pinned at bottom at `1280px` width, then narrow viewport to `375px`.
- **Actual Behavior:** Line wrapping increases `.matchmaking-chat-log` `scrollHeight` without emitting `scroll` or updating `chatMessages.length`/`lastChatMsgId`, leaving `scrollTop` short of bottom until a new message arrives.
- **Expected Behavior:** `ResizeObserver` on `.matchmaking-chat-log` keeps scroll pinned whenever `pinnedToBottomRef.current === true`.
- **Evidence:** Observed during Step 1.46 responsive testing prior to explicit scroll synchronization; verified by inspection of `useEffect` dependencies in [MatchmakingPanel.jsx:956](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/MatchmakingPanel.jsx#L956).
- **Recommended Remediation:** Attach a guarded `ResizeObserver` (when supported) calling `scrollChatToBottom()` only while `pinnedToBottomRef.current` is true.

### `REG-P3-4` — Partial `getButtonClasses()` Adoption Leaves `38` Legacy `matchmaking-btn` Controls Unconverted
- **Severity:** `P3`
- **Source References:** [MatchmakingPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/MatchmakingPanel.jsx#L293-L834) (`25`), [SafetyActions.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/matchmaking/SafetyActions.jsx#L347-L478) (`6`), [ProfileDiscoveryPanel.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/profile/ProfileDiscoveryPanel.jsx#L254-L701) (`5` raw `<button>` tags including `Save profile`, `Add tag`, `Load more`), [AdminModerationPanel.jsx:371-379](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/safety/AdminModerationPanel.jsx#L371-L379) (`2`).
- **Actual Behavior:** `38` action `<button>` elements still omit `.ui-btn` (`getButtonClasses()`), relying solely on parallel `.matchmaking-btn` rules in `styles.css`.
- **Expected Behavior:** Standardize remaining controls onto `<Button>` or `getButtonClasses()` so button focus, sizing, and disabled states cannot diverge across panels.
- **Evidence:** `Select-String` line inventory on `frontend/src/`.

### `REG-P3-5` — Unit-Test Mock Limits & Uncovered Browser Edge Cases (`reduced-motion`, Live Mounted Profile Tab Unit Test)
- **Severity:** `P3`
- **Source References:** [matchmaking-chat.test.js:395-399](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/matchmaking-chat.test.js#L395-L399), [profile-discovery.test.js:461-475](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/profile-discovery.test.js#L461-L475), [09-student-journeys.spec.js:863-1160](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/e2e/09-student-journeys.spec.js#L863-L1160)
- **Actual Behavior:** Step 1.46 unit test additions in `matchmaking-chat.test.js` and `profile-discovery.test.js` assert static SSR markup (`renderToStaticMarkup`) rather than mounted state behavior (`ProfileDiscoveryPanel` error isolation / dirty transitions remain untested at the unit level and rely strictly on E2E). Also, no automated test checks `call:incoming` chat scroll persistence (`REG-P2-1`) or `prefers-reduced-motion` scroll behavior in `09-student-journeys.spec.js`.
- **Expected Behavior:** Add regression assertions covering `call:incoming` + chat scroll persistence, `interestInput` dirty state across `profile <-> privacy`, `ArrowRight`/`ArrowLeft` on auth tabs, and mounted `ProfileDiscoveryPanel` unit tests.

---

## 6. Sequential Regression Test Results & Test Quality Audit

All suites executed sequentially on Windows (`node` + Playwright) to eliminate multi-process file-lock contention:

| Suite Command | Files | Pass / Total | Fail | Skipped / Todo | Duration | Notes |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `npm --prefix frontend test` | `14` | `146 / 146` | `0` | `0` / `0` | `33.1s` | Synthetic `MiniDoc`/Socket.IO loopback + SSR + Vite config checks; zero `.skip`/`.only`/`.todo`. |
| `npm --prefix backend test` | `61` | `935 / 935` | `0` | `0` / `0` | `42.2s` | Sequential run cleanly cleared `deploy-fly-single.test.js` and all `auth`, `safety`, `migration`, `webrtc`, and `profile` offline suites; zero `.skip`/`.only`. |
| `npm --prefix frontend run test:e2e` | `9` | `64 / 64` | `0` | `0` / `0` | `5.1m` | Sequential Chromium/Chrome/Edge headless E2E across `01`–`09`; zero Playwright retries triggered, zero failures, zero `.skip`/`fixme`. |
| `git diff --check` | Workspace | Exit `0` | `0` | `—` | `<1s` | Zero conflict markers or trailing whitespace errors. |

---

## 7. Responsive & Adversarial Browser Probe Verification (`step147_audit_probe.mjs`)

- **Mobile `#moderation` (`320, 375, 768, 860px`):** `overflow: false`, `visibleSignOutCount: 1` across every breakpoint ([step147-admin-mobile-375.png](file:///C:/Users/Ritesh%20PASWAN/.gemini/antigravity/brain/bb611e18-677d-459a-9606-a5aacdf8eeeb/scratch/step147-admin-mobile-375.png) visually inspected).
- **`MATCHED` + `INCOMING` Video Call (`375×812`):** `overflow: false`, `CallPanel` elevates (`callTop: 521 < chatTop: 828`), **reproduces `REG-P2-1` (`scrollTop: 712 -> 0`)** visually in [step147-matched-incoming-375.png](file:///C:/Users/Ritesh%20PASWAN/.gemini/antigravity/brain/bb611e18-677d-459a-9606-a5aacdf8eeeb/scratch/step147-matched-incoming-375.png).
- **Report Failure Recovery:** `RATE_LIMIT_EXCEEDED` on `safety:report` preserves enabled `Report partner` button (`reportBtnEnabled: true`) and zero `.matchmaking-safety-flags` (`flagCount: 0`).
- **Page Errors:** `pageErrors: []`.

---

## 8. Changed-File & Scope Integrity Review

`git log -n 5 --oneline` confirms HEAD sits at `75a8086` (`feat: complete Step 1.7B database safety and matchmaking validation`). Uncommitted changes span Steps `1.8` through `1.46` (`39` modified files `M` / `D frontend/public/chatzy-home.png` + untracked `backend/migrations/*`, `backend/Dockerfile`, `backend/fly.toml`, `.github/`, `backend/src/profile-*`, `backend/src/matchmaking/call-signaling.js`, `frontend/e2e/07–09`, `docs/reviews/STEP1.10–1.46`).

Within Step 1.46 specifically, changes match documented scope:
- **Authorized backend auth change:** [auth-routes.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/auth-routes.js), [auth-routes.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/auth-routes.test.js), and test helper [integrated-runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/integrated-runtime.js) (zero pool/admission/deadline/schema alterations).
- **Step 1.47 footprint:** Zero repository files modified; only this report (`docs/reviews/STEP1.47-FULL-REGRESSION-INTEGRATION-AUDIT.md`) and external `scratch/` diagnostic captures were created.

---

## 9. Remaining Infrastructure & External Blockers

1. Live staging provider activation (**TiDB Cloud**, **Resend** verified domain OTP delivery, **Fly.io** / **Render** single-instance deployment, **Cloudflare Pages** custom domain) remains intentionally inactive pending external setup.
2. External **TURN (`relay`)** provisioning and WAN/campus symmetric-NAT connectivity tests remain unverified.
3. Physical device media capture (**Android Chrome**, **iOS Safari**, **Desktop Firefox**) and assistive-technology audits (**NVDA**, **JAWS**, **VoiceOver**) have not been executed.

---

## 10. Prioritized Recommendations (Next Steps, Do Not Execute Here)

1. **Fix `REG-P2-1` (High UX priority):** Preserve `.matchmaking-chat-log` & `<CallPanel>` mount identity across `call.status` transitions via CSS `order` on a stable flex parent rather than conditional JSX sibling reordering.
2. **Fix `REG-P2-2` (Medium state integrity):** Track `Boolean(interestInput.trim())` consistently across both `profile` and `privacy` views in `isDirty`.
3. **Fix `REG-P2-3` (Medium keyboard a11y):** Prevent `[authMode]` effects from stealing focus out of `[role="tablist"]` during `ArrowLeft`/`ArrowRight` tab selection.
4. **Address `REG-P3-1`–`REG-P3-5` (Polish & tests):** Restore focus on admin confirmation completion, clear `displayName`/`adultAttested`/`email` on sign-out, add chat `ResizeObserver` pin preservation, finish `getButtonClasses()` cleanup, and add E2E/unit assertions for call-transition scroll persistence and tablist keyboard navigation.
