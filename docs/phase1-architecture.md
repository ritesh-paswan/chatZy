# Phase 1: Random Matchmaking Engine architecture

**Status:** final specification revision after conditional independent approval, Step 1.1. No Phase 1 code, migration or runtime validation is claimed. Baseline: `main`, `e7c1f5a082460d41ca8b56e602a159f91bd88856`, initially clean. Drafted 19 November; review findings revised 20 November 2026 (Asia/Calcutta). Step 1.2 remains gated.

Companions: [socket contract](phase1-socket-contract.md) and [test plan](phase1-test-plan.md). This document owns architecture, policy defaults and persistence rules; the contract owns wire schemas; the test plan owns case identifiers and acceptance gates. A disagreement must be resolved before implementation, rather than choosing one document silently.

## A. Executive summary

Phase 1 connects eligible authenticated accounts to one randomly selected partner through a server-owned queue and private two-participant room. It adds presence, exclusive matchmaking ownership, join/cancel/skip/leave, timeouts, safe termination, persistent blocks/reports, minimal history and authenticated administrative suspension enforcement. React displays authoritative matchmaking state.

The room is a logical connection only. Mode `text` reserves the future interaction mode: Phase 1 transmits **no text messages** and stores no conversation content. Typing, audio/video, WebRTC, gender/interests, Redis, multiple backend instances and public deployment are excluded. No client-selected room or identity is accepted.

## B. Existing architecture and reusable components

The following are observed in the baseline, not proposed additions:

| Component | Actual behavior and reuse |
| --- | --- |
| `backend/src/server.js` | Express/Helmet, credentialed CORS, origin checks on mutations, 16 KiB JSON limit, 150 API requests/15 minutes/IP, safe errors; verifies database connectivity and session columns before listening. Development/test bind only to IPv4 loopback. |
| `backend/src/config.js` | Validates development/test/production, IP binding, proxy hops and distinct authentication keys. Production mandates verified database TLS and suppresses development OTP printing. Extend validation for proposed limits later. |
| `backend/src/session.js` | HS256 JWT issuer/audience/subject/expiry and UUID `jti`; database join validates session owner, expiry/revocation and active, verified, attested user. `sessionFromToken`, `requireAuth`, `onSessionRevoked` are reusable. |
| `backend/src/auth-routes.js` | OTP consumption, optional user creation and session insert share a transaction. Logout awaits exact-session revocation before clearing the cookie; revocation failure returns 500 without clearing it. Preserve this contract. |
| `backend/src/socket.js` | Checks an explicitly supplied origin against `WEB_ORIGINS`; missing Origin currently passes. Reads HttpOnly cookie, validates session, joins a session-specific room, rechecks after joining, expires sockets, disconnects a revoked session's sockets. Emits `authenticated` with the receiving user's own ID. No protected business-event handlers exist. |
| `backend/src/db.js` | mysql2 pool, eight connections, prepared execution in repositories/routes, UTC timezone, configured TLS. Reuse; do not increase capacity speculatively. |
| `backend/src/auth-utils.js`, `http-errors.js` | Conservative validators/HMAC helpers and bounded safe diagnostics. Reuse error policy; add matchmaking-specific schema validation rather than repurposing email validators. |
| `frontend/src/App.jsx` | Fetches `/me`, tolerates expected 401, displays network/server failures, signs in/out and owns one credentialed Socket.IO client while signed in. Preserve authentication UI and favicon; split matchmaking responsibilities later. |
| Tests | Native `node:test`, mocked pool methods and real loopback sockets; opt-in serial live suites, UUID reserved `.test` accounts, independent process keys, exact fixture manifests, private OTP capture, native Chrome DevTools browser helper. |

The Phase 0 report records 102 unit and 78 live passes plus build/audits. Those are historical baseline results, not tests executed for this documentation task. Its pre-commit wording and README's broader suggested roadmap are historical; the current user-approved Phase 1 scope governs. The user reports Issue #1 closed; this task neither updates nor independently reopens it.

Limitations to address: no event-level authorization, account presence/ownership, safety tables, admin role model or active suspension notification; session revocation is process-local; direct database edits do not notify sockets; OTP counters reset on consumption; session retention is unimplemented. A handshake is not authorization for later business operations. The legacy `authenticated.userId` is self-only and must never be reused as a partner payload.

## C. Proposed system architecture

```mermaid
flowchart LR
    UI[React matchmaking views] --> GW[Socket.IO gateway]
    GW --> AUTH[Session and event authorization]
    AUTH --> ENG[Matchmaking engine]
    ENG <--> STATE[Transient state and ownership]
    ENG --> ROOMS[Private room manager]
    GW --> SAFE[Safety service]
    SAFE --> ENG
    ENG --> REPO[Database repository]
    SAFE --> REPO
    REPO --> ADMIT[Bounded shared-pool admission]
    AUTH --> ADMIT
    ADMIT --> DB[(TiDB Cloud)]
    ROOMS --> GW
    GW --> UI
    ADMIN[Authenticated restricted admin routes] --> AUTH
    ADMIN --> SAFE
```

One Node process owns a deployment's transient state. The gateway validates envelopes and builds private snapshots; the engine owns transitions; the room manager owns adapter operations; repositories own transactions. Services communicate through explicit calls/notifications, not mutations of each other's maps. Neither a Socket.IO room nor a database row alone means an active match.

## D. Proposed backend module organization

Paths below describe future work; none are created by Step 1.1.

| Path | Inputs | Outputs and responsibility |
| --- | --- | --- |
| `backend/src/matchmaking/engine.js` | Trusted actor context, validated intent, clock/random source, repositories/rooms | Transition results and notifications; queue scheduling, reservations, activation, idempotent termination and recovery orchestration. |
| `backend/src/matchmaking/state.js` | Synchronous mutation requests | Maps, generations, revisions, timers and invariant checks. No SQL, socket payload parsing or asynchronous critical sections. |
| `backend/src/matchmaking/events.js` | Socket and exact contract envelopes | Rate checks, fresh authorization, ownership/resource checks, request correlation, acknowledgements and per-connection projections. |
| `backend/src/matchmaking/rooms.js` | Trusted reserved pair/owner sockets, generated room key | Prepare/verify membership, remove both members, idempotent disposal. No public join handler. |
| `backend/src/matchmaking/policy.js` | Validated configuration, candidate metadata, time | Eligibility, candidate ordering, recent-partner preference and bounds. Inject randomness/time for deterministic tests. |
| `backend/src/matchmaking/repository.js` | Internal IDs, deployment scope, operation keys | Parameterized history/safety queries, canonical row locking, conditional writes, outcome reconciliation. No networking notifications. |
| `backend/src/safety/service.js` | Authorized actor, owned match reference, category or approved admin action | Resolve counterpart internally, persistent blocks/reports, suspension transaction, safety fences and account disconnect notifications. |
| `backend/src/safety/routes.js` | Current authenticated admin session, bounded request | Restricted review/suspension HTTP routes. Default-deny configured administrator allowlist; no unauthenticated or public moderation endpoint. |
| Existing `backend/src/db.js` with a small admission helper | Explicit caller lane and bounded operation/transaction | Shared eight-connection lease arbiter; includes Phase 0 callers when integrated mode is enabled, with reserved critical work and no hidden direct-pool bypass. |
| Existing `socket.js`, `session.js`, `server.js`, `config.js` | Existing auth/startup infrastructure | Wire lifecycle callbacks and proposed policy; preserve login/logout/TLS behavior. Keep authoritative owner/session identifiers internal. |

No framework, Redis client or new message transport is required. Shared pair-mutation coordination can be a small internal helper in `state.js`, not a new infrastructure service.

## E. State machine

State belongs to the **account**; connectivity belongs to individual sockets. Presence counts only initialized, authorized connections. `OFFLINE` means zero such connections. `IDLE` can have no owner or a retained idle owner. Secondary connections observe state but cannot control it. Availability (`READY`, `RECOVERING`, `DRAINING`) is orthogonal to these five states and can prevent new work without inventing a sixth state.

```mermaid
stateDiagram-v2
    [*] --> OFFLINE
    OFFLINE --> IDLE: first authorized connection
    IDLE --> QUEUED: explicit join or accepted skip continuation
    QUEUED --> MATCHING: reserve pair
    QUEUED --> IDLE: cancel or search timeout
    MATCHING --> MATCHED: durable activation and final guard
    MATCHING --> QUEUED: safe rollback with original ticket
    MATCHING --> IDLE: cancelled expired or failed
    MATCHED --> IDLE: terminate match
    IDLE --> OFFLINE: last connection closes
    QUEUED --> OFFLINE: last connection closes
    MATCHING --> OFFLINE: last connection closes
    MATCHED --> OFFLINE: last connection closes
```

Complete transition rules, including self-transitions:

| From | Trigger and precondition | To | Side effects |
| --- | --- | --- | --- |
| OFFLINE | First session-valid eligible socket completes initialization | IDLE | Register presence; no owner and no automatic search. |
| OFFLINE | Failed handshake or repeated cleanup | OFFLINE | No allocation or control grant. |
| IDLE | `match:join`, available, capacity, first owner acquisition or same idle owner | QUEUED | Create search UUID/ticket/deadline; revision increment; acknowledge/notify before scheduling selection. |
| IDLE | `match:leave` by owner, or unowned idle caller | IDLE | Release ownership and invalidate that connection's pending join admission; repeated release is successful no-op. |
| QUEUED | Eligible pair reserved in one synchronous mutation | MATCHING | Remove both queue nodes, save original tickets, allocate reservation generation and lease. |
| QUEUED | Owner `match:cancel` or `match:leave`; deadline reached | IDLE | Delete entry, invalidate generation, release owner; cancel ack or `match:timeout`. |
| MATCHING | Both generations, owners, sessions, deadlines, room and durable ACTIVE record valid | MATCHED | Install both account/match indexes in one synchronous mutation; notify both owners. |
| MATCHING | Definite recoverable failure or the other participant cancels | QUEUED | Reinsert only still-eligible, connected owners with original ticket/deadline; no timeout extension. |
| MATCHING | Own cancel/leave, search deadline, unrecoverable failure | IDLE | Invalidate reservation immediately; release owner on cancel/leave/timeout. Uncertain writes set RECOVERING until reconciled. |
| MATCHED | Leave, skip, partner departure, block, suspension, revocation, expiry or service termination | IDLE | Detach both accounts, remove room members and notify privately; persist one terminal outcome. Retain an eligible counterpart's idle owner. |
| IDLE after own skip | End persistence is confirmed, explicit skip intent remains valid, cooldown/capacity/eligibility pass | QUEUED | Same owner, new search UUID/ticket and 120-second deadline; this is a second transition, not implicit partner requeue. |
| Any online state | Owner closes but another eligible socket remains | IDLE | Cancel reservation/queue or end match; release owner. Secondary is never promoted automatically. |
| Any online state | Last eligible socket closes, expires, or is removed | OFFLINE | Same cleanup; zero owner/queue/reservation/active match. Keep bounded recovery/rate tombstones if necessary. |
| Any online state | Secondary connection comes/goes, status, duplicate accepted command, report, unrelated block | Same state | Update relevant presence/safety data. Increment revision only if visible state/ownership/availability changes. |

These are the only permitted state edges. Invalid intents do not mutate state and receive the contract's stable code and current authorized snapshot. `match:cancel` targets one search: if activation won first it returns `ALREADY_MATCHED`, never implicitly leaves that match. Reservation timeout cannot turn into late activation. The original search deadline continues during matching and retry.

For a terminal match, each participant independently becomes IDLE if another eligible connection exists, otherwise OFFLINE. Only a successful skip initiator may subsequently search. Simultaneous skips have one winning termination: the second old-match request gets `STALE_MATCH`; it does not start another search or affect a newer match. Definitive replay of the same request ID returns its cached result. Leaving/cancelling releases the caller's ownership; ordinary partner termination retains the unaffected connected owner's idle ownership until leave/disconnect. No reconnect restores a match or searches automatically.

## F. Transient data structures and bounds

Internal `AccountId`, `SessionId`, `SocketId`, reservation generations and room keys never appear in partner-facing payloads. UUIDs are server-generated unless explicitly client request identifiers. Revisions are nonnegative safe integers; times are UTC epoch milliseconds, with monotonic elapsed-time checks for timers.

| Structure: key -> value | Mutation owner and lifetime | Cleanup and complexity |
| --- | --- | --- |
| Presence: account -> set of authorized socket IDs | Gateway lifecycle through engine; from first initialization to last removal | O(1) average socket changes, O(k) account removal, k <= 4; bounded 2,000 accounts/4,000 sockets. |
| Connection registry: socket -> account, session, expiry, initialization generation | Gateway; one live connection | Delete on close; O(1), O(S) memory. Do not persist cookie/JWT here; retain private token access only in existing auth connection context as needed for revalidation. |
| Ownership: account -> socket, session, generation | Engine synchronously acquires on join; no transfer to secondary | Delete on explicit release/owner loss; generation invalidated before awaits; O(1), O(A). |
| Queue and capacity allocations: ordered ticket list, account -> node, account -> allocation/search generation | Engine; one allocation per queued or unresolved reserved account | O(1) insert/remove/accounting, O(N) scan. Capacity counts queued plus reserved/recovery holders, not only list nodes; definitive release rules below. |
| Account state: account -> state, revision, availability, search/reservation/match references | Engine synchronous mutations only | O(1); remove offline record after five minutes only if no references/recovery/counters remain. Maximum 5,000 retained account records. |
| Reservations: reservation UUID -> two accounts/owner generations, original tickets, creation key, lease, cancellation flag | Engine before asynchronous work | O(1) lookup, two-account release; lease <= 5 seconds and <= either search deadline. Maximum four active workers. Unknown writes transfer to recovery records. |
| Active matches: match UUID -> two accounts and owner sockets, internal room, start time, termination generation | Engine; only after final activation guard | O(1), O(M); one idempotent terminal transition removes it. |
| Account-to-match: account -> match UUID | Engine in same mutation as active matches | O(1), exactly two entries per active match; remove before async end persistence. |
| Recent partners: account -> bounded partner/time deque | Engine on match end; 60-second preference | Up to 32 entries/account; expire incrementally. Tied to bounded account retention. Reset on restart is acceptable: preference is best effort, never a safety constraint. |
| Counters: trusted account or socket -> fixed windows and cooldown | Gateway/policy, not client identity/IP headers | Socket counters removed on close; account counters survive reconnect and cannot be evicted before their window. Reports additionally use persistent counts. |
| Request ledger: account + request ID -> originating connection generation, captured owner generation, event/fingerprint, pending/result, expiry | Gateway; 120 seconds after completion | <=128 entries/account and 20,000 globally, <=2 KiB/result. Same-connection retries can recover completed cancel/leave after owner release; another connection cannot replay the intent. Do not evict live records to admit work. |
| Pair fences/gates: canonical account pair -> queued writer/fence generation | Safety/engine coordinator | Canonical lock ordering; bounded pending commands; delete only when no writer/unknown outcome remains. Never hold a JS critical section across an await. |
| Session/account fences: verified session -> generation/shared attempt/outcome; subject account -> suspension generation/outcome | Session/safety coordinator; checked by initialization, commands and publication | Invalidate all affected in-flight contexts; never drop UNKNOWN fences by TTL or let an old completion release a newer generation. Successful terminal fences can be reclaimed only after old contexts drain. |
| Recovery/terminal tombstones: operation key -> accounts, expected generations, durable outcome to resolve | Engine/repository; until definite outcome | <=1,000 globally; never evict unresolved writes. Close matchmaking admission at capacity; reconcile or require controlled restart, not unsafe reuse. |

A socket's default Socket.IO room and existing auth-session room do not count toward the private match-room membership invariant. No unbounded queues of promises, per-event logs, metric labels or timer closures are allowed. Incremental expiry sweep every second reclaims eligible entries; one periodic scheduler handles deadlines rather than an unlimited timer per packet. Revision reset is permitted only after a fully offline record is safely removed; a new connection establishes a fresh UI baseline and discards all old-connection callbacks.

### Normative provisional policy defaults

These are engineering limits for local evaluation, not demonstrated capacity or production commitments. The contract references this table rather than independently redefining it.

| Policy | Default | Reason or qualification |
| --- | --- | --- |
| Owners / queue entries / reservations / active matches per account | 1 each | Approved exclusive account ownership. |
| Search timeout / skip cooldown / recent-partner period | 120 s / 2 s / 60 s | Approved values; recent preference yields to lack of alternatives. |
| Random candidate pool / queue capacity | 10 eligible / 1,000 allocated accounts | Capacity includes queued accounts and unresolved reservation/recovery holders. Candidate scans remain bounded by 1,000 list nodes. |
| Disconnect grace / mode / college preference / age policy / instances | None / `text` / any allowlisted college / existing 18+ attestation / 1 | Approved; no message transport and no independent age/enrollment guarantee. |
| Online accounts / sockets per account / global sockets | 2,000 / 4 / 4,000 | Bounds connection/presence memory; not measured capacity. Reject excess connections without stealing owners. |
| Selection scheduler / expiry sweep | Event-driven plus 250 ms retry / 1 s | Avoid busy polling; hard deadline checks still precede every mutation. |
| Concurrent reservation workers / generic async command admission | 4 / 16 globally | Logical workers/commands, not connection allocations. At most two background database leases; four fixed two-connection lanes keep the total at eight. |
| Normal mutation admission | 1 per account, plus one coalesced cancel/leave cleanup intent | Prevent overlapping client writes while permitting cancellation during database waits. Background reservations are not command admission slots. |
| Original reservation lease / per-SQL whole-call budget / absolute foreground operation and handler deadline | 5 s / 3 s / 8 s | One inherited parent clock; SQL includes queueing/preparation; clip to earlier reservation/search expiry. Timeout is not rollback proof. |
| Client ack wait / request-result TTL | 10 s / 120 s | Allows bounded server response plus status-based recovery; no automatic intent replay across reconnect. |
| Connection packet limit | 20 per 10 s | Cheap check before any auth SQL; repeated excess closes that connection. |
| Account event limit | 60 per 60 s | Aggregates all seven events across connections/sessions. |
| Join and skip admission | Each <=6 per 10 s; skip also 2 s cooldown | Limits churn; duplicate IDs do not consume a second admission. |
| Status / block limits | 5 per 10 s / 10 per 60 s | Status cannot become a database flood; blocks are persistent. |
| Report limits | 3 per 10 min and 10 per 24 h, persisted | Survive reconnect/restart; duplicate reports do not spend quota. |
| Block count limit | 1,000 outgoing blocks/account | Bounds safety data; fail explicitly rather than removing protection. |
| Payload / transport limit | 2,048 UTF-8 JSON bytes/event / existing 10,000 bytes | Smaller business schema limit below unchanged transport limit; no attachments/free-form report content. |
| Retained accounts / offline TTL / recent pairs | 5,000 / 5 min / 32 per account | Expire safely; never drop live rate or recovery fences to fit. |
| Request ledger / recovery backlog | 128 per account, 20,000 global / 1,000 global | Explicit admission backpressure; serialized small snapshots only. |
| Report window / normal match retention / local report retention | 24 h after end / 30 days after end / 90 days from report creation | Local testing policy: unresolved reports are held/escalated, not silently expired; a reviewed real-user policy is a deployment prerequisite. |
| Unresolved report escalation | 7 days and again before 90 days | Restricted operator review; no automatic suspension, dismissal or unresolved-record deletion. |
| History cleanup batch / interval | 100 exact eligible IDs / 60 min | Bounded indexed cleanup in later implementation, never active or report-held records. |

Report and block quotas are separate from deferred OTP quotas. Rate exhaustion cannot prevent server-driven disconnect/expiry cleanup. New accepted mutations may be rejected, while closing an abusive connection still releases its owner. Proposed `MATCHMAKING_ENABLED=false` keeps normal Phase 0 startup usable until complete integration is reviewed. Only when enabled is `MATCHMAKING_DEPLOYMENT_ID`, a stable operator-configured UUID, required; it is not an identity, credential or client selector. Each live engine test uses its own generated deployment ID. `SAFETY_ADMIN_USER_IDS` remains empty by default; tests use synthetic administrators only. These are documentation proposals, not environment changes made now.

### F.1 Queue capacity conservation

Let Q be accounts with actual QUEUED list nodes. Let H be accounts holding reservation/rollback capacity, including cancelled, disconnected, timed-out or uncertain attempts not definitively resolved. The allocation set A is the distinct union of Q and H. Require **Q intersect H is empty, every reserved account is in H, and count(A) <= 1,000**. There is at most one allocation per account/search generation. IDLE/OFFLINE recovery tombstones may still own an allocation; lifecycle state alone does not prove release.

| Operation | Allocation rule |
| --- | --- |
| New join | Atomically check count(A) < 1,000 and allocate before adding the queue node/owner. Rejection changes neither. |
| Reserve two waiters | Move their two allocations Q -> H in the same synchronous mutation. Removing list nodes creates no admission capacity. |
| Known safe rollback | Move each still-eligible continuing search H -> Q using the existing allocation, original ticket and deadline; never fail this reinsertion merely because capacity is otherwise full. |
| Cancel/timeout/disconnect before reservation | Remove its Q node and allocation immediately; no possible reservation writer remains. |
| Cancel/timeout/disconnect during reservation | End visible search/ownership immediately but retain its H allocation until all writes, room preparation and compensation are definitely settled. The other participant retains its own allocation independently. |
| Confirmed local publication | Release both H allocations in the same synchronous mutation that installs MATCHED. Durable ACTIVE alone, including a lost ACTIVE response, does not release them. |
| Known aborted attempt | After definite absence or durable ABORTED/ENDED compensation and room disposal, release noncontinuing allocations; continuing counterpart moves H -> Q. |
| Unknown database/room outcome | Retain affected H allocations and fences, even after lease/search expiry; no optimistic replacement admission. Reconciliation decides eventual rollback/release. |
| Skip continuation | Active matches hold no queue allocation. End first, confirm durability, then acquire a **new** allocation under the same count(A) check; full capacity returns QUEUE_FULL with the old match ended and no new search. |

Never temporarily exceed the bound to finish rollback. Generations make release idempotent; a late completion cannot free a newer search's allocation. Startup admits no new searches until prior-epoch recovery is definitive, so losing in-memory allocation maps in a crash cannot race with old unresolved writers. Expose separate internal gauges for Q, H and count(A); ordinary clients receive no capacity-holder identities.

### F.2 Database operation admission with the existing pool

The enabled system must wrap **every shared-pool caller**, including Phase 0 routes/session lookups/startup and new repositories, before claiming isolation. Retain one mysql2 pool with connectionLimit eight. Acquire a logical lease **before** requesting a pool connection; release it only after commit/rollback plus connection release, or after destroying an uncertain connection. A transaction holds one lease/connection through its DB work; it does not acquire another lane/connection or await room/network work while holding it.

| Lane | Maximum held connections | Included work | Maximum waiting operations |
| --- | ---: | --- | ---: |
| Authentication | 2 | Phase 0 OTP/sign-in transactions, /me, ordinary handshake/session initialization | 32 |
| Foreground matchmaking | 2 | Protected-event fresh authorization and ordinary block/report transactions | 32 |
| Background matchmaking | 2 | Candidate reads, reservation PENDING/ACTIVE transactions, publication markers, nonurgent retention | 16 |
| Critical | 2 | One interactive slot for logout/admin suspension authorization and transaction; one maintenance slot for termination, compensation and reconciliation | 32 total |

The fixed lane sum is eight, with no borrowing that can consume the two critical slots. Four reservation workers may exist, but at most two use background DB leases. Critical suspension authorization uses its interactive critical slot from its first current-session read, not a foreground queue. Logout installs its verified session fence before waiting for that slot. Room/index cleanup and local generation invalidation require no SQL permit. A handler at ordinary admission capacity returns BUSY/retryAfterMs without effects; after a local safety transition or an uncertain write it returns SERVICE_UNAVAILABLE and retains recovery responsibility. Logout preserves its existing failure-cookie semantics.

Authentication/foreground/background wait at most 250 ms for a lease before failing or yielding; critical admission waits at most one second before a safe error and retained/retryable recovery obligation. No unbounded mysql2 wait queue is used. Do not release a lease while the driver may still own a connection. Database locks held by a slow transaction can still delay critical work: reserved pool slots prevent pool starvation, not database outages or lock contention. Each SQL call has a three-second whole-call budget, while the transaction inherits its remaining parent allowance; explicit disposal and reconciliation preserve remote-outcome responsibility.

#### Deadline policy revision approved 24 November 2026

The previous cumulative three-second transaction policy was a conservative interpretation of an ambiguous SQL-operation term. This revision is explicit policy, not a finding of a historical database defect. A foreground/service operation captures one monotonic eight-second deadline at entry before authentication, prereads, admission or acquisition. Nested helpers and sequential transactions inherit it and can only shorten it; they never receive a fresh eight seconds. Permit waits retain the independent 250ms/1s caps and physical acquisition its 3s cap, all clipped by remaining parent time.

For each SQL call, use the earliest of call entry + 3s, parent expiry, captured reservation expiry and any earlier resource/search expiry. Call entry precedes driver enqueue, preparation and execution; mysql2's Execute timer alone is insufficient. Check before dispatch, after awaits and before DML/COMMIT/success. Expiration stops new business work and timely success, but does not prove a dispatched command was cancelled. Keep the actual command promise and lease until settlement or confirmed local transport disposal. A confirmed late COMMIT remains committed even when its response is uncertain; never relabel it rollback or delete its data. A separate rollback/disposal attempt may continue beyond the handler response boundary, bounded independently, retaining recovery/fences if unconfirmed. Do not turn that cleanup context into a new business deadline or add mutation retries.

Reservation work must enter a context carrying its ORIGINAL captured lease/generation and search deadlines before creation. Its entire create/activate/room/final-publication sequence shares that five-second-or-earlier deadline; nested reservation contexts cannot reset or exceed it. Generation/cancellation validity is checked after awaits. These are foundation guards and future engine obligations, not an engine implementation or feature-enable approval. Standalone repository fixtures without a reservation use an eight-second operation; they do not prove the future whole reservation meets five seconds. Larger possible non-reservation lock holds and unknown outcomes still require bounded queues, exact keys, fail-closed responses and canonical reconciliation. No finite budget guarantees success under outage or arbitrary contention.

Candidate scheduling has a separate budget: at most four selection passes/second and twenty candidate-read SQL statements/second, with bursts of one pass/four statements. Yield after each batch of at most 100 accounts or 5 ms synchronous work, whichever comes first; retain sweep/ticket cursors, revalidate generations and expire deadlines on resumption. Rotate work rather than restarting an incompatible anchor's scan. A candidate pass holds at most one background lease at a time; never wait for rate tokens while holding a connection. Round-robin ready reservation/marker jobs with candidate reads, so repeated scans cannot consume both background slots indefinitely. No per-tick launch of 1,000 transactions is allowed.

On exhausted budget, yield with bounded pending state; on database outage/unknown-outcome backlog, pause new selection/admission, preserve H allocations/fences and prioritize the maintenance critical slot. Probe recovery at bounded backoff rather than repeatedly authorizing all queued accounts. Resume only after affected outcomes and health are definitive. These local limits are accepted subject to measured latency/resource use; they do not guarantee that a full incompatible queue can be exhausted before every search deadline. No pool-size increase or new infrastructure is authorized.

## G. Matchmaking algorithm

1. Reject oversized/invalid envelopes and excessive packets before database work. Resolve the actor from the authenticated connection; freshly validate its session/account. Apply account limits and request-ledger handling.
2. On `match:join`, synchronously acquire ownership only if unowned or already held by this socket. Reject a secondary connection without changing the first owner's state. Validate availability, IDLE and count(A) capacity; allocate once and queue with server search UUID, monotonic ticket, enqueue time and fixed deadline. Ack and emit `match:queued` before scheduling work.
3. The single selection scheduler visits queued anchors by increasing original ticket. In a sweep each anchor is attempted once; an incompatible oldest anchor cannot stop examination of the others. New arrivals cannot displace existing tickets within that sweep. Wake on membership/safety changes and on the retry interval.
4. For an anchor, scan at most the bounded queue length in ticket order. Remove stale/expired nodes. Batch-load current account/session eligibility and reciprocal blocks in chunks of at most 100 candidate accounts, with no positive eligibility cache across reservation finalization. Retain the oldest ten eligible non-recent candidates. If none exist after scanning the queue, use the oldest ten eligible recent candidates. Recent avoidance applies whenever any eligible non-recent alternative exists in that scan; it never makes an otherwise possible pair impossible.
5. Choose uniformly from the retained pool using a cryptographically secure bounded integer, not an array sort with a random comparator. Recheck current nodes/owners after the selection query. In **one synchronous mutation**, reserve both accounts, transfer their allocations Q -> H, remove queue nodes and capture generations, original tickets, deadlines, pair gate and fixed creation key. If another worker changed anything, abandon this attempt without a partial reservation.
6. Acquire pair-mutation coordination in canonical account-ID order. Revalidate both reservation generations, connections and deadlines after every await. In a short pessimistic transaction, lock both existing user rows in canonical order, then owner-session rows in canonical order; perform current reads for account/session eligibility, either-direction blocks, and existing PENDING/ACTIVE participant history. Insert one PENDING match using its stable creation key. Commit before room preparation. Locks on existing user rows serialize block insertion even when no block row yet exists.
7. Prepare a server-generated private room with exactly the two reserved owner sockets. Membership preparation sends no `match:found` event and does not make account state MATCHED. Revalidate; use a second short, similarly locked transaction to conditionally change that same PENDING record to ACTIVE, rechecking eligibility and blocking.
8. After the ACTIVE write is confirmed, run the final generation/deadline/session-expiry/session-wide and account-wide fence/room-membership guard. In one non-awaiting local-publication mutation install the active match and both lookup entries, release both H allocations, record a private local-publication proof and increment both revisions; enqueue `match:found`/`match:state` notifications. Persist the separate publication marker afterward, without interpreting delivery as exactly once. No partner room/session/account identifier is sent.
9. Any failed pre-publication guard disposes prepared membership and compensates any existing row to ENDED/ABORTED under H.1. A noncancelled counterpart returns to its original ticket/deadline using its retained allocation only when outcome and eligibility are known. Unknown outcomes retain allocations and quarantine the affected accounts; they cannot enter another match.

Anchor priority and the oldest bounded candidate pool favor waiting accounts; randomness is within the pool, not a claim of equal global probabilities. There is no finite successful-match guarantee when every possible partner is blocked/ineligible. Full bounded sweeps, preserved tickets and a 120-second timeout prevent head-of-line blocking and indefinite searches.

Memory mutations are O(1) per account/pair; each candidate pass is O(N), N <= 1,000. A sweep can be O(N squared) in a fully incompatible queue; yield between anchors and stop scheduling new SQL at worker limits. Query cost is at most two batched reads per 100 scanned candidates, plus two bounded pair transactions and outcome reconciliation if needed. Stop early once ten non-recent eligible candidates are found. Instrument query count/latency; do not claim these bounds meet a production latency target.

## H. Concurrency and failure handling

The event loop provides synchronous mutation ordering, **not** atomicity across awaits, SQL commits and adapter operations. Pair gates serialize application writers; database row locks serialize durable safety decisions. An external database edit bypasses application notifications and remains an explicit limitation.

Every reservation captures account/owner generations, operation key, server epoch and lease. Cancel/leave/disconnect/revocation/suspension invalidates affected generations synchronously before any persistence wait. Every late continuation checks those captured values; invalid continuations perform compensation only. Visible state changes increment the account revision once per synchronous transition; acknowledgements never roll revisions backward.

| Scenario | Required resolution |
| --- | --- |
| Repeated join | Same request fingerprint returns original result; fresh request from same queued owner returns successful `ALREADY_QUEUED`; matched owner gets `ALREADY_MATCHED`; no second node. |
| Concurrent scheduler workers | One synchronous reservation acquisition wins; all other candidate results are stale. Four logical workers may process disjoint pairs, but only two hold background database leases. |
| Multiple sockets/account | First accepted join acquires the owner generation. Secondary cannot cancel/skip/leave/block/report for that owner; status is read-only. No silent takeover. |
| Simultaneous skips | One terminal mutation wins. Only that accepted initiator may enqueue after confirmed end; old-match loser gets `STALE_MATCH`. |
| Cancel during reservation | Immediately invalidate the caller's search/reservation and release its owner. Prepared DB/room completion cannot publish. Counterpart is requeued with original priority only after safe resolution. |
| Disconnect during SQL | Same generation invalidation; no grace or restoration. A second live tab stays IDLE/unowned, never inherits the match. |
| Logout/revocation during creation | Add a proposed internal pre-write revocation fence after validating the signed token, before awaiting the UPDATE. It invalidates the owner/reservation synchronously; the existing success-only notification then disconnects sockets. Canonical session-row locks order durable activation versus revocation. A failed logout still returns 500 without clearing its cookie; an interrupted match is not restored. |
| Suspension during creation | Fence all account work on accepted admin action, lock user/session rows, persist suspension/revocation; then cancel/end and disconnect all account sockets. Failed/unknown writes remain fail-closed, not falsely successful. |
| Block during creation | Resolve target from owned history, synchronously fence that pair, invalidate its reservation, then serialize the block writer with creation/activation under canonical user locks. If activation won first, the successful block still ends it before block confirmation. |
| Delayed previous-match event | Request's server epoch and exact match/search reference must match the current resource; never reinterpret it as control of the latest match. |
| Partial room preparation | Remove all prepared members, invalidate reservation and compensate/reconcile history. Never publish a one-person/extra-member match. |
| Definite creation failure | No found notification; clean prepared state and requeue eligible owners within original deadlines, with bounded retry/backoff. |
| SQL timeout or lost write response | Timeout is not rollback proof. Destroy/quarantine the connection, retain fences, reconcile the same operation key; never create a replacement under a new key. |
| End persistence failure | Stop both memberships and active in-memory state immediately. Mark affected available states RECOVERING, return `SERVICE_UNAVAILABLE` rather than successful durable leave/skip/block. No automatic requeue until reconciliation confirms the terminal record. |
| Graceful shutdown | Mark DRAINING, refuse joins, invalidate reservations, remove rooms, attempt bounded durable endings, then close sockets. Do not accept work while draining. |
| Crash/restart | New server epoch; no transient ownership/queue restoration. Before READY, reconcile old scoped rows to terminal history and classify publication under H.1; UNKNOWN outcomes remain fenced. No arbitrary other scope is touched. |

For an uncertain write, acquire the same canonical user-row locks in a fresh transaction, wait for the earlier transaction to be resolved, then perform a current locking read of its creation key or terminal row. An unlocked ordinary read returning no row does **not** establish absence while the original write might still commit. Once definitive absence is fenced, an invalidated attempt stays cancelled; a valid same-epoch reservation may retry only the same key before its deadline. A confirmed row can resume only that still-valid live reservation, or is ended/classified under H.1; restart, ABORTED and UNCERTAIN never restore a match. Retry reconciliation with bounded backoff (1, 2, 4 seconds, then at most 30 seconds between attempts); keep admission closed for affected accounts while uncertain. If backlog bounds are reached, reject new matchmaking work, preserve fences and alert the operator.

TiDB supports current locking reads in pessimistic transactions; the future repository must explicitly select/verify this mode rather than assume cluster defaults. MySQL uses its corresponding transactional row-lock behavior. This does not require global database configuration changes. [TiDB pessimistic transaction documentation](https://docs.pingcap.com/tidb/stable/pessimistic-transaction/).

Notification loss cannot be made atomic with DB commit. ACTIVE is a durable preparation state, not proof of local publication or notification delivery. Local publication and the separate persisted disposition follow H.1; status repairs current state only, not missing history. A disconnected owner always loses its match. No exactly-once delivery or restoration is claimed.

### H.1 Durable activation, publication disposition and compensation

Keep three tables; add `matches.publication_state` with UNPUBLISHED, PUBLISHED, ABORTED, UNCERTAIN. PENDING is inserted UNPUBLISHED. The activation transaction may commit ACTIVE/UNPUBLISHED, but only the final guarded non-awaiting MATCHED transition is **local publication**. It records a private process-epoch/generation proof and enqueues notifications. Once that transition occurs, a later disconnect is an ordinary published-match termination, even if neither notification is received.

After local publication, conditionally mark UNPUBLISHED -> PUBLISHED. This marker means the process observed its authoritative publication transition, **not** that both clients received anything. Marker retries use the same match/creation key and cannot overwrite ABORTED. A live published match whose marker is pending can become a block/report context only when its safety transaction validates that trusted same-epoch proof and atomically confirms/promotes PUBLISHED; client assertions of seeing a match are not proof. Hold the proof in bounded recovery state until marker/termination durability is resolved. On uncertain marker writes, reconcile the row; never manufacture publication after a restart from ACTIVE alone.

| Known outcome before local publication | Required history compensation and safety eligibility |
| --- | --- |
| Cancel/leave accepted before the final guard | Existing row -> ENDED/ABORTED, search_cancelled; absent row stays absent. No block/report eligibility. |
| Search deadline / reservation lease expiry | ENDED/ABORTED, search_timeout / reservation_expired; never an eligible context. |
| Revoked/expired session | ENDED/ABORTED, session_revoked / session_expired; no eligibility. |
| Suspension / other current account-policy failure | ENDED/ABORTED, account_suspended / activation_failed; no eligibility. |
| Pair blocked while pending | ENDED/ABORTED, blocked; no eligibility from this attempted match. The older authorized context used to block is unchanged. |
| Room preparation/membership validation failure | ENDED/ABORTED, activation_failed; no eligibility, even if ACTIVE/started_at had committed. |
| Unknown insert/activation/compensation response | Retain UNPUBLISHED classification and allocations/fences until resolved. It is ineligible while unknown; do not acknowledge a definitive cancellation until compensation/absence is known. |

ABORTED is irreversible and always ineligible, regardless of started_at or end_reason. Compensation sets the terminal status/disposition atomically after resolving any earlier writer; late continuations cannot mark it PUBLISHED. If local publication already won, do not relabel it ABORTED merely because cancellation/auth failure arrived afterward; terminate normally and retain its legitimate safety context.

Restart uses canonical locks/current reads to settle earlier transactions first. A remaining PENDING/UNPUBLISHED attempt could not have published and becomes ENDED/ABORTED. ACTIVE or ENDED with UNPUBLISHED and no surviving proof becomes terminal UNCERTAIN; it might have published before the crash or might not have. PUBLISHED remains PUBLISHED when ended for restart; ABORTED remains ABORTED. Known in-process pre-publication failures must be persisted as ABORTED before their recovery obligation is released; a crash before that persistence is acknowledged leaves an explicitly uncertain, ineligible record, never an automatically eligible one.

UNCERTAIN is terminal and cannot be promoted to PUBLISHED or used as a report/block context in Phase 1. This conservative policy can deny a real participant whose notification arrived just before a crash but whose marker did not persist. It prevents unpublished/known-aborted attempts from becoming safety contexts by inference. A retained ID is only a reference; no event receipt, client timestamp or durable ACTIVE row bypasses the disposition check. There is no database/local-memory/network atomic transaction.

### H.2 Session-wide logout and account-wide suspension fences

The proposed pre-write fence extends `session.js`/logout integration; it is not a Phase 0 hook. The existing success-only `onSessionRevoked` callback cannot protect the interval before a write response arrives. Validate the signed token locally, derive its exact session/user pair, and synchronously install a **session-wide** fence before acquiring a critical DB lease or starting the update. Invalid/unsigned tokens cannot fence arbitrary identities. Logout remains able to revoke its own expired/inactive session and clear its cookie; it is not a privileged safety mutation requiring an active account.

- The fence covers every existing connection and in-flight initialization/command belonging to that session, not only the owner socket issuing logout. Invalidate all captured session/owner generations, stop affected local pairing and mark those connections unavailable for matchmaking. Check the fence both before and after every initialization/auth await and immediately before registration/publication. No new connection can pass from a pre-fence lookup into presence afterward.
- All seven protected events on that session are denied while PENDING/UNKNOWN, including status and completed-result replay; use SERVICE_UNAVAILABLE with null snapshot while pending, SESSION_REVOKED only once known. Local cleanup needs no command/SQL admission. A handshake may complete legacy authentication before the fence is observed, but must not gain Phase 1 initialization/control.
- Concurrent logout calls coalesce into one session-fence generation and one shared revoke/reconcile operation. Each waiter observes its result; no request owns an independent right to clear the fence. A newer attempt cannot be unfenced by an older request's completion. Coalesced HTTP requests clear their own cookies only after confirmed revocation; failures preserve them.
- On a definite pre-dispatch rejection, no write can still arrive: retire that attempt only after its captured initialization contexts have been invalidated/drained. On a confirmed rollback, acquire current canonical user/session locks, verify the session remains unrevoked/unexpired and the account eligible, and verify there is no other pending/unknown revoke or account fence before permitting new initialization. An already-issued COMMIT/update whose reply was lost is not a definite rollback.
- UNKNOWN retains the fence, recovery responsibility and any reservation capacity. Reconcile the same exact session under canonical locks on the maintenance critical lane. If revoked, complete successful cleanup; if definitively still valid and no writer/other fence remains, release only the matching generation. No timeout or fixed TTL releases uncertainty.
- After a valid rollback, existing connections need a fresh current-session check and new initialization generation before rejoining presence as IDLE. Do not restore ownership, queues, rooms or matches. New connections rejected during the fence must initialize afresh. Other independent sessions remain valid throughout; they can control the account only after any account-level reservation/end recovery has settled.
- A confirmed revoked fence can be reclaimed only after all pre-fence contexts and shared waiters are drained; subsequent initialization must read the revoked DB row. Unresolved fences are bounded by admission/backpressure, never discarded for memory convenience.

Administrative suspension instead installs an **account-wide** generation fence after initial authorized admin/context resolution; it covers all subject sessions, new logins/initializations, commands and reservations. The suspension transaction reauthorizes its administrator, locks the user, disables it and revokes all its sessions. Account and session fences compose restrictively: releasing one cannot override the other. Confirmed rollback/unknown resolution requires corresponding account/current-session verification before release; interrupted matches are never restored. Only the exact suspended account is affected. Direct external edits retain K's notification limitation.

## I. Database design

Existing tables remain unchanged:

| Table | Existing columns/constraints and role |
| --- | --- |
| `users` | `id CHAR(36)` PK; unique `email VARCHAR(254)`; display_name, college_domain (indexed), email_verified/adult_attested Boolean, status VARCHAR(20) default active, created_at TIMESTAMP. No existing administrator role column. |
| `verification_otps` | email PK; display_name, 64-character HMAC, BIGINT expiry/window/last-send times, attempts/sent_count; expiry index. Consumption deletes the row. |
| `auth_sessions` | UUID id PK; user_id, created_at/expires_at BIGINT, nullable revoked_at; user and expiry indexes; no JWT values or cascading FK. |

All proposed UUID columns are canonical lowercase `CHAR(36)` with binary-compatible comparison; all proposed times are BIGINT UTC epoch milliseconds. Only fields marked nullable below accept NULL. No new table contains emails, cookies, tokens, session IDs, socket IDs, IPs, messages or recordings.

### `matches`

| Column | Type / nullability | Constraint/meaning |
| --- | --- | --- |
| id | CHAR(36), NOT NULL | PK; opaque public match reference, never permission by itself. |
| creation_key | CHAR(36), NOT NULL | UNIQUE; stable internal reservation-write idempotency key. |
| deployment_id | CHAR(36), NOT NULL | Stable configured recovery/test namespace. Every history query is scoped. |
| server_epoch | CHAR(36), NOT NULL | Boot UUID creating the record; not a session identifier. |
| user_a_id, user_b_id | CHAR(36), NOT NULL each | Logical users relationships; distinct, canonical `a < b`; never client payload identity. |
| status | VARCHAR(16), NOT NULL | PENDING, ACTIVE, ENDED. |
| publication_state | VARCHAR(16), NOT NULL | UNPUBLISHED, PUBLISHED, ABORTED, UNCERTAIN; H.1 defines meaning independently of durable ACTIVE. |
| created_at | BIGINT, NOT NULL | PENDING attempt creation time. |
| started_at | BIGINT, nullable | Set only at durable ACTIVE transition. |
| ended_at | BIGINT, nullable | Set exactly once at terminal transition. |
| end_reason | VARCHAR(32), nullable | Internal terminal classification; not sent raw to partner. |

Indexes: unique creation_key; `(deployment_id,status,server_epoch)` for recovery; `(deployment_id,user_a_id,ended_at)` and corresponding user_b index for participation/history; `(deployment_id,ended_at,id)` for bounded retention. There is intentionally no unique pair constraint: the same two people can match again. Existing user-row locking plus participant queries enforce one pending/active pair per account in this single-instance design; a two-column pair index alone cannot enforce that invariant.

Internal end reasons: `left`, `skip`, `disconnect`, `session_revoked`, `session_expired`, `account_suspended`, `blocked`, `search_cancelled`, `search_timeout`, `reservation_expired`, `activation_failed`, `service_error`, `server_shutdown`, `server_restart`. PENDING is UNPUBLISHED with no started/ended/reason. ACTIVE has started only and UNPUBLISHED/PUBLISHED disposition. ENDED has ended/reason, may have started, and ultimately PUBLISHED/ABORTED/UNCERTAIN disposition; ENDED/UNPUBLISHED is allowed only while its exact compensation/marker recovery remains fenced. ABORTED/UNCERTAIN require ENDED and never qualify as safety history. Terminal timestamp/reason are first-writer-wins; later operations do not reopen the match. The post-publication marker may settle a still-UNPUBLISHED terminal row, but cannot overwrite ABORTED or UNCERTAIN.

### `user_blocks`

| Column | Type / nullability | Constraint/meaning |
| --- | --- | --- |
| blocker_id, blocked_id | CHAR(36), NOT NULL each | Composite PK `(blocker_id,blocked_id)`; logical users relationships, distinct accounts. |
| created_at | BIGINT, NOT NULL | Immutable first successful block time. |

Reverse lookup index `(blocked_id,blocker_id)`. A block in either direction excludes the pair. Repeated insertion preserves created_at. Blocks survive server restarts and match deletion; no automatic expiry or unblock API in Phase 1. Future account deletion/unblock requires separate policy; do not cascade away protection accidentally.

### `user_reports`

| Column | Type / nullability | Constraint/meaning |
| --- | --- | --- |
| id | CHAR(36), NOT NULL | PK; private reporter/admin receipt. |
| match_id | CHAR(36), NOT NULL | Logical retained match relationship. |
| reporter_id, subject_id | CHAR(36), NOT NULL each | Derived from that match; distinct user relationships. |
| category | VARCHAR(32), NOT NULL | spam, harassment, hate_or_discrimination, sexual_content, threat_or_safety, suspected_underage, other. |
| status | VARCHAR(16), NOT NULL | OPEN, REVIEWING, RESOLVED, DISMISSED. |
| created_at | BIGINT, NOT NULL | Immutable report timestamp. |
| reviewed_at | BIGINT, nullable | Terminal review timestamp. |
| reviewed_by | CHAR(36), nullable | Authorized administrator account ID. |
| resolution | VARCHAR(24), nullable | `no_action`, `account_suspended`, `dismissed`; terminal status only. |
| review_version | BIGINT, NOT NULL, default 0 | Nonnegative safe-integer monotonic review version; compare expected version to reject an old decision. |
| last_review_key | CHAR(36), nullable | UNIQUE stable operation UUID of the latest accepted review transition; null before review. |

UNIQUE `(reporter_id,match_id)` and nullable last_review_key; indexes `(reporter_id,created_at)` for persistent quotas, `(status,created_at,id)` for bounded admin review, `(match_id,created_at)` for retention holds, `(subject_id,created_at)` for restricted review. Review version/key and publication_state are metadata inside the same three-table proposal, not additional tables or a socket-event journal. No free-text notes/attachments, automatic sanctions or peer-visible report counts.

Logical relationships are checked transactionally; no cascading foreign keys are proposed. Do not rely on version-dependent CHECK/FK enforcement for safety. Validate canonical order, status/time combinations and report participation in repositories regardless of optional verified database CHECK support. Step 1.2 must verify the target version/DDL behavior; existing Phase 0 runner demonstrates target/TLS/schema checks. [TiDB constraint compatibility](https://docs.pingcap.com/tidb/stable/constraints/).

```mermaid
erDiagram
    USERS ||--o{ AUTH_SESSIONS : owns
    USERS ||--o{ MATCHES : participant_a
    USERS ||--o{ MATCHES : participant_b
    USERS ||--o{ USER_BLOCKS : blocker
    USERS ||--o{ USER_BLOCKS : blocked
    MATCHES ||--o{ USER_REPORTS : context
    USERS ||--o{ USER_REPORTS : reporter
    USERS ||--o{ USER_REPORTS : subject
    USERS ||--o{ USER_REPORTS : reviewer
    USERS {
        char id PK
        varchar status
    }
    AUTH_SESSIONS {
        char id PK
        char user_id
        bigint expires_at
        bigint revoked_at
    }
    VERIFICATION_OTPS {
        varchar email PK
        char otp_hash
        bigint expires_at
    }
    MATCHES {
        char id PK
        char creation_key UK
        char deployment_id
        char server_epoch
        char user_a_id
        char user_b_id
        varchar status
        varchar publication_state
        bigint created_at
        bigint started_at
        bigint ended_at
        varchar end_reason
    }
    USER_BLOCKS {
        char blocker_id PK
        char blocked_id PK
        bigint created_at
    }
    USER_REPORTS {
        char id PK
        char match_id
        char reporter_id
        char subject_id
        varchar category
        varchar status
        bigint created_at
        bigint reviewed_at
        char reviewed_by
        varchar resolution
        bigint review_version
        char last_review_key UK
    }
```

The diagram shows logical relationships, not proposed FK declarations; optional reviewer and deferred creation of users from OTPs are not mandatory parent relationships. An OTP may have no corresponding user.

Report/block resource eligibility is revalidated **inside its write transaction**: the current authorized actor is a participant in the scoped record; started_at is present; status is ACTIVE or ENDED; and publication_state is PUBLISHED. A trusted same-epoch local-publication proof may conditionally promote UNPUBLISHED to PUBLISHED in that same transaction before accepting safety changes. Mere durable ACTIVE, client claims and ABORTED/UNCERTAIN records never qualify. For ENDED require `now < ended_at + 24 hours`; the exact boundary is expired. A PUBLISHED active match remains eligible during its lifetime. Lost notification of an actually published/marked match does not erase its durable context, although the frontend may lack its reference. Resolve the counterpart internally; never accept a partner account ID.

Normal ended history retention remains 30 days, beyond the 24-hour report window. Ninety-day report retention from creation is an accepted **local testing policy**, not a real-user retention decision. Only terminal RESOLVED/DISMISSED reports can expire automatically at that point; OPEN/REVIEWING reports are held, escalated to the restricted operator queue after seven days and again before day 90, and never silently deleted or automatically dismissed/sanctioned. Linked match context remains held while any retained/unresolved report needs it; do not claim a universal 91-day upper bound for unresolved cases. Synthetic exact-fixture cleanup is separate and can remove its explicitly owned test reports.

A reviewed retention/escalation/privacy policy, responsible reviewer and unresolved-report disposition are mandatory before any real-user deployment; that deployment is outside Phase 1. Bounded cleanup locks/rechecks exact eligible IDs and holds, removes eligible reports before unreferenced history, and never deletes active rows or expires blocks. Inability to obtain an unresolved-report review is an escalation/approval blocker, not permission to erase the case.

Startup recovery processes only the configured deployment_id and old server epochs in bounded batches. Authentication may remain available, but matchmaking is RECOVERING until stale PENDING/ACTIVE records have definitive terminal outcomes. A deployment ID must stay stable across normal restarts; live tests get unique scopes so their recovery cannot end ordinary users' matches. Running two matchmaking servers for the same scope is unsupported and prohibited operationally; a namespace is not a distributed lease.

Recovery also classifies old ENDED/UNPUBLISHED records under H.1; it never upgrades an uncertain unpublished attempt merely because started_at exists. Feature-disabled Phase 0 mode does not perform this recovery or require any matchmaking table.

Step 1.2 will propose additive, idempotent creation of exactly these three tables, with indexes inside the create definitions and schema verification on rerun. If an existing table disagrees, stop rather than alter/drop it automatically. Preserve all existing tables/data. SQL migration files, DDL execution, runtime version checks and database access are expressly not performed in Step 1.1.

## J. Room lifecycle

Generate an internal room key from server epoch plus a fresh random identifier; it is never a client field or a substitute for authorization. Prepare only reserved owner sockets, retaining existing session rooms. Verify exactly those two members and their connection generations before activation. Secondary tabs never join the private match room.

PENDING preparation cannot emit partner notifications. ACTIVE history, final eligibility/generation/deadline checks and the paired in-memory transition precede `match:found`. All public snapshots are projected per recipient, not broadcast as raw account objects. A successful room join alone grants no protected-event permission.

Termination first invalidates active generation, detaches both accounts and removes both memberships. Set affected accounts RECOVERING while terminal durability is unresolved and emit local `match:ended` with that authoritative snapshot before awaiting persistence. Confirm/reconcile the terminal row, then return availability to READY and publish the newer state; only then acknowledge durable success or allow a skip continuation. Repeated cleanup uses the same terminal operation; a closed-room reference cannot act on any newer room. On adapter cleanup failure disconnect affected sockets, retain recovery/backpressure, and do not treat uncertain membership as a functioning match. Restart restores no rooms. Socket.IO normally removes a disconnected socket from rooms, but engine/index/peer cleanup is still required. [Socket.IO room lifecycle](https://socket.io/docs/v4/rooms/).

## K. Security architecture

Every business event uses: cheap envelope/packet validation; trusted handshake identity for limiter attribution; fresh session/account verification; epoch check; request-ledger handling; current owner and resource checks; domain policy; generation-guarded mutation. Revalidate both parties before durable activation. Account checks include active status, email verification, adult attestation and current college-domain allowlisting for matchmaking, even though Phase 0 session restoration itself does not recheck the allowlist.

Unknown fields, prototype pollution keys, nested objects where scalars are required, client identity/socket/room keys, malformed UUIDs and oversized inputs are rejected. IDs are references, never capabilities. Require an acknowledgement callback for mutations; otherwise reject without effects. Rate limits aggregate by authenticated account across tabs/sessions; untrusted forwarding headers cannot alter identity. Apply the same origin policy to WebSocket and polling. Preserve baseline missing-Origin handshake behavior for regression compatibility, but Phase 1 initialization/events require a present allowlisted Origin; browser and live test clients supply it. A baseline socket without Origin may receive its existing self-only auth event, but gains no matchmaking presence or control.

Authentication database failures fail closed with no partner snapshot. Revoked/expired/ineligible sockets are removed; owner cleanup cannot depend on their sending a final command. Stored JWT/session data, arbitrary driver exceptions and emails are never logged by matchmaking. Safe response codes have no raw SQL, account IDs or row existence clues. Account suspension is not inferred from report count.

Proposed admin surface: authenticated, allowlisted administrator sessions only; `GET /api/admin/safety/reports` returns at most 25 records with opaque cursor; `POST /api/admin/safety/reports/:reportId/review` accepts only an allowlisted review transition and optional suspension decision. No public admin UI or unauthenticated alternative is introduced. The report determines the subject; a client cannot supply a target user. Current session validation and `SAFETY_ADMIN_USER_IDS` membership are required on every request; empty configuration denies all. Apply existing origin/CSRF, JSON/error policy and an additional 10 admin mutations/minute/account limit. Administrative output is restricted and must never be forwarded to ordinary sockets.

Even restricted admin responses project only reportId, matchId, category, status, created/reviewed times, resolution and reviewVersion; an action ack may echo its own operationId. Review requests use that expectedReviewVersion plus a fresh operationId and allowed transition/decision. Reporter/subject/reviewer account IDs, email addresses, session/socket IDs and IPs remain server-side. The report reference selects a subject internally; no client needs the subject's account identifier.

On accepted suspension, synchronously fence that subject, lock its user and session rows and report under a defined canonical order, set existing user status to `disabled`, revoke every live auth session, and commit. Then emit an internal account-suspended notification: invalidate all ownership/reservations, end active pairing, disconnect every current account socket across sessions, and remove its presence. Return success only after durable suspension and local cleanup. If commit is uncertain, keep admission fenced and reconcile; do not claim suspension failed harmlessly or succeeded durably. On definite rollback release the fence only after restoring known-safe state; no interrupted match is restored.

All writers lock users first in sorted order, sessions next in sorted order, then match/report/block records in stable key order. An admin action needing pair termination performs that separately after the subject suspension transaction; it must not acquire the counterpart's user row out of order inside an already-held single-user transaction. This avoids an avoidable cross-service deadlock.

### K.1 Transactional authorization and durable ordering

Gateway/HTTP authorization is admission only, not the final authorization point for a durable block, report or review. Resolve immutable resource participants read-only, then acquire the appropriate database lane and a short transaction. Lock the **union** of all involved user rows in canonical account-ID order, including the acting administrator when distinct from the subject; then lock required session rows in canonical order, then match/report/block resources. Do not lock participants first and append a lower-sorting actor later. If resource relationships differ on locked reread, abort and retry admission rather than extending the lock set out of order.

The transactional authorization point is the current locked check of the actor's user eligibility, exact session owner/revocation/expiry, resource participation/publication/window and current administrator allowlist membership where required. Preserve the accepted connection/owner generation for ordinary safety commands; check local session/account fences and policy generation before issuing the write/COMMIT. An accepted suspension coordinator can finish/reconcile its own target-fence generation, but that grants no new actor request a bypass and never replaces current administrator/session checks. Administrator configuration is immutable during a process epoch; any future hot reload would need a permission fence and is not silently assumed. Review accepts a report reference, expected review_version and stable operation UUID, never a target account ID.

| Operation | Checks under locks before accepting durable changes |
| --- | --- |
| Block | Fresh acting user/session eligibility; own scoped PUBLISHED match or valid local proof promotion; 24-hour ended window; derived counterpart; count limit; idempotent pair key. Then persist block and compensate any affected pairing without authorizing from a stale gateway lookup. |
| Report | Same fresh actor/session/context/publication checks; exact category including suspected_underage; unique reporter/match and persistent quota under reporter user lock. Then insert OPEN; no automatic sanction. |
| Administrative review/suspension | Fresh acting administrator user/session eligibility and configured membership, scoped report/current version, intended legal transition and derived subject. Suspension locks subject user and all subject sessions while holding the actor locks, disables/revokes, and records the review atomically. |

Logout uses compatible user-then-session row locking when the integrated system is enabled, preserving its own-session expired-token/idempotent semantics. Suspension uses an account fence; logout uses only its session fence. If revocation/suspension wins the canonical locks before a safety authorization point, the safety write sees ineligibility and aborts. If a safety transaction already passed locked authorization and its COMMIT was issued first, later revocation cannot undo a legitimate committed report/block/review. A pending local fence stops new work and attempts not yet committed; it cannot recall an already-issued database COMMIT. Preserve such committed rows even if the response is lost or the actor disconnects; withhold an unsafe client success until outcome is known.

Unknown safety outcomes retain their exact pair/report operation gate and keys. Reconcile under the same canonical user/session/resource locks: block uses its directed pair key, report its unique reporter/match and preallocated report ID, review its report ID/review_version/last_review_key. If a later legitimate review has advanced the version, do not replay or reverse the older decision; return current restricted state/uncertainty rather than fabricate the original result. Any genuinely new write requires fresh transactional authorization. Reconciliation may inspect an already-committed result after actor revocation to preserve truth; it does not grant that revoked actor renewed control or undo the write.

Phase 0 OTP verification currently locks OTP then user and creates the new session inside that transaction. No matchmaking/safety/logout transaction may lock an OTP row. Holding the subject user lock while suspending serializes returning login/session creation: earlier committed sessions are revoked; a later login sees disabled and fails. No sessions-before-users locking is introduced. Actor/subject user locks serialize new safety writes with status changes; the suspension transaction does not acquire a counterpart user after already holding other locks. Standalone logout and these new wrappers are integrated only in Steps 1.4-1.5, not required to claim complete socket fencing during the 1.2 foundation gate.

Direct out-of-band DB updates cannot trigger immediate in-process notification: current-event checks, new handshakes and reservation revalidation catch them, but an idle already-connected socket can remain until its next validation/expiry. Operators must use the authenticated suspension path for the immediate disconnect guarantee. Multiple instances require distributed notifications and ownership, deferred in O/Q.

## L. Blocking, reporting and restricted review

Only the owning connection may invoke safety mutations; an unowned IDLE connection may acquire ownership for a safety command without queueing. A secondary connection receives OWNERSHIP_CONFLICT. Block/report need no active conversation: the authorized 24-hour history rule applies. A safety-only acquired idle owner is released after completion; an existing owner remains unless its affected match/search ends under the state rules.

For block, resolve the counterpart, fence the canonical pair and prevent late reservation activation. End any current pairing of that pair (not an unrelated newer match), write the block idempotently under canonical user locks, and confirm only after commit and cleanup. If the pair was pending, a nonblocking counterpart can requeue only after reconciliation; the caller's affected search ends IDLE and requires explicit join. On definite persistence failure no durable block is claimed; any already interrupted pairing stays ended. On unknown outcome keep the pair fenced and return SERVICE_UNAVAILABLE pending resolution. A repeated existing block is confirmed without changing its timestamp. Matching exclusion checks both directions without telling either account who blocked them.

For reports, follow K.1's full transactional actor/session authorization and canonical lock union before validating PUBLISHED history/category/quota and inserting OPEN. Duplicate fresh requests return successful DUPLICATE_REPORT with the original private receipt, only after current actor authorization. Report creation alone does not end a match, create a block, suspend anyone or notify the subject. `suspected_underage` explicitly records a concern, not verified age or wrongdoing; it triggers restricted human review, never automatic suspension. Email control and adult attestation independently prove neither enrollment nor age. The UI may offer block as a separate explicit action.

Authorized review permits OPEN -> REVIEWING -> RESOLVED or DISMISSED; an administrator may atomically claim and complete an OPEN report. Each transition checks/increments review_version and records its stable last_review_key; terminal review time/reviewer/resolution are set together. Terminal states do not reopen in Phase 1. RESOLVED uses no_action or account_suspended; DISMISSED uses dismissed. Escalate unresolved reports under I's local retention policy. The subject and counterpart receive no report/block notification, category, reporter identity or administrative note. Match termination to the counterpart is only `partner_left` or a genuine generic service/shutdown reason.

## M. Frontend architecture

Propose `frontend/src/matchmaking/useMatchmaking.js` for the one existing authenticated socket's subscriptions, snapshots, correlation and pending commands; `MatchmakingPanel.jsx` for the idle/search/found/ended views; `SafetyActions.jsx` for confirmations/category form. Integrate through `App.jsx` without redesigning login/OTP or adding a message composer. Do not open a second socket for every component/render.

| Authoritative condition / local condition | Required presentation |
| --- | --- |
| IDLE, ownership none/self, READY | Authenticated dashboard and explicit Start search; optional Release control if retained owner. |
| QUEUED or MATCHING | Searching, fixed deadline countdown, cancel; MATCHING never displays a guessed partner. |
| MATCHED, ownership self | Generic Verified partner, truthful email-verification/18+ attestation explanation, skip/leave/block/report; no message input. |
| IDLE after cancel/timeout/end | Distinct local notice derived from matching notification; search only after an explicit request. |
| Ended match with retained authorized receipt | Block/report controls for the one most recently observed match, disabled during recovery and removed at the server-supplied safety deadline; no history list. |
| ownership other | Read-only Other tab controls matchmaking, no partner/search resource fields; never steal ownership. |
| RECOVERING/DRAINING | Service unavailable/reconnecting recovery notice; block duplicate actions, retain auth sign-out. |
| Socket/network loss | Immediately stop presenting an active match; reset pending intent and wait for fresh connection state. |
| Reconnect | New local connection generation, wait for authenticated then match:state/status; IDLE unless another owner exists. Never replay buffered join/skip/block automatically. |
| Pending action/ack loss | Busy indication; at 10 s status resync, not an assumed success or a new mutation ID. |
| Block/report | Accessible confirmation and category selector; success only after safe ack/confirmed event, failure clearly distinguishes not saved. |

Use the contract's server epoch/revision and a local connection-generation guard. Apply a newer snapshot; ignore older snapshots, and treat same revision as the same state. Cached old acknowledgements can settle their own request but cannot replace a newer UI snapshot. After a new connection only its initialized baseline may reset revision comparison. Notifications about an old resource cannot clear a newer one.

Keyboard-operable controls, visible focus, semantic buttons/forms, labelled confirmations, focus restoration, polite live status and assertive errors are required. Announce state changes rather than every countdown tick. Support reduced motion and narrow screens without horizontal overflow. Do not imply independently verified age/enrollment: current email control and an adult checkbox are the available evidence, despite some existing aspirational landing copy.

Retain at most one private in-memory recent context: the latest owner-authorized match:found reference, then its matching match:ended receipt with endedAt/reportWindowEndsAt. The latter comes from the first local termination time used by persistence; do not derive a fresh 24-hour allowance from receipt time. A later observed authorized match replaces it; stale old ended events cannot replace a newer context. On the ended screen allow explicit block/report using that matchId and the existing safety events; the server still reauthorizes the durable context. Keep no partner account identifier, auth data, multi-item history or localStorage/sessionStorage copy.

Clear the reference on logout attempt, identity/session reinitialization, revoked/expired/unauthenticated state, new connection generation (including reconnect), page reload, or reportWindowEndsAt expiry. Check the deadline on focus/action as well as a timer. If an active match ends without the corresponding authorized ended receipt/timestamp, clear post-match eligibility instead of inventing an end time from a snapshot/ack. Page refresh/reconnect/lost found-and-ended notifications can therefore remove the safety controls even while a durable context remains eligible. This is an explicit Phase 1 limitation; no new history event/endpoint, receipt-recovery mechanism or automatic safety request is added. Server eligibility remains authoritative if a race expires the reference before submission.

## N. Privacy-preserving observability

| Metric | Definition |
| --- | --- |
| Online accounts / waiting / capacity / active matches | Gauges from eligible presence, queued nodes Q, reserved/recovery holders H, allocation count(A) and match indexes; no user list. |
| Match creation latency | Histogram from reservation creation to visible activation; separate failed/expired outcomes. |
| Search duration | Queue entry to match/cancel/timeout; include outcome and exclude fake zero-time successes. |
| Terminations | Counters using fixed internal reason enum; never include participant identifiers. |
| Failed reservations / unauthorized / limited events | Fixed reason/event labels; separate handler rejections from transport closes. |
| Database failures / query volume | Operation-name and bounded error-code counters, unknown outcomes tracked separately. |
| Memory | Process RSS/heap and bounded-map sizes, timers, worker backlog; inspect slope after cleanup. |

Logs contain coarse timestamps, event/operation names and safe machine codes. Do not log JWTs, OTPs, cookies, real emails, IPs, session/socket/account IDs, room keys, report payloads or high-cardinality request IDs by default. Administrative review data stays in restricted storage, not general telemetry. No public presence roster, report counter or candidate list exists.

This policy applies to the proposed matchmaking/safety telemetry. Existing explicitly enabled local-development OTP output remains a separate Phase 0 behavior; tests privately capture only synthetic OTPs and never include that output in logs or evidence delivered for review. Production continues to suppress it.

## O. Future scaling boundary

Keep state ownership, reservation, rate-store, revocation notification and room adapters behind small interfaces. A later Redis-backed implementation would need distributed account ownership leases/fencing, atomic pair reservation, durable operation idempotency, shared quotas, cross-instance room notifications, suspension/session revocation propagation and crash/lease recovery. Database uniqueness alone and a Socket.IO adapter alone do not supply all those guarantees. Distributed coordination, Redis deployment and multi-instance load are not Phase 1 implementation work.

## P. Sequential implementation plan and review gates

Every row ends at a review gate. A failed prerequisite blocks the next stage; approval of this document is not authorization to begin Step 1.2 during this task.

| Stage | Objective and dependencies | Scope and expected changed files | Required tests / acceptance | Stop condition |
| --- | --- | --- | --- | --- |
| 1.2 Safety and database foundation | After final approval of revised specs | Future three-table migration/runner/schema verification, repository and standalone safety/admin service tests, injected authorization/notification seams and disabled-mode config. No engine required and no live gateway mounted. | Foundation portions of DB/SAFE/SEC cases: actual constraints, publication predicates, actor transactions, quotas, synthetic admin authorization and exact cleanup. Stub only engine/notification boundaries; do not claim active socket/race integration passes. Existing data and Phase 0 startup/tests usable with feature disabled. | Stop on target/TLS/DDL/lock failure; finish foundation review before 1.3. |
| 1.3 Core engine | Reviewed 1.2 contracts/repository | matchmaking engine/state/policy; deterministic unit/concurrency fixtures and tests. | MM-QUEUE, MM-STATE, MM-OWN, MM-RACE; invariants after every operation; no duplicate ownership/matches or late finalization. | Stop before socket wiring until race/recovery review passes. |
| 1.4 Socket.IO integration | Reviewed 1.3 | events/lifecycle hooks, shared session-fence coordinator, compatible auth/logout locking and shared-pool admission wrappers; isolated gateway harness and mocked room boundary. Normal feature remains disabled. | Auth/init/command/logout races, exact contract, revision/ack/rate/pool tests; unchanged Phase 0 gates in disabled mode. Full room/safety publication evidence belongs to 1.5. | Do not enable an incomplete engine in the normal server; review gateway/auth integration before 1.5. |
| 1.5 Room lifecycle and safety integration | Reviewed 1.4 | rooms.js, engine activation/termination, safety pair fences/admin disconnect, durable reconciliation. | MM-ROOM, remaining MM-SAFE/RACE/DB; two owners only, block/suspension/logout cleanup and unknown-write recovery. | No frontend until private-room and safety invariants are independently reviewed. |
| 1.6 Frontend | Reviewed 1.5 contract implementation | Proposed matchmaking hook/panel/safety components; scoped App.jsx/styles changes, existing browser helpers/tests; preserve auth/favicon. | MM-UI; accessibility/responsive checks, stale event/lost ack/reconnect/secondary-tab behavior, no message composer. | No stress testing until browser flow and Phase 0 regression review passes. |
| 1.7 Integration and stress tests | Reviewed 1.6 | Extend native tests, exact-ID recovery helpers, controlled mock/live test harness and evidence sections; no public load. | All required cases; mocked 10/50/100/250 clients first; optional 500; opt-in bounded live tiers and abort criteria from test plan. | Stop on security/data cleanup/latency/resource failure; independent review before final sign-off. |
| 1.8 Independent review and GitHub sign-off | Reviewed 1.7 evidence | Final docs and review artifacts; issues/commit/push only under separately granted authorization. | Complete traceability, all regression gates, no unresolved high/critical blockers and explicit limitations. | User approval required to close Phase 1; public deployment and the next phase remain unauthorized. |

`MATCHMAKING_ENABLED=false` is the proposed default through foundation/core/gateway development. Disabled mode requires no new tables/deployment UUID, performs no matchmaking reconciliation, installs no partial business/admin routes and leaves Phase 0 servers/tests usable. Isolated 1.4 tests may wire fakes explicitly without claiming a production-capable room implementation. After reviewed 1.5 integration, explicit local enablement requires all three schemas, deployment scope, publication/room/safety lifecycle, session/account fences and admission wrappers for every shared-pool caller; otherwise admission stays disabled/RECOVERING. No automatic enablement or server action is performed by this document. The test plan distinguishes repository-only 1.2 evidence from engine/socket/browser assertions deferred to 1.3-1.7.

## Q. Carried-forward Phase 0 requirements

| Requirement | Phase 1 disposition |
| --- | --- |
| Persistent per-email OTP quotas independent of consumption | Deferred to a separately approved auth-hardening step; Phase 1 must not claim its matchmaking/report limits fix OTP quotas. |
| Protected socket-event authorization | Required in Steps 1.4-1.5 for all seven events, fresh session/account checks and resources. |
| Active socket disconnection on account suspension | Required in Steps 1.2/1.5 through the authenticated admin service, across account sessions in this process. |
| Expired/revoked session retention and cleanup | Deferred auth-data policy/maintenance; Phase 1 history/report cleanup is a separate scoped requirement. |
| Multi-instance revocation/shared rates | Deferred; single process only, interfaces preserve future replacement. |
| Real OTP email delivery | Deferred; no real emails in Phase 1 tests; preserve existing provider path without claiming delivery validation. |
| Production HTTPS/ingress/cookies/security/load validation | Deferred production gate; Step 1.7 local synthetic stress/security checks do not satisfy it. |

## R. Decision register and specification review

No approved scope decision is intentionally changed. The extra stable deployment UUID is a minimal namespace for safe crash reconciliation and test isolation, not a distributed system. Restricted admin allowlisting resolves the absence of an existing role model without adding a public moderation product. Legacy self-only authenticated payload and missing-Origin handshake behavior are explicitly accounted for; new business authorization closes their misuse without silently redefining Phase 0 tests.

The reviewer accepted local numerical defaults subject to measured latency/resources; the 1,000-account bound now uses the corrected allocation invariant. Administrator allowlisting remains empty by default, and 90-day report retention is a local test policy with unresolved-report escalation, not real-user deletion approval. TiDB transaction/DDL capabilities require a later authorized preflight; none were queried here. Documented limitations include crash-uncertain publication being ineligible, loss of the sole frontend safety reference on reconnect/refresh, out-of-band edits, critical DB lock/outage delays and single-instance operation. These are explicit tradeoffs, not hidden claims of atomicity or achieved capacity. Final approval is still required before Step 1.2.

Final review revisions preserve the five states, three tables, seven client/seven server events and stage order. They add publication_state and review version/key metadata inside those tables, session/account fence rules, queue-allocation conservation, transactional actor authorization, bounded shared-pool scheduling, suspected_underage reporting and an ended-screen safety receipt. No functional code, migration or runtime behavior is introduced here.

The separate consistency review is recorded in the test plan: event names, resource/owner rules, all state edges, defaults, database constraints, seven carried requirements and stage assignments must agree. No assertion in these three documents is evidence that Phase 1 behavior has been implemented or tested.
