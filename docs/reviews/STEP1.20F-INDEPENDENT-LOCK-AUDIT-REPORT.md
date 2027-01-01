# Step 1.20F — Independent Audit of Step 1.20E Deployment Lock Remediation

**Date:** 2026-12-22  
**Branch:** `feature/phase1-step1.6`  
**Audited Remediation:** Step 1.20E ([`STEP1.20E-LOCK-RECOVERY-REMEDIATION-REPORT.md`](./STEP1.20E-LOCK-RECOVERY-REMEDIATION-REPORT.md))  
**Files Audited (Read-Only):** [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs), [`backend/tests/deploy-fly-single.test.js`](../../backend/tests/deploy-fly-single.test.js), [`backend/tests/helpers/fly-lock-worker.js`](../../backend/tests/helpers/fly-lock-worker.js), [`backend/tests/hosting-config.test.js`](../../backend/tests/hosting-config.test.js), [`backend/fly.toml`](../../backend/fly.toml), and [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml). Zero repository, `.env`, Fly, database, or git mutations were performed.

---

## Final Audit Verdict: **`STEP1.20F_AUDIT_PASS_WITH_WARNINGS`**

Step 1.20E eliminated the `F-20D-1` `release()` vacant-lock race, removed confirmation-only remote lock overrides (`F-20D-2`), hardened `.op.lock` recovery and filesystem normalization (`F-20D-3`), converted child execution to async `spawn` preserving signals (`F-20D-4`), added genuine separate-process OS concurrency tests (`F-20D-5`), and documented Fly Machine parity assumptions without claiming unverified live compatibility (`F-20D-6`).

Across all constructed interleavings, **the mutual-exclusion invariant holds**: no two deployment processes can simultaneously believe they hold the deployment lock, and the lockfile is never vacated while a previous owner executes deployment work. Remaining findings are non-blocking **Low** operational/test-hardening notes and **provider-dependent** boundaries awaiting initial live staging provisioning.

---

## 1. Summary of Findings (`F-20F-1` to `F-20F-5`)

| ID | Severity | Audit Area | Exact Source Reference | Finding & Required/Optional Remediation |
|---|---|---|---|---|
| **F-20F-1** | **LOW (Fail-Closed Tradeoff)** | Audit B | [`deploy-fly-single.mjs#L1112-L1168`](../../backend/scripts/deploy-fly-single.mjs#L1112-L1168) | `SIGKILL` inside the narrow window holding `${lockPath}.op-recover.lock` (`L1113-L1160`) strands `.op-recover.lock`, blocking subsequent automated `--recover-op-lock` runs with `DEPLOY_LOCK_BREAK_CONTENTION` (preserving exclusion safely, requiring manual host cleanup). `L1116` names `opRecoverPath` cleanly, though without reading `opRecoverPath` holder PID/host details or printing manual removal steps. *Optional remediation:* print holder metadata + manual inspection note when `.op-recover.lock` returns `EEXIST`. |
| **F-20F-2** | **LOW (Host/Test Caveat)** | Audit C | [`deploy-fly-single.test.js#L1460-L1511,L856-L905`](../../backend/tests/deploy-fly-single.test.js#L1460-L1511) | On unprivileged Windows lacking symlink privilege, `Scenario 9` dynamically catches `symlinkSync` `EPERM` and falls back to mocked `fsOps.lstatSync`, and `opMutexPath` symlink detection uses mocked `lstatSync` only (`L1491`). `Scenario 8` (`op.lock` remote/corrupt payloads) and `Scenario 10` (`EACCES`) are in-process simulations, and `Test 11` triggers abort via `EventEmitter` (`signalTarget`) rather than OS `kill -INT` (Windows `child.kill('SIGINT')` acts like `SIGKILL`). *Optional remediation:* add a `symlinkSync` attempt on `opMutexPath` too for Linux/CI runners. |
| **F-20F-3** | **LOW** | Audit D | [`deploy-fly-single.mjs#L777-L808,L1445-L1485`](../../backend/scripts/deploy-fly-single.mjs#L777-L808) | On abort (`interruptController`), `defaultRunCommandAsync()` calls `child.kill('SIGTERM')` (`L790`) and awaits child `'close'` (`L785-L807`), holding the deployment lock safely until exit. However, there is no bounded `SIGKILL` escalation timer if a hung `flyctl` subprocess ignores `SIGTERM`. Also `check` at `L1623-L1624` lacks `assertNotInterrupted()` right after pre-boot probes, though the immediately following `await execFly(...)` checks `assertNotInterrupted()` at `L1470` before spawning `flyctl`. *Optional remediation:* add an optional bounded `killGraceMs` escalation or `assertNotInterrupted()` guard right after `L1624`. |
| **F-20F-4** | **LOW** | Audit E | [`deploy-fly-single.mjs#L981,L21`](../../backend/scripts/deploy-fly-single.mjs#L981), [`fly.toml#L9-L16`](../../backend/fly.toml#L9-L16) | Cross-host limitations (`os.tmpdir()` vs CI runners & manual laptops) are honestly documented (`no false distributed locking claimed`). On non-Linux hosts (`win32`/`darwin`) lacking `/proc/sys/kernel/random/boot_id` and `/proc/self/ns/pid`, two separate VMs with identical `os.hostname()` sharing an SMB `--lock-dir` evaluate `verifiedSameLocalOs = true` at `L981`. *Optional remediation:* avoid shared `--lock-dir` across non-Linux hosts without distinct runners, or include an instance/boot token on Windows. |
| **F-20F-5** | **PROVIDER-DEPENDENT** | Audit F / G | [`deploy-fly-single.mjs#L22-L37,L587-L720`](../../backend/scripts/deploy-fly-single.mjs#L22-L37) | Live `flyctl` Machine JSON (`min_machines_running`, `autostop: "off"`, `ports[]`, `stop_config.timeout` under Go `omitempty`), live `fly deploy` stdout digest lines, `PyYAML` AST validation, and external GitHub Environment `staging` + Fly token RBAC remain unverified locally. *Action:* validate on first read-only `chatzy-api-staging` inspect before live rollout. |

---

## 2. Audit A — Release/Acquisition Mutual Exclusion Analysis

Inspected [`acquireDeployLock()` (`L1010-L1377`)](../../backend/scripts/deploy-fly-single.mjs#L1010-L1377), `acquireOpMutex()` (`L1061-L1180`), and `release()` (`L1276-L1376`) across all 7 required interleavings:

1. **Process A releasing while Process B runs normal acquisition (`tryCreate()` at `L1052/L1185`):** B's `{ flag: 'wx', mode: 0o600 }` strictly fails (`DEPLOY_LOCK_HELD`) before A unlinks `lockPath` (`L1339`), and can only succeed AFTER A finishes deployment work (`finally`), acquired `opMutexPath`, verified ownership, and unlinked `lockPath`.
2. **Process A releasing while Process B attempts stale-lock recovery:** Both must hold exclusive `opMutexPath` (`O_EXCL`). If B grabs `opMutexPath` first, A's `release()` gets `EEXIST`, refuses without touching `lockPath` (`op_mutex_held`), and B fails `assertBreakAuthorized()` with `DEPLOY_LOCK_ACTIVE` (`pidAlive(A.pid)`). If A grabs `opMutexPath` first, B fails `DEPLOY_LOCK_BREAK_CONTENTION` or arrives after A exits.
3. **Process A releasing while Process B attempts `--recover-op-lock`:** While A holds `opMutexPath`, `opMutexPath` carries A's live PID; `assertBreakAuthorized(opHolder)` rejects `DEPLOY_LOCK_ACTIVE`.
4. **Two simultaneous `release()` attempts:** Single-JS-handle duplicate calls short-circuit (`already_released`); separate processes serialize via `opMutexPath` (`O_EXCL`), preventing dual unlinks or uncoordinated state.
5. **Two simultaneous operation-mutex recoveries (`L1112-L1168`):** Serialized via `opRecoverPath` (`O_EXCL`); second process fails `DEPLOY_LOCK_BREAK_CONTENTION` or `curOpHolder.opId !== opHolder.opId` (`DEPLOY_LOCK_CHANGED_DURING_BREAK` + `DEPLOY_LOCK_ACTIVE`).
6. **Lock replacement during ownership verification:** Break path checks `currentParsed.holder.lockId !== initialParsed.holder.lockId` (`L1223`), uses `tryCreate()` (`wx`) after `unlinkSync`, and re-reads after creation (`L1247-L1254`). `release()` performs direct `lstatSync` + `readFileSync` + `(lockId, pid, host)` check + direct `unlinkSync` **only while holding `opMutexPath`**, with zero `renameSync` vacating.
7. **Process termination (`SIGKILL`) at every mutation:**
   - Holding `lockPath` -> `lockPath` remains on disk (`DEPLOY_LOCK_HELD` until dead local PID `--break-stale-lock`).
   - Holding `opMutexPath` before unlinking `lockPath` -> `lockPath` stays intact + `opMutexPath` fails closed (`DEPLOY_LOCK_BREAK_CONTENTION` naming `opMutexPath`).
   - Between unlinking stale dead `lockPath` (`L1233`) and `tryCreate()` (`L1244`) -> prior owner was already verified dead locally; `opMutexPath` blocks concurrent breaks safely until explicit `--recover-op-lock`.
   - Holding `opRecoverPath` -> `opRecoverPath` fails closed (`F-20F-1`).

**Invariant Result:** **ESTABLISHED.** At no point can two active deployment processes believe they own the lock, nor is `lockPath` vacated while an active deployment owner still runs.

---

## 3. Audit B — Operation Mutex Safety (`op.lock` & `.op-recover.lock`)

- Stores structured metadata `{ opId, app, pid, host, runner, platform, pidNamespaceId, inContainer, operation, startedAt }` (`L1065-L1075`) validated cleanly by shared `inspectLockRecord()` (`L878-L908`).
- Rejects symlinks (`assertNotSymlinkAndRead`, `L910-L933`) and malformed/missing/`NaN` `startedAt` (`DEPLOY_LOCK_OP_MUTEX_INVALID`) without automatic removal.
- Zero age-based expiration on `.op.lock` or `.op-recover.lock`.
- Live or unverified/remote `.op.lock` CANNOT be broken (`DEPLOY_LOCK_ACTIVE` / `DEPLOY_LOCK_REMOTE_UNVERIFIED`, even with `--recover-op-lock`).
- Recovery serializes cleanly via `.op-recover.lock` (`O_EXCL`), checks `curOpHolder.opId === opHolder.opId` (`L1134`), cleans owned tokens safely (`removeOwnedFile`, `L935-L947`), and never ignores `unlinkSync` errors (`F-20F-1` low ergonomics note on `.op-recover.lock` diagnostics only).

---

## 4. Audit C — Process-Level Test Validity ([`fly-lock-worker.js`](../../backend/tests/helpers/fly-lock-worker.js) & [`deploy-fly-single.test.js#L1192-L1567`](../../backend/tests/deploy-fly-single.test.js#L1192-L1567))

- **Production code invoked:** `fly-lock-worker.js#L2` directly imports production `acquireDeployLock` and calls `handle.release()`.
- **Real OS processes & temp files:**
  - **Scenarios 1, 2, 4 & 7** genuinely spawn competing parallel Node child processes against real OS temp directories (synchronized via `goFile` polling every `5ms` with `Atomics.wait` and real `child.kill('SIGKILL')`), inspecting `lockPath` JSON and `fs.readdirSync(lockDir)` afterward (`[]` clean cleanup verified).
  - **Scenarios 3, 5 & 6** spawn real Node OS child processes and send real OS `SIGKILL` while workers pause inside real `opMutexPath` via `fly-lock-worker.js` `onBeforeReleaseUnlink` / `onBreakMutexAcquired` hooks — mixing deterministic pause timing with real separate-process `EEXIST`/`SIGKILL`/filesystem contention (`opMutexPath` + `lockPath` preserved & `--recover-op-lock` verified).
- **Explicitly simulated / mocked in-process scenarios (distinguished cleanly):**
  - `Scenario 8` (remote/corrupt `.op.lock`), `Scenario 10` (`fsOps.unlinkSync` `EACCES`), and `Test 11` (`signalTarget` `EventEmitter` aborting a spawned `sleep` child process via `SIGTERM`) use deterministic in-process fault injection cleanly (`PASS`).
  - `Scenario 9` (`F-20F-2` note): real `fs.symlinkSync` on `lockPath` runs where OS permissions allow (skipping cleanly to mocked `lstatSync` on unprivileged Windows), while `opMutexPath` uses mocked `lstatSync`.

---

## 5. Audit D — Asynchronous Command & Signal Safety (`L777-L808, L1445-L1760`)

- `defaultRunCommandAsync()` spawns asynchronously without blocking Node's event loop, preserves `result.signal` cleanly (`L802`), forwards `AbortController` `abort` via `child.kill('SIGTERM')` (`L790`), and resolves ONLY on `'close'` or `'error'` (`L785-L807`), holding the deployment lock until the Fly subprocess finishes.
- Verified all `13` `execFly(...)` call sites use `await execFly(...)`, and `execFly` checks `assertNotInterrupted()` before spawning (`L1470`) and right after child exit (`L1476`), propagating `SIGINT` and `SIGTERM` into `DEPLOY_INTERRUPTED` before unwinding through `finally { lockHandle.release(); }`.
- Cleanup failures (`DEPLOY_LOCK_CLEANUP_FAILED`, `DEPLOY_LOCK_OWNERSHIP_LOST`, `op_mutex_cleanup_failed`) never throw away primary errors (`L1734-L1739`), never delete another owner's lock, and leave `lockPath` intact preserving exclusion. (Low note `F-20F-3`: no `SIGKILL` fallback timer if an aborted `flyctl` child ignores `SIGTERM`, and no `assertNotInterrupted()` immediately between `L1624` and `L1625` prior to `execFly`.)

---

## 6. Audit E & Audit F — Remote Coordination & Fly Configuration Parity

- **Remote / CI / Manual coordination (`Audit E`):** `backend/fly.toml#L9-L16`, `--help`, and `DEPLOY_LOCK_HELD` accurately reflect actual guarantees: default `os.tmpdir()` locks do **not** synchronize manual workstations with CI VMs or separate hosts. Multi-host mutual exclusion depends externally on `.github/workflows/deploy-backend-single.yml` `concurrency` (`group: fly-backend-staging, cancel-in-progress: false`, `workflow_dispatch`, `environment: staging`, `permissions: contents: read`, 40-char pinned action SHAs) plus GitHub Environment approvals and scoped Fly token RBAC.
- **Fly parity (`Audit F`):** `FLY_PARITY_ASSUMPTIONS` (`L22-L37`) accurately separates `superfly/fly-go` (`machine_types.go`) Machine JSON fields from `fly.toml`-only fields (`[deploy]`, `[build]`) and explicitly notes Go `omitempty` live-serialization risk (`min_machines_running`, `autostop: "off"`, `ports[]`, `stop_config.timeout`) without claiming unverified live provider compatibility. `assertMachineMatchesFlyToml()` strictly rejects omitted safety fields (`MACHINE_CONFIG_DRIFT`) and enforces optional `[[vm]]`/`cfg.guest.memory_mb` (`L715-L720`).

---

## 7. Independent Verification Summary (Audit G)

| Check | Exact Observed Result | Verification Basis |
|---|---|---|
| Targeted deploy, hosting & readiness suites (`hosting-config.test.js`, `deploy-fly-single.test.js`, `step18-server-wiring.test.js`) | **Exit `0` — `21/21` pass (`0` fail, `0` skipped, `8,681.16 ms`)** (incl. Scenarios `1–10` in `1,873.35 ms`) | Real child OS processes (`Scenarios 1–7`) + simulated/mocked unit scenarios |
| Full backend offline suite (`npm --prefix backend test`) | **Exit `0` — `880/880` pass (`0` fail, `0` skipped, `45,922.71 ms`)** | Deterministic + multi-process lock suites (`flyctl` mocked) |
| Full frontend offline suite (`npm --prefix frontend test`) | **Exit `0` — `96/96` pass (`0` fail, `0` skipped, `33,188.36 ms`)** | Deterministic offline |
| Node syntax (`deploy-fly-single.mjs`, `fly-lock-worker.js`) | **Exit `0`** | Static syntax check |
| TOML (`backend/fly.toml`) & workflow YAML check | **Exit `0`** (`chatzy-api-staging`, `sin`, `immediate`, `15s`, `1`, `2000`, `4000`; `YAML_LEN 5210`, `HAS_TABS False`, `ALL_SHA40 True`, `SHAS 3`) | Static parser & structural validation (`PyYAML` absent locally) |
| CLI `--help` & localhost validation check | **Exit `0`** (`--help` incl. `--recover-op-lock` & `os.tmpdir()` notice); **Exit `1` `DEPLOY_INVALID_ARGS`** on localhost reject | Live CLI execution |
| Hygiene & `.env` integrity | `git diff --check` **Exit `0`**; `backend/.env` (`934` B) & `frontend/.env` (`35` B) unmodified (`18-11-2026`); `MATCHMAKING_ENABLED = "false"` | Workspace verification |
| Live `flyctl` / Fly Machines API | *(Not executed — read-only offline audit; `flyctl` absent)* | Provider-dependent (deferred to authorized staging inspect) |

Stopped cleanly after completing Step 1.20F independent audit report without starting Step 1.21.
