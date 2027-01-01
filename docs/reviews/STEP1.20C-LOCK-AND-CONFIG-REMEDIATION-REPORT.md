# Step 1.20C — Critical Deployment Lock and Fly Configuration Parity Remediation Report

**Date:** 2026-12-22  
**Branch:** `feature/phase1-step1.6`  
**Audit Remediated:** [`STEP1.20B-INDEPENDENT-REMEDIATION-AUDIT-REPORT.md`](./STEP1.20B-INDEPENDENT-REMEDIATION-AUDIT-REPORT.md) (`STEP1.20B_AUDIT_BLOCKED`)  
**Final Status:** **`STEP1.20C_PASS_WITH_WARNINGS`** *(All blocking Audit C lockfile concurrency/ownership findings and Audit D/A Fly parity/image gaps passed all deterministic offline adversarial tests; live `flyctl` provider JSON serialization, live deploy/rollback execution, `PyYAML` AST parsing, and external GitHub/Fly RBAC controls remain provider-dependent.)*

---

## 1. Executive Summary & Scope Modified

Remediated every blocking and parity finding from Step 1.20B without executing any Fly CLI/cloud operations, DB calls, matchmaking changes, `.env` edits, or git commits:

- [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs): Replaced age-based remote lock bypass and non-atomic unlink/release with UUID ownership locking (`acquireDeployLock` at `#L856`), strict ISO timestamp parsing (`parseStrictIsoTimestampMs` at `#L767`), Linux kernel+PID-namespace inspection (`getDefaultLockEnvironment` at `#L773`), atomic mutex-serialized quarantine takeover, ownership-verified `renameSync`+recheck release (`#L1041`), signal abort cleanup (`SIGINT`/`SIGTERM`), pre-lock target image validation, complete `fly.toml` runtime/service validation (`assertSafeFlyTomlConfig` at `#L321`), fail-closed Machine parity checks (`assertMachineMatchesFlyToml` at `#L551`), and strict `config.image` / repository checks (`assertMachineMatchesImage` at `#L453`).
- [`backend/fly.toml`](../../backend/fly.toml#L7-L15): Documented explicitly that default local `os.tmpdir()` locks do not synchronize across separate machines or CI runners.
- [`backend/tests/deploy-fly-single.test.js`](../../backend/tests/deploy-fly-single.test.js#L533-L1073): Updated realistic Fly Machine payload fixtures and added deterministic adversarial regressions covering Tests 1–11.
- [`backend/tests/hosting-config.test.js`](../../backend/tests/hosting-config.test.js#L281-L286): Enforced removal of `STALE_LOCK_MIN_AGE_MS`, presence of `--confirm-remote-lock-dead`, and the `os.tmpdir()` cross-host lock limitation notice in `fly.toml`.

---

## 2. Step 1.20B Findings & Resolution Matrix

| Step 1.20B Finding | Source Reference | Resolution Implemented | Offline Verification |
|---|---|---|---|
| **Audit C1 — Age-based remote break & `NaN` `startedAt` bypass** | [`deploy-fly-single.mjs#L46-L160,L767-L830,L892-L935`](../../backend/scripts/deploy-fly-single.mjs#L767-L830) | Removed `STALE_LOCK_MIN_AGE_MS` completely. `parseStrictIsoTimestampMs()` requires full ISO-8601 format and finite `Date.parse(...) > 0`. Missing, corrupt, wrong-app, or `NaN` metadata fail with `DEPLOY_LOCK_INVALID_METADATA` even under `--break-stale-lock`. Remote/unverified breaks fail closed (`DEPLOY_LOCK_REMOTE_UNVERIFIED`) unless operator passes exact held `--confirm-remote-lock-dead <lockId>` (verified via `DEPLOY_LOCK_ID_MISMATCH`). | **PASS** (Tests 1 & 2) |
| **Audit C2 — Non-atomic break & unguarded `releaseLock()` TOCTOU** | [`deploy-fly-single.mjs#L949-L1117`](../../backend/scripts/deploy-fly-single.mjs#L949-L1117) | Serialized break-and-replace via exclusive `${lockPath}.op.lock` (`O_EXCL`), re-verified exact `lockId` inside critical section (`DEPLOY_LOCK_CHANGED_DURING_BREAK`), quarantined stale lock via `renameSync`+recheck before unlinking, and verified newly created `lockId`. `release()` inspects `lstatSync` (refusing symlinks), checks `lockId && pid`, stages via `renameSync(lockPath, releaseTempPath)` and re-verifies `movedHolder.lockId === lockId` (restoring swapped successor locks intact without unlinking!), never unlinking blindly. | **PASS** (Tests 3A, 3B, 4 & 5) |
| **Audit C3 — Host/CI/container ambiguity, `os.tmpdir()` scope & pre-`try` lock leak** | [`deploy-fly-single.mjs#L21,L773-L935,L1157-L1496`](../../backend/scripts/deploy-fly-single.mjs#L773-L935) | Always runs `pidAlive(holder.pid)` when `host` OR `pidNamespaceId` matches—regardless of `runnerId` (`DEPLOY_LOCK_ACTIVE`). Refuses hostname+PID assumptions across differing `runnerId`, containers (`inContainer`), or mismatched/missing `pidNamespaceId` (`DEPLOY_LOCK_REMOTE_UNVERIFIED`). Moved `validateRegistryImageRef` (`L1172-L1173`) before `acquireDeployLock()`. Added `AbortController` `SIGINT`/`SIGTERM` cleanup (`DEPLOY_INTERRUPTED`), explicit cleanup failure errors (`DEPLOY_LOCK_CLEANUP_FAILED`, `DEPLOY_LOCK_OWNERSHIP_LOST`) that never mask primary errors, and explicit cross-host `os.tmpdir()` documentation in CLI `--help`, `DEPLOY_LOCK_HELD`, and `fly.toml`. | **PASS** (Tests 6, 7 & 11) |
| **Audit D — Omitted Machine fields & missing runtime parity checks** | [`deploy-fly-single.mjs#L233-L407,L551-L675`](../../backend/scripts/deploy-fly-single.mjs#L321-L675) | `parseDurationSeconds()` normalizes Fly string (`15s`) and nanosecond (`15000000000`) timeouts. `assertSafeFlyTomlConfig()` now enforces `kill_timeout >= max(10, shutdownMs/1000 + 5)`, `internal_port`, `force_https = true`, `auto_stop_machines = "off"`, `auto_start_machines = false`, `min_machines_running = 1`, `processes = ["app"]`, `[http_service.concurrency]` (`connections`, `>=2000`/`>=4000`), and `/api/ready` HTTP `GET`. `assertMachineMatchesFlyToml()` now rejects missing `machine.config`, missing `region`/`metadata.fly_process_group`/`config.image`, missing/short `stop_config`, missing/mismatched `cfg.env`, empty/missing `cfg.services`, missing/wrong `ports`/`force_https`, `autostop`, `autostart`, `min_machines_running`, `concurrency`, and missing/wrong `/api/ready` health checks (`MACHINE_CONFIG_DRIFT`). Applying TOML edits via `--apply-toml-config` still updates only after Stop-Verified `0` serving without creating a 2nd Machine. | **PASS** (Tests 8, 9 & 10) |
| **Audit A — String `image_ref` `config.image` & object repo/tag edges** | [`deploy-fly-single.mjs#L453-L545`](../../backend/scripts/deploy-fly-single.mjs#L453-L545) | String `image_ref` branch (`L477-L495`) now parses `config.image` through `parseRegistryImageRef(configImgRaw, appName)` identically to the object branch; object `image_ref` now enforces strict `repository === expected.repository` and rejects `:latest` / invalid tags even on digest-only matches. | **PASS** (Test lines `1050-1072`) |

---

## 3. Configuration Parity Boundaries (Represented vs Provider-Dependent)

As required, validation strictly distinguishes settings represented in per-Machine JSON vs settings verified only in `fly.toml` / Fly provider runtime:

- **Verified directly in per-Machine payload (`assertMachineMatchesFlyToml` / `assertMachineMatchesImage`):** `machine.id`, `machine.region`, `machine.state`, `image_ref` (`registry`, `repository`, `tag`, `digest`), `config.image`, `config.metadata.fly_process_group`, `config.auto_destroy`, `config.stop_config.{signal,timeout}`, `config.env`, `config.services[internal_port=8080].{ports,force_https,autostop,autostart,min_machines_running,concurrency,checks}`, and `config.checks`. Missing required fields fail closed (`MACHINE_CONFIG_DRIFT`).
- **Verified in `fly.toml` / CLI layers (`assertSafeFlyTomlConfig`, outside per-Machine payload):** `[deploy] strategy = "immediate"`, `[deploy] wait_timeout`, `[build] dockerfile`, and `top.primary_region`.
- **Provider-dependent representation caveats (awaiting first live staging inspect):** Exact Fly Machine JSON normalization on live `fly machine list --json` for `stop_config.timeout` (`"15s"` vs Go nanoseconds), `services[0].autostop` (`"off"` vs `false`), `services[0].ports` structure, and check placement (`services[0].checks` vs `config.checks`), plus live `--apply-toml-config` Machine ID preservation.

---

## 4. Adversarial Test Cases & Verification Results

### 4.1 Targeted Step 1.20C Suites (`deploy-fly-single.test.js` lines `533–1073`, `hosting-config.test.js`, `step18-server-wiring.test.js`)

| Adversarial Test Case | Covered Behavior & Expected Outcome | Result |
|---|---|---|
| **Test 1 (`L548-L575`)** | Missing `startedAt`, empty `startedAt`, `'not-a-date'` (`NaN`), date-only `'2026-12-22'`, numeric `startedAt`, missing `lockId`, and `{corrupt-json` all refuse `--break-stale-lock` (`DEPLOY_LOCK_INVALID_METADATA`) and preserve file contents untouched. | **PASS** |
| **Test 2 (`L577-L621`)** | Remote lock `10` hours old refuses `--break-stale-lock` (`DEPLOY_LOCK_REMOTE_UNVERIFIED`); wrong confirmation token fails (`DEPLOY_LOCK_ID_MISMATCH`); exact `--confirm-remote-lock-dead <lockId>` atomically takes over and releases cleanly. | **PASS** |
| **Tests 3A & 3B (`L623-L709`)** | Simultaneous breaker inside `op.lock` fails (`DEPLOY_LOCK_BREAK_CONTENTION`); late breaker after initial inspection sees `lockId` changed and aborts (`DEPLOY_LOCK_CHANGED_DURING_BREAK`) leaving winner's active lock intact. | **PASS** |
| **Tests 4 & 5 (`L711-L761`)** | Lock swapped inside `onBeforeReleaseRename` right between inspection and `renameSync` restores swapped successor intact and throws `DEPLOY_LOCK_OWNERSHIP_LOST`; direct stale handle `release()` returns `ownership_mismatch` leaving successor lock untouched. | **PASS** |
| **Test 6 (`L763-L799`)** | Shared hostname with differing `GITHUB_RUN_ID`: live PID throws `DEPLOY_LOCK_ACTIVE` (active-process check never bypassed); dead/missing `pidNamespaceId` refuses cross-run break (`DEPLOY_LOCK_REMOTE_UNVERIFIED`). | **PASS** |
| **Test 7 (`L801-L838`)** | PID reuse (`pidAlive: () => true`) fails closed (`DEPLOY_LOCK_ACTIVE`); differing container `pidNamespaceId` with identical `hostname: 'app'` refuses (`DEPLOY_LOCK_REMOTE_UNVERIFIED`). | **PASS** |
| **Tests 8, 9 & 10 (`L971-L1073`)** | Missing `machine.config`, missing `cfg.env`/`cfg.services`/checks/`stop_config`/`metadata`/`config.image`, short `kill_timeout`, wrong `autostop`/`autostart`/`min_machines_running`/`force_https`/`concurrency`/region/group/check path, unsafe `fly.toml` values, and string `image_ref` `config.image` tag mismatch / nested repo / `:latest` all throw fail-closed (`MACHINE_CONFIG_DRIFT` / `UNSAFE_FLY_CONFIG` / `IMAGE_MISMATCH`). | **PASS** |
| **Test 11 (`L840-L969`)** | Simulated `unlinkSync` `EACCES` throws `DEPLOY_LOCK_CLEANUP_FAILED` on clean deploy and preserves `FLY_COMMAND_FAILED` (`err.lockRelease.reason === 'cleanup_failed'`) when deploy already failed; `SIGINT`/`SIGTERM` triggers `DEPLOY_INTERRUPTED`, aborts pre-stop, releases only verified-owned locks (preserving external successor locks), cleans up listeners; invalid programmatic rollback image exits `DEPLOY_INVALID_IMAGE` before acquiring any lock. | **PASS** |

### 4.2 Full Command & Environment Integrity Totals

| Check | Command | Observed Result |
|---|---|---|
| **Targeted deploy, hosting & readiness tests** | `node --test backend/tests/hosting-config.test.js backend/tests/deploy-fly-single.test.js backend/tests/step18-server-wiring.test.js` | **Exit `0` — `20/20` pass (`0` fail, `0` skipped, `8,676.80 ms`)** |
| **Full backend test suite** | `npm --prefix backend test` | **Exit `0` — `879/879` pass (`0` fail, `0` skipped, `43,466.02 ms`)** |
| **Full frontend test suite** | `npm --prefix frontend test` | **Exit `0` — `96/96` pass (`0` fail, `0` skipped, `33,120.94 ms`)** |
| **Node syntax & CLI safeguards** | `node --check backend/scripts/deploy-fly-single.mjs`; `npm --prefix backend run deploy:fly:single -- --help`; `deploy:fly:rollback ... --ready-url https://localhost/api/ready` | **Exit `0`** (`--check`, `--help` incl. `--confirm-remote-lock-dead` & `os.tmpdir()` notice); **Exit `1` `DEPLOY_INVALID_ARGS`** on localhost |
| **TOML & Workflow checks** | Python `tomllib.loads` (`backend/fly.toml`); workflow length/tab scan | **Exit `0`** (`chatzy-api-staging`, `sin`, `immediate`, `15s`, `1`, `2000`, `4000`); `YAML_LEN 5210`, `HAS_TABS False` |
| **Diff & `.env` integrity** | `git diff --check`; `Get-ChildItem backend/.env*, frontend/.env*` | **Exit `0`**; `backend/.env` (`934` B) & `frontend/.env` (`35` B) unmodified (`18-11-2026`); `MATCHMAKING_ENABLED = "false"` preserved |

---

## 5. Remaining Limitations & Provider-Dependent Scope

1. **Distributed vs Local Lock Scope:** Default local `os.tmpdir()` locks synchronize callers sharing the same host directory and kernel PID namespace cleanly, but **cannot** provide cross-host distributed locking between a manual operator workstation and an ephemeral GitHub Actions runner VM. Cross-host mutual exclusion relies on external GitHub workflow serialization (`concurrency: { group: fly-backend-staging, cancel-in-progress: false }`), operator coordination, and scoped Fly/GitHub permissions.
2. **Offline vs Provider Verification:** Because `flyctl` is unavailable locally and live Fly/DB operations are prohibited, live `flyctl deploy --build-only --push` stdout digests, real `fly machine list --json` payload normalization, `--apply-toml-config` Machine ID behavior, Fly Proxy `stopped` responses, `PyYAML` AST parsing, and external GitHub Environment / Fly token RBAC configuration remain to be verified independently during authorized live staging audit/provisioning.

Stopped after Step 1.20C verification without starting Step 1.21.
