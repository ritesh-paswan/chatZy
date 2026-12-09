# Phase 1 Step 1.7A - Final evidence corrections (version 2)

Report update: 9 December 2026 (Asia/Calcutta). Version 2 is the current evidence; the original report and all original tier measurements remain historical below.

**SIGN-OFF BLOCKED. Corrected tiers: 10 PASS, 50 PASS, 100 PASS, 250 FAIL (`RSS_GROWTH`).** The 250-client run stopped at the unchanged resource guard, settled and cleaned up definitively, and was not retried. All fresh regression suites pass. No production-code defect or memory-leak cause has been established by this test-process RSS observation.

## New measurement run and unchanged limits

The original four successful measurements remain byte-identical in `evidence/step1.7a-offline/` (18 files). Corrected measurements use the separate `evidence/step1.7a-offline-v2/` directory. Each authorized tier was attempted once, sequentially, in a fresh process with the original seeds, workload choices, 110ms minimum ramp spacing, 30-second warm-up, 120-second steady state, 60-second churn and 60-second cleanup ceiling. The 30,000-operation budget, 4,000-operation cleanup reserve, engine/admission limits, error classifications and abort thresholds are unchanged. No optional 500 tier, live TiDB, network benchmark or registry audit was performed.

| Tier | Verdict / command exit | Matches | Warm-up ms | Steady ms | Churn ms | Cleanup ms |
| --- | --- | --- | --- | --- | --- | --- |
| 10 | PASS / 0 | 81 | 30,013.108 | 120,058.236 | 60,029.971 | 10.961 |
| 50 | PASS / 0 | 117 | 30,009.889 | 120,034.626 | 60,010.551 | 61.025 |
| 100 | PASS / 0 | 119 | 30,028.521 | 120,017.432 | 60,036.312 | 93.702 |
| 250 | FAIL / 1 | 147 | 30,006.938 | 42,950.865 | NOT RUN | 637.182 |

The corrected 250-client run completed only 42,950.865ms of its 120,000ms steady phase; churn was NOT RUN. Post-warm-up RSS was 131.89453125MiB. At the abort sample, RSS was 260.828125MiB: growth 128.93359375MiB, exceeding the original 128MiB limit. The 301.34375MiB whole-run peak occurred before that baseline and is not the growth used by the guard. Cleanup took 637.182ms. The process contains the real runtime, synthetic clients, in-memory SQL model, V8 and instrumentation; this observation does not isolate a production leak, database latency or observer cost. No forced GC, threshold change, workload reduction or speculative fix was applied.

Commands (from `backend`, opt-in plus loopback-only guard and all live gates zero):

```powershell
$env:CHATZY_OFFLINE_STRESS = '1'
node tests/stress/offline-load.js 10  ../docs/reviews/evidence/step1.7a-offline-v2
node tests/stress/offline-load.js 50  ../docs/reviews/evidence/step1.7a-offline-v2
node tests/stress/offline-load.js 100 ../docs/reviews/evidence/step1.7a-offline-v2
node tests/stress/offline-load.js 250 ../docs/reviews/evidence/step1.7a-offline-v2
```

## Unexpected responses: observed causes, original counts retained

All three new unexpected responses were individually correlated. Each was `match:join` / `SERVICE_UNAVAILABLE` during `controlled-scenarios`, with original classification **uncontrolled / unexpected** and known injected fault `candidate-read-failure`. Gateway session authorization succeeded. The engine observed the account as `RECOVERING` and rejected its existing synchronous availability guard before current-eligibility SQL or enqueue. The client still displayed `READY` at dispatch. The observer records these actual boundaries, rather than attributing the result to SQL, a lock wait or a backend defect. Identification of an injected cause does not remove a response from error-rate accounting.

| Tier | Unexpected / diagnosed | Monotonic observation ms | Demonstrated cause |
| --- | --- | --- | --- |
| 10 | 1 / 1 | 43,139.771 | ENGINE_JOIN_ACCOUNT_NOT_READY |
| 50 | 1 / 1 | 47,645.596 | ENGINE_JOIN_ACCOUNT_NOT_READY |
| 100 | 1 / 1 | 53,544.062 | ENGINE_JOIN_ACCOUNT_NOT_READY |
| 250 | 0 / 0 | n/a | No unexpected response observed before abort |

No new unexpected response remains undiagnosed. The original three unclassified responses (old 10/50/250 tiers) remain historical and are not retroactively assigned the new causes. Full bounded allowlisted records are in `unexpected-response-diagnostics.json` and each tier JSON; no correlation identities or raw errors are exported.

## Direct recovery and retained-allocation observations

The observer reads actual runtime/coordinator/session public gauges at SQL settlement, command, state, reservation/publication, reconciliation and periodic boundaries. Peaks are the maximum directly observed values, not a claim to observe every private transition. `pendingOps`, unknown fences, complete unresolved-record retry projections, cumulative attempts and active workers remain separate metrics. No held-allocation, error-response or completed-recovery counter is substituted for an unknown-outcome or retry count.

| Metric (current / observed peak) | 10 | 50 | 100 | 250 (aborted) |
| --- | --- | --- | --- | --- |
| `sessionUnknownDurable` | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| `coordinatorPendingReconciliation` | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| `sessionPendingReconciliation` | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| `coordinatorPendingRetriedRecords` | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| `sessionPendingRetriedRecords` | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| `coordinatorReconciliationAttempts` | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| `sessionReconciliationAttempts` | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| `coordinatorRecoveryWorker` | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| `sessionActiveRecoveries` | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| `heldAllocationObligations` | 0 / 2 | 0 / 4 | 0 / 4 | 0 / 4 |
| `allocatedCapacity` | 0 / 5 | 0 / 12 | 0 / 6 | 0 / 18 |

The following current **and** peak metrics remain explicitly UNKNOWN in every tier and summary because the exact interfaces below are absent. These are evidence limitations, not zero counts:

- `safetyUnknownDurable`: SafetyCoordinator.gauges/unresolved do not expose per-record COMMITTED versus UNKNOWN outcome; pendingOps is not an unknown-outcome count.
- `engineUnknownDurable`: MatchingEngine.gauges does not expose job phase or durable outcome; jobs/held/recoveries are not unknown-outcome counts.
- `totalUnknownDurable`: Safety and engine exact unknown-outcome counts are unavailable; no sum or estimate is substituted.
- `enginePendingReconciliation`: MatchingEngine.gauges.jobs also includes normal active/marker work; no reconciliation-only gauge exists.
- `totalPendingReconciliation`: No exact engine reconciliation-only gauge or cross-component operation deduplication is exposed.
- `engineRecoveryRetries`: MatchingEngine.gauges exposes neither per-job failures/due/phase nor a retry-attempt count; metrics.recoveries counts completions, not retries.
- `activeRetryExecutions`: Public unresolved projections do not identify running retry attempts; activeRecoveries/workerActive include first reconciliation attempts.
- `unknownOnlyAllocationObligations`: Held capacity includes ordinary reservations; the public engine gauge does not distinguish unknown-only holders.

The direct gauges were also verified with deterministic nonzero test doubles, declining-current/retained-peak cases, incomplete enumeration and sticky-UNKNOWN handling. Aggregate unknown durability and engine retry backlog have not been fully measured. `recovery-gauge-summary.json` and both tier summaries preserve that distinction.

## Source versions, differences and observation cost

All seven source hashes were frozen before all four corrected tiers and remained unchanged through final regressions. `source-versions.json` records old/new SHA-256 for every harness file, all 18 original evidence hashes and the original ZIP hash. `source-diff.txt` is the complete four-file correction diff. The old historical measurement versus reviewed-harness difference remains exactly the previously disclosed abort guard; it is not confused with these new instrumentation changes.

| Source path | Difference from reviewed version 1 |
| --- | --- |
| `backend/tests/helpers/stress-metrics.js` | Byte-identical to independently reviewed source. |
| `backend/tests/helpers/offline-stress.js` | Test-instance read-only response correlation, real provider forwarding, direct gauge captures at operation/state/reconciliation boundaries, injected fault provenance, bounded diagnostic export, and version tag; original outcome counts, workload choices, phase durations, ceilings and cleanup unchanged. |
| `backend/tests/offline-stress.test.js` | Two additional assertions, plus extraction of the bounded diagnostic list, require a diagnostic for every unexpected controlled-probe response and a demonstrated cause; all original assertions retained. |
| `backend/tests/stress/offline-load.js` | Byte-identical to independently reviewed source. |
| `backend/tests/offline-stress-abort.test.js` | Byte-identical to independently reviewed source. |
| `backend/tests/helpers/stress-observer.js` | New bounded allowlisted response observer with private AsyncLocalStorage correlation and exact public gauge/current/peak reader; genuinely missing metrics explicitly UNKNOWN. |
| `backend/tests/offline-stress-observer.test.js` | Ten new deterministic/privacy/bounds/concurrent-correlation/direct-gauge/real-loopback regressions. |

Bounded response storage is 256 records; pending private correlation is capped at 16, injected-fault observations at 8, and fixed UNKNOWN-reason objects at 64. Existing samples are capped at 400. New gauges occupy a fixed set of scalar/object fields; complete unresolved enumerations are capped at 1,000 and stay UNKNOWN if truncated. Overflow fails explicitly. Private AsyncLocalStorage correlation never enters exported JSON. Observers add synchronous public reads, bounded allocations and promise callbacks; they add no awaited database work, altered provider result or synchronous diagnostic writes while model transactions hold their mutex. Diagnostic files flush after worker/lease settlement. Per-process timing/RSS includes this overhead; no zero-overhead or paired causal comparison is claimed.

The initial focused adapter probe recorded 8 pass / 3 fail because the immutable real session provider method could not be assigned. This was corrected only in the test instance by forwarding the original provider promise through the gateway reference. The three constructor-failure models never started a runtime; their process-local data was discarded on worker exit and their credential-free manifests are retained privately. This is disclosed model disposal, not claimed graceful cleanup. Corrected focused probes passed 11/11, 1/1 and 10/10; the final complete suite passed below.

## Coverage classification corrections

Primary status means closure of the complete authoritative plan case. The separate `correctedOfflineStatus` records only the demonstrated subset. The authoritative `docs/phase1-test-plan.md` is unchanged.

| Identifier | Full-case status | Corrected offline scope | Limitation |
| --- | --- | --- | --- |
| MM-PERF-001 | PARTIAL | PASS | Corrected offline trajectory PASS; no live SQL capacity/locking claim. Exact unavailable gauges stay UNKNOWN with their missing public fields named. |
| MM-PERF-002 | PARTIAL | PASS | Corrected offline trajectory PASS; no live SQL capacity/locking claim. Exact unavailable gauges stay UNKNOWN with their missing public fields named. |
| MM-PERF-003 | PARTIAL | PASS | Corrected offline trajectory PASS; no live SQL capacity/locking claim. Exact unavailable gauges stay UNKNOWN with their missing public fields named. |
| MM-PERF-004 | FAIL | FAIL | Corrected run aborted on unchanged +128MiB RSS growth limit after warmup; only 42.951s of steady state, churn NOT RUN. Historical 250 PASS preserved separately. |
| MM-PERF-007 | PARTIAL | PASS (programmed bounds) | Scoped offline programmed ceilings demonstrated. Complete dense-incompatible/cloud-semaphore/provider combinations are not established by new real-time tiers; no full-case PASS. |
| MM-PERF-008 | PARTIAL | PASS (RSS abort and cleanup) | RSS end-to-end abort/cleanup and deterministic decision boundaries pass. Every threshold combined with interrupted unknown persistence/ownership mismatch is not parameterized end-to-end; live abort handling blocked. |
| MM-PERF-011 | PARTIAL | PASS (read outage plus deterministic subset) | Single controlled read outage and deterministic retention/backoff are verified. Full H/fence backlog, repeated mixed auth/event storms and physical provider outages are not all exercised at each timed tier. |

The complete 198-identifier revised matrix contains **5 PASS, 186 PARTIAL, 5 BLOCKED, 1 FAIL and 1 NOT RUN**. The FAIL is corrected MM-PERF-004; the old 250-client PASS remains historical. Whole-plan cases with live-database or untested parameter combinations remain PARTIAL/BLOCKED. Audits, real DB behavior/data fingerprints and optional 500-client coverage were not invented. The historical matrix is preserved unchanged.

## Fresh complete regressions and static checks

| Command | Pass / fail / skip | Exit | Command elapsed ms |
| --- | --- | --- | --- |
| `npm --prefix backend test` | 762 / 0 / 0 | 0 | 35,097 |
| `npm --prefix frontend test` | 89 / 0 / 0 | 0 | 34,324 |
| `npm --prefix frontend run test:e2e -- --trace on --output <private-temp-output>` | 50 / 0 / 0 | 0 | 184,430 |
| `npm --prefix frontend run build` | BUILD PASS | 0 | 2,180 |

All regression suites ran sequentially after the corrected timed runs, against the same frozen source. Backend 762 = original 735 + previous 17 stress tests + 10 observer tests. Frontend 89 and Chromium 50 are unchanged. Required assertions, abort behavior, safety guarantees and test counts were not weakened. Seven harness Node files passed `node --check`; all 25 frontend JS/JSX files including Vite/Playwright configs parsed using installed esbuild. Git whitespace and every included text file were checked. Raw browser traces/screenshots and logs remain private outside the repository and archive.

## Cleanup, privacy, Git preservation and review artifact

Each corrected tier definitively drained, including the aborted 250 tier: zero synthetic model rows, held model leases, in-flight requests, sockets and owned runtime timers; exact manifest removed only after those checks. Retained inert account records at shutdown remain 10/50/100/250 under the existing five-minute policy; process exit is distinguished from immediate record reclamation. No live database or six-table fingerprint claim is made. `settlement.json` records worker/profile/manifest checks and the retained private constructor-failure evidence.

Branch remains `feature/phase1-step1.6`; HEAD remains `c69f8ccf119581c90e7ca34f6a9c793d7e590dca`. Index remains empty and byte-identical. Production source, frontend, schemas, migrations, dependencies, all real environments, authoritative test plan, original 18 evidence files and the pre-existing patch remain byte-identical. Real environments remain ignored/untracked and normal `MATCHMAKING_ENABLED=false`. No staging, commit, push, merge, deployment or later-phase implementation occurred.

Current-task changed paths are exactly the two existing harness/test files, two new observer/test files, this report and the new versioned evidence directory. The three other reviewed harness files are unchanged. The original review ZIP remains untouched (SHA-256 `de8503def97e912c1e58eaa7c56d476be929944e41809911c5a2cafcca962b15`).

Revised review ZIP: `C:\Users\Ritesh PASWAN\chatzy-step1.7a-offline-review-v2.zip`. It includes all seven harness/test source files, all 18 original evidence files, the complete corrected version-2 evidence directory, this updated report and authoritative `docs/phase1-test-plan.md`. It excludes real environments, credentials, raw tokens/identities/SQL, logs/traces, recovery manifests, browser profiles, generated builds, dependency trees, Git internals and the unrelated patch. Final preservation, privacy and package inventories are machine-readable in the version-2 evidence. The ZIP is secret-scanned, checked for exact contents and CRC, and its SHA-256 is verified after delivery.

**Current disposition: evidence corrections and regression verification completed; Step 1.7A final sign-off remains BLOCKED by corrected tier 250 RSS growth. Stop for independent review. No automatic retry or production correction is authorized.**

---

## Original report - preserved historical record

Everything below is the earlier version-1 report. Its PASS/readiness statements describe the original runs only; the version-2 disposition above governs current sign-off. Original tier/evidence files and ZIP are preserved byte-for-byte.

# Phase 1 Step 1.7A - Offline integration, recovery and stress report

Date: 8 December 2026 (Asia/Calcutta).

**All four authorized offline tiers completed: 10 PASS, 50 PASS, 100 PASS, 250 PASS. Ready for independent Step 1.7A review, with the measurement and traceability limitations below.** This does not close the full Phase 1 test plan or approve live TiDB, production capacity, deployment, the optional 500-client tier or Step 1.8.

## Baseline and preservation

- Branch: `feature/phase1-step1.6`.
- HEAD: `c69f8ccf119581c90e7ca34f6a9c793d7e590dca`; unchanged.
- Git index remains empty and byte-identical to takeover. All 149 original protected files remain byte-identical, including the real environments and `chatzy-unit6.1-corrections.patch`.
- No existing source, tests, schemas, migrations, package manifest or lockfile was modified. No staging, commit, push, merge, reset, stash, clean or deployment occurred. Normal `MATCHMAKING_ENABLED=false` remains unchanged.
- The unchanged backend baseline passed 735/735, exit 0, before new stress code. The earlier Step 1.6 89/50/735 results remain valid historical evidence; new development failures below do not relabel them.

## Harness architecture and isolation

The opt-in driver uses the actual `createMatchmakingRuntime`, matching engine/state/policy, candidate reader, repository SQL/transaction/deadline code, eight-slot admission controller, session/JWT validation, Socket.IO gateway, safety coordinator and private room implementation. Real Node Socket.IO clients connect to ephemeral IPv4 loopback ports. Client state uses the actual frontend reducer/parser. No fake pairing algorithm supplies matches and no Chromium instances are used for load tiers.

Only persistence is replaced: the existing `createIntegratedPool`/`foundationStore` SQL-boundary double. Its transactions serialize through an in-memory mutex and snapshot Maps. That is not a TiDB optimizer, index, network, storage or row-lock model. The measured engine/runtime distributions include model, clients and observer overhead; model statement durations are not database server execution or lock-wait times.

Each tier has a unique UUID deployment/epoch, synthetic UUID users/sessions, a unique reserved `.test` domain and independent process keys. Exact owned identities and reserved operation IDs are registered in a credential-free private manifest before mutations; report intents are registered before their model write. The runtime never uses real accounts, email delivery or local DB credentials. The unused import-time real pool is closed without a query. Both the driver and private runner reject non-loopback Node connections. Live integration/diagnostic gates stay zero.

Observers retain bounded arrays and a private 64-entry model log ring. Exported results contain operation labels/counts, numeric metrics and fixed scenario names, never SQL text/parameters, identities, emails, tokens, cookies or credentials. Ownership manifests and raw logs/traces stay outside the repository. Report registration uses asynchronous manifest I/O; no synchronous diagnostic flush occurs while model transactions hold their mutex. Results flush only after settlement/cleanup.

## Runtime, hardware and procedure

| Runtime/host | Observed |
| --- | --- |
| Node | v25.6.1 |
| OS / architecture | win32 10.0.26300 / x64 |
| CPU | 13th Gen Intel(R) Core(TM) i5-13500HX |
| Logical CPUs | 20 |
| Physical memory GiB | 15.701 |

An unrelated pre-existing Vite dev server was preserved. The host was not exclusive. CPU is process CPU divided by monotonic elapsed time, normalized to one core (100% = one core), including server, clients and observers; it is not whole-host utilization.

Each tier ran in a fresh process, sequentially. Initial connections were spaced by at least 110ms (below ten/s); bounded churn never exceeded two new connections/s. Secondary-tab probes replaced a disconnected connection, keeping the open socket ceiling at the tier size. Default engine/admission/pool/deadline/quota limits were retained. Only one prior-tier PASS plus verified cleanup permits the next tier. No tier was retried.

The required real-time phases were 30 seconds warm-up, 120 seconds steady state and 60 seconds churn, with up to 60 seconds cleanup. A separate controlled-scenario interval exercises the real ten-second lost-ACK boundary. Tier elapsed times include ramp, scenarios and cleanup. Workload uses stored PRNG seeds `0x170a0000 + tier`; deterministic engine probes use seeds 170701/170702. Seeds reproduce random choices, not OS/network interleaving or per-run UUIDs.

| Tier | Warm-up ms | Steady ms | Churn ms | Cleanup ms | Total ms | Exit / verdict |
| --- | --- | --- | --- | --- | --- | --- |
| 10 | 30,024.976 | 120,020.790 | 60,020.584 | 44.848 | 224,346.460 | 0 / PASS |
| 50 | 30,049.742 | 120,013.831 | 60,030.785 | 150.404 | 229,104.012 | 0 / PASS |
| 100 | 30,057.133 | 120,051.748 | 60,058.482 | 282.955 | 235,298.151 | 0 / PASS |
| 250 | 30,014.254 | 120,021.330 | 60,017.710 | 967.978 | 253,250.030 | 0 / PASS |

## Workload and correctness

Cohorts include compatible users, an account reciprocally blocked against all other accounts, another reciprocal blocked pair and the resulting odd compatible population. Workload cycles explicit joins, queued cancellations, skips, Leave and bounded disconnect/reconnect. Searches retain their original deadlines. The isolated blocked waiter actually expired in every tier.

Every tier executed seven controlled network scenarios: a known committed Report with delayed client ACK overlapping Leave; secondary-tab ownership denial with private fields redacted; dropped Report ACK/notification followed by actual ten-second uncertainty, status and exact same-ID retry; rejected cross-generation replay plus an old-generation state callback; previous-match Report during a newer queued search followed by Cancel; concurrent Block/Leave retaining either authoritative success or a fail-closed response; and a failed candidate model read followed by bounded recovery.

Delaying/dropping a client callback is an explicitly injected delivery fault, not a claim of a physical network outage. A fully simultaneous cleanup can win fresh safety authorization. The harness never requires an unauthorized write to succeed. Successful safety outcomes require authoritative confirmation; a generic status never becomes a receipt. `SERVICE_UNAVAILABLE` is not proof of rollback, COMMIT or a particular durable outcome.

The existing deterministic suites additionally pause database/COMMIT, room and publication phases; revoke sessions, suspend synthetic accounts, restart epochs and reconcile exact keys. `fault-matrix.json` records 16 expected/observed assertion groups and their executed labels. Those are assertion outcomes, not invented SQL/server timing measurements. Delayed/lost COMMIT and SQL-lock interleavings are model tests, not faults applied to a real database during the timed tiers.

Invariants were checked during admissions, periodically throughout phases and at cleanup: exclusive owner/resource mappings, no self/blocked pairing, private owner-only projections, generation/deadline fencing, no phantom success, independent safety/cleanup correlation, no reconnect replay, conserved Q/H allocations, retained unknown-outcome responsibility and exact synthetic scope. Existing deterministic tests verify the original four workers, sixteen commands, four passes/s, twenty candidate statements/s with prescribed bursts, 100-account/5ms yield and protected critical lanes. The six occupied noncritical slots cannot consume either critical slot; actual logout, suspension and reconciliation callers are exercised against the model. This does not prove instantaneous real database access under row locks.

An ACTIVE history row alone is not a published local match. During fenced compensation, the observer checks actual local assignments; the older stable-checkpoint DB helper is applied when accounts and leases are ready. This follows architecture H.1 and does not relabel stale durable history as an active private assignment.

## Measured latency and matching outcomes

All percentiles use nearest rank `ceil(q*n)` on actual nonnegative millisecond observations. No cross-tier percentile is produced by averaging percentiles. Empty sample sets remain null/UNKNOWN.

Activation is successful synchronous reservation capture to guarded local publication. Queue time is original enqueue to successful publication/cancellation/timeout/disconnect. Still-waiting searches are right-censored at cleanup entry before teardown disconnects; censor ages are not treated as successful waits. Failed attempts and successful/timeout/censored account observations have separate denominators.

| Tier | Attempts / successful / failed | Activation n | Activation p50/p95/p99 ms | Matched queue n | Queue p50/p95/p99 ms |
| --- | --- | --- | --- | --- | --- |
| 10 | 88 / 88 / 0 | 88 | 6.121 / 11.051 / 14.073 | 176 | 274.981 / 2,329.310 / 4,453.822 |
| 50 | 112 / 112 / 0 | 112 | 6.150 / 13.766 / 14.262 | 224 | 320.390 / 2,264.227 / 4,508.604 |
| 100 | 132 / 132 / 0 | 132 | 8.468 / 15.968 / 18.548 | 264 | 269.980 / 2,079.652 / 5,269.317 |
| 250 | 201 / 201 / 0 | 201 | 11.461 / 17.500 / 24.427 | 402 | 252.907 / 1,901.007 / 4,183.973 |

| Tier | Cancelled n | Timed out n / p95 ms | Disconnected n | Censored n |
| --- | --- | --- | --- | --- |
| 10 | 22 | 1 / 120,009.977 | 1 | 0 |
| 50 | 6 | 1 / 120,010.743 | 1 | 1 |
| 100 | 5 | 1 / 120,001.218 | 1 | 0 |
| 250 | 3 | 1 / 120,010.347 | 1 | 1 |

There were 533 successful model-backed publications across the four timed runs, with no failed reserved pairing in those trajectories. This does not mean every user immediately matched: cancelled, isolated, disconnected and censored waiters are retained separately. Failure-injection tests have separate outcome expectations and are not mixed into a success-rate denominator. Full distributions, sample sizes, ACK latencies and exact codes are in each `tier-*.json` and `tier-summary.csv`.

ACK latency is emission to the actual Socket.IO callback before an intentional callback delay/drop. It is not the client's post-loss uncertainty duration. Each tier explicitly injected one ACK loss and asserted one exact same-ID ledger retry with one model report row; a reconnect replay was rejected. No automatic safety write was replayed.

| Tier | ACK samples | Unclassified responses | SERVICE_UNAVAILABLE responses | Injected ACK losses | Reconnects |
| --- | --- | --- | --- | --- | --- |
| 10 | 270 | 1 | 2 | 1 | 10 |
| 50 | 302 | 1 | 2 | 1 | 18 |
| 100 | 327 | 0 | 1 | 1 | 19 |
| 250 | 478 | 1 | 2 | 1 | 20 |

Three unclassified unexpected responses were retained (one each at 10, 50 and 250). They remained below the rolling abort threshold. The aggregates do not identify their precise request/phase, so no database, network, lock or product root cause is assigned. Controlled Block/Leave fail-closed responses are separately allowed by the probe and never counted as successful blocks. These errors are not hidden as zero.

## Resources, bounds and abort safeguards

Resource snapshots are sampled roughly each second. CPU and event-loop p95 use complete ten-second windows; a final partial window is not extrapolated. The event-loop column is the maximum measured ten-second p95, not a percentile of averaged percentiles. Process RSS/heap include bounded evidence and model state; no forced GC or artificial return-to-baseline assertion was used.

| Tier | Warm RSS MiB | Peak RSS / heap MiB | Peak CPU % one core | Max window loop p95 ms | Peak sockets / model leases | Model statements / p95 ms |
| --- | --- | --- | --- | --- | --- | --- |
| 10 | 84.516 | 141.359 / 53.376 | 8.082 | 18.137 | 10 / 2 | 6369 / 0.498 |
| 50 | 90.457 | 204.832 / 79.093 | 18.188 | 20.005 | 50 / 3 | 7843 / 0.988 |
| 100 | 102.746 | 219.770 / 92.984 | 28.943 | 24.592 | 100 / 3 | 8983 / 1.680 |
| 250 | 300.242 | 336.191 / 181.116 | 37.092 | 27.132 | 250 / 4 | 13678 / 3.457 |

`modelOperations` and `modelTransactions` contain actual observed statement/BEGIN/COMMIT/ROLLBACK counts. SQL call wall times include the model and any private asynchronous ownership registration. None establishes TiDB latency or row-lock duration. Samples include queue/H allocations, reservations/workers, pending commands/tasks, injected runtime timers, actual Socket.IO ACK callback counts and all admission lanes. Sampled maxima can miss very short peaks; deterministic saturation probes establish hard ceilings separately.

Safeguards retain the plan's privacy/assignment/ownership immediate aborts; >85% one-core CPU over a ten-second window; event-loop p95 >100ms; RSS >512MiB or >128MiB above post-warm-up; >2% unexpected outcomes over at least 50 (rolling last 100); five model call timeouts/minute; and model p95 >1s across three ten-second windows. Each tier has a 30,000-model-statement ceiling with 4,000 reserved for cleanup and a 360-second run ceiling. SQL/deadline/pool constants in production were not changed. Actual resource thresholds were not crossed in these trajectories. Exact-boundary and above-boundary observations were injected deterministically rather than consuming excessive host resources.

`uncertainty-and-retries.json` separates measured caller-uncertain response counts from verified zero remaining unknown ownership at cleanup. Maximum server unknown-outcome backlog and server recovery-retry backlog were not exported: **UNKNOWN**, not inferred from held allocations or an error response. One exact client retry per tier is assertion-verified. Real database lock/latency/timeout criteria remain pending separate authorization.

## Cleanup and recovery evidence

All four tier processes stopped workload, settled started requests, shut down actual clients/runtime/rooms/safety/session/admission, reconciled model obligations and verified exact fixture relationships. Cleanup deleted only owned model reports, blocks, matches, sessions, OTPs and users in dependency order. Every model table was empty, with zero held leases, in-flight requests, sockets and runtime timers. Manifests were removed only after those assertions. Unknown remaining session/coordinator/admission outcomes were zero by `assertZeroResidue` and runtime drainage checks.

The closed runtime retained 10/50/100/250 inert account records respectively under the existing five-minute retention policy. They were not active allocations or leaked socket/timer resources. Each isolated process then exited. Fake-clock retention regressions verify eventual reclamation; the timed driver did not restart clocks or force expiry just to make a zero-memory claim.

Two earlier failed development models did not complete graceful cleanup: a fractional cleanup budget was rejected before shutdown. Their verified owned processes were disposed and their process-local data vanished with them; this was not reported as successful graceful cleanup. Their credential-free manifests remain in private retained failure evidence, explicitly marked offline-only/discarded-model scope. No remote database outcome existed. Final settlement has zero active recovery manifests, owned workers or task-created browser profiles. The unrelated Vite server and pre-existing profiles remain untouched.

## Reproduced defects and precise corrections

All corrections in this task are test-only; no product defect was independently confirmed.

1. The observer initially read the parser wrapper instead of its payload. The new smoke test failed; payload decoding was corrected without removing privacy checks.
2. The first overlap probe incorrectly required simultaneous safety/cleanup writes always to succeed. The corrected successful case delays delivery of an already-authoritative report ACK while cleanup overlaps. A separate genuinely concurrent Block/Leave probe verifies either authoritative success or fail-closed uncertainty, never fabricated success.
3. A remaining cleanup duration was fractional. The existing runtime requires integer milliseconds; `Math.floor` now clips the remaining budget without increasing its 60-second ceiling. The failed worker's exact ownership was established before disposing only that offline process tree. No unrelated server was stopped.
4. After the timed runs, an integrated resource-abort regression reproduced a new command admitted from an existing connection after the harness's abort flag. A single guard now refuses new command dispatch when stopping, while already-started work and internal cleanup keep their ownership. The reproduction failed 1/1, then the corrected abort/boundary file passed 2/2. No new authorization or mutation SQL is issued after abort.

**Version qualification:** the four timed measurements predate only correction 4 (one abort-only guard). No abort occurred during those timed trajectories. Normal matching logic, phase limits and measurement logic did not change. Timed tiers were not repeated; original hashes/results remain in `source-versions.json`. The corrected harness passed all final regressions and its real-runtime abort probe. Review the version distinction rather than assuming every number was remeasured after the guard.

## Final commands and regressions

Commands run from the repository root through private logging and the loopback-only guard:

```powershell
npm --prefix backend test                         # unchanged baseline, then final full suite
# from backend: new probes, then each opt-in tier sequentially
node --test --test-timeout=120000 tests/offline-stress.test.js
node --test tests/offline-stress-abort.test.js
$env:CHATZY_OFFLINE_STRESS = '1'
node tests/stress/offline-load.js 10  <evidence-directory>
node tests/stress/offline-load.js 50  <evidence-directory>
node tests/stress/offline-load.js 100 <evidence-directory>
node tests/stress/offline-load.js 250 <evidence-directory>
npm --prefix frontend test
npm --prefix frontend run test:e2e -- --trace on --output <private-temp-output>
npm --prefix frontend run build
```

| Gate | Result | Exit | Command elapsed ms |
| --- | --- | --- | --- |
| backend-baseline | 735/735 PASS | 0 | 8236 |
| stress-prerequisites-final | 15/15 PASS | 0 | 44329 |
| stress-fixture-identity-final | 2/2 PASS | 0 | 15644 |
| abort-command-green | 2/2 PASS | 0 | 546 |
| backend-final | 752/752 PASS | 0 | 45693 |
| frontend-final | 89/89 PASS | 0 | 34325 |
| chromium-final | 50/50 PASS | 0 | 180232 |
| build-final | BUILD PASS | 0 | 1491 |

All final required tests have zero failures, cancellations and skips. Backend final 752 comprises all original 735 plus 17 new tests. The deterministic 1,000-operation/20-account and 10,000-operation/100-account runs assert the actual engine's invariants and cleanup; they exercise core lifecycle choices, with safety/logout/admin faults covered separately by deterministic suites. Frontend 89 and Chromium 50 remain unchanged. Five new Node files passed `node --check`; all 23 frontend JS/JSX files parsed with esbuild; build and whitespace checks passed. No dependency installation, audit fix or test weakening occurred.

## 198-case coverage matrix and remaining gates

| Classification | Count |
| --- | --- |
| PASS | 6 |
| PARTIAL | 186 |
| BLOCKED | 5 |
| NOT RUN | 1 |

The complete [CSV matrix](evidence/step1.7a-offline/coverage-matrix.csv) and JSON contain every authoritative identifier, requirement, stage, evidence and limitation. These are plan identifiers, not individual Node test functions. Explicit runner IDs were supplemented by 40 manually traced descriptive test groups. PARTIAL means a model/subset is established without closing every planned parameterized, live or manual requirement; it is not a failed executed test. The offline 10/50/100/250 trajectories are PASS independently of whole-case closure.

Five whole-case gates remain blocked here: live Phase 0 data fingerprint verification, supported real DB behaviour, and three current dependency audits requiring forbidden public registry traffic. The optional 500 tier is NOT RUN. Fresh Chromium/model tests do not replace live TiDB or the 78-test live Phase 0 suite. Historical zero-audit and earlier live evidence is preserved as history, not relabelled fresh evidence.

Additional limitations: no real optimizer/index/lock/driver/network measurements, no browser-per-load-client test, no multi-instance or public capacity claim, no forced-GC leak proof, no full manual accessibility certification and no real OTP email delivery. Known safe mock responses and aggregate client uncertainty do not identify a real latency source. Audio/video remain later communication-system work.

## Files and review readiness

New implementation files:

- `backend/tests/helpers/stress-metrics.js` - seeded choices, numeric distributions and exact abort decisions.
- `backend/tests/helpers/offline-stress.js` - actual-runtime model fixture, observers, scenarios, tier phases and exact cleanup.
- `backend/tests/stress/offline-load.js` - guarded opt-in tier driver with predecessor/manifest/no-overwrite gates.
- `backend/tests/offline-stress.test.js` - deterministic thresholds, two network probes and seeded operation runs.
- `backend/tests/offline-stress-abort.test.js` - threshold boundaries and no-privileged-dispatch-after-abort regression.
- This report and the sanitized files in `docs/reviews/evidence/step1.7a-offline/`.

The complete exact working-tree inventory follows. `chatzy-unit6.1-corrections.patch` is pre-existing and excluded from this task's changes. Preservation, settlement and final secret-scan results are recorded in the evidence directory. No raw traces, logs, credentials, recovery manifests, profiles, generated builds or dependency trees are included there. The scope is ready for independent offline review, with no approval to proceed to live testing, 500 clients or Step 1.8.

```text
?? backend/tests/helpers/offline-stress.js
?? backend/tests/helpers/stress-metrics.js
?? backend/tests/offline-stress-abort.test.js
?? backend/tests/offline-stress.test.js
?? backend/tests/stress/offline-load.js
?? chatzy-unit6.1-corrections.patch
?? docs/reviews/STEP1.7A-OFFLINE-STRESS-REPORT.md
?? docs/reviews/evidence/step1.7a-offline/coverage-matrix.csv
?? docs/reviews/evidence/step1.7a-offline/coverage-matrix.json
?? docs/reviews/evidence/step1.7a-offline/environment.json
?? docs/reviews/evidence/step1.7a-offline/executed-test-labels.json
?? docs/reviews/evidence/step1.7a-offline/fault-matrix.json
?? docs/reviews/evidence/step1.7a-offline/plan-inventory.json
?? docs/reviews/evidence/step1.7a-offline/preservation.json
?? docs/reviews/evidence/step1.7a-offline/privacy-scan.json
?? docs/reviews/evidence/step1.7a-offline/regression-results.json
?? docs/reviews/evidence/step1.7a-offline/settlement.json
?? docs/reviews/evidence/step1.7a-offline/source-versions.json
?? docs/reviews/evidence/step1.7a-offline/syntax.json
?? docs/reviews/evidence/step1.7a-offline/tier-10.json
?? docs/reviews/evidence/step1.7a-offline/tier-100.json
?? docs/reviews/evidence/step1.7a-offline/tier-250.json
?? docs/reviews/evidence/step1.7a-offline/tier-50.json
?? docs/reviews/evidence/step1.7a-offline/tier-summary.csv
?? docs/reviews/evidence/step1.7a-offline/uncertainty-and-retries.json
```
