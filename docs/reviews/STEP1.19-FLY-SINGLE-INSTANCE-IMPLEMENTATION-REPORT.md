# Step 1.19 — Fly.io Single-Instance Deployment Safety Implementation Report

**Date:** 2026-12-22  
**Branch:** `feature/phase1-step1.6`  
**Final Status:** **`STEP1.19_PASS_WITH_WARNINGS`** *(All single-instance safeguards, TOML updates, manual/CI orchestrator workflows, and offline tests (`877/877`) passed locally; live `flyctl` CLI/provider checks remain unexecuted because `fly`/`flyctl` is absent locally and no cloud deployment was authorized)*

---

## 1. Executive Summary

Step 1.19 implemented defense-in-depth non-overlapping deployment and rollback safeguards for chatZy's process-local stateful backend across `fly.toml`, a dedicated fail-closed 10-step Node orchestrator (`deploy-fly-single.mjs`), a concurrency-locked manual GitHub Actions workflow, and offline regression tests:

- **Single-Instance Architecture Kept Explicit:** Exactly one Singapore (`sin`) backend Machine (`count === 1`); no second HA replica, no `canary`/`bluegreen`, and no changes to database deadlines, admission lanes, pool sizes, matchmaking enablement (`MATCHMAKING_ENABLED = "false"`), `Dockerfile`, `.env`, or frontend files.
- **Zero Reliance on TOML Flags Alone:** Updated [`backend/fly.toml`](../../backend/fly.toml) to `[deploy] strategy = "immediate"` (removing `max_unavailable = 1`) and `[[http_service.checks]] path = "/api/ready"`, while enforcing `count <= 1`, `stop -> wait stopped -> verify old not serving -> update --skip-start -> start -> wait settled -> poll /api/ready 200 -> final inventory == 1` externally.

---

## 2. Files Changed & Created

| File | Purpose |
|---|---|
| [`backend/fly.toml`](../../backend/fly.toml) | Switched `[deploy]` to `strategy = "immediate"` (removed `max_unavailable = 1`), switched `[[http_service.checks]]` `path = "/api/ready"`, updated operational warnings against unguarded `fly deploy` / TOML reliance. Preserved `sin`, `SIGTERM`, `kill_timeout = "15s"`, `MATCHMAKING_ENABLED = "false"`, `auto_stop_machines = "off"`, `auto_start_machines = false`, `min_machines_running = 1`, `TRUST_PROXY_HOPS = "1"`, `COOKIE_SAMESITE = "lax"`, concurrency limits (`2000`/`4000`), and `shared-cpu-1x` (`512mb`). |
| [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs) *(new)* | Fail-closed 10-step stop-old-before-start-new orchestrator for both deployments and explicit immutable-image rollbacks (`parseDeployArgs`, `validateRegistryImageRef`, `assertSafeFlyTomlConfig`, `inspectMachineInventory`, `runSingleInstanceDeploy`). Excluded automatically from runtime Docker image by `**/scripts` in `.dockerignore`. |
| [`backend/package.json`](../../backend/package.json) | Added `"deploy:fly:single"` and `"deploy:fly:rollback"` scripts pointing to `scripts/deploy-fly-single.mjs` (zero dependency or `package-lock.json` changes). |
| [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml) *(new)* | Manual `workflow_dispatch`-only CI deployment & rollback workflow enforcing `concurrency: { group: "fly-backend-${{ inputs.app_name }}", cancel-in-progress: false }`, offline tests + `flyctl config validate`, and calling `deploy-fly-single.mjs`. |
| [`backend/tests/hosting-config.test.js`](../../backend/tests/hosting-config.test.js) | Updated `fly.toml` test assertions (`immediate`, no `max_unavailable`, `/api/ready`), verified `deploy-fly-single.mjs` is excluded from Docker `/app`, and validated `.github/workflows/deploy-backend-single.yml`. |
| [`backend/tests/deploy-fly-single.test.js`](../../backend/tests/deploy-fly-single.test.js) *(new)* | Offline unit, fault-injection, real local HTTP `/api/ready`, lock-contention, TOML-rejection, and CLI subprocess tests for Step 1.19. |

---

## 3. Strict 10-Step Deployment & Rollback Sequences

### 3.1 Deployment Sequence (`node backend/scripts/deploy-fly-single.mjs --app <app> --ready-url https://<host>/api/ready`)

Before running CLI steps, the script parses & validates HTTPS `/api/ready` URL + args, verifies `backend/fly.toml` via `assertSafeFlyTomlConfig()` (`primary_region == region`, `strategy == "immediate"`, no `max_unavailable`, `kill_signal == "SIGTERM"`, `auto_start_machines == false`, `checks[0].path == "/api/ready"`), and acquires an exclusive atomic lockfile (`chatzy-fly-deploy-<app>.lock`, released in `finally`):

1. **Build & Publish Without Starting:** `flyctl deploy -c <config> -a <app> --build-only --push --image-label <tag>` -> extracts & validates `registry.fly.io/<app>:<tag>` before touching running Machines.
2. **Inspect Inventory:** `flyctl machine list -a <app> --json` -> parses array, checks every record `id`, `region`, `config.metadata.fly_process_group`, and `state`.
3. **Fail-Closed Inventory Gate:** Aborts **immediately without mutations** on `> 1` Machine (`MACHINE_COUNT_VIOLATION`, whether started or stopped standby), wrong region (`UNEXPECTED_MACHINE_REGION`), wrong process group (`UNEXPECTED_MACHINE_GROUP`), unexpected/transitional state (`AMBIGUOUS_MACHINE_STATE`), malformed JSON (`AMBIGUOUS_MACHINE_INVENTORY`), or `0` Machines (`NO_EXISTING_MACHINE`) unless `--allow-bootstrap` is explicitly passed.
4. **Stop Existing Machine:** If `state !== 'stopped'`, invokes `flyctl machine stop <id> -a <app> --wait-timeout <stopTimeoutSec>`.
5. **Verify Old Machine Stopped:** Runs `flyctl machine wait <id> -a <app> --state stopped --wait-timeout <waitTimeout>` followed by fresh `flyctl machine list -a <app> --json` confirming `length === 1`, exact `id`, and `state === 'stopped'`.
6. **Verify Zero Old Instances Serving:** Independently polls public `/api/ready` and `/api/health` (`oldCheckAttempts` retries); **refuses to proceed (`OLD_INSTANCE_STILL_SERVING`)** if `/api/ready` still returns `200` or `/api/health` still returns non-draining `200`. *(Also checks `/api/ready` != `200` prior to initial bootstrap when `count === 0` + `--allow-bootstrap`.)*
7. **Update Image Stopped & Start Replacement:** For existing `count === 1`, runs `flyctl machine update <id> -a <app> --image <imageRef> --skip-start --yes`, re-confirms `flyctl machine list --json` still shows `1` `stopped` Machine, and then runs `flyctl machine start <id> -a <app>`. *(Only on explicit `--allow-bootstrap` with `0` Machines: runs `flyctl deploy ... --ha=false --strategy immediate --yes`.)*
8. **Wait for Settlement:** `flyctl machine wait <id> -a <app> --state settled --wait-timeout <waitTimeout>`.
9. **Independent `/api/ready` Confirmation:** Polls `GET https://<host>/api/ready` within bounded deadline until HTTP `200` with `{ ok: true, ready: true, status: 'READY' | 'DISABLED' }`; fails closed (`REPLACEMENT_NOT_READY`) with explicit single-instance rollback command if still `503 STARTING`/`RECOVERING`/`UNAVAILABLE`.
10. **Final Inventory Check:** Re-runs `flyctl machine list -a <app> --json` verifying `length === 1`, intended `id`, `region`, `state === 'started'`, and matching `image_ref` / `config.image`.

### 3.2 Rollback Sequence (`--rollback --app <app> --image registry.fly.io/<app>:<prev-tag> --ready-url https://<host>/api/ready`)

- Requires an explicit immutable Fly registry tag/digest belonging to `--app` (rejecting `:latest` or foreign apps via `validateRegistryImageRef()`).
- Skips Step 1 (`deploy --build-only`) and executes identical **Steps `2 -> 3 -> 4 -> 5 -> 6 -> 7(previousImage) -> 8 -> 9 -> 10`** under the same deploy lock and inventory/readiness gates. Never boots a parallel Machine.

---

## 4. Machine Inventory & Manual/Automated Protections

- **Manual Path Protections:**
  - `backend/fly.toml` documents prominently why raw `fly deploy` defaults to 2 HA Machines and directs operators to `npm --prefix backend run deploy:fly:single` / `deploy-fly-single.mjs`.
  - Atomic `O_EXCL` (`wx`) lockfile rejects two overlapping operator runs targeting the same app (`DEPLOY_LOCK_HELD`).
  - `assertSafeFlyTomlConfig()` refuses running the orchestrator if `fly.toml` was edited back to `rolling`, `max_unavailable`, `auto_start_machines = true`, or `/api/health`.
- **Automated Path Protections ([`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml)):**
  - Strictly `workflow_dispatch` (no push/PR auto-deploys).
  - Enforces `concurrency: { group: "fly-backend-${{ inputs.app_name }}", cancel-in-progress: false }` so queued CI runs wait rather than cancelling an active `stop -> update -> start` mid-step.
  - Runs offline hosting + deploy-safeguard unit tests and `flyctl config validate` before invoking `deploy-fly-single.mjs`.

---

## 5. Offline Verification Results (Post-Final-Edit)

| Check | Command | Observed Result |
|---|---|---|
| Targeted hosting, readiness & Step 1.19 tests | `node --test backend/tests/hosting-config.test.js backend/tests/deploy-fly-single.test.js backend/tests/step18-server-wiring.test.js` | **Exit 0 — `18/18` pass (`0` fail, `0` skipped, `8,750.89 ms`)** |
| Full backend offline suite | `npm --prefix backend test` | **Exit 0 — `877/877` pass (`0` fail, `0` skipped, `46,980.79 ms`)** |
| `fly.toml` independent TOML parse | Python `tomllib.loads` | **Exit 0** (`strategy: immediate`, `check: /api/ready`, `9` top-level keys) |
| Diff hygiene & `.env` timestamps | `git diff --check`, `Get-ChildItem` | **Exit 0**; `backend/.env` (`18-11-2026`, `934` B) & `frontend/.env` (`18-11-2026`, `35` B) untouched; zero frontend/DB changes |

*(Full frontend test suite was not re-run because zero files under `frontend/` were modified in Step 1.19; Step 1.18 verified `96/96` frontend offline tests immediately prior.)*

---

## 6. Unavailable Fly CLI Checks, Provider Assumptions & Unresolved Risks

- **`fly`/`flyctl` Unavailable Locally (`FLY_BIN_FOUND=False`):** No Fly CLI binary exists locally and no Fly cloud account/app was touched. Live `flyctl config validate` and real Fly API execution remain **unverified locally**.
- **Provider-Dependent CLI/API Details Requiring Verification During First Staging Provisioning:**
  1. **`flyctl deploy -c <config> -a <app> --build-only --push --image-label <label>` stdout format:** `extractPublishedImageRef()` parses `registry.fly.io/<app>:<tag>` from stdout/stderr and falls back to the supplied `--image-label` tag if omitted; verify exact image tag printed by installed `flyctl` release.
  2. **`flyctl machine list --json` exact JSON keys across `flyctl` versions:** Assumes `id`, `region`, `state` (`started`/`stopped`), `config.metadata.fly_process_group`, and `image_ref` (or `config.image`). Confirm exact schema against live Fly Machines API v2 JSON output.
  3. **`flyctl machine wait --state settled` vs `--state started` & `flyctl machine update --image <ref> --skip-start --yes`:** Verified flag names against official `fly.io/docs` (`machine wait` default `--state "settled"`, `machine update --image --skip-start --yes`); verify whether `fly.toml` config edits (`checks`, `env`) also need `flyctl machine update` flags or a stopped-machine `fly deploy --ha=false --strategy immediate` pass since `--image` updates container image only.
  4. **Fly Proxy HTTP status while `state === 'stopped'` (`auto_start_machines = false`):** Assumes Fly Proxy returns connection error/`502`/`503` (never `200`) rather than waking stopped Machines during Step 6.
  5. **Interrupted Stop-to-Start Recovery Window:** Stopping `mach_01` in Step 4 causes expected downtime until Step 9 returns HTTP `200`; an abort between Step 5 (`stopped`) and Step 8 leaves `0` running Machines (brief downtime, **zero split-brain concurrency**), recoverable cleanly via re-run or explicit `--rollback`.
