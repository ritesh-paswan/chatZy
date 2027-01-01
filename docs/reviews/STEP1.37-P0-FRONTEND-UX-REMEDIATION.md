# Step 1.37 — P0 Frontend UX, Visual Unification & Navigation Remediation Report

- **Date:** 2026-12-25
- **Branch:** `feature/phase1-step1.6`
- **Decision:** **`STEP1.37_IMPLEMENTED_WITH_BLOCKERS`**
- **Scope:** Frontend design system, post-login navigation, landing/OTP onboarding ergonomics, profile/discovery polish, student-friendly call/chat UX, and aligned regression tests (no backend architecture/API contract changes, matchmaking disabled by default, no `.env` or live database interactions, no git commit/push).

---

## 1. Executive Summary

Step 1.37 implements the P0 visual, structural, and accessibility remediation planned in `docs/reviews/STEP1.36-CORE-PRODUCT-EXPERIENCE-AUDIT.md`.

Across verified local unit, UI, SSR, backend integration-parity, and live headless browser suites executed cleanly **after the final edit**, all checks pass with zero failures or skipped unit/E2E suites:
- **Frontend offline suite (`npm --prefix frontend test`):** `132/132` passed (`0` failed, `0` skipped, `33.37s`, exit `0`).
- **Playwright Chromium/Chrome/Edge browser E2E (`npm --prefix frontend run test:e2e`):** `56/56` passed (`0` failed, `0` skipped, `3m27s`, exit `0`).
- **Backend offline suite (`npm --prefix backend test`):** `930/930` passed (`0` failed, `0` skipped, `35.36s`, exit `0`).
- **Patch hygiene (`git diff --check`):** exit `0`.

The implementation is **not production-ready** (`STEP1.37_IMPLEMENTED_WITH_BLOCKERS`): while all frontend-supported UX improvements are complete and locally verified, dynamic pre-login college allowlists, server-issued admin navigation hints, directory-to-chat invitations, live database migrations (`003_student_profiles.sql`), external email/DNS, single-instance compute hosting, and TURN/mobile/Firefox verification remain backend or external infrastructure blockers.

---

## 2. Changes Implemented Across Phases 1–5

### Phase 1 — Design System Foundation (`frontend/src/styles.css`)
- **Unified CSS custom properties (`:root`):** Standardized color palette (`--bg-canvas: #080e1b`, `--surface-card: #111c2ef2`, `--surface-subtle: #0b1524`, `--surface-input: #081220`, `--accent-primary: #6de3cf`, `--accent-ink: #071923`), borders, border radii (`--radius-xs..xl, pill`), shadows (`--shadow-card`), spacing scale (`--space-1..7`), and typography (`Manrope` display + `DM Sans` body).
- **Removed dead & conflicting CSS:** Removed confirmed unused landing selectors (`.shell`, `.main-grid`, `.topbar`, `.eyebrow`, `.intro-copy`, `.benefits`, `.benefit`, `.benefit-icon`, `.project-note`, `.status-dot`) and consolidated duplicate `.matchmaking-btn-danger` overrides (`#d85a68` / `#912f38`) into a single high-contrast token pair (`--danger-bg: #b93846`, `--danger-hover: #9f2c39`, `--danger-text: #ffffff`).
- **Unified landing & workspace chrome:** Retired the purple (`#100e3a`) hero wrapper and unified anonymous landing with the midnight-slate and mint-teal design system, displaying `/chatzy-symbol.svg` cleanly in both landing and authenticated headers. Added global `:where(...):focus-visible` focus rings and `@media (prefers-reduced-motion: reduce)` motion suppression.

### Phase 2 — Post-Login Navigation (`frontend/src/App.jsx`, `frontend/src/profile/ProfileDiscoveryPanel.jsx`)
- **Discover-first disabled experience:** When backend matchmaking health reports `'disabled'` (`MATCHMAKING_ENABLED=false`), signed-in students automatically land on **Discover** (`[data-profile-section="discover"]`) rather than a blocked matchmaking dead-end. When live matching is enabled (`MATCHMAKING_ENABLED=true`), **Chats** opens directly for real-time pairing and calls while navigation across all four sections remains live.
- **Four-destination navigation (`<nav className="workspace-nav">`):** Added crisp, full-width / grid-responsive tabs with `aria-current="page"`:
  - **Discover** — Campus directory search, filters, public student cards, and read-only detail dialog.
  - **My Profile** — Completion tracker, campus identity fields, and curated non-gaming interest tags.
  - **Chats** — Live matching/text chat/calling when enabled, or an honest paused/unavailable state (`data-screen="disabled"`) when disabled with direct actions to browse **Discover** or edit **My Profile**.
  - **Settings / Privacy** — Directory visibility options (`Hidden (default)`, `My college only`, `Participating colleges`), graduation year display toggle, verified email privacy guarantee, and live matching server status note.
- **Non-intrusive matchmaking status:** Replaced `"phase 0 · disabled"` in `.socket-row` with `"Live matching: paused on server"` (and `"connected"`, `"unavailable"`, `"blocked"`, `"connecting…"`) plus subtle status badges on the **Chats** tab (`Paused`, `Live`, `Incoming`, `Searching`).
- **Moderation route separation without client privilege spoofing:** Removed `"Moderation"` completely from standard student navigation so normal users never trigger avoidable `403`/`404` failures. Preserved operator access strictly via explicit `#moderation` URL hash (`hashchange` synced and cleared cleanly on Sign out or Close), keeping server-side `401`/`403`/`404` authorization untouched.

### Phase 3 — Onboarding & OTP Experience (`frontend/src/App.jsx`, `frontend/src/styles.css`)
- **Mobile-first hero replacement:** Replaced the fragile percentage-positioned `.hero-join` overlay on `/chatzy-home.png` with an editorial split hero grid (headline, campus highlights, accessible `>= 48px` `.hero-join` CTA button, `.hero-caption`, and framed `/chatzy-home.png` artwork card).
- **Modal keyboard accessibility:** Added `Escape` key dismissal, `Tab`/`Shift+Tab` modal focus containment (`handleDialogKeyDown`), automatic initial field focus (`#displayName` / `#verificationCode`), focus restoration to the hero trigger button on close, and non-crowding `44×44px` close button spacing.
- **Pre-submit campus email guidance:** Added `#collegeEmailHint` (`aria-describedby="collegeEmailHint"`) explaining supported institutional domains cleanly before OTP submission, and scrubbed `"prototype"` wording from the 18+ self-attestation label.
- **OTP Resend interaction + 60s countdown:** Implemented `"Resend code (60s)"` -> `"Resend code"` mapped onto existing `POST /api/auth/request-otp` (`auth-routes.js` `OTP_RESEND_COOLDOWN_MS = 60_000`), using single-attempt `executeMutationRequest` protection and bounded timer cleanup on unmount/close/verify.

### Phase 4 — Student Discovery & Profiles (`frontend/src/profile/profile-api.js`, `ProfileDiscoveryPanel.jsx`)
- **Removed gaming-related suggested interests:** Replaced `'gaming'` in frontend `SUGGESTED_INTERESTS` with `'research'` (`['coding', 'ai', 'design', 'research', 'startups', 'music', 'photography', 'sports']`) and filtered `'gaming'` out of default quick-pick chips cleanly in `ProfileDiscoveryPanel.jsx`.
- **Read-only classmate detail modal (`GET /api/profile/:profileId`):** Added `fetchPublicProfile` in `profile-api.js` using existing backend `GET /api/profile/:profileId` (with UUID check + bounded cold-start GET retries) and wired `"View profile"` buttons on directory cards opening an accessible detail modal (`Escape` close, focus return to clicked card button, zero private email disclosure, honest note when direct DMs/invitations remain unimplemented).
- **State hygiene & copy clarity:** Automatically marks directory data stale on profile/privacy save so switching back to **Discover** refreshes results, surfaces an unobtrusive notice when the viewer's own profile is still `'hidden'`, and replaced migration filename jargon (`003_student_profiles.sql`) with plain server-setup status text.

### Phase 5 — Call & Chat UI Polish (`frontend/src/matchmaking/CallPanel.jsx`, `MatchmakingPanel.jsx`, `SafetyActions.jsx`)
- **Student-friendly labels:**
  - `CallPanel`: Mapped internal state names to friendly badges (`Ready`, `Ringing…`, `Incoming call`, `Connecting…`, `Live`, `Ending…`, `Call ended`, `Unavailable`) while keeping `data-call-status` intact for diagnostics/tests; scrubbed `WebRTC` / `STUN` / `TURN relay` engineering copy into plain privacy and network guidance (`"Peer-to-peer call · audio and video are never recorded or stored"`).
  - `MatchmakingPanel` & `SafetyActions`: Replaced `"Campus Matchmaking · Phase 1"`, `"College Match Discovery"`, `"Verified campuses · Phase 1"`, `"Release idle session ownership"`, and `"RECOVERING"` enum copy with student-centric phrasing (`"Campus Chat"`, `"1:1 Live Campus Chat"`, `"Release tab control"`, `"Service recovering"`).
- **Audio/camera & mobile call ergonomics:** Added explicit `Mic muted` / `Mic active` stage pills on audio calls, `Camera off` / `Camera on` chips on local camera cards, single-column compact mobile video sizing (`max-height: 120px` on local preview at `<= 600px`), full-width mobile action controls, and sticky-friendly chat sizing (`max-height: 240px` on mobile).

---

## 3. Exact Files Changed in Step 1.37

| Category | File | Summary of Changes |
| :--- | :--- | :--- |
| **Stylesheet** | `frontend/src/styles.css` | CSS custom property tokens, removed dead `.shell`/`.main-grid` rules, unified `.matchmaking-btn-danger`, unified hero/workspace/nav/call/profile responsive styles. |
| **App Shell** | `frontend/src/App.jsx` | Discover-first disabled landing, 4-tab navigation, `#moderation` hash routing (hidden student nav entry), split hero, Escape/Tab/focus modal UX, campus email hint, 60s OTP resend timer. |
| **Profiles & Discovery** | `frontend/src/profile/profile-api.js` | Replaced `'gaming'` in `SUGGESTED_INTERESTS`; added `fetchPublicProfile` for `GET /api/profile/:profileId`. |
| | `frontend/src/profile/ProfileDiscoveryPanel.jsx` | Added `'privacy'` tab view, `"View profile"` detail dialog with `Escape`/focus restore, dirty discovery auto-refresh, hidden-profile banner, student-friendly storage banner. |
| **Call / Chat / Safety** | `frontend/src/matchmaking/CallPanel.jsx` | Humanized status badges, audio mute indicator, camera-off chip, plain privacy/network copy. |
| | `frontend/src/matchmaking/MatchmakingPanel.jsx` | Disabled-mode navigation helpers, scrubbed Phase 0/1 & ownership jargon, friendly recovery banners. |
| | `frontend/src/matchmaking/SafetyActions.jsx` | Plain recovery availability copy (`Service recovering — ...`). |
| **Test & Selector Alignment** | `frontend/tests/admin-moderation.test.js` | Updated `App.jsx` test for hidden student Moderation entry + `#moderation` hash loading & logout reset + mock hashchange support. |
| | `frontend/tests/cold-start-recovery.test.js` | Added `MiniSelectElement`/`MiniOptionElement`/`MiniTextAreaElement`, updated disabled UI assertions (`Discover` + `paused on server`), added Test 14 (Escape, focus return, domain hint, 60s resend countdown). |
| | `frontend/tests/matchmaking-safety.test.js` | Aligned recovery regex (`/recovering/i`) and matched privacy sentence (`/without separate enrollment verification/`). |
| | `frontend/tests/matchmaking-ui.test.js` | Aligned disabled copy, `Release tab control`, and `U9. Gate 4 regression` checks. |
| | `frontend/tests/profile-discovery.test.js` | Added tests verifying non-gaming tags, `Settings & Privacy` view, and `fetchPublicProfile` contract. |
| | `frontend/tests/webrtc-call.test.js` | Added assertions for `Incoming call`, `Mic muted`, `Camera off`, `Live`, and absence of `TURN relay`. |
| | `frontend/e2e/01-phase0-and-auth.spec.js` | Added `320px`/`375px`/`768px`/`1280px` overflow & `>=44px` CTA/nav touch checks, Escape/focus restore, domain hint, Resend state, Discover-first landing, Chats unavailable state, Moderation absence. |
| | `frontend/e2e/02-matchmaking.spec.js` | Updated button selector to `Release active tab control`. |
| | `backend/tests/integration/auth-flow.test.js` | Aligned lines 95 & 98 browser wait selectors (`paused on server`, `[data-profile-section='discover']`); zero backend logic modified. |
| | `backend/tests/gate4-remediation.test.js` | Aligned Task 2 (`B1b`) selector parity assertions with updated `auth-flow.test.js` and `App.jsx`. |
| **Report** | `docs/reviews/STEP1.37-P0-FRONTEND-UX-REMEDIATION.md` | This completion report. |

---

## 4. Before / After UX Comparison

| Journey Touchpoint | Before Step 1.37 | After Step 1.37 |
| :--- | :--- | :--- |
| **Signed-out Hero** | `#100e3a` purple image + fragile `top: 73.2%; left: 70.6%; width: 19%` CTA pill (`~10px` font on phones). | Unified dark slate-teal editorial grid, legible headlines, `/chatzy-symbol.svg` mark, framed `/chatzy-home.png`, `48px` `.hero-join` CTA down to `320px`. |
| **OTP Onboarding** | Missing domain hint prior to error; no Resend button on verify screen; no `Escape`/Tab containment. | Pre-submit institutional domain guidance (`#collegeEmailHint`), `"Resend code"` with live `60s` countdown, `Escape` close + focus return + Tab trap. |
| **Disabled Server Landing** | Every student hit `"College Match Discovery: phase 0 · disabled"` dead-end while working views sat hidden below fold. | Opens **Discover** automatically above fold with 4 clear tabs (**Discover**, **My Profile**, **Chats**, **Settings / Privacy**) and calm `"paused on server"` status strip. |
| **Admin Moderation Nav** | `"Moderation"` button shown to every student -> guaranteed `403` / `404` failure on click. | Hidden from student nav completely; operator access preserved cleanly via `#moderation` with full fail-closed server auth. |
| **Directory & Profiles** | `'gaming'` in suggested chips; student cards read-only dead-ends despite existing `GET /api/profile/:id` backend route. | Academic/campus chips (`research` replacing `gaming`), separate `My Profile` & `Settings & Privacy`, clickable `"View profile"` classmate detail modal, auto-refresh on save. |
| **Calls & Live Chat** | Raw `OUTGOING`/`CONNECTING`/`FAILED` badges + `STUN`/`TURN relay` footnotes + tall dual mobile video stack. | Student labels (`Ringing…`, `Connecting…`, `Live`, `Unavailable`), explicit `Mic muted`/`Camera off` badges, plain privacy note, compact mobile local video (`120px` max height). |

---

## 5. Responsive & Accessibility Verification

### 5.1 Responsive Width Verification (Verified in Headless Chromium Playwright E2E)
- **`320px` Mobile (`home-mobile-320.png`, `safety-320.png`, `01-phase0-and-auth.spec.js`, `04-browser-lifecycle.spec.js`):**
  - `documentElement.scrollWidth <= clientWidth` verified (`overflow: false`) on signed-out landing hero, signed-in workspace, and matched safety/chat workspace.
  - `.hero-join` full-width `>= 44px` height; `.workspace-nav` collapses cleanly into 1 column at `<= 360px` (`minNavHeight >= 44px`); local camera preview constrains cleanly without horizontal clipping or overlapping buttons (`overlaps: 0`).
- **`375px` Mobile:** Two-column nav wrap (`minNavHeight >= 44px`), single-column video grid (`max-height: 120px` local preview), zero horizontal overflow (`overflow: false`), `overlaps: 0`.
- **`768px` Tablet:** Single-column hero/workspace grid transition (`<= 860px`) with 2×2 `.workspace-nav` tab grid (`overflow: false`, `overlaps: 0`).
- **`1280px` Desktop:** Side-by-side editorial hero & dual-pane workspace sidebar (`320px` nav/account + `1fr` primary pane, `overflow: false`, `overlaps: 0`).

### 5.2 Accessibility & Contrast Verification
- **Keyboard & Focus Management:** Verified in E2E & mocked DOM tests: modal `#displayName` receives focus on open; `Escape` dismisses modal and restores focus to `.hero-join`; `Tab` cycles inside modal; `#verificationCode` focuses upon entering verify step; discovery `"View profile"` modal closes on `Escape` and restores focus to trigger card button; `SafetyActions` preserves native radio keyboard nav & `Escape` focus return (`04-browser-lifecycle.spec.js`).
- **Accessible Labels & Landmarks:** Verified semantic `<header>`, `<main>`, `<nav aria-label="Workspace sections">`, `<aside>`, `role="dialog" aria-modal="true"`, `aria-current="page"`, explicit form `label`/`aria-describedby` (`#collegeEmailHint`), and accessible button `aria-label`s across all controls.
- **Mathematically Verified WCAG Contrast Ratios (post-final `--danger-hover` edit):**
  - Primary CTA (`.primary-button`, `.hero-join`, `#071923` on `#6de3cf`): **`11.55:1`**
  - Primary text on card (`#edf3f9` on `#111c2e`): **`15.28:1`**
  - Secondary text on card (`#aec0d4` on `#111c2e`): **`9.18:1`**
  - Muted helper text on card (`#8ea5bc` on `#111c2e`): **`6.72:1`**
  - Danger button normal (`#ffffff` on `#b93846`): **`5.65:1`**
  - Danger button hover (`#ffffff` on `#9f2c39`): **`7.26:1`**
  - Status banners (error `10.79:1`, success `10.53:1`, warning `11.84:1`, info `11.58:1`): all exceed WCAG 2.1 AA (`4.5:1`).

---

## 6. Verification Results Observed After Final Edit

| Command | Scope | Result | Notes |
| :--- | :--- | :--- | :--- |
| `node -e "...ratio('#ffffff','#9f2c39')"` | Danger button normal/hover contrast | **`5.65:1` / `7.26:1`** | Exit `0`; both satisfy WCAG AA (`>= 4.5:1`). |
| `npm --prefix frontend test` | All `12` frontend unit/DOM/SSR/build suites (`frontend/tests/*.test.js`) | **`132` tests, `132` passed, `0` failed, `0` skipped** (`33.37s`, exit `0`) | Covers cold-start recovery (+ Test 14 modal/resend), Stage 2 URL/CSP Vite build, profiles, moderation, chat, safety cleanup, UI parity, and WebRTC lifecycle. |
| `npm --prefix frontend run test:e2e` | All `8` Playwright real-browser specs (`frontend/e2e/*.spec.js`) | **`56` passed, `0` failed, `0` skipped** (`3m27s`, exit `0`) | Verified Chromium & Chrome <-> Edge cross-browser RTP audio/video, `320/375/768/1280px` layouts, Escape/focus return, OTP auth, Discover-first disabled UX, safety concurrency, and session revocation. Note: `startRealBackend` in `01` `Config A` logs expected `API error: UNEXPECTED_ERROR` from mock pool lacking `student_profiles`, while UI catches cleanly without page errors (`consoleErrors = []`). |
| `npm --prefix backend test` | Complete backend offline & loopback suite (`backend/tests/*.test.js`) | **`930` tests, `930` passed, `0` failed, `0` skipped** (`35.36s`, exit `0`) | Confirms Gate 4 selector alignment in `gate4-remediation.test.js` & zero backend regressions. (Real TiDB integration specs stay env-gated/skipped as expected offline.) |
| `git diff --check` | Trailing whitespace & conflict markers | **Exit `0`** | Clean repository formatting (`LF/CRLF` git working-tree notices only). |

---

## 7. Remaining Blockers (Not Resolved by Frontend Changes)

1. **Pre-login Dynamic Domain List (Backend Contract Gap):** Backend `config.collegeDomains` is currently only exposed after login in `GET /api/profile`. Listing exact server-configured campus domains prior to sign-in requires a future read-only public endpoint (not invented in Step 1.37).
2. **Dynamic Admin Navigation Entry (Backend Contract Gap):** `/api/auth/me` (`backend/src/session.js`) returns `{ id, email, displayName, collegeDomain }` with no `isAdmin` boolean. Step 1.37 hides `"Moderation"` from standard navigation cleanly; automatically showing it to verified admins awaits a server-derived UI hint on `/api/auth/me`.
3. **Backend `SUGGESTED_INTERESTS` & Disabled-Mode Discovery Safety:** `backend/src/profile-service.js` still lists `'gaming'` in server constants (frontend filters it out safely), and `runtime.js` sets `includeBlocksFilter: false` when `MATCHMAKING_ENABLED=false` because block filtering currently relies on enabled matchmaking tables.
4. **Directory Direct Invites / Async DMs (Backend Architecture):** Peer discovery remains view-only (`GET /api/profile/:profileId`); direct student invites or asynchronous messaging require new schema, admission budgeting, and abuse controls.
5. **External Staging Infrastructure (`Step 1.23Q`, `Step 1.35`):** Live `003_student_profiles.sql` database migration, Resend custom-domain `.edu` delivery, non-sleeping single-instance always-on host (`MATCHMAKING_ENABLED=false` remains required on free sleeping platforms), TURN relay for strict campus NATs, and real-device Firefox/Android/iOS testing remain pending external setup.

---

## 8. Recommended Next Step

- **Option A (Product Continuity — P1 Interactive Polish):** Wire client-side route synchronization (`/discover`, `/profile`, `/chats`, `/privacy`), a collapsible PiP call preview / sticky mobile composer inside live `MATCHED` chats, and optional **Settings / Privacy** enhancements cleanly without touching backend architecture.
- **Option B (Backend Enablers — Targeted PR):** Add minimal read-only `GET /api/auth/domains` (non-sensitive domain allowlist hint) and a non-authoritative `isAdmin` UI visibility boolean on `GET /api/auth/me` while preserving fail-closed server enforcement and removing `'gaming'` from backend `SUGGESTED_INTERESTS`.
