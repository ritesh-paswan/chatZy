# Step 1.20D — Independent Audit of Step 1.20C Lock and Configuration Remediation

**Date:** 2026-12-22  
**Branch:** `feature/phase1-step1.6`  
**Audited Implementation:** Step 1.20C ([`STEP1.20C-LOCK-AND-CONFIG-REMEDIATION-REPORT.md`](./STEP1.20C-LOCK-AND-CONFIG-REMEDIATION-REPORT.md))  
**Audit Scope (Read-Only):** [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs), [`backend/tests/deploy-fly-single.test.js`](../../backend/tests/deploy-fly-single.test.js), [`backend/tests/hosting-config.test.js`](../../backend/tests/hosting-config.test.js), [`backend/fly.toml`](../../backend/fly.toml), [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml), [`backend/package.json`](../../backend/package.json), live Fly Go schema verification (`superfly/fly-go`), and full offline test execution. Zero source, config, workflow, `.env`, Fly, database, or git mutations were made.

---

## Final Audit Verdict: **`STEP1.20D_AUDIT_BLOCKED`**

While Step 1.20C successfully removed the 15-minute age-only remote break rule, closed `NaN` timestamp comparison bypasses, tightened Fly configuration parity validation, and expanded single-process adversarial coverage (`879/879` backend, `96/96` frontend), independent line-by-line inspection uncovered **a reproducible High mutual-exclusion defect in ownership-safe release (`F-20D-1`)**, alongside **Medium operational/security gaps in remote recovery, crash recovery, signal handling, and concurrency test quality (`F-20D-2` through `F-20D-5`)**.

---

## 1. Summary of Audit Findings (`F-20D-1` to `F-20D-6`)

| ID | Severity | Audit Area | Exact Source Reference | Finding Summary |
|---|---|---|---|---|
| **F-20D-1** | **HIGH (Blocker)** | Audit B / C / F | [`deploy-fly-single.mjs#L1045-L1095`](../../backend/scripts/deploy-fly-single.mjs#L1045-L1095), [`deploy-fly-single.test.js#L711-L748`](../../backend/tests/deploy-fly-single.test.js#L711-L748) | `release()` silently ignores `opMutexPath` contention (`catch {}` at `L1048`) and temporarily moves an unverified `lockPath` off disk via `renameSync(lockPath, releaseTempPath)` (`L1074`). If a successor holds `lockPath`, that gap leaves `lockPath` absent on disk so a 3rd deployment can acquire `lockPath` and run **concurrently** with the successor while stranding the successor's lock in `.releasing.<lockId>`. Masked by synchronous Test 4. |
| **F-20D-2** | **MEDIUM** | Audit A / F | [`deploy-fly-single.mjs#L914-L931,L948`](../../backend/scripts/deploy-fly-single.mjs#L914-L931), [`deploy-fly-single.test.js#L577-L621`](../../backend/tests/deploy-fly-single.test.js#L577-L621) | `--confirm-remote-lock-dead <lockId>` establishes **zero** independent proof that the remote owner stopped—it compares only `lockId`, whose exact string is printed in the refusal message itself (`L927,L948`). An active slow remote deploy can be overridden prematurely by passing `<lockId>`. Test 2 omits a `--confirm-remote-lock-dead <exact-id>` check when a local/simulated owner PID is still alive. |
| **F-20D-3** | **MEDIUM** | Audit B | [`deploy-fly-single.mjs#L942,L975-L1038`](../../backend/scripts/deploy-fly-single.mjs#L975-L1038) | Crash/`SIGKILL` inside a breaker between `L975` and `L1038` strands `${lockPath}.op.lock` permanently, blocking future `--break-stale-lock` calls with `DEPLOY_LOCK_BREAK_CONTENTION` without naming `opMutexPath` (`L979`). Also `tryCreate()` inside the `ENOENT` branch (`L990`) does not wrap `EEXIST` into `DEPLOY_LOCK_HELD`, `L987` omits `lstatSync` symlink recheck, and `L1008/L1012/L1089` assume `fsOps.existsSync` exists. |
| **F-20D-4** | **MEDIUM** | Audit C / F | [`deploy-fly-single.mjs#L732-L744,L1235-L1375`](../../backend/scripts/deploy-fly-single.mjs#L732-L744) | `defaultRunCommand()` calls blocking `spawnSync()` and drops `result.signal`. Chained synchronous Fly commands (`L1285-L1301`, `L1331-L1375`) run without an event-loop `await`, delaying `SIGINT`/`SIGTERM` handler execution until the next async `probeEndpoint()`/`abortableSleep()`. Failing `unlinkSync` during `release()` (`L1097`) leaves `.releasing.<lockId>` orphaned while `lockPath` itself was already removed. |
| **F-20D-5** | **MEDIUM** | Audit F | [`deploy-fly-single.test.js#L533-L1073`](../../backend/tests/deploy-fly-single.test.js#L533-L1073) | All "concurrent" lock tests are single-process synchronous callbacks (zero parallel `spawn()` processes racing on `O_EXCL`). Missing disk-state assertions in Tests 2/6/7/11, no symlink rejection test (`L942`/`L1054`), no breaker-vs-normal `tryCreate` race test (`L990`/`L1021`), no orphaned `.op.lock` crash test, and no live-PID test under `--confirm-remote-lock-dead`. |
| **F-20D-6** | **LOW / Provider Risk** | Audit D / E | [`deploy-fly-single.mjs#L551-L675,L906-L912`](../../backend/scripts/deploy-fly-single.mjs#L551-L675) | `superfly/fly-go` (`machine_types.go`) confirms `MachineService` has `Autostop`, `Autostart`, `MinMachinesRunning`, `Ports`, `Checks`, `Concurrency`, and `StopConfig`, **but** Go `json:"...,omitempty"` on pointer fields means real `flyctl deploy` output may omit default/app-managed fields (`min_machines_running`, `autostop: "off"`) or serialize formats differently, risking false `MACHINE_CONFIG_DRIFT` live until checked against real Fly output. Also non-Linux `win32`/`darwin` shared SMB `--lock-dir` assumes unique `os.hostname()`. |

---

## 2. Audit A — Remote Lock Recovery (`deploy-fly-single.mjs#L890-L931`)

1. **Does `--confirm-remote-lock-dead` prove the remote owner stopped?** **No.** Lines `914–931` only compare `confirmRemoteLockDead === holder.lockId`. Neither Fly API/Machines nor GitHub API nor the remote host is queried to establish termination independently.
2. **Can an operator break a lock while the remote owner is actively deploying / slow?** **Yes.** `DEPLOY_LOCK_HELD` (`L948`) and `DEPLOY_LOCK_REMOTE_UNVERIFIED` (`L927`) print the exact `lockId` and ready-to-run `--confirm-remote-lock-dead ${holder.lockId}` command. An operator misjudging a slow active remote deployment (>15m build/push/poll) can copy-paste `<lockId>` and immediately remove the active lock.
3. **Is `lockId` alone sufficient proof?** Wait: `lockId` proves the breaker read *this specific held lock instance* (preventing accidental override of a *subsequent* lock with a different `lockId`), NOT that its remote owner terminated. For a single-instance stateful backend, `lockId` confirmation is an operational speedbump, not cryptographic/liveness proof.
4. **Can malformed metadata / invalid timestamps / missing fields / corrupt JSON bypass validation?** **No (`PASS`).** `inspectStoredLockPayload()` (`L799-L829`) and `parseStrictIsoTimestampMs()` (`L767-L771`) enforce non-array object JSON, valid `lockId` (`LOCK_ID_RE`), positive safe integer `pid`, non-empty `host`, exact `app`, strict ISO-8601 regex, and `Number.isFinite(parsed) && parsed > 0`. Corrupted/0-byte/invalid/`NaN` metadata always fail closed (`DEPLOY_LOCK_INVALID_METADATA`) and leave the file untouched.
5. **Operational realism (`F-20D-2` & corrupt lock UX):** Requiring `--confirm-remote-lock-dead <lockId>` properly blocks unflagged scripts/retries, though the error hint should instruct checking GitHub Actions run status / Fly Machine state explicitly before using the flag, and note manual inspection for `DEPLOY_LOCK_INVALID_METADATA` (corrupt 0-byte locks cannot be broken by CLI flag).

---

## 3. Audit B — Atomic Lock Acquisition & Takeover (`L856-L1039`)

Line-by-line interleaving trace across all 9 scenarios:

- **Two simultaneous normal acquisitions (`L935`):** Safe via OS atomic `{ flag: 'wx', mode: 0o600 }`. Winner creates inode; loser receives `EEXIST` (`DEPLOY_LOCK_HELD`). Note: micro-window between `open(O_EXCL)` and `write()` can expose 0-byte `""` to immediate reader, throwing `DEPLOY_LOCK_INVALID_METADATA` (still fail-closed).
- **Two simultaneous lock breakers (`L975-L1038`):** Safe via exclusive `opMutexPath` (`flag: 'wx'`). Second breaker gets `EEXIST` -> `DEPLOY_LOCK_BREAK_CONTENTION` (`L978`), and any delayed second breaker re-reads `lockPath` (`L987-L1002`) -> sees `currentParsed.holder.lockId !== initialParsed.holder.lockId` -> `DEPLOY_LOCK_CHANGED_DURING_BREAK`.
- **Breaker racing with normal acquisition:**
  - If normal caller hits `tryCreate()` after `renameSync(lockPath, retiredPath)` (`L1006`) and before breaker `tryCreate()` (`L1021`), normal caller wins cleanly and breaker fails closed at `L1023` (`DEPLOY_LOCK_HELD`).
  - **Defect (`F-20D-3`):** If original holder released cleanly right before `opMutex` (`L987` hits `ENOENT`) and another normal caller grabs `lockPath` before `L990` `tryCreate()`, `L990` does not catch `EEXIST`, leaking an unclassified OS `EEXIST` error instead of `DEPLOY_LOCK_HELD` (still fails closed).
- **Stale operation locks (`opMutexPath`, `F-20D-3`):** If a breaker crashes (`SIGKILL`) holding `${lockPath}.op.lock` (`L975-L1038`), `finally` cannot clear it; future breaks stall on `DEPLOY_LOCK_BREAK_CONTENTION` without naming `opMutexPath`.
- **Process termination between quarantine (`L1006`) & replacement (`L1021`):** `lockPath` is absent while `.op.lock` and `.retired.<lockId>` remain stranded. Next normal deploy succeeds (expected since stale owner was being replaced), while `.op.lock` blocks future break recovery.
- **Filesystem errors & symlinks (`F-20D-3`):** `lstatSync` symlink check runs at `L942` BEFORE acquiring `opMutexPath`, not re-verified inside `L987`; `L1008`/`L1012` rely on `fsOps.existsSync`, which fails silently (`catch {}`) if partial mock `fsOps` omits `existsSync`.
- **Critical cross-path interleaving with `release()` (`F-20D-1`):** See Audit C below — an overlapping `release()` (`L1048`) ignores `opMutexPath` contention and can transiently vacate `lockPath`!

---

## 4. Audit C — Ownership-Safe Release (`L1041-L1114`)

- **Unique lock IDs, PID, host, symlinks:** Stores CSPRNG UUID `lockId` and checks `current.lockId === lockId && current.pid === pid` (`L1068, L1088`; `host` itself isn't re-compared in `release()` though UUID+PID suffices for identity). Refuses symlinks via `lstatSync` (`L1054`).
- **CRITICAL DEFECT — `F-20D-1` (`L1045-L1095`) Non-atomic rename+restore vacates `lockPath` and allows concurrent deployments:**
  1. `L1045-L1048`: `try { fsOps.writeFileSync(opMutexPath, ...); opHeld = true; } catch {}` **swallows `EEXIST`**! Thus `release()` proceeds even when an active breaker holds `opMutexPath`!
  2. Between Process A reading `lockPath` (`L1057`, `current.lockId === lockId_A`) and executing `renameSync(lockPath, releaseTempPath)` (`L1074`), assume Breaker B / external actor replaces `lockPath` with active **`lockId_B`**.
  3. Process A executes `fsOps.renameSync(lockPath, releaseTempPath)` (`L1074`) -> **moving `lockId_B` OFF `lockPath`!**
  4. Before Process A reaches `L1089-L1090`, **`lockPath` DOES NOT EXIST ON DISK**. A third deployment **Caller C** calls `tryCreate()` (`O_EXCL`), succeeds, creates `lockPath` with `lockId_C`, and **begins deploying concurrently with active Owner B**!
  5. Process A reaches `L1089` (`if (!fsOps.existsSync(lockPath))`): because `lockPath` now holds `lockId_C`, Process A **cannot restore `lockId_B`**, leaving `lockId_B` stranded in `.releasing.<lockId_A>` and two deployments active!
- **Cleanup after errors, `unlinkSync` failure & `SIGINT`/`SIGTERM` (`F-20D-4`):**
  - Pre-`try` rollback image validation (`L1172`) runs before `acquireDeployLock()` (`PASS`).
  - `catch` preserves `primaryError` cleanly without masking it (`L1462-L1471`).
  - On `unlinkSync(releaseTempPath)` failure (`L1097`), `.releasing.<lockId>` remains orphaned after `lockPath` was already renamed away (`DEPLOY_LOCK_CLEANUP_FAILED`).
  - On `SIGINT`/`SIGTERM`: `defaultRunCommand()` (`L732-L744`) blocks synchronously with `spawnSync()` and drops `result.signal`. Synchronous `execFly` chains (`L1285-L1301`, `L1331-L1375`) execute back-to-back without yielding to the event loop, delaying signal delivery (`F-20D-4`).

---

## 5. Audit D — Local, CI & Container Coordination (`L21, L773-L797, L890-L935`)

- **Documented vs actual behavior:** `backend/fly.toml#L7-L15`, `deploy-fly-single.mjs` `--help` (`L1503`), and `DEPLOY_LOCK_HELD` (`L948`) honestly state local `os.tmpdir()` locks do **not** synchronize manual workstations with separate CI runners or across VMs without shared locking authority (**accurately documented — PASS**).
- **CI Workflow (`.github/workflows/deploy-backend-single.yml`):** Serializes GitHub Actions runs via `concurrency: { group: fly-backend-staging, cancel-in-progress: false }` (`L44-L46`), restricted to `environment: staging`, pinned 40-char SHAs, and zero inline `${{ inputs.* }}` interpolation (`L67-L136`). Still cannot block manual workstation CLI deploys without external Fly token RBAC.
- **Shared `--lock-dir`, CI run IDs, containers & PID reuse:**
  - `(hostMatches || samePidNs) && pidAlive(...)` (`L898`) runs **before** comparing `runnerId`, preventing different `GITHUB_RUN_ID` jobs sharing a host/filesystem from bypassing active-process checks (`PASS`).
  - Cross-`runnerId`, missing/differing Linux `pidNamespaceId`, and `inContainer` ambiguity fail closed (`DEPLOY_LOCK_REMOTE_UNVERIFIED`).
  - PID reuse on same kernel/namespace hits `pidAlive === true` and fails closed (`DEPLOY_LOCK_ACTIVE`).
  - **Low platform note (`F-20D-6`):** Non-Linux hosts (`win32`/`darwin`) have `pidNamespaceId = null`, so two distinct Windows VMs with colliding `os.hostname()` sharing an SMB `--lock-dir` would evaluate `verifiedSameLocalOs = true` (`L911`).

---

## 6. Audit E — Fly Configuration Parity (`L321-L675`, `fly.toml`, `superfly/fly-go`)

Cross-referenced every comparison against `backend/fly.toml` and `superfly/fly-go` (`machine_types.go`):

| Setting | Verified in `fly.toml` (`assertSafeFlyTomlConfig`) | Verified in Machine JSON (`assertMachineMatchesFlyToml`) | Live Fly JSON Compatibility / Provider Gap |
|---|---|---|---|
| **Image & Digest** | N/A | `image_ref` + `config.image` via `assertMachineMatchesImage` | Object `image_ref` (`registry`, `repository`, `tag`, `digest`) matches Fly REST/CLI docs; real `deploy` stdout digest still unverified live. |
| **Region & Process Group** | `primary_region`, `processes = ["app"]` | `machine.region`, `cfg.metadata.fly_process_group` | Populated by `fly deploy`; manual `fly machine run` without group metadata fails closed until synced. |
| **Environment Vars** | `NODE_ENV`, `HOST`, `PORT`, `DEV_PRINT_OTP`, `DB_*`, shutdown ms | Every `tomlParsed.env` key matched in `cfg.env` (missing `cfg.env` rejected) | Extra removed keys in `cfg.env` (not `FLY_*`) are ignored rather than flagged. |
| **Services, Ports & `force_https`** | `internal_port = 8080`, `force_https = true` | Matching `internal_port` service; port `80` `force_https=true` + port `443` `tls`/`http` (or `force_https=true`) | Supported by `api.MachinePort`, though live `fly deploy` `ports[]` omission/nesting unverified offline. |
| **`kill_timeout` & `kill_signal`** | `SIGTERM`, `kill_timeout >= max(10, shutdown+5)` | `cfg.stop_config.signal` + `timeout` (`15s` / `15e9` ns) | Supported by `api.StopConfig`; string vs nanosecond JSON format unverified live. |
| **`auto_stop` / `auto_start` / `min_machines_running`** | `"off"`, `false`, `1` | `autostop` (`"off"`/`false`), `autostart === false`, `min_machines_running === 1` | **Provider Risk (`F-20D-6`):** In `superfly/fly-go` (`MachineService`), these are pointer fields with `json:"...,omitempty"`. If a live `flyctl` version omits `min_machines_running` or `autostop: "off"` in Machine JSON, strict check will reject valid deploy (`MACHINE_CONFIG_DRIFT`) until confirmed live. |
| **HTTP Concurrency & Health Checks** | `connections`, `>=2000`/`>=4000`, `GET /api/ready` HTTP | `svc.concurrency.{type,soft_limit,hard_limit}` + `GET /api/ready` in `svc.checks` or `cfg.checks` | Supported by `MachineService`; check timing fields (`interval`, `timeout`, `grace_period`) and `[deploy]`/`[[vm]]` (`cfg.guest` 512mb) are uncompared. |

---

## 7. Audit F — Test Quality Assessment (`deploy-fly-single.test.js`)

Inspecting actual test mechanics rather than pass counts exposes concrete gaps (**`F-20D-5`**):

1. **Sequential hook simulation, zero parallel OS processes:** Tests 3A (`L644`), 3B (`L688`), and 4 (`L736`) inject single-thread synchronous callbacks (`hooks.onBreakMutexAcquired`, `onAfterInitialRead`, `onBeforeReleaseRename`). No test spawns competing child Node processes concurrently racing against real OS file descriptors.
2. **Test 4 hides Finding `F-20D-1`:** `Test 4` (`L711-L748`) triggers replacement before `renameSync` without simulating a 3rd deployment calling `tryCreate()` during the vacant `lockPath` gap between `L1074` and `L1090`.
3. **Missing live-owner test during `--confirm-remote-lock-dead`:** `Test 2` (`L577-L621`) tests remote recovery ONLY with `pidAlive: () => false`, omitting a test where `--confirm-remote-lock-dead <exact-id>` is passed while a same-host PID is still alive (`pidAlive: () => true` -> must still refuse `DEPLOY_LOCK_ACTIVE`).
4. **Missing filesystem-state assertions & cleanup masking:** Tests 2 (`L587-L607`), 6, and 7 check `.code` without asserting `lockPath` stayed unmodified and zero `.op.lock` remained; Test 11 (`L892`) sweeps `readdirSync(lockDir)` cleanly instead of asserting the orphaned `.releasing.<lockId>` left on `EACCES`.
5. **Untested paths & mocked signals/FS:** Zero unit tests cover `lstatSync` symlink rejection (`L942`, `L1054`), breaker-vs-normal `tryCreate()` collisions (`L990`, `L1021`), crashed `.op.lock` recovery, or real OS subprocess `SIGINT` during `spawnSync` (Test 11 substitutes an `EventEmitter` for `process` and mocks `unlinkSync`).

---

## 8. Verification Execution Summary (Audit G)

| Check Type & Scope | Command | Exact Result | Category |
|---|---|---|---|
| **Targeted offline deploy, hosting & readiness tests** | `node --test backend/tests/hosting-config.test.js backend/tests/deploy-fly-single.test.js backend/tests/step18-server-wiring.test.js` | **Exit `0` — `20/20` pass (`0` fail, `0` skipped, `8,578.67 ms`)** | Deterministic + simulated concurrency hooks |
| **Full backend offline suite** | `npm --prefix backend test` | **Exit `0` — `879/879` pass (`0` fail, `0` skipped, `35,398.56 ms`)** | Deterministic offline (`flyctl` mocked) |
| **Full frontend offline suite** | `npm --prefix frontend test` | **Exit `0` — `96/96` pass (`0` fail, `0` skipped, `33,563.71 ms`)** | Deterministic offline |
| **Syntax, TOML, YAML & hygiene** | `node --check backend/scripts/deploy-fly-single.mjs`; `python tomllib.loads`; workflow tab/len check; `git diff --check`; `Get-ChildItem backend/.env* frontend/.env*` | **Exit `0` across all checks**; `TOML_OK chatzy-api-staging sin immediate 15s 1 2000 4000`; `YAML_LEN 5210 HAS_TABS False`; `backend/.env` (`934` B) & `frontend/.env` (`35` B) unmodified (`18-11-2026`); `MATCHMAKING_ENABLED = "false"` | Static & workspace integrity |
| **Live Fly CLI / Machines API behavior** | *(Not run — read-only audit; `flyctl` absent locally)* | **Unverified locally** | Provider-dependent |

---

## 9. Exact Required Remediations Before Passing Step 1.20D / Proceeding to Step 1.21

1. **[Fix F-20D-1 — HIGH Blocker] Eliminate the `release()` vacant-lock window (`deploy-fly-single.mjs#L1045-L1095`):**
   - Never silently swallow `opMutexPath` `EEXIST` inside `release()` (`catch {}` at `L1048`) or move an unverified `lockPath` off disk into a vacant-lock race!
   - Either: **(a)** acquire `opMutexPath` cleanly (or serialize properly via bounded spin/fail-closed lock contention without removing another process's `lockPath`), **or (b)** do **NOT** rename-and-restore `lockPath` at all when an external change is possible—if `opMutexPath` IS required to synchronize breaks and releases, verify exclusive `opMutexPath` ownership before inspecting/unlinking ONLY if `lockPath` matches (`lstat` + read + same-`opMutexPath` guarantee so no breaker can swap between `read` and `unlink`), OR use OS advisory/hardlink/atomic rename onto an empty inode only under exclusive `opMutexPath`! Do not leave `lockPath` absent while holding a foreign holder's file.
2. **[Fix F-20D-2 — MEDIUM] Harden remote-recovery guardrails (`deploy-fly-single.mjs#L914-L931,L948` + tests):**
   - Do not emit copy-paste-ready `--confirm-remote-lock-dead <lockId>` automation commands verbatim in `DEPLOY_LOCK_REMOTE_UNVERIFIED` without strong external verification steps (checking remote CI run status AND verifying zero active remote Fly Machine mutation).
   - Add adversarial tests proving `--confirm-remote-lock-dead <exact-lockId>` STILL refuses when `pidAlive` is `true`, and document clearly that `--confirm-remote-lock-dead` is an operator override rather than cryptographic proof of remote death.
3. **[Fix F-20D-3 & F-20D-4 — MEDIUM] Crash/`.op.lock` recovery, `ENOENT`/`EEXIST` wrapping, symlinks, & async signal responsiveness:**
   - Wrap `tryCreate()` at `L990` so concurrent `EEXIST` throws `DEPLOY_LOCK_HELD`. Re-check `lstatSync(lockPath).isSymbolicLink()` inside `opMutex`, use `(fsOps.existsSync ?? fs.existsSync)`, and include exact `opMutexPath` path/guidance in `DEPLOY_LOCK_BREAK_CONTENTION` (plus explicit operator stale-op-lock cleanup path).
   - Avoid dropping `result.signal` in `defaultRunCommand()` (`L738-L743`), propagate OS termination signals immediately without executing subsequent synchronous `execFly()` steps (e.g., async `spawn` or explicit event-loop check + `result.signal` inspection), and assert post-failure `.releasing.*` cleanup state cleanly.
4. **[Fix F-20D-5 — MEDIUM] Upgrade concurrency & state tests (`deploy-fly-single.test.js`):**
   - Add genuine concurrent multi-process `child_process.spawn` acquisition/release race test in an isolated temp dir, test the `release()` third-caller race explicitly, test `symlink` lock rejection (`L942`/`L1054`), test breaker-vs-normal `tryCreate` contention (`L990`/`L1021`), test live PID under `--confirm-remote-lock-dead`, and assert `lockPath` / `opMutexPath` filesystem state in Tests 2/6/7/11.
5. **[Track F-20D-6 — LOW / Live Gate] Live Fly `machine list --json` parity calibration:**
   - Keep `assertMachineMatchesFlyToml()` strict offline, and verify on initial read-only `chatzy-api-staging` inspect whether live `fly deploy` populates `min_machines_running` and `autostop: "off"` in `services[0]` before first full live deploy.
