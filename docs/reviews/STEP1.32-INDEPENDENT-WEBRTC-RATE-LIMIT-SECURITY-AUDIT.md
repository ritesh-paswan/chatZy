# Step 1.32 — Independent WebRTC Rate-Limit Security Audit

**Date:** 2026-12-25  
**Branch:** `feature/phase1-step1.6`  
**Audit Scope:** Adversarial review of Step 1.31 WebRTC rate-limit remediation for bypasses, payload type confusion, memory growth, accounting errors, flood resilience, and multi-call regressions  
**Final Decision:** `STEP1.32_AUDIT_PASS_WITH_BLOCKERS` *(all three newly identified Step 1.31 hardening gaps remediated and verified across `141/141` gateway/call tests, `925/925` backend tests, `129/129` frontend tests, and `6/6` Chrome/Edge/Chromium E2E tests; cross-network/TURN/mobile external items from Step 1.30 remain outside local verification)*

---

## 1. Executive Summary

An independent adversarial audit of Step 1.31 identified **three genuine security/hardening defects (`F-1.32-1`, `F-1.32-2`, `F-1.32-3`)**:

1. **`F-1.32-1` (HIGH):** `events.js` previously allowed *any* non-array plain object named `'call:ice'` with 3 arguments to enter the privileged `32/10s` `ICE_PACKETS_PER_10S` bucket—including malformed ICE objects (`{}`, extra fields, oversized candidates `>1024 B`, prototype/getter traps), `IDLE`/`QUEUED` unmatched accounts, secondary non-owner tabs, stale `epoch`/`matchId` frames, and disallowed `Origin` sockets.
2. **`F-1.32-2` (MEDIUM):** Valid `call:ice` frames previously bypassed global combined connection flood accounting, allowing up to `20 + 32 = 52` packets before warning (`54` before close).
3. **`F-1.32-3` (LOW):** `GatewayRates.#packets` lacked explicit `capacity` bounds and incremental `sweep()` cleanup for standalone callers omitting explicit `close()`.

All three findings were remediated cleanly in `backend/src/matchmaking/gateway-policy.js` and `backend/src/matchmaking/events.js` without relaxing any quota, payload bound, auth fence, or legitimate 3-call WebRTC flow, and verified with adversarial Socket.IO loopback tests and full regression suites.

---

## 2. Verification Against All 12 Audit Requirements

| # | Audit Requirement | Pre-Audit Finding | Post-Remediation Verified Status |
|---|---|---|---|
| 1 | Valid ICE & global packet flood protection | Bypassed combined cap (`20 + 32`) | **Pass (`F-1.32-2` fixed):** Added `GLOBAL_PACKETS_PER_10S = 48` checking `c.times.length + c.iceTimes.length >= 48` with shared `violations >= 3` disconnect |
| 2 | Malformed ICE cannot enter privileged ICE bucket | **Defect (`F-1.32-1`):** `{}`, `{ extra: 1 }`, oversized `>1024 B` objects entered `ICE_PACKETS_PER_10S` | **Pass:** `events.js` runs strict `parseCallEvent('call:ice', ...)` + active matched-owner checks synchronously BEFORE selecting the ICE bucket |
| 3 | Argument-count variations & missing `ack` callbacks | Rejected to control bucket / `INVALID_PAYLOAD` | **Pass:** Enforces `packet.length === 3 && typeof packet[2] === 'function'`; extra args or missing ack enter `20/10s` control bucket & disconnect at `#23` |
| 4 | Payload type confusion (`arrays`, `null`, oversized objects, getters, bad candidates) | Partially blocked (non-objects blocked; malformed objects entered ICE bucket) | **Pass:** Strings, `null`, arrays, `{}` empty objects, extra keys, getters/accessors, `>1024` char candidates, `>2048 B` payloads, bad UUIDs, and out-of-range `sdpMLineIndex` fail `parseCallEvent` synchronously and hit `20/10s` control limit |
| 5 | Per-connection ICE isolation & non-resettable across reconnect | Isolated per `socket.id`; account `charge()` persisted across reconnect | **Pass:** Verified secondary non-owner tab (`aSecondary`) on active user hits its own `20/10s` cap and disconnects without touching owner `a`, while `userId` quotas persist across reconnects |
| 6 | Shared violation counter disconnects abusive connections | Shared `violations >= 3` | **Pass:** Verified across pure control floods (`#23`), pure valid-ICE floods (`#35`), malformed ICE floods (`#23`), and mixed control+ICE global floods (`#48+`) |
| 7 | Control events cannot consume or reset ICE accounting unexpectedly | Separate `c.times` / `c.iceTimes`; strikes shared | **Pass:** Verified control events never mutate `c.iceTimes` and `sweep()` retains active `c.violations > 0` strikes |
| 8 | `invite`, `accept`, `offer`, `answer`, `reject`, `end` quotas intact | `4/10s` & `12/60s`, `6/10s`, `4/10s`, `4/10s`, `6/10s`, `8/10s` | **Pass:** Verified unit boundary assertions for every call event plus `account: 60/60s` |
| 9 | Simultaneous ICE + control floods | Independent (`52+` window) | **Pass:** Caught at `GLOBAL_PACKETS_PER_10S` (`48`) + shared `c.violations >= 3` disconnect |
| 10 | Rate-limit cleanup on disconnect & connection replacement | `detach(id)` deletes `rates.close(id)` | **Pass:** Verified `rates.gauges().connections === 0` after shutdown and `assertZeroResidue()` across matches, disconnects, and floods |
| 11 | Memory growth, unbounded maps, stale entries | **`F-1.32-3`:** Standalone `#packets` had no `capacity` cap or `sweep()` | **Pass:** Enforced `this.#packets.size >= this.capacity` fail-closed (`close: true`), plus bounded O(1) `#packetCursor` `sweep()` (32 entries/tick) pruning expired zero-strike entries |
| 12 | Legitimate 3-call flows remain successful | Passed | **Pass:** Loopback (`6` chats + `3` 10-ICE video calls inside `<10s`) and Chrome <-> Edge E2E (`12.3s`, zero cooldown sleep) pass with `0` errors |

---

## 3. Remediations Implemented

1. **`backend/src/matchmaking/events.js` (`L164-190`):**
   - Tightened ICE bucket eligibility inside `socket.use((packet, next) => ...)` so `eligibleIcePacket` becomes `true` **only** when:
     - `packet[0] === 'call:ice' && packet.length === 3 && typeof packet[2] === 'function'`
     - Socket is ready, usable, allowed Origin, not closing (`r.ready && this.#usable(r) && !r.closeAfterResponse && !r.overflowClosed && this.origins.has(origin)`)
     - Full synchronous `parseCallEvent('call:ice', packet[1], packet[2])` succeeds without throwing
     - Calling account owns an active match matching both `matchId` and server `epoch` (`acc?.owner?.connectionId === r.socket.id && acc?.state === 'MATCHED' && acc?.matchId === parsedIce.matchId && parsedIce.epoch === this.engine?.state?.epoch`).
   - All other frames—including malformed ICE payloads, idle/queued callers, non-owner secondary tabs, stale `epoch`, and disallowed `Origin` frames—enter the strict `CONTROL_PACKETS_PER_10S` (`20/10s`) bucket.

2. **`backend/src/matchmaking/gateway-policy.js` (`L77-125`):**
   - Added `export const GLOBAL_PACKETS_PER_10S = 48`.
   - Enforced `c.times.length + c.iceTimes.length >= GLOBAL_PACKETS_PER_10S` prior to admitting either control or ICE frames, sharing `++c.violations >= 3` disconnect escalation.
   - Added `#packets.size >= this.capacity` fail-closed capacity guard and incremental O(1) `#packetCursor` sweeping inside `GatewayRates.sweep()` (max 32 entries per call, preserving entries with `c.violations > 0` until `close()`).

3. **Adversarial & Regression Tests Added (`backend/tests/gateway-contract.test.js`, `backend/tests/gateway-calls.test.js`):**
   - Mixed control + ICE hitting `GLOBAL_PACKETS_PER_10S = 48`, standalone `#packets` capacity limit & O(1) `sweep()` retention of violation strikes.
   - Unmatched `IDLE` caller flooding valid-shaped `call:ice` -> blocked at strict `20/10s` control limit (`idleAcks <= 23`, disconnected).
   - Non-owner secondary tab (`aSecondary`) flooding `call:ice` -> blocked at `20/10s` (`secAcks <= 23`, disconnected), primary owner unaffected.
   - Matched owner flooding malformed ICE objects (`{}`, extra key, oversized `candidate > 1024 B`) -> blocked at `20/10s` (`malformedAcks <= 23`, disconnected).
   - Matched owner flooding `36` valid-shaped `call:ice` frames -> soft `RATE_LIMIT_EXCEEDED` above `30/10s` and disconnected cleanly at `#35` with `rates.gauges().connections === 0` after shutdown and `assertZeroResidue`.

---

## 4. Regression Verification Results

All suites below executed cleanly after the final edit (`backend/tests/gateway-calls.test.js`):

| Check | Scope | Passed | Failed | Skipped | Exit Code | Notes |
|---|---|---|---|---|---|---|
| `node --test backend/tests/gateway-calls.test.js backend/tests/gateway-contract.test.js` | Targeted gateway & call signaling security tests | `141` | `0` | `0` | `0` | `850.98ms` |
| `npm --prefix backend test` (`task-11567`) | Complete backend offline suite | `925` | `0` | `0` | `0` | `50611.18ms` |
| `npm --prefix frontend test` (`task-11568`) | Complete frontend offline unit/UI suite | `129` | `0` | `0` | `0` | `35112.79ms` |
| `npm --prefix frontend run test:e2e -- e2e/07-webrtc-calling.spec.js e2e/08-webrtc-cross-browser.spec.js` (`task-11533`) | Chromium + Google Chrome <-> Microsoft Edge E2E (unspaced 3-call burst in `12.3s`) | `6` | `0` | `0` | `0` | `1.1m` (ran post final runtime edit) |
| `git diff --check` | Whitespace & conflict check | — | — | — | `0` | Clean |

---

## 5. External / Unverified Conditions

All local security, rate-limit, resource-cleanup, and single-host browser interoperability checks passed. As documented in Step 1.30, multi-network real-device calling over separate external NATs/cellular networks, authenticated TURN relay validation, and untested browsers (**Firefox**, **Android Chrome**, **iOS Safari**) remain unverified locally pending external device/infrastructure testing.

---

**Final Decision:** `STEP1.32_AUDIT_PASS_WITH_BLOCKERS`
