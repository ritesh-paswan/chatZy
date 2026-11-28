# Phase 1: Verification plan and acceptance gates

**Status:** final specification revision after conditional review, Step 1.1, 20 November 2026 (Asia/Calcutta). All cases remain planned; no implementation, database operation, runtime test or performance result is claimed. Baseline `e7c1f5a082460d41ca8b56e602a159f91bd88856`. [Architecture](phase1-architecture.md) owns defaults, allocation/fence/publication/transaction rules; [socket contract](phase1-socket-contract.md) owns exact event schemas/outcomes.

## A. Testing strategy

Use native `node:test` and the existing serial live-suite pattern. Inject clock, random-index source, room adapter and repository at explicit module boundaries; deterministic test doubles simulate pauses **between** every asynchronous phase. They must not replace actual live TLS/database/browser evidence when that evidence is required later.

| Layer | Purpose / existing reuse | Stage |
| --- | --- | --- |
| Unit (U) | Pure policy, queue/state/ownership/revision invariants; existing unit-env overrides keep real credentials unused. | 1.3 onward |
| Repository (R) | SQL/transaction shape, row ordering, conditional changes and unknown outcomes with doubles first. | 1.2 onward |
| Socket integration (S) | Real loopback Socket.IO clients with mocked persistence; preserve session-fixture/socket-test helpers. | 1.4 onward |
| Live database (L) | Opt-in verified TLS TiDB; unique deployment scope/accounts and exact cleanup/recovery manifests; reuse live-auth patterns. | 1.2 foundation, 1.7 complete |
| Browser (B) | Existing native Chrome/Edge DevTools helper against isolated backend/Vite; UI truth, network injection, focus and reconnect. | 1.6 onward |
| Concurrency (C) | Controlled deferred completions, fake clocks, competing callbacks and randomized operation traces with reproducible seeds. | 1.3 onward |
| Security | Cross-cutting U/S/L/B cases; never infer event authorization from successful handshake. | 1.2-1.7 |
| Controlled performance (P) | Mocked repositories first, then separately authorized low-volume cloud tiers; resource ceilings and exact cleanup. | 1.7 |
| Regression (G) | Unweakened Phase 0 suite/build/audits/secret/diff gates. | Every relevant stage; complete gate at 1.7/1.8 |

Test skeletons, scripts, fixtures and migration files are future implementation work, not deliverables of Step 1.1. Suggested later organization: `backend/tests/matchmaking/*.test.js`, safety/repository tests, extended `backend/tests/integration/*`, and scoped helpers. The existing `npm test` glob covers only `tests/*.test.js`: future nested suites must be explicitly included without dropping the baseline glob. Likewise, maintain the opt-in and serial integration behavior rather than accidentally treating skipped tests as passes.

Priority P0 blocks the stage and final approval; P1 is required before Phase 1 sign-off; P2 is an explicitly optional load exploration, not a waived correctness test. Stage columns name the earliest focused check and, where shown, later real integration verification. All claimed live cases require a non-skipped recorded run.

## B. Test-case matrix

The revised inventory contains **198 planned cases**, including all 158 previous identifiers plus 40 new cases. Counts are plan identifiers, not Node runner pass totals or executed tests. No existing required case is removed.

| Category | Count |
| --- | ---: |
| MM-QUEUE | 20 |
| MM-STATE | 17 |
| MM-OWN | 12 |
| MM-RACE | 30 |
| MM-SEC | 25 |
| MM-ROOM | 12 |
| MM-SAFE | 23 |
| MM-UI | 20 |
| MM-DB | 19 |
| MM-PERF | 11 |
| MM-REG | 9 |
| Total | 198 |

### B.1 Queue and selection

| ID | Requirement | Preconditions | Action | Expected result | Type | Priority | Stage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MM-QUEUE-001 | Empty queue | Ready engine, no accounts | Run scheduler | No reservation/query spin or allocation | U | P0 | 1.3 |
| MM-QUEUE-002 | Single account | One eligible owner | Join and advance before deadline | One QUEUED entry; no self partner | U/S | P0 | 1.3/1.4 |
| MM-QUEUE-003 | Two accounts | Two eligible owners | Join both | One distinct paired match; no queue residue | U/L | P0 | 1.3/1.7 |
| MM-QUEUE-004 | Odd population | Five compatible owners | Enqueue and settle | Two pairs and one waiter; no duplicates | U | P0 | 1.3 |
| MM-QUEUE-005 | Even population | Six compatible owners | Enqueue and settle | Three distinct pairs, empty queue | U | P0 | 1.3 |
| MM-QUEUE-006 | Duplicate join | Owner already QUEUED/MATCHING | Replay same ID, then fresh join | Original result or ALREADY_QUEUED; same search/ticket | U/S | P0 | 1.3/1.4 |
| MM-QUEUE-007 | Self exclusion | Multiple connections for one account | Queue through both | At most one entry; never a same-account match | U/S | P0 | 1.3/1.4 |
| MM-QUEUE-008 | Waiting priority | Old/new tickets and fixed clock | Run sweeps with incoming users | Old anchors first; new tickets do not jump sweep | U/C | P1 | 1.3 |
| MM-QUEUE-009 | Bounded random pool | >10 eligible candidates; injected indices | Select across every pool index and fixed seeds | Only oldest ten preferred candidates; each selectable, no comparator-random sort; no statistical flake gate | U | P1 | 1.3 |
| MM-QUEUE-010 | No head-of-line starvation | Old anchors mutually blocked, compatible accounts later | Run full bounded sweep | Incompatible anchors skipped; later valid pair selected; impossible users eventually time out | U/C | P0 | 1.3 |
| MM-QUEUE-011 | Queue capacity | 1,000 Q-plus-H allocations | Additional join | QUEUE_FULL, no acquired owner/allocation/node or evicted waiter | U/S | P0 | 1.3/1.4 |
| MM-QUEUE-012 | Search timeout | Search at 119,999 ms | Advance to 120,000 ms | Removed, owner released, IDLE and one match:timeout | U/S | P0 | 1.3/1.4 |
| MM-QUEUE-013 | Recent avoidance | Recent and non-recent eligible partners | Select candidate | Non-recent pool preferred even beyond first blocked/recent chunk | U | P1 | 1.3 |
| MM-QUEUE-014 | Recent fallback | Only eligible recent partners | Select before/after 60 s boundary | Pair remains possible; preference expires at boundary | U | P1 | 1.3 |
| MM-QUEUE-015 | Stale entries | Disconnected/revoked/ineligible queued fixtures | Sweep and revalidate | Stale nodes removed, no found event or repeated unsafe retry | U/S | P0 | 1.3/1.4 |
| MM-QUEUE-016 | Retry priority/deadline | Reserved account with original ticket | Definite failure then safe retry | Original ticket/deadline retained, no timeout extension | U/C | P0 | 1.3 |
| MM-QUEUE-017 | Full capacity during reservation | count(A)=1,000, several list nodes transferred Q to H | Admit new accounts while reservation writes/rooms await | QUEUE_FULL despite shorter list; no capacity freed by reservation | U/C | P0 | 1.3 |
| MM-QUEUE-018 | Rollback/cancel allocation conservation | Full allocation set and reserved pair | Roll back one attempt, cancel the other, repeat stale completions | Continuing H -> Q needs no new admission; cancelled slot released once only after definitive settlement | U/C | P0 | 1.3 |
| MM-QUEUE-019 | Unknown outcome retains capacity | Reserved owner disconnects or expires with unknown write | Advance lease/deadline; try other joins; then reconcile | H allocation survives IDLE/OFFLINE/timeout; only known absence/abort releases it | C/L | P0 | 1.3/1.7 |
| MM-QUEUE-020 | Skip at full allocated capacity | Active pair plus count(A)=1,000 elsewhere | Skip and confirm old ending | Old match ends, fresh allocation denied QUEUE_FULL, IDLE/no queued claim or stolen rollback slot | U/S | P0 | 1.3/1.5 |

### B.2 State transitions

| ID | Requirement | Preconditions | Action | Expected result | Type | Priority | Stage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MM-STATE-001 | Complete transition graph | Fixture for each of five states and guards | Parameterize all 25 ordered state pairs and event triggers | Only architecture E edges permitted; omitted edges reject without mutation | U | P0 | 1.3 |
| MM-STATE-002 | Presence initialization | OFFLINE | First eligible connection; failed connection | IDLE on success only; failure stays OFFLINE | U/S | P0 | 1.3/1.4 |
| MM-STATE-003 | Admission | IDLE/unowned, valid join | Acquire and enqueue | IDLE -> QUEUED with one owner/revision increment | U | P0 | 1.3 |
| MM-STATE-004 | Reservation | Two queue nodes | Reserve synchronously | Both QUEUED -> MATCHING, neither partly reserved | U/C | P0 | 1.3 |
| MM-STATE-005 | Publication | Valid durable ACTIVE and room | Finalize both generations | Both MATCHING -> MATCHED together before found notifications | U/C | P0 | 1.3/1.5 |
| MM-STATE-006 | Safe rollback | Valid unexpired reserved owners | Inject definite failed attempt | MATCHING -> QUEUED with original ticket, not a new search | U | P0 | 1.3 |
| MM-STATE-007 | Cancel queue | Owner QUEUED | match:cancel exact search | IDLE/unowned; no lingering deadline/node | U/S | P0 | 1.3/1.4 |
| MM-STATE-008 | Cancel matching | Owner MATCHING | Cancel before final guard | IDLE; generation fenced, no late activation | U/C | P0 | 1.3 |
| MM-STATE-009 | Deadline in reservation | Lease/search deadline reached | Complete delayed persistence | No activation; IDLE or OFFLINE; counterpart handled independently | U/C | P0 | 1.3/1.5 |
| MM-STATE-010 | Both terminal states | Locally published pair, differing presence | End for each applicable published-match reason | IDLE/OFFLINE with immediate RECOVERING then confirmed READY; unpublished abort emits no match:ended | U/S | P0 | 1.3/1.5 |
| MM-STATE-011 | Skip is two transitions | Active pair and available queue | Confirm skip end and continuation | MATCHED -> IDLE -> QUEUED for initiator only, revisions monotonic | U/S | P0 | 1.3/1.5 |
| MM-STATE-012 | Invalid/no-op intents | Every state, correct/incorrect resource IDs | Parameterize all seven events | Exact codes; self-transitions cannot create ownership/resources unexpectedly | U/S | P0 | 1.3/1.4 |
| MM-STATE-013 | Repeated termination | Terminal match/search tombstone | Duplicate same intent; fresh old reference | No second end; no control of newer activity; documented stale/no-op outcome | U/C | P0 | 1.3 |
| MM-STATE-014 | Revision ordering | Account with multiple projected connections | Transition, replay old ack, repeat status | Visible changes increment once; equal projections agree; old snapshots ignored | U/S | P0 | 1.3/1.4 |
| MM-STATE-015 | Disconnect edges | Each online state | Owner loss with/without secondary | IDLE/unowned or OFFLINE; no restoration, counterpart cleanup | U/S | P0 | 1.3/1.4 |
| MM-STATE-016 | Recovery/drain overlay | IDLE/QUEUED/MATCHING/MATCHED | Enter failure/drain and later resolve | Availability changes revision; reject new work; never invent another lifecycle state | U/S | P0 | 1.3/1.5 |
| MM-STATE-017 | Publication is separate from history status | ACTIVE/UNPUBLISHED row with final guard paused | Cancel/fail before publication; compare publication-first variant | Pre-publication -> ABORTED, never safety eligible; publication-first ends normally and remains legitimate context | U/C | P0 | 1.3/1.5 |

### B.3 Account ownership and presence

| ID | Requirement | Preconditions | Action | Expected result | Type | Priority | Stage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MM-OWN-001 | Independent sessions | One account with two valid sessions/tabs | Connect both | One presence account, two connections, no automatic owner | S/L | P0 | 1.4/1.7 |
| MM-OWN-002 | First owner wins | Two concurrent joins for same account | Release auth waits together | Exactly one owner/search; secondary conflict | U/C | P0 | 1.3 |
| MM-OWN-003 | Same-owner retry | Owner idle or queued | Join repeatedly | No owner generation transfer or duplicate queue | U/S | P0 | 1.3/1.4 |
| MM-OWN-004 | Secondary cannot control | First owner MATCHED | Secondary cancels/skips/leaves/blocks/reports | OWNERSHIP_CONFLICT; no match/owner change or partner data | S | P0 | 1.4 |
| MM-OWN-005 | Owner disconnect | Secondary stays online | Close owner | Match/queue ends, IDLE/unowned; secondary not silently promoted | S/L | P0 | 1.4/1.7 |
| MM-OWN-006 | Reconnect policy | Owner lost previous match | Reconnect same session/new socket | IDLE; no old room/search restore or buffered command execution | S/B | P0 | 1.4/1.6 |
| MM-OWN-007 | Retained idle owner | Partner ends match | Secondary tries join | Conflict until owner explicitly leaves or disconnects | U/S | P1 | 1.3/1.4 |
| MM-OWN-008 | Explicit release | Owner IDLE/QUEUED/MATCHED | Leave correctly, then secondary explicitly joins | Old owner released; new generation only on explicit accepted join | S | P0 | 1.4 |
| MM-OWN-009 | Session-local logout | Two sessions, owner on one | Revoke owner session or other session separately | Owner cleanup only when its session lost; other auth session remains valid | L | P0 | 1.5/1.7 |
| MM-OWN-010 | Presence/memory ceilings | Four account sockets or global caps | Attempt excess connections then close all | Reject excess without stealing state; gauges/maps return to baseline | S/P | P1 | 1.4/1.7 |
| MM-OWN-011 | Session-wide fence coverage | Several current connections and pending initialization on the owner session | Start one logout and send commands/status/replays from each connection | Entire session denied/invalidated before SQL outcome; not merely issuing owner socket | S/C | P0 | 1.4 |
| MM-OWN-012 | Independent sessions versus account fence | Same account with two sessions plus another account | Fence one logout, then separately fence suspension | Logout leaves other session valid subject to account recovery; suspension denies all subject sessions/new ones, unrelated account unaffected | S/C | P0 | 1.4/1.5 |

### B.4 Concurrency and uncertain outcomes

| ID | Requirement | Preconditions | Action | Expected result | Type | Priority | Stage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MM-RACE-001 | Simultaneous joins | Many compatible accounts | Interleave admissions/selection | At most one owner/node/reservation/match per account | C | P0 | 1.3 |
| MM-RACE-002 | Competing pair attempts | Two workers choose overlapping candidates | Pause/release candidate reads | Single synchronous winner; loser re-evaluates, one creation key | C | P0 | 1.3 |
| MM-RACE-003 | Simultaneous skips | Both owners reference same active match | Submit both | One ending and one accepted continuation; loser STALE_MATCH, no double queue | C/S | P0 | 1.3/1.5 |
| MM-RACE-004 | Cancel during PENDING insert | Reserved pair, write paused | Cancel, then release commit response | Cancelled generation never publishes; safe counterpart requeue | C/L | P0 | 1.3/1.7 |
| MM-RACE-005 | Cancel during ACTIVE transition | Prepared room, activation paused | Cancel before final mutation | No found event; committed record compensated/reconciled | C | P0 | 1.5 |
| MM-RACE-006 | Disconnect during every await | Reserve/read/insert/join/activate/end checkpoints | Disconnect one owner at each point | No late restoration or leaked room; counterpart consistent | C | P0 | 1.3/1.5 |
| MM-RACE-007 | Late completion generation | Old worker references released/reacquired owner | Complete old promises | Cannot mutate new owner/search/match | C | P0 | 1.3 |
| MM-RACE-008 | Logout pre-write fence | Owner matching, revocation response paused | Start validated logout before finalization | Immediate generation fence; no post-fence publication; cookie only cleared on success | C/L | P0 | 1.4/1.7 |
| MM-RACE-009 | Logout DB failure | Pre-write fence exists | Definite failure and unknown commit variants | Existing 500/preserved cookie; no false success; no interrupted match restoration | C/S | P0 | 1.4/1.5 |
| MM-RACE-010 | Block during reservation | Prior eligible history authorizes same pair | Block while insert/activation awaits | Pair fence/DB locks order actions; no pair survives successful block | C/L | P0 | 1.5/1.7 |
| MM-RACE-011 | Suspension during creation | Authorized admin action on participant | Pause suspension/activation responses | Admission fenced; no late found; all account sessions disconnected after commit | C/L | P0 | 1.5/1.7 |
| MM-RACE-012 | Stale old match event | Account already in a newer resource | Delay old skip/leave/block completion | Does not alter unrelated new match; safety block affects only its resolved pair | C/S | P0 | 1.3/1.5 |
| MM-RACE-013 | Partial room initialization | First member joined, second join fails | Complete/timeout adapter | No visible partial match; both memberships removed or sockets closed | C | P0 | 1.5 |
| MM-RACE-014 | Commit succeeds, response lost | Stable creation key persisted | Drop commit reply then reconcile | One history row only; fenced outcome lookup, no alternate key insertion | C/L | P0 | 1.2/1.7 |
| MM-RACE-015 | Misleading absent read | Original transaction still unresolved | Return absent ordinary read; later commit | Absence not trusted until canonical user locks resolve original writer | C/R | P0 | 1.2/1.3 |
| MM-RACE-016 | End write uncertain | Local pair detached | Lose ending reply, attempt new join | SERVICE_UNAVAILABLE/RECOVERING, no false durable success or new match until fenced resolution | C/L | P0 | 1.5/1.7 |
| MM-RACE-017 | Reservation/timeout races | Deadline and async final guard scheduled together | Advance clock to lease/search boundary | Exactly one terminal/activation ordering; no expired publication | C | P0 | 1.3/1.5 |
| MM-RACE-018 | Shutdown/restart | Owned searches, PENDING/ACTIVE rows | Drain/crash and restart same deployment scope | No transient restore; prior-epoch rows terminal before READY; other scopes untouched | C/L | P0 | 1.5/1.7 |
| MM-RACE-019 | Lost/duplicate ack | Accepted command and request ledger | Lose ack, release owner, retry same ID, change fingerprint/connection, expire TTL | Same-connection cached result after release; changed fingerprint/connection REQUEST_ID_REUSED; no new owner effects | C/S | P0 | 1.4 |
| MM-RACE-020 | Cancel before join admission | Join auth pending; no searchId yet | Same connection leaves with both IDs null | Pending join generation invalidated; no late queue; fresh ack still authorized | C/S | P0 | 1.4 |
| MM-RACE-021 | Initialization crosses logout | Session lookup started before pre-write fence | Complete auth lookup after logout begins, before/after rollback/revoke | Generation/fence recheck prevents stale registration or presence; only fresh safe initialization can proceed | C/S | P0 | 1.4 |
| MM-RACE-022 | Protected command crosses logout | Valid gateway check; durable safety/join work not authorized yet | Install session fence while DB lease/actor locks await | No late unauthorized mutation/cached ack/publication; pending SERVICE_UNAVAILABLE has null snapshot | C/S | P0 | 1.4/1.5 |
| MM-RACE-023 | Concurrent logout coalescing | Same session, many simultaneous HTTP logout requests | Pause shared revoke; add waiters and mixed response deadlines | One shared generation/write/outcome; cookies clear only on known revoke; no waiter can unfence others | C/S | P0 | 1.4 |
| MM-RACE-024 | Old rollback callback versus new attempt | Completed older attempt and a newer fence generation | Deliver old failure/release continuation late | New fence remains; generation comparison and drained-waiter rules prevent release | C | P0 | 1.4 |
| MM-RACE-025 | Definite rollback recovery | Shared revoke explicitly rolled back, no other attempt/fence | Locked-read current session, release and revalidate sockets | Valid session returns only IDLE with fresh initialization; no old owner/queue/room restore; invalid current row stays denied | C/S | P0 | 1.4 |
| MM-RACE-026 | Unknown revocation outcome | Revoke response lost, expiry timer advances | Retry/coalesce, read without locks, then fenced current-read resolution | No TTL/ordinary-read unfence; confirmed revoke closes all session sockets, definite validity requires full safe release checks | C/L | P0 | 1.4/1.7 |
| MM-RACE-027 | Safety actor revoked mid-write | Ordinary block/report gateway auth passed | Run logout/suspension before locked auth, and after issued safety COMMIT | Prior revocation wins -> reject; legitimate prior safety commit preserved, no rollback by later revocation | C/R/L | P0 | 1.2/1.5/1.7 |
| MM-RACE-028 | Administrator loses authority | Admin distinct from both participants | Revoke/disable admin or change epoch before locked review authorization | Canonical union includes admin/session; no stale privileged write or out-of-order user lock; issued legitimate commit reconciled | C/R/L | P0 | 1.2/1.5/1.7 |
| MM-RACE-029 | Known abort after durable ACTIVE | ACTIVE/UNPUBLISHED confirmed, final local mutation paused | Inject each cancellation/timeout/auth/room failure then late callbacks | ENDED/ABORTED with precise compensation; no found/ended safety receipt or eligible history | C | P0 | 1.5 |
| MM-RACE-030 | Crash between activation/publication/marker | Crash checkpoints before/after local MATCHED and notification dispatch | Recover PENDING, ACTIVE/UNPUBLISHED, PUBLISHED and known ABORTED variants | PENDING -> ABORTED; ambiguous -> UNCERTAIN/ineligible; marker-confirmed remains eligible; never infer delivery or exactly once | C/L | P0 | 1.5/1.7 |

### B.5 Security

| ID | Requirement | Preconditions | Action | Expected result | Type | Priority | Stage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MM-SEC-001 | Unauthenticated socket | No valid auth cookie | Connect and send business event | No presence/owner/mutation; safe auth error | S/L | P0 | 1.4/1.7 |
| MM-SEC-002 | Expired sessions | JWT or DB expiry reached | Event/new handshake/active timer | Denied, owner cleanup and socket closure | S/L | P0 | 1.4/1.7 |
| MM-SEC-003 | Revoked sessions | Valid signed token, revoked row | Replay over HTTP/socket/event | Denied; no queue, match or cached-success authorization | S/L | P0 | 1.4/1.7 |
| MM-SEC-004 | Suspended accounts | Existing disabled/banned status | Connect/join/activate | Denied without altering valid other accounts | S/L | P0 | 1.4/1.7 |
| MM-SEC-005 | Current eligibility | Account unverified/unattested or domain removed | Fresh protected event and pair finalization | ACCOUNT_INELIGIBLE; no match using handshake-only eligibility | S/L | P0 | 1.4/1.7 |
| MM-SEC-006 | Forged account identity | Valid ordinary session | Add userId/reporterId/admin target fields | INVALID_PAYLOAD; never impersonation | S | P0 | 1.4 |
| MM-SEC-007 | Forged partner identity | Valid owner | Add partnerId or substitute stranger matchId | Reject fields or MATCH_NOT_FOUND; no counterpart oracle | S | P0 | 1.4/1.5 |
| MM-SEC-008 | Forged socket/room | Valid client | Supply socketId/room or unknown join event | No arbitrary membership/control or leakage | S | P0 | 1.4/1.5 |
| MM-SEC-009 | Cross-resource access | Other pair active/private history | Reference their match/search | No state change or foreign partner data | S/L | P0 | 1.4/1.7 |
| MM-SEC-010 | Strict payloads | All seven event schemas | Wrong types, unknown/prototype fields, arrays/null, bad UUID/revision, missing ack | Reject before effects, no coercion or prototype mutation | U/S | P0 | 1.4 |
| MM-SEC-011 | Payload bounds | Business and transport thresholds | Send boundary/oversized values | <=2,048-byte valid schema only; transport oversize closes without unsafe allocation | S | P0 | 1.4 |
| MM-SEC-012 | Event flooding | Initialized connection | Exceed packet/account/specific windows | Stable rate response/backpressure; repeated connection abuse closes and cleans owner | S/P | P0 | 1.4/1.7 |
| MM-SEC-013 | Multiple-tab quota bypass | Same account across sessions | Rotate sockets/reconnect and request IDs | Account budgets persist; expired slots only reclaimed safely | S/L | P0 | 1.4/1.7 |
| MM-SEC-014 | Forwarded-IP bypass | Direct local server | Rotate X-Forwarded-For/client identity payload | No account limiter bypass; Phase 0 proxy test unchanged | S/G | P0 | 1.4 |
| MM-SEC-015 | Origin restrictions | Allowed/disallowed/missing origins, both transports | Handshake and all business events | Preserve legacy missing-Origin handshake; no MM initialization/control without allowed Origin | S | P0 | 1.4 |
| MM-SEC-016 | Production safeguards | Existing config variants | Baseline config regression | No insecure TLS, external development binding or production OTP printing | G | P0 | 1.4/1.7 |
| MM-SEC-017 | Auth DB failure | Connected previously authorized owner | Fail current session lookup | Fail closed with null snapshot, no cached success or mutation; disconnect cleanup | S/C | P0 | 1.4 |
| MM-SEC-018 | Eligibility changes mid-operation | Initial check passed | Revoke/disable/block before finalization, including out-of-band edit | Final transaction/guard rejects; document idle external-edit notification limit | C/L | P0 | 1.5/1.7 |
| MM-SEC-019 | Legacy/missing record tokens | Signed token without valid jti/session | New handshake/event | Reauthentication required, no automatic session enrollment | S/G | P0 | 1.4 |
| MM-SEC-020 | Peer privacy | Matched/ended/secondary snapshots | Inspect all seven outbound event shapes and acks | No other user's email/account/session/socket/IP/room data; generic partner only | S/B | P0 | 1.4/1.6 |
| MM-SEC-021 | Admin authorization | Missing/revoked/ordinary/admin sessions | Call review/list/suspend routes, empty admin allowlist, forged target | Default deny unless fresh authorized admin; target derived from scoped report | S/L | P0 | 1.2/1.7 |
| MM-SEC-022 | Private logs/safety notifications | Block/report/failure/admin paths | Capture business logs, peer traffic and admin projections | No secrets/emails/account IDs/raw SQL/private action disclosure; separate synthetic dev OTP capture excluded from evidence | U/S/L | P0 | 1.2/1.7 |
| MM-SEC-023 | Transactional ordinary actor authorization | Block/report accepted at gateway, valid history/quota | Revoke/expire/disable actor before canonical locked recheck, including duplicate request | No durable change or authorized cached result from stale actor; fail closed on auth SQL error | R/C/L | P0 | 1.2/1.5/1.7 |
| MM-SEC-024 | Transactional admin authority | Empty/default allowlist or synthetic authorized admin | Review with stale session/member/policy generation; concurrent actor/subject locks | Default deny; fresh locked admin/session and current permission required, no client target identity | R/C/L | P0 | 1.2/1.5/1.7 |
| MM-SEC-025 | Suspected-underage safety semantics | Eligible PUBLISHED context and seven-category schema | Submit suspected_underage; inspect UI/peer/admin effects | Category accepted privately; no automatic sanction or verified-age/enrollment claim | U/S/B | P0 | 1.2/1.4/1.6 |

### B.6 Private rooms

| ID | Requirement | Preconditions | Action | Expected result | Type | Priority | Stage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MM-ROOM-001 | Private pair membership | Two reserved owners | Prepare/activate room | Exactly those two sockets in match room; existing self/session rooms excluded from count | U/S | P0 | 1.5 |
| MM-ROOM-002 | Secondary exclusion | Owner matched, secondary online | Inspect adapter membership/projections | Secondary has no private membership or partner details | S | P0 | 1.5 |
| MM-ROOM-003 | Cross-room access | Two distinct active pairs | Forge arbitrary room/join/reference | No additional member, emission or foreign control | S | P0 | 1.5 |
| MM-ROOM-004 | No premature visibility | PENDING/prepared membership only | Inspect notifications before ACTIVE/final guard | No match:found or MATCHED projection | C/S | P0 | 1.5 |
| MM-ROOM-005 | Normal termination | Active pair | Leave/skip/disconnect each side | Both memberships removed and indexes detached exactly once | S/L | P0 | 1.5/1.7 |
| MM-ROOM-006 | Repeated cleanup | Room already disposed | Repeat terminal operations/adapter callbacks | No throw, new room mutation or duplicate terminal persistence | U/C | P0 | 1.5 |
| MM-ROOM-007 | Adapter join failure | First join successful, second failed | Abort activation | Remove first membership and compensate row, no one-person visible room | C | P0 | 1.5 |
| MM-ROOM-008 | Adapter leave failure | Active room with simulated removal error | End match | Disconnect affected sockets, RECOVERING/backpressure; no unsafe room reused | C/S | P0 | 1.5 |
| MM-ROOM-009 | Restart behavior | Prior active room/history | Recreate server epoch and reconnect | Old membership absent; history reconciled; no restore | S/L | P0 | 1.5/1.7 |
| MM-ROOM-010 | No transport feature creep | Connected matched clients | Attempt chat/typing/signaling events | No handler with effects, message persistence or third participant | S | P1 | 1.5 |
| MM-ROOM-011 | All known unpublished room aborts | PENDING or ACTIVE/UNPUBLISHED with room preparation/validation paused | Inject missing/extra/disconnected member, cancellation and expiry | No local publication or safety receipt; disposed membership and irreversible ABORTED history before allocation release | C/S | P0 | 1.5 |
| MM-ROOM-012 | Published proof and marker uncertainty | Local MATCHED transition succeeded but marker pending | End, submit authorized safety action, fail marker, then crash variants | Live trusted proof may promote transactionally; no proof after crash -> UNCERTAIN denied; no ABORTED overwrite | C/S/L | P0 | 1.5/1.7 |

### B.7 Blocking, reporting and suspension

| ID | Requirement | Preconditions | Action | Expected result | Type | Priority | Stage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MM-SAFE-001 | Persistent block | Owned eligible history | Block then restart/reconnect | One directed row persists; pair excluded in subsequent selection | R/L | P0 | 1.2/1.7 |
| MM-SAFE-002 | Idempotent block | Existing block | Repeat same/new request IDs | BLOCK_ALREADY_EXISTS; original timestamp unchanged, no extra row | R/S/L | P0 | 1.2/1.7 |
| MM-SAFE-003 | Reciprocal exclusion | A blocks B, then reverse-only fixture | Try match in both anchor directions | Either directed row excludes pair without exposing blocker | U/L | P0 | 1.2/1.7 |
| MM-SAFE-004 | Block active pair | A/B active | A successfully blocks using matchId | Both detached; generic peer ending before confirmation; no unrelated pair affected | S/L | P0 | 1.5/1.7 |
| MM-SAFE-005 | Block pending pair | Prior owned history, current reservation | Block at each reservation phase | Pair fenced and cannot publish; safe counterpart requeue only after resolution | C | P0 | 1.5 |
| MM-SAFE-006 | Definite block failure | Active/pending affected pair | Roll back block persistence | No success/confirmed event or durable claim; interrupted match not restored | R/S | P0 | 1.2/1.5 |
| MM-SAFE-007 | Unknown block outcome | Block commit response lost | Retry/reconcile while joining | Fence remains; one possible row; no rematch or false confirmation | C/L | P0 | 1.5/1.7 |
| MM-SAFE-008 | Post-match safety eligibility | Former participants, publication/status variants | Block/report within 24 h across PUBLISHED/UNPUBLISHED/ABORTED/UNCERTAIN | Only PUBLISHED or trusted live-proof promotion qualifies; durable ACTIVE/started_at alone is insufficient | R/L | P0 | 1.2/1.5/1.7 |
| MM-SAFE-009 | Exact window boundary | End time known | Submit at deadline minus 1 ms, then deadline | First eligible; second denied; no clock coercion or client timestamps | U/R | P0 | 1.2 |
| MM-SAFE-010 | Unauthorized reports | Stranger/missing/other-scope history | Submit report and forged partner | MATCH_NOT_FOUND, no subject/report existence leak or row | S/L | P0 | 1.2/1.7 |
| MM-SAFE-011 | Duplicate report | Existing reporter/match row | New category/request/reconnect retry | DUPLICATE_REPORT with original receipt; no additional quota or row | R/L | P0 | 1.2/1.7 |
| MM-SAFE-012 | Persistent report limits | 3 recent or 10 daily reports | Rotate sessions and restart | Quotas remain, window reset exact; duplicate exempt, no bypass | R/L | P0 | 1.2/1.7 |
| MM-SAFE-013 | Categories/minimization/block cap | Valid history and cap fixtures | All seven categories including suspected_underage, invalid/free text fields, 1,001st block | Exact enum only; no attachment/text storage or automatic age finding; cap preserves existing blocks | R/S | P1 | 1.2/1.4 |
| MM-SAFE-014 | Report does not sanction | Pair remains active | Persist ordinary report | No automatic end/block/suspension or peer notification | S/L | P0 | 1.5/1.7 |
| MM-SAFE-015 | Restricted admin review | Authorized/ordinary/revoked admin cases | List/review and alternate target/scope attempts | Only fresh allowlisted admin, bounded output, safe target derivation | S/L | P0 | 1.2/1.7 |
| MM-SAFE-016 | Review lifecycle | OPEN, REVIEWING and terminal reports | Valid and invalid transitions | Correct status/reviewer/time/resolution; no reopen or contradictory terminal decision | R/L | P1 | 1.2/1.7 |
| MM-SAFE-017 | Suspension across sessions | Subject owns queued/matched state with several sessions | Admin commits suspension | Existing status disabled, all sessions revoked, all account sockets disconnected, peer generic ending | S/L | P0 | 1.5/1.7 |
| MM-SAFE-018 | Suspension persistence failure | Subject fenced | Definite failure or lost commit response | No false durable success; known rollback can release fence, unknown stays quarantined; no match restore | C/R | P0 | 1.2/1.5 |
| MM-SAFE-019 | Preserve valid prior safety writes | Block/report commit precedes actor logout/suspension | Delay response until actor becomes ineligible | Legitimate row remains; no compensating delete/unblock, unsafe response withheld/reconciled | R/C/L | P0 | 1.2/1.5/1.7 |
| MM-SAFE-020 | Uncertain safety outcome and retry authority | Stable block/report keys, response lost | Revoke actor, reconcile, attempt a new write/retry | Read committed truth under fences; new mutation requires fresh transactional auth, no false success or undo | R/C/L | P0 | 1.2/1.5/1.7 |
| MM-SAFE-021 | Review operation versioning | Synthetic admin, expected version and operation UUID | Lose response, retry, then deliver stale decision after newer review | last_review_key/version recover known result; stale/superseded action cannot overwrite or reopen terminal state | R/L | P0 | 1.2/1.7 |
| MM-SAFE-022 | Known aborted context cannot report | ENDED/ABORTED with started_at set plus crash-UNCERTAIN row | Try block/report even with a retained resource ID | BLOCK_NOT_PERMITTED/REPORT_NOT_PERMITTED; no client receipt/ACTIVE inference bypass | R/S | P0 | 1.2/1.5 |
| MM-SAFE-023 | Local retention and escalation | OPEN/REVIEWING reports at 7/90 days, terminal reports at 90 days | Run bounded review/cleanup policy and underage-review variants | Unresolved escalated/held with match context, no silent deletion/sanction; real-user policy required before deployment | R/L | P1 | 1.2/1.7 |

### B.8 Frontend and accessibility

| ID | Requirement | Preconditions | Action | Expected result | Type | Priority | Stage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MM-UI-001 | Idle-to-match flow | Two authenticated browsers | Explicit joins and valid found | Truthful dashboard/search/generic partner, exact owner controls, no message composer | B | P0 | 1.6 |
| MM-UI-002 | Pending UI | Backend ack deliberately delayed | Start each mutation twice | Visible loading, no duplicate intent, cancel/leave remains usable for pending search | B | P1 | 1.6 |
| MM-UI-003 | Cancel search | QUEUED/MATCHING view | Cancel before activation, then activation-won variant | IDLE notice or current MATCHED snapshot with safe follow-up leave; no stale UI | B | P0 | 1.6 |
| MM-UI-004 | Skip | Own active match | Skip at/within cooldown; lose second peer race | Correct new search only for winner; cooldown/stale failure leaves authoritative state | B | P0 | 1.6 |
| MM-UI-005 | Leave/peer end | Active view | Own leave or partner departure | Ended/idle display, no auto-search, no private block/suspension reason | B | P0 | 1.6 |
| MM-UI-006 | Timeout | Waiting browser with controlled clock | Deliver match:timeout | Search expired notice, owner released, explicit restart required | B | P1 | 1.6 |
| MM-UI-007 | Network/service failure | Any matchmaking state | Drop connection/auth query/operation | Active UI cleared or RECOVERING shown as appropriate; no false safety save | B | P0 | 1.6 |
| MM-UI-008 | Ack loss | Mutation accepted, ack dropped | Wait 10 s and status, same-ID retry on same connection | No new ID/duplicate effect; spinner settles safely without snapshot rollback | B | P0 | 1.6 |
| MM-UI-009 | Stale events | New revision/new resource present | Inject old found/ended/ack and equal revision | No stale overwrite or wrong current-match dismissal | B | P0 | 1.6 |
| MM-UI-010 | Reconnection/restart | Owner disconnected or server epoch changed | Reconnect, refresh, simulate old callback | Fresh state baseline; no buffered mutation/room restore or auto-search | B | P0 | 1.6 |
| MM-UI-011 | Secondary-tab conflict | One account, two browsers/tabs | Secondary tries takeover; owner releases | Read-only ownership notice with redacted partner; explicit new join only after release | B | P0 | 1.6 |
| MM-UI-012 | Block confirmation | Eligible current/recent match | Confirm/cancel block; inject save failure | Accessible confirmation; success only after durable ack; peer receives generic ending | B | P0 | 1.6 |
| MM-UI-013 | Report form | Eligible match | Choose category, submit duplicate/expired/error | Private receipt/error; no false ban/block claim or arbitrary subject fields | B | P0 | 1.6 |
| MM-UI-014 | Logout while matched | Signed-in match active | Logout success and DB failure | Success closes state/socket and signs out; 500 preserves auth and shows error without restoring interrupted match | B/L | P0 | 1.6/1.7 |
| MM-UI-015 | Accessibility | All views and confirmations | Keyboard/focus/screen-reader/reduced-motion review | Labelled controls, focus restoration, live state/errors, no every-second announcements | B/manual | P1 | 1.6 |
| MM-UI-016 | Layout/auth preservation | Narrow/wide viewports, login and favicon baseline | Navigate login/OTP/match states | No overflow or auth redesign/regression; truthful verification/attestation language | B/G | P1 | 1.6 |
| MM-UI-017 | Ended-screen safety context | Observed authorized found then ended with server timestamps | Display ended view and submit block/report using retained matchId | One memory-only reference, correct controls/categories, no new history event/endpoint or partner ID | B | P0 | 1.6 |
| MM-UI-018 | Safety reference expiry | End receipt retained, timer paused/background tab | Reach deadline, regain focus, click at boundary | Reference/controls cleared or disabled without resetting 24 h from receipt; server expiry remains authoritative | B | P0 | 1.6 |
| MM-UI-019 | Auth-bound private-reference cleanup | Ended reference present | Logout attempt/failure, different identity, revoked session or new auth initialization | Private context cleared with no browser-storage copy or resurrection | B | P0 | 1.6 |
| MM-UI-020 | Lost-reference limitations | Refresh/reconnect or lost found/ended receipt | Resynchronize via existing status only | No reconstructed history/time or replay; controls can remain unavailable despite durable eligible history, limitation explicit | B | P0 | 1.6 |

### B.9 Database and migration verification

| ID | Requirement | Preconditions | Action | Expected result | Type | Priority | Stage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MM-DB-001 | Additive/idempotent migration | Approved dedicated target and preflight | Apply future migration twice | Only three new tables/indexes; second application safe, existing data unchanged | R/L | P0 | 1.2 |
| MM-DB-002 | Target/TLS/schema guards | Wrong DB, insecure TLS, conflicting pre-existing table | Run future guarded migration | Stop without destructive correction or unrelated table changes | R/L | P0 | 1.2 |
| MM-DB-003 | Proposed schema | Fresh scoped tables | Inspect columns, PK/unique/index/null rules | Exact architecture I structure and status/time semantics; no private content columns | R/L | P0 | 1.2 |
| MM-DB-004 | Deployment isolation | Normal and unique test scope fixtures | Startup reconcile and history query in test scope | No ordinary/other-scope match is changed/read into client output | R/L | P0 | 1.2/1.7 |
| MM-DB-005 | Canonical participants | User IDs supplied in both internal orders | Create pair repeatedly under stable key | Canonical distinct ordering, one stable-key row, valid pair may match later with new key | R/L | P0 | 1.2 |
| MM-DB-006 | Transaction lock ordering | Match/block/admin concurrent writers | Instrument user/session/resource locks and waits | Canonical order, no out-of-order counterpart lock; bounded deadlock retry/outcome handling | R/C/L | P0 | 1.2/1.7 |
| MM-DB-007 | Definite write reconciliation | Insert/update outcome unknown | Lock same users then current-read operation key | Absence trusted only after original writer resolved; no duplicate replacement record | R/C/L | P0 | 1.2/1.7 |
| MM-DB-008 | Report uniqueness | Concurrent same reporter/match submissions | Commit both transactions | Exactly one row/receipt and stable category, persistent quota serialized | R/L | P0 | 1.2 |
| MM-DB-009 | Block uniqueness | Concurrent same-direction/reverse blocks | Insert twice and retry | One per direction, reciprocal exclusion, first timestamp retained | R/L | P0 | 1.2 |
| MM-DB-010 | Match lifecycle writes | PENDING/ACTIVE/ENDED row variants | Conditional activate/end/repeat operations | No reopening or overwriting first terminal reason/time; invalid state/time combinations rejected | R/L | P0 | 1.2 |
| MM-DB-011 | History retention/report window | Ended 24 h/30 d records with report holds | Run bounded retention dry fixtures | No eligible reporting context lost; active/held rows untouched, exact expired IDs only | R/L | P1 | 1.2/1.7 |
| MM-DB-012 | Report retention/admin access | Terminal and unresolved reports before/at 90 d | Cleanup eligible local terminal reports and reevaluate holds | OPEN/REVIEWING escalated/held, not silently expired; no dangling retained context or real-user retention claim | R/L | P1 | 1.2/1.7 |
| MM-DB-013 | Phase 0 data preservation | Existing user/OTP/session fixture snapshots | Migrate and run safety/history flows | No unrelated record rewrite; only authorized suspension changes its exact account/sessions | L/G | P0 | 1.2/1.7 |
| MM-DB-014 | Supported DB behavior | Authorized target-version preflight later | Verify pessimistic/current locks and TiDB/MySQL DDL compatibility | No safety dependence on unverified CHECK/FK/default transaction mode; unsupported target stops gate | R/L | P0 | 1.2 |
| MM-DB-015 | Publication metadata combinations | Three-table schema and status/disposition matrix | Validate nullability and conditional promotion/abort/restart transitions | New publication_state guards all contexts; ABORTED/UNCERTAIN irreversible/ineligible; no fourth table | R/L | P0 | 1.2/1.5 |
| MM-DB-016 | Actor/admin/Phase 0 lock compatibility | Distinct admin/participants plus OTP login/logout/suspension fixtures | Interleave locks in repository model then integrated auth | Canonical full user union before sessions/resources; new writers never lock OTP; returning login serializes with suspension | R/C/L | P0 | 1.2/1.4/1.7 |
| MM-DB-017 | Eight-connection admission | Shared pool facade and four two-slot lane queues | Saturate auth/foreground/background and request critical work | Total leases <=8, critical slots unavailable to ordinary work; no nested lease/early release or unbounded pool queue | U/R | P0 | 1.2/1.4 |
| MM-DB-018 | Foundation mode without engine/schema | MATCHMAKING_ENABLED=false, new tables/deployment ID absent | Start Phase 0 harness and run standalone repository tests separately | No MM startup query/reconciliation/partial routes; only explicitly opted-in foundation tests need new schema | U/G | P0 | 1.2 |
| MM-DB-019 | Unknown safety/review result lookup | Stable pair/report/review key and version under locks | Lose COMMIT reply and reconcile with actor revoked or version advanced | Preserve committed truth; no fabricated original result, stale rewrite, auto undo or fresh unauthorized mutation | R/C/L | P0 | 1.2/1.5/1.7 |

### B.10 Controlled performance and resource correctness

| ID | Requirement | Preconditions | Action | Expected result | Type | Priority | Stage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MM-PERF-001 | 10 clients | Mock repository baseline, no invariant failure | Run gradual scenario and cleanup | Record all E metrics, no duplicate/memory residue; live tier only after mock pass | P | P1 | 1.7 |
| MM-PERF-002 | 50 clients | Mock 10 passes; isolated resource budget | Run steady/churn/blocked cohorts | Measured distributions and zero safety defects; live 50 needs separate explicit approval | P | P1 | 1.7 |
| MM-PERF-003 | 100 clients | Mock 50 stable | Increase synthetic clients gradually | Metrics recorded, no capacity claim; abort thresholds enforced | P | P1 | 1.7 |
| MM-PERF-004 | 250 clients | Mock 100 stable | Run mock 250 with cancellations/reconnects | Invariants/cleanup remain correct; report measured limits, never silently load cloud | P | P1 | 1.7 |
| MM-PERF-005 | Optional 500 clients | Mock 250 stable and extra approval/resources | Bounded optional mock tier | Exploratory evidence or explicitly not run; not required capacity target | P | P2 | 1.7 |
| MM-PERF-006 | Memory/counter bounds | Retention/rate/ledger limits reachable under fake time | Churn accounts, fill caps, expire safely | No eviction of live fences/counters, bounded rejection, maps/timers reclaim when allowed | U/P | P0 | 1.3/1.7 |
| MM-PERF-007 | Query/worker bounds | Dense incompatible queue and cloud semaphore | Instrument scheduler/query/unknown backlog | O(N) pass bound, <=4 reservation workers, <=16 async commands, backpressure before unsafe growth | U/P | P0 | 1.3/1.7 |
| MM-PERF-008 | Abort and recovery | Controlled resource/failure injector | Cross each E threshold, interrupt run | Stop new work, exact cleanup/recovery manifest, no wildcard deletion or unreported partial pass | P/L | P0 | 1.7 |
| MM-PERF-009 | Scheduler read budget/yield | Dense incompatible queue and fake tokens/time | Repeated ticks plus paused SQL/room work | <=4 passes/s, <=20 candidate statements/s with defined bursts; yield per 100 accounts/5 ms, no connection held for tokens | U/P | P0 | 1.3/1.7 |
| MM-PERF-010 | Critical access under saturation | All six noncritical lane slots held, bounded waiters | Logout, synthetic admin suspension and maintenance reconciliation | Two reserved critical slots progress without pool starvation; lock contention still times out/fails closed, never claimed instant DB access | U/P/L | P0 | 1.4/1.7 |
| MM-PERF-011 | Outage backpressure/recovery | Database errors, unknown outcomes, full H/fence backlog | Repeat joins/auth/events and then restore DB | No new selection storm, bounded queues/leases/counters, retained allocations/fences, priority recovery before safe resume | C/P | P0 | 1.3/1.5/1.7 |

### B.11 Existing regression gates

| ID | Requirement | Preconditions | Action | Expected result | Type | Priority | Stage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MM-REG-001 | Complete backend unit suite | Existing baseline plus Phase 1 suite discovery | Run all original tests and required additions | No dropped/relaxed checks; all pass | G | P0 | 1.2-1.8 |
| MM-REG-002 | Complete live/browser suite | Authorized opt-in, configured TLS/synthetic scopes | Run all original live cases plus Phase 1 integration | No required skips; exact cleanup, old login/revocation/browser behavior preserved | G/L | P0 | 1.4-1.8 |
| MM-REG-003 | Frontend build | Existing lockfile/dependencies | Run production build | Pass; auth and favicon preserved | G | P0 | 1.6-1.8 |
| MM-REG-004 | Backend audit | Network authorized for advisory read | Audit backend dependencies | No unresolved high/critical; capture all severities accurately | G | P0 | 1.2-1.8 |
| MM-REG-005 | Full frontend audit | Same evidence rules | Audit full frontend tree | Findings recorded, high/critical gate not silently ignored as dev-only | G | P0 | 1.6-1.8 |
| MM-REG-006 | Production frontend audit | Same evidence rules | Audit with dev omitted | Findings accurately reported, no speculative forced fixes | G | P0 | 1.6-1.8 |
| MM-REG-007 | Secret/privacy scan | Proposed changed/staged files, local private values held only in memory | Scan contents/artifact paths and check real env ignored/untracked | No live secret/private artifact; fixtures synthetic; original env files preserved | G | P0 | 1.2-1.8 |
| MM-REG-008 | Git diff/inventory checks | Approved stage changes | Check tracked/new-file whitespace, inventory and unrelated hashes | Only authorized scope, no generated/log/private files; approval before commit/push | G | P0 | 1.2-1.8 |
| MM-REG-009 | Sequential feature-enable gate | Only 1.2 or 1.3 completed; later isolated 1.4 harness | Keep normal feature disabled and run unchanged Phase 0 regression; attempt incomplete enablement | Phase 0 usable without new tables; incomplete system cannot enable MM/reconciliation/routes or claim full safety/socket coverage | G | P0 | 1.2-1.5 |

## C. Required coverage execution notes

### C.1 Foundation evidence versus later integration gates

Stage lists such as 1.2/1.5/1.7 are **separate evidence gates**, not permission to claim a complete integrated case at the first stage. Record foundation repository/service subchecks and still-pending engine/socket/live subchecks under the same matrix ID; close the complete case only after its later required evidence exists. Keep all prior coverage and original Phase 0 assertions.

| Gate | What can be verified there | What must remain pending |
| --- | --- | --- |
| 1.2 database/safety foundation | DB schema/idempotency/scope/lock models/current actor transactions; PUBLISHED/ABORTED/UNCERTAIN eligibility predicates; block/report uniqueness, quotas, categories; synthetic-admin permission, review version/key and suspension DB effects; admission wrapper unit tests; disabled-mode regression. Use injected notification/engine seams to assert intended calls, not real disconnection. | Queue/owner/reservation behavior, live socket fences/room membership, actual immediate local termination and frontend controls. |
| 1.3 deterministic engine | Queue plus H allocation conservation, all state edges, logical workers/backpressure, publication/abort proof and simulated late outcomes | Actual gateway/session-wide initialization races and complete room/safety database integration. |
| 1.4 isolated gateway/auth integration | Protected payload/current authorization, coalesced session fencing across initialization/commands, compatible Phase 0 wrappers, real loopback sockets with fake room boundary, disabled normal-server regressions | Complete two-owner publication/room/safety/admin-disconnect integration; no normal-server enablement yet. |
| 1.5 integrated lifecycle | Actual room preparation/publication/termination, marker recovery, transactional safety and administrative account fences, retained reservation capacity | Browser behavior and complete controlled cloud/performance evidence at 1.6/1.7. |
| 1.6-1.7 and 1.8 review | Ended-screen receipts, UI cleanup/limits; complete opt-in live/race/load evidence and unweakened Phase 0 gates, then independent final review | Public deployment, production retention policy acceptance and later-phase infrastructure remain outside approval. |

MATCHMAKING_ENABLED defaults false. Normal Phase 0 servers must not load/query new schemas, require a deployment UUID, mount partial business/admin routes or reconcile history in this mode. Standalone 1.2 migration/repository tests opt in independently. Explicit local enablement after reviewed 1.5 requires the complete lifecycle, fences and database admission wrappers; incomplete prerequisites fail closed. No server or test is run during this documentation task.

### C.2 Boundary and race execution requirements

Deadline-policy revision approved 24 November 2026: retain all 198 identifiers and their correctness/security outcomes. MM-DB-017 now separately covers a 3s WHOLE-CALL SQL cap and a single inherited 8s foreground parent starting before auth/prereads/admission. Test timely individual SQL, queue/preparation expiry, several calls exceeding 3s collectively within the parent, parent expiry before/after dispatch, and sequential/nested work never resetting it. Actual nested connection leases remain forbidden. Clip all work to the ORIGINAL 5s reservation and earlier search/resource deadline; generation invalidation during awaits prevents late publication. No engine completion is claimed by injected foundation guards.

Use deterministic clocks/deferred completions to prove pending acquisition/SQL retains ownership until driver settlement or confirmed transport closure; distinguish known rollback, lost COMMIT, late confirmed commit and unconfirmed rollback. Handler timing includes authentication and remains single-response. Cleanup can outlive the response but retains exact keys/fences/manifests; no business retry is introduced. Preserve explicit shortened-parent historical regressions, rather than dropping rollback/no-COMMIT assertions when the default changes.

MM-DB-008/MM-SAFE-010/011 healthy acceptance still requires two authorized successes, one durable report/quota consumption and identical ORIGINAL receipt/category, with no stranger leak. Injected timeout cases separately pass fail-closed assertions. Externally unavailable live runs remain failed/blocked pending evidence and fresh authorization; SERVICE_UNAVAILABLE never counts as a successful duplicate. A timeout alone does not prove an external outage or SQL/lock root cause. Run complete offline/Phase 0 gates before/after the separately authorized single live attempt as required; never retry until passing or expand deadlines to manufacture success.

The matrix is the detailed case inventory. At each stage implement parameterized cases for all current states, schema boundaries and async checkpoints rather than one happy-path sample. Each event needs success, malformed input, fresh auth failure, ownership conflict, quota failure, stale resource, duplicate request and database failure variants where applicable. Compare exact contract shapes, safe reason codes and per-recipient projections.

Queue tests use deterministic tickets and fake time; selection injects every index of the ten-element pool plus seeded operation sequences. Uniform selection is verified by the bounded random-index mapping and code review; a flaky probabilistic p-value is not the acceptance gate. Blocked/invalid front entries must not prevent a compatible later pair; no test expects impossible pairs to match. Performance stress is separate from functional fairness evidence.

Concurrency tests pause before/after current reads, transaction commit, room join/removal, ACTIVE confirmation, local publication and publication-marker write. Test known unpublished aborts for every H.1 failure and both possible notification-receipt outcomes around a crash; never infer PUBLISHED from ACTIVE/started_at. Explicitly test a successful commit with lost response and an absent read while the earlier transaction holds locks. Logout fencing is session-wide: include all current/pending connections, duplicate HTTP waiters, old release callbacks, independent sessions and composed account suspension. A post-commit callback alone cannot satisfy these tests.

Test lower and equal knownRevision cancellation behavior, future-revision rejection, old-epoch rejection, lost ack with an already newer snapshot, resource reuse and offline state-record eviction/reconnect. A structured socket auth classification may be added later, but must retain Phase 0 safe generic handshake errors and original assertions.

Admin review tests must use explicit process-only administrator allowlisting and synthetic admin sessions. No test can promote a real account, configure a public admin route, or infer that a report proves misconduct. Out-of-band status edits are tested for next-event/finalization rejection; immediate idle-socket disconnect is asserted only for the app-mediated suspension path.

Transactional authorization tests include the acting administrator in the canonical user/session union, not only the report participants. Interleave Phase 0 OTP-then-user login with the new users-then-sessions safety/logout/suspension paths; new writers must never acquire OTP locks. Verify legitimate earlier commits remain after later actor revocation, and that uncertain retries use exact keys/review versions plus fresh authority for any new write. Underage reporting accepts exactly suspected_underage with no age/enrollment certification or automated sanction.

Drive candidate scheduling through fake time/token budgets, saturate all six noncritical DB slots, and prove the two critical slots cannot be borrowed. Separate pool-starvation guarantees from genuine database lock/outage delays. Ended-screen tests use server endedAt/reportWindowEndsAt, retain only one memory reference, and test expiration, authentication changes, refresh/reconnect and lost notifications without adding history events or endpoints.

## D. Invariant testing

Check these after every synchronous mutation, every awaited completion, every cleanup and every simulated restart:

| Invariant | Assertion | Primary cases |
| --- | --- | --- |
| I1 Exclusive account ownership | <=1 owner, queue node, reservation and active match/account; a reservation and queue/active state cannot coexist | QUEUE-006/007, OWN-002, RACE-001/002 |
| I2 Valid pair | Exactly two distinct eligible accounts and exactly two reserved owner sockets; no self/secondary/foreign-room participant | QUEUE-003/007, ROOM-001/002/003 |
| I3 Authorized control | A current authorized owner/resource is required; client IDs/old generations never confer permission | OWN-004, SEC-006/007/008/009, RACE-007/012 |
| I4 Terminal isolation | Closed match operations cannot mutate that match or a newer resource; one terminal time/reason | STATE-013, RACE-003/012, DB-010 |
| I5 Reciprocal safety | After successful block confirmation, that pair has no active/reserved pairing and cannot be selected in either direction | SAFE-001/003/004/005, RACE-010 |
| I6 Cancellation fence | Invalidated reservations/intent generations cannot finalize, even after a successful late write | STATE-008/009, RACE-004/005/006/020 |
| I7 Bounded lifetime/memory | Expired nodes/rooms/timers reclaim, but unknown reservation allocations/fences are not evicted or lent | QUEUE-012/015/017/018/019, ROOM-005/006, PERF-006/007/008/011 |
| I8 No false durability | Failed/unknown writes cannot produce a successful creation/end/block/report acknowledgement | RACE-014/015/016, SAFE-006/007/018 |
| I9 State/publication agreement | MATCHED/found require ACTIVE plus guarded local publication and private membership; ACTIVE alone does not prove publication or safety eligibility | STATE-005/017, ROOM-004/007/011/012, RACE-029/030 |
| I10 Privacy | Ordinary projections/telemetry have no other-user identifiers, secrets or private report/block disclosures | SEC-020/022, UI-011/012/013 |
| I11 Revision/resource ordering | Current UI never regresses or reuses old epoch/resource; no exactly-once assumption | STATE-014, RACE-019, UI-008/009/010 |
| I12 Cleanup/recovery isolation | Startup/fixtures/retention affect only their approved deployment/IDs and preserve Phase 0 data | DB-001/002/004/011/012/013, PERF-008 |
| I13 Suspension/session enforcement | Fenced/revoked/expired owners cannot activate; app suspension removes every current account connection | RACE-008/011, SAFE-017/018, SEC-002/003/004 |
| I14 Conserved queue capacity | count(Q union H) <=1,000; reservations/unknown writes retain allocations and safe rollback cannot overflow | QUEUE-017..020, PERF-011 |
| I15 Safety publication eligibility | Known ABORTED and crash-UNCERTAIN attempts cannot be block/report contexts; no client delivery inference | STATE-017, SAFE-008/022, DB-015, RACE-029/030 |
| I16 Composed fence generations | Session logout covers old/new session connections, account suspension covers all sessions, only definitive same-generation release permits fresh initialization | OWN-011/012, RACE-021..026 |
| I17 Durable actor authority/order | Current actor user/session/admin permission is checked transactionally; later revocation never undoes a legitimate prior commit | RACE-027/028, SEC-023/024, SAFE-019..021, DB-016/019 |
| I18 Shared database bounds | Leases total <=8 in four two-slot lanes; critical slots protected, scheduler bounded, no connection held for tokens/room work | DB-017, PERF-009/010/011 |

Short references in this table expand to the full `MM-` category prefix. Enumerate all valid/invalid state-edge guards in MM-STATE-001/012, not only happy-path diagrams. For randomized testing, begin with 1,000 operations over 20 synthetic accounts and fixed stored seeds, then 10,000 operations over 100 mock accounts after deterministic races pass. Mix join/cancel/skip/leave, secondary connections, revocation, block/report, suspension, time advances, lost acknowledgements and controlled DB outcomes. Persist failing **seed and abstract operations only**, never tokens/identities; shrink to the smallest invariant-breaking trace. These operation counts are test proposals, not tests run now.

## E. Controlled performance plan and safeguards

Mocked repository tiers: 10 -> 50 -> 100 -> 250 clients; optional 500 only after 250 is stable and separately approved. Ramp connections gradually (at most ten/second); warm up 30 seconds, collect two minutes of steady state, then 60 seconds of bounded churn and up to 60 seconds of cleanup per tier. Every phase remains subject to hard resource caps. Include compatible cohorts, odd waiters, reciprocal blocks and cancellation/disconnect churn; never send real chat traffic.

| Measurement | Definition |
| --- | --- |
| Matchmaking latency p50/p95/p99 | Reservation start to valid visible activation; distinguish successful, failed and timeout observations. |
| Queue waiting time | Original enqueue to found/cancel/timeout; report censored/timeout samples, not just successful pairs. |
| Match success rate | Successful activations per eligible attempted pairing, with incompatible/timeout cohorts identified separately. |
| Event error rate | Expected policy rejections separated from unexpected errors and lost acks; label numerator/denominator. |
| CPU / memory | Process CPU normalized to one core, RSS/heap and map/timer/backlog size before/after cleanup. |
| DB volume | Query/transaction count by bounded operation name, in-flight count, retries and unknown outcomes. |
| Cleanup / duplicates | Exact remaining fixture and transient entries; zero duplicate owner/reservation/active-match violations. |

Only after mocked tiers pass and the stage is approved may a live TiDB run start at **10 clients**. A 50-client cloud tier requires separate explicit approval, measured budget and prior live-10 cleanup. 100/250/500 remain mocked unless later specifically authorized; they are not implicit cloud load permission. Apply architecture F.2's eight-connection lane admission, plus a stricter live harness ceiling of two concurrent test writers, an overall ten-minute run ceiling, at most 800 workload queries and a reserved cleanup budget of 200, one run at a time. The harness throttle must prioritize teardown/reconciliation instead of occupying critical slots with workload. Preflight stops before allocation if manifests or insufficient cleanup budget remain.

Immediately abort new workload for any privacy/safety invariant violation, duplicate active assignment, cleanup ownership mismatch or unexpected real-account interaction. Also abort for process CPU >85% of one core for ten seconds, event-loop p95 lag >100 ms across ten seconds, RSS >512 MiB or >128 MiB above post-warm-up baseline, unexpected event failures >2% over a window of at least 50 outcomes, five DB timeouts/minute, DB p95 >1 second over three consecutive ten-second windows, or exhausted time/query budget. These conservative **stop thresholds are provisional safeguards, not achieved performance targets or an SLA**. Stop a tier if any lower configured host/provider limit is reached first.

An abort stops admissions but still performs exact-ID cleanup/reconciliation. Cleanup failure retains the recovery manifest and blocks further live runs. Do not increase timeouts/load automatically to turn a failure into a pass. Report histograms/sample sizes, hardware/runtime, configuration, synthetic cohort, query totals, cleanup evidence and limitations. Phase 1 acceptance requires correctness and documented measured behavior, not an unmeasured claim to support 1,000 or 500 concurrent users.

## F. Test isolation, privacy and recovery

Extend existing `live-auth.js`/`browser.js` patterns only during later approved implementation. Each run gets a UUID `auth-<run>.test` domain, UUID account/session IDs, independent signing/HMAC keys and a unique MATCHMAKING_DEPLOYMENT_ID when the full engine is explicitly enabled. New history/reconciliation queries require that scope so a test restart cannot terminate ordinary matches. Existing Phase 0 servers/tests keep MATCHMAKING_ENABLED=false by default. Test administrators are generated synthetic accounts allowlisted only in the test process; normal SAFETY_ADMIN_USER_IDS remains empty.

Save exact account/session/match/creation-key/block/report identifiers and deployment scope **before** writes in a credential-free restricted temporary recovery manifest. Register every asynchronously created ID before execution, including operations whose replies may be lost. Validate its path and run ownership; no manifest/real browser profile enters Git or a review archive. Use no real student data, inboxes or sender keys; development OTP output is privately captured in memory and omitted from reports.

Cleanup order, scoped by exact ownership and relationships: stop clients/workers and fence pending writes; reconcile unknown outcomes; delete owned reports/review fixtures, then owned blocks, then owned matches, then owned sessions and OTP rows, then owned users. A normal retention test never deletes a real account/session. Verify exact-zero remaining records for every tracked ID and unchanged original environment files. Restore only process-local settings; no repository `.env` edit is needed.

Interrupted-run recovery must acquire the same durable fences/current reads before treating a missing row as absent. Recover only that manifest's validated deployment and exact participant/operation IDs, with relationship predicates. Never issue domain-wildcard, broad table, unscoped old-epoch or unrelated-data deletion. Keep the manifest if any result is uncertain; subsequent runs fail preflight until recovered. Use native PowerShell filesystem operations with verified paths for recursive temporary-profile cleanup on Windows.

## G. Phase 0 regression gate

The unchanged baseline evidence is 102 unit tests and 78 live tests, frontend build and three zero-finding audits. This document does not rerun them. Future phases must execute every existing unit case and every required opt-in live/browser case with no silent skips or weaker assertions. Add cases rather than editing expected security outcomes to accommodate the new engine.

Require backend unit and live integration suites, frontend production build, backend/full-frontend/production-frontend audits, exact secret/artifact scanning, tracked **and untracked** diff checks, and source/env/lockfile preservation review. Capture actual exit codes and test counts rather than assuming the baseline count remains the complete suite. Report upstream advisory changes accurately; no forced audit fix or package installation is authorized by Step 1.1. No tests, audits, builds or servers are run for this documentation-only deliverable because they could start processes, access the database or create generated artifacts.

## H. Final acceptance and requirements traceability

Short case ranges below refer to full matrix IDs with the `MM-` prefix. Every listed requirement has an implementation stage and an observable gate.

| Requirement | Implementation stage | Planned coverage / approval evidence |
| --- | --- | --- |
| R01 Authenticated presence and session eligibility | 1.4 | OWN-001/010; SEC-001..005/015/017/019; STATE-002/015 |
| R02 Server authority and account ownership | 1.3/1.4 | OWN-001..010; QUEUE-006/007; SEC-006..009/013 |
| R03 Random/fair compatible matching | 1.3 | QUEUE-001..016; PERF-007; RACE-001/002 |
| R04 Complete state/timeout/cancel/skip/leave rules | 1.3/1.5 | STATE-001..016; RACE-003/004/005/017/020 |
| R05 Reservations, no duplicates, async fences | 1.3/1.5 | RACE-001..020; invariants I1/I4/I6/I8/I9 |
| R06 Exactly two authorized private-room owners | 1.5 | ROOM-001..010; SEC-008/009; OWN-004 |
| R07 Disconnect/reconnect/logout/expiry | 1.4/1.5 | OWN-005/006/009; RACE-006/008/009/018; SEC-002/003; UI-010/014 |
| R08 Protected event authorization, origins, strict schemas/rates | 1.4 | SEC-001..022; RACE-019/020; REG-001/002 |
| R09 Persistent reciprocal block and report eligibility/privacy | 1.2/1.5 | SAFE-001..014; DB-008/009; SEC-020/022 |
| R10 Basic authenticated admin review and account suspension | 1.2/1.5 | SAFE-015..018; SEC-021; RACE-011; DB-006 |
| R11 Minimal history, schema/migration/data retention | 1.2/1.5 | DB-001..014; SAFE-008/009; RACE-014/015/016/018 |
| R12 Frontend states/correlation/accessibility | 1.6 | UI-001..016; STATE-014; RACE-019 |
| R13 Bounded memory, quotas and observability | 1.3/1.4/1.7 | PERF-001..008; SEC-012/013/022; OWN-010 |
| R14 Local integration/stress and exact fixture isolation | 1.7 | DB-004/013; PERF-001..008; isolation/recovery section F |
| R15 Preserve Phase 0 and narrow scope | Every stage | REG-001..008; ROOM-010; UI-016 |
| R16 Independent code review and final GitHub sign-off | 1.8 | Reviewed complete matrix/results/diff; no high/critical blocker; user approval before commit/push or issue changes |
| R17 Carry all seven Phase 0 requirements | 1.2/1.4/1.5 for events/suspension; remaining items later | Architecture Q explicitly classifies all seven; REG-001/002 preserve auth; no claim to complete deferred OTP/session/distributed/email/production work |
| R18 Capacity includes queued/reserved/recovery accounts | 1.3/1.5 | QUEUE-017..020; STATE-017; I14 |
| R19 Durable ACTIVE versus local publication and crash uncertainty | 1.2 predicate/schema, 1.3/1.5 lifecycle | STATE-017; RACE-029/030; ROOM-011/012; SAFE-008/022; DB-015 |
| R20 Session-wide logout versus account-wide suspension fences | 1.4/1.5 | OWN-011/012; RACE-021..026; SAFE-017/018; I16 |
| R21 Transactional safety/admin actor authority and auth lock compatibility | 1.2 foundation, 1.4/1.5 integration | RACE-027/028; SEC-023/024; SAFE-019..021; DB-016/019; I17 |
| R22 One private post-match frontend safety reference | 1.6 | UI-017..020; SEC-020/022; no history interface/event expansion |
| R23 Eight-connection workload admission and critical access | 1.2 wrapper unit, 1.3/1.4 integration, 1.7 load | DB-017; PERF-009..011; I18 |
| R24 Local retention/escalation and suspected-underage category | 1.2 foundation, 1.4/1.6 payload/UI | SEC-025; SAFE-013/023; DB-012; UI-013/017 |
| R25 Foundation versus complete-system enablement gates | 1.2-1.5 | DB-018; REG-009; C.1 evidence boundaries |
| R26 Documentation consistency and preserved baseline | 1.1 documentation only, later stage review | Unique 198-case inventory; all 158 previous IDs retained; exact seven/seven events, categories, dispositions, defaults and diagrams; no runtime claim |

For the wire contract, event coverage is explicit:

| Event | Principal cases |
| --- | --- |
| match:join | QUEUE-002..011/017..019, OWN-002/003/011, RACE-001/002/020/021/022, UI-001/002 |
| match:cancel | STATE-007/008/009, RACE-004/005/017, UI-003 |
| match:skip | STATE-011, QUEUE-020, RACE-003/012, UI-004 |
| match:leave | STATE-010/013, OWN-008, RACE-020, UI-005 |
| match:status | STATE-014, RACE-019, UI-008/009/010 |
| safety:block | SAFE-001..009/013/019/020/022, RACE-010/012/027, SEC-023, UI-012/017..020 |
| safety:report | SAFE-008..016/019..023, DB-008/019, RACE-027, SEC-023/025, UI-013/017..020 |
| authenticated | SEC-001/002/003/015/019, REG-002 |
| match:queued | QUEUE-002/006/016, STATE-011, UI-001/004 |
| match:found | STATE-005, ROOM-001/004/007, UI-001/009 |
| match:ended | STATE-010/013/017, ROOM-005/006/011/012, SAFE-004, UI-005/009/014/017..020 |
| match:timeout | QUEUE-012, STATE-009, UI-006 |
| match:state | STATE-014/016, OWN-004/005, UI-009/010/011 |
| safety:confirmed | SAFE-002/006/007/011/014, SEC-022, UI-012/013 |

Phase 1 final acceptance requires all P0/P1 cases and baseline gates pass, no required live skip, no duplicate ownership/active match, exact private membership, effective blocks/reports/admin suspension, correct timeout/disconnect/logout cleanup, truthful frontend state and complete exact-fixture cleanup. Independent review must find no unresolved high/critical blocker; all limitations and measured load boundaries must be explicit. Optional PERF-005 can be recorded not run. No public deployment is included in that approval.

### H.1 Separate cross-document consistency review

After drafting all three documents, review independently of the drafting order:

| Check | Consistency rule / review conclusion |
| --- | --- |
| Event names and meanings | Exactly seven C2S and seven S2C names; legacy authenticated remains self-only; no hidden room/chat event or safety broadcast. Tables and all ten sequences use those names. |
| States and transitions | Same five states; publication disposition is separate DB metadata and availability is orthogonal. Reservations retain capacity; skip reacquires fresh allocation after confirmed end; diagrams distinguish local RECOVERING from later READY. |
| Security coverage | Session-wide fences cover current/new initialization/commands and coalesced logouts; account fences cover every subject session. Actor/session/admin authority is revalidated under canonical locks; legitimate prior commits are preserved. |
| Database support | Same three tables, publication_state and review version/key metadata, canonical actor/participant/session lock union, stable keys and explicit crash-uncertain ineligibility; no DB/network atomicity or delivery claim. |
| Frontend alignment | Same seven/seven events, endedAt/reportWindowEndsAt on existing ended event, one memory-only authorized reference, ended-screen safety, expiry/auth/reconnect clearing and lost-reference limitation. |
| Defaults | Accepted local defaults remain subject to measurement; queue 1,000 counts Q plus H. Eight DB slots in four lanes, bounded scheduler, 24 h window/30 d normal history unchanged; 90 d local report policy holds/escalates unresolved cases. |
| Deferred requirements | Architecture Q accounts for seven items; only event authorization and app-mediated active suspension disconnect are required in Phase 1. |
| Stage completeness | C.1 separates 1.2 independent repository evidence from later engine/socket/browser checks; disabled normal servers preserve Phase 0 until full reviewed integration. |
| Diagrams | Architecture flow/state/ER and ten contract sequences manually checked against tables; Markdown/static structure checked separately. Rendering is not evidence of implementation. |
| Proposed versus existing | Baseline paths and limitations are observed; every new service/table/event/default/test is labelled proposed. No Phase 1 execution is claimed. |

The final revision resolves the nine requested findings: capacity conservation; publication/abort uncertainty; session/account fences; transactional safety authority; ended-screen references; shared DB workload safeguards; suspected_underage/local retention refinements; stage/diagram gates; and cross-document coverage. New IDs are QUEUE-017..020, STATE-017, OWN-011/012, RACE-021..030, SEC-023..025, ROOM-011/012, SAFE-019..023, UI-017..020, DB-015..019, PERF-009..011 and REG-009, each prefixed MM-. All 158 earlier IDs remain in the 198-case inventory.

No internal disagreement is intentionally left to implementation. Explicit limitations remain: crash-UNCERTAIN contexts fail closed even if a notification may have arrived; refresh/reconnect/lost receipts can remove safety controls without a history interface; database outages/locks can delay reserved critical work; real-user retention requires reviewed escalation/disposition policy. Local defaults are accepted subject to measurement; the final documentation remains an approval gate and does not start Step 1.2.
