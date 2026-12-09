# Step 1.7A - Targeted RSS investigation

Date: 9 December 2026 (Asia/Calcutta). Scope: frozen original and v2 offline evidence, static retention review and eight isolated diagnostic microbenchmarks. No acceptance tier was rerun.

**The cause remains UNKNOWN.** The v2 250-client abort was correct. Its arithmetic and measurement boundaries are explained below, but the underlying allocation, collection or operating-system mechanism that produced the low baseline and later resident-memory increase has not been established. No matchmaking memory leak or test-harness defect is confirmed. Step 1.7A remains blocked for sign-off; no production correction is proposed.

## 1. Frozen source, evidence and scope

- Branch `feature/phase1-step1.6`; HEAD `c69f8ccf119581c90e7ca34f6a9c793d7e590dca`.
- Empty, byte-identical index. The existing Step 1.6 commit, production/frontend source, authentication, SQL, schemas, packages, real environments and untracked `chatzy-unit6.1-corrections.patch` are preserved.
- Both original review ZIPs and both evidence directories are preserved byte-for-byte. The seven frozen harness/test source hashes remain the v2 hashes recorded in `step1.7a-offline-v2/source-versions.json`.
- Normal matchmaking remains disabled. Diagnostics never started the runtime, opened a socket, imported a real DB pool, accessed TiDB or created live fixtures. No load tier, optional 500-client tier, forced GC, test-suite retry, staging, commit, push, merge or deployment occurred.
- New measurements and reproducible scripts are confined to `evidence/step1.7a-rss-investigation/`; this report is new. Existing measurements were never overwritten.

Source references use repository paths and current line numbers. All MiB values divide bytes by 1,048,576. Historical elapsed times use each tier's own monotonic clock; cross-process clocks are not treated as synchronized.

## 2. What the original and v2 samples establish

| 250-client boundary | Original RSS MiB / heapUsed MiB | v2 RSS MiB / heapUsed MiB |
| --- | --- | --- |
| Last periodic sample before baseline | 300.113281 / 114.957924 at 58.354765s | 130.679688 / 50.042328 at 57.889555s |
| Exact post-warm-up RSS baseline | 300.242188 / UNKNOWN | 131.894531 / UNKNOWN |
| Whole-run periodic RSS peak | 336.191406 / 157.965347 at 169.693398s | 301.343750 / 83.334244 at 44.467438s |
| Maximum periodic post-baseline RSS growth | 35.949219 | 128.933594 |
| Final periodic sample | 320.175781 / 139.217636 | 260.828125 / 91.942284 |
| After cleanup | 320.199219 / 142.668312 | 336.425781 / 40.251808 |

The original baseline was 300.2421875MiB, so its unchanged +128MiB growth boundary was 428.2421875MiB. The v2 baseline was 131.89453125MiB, so its boundary was 259.89453125MiB. At 114.5432877s, v2 reached 260.828125MiB: growth 128.93359375MiB, exceeding the boundary by 0.93359375MiB. The guard uses strict `>` comparisons. At 113.4845577s, RSS was still 253.63671875MiB. The original post-baseline peak growth was only 35.94921875MiB despite its higher absolute RSS. There is no contradiction between the old PASS and new FAIL.

The baseline instant is immediately after the existing 30-second warm-up phase returns; only RSS was saved at that instant. The nearby heap samples in this report are not substituted as an exact baseline heap measurement. The v2 warm-up interval was approximately 28.4385024-58.4454405s. Its early high RSS was inside warm-up, before the growth baseline existed; the independent 512MiB absolute guard still applied. Neither guard nor baseline definition was changed.

| v2 sample elapsed s | RSS MiB | heapUsed MiB | Interpretation |
| --- | --- | --- | --- |
| 44.4674384 | 301.343750 | 83.334244 | High warm-up RSS; 250 sockets |
| 45.5252617 | 301.343750 | 50.407227 | Used heap lower while RSS unchanged |
| 46.5297199 | 99.468750 | 33.496918 | Adjacent RSS decrease of 201.875MiB; heap decrease 16.910309MiB |
| 57.8895550 | 130.679688 | 50.042328 | Last periodic sample before baseline |
| 59.4710210 | 149.546875 | 51.155182 | First periodic sample after baseline; controlled scenarios |
| 113.4845577 | 253.636719 | 111.694420 | Below growth boundary |
| 114.5432877 | 260.828125 | 91.942284 | RSS growth abort; heap decreased since preceding sample |

The original trace also contained a large contraction: 336.19140625MiB to 193.12890625MiB RSS from 169.6933982s to 170.7488427s, while used heap fell by 122.89089966MiB. Large memory contractions therefore predate the new observers. The v2 RSS fall of 201.875MiB accompanying a much smaller used-heap fall cannot be assigned wholly to the decrease in live JS objects.

Both traces have sawtooth used-heap observations rather than a monotonic rise. That is compatible with collection and capacity/working-set changes, but historical GC timing, heap capacity and OS page residency were not measured. No specific GC cycle, Windows working-set trim, native allocator behavior or OS pressure event is proven. Event-loop delay and CPU windows are not substitutes for those measurements.

All eight frozen tier traces were analyzed, not just the failed run:

| Evidence | Tier / result | Baseline RSS MiB | Periodic peak RSS MiB | After-cleanup RSS MiB | After-cleanup heapUsed MiB |
| --- | --- | --- | --- | --- | --- |
| Original | 10 / PASS | 84.516 | 141.359 | 141.480 | 47.724 |
| Original | 50 / PASS | 90.457 | 204.832 | 204.625 | 43.779 |
| Original | 100 / PASS | 102.746 | 219.770 | 222.414 | 73.675 |
| Original | 250 / PASS | 300.242 | 336.191 | 320.199 | 142.668 |
| v2 | 10 / PASS | 84.031 | 142.504 | 142.695 | 49.672 |
| v2 | 50 / PASS | 98.676 | 202.125 | 202.605 | 29.511 |
| v2 | 100 / PASS | 102.395 | 226.184 | 212.547 | 78.571 |
| v2 | 250 / FAIL | 131.895 | 301.344 | 336.426 | 40.252 |

These are different trajectories, not controlled A/B memory comparisons. Seeds preserve random choices, not UUID allocation, OS scheduling, GC timing, cache state or socket interleavings. The v2 250 run was shorter (42.951 seconds of steady state, no churn), had 147 publications versus 201 originally, and cannot be normalized by subtracting the two peaks.

## 3. Cleanup is a different measurement boundary

For v2, the last periodic sample is an ordinary steady-state sample, just before abort and before teardown. Cleanup then took 637.1822ms. Its terminal resource receipt confirmed zero model rows, leases, requests, sockets, owned runtime timers and active manifest. The after-cleanup RSS is **336.42578125MiB**, 75.59765625MiB above that last sample; reported heapUsed is **40.25180817MiB**, 51.69047546MiB lower. These measurements are preserved, not treated as zero because logical resources drained.

The original final periodic sample is already during cleanup: its 253.2253974s timestamp follows churn completion at 252.2740034s, and it reports zero sockets. Its after-cleanup difference (+0.0234375MiB RSS, +3.45067596MiB heapUsed) therefore does not measure the same pre/post-teardown interval as v2. The sampler can run during cleanup until it is cleared; a final steady sample is not guaranteed.

Relevant ordering in `backend/tests/helpers/offline-stress.js:218-238, 403-425`: disconnect every client, settle started requests, await runtime shutdown, validate exact ownership, clear only model fixture rows, verify zero resources, remove the manifest, clear the harness connection sets, then build the result. `resources.afterCleanup` is evaluated before percentile/result aggregation and before the driver JSON-serializes/writes evidence. Later serialization memory is not captured by that field and cannot explain a sample taken earlier.

The RSS and heapUsed properties are read by two successive `process.memoryUsage()` calls in that result object; they are close observations, not an atomic full-component snapshot. The result-building stack still holds `h`, runtime objects, fixture metadata, reserved identity strings, histories, observers and model references. Deleting records or closing transports does not promise immediate GC, decommit or reduction in resident pages. Account records retained under the existing five-minute policy are 250; they are bounded inert records, not 250 active sockets. Process exit eventually discards the process address space, which is distinct from measured cleanup reclamation.

## 4. Allocation and retention review

| Component / source | Confirmed retention or allocation | Evidence limit |
| --- | --- | --- |
| Synthetic clients: `offline-stress.js:135-163, 177, 224-238` | `forceNew:true` gives each socket a separate client Manager/transport. `connections` retains wrappers for disconnected/replaced clients until cleanup; `active` replaces the active wrapper. Each wrapper retains socket callbacks, reducer state and a request-history Set. Reconnects and historical wrappers are finite under workload/time/identity ceilings. Cleanup clears both sets. | Resident/native bytes per socket, listener graph and transient transport buffers were not measured historically. Not assumed zero. Open-socket ceiling is not a count of all historical wrappers. v2 had two controlled reconnects, no churn. |
| Socket library / server | Client `destroy()` removes Manager subscriptions; gateway detach removes indexes/rate state; timers are cancelled on disconnect/shutdown. Server does not opt into per-message deflate; installed Engine.IO passes its unset option to ws, whose server default is false. | No captured handshake/compression or native-buffer profile exists. Compression fragmentation is not established as the cause; normal transport/native allocations remain possible. |
| SQL model: `foundation-store.js:18-35, 94-100` | Every BEGIN waits on a global model mutex and `structuredClone(data)` copies the whole fixture store. COMMIT releases the mutex; rollback additionally restores snapshots. The connection closure retains its backup until unreachable; release does not explicitly null it. | This is an allocation hotspot, not proof a released closure stays strongly reachable indefinitely. It is unrelated to real TiDB execution. |
| Integrated helper: `integrated-runtime.js:117-128, 183-185, 347-380` | `admittedQueries` and direct-query arrays retain SQL strings; the stress wrapper limits only `state.log` to 64. Other histories accumulate for the finite run. Per-call wrappers, copied rows and promise closures add churn. | The outer 30,000-operation cap bounds run history; exact historical query-string/closure bytes and surviving snapshot counts were not exported. No unlimited-duration use is claimed safe. |
| Fixture ownership and histories: `offline-stress.js:25-35, 53-55, 91, 123-130` | 20,000 reserved identity strings remain reachable through ID providers and the manifest closure. Search/reservation observation Maps retain completed entries until process end. SQL/ACK/activation/queue arrays are capped at 30,000; periodic samples at 400; model data/history grows with completed synthetic matches. | These are intentional finite-run roots, not immediately deleted at each completion. Exact heap bytes are unknown. v2 had 10,420 model statements, 1,328 BEGINs, 324 ACK samples, 298 terminal/censored search observations and 147 reservation observations. |
| Recovery observer: `stress-observer.js:13-72` | Each capture constructs public projection objects/arrays and an object for 19 metrics; it replaces current values and updates fixed peaks. There is no array retaining all 15,122 captures. Only 109 periodic recovery snapshots were retained in v2 250. UNKNOWN reason objects are cached (maximum 64), not regenerated strings per capture. | Session `gauges`, `recoveryGauges` and `unresolved` traverse session maps; unresolved projections are capped at 1,000 and incomplete lists stay UNKNOWN. CPU/temporary allocations scale with live entries even when only zero counters are returned. |
| Response observer: `stress-observer.js:75-174` | Pending private correlation is capped at 16 and removed on settlement. Responses cap at 256, fault records at 8. Success creates no diagnostic row. AsyncLocalStorage and promise reactions still create allocation/async-context overhead. | v2 250 retained three response rows and one fault marker; no overflow. Async-context retained bytes in the full gateway/native async graph were not measured by a heap-retainer graph. |
| Pending promises/timers/runtime records | Last v2 sample: pending requests, ACK callbacks, commands, engine tasks, reservations/workers and held allocations all zero; one owned scheduler timer and one queued allocation remained until shutdown. Cleanup counters all zero except 250 inert account records. Ledger caps 128/account and 20,000 total with 120-second TTL; account retention caps 5,000 and five-minute offline retention. | Zero pending gauges exclude a visible pending-work backlog at that sample, not all settled-promise roots, native memory or private unknown classifications. Existing UNKNOWN recovery metrics remain UNKNOWN. |
| Invariants and state projections | `account()` and state projection methods clone owner/search/recent fields. The harness invokes invariants frequently, including walking every actor and model match; periodic sampling also enumerates all historical wrappers. | Repeated allocation without retained growth is possible. Existing v2 samples do not contain per-site allocation profiles; production-state projection cost was not changed. |

The concrete finite-run growth paths above exist in both original and v2 harnesses, except the new observers. None establishes a separately reproducible unbounded production retention defect. Existing zero-resource cleanup assertions are necessary safety evidence, not a substitute for measuring retained heap/native memory.

## 5. Bounded isolated microbenchmarks

Eight fresh Node processes ran sequentially, once per case, exit 0 throughout. Node v25.6.1 / V8 version is recorded per JSON. These are unit diagnostics, not a smaller acceptance tier: no connections, runtime start, auth flow, engine workload, live SQL or fixture manifests. `net.Socket.connect` throws before any project import. The driver explicitly disables live gates and normal matchmaking.

The recovery fixtures use actual `MatchState`, `SessionFences` and `SafetyCoordinator` with 250 synthetic registered state records and 250 held session contexts. The engine facade supplies only actual state gauges; no engine job processing runs. The safety service is an uncalled dependency double. This measures public enumeration and observer aggregation with zero pending reconciliation as seen in the frozen run. It does not reproduce private engine jobs, SQL wrappers, transport graphs or full gateway callbacks.

Each case permits at most 20,000 operations (model cases: 1,000 transactions / 2,000 model commands; response-bound case: 256 entries), 20 seconds, 32 memory snapshots, 512MiB absolute RSS and +128MiB RSS at observed boundaries; driver timeout is 22 seconds. There was no threshold crossing or retry. Passive idle is 1.5 seconds. No `--expose-gc`, `global.gc()`, heap snapshot, inspector or acceptance baseline change was used. Passive `PerformanceObserver` collects aggregate natural GC counts/durations; roots intentionally remain reachable through the final sample. Import/startup costs precede the microbenchmark baseline.

| Case | Operations | Work ms | Observed peak RSS MiB | Final heapUsed MiB | Final heapTotal MiB | Natural minor GC count |
| --- | --- | --- | --- | --- | --- | --- |
| `public-reads` | 20,000 | 69.0104 | 57.4453 | 7.9152 | 11.8789 | 20 |
| `recovery-capture` | 20,000 | 116.5721 | 56.8477 | 6.7065 | 11.6289 | 40 |
| `recovery-samples` | 20,000 | 125.4834 | 57.3555 | 7.7704 | 12.3164 | 40 |
| `response-control` | 20,000 | 9.3020 | 55.5469 | 6.4529 | 10.8789 | 4 |
| `response-observed` | 20,000 | 41.3043 | 56.5078 | 6.0061 | 11.1289 | 20 |
| `response-bound` | 256 | 3.2850 | 53.3164 | 6.8282 | 9.6094 | 0 |
| `model-empty` | 1,000 | 13.4128 | 55.2734 | 7.2145 | 10.8789 | 2 |
| `model-populated` | 1,000 | 1719.1736 | 84.5586 | 6.7362 | 39.8789 | 68 |

Measured interpretations:

- Public reads alone took 69.0104ms; recovery aggregation took 116.5721ms. The observed whole-case difference is 47.5617ms across 20,000 calls (2.378085 microseconds/call). Keeping 400 recovery samples took 125.4834ms. This is one bounded comparison, without repetitions/confidence intervals; timing differences are not exact incremental retained-byte costs or a projection onto the 250-client trajectory.
- The 400 sample objects contain 3,200 UNKNOWN-object references to only eight shared reason objects. Their serialized representation is 718,178 bytes, which duplicates reason strings; serialized bytes are not live heap bytes. Final sample-case heap grew about 2.009MiB from process measurement start including fixture/setup/temporary objects. It does not assign that whole delta to samples or show zero observer overhead.
- The response-control case took 9.3020ms; 20,000 observed async responses took 41.3043ms. The observed delta is 32.0023ms (1.600115 microseconds/operation), including the different async/control steps, not AsyncLocalStorage cost alone. It retained zero pending entries and zero success-response rows. At the full 256-row diagnostic cap, the next insertion was rejected; serialized result size was 241,457 bytes (including repeated references in result projections), not a retained-heap estimate.
- Actual `foundationStore` BEGIN/COMMIT/release with empty tables took 13.4128ms for 1,000 transactions. With 250 users, 250 sessions, 500 blocks and 150 match rows, it took 1,719.1736ms and 68 minor GCs. This reduced-shape synthetic store uses the actual whole-store cloning implementation, not the full integrated workload. Final used heap was 6.7362MiB, near its 5.7563MiB start, while heap capacity was 39.8789MiB versus 8.3789MiB and RSS was 84.3633MiB versus 52.4141MiB. This directly demonstrates a stable data set and low final used heap coexisting with higher heap capacity and RSS. It does not prove that this was the historical collector behavior.
- All GC events delivered in these unit probes had kind 1, verified against installed `node:perf_hooks.constants.NODE_PERFORMANCE_GC_MINOR`; no observed major collection is claimed. The model-populated minor-GC duration total was 25.2085ms. No linear per-transaction retained growth was reproduced at the five sampled batches and passive-idle boundary. Finite short runs cannot prove absence of every leak.

Memory components were collected separately, not inferred from RSS minus used heap:

| Diagnostic case | RSS start → final MiB | heapUsed start → final MiB | heapTotal start → final MiB | external start → final MiB | arrayBuffers start → final MiB |
| --- | --- | --- | --- | --- | --- |
| `recovery-samples` | 52.4805 → 57.3555 | 5.7613 → 7.7704 | 8.3789 → 12.3164 | 2.2558 → 2.2060 | 0.0737 → 0.0239 |
| `response-observed` | 52.4766 → 55.8867 | 5.7549 → 6.0061 | 8.3789 → 11.1289 | 2.2558 → 2.2060 | 0.0737 → 0.0239 |
| `response-bound` | 52.5703 → 53.3164 | 5.7602 → 6.8282 | 8.6289 → 9.6094 | 2.2558 → 2.2558 | 0.0737 → 0.0737 |
| `model-populated` | 52.4141 → 84.3633 | 5.7563 → 6.7362 | 8.3789 → 39.8789 | 2.2558 → 2.2060 | 0.0737 → 0.0239 |

`arrayBuffers` is included within Node's `external` accounting; these are not disjoint amounts to add to RSS. RSS also includes resident heap capacity, code/stacks and other resident/native/shared mappings. The old traces contain only RSS/heapUsed, so their unmeasured difference cannot be labelled external memory, ArrayBuffers, a native leak or fragmentation. The new microbenchmarks show no corresponding large external/ArrayBuffer growth, but do not rule it out in the full Socket.IO process.

Reproduction commands (repository root; never overwrite an existing result):

```powershell
node --check docs/reviews/evidence/step1.7a-rss-investigation/microbenchmark.mjs
# Each case in a fresh process, sequentially; executed once in this investigation:
node docs/reviews/evidence/step1.7a-rss-investigation/microbenchmark.mjs <case> <new-private-result.json>
# Read-only analysis requires a fresh investigation directory/result target:
python docs/reviews/evidence/step1.7a-rss-investigation/analyze.py
```

Actual source and full memory/heap-space samples are saved beside this report's evidence. `microbenchmark-run.json` records each exit code and no retry. `analysis.json` contains exact source hashes, per-phase extrema, adjacent decreases and all eight tier comparisons. No full regression suite was repeated: production and frozen harness sources were unchanged, and this task authorizes diagnostics rather than acceptance expansion.

## 6. Hypotheses tested, findings and uncertainty

| Hypothesis | Finding | Disposition |
| --- | --- | --- |
| Incorrect guard arithmetic or a raised threshold | Exact threshold crossing reproduced from frozen numbers and unchanged source. | Ruled out. Correct abort. |
| v2 reached a uniquely higher in-run absolute RSS | Its 301.344MiB periodic peak is below the old 336.191MiB peak. | Ruled out as the explanation for differing verdicts; lower baseline explains the arithmetic. |
| Observer retains every recovery capture or unbounded response history | Current/peak replacement, 400-sample cap, shared reasons, 256 response cap and 16 pending cap verified; bounded probes settle. | Not supported; no such retention reproduced. Overall observer/context allocation remains nonzero. |
| Growing visible pending-work backlog at the abort | Sample has zero pending requests/ACK callbacks/tasks/commands/reservations/H; cleanup drained exactly. | No evidence of that particular backlog. Private unknown metrics remain UNKNOWN. |
| Monotonic retained-JS-heap leak demonstrated by the trace | Used heap falls repeatedly; full-trace and cleanup component attribution missing. | Not demonstrated. A hidden/native leak is not ruled out. |
| SQL model cloning creates appreciable allocation/GC pressure | Actual implementation and populated-store microbenchmark reproduce transient allocation and expanded heap capacity with low final used heap. | Confirmed hotspot; historical causal contribution not quantified. |
| GC/V8 capacity/native allocator/Windows residency timing changed the baseline | Large contractions, capacity example and differing baselines are compatible. No old GC/OS telemetry. | Plausible, unproven; exact mechanism UNKNOWN. |
| TiDB/network/server locks caused this RSS failure | Both acceptance runs and these probes used isolated process-local SQL modeling. | Live database explanation is inapplicable to this measurement. |

**No reproducible unbounded retention was found in the inspected bounded paths or eight microbenchmarks. This is not a proof of leak absence.** No heap-retainer graph, actual full-workload GC/native-buffer attribution or Windows memory-event correlation exists for the failed run. A precise claim about those mechanisms would exceed the evidence.

## 7. Minimal proposed action and separately authorized verification plan

No corrective production or harness optimization is justified yet. Do not null snapshot backups, prune histories early, disable observers, change phase timing, move the baseline, add forced GC or raise limits to obtain a PASS. The smallest justified next action is a separately reviewed **test-only component-memory/GC measurement patch**, followed only if explicitly approved by one 250-client verification attempt.

Proposed measurement patch (not implemented here):

1. Reuse the existing one-second sampler and the exact existing `process.memoryUsage()` read. Preserve RSS for the unchanged abort guard; additionally retain heapTotal, heapUsed, external and arrayBuffers from that same object. Store all components at the exact existing post-warm-up RSS read, without a new await or a changed baseline definition.
2. Add passive bounded GC-event correlation using monotonic start/duration/kind/phase only, with a fixed event ceiling and explicit diagnostic overflow failure. Add fixed V8 heap-space/capacity fields at periodic sampling, not per SQL call. No heap snapshot, forced GC, inspector or GC tuning flags.
3. Export only numerical lengths at existing boundaries: historical/current wrappers, request-history sizes, search/reservation/model-observation arrays, admitted-query count, model row counts and gauge-call count. Add component-memory snapshots at cleanup entry, after runtime drainage and after result construction/serialization, clearly labelled so later allocations cannot be attributed to the acceptance sample.
4. If distinguishing non-V8 native allocations from working-set residency is required, separately review a passive Windows process-memory collector for private committed bytes/working set, at most once/second with a fixed 400-record ceiling. No per-sample process spawn, blocking diagnostic write while locks are held, private payload, SQL, ID, token or credential export. This is supplementary, not permission to infer a native leak from RSS alone.

Proposed single verification run (requires separate authorization; NOT executed):

- Preflight unchanged branch/HEAD/index, ignored environments, disabled normal matchmaking, no owned worker/manifest and exact v2 source hashes except the reviewed telemetry-only patch. Use a new evidence directory and explicit old/new hashes. The existing predecessor gate must remain: the original v2 10/50/100 PASS receipts may be copied byte-for-byte only as clearly labelled historical prerequisite receipts, never relabelled fresh measurements. Obtain independent approval of this use before the single 250 attempt.
- Execute the existing opt-in 250-client driver once, using the same real loopback runtime, SQL model, seed, cohorts, commands, 110ms ramp, 30/120/60-second phases, six-minute elapsed ceiling, 60-second cleanup ceiling, 30,000-operation/4,000-cleanup reserve and existing eight-slot admission, four-worker and sixteen-command limits. No real TiDB, extra client cohort or 500 tier. Preserve original SQL/parent deadlines and assertions.
- Keep every original abort rule, including +128MiB RSS from the exact same post-warm-up instant, 512MiB absolute RSS, CPU/event-loop/error/SQL/budget checks. No automatic retry, threshold increase, source edit or test expansion after any failure. Reject unexpected diagnostics overflow rather than silently dropping evidence.
- On abort, stop new workload, settle all started work, preserve acknowledged durable outcomes in the model, reconcile exact owned keys, clean only manifest-owned synthetic fixtures in the established order, and remove the manifest only after definitive cleanup. Retain it if ownership or outcomes are unresolved. Stop after one attempt and publish every result, including FAIL/INCOMPLETE.
- Compare same-clock GC events, used/capacity heap, external/ArrayBuffers and (if approved) OS metrics around the warm-up contraction, exact baseline, later RSS increase and cleanup. Component growth accompanying RSS can support a narrower hypothesis; mere temporal correlation is insufficient for a correction. If metrics still cannot distinguish the source, retain UNKNOWN and blocked sign-off. Do not automatically restart the four-tier sequence.

This plan is diagnostic approval scope, not preapproval of final Step 1.7A acceptance, a production capacity claim or a later phase.

## 8. Validation and preservation

Eight of eight bounded microbenchmarks exited 0, each once; all fixed bounds and resource-release assertions passed. The new Node script passed syntax checking, and the analysis script parsed without generating cache artifacts. Git whitespace and all new diagnostic text were checked. No existing complete-suite result was relabelled as fresh.

Final preservation and privacy checks are recorded in `evidence/step1.7a-rss-investigation/preservation.json`: all 197 checkpointed paths (including both review ZIPs, original/v2 evidence, real environments and Git index) remain byte-identical; branch/HEAD/index are unchanged; environments ignored/untracked; no active fixture manifests or diagnostic worker remains; new artifacts contain only scripts and sanitized numerical/classified observations. No credentials, runtime identities, raw SQL observations, user data or private logs are included.

**Disposition: targeted diagnostic investigation complete. Root cause remains UNKNOWN; correct v2 abort and Step 1.7A sign-off blocker remain. Stop for independent review.**
