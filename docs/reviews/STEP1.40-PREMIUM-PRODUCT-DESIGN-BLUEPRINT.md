# Step 1.40 — ChatZy Premium Product Design System & Visual Experience Blueprint

**Status / Decision:** `STEP1.40_BLUEPRINT_READY_FOR_REVIEW`  
**Milestone Scope:** Research, UI/UX audit, design planning, and specification documentation **only**  
**Code Changes Made:** None (strictly read-only planning milestone; application source, tests, backend routes, `.env`, schemas, and deployment configs untouched)  
**Target Product:** ChatZy — verified multi-college student social, discovery, ephemeral 1:1 text chat, and WebRTC audio/video calling platform (strictly non-dating, non-gaming)  

---

## Executive Summary

Following the structural P0 UX fixes in Step 1.37 ([`STEP1.37-P0-FRONTEND-UX-REMEDIATION.md`](./STEP1.37-P0-FRONTEND-UX-REMEDIATION.md)), the discovery privacy audit in Step 1.38 ([`STEP1.38-STUDENT-DISCOVERY-PRIVACY-BACKEND-AUDIT.md`](./STEP1.38-STUDENT-DISCOVERY-PRIVACY-BACKEND-AUDIT.md)), and the end-to-end journey verification in Step 1.39 ([`STEP1.39-END-TO-END-STUDENT-JOURNEY-AUDIT.md`](./STEP1.39-END-TO-END-STUDENT-JOURNEY-AUDIT.md)), ChatZy is functionally cohesive and free of critical onboarding traps:

- Students land directly on **Discover** (`'discover'`) instead of a disabled matchmaking dead end.
- Call banners and matchmaking controls expose calm, humanized status labels rather than raw backend enums (`RECOVERING`, `DRAINING`, `STUN`/`TURN` technical footnotes, or raw UUIDs).
- OTP verification includes a 60-second cooldown timer (`OTP_RESEND_COOLDOWN_MS`), inline alert roles, modal Escape/Tab focus management, and zero browser `alert()`/`confirm()` calls.

However, **visual polish, layout hierarchy, and component ergonomics remain pre-product-grade**. Most critically:
1. **Asset-to-UI visual schism:** `frontend/public/chatzy-symbol.svg` (`#A778FF` violet to `#20D3DA` cyan) and `frontend/public/chatzy-home.png` (`#100e3a` deep purple artwork) clash directly with the dark slate/teal workspace tokens (`#080e1b` canvas + `#6de3cf` mint accent) defined in `frontend/src/styles.css`.
2. **Mobile navigation inversion (`<= 860px`):** `.matchmaking-grid` renders `<aside className="matchmaking-account-card">` above `.workspace-primary`, forcing mobile students to scroll past profile summary copy, four full-width tab buttons, socket status rows, and `Sign out` before reaching any Discover cards or active Chats.
3. **Heavy glass-shadow cards and uniform `20px–24px` radii:** Everything looks symmetrically "boxed" inside floating cards with `0 22px 64px` shadows rather than crisp luminance-stepped hairline surfaces.
4. **Monolithic UI files and linear stacked match/call UX:** 4 large JSX views + 1 monolithic `styles.css` (2,287 lines) lack shared design primitives (`Button`, `Dialog`, `Toast`, `Skeleton`, `Icon`), rely on Unicode arrows (`↗`, `→`, `×`, `✓`), and stack live dual-video feeds linearly above a capped `300px` chat box instead of offering desktop split media+chat ergonomics or mobile PiP + sticky composer ergonomics.

This blueprint defines the **Obsidian Scholar (Editorial Slate & Bioluminescent Teal)** visual system, complete CSS token specification, screen-by-screen A–H blueprints, reusable React primitive architecture, accessibility/motion rules, responsive mobile-first layouts, and a zero-regression 10-stage implementation plan built to preserve all existing unit and Playwright selector contracts.

> [!IMPORTANT]
> Throughout this document, **Current Implementation Facts** (verified directly in repository files), **Researched Industry Principles** (verified via live reference lookups), **Proposed Design Recommendations**, and **External Backend/Infrastructure Dependencies** are explicitly separated so no reader mistakes planned improvements or backend prerequisites for already-built capabilities.

---

## 1. Existing Product & UI Audit (`Current Implementation Facts`)

### 1.1 Verified Frontend Surface Inventory

At audit baseline (`frontend/package.json` using React `18.3.1`, Vite `6.0.5`, and `socket.io-client` `4.8.1`), the frontend comprises:
- **Source modules (`19` files in `frontend/src/`):** `main.jsx`, `App.jsx` (893 lines), `styles.css` (2,287 lines), `cold-start.js`, `build-config.js`, `prod-origin.js`, `profile/profile-api.js` (279 lines), `profile/ProfileDiscoveryPanel.jsx` (1,030 lines), `safety/admin-api.js` (451 lines), `safety/AdminModerationPanel.jsx`, and 9 matchmaking modules (`call-protocol.js`, `CallPanel.jsx`, `controller.js`, `MatchmakingPanel.jsx` [917 lines], `protocol.js`, `SafetyActions.jsx` [652 lines], `state.js`, `useMatchmaking.js` [216 lines], `webrtc-call.js`).
- **Public assets & Cloudflare headers (`3` files in `frontend/public/`):** `chatzy-home.png`, `chatzy-symbol.svg`, `_headers`.
- **Unit & SSR contract test suites (`12` files in `frontend/tests/`):** `admin-moderation.test.js`, `cold-start-recovery.test.js`, `hosting-stage2.test.js`, `matchmaking-chat.test.js`, `matchmaking-concurrent-cleanup.test.js`, `matchmaking-controller.test.js`, `matchmaking-safety.test.js`, `matchmaking-state-corrections.test.js`, `matchmaking-state.test.js`, `matchmaking-ui.test.js`, `profile-discovery.test.js`, `webrtc-call.test.js`.
- **Playwright E2E specs (`9` spec files + `helpers` in `frontend/e2e/`):** `01-phase0-and-auth.spec.js`, `02-matchmaking.spec.js`, `03-safety.spec.js`, `04-browser-lifecycle.spec.js`, `05-real-runtime.spec.js`, `06-concurrent-cleanup.spec.js`, `07-webrtc-calling.spec.js`, `08-webrtc-cross-browser.spec.js`, `09-student-journeys.spec.js`.

### 1.2 Improvements Already Verified as Completed (Steps 1.37–1.39 Baseline)

These previously reported Step 1.36 P0 items (`STEP1.36-CORE-PRODUCT-EXPERIENCE-AUDIT.md`) are **already implemented** in the current workspace and treated as the baseline:
- `:root` design tokens live in `frontend/src/styles.css` (lines 3–76) unifying canvas (`#080e1b`), card surfaces (`#111c2ef2`, `#152338`, `#0b1524`, `#081220`), teal accent (`#6de3cf`), radii (`8px`..`999px`), spacing (`4px`..`32px`), and consolidated `.matchmaking-btn-danger`.
- Post-login default tab in `App.jsx` routes signed-in students to **`Discover`** (`'discover'`), keeping 4 single-purpose top-level sections (`Discover`, `Profile`, `Privacy`, `Chats`).
- Signup/OTP modal (`App.jsx`) includes `OTP_RESEND_COOLDOWN_MS` (60s), `#collegeEmailHint`, Tab-loop focus trapping, and Escape dismissal.
- `ProfileDiscoveryPanel.jsx` renders a classmate `.profile-detail-overlay` / `.profile-detail-dialog` modal with `detailCloseRef` focus restoration and `window` Escape handling, cleanly avoiding banned claims (`"verified student"`, `"verified 18+"`).
- `MatchmakingPanel.jsx` and `CallPanel.jsx` humanize `data-screen` and `data-call-status` states cleanly without surfacing `STUN`/`TURN` plumbing or raw backend enums in primary headers.
- `SafetyActions.jsx` and `AdminModerationPanel.jsx` enforce inline confirmation boxes without native `window.confirm()`/`window.alert()`.

### 1.3 Current Screen-by-Screen Audit Findings

| Area | Primary Source | Current Visual & UX Reality | Remaining Design / Ergonomic Gaps |
| --- | --- | --- | --- |
| **Brand & Assets** | `frontend/public/chatzy-symbol.svg`, `chatzy-home.png`, `frontend/index.html` | SVG bubble mark uses a violet-to-cyan gradient (`#A778FF -> #6A5CF6 -> #20D3DA`); hero raster uses a deep purple `#100e3a` card; CSS uses slate `#080e1b` + mint `#6de3cf`. | Visual disconnect between brand artwork and product workspace; static `<title>` never reflects signed-in section context. |
| **Landing & Auth** | `frontend/src/App.jsx`, `styles.css` | 2-column `.hero-stage` stacks cleanly at `<= 860px`; single `.auth-overlay` modal handles signup + OTP with inline alerts and 60s countdown. | Heavy `backdrop-filter: blur(4px)` + `0 22px 64px` shadows; OTP field lacks segmented/monospace cadence; no post-verification onboarding guidance step. |
| **App Shell & Nav** | `App.jsx` | `.matchmaking-grid` uses `minmax(260px, 320px) minmax(0, 1fr)` with `<aside className="matchmaking-account-card">` containing 4 stacked nav buttons, `.socket-row`, and `Sign out`. | At `<= 860px`, the `<aside>` renders *above* `.workspace-primary`, burying Discover/Chats; zero URL sync for primary tabs; no notification trigger or compact utility bar. |
| **Student Discovery** | `ProfileDiscoveryPanel.jsx` | Filter bar (`scope`, `college`, `interest`, `q`) above responsive classmate grid; click-through `"View profile"` modal (`detailCloseRef`, Escape). | Plain text `"Searching…"` / `"Loading…"` strings with no skeleton rhythm; truncated previews rely on text density rather than crisp badge/department scannability; modal layout feels form-like rather than profile-sheet-like. |
| **Profile & Privacy** | `ProfileDiscoveryPanel.jsx` | Form editor + `VISIBILITY_OPTIONS` cards + inline alert/notice banner inside `.profile-form`; lazy-fetched only upon opening `'profile'`/`'privacy'`. | No visual profile-completeness indicator; long unchunked field stacks on mobile; lacks persistent toast confirmation after saves; lacks blocked-account management view (requires backend endpoint). |
| **Ephemeral Chats** | `MatchmakingPanel.jsx`, `state.js`, `protocol.js` | Single-column linear flow: status badge row, partner info, phase note, `CallPanel`, `.matchmaking-chat` (`max-height: 300px`, `240px` at `<=520px`, 400-char limit), footer buttons, `SafetyActions`. | During active text+call sessions on desktop, controls, dual videos, and scrolled 300px message log compete vertically instead of using a calm split pane; plain Unicode glyphs (`↗`, `✓`); no queued/matching orbital progress feedback. |
| **Audio / Video Call** | `CallPanel.jsx`, `call-protocol.js`, `webrtc-call.js` | Dual 16:9 tiles (`.matchmaking-call-video-card`, local tile caps at `120px` at `<= 600px`), plain rectangular control buttons, `45s` ring timeout badge. | Control buttons resemble secondary form buttons rather than recognizable circular media dock controls; mobile video overlays chat log instead of corner PiP + sticky message input; lacks keyboard shortcut hints (`M`, `V`, `C`). |
| **Safety & Admin** | `SafetyActions.jsx`, `AdminModerationPanel.jsx`, `admin-api.js` | `#moderation` hash renders `.profile-workspace` + `.admin-moderation-layout` (`minmax(260px, 340px) 1fr`), cursor pagination (`10/25`), inline confirmation panel, uncertain-outcome retry button. | Queue density and `<dl className="admin-detail-grid">` `<code>` blocks feel visually unaligned with the rest of the workspace; `SafetyActions` inline dialog shifts match card layout; `#moderation` lacks navigation visibility gating (backend claim needed). |

### 1.4 Concrete Top Design & UX Problems Ranked

1. **Brand / Theme Color Disharmony:** Purple/lavender static assets vs deep slate/mint CSS tokens erode first-impression product craft.
2. **Mobile-First Navigation Inversion:** Putting `.matchmaking-account-card` first in DOM pushes core student content below the fold on every phone viewport (`<= 860px`).
3. **Weak Elevation & Surface Discipline:** Overuse of `20px–24px` pillow border-radii and heavy `0 22px 64px` shadows flattens focus between page canvas, containers, and elevated modals.
4. **Monolithic UI Coupling & Missing Shared Primitives:** Duplicate markup across 4 large panels + 2,287-line CSS + Unicode icon characters (`→`, `×`, `✓`) slow iteration and create micro-inconsistencies in button padding, empty states, and alerts.
5. **Suboptimal Live Call + Chat Spatial Budget:** Stacking partner details, video feeds, scrollable `300px` chat box, actions, and safety panels forces awkward scrolling during real-time conversation.
6. **Silent Loading & Ununified Notification Feedback:** Absence of skeleton placeholders, unified global `ToastRegion`, and cohesive cold-start wake banners leaves async waits feeling stark.

---

## 2. Contemporary Design Research & Principles Applied

*Retrieved via live reference inspection (`2026-12-25`). Industry principles below summarize authoritative design practices; ChatZy's specific application follows each reference.*

### 2.1 Industry Systems Synthesized

| Reference | Core Industry Principles Observed | Applied to ChatZy |
| --- | --- | --- |
| **Linear Design Philosophy** | Avoid `#000000` (prevents optical halation behind bright text). Separate dark depth via subtle upward luminance steps (`#08090a -> #0f1011 -> #141516 -> #18191a`) and `1px` ghost borders (`rgba(255,255,255,0.05..0.08)`) instead of muddy dark shadows. Restrict UI chrome to one singular chromatic brand accent. Tighten display tracking (`-0.02em..-0.03em`) with restrained font weights (`510`/`600`) and tabular numeric figures. | Replace `rgba(3,7,16,0.56)` heavy shadows on resting panels with crisp luminance-stepped slate tiers (`#090d16 -> #0e1524 -> #131c2e -> #182338`), faint `rgba(148,179,214,0.14..0.24)` hairline borders, and strict singular mint-teal primary emphasis. |
| **Vercel Geist System** | Layered background + component-state triples (`rest`, `hover`, `active`). Consistent `box-shadow: 0 0 0 1px` rings preserve crisp rounded corners. Pair clean geometric UI sans with a monospace partner (`Geist Sans` + `Geist Mono`) for technical telemetry, codes, counts, and labels. | Introduce semantic `--font-mono` styling for 6-digit OTP verification codes, `0/400` chat counters, cooldown countdowns, and Moderation UUID references alongside tightened structural headings (`font-weight: 600` max on body UI, tighter tracking). |
| **Stripe Accessibility & Dark Surfaces** | Design palettes using perceptually uniform color steps rather than naive HSL lightening so vibrant accents never wash out. Anchor dark themes on tinted navy/slate neutrals (`#0a2540` ethos) rather than flat grayscale. Enforce `4.5:1` text and `3:1` UI-component contrast minimums alongside crisp `2px` offset focus outlines (`#533afd` pattern). | Keep tinted slate-navy canvas grounds while calibrating all `--text-muted` captions, input borders, and teal badges to satisfy >= 4.5:1 / >= 3:1 WCAG AA contrast, paired with `2px solid` + `2px offset` focus rings visible on all dark elevations. |
| **Apple Human Interface Guidelines** | Maintain a minimum **`44 × 44 pt` (`~44 × 44 px`)** interactive touch target even around compact `16px–20px` icons by expanding hitbox padding cleanly. Respect Dark Mode semantics alongside **Increase Contrast** and **Reduce Transparency**. Under **`prefers-reduced-motion`**, swap zooming/scaling/parallax effects for gentle opacity cross-fades without stripping essential state cues. | Audit every compact icon button (dialog close, mute/cam pills, filter clear, pagination) for >= `44 × 44 px` touch hitboxes on touch viewports; degrade modal blur (`Reduce Transparency`) safely; replace shimmer/ring pulse with quiet opacity/border changes when reduced motion is active. |
| **Modern Social & Real-Time Video Patterns** | Desktop persistent left navigation rail + mobile bottom thumb bar separates navigation from workspace content. Modern video UI uses a clear primary stage paired with a docked or collapsible chat drawer (`Chat` unread badge + subtle toast notifications when collapsed), corner-snapping draggable In-App PiP thumbnails that nudge clear of drawers, and quick single-key shortcuts (`M`, `V`, `C`). | Replace single-column linear stacking on desktop `>= 1024px` with an ergonomic media + docked chat split; provide corner-safe compact PiP + sticky mobile composer so keyboards and video controls never fight on phones. |

### 2.2 Selected Research Sources

- **Linear Design System Analyses:** [ifuryst.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFSlKWu0AT-zxGzIVoHNGg1O1NJgeWZ7No2AWuh6oPGJAOZ3sTugib_h3RSfaDIVXuwC9BnqbbPso2j5ngV_kPVaVKhIUlVpAUfRpT4zcZZEE8xH5Fah_3_mgyqt5aRUGP6i6ooIM4mxlcX7Rs=), [shadcn.io](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGwSQqpbj7YXdkCSKBiursfQPAMO2865FnaGTdfQpicIP1-Zrqm6urJxR8XSYTCG5ierSFKNguEv8_uva8ADmjlcyc-cOvwDbZak_P-M3d10MopmPEugviz), [open-design.ai](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHVJFPVjF092b2jjNPNJTX0JJpOF4QkI-5Von20p6YNYXR-E7KyO0CgIrABRdkwPzWYvYgHObd4leyJzycMRadiHFuJQ5AMIEekqL64c1yWn8cIw8Y0Q2E8bLIL1sZxL__rfuRu2RO7UGPoagqk)
- **Vercel Geist Design System:** [vercel.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQF1Aso6Mbhu5yB3ray_94ADnVSOCx9Sb1g5gLhsc5jdUaPUmq1cKk_i2WDc_3Mq6LD1iU4LveH-hpqt9Ic4iVQVEOOEgbNN6Y4UeEngVLaLbaYzxC7G6qAubUxE), [shadcn.io](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFrpq2Jbee75L9pUofSiA52YSFAzjiWIunDLeaMfHXDqbb3uvnXW9BQyCXVkUKIGV11W_F706UmmvKctvpLfBmNlmqjt4peqHmkmhpjft6iDldqb9HA8TnbOQ==), [vercel.com borders](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHVNYQU5QdeWcjAOvUbPxGaW44D9LrgUAXxv6Bu3E5ss4RZU_0kFknFw_3rJ8y2QJ1Ikf8Gti29TNIyRigxpouoeCyNCBffpExoomJ1dAHjqXYBIFe3)
- **Stripe Accessible Color Systems:** [stripe.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGElNyIFqLloq-28aU85w7jEAIReVw3ONyTmd00W8IXAUVM1ue9AmGq1-tB06-89MUUwlX4W0t7tbtO4aqzXE9OZcy8wj66All0LjN28raR1il-TEdH3w_7I8YT3xEqeOEB2qPh0lI=), [getdesignsystem.io](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEpuqUaOC7GovOuJWrv0vf0dAavMca731FsyTToSXVT2nX2VboVJwKQONFNv6jMl8_ydXy0hs3_XiVrrwwJF8itKKMSk0aJhak4RxsnBUzgTug5e2F645cr3Ld0om_vhhKwhG8=)
- **Apple Human Interface Guidelines (Dark Mode, Reduce Motion, 44pt):** [apple.com Dark Mode](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEhSXadT0mxvhnBZCtrYkr1khSYQUH2BBK5NOUY3-Vra9j7wbHvdMfSHUrj1kqSD2sRRwCB5CxcSInswbmjwkNkXSwJXMvtmBRJB3clgtwcGF-DaFBI6nupc2ESQf8G3Jx8KTs7m5ZEVzD-LnEPeEFkXzCwfHck7MSBGy57), [apple.com Motion](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFnckls8oHkx5GtT_FlRpNTmtPgFChjI9rUMuzLbgF1A62vxJbyT25Kxk2iJIbREmlGqUgCSgr-lLyldZ-6Dnssma8-A2rvLda-YsQw0M_fyIBOa-G90RWOCkheVufKOdx8Agg1djOZ1CbC04QIoSuQCfbBB8nNu0fDyABHAkZaIw==), [appetiteui.com 44pt](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFoqPKGpvikjsfUu8SkqJPzYC-jjVxE0ottJx9345yAPKJt3Z1COVOK25iQjrKmzTM9jJpr9zGMjER_OQGmTM7RghZfwotWvvq-WSNRttTPeSvqvdEEmpaMJTuX_zjbVEbQpixJDIURjvNV5HFrKnMULG8=)
- **Video Call PiP & Chat Drawer Ergonomics:** Industry patterns covering split-stage + slide-over drawers, floating hover controls, corner-nudge collision prevention, and unread preview pills.

---

## 3. Recommended Visual Identity & Design Principles (`Proposed Direction`)

### 3.1 Direction Name & Positioning: **Obsidian Scholar** *(Editorial Slate & Bioluminescent Teal)*

ChatZy should feel like an authentic, calm, student-built campus commons—combining the **intellectual rigor and structural quietness of Linear**, the **crisp typographic contrast of Geist**, and the **warm immediacy of modern student/creator communication spaces** without sliding into dating-app pink/purple gradients or noisy Discord gaming clutter.

### 3.2 Eleven Core Identity Pillars

1. **Brand Personality:** Credible, unhurried, respectful of student privacy, and clearly academic-community oriented. Copy avoids hype, emojis-as-decoration, or romanticized matching framing ("Meet classmates", "Connect across campus", "Leave conversation").
2. **Color Philosophy & Brand Asset Alignment:**
   - Anchor every view on deep cool obsidian-slate (`#090d16` — never pure `#000000`), layered upward using `3%–5%` cool blue-slate lightness steps.
   - **Fix the Purple Schism:** Harmonize `frontend/public/chatzy-symbol.svg` by migrating its gradient stops from violet (`#A778FF` -> `#6A5CF6`) to crisp bioluminescent teal (`#6de3cf` -> `#38bdf8`) resting inside a `#0f172a` squircle or transparent emblem; retire or re-render `chatzy-home.png` (`#100e3a` purple box) cleanly into a high-DPI theme-matched interactive product preview mockup rendered in slate & teal so landing and signed-in app feel like one single cohesive product.
3. **Surface & Elevation Ladder (Luminance > Blur Shadows):**
   - `Surface 0 (Canvas)`: `#090d16` with one faint radial ambient atmospheric wash (`rgba(21, 43, 59, 0.42)` top-left, zero neon magenta).
   - `Surface 1 (Primary Panels / Nav Rail)`: `#0e1524` (`1px solid rgba(148, 179, 214, 0.14)`).
   - `Surface 2 (Interactive Cards / Inputs / Call Tiles)`: `#131d31` (`1px solid rgba(148, 179, 214, 0.22)`).
   - `Surface 3 (Hover States / Elevated Drawers / Modals / Toasts)`: `#18243b` (`1px solid rgba(148, 179, 214, 0.34)` + subtle top specular edge `inset 0 1px 0 rgba(255, 255, 255, 0.05)`).
   - Only floating overlays (`Dialog`, `BottomSheet`, `Toast`, floating `PiP`) carry soft depth shadow (`0 18px 42px -10px rgba(2, 6, 15, 0.72)`).
4. **Typography System & CSP Compatibility:**
   - **CSP Note:** `frontend/public/_headers` already authorizes `style-src 'self' https://fonts.googleapis.com` and `font-src 'self' https://fonts.gstatic.com`.
   - **Voices:** Retain `Manrope` (`600`, `700` display with tight `-0.025em` tracking) and `DM Sans` (`400`, `500`, `600` body & UI labels), AND add a clean monospace role (`JetBrains Mono` via already-whitelisted Google Fonts OR self-hosted `/assets/fonts/*.woff2` + `'SFMono-Regular', Consolas, monospace` fallback) for OTP verification codes, character counts (`0/400`), cooldown seconds (`59s`), and moderation report IDs with `font-variant-numeric: tabular-nums`.
   - **Font Loading Hygiene:** Move `@import url(...)` out of blocking `styles.css` into non-blocking `<link rel="preconnect">` + `display=swap` in `frontend/index.html` (or self-hosted WOFF2) while ensuring `frontend/tests/hosting-stage2.test.js` passes cleanly.
5. **Accent & Semantic Restraint:**
   - **Primary Accent (`#6de3cf` hover `#9cf2e3` on `#06191f` ink):** Strictly for the single dominant action per region (`Join with college email`, `Save profile`, `Send`, `Find a classmate`, active tab indicator). Secondary actions stay crisp neutral hairline buttons (`Surface 2` -> `Surface 3`).
   - **Semantic Coding:** Emerald `#34d399` strictly for live connection / active call audio indicator; Amber `#f5b841` for queued/cooldown/paused/waking notices; Crimson `#d94854` strictly for irreversible or defensive controls (`Block`, `Suspend account`, `End call`, `Leave`).
6. **Border Radius Hierarchy:**
   - `6px` (`--radius-xs`) status pills/interest chips/shortcut badges
   - `10px` (`--radius-sm`) inputs, textareas, compact buttons
   - `14px` (`--radius-md`) cards, student tiles, message bubbles, call video frames
   - `18px` (`--radius-lg`) dialogs, sheets, feature showcase frames
   - `9999px` (`--radius-pill`) circular media controls, avatars, primary CTA pills on hero
7. **Spacing & Measure Discipline:**
   - Base `4px` scale (`4, 8, 12, 16, 20, 24, 32, 48, 64`).
   - Readable body copy capped at `60ch–64ch`; workspace container max `1200px` (`240px` desktop nav rail + `minmax(0, 1fr)` fluid canvas).
8. **Border & Ring Craft:** Replace diffuse glow frames with crisp `1px solid` hairline dividers; indicate selection with crisp `0 0 0 1px var(--accent-primary)` inner ring + faint `#6de3cf` `8%` wash (`--accent-soft`), avoiding heavy thick borders that shift layout by 1px.
9. **Standardized Iconography System:** Introduce one compact internal `<Icon name="..." size={16|20} />` inline SVG registry (`1.75px` stroke, round caps/joins, `aria-hidden="true"`) covering `compass`, `user`, `shield`, `chat`, `phone`, `video`, `mic`, `mic-off`, `cam-off`, `close`, `search`, `filter`, `flag`, `ban`, `check`, `alert`, `refresh`, `logout`, `chevron-right` — retiring scattered Unicode punctuation (`→`, `↗`, `×`, `✓`) inside interactive chrome.
10. **Privacy-Respecting Student Identity Cues:** Derive quiet deterministic teal/slate/sky monogram avatars from `displayName` initials paired with verified college email domain context (`displayCollegeName`, `department`, `graduationYear`) — no raw uploaded portraits required and zero unverified `"verified 18+"` copy regressions.
11. **End-to-End Coherence:** Landing hero, OTP dialog, Discover cards, Profile editor, Ephemeral Chat, Video Call dock, and Admin Moderation queue all share identical control heights (`44px` standard, `36px` desktop compact with `44px` mobile hit expansion), focus rings, and alert semantics.

---

## 4. Design Tokens Specification *(Markdown Spec Only — Not Applied to Code)*

Proposed token map designed as a drop-in evolution of existing `:root` custom properties in `frontend/src/styles.css` (lines 3–76), preserving backward-compatible alias names while adding structured tiers:

```css
:root {
  color-scheme: dark;

  /* 1. Luminance-Stepped Surface Ladder (Zero #000000 halation) */
  --bg-canvas: #090d16;
  --bg-glow-teal: rgba(20, 56, 66, 0.42);
  --bg-glow-indigo: rgba(28, 39, 72, 0.36);
  --surface-0: #090d16;
  --surface-1: #0e1524;
  --surface-2: #131d31;
  --surface-3: #18253d;
  --surface-input: #0a111e;
  --surface-overlay: rgba(5, 9, 17, 0.80);

  /* Backward-compatible legacy aliases for incremental rollout */
  --surface-card: var(--surface-1);
  --surface-elevated: var(--surface-2);
  --surface-subtle: #0b1220;
  --surface-hover: var(--surface-3);

  /* 2. Hairline Borders & Perceptual Focus Rings */
  --border-hairline: rgba(148, 179, 214, 0.14);
  --border-subtle: rgba(148, 179, 214, 0.22);
  --border-strong: rgba(148, 179, 214, 0.38);
  --border-inset-highlight: inset 0 1px 0 rgba(255, 255, 255, 0.05);
  --focus-ring: #6de3cf;
  --focus-ring-offset: 2px;

  /* 3. Perceptually Calibrated Text Hierarchy (>= 4.5:1 against --surface-2) */
  --text-primary: #f1f5fa;
  --text-secondary: #b7c7da;
  --text-muted: #8ea5bf;
  --text-disabled: #5f748d;

  /* 4. Accent & Semantic Roles */
  --accent-primary: #6de3cf;
  --accent-primary-hover: #9cf2e3;
  --accent-ink: #06191f;
  --accent-soft: rgba(109, 227, 207, 0.11);
  --accent-ring: rgba(109, 227, 207, 0.32);

  --info-accent: #7dd3fc;
  --info-soft: rgba(125, 211, 252, 0.12);

  --success-accent: #34d399;
  --success-soft: rgba(52, 211, 153, 0.12);
  --success-border: rgba(52, 211, 153, 0.38);

  --warn-accent: #f5b841;
  --warn-soft: rgba(245, 184, 65, 0.12);
  --warn-border: rgba(245, 184, 65, 0.38);

  --danger-bg: #b93846;
  --danger-hover: #9f2c39;
  --danger-soft: rgba(217, 72, 84, 0.14);
  --danger-border: #e06d79;
  --danger-text: #ffffff;

  /* 5. Typography Scale */
  --font-display: 'Manrope', 'DM Sans', system-ui, -apple-system, sans-serif;
  --font-sans: 'DM Sans', system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
  --font-mono: 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;

  --text-display: clamp(2.1rem, 4.2vw, 3.25rem);
  --text-h1: clamp(1.5rem, 2.5vw, 2rem);
  --text-h2: 1.25rem;
  --text-h3: 1.025rem;
  --text-body: 0.96875rem;
  --text-sm: 0.875rem;
  --text-xs: 0.75rem;

  /* 6. Spacing, Radii, Elevation & Z-Layers */
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --space-7: 32px;
  --space-8: 48px;

  --radius-xs: 6px;
  --radius-sm: 10px;
  --radius-md: 14px;
  --radius-lg: 18px;
  --radius-xl: 20px;
  --radius-pill: 9999px;

  --shadow-none: none;
  --shadow-floating: 0 18px 42px -10px rgba(2, 6, 15, 0.72), 0 0 0 1px var(--border-subtle);
  --shadow-card: var(--shadow-none);

  --z-base: 1;
  --z-sticky: 20;
  --z-pip: 30;
  --z-drawer: 40;
  --z-modal: 60;
  --z-toast: 80;

  /* 7. Motion Cadence */
  --dur-fast: 120ms;
  --dur-base: 180ms;
  --dur-slow: 260ms;
  --ease-out: cubic-bezier(0.22, 1, 0.36, 1);
}
```

### Target Contrast Verification Matrix (Calculated Target Thresholds)

| Foreground Token | Background Token | Required Minimum | Design Target | Role |
| --- | --- | --- | --- | --- |
| `--text-primary` (`#f1f5fa`) | `--surface-2` (`#131d31`) | `>= 4.5:1` | High contrast (`> 12:1` target) | Headings, chat copy, form values |
| `--text-secondary` (`#b7c7da`) | `--surface-1` (`#0e1524`) | `>= 4.5:1` | High contrast (`> 8:1` target) | Card subtitles, metadata lines |
| `--text-muted` (`#8ea5bf`) | `--surface-1` (`#0e1524`) | `>= 4.5:1` | Calibrated `>= 5.5:1` target | Helper hints, timestamps |
| `--accent-ink` (`#06191f`) | `--accent-primary` (`#6de3cf`) | `>= 4.5:1` | High contrast (`> 10:1` target) | Primary CTA text labels |
| `--danger-text` (`#ffffff`) | `--danger-bg` (`#b93846`) | `>= 4.5:1` | `>= 4.9:1` target | Destructive CTA text |
| `--border-strong` (`0.38`) | `--surface-1` (`#0e1524`) | `>= 3.0:1` (WCAG non-text UI) | Tuned to crisp `>= 3.0:1` on focused/active controls | Active inputs, focus outlines, toggle switches |

---

## 5. Screen-by-Screen UX & Visual Specifications (`Screens A–H`)

### Screen A — Public Landing & College Onboarding (`App.jsx` Unauthenticated Stage)

1. **Layout & Visual Hierarchy:** Clean top header (`ChatZy` harmonized emblem + `"Sign in"` ghost action) -> 2-column `.hero-stage` (`52%` typographic value prop / `48%` crisp vector+DOM interactive preview card showing sample anonymized classmate chips + live privacy badge instead of the conflicting `#100e3a` purple raster). Zero multi-box dashboard clutter; clear single dominant CTA (`.hero-join`, `"Join with college email"`).
2. **Key Components:** `<BrandMark />`, `<HeroStage />`, `<Button variant="primary" className="hero-join" />`, `<PrivacyTrustStrip />` (3 concise factual statements: `.edu`/campus email check, college visibility toggle, ephemeral chat).
3. **Interaction Behavior:** Primary CTA opens the Signup/OTP modal; secondary `"Already verified? Sign in"` action pre-selects login view inside the same dialog. No auto-playing video backgrounds.
4. **Responsive Adaptations:** Desktop (`>= 960px`): balanced side-by-side 2-column `1200px` max grid; Tablet (`860px–959px`): tighter `32px` gap; Mobile (`< 860px`): vertical stack keeping headline + CTA cleanly above the fold (`< 420px` height) with preview tucked below.
5. **Accessibility Requirements:** Skip link to `<main>`, single `<h1>` headline (`--text-display`), keyboard-focusable CTAs (`>= 44px` height), zero horizontal overflow at `320px`.
6. **Loading / Empty / Success / Error States:** Initial cold-start session hydration (`GET /api/auth/me`) renders the landing hero optimistically OR shows a subtle non-blocking top pill (`"Checking session…"`, shifting after `1.5s` on slow cold start to `"Waking workspace service…"` with accurate bounded feedback rather than flashing an unstyled loading blank).

### Screen B — Signup, Login & College Email OTP Modal (`App.jsx` Auth Overlay)

1. **Layout & Visual Hierarchy:** Focused single-card dialog (`max-width: 440px`, `--surface-2`, `--shadow-floating`) with clean 2-step indicator (`1. Campus details` -> `2. Email code`). Pin existing selectors (`#displayName`, `#collegeEmail`, `#verificationCode`, `#collegeEmailHint`) while elevating visual polish.
2. **Key Components:** `<Dialog />`, segmented mode toggle (`Create account` | `Sign in`), `#displayName`, `#collegeEmail` with inline campus domain confirmation chip, monospace `#verificationCode` input (`font-variant-numeric: tabular-nums`, large tracking `0.25em`, `inputMode="numeric"`, `autocomplete="one-time-code"`), 60-second circular/tabular cooldown counter, `<InlineAlert />`.
3. **Interaction Behavior:** Submitting Step 1 triggers OTP dispatch cleanly (single-flight guard disabling repeat submit while pending); Step 2 auto-focuses `#verificationCode`; resend button disables cleanly with live countdown (`Resend in 42s`) honoring `OTP_RESEND_COOLDOWN_MS`; closing dialog via Escape or backdrop restores focus cleanly to `.hero-join` or Sign-in trigger.
4. **Responsive Adaptations:** Desktop: centered modal with `padding: 28px`; Mobile (`< 600px`): full-width bottom-anchored or edge-padded sheet (`12px` inset) adapting cleanly above software keyboards (`max-height: 92dvh`, internal scroll).
5. **Accessibility Requirements:** `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, `aria-describedby` linking `#collegeEmailHint`, full Tab/Shift+Tab trapping, `role="alert"` (`aria-live="assertive"`) on validation/OTP failures, high-contrast disabled state styling.
6. **Loading / Empty / Success / Error States:** Sending/Verifying button displays inline `<Spinner />` + `aria-busy="true"` + uncertain POST timeout warning (`DEFAULT_POST_MUTATION_TIMEOUT_MS` `75s`) explaining that a slow cold start may still complete without fake cancellation claims.

### Screen C — Post-Login Navigation Shell (`App.jsx` Signed-In Workspace)

1. **Layout & Visual Hierarchy:** Replace the current mobile-inverted `<aside>` card with an orientation-aware **`<AppShell>`**:
   - **Desktop (`>= 860px`):** Sticky `240px` left workspace rail (`Surface 1`, `1px` right hairline) displaying harmonized Brand Mark -> primary vertical navigation (`Discover`, `Profile`, `Privacy`, `Chats` + gated `Moderation` link if authorized/triggered) -> bottom utility card hosting compact user monogram chip, unobtrusive connection status dot (`Ready` / `Paused on server` preserving `.socket-row` text contract cleanly), and `Sign out`.
   - **Mobile (`< 860px`):** Slim sticky top bar (`56px`, Brand + current tab title + compact status dot + User Menu trigger opening account sheet with `Sign out`) + full-bleed `100%` `<main>` content starting immediately at `y = 0` + fixed bottom 4-tab bar (`>= 56px + env(safe-area-inset-bottom)`), ensuring `44 × 44 px` minimum touch targets.
2. **Key Components:** `<AppShell />`, `<SidebarRail />`, `<BottomTabBar />`, `<AccountDrawer />`, `<SocketStatusBadge />` (subtle `8px` semantic dot + tooltip/concise label rather than a bulky card strip).
3. **Interaction Behavior:** Client-side path/hash sync (`/discover`, `/profile`, `/privacy`, `/chats`, `#moderation`) preserving browser Back/Forward navigation alongside React state; switching tabs preserves safe active match/call presence banner if user steps out of `Chats` while paired.
4. **Responsive Adaptations:** Smooth transition at `860px` breakpoint via distinct DOM regions or semantic utility nav so visual reading order and Tab order always match (`top header -> main -> bottom bar` on mobile; `left rail -> main` on desktop).
5. **Accessibility Requirements:** `<nav aria-label="Workspace">` with `aria-current="page"` on active tab; `Sign out` confirmation stays instant and unambiguous; mobile bottom bar icons always keep visible text labels (`11px–12px` minimum, never icon-only mystery buttons).
6. **Loading / Empty / Success / Error States:** Socket reconnect/paused states surface cleanly inside the quiet utility status row (`Paused` / `Connected`) without interrupting Discover browsing; global `<ToastRegion />` queues non-blocking feedback above mobile bottom nav.

### Screen D — Student Discovery Grid & Classmate Detail Modal (`ProfileDiscoveryPanel.jsx` `'discover'`)

1. **Layout & Visual Hierarchy:** Compact page header (`"Discover students"` + result count chip + `Refresh` icon-button) -> collapsible/horizontal **Filter Toolbar** (segmented `All colleges | My college` pill toggle, keyword `#q` search input, college `<select>`, scrollable multi-interest filter pills) -> responsive 1 / 2 / 3-column classmate grid (`minmax(260px, 1fr)`, `16px` gap). Each student card is refined on `Surface 2` (`14px` radius, hairline border, gentle hover lift to `Surface 3`) displaying deterministic avatar monogram, `displayName`, college + department/year subline (`2 lines max`), tight 2-line bio excerpt, up to 3 compact interest tags (`+N` overflow counter), and a crisp `"View profile"` footer cue.
2. **Key Components:** `<DiscoveryFilterBar />`, `<StudentCard />`, `<InterestChip />`, `<DiscoverySkeletonGrid />` (6 shimmer cards), `<ClassmateDetailModal />` preserving `.profile-detail-overlay` / `.profile-detail-dialog` contracts and clean metadata presentation.
3. **Interaction Behavior:** Instant Enter / 250ms debounced keyword filtering or explicit filter submission; `"View profile"` opens detail dialog showing full bio, all interests, college/department/graduation year, and explicit factual campus context (never claiming unbacked `"verified student"` or `"verified 18+"` labels).
4. **Responsive Adaptations:** Desktop: 3 columns (`1200px+`) or 2 columns (`860px–1199px`) with inline horizontal filter controls; Mobile (`< 640px`): 1-column full-width cards + sticky search bar + horizontal swipeable interest chip strip + collapsible filter drawer button (`Filters (N)`).
5. **Accessibility Requirements:** Entire card remains keyboard navigable via crisp `"View profile"` focusable button (avoiding nested interactive clickable `<div>` anti-patterns); modal focus locks cleanly and restores directly to the originating student card button upon Escape/Close.
6. **Loading / Empty / Success / Error States:** Loading displays 6 pulsing skeleton cards matching real card geometry; Empty search displays illustrated outline `<EmptyState />` with `"Clear filters"` 1-click reset; API failure displays non-destructive retry banner preserving previously entered filter criteria.

### Screen E — Student Profile Editor & Privacy Controls (`ProfileDiscoveryPanel.jsx` `'profile'` & `'privacy'`)

1. **Layout & Visual Hierarchy:** Clean `max-width: 720px` single-column editorial form layout broken into clear hairline sections (`Identity`, `Academic background`, `Interests`, `Bio`) accompanied by a subtle top **Profile Completeness Bar** (e.g., `4 of 5 sections filled` — factual completion indicator only, no gamified points). On the `'privacy'` subview: clean radio-card group for `VISIBILITY_OPTIONS` (`Visible to same college`, `Visible across participating colleges`, `Hidden from discovery`), paired with clear plain-language explanations of what each option shares and hides.
2. **Key Components:** `<CompletenessMeter />`, `<ProfileFormSection />`, `<InterestTagSelector />` (interactive accessible toggle chips showing count vs limit), `<RadioOptionCard />` (`VISIBILITY_OPTIONS`), `<StickySaveFooter />` (appears cleanly when dirty state exists), `<Toast />`.
3. **Interaction Behavior:** Preload profile snapshot opportunistically or cleanly on initial `'profile'` visit without flashing empty defaults over existing saved values; dirty-state detection shows `"Unsaved changes"` pill; saving invokes POST/PUT with inline spinner, locks duplicate submit, updates state, and triggers both inline status confirmation and global toast (`"Profile updated"`).
4. **Responsive Adaptations:** Desktop: 2-column field pairs (`Department` + `Graduation year`); Mobile: full-width single-column `>= 44px` height fields with sticky bottom save action clear of mobile bottom nav.
5. **Accessibility Requirements:** `<fieldset>` + `<legend>` for Privacy Visibility radios and Interest chip checkboxes; `aria-invalid="true"` + `aria-describedby` linking field validation hints (`graduationYear` bounds, char limits).
6. **Loading / Empty / Success / Error States:** Skeleton form rows while loading initial profile; unsaved/first-time profile shows calm onboarding banner (`"Complete your profile so classmates can recognize shared courses and interests"`); server rejection highlights specific invalid field without wiping unsaved edits.

### Screen F — Ephemeral Chats & Active Match Workspace (`MatchmakingPanel.jsx`)

1. **Layout & Visual Hierarchy:**
   - **Pre-Match (`IDLE`, `QUEUED`, `MATCHING`, `DISABLED`, `UNAVAILABLE`, `OTHER_OWNER`):** Centered `max-width: 560px` focal card on `Surface 1` with clear semantic icon badge (`Paused / Disabled` informational notice when `MATCHMAKING_ENABLED=false` rather than an alarm box, `Queued / Matching` animated concentric pulse indicator + elapsed counter + `"Cancel search"` secondary button, `"Opened in another tab"` actionable `STATUS_TIMEOUT` / `OTHER_OWNER` recovery banner).
   - **Matched (`MATCHED` Desktop `>= 1024px` Split Workspace):** Two-column interactive layout inside `workspace-primary`—Left (`minmax(0, 1.15fr)`): Live Chat Stream (`.matchmaking-chat-log` expanding smoothly to `flex: 1; min-height: 360px`) + Pinned Composer (`.matchmaking-chat-input` + `0/400` monospace char meter + `Send`); Right (`360px–400px` utility column): Partner Summary Header + Active Call Card (`CallPanel`) + Match Footer (`Skip`, `Leave`, `Refresh`) + collapsed/expandable Safety Drawer (`SafetyActions`).
   - **Matched (`MATCHED` Mobile `< 1024px`):** Pinned compact Partner Top Strip (`displayName`, connection badge, quick Call/Safety buttons) -> full-height flex chat log -> sticky bottom composer anchored smoothly above keyboard.
2. **Key Components:** `<MatchStateHero />`, `<PartnerHeaderCard />`, `<ChatMessageBubble />` (`self` teal-tinted right bubble / `partner` `Surface 2` left bubble + delivery state `Sending…` / `Delivered` / retry button), `<ChatComposer />` (400-char limit meter in `--font-mono`), `<MatchActionBar />`, `<SafetyDrawer />`.
3. **Interaction Behavior:** Auto-scroll chat cleanly to latest message only when already near bottom (showing `"New messages ↓"` pill if user scrolled up reading earlier text); `Enter` sends on desktop (`Shift+Enter` newline); Skip cooldown disables cleanly with live monospace countdown badge.
4. **Responsive Adaptations:** Desktop `>= 1024px`: split media+controls & chat column eliminating stacked vertical scrolling; Mobile `< 1024px`: single focused messaging thread with collapsible call banner/PiP so 65%+ viewport stays dedicated to conversation.
5. **Accessibility Requirements:** `aria-live="polite"` region announcing match start, partner leave, and server shutdown reasons; explicit readable timestamps + sender labels (`You` / Partner) rather than relying solely on bubble alignment or color; minimum `44px` tap height on composer send/audio/video buttons.
6. **Loading / Empty / Success / Error States:** Newly matched room opens with calm privacy banner (`"Messages in this session are ephemeral and clear when the match ends"`); failed message send attaches inline `"Not sent · Retry"` affordance without losing typed text; match-end displays concise ended reason card (`left`, `skipped`, `partner_left`, `service_error`, `server_shutdown`) preserving existing test strings.

### Screen G — Real-Time Audio & Video Calling (`CallPanel.jsx`, `call-protocol.js`)

1. **Layout & Visual Hierarchy:** Clean stage card (`Surface 2`, `16px` radius) preserving `[data-call-status="IDLE|OUTGOING|INCOMING|CONNECTING|CONNECTED|ENDING|ENDED|FAILED"]`:
   - **Audio / Ringing (`OUTGOING`, `INCOMING`, `CONNECTING`):** Centered monogram avatar with soft animated acoustic halo, partner name, media type badge (`Audio call` / `Video call`), `45s` ring timer context (`DEFAULT_CALL_RING_TIMEOUT_MS`), and distinct high-contrast circular controls (`Accept` emerald `48px`, `Decline` crimson `48px`, or `Cancel`).
   - **Video Connected (`CONNECTED`):** Primary `16:9` remote canvas (`Surface 0` letterbox frame with subtle corner badge `Partner live`) + inset self-preview **In-App PiP tile** (`120px–144px` width, draggable/snappable to bottom-right or top-right corner, hidden/flipped away from open drawers cleanly so chat and remote video never collide) + centered pill-shaped floating Media Control Dock (`44px+` circular icon buttons: `Mic toggle`, `Camera toggle`, `Leave/End` crimson pill, `Shortcuts` hint).
2. **Key Components:** `<CallStage />`, `<VideoTile />` (`remote` spotlight + `local` PiP), `<IncomingCallCard />`, `<CallControlDock />` (circular icon buttons with `aria-pressed` & visible tooltips), `<DeviceStatusNotice />`.
3. **Interaction Behavior:** Keyboard shortcuts (`M` mute/unmute, `V` camera toggle, `C` focus/toggle chat) active only when focus is NOT inside a text input/textarea; `45s` ring timeout gracefully transitions UI to `ENDED`/`IDLE` with explanatory toast; permission denial renders plain-English recovery card (`"Camera/microphone permission was denied — allow access in your browser bar or switch to audio/text"`).
4. **Responsive Adaptations:** Desktop (`>= 1024px`): Call stage sits cleanly beside Chat inside Screen F's split layout (or expands to theater spotlight toggle); Mobile (`< 640px`): Remote video occupies compact `42dvh` top stage with `108px` bottom-right local PiP + dock pinned below video while chat composer stays usable beneath without modal blocking.
5. **Accessibility Requirements:** Spoken announcements via `aria-live="assertive"` for `"Incoming audio call"` / `"Incoming video call"` and `aria-live="polite"` for `"Call connected"` / `"Microphone muted"`; every circular media icon button carries both `aria-label` + visible text/tooltip + `aria-pressed`; minimum `44 × 44 px` touch hitboxes.
6. **Loading / Empty / Success / Error States:** `CONNECTING` shows clear pulsing `"Connecting media…"` shimmer overlay; remote muted/camera-off displays clean centered avatar slate instead of broken black rectangle; `FAILED` presents non-alarming error reason (`call:rejected` reasons `declined`, `busy`, `unsupported`, `permission_denied`, disconnect) with clean return to text chat.

### Screen H — Safety Actions, Admin Moderation & Notifications/Settings (`SafetyActions.jsx`, `AdminModerationPanel.jsx`)

1. **Layout & Visual Hierarchy:**
   - **Safety Actions (`SafetyActions.jsx`):** Triggered cleanly from Match header or Partner modal as `<BottomSheet>` (mobile) / `<Dialog>` (desktop) rather than stretching inline below chat! Covers concise `Block student` confirmation + 7-category structured `Report` selector (`spam`, `harassment`, `hate_or_discrimination`, `sexual_content`, `threat_or_safety`, `suspected_underage`, `other` from `REPORT_CATEGORIES`) + optional note field.
   - **Admin Moderation Console (`AdminModerationPanel.jsx`):** Restyled onto exact Obsidian Scholar tokens: top KPI filter bar (`ALL`, `OPEN`, `REVIEWING`, `RESOLVED`, `DISMISSED` + page size `10 | 25` + cursor pagination controls) -> master-detail grid (`340px` crisp queue list with status pill + monospace timestamp -> detail inspection pane with semantic `<dl>` metadata, action bar for `MODERATION_ACTIONS`, and inline safety confirmation box guarding irreversible `Suspend account` / `Dismiss`).
   - **Notifications & Account Settings (`Proposed`):** Unified top-right non-blocking `<ToastRegion />` for transient confirmations (`Profile saved`, `Blocked`, `Report submitted`, `Connection restored`); dedicated read-only Session & Privacy summary inside `Account` sheet/settings.
2. **Key Components:** `<SafetyDialog />`, `<ReportCategoryRadioList />`, `<AdminQueueLayout />`, `<ModerationDecisionBar />`, `<ToastRegion />`, `<BlockedListPlaceholder />` (read/unblock UI explicitly gated behind missing backend `unblock` endpoint).
3. **Interaction Behavior:** Preserve idempotent `operationId` retry guidance (`WRITE_OUTCOME_UNKNOWN`, `REVIEW_CONFLICT`, `SELF_SUSPENSION_NOT_ALLOWED`); confirmation dialog prevents accidental click-throughs on suspension.
4. **Responsive Adaptations:** Admin master-detail stacks cleanly below `860px` with explicit `"← Back to queue"` button when inspecting a report on mobile; Safety sheet spans comfortable full-width bottom sheet on mobile (`padding-bottom: env(safe-area-inset-bottom)`).
5. **Accessibility Requirements:** Status badges pair text labels (`OPEN`, `REVIEWING`, `RESOLVED`, `DISMISSED`) with distinct icon glyphs + colors; `<ToastRegion />` uses `role="status"` (`aria-live="polite"`) for confirmations and `role="alert"` (`aria-live="assertive"`) only for failures requiring user action.
6. **Loading / Empty / Success / Error States:** Skeleton queue rows during fetch; empty filter queue shows clear reset cue; conflict errors (`REVIEW_CONFLICT`) highlight a crisp `"Reload latest report"` button directly inside the alert banner.

---

## 6. Reusable UI Component Architecture

To eliminate duplication across `App.jsx`, `ProfileDiscoveryPanel.jsx`, `MatchmakingPanel.jsx`, and `AdminModerationPanel.jsx` **without breaking existing Node `--test` SSR contracts**:

```text
frontend/src/
  styles/
    tokens.css                 # Surface ladder, colors, radii, typography, z-layers, motion
    base.css                   # Resets, scrollbars, focus-visible ring, reduced-motion rules
    components.css             # Shared primitive + shell styles replacing monolithic blocks gradually
  components/ui/
    Icon.jsx                   # Single curated 1.75px inline SVG sprite/registry (aria-hidden support)
    Button.jsx                 # Variants: primary | secondary | ghost | danger; sizes: sm | md | dock-round
    Badge.jsx                  # Semantic status + campus + interest pills (6px radius or pill)
    Card.jsx                   # Surface-1 / Surface-2 containers with hairline border tokens
    Input.jsx                  # Input, Textarea, Select wrappers with unified error/helper aria wiring
    Dialog.jsx                 # Modal / responsive mobile BottomSheet with Escape + focus trap/restore
    Skeleton.jsx               # Text lines, circular/monogram, student card & queue row skeletons
    Toast.jsx                  # ToastProvider + ToastRegion (polite/assertive queueing, pause-on-hover)
    AvatarMonogram.jsx         # Deterministic slate/teal initial circle with optional live ring
    EmptyState.jsx             # Icon + concise title + explanatory line + optional recovery action
  components/shell/
    AppShell.jsx               # Responsive desktop left rail + mobile compact header & fixed bottom tabs
    NavigationConfig.js        # Single tab source of truth + hash/route sync helpers
```

> [!IMPORTANT]
> **Critical Architectural Guardrail:** Existing unit tests (`profile-discovery.test.js`, `matchmaking-ui.test.js`, `admin-moderation.test.js`, `webrtc-call.test.js`) exercise pure SSR rendering helpers (including `renderProfileDiscoveryView` and sibling view renderers). All visual primitives MUST remain pure React/ESM (`renderToStaticMarkup`-safe without browser-only DOM globals at module top level) and retain every existing pure SSR export signature and `data-*` attribute.

---

## 7. Motion, Interaction & Micro-Feedback Guidelines

| Interaction Trigger | Intended Visual Feedback | Duration & Curve | `@media (prefers-reduced-motion: reduce)` Fallback |
| --- | --- | --- | --- |
| **Primary / Secondary Button Press** | Subtle `1px` depth compression (`scale(0.98)`) + hairline border brighten | `100ms` `--ease-out` | Border/background color change only (no `transform`) |
| **Tab Navigation Switch** | Content cross-fade + hairline indicator bar shift | `160ms` `--ease-out` | Instant swap (`0ms`), static active border |
| **Discovery Card Hover** | Surface elevation step `Surface 2 -> Surface 3` + border `--border-strong` | `150ms` `--ease-out` | Static subtle border contrast boost |
| **Dialog / Sheet Open & Close** | Backdrop opacity `0 -> 1` + card `translateY(8px) scale(0.99) -> identity` | `180ms` `--ease-out` | Pure `100ms` opacity fade only |
| **Skeleton Loading Shimmer** | Low-contrast diagonal luminance sweep across `--surface-2` blocks | `1.4s` linear subtle | Static muted `--surface-2` tint (zero sweep animation) |
| **Search Queue / Ringing Halo** | Gentle expanding `1px` teal/emerald ring `opacity: 0.45 -> 0` around center emblem | `1.8s` ease-out | Static solid colored badge dot (`Searching…` / `Ringing…`) |
| **Incoming Call Attention** | Soft acoustic pulse on Accept circle + status border tint | `1.6s` subtle | Static high-contrast emerald ring + `Incoming call` label |
| **Toast Enter / Auto-Dismiss** | Slide in `12px` from bottom/corner + fade out on dismiss | `180ms` `--ease-out` | `100ms` opacity dissolve; persistent close button on hover/focus |
| **Chat Message Append** | Gentle `6px` upward opacity settle for newly arrived bubbles | `120ms` `--ease-out` | Immediate insertion |

**Reduce Transparency Compliance:** Provide explicit fallback (`@media (prefers-reduced-transparency: reduce)`) upgrading semi-transparent `--surface-overlay` / frosted media controls to solid `--surface-1` / `--surface-2` so text contrast never blurs.

---

## 8. Accessibility & Inclusive Design Requirements

1. **Keyboard Navigation & Order Parity:** Visual order MUST match DOM focus order. Do not use CSS `order` alone on `.matchmaking-grid` to push `<aside>` to the bottom of mobile screens (which scrambles Tab order). Instead, render a dedicated compact top mobile header + bottom `<nav>` outside `<main>` or synchronize responsive layout cleanly inside `AppShell`.
2. **Focus Visibility:** Apply `:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }` globally across buttons, links, checkboxes, chips, cards, and media dock controls; disable ugly default browser focus rings only when `:focus:not(:focus-visible)` applies.
3. **Touch Target Minimum (`44 × 44 px`):** Every interactive icon button (modal close, mute/camera circular buttons, filter reset chips, toast dismiss, mobile tab items) enforces minimum `min-width: 44px; min-height: 44px` via padded hitboxes even when visible SVG artwork is `18px–20px`.
4. **Live Regions & Screen Reader Polish:**
   - Dedicated `aria-live="polite"` announcer for chat delivery updates, search duration milestones, and tab changes.
   - `aria-live="assertive"` (`role="alert"`) strictly reserved for incoming call invitations, auth/OTP validation failures, and destructive connection termination notices.
5. **Contrast & Color Independence:** Never convey `Live`, `Paused`, `Blocked`, `Resolved`, or `Mute` solely by dot color—always pair semantic color with concise text label or accessible `aria-label` + distinct shape/icon.
6. **Zero Raw Browser Dialogs:** Keep all confirmations (Block, Report, Suspend, Dismiss) inside trapped React `<Dialog>` / `<BottomSheet>` components.

---

## 9. Responsive & Mobile-First Architecture

| Breakpoint Tier | Layout Strategy | Navigation Mechanics | Match + Video Call Adaptation |
| --- | --- | --- | --- |
| **Compact Mobile (`320px–359px`)** | `12px` outer gutter; single-column cards; `14px`–`15px` dense readable text; full-width stacked modal buttons. | Top `52px` compact identity bar + bottom 4-tab bar with abbreviated safe labels (`11px`). | Collapsed call card or `36dvh` remote video + `92px` PiP + sticky 1-line chat composer. |
| **Standard Phone (`360px–639px`)** | `16px` gutter; single-column Discover cards; 2-column form meta where roomy (`Year` + `Dept`). | Top `56px` utility bar (`brand`, page title, dot, Account drawer) + bottom `56px + safe-area` nav bar. | `40dvh` remote video stage + corner `108px` draggable PiP + centered 3-button dock + scrolling chat beneath. |
| **Large Phone / Small Tablet (`640px–859px`)** | `20px` gutter; 2-column Discover card grid; slide-over side filters. | Top utility header + bottom tab bar (transitioning at `860px`). | Side-by-side local/remote video tiles above clean `280px` chat thread. |
| **Tablet / Narrow Desktop (`860px–1023px`)** | `220px` persistent left sidebar rail + fluid `minmax(0, 1fr)` workspace; 2-column Discover grid. | Left sidebar (`Discover`, `Profile`, `Privacy`, `Chats`, `#moderation` if active) + bottom utility card. | Stacked Call Stage (`max 340px` height) above flex chat workspace. |
| **Desktop (`1024px–1279px` & `1280px+`)** | `240px` left sidebar rail + `max-width: 1200px` centered canvas; 3-column Discover grid; Master-Detail Admin Queue. | Persistent left sidebar rail + keyboard focus continuity (`Skip to content`). | **Side-by-side split:** Left `flex: 1` full-height ephemeral Chat stream + Right `360px–390px` Call Media Stage & Match Controls. |

**Mobile Keyboard Safety:** Use dynamic viewport units (`min-height: 100dvh`) for active Match/Call mobile sheets so virtual software keyboards shrink the scrollable `.matchmaking-chat-log` seamlessly without hiding `.matchmaking-chat-input`.

---

## 10. Prioritized 10-Stage Implementation Roadmap

All stages preserve existing backend contracts (`backend/src/*`) unless explicitly tagged under **Optional Backend Dependencies**. Pinned selectors checked by existing Playwright E2E specs (`frontend/e2e/01`–`09`) and Node unit tests (`frontend/tests/*.test.js`) are explicitly guarded in every stage.

### Stage 1 — Visual Asset Harmonization & Typography Preconnect
- **Scope:** Update `frontend/public/chatzy-symbol.svg` palette from violet (`#A778FF -> #20D3DA`) to slate+teal (`#0f172a` / `#6de3cf` -> `#38bdf8`); replace purple `#100e3a` `chatzy-home.png` asset (or swap to crisp vector-DOM hero preview component); move Google Fonts (`Manrope`, `DM Sans`, plus `JetBrains Mono`) to `index.html` preconnect links matching `_headers` CSP (`fonts.googleapis.com` / `fonts.gstatic.com`).
- **Target files:** `frontend/public/chatzy-symbol.svg`, `frontend/public/chatzy-home.png`, `frontend/index.html`, `frontend/src/styles.css`.
- **Dependencies:** None (pure frontend assets).
- **Acceptance criteria:** Landing hero, SVG favicon, and signed-in app share one slate/teal color system; zero CSP violations under `frontend/public/_headers`.
- **Tests to run:** `npm --prefix frontend test` (specifically `hosting-stage2.test.js`), `npm --prefix frontend run test:e2e -- e2e/01-phase0-and-auth.spec.js`.
- **Regression risks:** Ensure `_headers` `Cache-Control` and `Content-Security-Policy` tests in `frontend/tests/hosting-stage2.test.js` remain green if font domains stay strictly `fonts.googleapis.com` / `fonts.gstatic.com`.

### Stage 2 — Design Tokens, Surface Ladder & Structural Radius Reset
- **Scope:** Split or expand `styles.css` with Section 4 tokens (`--surface-0..3`, `--border-hairline`, `--radius-xs..lg`, `--font-mono`, legacy aliases `--surface-card`, etc.), retire heavy `0 22px 64px` shadows on resting panels, and enforce uniform `:focus-visible` `2px` rings and `@media (prefers-reduced-motion: reduce)`.
- **Target files:** `frontend/src/styles/tokens.css` (new), `frontend/src/styles/base.css` (new), `frontend/src/styles.css`, `frontend/src/main.jsx`.
- **Dependencies:** Stage 1 complete.
- **Acceptance criteria:** All text/surface/border tokens meet contrast targets; legacy aliases keep SSR/test class contracts intact.
- **Tests to run:** `npm --prefix frontend test`, visual baseline screenshots across `375px` & `1280px`.
- **Regression risks:** Any removed class token referenced directly in CSS-dependent Playwright layout visibility checks (`01`–`09`); keep legacy class names mounted cleanly until Stage 4–9 migrate them.

### Stage 3 — Core Accessible UI Primitives (`Icon`, `Button`, `Badge`, `Dialog`, `Skeleton`, `Toast`)
- **Scope:** Build `frontend/src/components/ui/*` primitives (`Icon.jsx`, `Button.jsx`, `Badge.jsx`, `Card.jsx`, `Input.jsx`, `Dialog.jsx`, `Skeleton.jsx`, `Toast.jsx`, `AvatarMonogram.jsx`, `EmptyState.jsx`), enforcing `>= 44px` touch targets, `aria-hidden` SVG icons, and SSR (`renderToStaticMarkup`) safety.
- **Target files:** `frontend/src/components/ui/*`, `frontend/src/styles/components.css` (new).
- **Dependencies:** Stage 2 tokens.
- **Acceptance criteria:** Unit tests verify Dialog Escape/focus return, Toast `aria-live` announcements, SSR purity (zero top-level `window`/`document` dereference).
- **Tests to run:** New `frontend/tests/ui-primitives.test.js` + `npm --prefix frontend test`.
- **Regression risks:** Introducing browser globals (`window.matchMedia`, `document.activeElement`) outside `useEffect` breaks Node `--test` SSR helpers! Guard every browser call carefully.

### Stage 4 — Post-Login Navigation Shell & Mobile Order Fix (`AppShell`)
- **Scope:** Refactor signed-in wrapper in `App.jsx` into `<AppShell>`: persistent `240px` desktop rail + mobile compact top header & fixed bottom 4-tab bar + hash/route sync (`/discover`, `/profile`, `/privacy`, `/chats`, `#moderation`), preserving `.matchmaking-account-card` & `.socket-row` semantics cleanly for desktop account drawer/card so mobile lands straight on content at `y = 0`.
- **Target files:** `frontend/src/App.jsx`, `frontend/src/components/shell/AppShell.jsx` (new), `frontend/src/styles.css`.
- **Dependencies:** Stages 2–3.
- **Acceptance criteria:** On `375px` phone, Discover heading + first filter/card sit visible above fold right after sign-in; keyboard Tab order matches visual order top-to-bottom on both mobile and desktop; `.socket-row` continues reporting `paused on server` cleanly when disconnected.
- **Tests to run:** `npm --prefix frontend test`, Playwright `01-phase0-and-auth.spec.js`, `02-matchmaking.spec.js`, `09-student-journeys.spec.js`.
- **Regression risks (HIGH):** Playwright tests look for `.matchmaking-account-card`, `.socket-row`, and tab buttons `Discover`, `Profile`, `Privacy`, `Chats` (`#moderation`). Preserve exact text labels and semantic selectors across responsive layout containers.

### Stage 5 — Public Hero & OTP Authentication Modal Polish
- **Scope:** Upgrade Landing Hero (harmonized interactive slate/teal preview, crisp `.hero-join` button, 3 concise campus trust points) and OTP Auth Dialog (2-step progress indicator, monospace OTP code formatting with `tabular-nums`, inline cooldown badge, global toast on success/cold-start notice).
- **Target files:** `frontend/src/App.jsx`, `frontend/src/styles.css`.
- **Dependencies:** Stages 1–4.
- **Acceptance criteria:** Auth modal passes Tab trap, Escape restore, 60s resend cooldown, and cold-start timeout clarity cleanly across `320px–1440px`.
- **Tests to run:** `frontend/tests/cold-start-recovery.test.js`, Playwright `01-phase0-and-auth.spec.js`, `09-student-journeys.spec.js`.
- **Regression risks:** Pin `.hero-join`, `#displayName`, `#collegeEmail`, `#verificationCode`, `#collegeEmailHint`, and existing `aria-label` strings verbatim.

### Stage 6 — Student Discovery Grid, Skeletons & Classmate Detail Sheet
- **Scope:** Upgrade `ProfileDiscoveryPanel.jsx` `'discover'` section with skeleton loading cards, crisp `DiscoveryFilterBar` (mobile swipeable interest chips + `All colleges | My college` segmented control), redesigned `StudentCard` with `AvatarMonogram` and clean scannable department/year + interest chips, and polished `.profile-detail-overlay` / `.profile-detail-dialog` classmate sheet.
- **Target files:** `frontend/src/profile/ProfileDiscoveryPanel.jsx`, `frontend/src/styles.css`.
- **Dependencies:** Stages 2–4.
- **Acceptance criteria:** Skeletons match final grid geometry without layout shift; card titles/tags remain factual (zero `"verified student"` or `"verified 18+"` phrasing); Escape/Close returns focus to clicked card button.
- **Tests to run:** `frontend/tests/profile-discovery.test.js` (strictly verify banned-copy regexes `/verified student|verified 18\+/i` do not match!), `npm --prefix frontend run test:e2e -- e2e/09-student-journeys.spec.js`.
- **Regression risks:** Preserve `[data-profile-section="discover"]`, `.discovery-card`, `.profile-detail-overlay`, `.profile-detail-dialog`, and keep factual campus/profile copy cleanly free of `/verified student|verified 18\+/i` phrasing checked by `profile-discovery.test.js`.

### Stage 7 — Profile Editor Completeness & Privacy Cards
- **Scope:** Decompose `'profile'` and `'privacy'` forms in `ProfileDiscoveryPanel.jsx` into scannable sections with a factual completeness indicator (`N of 5 fields completed`), interactive accessible `<InterestChipGroup>`, refined `VISIBILITY_OPTIONS` radio cards, sticky dirty-state save bar, and global `<Toast>` confirmation.
- **Target files:** `frontend/src/profile/ProfileDiscoveryPanel.jsx`, `frontend/src/styles.css`.
- **Dependencies:** Stages 3–4, 6.
- **Acceptance criteria:** Validation hints (`graduationYear`, required `displayName`) focus/announce properly; saving disables duplicates cleanly and surfaces non-blocking toast + inline state notice.
- **Tests to run:** `frontend/tests/profile-discovery.test.js`, Playwright `09-student-journeys.spec.js`.
- **Regression risks:** Keep `[data-profile-section="profile"]`, `[data-profile-section="privacy"]`, form field IDs/names, and `renderProfileDiscoveryView` SSR export intact.

### Stage 8 — Split Desktop Match/Chat Workspace & Mobile Composer Ergonomics
- **Scope:** Redesign `MatchmakingPanel.jsx` across all `data-screen` states (`disabled`, `idle_none`, `queued`, `matching`, `matched`, `ended_idle`, `unavailable`, `status_timeout`, `other_owner`): calm centered hero cards when idle/queued, and `1024px+` split pane (`flex: 1` Chat stream + `360px–400px` Partner/Call/Match Utility panel) vs sticky bottom composer on mobile (`100dvh`), plus monospace `0/400` counter and scroll-to-bottom `"New messages"` pill.
- **Target files:** `frontend/src/matchmaking/MatchmakingPanel.jsx`, `frontend/src/styles.css`.
- **Dependencies:** Stages 2–4.
- **Acceptance criteria:** Zero raw `RECOVERING`/`DRAINING` enum leaks; ended reason codes (`left`, `skipped`, `partner_left`, `service_error`, `server_shutdown`) render accurately; `.matchmaking-chat-log` & `.matchmaking-chat-input` behave fluidly across phone keyboards and desktop monitors.
- **Tests to run:** `frontend/tests/matchmaking-ui.test.js`, `matchmaking-chat.test.js`, `matchmaking-state*.test.js`, Playwright `02-matchmaking.spec.js`, `04-browser-lifecycle.spec.js`, `05-real-runtime.spec.js`, `06-concurrent-cleanup.spec.js`.
- **Regression risks:** Preserve `[data-screen="..."]`, `.matchmaking-chat-log`, `.matchmaking-chat-input`, and pure SSR view-helper output compatibility cleanly.

### Stage 9 — Audio/Video Call Stage, Circular Dock & Non-Colliding Corner PiP
- **Scope:** Redesign `CallPanel.jsx` across all 8 `data-call-status` states (`IDLE`..`FAILED`): soft acoustic ring halo during `OUTGOING`/`INCOMING`, clean remote spotlight tile + corner-snappable local PiP (`108px–144px` capped so it never blocks chat or controls), circular `44px+` dock controls (`Mute`, `Camera`, `Accept`, `Decline`, `End`) with icon + label/tooltip and `M`/`V`/`C` keyboard shortcuts, and actionable permission-denied recovery UI.
- **Target files:** `frontend/src/matchmaking/CallPanel.jsx`, `frontend/src/matchmaking/MatchmakingPanel.jsx`, `frontend/src/styles.css`.
- **Dependencies:** Stages 3, 8.
- **Acceptance criteria:** Dual WebRTC call streams fit comfortably on mobile (`375px`) and desktop (`1280px`); all call buttons retain `aria-label` + accessible state; zero mention of `STUN`/`TURN` plumbing or raw call UUIDs in UI copy.
- **Tests to run:** `frontend/tests/webrtc-call.test.js`, Playwright `07-webrtc-calling.spec.js`, `08-webrtc-cross-browser.spec.js`.
- **Regression risks:** Preserve `[data-call-status="..."]`, `video` element selectors, and call control button accessibility names checked by Playwright WebRTC suites.

### Stage 10 — Safety Sheet Drawer, Admin Moderation Alignment & Final E2E Sweep
- **Scope:** Move `SafetyActions.jsx` report/block confirmations into `<Dialog>` / `<BottomSheet>` (preserving `[data-safety-target]` contracts); restyle `AdminModerationPanel.jsx` queue, filters, `<dl>` detail cards, and confirm boxes onto Section 4 surface tokens; run complete frontend unit + E2E Playwright audit across mobile (`375×812`) & desktop (`1280×800`) including Reduced Motion checks.
- **Target files:** `frontend/src/matchmaking/SafetyActions.jsx`, `frontend/src/safety/AdminModerationPanel.jsx`, `frontend/src/styles.css`.
- **Dependencies:** Stages 3–9.
- **Acceptance criteria:** Complete `npm --prefix frontend test` (`12` test suites + new UI primitive suite) and relevant `frontend/e2e/01`–`09` Playwright suite pass cleanly with zero layout overflow (`320px–1440px`) and clean git formatting diff.
- **Tests to run:** Full `npm --prefix frontend test` and Playwright offline suite (`01`–`09`).
- **Regression risks:** Preserve `[data-safety-target]`, exact moderation status badges (`OPEN`, `REVIEWING`, `RESOLVED`, `DISMISSED`), and uncertain write recovery notices (`WRITE_OUTCOME_UNKNOWN`).

### Optional Backend & Infrastructure Enhancements (Explicitly Separate from Frontend Stages 1–10)
1. **Admin capability flag on `GET /api/auth/me`:** Exposing a boolean admin/moderator claim allows `AppShell` to show/hide a `Moderation` rail entry cleanly instead of relying strictly on `#moderation`.
2. **Blocked-users list & Unblock API:** Enabling a `Blocked accounts` settings view requires backend endpoints beyond the current `safety:block` socket mutation.
3. **Notification center persistence:** Cross-session unread notifications require backend storage; Stage 3/10 `<ToastRegion />` covers client-session feedback cleanly today.
4. **Matchmaking & Staging Infra Readiness (Blocked externally per Step 1.23P / Step 1.35):** Enabling `MATCHMAKING_ENABLED=true` and deploying publicly remain gated on zero-cost/staging cloud provisioning, TURN server provisioning for symmetric NAT traversal, and Resend verified domain email setup.

---

## 11. Risks, Tradeoffs & Unresolved Questions

### Verified Design & Engineering Tradeoffs
1. **Single Monolithic `styles.css` vs Modular CSS (`tokens.css` / `components.css`):** Splitting `frontend/src/styles.css` via standard CSS imports in `main.jsx` adds zero runtime JS overhead (unlike Tailwind build rewiring or runtime CSS-in-JS) while breaking 2,287 lines into maintainable layers. *Tradeoff:* SSR unit tests calling `renderToStaticMarkup` do not execute CSS, so selector continuity must still be checked carefully via Playwright E2E.
2. **Self-Hosted WOFF2 vs `fonts.googleapis.com` under `_headers`:** `_headers` currently permits Google Fonts CDN cleanly; self-hosting `Manrope`, `DM Sans`, and `JetBrains Mono` in `frontend/public/fonts/` eliminates external font network latency/CSP external origins later, but requires checking bundle weight and updating `hosting-stage2.test.js` only if CSP changes.
3. **Responsive Nav DOM Parity (`Desktop Left Rail` vs `Mobile Bottom Bar`):** Rendering separate semantic `<nav>` regions toggled by CSS/media breakpoint or keeping one clean `<AppShell>` ensures Tab focus order never jumps backwards on mobile—cleaner and safer than CSS `order: -1` hacks.
4. **Split Call + Chat vs Fullscreen Video Theater:** Defaulting desktop `1024px+` `MATCHED` view to side-by-side (`Chat left` + `Call/Partner right`) prioritizes ChatZy's primary text+voice campus workflow while optionally letting a user expand video cleanly with one toggle click.

### Open Decisions Requested Before Stage 1 Implementation
1. **Landing Artwork Asset (`chatzy-home.png`):** Do you approve replacing the static `#100e3a` raster (`frontend/public/chatzy-home.png`) with either (a) a newly generated slate-and-teal campus mockup PNG matching Obsidian Scholar or (b) a crisp interactive vector/DOM component preview card inside `App.jsx`?
2. **Font Source Choice (`JetBrains Mono`):** Keep Google Fonts `<link>` in `index.html` (already permitted by `frontend/public/_headers`) or bundle self-hosted `.woff2` font files directly into `frontend/public/`?
3. **Opportunistic Profile Fetch:** Should `AppShell` prefetch the signed-in student's profile on login (to show accurate profile completeness or onboarding prompt immediately) even though the student initially lands on `Discover`? *(Note: adds 1 lightweight GET on initial workspace mount.)*
4. **Mobile Bottom Tab Bar Copy:** Keep exact tab text (`Discover`, `Profile`, `Privacy`, `Chats`) on both desktop rail and mobile bottom bar so existing accessible role locators in Playwright (`getByRole('button', { name: ... })`) never diverge.

---

## 12. Final Design Approval Checklist

Before transitioning from Step 1.40 (`documentation only`) into implementation **Stage 1**:
- [ ] Operator approves **Obsidian Scholar (Editorial Slate & Bioluminescent Teal)** direction and token scale.
- [ ] Operator confirms asset harmonization choice for `chatzy-symbol.svg` and `chatzy-home.png`.
- [ ] Operator confirms desktop left rail + mobile compact top header / bottom 4-tab bar layout direction.
- [ ] Operator confirms desktop `1024px+` split-pane Match/Call + Chat architecture and mobile PiP + sticky composer layout.
- [ ] Operator approves preserving `render*View()` SSR signatures and pinned Playwright E2E test selectors across all 10 stages.

**Final Recommendation & Status:** `STEP1.40_BLUEPRINT_READY_FOR_REVIEW`  
Proceed to **Stage 1** only after explicit operator review and approval of the open decisions above.
