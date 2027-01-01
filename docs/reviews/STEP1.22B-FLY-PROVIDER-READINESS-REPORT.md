# chatZy — Step 1.22B Fly.io Provider Readiness Audit Report

**Date:** `2026-12-22`  
**Branch:** `feature/phase1-step1.6`  
**Audit Scope:** Local `flyctl` availability & version detection (`Phase 1`), local Fly configuration & workflow validation (`Phase 2`), conditional read-only provider session inspection (`Phase 3`), deployment safety verification (`Phase 4`), and classification of findings & external prerequisites (`Phase 5`). **Zero software was installed automatically, and zero cloud modifications, Fly commands, database connections, email sends, DNS edits, source/`.env` modifications, or Git commits/pushes were executed.**

---

## 1. Executive Summary & Overall Status

| Audit Track | Status | Summary |
|---|---|---|
| **Local Fly Configuration & Safety Controls (`Phase 2` & `Phase 4`)** | **`PASS_WITH_WARNINGS`** | `backend/fly.toml`, `backend/scripts/deploy-fly-single.mjs`, and `.github/workflows/deploy-backend-single.yml` passed all local syntax, TOML, CLI fail-closed rejection, and `11/11` targeted deployment/hosting unit & multi-process lock tests (`2,859.88 ms`), carrying non-blocking Low notes (`F-22B-3`, `F-22B-4`, `F-22B-5`). |
| **Fly CLI Availability & Live Provider Checks (`Phase 1`, `Phase 2 CLI validate`, `Phase 3`)** | **`BLOCKED_EXTERNALLY (CLI & Auth Absent)`** | Neither `flyctl`/`fly` nor any authenticated Fly session (`~/.fly/config.yml`, `FLY_API_TOKEN`) is present on Windows or WSL2 (`Ubuntu`), so `flyctl version`, `flyctl config validate`, `flyctl auth whoami`, app existence check for `chatzy-api-staging`, and live Machine inventory inspection could not run locally (`F-22B-1`, `F-22B-2`). |

**Overall Step 1.22B Status:** **`STEP1.22B_BLOCKED_PENDING_FLY_CLI_AND_AUTH`** *(Repo configuration & single-instance deployment controls are ready; live Fly CLI & authenticated provider inspection require external setup before Step 1.23.)*

---

## 2. Phase 1 — Fly CLI Availability & Installation Instructions

Checked Windows `PATH`, standard Windows installation directories, active environment flags, and WSL2 `Ubuntu` without installing any binary:

| Location / Probe | Observed Result |
|---|---|
| Windows `PATH` (`flyctl`, `fly`) | Both **`MISSING`** |
| `%USERPROFILE%\.fly\bin\flyctl.exe`, `%USERPROFILE%\.fly\bin\fly.exe` | Both **`MISSING`** |
| `%LOCALAPPDATA%\Programs\flyctl\flyctl.exe`, `C:\Program Files\flyctl\flyctl.exe` | Both **`MISSING`** |
| `C:\ProgramData\chocolatey\bin\flyctl.exe`, `%USERPROFILE%\scoop\shims\flyctl.exe` | Both **`MISSING`** |
| WSL2 (`Ubuntu`: `command -v flyctl fly ~/.fly/bin/flyctl ~/.fly/bin/fly`) | **`WSL_FLYCTL_MISSING`** |
| Session Auth Indicators (`FLY_API_TOKEN` set check, `%USERPROFILE%\.fly\config.yml`) | `FLY_API_TOKEN_SET=False`, `FLY_CONFIG_EXISTS=False` |
| Recorded `flyctl` Version | **`N/A — not installed`** |

### Official Installation Instructions (`fly.io/docs/flyctl/install/`) — Do Not Auto-Install
Choose **one** supported option when preparing an operator workstation:

- **Windows PowerShell (`iwr` official installer):**
  ```powershell
  pwsh -Command "iwr https://fly.io/install.ps1 -useb | iex"
  ```
  *(Or in Windows PowerShell 5.1: `iwr https://fly.io/install.ps1 -useb | iex`)*
- **Windows Package Manager (`WinGet`):**
  ```powershell
  winget install superfly.flyctl
  ```
- **Windows (`Scoop`):**
  ```powershell
  scoop install flyctl
  ```
- **WSL2 / Ubuntu Linux:**
  ```sh
  curl -L https://fly.io/install.sh | sh
  ```
- **Verify after restarting terminal:** `fly version` (or `flyctl version`).

---

## 3. Phase 2 — Local Fly Configuration Validation Results

Inspected [`backend/fly.toml`](../../backend/fly.toml) (`L1-73`), [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs) (`L1-1782`), and [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml) (`L1-136`):

| Check Command | Exit Code | Observed Outcome |
|---|---:|---|
| `node --check backend/scripts/deploy-fly-single.mjs` | `0` | Syntax valid (`NODE_CHECK_EXIT=0`). |
| `node backend/scripts/deploy-fly-single.mjs --help` | `0` | Prints single-instance usage, flags (`--rollback`, `--apply-toml-config`, `--allow-bootstrap`, `--break-stale-lock`, `--recover-op-lock`), and `os.tmpdir()` cross-host scope limitation. |
| `assertSafeFlyTomlConfig()` + `assertBuildContextValid()` against `backend/fly.toml` | `0` | Validated `app="chatzy-api-staging"`, `region="sin"`, `strategy="immediate"`, `killSignal="SIGTERM"`, `killTimeout="15s"`, `matchmakingEnabled="false"`, `minMachines="1"`, `autoStop="off"`, `autoStart="false"`, `GET /api/ready`, `backend/Dockerfile` (`dockerfileResolved: true`), and `2` parity caveats (`TOML_GUARD_EXIT=0`). |
| `python -c "import tomllib ..."` parsing `backend/fly.toml` | `0` | `PY_TOML_OK chatzy-api-staging sin immediate false`. |
| Python structural workflow inspection on `.github/workflows/deploy-backend-single.yml` | `0` | `WF_TABS False`, `WF_BYTES 5210`, `3` pinned 40-char commit SHAs (`actions/checkout`, `setup-node`, `setup-flyctl`). *(Note: `PyYAML` absent locally: `python -c "import yaml"` exit `1`, `No module named 'yaml'`.)* |
| CLI negative validation (`--ready-url https://localhost/api/ready`) | `1` (Expected) | Failed closed cleanly: `DEPLOY_INVALID_ARGS`. |
| CLI negative validation (`--rollback --image registry.fly.io/chatzy-api-staging:latest`) | `1` (Expected) | Failed closed cleanly: `DEPLOY_INVALID_IMAGE` (`never :latest`). |
| `node --test backend/tests/hosting-config.test.js backend/tests/deploy-fly-single.test.js` | `0` | **`11/11` PASS**, `0` fail, `0` skipped (`2,859.88 ms`, `TEST_EXIT=0`). |
| `flyctl config validate -c backend/fly.toml -a chatzy-api-staging` | **Not Run** | Blocked locally by `F-22B-1` (`flyctl` absent). |

---

## 4. Phase 3 — Provider Read-Only Checks

| Check | Status | Notes |
|---|---|---|
| Account identity (`flyctl auth whoami`) | **NOT EXECUTED** | `flyctl` is missing and no Fly CLI config or `FLY_API_TOKEN` exists locally (`FLY_CONFIG_EXISTS=False`, `FLY_API_TOKEN_SET=False`). |
| App existence (`chatzy-api-staging`) | **NOT EXECUTED** | Cannot query Fly API without installed/authenticated `flyctl`; `chatzy-api-staging` is not assumed provisioned. |
| Machine inventory (`flyctl machine list -a chatzy-api-staging --json`) | **NOT EXECUTED** | Pending CLI installation, authenticated session, and staging app existence verification. |

*(Zero account IDs, tokens, or sensitive identifiers accessed or displayed.)*

---

## 5. Phase 4 — Deployment Safety Verification

Verified directly against [`backend/fly.toml`](../../backend/fly.toml), [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs), and [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml):

| Safety Property | Verification Basis | Outcome |
|---|---|---|
| **1. App Name & Singapore Region** | `fly.toml:16-17` (`app = "chatzy-api-staging"`, `primary_region = "sin"`); workflow `validate` step (`L87-90`) enforces `INPUT_APP_NAME === fly.toml app` and passes `--region sin`; `assertSafeFlyTomlConfig()` (`deploy-fly-single.mjs:360-365`) & `inspectMachineInventory()` (`L743-748`) reject mismatched app/region. | **PASS** |
| **2. Single-Machine Enforcement** | `fly.toml:28-30,52-55` (`strategy = "immediate"`, `auto_stop_machines = "off"`, `auto_start_machines = false`, `min_machines_running = 1`, `processes = ["app"]`); `deploy-fly-single.mjs` uses `--build-only --push` (`L1510-1517`), fails on `list.length > 1` (`MACHINE_COUNT_VIOLATION`, `L731-736`), blocks empty inventory without `--allow-bootstrap` (`L1531-1536`), deploys with `--ha=false --strategy immediate` (`L1606,1636`), and re-verifies `finalMachines.length === 1` (`L1701-1703`). *(See `F-22B-3` for `--apply-toml-config` check timing.)* | **PASS (with `F-22B-3`)** |
| **3. Stop-Before-Start Sequence** | Steps 4–7 (`deploy-fly-single.mjs:1549-1623`): `machine stop --wait-timeout` -> `machine wait --state stopped` -> `machine list` `requiredState: 'stopped'` -> polls `/api/ready` **and** `/api/health` (`oldCheckAttempts: 4`) requiring non-`200` on both (`OLD_INSTANCE_STILL_SERVING`) before updating or starting replacement (`bootstrap` branch `L1626-1629` enforces the same pre-boot non-`200` gate). | **PASS** |
| **4. Readiness Verification (`/api/ready`)** | `fly.toml:61-67` probes `GET /api/ready` (`15s` grace/interval, `5s` timeout); `parseDeployArgs()` (`L136-154`) requires public HTTPS `.../api/ready`; Step 9 (`L1660-1692`) requires `200` JSON `{ ok: true, ready: true, status: 'READY' \| 'DISABLED' }`. | **PASS** |
| **5. Immutable Rollback Image Handling** | `deploy-backend-single.yml:124-136` invokes `--rollback --image "$INPUT_ROLLBACK_IMAGE"`; `parseDeployArgs()` (`L176-181`) forbids `--allow-bootstrap`/`--apply-toml-config` on rollback; `parseRegistryImageRef()` (`L194-228`) rejects `:latest` and non-app refs; Steps 1 & 10 preserve `sha256` digest parity (`assertMachineMatchesImage`, `L493-577`). | **PASS** |
| **6. Lock Safety** | `acquireDeployLock()` (`L1005-1376`) uses `wx` exclusive creation, strict JSON/ISO timestamp/PID/host/app checks (`inspectLockRecord`), symlink refusal (`assertNotSymlinkAndRead`), zero age-based expiry, local PID liveness enforcement rejecting remote auto-breaks (`DEPLOY_LOCK_REMOTE_UNVERIFIED`, `L960-999`), dual `op.lock` + `.op-recover.lock` serialization (`--recover-op-lock`), and direct ownership-verified unlink inside `op.lock`. Explicit limitation (`L18,1767`) states `os.tmpdir()` does not synchronize across hosts/runners. | **PASS (with `F-22B-5`)** |
| **7. Matchmaking Disabled** | `fly.toml:48` sets `MATCHMAKING_ENABLED = "false"`; `assertMachineMatchesFlyToml()` (`L632-642`) asserts `machine.config.env` parity against `[env]`. *(See `F-22B-4` regarding script/secret nuances.)* | **PASS (with `F-22B-4`)** |

---

## 6. Phase 5 — Classified Findings & Remaining External Prerequisites

### Classified Findings

| ID | Severity | Location | Details & Verification Basis | Action Required |
|---|---|---|---|---|
| **F-22B-1** | **BLOCKER (External CLI/Auth)** | Workstation / WSL2 environment (`Phase 1` & `Phase 3`) | `flyctl` / `fly` is absent across Windows and WSL2 (`MISSING`, `WSL_FLYCTL_MISSING`), and no Fly auth config/token is configured (`FLY_CONFIG_EXISTS=False`, `FLY_API_TOKEN_SET=False`). Blocks `flyctl config validate`, `auth whoami`, `chatzy-api-staging` app check, and live Machine inspection. | Operator installs `flyctl` manually, authenticates read-only (`fly auth login`), and executes `flyctl config validate` + read-only `whoami`/`apps`/`machine list` checks. |
| **F-22B-2** | **PROVIDER-DEPENDENT** | [`deploy-fly-single.mjs#L21-L38,L655-L705`](../../backend/scripts/deploy-fly-single.mjs#L21-L38), [`fly.toml#L7-L16`](../../backend/fly.toml#L7-L16), [`deploy-backend-single.yml#L51-L55`](../../.github/workflows/deploy-backend-single.yml#L51-L55) | Offline tests validate mocked payloads only. Live `flyctl` JSON Go `omitempty` behavior (`autostop`, `autostart`, `min_machines_running`, `ports[]`, `stop_config.timeout`), `fly deploy --build-only --push` digest extraction, GitHub Environment `staging` Required Reviewers & branch policy, Fly `$5` Free-plan threshold on `512mb` `sin`, and app-scoped `FLY_API_TOKEN` preventing direct `fly deploy --ha=true` bypass remain externally unverified. | Verify on first authenticated `flyctl machine list --json` / Fly dashboard billing preview & GitHub UI RBAC setup. |
| **F-22B-3** | **LOW** | [`deploy-fly-single.mjs#L1599-L1612`](../../backend/scripts/deploy-fly-single.mjs#L1599-L1612) (vs [`L1633-L1641`](../../backend/scripts/deploy-fly-single.mjs#L1633-L1641)) | Under `--apply-toml-config`, `fly deploy --ha=false --strategy immediate` proceeds to Step 8 (`machine wait`, `L1651`) before Step 10 (`L1697-1705`) re-checks `finalMachines.length === 1` and `id === targetMachineId` (whereas `--allow-bootstrap` verifies `booted.length === 1` immediately at `L1633-1641`). Step 10 still fails closed before returning success. | Optional offline hardening: add immediate `machine list` inventory assertion after `L1610`. |
| **F-22B-4** | **LOW** | [`fly.toml#L48`](../../backend/fly.toml#L48), [`deploy-fly-single.mjs#L433-L441`](../../backend/scripts/deploy-fly-single.mjs#L433-L441), [`deploy-backend-single.yml#L83-L99`](../../.github/workflows/deploy-backend-single.yml#L83-L99) | `MATCHMAKING_ENABLED="false"` is enforced via `fly.toml:48` and `assertMachineMatchesFlyToml()` `config.env` parity (`L632-642`), not hardcoded as forbidden in `assertSafeFlyTomlConfig()` / CI YAML (so later authorized staging rollout works cleanly), and Fly secrets cannot be verified from `machine.config.env`. | Keep `MATCHMAKING_ENABLED="false"` in `backend/fly.toml` and Fly secrets until explicit matchmaking enablement authorization. |
| **F-22B-5** | **LOW** | [`deploy-fly-single.mjs#L789-L805,L1116-L1168`](../../backend/scripts/deploy-fly-single.mjs#L789-L805), `.github/workflows/deploy-backend-single.yml` | Carries `STEP1.20F` `F-20F-1`/`F-20F-3`/`F-20F-4` notes (no `SIGKILL` fallback timer if aborted `flyctl` ignores `SIGTERM`; `.op-recover.lock` `SIGKILL` strands manual host cleanup; `os.tmpdir()` lock is host-local), plus `PyYAML` is absent locally so CI YAML used structural checks + regex unit assertions. | Optional offline hardening: add `SIGKILL` grace timer, `.op-recover.lock` diagnostics, and CI YAML lint check (`actionlint` / `PyYAML`). |

### Remaining External Prerequisites Before Live Provider Execution (`Step 1.23+`)
1. Install `flyctl` cleanly on operator/CI environment and authenticate read-only (`fly auth login`).
2. Run `flyctl config validate -c backend/fly.toml -a chatzy-api-staging` (verifying `fly.toml` syntax against live Fly CLI schema).
3. Verify Fly org billing / `$5` monthly allowance vs `512mb` `sin` estimate ([`STEP1.21` Section 4](./STEP1.21-STAGING-INFRASTRUCTURE-READINESS-REPORT.md)) and provision `chatzy-api-staging` (`0` Machines before first managed deploy) + TiDB staging cluster + custom DNS + Resend domain + Cloudflare Pages.
4. Configure GitHub `staging` Environment (Required Reviewers + protected branch policy) and app-scoped `FLY_API_TOKEN` for `chatzy-api-staging`.
5. Run read-only `flyctl machine list -a chatzy-api-staging --json` after provisioning/bootstrap to confirm `FLY_PARITY_ASSUMPTIONS` (`F-22B-2`).

---

## 7. Next-Step Recommendation

Do **not** start Step 1.23 or execute cloud deployments automatically. Have the operator complete the external prerequisites in Section 6 (beginning with installing `flyctl`, authenticating, and verifying `flyctl config validate -c backend/fly.toml`) when ready to authorize live provider checks.
