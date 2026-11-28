# Phase 1: Socket.IO contract

**Status:** final v1 specification revision after conditional review, Step 1.1; not implemented. Revised 20 November 2026 (Asia/Calcutta). Baseline `e7c1f5a082460d41ca8b56e602a159f91bd88856`. Read with [architecture](phase1-architecture.md) and [test plan](phase1-test-plan.md). Architecture F owns defaults/admission; H.1/H.2 own publication/fences; K.1 owns transactional authorization. Every JSON block is illustrative documentation, not implementation code.

## A. Connection lifecycle

1. Use the existing credentialed Socket.IO connection; JWT remains in the HttpOnly cookie, never a JavaScript payload/local-storage field. Existing issuer/audience/algorithm/session validation, certificate-verified database access, post-room-join recheck and expiry timer remain.
2. Explicit disallowed Origin is rejected for both transports. Preserve baseline handshake acceptance of missing Origin, but require a present allowlisted Origin for Phase 1 initialization and all seven business events. A missing-Origin legacy connection gets no matchmaking presence/ownership. This distinction preserves baseline tests without treating CORS as authorization.
3. On successful existing authentication, emit unchanged `authenticated: {userId}` to that connection only. This is the recipient's own internal account ID, never the partner's. This legacy event has no revision and is not a matchmaking snapshot.
4. For a Phase 1 connection, freshly verify current college allowlisting as well as active/verified/attested/session eligibility. Enforce connection capacity; initialize presence and register its internal account/session connection generation. Emit `match:state` before accepting mutations. Join no match room during initialization.
5. An account's first eligible connection produces IDLE. Additional connections see the same account state, projected as ownership `other` if an owner exists. Initialization/reconnect never steals ownership, restores a queue/match or searches automatically.
6. `match:status` repairs state while connected. On reconnection create a new local connection-generation guard, wait for initialization, then request status if needed. Do not flush Socket.IO's disconnected mutation buffer or replay pending intents automatically.
7. Owner disconnect has no grace: invalidate its generation immediately, remove queue/reservation, end its match and release ownership. Remaining eligible secondary connections stay IDLE/unowned. Losing a secondary alone does not terminate the owner's match.
8. Successful logout retains revoke-before-cookie-clear behavior. A validated **session-wide** pre-write fence covers all its existing connections, pending/new initialization and all protected commands, not just one owner. Concurrent logout calls share one generation/write/outcome; old callbacks cannot release a newer fence. Before/after every auth await and before registration/publication, check that fence. Pending/unknown commands return SERVICE_UNAVAILABLE with null snapshot; confirmed revocation uses SESSION_REVOKED and disconnects that session's sockets. Definite failure preserves the cookie/HTTP 500; release requires H.2's definitive rollback/current-read/drained-generation rules, never a timeout. Other independent sessions remain valid; interrupted matchmaking is not restored.
9. Session expiry triggers owner cleanup before disconnect. App-mediated suspension uses an **account-wide** fence for all subject sessions/new initialization/logins, transactionally reauthorizes the administrator, then disables/revokes and disconnects after confirmed commit. Session/account fences compose; clearing either cannot override the other. Direct DB edits are detected on later fresh checks, not guaranteed immediate idle-socket notification.

Use fresh authorization before each accepted event and durable match activation; the handshake context supplies identity for attribution, not indefinite permission. Block/report also reauthorize the actor inside the durable transaction under canonical user/session locks; administrative HTTP review does the same for its administrator. A legitimate write committed before later revocation is not undone. An auth database error returns SERVICE_UNAVAILABLE with no snapshot, then closes the unsafe connection and cleans its owner. Revoked/expired/suspended errors also close that connection. Pending fences deny initialization/control without treating an unconfirmed logout as success. No new authentication token is introduced. With MATCHMAKING_ENABLED=false none of these proposed business hooks require new tables or interfere with the Phase 0 contract.

## B. Common types, state and client-to-server events

### B.1 Exact scalar/envelope rules

Objects must be plain JSON objects, with exactly the keys defined here: reject unknown keys including `userId`, `partnerId`, `socketId`, `room`, prototype-related keys and extra preferences. Reject arrays, null, wrong scalar types and coercion. Business payload maximum is 2,048 UTF-8 JSON bytes, below the existing transport's 10,000-byte limit. All mutations require an acknowledgement callback and an initialized current connection.

| Type | Definition |
| --- | --- |
| UUID | Canonical lowercase UUID v4 string, 36 ASCII characters. Client generates only requestId; resource IDs and epoch come from the server. |
| Revision | Integer from 0 to Number.MAX_SAFE_INTEGER. No negative, fractional or string forms. |
| Time | Nonnegative safe integer, UTC epoch milliseconds; display aid, never client authority. |
| State | OFFLINE, IDLE, QUEUED, MATCHING, MATCHED. |
| Ownership | none, self, other; no owner identifier accompanies other. |
| Availability | READY, RECOVERING, DRAINING. |
| Category | spam, harassment, hate_or_discrimination, sexual_content, threat_or_safety, suspected_underage, other. |

Mutation common fields, denoted **M** in the table: `{requestId: UUID, epoch: UUID, knownRevision: Revision}`. `epoch` is the current public server boot epoch, not a session or socket ID. `knownRevision` records the client's latest observation; it is **not** strict compare-and-swap. A lower revision does not defeat a valid cancellation of the same search. A higher-than-current revision is invalid. Exact searchId/matchId plus owner generation/resource checks prevent stale operations. A different epoch is rejected without executing the intent.

Every current-state projection has exactly:

| Snapshot field | Type and rule |
| --- | --- |
| epoch | UUID; server boot epoch. |
| revision | Revision; account-scoped visible-state counter. |
| state | State; account lifecycle, not this socket's transport state. |
| ownership | Ownership relative to receiving connection. |
| availability | Availability; READY is required for new work. |
| search | null, or `{searchId: UUID, deadlineAt: Time}` for own QUEUED/MATCHING search only. |
| match | null, or `{matchId: UUID, mode: "text", partner: Partner}` for own MATCHED state only. |

Partner has exactly `{label: "Verified partner", collegeEmailVerified: true, adultAttested: true}`. It conveys neither independently verified age nor guaranteed enrollment. Ownership other always has search/match null even if the account state is QUEUED/MATCHING/MATCHED. No display name, college identity, email, internal user/session/socket/room/IP identifier or candidate list is exposed. An authorized idle snapshot can retain ownership self. OFFLINE appears only as a final self projection before removal; a connected healthy initialized account is not OFFLINE.

### B.2 Admission and ordering rules shared by all events

Connection packets: 20/10 seconds; account events across sessions: 60/60 seconds. Additional event limits below apply as well. Count fresh rejected intents for abuse control; same-ID completed replay does not spend business quota again, but does spend cheap packet capacity. Validate schema before DB work; reauthorize before serving a cached result. The ledger is keyed by account/requestId and records the originating connection generation and captured owner generation. Same request ID with a different event/payload fingerprint or a different connection generation is REQUEST_ID_REUSED. Same-connection pending duplicates share one result; completed cancel/leave remain replayable after ownership was released, without acquiring it again.

Database admission follows architecture F.2: two leases each for Phase 0 authentication, foreground protected/safety work, background candidate/reservation work and critical work, total eight. Only the two critical leases serve logout/suspension or termination/reconciliation. Four logical reservation workers do not imply four reserved DB connections. Before effects, admission backpressure is BUSY with retryAfterMs; after local cleanup/unknown writes it is SERVICE_UNAVAILABLE with recovery responsibility. Local cancellation and generation invalidation never wait for a database slot. Queue admission counts Q plus unresolved H allocations; removing reserved nodes cannot create capacity.

One normal asynchronous mutation per account and 16 globally; one coalesced cancel/leave cleanup intent may bypass a pending normal operation to invalidate its generation. Before enqueuing a delayed join, recheck the accepted intent generation. Before a join has returned a searchId, its originating connection uses `match:leave` with both resource fields null to invalidate that pending admission; `match:cancel` still requires an actual searchId. This is allowed only for that same connection's pending join while IDLE/unowned, never a secondary connection's attempt to cancel someone else's admission. Cleanup invalidates the intent synchronously; a successful acknowledgement still requires fresh authorization. Server-driven cleanup always runs independently of command quota.

The first owner acquisition is synchronous after authorization. It is not a lease transferred on reconnect. Ownership is retained after ordinary match termination, released by cancel/timeout/leave/owner loss; an explicit successful skip retains it for its new search. Safety-only ownership can be acquired while unowned IDLE and is released at completion. Secondary tabs cannot issue safety mutations merely because they know an old match ID.

### B.3 Complete client event inventory

All effects below are proposals. Failure responses use D/E; no raw driver error or other user's identity is allowed.

| Event | Exact request | State, authority and extra limits | Successful effect / ack / notifications | Idempotency and failures |
| --- | --- | --- | --- | --- |
| `match:join` | M only | Fresh auth/allowlist/fence checks; IDLE; acquire unowned account or retain same idle owner; READY; <=6/10 s | Atomically allocate under count(A) < 1,000 and queue once, fixed 120 s deadline. OK JOINED, QUEUED snapshot; match:queued/state. Reservation retains both allocations while pending. | Same owner already QUEUED/MATCHING: OK ALREADY_QUEUED. MATCHED: ALREADY_MATCHED; secondary: OWNERSHIP_CONFLICT. Capacity includes reserved/unknown holders: QUEUE_FULL with no acquired owner/allocation. |
| `match:cancel` | M + `{searchId: UUID}` | Owner only; QUEUED/MATCHING; exact current search | Immediately invalidate search/reservation, release owner; OK `CANCELLED`, IDLE snapshot. `match:state`; counterpart requeued only after safe compensation. | Recent terminated same search: OK ALREADY_CANCELLED, no new changes. Wrong search: STALE_SEARCH. If it activated first: ALREADY_MATCHED, no implicit leave. Unknown persistent attempt: SERVICE_UNAVAILABLE with own IDLE/RECOVERING projection, no false durable success. |
| `match:skip` | M + `{matchId: UUID}` | Owner, MATCHED, exact active match, READY; <=6/10 s plus >=2 s since last accepted skip | End pair, remove memberships, persist/reconcile end, then queue initiator with new search/deadline if still valid/capacity. OK `SKIPPED`; `match:ended` to both, `match:queued` to initiator and projected state. Counterpart IDLE/OFFLINE, no auto-search. | Same-ID retry returns original outcome. Fresh old/closed match: STALE_MATCH; simultaneous loser does not requeue. Rate/cooldown rejection leaves match intact. If end succeeded but new queue is full, fail QUEUE_FULL with IDLE snapshot: ended remains true, no queued claim. Persistence uncertainty: SERVICE_UNAVAILABLE and no requeue. |
| `match:leave` | M + `{searchId: UUID or null, matchId: UUID or null}` | Owner, or unowned IDLE no-op; never secondary. In QUEUED/MATCHING use current searchId and matchId null; in MATCHED use current matchId and searchId null; in IDLE both null | End/cancel any referenced current resource and release owner. Confirmed OK `LEFT`, IDLE snapshot; `match:ended` if a match existed and `match:state`. Other participant IDLE/OFFLINE. | Both IDs non-null or wrong shape: INVALID_PAYLOAD. Exact recently ended resource with no newer activity: OK ALREADY_ENDED; unowned idle: OK LEFT. An old reference may never release a newer owner/search/match: STALE_SEARCH/STALE_MATCH. Persistence uncertainty: SERVICE_UNAVAILABLE. |
| `match:status` | `{requestId: UUID, epoch: UUID or null}` | Any freshly authorized initialized connection; no ownership acquisition; <=5/10 s | OK `STATE`, latest per-connection snapshot; emit `match:state` only if resync is needed. Null/old epoch is allowed for synchronization. | Re-evaluate on every request; do not return a cached stale status as current. No queue, ownership or match creation. Auth failure returns null snapshot. |
| `safety:block` | M + `{matchId: UUID}` | Owner or temporarily acquire unowned IDLE; scoped PUBLISHED participant context/current or ended <24 h; transactional actor/session/fence authorization; <=10/60 s and <=1,000 outgoing blocks | Resolve counterpart, fence pair, persist block under canonical actor/participant/session locks, exclude reciprocally and end only affected pairing. OK BLOCKED/BLOCK_ALREADY_EXISTS; private safety:confirmed and generic peer ending. | Same live-epoch publication proof may be promoted only within this transaction. Durable ACTIVE alone, ABORTED/UNCERTAIN are ineligible. Unique pair preserves timestamp. Invalid context: MATCH_NOT_FOUND/BLOCK_NOT_PERMITTED; write failure/unknown: SERVICE_UNAVAILABLE, no false confirmation. Later revocation does not undo a legitimate committed block. |
| `safety:report` | M + `{matchId: UUID, category: Category}` | Owner or temporarily acquire unowned IDLE; same PUBLISHED/time/transactional actor authorization as block; <=3/10 min and <=10/24 h persisted | Insert OPEN with derived subject and exact category, including suspected_underage. OK REPORTED, private receipt/safety:confirmed; no sanction or implicit block. | Unique reporter/match: authorized DUPLICATE_REPORT with original receipt/no extra quota. ABORTED/UNCERTAIN/durable-only context: REPORT_NOT_PERMITTED; absent/foreign: MATCH_NOT_FOUND. Wrong category INVALID_PAYLOAD; failure/unknown SERVICE_UNAVAILABLE. Preserve legitimate committed reports after later revocation. |

For block/report, a missing/nonparticipant reference is MATCH_NOT_FOUND. An owned record outside publication/window rules returns BLOCK_NOT_PERMITTED or REPORT_NOT_PERMITTED. At `now == ended_at + 24 hours` it is expired. A known unpublished abort remains ineligible even if started_at/ACTIVE had committed; crash-uncertain publication also fails closed. Temporarily acquired safety ownership is generation-guarded and released on success/definitive failure; uncertainty retains its gate. suspected_underage records a concern for restricted human review, never age proof or an automatic ban; email control and adult attestation independently verify neither enrollment nor age.

The seven events are the entire client business-event surface. Administrative review remains the separately authenticated, allowlisted HTTP service described in architecture K/L; it is not an eighth public socket event. Arbitrary room joins, chat/signaling events and unknown names have no handler with effects and are counted for abuse.

## C. Server-to-client events

Except the unchanged `authenticated`, every event below carries a full `snapshot` as defined in B.1. Its nested epoch/revision is the ordering authority; do not add an independent competing top-level revision. Emit a notification only to authorized intended recipients, with per-connection projection. Secondary tabs receive `match:state` only, not partner-specific found/ended or safety receipts.

| Event | Exact payload | Recipients, trigger and UI behavior |
| --- | --- | --- |
| `authenticated` | `{userId: string}` | Existing self-only event after auth recheck, preserving Phase 0 tests. No matching state, partner ID or revision. UI still waits for matchmaking initialization. |
| `match:state` | `{snapshot: Snapshot}` | Initialized current account connections on initialization, resync or visible state/ownership/availability change. Authoritative complete replaceable snapshot. Other-owner fields are redacted. |
| `match:queued` | `{searchId: UUID, deadlineAt: Time, snapshot: Snapshot}` | Owner after successful initial join/requeue/skip continuation; snapshot QUEUED and same own search. Searching view, never guessed position or partner. |
| `match:found` | `{matchId: UUID, mode: "text", partner: Partner, snapshot: Snapshot}` | Exactly two owners after valid durable activation and final paired mutation; snapshot MATCHED. Display generic partner and controls; no composer. |
| `match:ended` | `{matchId: UUID, reason: EndReason, endedAt: Time, reportWindowEndsAt: Time, snapshot: Snapshot}` | Former owners of a locally published match on immediate local termination, before persistence confirmation. endedAt is the first terminal timestamp supplied to persistence; reportWindowEndsAt = endedAt + 86,400,000. IDLE/OFFLINE with RECOVERING until durable end known. Never emit this for an unpublished aborted reservation. Skip's later QUEUED snapshot has a newer revision. |
| `match:timeout` | `{searchId: UUID, code: "SEARCH_TIMEOUT", snapshot: Snapshot}` | Searching owner after deadline cleanup; IDLE/unowned snapshot. Display search expired, require explicit new join. |
| `safety:confirmed` | `{requestId: UUID, action: "block" or "report", matchId: UUID, result: "created" or "already_exists", reportId: UUID or null, snapshot: Snapshot}` | Only initiating connection, after durable action known; reportId non-null only for report. UI settles corresponding confirmation. Never broadcast to subject/partner or secondary tabs. |

EndReason public enum is exactly `left`, `skipped`, `partner_left`, `service_error`, `server_shutdown`. Own successful leave/block termination uses left; own skip uses skipped. Counterpart disconnect/logout/skip/block/suspension all map to partner_left. Genuine shared service failure uses service_error. Do not send internal blocked/reported/suspended reason, reporter/category or account status to the counterpart. An own expired/revoked socket can close before receiving any final notification; cleanup cannot require delivery.

The snapshot is authoritative state, not proof of delivery of past notifications. Specific notifications explain a matching resource; delayed ones never overwrite a higher-revision state or clear a newer resource. Same revision requires identical projected state. An initial ended notification carries RECOVERING while terminal persistence is pending; a later state/ack returns READY only after confirmation. On failed/unknown persistence the initiating mutation fails SERVICE_UNAVAILABLE rather than claiming durable success.

These two ended timestamps support the single recent-match reference on the ended screen; they add fields to an existing event, not a new event/history interface. Retain only the most recent observed authorized owner reference in memory, never a partner ID or browser-storage history. Offer block/report after termination until the server deadline, only when current authorization/availability permits. Clear on authentication/session reinitialization, logout attempt, reconnect/new connection generation, refresh or deadline. If endedAt was never received (lost notification), snapshots/acks alone cannot reconstruct it; disable/clear the post-match context rather than inventing a new window. A retained reference never overrides the transactional publication/expiry rules.

## D. Acknowledgement standard and examples

All acknowledgements have exactly `{requestId, ok, code, message, snapshot, reportId, retryAfterMs}`. requestId is echoed if valid, otherwise null. ok is Boolean. code is from E; message is a fixed safe string (no raw parameters/errors). snapshot is the current authorized projection or null when identity cannot safely be authorized. reportId is non-null only for a successful report/duplicate report. retryAfterMs is a nonnegative integer only for rate/cooldown/backpressure, otherwise null. Never return stack traces, database codes or the counterpart's identifiers.

Snapshot in a replayed ack is the original captured snapshot, so apply revision filtering. Status is the authoritative way to request a newer projection. Notifications and acknowledgements may both arrive; requestId and revision prevent duplicate UI effects. A successful join acknowledges queue admission, not an already completed match. Failures can have a newer snapshot reflecting already-required local safety cleanup.

Illustrative successful join:

```json
{
  "requestId": "11111111-1111-4111-8111-111111111111",
  "ok": true,
  "code": "JOINED",
  "message": "Search started.",
  "snapshot": {
    "epoch": "22222222-2222-4222-8222-222222222222",
    "revision": 4,
    "state": "QUEUED",
    "ownership": "self",
    "availability": "READY",
    "search": {"searchId": "33333333-3333-4333-8333-333333333333", "deadlineAt": 1805500920000},
    "match": null
  },
  "reportId": null,
  "retryAfterMs": null
}
```

Illustrative owner-only skip request (no identity/room data):

```json
{
  "requestId": "44444444-4444-4444-8444-444444444444",
  "epoch": "22222222-2222-4222-8222-222222222222",
  "knownRevision": 9,
  "matchId": "55555555-5555-4555-8555-555555555555"
}
```

Illustrative unauthorized result:

```json
{
  "requestId": "44444444-4444-4444-8444-444444444444",
  "ok": false,
  "code": "SESSION_REVOKED",
  "message": "Sign in again.",
  "snapshot": null,
  "reportId": null,
  "retryAfterMs": null
}
```

The placeholder UUIDs/timestamp are documentation fixtures, not live account/session values. No success/failure example invents a credential.

Illustrative immediate local ending, before durable confirmation; the retained reference expires at the supplied deadline rather than 24 hours after receipt:

```json
{
  "matchId": "55555555-5555-4555-8555-555555555555",
  "reason": "partner_left",
  "endedAt": 1805501000000,
  "reportWindowEndsAt": 1805587400000,
  "snapshot": {
    "epoch": "22222222-2222-4222-8222-222222222222",
    "revision": 10,
    "state": "IDLE",
    "ownership": "self",
    "availability": "RECOVERING",
    "search": null,
    "match": null
  }
}
```

## E. Stable code registry

The code/ok pairing below is normative. Codes are stable machine signals; messages are fixed UI strings, not a place to expose internals. For a mutation with multiple faults, apply: packet/shape -> fresh auth/eligibility -> epoch -> request-ledger conflict/replay -> ownership -> resource/state -> quota/capacity -> operation outcome. A cached result still requires current authorization; quota checks for new intents precede effects. Oversized transport packets may be disconnected without an ack.

| Code | ok | Meaning / safe user message |
| --- | --- | --- |
| JOINED | true | Search started. |
| ALREADY_QUEUED | true | Search is already in progress; QUEUED or MATCHING, same owner/search. |
| CANCELLED / ALREADY_CANCELLED | true | Search cancelled. |
| SKIPPED | true | Previous match ended and a new search started. |
| LEFT / ALREADY_ENDED | true | You have left; repeated termination does not affect new activity. |
| STATE | true | Current state. |
| BLOCKED / BLOCK_ALREADY_EXISTS | true | Block saved. |
| REPORTED / DUPLICATE_REPORT | true | Report received. Original receipt on duplicate; no new sanction. |
| UNAUTHORIZED_SESSION | false | Missing/malformed/invalid or missing-record token: Sign in again. |
| SESSION_REVOKED | false | Valid own session known revoked: Sign in again. Do not reveal foreign session existence. |
| SESSION_EXPIRED | false | Own token or persisted session expired: Sign in again. |
| ACCOUNT_SUSPENDED | false | Own account not active: Account unavailable. |
| ACCOUNT_INELIGIBLE | false | Verification/attestation/college policy fails: Account unavailable. |
| ORIGIN_NOT_ALLOWED | false | Business origin absent/disallowed: Connection unavailable. |
| INVALID_PAYLOAD | false | Unsupported fields/types/size/future revision: Invalid request. |
| INVALID_STATE | false | Intent not permitted in current state: Action unavailable. |
| OWNERSHIP_CONFLICT | false | Another connection controls matchmaking. No owner identity disclosed. |
| ALREADY_MATCHED | false | A match is active; search cancellation does not end it. |
| MATCH_NOT_FOUND | false | Match missing, outside deployment scope or caller not participant: Match unavailable. |
| STALE_MATCH | false | Referenced previous match cannot control current activity: Refresh match state. |
| STALE_SEARCH | false | Search reference differs from current resource: Refresh search state. |
| STALE_EPOCH | false | Server restarted: Refresh connection state. Includes current safe snapshot, no mutation. |
| QUEUE_FULL | false | Search capacity reached. No queue success implied. |
| RATE_LIMIT_EXCEEDED | false | Retry later; retryAfterMs required. |
| SKIP_COOLDOWN | false | Wait before skipping again; retryAfterMs required. |
| SEARCH_TIMEOUT | false | Search deadline expired; used by timeout notification or a late command against that search. |
| BLOCK_NOT_PERMITTED | false | Owned match outside publication/time rule, including ABORTED/UNCERTAIN. |
| BLOCK_LIMIT_REACHED | false | Block capacity reached; no existing block removed. |
| REPORT_NOT_PERMITTED | false | Owned match outside publication/time rule, including ABORTED/UNCERTAIN. |
| REQUEST_ID_REUSED | false | Same ID with a different intent: Invalid request identifier. |
| BUSY | false | Pending-operation/ledger admission full; no new effects; retryAfterMs required. |
| SERVICE_UNAVAILABLE | false | Authorization/storage/adapter failure, recovery or drain: Temporarily unavailable. Snapshot null for auth uncertainty; otherwise current safe state, possibly RECOVERING. |

`SESSION_REVOKED` is issued only if fresh validation can classify the receiving account's otherwise valid token. Phase 0 currently collapses socket failures to generic errors; a proposed structured authorization result may distinguish safe own-session reason codes in Phase 1, while preserving generic handshake error messages. No new public token-inspection endpoint is needed. Account-state failures must not turn into an identity oracle.

## F. Ordering, correlation, retry and retention

Socket.IO orders packets that arrive on a connection, but delivery can be lost; default transport behavior is not exactly once. Phase 1 uses snapshots/correlation rather than persisting every socket event. [Socket.IO delivery guarantees](https://socket.io/docs/v4/delivery-guarantees/).

- Generate one requestId per user intent. Keep a fingerprint of the exact event/payload; replay with the same ID only on its originating connection generation and within the 120-second ledger window. Releasing ownership does not erase its completed ack; returning it cannot mutate a newer owner. Never generate a new ID merely because an ack is late.
- While a request is pending, a duplicate waits for that same result, bounded by the original server deadline. The eight-second absolute parent starts before fresh authorization and includes admission, prereads and all child transactions; nested work cannot restart it. Each SQL whole-call budget is at most three seconds including driver queueing/preparation/execution, clipped by the parent and any earlier reservation/search deadline. At eight seconds return SERVICE_UNAVAILABLE or BUSY as appropriate (or preserve the standalone administrative uncertainty response); retain reconciliation/fences for uncertain writes. Queue admission results are quick; a background reservation does not hold a join ack until match found.
- At ten seconds without an ack, show uncertain/pending state and request status. Do not announce a successful action. A reconnect invalidates pending intents; it does not resubmit them. Disable/clear disconnected mutation buffering in the future frontend integration.
- After a known lost ack on the same live connection, a single same-ID retry may recover its cached result. First inspect newer snapshots; never apply that cached snapshot if its revision is older. After ledger TTL or connection-generation change, do not replay join/skip/leave automatically; status plus a fresh explicit user intent is required. Durable block/report uniqueness still prevents duplicate records.
- Search and match IDs identify exact resources. A delayed cancel/leave/skip cannot affect a new search/match even if the supplied knownRevision is old but valid. Cancellation may preempt pending authorization/reservation by invalidating the account intent generation.
- Revisions increment on visible state/ownership/availability changes, including recovery entry/exit, not merely on packet receipt or rate rejection. State plus two-account active indexes are updated without awaits, then per-recipient snapshots are built. A single internal transition may produce found plus state with the same revision.
- Within an initialized connection, accept only current epoch and nondecreasing revisions; equal revisions must project identical state. A new epoch is accepted only through fresh initialization/status, never by executing a stale mutation. Local frontend connection generation discards callbacks from the previous socket, even when revision counters reset after safe offline-record expiry.
- On reconnect the latest account snapshot decides the UI. If the previous owner disconnected and no different owner exists, IDLE is the only valid restored matchmaking state. If another authorized owner still exists, show read-only other. No connection-state recovery feature may restore old private-room membership in Phase 1.
- A stale result may settle its own spinner/message, but cannot overwrite newer state or resurrect an ended match. If a specific notification was lost, `match:status` provides the current full state; it does not replay historical notifications or reveal private partner history.

No full event journal or exactly-once network guarantee is proposed. Persistent creation/block/report keys protect durable writes independently of the bounded in-memory request ledger.

The deadline clarification approved 24 November 2026 changes transaction budgeting, not events, payloads or authentication. A background reservation captures its own original five-second lease clipped by search deadlines, not a fresh eight seconds per SQL/transaction or the already-acknowledged join timer. Revalidate the captured generation, authority and deadline at every await/publication boundary. Handler expiry is not SQL cancellation or rollback proof: return once, keep pending command/lease/outcome ownership until settled or safely disposed, and preserve exact-key recovery. A late confirmed commit cannot become a rollback, restore an interrupted match or authorize an unconfirmed second success. No internal mutation retry is added. The ten-second client wait and existing same-ID replay/current-authorization rules remain unchanged.

## G. Sequence diagrams

`A` and `B` denote owning connections, `G` the gateway/engine, and `DB` the repository/TiDB. DB arrows are logical proposed operations, not SQL executed by this document. Every `ack` is the D envelope. No diagram sends an internal account/room/session identifier as a client payload.

### G.1 Successful two-user matching

```mermaid
sequenceDiagram
    participant A as Owner A
    participant G as Gateway and engine
    participant DB as Repository
    participant B as Owner B
    A->>G: match:join
    G-->>A: ack JOINED and match:queued
    B->>G: match:join
    G-->>B: ack JOINED and match:queued
    G->>G: reserve both generations synchronously
    G-->>A: match:state MATCHING
    G-->>B: match:state MATCHING
    G->>DB: validate and commit PENDING
    DB-->>G: confirmed
    G->>G: prepare exactly two owner memberships
    G->>DB: revalidate and commit ACTIVE
    DB-->>G: confirmed
    G->>G: final fence guard and paired local publication
    G-->>A: match:found and match:state
    G-->>B: match:found and match:state
    G->>DB: conditionally persist PUBLISHED marker
    DB-->>G: confirmed or retain exact marker recovery
    Note over G,DB: ACTIVE alone is not publication or delivery proof
```

### G.2 Cancel search

```mermaid
sequenceDiagram
    participant A as Owner A
    participant G as Gateway and engine
    A->>G: match:cancel with current searchId
    G->>G: invalidate search and release owner
    G-->>A: ack CANCELLED
    G-->>A: match:state IDLE
```

### G.3 Skip partner

```mermaid
sequenceDiagram
    participant A as Owner A
    participant G as Gateway and engine
    participant DB as Repository
    participant B as Owner B
    A->>G: match:skip with current matchId
    G->>G: terminate pair and remove memberships
    G-->>A: match:ended skipped with timestamps and RECOVERING
    G-->>B: match:ended partner_left with timestamps and RECOVERING
    G->>DB: persist terminal record
    DB-->>G: confirmed
    G->>G: availability READY only after confirmed end
    G-->>B: match:state IDLE READY
    alt fresh allocation available and intent valid
        G->>G: validate skip continuation and queue A
        G-->>A: match:queued and ack SKIPPED
    else full allocated capacity
        G-->>A: ack QUEUE_FULL with IDLE READY snapshot
    end
    Note over B: No automatic search
```

### G.4 Disconnect during match

```mermaid
sequenceDiagram
    participant A as Owner A
    participant G as Gateway and engine
    participant DB as Repository
    participant B as Owner B
    A--xG: disconnect
    G->>G: invalidate owner and terminate pair
    G-->>B: match:ended partner_left with timestamps and RECOVERING
    G->>DB: persist or reconcile ending on critical maintenance lane
    DB-->>G: confirmed
    G-->>B: match:state IDLE READY
    Note over A,G: Reconnect initializes IDLE without restoration
```

### G.5 Logout during match

```mermaid
sequenceDiagram
    participant A as Owner A
    participant H as HTTP auth
    participant G as Gateway and engine
    participant DB as Repository
    participant B as Owner B
    A->>H: POST /api/auth/logout
    H->>G: install shared session-wide pre-write fence
    G->>G: invalidate all session contexts and terminate pair locally
    G-->>B: match:ended partner_left with timestamps and RECOVERING
    H->>DB: revoke current session
    DB-->>H: confirmed
    H->>G: internal session-revoked notification
    G->>G: disconnect every socket of that session
    H-->>A: HTTP 200 and cleared cookie
    G->>DB: confirm or reconcile match ending independently
    DB-->>G: terminal match outcome known
    G-->>B: match:state IDLE READY
    Note over H,DB: On DB error use HTTP 500, preserve cookie, reconcile fence
    Note over A,G: Other sessions stay valid and cannot bypass account recovery
```

### G.6 Cancel during reservation

```mermaid
sequenceDiagram
    participant A as Owner A
    participant G as Gateway and engine
    participant DB as Repository
    participant B as Owner B
    G->>DB: create PENDING for captured generations
    A->>G: match:cancel with same searchId
    G->>G: invalidate reservation and release owner, retain both H allocations
    G-->>A: match:state IDLE RECOVERING immediately
    DB-->>G: late write completion
    G->>G: generation guard rejects activation
    G->>DB: resolve same key and persist ENDED ABORTED
    DB-->>G: definitive terminal outcome
    G-->>A: ack CANCELLED and match:state IDLE
    G->>G: release A allocation and transfer B allocation H to Q
    G-->>B: match:queued with original deadline
    Note over A,B: No match:found; uncertainty yields SERVICE_UNAVAILABLE and fences
```

### G.7 Simultaneous skips

```mermaid
sequenceDiagram
    participant A as Owner A
    participant G as Gateway and engine
    participant DB as Repository
    participant B as Owner B
    A->>G: match:skip for match M
    B->>G: match:skip for match M
    G->>G: first accepted terminal mutation wins
    G-->>A: match:ended skipped with timestamps and RECOVERING
    G-->>B: match:ended partner_left with timestamps and RECOVERING
    G->>DB: persist one terminal outcome
    DB-->>G: confirmed
    G-->>B: match:state IDLE READY
    alt fresh allocation available and intent valid
        G->>G: acquire fresh capacity and queue A
        G-->>A: match:queued and ack SKIPPED
    else full allocated capacity
        G-->>A: ack QUEUE_FULL with IDLE READY snapshot
    end
    G-->>B: ack STALE_MATCH with IDLE snapshot
    Note over B: Explicit new match:join required
```

### G.8 Block partner

```mermaid
sequenceDiagram
    participant A as Owner A
    participant G as Gateway and safety
    participant DB as Repository
    participant B as Owner B
    A->>G: safety:block with owned matchId
    G->>DB: resolve authorized counterpart
    DB-->>G: eligible participant relation
    G->>G: fence pair and stop affected pairing immediately
    G-->>A: match:ended left with timestamps and RECOVERING
    G-->>B: match:ended partner_left with timestamps and RECOVERING
    G->>DB: reauthorize actor session and persist block under canonical locks
    DB-->>G: confirmed
    G->>DB: confirm affected match ending or compensation
    DB-->>G: confirmed
    G-->>B: match:state IDLE READY
    G-->>A: ack BLOCKED and safety:confirmed
    Note over B: No blocker identity or private safety notification
```

### G.9 Report partner

```mermaid
sequenceDiagram
    participant A as Owner A
    participant G as Gateway and safety
    participant DB as Repository
    participant B as Owner B
    A->>G: safety:report with matchId and category
    G->>DB: lock actor users and session, reauthorize PUBLISHED history and quota
    DB-->>G: committed OPEN report receipt
    G-->>A: ack REPORTED and safety:confirmed
    Note over B: No notification, automatic block or suspension
    Note over G,DB: Later logout does not undo a legitimate committed report
```

### G.10 Restart and resynchronization

```mermaid
sequenceDiagram
    participant A as Client
    participant OLD as Old process
    participant NEW as New process
    participant DB as Repository
    OLD--xA: connection lost
    A->>A: discard active UI and pending automatic intents
    NEW->>DB: settle old scoped writes and classify publication disposition
    DB-->>NEW: terminal outcomes confirmed
    A->>NEW: fresh authenticated connection
    NEW-->>A: authenticated
    NEW-->>A: match:state with new epoch and IDLE
    A->>NEW: match:status with new epoch
    NEW-->>A: ack STATE
    Note over A,NEW: No room restore, safety-reference restore or automatic match:join
    Note over NEW,DB: Unproven ACTIVE publication becomes UNCERTAIN and ineligible
```

Reconciliation failure keeps availability RECOVERING and denies new joins; it does not silently convert the final diagram into successful recovery. All ten sequences are subject to fresh authorization, exact resource IDs and generation checks even when omitted for readability.

Every match:ended above includes the C payload timestamps and immediate RECOVERING projection; later persistence confirmation produces a newer READY snapshot. A post-termination join can still fail QUEUE_FULL because reserved allocations count. Abort paths before local publication never emit match:found/match:ended and persist ABORTED rather than creating eligible safety history. A publication marker is retrospective local-state evidence, not a notification-delivery receipt.
