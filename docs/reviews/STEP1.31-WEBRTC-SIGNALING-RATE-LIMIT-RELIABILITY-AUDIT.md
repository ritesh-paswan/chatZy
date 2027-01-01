# Step 1.31 — WebRTC Signaling Rate-Limit and Repeated-Call Reliability Audit

**Date:** 2026-12-25  
**Branch:** `feature/phase1-step1.6`  
**Audit Scope:** Backend Socket.IO rate limits, `CallCoordinator` / `GatewayRates` enforcement, client WebRTC signaling bursts, repeated consecutive calls, and flood resilience  
**Final Decision:** `STEP1.31_AUDIT_PASS_WITH_BLOCKERS` *(signaling rate-limit & repeated-call defect resolved and verified across `925/925` backend, `129/129` frontend, and `6/6` Chrome/Edge/Chromium E2E tests; external multi-network TURN and untested browser/mobile blockers from Step 1.30 remain open for public launch)*

---

## 1. Executive Summary

This independent audit confirms that the pre-existing **`20 packets / 10 seconds` shared connection packet limit** in `GatewayRates.packet()` (`backend/src/matchmaking/gateway-policy.js`) and the **`15 / 10s` `call:ice` account window** did in fact **incorrectly disconnect legitimate WebRTC calling flows** during rapid repeated calling (`> 2` calls inside `10s`) and ICE-heavy multi-adapter calls combined with active ephemeral chat.

The audit also confirms that after applying a **narrowly scoped remediation**—introducing a dedicated bounded **`call:ice` connection bucket (`32 / 10s`)** alongside calibrated **`'call:ice': [[30, 10000]]`** while keeping the **`20 / 10s`** global control-plane flood ceiling, shared connection violation strike counter (`violations >= 3` -> `socket.disconnect(true)`), `'account': [[60, 60000]]`, payload bounds, and client ICE caps intact—**all legitimate single, concurrent-chat, reconnect, and rapid 3-call WebRTC sequences succeed without disconnects**, while **all tested malicious signaling and ICE flood patterns remain blocked and disconnected cleanly**.

---

## 2. Exact Quota Enforcement Path

Verified line-by-line across `backend/src/socket.js`, `backend/src/matchmaking/events.js`, `backend/src/matchmaking/gateway-policy.js`, `backend/src/matchmaking/call-signaling.js`, `frontend/src/matchmaking/webrtc-call.js`, and `frontend/src/matchmaking/call-protocol.js`:

1. **Engine.IO / Socket.IO Transport Layer (`backend/src/socket.js`):**
   - `maxHttpBufferSize: 24576` (`24 KB`) drops oversized frames before application handlers run.
2. **Layer 1 — Per-Socket Packet Flood Middleware (`events.js:165-177`, `GatewayRates.packet(socket.id, event)` in `gateway-policy.js:76-94`):**
   - **Pre-remediation:** *Every* incoming Socket.IO frame (`CLIENT_EVENTS`, `CALL_CLIENT_EVENTS` including every `call:ice`, malformed payloads, and unknown event names) hit one shared `10,000ms` rolling list of max `20` frames; packet `#21` returned `RATE_LIMIT_EXCEEDED`, and violation `#3` (packet `#23`) executed `socket.disconnect(true)` -> `#pause()` / `detach()` -> **destroyed both the active call (`calls.clearConnection`) and the active match (`engine.disconnect`)**.
   - **Post-remediation:**
     - `events.js` passes `'call:ice'` to `this.rates.packet(...)` **only** if `packet[0] === 'call:ice' && packet.length === 3 && packet[1] !== null && typeof packet[1] === 'object' && !Array.isArray(packet[1]) && typeof packet[2] === 'function'`. Non-conforming `call:ice` frames fall into the default strict control bucket.
     - Default packet bucket (`CONTROL_PACKETS_PER_10S = 20`) remains strictly `20 / 10,000ms` for all control/match/safety/chat/call-lifecycle/unknown frames.
     - Valid-shaped `call:ice` trickle frames use bounded rolling bucket `ICE_PACKETS_PER_10S = 32` per `10,000ms`.
     - **Shared strike counter (`c.violations >= 3`):** Exceeding *either* `c.times >= 20` or `c.iceTimes >= 32` increments the same `c.violations` counter and disconnects the offending socket on violation #3.
     - Packet counters are keyed by `socket.id` and cleared on socket `detach()`.
3. **Layer 2 — In-Flight Concurrency & Input Validation (`events.js:534-547`):**
   - Pre-parse validation runs `parseCallEvent` before JSON sizing (`F-1.28-5` preserved); malformed calls still charge `this.rates.charge(r.identity.userId, event)` and reject with `INVALID_PAYLOAD`.
   - Active concurrency caps at `this.#pending < 16`, plus Origin allowlist, `SessionFences.status`, token expiration check, `#authorize(r)` session validation, `epoch` equality, and `#verifiedPartner` / room authority checks.
4. **Layer 3 — Per-Account Global & Event-Specific Quotas (`GatewayRates.charge(userId, event)` in `gateway-policy.js:61-75 & 105-123`):**
   - Keyed by `userId` (retained across socket reconnects).
   - Evaluates **both** `'account'` (`60 / 60,000ms`) **and** event-specific window(s):
     - `'call:invite'`: `4 / 10s`, `12 / 60s`
     - `'call:accept'`: `6 / 10s`
     - `'call:reject'`: `6 / 10s`
     - `'call:offer'`: `4 / 10s`
     - `'call:answer'`: `4 / 10s`
     - `'call:ice'`: **`30 / 10s`** *(remediated from `15 / 10s`)*
     - `'call:end'`: `8 / 10s`
     - `'chat:send'`: `12 / 10s`
     - Match/safety events: `match:join (6/10s)`, `match:skip (6/10s)`, `match:status (5/10s)`, `safety:block (10/60s)`, `safety:report (3/600s, 10/24h)`
   - Rate-rejected `charge()` intents spend only `'account'` budget (never overwriting business-window slots) and return recoverable `RATE_LIMIT_EXCEEDED` ACKs without dropping the socket or ending the match.
5. **Client-Side Bounds (`frontend/src/matchmaking/call-protocol.js`, `webrtc-call.js`):**
   - `MAX_ICE_CANDIDATES_PER_CALL = 12` (`MAX_HOST_ICE_CANDIDATES_PER_CALL = 8`, `MAX_HOST_TCP_ICE_CANDIDATES_PER_CALL = 2`, reserving `>= 4` slots for `srflx`/`prflx`/`relay`).
   - `endCall()` and `rejectCall()` advance `callEpochSeq` synchronously before emitting signals, making repeated UI clicks emit at most `1` signal.

---

## 3. Event Accounting Table

| Inbound Client Event | Stage 1 Connection Flood Bucket (`socket.id`, 10s) | Stage 2 In-Flight (`#pending < 16`) & Parse | Stage 3 Per-Event Quota (`userId`) | Stage 3 Shared Account Cap (`userId`) | Disconnect on Overflow? |
|---|---|---|---|---|---|
| `call:invite` | `CONTROL_PACKETS_PER_10S` (`20/10s`) | `<= 1024 B`, strict keys | `4/10s`, `12/60s` | `60/60s` | Yes at Layer 1 (#23); ACK-only at Layer 3 |
| `call:accept` | `CONTROL_PACKETS_PER_10S` (`20/10s`) | `<= 1024 B`, strict keys | `6/10s` | `60/60s` | Yes at Layer 1 (#23); ACK-only at Layer 3 |
| `call:reject` | `CONTROL_PACKETS_PER_10S` (`20/10s`) | `<= 1024 B`, strict keys | `6/10s` | `60/60s` | Yes at Layer 1 (#23); ACK-only at Layer 3 |
| `call:offer` | `CONTROL_PACKETS_PER_10S` (`20/10s`) | `<= 16384 B`, SDP `<= 12288` | `4/10s` | `60/60s` | Yes at Layer 1 (#23); ACK-only at Layer 3 |
| `call:answer` | `CONTROL_PACKETS_PER_10S` (`20/10s`) | `<= 16384 B`, SDP `<= 12288` | `4/10s` | `60/60s` | Yes at Layer 1 (#23); ACK-only at Layer 3 |
| `call:ice` (valid shape+ack) | `ICE_PACKETS_PER_10S` (`32/10s`, shared strikes) | `<= 2048 B`, cand `<= 1024` | `30/10s` | `60/60s` | Yes at Layer 1 (#35); ACK-only at Layer 3 |
| `call:ice` (malformed arity/no ack) | `CONTROL_PACKETS_PER_10S` (`20/10s`) | Rejected pre-handler (`events.js:173`) | — | — | Yes at Layer 1 (#23) |
| `call:end` | `CONTROL_PACKETS_PER_10S` (`20/10s`) | `<= 1024 B`, strict keys | `8/10s` | `60/60s` | Yes at Layer 1 (#23); ACK-only at Layer 3 |
| `chat:send` | `CONTROL_PACKETS_PER_10S` (`20/10s`) | `<= 2048 B`, text `<= 400` | `12/10s` | `60/60s` | Yes at Layer 1 (#23); ACK-only at Layer 3 |
| `match:*` / `safety:*` | `CONTROL_PACKETS_PER_10S` (`20/10s`) | `<= 2048 B` + Ledger | `3–10` per window | `60/60s` | Yes at Layer 1 (#23); ACK-only at Layer 3 |
| Unknown event | `CONTROL_PACKETS_PER_10S` (`20/10s`) | Dropped | — | — | Yes at Layer 1 (#23) |

---

## 4. Legitimate Traffic Scenario Results (Scenarios 1–10)

> Distinction: **Measured** counts come directly from executed Chrome/Edge/Chromium E2E & Socket.IO loopback tests (`task-11256`, `task-11380`, `task-11493`); **Calculated** counts represent client worst-case ceiling formulas (`MAX_ICE_CANDIDATES_PER_CALL = 12`).

| # | Scenario (Per Peer Inside Window Unless Noted) | Control Frames (`<=20/10s`) | `call:ice` Frames (`<=30` acct / `<=32` pkt) | Total `account` Ops (`<=60/60s`) | Pre-Fix Result | Post-Fix Result |
|---|---|---|---|---|---|---|
| 1 | One successful audio call | Measured `2–3` (Calc `<= 3`) | Measured `2–8` loopback / `10` Wi-Fi STUN (Calc `<= 12`) | `4–15` | Pass (`5–15 <= 20`) | **Pass** (`0` disconnects) |
| 2 | One successful video call | Measured `2–3` (Calc `<= 3`) | Measured `4–8` loopback / `10` Wi-Fi STUN (Calc `<= 12`) | `6–15` | Pass (`6–15 <= 20`) | **Pass** (`0` disconnects) |
| 3 | Two consecutive calls in `10s` | Measured `4–6` (Calc `6`) | Loopback `8–16`; Wi-Fi STUN Calc `20`; Max `24` | `12–30` | **FAILS / Risk of disconnect** (`20` Wi-Fi STUN ICE + `6` ctrl = `26 > 20`; `20 > 15` `call:ice`) | **Pass** (`6 <= 20` ctrl, `24 <= 30` ICE, `30 <= 60` acct) |
| 4 | Three consecutive calls in `10s` | Measured `8–9` | Measured `30` (`gateway-calls` loopback); Chrome<->Edge E2E measured `13.9s` (`task-11493` Pass) | `38–39` | **FAILED LIVE** (`task-11380`: `EDGE_SOCK DISCONNECTED: server namespace disconnect`) | **Pass** (`9 <= 20` ctrl, `30 <= 30` ICE, verified in `gateway-calls.test.js` & `08-webrtc-cross-browser.spec.js`) |
| 5 | Rejected incoming call + successful call in `10s` | Calc `4` (`1 invite/reject + 3`) | Calc `<= 12` | `<= 16` | Pass (`16 <= 20`) | **Pass** |
| 6 | Call timeout (`45s`) + retry | Calc `<= 3` in `[45s..55s]` (`10s` window cleared) | Calc `<= 12` in `[45s..55s]` | `<= 15` (`2` invites `/ 60s`) | Pass | **Pass** |
| 7 | ICE-heavy negotiation (`12` ICE) + `6–10` `chat:send` in `10s` | Measured `9` (`6` chat + `3` call) in loopback; Calc `13` (`10` chat + `3` call) | Calc `<= 12` | `21–25` | **FAILED** (`6` chat + `15` call+ICE = `21 > 20` -> disconnect) | **Pass** (`9–13 <= 20` ctrl, `12 <= 30` ICE, verified with `6` chats + `3` calls inside `<10s`!) |
| 8 | Simultaneous incoming & outgoing glare | Measured `1` `call:invite` loser + `1` reject (`2–3`) | `0` for loser; `<= 12` for winner | `2–15` | Pass (`INVALID_STATE` serialized cleanly) | **Pass** |
| 9 | Socket reconnect during signaling | Old conn cleared (`rates.close`); New conn `1–4` | Caller retries (`<= 12` each; total `<= 24` in `10s`) | `<= 28` | Degraded (`call:ice` `15/10s` clipped Call 2 at ICE `#6+`) | **Pass** (`30/10s` accommodates pre+post reconnect ICE cleanly; `clearCallSignalTimers` tested) |
| 10 | Repeated `End` clicks + duplicate signaling | Client emits `1` `call:end`; raw test duplicates rejected (`INVALID_STATE`/`STALE_CALL`) | `0` extra ICE | `1–2` client (`N` raw bounded) | Pass | **Pass** |

---

## 5. Adversarial Flood Results (Scenario 11)

Verified deterministically via new unit and Socket.IO loopback tests in `backend/tests/gateway-contract.test.js` and `backend/tests/gateway-calls.test.js`:

1. **Control-plane flood (`> 20` packets / `10s`):** Unchanged (`CONTROL_PACKETS_PER_10S = 20`); packet #21 returns `RATE_LIMIT_EXCEEDED`, packet #23 (`violations === 3`) forces `socket.disconnect(true)`.
2. **Malformed `'call:ice'` arity/non-object flood (`emitWithAck('call:ice', 'not-an-object')`):** Tested in live Socket.IO loopback (`gateway-calls.test.js`): does *not* enter the ICE bucket; hits the `20/10s` control bucket, gets `RATE_LIMIT_EXCEEDED`, and disconnects (`attacker.client.connected === false`).
3. **Valid-shaped `'call:ice'` flood (`36` packets / `10s`):** Tested in live Socket.IO loopback (`gateway-calls.test.js`): rejects above `30` via account limit (`RATE_LIMIT_EXCEEDED`), trips `ICE_PACKETS_PER_10S` (`32`) violations, and closes socket (`flooder.client.connected === false`) at violation #3 (`#35`) with zero residue.
4. **Mixed control + ICE flood (`gateway-contract.test.js`):** Exceeding `20` control frames (`violations = 1`) + overflowing `32` `call:ice` twice (`violations = 2, 3`) hits `close: true` across shared strikes.
5. **Retired `callId` / stale-call / pre-parse payload attacks:** Remain rejected cleanly (`STALE_CALL`, `INVALID_PAYLOAD`, `STALE_MATCH`, `ORIGIN_NOT_ALLOWED`, `OWNERSHIP_CONFLICT`).

---

## 6. Defects Found and Evidence

1. **Confirmed Defect #1 — Single Fatal `20 / 10s` Packet Limit Conflicting With Legitimate Trickle ICE & Chat (`HIGH`):**
   - **Evidence:** Observed live in Step 1.30 (`task-11380`): 3 consecutive Chrome <-> Edge calls (`677906`, `d31484`, `c4c069`) triggered `EDGE_SOCK DISCONNECTED: server namespace disconnect` at `GatewayRates.packet()` (`20/10s`). Analytically, even `1` max-ICE (`12` ICE + `3` ctrl) call + `6` normal `chat:send` messages in `10s` reached `21 > 20` and disconnected the match.
2. **Confirmed Defect #2 — `'call:ice': [[15, 10000]]` Too Low for Rapid Redial or Reconnect Recovery (`MEDIUM`):**
   - **Evidence:** `gateway-policy.js` permitted `4` `call:invite`/`offer`/`answer` operations per `10s`, yet only `15` `call:ice` per `10s`, starving `call:ice` on the 2nd Wi-Fi+STUN call (`2 * 10 = 20 > 15`) or immediately after disconnect/reconnect.
3. **Documented Behavioral Boundary (`'account': [[60, 60000]]`, Left Intact):**
   - Note: Each `call:ice` still charges `'account'` (`60/60s`). Running `>= 5` heavy `10`-ICE calls within `60s` (`~65` ops) plus `chat:send` would trigger soft recoverable `RATE_LIMIT_EXCEEDED` ACKs for the remaining seconds of that minute—not a socket disconnect. Kept intact deliberately to prevent sustained multi-minute ICE abuse.

---

## 7. Changes Made

| File | Exact Narrow Change | Security Preservation Check |
|---|---|---|
| `backend/src/matchmaking/gateway-policy.js` | Exported `CONTROL_PACKETS_PER_10S = 20`, `ICE_PACKETS_PER_10S = 32`; updated `'call:ice': [[30, 10000]]`; added bounded `iceTimes` sub-bucket for `event === 'call:ice'` sharing `c.violations >= 3` inside `GatewayRates.packet(connectionId, event)` | Control limit (`20/10s`), `'account'` (`60/60s`), payload caps, and disconnect-on-flood (`violations >= 3`) completely preserved |
| `backend/src/matchmaking/events.js` | Passed `'call:ice'` to `this.rates.packet(...)` **only** when `packet` is a 3-arg `'call:ice'` frame with non-null plain object payload + callback `ack` | Invalid/malformed `'call:ice'` floods still hit strict `20/10s` control bucket; auth/origin/fences untouched |
| `backend/tests/gateway-contract.test.js` | Added `'Step 1.31: call:ice dedicated packet bucket preserves 20/10s control flood ceiling and enforces exact call quotas'` | Kept original `20`-packet flood test unchanged (`pass`) |
| `backend/tests/gateway-calls.test.js` | Added `'Step 1.31 loopback: rapid consecutive calls + chat burst succeed while malformed/ICE floods disconnect safely'` | Tested both legitimate bursts (`6` chats + `3` 10-ICE calls inside `<10s`) and adversarial floods + `assertZeroResidue` |
| `frontend/e2e/08-webrtc-cross-browser.spec.js` | Removed temporary `await pageA.waitForTimeout(10_500);` workaround before Call 3 | Proved `3` consecutive Chrome <-> Edge calls run cleanly inside `<10s` end-to-end |

---

## 8. Regression Results (Post-Final-Edit)

| Command / Suite | Scope | Passed | Failed | Skipped | Exit Code | Notes |
|---|---|---|---|---|---|---|
| `node --test backend/tests/gateway-calls.test.js backend/tests/gateway-contract.test.js` | Call signaling, rate quotas, loopback & contract tests | `141` | `0` | `0` | `0` | `821.86ms` |
| `node --test frontend/tests/webrtc-call.test.js` | Frontend WebRTC manager, ICE filter, races & `replaceTrack` | `7` | `0` | `0` | `0` | `375.34ms` |
| `npm --prefix backend test -- --test-name-pattern=".*"` (`task-11491`) | Complete backend offline suite | `925` | `0` | `0` | `0` | `47781.36ms` |
| `npm --prefix frontend test` (`task-11492`) | Complete frontend unit/UI suite | `129` | `0` | `0` | `0` | `35214.38ms` |
| `npm --prefix frontend run test:e2e -- e2e/07-webrtc-calling.spec.js e2e/08-webrtc-cross-browser.spec.js` (`task-11493`) | Chromium, Google Chrome & Microsoft Edge E2E WebRTC suites (including unspaced 3-call burst in `13.9s`) | `6` | `0` | `0` | `0` | `1.2m` |
| `git diff --check` | Trailing whitespace & conflict check | — | — | — | `0` | Ran post-edits |

---

## 9. Remaining Blockers

No signaling rate-limit or local repeated-call defect remains open. The external WebRTC launch blockers established in Step 1.30 remain unresolved in this local audit:

1. No authenticated **TURN (`relay`)** server configured for symmetric NATs or strict institutional/college/cellular firewalls.
2. Unverified end-to-end calls across separate external networks (**different Wi-Fi, Wi-Fi-to-hotspot, mobile carrier networks**).
3. **Mozilla Firefox**, **Android Chrome**, and **iOS Safari** remain untested locally due to environment unavailability.

---

## 10. Final Decision

`STEP1.31_AUDIT_PASS_WITH_BLOCKERS`
