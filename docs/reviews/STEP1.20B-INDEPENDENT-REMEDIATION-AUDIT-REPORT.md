# Step 1.20B — Independent Audit of Fly.io Deployment Remediation

**Date:** 2026-12-22  
**Branch:** `feature/phase1-step1.6`  
**Audited Remediation:** Step 1.20A ([`STEP1.20A-FLY-DEPLOYMENT-REMEDIATION-REPORT.md`](./STEP1.20A-FLY-DEPLOYMENT-REMEDIATION-REPORT.md))  
**Baseline Audit:** [`STEP1.20-INDEPENDENT-FLY-DEPLOYMENT-AUDIT-REPORT.md`](./STEP1.20-INDEPENDENT-FLY-DEPLOYMENT-AUDIT-REPORT.md) (`STEP1.20_AUDIT_BLOCKED`)  
**Audit Method:** Read-only code, config, workflow, and test inspection across all deploy artifacts; offline test suite execution; Node syntax, TOML, workflow YAML, and CLI validation checks. No Fly CLI execution, no live cloud/DB operations, and no repository edits were performed.

---

## Final Audit Status: **`STEP1.20B_AUDIT_BLOCKED`**

Step 1.20A substantively fixed the Step 1.20 blockers **F1** (object `image_ref` normalization) and **F2** (`backend/` build context & CWD-independent `fly.toml` resolution), hardened GitHub Actions (**F3**), documented external RBAC boundaries (**F5**), and fixed lifecycle/DRAINING checks (**F6**). However, independent inspection of **Audit C (Lockfile Concurrency — `[CRITICAL]`)** and **Audit D (Fly Configuration Parity — `F4`)** identified **blocking lockfile safety and stale-lock flaws**:

1. **`[CRITICAL]` Age-based remote lock override & `NaN` date bypass (`deploy-fly-single.mjs#L17,L603-L638`):** `--break-stale-lock` permits removing a non-local/remote lock solely because `15` minutes have elapsed (`STALE_LOCK_MIN_AGE_MS`), even if the remote deployment is still running (or takes `>15m`), and removes a remote lock immediately at `0` ms if `startedAt` is unparseable (`Date.parse(...) => NaN`, where `NaN < STALE_LOCK_MIN_AGE_MS` evaluates `false`), with no external operator confirmation or live remote ownership proof.
2. **`[CRITICAL]` Non-atomic break/release TOCTOU race (`deploy-fly-single.mjs#L629-L643`):** Two concurrent `--break-stale-lock` invocations against a stale lock can interleave `unlinkSync()` + `tryCreate()` so the second process deletes the first process's brand-new active lock, running two deployments simultaneously; `releaseLock()` also unlinks `lockPath` blindly without verifying lock-owner token identity, allowing an exiting process to delete a successor's active lock.
3. **`[HIGH — Audit C Scope]` Non-shared `os.tmpdir()` & container identity ambiguity (`L62,L604,L616-L618,L704-L708`):** Default local `os.tmpdir()` locks cannot serialize concurrent manual + CI deployments or separate CI runners (`runnerId` in `sameHost` also skips local `pidAlive` between two jobs sharing a host); container hostname reuse across separate PID namespaces with a shared `--lock-dir` yields false `pidAlive() === false` immediate lock breaks; and `validateRegistryImageRef` at `L704` runs before `try {` (`L708`), leaking the lock on bad programmatic `options.image`.
4. **`[MEDIUM — Audit D & A Parity Gaps]`** `assertMachineMatchesFlyToml()` (`L433-L471`) silently skips parity enforcement when `machine.config`, `config.env`, `config.services`, or `httpSvc.checks` are omitted/undefined; `assertSafeFlyTomlConfig()` does not validate `kill_timeout`, `auto_stop_machines`, `min_machines_running`, `force_https`, or `[http_service.concurrency]`; and `assertMachineMatchesImage()`'s string-shaped branch (`L376`) omits `parseRegistryImageRef()` validation of `config.image`.

Remediate the **Audit C** blockers (and Audit A/D edge gaps) before proceeding to **Step 1.21** or authorizing live Fly deployments.

---

## 1. Verdict on Every `F1–F6` Finding

| ID | Original Severity | Step 1.20A Remediation Scope | Step 1.20B Independent Verdict | Key Basis |
|---|---|---|---|---|
| **F1** | High (Blocker) | Object `image_ref` (`{ registry, repository, tag, digest }`), digest matching, `extractPublishedImageInfo()` | **FIXED (Minor Edge Notes)** | Eliminated `[object Object]` coercion and verifies digests/tags cleanly; string `image_ref` branch (`L376`) still skips strict `config.image` tag parse, and Step 1 falls back to `--image-label` without digest if `flyctl` omits digest stdout. |
| **F2** | High (Blocker) | `resolveFlyConfigPath()`, `BACKEND_DIR` context `'.'`, `assertBuildContextValid()`, rollback no-rebuild | **PASS** | Works identically from repo root and `npm --prefix backend`; validates `Dockerfile` `COPY` sources; passes `'.'` + `-c fly.toml` with `cwd: BACKEND_DIR`; `--rollback` never invokes `fly deploy`. |
| **F3** | Medium | `workflow_dispatch` staging-only, `env:` bindings (`ARGS=()`), `fly.toml` `app` match, 40-char SHAs | **PASS (External Settings Pending)** | Zero `${{ inputs.* }}` interpolation in `run:`; `environment: staging`; `cancel-in-progress: false`; `permissions: contents: read`; all 3 `uses:` pinned to 40-hex SHAs. |
| **F4** | Medium | Lock metadata + `--break-stale-lock` (`L573-L643`), `assertMachineMatchesFlyToml()`, `--apply-toml-config` | **PARTIALLY FIXED — BLOCKED (`Audit C [CRITICAL]` + `Audit D` Gaps)** | Normal runs reject held locks (`DEPLOY_LOCK_HELD`), and drift/sync works when Machine fields exist; however `--break-stale-lock` violates remote age-only / atomicity / `NaN` date / unguarded release safety, and config parity silently passes omitted `cfg.env`/`services`/`checks`. |
| **F5** | Medium (Boundary) | `fly.toml` operational comment + deploy path inventory + RBAC guidance | **PASS (External Enforcement Required)** | Confirmed only intended repo paths exist; honestly documents that Fly token RBAC and GitHub Environment approvals cannot be enforced inside git. |
| **F6** | Low | Strict `started`/`stopped` states, `step 6` `DRAINING` `200` rejection, `machine wait --state started` | **PASS** | Rejects crashed/transitional states (`AMBIGUOUS_MACHINE_STATE`), rejects HTTP `200` on `/api/health` even when `DRAINING`, separates `machine wait --state started` from `/api/ready` `200` check. |

---

## 2. Lockfile Concurrency Analysis (Audit C — `[CRITICAL]`)

Inspected `acquireDeployLock()` ([`deploy-fly-single.mjs#L573-L643`](../../backend/scripts/deploy-fly-single.mjs#L573-L643)), `isLocalPidAlive()` (`L563-L571`), `parseDeployArgs()` (`L62`), and `runSingleInstanceDeploy()` (`L675-L922`):

| Scenario Evaluated | Observed Implementation Behavior | Safety Assessment |
|---|---|---|
| **Two deployments starting simultaneously (same host & `--lock-dir`)** | `tryCreate()` (`L589`) uses `fs.writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 })` (`O_EXCL | O_CREAT`). Second caller receives `EEXIST` and throws `DEPLOY_LOCK_HELD` (`L608-L614`). | **SAFE without `--break-stale-lock`.** Minor window exists if reader reads empty file between inode create and write (`holder = null`), still fails closed as `DEPLOY_LOCK_HELD`. |
| **Two different CI runners** | `.github/workflows/deploy-backend-single.yml#L44-L46` serializes runs within the workflow via `concurrency: { group: fly-backend-staging, cancel-in-progress: false }`. At script level, ephemeral runners use isolated `/tmp`, so lockfiles see nothing across VMs unless sharing `--lock-dir`. | **Safe inside single GitHub workflow via workflow concurrency; ZERO script lock isolation across VMs/hosts.** |
| **Deployment lasting `> 15` minutes** | `STALE_LOCK_MIN_AGE_MS = 15 * 60 * 1000` (`L17`), while `--wait-timeout` + build + `--stop-timeout-sec 300` + `--ready-timeout-ms 600000` (and workflow `timeout-minutes: 15`) allow slow runs approaching/exceeding 15m. | **UNSAFE under `--break-stale-lock` (`L622-L629`):** after 15m, a remote/different-runner `--break-stale-lock` breaks an active deployment lock purely on timestamp age. |
| **Deployment killed with `SIGKILL` (`kill -9`)** | `finally { releaseLock(); }` (`L920-L922`) cannot execute. Lock remains on disk; subsequent unflagged runs fail closed (`DEPLOY_LOCK_HELD`). | **Fail-closed safely** until manual recovery; local same-host `--break-stale-lock` requires `pidAlive(holder.pid)` to be `false`. (`SIGINT`/`SIGTERM` also lack trap handlers and behave equivalently — fail closed.) |
| **Runner crashing during deployment** | Ephemeral GitHub runner VM termination discards `/tmp/*.lock` and ends the GitHub Actions job (releasing `concurrency` group); shared-disk crashes keep lockfile fail-closed (`DEPLOY_LOCK_HELD`). | **Fail-closed**, though if `Machine` was left `stopped`, next run cleanly detects `state === 'stopped'` and proceeds safely. |
| **Remote lock whose owner is still active** | On shared `--lock-dir` (or mismatched `runnerId`), `sameHost` is `false` (`L604`). Without `--break-stale-lock`, refuses cleanly (`DEPLOY_LOCK_HELD`). With `--break-stale-lock`, **unconditionally permits break once `holderAgeMs >= 15m`** (`L622`) with no external verification! Additionally, malformed `startedAt` (`Date.parse(...) === NaN`) makes `holderAgeMs = NaN`, bypassing `NaN < 900000` (`false`) at `0` ms elapsed! | **CRITICAL DEFECT:** Age alone is treated as remote death after 15m (or `0` ms if `startedAt` parses to `NaN`). Fails to fail closed requiring external operator confirmation. |
| **PID reuse** | Same-host `--break-stale-lock` checks `process.kill(pid, 0)` (`EPERM` counts alive). If OS reassigned `holder.pid` to another unrelated daemon, returns `DEPLOY_LOCK_ACTIVE`. | **Safe fail-closed** on accidental PID reuse (blocks spurious unlock); however lacks process start-time/identity check. |
| **Hostname reuse** | `sameHost` checks `holder.host === hostname && (holder.runner || 'local') === (runnerId || 'local')`. If two Docker containers share `--lock-dir` with identical default `hostname` and `'local'`, `sameHost` is `true`, so `pidAlive` queries the *wrong* PID namespace, returns `false`, and **immediately breaks an active lock at 0–1s!** Conversely, two CI jobs on the same host with different `GITHUB_RUN_ID` evaluate `sameHost = false` and skip local PID checks! | **DEFECT:** Namespace/host conflation allows immediate active lock break across sibling containers and skips local PID checks on same-host CI runners. |
| **Lock removal during another active deployment (Atomicity & Release)** | `--break-stale-lock` calls `fs.unlinkSync(lockPath)` (`L629`) then `tryCreate()` (`L631`). Two concurrent breakers racing on a stale lock can interleave (`B` unlinks `A`'s brand-new active lock and creates its own). Worse, `releaseLock()` (`L641`) calls `fs.unlinkSync(lockPath)` without verifying owner token/nonce inside the file, so an aborted `A` removes `B`'s active lock! | **CRITICAL ATOMICITY DEFECT:** Break + recreate is non-atomic (`TOCTOU`), and unguarded `releaseLock()` can delete an active lock owned by another process. |
| **Concurrent manual + automated deployment attempts** | Local developer laptop (`os.tmpdir()`) and GitHub Actions VM (`ubuntu-latest` `/tmp`) share no filesystem lock. Safety relies solely on external operator coordination (`DEPLOY_LOCK` not shared) plus Fly Machine `started -> stopped` serialization window on Step 2/4/10 (not atomic distributed mutex). | **ARCHITECTURAL GAP:** Documented local lock does not coordinate manual CLI vs CI deploys across hosts; Step 1 `--build-only` would even run in parallel, though `machine list`/`stop` runs on Fly. |
| **Failure-path release completeness** | Inside `runSingleInstanceDeploy()`, `acquireDeployLock()` runs at `L675`, followed by `L704-L705` (`validateRegistryImageRef` / `parseRegistryImageRef`) **before** `try {` at `L708` (`finally { releaseLock(); }` at `L920-L922`). | **MINOR LEAK:** Invalid programmatic `options.image` throws at `L704-L705` before `try/finally`, leaving the lock stranded until manual cleanup. |

---

## 3. Image Verification Analysis (Audit A)

Inspected `parseRegistryImageRef()` (`L152-L191`), `validateRegistryImageRef()` (`L196-L198`), `assertMachineMatchesImage()` (`L344-L427`), and `extractPublishedImageInfo()` (`L542-L561`):

- **Realistic Fly object `image_ref` (`{ registry, repository, tag, digest }`):**
  - *Correct image & digest:* Verified against `registry === 'registry.fly.io'`, `repository`, `tag`, lowercase `digest === wantDigest`, and optional `config.image` consistency. Ignores intermediate layer hashes and selects trailing `digest: sha256:...` (`L546-L548`). **PASS.**
  - *Wrong image / Wrong registry / Wrong repository:* `registry !== expected.registry` and `!repoMatches` throw `IMAGE_MISMATCH`. `parseRegistryImageRef` rejects `registry.fly.io/chatzy-api-staging-evil:v1` cleanly at `remainder` (`L163`). **PASS** (minor note: `L400` `repository.endsWith('/' + expected.repository)` is looser than strict `repository === expected.repository` for `registry.fly.io`).
  - *Wrong digest / Missing digest (when expected digest exists):* `L406-L410` rejects `!digest || digest !== wantDigest` with `IMAGE_MISMATCH`; malformed digest fails `DIGEST_RE` (`L395`). **PASS.**
  - *Missing image metadata / Malformed objects:* Missing both `image_ref` and `config.image` throws `IMAGE_MISMATCH` (`L354`); array/number/boolean/empty-field `image_ref` objects throw `IMAGE_MISMATCH` (`L379-L393`). **PASS.**
  - *Ambiguous image references & Tag mismatch:* `:latest`, whitespace, double `:` tags, missing tag+digest, and `tag !== expected.tag` throw `DEPLOY_INVALID_IMAGE` or `IMAGE_MISMATCH`. **PASS.**
  - *Zero JavaScript object-to-string coercion:* Type-guards (`typeof ref === 'string'`, `typeof ref !== 'object' || Array.isArray(ref)`, `typeof ref.<field> === 'string'`) prevent `${ref}` / `String(ref)` on `image_ref` or its properties. **PASS.**
- **Residual Audit A Edge Notes:**
  1. `assertMachineMatchesImage` string `image_ref` branch (`L368-L379`) checks `!configImgRaw.startsWith(\`registry.fly.io/\${appName}:\`)`, skipping `parseRegistryImageRef(configImgRaw, appName)` tag/digest cross-validation when both start with `registry.fly.io/<app>:` (unlike the object branch at `L417-L425`).
  2. When `--image` is digest-only (`@sha256:...`, `expected.tag === null`), object branch `L412-L417` does not reject `ref.tag === 'latest'` on an otherwise digest-verified `image_ref`.
  3. Step 1 (`L713`) always supplies non-empty fallback `label` to `extractPublishedImageInfo`, so if `flyctl deploy` omitted both image ref and `digest:` summary lines from output, deployment falls back to tag-only check (`digest: null`). Exact live `flyctl` output remains provider-dependent.

---

## 4. Build Context & Invocation Analysis (Audit B)

Verified against [`deploy-fly-single.mjs#L29-L38,L303-L339,L712-L725`](../../backend/scripts/deploy-fly-single.mjs#L29-L38), [`backend/package.json#L19-L20`](../../backend/package.json#L19-L20), [`backend/Dockerfile`](../../backend/Dockerfile), and live CLI runs:

- **Invocation from repo root vs `npm --prefix backend`:** `DEFAULT_FLY_CONFIG` is derived from `import.meta.url` (`BACKEND_DIR/fly.toml`), and `resolveFlyConfigPath()` resolves explicit relative paths (`backend/fly.toml`) against `cwd` first and `REPO_ROOT` second (`L35-L37`). Verified directly: `npm --prefix backend run deploy:fly:single -- --help` exited `0`, and `npm --prefix backend run deploy:fly:rollback ... --ready-url https://localhost/api/ready` failed at argument validation (`DEPLOY_INVALID_ARGS`) with zero `ENOENT`.
- **Docker build context & CLI arguments:** Step 1 executes `flyctl deploy . -c fly.toml -a <app> --build-only --push --image-label <label>` with `cwd = path.dirname(opts.config)` (`BACKEND_DIR`). Same for `--apply-toml-config` and `--allow-bootstrap` (`buildContextDir` + `configBasename`).
- **`Dockerfile` location & `COPY` paths:** `backend/fly.toml` sets `dockerfile = "Dockerfile"`; `assertBuildContextValid()` checks `Dockerfile` exists inside `buildContextDir` and verifies `COPY` sources (`package.json`, `package-lock.json`, `./src`) exist relative to `BACKEND_DIR` prior to invoking `flyctl`. (Note: future multi-stage `--from=` `COPY` instructions would need filtering; current single-stage `Dockerfile` has none.)
- **Build-only & Rollback:** Step 1 (`--build-only --push`) touches no Machines; `--rollback` skips Step 1 (`L711`), prohibits `--allow-bootstrap`/`--apply-toml-config` (`L137-L139`), and executes zero `deploy` commands. **Audit B: PASS.**

---

## 5. Fly Configuration Parity Analysis (Audit D)

Inspected `assertSafeFlyTomlConfig()` (`L268-L298`), `assertMachineMatchesFlyToml()` (`L433-L471`), `inspectMachineInventory()` (`L477-L526`), `backend/fly.toml`, and Step 7 (`L802-L856`):

- **What IS enforced:**
  - `fly.toml`: `app` matches `--app`, `primary_region === region` (`sin`), `deploy.strategy === 'immediate'`, zero `max_unavailable`, `kill_signal === 'SIGTERM'`, `auto_start_machines === 'false'`, `checks[0].path === '/api/ready'`, `NODE_ENV=production`, `DEV_PRINT_OTP=false`, `DB_SSL=true`.
  - Machine JSON (before stop when `!opts.applyTomlConfig`, and at Step 10): matching `region`, `fly_process_group`, `auto_destroy !== true`, matching values for `[env]` keys (when `cfg.env` is present), and `/api/ready` HTTP `GET` check inside `cfg.services[*].checks` or `cfg.checks` (when present).
  - `--apply-toml-config`: disallowed with `--rollback`; runs `fly deploy . -c fly.toml --image <targetImage> --ha=false --strategy immediate --yes` **only after** Steps 4–6 verify the existing single Machine is `stopped` and zero instances answer HTTP `200`. Step 10 then checks `finalMachines.length === 1 && finalMachines[0].id === targetMachineId` + parity.
- **Identified Audit D Parity Gaps:**
  1. **Silent bypass on omitted Machine JSON sections:** In `assertMachineMatchesFlyToml()` (`L435-L470`), if `machine.config` (`L435`), `cfg.env` (`L437`), `cfg.services` (`L454`), or `httpSvc.checks` (`L456`) is `undefined`/`missing` (or `cfg.services` is `[]`), parity checks silently pass without verifying `[env]` or `/api/ready` checks! Extra stale keys in `cfg.env` removed from `fly.toml` are also unchecked.
  2. **Omitted runtime/service fields:** Neither `assertSafeFlyTomlConfig()` nor `assertMachineMatchesFlyToml()` checks `kill_timeout` (`15s` > 7s drain watchdog), `auto_stop_machines = "off"`, `min_machines_running = 1`, `force_https = true`, or `[http_service.concurrency]` (`2000`/`4000`). In `inspectMachineInventory` (`L506`), missing `config.metadata.fly_process_group` defaults silently to `'app'`.
  3. **`--apply-toml-config` provider caveats:** Assumes `fly deploy --ha=false --strategy immediate` mutates `targetMachineId` in place without replacing its Machine ID (if Fly replaced the ID, Step 8/10 fails closed rather than overlapping) and relies on live Fly `--ha=false` never booting a temporary second Machine during `fly deploy`.

---

## 6. Readiness & Lifecycle Analysis (Audit E)

Verified directly across [`backend/src/matchmaking/runtime.js#L121-L150`](../../backend/src/matchmaking/runtime.js#L121-L150) and [`deploy-fly-single.mjs#L750-L919`](../../backend/scripts/deploy-fly-single.mjs#L750-L919):

- **Stopped old Machine confirmation (Steps 4–5):** `fly machine stop <id> --wait-timeout <sec>` followed by `fly machine wait <id> --state stopped` AND fresh `fly machine list --json` requiring `length === 1`, matching `id`, and `requiredState: 'stopped'` (`L752-L774`).
- **`/api/health` HTTP `200` during `DRAINING` & `/api/ready` HTTP `503` shutdown (Step 6):** Because `runtime.js#L146-L149` returns HTTP `200` on `/api/health` even during `DRAINING` while `/api/ready` returns `503`, Step 6 (`L776-L798`) probes BOTH endpoints and rejects **any** HTTP `200` (`readyProbe.status !== 200 && healthProbe.status !== 200` required), failing with `OLD_INSTANCE_STILL_SERVING` if `DRAINING` is still answering.
- **Crashed / transitional rejection & `machine wait --state started` separation (Steps 8–10):**
  - `inspectMachineInventory()` accepts ONLY `['started', 'stopped']` (`L513`), failing on `crashed`, `failed`, `replacing`, `stopping`, `destroying`, `created`, etc. (`AMBIGUOUS_MACHINE_STATE`).
  - Step 8 runs `fly machine wait <id> --state started` (`L858-L863`) so immediate post-boot exits fail fast rather than being masked as `settled`.
  - Step 8 completion does **not** pass deployment; Step 9 (`L866-L895`) independently polls `GET /api/ready` and requires HTTP `200` with JSON `{ ok: true, ready: true, status: 'READY' | 'DISABLED' }` (`503 RECOVERING`/`STARTING`/`UNAVAILABLE` keeps polling until `REPLACEMENT_NOT_READY`).
  - Step 10 (`L898-L907`) fetches a fresh `fly machine list --json` requiring `requiredState: 'started'`, `length === 1`, `id === targetMachineId`, `assertMachineMatchesImage()`, and `assertMachineMatchesFlyToml()`.
- **Audit E Verdict: PASS** (offline contract verified; Fly Proxy stopped-Machine status & live `machine wait --state started` await live staging run).

---

## 7. GitHub Actions Security (Audit F)

Inspected [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml) (`L1-L136`) and all repo deploy artifacts:

- **Repository-Enforced Controls (Verified):**
  - Trigger strictly manual (`workflow_dispatch`, no `push` or `pull_request` triggers).
  - Staging restriction: `environment` input options contain only `['staging']`; Node validation (`L67-L90`) rejects non-`staging` values and enforces `app_name === backend/fly.toml app` (`chatzy-api-staging`); job declares `environment: staging` (`L51`).
  - Concurrency & cancellation: `concurrency: { group: fly-backend-staging, cancel-in-progress: false }` (`L44-L46`), preventing workflow cancellation mid stop/start.
  - Permissions & secrets: `permissions: { contents: read }` (`L41-L42`); `FLY_API_TOKEN` injected only via job `env` (`L53-L54`), never CLI arguments or logs.
  - Zero shell interpolation of user inputs: all `${{ inputs.* }}` bind exclusively via `env:` (`INPUT_ENV`, `INPUT_ACTION`, `INPUT_APP_NAME`, `INPUT_READY_URL`, `INPUT_ROLLBACK_IMAGE`, `INPUT_APPLY_TOML`) and safe bash `ARGS=()` / quoted variables (`L105-L136`).
  - Immutable SHA pins: all 3 third-party `uses:` references (`actions/checkout`, `actions/setup-node`, `superfly/flyctl-actions/setup-flyctl`) use 40-hex commit SHAs (`L58,L61,L98`), and `--ignore-scripts` protects `npm ci`.
  - Complete repo deploy inventory: only `.github/workflows/deploy-backend-single.yml`, `backend/scripts/deploy-fly-single.mjs` (`package.json` `deploy:fly:single` / `deploy:fly:rollback`), `backend/fly.toml`, and `frontend/wrangler.toml` (Pages) exist across the workspace.
- **External Platform Boundaries (Outside Git Enforcement):**
  - GitHub Repository Settings must still configure protected `staging` Environment required reviewers, branch restrictions, and scope `FLY_API_TOKEN` to the `staging` Environment rather than repository-wide secrets.
  - Upstream authenticity of third-party action commit SHAs and full `PyYAML` AST parsing require GitHub runner / `PyYAML` execution (`PyYAML` is absent locally).
  - Fly org tokens issued to operators/CI must be access-controlled externally because local git/TOML cannot prevent direct `flyctl deploy` (`--ha=true`) or `flyctl scale count 2` bypasses using raw tokens.

---

## 8. Independent Verification Results (Audit G)

| Check | Command | Observed Result |
|---|---|---|
| Targeted deploy, hosting & readiness tests | `node --test backend/tests/hosting-config.test.js backend/tests/deploy-fly-single.test.js backend/tests/step18-server-wiring.test.js` | **Exit 0 — `18/18` pass (`0` fail, `0` skipped, `8,866.69 ms`)** |
| Full backend test suite | `npm --prefix backend test` | **Exit 0 — `877/877` pass (`0` fail, `0` skipped, `43,680.25 ms`)** |
| Full frontend test suite | `npm --prefix frontend test` | **Exit 0 — `96/96` pass (`0` fail, `0` skipped, `33,125.75 ms`)** |
| Script syntax & npm CLI entry points | `node --check backend/scripts/deploy-fly-single.mjs`; `npm --prefix backend run deploy:fly:single -- --help`; `deploy:fly:rollback --ready-url https://localhost/api/ready` | **Exit 0** (`--check`, `--help`); **Exit 1 `DEPLOY_INVALID_ARGS`** on localhost URL (clean `fly.toml` resolution, no `ENOENT`) |
| `fly.toml` & workflow YAML checks | Python `tomllib.loads` on `backend/fly.toml`; Python tab/length check on workflow + automated SHA/env assertions in `hosting-config.test.js` | **Exit 0** (`chatzy-api-staging`, `sin`, `immediate`, `/api/ready`); `YAML_LEN 5210`, `HAS_TABS False` (`PYYAML False`) |
| Hygiene & environment files | `git diff --check`; `Get-ChildItem backend/.env*, frontend/.env*` | **Exit 0**; `backend/.env` (`934` B) and `frontend/.env` (`35` B) unmodified (`18-11-2026`); `MATCHMAKING_ENABLED = "false"` preserved |

*(Note: Live `node -e` temp-dir lockfile mutation probe was blocked by Windows host antivirus behavioral scanning; Audit C findings above are established directly from source inspection of `acquireDeployLock()` and `runSingleInstanceDeploy()` in `backend/scripts/deploy-fly-single.mjs`.)*

---

## 9. Remaining Provider-Dependent Risks

Because `flyctl` is unavailable locally (`Get-Command flyctl, fly` returned none) and live Fly operations are prohibited:
1. Exact live `flyctl deploy . -c fly.toml --build-only --push` stdout formatting (`image:` / `digest:` placement across `flyctl` versions).
2. Live `flyctl machine list --json` nested schema (`config.services[*].checks`, `config.metadata.fly_process_group`, `image_ref` fields) and `--apply-toml-config` Machine ID preservation.
3. Fly Proxy HTTP status returned while the single Machine is `stopped` with `auto_start_machines = false` during Step 6.
4. `fly machine wait --state started` exact exit behavior on immediate container crash, plus live `PyYAML`/GitHub runner execution and external Fly/GitHub RBAC configuration.

---

## 10. Exact Remediation Requirements Before Step 1.21

1. **[BLOCKER — Audit C1] Remove 15-Minute Remote Age-Only Auto-Bypass & Fix `NaN` Date Parsing (`deploy-fly-single.mjs#L573-L643`):**
   - Never break a remote/non-sameHost (or unparseable `startedAt` -> `NaN`) lock based solely on elapsed clock time (`15m`).
   - Fail closed whenever safe ownership cannot be proven locally; require an explicit external-verification acknowledgement flag (e.g., `--confirm-remote-lock-owner-dead` or operator-verified stale-lock confirmation) paired with valid finite timestamp validation (`Number.isFinite(parsedTs)` failing closed when invalid) and pre-break Fly Machine inventory confirmation, OR eliminate cross-host ambiguity cleanly.
2. **[BLOCKER — Audit C2] Make Stale-Lock Replacement & Release Atomic and Owner-Verified (`deploy-fly-single.mjs#L580-L643`):**
   - Include a cryptographic unique `lockId` (UUID) inside each lock payload; never `unlinkSync(lockPath)` blindly before `tryCreate()` in a two-breaker race (use atomic lock-token compare/rename or OS/lock-dir-level atomic takeover discipline + `open(..., 'wx')` checking exact holder payload equality), and make `releaseLock()` read and verify `lockPath`'s `lockId` matches the holder's own `lockId` before unlinking.
3. **[HIGH — Audit C3] Fix Container Identity / `runnerId` Check & Pre-`try` Lock Leak (`deploy-fly-single.mjs#L604,L616,L704-L708`):**
   - Include a unique boot/namespace/instance identifier or refuse `--break-stale-lock` across different `runnerId` / shared-directory contexts without external confirmation; move `targetImage` / `expectedDigest` parsing (`L704-L705`) *before* `acquireDeployLock()` or *inside* `try { ... } finally` (`L708`); and explicitly document in script help/errors that local `os.tmpdir()` locks do not replace external coordination between manual laptops and CI runners.
4. **[MEDIUM — Audit D & A] Close Omitted-Field Parity & String `config.image` Gaps (`deploy-fly-single.mjs#L268-L298,L368-L378,L433-L471`):**
   - In `assertMachineMatchesFlyToml()`, fail closed (`MACHINE_CONFIG_DRIFT`) if `machine.config`, `cfg.env`, `cfg.services`, or a `/api/ready` HTTP check is completely missing when expected by `fly.toml`, verify critical `fly.toml` runtime bounds (`kill_timeout >= 10s`, `auto_stop_machines = "off"`, `min_machines_running = 1`), require `config.image` `parseRegistryImageRef()` parity in the string branch (`L376`), and add regression tests for all Audit C/D/A fixes.
