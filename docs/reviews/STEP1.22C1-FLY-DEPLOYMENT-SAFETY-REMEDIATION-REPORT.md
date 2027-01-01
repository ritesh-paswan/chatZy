# chatZy — Step 1.22C.1 Fly Deployment Script Safety Corrections Report

**Date:** `2026-12-23`  
**Branch:** `feature/phase1-step1.6`  
**Upstream Audit:** [`STEP1.22C-FLY-READINESS-AUDIT-REPORT.md`](./STEP1.22C-FLY-READINESS-AUDIT-REPORT.md) (`STEP1.22C_BLOCKED`)  
**Scope & Safety Compliance:** Implemented offline safety remediations for all independently verifiable Step 1.22C script/workflow findings (`F-22C-2`, `F-22C-3`, `F-22C-4`, `F-22C-5`) and verified full offline backend suites (`881/881` pass, `22/22` targeted pass). **Zero Fly apps/Machines created, zero deployments or image pushes, zero DB/email/DNS actions, zero payment methods added, zero `.env` modifications, and zero Git commits/pushes.**

---

## 1. Final Status

### Implementation Remediation Status: **`STEP1.22C1_PASS_WITH_WARNINGS`**
### Deployment Go / No-Go State: **Remains `NO-GO`** *(Externally Blocked on Billing Trial Model & Unprovisioned Cloud Prerequisites — See Section 5)*

All software defects identified in Step 1.22C have been corrected and verified with automated offline regression coverage. Live deployment remains blocked outside code changes because the current Fly account (`$1.00` welcome credit expiring `Dec 29, 2026`, no payment method) auto-stops Machines after `5` minutes regardless of `auto_stop_machines = "off"` (`F-22C-1`), `0` Fly apps exist (`[]`), and live provider parity / GitHub Environment controls (`F-22C-7`) require separate cloud authorization.

---

## 2. Exact Files Modified & Safety Changes Applied

| File | Exact Lines | Defect / Requirement Addressed | Verified Behavioral Change |
|---|---|---|---|
| [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs) | `L21-22`, `L1541-1555` | **`F-22C-3` (`--local-only` + registry cost notes)** | Build-only deploy (`build-only-push`) now explicitly passes `--local-only` alongside `--build-only --push --image-label` so `flyctl deploy` uses local/CI Docker instead of spinning up Fly remote builder Machines/volumes (`fly-builder-*`) or Depot builder minutes. Comments (`L21-22`, `L1541-1542`) explicitly document that `--push` still stores OCI layers in `registry.fly.io/<app>` (verify Fly registry storage/egress limits before pushing live). |
| [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs) | `L1514-1538`, `L1559-1575` | **Bootstrap & pre-build inventory safety (no automatic cloud bootstrap)** | Moved `inspect-inventory-before` (`flyctl machine list -a <app> --json`), `NO_EXISTING_MACHINE` check (`!opts.allowBootstrap`), drifted-config check (`!opts.applyTomlConfig`), and `--allow-bootstrap` non-`200` `/api/ready` & `/api/health` precheck **ahead of** `build-only-push`. Missing Fly apps (`[]`), unauthorized `0`-Machine runs, `>1`-Machine violations, drifted configs, or unexpected `200` preboot responses now fail cleanly with **zero image builds and zero registry pushes** (and never run `apps create` or `fly launch`). Added `verify-inventory-after-build` (`L1560-1575`) to abort `MACHINE_COUNT_VIOLATION` if external Machine state changes during the local Docker build. |
| [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs) | `L1583-1589` | **`F-22C-2` (`machine stop --wait-timeout` duration)** | Changed `'--wait-timeout', String(opts.stopTimeoutSec)` -> `'--wait-timeout', \`${opts.stopTimeoutSec}s\`` (`30s` default), matching `flyctl v0.5.39` `-w, --wait-timeout duration` flag syntax and `machine wait --wait-timeout 90s`. |
| [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs) | `L1640-1657` | **`F-22C-4` (No single-Machine bypass after `--apply-toml-config`)** | Added `verify-post-apply-inventory` (`machine list -a <app> --json`) immediately after `apply-toml-config-single-machine` (`fly deploy ... --ha=false --strategy immediate --yes`) enforcing `postApply.length === 1 && postApply[0].id === targetMachineId` **before** Step 8 (`machine wait --state started`) or readiness polling executes. |
| [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs) | `L433-443`, `L635-645` | **`F-22C-5` (Explicit matchmaking disabled lock)** | `assertSafeFlyTomlConfig()` now rejects missing or non-`"false"` `MATCHMAKING_ENABLED` in `fly.toml` (`UNSAFE_FLY_CONFIG`); `assertMachineMatchesFlyToml()` explicitly requires `cfg.env.MATCHMAKING_ENABLED === 'false'` (`MACHINE_CONFIG_DRIFT`). |
| [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml) | `L85-87` | **Workflow matchmaking & no-bootstrap enforcement** | Input validation step now fails closed if `backend/fly.toml` does not declare `MATCHMAKING_ENABLED = "false"`; workflow continues excluding `--allow-bootstrap` and requires manual `workflow_dispatch`. |
| [`backend/tests/deploy-fly-single.test.js`](../../backend/tests/deploy-fly-single.test.js) | `L191-206`, `L1569-1807` | **Regression coverage** | Updated expected `invocations` sequence in `F1 & F2` test (`machine list` pre-build, `--local-only`, `--wait-timeout 15s`, `verify-inventory-after-build`) and added `'Step 1.22C.1 Safety Corrections: ...'` covering all corrected defects and preserving rollback/stop-before-start invariants. |
| [`backend/tests/hosting-config.test.js`](../../backend/tests/hosting-config.test.js) | `L262-292` | **Static workflow/script guard assertions** | Verifies workflow validates `MATCHMAKING_ENABLED`, omits `--allow-bootstrap`, and `deploy-fly-single.mjs` includes `'--local-only'` and `` `${opts.stopTimeoutSec}s` ``. |

---

## 3. Preserved Deployment, Rollback & Matchmaking Invariants

- **Stop-Old-Before-Start-New Preserved (`L1580-1695`):** Existing Machine is stopped cleanly with `--wait-timeout 30s`, awaited via `machine wait --state stopped`, re-verified via `verify-stopped-inventory` (`requiredState: 'stopped'`), and confirmed non-`200` on **both** `/api/ready` and `/api/health` (including rejecting `200 DRAINING`) before updating/applying TOML config/starting replacement (`verify-prestart-inventory` + `start-replacement-machine` + `machine wait --state started` + `/api/ready` HTTP `200` `{ ok: true, ready: true, status: 'READY'|'DISABLED' }` + `verify-final-inventory`).
- **Bootstrap Behavior With Zero Apps / Zero Machines:** Never executes `fly apps create` or `fly launch`. Missing app (`machine list` error) or `0` Machines without `--allow-bootstrap` rejects cleanly **before** local Docker build or `--push`. GitHub Actions workflow still omits `--allow-bootstrap`.
- **Rollback Safety & Immutable Image Refs (`L176-237`, `L493-577`, `L1576`):** `--rollback` still refuses `--allow-bootstrap`/`--apply-toml-config`, rejects `:latest` and malformed refs before acquiring any lockfile, skips building entirely, stops/drains existing Machine first, and verifies registry/repo/tag/`sha256` digest across both `image_ref` and `config.image`.

---

## 4. Verification & Test Results (Post-Final-Edit, Zero Cloud/DB Actions)

| Check / Command | Exit Code | Observed Result |
|---|---:|---|
| `node --check backend/scripts/deploy-fly-single.mjs` | `0` | Syntax valid (`SYNTAX_EXIT=0`). |
| `node --test backend/tests/hosting-config.test.js backend/tests/deploy-fly-single.test.js backend/tests/step18-server-wiring.test.js` | `0` | **`22/22` PASS**, `0` fail, `0` skipped (`9,679.45 ms`, `TARGETED_EXIT=0`). |
| `npm --prefix backend test` | `0` | **`881/881` PASS**, `0` fail, `0` skipped (`35,604.41 ms`, `BACKEND_EXIT=0`). |
| `git diff --check` | `0` | Exit `0` (`DIFF_CHECK=0`, zero whitespace defects). |

---

## 5. Remaining External Blockers & Notes Before Step 1.22D / Provisioning

1. **`F-22C-1` [HIGH — Trial Billing Blocker]:** Adding `--local-only` avoids remote builder charges, **but does not bypass Fly's `$1.00` no-card 5-minute forced Machine stop rule** (`expiring Dec 29, 2026`). Normal always-on staging (`fly.toml` `auto_stop_machines = "off"`, `auto_start_machines = false`) remains **`NO-GO`** without a payment method (or an explicit `< 5`-minute single-boot smoke limitation before expiry).
2. **`F-22C-7` [PROVIDER-DEPENDENT]:** `flyctl apps list --json` remains `[]`; staging TiDB, DNS, Resend, Fly app pre-creation (`flyctl apps create`), scoped secrets (`MATCHMAKING_ENABLED="false"`, `.stage_app`), GitHub `staging` Environment RBAC + app-scoped `FLY_API_TOKEN`, live `--allow-bootstrap`, and first read-only `machine list --json` Go `omitempty` parity verification remain external prerequisites.
3. **`F-20F-1 / F-20F-3 / F-20F-4` [LOW]:** Carried non-blocking host-local lock ergonomics & child `SIGTERM` fallback notes from [`STEP1.20F`](./STEP1.20F-INDEPENDENT-LOCK-AUDIT-REPORT.md).
