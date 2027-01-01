# Step 1.20 — Independent Fly.io Deployment Safety Audit Report

**Date:** 2026-12-22  
**Branch:** `feature/phase1-step1.6`  
**Audited Implementation:** Step 1.19 ([`STEP1.19-FLY-SINGLE-INSTANCE-IMPLEMENTATION-REPORT.md`](./STEP1.19-FLY-SINGLE-INSTANCE-IMPLEMENTATION-REPORT.md))  
**Audit Nature:** Strictly read-only independent inspection, official Fly.io CLI doc verification, targeted CLI reproduction, and regression suite verification  

---

## 1. Overall Verdict

### Final Audit Status: **`STEP1.20_AUDIT_BLOCKED`**

While the conceptual single-instance design ([`backend/fly.toml`](../../backend/fly.toml) `strategy = "immediate"` + `/api/ready`, zero HA duplicates, 10-step stop-before-start state machine, immutable rollback pattern, manual `workflow_dispatch` + `cancel-in-progress: false`) is sound and passes all mocked offline suites (`877/877` backend, `96/96` frontend), independent audit against official Fly.io CLI semantics and real CLI execution uncovered **two reproducible High blockers (`F1`, `F2`)** that prevent `deploy-fly-single.mjs` from succeeding on a real Fly deployment or rollback, alongside **two Medium (`F3`, `F4`)** and **two Low/operational (`F5`, `F6`)** findings.

Remediate `F1–F4` (and review `F5–F6`) before proceeding to Step 1.21 or authorizing any Fly.io provisioning/deployment.

---

## 2. Audit Findings Summary (`F1–F6`)

| ID | Severity | Location | Independent Finding | Impact |
|---|---|---|---|---|
| **F1** | **HIGH (Blocker)** | [`deploy-fly-single.mjs:503-506`](../../backend/scripts/deploy-fly-single.mjs#L503-L506) | Official `fly machine list --json` documentation states `image_ref` is an **object** (`{ registry, repository, tag, digest }`), not a string (whereas `config.image` holds the formatted string). `const observedImage = finalMachines[0].image_ref \|\| finalMachines[0].config?.image \|\| null;` selects the truthy object, so `observedImage !== targetImage` unconditionally fails with `[IMAGE_MISMATCH] Running Machine image "[object Object]" !== expected "..."`. Reproduced directly in Node during this audit. | Every live deployment and rollback aborts cleanly-stopped-and-restarted at Step 10 (`IMAGE_MISMATCH`) even when valid! |
| **F2** | **HIGH (Blocker)** | [`deploy-fly-single.mjs:22, 330-338, 422-429`](../../backend/scripts/deploy-fly-single.mjs#L22), [`backend/package.json:19-20`](../../backend/package.json#L19-L20) | 1) Official `fly deploy` docs confirm `flyctl deploy -c backend/fly.toml` without a positional `[WORKING_DIRECTORY]` (`backend`) uses the caller's current directory (repo root in GitHub Actions) as Docker build context, breaking `backend/Dockerfile` `COPY package.json ...` / `COPY src ./src`.<br>2) `parseDeployArgs()` defaults `--config` to `'backend/fly.toml'`, so running `npm --prefix backend run deploy:fly:single` executes with `cwd = backend/` and immediately fails `ENOENT` trying to open `backend/backend/fly.toml` (`NPM_SCRIPT_EXIT=1`, reproduced directly). | Real Fly remote/local Docker builds fail context copy; npm wrapper script fails out of the box unless overriding `--config`. |
| **F3** | **MEDIUM** | [`.github/workflows/deploy-backend-single.yml:6-84`](../../.github/workflows/deploy-backend-single.yml#L6-L84), [`deploy-fly-single.mjs:119-162`](../../backend/scripts/deploy-fly-single.mjs#L119-L162) | 1) Workflow interpolates `${{ inputs.app_name }}`, `${{ inputs.ready_url }}`, and `${{ inputs.rollback_image }}` directly into `bash` shell strings instead of binding via `env:` variables.<br>2) Neither workflow nor `assertSafeFlyTomlConfig()` verifies that `--app` matches `fly.toml`'s `app` setting (`chatzy-api-staging`) or that `environment: production` cannot accidentally target staging TOML or vice versa.<br>3) Workflow uses mutable `@master` ref (`superfly/flyctl-actions/setup-flyctl@master`). | Cross-environment mis-targeting risk, shell-interpolation weakness on manual dispatch, and mutable action ref. |
| **F4** | **MEDIUM** | [`deploy-fly-single.mjs:215-229, 395-417`](../../backend/scripts/deploy-fly-single.mjs#L215-L229) | 1) `acquireDeployLock()` cleans up in `finally` but has zero stale-lock recovery (PID liveness or max-age check) after an abrupt `SIGKILL`/runner crash.<br>2) Official `fly machine update --image <ref> --skip-start --yes` docs confirm it updates image only and **ignores `fly.toml`** `[env]` / `[[http_service.checks]]` edits on an existing Machine (`count === 1`), leaving pre-existing Machines with old `/api/health` checks unless updated explicitly. | Deadlock requiring manual `/tmp` cleanup after `SIGKILL`; `fly.toml` config drift on existing Machines. |
| **F5** | **MEDIUM (Architecture Boundary)** | [`backend/fly.toml:1-12`](../../backend/fly.toml#L1-L12) | No client-side TOML or script control can block an authenticated Fly operator from running out-of-band `fly deploy` (`--ha=true` default = `2` Machines) or `fly scale count 2` directly against Fly's API. | Manual CLI bypass remains an operational governance risk requiring RBAC / deploy-policy discipline. |
| **F6** | **LOW** | [`deploy-fly-single.mjs:381-383, 439-444`](../../backend/scripts/deploy-fly-single.mjs#L381-L383), host environment | 1) Step 8 uses `fly machine wait --state settled`; official docs state `'stopped'` is also a settled state if the container crashes immediately (caught later by Steps 9–10 after full polling timeout rather than failing immediately on `--state started`).<br>2) Step 6 (`L381-383`) treats `/api/health` `200 availability: 'DRAINING'` as inactive even though an old process is still draining; rejecting all `200` responses after `machine wait --state stopped` is cleaner.<br>3) Host lacks `flyctl` and `PyYAML`, so live CLI checks and full YAML AST parsing did not run. | Delayed crash detection in Step 8; minor Step 6 edge tolerance; external validation pending. |

---

## 3. Audit A — Deployment Sequence Assessment (`Steps 1–10`)

Inspected [`deploy-fly-single.mjs:279-525`](../../backend/scripts/deploy-fly-single.mjs#L279-L525) end to end:

1. **Step 1 (`L327-339`, Build/Push):** Executes `deploy ... --build-only --push --image-label <label>` before `inspect-inventory-before`, touching zero running Machines cleanly. Fails closed before touching live Machines if build fails (`L290-296`) — **BLOCKED by `F2`** (omits positional `[WORKING_DIRECTORY]` `backend` context).
2. **Steps 2–3 (`L343-351`, Inspect & Reject):** Parses `machine list --json`, rejects non-array/malformed JSON, `list.length > 1`, missing `id`, wrong `region`, wrong `config.metadata.fly_process_group`, non-`{started, stopped}` states, and `0` Machines without `--allow-bootstrap`, BEFORE any stop/update/start call (**PASS**).
3. **Steps 4–5 (`L358-374`, Stop & Verify Stopped):** Stops `started` Machine with `--wait-timeout`, runs `machine wait --state stopped`, then runs fresh `machine list --json` verifying `length === 1 && id === targetId && state === 'stopped'` (**PASS**).
4. **Step 6 (`L376-399`, Verify Old Backend Inactive):** Loops `oldCheckAttempts` probing `/api/ready` and `/api/health`. Fails closed (`OLD_INSTANCE_STILL_SERVING`) if `/api/ready` is `200` or `/api/health` returns `200` with non-`DRAINING` availability (**PASS with low note `F6.2`**). Also checks `/api/ready !== 200` cleanly before `--allow-bootstrap` (`L424-427`).
5. **Step 7 (`L401-420`, Update Stopped & Start):** Calls `machine update <id> ... --skip-start --yes`, re-checks `machine list --json` (`length === 1 && state === 'stopped'`), then runs `machine start <id>` — preventing any error path from starting while an old instance is known running (**PASS with `F4.2` config-sync warning**; `--allow-bootstrap` hits **`F2`** build context).
6. **Step 8 (`L447-452`, Wait Settle):** Calls `machine wait <id> --state settled` (**note `F6.1`**).
7. **Step 9 (`L454-478`, Poll `/api/ready`):** Independently requires HTTP `200` + JSON `{ ok: true, ready: true }` (`READY` or `DISABLED`) within deadline; rejects `503 RECOVERING`/`STARTING`/`UNAVAILABLE` (**PASS**).
8. **Step 10 (`L481-492`, Final Inventory):** Confirms `length === 1`, intended `id`, `state === 'started'` — **BLOCKED by `F1`** (`image_ref` object causes `[object Object] !== targetImage` failure!).

*Concurrency / Error Path Safety Check:* Because Step 4 stops before Step 7 updates/starts, any error in Steps 1–3 leaves only the existing single Machine untouched; any error in Steps 4–9 leaves either `1` stopped Machine or `1` non-ready single Machine (`0` overlapping second Machines ever booted).

---

## 4. Audit B — Rollback Safety Assessment

- **Immutable Image Reference (`L103-114`):** `validateRegistryImageRef()` strictly requires `registry.fly.io/<app>:<tag>`, rejects `:latest`, empty tags, whitespace, and foreign app prefixes (**PASS**).
- **Stop-Before-Start Order:** `--rollback` skips Step 1 (`L340-341`) and enters the exact identical Steps `2 -> 3 -> 4 -> 5 -> 6 -> 7 -> 8 -> 9 -> 10` state machine (**BLOCKED at Step 10 by `F1`**, and blocked if using `npm --prefix backend run deploy:fly:rollback` without `--config` by **`F2`**).
- **Failure Safety & Partial States:** Failed rollback at Step 6/7/9 creates zero 2nd Machines (`fly deploy` never called in rollback mode) and propagates non-zero exit (`REPLACEMENT_NOT_READY`) without reporting false success (**PASS**). Stopping `targetMachineId` then aborting cleanly recovers on re-run because Steps 2–4 accept a single Machine already in `state === 'stopped'` (`if (current.state !== 'stopped')` at `L360`) (**PASS**).

---

## 5. Audit C — Machine Inventory & Concurrency Assessment

- **Multi-Machine / Standby / Regions / Process Groups / Transitional / Malformed JSON (`L167-205`):** Rejected fail-closed before any mutation (`MACHINE_COUNT_VIOLATION` for `>= 2` regardless of whether extra Machines are `started` or `stopped`, `UNEXPECTED_MACHINE_REGION`, `UNEXPECTED_MACHINE_GROUP`, `AMBIGUOUS_MACHINE_STATE`, `AMBIGUOUS_MACHINE_INVENTORY`, missing string `id`) (**PASS**, verified against mocked cases in `deploy-fly-single.test.js`).
- **Concurrent Deploys & Lockfile:** `acquireDeployLock()` uses atomic `{ flag: 'wx', mode: 0o600 }` and cleans up in `finally` (**PASS** for concurrent active runs; **missing stale-lock recovery `F4.1`** after `SIGKILL`; manual `flyctl` bypass covered under **`F5`**).

---

## 6. Audit D — Official Fly.io CLI & Provider Assumptions

Cross-checked independently against official `fly.io/docs`:

| Command / Flag | Verification Against Official Fly Docs | Verified vs Live-Staging Validation Needed |
|---|---|---|
| `fly deploy --build-only --push --image-label` | Documented flags (`--build-only`, `--push`, `--image-label`). **`[WORKING_DIRECTORY]` sets Docker build context (`-c` alone uses CWD).** | **Verified doc gap (`F2`):** Script must pass context dir + verify stdout tag format on target `flyctl` release. |
| `fly machine list --json` | Documented `--json` array with `id`, `region`, `state`, `config` (contains `fly_process_group`), **`image_ref` object** (`{ registry, repository, tag, digest }`). | **Verified code defect (`F1`):** Real `image_ref` object breaks string check; confirm exact `config.metadata.fly_process_group` & `config.image` nesting live. |
| `fly machine stop --wait-timeout` | Documented (`--wait-timeout int` seconds; async otherwise). | Verify `kill_signal = "SIGTERM"` (`15s`) drains Node cleanly within `wait-timeout`. |
| `fly machine wait --state stopped / settled` | Documented (`--state "settled"` default waits for stable state including `stopped` or `started`; `--wait-timeout duration` uses 60s max check loop). | Verify whether `--state started` is preferable to `--state settled` on boot. |
| `fly machine update --image --skip-start --yes` | Documented (`--skip-start`, `--yes`, `--image`; updates specified flags only, **does not apply `fly.toml`** `[env]` / `[[http_service.checks]]`). | **Verified gap (`F4.2`):** Must address `fly.toml` check/env sync cleanly; confirm `--skip-start` never boots Machine on installed `flyctl`. |
| `fly machine start` | Documented (`fly machine start [<id>...]`, supports `--wait`). | Confirm clean exit and health-check progression live. |
| `--ha=false` & `--strategy immediate` | Documented (`--ha` defaults `true` = `2` Machines; `--strategy immediate` replaces all without rolling/canary/bluegreen delay). | `strategy = "immediate"` does not limit Machine count if `>= 2` exist; script inventory gate remains mandatory. |
| Fly Proxy when `auto_start_machines = false` | Documented (`auto_start_machines = false` prevents HTTP wake of stopped Machine). | Verify HTTP status returned by Fly Proxy while Machine is `stopped` in Step 6 (must be non-200). |

---

## 7. Audit E — GitHub Actions Workflow Assessment

Inspected [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml) (`L1-86`):
- **Trigger & Concurrency (`L5-38`):** Strictly `workflow_dispatch` (no `push` / `pull_request` triggers) and `concurrency: { group: "fly-backend-${{ inputs.app_name }}", cancel-in-progress: false }` (**PASS** — prevents cancellation mid-stop/start).
- **Secret Handling & Permissions (`L34-44`):** `permissions: { contents: read }`; `FLY_API_TOKEN` scoped to job `env` (**PASS**).
- **Security & Correctness Gaps (`F3`):** Direct shell interpolation of `${{ inputs.* }}` inside `bash` `run:` blocks instead of `env:` binding; free-form `app_name`/`ready_url` not bound to `environment` or validated against `fly.toml`'s `app`; unpinned `setup-flyctl@master`. *(YAML validated structurally via Node — no tabs, clean indentation; `PyYAML` absent locally so full YAML AST parse awaits CI/YAML linter.)*

---

## 8. Audit F — Independent Verification Results

| Check | Command | Observed Result |
|---|---|---|
| Targeted Step 1.19 + Step 1.8 + hosting | `node --test backend/tests/hosting-config.test.js backend/tests/deploy-fly-single.test.js backend/tests/step18-server-wiring.test.js` | **Exit 0 — `18/18` pass (`0` fail, `0` skipped, `8,788.10 ms`)** |
| Full backend offline suite | `npm --prefix backend test` | **Exit 0 — `877/877` pass (`0` fail, `0` skipped, `35,212.98 ms`)** |
| Full frontend offline suite | `npm --prefix frontend test` | **Exit 0 — `96/96` pass (`0` fail, `0` skipped, `33,069.90 ms`)** |
| Script syntax & help execution | `node --check backend/scripts/deploy-fly-single.mjs`, `npm --prefix backend run deploy:fly:single -- --help` | **Exit 0** |
| Fly TOML validation | Python `tomllib.loads(Path('backend/fly.toml'))` | **Exit 0** (`9` top-level keys) |
| **Independent F1 Reproduction** | `node -e` invoking `runSingleInstanceDeploy` with object-shaped `image_ref: { registry, repository, tag, digest }` | **FAILED as predicted:** `IMAGE_MISMATCH ... Running Machine image "[object Object]" !== expected "..."` |
| **Independent F2 Reproduction** | `npm --prefix backend run deploy:fly:single -- --app chatzy-api-staging --ready-url https://api-staging.example.invalid/api/ready` | **Exit 1 (`ENOENT`):** tried to open `.../backend/backend/fly.toml` |
| Hygiene & `.env` timestamps | `git diff --check`, `Get-ChildItem backend/.env* frontend/.env*` | **Exit 0**; `backend/.env` (`18-11-2026`, `934` B) & `frontend/.env` (`18-11-2026`, `35` B) untouched |

---

## 9. Required Remediations Before Proceeding to Step 1.21

1. **[Fix F1 — Blocker] Normalize `image_ref` Object & `config.image` (`deploy-fly-single.mjs:503-506` + `deploy-fly-single.test.js`):**
   - Extract string image cleanly whether Fly returns `image_ref` as an object (`${ref.registry}/${ref.repository}:${ref.tag}` or `@${ref.digest}`) or string, alongside `config.image`, and update `deploy-fly-single.test.js` mock inventory to match Fly's real `{ registry, repository, tag, digest }` object schema!
2. **[Fix F2 — Blocker] Fix Monorepo Build Context & Relative Default `--config` (`deploy-fly-single.mjs:22,330-338,422-429`, `package.json:19-20`, tests):**
   - Resolve `opts.config` intelligently relative to repo root / script location (`fileURLToPath(new URL('../fly.toml', import.meta.url))` or checking caller CWD cleanly), **and** pass `[WORKING_DIRECTORY]` (`path.dirname(resolvedConfig)`) explicitly to `flyctl deploy <buildContext> -c <resolvedConfig> ...` so `flyctl` sends `./backend` as the Docker build context whether invoked from repo root or via `npm --prefix backend`.
3. **[Fix F3 — Security/Safety] Harden Workflow Inputs, App Matching & Action Pinning (`.github/workflows/deploy-backend-single.yml`, `deploy-fly-single.mjs`):**
   - Pass all `${{ inputs.* }}` via step `env:` (`APP_NAME`, `READY_URL`, `ROLLBACK_IMAGE`) instead of inline `bash` interpolation; pin `setup-flyctl` to an explicit release tag/commit SHA; enforce `fly.toml` `app` matching (when single config targets staging) and host/app sanity between `--app`, `--config`, and `environment`.
4. **[Fix F4 & F6 — Reliability] Stale Lock Recovery, Config Sync Documentation & Strict Wait/Health Probes:**
   - Add safe stale-lock inspection (`process.kill(pid, 0)` / lock age) or explicit stale-lock diagnostics in `acquireDeployLock()`.
   - Document/implement how `fly.toml` check/env updates propagate to pre-existing Machines (since `machine update --image` only updates image), use `fly machine wait --state started` (before polling `/api/ready`), and tighten Step 6 so any `200` on `/api/health` (including `DRAINING`) waits until non-`200` cleanly before replacement starts.
