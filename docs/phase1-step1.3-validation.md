# Phase 1 Step 1.3: Core matching engine validation

**Status: Step 1.3 implementation complete — awaiting independent review.** Final offline verification completed 29 November 2026 (Asia/Calcutta). Normal application matchmaking remains disabled. This report does not authorize staging, commit, push, deployment or Step 1.4.

## Baseline and scope

The starting branch is `main`, HEAD `c3d1672d3d6ec254cc638f330d4c45dfe72de627`, with an empty index. The three unrelated frontend files retain their accepted bytes. `chatzy-step1.2-review.zip` was already absent at task entry; its absence is recorded rather than recreating or replacing an archive. All 80 files present in the protected baseline, including real environment files, existing source/tests, specifications and lockfiles, are checkpointed outside the repository under `%TEMP%/chatzy-step13-engine-PY8u1F`.

The authoritative architecture F/G/H, socket contract B/F, test plan B.1-B.4 and the completed Step 1.2 report were reviewed before implementation. Existing repository, safety service, admission, deadline and regression interfaces remain the persistence/security foundation. This stage introduces no normal application import/mount, real Socket.IO business handler, real room adapter, frontend feature, authentication change, migration, schema change, package script or dependency.

## Implementation checklist and inventory

| Files | Responsibility / checklist |
| --- | --- |
| `backend/src/matchmaking/state.js` | Five account states, presence/ownership generations, revisions, ticket-ordered Q/H allocations, atomic reservation/publication, active indexes, bounded proofs/recent partners, exact cleanup and invariant checks. MM-QUEUE-001–020, MM-STATE-001–017, core MM-OWN-002/003/007. |
| `backend/src/matchmaking/policy.js` | Immutable policy ceilings, secure bounded random selection, oldest-ten non-recent preference/fallback, rolling-window plus burst budgets. MM-QUEUE-008/009/013/014, MM-PERF-009. |
| `backend/src/matchmaking/candidate-reader.js` | Narrow advisory batch adapter using unchanged `repository.read()` and its existing admission/SQL deadline. One eligibility query plus one reciprocal-block query per at most 100 candidates; no persistence/security implementation fork. |
| `backend/src/matchmaking/engine.js` | Trusted core operations, shared-deadline reservation pipeline, bounded scheduler/work ownership, safe cancellation/ending/skip, canonical exact-key recovery and startup coordination. Core MM-RACE-001/002/003/004/006/007/012/015/017; injected models for later boundaries. |
| `backend/tests/helpers/engine-fixture.js` | Bounded offline logical repository/room/notification fixture, fake clock, deferred controls and exact engine-resource teardown. |
| `backend/tests/matchmaking-state.test.js` | All 25 ordered state pairs, ownership/projection, capacity/rollback and bounded memory tests. |
| `backend/tests/matchmaking-candidates.test.js` | Advisory SQL/parameter shape, current eligibility exclusions, reciprocal blocks, bounds and rate/preference edges. |
| `backend/tests/matchmaking-engine.test.js` | Healthy/odd/even/duplicate/blocked queue behavior, cancellation, skip and unknown creation regression. |
| `backend/tests/matchmaking-engine-races.test.js` | Controlled async-boundary, late-generation/deadline, uncertainty, proof, cleanup and unchanged-repository composition tests. |
| `backend/tests/matchmaking-scheduler.test.js` | Fairness, full-capacity skip, scheduler/worker/command/recovery ceilings, 100-account/5ms slices and reproducible traces. |
| `docs/phase1-step1.3-validation.md` | Scope, traceability, final evidence, limitations and preservation. |

## Verification evidence

All commands below ran from `backend`, with `CHATZY_INTEGRATION=0`, `CHATZY_FOUNDATION_INTEGRATION=0` and `CHATZY_LATENCY_DIAGNOSTIC=0`:

| Final-source command | Result |
| --- | --- |
| `node --test --test-timeout=15000 tests/matchmaking-state.test.js tests/matchmaking-candidates.test.js tests/matchmaking-engine.test.js tests/matchmaking-engine-races.test.js tests/matchmaking-scheduler.test.js` | **119/119 PASS**, exit 0; zero failures, skips or cancellations; 919.9427ms reported duration. |
| `npm test` | **392/392 PASS**, exit 0; zero failures, skips or cancellations; 9,426.7663ms reported duration. Includes all 273 existing tests unchanged plus 119 new cases. |
| `node --check` for each of the ten new JavaScript files | PASS, exit 0; parsing only, no application/database startup. |
| Git, whitespace, privacy and protected-file checks | PASS; empty unchanged index, unchanged branch/HEAD and baseline files, no secret findings. |

New cases by file: state 40 (including all 25 ordered state pairs), candidates 15, engine 10, races 39, scheduler 15. All are in the existing `tests/*.test.js` discovery path. No package-script change or nested-test exclusion was needed. No original assertion was changed, disabled, skipped or replaced.

Development checks exposed and corrected an admitted join's stale completion generation, exact deadline wakeups, five-millisecond yielding inside batch processing, and ordinary publication consuming its own reservation guard. A strengthened zero-residue assertion also exposed a test teardown driver that needed to advance the fake scheduler after a partial offline-expiry sweep; its zero-account assertion remains intact. Final source review replaced whole-queue copying with resumable allocation cursors. The earlier 392/392 full result remains a historical success for the preceding source. That source change invalidated its applicability, so the final cursor version received the focused run and exactly one complete regression run shown above. Tests were not retried unchanged to mask a failure.

The final source hashes and private logs are recorded in `stable-source-cursor.json`, `focused-cursor.log` and `full-offline-cursor.log` beside the baseline checkpoint. Only this documentation was completed after those final tests; the tested JavaScript has not changed.

## Core interfaces and composition

`MatchingEngine` takes an existing repository, a required synchronous `actorGuard`, an injected room adapter and a synchronous notification enqueue function. Time, timers, UUID generation and random-index selection are injectable; defaults use `performance.now()`, `Date.now()`, native timers, `randomUUID()` and cryptographic `randomInt()`. There is no implicit permissive room or notification implementation. No process environment/configuration, live pool or Socket.IO server is constructed by these modules.

The engine must be constructed outside an existing operation deadline. Its coordinator's `AsyncResource` captures that empty context. A background reservation consequently receives its own original five-second lease rather than an already-acknowledged join handler's elapsed eight-second parent. Foreground commands still inherit any existing parent, with fresh repository eligibility before ordinary effects. All persistence goes through unchanged Step 1.2 methods; nested repository SQL keeps the original three-second whole-call and inherited parent guards.

`boot()` begins RECOVERING and checks at most 100 old scoped IDs at a time. The maintenance coordinator classifies one old operation at a time using `staleCandidates()` / `classifyInterrupted()`. READY requires a definitive empty scoped backlog. No old owner, search, room or active match is restored. A failed startup pass retains RECOVERING with bounded backoff.

Trusted lifecycle/intent methods are `connect`, `join`, `cancel`, `leave`, `skip`, `status` and `disconnect`. They are internal server calls, not client packet handlers. Actor identity must come from the future authenticated gateway, never a client-selected user/session value. The core coalesces same-operation pending joins and exact cleanup resources, but does not implement the gateway's request-ID ledger, wire acknowledgements, origin checks or packet/account event quotas.

The room collaborator provides async `prepare`, `verify`, `dispose` and synchronous `ready`. It receives private owner routing references and a fixed reservation deadline. Disposal must be idempotent and return confirmed `true`; a failure or pending promise retains ownership/capacity. Notification enqueue is synchronous and receives batches with private routing metadata separate from the exact recipient payloads. It must enqueue rather than perform unbounded work; an unexpected returned promise is retained and the engine drains instead of detaching it.

The existing repository's publication-proof callback can close over `engine.publicationProof(row)`. Its current actor/fence guard remains an independently injected server responsibility. The offline composition test uses the actual unchanged `MatchmakingRepository`, its deadline/admission helpers and the existing in-memory SQL-boundary fixture; it confirms canonical transactional persistence, proof promotion and termination without a live database. No Step 1.2 security or persistence interface needed modification.

## State and allocation invariants

- Only OFFLINE, IDLE, QUEUED, MATCHING and MATCHED exist; READY/RECOVERING/DRAINING are separate availability overlays. Visible state, ownership or availability changes advance account revisions once; internal generations change without inventing visible state. Repeated equal-revision projections agree per recipient.
- Presence and ownership are separate. A first accepted join acquires one owner generation. Secondary connections cannot take over or control its search/match. Owner loss never promotes a secondary. Unaffected connected counterparts retain their idle ownership after normal ending; explicit cancel/leave/timeout/owner loss releases the affected ownership.
- Q and H are disjoint and their union is the allocation set, bounded at 1,000 accounts. The ordered allocation list preserves ticket positions while Q/H indexes change in O(1). Reserved nodes cease being queue candidates without freeing capacity. A safe rollback moves the existing H node back to Q, preserving its search ID, original ticket and original monotonic/visible deadlines, even at full capacity.
- Cancelled, disconnected, timed-out and uncertain reservations retain H until room disposal plus canonical durable absence/ABORTED compensation are definitive. Generations make repeated/stale release harmless. Capacity is released by local publication or definitive cleanup, never merely by timeout or an optimistic ordinary read.
- Reservation acquisition and paired publication are synchronous two-account mutations. Every active match has exactly two account mappings, distinct canonical participants and a trusted local proof. No account has a second queue entry, reservation, active match or lookup mapping.
- State mutation performs no SQL, network work or await. Constant-time conservation checks are always enabled; focused fixtures enable full invariant audits after every mutation. Full audits also run throughout seeded concurrency traces and teardown.

## Selection, scheduling and memory bounds

Each sweep captures an upper ticket and uses allocation cursors, not a full queue copy. Old anchors are considered in original order once per sweep. New tickets cannot displace that sweep; stale/H entries still count as cursor work. Each selection slice yields after at most 100 traversal/processing visits or five milliseconds, checking after each bounded unit. It retains its cursor and partial batch without repeating SQL. Expiry work is likewise incrementally buffered and sliced; a single scheduler timer wakes at retry intervals or an earlier search/reservation deadline. An expired H holder with no continuing search cannot create a zero-delay timer spin.

The candidate adapter performs at most one current user/session eligibility read and one reciprocal-block read per at most 100 candidate accounts, plus the anchor. It uses placeholders and the background lane of `repository.read()`. Candidate results are advisory only; PENDING and ACTIVE transactions retain the existing canonical current-read authorization/block checks, followed by local generation/expiry/fence/room checks. No positive eligibility cache authorizes publication.

The random pool is the oldest ten eligible non-recent candidates. If none exist after the scan, the oldest ten recent candidates remain possible. Up to 32 already-bounded recent candidates can be retained temporarily to reclassify preference expiry during a delayed scan; the selected random pool still never exceeds ten. Every pool index is deterministically tested. Recent preference is not a safety exclusion or global-uniformity claim.

Rate budgets enforce both rolling-second ceilings and token-bucket bursts: four selection passes/second with burst one; twenty candidate statements/second with burst four. No connection is held while waiting for tokens. Candidate reads, reservation and publication jobs share bounded scheduling; logical reservation/marker workers never exceed four. The existing repository admission manager remains responsible for at most two actual background database leases and the unchanged eight-connection partition. This stage does not claim that Phase 0 shared-pool callers have been rewired.

Normal asynchronous commands, cleanup waiters and pending initializations share a total ceiling of sixteen. An account has at most one normal intent plus one coalesced cleanup intent; local invalidation is not delayed by SQL admission. Handler/job waiters unsubscribe and clear their bounded timeout when settled or expired. At most one maintenance worker coordinates compensation/reconciliation. Promises remain explicitly owned until they settle; a timeout cannot erase ownership.

One obligation slot is reserved before a possible reservation write and retained through an active match or uncertain ending/marker. Active-plus-recovery obligations are conservatively bounded together at 1,000; unresolved work is never evicted to admit another write. Other ceilings remain 2,000 online accounts, four connections/account, 4,000 connections, 5,000 retained accounts, 32 recent partners/account and a five-minute eligible offline-record retention period. Offline expiry is incremental; recovery references prevent removal. Test-only event/phase logs also have explicit bounds.

`shutdown()` marks DRAINING, stops its scheduler and initiates local cleanup, returning an honest `drained` receipt. It does not await a never-settling adapter or report uncertain work as finished. The host can drive `step()` and await actual owned work with `settle()` within its separately bounded shutdown policy. A false receipt preserves workers, keys, H allocations and proofs. Teardown tests settle all deferred effects and assert zero engine accounts, connections, allocations, reservations, matches, proofs, jobs, pending expiry events, command slots, tasks, timers and room-model memberships.

## Durable outcomes and race handling

PENDING creation, room preparation/verification, ACTIVE transition and final membership/authority checks share the original reservation deadline, clipped by both original searches. Every await has a completion guard; state tokens are rechecked immediately before paired publication. A cancelled/expired/disconnected/superseded reservation cannot publish. Publication consumes its reservation state legitimately without invalidating an otherwise timely successful completion.

If a possible write fails, the same match ID, creation key and canonical participant set remain attached to one owned obligation. `reconcileCreation()` supplies the existing canonical-lock/current-read fence; an ordinary unlocked `getMatch()` absence is never consulted. Pre-publication cleanup disposes memberships, establishes absence or persists ENDED/ABORTED, and then freshly rechecks continuing eligibility before H -> Q. Unknown responses retain the obligation and capacity across IDLE/OFFLINE/expiry. Reconciliation retries use 1/2/4-second backoff up to 30 seconds, without issuing a replacement creation under another key while the old attempt is unresolved.

Local MATCHED publication is independent of notification delivery. It installs both indexes and a private proof and releases both H allocations before notifications. Its retrospective publication marker is a separately owned job. A late notification/completion after the deadline preserves already-published truth and marker responsibility; it cannot become ABORTED or authorize another business write. A failed notification enqueue after publication ends the legitimate match normally rather than fabricating an unpublished abort. Marker uncertainty retains proof and exact-key reconciliation.

End/leave/skip/disconnect detach local pair/index state once and expose RECOVERING before terminal persistence. Room removal and the original terminal timestamp/reason are reconciled by exact key. A lost terminal response cannot reopen the match or claim durable success. Skip is two distinct transitions: only the winning initiator, after confirmed ending and fresh eligibility/generation checks, may acquire a new queue allocation. A full queue returns QUEUE_FULL with the old match ended; the counterpart never automatically searches. Its two-second cooldown rejects without ending the current match.

Freshly discovered local ineligibility invalidates the affected registered core connections and activity; no protected snapshot is emitted to those known-ineligible recipients during cleanup. Stale connection generations cannot use that cleanup to remove a newer connection. Actual JWT, HTTP logout, socket expiry/revocation notifications and session/account-wide gateway fencing remain untouched and require later wiring.

## Traceability and boundaries

| Test-plan identifiers | Current offline evidence / remaining boundary |
| --- | --- |
| MM-QUEUE-001–020 | Core queue/policy/allocation behavior covered, including actual 1,000-allocation and full-capacity skip fixtures, recent fallback across 100-account chunks, fixed original priority and deadline. Socket/live portions remain later gates. |
| MM-STATE-001–017 | All 25 ordered state pairs; atomic reservation/publication, safe rollback, terminal/recovery revisions, late callbacks and separate publication disposition. MM-STATE-012 covers core intents here; seven-event wire parsing and client revision filtering remain later. |
| MM-OWN-002/003/007 | First owner wins, repeated same-owner intent and retained idle owner. Additional deterministic models cover secondary denial, owner-loss/reconnect/explicit-release and presence ceilings; multi-session real sockets/logout fences remain 1.4/1.5. |
| MM-RACE-001/002/004/006/007/012/015/017 | Competing reservations/joins, 11 individually paused async boundaries plus the post-ACTIVE room guard, cancellation, late generations, stale resources, canonical uncertainty and clipped deadlines. |
| MM-RACE-003/013/014/016/018/029/030 (core/models only) | Single skip winner; partial/extra-member room model; lost COMMIT/end/marker replies; conservative startup dispositions and draining. These do not satisfy the later real room/gateway/database integration claims. |
| MM-PERF-006/007/009/011 | Bounded maps/workers/commands/recovery, resumable 100-account/5ms work, strict statement/pass budgets, outage pause and backoff. This is correctness evidence under fake time, not a load or production-capacity measurement. |
| Existing Step 1.2 and authentication regressions | All original 273 tests remain unchanged and pass in the final 392-test suite, including database admission/deadlines, authorization, known rollback, lost/late COMMIT, notification completion and reservation clipping. |

The randomized traces use fixed seeds 1, 7, 42 and 12345; no probabilistic/flaky statistical success gate is used. Notifications are tested for monotonic account revisions and identical equal-revision per-recipient snapshots. Recipient payloads contain only contract resources and generic partner data; private actor/session/socket/room references remain server-side routing/state. No tokens, emails, credentials or raw driver messages are logged by the new engine modules.

## Remaining integration responsibilities and limitations

Step 1.4 must implement the authenticated gateway: trusted actor extraction, current origin/permission checks, all seven exact envelopes and acknowledgements, bounded request ledger/rate counters, session/account fence integration, disconnect lifecycle and every shared-pool caller's admission. Step 1.5 must supply real two-owner room membership, shared safety pair/account coordination, publication/safety effects, actual socket termination and recovery/shutdown integration. This stage uses required injected collaborators and does not wire the existing standalone safety service into real application effects.

No live TiDB connection, migration, schema modification, browser run, real Socket.IO business room or production benchmark occurred. The new advisory SQL has offline shape/parameter/bound checks, not fresh live query-plan/latency evidence. The unchanged repository composition test uses a SQL-boundary double, not TiDB. Historical Step 1.2 live results do not validate new engine/room/gateway integration. Later controlled live integration still needs its own authorization.

No finite matching/latency guarantee exists for incompatible queues, outages or lock contention. Recent preference is best effort; local notification enqueue is not proof of remote delivery. A hung adapter remains bounded and quarantined until definite settlement, rather than being assumed cancelled. Caller-supplied adapters/guards must satisfy the stated synchronous/enqueue/idempotence contracts. Distributed ownership/revocation, public deployment, real email delivery and production security/load readiness remain outside scope.

## Git and security preservation

Final checks preserve branch `main`, HEAD `c3d1672d3d6ec254cc638f330d4c45dfe72de627`, and the byte-identical empty index. All 80 protected existing files remain byte-identical; the eleven inventory files are new and untracked. Both real environment files remain ignored/untracked. The original frontend components/image remain untouched, and the review ZIP remains absent as recorded at entry. No existing Step 1.2 source, test, dependency, configuration, schema or specification was modified.

Secret scanning covers nonignored project text and private final logs/patch evidence for actual local sensitive configuration values/encoded variants, private keys and token patterns, with values suppressed. Findings: zero. Syntax and tracked/untracked whitespace checks pass. Temporary test recovery manifests are absent after offline teardown. Source hashes match the final tested snapshot; no new live/database/browser operation, staging, commit, push, deployment or GitHub mutation occurred.

**Step 1.3 implementation complete — awaiting independent review.** Step 1.4 has not begun.
