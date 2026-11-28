# Phase 1 Step 1.2: Safety and database foundation validation

Latest update: 2026-11-26 (Asia/Calcutta). **The final regression/completion gate is blocked: the once-authorized full foundation file failed its concurrent-reporting case with DB_OPERATION_TIMEOUT.** The runner counted 3 tests: 1 passed, 2 failed (the case and its parent), exit 1; five later subcases were not started. All 50 operations and 56 leases settled, the failed report reconciled to NO_MUTATION, exact cleanup left zero fixtures/manifests, and all six row/DDL fingerprints matched. Phase 0, audit and real startup gates were not started under the stop-on-failure instruction. Accepted implementation/tests remain unchanged; only this report changed. Earlier offline 259/259 and targeted 1/1 PASS, as well as historical foundation 8/8 and Phase 0 78/78 PASS, remain successful evidence of their own runs. Step 1.2 is not ready for final approval. Matchmaking remains disabled; Step 1.3 is prohibited.

## Starting repository and protection

Branch main, HEAD `e7c1f5a082460d41ca8b56e602a159f91bd88856`, empty index. Pre-existing untracked specifications and unrelated frontend App.jsx/styles.css/chatzy-home.png were inventoried and hashed before implementation. Both real environment files, lockfiles and favicon are protected.

## Administrative HTTP contract (defined before route implementation)

These standalone components are **not mounted** in the normal application. Every request needs a locally verified session-cookie actor, followed by current transactional user/session/admin authorization. SAFETY_ADMIN_USER_IDS is empty by default. No target account identifier is accepted or projected. Authentication identity comes only from the signed cookie, never request JSON/query.

- `GET /api/admin/safety/reports`: exact optional query keys limit, cursor, status. limit is a canonical decimal string 1-25 (default 25); status is OPEN/REVIEWING/RESOLVED/DISMISSED when supplied. A cursor is a bounded authenticated-encrypted opaque token, valid 15 minutes, bound to administrator, deployment, filter and limit. Order is oldest createdAt then reportId; use keyset pagination and fetch at most limit+1. Success HTTP 200: `{ok:true,code:"REPORTS_LISTED",reports:[Report],nextCursor:string|null}`. No offset, total count, arbitrary scope or extra fields.
- `POST /api/admin/safety/reports/:reportId/review`: canonical lowercase UUID v4 path. Exact JSON keys operationId, expectedReviewVersion, status, resolution. operationId is UUID v4; expectedReviewVersion a nonnegative safe integer. status REVIEWING requires resolution null; RESOLVED requires no_action or account_suspended; DISMISSED requires dismissed. OPEN can become REVIEWING or terminal; REVIEWING can become terminal; terminal records never reopen. Self-suspension is rejected. Success HTTP 200: `{ok:true,code:"REVIEW_APPLIED"|"REVIEW_ALREADY_APPLIED",operationId,report:Report}`. Same current operation/version/payload is idempotent; stale competing versions return 409 and never overwrite a newer review.
- Report projection has exactly reportId, matchId, category, status, createdAt, reviewedAt, resolution, reviewVersion. Internal reporter/subject/reviewer IDs, sessions, emails, IPs and database errors are omitted.
- All errors: `{ok:false,code,message}` with fixed safe text, no raw exception. 400 invalid fields/IDs/cursor; 401 invalid/expired/revoked actor; 403 ineligible/nonadministrator; 404 scoped report unavailable; 409 review conflict/reused operation/self-suspension; 429 admin mutations exceed 10/minute/account; 503 admission/storage/uncertain write or pending notification. Existing mutation Origin restrictions apply to standalone mounting; required parent origin policy is also enforced by the router. No ordinary/public safety routes or new socket events are mounted.

## Target, capabilities and migration evidence

The target was verified as the dedicated `chatzy` development database, using the existing private backend configuration. No credentials, JWTs, OTPs or authentication keys were printed or copied into this report. Neither real `.env` file was edited. The actual server reports `8.0.11-TiDB-v8.5.3-serverless`, TiDB Community/MySQL compatibility, `tidb_txn_mode=pessimistic` and `REPEATABLE-READ`. Actual connections used TLS 1.3 with encrypted/authorized streams and mysql2 certificate and hostname verification enabled.

The read-only preflight inspected all legacy columns, types, nullability, required indexes and SHOW CREATE TABLE output. There were no conflicting foundation tables and no unresolved fixture manifests before migration. An actual two-transaction pessimistic probe locked synthetic user rows in canonical order, then exact session rows. A second transaction first observed an ordinary active-account snapshot, then blocked on FOR UPDATE; after the first committed disabled status, that locking read returned disabled. This verified exclusion and current locking reads on this engine rather than inferring support from documentation. Each probe saved exact synthetic identifiers before writes and cleaned both users/sessions to zero. It did not acquire OTP rows.

`backend/migrations/002_matchmaking_safety.sql` contains exactly three CREATE TABLE IF NOT EXISTS statements. The guarded runner checks target, TLS, actual engine/mode, supported collation, legacy schema, conflicting foundation metadata and recovery manifests before DDL. It validates columns, signed types, defaults, nullable fields, absence of generated/FK/CHECK constraints and exact ordered indexes. No DROP/ALTER, cascade, fourth table or unrelated database is involved. `backend/schema.sql` contains the identical additive statements after the unchanged legacy definitions.

The migration executed successfully and its second execution also succeeded. Both reported the three expected schemas, legacy preservation and SELECT 1 AS ok = 1. The second preflight found all three existing foundation tables and accepted their metadata. TiDB DDL is not assumed transactionally reversible. A failing runner stops, reports acknowledged statements and the attempted table/acknowledgement status, and requires reinspection of an unconfirmed DDL attempt before retry. No partial migration remains from these successful executions.

Legacy SHOW CREATE TABLE SHA-256 values before/after both applications:

| Table | SHA-256 | Counts before/after migration |
| --- | --- | --- |
| users | d43a4d62732362441ce3df1abfca498560551fe4bda5008541025d50266ab167 | 0 / 0 |
| verification_otps | 69cd8a42d363609b0c90a265aa8657a6df13bf744a8bed466dac5c0d3162cfaa | 0 / 0 |
| auth_sessions | 87c81f797447f3e542336418281561b9e54a14a62a356b54aa36257c352d23da | 0 / 0 |

No real users existed in this verified snapshot. Nonempty ordinary-user preservation during a migration is not claimed as separately executed evidence; the DDL does not target those tables, and subsequent exact synthetic-fixture runs returned all three legacy counts/schemas to their original state.

### Verified table definitions

Every UUID column is CHAR(36), ASCII/ascii_bin, with application validation of canonical lowercase UUID v4. Timestamps/version are signed BIGINT millisecond/safe-integer values. No private messages, notes, attachments, emails, credentials or socket IDs are added.

| Table | Columns (nullable explicitly marked) | Verified keys/indexes in column order |
| --- | --- | --- |
| matches (12 columns) | id, creation_key, deployment_id, server_epoch, user_a_id, user_b_id; status VARCHAR(16); publication_state VARCHAR(16); created_at BIGINT; started_at BIGINT nullable; ended_at BIGINT nullable; end_reason VARCHAR(32) nullable | PRIMARY(id); UNIQUE uq_matches_creation(creation_key); idx_matches_recovery(deployment_id,status,server_epoch); idx_matches_user_a(deployment_id,user_a_id,ended_at); idx_matches_user_b(deployment_id,user_b_id,ended_at); idx_matches_retention(deployment_id,ended_at,id) |
| user_blocks (3 columns) | blocker_id, blocked_id; created_at BIGINT | PRIMARY(blocker_id,blocked_id); idx_blocks_reverse(blocked_id,blocker_id) |
| user_reports (12 columns) | id, match_id, reporter_id, subject_id; category VARCHAR(32); status VARCHAR(16); created_at BIGINT; reviewed_at BIGINT nullable; reviewed_by UUID nullable; resolution VARCHAR(24) nullable; review_version BIGINT NOT NULL DEFAULT 0; last_review_key UUID nullable | PRIMARY(id); UNIQUE uq_reports_reporter_match(reporter_id,match_id); UNIQUE uq_reports_review_key(last_review_key); idx_reports_quota(reporter_id,created_at); idx_reports_review(status,created_at,id); idx_reports_context(match_id,created_at); idx_reports_subject(subject_id,created_at) |

Null timestamp/metadata fields default NULL. Status/category/disposition combinations and relationships are enforced at repository boundaries, without relying on CHECK/FK enforcement.

## Implemented boundaries

- MatchmakingRepository provides scoped reads, canonical distinct pairs, fresh eligibility, stable-key PENDING creation, conditional activation, trusted publication promotion, first-writer terminal transitions, ABORTED compensation, UNCERTAIN classification, exact-key outcome reads and stale-history primitives. These are persistence operations, not an engine or an allocation/reservation registry.
- Every durable block/report/review locks the full user union in sorted order, then exact required sessions in sorted order, then resources. Actor checks include owner, revocation, DB/JWT expiry, active status, verified email, adult attestation, applicable domain, and immutable administrator membership where required. Injected actorGuard/publicationProof checks run again before COMMIT. No safety transaction locks an OTP row. Existing returning-login user locking serializes session creation with suspension; integrated Phase 1 logout/session fences remain later work.
- Block derives the counterpart from the scoped match, preserves the first timestamp, checks either direction for exclusion and caps outgoing blocks at 1,000. Reports derive their subject, accept exactly seven categories, preserve the original reporter/match receipt and serialize persistent rolling counts under the actor user lock (3/10 minutes, 10/24 hours; exact boundary expires). A duplicate still requires fresh authorization/context and consumes no new quota. Reporting creates no block, suspension or notification. suspected_underage is a private concern for human review, not proof of age or misconduct.
- Both actions require started ACTIVE/ENDED PUBLISHED context and, for ENDED, now strictly less than ended_at + 24 hours. UNPUBLISHED requires injected trusted same-epoch proof, promoted in the same transaction. ABORTED/UNCERTAIN always fail closed even when started_at is populated. Lost proof before COMMIT rolls back both promotion and safety write.
- Administrative components default-deny, list at most 25 reports and expose only the restricted projection. Legal versioned review transitions use a stable operation UUID and CAS version. Concurrent competing versions cannot overwrite each other. Suspension derives its target from the report and atomically disables only that account, revokes all its sessions and writes review metadata. Self-suspension is rejected. There is no arbitrary target field or automatic sanction from a report.
- SafetyService has injected pair/account fence and post-commit notification seams. Known rollback calls rollback; unknown/committed-but-not-notified paths retain uncertainty through the seam, without compensating deletion or false success. Foundation callbacks implement no engine, room or actual socket cleanup. The HTTP factory is standalone and unmounted.
- A confirmed rollback, acknowledged commit and unknown outcome are distinct. COMMIT response loss or an unconfirmed rollback after a dispatched write yields WRITE_OUTCOME_UNKNOWN, destroys/quarantines its connection and carries exact internal operation keys. Reconciliation takes canonical current-read locks before interpreting absence; it may preserve committed truth after actor revocation, but cannot authorize a fresh write. Superseded reviews return current restricted state without replaying an older decision. No automatic write retries or replacement creation keys are used.
- DatabaseAdmission preserves 2 authentication + 2 foreground + 2 background + 1 critical interactive + 1 critical maintenance slots, with queues 32/32/16/32 combined critical, 250ms ordinary and 1,000ms critical admission waits. Permits precede pool acquisition. Connection acquisition is bounded; late/uncertain acquisition retains ownership until actual settlement or confirmed transport disposal. Nested leases are rejected. Following the approved 24 November policy revision, SQL calls have an independent whole-call three-second cap within the remaining absolute eight-second operation parent, clipped by reservation/search expiry. Rollback/disposal may require a separate bounded cleanup attempt. The eight-second standalone HTTP context starts before authentication and returns uncertainty rather than assuming cancellation. Phase 0 direct pool callers remain unchanged, so full shared-pool isolation is not claimed. Future callers must share the admission facade.
- Retention/escalation primitives select at most 100 combined exact candidate IDs, recheck under locks, retain ended history for 30 days and only local terminal reports for 90 days from creation. OPEN/REVIEWING and linked match context remain held; escalation projections identify 7-day overdue review and the 89-day pre-90-day checkpoint. Blocks never expire. Batches use per-record transactions, not an atomic whole-batch deletion. No timer, worker, external reviewer queue or real-user retention policy is installed.

The real TiDB version rejects binary prepared LIMIT parameters with ER_WRONG_ARGUMENTS (1210, Incorrect arguments to LIMIT), for both numeric and string bound values. Read-only probes confirmed that the join without LIMIT and a fixed bounded LIMIT succeed. Paged reads therefore use mysql2 query() with the same safely escaped placeholders; other queries/writes retain execute(). Limits and filters remain strictly validated, without interpolating untrusted SQL. This is an observed compatibility fix, not an assumed engine behavior.

## Executed commands and outcomes

Commands ran from backend unless stated otherwise. Explicit flags were process-local and were not saved in .env. Live suites ran serially, after mocked tests and after previous fixture cleanup. No dependency installation or forced audit fix was used.

Exact PowerShell opt-in command forms already executed (do not rerun foundation tests while the retained manifest remains unresolved):

```powershell
$env:CHATZY_FOUNDATION_INTEGRATION='1'
npm.cmd run test:foundation:live
```

```powershell
$env:CHATZY_INTEGRATION='1'
npm.cmd run test:integration
```

| Command/check | Exit | Result |
| --- | --- | --- |
| npm.cmd run db:preflight:safety | 0 | TLS/target/legacy/pessimistic/current-read probe passed; 2 synthetic users/sessions, zero remaining |
| npm.cmd run db:migrate:safety | 0 | Three tables applied/verified; legacy hashes/counts unchanged; SELECT 1 = 1 |
| npm.cmd run db:migrate:safety (second application) | 0 | Existing metadata accepted; idempotent application passed; legacy preserved |
| node --test tests/db-admission.test.js tests/matchmaking-schema.test.js (initial) | 0 | 13 passed; later expanded schema tests are included in full suite |
| node --test tests/matchmaking-repository.test.js tests/safety-service.test.js | 0 | Initial 50 passed, 0 failed/skipped; later additions included in full suite |
| npm.cmd test (latest complete run) | 0 | 176 passed, 0 failed/skipped; original 102 plus 74 additions; original discovery glob retained; 8.67 seconds |
| CHATZY_FOUNDATION_INTEGRATION=1; npm.cmd run test:foundation:live (earlier cumulative-deadline run) | 0 | 8 passed, 0 failed/skipped, 71.88 seconds including process overhead; exact cleanup zero, 304 counted repository/fixture statements (metadata additional) |
| CHATZY_FOUNDATION_INTEGRATION=1; npm.cmd run test:foundation:live (final source) | 1 | 1 passed/2 failed (parent included), 22.32 seconds. First lifecycle subcheck passed; concurrent-report check failed with SERVICE_UNAVAILABLE; remaining five subchecks were not entered. Harness recorded uncertainty and refused cleanup, retaining its exact recovery manifest. This final gate is FAILED |
| CHATZY_INTEGRATION=1; npm.cmd run test:integration (final complete run) | 0 | 78 passed, 0 failed/skipped, 125.11 seconds. Navigation-only helper adaptation preserved all original assertions. Every exact cleanup returned zero |
| npm.cmd audit --json | 0 | 0 info/low/moderate/high/critical findings; no dependency or lockfile change |
| Protection hashes / HEAD / index checks | 0 | 43 protected files unchanged; HEAD/index unchanged; final check below |
| Secret scan / git diff --check / untracked checks | 0 | 65 tracked/untracked files scanned, 5 local private values compared in memory, zero secret findings; tracked whitespace clean; 21 untracked text files clean. Git no-index exit 1 with empty diagnostics denotes the expected new-file difference |

Earlier development failures were corrected before the final unit run: one stale-review test expected OPERATION_ID_REUSED where the superseded key correctly returns REVIEW_CONFLICT; the disabled-server test initially had a harness regex error, then Node 25's Windows libuv shutdown assertion from forced process exit, corrected by natural HTTP/server shutdown. The first foundation live run stopped on the LIMIT incompatibility, reported 2 passing/2 failing parent-inclusive tests and cleaned all exact fixtures (150 statements, legacy preserved). Subsequent foundation runs passed. None of these failed runs is counted as passing evidence.

The initial complete Phase 0 live command exited 1: 66 passed/4 failed, 70 counted because browser subtests could not be entered. Every failure was a form-entry timeout from the pre-existing frontend dialog change; all exact fixture cleanup passed. The final rerun above passed every original case. The browser compatibility change is limited to backend/tests/helpers/browser.js: it clicks the user's existing Start chatting entry control after navigation and refresh before exercising the existing authentication assertions. No assertion, timeout, expected security result or frontend file is removed or relaxed.

## Test-plan traceability and evidence boundaries

U = native unit/SQL-boundary double; L = real TiDB; G = repository/startup checks. A SQL-boundary double serializes transactions more strongly than a real engine; it is not a substitute for the actual pessimistic/current-read probe or live competing-write checks. No socket notification spy proves disconnection. The authoritative 198-case plan is preserved; the following reports foundation subchecks rather than asserting all 198 cases are complete.

| Identifier(s) | Foundation evidence/result | Later evidence still pending |
| --- | --- | --- |
| MM-DB-001 | PASS L: additive migration twice, canonical schema equality U | None for this migration execution; future release review still required |
| MM-DB-002 | PASS U/L: pre-connect target/TLS rejection, mocked metadata conflicts, actual safe target accepted | Deliberate live bad-credential/conflicting-table tests not performed against ordinary data |
| MM-DB-003 | PASS U/L: 12/3/12 columns, signed types, null/default/index/constraint guards, exact keys | None for observed development schema |
| MM-DB-004 | PASS U/L: scoped retrieval and other-scope rejection; scoped stale primitives U | Actual engine startup reconciliation (1.5/1.7) |
| MM-DB-005 | PASS U/L: canonical pair, distinctness, unique creation key, valid later new match | Engine ownership remains pending |
| MM-DB-006 | PASS U/L: instrumented user/session/resource order, real two-admin conflict and locking probe | Full engine/auth contention/deadlock integration |
| MM-DB-007 | PASS U/L: committed reply loss, exact-key current locked read; absence after definite model rollback | Full unresolved writer/engine recovery integration |
| MM-DB-008 | PASS U and earlier L uniqueness evidence; final concurrent-report L check FAILED with SERVICE_UNAVAILABLE, recovery pending | Final live rerun must pass after exact fixture recovery; socket retry gateway pending |
| MM-DB-009 | PASS U/L: concurrent directed block, duplicate timestamp and reciprocal lookup | Engine selection/exclusion integration |
| MM-DB-010 | PASS U/L: conditional activation, terminal first writer, invalid state/time rejection | Engine/room compensation integration |
| MM-DB-011 | PASS U/L: 24h boundary U, 30d exact IDs and retained context L | Operational cleanup worker and real-user policy not implemented |
| MM-DB-012 | PASS U/L: terminal 90d cleanup L, unresolved hold/7d/89d escalation U | Human review escalation integration/policy |
| MM-DB-013 | PASS L/G within observed empty baseline: exact schemas/counts and fixture zero; no ordinary record edits | Nonempty legacy migration snapshot/full safety integration not claimed |
| MM-DB-014 | PASS L: actual version, current-read exclusion and DDL compatibility | No claim for untested engines/versions |
| MM-DB-015 | PASS U/L: publication matrix, live proof, abort/uncertain denial, stale classification U | Actual local publication/crash/room checkpoints |
| MM-DB-016 | PASS U/L: canonical full actor union, no OTP locks, current row probe | Integrated returning login/logout versus suspension interleavings |
| MM-DB-017 | PASS U: eight slots, critical split/queue caps, nested/disposal/error paths, cumulative deadline | All Phase 0 callers wired and saturation/load integration |
| MM-DB-018 | PASS G: actual disabled server HTTP 200/legacy-only responses; admin 404, unauthenticated /me 401, no new-table query | Complete-system enablement remains rejected |
| MM-DB-019 | PASS U/L subchecks: unknown creation L; unknown block/report/review U; revoked actor truth and superseded version | Full gateway fences and all live unknown-safety variants |
| MM-SAFE-001, MM-SAFE-002, MM-SAFE-003 | PASS U/L: persistent directed uniqueness, restart/new-repository lookup, immutable time and either direction | Real subsequent selection/socket exclusion |
| MM-SAFE-006, MM-SAFE-007 | PASS U: known rollback versus unknown callback; no false durable success | Actual active/pending pairing cleanup and quarantine |
| MM-SAFE-008, MM-SAFE-009 | PASS U: exact deadline -1ms/at deadline for both actions; proof and disposition guards | Published engine receipt/room integration |
| MM-SAFE-010, MM-SAFE-011 | PASS U/L: stranger/other-scope rejection, derived subject, one stable duplicate receipt | Socket payload/gateway enforcement |
| MM-SAFE-012 | PASS U: rolling 3/10-minute and 10/day counts across new repositories/sessions; duplicate exempt, exact boundary | Full reconnect/socket integration/live quota matrix |
| MM-SAFE-013 | PASS U: all seven categories, invalid content rejection and 1,000-block cap | Full socket payload and frontend controls |
| MM-SAFE-014 | PASS U/L repository portion: report invokes no effects and leaves account/match active | Real socket peer-traffic inspection |
| MM-SAFE-015 | PASS U/L: empty allowlist, current admin, bounded encrypted cursor and projection; standalone HTTP U | Normal app deliberately unmounted; full admin/live gateway integration |
| MM-SAFE-016, MM-SAFE-021 | PASS U/L: legal lifecycle, version/key idempotency, concurrent review and no reopen | Complete live unknown/superseded review matrix |
| MM-SAFE-017, MM-SAFE-018 | PASS L DB suspension; U atomic failure rollback and notification seam uncertainty | Actual account-wide socket disconnection/room ending |
| MM-SAFE-019, MM-SAFE-020 | PASS U plus L committed truth after suspension: actor revocation never undoes prior truth; fresh writes denied | All live safety-commit/logout races and gateway acknowledgements |
| MM-SAFE-022 | PASS U/L subchecks: started ABORTED/UNCERTAIN U; owned aborted context L | Engine abort notification/receipt behavior |
| MM-SAFE-023 | PASS U/L: local terminal retention, held unresolved report and bounded escalation | External reviewer workflow and real-user retention approval |
| MM-RACE-014, MM-RACE-015 | PASS U/L: before/after commit failure model, wait-for-original model, actual committed-reply-loss lookup | Full engine H-allocation/quarantine/requeue behavior |
| MM-RACE-027, MM-RACE-028 | PASS U: fresh actor/admin locks, expiry/fence-before-commit rollback, legitimate issued commit retained; L admin CAS/suspension | Actual session fence gateway, logout/suspension overlap and permission epoch integration |
| MM-SEC-002..005, MM-SEC-018, MM-SEC-019 | PASS U foundation eligibility and unchanged Phase 0 checks | New protected socket events/cleanup integration; no new socket feature installed |
| MM-SEC-006, MM-SEC-007, MM-SEC-009..011 | PASS U subchecks: exact actor/request objects, scoped participation, admin target rejection, 2KiB HTTP validation | Seven future socket schemas and transport-wide validation |
| MM-SEC-021, MM-SEC-022 | PASS U/L admin privacy/auth portions, fixed safe error responses; secret scan recorded below | Full peer-event/log observation and live admin HTTP mounting |
| MM-SEC-023, MM-SEC-024 | PASS U: current transaction authorization for actor/admin, default deny, revoked/expired/ineligible rejection and local guard | Integrated gateway/policy generations and live revocation ordering |
| MM-SEC-025 | PASS U/L repository category portion: suspected_underage accepted privately with no sanction | UI and actual peer notification checks |
| MM-REG-001 | PASS: all original unit cases plus additions discovered/executed | Repeat during later implementation stages |
| MM-REG-002 | PASS baseline portion: all 78 original live/browser cases; zero required skips, original assertions preserved | Full Phase 1 socket/browser cases in later stages |
| MM-REG-004 | PASS: backend audit zero findings | Repeat before later release gates |
| MM-REG-007, MM-REG-008 | PASS static repository checks: zero exact-secret/pattern/path findings, ignored/untracked env, clean tracked/new whitespace, protected hashes/HEAD/index unchanged | Recovery below cleared the external manifest; final live validation is still failed and commit/push require separate approval |
| MM-REG-009 | PASS U/G: false default, no deployment requirement, no new schema/routes/events/recovery on startup; true rejected | Enabling full system requires later review |

MM-RACE-010/011/018/030 and MM-ROOM-011/012 have only the persistence primitives described above; their engine, room, crash and notification cases are not complete. All queue, ownership, allocation, scheduler, presence, seven-event gateway, active socket cleanup, frontend, load/performance and remaining test-plan cases are pending their approved later stages. Frontend build/full-frontend/production-frontend audits are not rerun for this backend foundation task (MM-REG-003/005/006 later stages); no claim is made about their current result.

## Isolation, preservation and final inventory

Foundation live tests use four generated .test accounts, synthetic administrator IDs, unique deployment/epoch, exact IDs and a credential-free recovery manifest written before each possible fixture write. No more than two writers run concurrently; 600 workload/800 total-statement and ten-minute workload ceilings reserve cleanup capacity. Connection authentication keys remain in process memory. No real OTP email, legitimate account, load workload or unrelated database is used. Successful runs delete only exact owned reports, blocks, scoped matches, sessions, OTP emails and users, then query each tracked identifier for exact zero and compare legacy schema hashes/counts. Unknown unresolved writes or failed cleanup retain the manifest and stop further runs. No wildcard deletion or unscoped recovery is performed. All earlier foundation runs and both Phase 0 runs completed exact-zero cleanup; the final foundation run did not clean or claim zero.

### Historical stop and recovery boundary

This subsection records the original implementation stop. The authorized recovery section below supersedes its retained-manifest and unverified-cleanup status; the failed live-test result remains unchanged.

The final run failed on the second concurrent-report operation with SERVICE_UNAVAILABLE while the cumulative three-second transaction budget was enforced. The harness observed a connection/SQL deadline or transaction-settlement error and conservatively recorded unresolved state; the sanitized repository error does not identify the precise driver-level cause. Do not infer a failed write rolled back or erase evidence from the passing earlier run. The final test failure is unresolved and no budget was increased to make it pass.

Retained credential-free manifest:

```text
C:\Users\RITESH~1\AppData\Local\Temp\chatzy-foundation-fixtures-d285857b-1cff-4e05-a31e-7904bf8b6d3c.json
```

It records planned ownership of four synthetic users, four sessions, one scoped match and two preallocated report IDs; no blocks or reviews. These are planned identifiers, not verified remaining-row counts. Actual committed/remaining rows were deliberately not queried after the stop. Do not remove the manifest until fenced exact-key reconciliation and relationship-ordered exact-fixture cleanup are confirmed zero.

The user's Section 14 requires: "If an uncertain write or failed cleanup remains, retain the recovery manifest, stop and report the blocker." Accordingly, no further TiDB operation, automatic recovery, live rerun or migration was attempted after this failure. A subsequent authorized recovery must verify the same chatzy/TLS target, acquire canonical owned user/session/resource fences, inspect the exact creation/report keys, settle unknown outcomes, then remove only those exact owned reports, scoped match, sessions, OTP emails and users in relationship order. Confirm exact zero and legacy preservation before removing this one manifest. Then investigate the concurrent-report test's contention/deadline behavior and rerun the required final checks within the approved limits. No wildcard/domain-wide cleanup, replacement keys or silent deadline increase is authorized here.

Starting inventory: two modified tracked frontend files and four untracked files (three approved specifications and the home image), empty index, main at e7c1f5a082460d41ca8b56e602a159f91bd88856. These six pre-existing changes remain untouched. The checkpoint also protects real environment files, both lockfiles, favicon and all original source/tests except the explicitly listed additions/changes.

Step 1.2 modified tracked files (6):

```text
README.md
backend/.env.example
backend/package.json
backend/schema.sql
backend/src/config.js
backend/tests/helpers/browser.js
```

Step 1.2 new files (18):

```text
backend/migrations/002_matchmaking_safety.sql
backend/scripts/migrate-matchmaking-safety.js
backend/src/db-admission.js
backend/src/matchmaking/database-preflight.js
backend/src/matchmaking/repository.js
backend/src/matchmaking/schema.js
backend/src/matchmaking/validation.js
backend/src/safety/routes.js
backend/src/safety/service.js
backend/tests/db-admission.test.js
backend/tests/foundation-config.test.js
backend/tests/foundation-live/foundation.test.js
backend/tests/helpers/foundation-live.js
backend/tests/helpers/foundation-store.js
backend/tests/matchmaking-repository.test.js
backend/tests/matchmaking-schema.test.js
backend/tests/safety-service.test.js
docs/phase1-step1.2-validation.md
```

No real .env, lockfile, auth/server/socket implementation, approved specification or frontend source/asset is part of the Step 1.2 edit inventory. No file is staged, committed or pushed; no GitHub issue is modified. No deployment or Step 1.3 work is authorized by this report. Matchmaking remains disabled. The 24-file implementation is available for independent review **with the explicit live/recovery blocker above**, and is not ready for an unconditional Step 1.2 completion approval.

Final local-only checks exited 0: 65 tracked/untracked files scanned, five existing local private values compared only in memory, zero credential/token/private-key or sensitive artifact-path findings; both real .env files ignored/untracked; 21 untracked text files and tracked diff whitespace clean. Both dependency lockfiles and original package dependency entries are unchanged. Original unit/live discovery commands are unchanged; the only original test/helper file changed is the documented browser navigation helper. The legacy canonical SQL prefix is unchanged. All 43 protected files match the starting checkpoint, including the three approved specifications, frontend edits/image, favicon and real environment files.

The original implementation ended on main at unchanged e7c1f5a082460d41ca8b56e602a159f91bd88856. Its index hash was unchanged and staged inventory empty. Working tree: eight modified tracked files and 22 untracked files, 30 total; six were preserved pre-existing changes and 24 belonged to Step 1.2. At that stop, one external recovery manifest remained and no temporary authentication-browser profiles remained. No further database operation occurred in the original implementation turn. The separately authorized recovery below establishes the subsequent database state.

## Authorized recovery and read-only failure investigation

The user's subsequent recovery request explicitly authorized exact reconciliation/cleanup followed by read-only diagnosis, prohibited another live run or implementation of fixes, and allowed changes only to this report. All working-tree files and both real environment files were hashed again before recovery. The three approved specifications matched the original checkpoint; their existing contracts, particularly architecture F.2/K.1, socket-contract safety-report idempotency and test-plan C.1/MM-DB-008, were retained. Application source, migration, test expectations, dependencies and environment files were not changed.

### Manifest, target and writer quiescence

- The exact original manifest path above was a regular, non-symlink file in the resolved OS temporary directory. Its SHA-256 was `1911d60ed7bc547b451b8d0f281bfcffb1c1a588b1cbc3ac22ae0c35fc47f435`; bytes were rechecked before inspection, cleanup and removal.
- Its exact object/entry schemas, canonical UUID v4 identifiers, unique account/session/report IDs, filename/run ID, reserved foundation-<run>.test domain, generated student0..student3 emails, deployment ID, canonical participant pair, session ownership and reporter/match relationships passed validation. Four exact OTP email keys were available for inspection; the foundation run had not scheduled OTP writes. Blocks and review-operation arrays were empty.
- Elevated read-only OS process inspection found zero Node processes, including zero failed foundation test workers. The original test command had exited and no asynchronous test worker could dispatch another write. No process was killed or started to run an application/test suite during recovery.
- The configured database and actual selected database were both chatzy. Actual server version remained `8.0.11-TiDB-v8.5.3-serverless`, with pessimistic mode. Both inspection and cleanup used TLS 1.3 with certificate/hostname validation and an encrypted, authorized stream. No unrelated database was accessed.
- No migration/preflight fixture probe was run. An optional recovery-only session lock-wait setting returned ER_UNKNOWN_SYSTEM_VARIABLE before any fixture mutation; rollback was acknowledged and the manifest retained. That unsupported optional setting was removed from the temporary recovery script, which then used the verified existing pessimistic mode and bounded 15-second recovery queries. This is not evidence about the original test's error, and no application timeout or database schema/configuration was changed.

### Locked reconciliation and exact cleanup

Inspection acquired all four owned user rows in canonical order, then all four exact sessions in canonical order, then the exact creation/match and report keys with current FOR UPDATE reads. It validated actual row identities, generated display names/domain/email relationships, eligibility fields, session timestamp/owner relationships, canonical match participants/deployment, publication/status and report category/review metadata. Queries also checked for unmanifested sessions, reports, blocks or matches referencing those users/scope and for email ownership collisions. None were found.

These fences were obtained after writer quiescence, so the absent second report ID was not an ordinary unfenced read while an earlier writer might still commit. Inspection made no data changes and ended with acknowledged ROLLBACK. Cleanup reacquired the same canonical fences, repeated every ownership check and compared full owned-row fingerprints with the inspection before dispatching any DELETE. No new report ID, creation key, replacement write, compensation or terminal-state change was issued.

| Operation / stable key | Verified durable outcome before cleanup |
| --- | --- |
| Four user inserts and four exact user/session pairs | All eight setup records committed; identities and relationships matched the manifest |
| Match ID plus unique creation_key and deployment/pair | Committed ACTIVE/PUBLISHED; started_at present, ended_at/end_reason still NULL; original lifecycle outcomes preserved until explicit fixture deletion |
| Report request 1: manifest report ID slot 1 plus unique reporter/match | Exactly one committed OPEN report with original spam category and review_version 0 |
| Report request 2: manifest report ID slot 2 plus the same unique reporter/match | No distinct committed report for slot 2 after fenced current reads; slot 1 remained the original receipt. No pending writer remained. A historical read-only duplicate COMMIT versus ROLLBACK cannot be reconstructed from row state and was not guessed; its durable mutation outcome is definitively none |
| Blocks, OTPs, reviews, terminal match writes | No such records/effects; later subchecks had not run |

The cleanup removed only verified manifest-owned records, in reports → blocks → matches → sessions → OTPs → users order. No block DELETE was needed because both the manifest and current related-block query were empty. All actual DELETE statements had exact IDs/email keys and appropriate match deployment/creation/pair, reporter/subject or user email/domain relationship predicates. The ten removed records were committed in one pessimistic transaction, with COMMIT acknowledged.

| Table | Actual identified records | Deleted | Post-commit remaining owned records |
| --- | ---: | ---: | ---: |
| user_reports | 1 | 1 | 0 |
| user_blocks | 0 | 0 | 0 |
| matches | 1 | 1 | 0 |
| auth_sessions | 4 | 4 | 0 |
| verification_otps | 0 | 0 | 0 |
| users | 4 | 4 | 0 |

Post-commit queries verified every planned report ID, match ID/creation key, session ID, user ID/email and exact OTP email key, including the never-persisted second report ID. Related-session/block checks were zero. Before/after fingerprints of all six table definitions and every nonowned row matched. There were zero nonowned rows in each table at recovery inspection; no claim is made about testing concurrent preservation of real-user traffic. All three authentication table DDL hashes still matched the earlier report, and the three new tables remained present and unchanged. The original manifest was removed only after acknowledged cleanup COMMIT, exact-zero verification, matching unrelated-data/schema fingerprints and a final manifest-byte hash check.

Credential-free aggregate evidence and temporary recovery/diagnostic scripts remain outside the repository in the OS temporary directory `chatzy-recovery-RyGn80`. They are excluded from Git and contain no credentials, tokens, OTP values or real student data. Evidence fingerprints:

| Evidence | SHA-256 |
| --- | --- |
| scope.json: fenced read-only inspection | caa494b56492f37456d8f61bb4d417cb6968e2bb83514ea4ab013145a04b3877 |
| result.json: acknowledged cleanup/zero/preservation result | 4f1288cf385404c041a76b3a6ee5be9e21bd613e533075fe7f35cc9c3d29c19e |

### Failure sequence and verified diagnosis

Failing subcheck: **MM-DB-008/SAFE-010/011 concurrent real report uniqueness, original category and no sanction**, in backend/tests/foundation-live/foundation.test.js:25. The first lifecycle subcheck had completed. Line 26 starts two report calls using Promise.all, the same actor/session/match and different categories (spam then other). The helper preallocates/manifests a distinct report ID for each call. Each call reads scoped context, obtains a foreground lease/connection, begins a pessimistic transaction, locks the same user pair and actor session, locks the match, checks the unique reporter/match row, then returns an authorized duplicate or checks quotas and inserts. The first request committed; the recorded error arose from Promise.all index 1, the second call. It returned SERVICE_UNAVAILABLE; cleanup subsequently observed its shared unresolved flag and retained the manifest.

The normal repository path serializes both requests on existing user locks before inspecting the unique reporter/match key or quotas. The recovered table contained one original row, not two, and both the declared unique constraint and schema metadata were intact. No persisted uniqueness/quota/identity violation was observed. This does not prove which SQL statement or driver condition failed historically.

Eight isolated deterministic diagnostic tests used the existing repository/SQL double and installed mysql2 3.24.6 code. They made **no database connections**, changed no repository file, and ran only after successful recovery:

| Check | Verified result |
| --- | --- |
| D1 installed driver timeout method | Query inactivity timeout reports PROTOCOL_SEQUENCE_TIMEOUT; its callback itself does not cancel the server query or destroy the connection |
| D2 settled original then duplicate | Original receipt/category preserved, one row, no duplicate INSERT or quota consumption |
| D3 injected pre-DML driver timeout + acknowledged rollback | Actual repository returns SERVICE_UNAVAILABLE, releases the mock lease, no DML occurs, but the helper's copied uncertainty rule stays true |
| D4 unique-key/deadlock mapping | With acknowledged rollback, ER_DUP_ENTRY maps to OPERATION_ID_REUSED; ER_LOCK_DEADLOCK maps to SERVICE_UNAVAILABLE; neither alone sets the helper uncertainty flag |
| D5 pre-DML failure + failed rollback | Also produces SERVICE_UNAVAILABLE and sticky helper uncertainty, with no newly committed mutation. This is a second distinct path compatible with the retained historical evidence |
| D6 application deadline before SQL dispatch | Preserves DB_OPERATION_TIMEOUT rather than the recorded SERVICE_UNAVAILABLE, and does not itself set the helper's driver-error flag |
| D7 write dispatched and COMMIT reply lost | Produces WRITE_OUTCOME_UNKNOWN, unlike the recorded error; no false acknowledged rollback |
| D8 failed Promise.all with peer still pending | The rejection does not wait for the peer; teardown can begin before the peer settles. Awaiting allSettled drains it |

The diagnostic wrappers reproduce the relevant helper rules for classification; they are controlled models, not a reconstruction of the unrecorded original database/driver event. D1 also inspected/invoked the installed driver's actual timeout method without a connection. Existing tests, assertions and timeouts were not edited.

**Root-cause limit:** The original failing run retained neither the original bounded driver code nor operation phase/statement label, elapsed/lock-wait timing, write-dispatch state or rollback acknowledgement. MatchmakingRepository.transaction maps many distinct driver errors to the same SERVICE_UNAVAILABLE; the helper keeps only one run-wide unresolved Boolean. The error stack and duration cannot distinguish timeout, connection/protocol failure, or a failure followed by an unacknowledged rollback. Therefore the precise original trigger remains **undetermined**, not proven to be a TiDB deadlock, a three-second budget expiry, an admission timeout or a unique-constraint conflict. It was not an observed successful authentication/eligibility bypass or duplicate persisted report.

Confirmed implementation findings, independent of that missing historical trigger:

1. **Harness settlement tracking is too broad:** backend/tests/helpers/foundation-live.js:37/43 sets a sticky flag on a driver-classified error, including reads. It has no per-operation known-rollback callback to clear that operation's uncertainty; cleanup at line 84 can therefore claim an unresolved write after a known rollback/no dispatched DML (D3). Conservatively stopping was safe; the flag is not proof an actual write remained unknown.
2. **Harness does not explicitly drain both report calls:** Promise.all at foundation.test.js:26 can reject while its peer is running, and the finally cleanup may call rawPool.end without first awaiting all operation settlement (D8). This is a teardown race risk; it is not proven to have caused the initial second-request error. No peer is still running now.
3. **Original error observability was insufficient:** the repository safely hides raw SQL/credentials from callers, but the harness did not retain an allowlisted diagnostic code/phase/outcome. The data needed to attribute the original failure cannot be recovered from the remaining row.
4. **Deadline/lock contention is permitted to fail closed:** two foreground slots can run competing transactions; the second consumes its three-second transaction budget while waiting for canonical row locks. Reserved slots do not remove row contention. That is a viable failure mechanism, not a measured historical cause. No automatic transaction retry exists; changing that policy or the deadline without evidence is not justified.

Classification requested by the recovery task: a legitimate fail-closed database error is compatible with the evidence; an incorrectly classified recoverable conflict or application connection defect is not established; the two harness weaknesses and missing diagnostics are confirmed; the original database/driver trigger remains undetermined. A pure ER_DUP_ENTRY with acknowledged rollback or a direct application DB_OPERATION_TIMEOUT would have a different code, so neither alone explains the recorded pair of SERVICE_UNAVAILABLE and retained uncertainty.

### Recommended minimal follow-up; no fix implemented

First add credential-free, per-operation diagnostics at the repository/harness seam: fixed operation label, allowlisted driver error code, transaction phase, remaining/elapsed budget, DML/COMMIT dispatched flags, rollback acknowledgement and release/destruction outcome. Keep SQL text/parameters, actor/session IDs, JWTs, emails and secrets out of diagnostic output. The public safe error contract can remain unchanged.

Then replace the harness's run-wide sticky flag with per-operation settlement state and explicitly drain both concurrent promises before pool teardown. Clear only a specific operation after confirmed rollback/no future writer or canonical stable-key reconciliation; never globally clear another operation's unknown write. Preserve original report IDs, reporter/match idempotency, fresh authorization, quotas, canonical locks, three-second budgets and all existing expected security outcomes. Do not add blind retries or increase deadlines to obtain a pass. Instrumentation should establish the actual next failure condition before selecting any application/database corrective change.

No application source, migration, schema, safety policy, authentication behavior or test expectation was modified. No proposed fix was implemented. No live integration/load test, probe fixture, build, audit, server, deployment, GitHub change, commit or push was run in this recovery task.

### Recovery execution and resume status

Commands ran from backend. Temporary files were outside the repository; config credentials remained local and private.

| Command/check | Exit | Result |
| --- | --- | --- |
| Read-only OS process inspection (elevated after sandbox denial) | 0 | Zero Node/foundation workers; only counts/PIDs inspected, no command lines printed |
| Temporary recovery.mjs --inspect, first attempt | 1 | Optional session variable unsupported; no fixture mutation, rollback acknowledged, manifest retained |
| Temporary recovery.mjs --inspect, corrected recovery script | 0 | TLS/target/schema/ownership/current locks passed; exact stable-key outcomes and unrelated fingerprints captured; read-only transaction rolled back |
| Temporary recovery.mjs --cleanup | 0 | Repeated locked checks; ten exact records removed; COMMIT acknowledged; all six tables' owned identifiers zero; unrelated fingerprints/schema unchanged; manifest safely removed |
| node --test <OS-temp>/chatzy-recovery-RyGn80/diagnosis.test.mjs | 0 | 8 passed, 0 failed/skipped, 231ms; no database access; not added to the 176-test project suite |
| Final preservation/Git/secret/whitespace checks | 0 | Only this report changed; 66 other protected files unchanged; inventory/main/HEAD/index unchanged; no staged files; 65 tracked/untracked files scanned against 5 private values without findings; tracked/report whitespace clean; real env ignored/untracked; zero retained fixture manifests |

**Resume decision:** The database recovery blocker is cleared and the dedicated development database is clean of this run's fixtures. It is safe to resume Step 1.2 investigation/unit/review work from a database-state perspective. Unchanged live validation is still failed; the recommended diagnostics/harness follow-up needs separate authorization and implementation before treating another run as a meaningful completion gate. No live rerun is authorized or performed by this recovery report. Step 1.2 remains incomplete and Step 1.3 has not begun.

Final repository status remains the original recovery-start inventory: main at e7c1f5a082460d41ca8b56e602a159f91bd88856, eight modified tracked files and 22 untracked files (30 existing changes), empty/unchanged index. In this recovery task only docs/phase1-step1.2-validation.md changed. All application/test source, migrations, approved specifications, frontend work/assets, favicon, real .env files and lockfiles match the recovery-start hashes. Nothing was staged, committed, pushed or deployed.

## Concurrent reporting harness correction — 2026-11-22

The subsequent correction request authorized test-only settlement/diagnostic changes and an offline-first, targeted live rerun. Remaining Step 1.2 live/regression gates were explicitly conditional on that targeted test passing with confirmed cleanup. No production defect was established or production fix authorized by the current evidence. The production repository/safety/authentication/configuration/migration files are byte-identical to the correction-start checkpoint.

### Exact correction inventory

Six project files changed in this correction task:

| File | Change |
| --- | --- |
| backend/tests/helpers/foundation-tracker.js (new) | Test-only per-request/lease tracking, safe driver diagnostics, worker/acquisition draining, exact-operation reconciliation state and concurrent outcome orchestration |
| backend/tests/helpers/foundation-live.js | Observe repository and fixture operations; persist version-2 ownership/settlement manifests; drain workers before reconciliation/cleanup; preserve unknown outcomes; fingerprint all six tables before/after; retain safe aggregate evidence outside Git |
| backend/tests/foundation-live/foundation.test.js | Replace fail-fast report/block orchestration with peer-draining concurrent orchestration; replace shared uncertainty reset with exact creation-key reconciliation. Original success/uniqueness/privacy/security assertions unchanged |
| backend/tests/foundation-live/concurrent-reporting.test.js (new) | Run only MM-DB-008/MM-SAFE-010/MM-SAFE-011 setup/reporting/cleanup, retaining the requirement for both successful calls and one original receipt |
| backend/tests/foundation-tracker.test.js (new) | Fifteen focused offline regression cases covering success/failure/late settlement/manifest/diagnostic semantics |
| docs/phase1-step1.2-validation.md | Current evidence and remaining live deadline blocker |

The 30-file pre-existing working-tree inventory was recorded before editing, including hashes of both real .env files, all production files, frontend edits/image/favicon, lockfiles and approved specifications. No existing change was discarded. No dependency, package script, environment template, frontend or approved specification was edited in this task.

### Corrected lifecycle, outcome and diagnostic handling

Every DB-capable repository request and fixture SQL operation is registered before it runs. Worker completion, pending connection acquisition, each connection lease, SQL/transaction phase, write/COMMIT dispatch, acknowledged rollback and release/destruction are tracked separately. A timeout alone establishes no rollback. A lease's acknowledged rollback settles only that lease; it cannot clear another operation's lost COMMIT or unknown outcome. Confirmed COMMIT remains confirmed even if local release subsequently needs destruction.

States distinguish NOT_DISPATCHED, pending worker/acquisition, COMMITTED, ROLLED_BACK, COMMIT_RESPONSE_LOST, UNKNOWN and exact-operation RECONCILED_PRESENT/ABSENT/NO_MUTATION/SUPERSEDED. Concurrent requests have separate labels and preallocated report IDs; the unique reporter/match key is also preserved for reconciliation. A confirmed existing report with a different preallocated ID represents the original receipt, not proof that a second INSERT committed.

The concurrent runner waits on all started request promises, retains each request's outcome in the tracker and only then returns/throws. The fixture cleanup gate additionally checks pending acquisitions and safe lease disposition, closes admission to new ordinary work and refuses destructive cleanup while a worker/lease remains unresolved. A bounded drain timeout retains the manifest and does not start cleanup. Merely reaching Promise.allSettled is not treated as proof that a remote write rolled back.

Known unknown-write keys use the existing canonical current-read creation/safety reconciliation primitives after worker drain. Only the matching settled, safely released operation can be marked reconciled; an active writer cannot be cleared. Unsupported or still-uncertain outcomes retain their manifest and stop cleanup. No blind transaction retry or replacement key is used. The version-2 recovery manifest persists planned identifiers and per-operation state as events occur; diagnostic/public evidence omits private keys and identities. Application runtime behavior is unchanged.

Sanitized diagnostics retain fixed logical operation labels, transaction/statement phase, worker/request outcome, COMMIT/write dispatch, rollback acknowledgement, final settlement and lease disposition. Driver failures additionally retain an allowlisted code, validated SQLSTATE/numeric errno when present, timeout/connection/conflict class and elapsed time. Messages, SQL text, parameters, credentials, JWT/cookie/OTP values, emails and arbitrary account/session identifiers are not logged. Unknown driver or public-error labels are reduced to fixed safe values. Internal unknown-write descriptors remain nonenumerable on test exceptions and are available only to the synthetic recovery path. No production privacy protection was weakened.

### Offline gate: PASS

The 15 new focused tests cover two concurrent same-reporter/match requests; one committed insert plus authorized duplicate; persistent quota counted once; never-dispatched work; confirmed COMMIT/rollback; driver timeout followed by acknowledged rollback; lost COMMIT before/after server commit; failed rollback; independent operation uncertainty; fenced present/absent reconciliation; rejecting attempts to clear running writers; delayed peer settlement after concurrent rejection; late acquisition/disposal; manifest retention/removal readiness; safe diagnostics; closed admission/maintenance; autocommit response loss; and release failure followed by successful destruction.

Commands from backend:

| Command | Exit | Result |
| --- | --- | --- |
| node --test tests/foundation-tracker.test.js (initial focused version) | 0 | 13 passed, 0 failed/skipped, 272.87ms |
| npm.cmd test (intermediate) | 0 | 189 passed, 0 failed/skipped; before the final two additional focused cases |
| npm.cmd test (final offline gate) | 0 | **191 passed, 0 failed/skipped**, 10.64 seconds. Original 176 plus 15 new cases; original discovery unchanged |

The complete offline run includes existing repository/safety, quotas, authentication and Socket.IO baseline unit tests, plus the actual isolated disabled-mode startup/schema-independence HTTP check. It is not evidence of any future matchmaking engine/event/room/frontend integration.

### Targeted live gate: FAIL, with definitive settlement and cleanup

After the offline gate passed, a local scan confirmed zero recovery manifests. Only this command was run with a process-local opt-in:

```powershell
$env:CHATZY_FOUNDATION_INTEGRATION='1'
node --test --test-concurrency=1 tests/foundation-live/concurrent-reporting.test.js
```

Actual result: **exit 1; 0 passed, 1 failed, 0 skipped; 50.34 seconds**, including preflight, fixture setup, failed concurrent check and verified cleanup. No full foundation/live/browser suite, stress workload or higher cloud concurrency followed it.

The target/engine/pessimistic/schema guards passed against chatzy; TLS 1.3 used certificate and hostname verification. All six table fingerprints were captured read-only before writes. A fresh reserved .test scope registered four synthetic accounts/sessions, one match/creation key and both report IDs before writes. PENDING creation, activation and trusted publication completed. Only two report workers were started concurrently, using the same actor/session/match with spam then other category. Production transactions retained the same three-second budget.

| Safe request label | Request outcome | Durable transaction state | Write dispatched | COMMIT issued | Rollback acknowledged | Lease |
| --- | --- | --- | --- | --- | --- | --- |
| report-14 (first call) | FULFILLED | COMMITTED | yes | yes | no | RELEASED safely |
| report-15 (second call) | REJECTED: DB_OPERATION_TIMEOUT (HTTP-style status 503) | ROLLED_BACK | **no** | **no** | **yes** | RELEASED safely |

Each request's initial scoped read also completed and released its lease. There were no pending acquisitions. The rejected request had **no driver error event**: no driver code, SQLSTATE or numeric errno was available or invented. The exception was the repository's explicit remaining-budget guard, whose DB_OPERATION_TIMEOUT code proves its cumulative three-second deadline had expired before another SQL dispatch. The failed transaction then received an acknowledged ROLLBACK. This rerun did not produce the original SERVICE_UNAVAILABLE/driver-uncertainty symptom.

The confirmed write outcome is one committed report INSERT and no second dispatched mutation. An authorized successful duplicate receipt was **not** obtained in this live run. The intended post-response SELECT/count/duplicate assertions were not reached because the strict concurrent helper correctly threw after draining both outcomes. They were not relaxed to accept a 503. One durable report is supported by the acknowledged insert path and second transaction's no-write rollback, not claimed as a separately completed pre-cleanup COUNT assertion.

The corrected harness accounted for all **45** recorded operations, all workers/acquisitions settled and all leases safely released. There were **zero unknown leases**, so no speculative reconciliation or replacement report was necessary. Cleanup only began after these checks passed. It used the exact manifest-owned report, block, match, session, OTP and user predicates in relationship order, then verified every planned identity/key, including the never-inserted second report ID, was absent. All six table counts returned to zero, every table-definition and full row-set fingerprint matched the pre-fixture snapshot, and the manifest was safely removed. Instrumented fixture/repository SQL count: 81, with read-only metadata/fingerprint queries additional. No nonfixture row was present in this snapshot; nonempty real-user traffic preservation is not claimed.

Credential-free detailed evidence is outside the repository:

```text
C:\Users\RITESH~1\AppData\Local\Temp\chatzy-foundation-evidence-eb0911fc-930e-4f6f-a9dc-e12dbdc96955.json
SHA-256 cd84d023bf0492f087813ae2ed4a8cbe7379db7bf285b05fcd0ec1306c38fddb
```

It contains sanitized operation/lease diagnostics and before/after aggregate table fingerprints, not manifest identities or secrets. There is no retained recovery manifest or remaining unknown write from this targeted run.

### Current cause, gated work and review decision

The new failure is conclusively an **application transaction-budget expiry with a known rollback**. The guard is the existing approved fail-closed behavior; this evidence does not establish a production correctness/security defect. The ledger does not separately time every successful query/lock wait, so it does not establish how much of the budget was spent on row contention versus driver/network/database work. It must not be presented as retrospective proof of the original 2026-11-21 driver's cause.

The two confirmed harness defects are fixed and offline-validated. The targeted live failure also exercised the corrected failure path: the committed peer was accounted for, the rejected transaction's definitive rollback did not remain falsely uncertain, and cleanup completed safely. The outstanding functional gate is still both successful concurrent requests returning the one original receipt within the approved production budget.

Per Section H of the correction request, the remaining regression phase was **not entered** because the targeted live gate failed. The remaining opt-in full foundation suite, Phase 0 live/browser suite and backend dependency audit were not rerun on 2026-11-22. Their earlier results above remain historical only. The 191-test offline result and its disabled-mode check are current evidence; they do not substitute for the withheld live gates. Local preservation/secret/whitespace checks are still performed to validate the authorized patch safely.

No budget, safety policy, uniqueness constraint, fresh authorization, quota, production transaction/retry behavior or successful-duplicate assertion was changed. No production patch was implemented. A separate approved follow-up can add per-statement duration evidence in the test observer to locate the budget cost, then review a measured correction that preserves canonical/current-read authorization and the approved deadline. The current evidence does not justify guessing a specific production fix or marking the failed live gate passed.

**Review status:** The test-only harness patch is available for independent review with its confirmed live deadline blocker. Step 1.2 is **not ready for unconditional completion approval**. Matchmaking remains disabled; Step 1.3 has not begun. No stage, commit, push, deployment or GitHub issue change occurred.

Final local correction checks exited 0. All 64 protected correction-start files matched their hashes; the only three changed existing files and three added files are the six-file inventory above. Five changed/new JavaScript files passed node --check. The scan covered 68 tracked/untracked files and the sanitized external evidence, comparing five existing private environment values only in memory, with zero privacy findings. Tracked git diff --check and all 24 untracked text-file whitespace checks passed. Both real .env files remain ignored/untracked; production source, migrations, frontend edits/assets/favicon, lockfiles and approved specifications are unchanged.

Ending Git state: main, HEAD still e7c1f5a082460d41ca8b56e602a159f91bd88856, original index hash unchanged and no staged files. Working tree has eight modified tracked files and 25 untracked files, 33 total: the original 30 entries plus the three new test/helper files. Zero recovery manifests remain. No commit, push, deployment, issue modification or Step 1.3 work occurred. Static checks do not override the failed targeted live gate or authorize the withheld full live/audit phase.

## Read-only concurrent transaction-timeout diagnosis — 2026-11-22

This subsequent task permitted source/evidence inspection and deterministic offline tests only. No connection to TiDB, EXPLAIN, health request, live test, DDL, mutation, timing-budget change or implementation fix was performed. Only this report was edited in the repository. Temporary model/tests/evidence are outside the repository. The seven diagnostic cases are separate from the 191 project unit tests and the authoritative 198-case plan; they do not complete any pending live/integration gate.

### Investigated paths and functions

| Path / location | Functions or evidence investigated |
| --- | --- |
| backend/src/matchmaking/repository.js:225 | report: scoped pre-read, actor union, locked current authorization/context, existing report, persistent quota, INSERT, duplicate receipt |
| backend/src/matchmaking/repository.js:24 | transaction, remaining, tx.q/tx.write, pre-COMMIT checks, commit/rollback/unknown classification |
| backend/src/matchmaking/repository.js:65 | lockUsers, lockSessions, authorize, lockActors; canonical union and current eligibility |
| backend/src/matchmaking/repository.js:97 | getMatch, lockedMatch, ensureContext, eligibleContext, promoteProof |
| backend/src/db-admission.js:24 and :50 | acquire/run, lane capacity/wait timer, physical acquisition timer, ownership, release/destruction |
| backend/tests/helpers/foundation-tracker.js:39–88 | changed, run, wrapPool/perform/close: request timestamps held in memory, safe diagnostics, synchronous persistence hooks and lease tracking |
| backend/tests/helpers/foundation-tracker.js:114–124 | diagnostics/manifestOperations omit normal phase timestamps; settledConcurrent drains individual outcomes |
| backend/tests/helpers/foundation-live.js:42–58 and :108 | save/persist, query budget, disabled fault-injection hook, cleanup/reconciliation/zero/preservation checks |
| backend/tests/foundation-live/concurrent-reporting.test.js:6–21 | synthetic setup, PUBLISHED marker, two concurrent report calls, strict original-receipt assertions and finally cleanup |
| backend/migrations/002_matchmaking_safety.sql; backend/schema.sql | declared PKs, reporter/match uniqueness, quota index, canonical legacy definitions; no changes |
| backend/node_modules/mysql2/lib/commands/{prepare,execute,query,command}.js | installed driver preparation/cache, command timeout start/clear/error behavior; read only |
| backend/node_modules/mysql2/lib/base/connection.js:869–885 | queued prepare/execute protocol flow |
| docs/phase1-architecture.md F.2/K.1/L; docs/phase1-socket-contract.md safety:report; docs/phase1-test-plan.md C.1/MM-DB-008/MM-SAFE-010/011/MM-SEC-023 | approved budgets, canonical current authorization, duplicate/quota semantics and foundation evidence boundaries |

The authoritative documents were revisited with the existing complete specification context; their bytes are preserved. Source line references describe the current unchanged implementation, not a patched design.

### Historical timeline: confirmed states and source-required sequencing

The saved `chatzy-foundation-evidence-eb0911fc-930e-4f6f-a9dc-e12dbdc96955.json` hash still matches `cd84d023bf0492f087813ae2ed4a8cbe7379db7bf285b05fcd0ec1306c38fddb`. It contains final lease states and errors, but **no persisted request startedAt, normal query-start/end events, logical-admission timestamps, physical acquisition durations or successful-query elapsed times**. startedAt exists only in the tracker's in-memory record; elapsedMs is emitted for driver errors, and both report leases had empty error arrays. The 50.34-second command duration includes preflight/setup/cleanup and cannot be apportioned to the two transactions.

Let U_min/U_max be the two match participants in canonical UUID order, R the reporter (either participant), and S_R its exact session. Actual private IDs are unnecessary for this analysis and are not printed. A/B below are the saved report-14/report-15 request labels, not proof of database lock-acquisition order.

| Milestone | Request A / report-14 | Request B / report-15 | Timing confidence |
| --- | --- | --- | --- |
| Request registration/start | Registered first; FULFILLED eventually | Registered second; REJECTED eventually | Counter order confirmed; actual start timestamps missing |
| Initial database admission/connection | Scoped getMatch read obtained and released its own lease | Same | Completed READ leases confirmed; admission/connection wait times missing |
| Initial scoped match read | Obtained participant/scope context outside the write transaction | Same | Completed; read time missing |
| Transaction admission requested | Foreground admission then physical connection acquisition | Same | Required source order; grant times missing |
| Transaction lease granted / budget start | Local deadline starts after granted physical connection | Independent local deadline starts after its granted connection | Source-confirmed placement; numerical start values not saved |
| BEGIN | Issued and proceeded without a recorded driver error | Issued and proceeded without a recorded driver error | beginIssued confirmed; BEGIN duration missing |
| First locking query | Must acquire U_min before U_max | Same required order, if budget reaches that dispatch | A completion inferred from successful path; B's last completed locking query not retained |
| User locks | U_min then U_max, including R | Same full union required; actual completion not recorded | Source order definite; R may be either position |
| Session lock / authorization | S_R locked; current owner/revocation/expiry/account/domain checks passed | Required before duplicate result, but completion unknown | A successful path proves completion; B may expire earlier |
| Match/current context | Match locked; publication/participation/window checked | Required if work reaches it; completion unknown | Source-required sequence, no timestamps |
| Existing report lookup | No existing row on its insert path | May not reach it, may see no row before rollback, or may obtain the existing receipt | B's row count/branch absent from evidence |
| Persistent quota | One combined recent/daily count on creator path | Not needed if existing row found; otherwise may or may not reach it | A path requires it; B's query history missing |
| INSERT | Dispatched and ultimately committed | No write dispatched | Flags confirmed; INSERT timestamps not saved |
| Final auth/fence checks | Passed before COMMIT | May pass on a read-only duplicate before final remaining-budget check | B's completion unknown |
| COMMIT | Issued and acknowledged | Not issued | Flags confirmed; absolute/relative timestamps missing |
| Timeout/rollback | No failure | DB_OPERATION_TIMEOUT; ROLLBACK issued and acknowledged | Type and known rollback confirmed; exact guard call unknown |
| Release/worker settlement | Safely RELEASED; worker settled | Safely RELEASED; worker settled | Confirmed final states; release timing missing |

Both worker completions were drained before cleanup; no unknown outcome remained. Registration order does **not** prove A acquired the first row lock first, nor that A's COMMIT preceded B's ROLLBACK. B could have acquired locks, timed out and released them before A's successful insert; the opposite serialization is also compatible with the saved final states. Historical row-lock wait cannot be asserted from the outcome array alone.

**Exact timeout location:** The throw site is repository.js:30, inside the synchronous remaining() function. Since BEGIN was issued, the pre-BEGIN remaining check is excluded. With no write/COMMIT dispatched, possible call sites include a tx.q check at :35, the pre-INSERT tx.write check at :39, or the pre-COMMIT check at :45 on a read-only duplicate path. The evidence cannot select among these. In particular, a correct duplicate performs no DML, so writeIssued=false does not prove duplicate detection or authorization was never reached. The earlier statement that no successful duplicate receipt was obtained describes the rejected public result, not proof about its internal branch.

### Lock scope, critical-section work and authorization

Both transactions must lock the same two existing user rows. They therefore share R's row and whichever participant is U_min. If A holds U_min when B dispatches that lookup, B waits there; it need not be the reporter's row that is first contended. Existing canonical user rows protect report-quota serialization even when the report does not exist. Both also use S_R and the same match/report context. No absent report row or unique-index lookup replaces the reporter user fence.

The implemented order is deterministic: deduplicate/sort the full user union, acquire each existing user by primary key, then sort/acquire required sessions, then the match and reporter/match record. Both accounts are mandated by the approved participant/actor union; the counterpart lock cannot simply be removed as an optimization. No OTP lock is acquired. Identical-pair transactions following this order do not form a reversed-user-order deadlock with each other. This is source analysis, not a claim to have excluded every external-writer deadlock experimentally.

Duplicate detection intentionally follows fresh locked user/session authorization and current match eligibility. It must remain there or receive equivalent locked revalidation. A duplicate bypasses both the quota SELECT and INSERT, preserves the original category/receipt and consumes no additional persisted quota. The creator executes one combined SUM/COUNT quota query. The pre-COMMIT authorization check reuses locked row snapshots but checks current expiry/local guard again; it does not repeat the SQL reads. Removing it would change the security boundary.

Production report work awaits SQL only. Actor/publication guard interfaces are synchronous; no email, socket, room or other remote-service call is awaited inside this transaction. The targeted match was already PUBLISHED, so promoteProof is a no-op, with no marker UPDATE on either path. The live test's loseCommitReply flag remained false; no artificial sleep/hold was enabled in the targeted run. Acquisition timers act before the transaction and cleanup drain timing acts afterward.

There is, however, **avoidable test-observer work while locks are held**. wrapPool.perform invokes changed() immediately before and after each SQL call. changed() constructs the full manifest operation snapshot; the live persist callback JSON-serializes it and synchronously rewrites the recovery manifest with fs.writeFileSync. After the first FOR UPDATE succeeds, these file writes, snapshot/clone/serialization costs and event-loop blocking occur while database user locks remain held. Other request callbacks also synchronously persist shared history and can extend an active transaction's hold time. This critical-path work is proven by source. Its historical wall-clock contribution is not measured, so it is not established as the sole or dominant cause.

### Budget accounting and timers

| Component | Included in this transaction's 3,000ms remaining budget? | Source evidence |
| --- | --- | --- |
| Prior scoped getMatch read | No | Separate read lease before transaction() |
| Foreground logical admission wait | No | admission.run/acquire resolves before work callback; own 250ms wait bound |
| Physical connection acquisition/TLS | No | Pool acquisition precedes work callback; own acquisition timeout is separate |
| Deadline creation | Starts here | transaction callback computes monotonicNow()+3000 before BEGIN |
| BEGIN, row-lock waits, statement preparation, SQL/wire/server work | Yes, as elapsed time | remaining is recomputed before each dispatch; time spent awaiting SQL is not subtracted/reset |
| Application checks/serialization and test-observer synchronous I/O | Yes | Same monotonic wall clock continues while these run |
| COMMIT | Must be dispatched with positive remaining time; its driver timeout uses that remainder | Final checks, remaining(), then phase=commit and query(COMMIT) |
| ROLLBACK after error | Separate bounded cleanup, not remaining-budget work | Catch uses timeout:this.timeout (fresh 3,000ms) to seek definitive rollback |
| Lease release/destruction | Local cleanup afterward | Admission finally; no reset authorizes new work |

There is no shared mutable deadline: deadline is local to each transaction invocation. Business timestamps from this.now()/state.now are separate from the monotonic transaction clock. No reused match timestamp determines the budget. The prior connection-acquisition timer is cleared in finally before entering SQL work; lane waiter timers are removed/cleared independently. No absolute application timeout callback runs inside remaining(): it synchronously checks the clock when called, normally after an earlier awaited statement/processing step. Thus DB_OPERATION_TIMEOUT here is not proof of a MySQL/TiDB driver timer firing while a query is pending.

mysql2's execute() queues preparation and execution. Prepare.start can satisfy a per-connection cache hit locally; a miss sends a prepare command before execute. The Execute command starts its own timeout when it starts. Query.done/error paths clear their timer; Query._handleTimeoutError reports PROTOCOL_SEQUENCE_TIMEOUT without itself cancelling a server query. A command timeout or lost COMMIT therefore still needs rollback/disposal and possibly canonical reconciliation. The saved rerun has no such driver error event. Cold prepare time and event-loop stalls can consume the cumulative clock independently of a particular command timer; the implementation is not a hard end-to-end cancellation clock capable of recalling a dispatched COMMIT.

No source evidence of incorrect shared deadlines, time charged before acquisition, an uncleared acquisition timer causing the recorded error, or a nested business timeout was found. End-to-end request time can exceed three seconds because coarse reads/acquisition and bounded rollback/release are separate, and pending remote work cannot be assumed cancelled at a local deadline. Moving the budget start to after row-lock acquisition would change the approved bound and is not a diagnosis fix.

### SQL/index and round-trip review

For the PUBLISHED case, the successful creator performs **nine sequential transaction commands**: BEGIN, two user point-locks, one session point-lock, match point-lock, existing-report locking lookup, quota SELECT, INSERT and COMMIT. A successful duplicate performs **seven**: the same sequence without quota SELECT/INSERT. Each request also has one preliminary scoped match read outside that transaction. Rechecking expiry/actorGuard before commit adds no SQL query.

| Query | Suitable declared key | Finding / verification limit |
| --- | --- | --- |
| users WHERE id=? FOR UPDATE | users PRIMARY(id) | Exact point predicate; two ordered reads are intentional canonical locking |
| auth_sessions WHERE id=? FOR UPDATE | auth_sessions PRIMARY(id) | Exact session and owner/current-state authorization |
| matches WHERE id=? AND deployment_id=? FOR UPDATE | matches PRIMARY(id), plus scope predicate | Exact row lookup; deployment filter is a privacy boundary |
| user_reports WHERE reporter_id=? AND match_id=? FOR UPDATE | UNIQUE uq_reports_reporter_match(reporter_id,match_id) | Fresh unique lookup, after actor/context checks |
| SUM(created_at>recent),COUNT(*) WHERE reporter_id=? AND created_at>daily | idx_reports_quota(reporter_id,created_at) | One range query computes both windows; no repeat quota query on duplicate path |
| report INSERT | PRIMARY(id) and unique reporter/match | Required idempotency/integrity fences; no speculative alternative ID |

These are declared, previously verified keys, not new EXPLAIN results. No query plan, lock-wait metric, slow-query log, warm/cold cache hit or server execution time was obtained today; actual index selection and a full-table-scan hypothesis remain unverified. No missing required index or clearly duplicated quota query was found in source. In particular, the earlier prepared LIMIT compatibility issue is not part of report creation, whose transaction queries use no LIMIT parameter.

Cold statement preparation may add protocol work per connection, while cache hits do not. The two test connections were opened/warmed but the warm_connection jobs perform no report-query preparation. Which report connection had which prepared statements cached historically was not retained. Reducing round trips could help, but batching user/session locking requires proof of actual acquisition order and current-row semantics on TiDB; ORDER BY on output alone is not sufficient evidence to silently replace the existing canonical sequence.

### Deterministic offline reproduction and measured logical timelines

A temporary test file imports the unchanged production MatchmakingRepository/DatabaseAdmission and existing FoundationTracker, supplying a synthetic in-memory pool, current user/session data, a canonical user-key mutex and a controlled monotonic clock. Two request contexts are tracked separately. A controlled barrier makes A acquire U_min and B wait before A continues; statement durations, an additional hold, pre-callback acquisition delay and observer cost are explicit model inputs. Wrappers log pure authorization/publication checks without changing their logic. Both successful requests compare equal original receipts; every scenario leaves exactly one durable synthetic report, with creator quota queried once and duplicate quota queried zero times.

The model is not a TiDB emulator: session/match queries are logged against synthetic current data, physical database plans/network/prepare behavior and native driver timer races are not reproduced. Its time advances are logical measurements, not estimates of historical milliseconds. A/B lock order is deliberately controlled here and must not be projected onto the old ledger.

The successful model uses 100 logical ms per statement, no observer cost:

| Model phase | A logical ms | B logical ms |
| --- | --- | --- |
| Request start | 0 | 200 |
| First admission/connection/scope read | 0–100 | 200–300 |
| Transaction admission/connection granted; independent budget starts | 100 | 300 |
| BEGIN | 100–200 | 300–400 |
| U_min acquisition/query | Held from 200; query returns 500 after controlled peer rendezvous | Wait 400–1200 (800ms); acquired at 1200; query returns 1300 |
| U_max query complete | 600 | 1400 |
| S_R / current actor authorization | 700 | 1500 |
| Current match/publication eligibility | 800 | 1600 |
| Existing report lookup complete | 900: absent | 1700: original receipt |
| Persistent quota | 900–1000: one query | Not queried |
| INSERT | 1000–1100 | Not attempted |
| Pre-COMMIT auth check; COMMIT | 1100–1200 | 1700–1800 |
| Lease released / worker settled | 1400 / 1500 (model interleaving) | 1800 / 1800 |

Adding a controlled 1,900ms hold while A owns U_min gives a second valid model:

- A's budget starts at 100, its COMMIT is issued at 3000 and acknowledged at 3100, at its deadline; A succeeds.
- B's budget starts independently at 300, deadline 3300. Its first user wait lasts 400–3100 (2,700ms); U_min response returns 3200 and U_max returns 3300.
- Before the session read, remaining() observes zero and throws DB_OPERATION_TIMEOUT. No B INSERT or COMMIT is dispatched. ROLLBACK runs 3300–3400 and is acknowledged; both workers/leases settle, with one committed report.

This demonstrates that a creator can meet its own budget while a contending fresh duplicate cannot finish its remaining required work within a separately started equal budget.

An equally important counterexample uses the short 800ms lock wait: B successfully reads the original receipt at 1700, then an explicitly modeled post-read observer stall advances time to its 3300 deadline. The pre-COMMIT remaining() check throws; B rolls back at 3400. Its final no-write/no-COMMIT/acknowledged-rollback/empty-driver-error flags match the earlier-timeout model, even though duplicate detection and authorization were reached. Consequently the old ledger cannot identify the timeout call site or establish that it occurred before duplicate detection.

| Offline case | Result |
| --- | --- |
| O1 Short contended wait | Creator + freshly authorized duplicate succeed; one identical original receipt/report, no extra quota |
| O2 Longer wait, creator still succeeds | Second expires before session/DML, DB_OPERATION_TIMEOUT and acknowledged rollback |
| O3 Injected driver timeout | SERVICE_UNAVAILABLE with recorded PROTOCOL_SEQUENCE_TIMEOUT, distinct from the synchronous guard |
| O4 Actual model commit with lost reply | WRITE_OUTCOME_UNKNOWN retained until a fresh canonical current-read reconciliation returns PRESENT; duplicate sees original row |
| O5 1,200ms physical-acquisition delay before A's transaction callback | A's budget starts at 1300 rather than 100; both succeed, showing this delay is excluded from its transaction budget |
| O6 Fixed 60ms observer-persistence cost while any user lock is held | Same 100ms SQL model still gives creator success/second DB_OPERATION_TIMEOUT; 2,400ms total injected logical persistence cost across the run. This is not a measured filesystem cost |
| O7 Short wait, authorized duplicate then pre-COMMIT expiry | Same historical flags, different exact timeout site; proves attribution ambiguity |

Final command, run from backend:

```text
node --test C:\Users\RITESH~1\AppData\Local\Temp\chatzy-timeout-diagnosis-dSVvT7\diagnosis.test.mjs
```

Final result: **exit 0, 7 passed, 0 failed/skipped, 406.06ms**. A first temporary-model run had 5/6 passing because the acquisition-delay scenario inadvertently advanced the other already-active transaction's global clock; that setup was corrected to isolate A's pre-callback acquisition. No original project assertion or production behavior was edited. Subsequent six-case runs passed before the seventh counterexample was added.

Credential-free logical trace artifact, outside Git:

```text
C:\Users\RITESH~1\AppData\Local\Temp\chatzy-timeout-diagnosis-dSVvT7\offline-evidence.json
SHA-256 54f5786d63360b4c620114dd03a5d68de9bd08223d1ff34a0c7b388ed528b78b
```

### Root-cause classification: facts, hypotheses and unknowns

| Requested category | Conclusion |
| --- | --- |
| A: harness timing/synchronization | Confirmed unnecessary synchronous snapshot/file work on the locked critical path; offline demonstrated capability to cause budget pressure. Its actual TiDB-run cost and dominance remain unknown. No explicit target sleep/fault delay found |
| B: inefficient application transaction | Nine/seven sequential commands confirmed; potential latency opportunity, but no safe redundant authorization/quota query identified or measured production bottleneck established |
| C: avoidable lock contention | Same-pair contention is possible and correctly serialized; user/actor locking itself is required. Excess hold time from observer work is avoidable. Actual historical lock wait not retained |
| D: incorrect budget accounting | No such defect identified: local deadlines start after acquisition and include row waits/processing. Rollback is separately bounded. No shared timestamp/timer explains the guard |
| E: query/index problem | Required declared indexes support these predicates; actual plans/server runtimes unknown. No live EXPLAIN was allowed/performed |
| F: environment latency | Possible: SQL/network/prepare/CPU/filesystem costs all consume time. No saved measurements establish this as the historical cause |
| G: other demonstrated mechanism | A read-only duplicate can time out at the final pre-COMMIT guard after successful duplicate lookup; identical ledger flags do not localize expiry |
| H: insufficient evidence | **Applies to the precise historical time breakdown and failing call site.** The confirmed failure mechanism is cumulative local budget exhaustion with definite rollback, not a proven particular slow SQL/lock/environment event |

The strongest justified conclusion is that required serialization plus subsequent fresh authorization/lookup/commit work can exceed equal independent budgets, with avoidable test-observer I/O adding pressure. Which component actually consumed the saved run's three seconds is still underdetermined. No production security/correctness defect or specific index fix can responsibly be asserted from this evidence.

### Smallest recommended correction and explicit contract decision

**Authorize a narrowly scoped test-only correction first:** separate diagnostic timing from durable recovery ownership. Keep exact fixture IDs and stable operation keys registered durably before any possible write; keep unknown outcomes/fences/reconciliation rules. Record per-phase events in bounded memory and flush detailed diagnostics after transaction/worker settlement, instead of synchronously serializing and rewriting the whole diagnostic history around every read while database locks are held. A crash with a registered pending operation must remain unknown and recoverable by exact-key canonical reads; buffering must never authorize deletion or discard ownership.

That correction should capture logical admission requested/granted, physical acquisition, per-transaction budget start/checks through the existing test-injected monotonic clock interface, per-query driver dispatch/completion, last successful statement, safe 0/1 existing-report cardinality/duplicate branch, pre-COMMIT guard, rollback/release, and observer persistence cost separately. Keep values/IDs/SQL/credentials out of public diagnostics. Client-observed query duration still combines wire/prepare/server/lock costs; splitting those further would require a separately authorized server-side investigation. No such instrumentation or buffering fix was implemented in this task.

| Rank / alternative | Correctness/auth/idempotency | TiDB / Phase 0 impact | Budget effect; complexity; authorization readiness |
| --- | --- | --- | --- |
| 1: test-only timing plus removal of redundant diagnostic disk writes from held-lock work | Preserve all SQL/current auth/quota/keys; recovery intent must remain durable and unknown-safe | No new TiDB assumption, DDL or Phase 0 behavior change | Removes demonstrated avoidable work, measures remaining cost; small/moderate test-only change; **ready for narrow separate authorization** |
| 2: measured reduction of production round trips | Must preserve full canonical user-before-session union, current reads, expiry/fence checks and one quota query | Actual TiDB acquisition order/compatibility must be proven; retain Phase 0 regression coverage | Could reduce time, but no safe specific batch replacement proven here; moderate/high proof burden; **not ready for a speculative production patch** |
| 3: bounded same-resource coordination before transaction acquisition | Still requires every caller's fresh locked authorization; unknown creator cannot release another request or replay a cached success | Single-instance only; no new pool capacity; integration/Phase 0 boundaries need review | Could shift row waiting before BEGIN but requires bounded end-to-end admission, ownership/lifecycle policy and explicit architectural approval; higher complexity, not Step 1.3 work authorized here |
| Prepared-cache warming / additional index | Warming is a measurement condition, not a security/idempotency fix; new index lacks supporting plan evidence | Would require separate DB investigation; no DDL authorized | Does not establish cold-connection or variable-latency guarantees; not the primary correction |
| Early cached duplicate success, removing required locks/auth, accepting 503 as duplicate, moving budget after locks, or simply raising timeout | Would alter approved correctness/budget/contract assumptions | Requires explicit spec/security decisions, not this diagnosis | Not an authorized correction or a basis for passing the existing test |

For B, elapsed transaction time is row-lock waiting plus its own current authorization/context/lookup/COMMIT work and local processing. If waiting consumes nearly three seconds, positive remaining work cannot fit. A can legitimately complete near its own deadline while B, started nearby, still needs more work. Thus no finite inclusive-row-wait three-second bound can guarantee two successes under all contention/environment conditions; the healthy short-wait model shows that two successes are achievable, not impossible.

The required explicit specification decision, if residual ordinary contention still violates the target after removing observation overhead, is to define the healthy validation latency/lock envelope and allowed fail-closed environmental outcomes, or approve bounded coordination with an end-to-end deadline while preserving each caller's new transactional authorization. Neither decision permits silently accepting a 503 as DUPLICATE_REPORT, changing the existing test oracle, starting the clock after locks or enlarging the timeout in this task. The current live gate remains failed pending approved corrective work and later validation.

Risks/regressions for the recommended test-only correction: intent must survive interruption before/after INSERT/COMMIT; unknown COMMIT and late acquisition/worker cases must retain manifests/fences; terminal evidence must not clear a different operation; telemetry flushing must not race cleanup; all events must be bounded and private. Retain healthy concurrent creator/duplicate equality, persistent 3/10-minute and 10/day quotas across sessions, fresh revoked/expired/disabled/domain authorization, publication/24-hour boundaries, canonical ordering and phase-specific timeout/known rollback/unknown commit cases. Repeat preservation/secret checks and the unchanged project unit suite after an approved patch; any later live run needs its own authorized scope and exact cleanup. No current test has been weakened or retroactively marked passed.

**Authorization recommendation:** A precise test-only telemetry/critical-path persistence patch can now be authorized with the invariants above. A production transaction optimization cannot yet be selected responsibly without finer evidence and TiDB lock-order proof where relevant. No fix was implemented and Step 1.2 is not complete. Matchmaking remains disabled and Step 1.3 has not begun.

Final diagnosis-only checks exited 0: only docs/phase1-step1.2-validation.md changed; all 69 other protected files match the starting hashes. The original 33-entry inventory is unchanged (eight modified tracked files, 25 untracked files). Branch main, HEAD e7c1f5a082460d41ca8b56e602a159f91bd88856 and Git index remain unchanged; nothing is staged. The scan checked 68 repository files and both external diagnostic artifacts against five private local values held only in memory, with zero privacy findings. Tracked diff/report whitespace checks passed, both real .env files remain ignored/untracked, and no recovery manifest remains locally. All production/test/harness files, approved specifications, migrations, frontend work/assets/favicon and lockfiles are preserved.

No live database connection, query, EXPLAIN, fixture write/cleanup, migration, production fix, budget change, application/browser startup, commit, push, deployment or later-phase implementation was performed during this diagnosis. The seven temporary offline models passed; the original project suite and live gate were not rerun or reclassified. This task stops at diagnosis and the narrow test-only correction recommendation above.


## 2026-11-23: Test-only diagnostic optimization and phase timing

### Scope, starting state and exact changes

The current request authorized test-only observation/settlement improvements, focused offline tests, one conditional targeted live run and this report. It did not authorize production changes, a larger timeout, different locking/authentication, a second exploratory live run or Step 1.3.

Starting branch: main. HEAD: e7c1f5a082460d41ca8b56e602a159f91bd88856. Empty, unchanged index. The initial working tree contained 33 entries: eight modified tracked files and 25 untracked files. A restricted temporary checkpoint captured hashes of every existing tracked/untracked file plus both real environment files before edits. No unresolved recovery manifest existed. Relevant architecture F.2/K.1/L, socket reporting contract and test-plan C.1/F/G boundaries were reviewed alongside the actual repository, admission helper, tracker and live harness.

Exactly six files changed in this task (the first four already existed in the uncommitted tree):

| File | Change |
| --- | --- |
| backend/tests/helpers/foundation-tracker.js | Separate durable intent registration from bounded in-memory observations; timing, admission observation and guarded awaited flushing |
| backend/tests/helpers/foundation-live.js | Persist compact recovery intents before execution; attach test-only wrappers; flush evidence after settlement/cleanup; await terminal flush receipt |
| backend/tests/foundation-tracker.test.js | Preserve the manifest-retention assertion under conservative durable PENDING_UNKNOWN intent semantics, alongside the in-memory lost-COMMIT state |
| docs/phase1-step1.2-validation.md | Current status, measured results and limitations |
| backend/tests/foundation-timing.test.js (new) | Thirteen deterministic timing/observer regression tests |
| backend/tests/helpers/controlled-reporting.js (new) | Controlled logical-time row-exclusion model using the real repository and admission helper |

Production repository/safety/authentication/configuration/server code, admission budgets, migrations/schema, both real environment files, templates, lockfiles, favicon, frontend work/assets and all three approved specifications were preserved. No existing concurrent-reporting business assertion changed. No staging, commit, push, deployment or GitHub update occurred.

### Previous observer and corrected architecture

Previously, each acquisition, SQL dispatch/response, settlement and release called changed(), which cloned the entire history and synchronously serialized/rewrote it through the live manifest callback. This repeated diagnostic file work could consume the transaction deadline while locks were held.

Now registration persists only the operation's stable recovery key, label and conservative PENDING_UNKNOWN intent before invoking its worker. Fixture ownership registration is still saved before user/session inserts and before allocating match/report/block/review writes. Diagnostic history is absent from this manifest. There is no per-query persistence callback, full-history serialization or diagnostic file write in the transaction observer. Safety-critical ownership saves remain synchronous and are not deferred; such saves are distinct from diagnostic flushing and can be required while another worker exists.

The existing synchronous manifest save must return successfully before dispatch. A registration failure rejects before any connection acquisition or SQL. An interrupted process leaves the durable pending intent and exact fixture ownership for canonical reconciliation. Known in-memory COMMITTED/ROLLED_BACK states and operation-specific UNKNOWN/COMMIT_RESPONSE_LOST states are retained independently. An uncertain operation cannot authorize fixture deletion; its exact key must be reconciled after worker/lease settlement. A different request's rollback cannot clear it. The existing manifest format version remains 2 with conservative operation intents instead of a continuously rewritten diagnostic snapshot; old and new unresolved fixture manifests both block preflight. No automatic recovery bypass was added.

Observation storage is capped at 512 operations, 64 owned/pending leases per operation, 256 phase events per operation, 16,384 events globally and 32 driver errors per lease. Phase and error overflow are explicit droppedObservations/droppedErrors counters; ownership and settlement are never silently dropped. Admission rejects excess operations/leases. The live run recorded zero dropped observations/errors.

flush() refuses pending workers/acquisitions, unclosed leases and unresolved outcomes. It blocks new tracker admission while formatting and awaiting the evidence writer. The full history is serialized once after cleanup and fingerprint verification. A small, separately awaited terminal sidecar records the completed flush duration without rewriting the history. Only after both writes succeed is the recovery manifest removed. Flush failure does not change a known database outcome; the harness retains the recovery manifest and fails the gate. There are no fire-and-forget diagnostic writes.

### Timing and unchanged budget

One performance.now() clock supplies operation start/settlement, phase start/end offsets, durations and the existing injected repository monotonic clock. Test-only instance wrappers and a DatabaseAdmission subclass observe the actual production implementation; they preserve permits, ownership, timers, SQL, authorization, transaction checks and results.

Captured phases include durable request admission, logical lease wait/grant, physical connection acquisition, aggregate database lease acquisition, BEGIN, first/subsequent canonical user queries, each session query, match lookup, publication/participation validation, actor authorization, existing-report lookup (safe cardinality only), quota, report insertion, pre-COMMIT validation, COMMIT, rollback and connection release/destruction. A failed remaining-budget check separately identifies the next phase that was prevented from dispatching. Events retain COMPLETED/FAILED/INTERRUPTED state, remaining budget on entry and allowlisted driver metadata. SQL parameters, SQL text, user/session identifiers, recovery keys, credentials and exception messages are omitted from public diagnostics.

The production transaction deadline still starts after logical admission and physical acquisition, immediately before BEGIN, and remains exactly 3,000ms. The observer records that same start and deadline. Admission/acquisition have separate timings and do not consume it. Rollback/disposal can extend beyond that work budget as before. No timeout constant, pool limit (eight), authorization or lock policy changed. Guard enforcement means a later write/COMMIT is denied after expiry; it does not prove every driver's awaited execute() returns before the deadline.

Query event duration and driverWallClockMs measure the client call interval. They may include preparation, wire/server latency, row-lock waiting and scheduling. They are not pure server execution or pure lock-wait measurements. pureLockWaitMs is null/UNKNOWN throughout; no new server instrumentation was used.

### Offline validation, before any live database operation

The focused tracker/timing command exited 0: 28 tests, 28 passed, zero failed/cancelled/skipped. This retains all 15 previous tracker tests and adds 13 timing/observer tests. The complete backend npm test then passed; the final run after the last observer edit exited 0 with 204 tests, 204 passed, zero failed/cancelled/skipped/todo, duration 12,730.01ms. The previous 191 tests remain present.

| Required offline property | Evidence |
| --- | --- |
| Deferred flushing; no diagnostic disk writes in critical work | Real temporary-file test checks durable ownership before SQL, no evidence file during SQL, no active lease at flush; flush guard rejects running worker and unclosed lease |
| Bounded storage and explicit overflow | Small per-operation/global caps retain five events and explicitly count all 17 dropped observations |
| Per-operation monotonic timing | Actual repository/admission wrappers record every required report phase, first/subsequent locks, separate acquisition and 3,000ms budget entry |
| Recovery durability | Intent file exists before SQL; registration failure causes zero acquisition/SQL; lost reply retains pending ownership and in-memory uncertainty until exact-key reconciliation |
| Healthy concurrent duplicate and quota correctness | Controlled row-lock model plus existing repository tests require two successful responses sharing the original receipt, exactly one report INSERT and one quota query; both requests authorize again before COMMIT |
| Contention within/exceeding budget | Short wait succeeds; an added 1,900 logical ms hold expires before the session query and acknowledges rollback without INSERT/COMMIT |
| Observer overhead elimination | Injected 5,000 logical ms deferred write leaves both successful transaction diagnostics identical to the no-delay model; one flush occurs only after workers/locks settle |
| Exact read-only duplicate expiry | Separate controlled application stall after finding the duplicate expires at the COMMIT guard, without a dispatched write/COMMIT; rollback remains definitive |
| Driver versus application timeout | Injected PROTOCOL_SEQUENCE_TIMEOUT is retained as driver evidence, distinct from a local DB_OPERATION_TIMEOUT |
| Known rollback and unknown COMMIT | Existing tests and controlled lost-reply case preserve COMMITTED truth, pending uncertainty and canonical PRESENT/ABSENT reconciliation |
| Full settlement and lease ownership | Peer rejection waits for the other worker; late physical acquisition remains owned until destruction; release failure followed by destruction retains confirmed COMMIT |
| Flush failure | DIAGNOSTIC_FLUSH_FAILED preserves committed rows, exact intent and unchanged transaction diagnostics; no false unknown COMMIT |

Controlled-model milliseconds are deterministic logical time, not TiDB measurements. The model has per-user exclusion but does not simulate TiDB plans, preparation/network internals or native timer races. The historical seven-model evidence is retained as historical diagnosis, not silently rerun/reclassified under a different observer.

### Single controlled live run: FAIL during setup

Exactly one targeted command was executed, after the final offline PASS and local preservation/privacy checks:

    CHATZY_FOUNDATION_INTEGRATION=1 node --test --test-concurrency=1 tests/foundation-live/concurrent-reporting.test.js

Preflight verified DATABASE()=chatzy, actual TiDB/pessimistic capability, required unchanged schemas and certificate/hostname-validated TLS 1.3. Before/after row and DDL fingerprints covered all six tables. The existing eight-connection pool and 3,000ms production transaction budget were used. All fixture identities/operation intents were registered before writes.

Exit 1: one test, zero passed, one failed, zero cancelled/skipped; total runner duration 54,272.78ms (test body 53,760.29ms). The error was the application DB_OPERATION_TIMEOUT, HTTP-equivalent status 503. There were no recorded driver error codes, SQLSTATEs or errnos for the failed transaction.

Important scope of this result: createPending-11 committed a PENDING match. activate-12 then failed before its conditional UPDATE. markPublished and BOTH REPORT REQUESTS WERE NEVER STARTED. Thus this run contains no live creator/duplicate timelines, no report receipt pair and no live report uniqueness/quota success claim. This is an earlier setup failure than the historical concurrent-report failure. The test's original success oracle was neither weakened nor reached.

Both actual setup operations are timed below. Offsets are milliseconds relative to each transaction's own budget start, rounded to two decimals. Nested authorization timings are not added to their parent duration. Remaining budget is measured at phase entry, so a query can begin positive and return after expiry.

| Phase | createPending-11 offset / duration / remaining ms | activate-12 offset / duration / remaining ms |
| --- | --- | --- |
| Durable request admission | -4.19 / 1.15 / n/a | -358.34 / 1.52 / n/a |
| Initial scoped match read outside transaction | n/a | -355.33 / 353.72 / n/a |
| Logical transaction admission | -1.74 / 0.53 / n/a | -0.75 / 0.03 / n/a |
| Physical transaction acquisition | -0.93 / 0.22 / n/a | -0.60 / 0.09 / n/a |
| Aggregate transaction lease acquisition | -2.01 / 1.47 / n/a | -0.78 / 0.76 / n/a |
| BEGIN | 0.12 / 168.53 / 2,999.88 | 0.30 / 146.63 / 2,999.70 |
| First canonical user query | 170.62 / 307.35 / 2,829.38 | 147.83 / 177.82 / 2,852.17 |
| Subsequent user query | 478.12 / 172.76 / 2,521.88 | 325.83 / 156.42 / 2,674.17 |
| First session query | 651.42 / 248.29 / 2,348.58 | 482.43 / 646.06 / 2,517.57 |
| Second session query | 899.95 / 159.66 / 2,100.05 | 1,128.63 / 153.23 / 1,871.37 |
| Locked actor checks | 1,060.03 / 0.43 and 1,060.47 / 0.02 | 1,281.92 / 0.06 and 1,282.03 / 0.03 |
| Creation-key / locked-match lookup | 1,060.81 / 454.89 / 1,939.19 | 1,282.40 / 320.24 / 1,717.60 |
| Conflicting-match lookup | 1,515.97 / 566.60 / 1,484.03 | n/a |
| Reciprocal-block lookup (recorded READ) | 2,082.97 / 369.61 / 917.03 | 1,602.99 / 2,524.10 / 1,397.01 |
| Match INSERT | 2,453.01 / 304.73 / 546.99 | n/a; activation UPDATE prevented |
| Pre-COMMIT validation | 2,758.26 / 0.40 / 241.74 | not reached |
| COMMIT | 2,758.74 / 154.62 / 241.26 | not dispatched |
| Failed budget guard | none | 4,127.20 / phase UPDATE / remaining -1,127.20 |
| ROLLBACK | none | 4,128.32 / 332.33 / -1,128.32 |
| Connection release | 2,913.39 / 0.04 / 86.61 | 4,460.71 / 0.05 / -1,460.71 |

The budget expiry metadata captures the clock value returned to the actual guard at 4,127.20ms; the failed diagnostic event begins 0.13ms later. The slow block query completed normally, with driverWallClockMs=2,524.07 and total observed phase=2,524.10ms. It started with about 1,397ms remaining. The next attempted tx.write() failed synchronously before dispatching UPDATE. No COMMIT was sent and no write occurred in activation. Its rollback acknowledgement was definitive, not an unknown COMMIT. createPending's acknowledged commit remains known until exact fixture teardown.

The largest observed application queries were activation's block lookup (2,524.10ms), activation's first session lookup (646.06ms), and creation's conflicting-match lookup (566.60ms). No report-versus-report contention existed in this run. Pure lock wait, network time, preparation time and server execution cannot be separated from these intervals.

### Settlement, cleanup, diagnostics and artifacts

All 38 operations settled, all 39 physical leases were released or destroyed, no acquisition remained pending, zero outcomes were unknown and no reconciliation was necessary in this run. The committed PENDING match was preserved as known truth until ordinary exact fixture cleanup. Cleanup used only pre-owned identifiers and relationship predicates, reports/blocks before matches, then sessions/OTPs/users. No broad deletion, migration, test-user replacement or production-source change was made.

Cleanup PASS: zero exact fixture leftovers. All six before/after table row counts were zero and all six row/DDL fingerprints matched. TLS evidence remained TLSv1.3. There were 53 tracker-observed SQL calls; this count excludes separate preflight/schema/fingerprint metadata queries. All safe observations were retained; no buffer/error overflow occurred. The recovery manifest was removed only after verified cleanup, equal fingerprints, awaited full evidence write and awaited flush receipt. No unresolved recovery manifest remains.

Deferred flush started at observer offset 29,084.93ms after all workers/leases/cleanup/fingerprint checks; full evidence formatting/write completed in 9.49ms outside every transaction. Its main artifact records STARTED because the completed duration is only knowable after that write; the awaited terminal sidecar records COMPLETED. The sidecar's own write is awaited too, but is not recursively included in the measured full-history flush duration.

Private temporary artifacts (outside Git; contain safe diagnostics/hashes, no ordinary row values):

- Evidence: C:\Users\RITESH~1\AppData\Local\Temp\chatzy-foundation-evidence-c2f88488-570a-4875-8bf1-01bec6f46732.json
- Evidence SHA-256: b53db74dce8c7e0bd916fdee38c7b2e0632a5d26ff1d4009c0551d578f9b9113
- Completed flush receipt: C:\Users\RITESH~1\AppData\Local\Temp\chatzy-foundation-evidence-c2f88488-570a-4875-8bf1-01bec6f46732-flush.json
- Preservation checkpoint and extracted safe summary: C:\Users\RITESH~1\AppData\Local\Temp\chatzy-phase-timing-dCvSu5
- Captured command logs: chatzy-phase-timing-unit-final.log and chatzy-phase-timing-targeted-live.log in the same OS temporary root; no logs copied into the repository.

### Interpretation, conditional gates and review status

The implementation demonstrably removes repeated diagnostic serialization/disk writes from active SQL work and preserves recovery obligations. Offline delay injection proves deferred diagnostic persistence no longer consumes transaction time in the controlled model. This live run confirms observation/settlement/cleanup instrumentation, but fails before concurrent reporting. It does not establish that removing the observer fixed the historical bottleneck, nor identify the historical cause.

The newly measured blocking condition is cumulative client query latency in activation setup. The budget remained enforced at the next UPDATE guard, after a long normally completed read. mysql2 source has separate Prepare and Execute commands and starts the Execute timer in Execute.start(); the existing analysis already warned that a client execute() interval can include work outside that timer. This is a plausible contributor to the observed overrun, not proof of where the 2,524ms was spent. Event-loop delay and wire/server/lock latency remain unpartitioned. No missing index or safe production optimization is established by this evidence.

The smallest supported next step is independent review of the measured activation query path and client timeout coverage, followed only by separately approved, narrowly scoped timing/plan investigation if needed. Do not increase the deadline, move it after locks, bypass current authorization, pre-create ACTIVE fixtures to evade this failure, accept 503 as DUPLICATE_REPORT or automatically rerun until passing. No production correction is selected or implemented here.

Because the targeted gate failed, the request's conditional full gate was NOT RUN: no additional foundation live suite, Phase 0 live/browser suite, frontend build, dependency audits or real application startup. These are blocked gates, not silently skipped test cases and not fresh passes. Earlier dated evidence remains historical. The final complete offline unit suite includes isolated disabled-mode Phase 0 startup against injected legacy-only database responses; that does not substitute for a new real live/browser regression.

Matchmaking remains disabled in unchanged production configuration, with no engine, queue, gateway, rooms or frontend integration added. No later planned matrix case is closed by these test-only changes. Step 1.2 is NOT ready for acceptance/commit as complete; the observer patch and measured failure are ready for independent review. No Step 1.3 work, stress run, live retry, staging, commit, push, deployment or GitHub mutation occurred.

Final local checks exited 0: exactly four existing files changed plus the two new test files listed above; all 66 other checkpointed files (including both real environments, production sources, frontend work, lockfiles/favicon and approved specifications) remain byte-identical. Branch main, HEAD e7c1f5a082460d41ca8b56e602a159f91bd88856 and the empty index are unchanged. Working-tree inventory is 35 entries (8 modified tracked, 27 untracked), reflecting the two new files atop the original 33. Both real .env files remain ignored/untracked. Tracked diff checks and explicit whitespace checks of every changed/new text file passed. Privacy checks covered 75 source/report/artifact/log files against five private local values held only in memory: zero findings, zero forbidden SQL/identity/credential fields in diagnostics, and zero unresolved recovery manifests. A read-only configuration import confirmed matchmakingEnabled=false without starting the application or connecting to the database. No conditional full gate was run after the failed target.


## 2026-11-23: One controlled database latency diagnostic

### Authorization, preservation and plan reconciliation

This task authorized exactly one bounded diagnostic, not a production correction, migration, concurrent-reporting retry, full live regression run or Step 1.3. Starting branch main, HEAD e7c1f5a082460d41ca8b56e602a159f91bd88856 and the empty index were recorded. A new private checkpoint hashed 72 existing repository/environment files. Initial inventory: 35 entries (eight modified tracked files and 27 untracked files). Both real .env files, frontend work, lockfiles, favicon, existing Phase 0/foundation changes and approved specifications were protected.

All four requested documents were loaded and reviewed alongside repository/migration/schema/admission code and the existing diagnostic helpers. The previous proposed plan was located under the OS temporary root, its resolved path verified within that root and its contents inspected rather than executed blindly. SHA-256: 4d5b75745639122eadb829ca5265aad18a6805938675e49008f6f94d028be5b5. It already used the full 30-statement ceiling and did not account for all newly required before/after fingerprints. The revised diagnostic combines schema/index/constraint/capability metadata into one read and six hash-only data snapshots into one read at each boundary. It uses zero observers and omits global lock polling. This leaves the actual run at 22 SQL statements, including preflight, both transaction-control sequences and final verification.

No unresolved recovery manifest existed. A read-only Windows process check found zero prior diagnostic/integration Node workers before execution; it was repeated immediately before the live command. The ordinary sandbox initially denied CIM process metadata, so that read-only count check ran with tool escalation; no database operation had occurred. No process was killed and no user approval was requested again.

Exactly four files were changed in this task:

| File | Effect |
| --- | --- |
| backend/tests/helpers/latency-diagnostic.js (new) | Fixed read-only SQL plan, bounded count/time/ownership guards, synthetic scope validation, bulk fingerprint validation, per-connection mysql2 command observation and private recovery marker |
| backend/tests/diagnostics/database-latency.js (new) | Explicit opt-in single-attempt runner; unchanged repository transaction helper for isolated read/rollback probes; preflight, snapshots, safe evidence and terminal settlement receipt |
| backend/tests/latency-diagnostic.test.js (new) | Fifteen offline regression tests for limits, privacy, driver observation, preflight, failure/settlement and successful rehearsal |
| docs/phase1-step1.2-validation.md | Current result, measured evidence and limitations |

No existing source, test assertion, dependency, lockfile, migration, schema, configuration, real environment file, frontend file or approved specification was edited. No production driver/node_modules file was changed. Runtime wrappers exist only on this diagnostic process's connection/command instances.

### Offline validation gate

Before any live connection, the first focused command passed all 14 initial diagnostic tests. After adding the explicit lost-rollback disposal case, the complete backend npm test exited 0: 219 tests, 219 passed, zero failed/cancelled/skipped/todo; duration 8,184.24ms. This includes the prior 204 cases plus 15 diagnostic cases. No acceptance assertion or existing discovery glob changed.

| Required property | Executed offline evidence |
| --- | --- |
| Statement limit | Maximum 30 requests including transaction control/cleanup; reserve two cleanup slots; reject excess and unknown/repeated labels |
| Overall budgets | A monotonic fake clock denies new workload at 60,000ms and cleanup admission at 90,000ms |
| Connection/worker bounds | Reject a second acquisition/lease or SQL worker; retain pending acquisition/query ownership and forbid premature release |
| No DML/schema operations | Fixed exact SQL allowlist; reject INSERT/UPDATE/DELETE/DDL/COMMIT/EXPLAIN ANALYZE/multiple statements; only the explicit locking read permits FOR UPDATE |
| Synthetic scope | Canonical distinct UUIDs, exact parameter arrays, unused-scope counts; reject overlaps; redact nonce identifiers in plan output |
| Privacy | Arbitrary driver messages/codes/SQL/values/connection IDs never enter general operation telemetry; only local C1-style aliases |
| Settlement/recovery | Pre-execution PENDING_UNKNOWN registration; require settled workers, driver commands and acknowledged rollback before release/removal |
| Uncertain outcomes/disposal | A lost rollback response invokes disposal, retains UNKNOWN ownership and the recovery marker, and never starts probe two |
| Safe successful cleanup | Full in-memory rehearsal executes six estimated plans, two baselines, two rollback probes and equal fingerprints on one connection |
| No automatic rerun | Per-directory attempt seal is created exclusively; second claim/repeated operation or reuse of the attempt directory is rejected |
| Actual driver hook boundaries | Socket-free use of installed mysql2 commands verifies Prepare MISS/HIT, enqueue/start/end, timer arm and completion without editing the driver |
| Preflight failure | Broad block access, wrong target, production mode, enabled matchmaking or insecure TLS stop before probes/connection as applicable |

Static protection/privacy checks passed before live execution: all 72 protected files unchanged, index unchanged, 73 tracked/untracked repository files checked against five private local values held only in memory, zero findings. Tracked diff checks passed.

### Preflight, SQL inventory and strict limits

The sole live command was the explicit CHATZY_LATENCY_DIAGNOSTIC=1 invocation of tests/diagnostics/database-latency.js with the private output directory below. It exited 0; the diagnostic elapsed clock reported 6,839.91ms, including setup/acquisition and verification, comfortably below the 60s workload/90s attempt limits. No second live command, benchmark, acceptance test or exploratory retry was executed.

Configuration was checked before connection: development mode, matchmaking disabled, DB_NAME=chatzy, required connection fields present, rejectUnauthorized=true, verifyIdentity=true and a TLS minimum configured. The actual stream was encrypted/authorized TLSv1.3. Actual DATABASE() was chatzy; engine 8.0.11-TiDB-v8.5.3-serverless and tidb_txn_mode=pessimistic. Passwords, host/user values, JWT/OTP keys and server connection IDs were not printed or saved in telemetry.

A fresh UUID scope with distinct ordered synthetic user/session/match/creation/deployment/report IDs was validated locally. Exact identifiers were registered in a restricted credential-free temporary recovery marker with every planned operation marked PENDING_UNKNOWN before connecting. Cross-table checks confirmed no identifier or participant relation overlapped an existing user/session/match/block/report record. There were no account, session or other fixture inserts.

Bulk structural metadata confirmed the six expected tables, expected legacy columns/types/keys and the foundation column/default/index/constraint definitions using the existing production verifyTable checks against an in-memory metadata adapter. There were no unexpected triggers or partitions. The fingerprint captures ordered column metadata, index structure, constraints and table engine/collation/options. It is not the historical SHOW CREATE TABLE hash format; before/after comparison uses the same new format.

| Request class | SQL statements |
| --- | ---: |
| Target/engine identity and transaction mode | 2 |
| Initial schema/capability, hash-only data and unused-scope reads | 3 |
| Simple SELECT 1 AS ok baselines | 2 |
| Plain EXPLAIN FORMAT='brief' | 6 |
| Two BEGIN PESSIMISTIC / exact block SELECT FOR UPDATE / ROLLBACK probes | 6 |
| Final unused-scope, hash-only data and schema reads | 3 |
| Optional server metrics | 0; required columns were unavailable |
| **Total** | **22** |

One workload worker, one physical connection alias C1, zero observer connections, existing pool ceiling eight. Each application probe used the unmodified MatchmakingRepository.transaction implementation with its default 3,000ms budget. The callback intentionally threw a private marker after its read, invoking the actual rollback path; no COMMIT or tx.write occurred. Probe two was admitted only after probe one had acknowledged rollback, released its lease and passed settlement checks.

There were 27 observed command objects: 18 Query, four Execute, four Prepare and one Quit. Two Prepare objects hit the per-connection cache and sent no preparation request; two missed. SQL counts exclude preparation protocol commands and connection teardown. Thus there were 22 SQL requests plus two actual preparation commands, followed by Quit; these are command counts, not packet counts. No diagnostic observation overflow occurred.

### Estimated query plans

All six were plain estimated EXPLAIN statements using safely escaped synthetic parameters; no EXPLAIN ANALYZE or ANALYZE TABLE ran. Creation and activation use identical reciprocal-block SQL and parameter order, so one shared block EXPLAIN covers both templates without spending a seventh statement.

| Target | Estimated operators/access | Estimates and limits |
| --- | --- | --- |
| User locking read | Point_Get, clustered PRIMARY(id) | 1.00 row |
| Session locking read | Point_Get, clustered PRIMARY(id) | 1.00 row |
| Scoped locked match | SelectLock -> deployment Selection -> Point_Get, clustered PRIMARY(id) | Point lookup 1.00; filtered result 0.01 |
| Stable creation key | Point_Get using uq_matches_creation(creation_key) | 1.00 row |
| Conflicting PENDING/ACTIVE match | Sort -> Projection -> SelectLock -> IndexLookUp; idx_matches_recovery(deployment_id,status,server_epoch) range; participant OR Selection -> TableRowIDScan | Range/probe 0.20, final 0.00; stats:pseudo; sort by id |
| Reciprocal blocks | Projection -> SelectLock -> Batch_Point_Get using clustered PRIMARY(blocker_id,blocked_id) | Two point keys, estimate 2.00 before filter/projection 0.20 |

No full scan or index merge appeared in these plans. The block access path was bounded as required, so both probes were allowed. The conflict query has a sort, secondary-index/table lookup and post-filter with pseudo statistics; these are a reason to retain measurement uncertainty, not proof of an expensive execution. All tables were empty in the measured snapshot.

These are estimated plans from standalone EXPLAIN, not a captured runtime plan for the prepared execution or the historical activation failure. Prepared-plan cache behavior and the MySQL client's prepared-statement cache are different. No claim is made that the old 2,524ms lookup used this exact plan or that an estimate proves runtime latency.

### Client latency, cache and command timing

All operations and driver events use one performance.now() clock. Values below are client wall-clock intervals, in milliseconds, rounded to two decimals. Prepare includes its request/response processing; Execute includes client scheduling, transport and server work. No interval is labelled pure network, server CPU or lock wait.

| Operation | Full SQL call | Client prepared cache | Prepare start-to-end | Execute start-to-end | Execute enqueue-to-start |
| --- | ---: | --- | ---: | ---: | ---: |
| SELECT 1 baseline one | 323.42 | MISS | 129.16 | 193.05 | 128.39 |
| SELECT 1 baseline two | 147.00 | HIT | 0.03 | 146.67 | 0.02 |
| Block lookup probe one | 330.36 | MISS | 173.83 | 156.21 | 173.49 |
| Block lookup probe two | 158.43 | HIT | 0.02 | 158.17 | 0.01 |

The large cold Execute queue intervals are accounted for by the preceding Prepare command; they are not evidence of an independent application queue bottleneck. Warm Prepare completes locally without another prepare request. C1 is the same underlying connection object across metadata, baselines, both probes and final verification, including pool release/reacquisition between phases.

| Probe phase | Probe one | Probe two |
| --- | ---: | ---: |
| BEGIN | 133.72 | 156.76 |
| Block SELECT, including prepare if cold | 330.36 | 158.43 |
| ROLLBACK request/acknowledgement | 155.29 | 140.91 |
| Full helper call, including admission/acquisition/release | 623.55 | 456.83 |
| Returned matching rows | 0 | 0 |
| Terminal state | ROLLED_BACK | ROLLED_BACK |

The unchanged transaction guard supplied 2,866ms remaining to the first block execute call and 2,844ms to the second. The Execute timer was armed after preparation, preserving the previously identified difference between the driver timer boundary and inclusive application budget. Neither probe approached expiry; no timeout callback or driver error occurred.

Acquisition timing limitation: the helper records lease-local start/acquired timestamps in memory but the terminal artifact retains only the final release and operation/command timeline, not a complete acquisition history. Therefore exact standalone handshake/acquisition durations cannot be recovered from this run. Initial setup plus acquisition completed before the first SQL call at offset 3,074.08ms; that is an upper bound on physical acquisition, not a pure connection latency measurement. Probe helper entry to BEGIN-call entry was 2.41ms and 0.44ms, respectively, bounding their combined local admission/acquisition/setup intervals. No extra live run was made to fill this telemetry gap. Persisting those already-recorded lease timestamps is a ranked test-only follow-up, not implemented after the diagnostic.

Runtime observation: event-loop delay mean 15.83ms, p95 18.40ms, max 40.67ms at a 10ms sampling resolution. One observed GC lasted 0.56ms near offset 17.35ms, before SQL/probes; no recorded GC overlapped either block query. Sampling/GC observations cover only this run and do not exclude historical pauses. They are not general CPU or lock metrics.

### Database-side availability and interpretation

Required SLOW_QUERY metadata columns were not exposed to this connection. No server metric query was attempted, no observer was created, and no privileges, service tier, cluster settings or monitoring configuration were changed. This does not independently identify the commercial service tier. SQL execution CPU, server queueing/backoff/retry, actual lock-conflict duration and transport time therefore remain unpartitioned. No generic LockWaiting observation or missing sample is treated as evidence of contention or its absence.

Supported observations:

- Warm trivial SELECT 1 took 147.00ms and warm block lookup 158.43ms. These demonstrate a material client/database baseline interval in this one sample, without isolating Internet/network latency.
- Cold calls include an additional preparation exchange: 129.16ms for SELECT 1 and 173.83ms for the block statement. Reuse/cache effects were directly measured here.
- Block Execute itself was 156.21/158.17ms; this run does not show a seconds-long block-specific execution cost. It used no matching rows and no competing lock holder, so it cannot characterize locking existing records or historical contention.
- The estimated block plan supports two primary-key point keys; no missing reciprocal-block index or demonstrated SQL access-path defect was found.
- The earlier 2,524ms outlier did not recur in these isolated probes. That is not a rerun of activation, evidence that the old failure was fixed, or proof of historical cause.
- The conflict plan's sort/table lookup/pseudo statistics are observed, but no runtime evidence attributes the historical timeout to them.

Budget illustration, not a forecast: ten sequential SQL calls at the single warm baseline of about 147ms already total about 1.47s. A fresh creation transaction has six distinct executable statement texts; on a cold physical connection up to six prepare exchanges of the observed 129-174ms scale would add roughly 0.78-1.04s. This simple model is about 2.25-2.51s before operation-specific variation; it is consistent with vulnerability to modest accumulated jitter within an unchanged 3s budget, but does not explain every component of the historical 2.913s creation. Activation similarly accumulates nine sequential transactional calls and any uncached preparation. SQL work, lock acquisition and scheduling can add more. Two baseline/probe samples cannot establish a latency distribution, SLA or guarantee. No finite budget guarantees success during an outage, and this arithmetic is not permission to increase it.

### Definitive settlement, fingerprint preservation and artifacts

All 22 SQL operations completed, all 27 command objects reached their terminal event, both rollback OK packets confirmed the connection was no longer in a transaction, and every lease was released. The final C1 release was at offset 6,836.30ms, followed by a completed Quit command. Pending operations/acquisitions/leases: zero. Transaction state: ROLLED_BACK. There was no uncertain outcome, unexpected matching row, retry or disposal error.

All six tables had zero rows before/after. Hash-only row fingerprints matched exactly and the combined structural schema/index/constraint fingerprint matched at both boundaries:

    db5469ada5b374f6beb5370df0838d1f1970f2054dfaa14d19858b6aa24c3342

Both unused-scope checks returned zero across users, sessions, matches, blocks and reports. No synthetic record was created/modified; no ordinary row values, email, token or credential was copied into diagnostics. The diagnostic issued no INSERT, UPDATE, DELETE, DDL or COMMIT, so no row-deletion cleanup was needed. Lock cleanup was through acknowledged rollback only.

Evidence formatting/writes were awaited after operation/lease settlement and pool closure. The main artifact intentionally precedes recovery-marker removal and thus has manifestRemoved=false at its write boundary; the awaited settlement receipt records verified settlement/fingerprints and authorizes removal after that write. The runner then removed the recovery marker, confirmed manifestRemoved=true in its terminal output and exited 0. A final filesystem check found zero unresolved recovery manifests. The independent attempt seal remains outside Git to prevent accidental reuse of the same attempt directory.

Private artifacts outside the repository:

- Directory: C:\Users\RITESH~1\AppData\Local\Temp\chatzy-latency-diagnosis-kyl84p
- Main evidence: evidence.json
- Evidence SHA-256: 62b7306fdb412ae3fb802dd652da2cbbef40367f78488661cdfab2527dc46aa1
- Terminal settlement receipt: settlement.json
- Safe extracted timings/plans: summary.json and timing-summary.json
- Unit/live command logs, original protected-file checkpoint, previous proposal and one-attempt seal remain in that same private directory; none was copied into Git.

### Ranked engineering recommendation and status

1. Retain the current fail-closed production behavior. This diagnostic supplies no demonstrated production defect and does not authorize a SQL, index, timeout or locking-policy patch.
2. Prefer narrowly scoped test-only measurement improvements: persist complete acquisition/release histories, and obtain safe correlated server metrics only where already available/authorized. A future full-path measurement requires separate authorization; do not automatically rerun activation or the acceptance test.
3. Seek an explicit architecture review of the healthy cloud-latency envelope, inclusive transaction budgets and live acceptance semantics before choosing a production direction. Current sequential-call counts leave limited jitter tolerance; no budget change is implemented or implicitly approved here.
4. If that review supports round-trip reduction, require proof of canonical user-before-session locking, fresh actor/session authorization and fences, reciprocal exclusion, publication state, uniqueness, idempotency, unknown-outcome reconciliation and Phase 0 compatibility on actual TiDB. No concrete safe batching substitution is established by this diagnostic; do not parallelize locks or remove rechecks speculatively.
5. Do not prioritize an index/SQL access-path correction without additional specific evidence. The block estimate is already two-key primary access. The conflict query merits conditional attention, but a sort and pseudo estimates alone do not establish a defect.

Step 1.2 remains incomplete because the original concurrent-reporting acceptance gate remains failed. This task's bounded diagnostic passed; it is not an acceptance retry and does not close future engine/socket/room/frontend cases. No full live/browser suite, frontend build, audit, deployment or application server startup was performed in this diagnostic-only task. Matchmaking remains disabled. Step 1.3 has not started. Nothing was staged, committed, pushed or changed on GitHub, and no production correction was implemented.

Final local checks exited 0: only this report changed among the 72 checkpointed files; all 71 other files remain byte-identical, including production code, migrations/schema, both real environments, approved specifications, lockfiles, favicon and frontend work. The three new test-only files listed above are the only new repository files. Branch main, HEAD e7c1f5a082460d41ca8b56e602a159f91bd88856 and the empty index remain unchanged. Working-tree inventory: 38 entries (eight modified tracked files, 30 untracked files), preserving all 35 original entries. Both real .env files remain ignored/untracked. Privacy checks covered 79 repository/artifact/log files against five private local values held only in memory: zero findings and zero private SQL/parameter/identity fields in public evidence. Tracked diff and all changed/new text whitespace checks passed. Zero unresolved recovery manifests remain. No further database operation was performed after the single diagnostic.

## 2026-11-23: Transaction deadline architecture decision — proposal only

**Proposed decision: B alone, pending independent approval. No implementation or live test is authorized by this section.** Separate a 3,000ms whole-call SQL deadline from the remaining absolute 8,000ms operation/handler deadline; additionally clip reservation work to its original 5,000ms lease. Add no mutation retries, SQL/index optimization or frontend work. This is an explicit revision of the current transaction policy, not a proved correction of a specification violation or historical database root cause.

### Authority and current deadline meanings

Reviewed architecture F/F.2/H/H.1/K.1, socket contract F, test-plan MM-DB-008/MM-SAFE-010/011/MM-DB-017/C.1, this report and actual repository/admission/service/router/test code. Architecture F:157 lists reservation/SQL/handler as 5/3/8 seconds; F:158 lists client wait 10 seconds. Socket F:220-222 defines response uncertainty and replay. Earlier evidence remains dated history, not new validation.

| Boundary | Actual implementation or specification status |
| --- | --- |
| SQL call | Repository read():18 passes mysql2 a 3,000ms timeout; transaction SQL receives remaining transaction time. Execute starts its native timer after Prepare, so command queue/preparation and delayed callbacks can exceed that option. It is not a demonstrated strict whole-call timer. |
| Transaction | Constructor/transaction at repository.js:11/:24 share one monotonic deadline of callback entry + 3,000ms, after admission/acquisition, before BEGIN. It includes SQL, lock waiting, local/observer work and checks before DML/COMMIT. A running call may overrun; the next guard fails. Rollback at :52 has a separate 3,000ms attempt. |
| Admission/acquisition | db-admission.js acquire():24/run():50: ordinary permit wait 250ms, critical 1,000ms; fixed lane/queue caps and total eight slots. Physical acquisition has a separate 3,000ms timeout, cleared before transaction work. These waits and scoped prereads are currently outside the transaction clock. A late acquisition remains owned until disposal. |
| Reservation | Specification only: absolute reservation-start + at most 5,000ms, clipped by original search deadlines, spanning creation/activation/room preparation/final local publication. No reservation engine or actual lease timer exists in this foundation repository. |
| Handler | The unmounted administrative router at safety/routes.js:32-40 races work against 8,000ms AFTER await authenticate(req). It neither covers that auth await nor propagates cancellation/deadline into DB work. A 503 can precede late completion. It is a response timeout, not rollback proof or currently a complete entry-to-response bound. |
| Client acknowledgement | Planned Phase 1 10,000ms wait before uncertainty/status. It neither cancels server SQL nor permits a new intent automatically. No such Phase 1 frontend timer exists yet. |
| Reconciliation | Lost COMMIT or unconfirmed rollback after a write retains operation keys/fences. Canonical current locking reads distinguish PRESENT/ABSENT/SUPERSEDED. Timeout or unlocked absence is not rollback proof; reconciliation is distinct from retrying a mutation. |

Per-statement gives each SQL call its own cap; per-transaction shares one cap across BEGIN/work/COMMIT; per-request shares one absolute cap across authentication, admission, prereads, multiple transactions and response work. The client timer is another boundary. Reaching any of them does not prove remote cancellation.

The approved term “SQL operation” does not explicitly identify statement versus transaction, and F.2's “three-second operation budgets” is similarly nonspecific. The cumulative implementation is a reasonable conservative interpretation, explicitly reflected in existing validation and tests. The numbers 3 < 5 < 8 < 10 are not a literal contradiction, nor a promise that separate transactions automatically compose within a lease. The actual gap is ambiguous units/parent accounting and incomplete timer coverage. Adopting a per-statement meaning is a policy clarification/revision requiring approval, not something to relabel silently as the original proven intention.

### Latency requirements and limits of projections

Measured: historical creation completed around 2,913ms; activation spent about 1,603ms before its 2,524ms block query, then rejected UPDATE at about 4,127ms and acknowledged rollback. The later isolated diagnostic measured cold/cached SELECT 1 at 323.42/147.00ms and empty block read at 330.36/158.43ms, with cold preparation 129.16/173.83ms. It did not reproduce the outlier or distinguish network, execution and lock-wait time.

Illustrations below use r=147.004ms per serial call and p=129.162-173.828ms per cold preparation. These are small samples, not a distribution, SLA, guarantee or claim that all SQL costs the same. Counts include BEGIN/COMMIT and assume the indicated normal path.

| Operation | SQL calls and illustrative cost |
| --- | --- |
| Fresh creation | 10 transaction calls: 1.47s warm. Six distinct executable texts on a cold connection add about 0.77-1.04s, yielding approximately 2.25-2.51s. |
| Activation | Nine transaction calls plus one preread: 1.32s transaction / 1.47s whole operation if warm. After same-connection creation, two new transaction texts can add preparation, yielding about 1.58-1.67s transaction time; preread/admission are additional. |
| New PUBLISHED report | Nine transaction calls plus preread: 1.32s warm; six cold texts give about 2.10-2.37s transaction time before preread/contention. Proof promotion, where applicable, adds SQL. |
| Authorized PUBLISHED duplicate | Seven transaction calls plus preread, zero quota/INSERT: 1.03s warm; four cold texts give about 1.55-1.72s, before preread and lock waiting. |
| Administrative context/list | Five transaction calls each: about 0.74s warm before preparation/admission. |
| Ordinary review | U+S+5 calls, U=2 or 3 distinct users, S=1 actor session. U=3 gives nine transaction calls. Through SafetyService.review, five adminContext calls plus one repository preread make 15 total, about 2.21s warm before preparation/effects. |
| Suspension review | U+N+9 transaction calls, N subject sessions and distinct non-subject actor. U=3,N=1 gives 13 transaction calls / 19 service calls, about 1.91s / 2.79s warm. Each extra subject session adds a locking query. Persistent sessions are not capped by the four-socket limit. |

The duplicate waits for the creator's canonical user lock and then still owes its own fresh session/context/receipt checks and COMMIT. Creator success near 3s does not leave a similarly started waiter time to complete those checks. Adding uncontended costs is not an exact concurrent wall-clock prediction, but it demonstrates limited margin. Controlled models already show healthy dual success and safe timeout are both possible.

The FUTURE five-second reservation covers the entire creation/activation/publication sequence. The illustrative cold creation plus activation/preread costs already use much of that window; combining historical 2.913s creation with projected activation leaves still less margin. The historical slow activation would not fit the same lease even under a larger independent transaction cap. This decision cannot authorize late publication or claim to solve the reservation envelope.

A 2.5s outlier consumes most of a 3s allowance; several ordinary serial round trips/preparations can also exhaust it. Any finite deadline can fail under contention, many-session administration, lost responses or outage. Reserved connections do not eliminate row-lock waits. No historical SQL/index defect or guaranteed healthy latency envelope is established by these samples.

### Independent strategy comparison

Every acceptable option retains canonical user-before-session/resource locks, fresh actor/session/JWT/account/admin checks, publication/context/window validation, quota serialization, stable operation keys and pre-COMMIT guards. Duplicate detection never bypasses current authorization. Phase 0 regression compatibility is mandatory.

| Option | Correctness, freshness, locking and idempotency | Unknown outcomes | Lease/handler, load, complexity and acceptance |
| --- | --- | --- | --- |
| A: keep cumulative 3s | Current SQL/check order remains; safe timeouts; no extra mutation replay. | Existing known rollback versus uncertain COMMIT/reconciliation remains. | Lowest complexity; no added retry load and shorter possible lock holds. Does not itself compose parent clocks or close driver preparation gaps. Cold concurrent-success acceptance remains vulnerable; 503 is operationally safe but not a passing duplicate. |
| B: separate nested deadlines | Same SQL/security/idempotency, more than 3s cumulative work allowed only inside inherited parent/lease bounds. | Timeout still cannot imply rollback; late results retain exact ownership/truth. | Explicit policy revision and propagation/whole-call guard required. Same eight slots/queues, but longer possible lock holds increase contention. Directly addresses the narrower cumulative allowance without speculative SQL; healthy success still needs actual validation. Selected alone. |
| C: retry definite recoverable rollback | Every attempt must reacquire canonical locks and freshly authorize/context-check; same key/payload. Only an allowlisted transient error with positive original parent time could qualify. | Never retry unknown COMMIT/unconfirmed rollback, denied authority or expired parent. Canonical reconciliation first when uncertain. | More DB load, attempts/backoff/fence complexity and Phase 0 proof. An expired 3s parent cannot be repaired by resetting a retry clock. No evidenced deadlock drove these failures; not selected. |
| D: fewer round trips | Must prove identical full lock union/order and fresh checks. ORDER BY syntax alone does not prove TiDB acquisition order. | Preserve uniqueness, quota and exact-key outcome reads. | Could reduce latency/load, but needs actual engine ordering/compatibility proof. No safe concrete substitution or missing block index has been demonstrated. Not selected speculatively. |
| E: combination | No component waives another's security/consistency proof. | Retrying still needs definitive outcome; consolidation cannot remove idempotency/recovery. | B+D may be reviewed after evidence; B+C adds unjustified retry load here. Combining everything is larger than the first correction and does not guarantee acceptance. |

### Selected timeout design and explicit numerical effect

**Proposed revision:** remove the independent cumulative 3,000ms transaction cap. Non-reservation transaction work can use only what remains of an 8,000ms parent operation, never a new eight seconds after acquisition. This increases the potential transaction work/lock-hold window from 3s toward 8s and requires explicit approval, although eight seconds is already a handler default. SQL stays 3,000ms; reservation stays 5,000ms; handler stays 8,000ms; client wait stays 10,000ms. No new arbitrary numeric transaction default is introduced.

Use one monotonic clock:

    operationStart = accepted handler/repository entry, before auth/prereads
    operationDeadline = operationStart + 8,000ms
    transactionDeadline = min(operationDeadline, supplied reservationDeadline)
    sqlDeadline = min(SQL-call entry + 3,000ms, transactionDeadline)
    rollbackAttemptDeadline = rollback start + at most 3,000ms

Without a reservation, its term is absent. No child may extend a supplied parent. Admission/acquisition consume parent time while retaining independent existing caps (250/1,000ms permit waits, 3,000ms physical acquisition). Direct repository roots create their default context before the first await; service adminContext plus review share ONE context. Standalone read/transaction calls create it at their own entry, before acquisition. No reset per SQL, nested helper, pool reacquisition or retry.

SQL-call entry is before enqueue/preparation, not Execute.start(). A whole-call guard must cover queue/preparation/execution, lock waiting and scheduling, in addition to passing the lesser remaining timeout to mysql2. Recheck cancellation/deadlines after awaits, before every privileged dispatch/COMMIT and before ordinary success. Timers signal expiry; monotonic guards establish it. Auth uses its existing wall-clock DB/JWT expiry rules.

Do not implement a bare Promise.race that releases a connection or starts replacement work while the old command may run. On timeout stop business dispatch, quarantine as necessary and retain driver/lease/outcome ownership until genuine settlement or confirmed local disposal. Record late results. A late acknowledged COMMIT remains COMMITTED even if timely success was missed; it is never relabelled rollback or deleted. A response already sent cannot be replaced with a second success. Replayed/recovered success still needs current authority.

The 8s boundary is response/work admission, not proof that remote locks are gone. This proposal does NOT carve a new 3s cleanup reserve out of the eight seconds: useful work may continue until its parent boundary, and a separately bounded rollback/drain can extend after an uncertainty response. That settlement-after-response policy and its resource implications require review. Requiring cleanup to finish inside 8s would be a different explicit work/cleanup split; do not silently invent a 5s transaction default.

Keep current conservative 503/WRITE_OUTCOME_UNKNOWN response behaviour where applicable, with internal distinctions between not dispatched, known rollback, known commit and unknown. That outward code does not prove a write occurred. Known rollback preserves DB_OPERATION_TIMEOUT/SERVICE_UNAVAILABLE semantics; potentially dispatched COMMIT without acknowledgement or write plus unconfirmed rollback retains WRITE_OUTCOME_UNKNOWN. Committed-pending-effects/notification retains the existing recovery/NOTIFICATION_PENDING responsibility.

Selected retry policy is ZERO new internal mutation retries, even after known rollback. Unknown results reconcile under canonical locks with the same creation key, directed pair, reporter/match and preallocated report ID, or review operation/version. PRESENT preserves truth, fenced ABSENT does not authorize an expired reservation, and SUPERSEDED review cannot replay stale state. Documented bounded maintenance reconciliation/backoff is separate from mutation replay and cannot restart the client's deadline.

### Reservation and handler implications

A future reservation starts its one 5s lease at synchronous allocation, clipped by both original search deadlines. Creation, activation, rooms and final local publication share it. Lease expiry invalidates generations and blocks publication; late ACTIVE/UNPUBLISHED commits require H.1 compensation/reconciliation. Unknown results retain allocations/fences after expiry. A post-publication marker gets bounded maintenance responsibility, not an extension of publication eligibility or fabricated proof.

No engine is implemented now. The proposed foundation change only accepts/enforces an injected absolute lease/parent deadline and tests it deterministically. Independent fixture create/activate calls are not evidence that the complete future reservation meets five seconds. match:join still acknowledges queue admission quickly; its later background reservation has a separate reservation-job context, not the original join-handler timer.

Move administrative timer/context creation BEFORE authenticate(req) so eight seconds includes auth. Make response handling single-shot and retain in-flight ownership after response/disconnect. The internal budget cannot be supplied by client JSON/query/token claims. Keep the future 10s client wait and uncertainty/status/no-automatic-replay contract; it is not a guaranteed two-second network margin or server cancellation. Keep matchmaking disabled.

### Exact implementation work proposed for later approval

| Location/functions | Proposed responsibility |
| --- | --- |
| New small internal deadline-context/SQL-ownership helper under backend/src/matchmaking | Monotonic absolute parent/statement deadlines, cancellation signal, command ownership/late-result state and bounded cleanup context. No schema, environment knobs or production telemetry expansion. |
| MatchmakingRepository constructor (:11) | Separate named sqlOperationTimeoutMs=3000 from operation deadline provider/default 8000. Do not change this.timeout to 8000, which would also relax individual SQL. Keep deterministic clock injection. |
| Repository read():18, transaction():24, tx.q/page/write, BEGIN/COMMIT/ROLLBACK | Enforce independent whole-call SQL and inherited transaction bounds; preserve dispatch/write/COMMIT/rollback classification and pre-COMMIT checks. Cleanup gets a distinct bounded context after business expiry; it cannot authorize further mutations. SQL text and ordering stay unchanged. |
| Public operation roots and preread plumbing | Create/accept one internal context before any await and propagate it unchanged. Specifically createPending/activate/getMatch; safetyContext/block/report; reportContext/adminContext/listReports/review; markPublished/terminate/currentEligibility/reciprocalBlock; and reconciliation/retention entry points must not reset a parent. Explicit optional internal context parameters suffice; no client field, production proxy or monkey-patching is needed. Background batches require an explicit job bound and stop between records rather than restarting time per child. |
| DatabaseAdmission.acquire():24/run():50 | Accept optional parent expiry/cancellation and clip existing permit/acquisition bounds; reject expired dispatch. Keep lane/queue sizes, eight slots, nested-lease prohibition and late-acquisition ownership. Caller timeout cannot lend out a pending connection. Existing callers without the new context retain existing defaults. |
| SafetyService.list():37, block():55, report():70, review():74 | Share caller context across all reads, adminContext, mutation and effects. Allocate stable IDs once. Preserve pair/account fence and committed/unknown handling. |
| createSafetyRouter().handle (:32-40) | Start response timer/context before authentication, pass context internally and stop new business work on expiry. Track the underlying worker; no duplicate response. Wire origin/payload/identity and conservative timeout responses stay compatible. |
| Existing test-only tracker/live harness | Observe supplied/configured deadline rather than hardcoding all transactions to 3000. Direct repository callers start one parent context. Preserve the separately authorized 3s isolated diagnostic probe bound; changing foundation defaults must not silently expand that probe or authorize rerunning it. |

lockUsers/lockSessions/lockActors/authorize, context/proof checks, quotas, unique constraints and reconciliation security are not optimization targets. No JWT/cookie/OTP/logout/socket implementation, normal startup or frontend change is included. Production scope is a bounded helper/call-chain correction, not a one-line larger number. If ownership and full parent propagation cannot be preserved in that scope, stop for review rather than shipping only the number.

### Required specification amendments — not applied now

Only this separated decision section changes in this task. After approval, revise architecture F's table to explicitly name 3s whole-call SQL, inherited remaining 8s operation/response and shared 5s reservation boundaries. Amend F.2/H for admission inclusion, preparation coverage, stop versus settlement, late acknowledgements and longer possible lock holds. H.1 must prohibit resetting the reservation across children; K.1 security requirements remain intact.

Clarify socket F's timer start before fresh auth, response expiry versus worker settlement, and unchanged 10s UI uncertainty/replay rules. Add execution notes/MM-DB-017 cases for independent SQL, absolute operation and reservation clipping. Keep MM-DB-008 and MM-SAFE-010/011 success assertions unchanged. No complete matrix case or future engine/gateway/room/frontend stage is closed by a policy document.

Independent review must explicitly approve the increased maximum non-reservation transaction work/lock-hold window, top-level context propagation and bounded settlement after response. These decisions are proposed, not forced by two latency samples. If cleanup must fit inside eight seconds, resolve that different allocation before implementation.

### Acceptance classification

**Healthy concurrent success:** valid PUBLISHED context; both requests independently pass current locked actor/session/context authorization. Require one REPORTED/created result, one successful DUPLICATE_REPORT/not-created result, identical ORIGINAL receipt/category, exactly one durable row and one quota-consuming insertion. Foreign/missing/stranger context remains MATCH_NOT_FOUND without disclosure. No SERVICE_UNAVAILABLE/503 result counts as duplicate success.

**Injected timeout:** a separate deterministic fake-clock/driver-fault case expects no late privileged dispatch or false acknowledgement, definitive rollback or explicitly uncertain outcome as appropriate, complete worker settlement and exact cleanup. Passing these fail-closed assertions does not pass the healthy dual-success case.

**Genuine external unavailability:** retain evidence and classify unavailable/inconclusive only with independent connection/provider/driver support. A local DB_OPERATION_TIMEOUT or slow query alone does not establish it. The healthy live gate stays FAILED/BLOCKED, never passed or silently skipped; settle/reconcile/cleanup and require fresh authorization for another run. Do not label an assertion failure infrastructure noise to close Step 1.2.

### Deterministic gates required before any live implementation validation

1. Multiple individually timely SQL calls may exceed 3s total and succeed under the approved revised parent bound. Retain an explicit old-3s-policy regression where needed, including rollback/no-COMMIT assertions; add new-policy tests instead of erasing historical coverage.
2. One call exceeding its 3s WHOLE-CALL allowance fails despite parent time remaining. Cover cold preparation, command queueing, delayed callbacks and exact expiry boundaries.
3. The 8s clock begins before auth/preread/admission and is not restarted by another read, transaction, helper or pool acquisition. Test before/at/after deadline.
4. Admission/acquisition retain independent limits clipped by parent remainder; late acquisition and active driver disposal stay owned. No early release or replacement transaction.
5. Two child transactions sharing an injected 5s reservation cannot publish/dispatch after the ORIGINAL lease/search boundary. Cover late ACTIVE, cancellation and compensation without implementing an engine.
6. Healthy creator/duplicate receipt equality, fresh authorization for BOTH, one row/INSERT/quota use. Test revoked/expired/disabled/domain-ineligible actors and fence/token changes while waiting/before COMMIT.
7. Known rollback after write differs from lost COMMIT/rollback acknowledgement. Unknown COMMIT is never retried; canonical PRESENT/ABSENT/SUPERSEDED preserves prior legitimate mutations without granting revoked authority.
8. A late acknowledged COMMIT remains COMMITTED, never relabelled rollback/deleted; expired response cannot send another success. Pending notification/effects retains recovery responsibilities.
9. Administrative full user/session union/order, multi-session atomic suspension and review idempotency survive short/exhausted budgets. adminContext and review share one parent; increasing N cannot bypass expiry or leave a partial known rollback.
10. Cleanup/drain may outlive response while ownership remains tracked. Failed rollback/disposal retains exact manifest/fences; no flush/teardown races unsettled workers.
11. SQL text, pool/lane counts, quotas, payload/origin/privacy rules, no client-controlled deadlines, and every Phase 0 security assertion remain unchanged.

After implementation run the complete backend unit suite, including admission/repository/safety/tracker/deadline cases, before seeking live approval. No tests or production changes ran in this documentation-only task; the earlier 219/219 result remains historical.

### Proposed targeted live acceptance — not authorized or executed here

Only after independent policy/spec approval, review of the concrete implementation and passing offline gates should a NEW single MM-DB-008/SAFE-010/011 attempt be authorized. Verify chatzy/TLS/schema, no recovery manifest or prior worker, and initial fingerprints. Use fresh synthetic users/sessions and the existing real create/activate/publication lifecycle; never forge ACTIVE fixtures to evade setup.

Suggested limits for that future approval: pool eight, at most two concurrent synthetic workload writers, 200 SQL requests including all metadata/verification with 100 reserved for settlement/cleanup, 90s workload admission plus 30s cleanup reserve in a 120s attempt stop budget. Prove the planned inventory fits these ceilings offline. These are proposed NEW acceptance limits, not expansion or reuse of the previous 30-statement/90s diagnostic permission. Do not connect or execute them now.

Persist exact IDs/keys before writes; allocate each report ID once. Each caller gets one explicit parent budget and unchanged fresh authorization/locking path. Retain all original dual-success/receipt/category/quota/stranger assertions; record individual outcomes and safe whole-call/parent/physical/cache timings. Verify the original row and no extra quota, mutation or match/account side effect.

On first unexpected error/timeout/unknown/assertion failure stop workload; drain both workers/leases, canonically reconcile exact keys, preserve committed truth, and clean only exact owned fixtures in dependency order. Verify zero leftovers and unchanged unrelated fingerprints before removing a manifest. If settlement exceeds reserve, preserve ownership/manifest and block further live work. No retry-until-pass, full-suite expansion or Step 1.3 follows automatically. A fail-closed response alone never closes healthy acceptance.

### Risks, rollback and remaining limits

Principal risks: longer lock/connection occupancy (remaining 8s versus 3s for non-reservation work), critical row-lock delays despite reserved slots, accidental context reset, native preparation/timer gaps and false rollback assumptions after response timeout. The shared five-second reservation remains a separate potential bottleneck. Many-session administration and outages can exceed any finite bound. No root cause, SLA or guaranteed future live pass is claimed.

Any approved implementation must be an isolated reviewable correction with named defaults and explicit old-policy regression coverage. If its gates fail, revert only that correction AFTER synthetic workers/outcomes settle; preserve the user's existing tree and manifests. There is no migration/database rollback script. A shorter timeout does not reverse committed safety data; do not delete/rewrite real rows to make a rollback look successful. Keep matchmaking disabled during review and validation.

Decision-task outcome: proposal and exact implementation/gates documented; no source, timeout, test assertion, authoritative specification or frontend change; no live SQL, migration, test run, dependency operation, server startup, staging, commit, push, deployment or GitHub update. Step 1.2 remains blocked pending independent approval, implementation and a separately authorized healthy live acceptance pass. Step 1.3 has not started.

Final decision-only static checks exited 0: this report is the sole changed file among 75 checkpointed files; all 74 others remain byte-identical and no repository file was added. Branch main, HEAD e7c1f5a082460d41ca8b56e602a159f91bd88856, index and the existing 38-entry status inventory are unchanged. Both real environments remain ignored/untracked. All 73 tracked/untracked files were scanned against five local private values held only in memory, with zero findings; report whitespace and tracked diff checks passed. No unresolved recovery manifest exists. The 219-test and controlled live results above were not rerun or reclassified in this task.

## 2026-11-24: Approved deadline revision and final foundation validation

The user conditionally authorized Option B, implementation, a single targeted acceptance attempt, and the remaining gates only after that attempt and cleanup passed. This is a policy revision, not proof that the previous cumulative 3s transaction interpretation or a database/network/optimizer component was defective. No index, SQL statement, migration, schema, dependency, pool size, lock order, authentication policy or frontend change was needed.

### Exact implementation inventory for this revision

These changes are relative to the starting uncommitted checkpoint, not to HEAD. All earlier work remains present.

| File | Effect |
| --- | --- |
| backend/src/matchmaking/deadline.js (new) | Internal AsyncLocalStorage deadline context, monotonic minimum deadlines, cancellation and whole-call SQL watchdog with retained command ownership. |
| backend/src/db-admission.js | Clip existing permit/acquisition waits; track actual pending commands; require settlement or confirmed transport closure before returning ownership. Lane sizes/queues and the nested-lease prohibition remain unchanged. |
| backend/src/matchmaking/repository.js | Separate named SQL/operation bounds; share the parent across public roots, prereads and transactions; preserve exact SQL, checks, keys and outcome handling. |
| backend/src/safety/service.js | Share one caller context through context reads, mutations and existing fence/effect seams. |
| backend/src/safety/routes.js | Create the 8s response/context boundary before authentication; cancel child admission on expiry and send one uncertainty response. |
| backend/tests/deadline.test.js (new) | Seventeen focused deadline, ownership, cancellation, receipt and outcome regressions. |
| backend/tests/matchmaking-repository.test.js | Retain the old no-COMMIT/known-rollback regression using an explicitly shortened 3s parent. |
| backend/tests/foundation-timing.test.js | Assert the new absolute parent and separately bounded waiter/SQL behavior, retaining canonical-contention and correctness checks. |
| backend/tests/helpers/controlled-reporting.js | Model the inherited parent and explicit shortened timeout case without changing healthy duplicate/quota/receipt assertions. |
| backend/tests/helpers/foundation-tracker.js | Observe actual parent start/remaining allowance and SQL timeout; expose the physical transport only internally for disposal proof. |
| backend/tests/helpers/foundation-live.js | Bind the internal deadline helper without introducing a logical mutation; correct evidence budget labels. Exact ownership, preflight and cleanup stay enforced. |
| backend/tests/diagnostics/database-latency.js | Preserve the previously approved isolated diagnostic probe's explicit 3s parent despite the revised repository default. That live diagnostic was not rerun. |
| docs/phase1-architecture.md | Amend F/F.2 with SQL/parent/reservation boundaries, preparation coverage, settlement, late-commit truth and longer possible non-reservation lock holds. |
| docs/phase1-socket-contract.md | Clarify timer start before authorization, inherited handler/reservation boundaries and unchanged client uncertainty contract. |
| docs/phase1-test-plan.md | Add execution notes for separate SQL/parent limits, ownership and healthy-vs-timeout acceptance. |
| docs/phase1-step1.2-validation.md | Record the approved policy, implementation and measured validation evidence. |

### Effective rules and safety proof

Capture a monotonic parent at the foreground/service root, before prereads/admission/acquisition and, for the standalone HTTP handler, before authentication. Its maximum is entry + 8,000ms. Every child takes the minimum of its inherited parent and any shorter internal allowance. Sequential/nested transactions do not restart the parent. Actual nested connection leases remain forbidden.

Each SQL call captures its own maximum entry + 3,000ms before calling mysql2, so queueing and Prepare/Execute scheduling consume that allowance. Effective expiry is the earliest SQL, parent, captured reservation or earlier search/resource expiry. Supply mysql2 with the lesser remaining SQL timeout, but also enforce an outer timer and monotonic before-dispatch/after-await checks. BEGIN, reads, DML and COMMIT each receive the SQL cap; multiple individually timely statements can exceed 3s in aggregate while remaining within the parent. Permit waits remain 250ms ordinary/1s critical, physical acquisition at most 3s, all clipped by the parent. Pool capacity remains eight.

Internal reservation callers must supply the ORIGINAL monotonic lease/search deadlines and generation-validity guard before creation. A supplied lease cannot exceed 5s or extend an inherited lease; nested calls cannot restart it. The deterministic cases cover expiry during a pending read, cancellation, guard revocation and earlier search expiry, with no subsequent INSERT/publication-authorizing mutation. There is no engine or room publisher in Step 1.2: passing standalone create/activate fixtures does not demonstrate a complete future reservation within five seconds. That future call path must capture and propagate the lease before any work.

A caller timeout is not SQL cancellation or remote rollback proof. Admission retains each actual driver promise; disposal initiates native transport closure, and ownership returns only after genuine settlement or confirmed local close. An opaque test transport with unresolved work remains owned until completion. The controlled close test withholds the close event and proves the permit is not released early. Late acquisition remains owned until its actual resolution and safe disposal. Disposal failure remains quarantined rather than lending the permit out.

Known rollback retains timeout/unavailability semantics. Dispatched COMMIT response loss, or a dispatched write without definitive rollback, retains WRITE_OUTCOME_UNKNOWN, stable keys and canonical reconciliation responsibility. A late acknowledged COMMIT stays COMMITTED internally and never triggers rollback/deletion or a second success. Separate rollback SQL may use up to 3s after business/response expiry; cleanup is not fresh mutation allowance. The handler can return uncertainty while ownership/fences remain retained. Existing committed-but-not-notified handling and original report receipt/quota remain unchanged; no automatic mutation retry or match restoration was added.

The new tests prove below-cap success, queue/preparation/execution expiry at 3s, aggregate work above 3s within 8s, absolute 8s expiry, non-resetting sequential parents, pre-dispatch rejection, in-flight ownership, original reservation/search clipping, cancellation/revocation, known rollback versus lost/late COMMIT, one durable report/quota insertion and original receipt, and handler expiry before authentication completes. Existing Phase 0 authorization, OTP, HTTP and socket tests remain intact.

### Executed gates and sequencing

| Gate | Result | Exit / skips |
| --- | --- | --- |
| Initial focused deterministic subset | 124/124 PASS before the last two ownership/lease cases were added | 0 / 0 |
| Complete offline backend suite before any live access | 236/236 PASS; 15,093.06ms | 0 / 0 |
| Final complete offline suite after evidence-label/comment correction | 236/236 PASS; 13,013.94ms | 0 / 0 |
| Single targeted concurrent-reporting acceptance file | 1/1 PASS; 53,988.86ms including preflight and cleanup | 0 / 0 |
| Remaining foundation live correctness file, sequential | 8/8 PASS (parent plus seven subtests); 100,975.61ms | 0 / 0 |
| Complete existing Phase 0 live/browser suite | 78/78 PASS; 245,343.94ms | 0 / 0 |
| Backend npm audit --json | Zero info/low/moderate/high/critical vulnerabilities | 0 / n/a |
| Real disabled-mode startup and final database preservation | PASS; verified TLS 1.3, health 200, unsigned /me 401, standalone admin route 404 | 0 / n/a |
| Privacy, specification inventory, whitespace and Git preservation | PASS; details below | 0 / n/a |

There was one additional **preflight-only failed invocation** of the remaining foundation file: exit 1, 0 passed/1 failed, no skipped tests, FIXTURE_RECOVERY_REQUIRED after 3.26ms before any connection/SQL. It was scheduled concurrently with the final offline suite. The existing offline latency tests intentionally create and remove a temporary root-level recovery manifest, and the live guard correctly refused to start. After those tests finished and removed their manifests, the remaining file was run sequentially and passed. No preflight bypass, fixture deletion shortcut, production change, deadline increase or targeted-file repeat was used. This scheduling error and its failed invocation are retained in the private logs.

The targeted file ran exactly once. The complete remaining foundation file also retains its own healthy duplicate-report correctness case, as required by the full-suite gate. Its assertions were not skipped or substituted with timeout acceptance.

### Targeted timing and correctness evidence

The run verified the dedicated chatzy TiDB database, hostname/certificate-validated TLS 1.3, pessimistic transactions, and the expected columns/indexes before fixture writes. A new scope pre-registered exact synthetic identifiers and intents. One authorized request inserted, the other returned the identical original report/category. Exactly one durable report, one quota query and one report INSERT were observed across the two successful reports; the duplicate ran neither quota nor INSERT. Stranger context returned MATCH_NOT_FOUND, and the match remained ACTIVE.

| Operation | Request-to-settlement ms | BEGIN-through-COMMIT ms | SQL calls | Slowest SQL wall time ms |
| --- | --- | --- | --- | --- |
| Create PENDING | 3,432.11 | 3,403.95 | 10 | 719.63 |
| Activate | 3,007.32 | 2,355.32 | 10, including preread | 640.58 preread; reciprocal-block lookup 178.19 |
| Publication marker | 1,586.37 | 1,423.85 | 7, including preread | 326.45 |
| Report insert | 2,808.50 | 2,478.34 | 10, including preread | 465.26 quota query |
| Authorized duplicate | 4,673.56 | 4,312.52 | 8, including preread | 2,246.59 first user-lock SELECT |

These are client-observed wall-clock intervals including driver scheduling/preparation/network/server work, not pure server execution or lock-wait time. The duplicate entered its first user SELECT with 7,408.11ms remaining. Both its preread and transaction recorded the SAME approximately 8,000ms parent origin/allowance; COMMIT began with 3,592.27ms remaining and took 264.83ms. This is direct evidence of an operation exceeding the old cumulative 3s limit while each SQL call and the absolute parent remained bounded. It does not isolate the reason for latency or establish an SLA. Pure lock wait remains UNKNOWN.

Private targeted evidence: `%TEMP%/chatzy-foundation-evidence-cd69d644-9649-4441-82a6-d8eaad4f5bd2.json`, SHA256 `f6424ad7c68cfceeea56fd5c4eaccf8983acac06e3362d500303bf43f42eb509`. Its original top-level transactionBudgetMs=3000 is a stale diagnostic label; the individual lease budgetMs=8000 and measured parent origins are authoritative for this run. The artifact was preserved unchanged. The writer was corrected to sqlOperationBudgetMs=3000 / transactionBudgetMs=8000 before the remaining gates; only metadata/comment changed after targeted acceptance.

Private full-foundation evidence: `%TEMP%/chatzy-foundation-evidence-53508a90-a05b-4dd3-8828-509cf02ef57e.json`, SHA256 `7f4c5a0ffa4deafc1abbc36f1c7abdc83f574165dc8b2abe98dafd717872b7b2`. It records the corrected labels. Logs, checkpoint, summaries and final startup evidence are under `%TEMP%/chatzy-deadline-revision-9yhq5y`, outside Git. No raw SQL parameters, token values, credentials or ordinary user data are included in the diagnostic histories.

### Settlement, preservation and current disposition

Targeted cleanup: 88 tracked SQL calls, all 50 operations and 54 leases settled/released, no unknown outcomes or pending acquisition, zero fixtures; the deferred evidence write completed in 9.71ms. Full-foundation cleanup: 304 tracked SQL calls, all 90 operations and 118 leases settled/released, no pending acquisition, 50 COMMITTED/34 NOT_DISPATCHED/5 ROLLED_BACK/1 RECONCILED_PRESENT operations; zero fixtures; deferred evidence write completed in 15.91ms. These SQL counters exclude independent preflight/fingerprint queries. Both before/after row and DDL fingerprints matched across all six tables. Recovery manifests were removed only after definitive settlement, cleanup and evidence flush.

Phase 0 reported 13 exact fixture scopes, 20 synthetic accounts and 10 sessions tracked, zero remaining records in every scope and preserved environment files. The final independent read-only check used exactly 22 verification queries, matched all six row/DDL fingerprints to the pre-target baseline, and found counts of zero in users, verification_otps, auth_sessions, matches, user_blocks and user_reports. It performed no DML/DDL. The normal development server then started on 127.0.0.1 with verified TLS 1.3; its only startup SQL was SELECT 1 AS ok and the legacy auth_sessions column probe. It did not mount the standalone admin router or query foundation tables. The check shut down its own server and pool.

The architecture's only changed table row names the deadline policy; its other 202 rows, all 70 socket-contract table rows and all 337 test-plan table rows are unchanged. All 198 unique planned test identifiers, five lifecycle states, three foundation tables, seven client events and seven server events are preserved. These counts are specifications, not 198 completed feature tests.

Git remains main at `e7c1f5a082460d41ca8b56e602a159f91bd88856`. Index bytes are unchanged and no files are staged. This revision changes 14 of the 75 checkpointed files and adds the two explicitly listed source/test files; the other 61 checkpointed files are byte-identical, including both real environment files, both lockfiles, migrations/schema, prior frontend source/image and favicon. The complete working tree remains intentionally uncommitted: eight previously modified tracked files and 32 untracked files (40 status entries with --untracked-files=all). Real environments remain ignored and untracked. Secret scans cover all 75 nonignored project files against five configured private values held only in memory, plus token/private-key patterns, with zero findings; safe templates contain no configured private values. Tracked diff checks and all nonignored text-file trailing-whitespace checks pass. Final evidence/worker/profile/manifest checks are recorded with the private summaries.

No implementation or live acceptance blocker remains for the Step 1.2 foundation review. Residual limits are longer potential non-reservation lock holds, timing variability, cleanup/unknown settlement extending beyond the response, and provider-specific unavailable execution/lock-wait attribution. A future actual reservation still must meet the original five-second end-to-end lease and integrate generation/auth/publication fences. Phase 0 pool callers remain separate; foundation fence callbacks and admin HTTP are standalone. No engine, matching gateway, private room, suspension socket integration, frontend matching or performance/load acceptance is claimed. Matchmaking remains disabled. Independent implementation review is the next decision point; no staging, commit, push, deployment, migration, GitHub update or Step 1.3 work was performed.

## 2026-11-26: Independent review correction for non-SQL completion

This section supersedes the earlier review-readiness disposition, while preserving all prior PASS evidence. The independent finding concerns the actual completion boundary, not a claim that those earlier tests failed or that database/network latency was diagnosed as defective. Work in this correction is entirely offline.

### Confirmed failure and affected call paths

Before source edits, two deterministic tests against the actual project expected rejection and both failed with Missing expected rejection (0 passed, 2 failed, exit 1). An awaited read-only callback advanced the monotonic clock to 9,001ms inside an 8,000ms parent and returned success. An actual SafetyService.block call committed through the in-memory SQL boundary, awaited a controlled effect, advanced to 9,001ms and returned success with its fence completed. The pre-fix log is retained outside Git. This deliberately failing reproduction is new evidence, not a relabeling of the historical 236/236 result.

The mechanism was `current.run(context, () => work(context))`: the wrapper checked entry, then adopted the callback result without checking resolved completion. SQL-boundary checks could not cover later non-SQL awaits. A generic timeout thrown after a mutation would also be insufficient: COMMIT may already be acknowledged while admission settlement or a service effect is still pending.

| Boundary audited | Async work after the last relevant SQL | Correction / unchanged responsibility |
| --- | --- | --- |
| Repository read and transaction wrappers | DatabaseAdmission.run finally awaits actual command settlement/disposal before returning its lease; an acknowledged COMMIT can precede this completion. | Check the wrapper's resolved completion; record write-COMMIT provenance at the actual ACK, before admission returns. |
| Public repository roots | getMatch, safetyContext, currentEligibility, reciprocalBlock, createPending, activate, markPublished, terminate, reconcileCreation, block, report, reportContext, adminContext, listReports, review, reconcileSafety, staleCandidates, classifyInterrupted, retentionCandidates, escalationCandidates and purgeRetention adopt awaited read/transaction results and perform projections or further nested work. | Existing inherited wrappers now check final completion too. Read-only child/sibling scopes do not inherit another child's commit records. Actual compound parents retain all acknowledged keys. |
| SafetyService.list / report | Await the repository, then construct cursor/projection or the original report receipt. | No late ordinary success. A newly committed report retains its stable report/reporter/match key; a read-only result fails with timeout/cancellation. |
| SafetyService.block | Await safetyContext and beginPair before mutation; after successful repository completion await afterBlock and fence.complete. Failure paths await fence.unknown or fence.rollback. | Check before mutation and after each successful await; late known commit becomes NOTIFICATION_PENDING and retains the fence/key. Check again at the wrapper's exit through owner cleanup. |
| SafetyService.review | Await adminContext and optional beginAccount; after mutation await afterSuspension and fence.complete. Error settlement can await unknown/rollback. Non-suspending review still has a committed result boundary. | Same committed-versus-known-rollback handling, retaining review operationId/version and session/account state. |
| Standalone router handler | Await authentication, race the service worker against the handler deadline, check authority/deadline, then emit JSON. | Existing single-response behavior is retained and regression tested; no router edit. A late worker cannot replace the already sent 503. |
| Transaction failure / owner failure settlement | Rollback, transport disposal, late command settlement and injected fence cleanup may finish after a response deadline. | They remain owned and may reject with their existing known-rollback/unknown classification. They are not ordinary successful completion and do not get fresh business time. |

Canonical lock/authorization helpers run before COMMIT and retain all existing checks. Foundation effects are still injected standalone seams, not an engine, room publisher or socket suspension implementation.

### Correction semantics and exact patch scope

| Changed file | Change |
| --- | --- |
| backend/src/matchmaking/deadline.js | Await the actual callback and check inherited expiry, cancellation and validity at successful resolution. Track acknowledged write-operation keys in private WeakMaps for the active context and ancestors. On late fulfilled completion, read-only work rejects with its original deadline/cancellation error; acknowledged mutations reject with NOTIFICATION_PENDING, outcome COMMITTED and exact key(s). An internal onCompletionError owner hook executes inside the same expired context and cannot turn expiry into success. Existing rejected rollback/unknown outcomes pass through unchanged. No new timer/race/detached worker is added. |
| backend/src/matchmaking/repository.js | Exactly one added import and one changed COMMIT onResult callback: record the existing operation key only after an acknowledged COMMIT when a write was dispatched. This narrowly necessary repository change is the authoritative source of commit knowledge when expiry occurs during admission settlement BEFORE the service receives a result. No SQL, transaction order, checks or disposal logic changes. |
| backend/src/safety/service.js | Guard block/review successful await boundaries, register completion-owner cleanup, and centralize existing error settlement. Known commits return NOTIFICATION_PENDING and call unknown, never rollback. Repository-originated NOTIFICATION_PENDING is also recognized before the service-local committed flag can be assigned. Preserve private exact operation keys; failure of unknown settlement preserves classification/key and adds fencePending rather than hiding the recovery obligation. |
| backend/tests/deadline-completion.test.js (new) | Twenty-three deterministic completion, outcome, fence, receipt, ownership and router regressions. Uses injected clocks, deferred promises, in-memory SQL doubles and one loopback HTTP request with mocked handler timers; no real database. |
| backend/tests/deadline.test.js | Only three expired outer-scope assertions strengthened, described below. All inner rollback/COMMIT-count, deadline and zero-SQL assertions remain. |
| docs/phase1-step1.2-validation.md | Record this finding, correction, offline evidence and approval limits; preserve historical live PASS evidence. |

DatabaseAdmission and safety/routes are byte-identical to the starting checkpoint. The repository delta is limited to the two documented lines; SQL literals/parameters and the rest of the file are unchanged. No environment values, schema/migration, pool limit, authorization policy, quota, retry rule, frontend or dependency was changed.

The completion guard waits for the actual callback; expiry does not prove that a pending effect or SQL command was cancelled. Existing lease settlement/disposal rules remain in force. COMMIT response loss stays WRITE_OUTCOME_UNKNOWN; a confirmed late COMMIT retains its existing WRITE_OUTCOME_UNKNOWN/outcome COMMITTED handling inside the SQL/transaction path. Only a callback that would otherwise fulfill late is reclassified at the completion boundary. Neither classification deletes committed data, acknowledges an unconfirmed success, retries a mutation or restores an interrupted match.

After a known commit, a late effect prevents fence.complete from being called. If the asynchronous complete callback itself finishes late, or expiry falls between the service callback's final guard and wrapper resolution, owner handling escalates to unknown and returns NOTIFICATION_PENDING with COMMITTED provenance. The unknown/rollback cleanup still runs inside the original context, so its continuation cannot obtain a new parent deadline for privileged SQL. Failed unknown cleanup retains the same operation and notification responsibility.

The successful duplicate-report, lost-COMMIT, known-rollback, cancellation and original five-second reservation test bodies are unchanged. The existing repository, admission and safety-service test files are entirely unchanged. Three other deadline tests previously caught an inner expiry and then fulfilled the expired outer test scope: sequential nested transactions, pre-dispatch parent expiry, and earlier-search expiry. The first post-fix focused run correctly rejected those outer scopes (82/85 passed, exit 1). Only their outer calls are now wrapped in assert.rejects(DB_OPERATION_TIMEOUT). Their original inner assertions are unchanged; no timeout, lease or successful-report expectation was relaxed. This test-scaffolding correction is required by the confirmed completion contract rather than a production exception for assertion callbacks.

### Deterministic evidence and results

| Case / group | Evidence |
| --- | --- |
| Read-only completion | Success at 7,999ms; rejection at 9,001ms within the original 8,000ms parent; late service listing/projection is also rejected. |
| Cancellation while non-SQL work is pending | No ordinary success; the actual callback remains owned until deferred completion; abort and explicit parent cancellation preserve their classification without resetting a child clock. |
| Block / suspension effects and fence completion | Committed block, disabled account, revoked subject sessions and review key remain intact. Late effects call unknown, not complete/rollback. Late fence completion and the post-callback resolution window each escalate once. |
| COMMIT before admission finishes | Hold the actual lease after ACK, expire the parent, then settle. The lease remains held while pending; the caller receives NOTIFICATION_PENDING/COMMITTED with exact report or block keys, including when the service has not yet assigned its local committed flag. |
| Receipt / quota / compound keys | Canonical recovery returns the original report ID/category; an authorized duplicate returns that same receipt without another row. A compound parent retains both acknowledged mutation keys. No sibling read is mislabeled as a new mutation. |
| Lost COMMIT / delayed cleanup | Deliberately lose the reply after the memory database commits, hold the driver until resolution, then hold unknown-fence settlement. Ownership does not return early; the final error remains WRITE_OUTCOME_UNKNOWN/UNKNOWN. Canonical recovery finds the durable block; no rollback/delete/notification is invented. |
| Known rollback | An acknowledged rollback followed by delayed local rollback cleanup retains SERVICE_UNAVAILABLE, with no committed block, false success or unknown-COMMIT claim. |
| Late privileged continuation | A delayed effect and completion-owner hook attempt repository mutation after expiry. Both are rejected before any connection/SQL dispatch; query counts do not increase. |
| Handler timeout | Mock the 8s handler timer while a real service's committed suspension notification is pending. Exactly one HTTP 503/WRITE_OUTCOME_UNKNOWN response is sent; late settlement invokes unknown, emits no second JSON/error response and preserves the suspended state. |
| Resources and nesting | Injected SQL timers are cleared, synthetic leases return only after settlement, ALS context is restored, and root/child deadlines keep the original parent/search/reservation minimum. No additional wrapper timer was introduced. |

Final focused command: `node --test tests/deadline-completion.test.js tests/deadline.test.js tests/safety-service.test.js tests/matchmaking-repository.test.js tests/db-admission.test.js` from backend. Result **106/106 PASS**, exit 0, 0 failed/cancelled/skipped/todo, 479.23ms. This includes the 23 new cases and the unchanged business-outcome regressions. The intermediate expanded run passed 105/105; the last case adds explicit coverage of expiry after the service callback returns but before the helper publishes its result.

Final complete command: `npm test` from backend. Result **259/259 PASS**, exit 0, 0 failed/cancelled/skipped/todo, 9,007.47ms. All original 236 cases remain present, with only the three strengthened outer-scope expectations described above. The Phase 0 authentication/session/socket unit tests passed unchanged. The intermediate complete run passed 258/258 before the final resolution-window case was added.

No live database query, integration test, benchmark, EXPLAIN, DDL/migration, audit network call or real application startup ran in this correction. Loopback HTTP in deterministic unit tests and isolated startup with stubbed SQL are offline checks. The prior live 1/1, 8/8 and 78/78 PASS evidence remains historical and was neither rerun nor reclassified.

### Preservation, review artifact and remaining approval

Starting checkpoint: main at `e7c1f5a082460d41ca8b56e602a159f91bd88856`, empty index, 41 existing status entries including the user's untracked review ZIP. All 78 existing files, including both ignored real environments and that ZIP, were hashed before edits. The correction modifies only five checkpointed files and adds the single new deterministic test file listed above; 73 checkpointed files remain byte-identical. Index bytes and HEAD remain unchanged. Final working-tree inventory is eight previously modified tracked files plus 34 untracked files (42 entries); nothing is staged. The previous review ZIP is preserved and is not a newly validated/reissued bundle.

The isolated correction patch is `%TEMP%/chatzy-completion-review-Nojxk4/deadline-completion-review.patch`, relative to this task's starting uncommitted tree, not HEAD. Its directory also holds the before snapshots, reproducible test logs, preservation evidence and review manifest. The patch contains only the six listed files and no real environment, credentials, ordinary user data, dependency directory or earlier unrelated changes. A reverse dry-run and privacy/whitespace checks verify it against the final tree without applying or staging it.

Fresh targeted live validation is required before final implementation approval because acknowledged-COMMIT bookkeeping and repository completion boundaries changed, even though SQL and native ownership/disposal logic did not. After independent patch review and explicit authorization, run the existing targeted concurrent-reporting file once with its existing dedicated-database/TLS/schema preflight, fresh exact synthetic scope, stable-key settlement/reconciliation, fingerprint verification and definitive cleanup. Do not treat this offline patch as a fresh live acceptance pass or automatically repeat until passing. Any further full live regression gate must be separately authorized. No such run is performed here.

Residual limits: arbitrary non-SQL effects are cooperative and can remain pending beyond the response deadline; the correction rejects their eventual late success rather than claiming forced cancellation. Unknown settlement and notification/fence responsibility can outlive a response. Real integrated fences must support retaining/escalating uncertainty when their asynchronous completion is late; the current foundation uses injected seams only. Commit provenance here is transient internal context metadata, not new persistent recovery infrastructure. Native network/driver timing and future actual reservation/room/publication behavior are not proven by these offline tests. Matchmaking remains disabled, with no staging, commit, push, deployment, GitHub mutation or Step 1.3 work.

## 2026-11-26: Accepted completion patch, single controlled live acceptance

This is new validation under the user's explicit authorization after independent acceptance of the six-file correction. It supersedes the preceding section's pending targeted-live requirement, but does not grant Step 1.2 completion approval or authorize Step 1.3. No implementation, test, harness, schema, migration, dependency, environment or frontend edit was made in this task. Only this validation report is updated.

### Preservation and prerequisites before any connection

The current tree was reconstructed against the correction's saved before snapshots. Its exact six-file patch matched SHA256 `94e496495a57b8c7dd7eadca37990130f2a9cfe16dfc6f46f49fed58fc21222d`. All unrelated checkpoint hashes matched, including both real environments and the user's existing review ZIP. Branch main, HEAD `e7c1f5a082460d41ca8b56e602a159f91bd88856`, empty index and index bytes were unchanged. No unexpected added/modified/missing file, recovery manifest or previous unit/live/browser worker was present.

The four authoritative documents were reviewed with their deadline, scope, settlement and acceptance requirements. Local configuration was loaded without importing the database pool: development mode, database chatzy, MATCHMAKING_ENABLED=false, certificate and hostname verification enabled, TLS minimum 1.2. Credentials and authentication secrets were not displayed. Both real environments remained ignored and untracked.

The complete offline suite ran exactly once, with live opt-ins disabled and no live worker executing concurrently:

```text
cd backend
npm test
```

New result: **259/259 PASS**, exit **0**, 0 failed/cancelled/skipped/todo, **7,598.12ms**. All 23 completion cases executed. The successful original duplicate receipt, known rollback/lost COMMIT, canonical reconciliation, fresh authorization, parent-deadline and reservation regressions remained enabled and passed. No required assertion was changed. Offline temporary manifests were cleared and process inspection confirmed zero relevant workers before live launch. Exclusive offline/live attempt records outside Git prevent accidental repetition.

### One authorized live command and unchanged ceilings

The following test command ran exactly once, after the offline suite and temporary-manifest checks finished:

```powershell
$env:CHATZY_FOUNDATION_INTEGRATION = '1'
node --test --test-concurrency=1 tests/foundation-live/concurrent-reporting.test.js
```

New result: **1/1 PASS**, exit **0**, 0 failed/cancelled/skipped/todo, **61,526.23ms** including setup, preflight, assertions and cleanup. No SERVICE_UNAVAILABLE, NOTIFICATION_PENDING or other failure was accepted as a duplicate. No live retry, full foundation file, Phase 0 integration/browser suite, extra database probe, startup or dependency audit ran.

The existing harness remained byte-identical: pool limit 8; at most two concurrent writers; maximum 600 tracked workload SQL calls and 600,000ms workload time; existing total tracked-query cleanup ceiling 800; 45s worker-drain bound; diagnostic limits 16,384 events/256 per operation. Repository SQL retains a 3,000ms whole-call guard and each standalone business operation an absolute 8,000ms parent. Existing fixture/preflight/cleanup SQL timeout settings were not changed.

Before fixture writes the unmodified harness verified DATABASE()=chatzy, TiDB identity, pessimistic transaction mode, required columns and indexes, certificate/hostname-validating TLS and authorized encrypted connections. It captured before fingerprints for all six tables. The observed protocol was **TLSv1.3**. Current DDL hashes also match all six historical approved schema hashes. Exact ownership and stable keys were durably registered before writes: four unique synthetic users/sessions, one match/creation key, and each of three report-attempt IDs, including the authorized duplicate and rejected stranger attempt. No block or review fixture was created. Operation intents were persisted before dispatch, within the unique synthetic deployment/domain scope.

### Healthy acceptance and timing evidence

PENDING creation, activation and trusted same-epoch publication all completed. The ordered reporting outcome was **COMMITTED_INSERT**, then **AUTHORIZED_DUPLICATE**, with both workers fulfilled. The unchanged test deep-compared the entire original receipts and checked the stored category against the returned original category. Both comparisons passed. An actual scoped SELECT found **exactly one durable report**.

The creator ran one persistent quota query and one report INSERT; the duplicate ran neither. Across both successful requests: **one quota query, one quota-consuming insertion, one durable row**. Each report transaction took both canonical participant user locks and the exact actor session lock, ran fresh actor authorization after locking and again before COMMIT (two completed checks per request), and completed pre-COMMIT/publication-participation validation. The expected stranger attempt failed MATCH_NOT_FOUND before a mutation/transaction and disclosed no context. No block, review/suspension or termination operation was invoked; the unchanged final match-state assertion verified ACTIVE. No account/session UPDATE or safety-sanction path is part of this executed reporting call graph.

| Business operation | Parent entry through settlement ms | BEGIN through COMMIT ms | SQL calls | Slowest observed SQL wall time ms |
| --- | --- | --- | --- | --- |
| PENDING creation | 3,910.85 | 3,905.58 | 10 | 772.50 |
| Activation, including preread | 3,037.16 | 2,628.11 | 10 | 706.25 |
| Trusted publication marker, including preread | 1,839.03 | 1,597.76 | 7 | 423.87 |
| Creator report, including preread | 2,780.44 | 2,578.25 | 10 | 431.71 |
| Authorized duplicate, including preread | 4,595.89 | 4,197.10 | 8 | 2,160.15 |
| Expected stranger-context denial | 447.52 | No transaction | 1 | 446.12 |
| Final ACTIVE read | 225.84 | No transaction | 1 | 225.37 |

All **47 repository SQL calls** completed within their approved whole-call guards, with positive native remaining timeouts no greater than 3,000ms. All **88 tracked SQL calls**, including fixture/cleanup calls, had observed query wall times below 3,000ms; the maximum was **2,160.15ms**, the duplicate's first user-lock SELECT. Independent preflight/fingerprint queries use the unchanged harness settings and are outside those tracked timing observations; no unmeasured server-execution duration is inferred.

Every business operation's lease records carry an approximately 8,000ms parent allowance (floating-point tolerance below 0.001ms), with the same parent-origin timestamp across its preread and transaction. Every recorded completion was before that original deadline. The duplicate entered its first user-lock query with **7,381.68ms** remaining; its COMMIT began with **3,605.73ms** remaining and completed in **201.47ms**. The creator's COMMIT took **218.92ms**. No nested reset or completion-boundary expiry was observed.

These are client-observed wall times, including driver preparation/queueing, scheduling, network and server work. They are not isolated database execution or pure row-lock wait; pure lock wait remains UNKNOWN. Separate standalone create/activate operations do not demonstrate a future complete reservation within the original shared 5s lease.

### Settlement, exact cleanup and six-table preservation

All **50 tracked operations** settled and all **54 leases** were safely RELEASED. Pending acquisitions, unresolved leases/outcomes and dropped observations were **zero**. The target process exited after pool shutdown, and subsequent process inspection found zero relevant workers. There were **five acknowledged transaction COMMITs**, **zero ROLLBACKs**, no lost-COMMIT/unknown classification and no reconciliation required. Logical settlement totals, including fixture/cleanup commands and the read-only duplicate COMMIT, were **29 COMMITTED / 21 NOT_DISPATCHED**. NOT_DISPATCHED means no mutation for those operations; it does not mean no SELECT was performed. The only rejected logical worker was the expected MATCH_NOT_FOUND stranger check, definitively settled without mutation.

Cleanup drained admission/workers, confirmed outcomes, then deleted only manifest-owned synthetic identities in the existing dependency order: report IDs, blocks (none), match/creation/scope, owned sessions, exact OTP email keys (no OTP had been inserted), and exact user/email/domain triples. All preallocated report IDs were checked absent, including those that never inserted. Cleanup verified **zero exact fixture records remaining**.

| Table | Before rows | After cleanup rows | Row fingerprint | DDL fingerprint |
| --- | --- | --- | --- | --- |
| users | 0 | 0 | Identical | Identical |
| verification_otps | 0 | 0 | Identical | Identical |
| auth_sessions | 0 | 0 | Identical | Identical |
| matches | 0 | 0 | Identical | Identical |
| user_blocks | 0 | 0 | Identical | Identical |
| user_reports | 0 | 0 | Identical | Identical |

Both full before/after SHA256 fingerprint objects are retained in the private evidence artifact. Legacy schema/count preservation passed. Only after definitive settlement, exact absence, all six fingerprint comparisons and the completed diagnostic flush was the recovery manifest removed. Deferred evidence flush completed in **6.44ms**; no unresolved fixture or recovery manifest remains. Cleanup did not modify another database or any unrelated row/schema.

### Artifacts, privacy, Git and disposition

New private evidence: `%TEMP%/chatzy-foundation-evidence-30ffdae9-2f24-43b2-8349-8b53a14cd109.json`, SHA256 `e13fa1cf14f132b986b8e74611960207c45013be7c285440dd7762144526dd52`. Completed-flush receipt: the matching `-flush.json`, SHA256 `3f167f8d493bcad63d0a4c8cae555e9c021fb1699ae0ca78b7e644c861fa0baf`. Attempt seals, checkpoint, offline/live logs, measured acceptance summary, final privacy/preservation evidence and process checks are under `%TEMP%/chatzy-final-targeted-15FFC0`, outside Git. The evidence contains phase labels/timings and row/DDL hashes, not credentials, tokens, SQL parameters or ordinary user records.

Two auxiliary result-extraction errors (stdin character encoding and a module-mode mismatch) were corrected by parsing already saved output. The actual npm-test exit was 0 and the actual targeted-test exit was 0; neither command was repeated. These helper errors do not change any test outcome or authorize new workload.

Final preservation checks retain main and the baseline HEAD, an empty byte-identical index, 42 existing status entries (eight previously modified tracked files plus 34 untracked files), and ignored/untracked real environments. Of 79 checkpointed files, only this authorized validation report changed; all other 78, including the accepted implementation/tests, three other specifications, real environments, lockfiles, migrations/schema, frontend/favicon and existing review ZIP, remain byte-identical. No repository file was added or removed. The approved patch artifact itself remains unchanged. Privacy scans and tracked/untracked text whitespace checks passed with zero configured-private-value/token/private-key findings; no secrets were exposed or committed.

**This single targeted acceptance gate passed with no new implementation or cleanup blocker. Step 1.2 remains subject to independent final approval, not automatically complete.** Historical 236/236, earlier live 1/1, full foundation 8/8 and Phase 0 78/78 evidence is preserved; only the new offline 259/259 and targeted 1/1 measurements above were executed under this authorization. Real integrated notification/fence behavior, end-to-end reservation timing, engine, sockets/rooms and frontend matching remain outside this test's claims. Matchmaking remains disabled. No full regression expansion, staging, commit, push, deployment, GitHub mutation or Step 1.3 work occurred.

## 2026-11-26: Final regression/completion gate stopped after foundation failure

The user authorized one complete foundation file, then Phase 0 live/browser regressions only after successful foundation cleanup, followed by audit/startup/preservation gates. The previously successful standalone targeted file was explicitly excluded from repetition. The accepted source version was retained throughout. The new failure below does not relabel any historical successful run, including the accepted correction's offline 259/259 and standalone targeted 1/1 PASS.

### Gate disposition and exact commands

| Gate | New result | Exit / execution status |
| --- | --- | --- |
| A. Git/source/environment/worker preflight | PASS: main, baseline HEAD, empty unchanged index, exact accepted implementation/tests, no new/missing/unexpected source file, no existing fixture manifest/browser profile/test worker | Static checks exit 0 |
| A. Dedicated database/TLS/schema preflight | PASS: chatzy, development/disabled configuration, certificate and hostname verification, TLSv1.3, TiDB pessimistic mode, required schemas/indexes, all six fingerprints identical to the prior cleaned targeted baseline | Read-only check exit 0; 37 queries, no DML/DDL |
| B. Full foundation file, once | FAIL: 3 counted tests, 1 passed/2 failed, 0 cancelled/skipped/todo; first business subcase passed, concurrent reporting failed and failed its parent | Exit 1; 37,118.97ms |
| C. Phase 0 live/browser suite | NOT RUN: B did not pass | No invocation/exit code; no claimed new 78-case result |
| D. Backend npm audit | NOT RUN: stopped after B | No invocation/exit code; no claimed new severity counts |
| D. Real disabled startup/health/admin-router gate | NOT RUN: stopped after B | No actual application startup or HTTP health request; no claimed new health result |
| D. Complete worker/pool/profile/manifest cleanup | PASS after definitive failure settlement and exact cleanup | All 50 operations/56 leases settled; no remaining worker/profile/manifest |
| D. Six-table data/schema preservation | PASS from the suite's final cleanup fingerprints, matching the initial read-only preflight | All six row and DDL hashes identical; zero before/after rows |
| D. Accepted policy/source preservation, privacy and whitespace | PASS: unchanged 3s SQL / 8s parent / original 5s reservation / 8s handler / 10s client policy; source and test checksums unchanged | Static checks exit 0; zero secret/whitespace findings |
| E. Documentation | This section records the failed gate, safe settlement and the remaining unexecuted gates | Only docs/phase1-step1.2-validation.md changed |

The only live test command in this task was:

```powershell
$env:CHATZY_FOUNDATION_INTEGRATION = '1'
node --test --test-concurrency=1 tests/foundation-live/foundation.test.js
```

Its attempt was sealed before invocation and it was not repeated. The glob-based package script was not used, because it would also run the excluded standalone targeted file. No offline suite was rerun or run concurrently. No performance benchmark, stress run, EXPLAIN, migration or dependency installation was performed.

The runner's two failures are the one concurrent-reporting subtest and the enclosing parent, not two independent report failures. The required total was eight counted tests (parent plus seven subtests). Five later subtests (administrative review, blocks, injected COMMIT-reply loss, suspension and retention) were not started because the existing stop guard threw immediately. Although Node reports zero skipped tests, the eight-test completion gate was not satisfied. Existing assertions remain byte-identical.

### Observed failure and bounded interpretation

The canonical/idempotent PENDING creation, conditional ACTIVE transition, denied publication without proof, trusted publication and scope-isolation subcase passed in 7,588.41ms. The concurrent-reporting subcase then failed after 4,778.82ms.

| Report attempt | New observed result | Final settlement |
| --- | --- | --- |
| report-18 | FULFILLED in 1,775.91ms; report INSERT dispatched; COMMIT acknowledged; original result preserved | COMMITTED |
| report-19 | REJECTED with DB_OPERATION_TIMEOUT/503 in 4,773.60ms; failed during canonical user locking, before session authorization/report INSERT/COMMIT | RECONCILED_NO_MUTATION |

The failure phase was **LOCK_USER_SUBSEQUENT**, the second distinct user lookup in `MatchmakingRepository.lockUsers` at backend/src/matchmaking/repository.js:73:

```sql
SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE
```

The failed request's first canonical user lookup completed in **1,399.51ms**. It entered the second lookup approximately **1,763.57ms** into its request, with **6,237.30ms** remaining in the original 8s parent and a native/whole-call SQL limit of **3,000ms**. The recorded failed command interval was **3,008.93ms**, through transport error/settlement. The caller retained DB_OPERATION_TIMEOUT; the driver observation after disposal was PROTOCOL_CONNECTION_LOST. The original parent allowance was not exhausted, reset or extended. No failed-request report write or COMMIT was dispatched.

The approximately 8.93ms beyond the SQL cap in the recorded driver interval is not a larger allowed SQL budget or proof of continued successful execution: the guard stopped business work and admission retained ownership through disposal. Client wall time combines driver scheduling/preparation, network/server work and settlement. A connection-loss observation on this timeout/disposal path does not establish an independent network outage. Pure lock wait and isolated database execution time remain unmeasured; neither lock contention, SQL/index suitability, the network, provider nor the completion patch is established as the cause. No new diagnostic database query was issued to infer one.

Because settledConcurrent received a rejection, the healthy dual-success/receipt-equality/durable-row assertions that follow it were not reached. This run therefore has no successful authorized-duplicate acknowledgement and does not pass the healthy acceptance requirement. The creator's committed receipt remains real; it is not relabeled rollback. The earlier successful standalone targeted result remains a distinct PASS and cannot replace this failed regression gate.

### Definitive settlement, reconciliation and exact cleanup

The existing helper drained both submitted workers before surfacing their error. The timeout path disposed the failed connection while retaining its ownership; no report INSERT or COMMIT was issued by that attempt. The harness still treated its interrupted transaction conservatively rather than inferring rollback from timeout/transport closure. Before deletion, canonical exact-key `reconcileSafety` locked the required users/session and read the reporter/match outcome. It found the creator's original report with a different preallocated ID from the failed attempt, definitively classifying the failed attempt as **NO_MUTATION**. No replacement write/retry or compensating deletion was used to represent the creator as failed.

All **50 tracked operations** settled. All **56 connection leases** were safely disposed of: **55 RELEASED / 1 DESTROYED**. Pending acquisitions and unresolved outcomes/leases were zero. Logical settlement totals after reconciliation were **29 COMMITTED / 19 NOT_DISPATCHED / 1 ROLLED_BACK / 1 RECONCILED_NO_MUTATION**. There were **six acknowledged transaction COMMITs**, including read-only/current-read commits, and **one acknowledged ROLLBACK** from the deliberately rejected untrusted-publication check in the first passing subcase. The failed report is not asserted to have an acknowledged rollback. The later synthetic lost-COMMIT regression case was not executed.

Only after current-read reconciliation and definitive settlement did cleanup remove the exact registered synthetic report IDs, match/creation/deployment key, four owned sessions, exact OTP email keys and four owned user/email/domain identities. No block/review fixture had been created. Both preallocated report IDs were checked absent, including the one that never inserted. Cleanup used **102 tracked SQL calls total**, within the unchanged 600-workload/800-total-cleanup ceilings, and reported **zero remaining exact fixture records**. Independent harness preflight/fingerprint queries are outside this tracked count.

| Table | Initial preflight rows | After cleanup rows | Row hash / DDL hash |
| --- | --- | --- | --- |
| users | 0 | 0 | Both identical |
| verification_otps | 0 | 0 | Both identical |
| auth_sessions | 0 | 0 | Both identical |
| matches | 0 | 0 | Both identical |
| user_blocks | 0 | 0 | Both identical |
| user_reports | 0 | 0 | Both identical |

The suite's own before/after fingerprints matched, and its final six-table fingerprint object also exactly matched this task's separate initial read-only preflight. Legacy schema/count preservation passed. The completed diagnostic flush took **6.10ms**. The recovery manifest was removed only after settlement, exact absence checks, all fingerprint comparisons and completed evidence writes. The pool closed and the test process exited. Final read-only process/filesystem inspection found **zero relevant test/backend/browser workers, browser profiles or unresolved recovery manifests**. No further live database operation or test was started after the failed gate's existing safe cleanup.

### Evidence, preservation and remaining blocker

The private suite evidence is `%TEMP%/chatzy-foundation-evidence-204671c4-a106-49bb-82b8-757d04c2f120.json`, SHA256 `09ea141828cb6e1df90bea6059968cf84dd30b83881aabd80d4c6854adeac48b`, with its completed `-flush.json` sidecar. The new checkpoint, read-only preflight fingerprints, single-attempt seal, actual runner log/exit summary, compact failure/settlement evidence and privacy/preservation checks are under `%TEMP%/chatzy-step12-final-gates-DiKOuq`, outside Git. Diagnostics contain phase labels and safe error codes rather than credentials, tokens or SQL parameters. No ordinary user data was read into the report; six-table snapshots store hashes/counts only.

The final accepted source, tests and three other authoritative specifications are byte-identical to the protected starting tree. The only changed file is **docs/phase1-step1.2-validation.md**. All other 78 of the 79 checkpointed files, including real environments, both lockfiles, migrations/schema, frontend work/assets/favicon and the existing review ZIP, remain unchanged. Branch main and HEAD `e7c1f5a082460d41ca8b56e602a159f91bd88856` remain unchanged; the index is empty and byte-identical. The 42-entry status inventory remains eight previously modified tracked files and 34 untracked files; no repository file was added or removed. Environments remain ignored/untracked. Privacy scans and tracked/untracked text whitespace checks pass with zero findings. Historical successful and failed evidence is retained accurately.

**Step 1.2 is NOT ready for final independent approval.** The blocking result is the failed required foundation regression; Phase 0 live/browser, backend audit and real disabled-startup/health gates remain unexecuted. The initial configuration check still confirms matchmaking disabled, but it is not a substitute for the unexecuted real-startup gate. This failure needs independent review and further authorization before choosing any correction or another live run. No production defect or corrective SQL/deadline change is established by the saved timing alone. No source change, assertion relaxation, automatic retry, standalone targeted repeat, pool/deadline increase, deployment, staging/commit/push, GitHub mutation or Step 1.3 work was performed.

## 2026-11-26: Independent read-only investigation of the second user-lock timeout

Scope: source, installed driver code and preserved sanitized evidence only. No TiDB connection/query, test execution, benchmark, EXPLAIN, retry, configuration change or source/test/dependency edit was performed. This section is appended without editing preceding documentation. The best-supported decision is **D: correct fail-closed behavior with insufficient evidence to identify the latency source**. This does not pass the failed healthy-concurrency acceptance gate or complete Step 1.2.

### Evidence provenance and integrity

All four evidence files were present and their full-byte SHA256 digests matched the previously recorded values before analysis:

| Evidence | Private artifact | Verified SHA256 |
| --- | --- | --- |
| Latest failed full foundation | `%TEMP%/chatzy-foundation-evidence-204671c4-a106-49bb-82b8-757d04c2f120.json` | `09ea141828cb6e1df90bea6059968cf84dd30b83881aabd80d4c6854adeac48b` |
| Accepted correction's successful targeted run | `%TEMP%/chatzy-foundation-evidence-30ffdae9-2f24-43b2-8349-8b53a14cd109.json` | `e13fa1cf14f132b986b8e74611960207c45013be7c285440dd7762144526dd52` |
| Successful 24 November full foundation | `%TEMP%/chatzy-foundation-evidence-53508a90-a05b-4dd3-8828-509cf02ef57e.json` | `7f4c5a0ffa4deafc1abbc36f1c7abdc83f574165dc8b2abe98dafd717872b7b2` |
| Earlier controlled latency diagnostic | `%TEMP%/chatzy-latency-diagnosis-kyl84p/evidence.json` | `62b7306fdb412ae3fb802dd652da2cbbef40367f78488661cdfab2527dc46aa1` |

The failed run's sanitized console notice names the same evidence/flush files. Its COMPLETED flush receipt matches the evidence's flush-start offset and the console's completed duration. The retained console log SHA256 is `5c908dcf1b6e4994c963b55e94b0c74a27bce50aee3f3bc1189435810f69bf68`; the flush sidecar SHA256 is `4f318d56495f2a31119a9531cf06079d547940982ab7ae44fe37f298078d6bb1`. The original runner log/exit record says exit 1, 3 counted tests, 1 pass/2 failures, matching the failed case and parent. The cleanup notice and evidence agree on 102 tracked SQL calls, TLSv1.3, zero remaining fixtures and preserved fingerprints.

Current production/test/harness files match the failed run's protected checkpoint and accepted correction. The evidence hashes establish consistency with the retained records, not independent server-side attestation. The privacy-oriented diagnostic intentionally omits operation keys, SQL parameters, physical-connection aliases and row identities. The recovery manifest was correctly removed after settlement, so it is not available to independently reconstruct literal UUID-to-query bindings. Those omissions constrain the conclusions below.

### Exact operation and correlated timeline

The two requests are creator **A = report-18** and failed contender **B = report-19**. Both call the repository report method from foundation.test.js:27. The failing phase is the second iteration of repository.js:70-76, using this unchanged parameterized template:

```sql
SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE
```

All table timestamps below are the original recorded `startOffsetMs`/`endOffsetMs`, in milliseconds relative to the SAME FoundationTracker monotonic origin within this failed run. They are not UTC/server timestamps or cross-run comparable absolute clocks. Values are displayed to four decimals. Admission subintervals overlap their containing acquisition interval and must not be added together. REQUEST_ADMISSION records tracker intent registration; the helper's earlier report-ID allocation/ownership save is not separately timed.

| Phase | A: recorded start -> end | B: recorded start -> end |
| --- | --- | --- |
| Operation record begins | 11324.4791 | 11327.3642 |
| REQUEST_ADMISSION / durable intent | 11324.5363 -> 11325.3221 | 11327.3821 -> 11328.1993 |
| Preread lease acquisition, aggregate | 11325.9449 -> 11329.7813 | 11328.3526 -> 11329.8889 |
| Preread logical admission | 11325.9890 -> 11328.4353 | 11328.3625 -> 11328.4727 |
| Preread physical connection acquisition | 11328.8808 -> 11329.6445 | 11328.9325 -> 11329.6556 |
| Initial match SELECT | 11330.0354 -> 11467.4839 | 11330.5312 -> 11570.7654 |
| Preread connection release | 11467.5354 -> 11467.5540 | 11570.8172 -> 11570.8356 |
| Transaction lease acquisition, aggregate | 11467.8342 -> 11468.0132 | 11570.9859 -> 11571.2526 |
| Transaction logical admission | 11467.8495 -> 11467.8776 | 11570.9980 -> 11571.0246 |
| Transaction physical acquisition | 11467.9253 -> 11467.9941 | 11571.0812 -> 11571.1846 |
| BEGIN PESSIMISTIC | 11468.1097 -> 11595.7311 | 11571.3436 -> 11690.9743 |
| First canonical user SELECT | 11596.3722 -> 11728.7146 | 11691.2956 -> 13090.8036 |
| Second canonical user SELECT | 11728.8760 -> 11872.1547 | 13090.9330 -> 16099.8584, FAILED |
| Actor session lock | 11872.2401 -> 12006.9503 | Not reached |
| Locked actor authorization | 12007.0382 -> 12007.0750 | Not reached |
| Locked match SELECT | 12007.1989 -> 12141.7861 | Not reached |
| Publication/participation check | 12141.8696 -> 12142.1105 | Not reached |
| Existing reporter/match report lookup | 12142.2596 -> 12415.0728 | Not reached |
| Persistent quota SELECT | 12415.2005 -> 12698.4000 | Not reached |
| Report INSERT | 12698.6043 -> 12960.6934 | Not reached |
| Pre-COMMIT validation | 12961.1356 -> 12961.1736 | Not reached |
| Repeated actor authorization, inside preceding validation | 12961.1526 -> 12961.1707 | Not reached |
| COMMIT | 12961.2347 -> 13100.2366, ACK observed | Not dispatched |
| Explicit ROLLBACK | None required | None acknowledged/dispatched on the disposed connection |
| SQL-watchdog fire / transport-disposal request / stream close | Not recorded; not required on A | Exact timestamps not recorded |
| Final wrapped connection release/destroy marker | RELEASE 13100.3546 -> 13100.3718 | DESTROY 16100.7484 -> 16100.8655 |
| Worker settles | 13100.3924, FULFILLED/COMMITTED | 16100.9606, REJECTED/DB_OPERATION_TIMEOUT |

A's parent origin is 11325.6081; B's is 11328.2283. Each recorded preread/transaction lease retains its own original 8,000ms allowance. B entered the failing call with 6,237.2953ms remaining. Its parent expiry is 19328.2283 (arithmetic from the recorded origin/allowance), well after worker settlement. This is a per-SQL failure, not an eight-second-parent expiry.

The following arithmetic uses recorded endpoints, not invented events: B's second logical call starts **9.3036ms before** A's COMMIT phase finishes. **2,999.6218ms** of the failed phase occurs after that COMMIT-completion marker. B's successful first lookup completes 9.4330ms before the same marker. A pending client COMMIT response does not measure whether a server row lock is still held. No per-row lock-release timestamp exists, so the 9.30ms overlap cannot establish a three-second wait on A's second row.

The next business operation, exact-key reconcileSafety, starts at 16104.4393 and settles at 17181.0131, after BOTH reporting workers have settled. It cannot have caused the preceding delay. It preserves A's original report and classifies B as NO_MUTATION before cleanup.

### Lock order, shared resources and sequencing questions

| Question | Source/evidence answer and limit |
| --- | --- |
| Same reporter, match and canonical union? | Source-implied yes: both closures call h.report(active, category) with default who=0; foundation-live.js:71/99-101 constructs the same actor/session from users[0] and the same active match. Only category and preallocated report ID differ. Both repository paths derive the union from the same match participants plus that reporter. Literal run-time IDs/parameters are not recorded, so no independent on-wire identity comparison is possible. |
| Same sorted order? | Source-implied yes: repository.js:6 uses validated unique UUID strings and sort(); lockActors takes the full participant/actor union before lockSessions. Actor duplication adds no third user. The active row was created canonically and its relation is checked. No source path mutates these IDs during the case. |
| Same first row? | Expected yes under those unchanged inputs, sorted union and a single held transaction connection. The trace records FIRST/SUBSEQUENT counters, not row aliases/result keys, so actual first/second bound-row identity cannot be independently demonstrated from the artifact alone. |
| Who completed the user queries first? | A's first and second driver API calls complete at 11728.7146 and 11872.1547; B's first completes at 13090.8036 and B's second fails. These are client completion observations, not timestamps of initial server lock acquisition. |
| Was A still holding a user lock during B's second call? | Not directly measurable. The call begins 9.3036ms before A's recorded COMMIT completion. With equal first-row inputs and ordinary blocking FOR UPDATE semantics, B's completed first lookup is consistent with A's first lock already becoming available before A receives its reply. It does not independently establish the second row's release time. No evidence shows A holding it for the failed interval, and most of the interval is after A's COMMIT completion. |
| Any other synthetic locker? | None is shown by the recorded run or executed source at that time. Both createPending operations and activate/trusted publication committed; the untrusted-publication attempt rolled back; all prior workers/leases settled. The last preceding read settles at 11318.7704, before A starts. Fixture inserts were awaited/autocommitted; warm acquisitions released their leases. Admin/block/suspension/retention cases never started. Cleanup/reconciliation begins later. External sessions/server state were not observed and cannot be excluded by a client trace. |
| Does the phase mean the second SQL dispatch? | It accurately identifies the second LOGICAL user-lock execute() call in this report transaction: queryPhase checks the lease counter before wrapPool increments it, and this report union contains two users. beforeQuery is synchronous and the recorded budgets were not exhausted. The event starts before mysql2 execution/command queueing, however; it is not proof that an Execute packet reached TiDB or that a row lock was acquired. |
| Could it be slow without row-lock contention? | Yes: driver queue/preparation, scheduling/GC, packet/network/server processing or disposal/error delivery could contribute to the observed envelope. No measurements apportion those components in this run. This is a list of unresolved possibilities, not a demonstrated root cause or claim of provider outage. |

DatabaseAdmission holds the transaction's captured connection across the whole sequential lock loop. Its two foreground slots allow both reports but forbid a nested lease. Acquisition observations are sub-millisecond for both transaction physical leases and do not show connection-pool starvation. The tracker retains no stable physical-connection alias/server transaction ID, so driver connection identity is inferred from the lease contract rather than independently correlated on the server.

The earlier subcase was fully awaited: createPending-11 ends at 6210.8986, idempotent createPending-12 at 7179.6848, activate-13 at 9046.3511, the denied publication/RB at 9884.0394, trusted publication at 11001.4143 and the final two nonlocking reads at 11167.4561 / 11318.7704. Their leases are settled before either report. There is no evidence of another test or synthetic transaction overlapping this reporting pair. That does not prove the absence of an external TiDB client or attribute shared-instance latency.

### Timeout origin and driver/application boundaries

**The application whole-call SQL watchdog is the timeout source supported by the accepted source and recorded state.** The exact watchdog-fire instant is not directly logged. The distinguishing path is:

1. deadline.js:73 fixes the earliest per-call/parent end, and :88 schedules stop(expired()) before the driver promise is invoked. For this call the independent 3s bound wins over B's remaining 6.237s parent.
2. stop at :82-86 initiates control.destroy(), rejects with FoundationError(DB_OPERATION_TIMEOUT), and does not release ownership. No signal/validity cancellation was configured for these direct repository calls.
3. db-admission.js:66-80 requests native stream destruction with code PROTOCOL_CONNECTION_LOST, awaits confirmed close, then invokes the wrapped connection.destroy(). The native awaited command therefore can reject with that disposal error while the caller retains the watchdog's DB_OPERATION_TIMEOUT.
4. repository.js:52-66 waits for settlement and preserves an existing FoundationError. A plain native PROTOCOL_CONNECTION_LOST or PROTOCOL_SEQUENCE_TIMEOUT would instead map to SERVICE_UNAVAILABLE here. The observed operation error is DB_OPERATION_TIMEOUT, with a failed native command and no COMMIT/write.

A pre-dispatch monotonic rejection would not have entered the recorded driver call. An ordinary after-result/completion check would follow a completed result, unlike this FAILED native command, and the parent had not expired. No parent-budget-expiry event is recorded. The native mysql2 timer's expected code is PROTOCOL_SEQUENCE_TIMEOUT, which is absent. These facts distinguish this occurrence from the other timeout paths without inventing a missing timer event. There is no ER_LOCK_DEADLOCK or ER_LOCK_WAIT_TIMEOUT observation establishing a database deadlock/lock-wait timeout.

The locally installed mysql2 version is **3.24.6**, matching package-lock.json. Current driver code confirms: base/connection.js:869-885 queues Prepare and Execute; commands/prepare.js:46-62 returns an existing cached statement on HIT or writes Prepare on MISS; commands/execute.js:47-73 arms its native timer only at Execute.start(), then sends the packet. commands/query.js:347-369 supplies the native PROTOCOL_SEQUENCE_TIMEOUT error, reused by Execute. Command queueing before start and preparation are therefore covered by the application's outer guard, not solely by the native Execute timer. No dependency was installed/changed. Historical artifacts do not record a driver-version/file-hash attestation; current installed code cannot supply missing historical command events.

Both user lookups use the same template/options on the same transaction connection. The driver's statementKey (base/connection.js:1203-1204) depends on nestTables/rowsAsArray/SQL, not the UUID parameter or timeout. The completed first lookup would normally prime that key for the second, and no intervening repository SQL/cache invalidation is shown between these two calls. A cold second Prepare is therefore not established merely because the overall call is slow. Actual cache HIT/MISS, command enqueue/start/end, Execute timer arm/fire and packet timing are **not recorded** for this failed call. Neither a cache HIT nor MISS should be presented as measured fact.

The **3,008.9254ms** failed interval runs from the tracker API-call marker to its driver-error observation. It includes possible queueing/preparation/waiting and some timeout/disposal/error delivery. The subsequent **0.1171ms CONNECTION_DESTROY marker** is only the final wrapped destroy invocation AFTER the helper has awaited native stream close; it is not the duration of transport disposal. The **1.1022ms** from failed-phase end to worker settlement includes remaining local handling and that final marker, not a measured lock wait. The numerical difference 3,008.93 minus 3,000 is not a measured disposal duration or exact watchdog lateness, because actual SQL-call entry, timer fire, disposal request and stream-close timestamps are missing. No portion is labelled pure lock-wait or server execution time.

### Comparison with successful evidence

Only intervals for the same source-level user-lock template and role in the first concurrent-report pair are compared. These are descriptive observations from a few separate runs, not a reliability estimate or statistical sample.

| Run / role | First user call ms | Second user call ms | Second call begins relative to creator COMMIT phase end | Outcome |
| --- | --- | --- | --- | --- |
| Latest failure, creator A | 132.34 | 143.28 | Not applicable | COMMITTED |
| Latest failure, contender B | 1,399.51 | 3,008.93 through error | 9.3036ms before | DB_OPERATION_TIMEOUT; NO_MUTATION after reconciliation |
| Post-correction successful targeted, creator | 221.24 | 303.33 | Not applicable | COMMITTED |
| Post-correction successful targeted, duplicate | 2,160.15 | 389.49 | 0.7771ms after | Authorized duplicate, COMMITTED read-only transaction |
| 24 November successful foundation, creator | 688.42 | 135.23 | Not applicable | COMMITTED |
| 24 November successful foundation, duplicate | 2,000.97 | 176.08 | 0.7290ms before | Authorized duplicate, COMMITTED read-only transaction |

The failed run's first user call is shorter than in either successful contender; its second call is the outlier within these observations. A successful foundation contender also began its second call before the creator's client COMMIT completion. Thus the sign of that small overlap alone does not establish a sequencing defect or predict failure. Preparation/cache and server wait data are absent from all three foundation histories; different fixture/setup/connection histories prevent a causal cold/warm comparison.

The earlier controlled diagnostic did **not execute this user-lock statement**. It stored an estimated EXPLAIN for the same template, showing Point_Get on users' clustered PRIMARY(id), estimated 1.00 row. That historical plan supports the intended point-lookup/index suitability, but is neither a fresh plan nor an execution/lock-wait measurement of this failure. The two executed repository probes queried reciprocal blocks under BEGIN then deliberate ROLLBACK on one connection, with no competing writer. Their block-query wall times were **330.36ms / 158.43ms**; the first Prepare was a measured MISS taking **173.83ms**, the second a HIT taking approximately **0.023ms**. SELECT 1 baselines were **323.42ms / 147.00ms**. These different-template observations demonstrate that preparation can matter, not that it caused this user-query delay.

The earlier diagnostic had 22 SQL statements, one physical connection, no observer and acknowledged rollbacks, with no pending ownership. Required SLOW_QUERY columns were unavailable, so no server execution/lock-wait attribution was obtained. Its event-loop/GC measurements belong to that earlier run and cannot be transferred to this one. No live EXPLAIN or diagnostic was performed in this investigation.

### Engineering decision and smallest justified next step

| Candidate conclusion | Assessment |
| --- | --- |
| A. Demonstrated application defect needing a narrow fix | Not demonstrated. No differing canonical order, deadline reset, unauthorized late write or premature ownership release is shown. The healthy acceptance failure remains real. |
| B. Demonstrated harness sequencing/interference defect | Not demonstrated. All prior synthetic transactions/workers settled, the two reports are the only observed concurrent business work, and later cases/reconciliation do not overlap the failing call. Missing identity/command telemetry is an observability limitation, not proof of misdispatch. |
| C. Demonstrated database/driver/environment latency cause | Not established. The client call is slow, but no cache/queue/server-wait/network measurement isolates why. No deadlock or optimizer defect is evidenced. |
| D. Correct fail-closed behavior; latency source unresolved | Best supported. The SQL watchdog rejects, the creator's ACK remains committed, the failed request issues no report write/COMMIT, ownership settles and canonical reconciliation/cleanup resolves every fixture. This is not a successful duplicate response or Step 1.2 approval. |

The smallest justified next step is **independent review of a bounded test-only observability amendment, validated offline first**, rather than a speculative production correction. One proposed change is sufficient:

| Proposed change, not implemented | Evidence/rationale | Correctness and test impact | Architecture-policy revision |
| --- | --- | --- | --- |
| Extend the existing test observer with per-run connection/transaction aliases, canonical row aliases U1/U2, template/call sequence, command queue and Prepare HIT/MISS/start/end, Execute start/end/native timer, application-watchdog schedule/fire/cause, disposal-request and stream-close timestamps | Missing identity/command/timeout/transport events prevent separating the surprising second logical call into its components. Reuse the earlier diagnostic's scoped command-observer pattern and existing injected timer seams; store no raw IDs/SQL parameters/credentials. | Must be pass-through: no SQL, ordering, awaits, retries, budgets, connection count or assertions changed. Use bounded in-memory events and deferred flush. Deterministic doubles must prove labels/order, cache hit/miss, timer-source discrimination, late ownership and unchanged healthy duplicate/rollback/unknown outcomes. Existing seams must be shown to distinguish timer types unambiguously; if an additional source hook is needed, submit that narrowly for separate approval. Observers add overhead, so measure/bound it offline and disclose it. | None for observability with unchanged semantics. Implementation still requires independent review; no change or live execution is authorized here. |

After that separate review and explicit authorization, a single existing two-report fixture attempt with the same two writers/eight-connection ceiling, 3s SQL/8s parent/5s original reservation policy, stable keys and exact settlement/cleanup would collect those missing client measurements. It needs no new SQL, EXPLAIN, observer connection or stress workload. No automatic rerun should follow a failure. Client instrumentation alone may still leave network versus server execution/lock waiting unresolved; any provider/server telemetry would need its own feasible, separately bounded authorization rather than assuming the earlier unavailable SLOW_QUERY fields now exist. This is a proposed investigative sequence only, not an executed plan.

No canonical lock removal, weaker fresh authorization, timeout increase, 503-as-success acceptance or production correction is justified/proposed from these records. Independent review is requested before any amendment, correction or another live execution. Step 1.2 remains blocked and Step 1.3 remains unauthorized.

### Append-only preservation

The private analysis checkpoint and derived credential-free timelines/comparison/provenance records are under `%TEMP%/chatzy-readonly-lock-investigation-5eFebf`. They preserve the original evidence files unchanged. Branch main and HEAD `e7c1f5a082460d41ca8b56e602a159f91bd88856`, the empty index and its bytes are unchanged. Of 79 protected files, only this report has an appended section; its entire preceding content remains byte-identical. All other 78 files, including the accepted source/tests, environments, schemas/migrations, lockfiles, frontend/assets/favicon and review ZIP, remain unchanged. The 42-entry inventory remains eight modified tracked files and 34 untracked files. Environments remain ignored/untracked; no recovery manifest exists. Privacy and tracked/untracked whitespace checks pass with zero findings. No file was staged, committed or pushed, no deployment/GitHub mutation occurred, and no tests or database operations were run during this investigation.

## 2026-11-28: Targeted SQL timeout observer — offline patch for independent review

**Status: offline instrumentation implemented and verified; no live measurement authorized or performed.** Conclusion D remains unchanged: the historical failure closed safely, but its latency source is unresolved. Step 1.2 remains blocked and Step 1.3 remains prohibited. The historical 259/259 offline, targeted 1/1, earlier foundation 8/8 and Phase 0 78/78 successes remain historical successes; this patch does not reinterpret the later foundation failure as a healthy duplicate response.

### Exact incremental scope

This patch is relative to the existing uncommitted working tree at task entry, rather than a replacement for the complete Step 1.2 implementation:

| File | Effect |
| --- | --- |
| `backend/tests/helpers/driver-observer.js` (new) | Extract the existing diagnostic's mysql2 command hooks into one shared, test-only observer; also timestamp result/error callbacks and retain explicit unknown fields. |
| `backend/tests/helpers/latency-diagnostic.js` | Consume that shared observer instead of maintaining a second Prepare/Execute implementation. Existing diagnostic SQL, limits, recovery and authorization are unchanged. |
| `backend/tests/helpers/foundation-tracker.js` | Add bounded SQL/command/watchdog/transport/lease observations, fixed phase names and opaque correlation aliases, using the existing injected clock, timers and admission-control seams. |
| `backend/tests/helpers/foundation-live.js` | Supply the test observer's pass-through timers and optional event-loop histogram; stop the histogram during deferred flush or cleanup exit. No live assertions or workload changed. |
| `backend/tests/foundation-observer.test.js` (new) | Fourteen deterministic offline tests using the installed mysql2 command/cache code, an in-memory transport and controlled clocks. |
| `docs/phase1-step1.2-validation.md` | Append this validation record; preserve all preceding evidence. |

The reviewed production files `db-admission.js`, `matchmaking/deadline.js` and `matchmaking/repository.js` are byte-identical to task entry. SQL, authorization, canonical locking, COMMIT/rollback handling, quotas, retry policy, pool limits, schemas/migrations, dependencies and frontend files are unchanged. `tests/diagnostics/database-latency.js` was reviewed and is unchanged. No additional observer connection or SQL statement is introduced.

### Observation boundaries and interpretation

All new timestamps are milliseconds relative to the same tracker monotonic origin, including the injected deadline clock and driver callbacks. Fixed request labels identify the logical operation; C/L/T/Q aliases identify the physical connection, logical lease, transaction and SQL call. Canonical user locks carry their one-based ordinal and a bounded U alias, allowing two requests' row order to be compared without exporting the bound UUID. Transaction aliases begin at the observed BEGIN dispatch. Unsupported or absent observations remain `UNKNOWN`/`null`, never zero-duration estimates.

| Required observation | Recorded boundary / limitation |
| --- | --- |
| SQL-call entry | `sqlBudgetEntryMs` is the actual injected clock read used by `sqlCall` to fix its effective end, immediately before `control.track`. `entryBoundary` names this seam. The function's first instruction is not exposed: `functionEntryMs=null`. |
| Parent and SQL allowance | `parentDeadlineMs`, `parentRemainingAtEntryMs`, `sqlDeadlineMs` and `sqlRemainingAtEntryMs` use the inherited absolute context and actual scheduled timer delay. The latter is correlated with the clock read immediately preceding timer registration, not a newly started three-second window. |
| Driver API entry / completion | `apiEntryMs`, `apiResultMs` and `apiErrorMs`. Errors distinguish `DRIVER_API` from an existing `AFTER_QUERY_HOOK`, including the synthetic lost-COMMIT hook. |
| mysql2 enqueue | Each Prepare/Execute/Query command records `enqueueMs` and the captured request, connection, lease, transaction and Q alias. Capture does not depend on the async context of a later socket callback. |
| Prepare | Native `startMs`/`endMs` and measured `HIT`/`MISS` from the installed driver's cache-return path. No cache result is inferred from query similarity. |
| Execute / Query | Native command `startMs`, result/error callback `resultMs`, and native `endMs` when emitted. A callback, native command end, server execution completion and caller completion are distinct boundaries. |
| Outer SQL watchdog | `watchdogScheduledMs` / `watchdogFiredMs`, with a `WHOLE_CALL_WATCHDOG_FIRE` event. The pending-command registration identifies this exact timer; acquisition timers pass through without being relabelled. |
| Native timeout / error | `_setTimeout` arm time and timeout value, `_handleTimeoutError` fire time, and an allowlisted error code/SQLSTATE/errno from the existing result callback. No error listener is added, so EventEmitter error handling is preserved. |
| Transport | Actual native `stream.destroy()` request and `close` notification, recorded separately from `CONTROL_DISPOSAL_REQUEST` and the final wrapped connection destroy. No close is fabricated from `destroy()` returning. |
| Lease / permit | Explicit `control.settle()` fulfillment is timestamped when called; connection release/destroy and admission-permit return have separate events. `releasedAtMs` measures wrapped disposition. `ownershipSettledByMs` is only an upper bound at safe release or confirmed-closed destruction, not the private admission helper's exact internal settlement instant. That unexposed interval remains unknown. |
| Event loop | Optional fixed-memory native histogram at 20ms resolution, with a window on the same monotonic axis, sample count, mean, p95 and max. No samples means `UNKNOWN`; per-SQL attribution is always `UNKNOWN`. |

Raw fixture SQL does not use the repository's three-second `sqlCall` wrapper. It receives `DRIVER_API_ONLY` observations with null parent/whole-call-budget fields and `wholeCallCompletion=NOT_APPLICABLE`; its existing native timeout is recorded without inventing a parent. Successful repository calls record driver-promise settlement separately from the unexposed final `sqlCall` return: `wholeCallCompletion=UNKNOWN`. The request's existing final outcome and durable settlement classification remain authoritative. A late fulfilled driver promise after watchdog fire is not labelled a successful whole call. A native command that never emits `end` retains `endMs=null` even after confirmed transport disposal; this does not replace the actual ownership/transaction classifications.

Queue residence, observed preparation, native Execute envelope, watchdog delay and transport-close latency can now be separated at these client boundaries. Execute includes client scheduling, transport and server processing; packet delivery, true database execution, server row-lock acquisition/release and pure lock-wait time remain **UNKNOWN**. The histogram cannot apportion an individual call or establish a database/network cause. No root-cause conclusion is added without a separately approved live measurement and any necessary server evidence.

### Bounds, privacy, ownership and overhead

New events share the existing ceiling of **16,384 events per tracker / 256 per operation**; overflow increments `droppedObservations` and forwards the original command unchanged. Existing 512-operation/64-lease-per-operation ceilings remain. User-row alias storage is capped at 64; physical-connection/control associations use WeakMaps. Timer associations live only until clearing/firing. The event-loop histogram is optional, bounded and stopped idempotently, including cleanup failure. No raw SQL, parameter, UUID, email, credential, session token, driver message, stack or arbitrary phase/error metadata enters diagnostic output. Numeric timeout fields are checked, and phases/command kinds/error codes are allowlisted.

The wrappers preserve receiver, arguments, return values, original pending promises, timer delays and clear operations. They add no database commands, retries, pool capacity, privileged work or asynchronous wait inside the SQL path. They do add synchronous clock reads, bounded event allocation, command callbacks and promise-settlement observers; those costs remain charged to the original deadlines. This is not a claim of zero overhead. The 20ms event-loop histogram is aggregate sampling, not a per-call profiler. No live overhead estimate is available; offline test duration is not presented as one.

Recovery registration remains durable **before any possible fixture dispatch**. The new diagnostic path performs no synchronous file I/O in a transaction. Formatting/cloning and the existing awaited evidence write occur only through `tracker.flush()` after settled workers, released leases and reconciled outcomes pass `assertCleanupReady()`. The original stable keys, acknowledged COMMIT truth, exact reconciliation, deletion scope/order and manifest-retention conditions are untouched. During implementation, a new delayed-close test exposed an observation missing when the fake close callback ran outside its original async context; capturing the lease owner fixed the timestamp without changing disposal or permit behavior.

### Final offline verification

Executed sequentially from `backend`, with all three live/diagnostic opt-in environment flags disabled:

| Command | Final result |
| --- | --- |
| `node --test tests/foundation-observer.test.js tests/foundation-tracker.test.js tests/foundation-timing.test.js tests/latency-diagnostic.test.js` | **57/57 PASS**, exit 0; zero failures, cancellations or skips; 248.5915ms reported duration. |
| `npm test` | **273/273 PASS**, exit 0; zero failures, cancellations or skips; 8,271.195ms reported duration. This is the original 259 tests plus 14 new tests. |

The new tests cover cold Prepare/Execute, a real cache hit on a reused physical connection, queue delay, expiry before Execute starts, watchdog during pending Execute, native driver error before the watchdog, delayed transport closure with retained permits, concurrent request/transaction/canonical-row correlation, bounded overflow, telemetry privacy, raw fixture unknowns, durable recovery-before-dispatch, forbidden early flush, inherited parent clipping, unchanged driver receiver/return behavior, and optional histogram teardown. Real mysql2 packet construction is exercised over a test double: no socket, handshake or TiDB connection exists in those cases.

All pre-existing test files remain byte-identical, including healthy duplicate receipt/category/quota and fresh authorization, known rollback, lost/late COMMIT, cancellation, completion hooks, router single-response, reservation/search clipping and admission ownership regressions. No assertion was weakened, disabled, skipped or replaced. No targeted live test, full foundation live suite, Phase 0 browser suite, database diagnostic, EXPLAIN, DDL, migration, dependency installation or external service operation ran during this task.

### Patch and preservation

The isolated six-file review patch and private checkpoint are outside the repository under `%TEMP%/chatzy-sql-observer-offline-8BrmG4` (`chatzy-targeted-sql-observer.patch`). The patch contains only this task's delta, including both new files, and excludes environment files, historical raw evidence, logs and the pre-existing review ZIP. It must be reviewed against the preserved uncommitted implementation, not assumed to be a complete Step 1.2 patch against HEAD.

Branch `main`, HEAD `e7c1f5a082460d41ca8b56e602a159f91bd88856`, and the empty index are preserved. Four of 79 protected existing files changed (the three test helpers above and this appended report); the other 75, including all production code, old tests, both environment files, lockfiles, schema/migrations, frontend/assets/favicon and the existing ZIP, remain byte-identical. Two observer/test files were added. The final status inventory is 44 entries (eight tracked modifications and 36 untracked files), with no staging. Both real environments remain ignored/untracked, matchmaking remains disabled and there is no recovery manifest. All test processes started here exited; an attempted system-wide process inventory was unavailable because sandboxed WMI access was denied, so no claim is made about unrelated system processes.

Privacy validation scanned 77 nonignored project text files plus the isolated patch and two final test logs for five local sensitive configuration fields/encoded variants, private keys and JWT-shaped tokens, without printing them: **zero findings**. All five changed/new JavaScript files pass syntax checks; tracked diff checks, whitespace checks over all six files, and the read-only reverse-application check pass with exit 0 / zero findings. Final verification receipts remain beside the private checkpoint. No commit, push, deployment, GitHub mutation, production fix or Step 1.3 implementation occurred. **Independent patch review and separate controlled-run authorization are required before any live measurement.**

## 2026-11-28: Quality-first final regression and completion gate

**Phase 1 Step 1.2: COMPLETE — READY FOR COMMIT.** This closes the reviewed, disabled-mode development database/safety foundation. It does not enable matchmaking or authorize a commit, deployment or Step 1.3. The preceding blocked/offline-only statements describe their historical checkpoints; the accepted instrumented foundation run and this final gate provide the subsequent completion evidence.

### Accepted source and retained evidence

At task entry, all **81 protected file hashes** matched the accepted observer checkpoint exactly, including its two new observer/test files, all application code, existing tests, environment files, lockfiles, schemas/migrations, frontend/assets and pre-existing review ZIP. Branch `main`, original HEAD `e7c1f5a082460d41ca8b56e602a159f91bd88856`, and the byte-identical empty index were verified. No Node process, fixture recovery manifest or temporary authentication browser profile remained. No unexpected source difference was found.

The retained **273/273 offline** result and accepted **8/8 instrumented foundation live** result therefore remain applicable; neither suite was rerun. The latest foundation evidence contains 543 driver-command observations, **90 settled operations / 118 safely released leases**, a successful creator and authorized duplicate, zero synthetic leftovers, six identical before/after row/DDL fingerprints and a completed deferred evidence flush. Both initial report requests fulfilled with COMMITTED settlement. The accepted healthy test assertions cover the identical original receipt/category, one durable quota-consuming insertion and fresh transactional authorization. Expected denial/rollback/reconciled-outcome cases remain distinct from unexpected failures. The private final checkpoint records the exact retained evidence path and hash. Prior successful and failed historical runs are preserved without relabelling.

### Fresh remaining checks, executed sequentially

The real TiDB target was verified as `chatzy` using certificate/hostname-validated **TLS 1.3**. Before any new fixture writes, the existing foundation helper's read-only row/DDL fingerprint procedure was reused without changing its SQL and matched the accepted live after-fingerprints. Both validation connections were subsequently closed. All temporary validation scripts and raw logs are outside the repository under `%TEMP%/chatzy-quality-final-5r2M2Y`.

| Check / command | Exit | Result |
| --- | --- | --- |
| `node <private-checkpoint>/final-checks.mjs pre` from `backend` | 0 | Verified target/TLS and all six initial fingerprints against the accepted foundation evidence; read-only. |
| `CHATZY_INTEGRATION=1 npm run test:integration` from `backend` | 0 | **78/78 PASS**, zero failures, cancellations or skips; 191,989.1047ms reported duration. Executed exactly once, using the original suite and assertions. Foundation and diagnostic opt-ins were disabled. |
| `npm audit --json` from `backend` | 0 | **info 0 / low 0 / moderate 0 / high 0 / critical 0 / total 0**. No installation, audit fix or dependency modification. |
| `node <private-checkpoint>/final-checks.mjs startup`, launching the actual `node src/server.js` | 0 | Real disabled-mode startup, database startup queries and HTTP checks passed; owned server stopped and settled. |
| `node <private-checkpoint>/final-checks.mjs post` from `backend` | 0 | All six final row/DDL fingerprints match both the initial snapshot and accepted live snapshot; read-only, connection closed. |
| Protected-file, privacy and `git diff --check` verification | 0 | No unexpected change, secret finding or whitespace failure. |

The Phase 0 suite retained its original login, OTP, cookie, refresh/session persistence, logout/replay, independent-session, disabled/expired-account, HTTP/Socket.IO authentication, browser error handling, origin and proxy/rate-limit assertions. Thirteen exact fixture-ownership cleanup receipts cover **20 synthetic account identities / 10 synthetic sessions**, all with zero remaining records and unchanged environment files. Their existing durable ownership and exact cleanup procedures were used; no manual wildcard cleanup, automatic retry, weakened assertion or increased deadline was introduced.

### Real disabled-mode application

The unmodified application listened at `127.0.0.1:4000` only after both existing startup database queries completed. `GET /api/health` returned **HTTP 200** and `{"ok":true,"service":"chatzy-api"}`. An unauthenticated `GET /api/auth/me` returned the expected **HTTP 401**, `{"error":"Unauthorized"}`. No startup stderr/error was observed.

`GET /api/admin/reports`, `/api/admin/safety/reports`, `/api/reports`, `/api/matchmaking` and `/api/matches` each returned **404**, `{"error":"Not found"}`. Source inspection confirms normal server/socket startup imports no standalone safety/admin router or matchmaking component. `MATCHMAKING_ENABLED` remains false; the existing Phase 0 authenticated socket path remains intact. The owned validation server exited, with zero pending startup workers. No additional OTP, account or session fixtures were created for this startup check.

### Database preservation and settlement

| Table | Initial rows | Final rows | Row hash and DDL hash |
| --- | --- | --- | --- |
| `users` | 0 | 0 | Identical |
| `verification_otps` | 0 | 0 | Identical |
| `auth_sessions` | 0 | 0 | Identical |
| `matches` | 0 | 0 | Identical |
| `user_blocks` | 0 | 0 | Identical |
| `user_reports` | 0 | 0 | Identical |

Exact synthetic cleanup is definitive. No fixture/recovery manifest or temporary authentication browser profile remains, and no Node/test worker remains. Phase 0 fixture connections closed through their existing cleanup; both read-only fingerprint connections closed, and the startup worker settled. The accepted foundation run's 118 leases are all safely released with no unresolved transaction outcome. No acknowledged COMMIT was reclassified as a rollback, no legitimate committed row was compensated away, and no unrelated database or table was modified. The fresh checks performed no DDL, migration, foundation workload or production benchmark.

### Final preservation, privacy and scope

This finalization changes **only this report by appending this section**. All other 80 protected files remain byte-identical, including every application/test source file and both real environments. The existing 44-entry Git status inventory remains eight tracked modifications and 36 untracked files; these are preserved prior implementation/user work. Branch/HEAD and the empty index remain unchanged. Both `.env` files remain ignored/untracked. No new project source file was added during finalization; private scripts, recovery evidence and logs were kept outside the repository. The prior review ZIP was preserved without updating it.

Privacy checks over nonignored project text and the new private validation artifacts found **zero local credential/encoded-value, private-key or JWT-token exposures**. No real user data was copied; the snapshot procedure exposes only counts and hashes. The public report contains no fixture identities, cookies, OTP values, session tokens or connection secrets. All preceding report bytes are preserved, and diff/whitespace checks pass.

No known blocking correctness or security defect remains for this accepted development foundation scope. Historical intermittent SQL latency remains an operational uncertainty, not an attributed database/network/lock cause; the successful runs do not establish a production latency or reliability guarantee. Existing fail-closed budgets, durable outcome/reconciliation semantics and ownership protections remain unchanged. Matching queues, socket/gateway integration, rooms, complete reservations, new frontend features, distributed revocation/ownership, real email delivery and production HTTPS/security/load readiness remain outside this completion claim. Existing later-phase requirements remain documented; none was implemented here.

All required completion gates now have passing evidence for the accepted source version. No source change invalidated the retained unit/foundation results, so no repeat run was needed. Nothing was staged, committed, pushed, deployed or changed on GitHub. **Phase 1 Step 1.2: COMPLETE — READY FOR COMMIT.** Step 1.3 and any commit/push still require separate authorization.
