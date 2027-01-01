# Step 1.36 — chatZy Core Product Experience Audit and UI Development Plan

- **Date:** 2026-12-25
- **Branch:** `feature/phase1-step1.6`
- **Audit Scope:** Read-only core product, UX/UI, responsive design, accessibility, error-state, and API-readiness audit of the current chatZy web platform (`frontend/` + supporting `backend/src/` contracts)
- **Deliverable:** `docs/reviews/STEP1.36-CORE-PRODUCT-EXPERIENCE-AUDIT.md` (zero source, style, config, migration, or `.env` modifications)
- **Executive Decision:** **`STEP1.36_AUDIT_PASS_WITH_BLOCKERS`**
- **Recommended Next Step:** **Step 1.37 — P0 Frontend UX, Visual Unification & Navigation Remediation (Offline-First, Paired with Test-Selector Alignment)**

---

## Executive Summary

chatZy already possesses unusually strong **engineering foundations** for an early-stage student communication app: college-domain OTP signup, session revocation fencing, cold-start GET retries and non-replayed POST safety, additive profile completion and campus directory privacy controls, strict ephemeral 1:1 text messaging, fail-closed moderation workflows, and locally verified 1:1 WebRTC audio/video calling (`131/131` frontend unit/UI tests passing in this audit session; zero source changes).

However, inspecting the actual user experience reveals a stark contrast between **engineering completeness** and **student usability**:
1. **Fragmented visual and brand identity:** Signed-out visitors encounter a purple/cyan raster promotional graphic (`chatzy-home.png`) with an overlaid percentage-positioned CTA pill (`.hero-join`) that shrinks uncomfortably on mobile screens (`~10px` font), then jump into a starkly different dark slate-teal workspace (`#080e1b` / `#73e4d0`) filled with developer milestone phrasing (`"Verified campuses · Phase 1"`, `"phase 0 · disabled"`, `"prototype"`, `"RECOVERING"`, `"IDLE"`, `"STUN"`/`"TURN"`).
2. **Upside-down post-login information hierarchy:** With `MATCHMAKING_ENABLED=false` (the default safe deployment mode in `backend/src/config.js`), every signed-in student lands directly on an inoperable `"College Match Discovery"` dead-end explaining that Phase 1 matchmaking is turned off, while the two features that **actually work** (`Profile & privacy` and `Explore campuses`) are tucked into sidebar quick links that mount **below** the fold without automatic focus or scroll.
3. **Un-gated admin entry & dead-end directory cards:** Every signed-in student sees a `"Moderation"` button in the main account sidebar that triggers guaranteed `403` (`"Administrator access required"`) or `404` (`"Moderation endpoint unavailable"`) errors because `/api/auth/me` carries no role flag and moderation routes unmount when matchmaking is off. Meanwhile, `Explore campuses` displays student cards with zero profile-detail drawer (even though `GET /api/profile/:profileId` already exists on the backend) and no way to initiate a study/peer conversation outside the random queue.

Fixing the P0/P1 frontend experience does **not** require rewriting backend security, protocol reducers, or WebRTC state machines—most core friction lives cleanly inside `App.jsx`, `styles.css`, copy/state mapping layers, and layout hierarchy, though several test assertions (`U9. Gate 4 regression`, `auth-flow.test.js`, `profile-discovery.test.js`, and E2E specs) intentionally pin current DOM selectors and text strings and must be updated atomically alongside UI refactoring. Live end-to-end social flows remain externally blocked until staging infrastructure (`003_student_profiles` migration, email delivery, always-on single-instance hosting, and TURN relay) is provisioned.

---

## 1. Current Frontend Architecture & Component Inventory

chatZy's frontend is a single-page React 18 application (`react ^18.3.1`, `react-dom`, `socket.io-client ^4.8.1` in `frontend/package.json`) built with Vite (`frontend/vite.config.js`), plain CSS (`frontend/src/styles.css`, 1,341 lines), zero client-side routing libraries, zero icon libraries, and zero third-party UI component kits.

### 1.1 Source Module Inventory (`frontend/src/` — 19 files across root + 3 feature directories)

| Layer / Directory | File | Primary Responsibility | Architectural Coupling / Notable Observations |
| :--- | :--- | :--- | :--- |
| **App Shell & Entry** | `frontend/src/main.jsx` | Mounts `<React.StrictMode><App /></React.StrictMode>` into root DOM | Zero router (`BrowserRouter` / hash routes absent). |
| | `frontend/src/App.jsx` (617 lines) | Hero landing, OTP auth modal, session check/logout, top workspace layout, quick-link toggles | Owns hero CTA overlay, modal auth dialog, account card sidebar, unconditional `"Moderation"` button, and conditional mounting of Profile/Moderation below `.matchmaking-grid`. |
| | `frontend/src/styles.css` (1,341 lines) | Global dark styles, Google Fonts (`DM Sans`, `Manrope`), layout grids, forms, call stage | Contains dead legacy landing rules (`.shell`, `.main-grid`), hard-coded surface hex variance, and duplicate `.matchmaking-btn-danger` overrides (`#d85a68` vs `#912f38`). |
| **Build & Resilience** | `frontend/src/cold-start.js` (250 lines) | Bounded GET retry backoff, HTML wake handling, single-flight coordinator, strict 1-shot POST safety | Strong reliability asset; prevents silent logout on sleeping-origin HTML wakes. |
| | `frontend/src/build-config.js` (87 lines) | Validates `VITE_API_URL`, renders Cloudflare Pages `_headers` with strict CSP + `connect-src` | Enforces `camera=(self), microphone=(self), geolocation=()` alongside `frontend/public/_headers`. |
| | `frontend/src/prod-origin.js` | Enforces strict HTTPS origin validation for production bundle safety | Throws fail-closed on missing or localhost origins in `vite build`. |
| **Matchmaking, Chat & Calling (`src/matchmaking/`)** | `useMatchmaking.js` (216 lines) | React hook binding auth identity to single `createMatchmakingController` + media stream refs | Exposes health, match state, text messages, safety actions, and `call` state/controls. |
| | `controller.js` | Stateful Socket.IO + HTTP health/logout lifecycle manager, 10s ACK timers, `callManager` wiring | Strictly fences generations, epochs, secondary tabs, and cold-start `/api/ready` health checks. |
| | `protocol.js` | Client/server event schemas, `normalizeChatText` (`MAX_CHAT_TEXT_LENGTH = 400`), 37 ACK definitions | Enforces `USER` privacy boundaries (`Matched` partner label, zero IDs leaked). |
| | `state.js` | Pure deterministic reducer tracking `OFFLINE`/`IDLE`/`QUEUED`/`MATCHING`/`MATCHED`, 24h safety window, ephemeral chat log | Cleanly wipes text chat on skip/leave/disconnect/logout. |
| | `MatchmakingPanel.jsx` (896 lines) | Descriptor derivation + full search/matched workspace + ephemeral live chat UI | Couples status/error strings with internal terminology (`phase 0`, `Phase 1`, `RECOVERING`, `DRAINING`); mixes call, chat, and safety vertically. |
| | `CallPanel.jsx` (281 lines) | Call initiation, incoming ring banner, active dual-video stage, mute/camera/hangup controls | Displays raw FSM tags (`IDLE`/`OUTGOING`/`CONNECTING`/`FAILED`) and technical transport footnotes (`STUN`/`TURN`). |
| | `webrtc-call.js` (1,034 lines) | `RTCPeerConnection` lifecycle, `getUserMedia` permission epoch fencing, STUN `srflx` ICE slot reservation, track teardown | Well-hardened per Steps 1.27–1.34; STUN-only default (`stun:stun.l.google.com:19302`). |
| | `call-protocol.js` | Call FSM constants (`IDLE`..`FAILED`), SDP/ICE caps, sanitized error mapping | Clean separation of protocol validation from DOM rendering. |
| | `SafetyActions.jsx` (652 lines) | User-facing `Block partner` & 7-category `Report partner` controls + 24h post-match window + inline confirm | Well-designed 2-step confirmation + `Escape` focus return; leaks minor recovery jargon (`"Pending operation ID"`). |
| **Profiles & Discovery (`src/profile/`)** | `profile-api.js` (243 lines) | Validation (`validateProfileDraft`, `normalizeInterestTag`), cold-start GET retries, single-attempt `PUT` save | Covers `GET`/`PUT /api/profile` & `GET /api/profile/discover`; **`GET /api/profile/:profileId` is unused on client**. |
| | `ProfileDiscoveryPanel.jsx` (762 lines) | Own profile & privacy editor + participating-college / tag / keyword discovery grid | Mounts below matchmaking fold only on click; discovery cards have filter-tag clicks only (no card detail view or connect CTA). |
| **Admin Moderation (`src/safety/`)** | `admin-api.js` (150 lines) | UUIDv4 `operationId`, cursor list builder, `fetchAdminReports`, `submitAdminReview` | Correctly avoids auto-retried `POST` mutations and fails closed on `401/403/404`. |
| | `AdminModerationPanel.jsx` (840 lines) | Fail-closed report queue, cursor pagination (`10`/`25`), detail pane, confirmed review/suspend/dismiss actions | Technically thorough for operators, but exposed via nav button to all non-admin students. |

### 1.2 Public Assets & Test Suites

- **Public assets (`frontend/public/`):** `chatzy-home.png` (full-bleed hero artwork containing baked text and CTA target area), `chatzy-symbol.svg` (currently unused inside workspace headers/navbar), and `_headers`.
- **Unit & component tests (`frontend/tests/` — 12 files, `131` test cases):** `admin-moderation.test.js`, `cold-start-recovery.test.js`, `hosting-stage2.test.js`, `matchmaking-chat.test.js`, `matchmaking-concurrent-cleanup.test.js`, `matchmaking-controller.test.js`, `matchmaking-safety.test.js`, `matchmaking-state-corrections.test.js`, `matchmaking-state.test.js`, `matchmaking-ui.test.js`, `profile-discovery.test.js`, `webrtc-call.test.js`.
- **End-to-end specs (`frontend/e2e/` — 8 specs + `helpers/`):** `01-phase0-and-auth.spec.js` through `08-webrtc-cross-browser.spec.js`.

---

## 2. Current User Journey & Navigation Map

```mermaid
flowchart TD
    A["Visitor loads / (anonymous)"] --> B["Hero raster art /chatzy-home.png + tiny overlaid .hero-join pill"]
    B -->|Click Start chatting| C["Auth Dialog step=email (#displayName, #collegeEmail, 18+ checkbox)"]
    C -->|"POST /api/auth/request-otp (Wait/wake error possible; no domain list)"| D["Auth Dialog step=verify (#verificationCode, no Resend CTA)"]
    D -->|"POST /api/auth/verify-otp"| E["Signed-in Workspace (.matchmaking-shell)"]

    E --> F["Sidebar Card (.matchmaking-account-card): status badge, Profile & privacy, Explore campuses, Moderation (ALL users!), Sign out"]
    E --> G["Primary Focus Top Card: MatchmakingPanel"]

    G -->|"MATCHMAKING_ENABLED=false (default)"| G1["Dead-end Card: 'phase 0 · disabled' notice + capability explainer"]
    G -->|"MATCHMAKING_ENABLED=true & IDLE"| G2["Start searching / Release idle session"]
    G2 -->|"match:found"| G3["Stacked Match Card: Partner Header -> Notice -> CallPanel -> 300px Chat -> Skip/Leave -> SafetyActions"]

    F -->|"Click toggles React state profileSection (below fold!)"| H["Profile & privacy OR Explore campuses OR AdminModeration (403/404 for students) renders BELOW .matchmaking-grid"]
```

### Key Journey Friction Observations
- **No URL-driven routing or deep linking:** Navigating between matchmaking, profile editing, campus discovery, and moderation uses transient React component state (`profileSection` in `App.jsx`). Refreshing the page resets the student back to the top matchmaking card.
- **No mobile-first primary navigation bar:** Desktop uses a two-column `.matchmaking-grid` (`account-card` sidebar on the left, `MatchmakingPanel` on the right), while `ProfileDiscoveryPanel` / `AdminModerationPanel` render sequentially **below** `.matchmaking-grid`. On viewports `<= 820px`, clicking `"Explore campuses"` or `"Profile & privacy"` renders content off-screen below the tall matchmaking card with no automatic scroll or focus handoff.
- **Feature priority inversion when matchmaking is disabled:** In current Phase 0 / staging defaults (`MATCHMAKING_ENABLED=false`), a student signs in cleanly only to be greeted by a locked/disabled matchmaking panel above the fold while their working directory and profile setup stay hidden underneath.

---

## 3. Audit Findings Across the 8 Core Product Areas

### Area 1: Student Onboarding
- **Hero CTA responsiveness flaw (`frontend/src/styles.css` lines 55–74):** `.hero-join` overlays the raster image `/chatzy-home.png` using exact coordinates (`top: 73.2%; left: 70.6%; width: 19%; height: 8%`) and `font: 800 clamp(10px, 1.15vw, 18px)`. On a 360px smartphone, `19%` width (`~68px`) and `8%` of scaled image height drop well below modern 44px minimum touch height (`~16-24px`), with `10px` text barely legible and `.hero-caption` appearing only below `700px`. Furthermore, relying on baked image typography for value proposition hurts accessibility, localization, and screen readers.
- **Zero pre-login campus guidance:** Students must guess which college email domains are eligible because `ALLOWED_COLLEGE_DOMAINS` (`config.js`) is only surfaced inside `/api/profile` *after* login. Submitting an unsupported college domain shows an error only after attempting OTP request.
- **Missing OTP resend UX & countdown (`App.jsx` verify step):** `backend/src/auth-routes.js` explicitly supports resends with a 60-second cooldown and a 5-requests/15-minute ceiling, yet the `'verify'` modal view offers only `#verificationCode`, `"Verify & continue"`, and `"← Change email"`. Students whose email arrives slowly or needs a retry must step backward and re-enter details cleanly or reload.
- **Auth modal accessibility gap:** The dialog markup (`role="dialog"`) renders close `×` controls and handles cold-start `"waking"` feedback well, but `App.jsx` lacks documented `Escape`-to-close keyboard handling and dialog focus-trapping/focus-restoration ergonomics inside `.auth-overlay`.

### Area 2: Student Profiles
- **Functional baseline is strong, presentation is utilitarian:** `ProfileDiscoveryPanel.jsx` supports `displayName`, `department`, `graduationYear` (`2020–2035`), `bio` (`280` chars), `interests` (max `6`), `visibility` (`hidden` default, `same_college`, `all_colleges`), `showGraduationYear`, and a 5-field completion meter (`profile-api.js`). Privacy redaction strictly omits `email` from public payloads (`projectPublicProfile` in `backend/src/profile-service.js`).
- **Positioning leak in suggested interests (`ProfileDiscoveryPanel.jsx` lines 9–18):** `SUGGESTED_INTERESTS` defaults to `['coding', 'ai', 'design', 'music', 'photography', 'gaming', 'startups', 'sports']`. Including `'gaming'` reinforces casual-gaming cues rather than campus clubs/academics (e.g., `research`, `robotics`, `entrepreneurship`, `debate`, `finance`, `volunteering`, `literature`, `study groups`).
- **Lack of visual identity:** Profiles are text-only cards without deterministic monogram/campus-crest avatars, graduation-year chips, or clean "looking for study partners / campus conversations / project collaborators" framing.
- **Missing migration awareness UX:** When database migration `003_student_profiles.sql` has not yet been applied (`schemaReady === false`), `/api/profile` returns a read-only fallback and `PUT /api/profile` fails closed with `503`. The banner currently explains this cleanly in engineering terms rather than presenting a smooth unavailable/maintenance message.
- **Discovery list staleness on visibility opt-in:** `ProfileDiscoveryPanel.jsx` guards initial auto-loading with `status === 'idle'` (`line 665`). If a student visits `Explore campuses`, then edits their own profile from `hidden` to `all_colleges`, switching back to `Explore campuses` does not auto-refresh directory results unless clicked manually.

### Area 3: Discovery and Matchmaking
- **Discovery cards are read-only dead-ends:** Clicking an interest pill inside a discovery card filters the directory by that tag, which is neat, **but clicking the student card itself does nothing**. Backend `GET /api/profile/:profileId` (`backend/src/profile-routes.js`) is already implemented and enforces visibility/session rules, yet the frontend never opens a detail modal/drawer. More fundamentally, chatZy has **no direct peer-request, wave, study-buddy invite, or async DM API**, so discovery cannot lead directly into a conversation.
- **Mismatch between discovery and random queue:** Live 1:1 matching (`MatchmakingPanel.jsx`) pairs users exclusively from a single global pool without college-only or shared-interest filters. Discovery and matchmaking feel like two unrelated apps bolted onto the same page.
- **Disabled-mode safety asymmetry (`backend/src/matchmaking/runtime.js` line 585):** When `MATCHMAKING_ENABLED=false`, `/api/profile` mounts with `includeBlocksFilter: false` because `user_blocks` safety filtering is tied to enabled matchmaking mode. Users in Phase 0 cannot block someone in directory browsing.
- **Inaccessible queue jargon during enabled & disabled states:** Matchmaking copy talks about `"Phase 0 sign-in/session features remain available while Phase 1 matchmaking stays disabled in configuration"`, `"Matchmaking availability is RECOVERING"`, `"Matchmaking availability is DRAINING"`, `"Release idle session ownership"`, and `"Matchmaking connection: phase 0 · disabled"`. Students should see clear, warm campus status wording instead of server operational state enums.

### Area 4: Real-Time Text Chat
- **Protocol & privacy hygiene are exemplary:** Ephemeral Socket.IO `chat:send`/`chat:message` (max `400` chars, `\n` normalized, zero persisted DB rows, strictly `'self' | 'partner'` labels, uncertain message timeout retry) works smoothly and wipes on exit (`Step 1.24`).
- **Mobile ergonomics suffer from nested layout depth:** Inside `MATCHED` state, `.matchmaking-chat` (`max-height: 300px`) is sandwiched inside `.matchmaking-card` below partner status banners and the entire `<CallPanel />` stage (including two 16:9 videos on video calls). On a 360×640 phone screen, students must scroll far past controls to read messages and reach the composer or `SafetyActions` below.
- **Conversational affordances missing:** Beyond functional send/retry, there are no subtle conversation starters ("Ask about their major, clubs, or campus events"), no jump-to-latest pill if scrolled up, no typing indicator, and no clear visual timestamp/bubble grouping distinguishing consecutive messages cleanly on narrow screens.

### Area 5: Audio and Video Calls
- **Hard-engineered UI copy leaks internal protocol vocabulary (`CallPanel.jsx`):**
  - Displays raw enum badges: `IDLE`, `OUTGOING`, `INCOMING`, `CONNECTING`, `CONNECTED`, `ENDING`, `ENDED`, `FAILED`. Students should see `"Ringing…"`, `"Connecting audio…"`, `"Live"`, `"Call ended"`, or clear retry guidance—not `OUTGOING` or `ENDING`.
  - Exposes transport implementation trivia in body text (`"Uses direct STUN peer-to-peer transport without server media persistence... TURN relay"` at `CallPanel.jsx` lines 213–215). A plain-language privacy note (`"Calls are peer-to-peer and never recorded or stored"`) belongs here instead.
- **Mobile video & audio stage layout gaps:**
  - Dual `16/9` stacked/grid `<video>` tiles occupy massive vertical space on phones before reaching text chat; there is no floating/corner picture-in-picture self-view or option to minimize the call strip while chatting.
  - During audio-only calls where local `<video>` preview isn't rendered, mic muted status relies solely on toggle button label/pressed state rather than an unmistakable status indicator inside the active call card.
  - `INCOMING` call banners live inline inside `<CallPanel />` rather than rising visually to top priority if a student happens to be scrolled down in text chat.
- **Real-world device & network gaps (`Step 1.35` blocker impact):** Current calling uses `stun:stun.l.google.com:19302` only (no TURN relay for strict campus Wi-Fi/symmetric NAT/carrier CGNAT) and lacks pre-call browser capability messaging or verified support for **Firefox, Android Chrome, and iOS Safari**.

### Area 6: Notifications, Moderation, and Safety
- **Critical Navigation & Authorization UX Defect (`App.jsx` line 542):** Every signed-in student receives a `"Moderation"` button directly inside the left account sidebar card, regardless of whether they are an administrator. When any normal student clicks it, the frontend calls `GET /api/admin/safety/reports` and presents an error banner (`403` `"Administrator access required"` or `404` `"Moderation endpoint unavailable"` when matchmaking is disabled). Admin workflows should never occupy primary student navigation.
- **User safety controls (`SafetyActions.jsx`) are strong with minor polish needed:** 2-step inline confirmations, `Escape` key focus restoration, 24-hour post-match reporting window, and 7 fixed categories prevent rash reporting and protect against cross-user ID leaks. Minor technical phrasing (`"Pending operation ID"`, `"Uncertain safety write..."`) can be softened into plain user guidance (`"Connection was interrupted while sending your report—tap Retry to confirm without duplicating it"`).
- **No unified notification toast/banner pattern:** Network recovery alerts, cooldown notices, incoming calls, profile save confirmations, and uncertain write banners use different local alert boxes with varying contrast and placement across components.

### Area 7: Visual Design System
- **Visual identity schism:**
  - **Signed-out hero:** Deep violet `#100e3a` purple/blue-glow artwork aesthetic (`chatzy-home.png`) + gradient pill CTA.
  - **Signed-in app:** Cool dark midnight slate `#080e1b`, translucent card `#131e30ee`, cyan-mint `#73e4d0` / `#6de3cf` (`styles.css`). There is no cohesive design language linking the front door to the campus workspace.
- **CSS technical debt inside `frontend/src/styles.css`:**
  - Dead unused selectors `.shell` and `.main-grid` remain at `lines 8–52` from an earlier design iteration.
  - **Conflicting duplicate rules:** `.matchmaking-btn-danger` is defined twice with completely different fills (`#d85a68` at `line 576` vs `#912f38` at `line 974`), causing cascade-order color inconsistency between destructive buttons.
  - Hard-coded surface variations (`#0b1626`, `#08111d`, `#0a1422`, multiple border opacities) appear across components without CSS custom property tokens (`--surface-card`, `--accent-primary`, `--danger-bg`, `--radius-*`, `--space-*`).
  - Unused SVG mark: `frontend/public/chatzy-symbol.svg` exists in assets yet is not rendered as a crisp vector wordmark/header emblem inside the app bar.
- **Typography & hierarchy:** `Manrope` and `DM Sans` are solid choices, cleanly loaded via Google Fonts (`styles.css` + `_headers`), but card headers use repetitive technical micro-labels instead of calm hierarchy (campus badge, peer count/interest chips, clean spacing).

### Area 8: Responsive Design & Accessibility
- **Touch targets on small viewports:** Percentage-based hero button (`19%` width, `8%` height on scaled `chatzy-home.png`) fails mobile ergonomics (<44px height) on `<500px` screens.
- **Dialog focus management:** `.auth-overlay` dialog does not implement full keyboard focus trapping (`Tab`/`Shift+Tab` containment) or `Escape` dismissal in `App.jsx`, whereas `SafetyActions.jsx` properly restores focus on `Escape`.
- **Single-page deep-link & focus management:** Toggling `Profile & privacy` or `Explore campuses` does not move keyboard focus or scroll smoothly to the newly mounted panel on narrow screens (`<=820px`, covered by breakpoints at `styles.css` `401–414`, `580–583`, `968–970`, `1190–1194`).
- **Missing landmark structure & mobile layout compression:** Active match calls + text chat stack to >2–3 mobile screen heights without sticky controls or collapsible media regions.
- **No reduced-motion guards or system visual tokens:** Subtle transitions should respect `@media (prefers-reduced-motion: reduce)`.

---

## 4. Screens and Components Needing Improvement

| Screen / Component | Severity | Primary UX / UI Deficiencies |
| :--- | :---: | :--- |
| **Landing / Hero View (`App.jsx`, `styles.css`)** | **P0** | Percentage-pinned `.hero-join` shrinks below touch target size on mobile; raster `chatzy-home.png` clashes `#100e3a` purple with workspace `#080e1b`; lacks HTML/CSS campus value proposition and accessible landmarks. |
| **OTP Auth Modal (`App.jsx`)** | **P0** | No visible campus allowlist hint before submit; missing `Resend code` + `60s` countdown UI in `verify` step; missing `Escape` close + keyboard focus trap; close `×` crowds small mobile dialogs. |
| **Signed-In Workspace Shell (`App.jsx`)** | **P0** | Dead `Phase 0` matchmaking card dominates top fold when disabled; working `Profile` & `Explore campuses` tools hide behind sidebar toggles and append below fold; `"Moderation"` exposed to non-admin students; zero URL/hash routing. |
| **Matchmaking Queue Panel (`MatchmakingPanel.jsx`)** | **P0 / P1** | Exposes engineering enums (`phase 0`, `RECOVERING`, `DRAINING`, `IDLE`, `Release idle session ownership`); weak transition/onboarding guidance when waiting cleanly or when disabled. |
| **Student Profile & Privacy (`ProfileDiscoveryPanel.jsx`)** | **P1** | `SUGGESTED_INTERESTS` includes `'gaming'`; lacks monogram avatar/campus card preview; `schemaReady=false` copy leaks migration jargon; discovery stays stale right after changing own `visibility`. |
| **Campus Directory (`ProfileDiscoveryPanel.jsx`)** | **P1** | Student cards have no click-through profile detail modal despite existing `GET /api/profile/:profileId` endpoint; no direct connect/invite CTA (backend blocked); disabled-mode lacks `user_blocks` filtering. |
| **Live Chat + Match View (`MatchmakingPanel.jsx`)** | **P1** | Deep vertical scroll stack on mobile phones when paired with dual video feeds; 300px static chat height doesn't adapt smoothly to mobile viewport; missing campus icebreaker prompts & sticky composer ergonomics. |
| **WebRTC Call Stage (`CallPanel.jsx`)** | **P1** | Exposes FSM names (`OUTGOING`, `CONNECTING`, `ENDED`, `FAILED`) and protocol footnotes (`STUN`, `TURN relay`); missing local PiP collapse on mobile video calls and prominent audio-call mute badge; STUN-only blocks strict NATs. |
| **Admin Moderation UI (`AdminModerationPanel.jsx`, `App.jsx`)** | **P1** | Operator console itself is functional and safe, but surfacing `"Moderation"` in main student nav causes false-error `403`/`404` UX for normal users. |
| **Design Tokens & Styles (`styles.css`)** | **P0 / P1** | Duplicate `.matchmaking-btn-danger` classes (`#d85a68` vs `#912f38`); dead `.shell`/`.main-grid` blocks; no CSS variable design system (`--surface-*`, `--accent-*`, `--space-*`). |

---

## 5. Accessibility & Responsive-Design Findings (Plus Test-Coupling Guardrails)

### 5.1 Accessibility Gaps
1. **Touch target compliance:** `.hero-join` at mobile widths (`<=500px`) falls below WCAG 2.5.8 / mobile 44×44px target ergonomics.
2. **Modal keyboard accessibility:** `App.jsx` auth dialog lacks documented `Escape` dismissal, background inertness/focus containment, and predictable focus return to the trigger button on close.
3. **Dynamic region focus management:** Selecting `"Profile & privacy"` or `"Explore campuses"` renders a new section below `.matchmaking-grid` without focusing its heading (`tabIndex={-1}` focus handoff) or scrolling it into view cleanly for screen-reader and mobile users.
4. **Inconsistent status announcements & technical jargon:** Raw strings like `phase 0 · disabled` or `RECOVERING` fail plain-language comprehension without context. Note that `MatchmakingPanel.jsx` deliberately avoids `aria-live` spam on rapid countdown ticks (tested in `U4 & U5` — preserve that discipline!).

### 5.2 Critical Automated Test Coupling Guardrails
Inspection of `frontend/tests/matchmaking-ui.test.js` (`U9. Gate 4 regression`, lines 699–729), `frontend/tests/profile-discovery.test.js` (lines 250–252), and `backend/tests/helpers/browser.js` reveals **strict coupling between existing regression tests and current DOM selectors / phrasing**:
- **Pinned selectors in `U9. Gate 4 regression` (`matchmaking-ui.test.js`) + `backend/tests/integration/auth-flow.test.js` + `helpers/browser.js`:**
  - `.hero-join`, `#displayName`, `#collegeEmail`, `#verificationCode`
  - `.matchmaking-account-card`, `.matchmaking-account-card h2`, `.matchmaking-account-card .matchmaking-signout-btn`, `.socket-row`
  - Exact text matches: `You're connected.`, `: phase 0 · disabled`, `Start chatting`, `data-screen={descriptor.screen}`, `dataset.screen === "disabled"`.
- **Banned-string assertions:** `profile-discovery.test.js` asserts `/Start chatting/` present and forbids `/verified student|verified 18\+/i`; `webrtc-call.test.js` & `matchmaking-ui.test.js` enforce banned-phrase rules cleanly.
- **Implication for Step 1.37+:** Any UI refactoring that changes `.hero-join`, `.matchmaking-account-card`, `You're connected.`, or `phase 0 · disabled` text/selectors **MUST update those coupled test assertions atomically in the same implementation step** (keeping all backend safety invariants intact) or preserve compatible semantic `data-*`/class hooks where integration scripts expect them.

---

## 6. Missing UI States & Error Handling

| Flow | Missing State / Gap | Current Observed Behavior | Recommended Behavior |
| :--- | :--- | :--- | :--- |
| **Onboarding (Step 1: Email)** | College allowlist visibility | No hint of supported campus suffixes prior to POST | Show clean supported-campus guidance (or domain hint badge once public/config endpoint exists) + friendly validation errors. |
| **Onboarding (Step 2: OTP Verify)** | Resend code + 60s cooldown | Only `"← Change email"` exists; backend 60s resend cooldown & 5/15m ceiling uncommunicated | Add explicit `"Resend code"` button with live `60s` countdown timer and rate-limit clarity mapped cleanly to `POST /api/auth/request-otp`. |
| **Matchmaking Disabled (`MATCHMAKING_ENABLED=false`)** | Constructive workspace empty state | Shows `phase 0 · disabled` warning card above the fold | Elevate `Explore campuses` & `Profile & privacy` as default active workspace tabs; frame live matching as `"Live campus pairing opens soon — customize your profile and browse verified peers meanwhile"`. |
| **Directory Discovery** | Student profile detail view | Cards only filter by `#interest` click; `GET /api/profile/:profileId` is unused | Click card/button to open a clean Campus Profile Drawer displaying full bio, department, class year, college domain, and shared interests (still zero email exposure). |
| **Directory Discovery** | Own-profile -> Directory refresh | Switching from profile edit (`hidden` -> `all_colleges`) keeps stale idle/cached directory list | Trigger directory refresh cleanly when own profile visibility/fields save successfully. |
| **WebRTC Pre-Call & Audio-Only** | Browser capability check & mute indicator | Errors only appear on call click/fail (`CallPanel`); audio-only calls omit stage mute pill | Display unobtrusive mic/camera readiness status banner on `FAILED`/`PermissionDenied`; show prominent mic-muted pill inside audio stage header. |
| **Admin Moderation** | Non-admin route hiding | Every user sees `"Moderation"` button and hits `403`/`404` | Hide `"Moderation"` from standard student sidebar; mount admin console cleanly at dedicated path/hash (`#moderation`) or gate on `/api/auth/me` role flag. |
| **Cold-Start / Server Waking** | Branded warm wake experience | `cold-start.js` tracks `"waking"` state cleanly, but text uses raw technical labels | Keep bounded retry behavior intact; render calm student-facing progress (`"Starting campus workspace… usually takes a few seconds"`). |

---

## 7. Backend / API Dependencies & External Blockers

A clear boundary separates what frontend UI engineering can solve immediately versus what depends on backend contract extensions or external cloud provisioning:

### 7.1 Zero Backend Changes Needed (Already Ready in Code)
- **Full Profile & Directory Read/Write:** `GET /api/profile`, `PUT /api/profile`, `GET /api/profile/discover`, and **`GET /api/profile/:profileId`** already run in **both** disabled and enabled backend modes (`backend/src/profile-routes.js`, `matchmaking/runtime.js:581,1024`).
- **OTP Resend Backend Logic:** `POST /api/auth/request-otp` already handles duplicate/resend requests with `60s` cooldown and rate limiting (`auth-routes.js:24-70`).
- **Ephemeral Text Chat & WebRTC Signaling Contracts:** Fully implemented and locally verified when `MATCHMAKING_ENABLED=true`.

### 7.2 Future Additive Backend Dependencies (Out of Scope for Pure Frontend P0/P1)
| Requested Capability | Current Backend Reality | Required Backend Work (Later Step) |
| :--- | :--- | :--- |
| **Pre-login college domain dropdown / hint list** | `ALLOWED_COLLEGE_DOMAINS` (`config.js`) is only returned inside authenticated `GET /api/profile` (`participatingColleges`) | Small read-only public endpoint (e.g., `GET /api/auth/domains` or `/api/health` config extension) returning non-sensitive domain list. |
| **Clean role-gated `"Moderation"` button in navbar** | `inspectSession()` (`backend/src/session.js:84-86`) returns `{ id, email, displayName, collegeDomain }` with **no** `role` or `isAdmin` boolean; `/api/admin/safety/*` is unmounted in `disabled` mode | Add non-authoritative UI visibility hint `isAdmin: boolean` to `/api/auth/me` (server still enforces `SAFETY_ADMIN_USER_IDS` authoritatively on `/api/admin/*`). |
| **Direct peer invites / study-buddy DMs from Directory** | Zero DB schema or API routes for direct messaging, friend requests, or targeted user invites; matchmaking is strictly random 1:1 queue (`MatchState`) | Major future feature milestone requiring new DB tables (`friendships`/`invites`), spam/block controls, notifications, and admission budgeting. |
| **Discovery block filtering in Phase 0 (`disabled`)** | `matchmaking/runtime.js:585` sets `includeBlocksFilter: false` when `MATCHMAKING_ENABLED=false` | Allow `user_blocks` read/write in disabled mode if `002_matchmaking_safety.sql` exists on staged DB. |
| **Interest- or campus-scoped live matching** | Matchmaker maintains one global verified pool | Extend matching queue partitioning in `MatchmakingEngine` (`matchmaking/engine.js`) carefully without breaking pair fairness or cooldowns. |

### 7.3 Live Infrastructure Blockers (Inherited from `Step 1.23Q`, `Step 1.25`, `Step 1.35`)
1. **Unapplied database migration `003_student_profiles.sql`:** Without executing `003` on a live staging TiDB instance, `/api/profile` runs in `schemaReady: false` fallback and returns `503` on saves/discovery.
2. **External transactional email delivery & domain DNS:** Resend verification + owned custom domain (`same-site` `app.` / `api.`) remain unprovisioned (`Step 1.23Q`), blocking live `.edu` student OTP delivery.
3. **Process-local always-on single backend host:** `MATCHMAKING_ENABLED=false` remains mandatory on sleeping/overlapping free hosts (like Render Free) because queues, rooms, and calls live strictly in process memory (`Step 1.23B–1.35`).
4. **TURN relay & multi-browser/mobile coverage:** Public STUN fails across strict campus Wi-Fi symmetric NATs; Firefox, Android Chrome, and iOS Safari remain untested (`Step 1.35`).

---

## 8. Prioritized UI/UX Implementation Roadmap (`P0`, `P1`, `P2`)

### Phase P0 — Immediate High-Impact UX, Brand Unification & Navigation Restructuring (Frontend-Only)
*Goal: Eliminate broken mobile CTA, visual schism, exposed developer jargon, and disabled-mode dead-end UX cleanly offline.*
1. **Cohesive CSS design tokens & cleanup (`styles.css`):**
   - Introduce CSS custom properties (`--bg-canvas`, `--surface-card`, `--surface-input`, `--border-subtle`, `--accent-teal`, `--danger-bg`, `--danger-hover`, spacing/radius scales).
   - Remove dead `.shell`/`.main-grid` rules (`lines 8–52`) and resolve duplicate `.matchmaking-btn-danger` conflict (`#d85a68` vs `#912f38`) cleanly.
   - Add `@media (prefers-reduced-motion: reduce)` safeguard.
2. **Responsive, accessible landing hero & OTP modal polish (`App.jsx`, `styles.css`):**
   - Replace the fragile percentage-overlaid `.hero-join` hotspot on `chatzy-home.png` with an editorial responsive hero layout rendering `chatzy-symbol.svg`, clear campus student copy, and a crisp `>=44px` height primary CTA (either keeping `.hero-join` class hook cleanly for compatibility or updating Gate 4 selectors cleanly).
   - Add `Escape` key handler + accessible focus restoration + clear modal close ergonomics (`×`) on `.auth-dialog`.
   - Implement `"Resend verification code"` with `60s` countdown timer in OTP `step === 'verify'` using existing `POST /api/auth/request-otp`.
3. **Workspace navigation shell & Phase 0 priority inversion (`App.jsx`, `MatchmakingPanel.jsx`):**
   - Replace the hidden below-the-fold toggle pattern with a clean top/bottom-friendly responsive tab navigation (`Directory`, `Connect`, `My Profile`) plus compact account chip (`@collegeDomain`, `Sign out`).
   - When `MATCHMAKING_ENABLED=false`, default signed-in landing cleanly to `Explore campuses` / `My Profile` instead of staring at a locked matchmaking card; display a calm `"Live 1:1 matching opens soon"` status card rather than `"phase 0 · disabled"`.
   - Scrub leaked dev vocabulary (`Phase 0`, `Phase 1`, `prototype`, `RECOVERING`, `DRAINING`, `IDLE`, `Release idle session ownership`, `Pending operation ID`) across `App.jsx`, `MatchmakingPanel.jsx`, `SafetyActions.jsx`, and `ProfileDiscoveryPanel.jsx`.
4. **Synchronized regression test alignment:** Update `frontend/tests/matchmaking-ui.test.js` (`U9. Gate 4 regression`), `frontend/tests/profile-discovery.test.js`, `backend/tests/integration/auth-flow.test.js`, and `backend/tests/helpers/browser.js` cleanly where intentional wording/selector cleanup changes legacy markers (`phase 0 · disabled`, etc.).

### Phase P1 — Campus Social Richness, Profile Utility & Mobile Chat/Call Ergonomics (Frontend-Only)
*Goal: Deliver complete campus student directory interactions and effortless mobile real-time chat + calling.*
1. **Student Profile Detail Drawer (using existing `GET /api/profile/:profileId`):**
   - Make `discovery-card` profiles clickable (`View profile` drawer/modal showing full bio, department, graduation year toggle, college badge, and interests — never email) with `Escape` focus return.
   - Auto-refresh discovery cache after user saves visibility/profile updates.
   - Refine `SUGGESTED_INTERESTS` (`coding`, `ai`, `design`, `research`, `startups`, `music`, `photography`, `sports`, `study groups`) and add deterministic initials avatar badges + campus icon marks (`chatzy-symbol.svg`).
2. **Role hygiene for Admin Moderation (`App.jsx`):**
   - Remove `"Moderation"` from standard student sidebar actions; expose operator access strictly via explicit route/hash (`#moderation` or `?admin=1`, plus fail-closed `403`/`404` messaging cleanly isolated for authorized admins).
3. **Mobile-first active match, chat & call ergonomics (`MatchmakingPanel.jsx`, `CallPanel.jsx`, `styles.css`):**
   - Humanize `CallPanel` states (`Calling…`, `Incoming voice/video call`, `Connecting…`, `Live`, `Ended`, `Call didn't connect`) and transport footnote (`"Peer-to-peer · nothing recorded"`).
   - Add dedicated audio-only stage tile with unmistakable local mic-muted status pill and high-priority sticky incoming-call banner.
   - Make local video preview collapsible / compact PiP on small screens (`<=600px`) and tune chat container viewport height + sticky composer spacing so students can read chat and video comfortably without endless scrolling.
   - Surface subtle campus conversation prompts inside empty live chat (`"Share your major, favorite spot on campus, or what you're working on this semester"`).

### Phase P2 — Backend-Assisted Social Continuity & Infrastructure Gate (Requires Backend/Infra)
*Goal: Connect campus directory to peer interactions and unlock live multi-network launch.*
1. **Small backend UX enablers (separate backend PR/step):**
   - Public allowlisted domains hint endpoint for pre-login email field guidance.
   - Non-authoritative `isAdmin` boolean on `/api/auth/me` so admin nav shows only to verified operators.
   - Phase 0 `user_blocks` support in discovery once `002` table safety checks are uncoupled cleanly.
2. **Cross-feature campus interactions (major product decision):** Direct peer-connect / study-buddy wave requests or campus-scoped matchmaking queue filters (requires DB schema & abuse rate limits).
3. **Infrastructure readiness gates (`Step 1.23Q`, `Step 1.35`):** Execute migrations `000–003` on non-disposable TiDB staging, verify custom domain + Resend email, provision non-overlapping always-on single backend host, deploy ephemeral TURN relay, and verify Firefox/Android/iOS calling.

---

## 9. Recommended Visual Design Direction

**Positioning:** *Collegiate Peer & Campus Commons* — crisp, calm, high-trust dark-slate canvas inspired by focused student productivity and modern academic tools (not neon dating cards, not RGB gaming dashboards).

- **Palette unification:** Retire the `#100e3a` purple marketing graphic and anchor end-to-end on one midnight slate & electric mint-teal token set:
  - Background canvas: `#080e1b` (`--bg-canvas`) with subtle top ambient teal-blue wash.
  - Elevated surface cards: `#111b2c` (`--surface-card`) + `#0c1524` (`--surface-subtle`) with soft `1px solid rgba(139, 178, 214, 0.16)` borders.
  - Primary brand action: `#6de3cf` -> `#4cc9b6` mint-teal with `#071620` dark ink contrast (`>= 8:1` readability).
  - Semantic tokens: Warm amber `#f5b971` for waiting/notice states, crisp crimson `#d85a68` (unified single token replacing conflicting `#d85a68`/`#912f38`) for leave/block/end-call danger controls.
- **Typography & iconography:** Retain `Manrope` (`700–800`) for campus headings + `DM Sans` (`400–600`) for readable chat/profiles; integrate crisp inline SVG campus icons and `chatzy-symbol.svg` rather than text-heavy bracket labels or heavy raster hero dependencies.
- **Layout rhythm:** Clear top navigation strip (`Connect` / `Explore Campuses` / `My Profile` + verified `@college.edu` pill) keeping primary actions at most 1 tap away on mobile (`360px`) and balanced `<= 1120px` max-width containers on desktop.

---

## 10. Acceptance Criteria & Verification Strategy by Phase

| Phase | Target Acceptance Criteria | Verification Strategy & Required Tests |
| :--- | :--- | :--- |
| **P0 (UX & Nav Baseline)** | Landing hero renders legibly at `360px` with `>=44px` CTA height; OTP `verify` provides `Resend code` + `60s` cooldown without double-POST; disabled mode elevates `Directory` & `Profile` with zero milestone jargon; CSS tokens unify danger buttons; Escape closes auth modal and returns focus. | Automated SSR/DOM unit tests (`matchmaking-ui.test.js`, `cold-start-recovery.test.js`, `profile-discovery.test.js`); manual/Playwright viewport checks at `360×640`, `768×1024`, `1440×900`; synchronized update of `U9. Gate 4 regression` & `auth-flow.test.js` selectors; `vite build` CSP pass (`hosting-stage2.test.js`). |
| **P1 (Profiles, Chat & Call Polish)** | Clicking discovery cards opens `GET /api/profile/:profileId` modal with zero email leakage and `Escape` return; visibility saves refresh discovery cleanly; `"Moderation"` hidden from student sidebar while working at admin view; call panel hides raw FSM tokens & keeps `360px` mobile video+chat usable without >1 screen scroll to input. | New frontend unit tests for profile-detail drawer fetch/close, discovery refresh-after-save, humanized call state labels, audio-call mute badge, and non-admin nav hiding; full regression (`npm --prefix frontend test` + `01–08` Playwright specs + `npm --prefix backend test`). |
| **P2 (Backend Enablers & Live Release)** | Pre-login domain hints render cleanly without auth; `isAdmin` reflects server config cleanly; staging DB `000–003` migrated & verified; external `.edu` OTP email + TURN symmetric-NAT media + Firefox/Android/iOS calls pass. | Backend schema/API contract integration tests (`profile-routes.test.js`, `safety-admin-moderation.test.js`), staging migration verifier, cross-network device test matrix. |

---

## 11. Verification Evidence, File Inventory & Audit Decision

### 11.1 Checks Executed in This Session (Post-Audit Baseline — Zero Source Edits)

| Command | Scope | Result | Notes |
| :--- | :--- | :--- | :--- |
| `npm --prefix frontend test` | All `12` test files under `frontend/tests/*.test.js` | **`131` tests, `131` passed, `0` failed, `0` skipped** (`33.43s`, exit `0`) | Verified offline React SSR/controller/DOM mocks, cold-start retries, Vite strict build headers, safety cleanup, profiles, moderation, and WebRTC lifecycle. |
| `git diff --check` | Repository formatting & conflict markers | **Exit `0`** | Zero conflict markers or trailing whitespace errors (`LF/CRLF` git line-ending warnings noted cleanly). |
| `Get-ChildItem` inventories | `frontend/src`, `frontend/public`, `frontend/tests`, `frontend/e2e`, `git status --short` | **Complete** | Verified exact 19 frontend source files, 3 public assets, 12 frontend test suites, and 8 E2E spec files without touching `.env` or live DBs. |

*Note on Prior-Step Baseline:* Backend offline verification (`npm --prefix backend test`, `930/930`) and Playwright loopback WebRTC tests (`6/6`) were not re-executed inside this read-only Step 1.36 UX audit (last documented cleanly in `docs/reviews/STEP1.35-WEBRTC-PRODUCTION-READINESS-GATE.md`).

### 11.2 Exact Files Inspected & Changed

- **Files Inspected:**
  - Frontend: `frontend/package.json`, `frontend/index.html`, `frontend/vite.config.js`, `frontend/public/_headers`, `frontend/src/main.jsx`, `frontend/src/App.jsx`, `frontend/src/styles.css`, `frontend/src/cold-start.js`, `frontend/src/build-config.js`, `frontend/src/profile/profile-api.js`, `frontend/src/profile/ProfileDiscoveryPanel.jsx`, `frontend/src/matchmaking/MatchmakingPanel.jsx`, `frontend/src/matchmaking/CallPanel.jsx`, `frontend/src/matchmaking/SafetyActions.jsx`, `frontend/src/matchmaking/useMatchmaking.js`, `frontend/src/matchmaking/webrtc-call.js`, `frontend/src/safety/admin-api.js`, `frontend/src/safety/AdminModerationPanel.jsx`, plus `frontend/tests/profile-discovery.test.js`, `frontend/tests/matchmaking-ui.test.js`, `frontend/tests/cold-start-recovery.test.js`, `frontend/tests/hosting-stage2.test.js`, and `frontend/tests/webrtc-call.test.js`.
  - Supporting Backend & Test Contracts: `backend/src/config.js`, `backend/src/auth-routes.js`, `backend/src/session.js`, `backend/src/profile-routes.js`, `backend/src/profile-service.js`, `backend/src/safety/routes.js`, `backend/src/matchmaking/runtime.js`, `backend/src/server-lifecycle.js`, `backend/tests/helpers/browser.js`.
  - Prior Audit Baselines: `docs/reviews/STEP1.24-PRODUCT-DEVELOPMENT-BASELINE.md`, `docs/reviews/STEP1.25-STUDENT-PROFILE-DISCOVERY-IMPLEMENTATION.md`, `docs/reviews/STEP1.26-ADMIN-MODERATION-UI-IMPLEMENTATION.md`, `docs/reviews/STEP1.35-WEBRTC-PRODUCTION-READINESS-GATE.md`.
- **Files Created / Changed in Step 1.36:**
  - **Created:** `docs/reviews/STEP1.36-CORE-PRODUCT-EXPERIENCE-AUDIT.md` (this report only).
  - **Modified source, CSS, test, schema, or `.env` files:** None (`0`).

### 11.3 Final Verdict & Immediate Next Action

- **Verdict:** **`STEP1.36_AUDIT_PASS_WITH_BLOCKERS`** — Comprehensive product & UI audit complete (`131/131` existing frontend baseline checks passing cleanly), identifying concrete P0/P1 UX improvements while explicitly documenting Gate-4 selector coupling, backend contract dependencies, and unresolved Phase A / TURN / live-DB blockers (`Step 1.23Q`, `Step 1.35`).
- **Recommended Next Implementation Step:** Execute **Step 1.37 — P0 Frontend UX, Visual Unification & Navigation Remediation** offline (implementing P0 CSS tokens, hero/OTP modal fixes + Resend countdown, mobile-first tab workspace prioritizing Directory & Profile when matchmaking is disabled, engineering-jargon scrub, and synchronized updates to coupled `frontend/tests/` and `auth-flow.test.js` selectors—without enabling matchmaking or touching `.env`/databases).
