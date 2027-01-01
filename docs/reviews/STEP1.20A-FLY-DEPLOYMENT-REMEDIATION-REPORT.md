# Step 1.20A — Fly.io Deployment Safety Remediation Report

**Date:** 2026-12-22  
**Branch:** `feature/phase1-step1.6`  
**Audit Remediated:** [`STEP1.20-INDEPENDENT-FLY-DEPLOYMENT-AUDIT-REPORT.md`](./STEP1.20-INDEPENDENT-FLY-DEPLOYMENT-AUDIT-REPORT.md) (`STEP1.20_AUDIT_BLOCKED`)  
**Final Status:** **`STEP1.20A_PASS_WITH_WARNINGS`** *(All offline F1–F6 code, config, workflow, stale-lock, and test remediations passed cleanly; live `flyctl` CLI/provider behavior and GitHub/Fly external RBAC controls remain to be verified during first staging provisioning)*

---

## 1. Executive Summary

Step 1.20A resolved all findings (`F1–F6`) identified by the independent Step 1.20 audit without performing any Fly login, cloud provisioning, Machine mutation, DB operation, `.env` modification, or production matchmaking enablement:

- **F1 Fixed:** Replaced implicit object coercion in Step 10 with strict `parseRegistryImageRef()`, `extractPublishedImageInfo()` (capturing final pushed `digest:` lines cleanly while ignoring Docker layer digests), and `assertMachineMatchesImage()` supporting Fly's `{ registry, repository, tag, digest }` object `image_ref` + `config.image` cross-validation.
- **F2 Fixed:** Resolved `fly.toml` cleanly relative to `BACKEND_DIR` / `REPO_ROOT` (`resolveFlyConfigPath()`, `DEFAULT_FLY_CONFIG`) so repo-root and `npm --prefix backend` invocations behave identically, validated `Dockerfile` relative `COPY` paths pre-deploy (`assertBuildContextValid()`), and passed explicit `'.'` context + `cwd: BACKEND_DIR` to `fly deploy`.
- **F3 Fixed:** Hardened [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml) with environment-pinned `staging` inputs, zero raw `${{ inputs.* }}` interpolation in `run:` scripts, `app_name == backend/fly.toml app` check, `environment: staging`, `cancel-in-progress: false`, and full 40-char immutable commit SHAs on all three GitHub Actions.
- **F4 Fixed:** Added `host`/`runner`/`pid` lock metadata, non-auto-expiring stale-lock refusal unless `--break-stale-lock` (refusing live local PIDs and remote-host locks under 15 minutes), post-update `assertMachineMatchesFlyToml()` checks, and explicit `--apply-toml-config` stopped-in-place sync.
- **F5 Documented:** Inventoried all repository deploy entry points and documented exact Fly RBAC + GitHub Environment governance required because local code cannot block direct CLI token misuse.
- **F6 Fixed:** Rejected `crashed`/`failed`/`transitional` Machine states, tightened Step 6 to refuse ANY HTTP `200` on `/api/ready` or `/api/health` (including `DRAINING`), switched Step 8 to `fly machine wait --state started`, and preserved Step 9 independent `/api/ready` `200` verification.

---

## 2. Finding-by-Finding Remediation Details (`F1–F6`)

### 2.1 F1 — Fly `image_ref` Object & Digest Verification ([`deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs#L294-L364))

- **Previous Defect:** `observedImage = finalMachines[0].image_ref || ...` treated Fly's object-shaped `image_ref` as a string, failing Step 10 with `[object Object]` `IMAGE_MISMATCH`.
- **Remediation:**
  - `parseRegistryImageRef()` supports immutable `:tag`, `@sha256:<64-hex>`, and `:tag@sha256:<64-hex>`, rejecting `:latest`, whitespace, malformed digests, and cross-app images.
  - `extractPublishedImageInfo()` captures the final pushed registry image and prefers the trailing `digest: sha256:...` summary (ignoring earlier base/layer hashes).
  - `assertMachineMatchesImage()` validates object-shaped `image_ref` (`registry`, `repository`, `tag`, `digest` — preferring digest verification whenever present), rejects missing/non-object/malformed records, and verifies `config.image` consistency when also present.
  - Updated [`backend/tests/deploy-fly-single.test.js`](../../backend/tests/deploy-fly-single.test.js) to test realistic object-shaped `image_ref` + `config` Fly JSON fixtures and reject mismatched digests, registries, repositories, types, and empty metadata.

### 2.2 F2 — Docker Build Context & Config Resolution ([`deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs#L25-L38))

- **Previous Defect:** Running `npm --prefix backend run deploy:fly:single` failed `ENOENT` on `backend/backend/fly.toml`, and `fly deploy -c backend/fly.toml` omitted the `./backend` working directory context.
- **Remediation:**
  - Defined `BACKEND_DIR` and `DEFAULT_FLY_CONFIG` via `import.meta.url`, plus `resolveFlyConfigPath()` checking absolute path -> `process.cwd()` -> `REPO_ROOT`.
  - Executed `fly deploy` (`--build-only --push`, `--apply-toml-config`, and `--allow-bootstrap`) with positional `'.'`, `-c <configBasename>`, and `{ cwd: buildContextDir }` (`BACKEND_DIR`). Rollbacks pass zero `deploy` commands.
  - Added `assertBuildContextValid()` to verify `[build] dockerfile` and all `COPY` source paths (`package.json`, `package-lock.json`, `src`) resolve inside `buildContextDir` prior to invoking `flyctl`.
  - Verified both CLI execution from `backend/` (`npm --prefix backend`) and repo root in tests & live CLI checks.

### 2.3 F3 — GitHub Actions Hardening ([`deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml))

- **Remediation:**
  - Restricted `workflow_dispatch` `environment` to `staging` (matching `backend/fly.toml` `app = "chatzy-api-staging"`), added `environment: staging` on the deploy job, kept `concurrency: { group: fly-backend-staging, cancel-in-progress: false }`, and moved all inputs into explicit `env:` bindings (`INPUT_ENV`, `INPUT_ACTION`, `INPUT_APP_NAME`, `INPUT_READY_URL`, `INPUT_ROLLBACK_IMAGE`, `INPUT_APPLY_TOML`) parsed in Node/bash arrays with zero raw `${{ inputs.* }}` interpolation in `run:`.
  - Validated `app_name` strictly matches `backend/fly.toml` `app`, verified HTTPS `/api/ready` URL, required `rollback_image` on `rollback`, kept `FLY_API_TOKEN` out of logs, and pinned all actions to 40-char commit SHAs:
    - `actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683` (`# v4.2.2`)
    - `actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020` (`# v4.4.0`)
    - `superfly/flyctl-actions/setup-flyctl@fc53c09e1bc3be6f54706524e3b82c4f462f77be` (`# v1.5`)
  - Enforced via automated assertions in [`backend/tests/hosting-config.test.js`](../../backend/tests/hosting-config.test.js).

### 2.4 F4 — Safe Lockfile & Machine Configuration Parity ([`deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs#L369-L485))

- **Lockfile Safety:** Locks record `{ pid, host, runner, app, startedAt }`. Locks are **never** removed automatically by age. Recovery requires explicit `--break-stale-lock`, refuses breaking active same-host PIDs (`DEPLOY_LOCK_ACTIVE`), and refuses cross-runner/host breaks before 15 minutes (`DEPLOY_LOCK_REMOTE_ACTIVE`).
- **Configuration Synchronization:** `assertSafeFlyTomlConfig()` verifies `app`, `primary_region`, `strategy = "immediate"`, zero `max_unavailable`, `kill_signal = "SIGTERM"`, `auto_start_machines = false`, `/api/ready` check, and `[env]` security flags. `assertMachineMatchesFlyToml()` runs before and after update to detect `[env]`, `auto_destroy`, or `/api/ready` service/check drift (`MACHINE_CONFIG_DRIFT`), while `--apply-toml-config` propagates `fly.toml` edits cleanly while the single Machine is stopped and zero instances are serving.

### 2.5 F5 — Deployment Paths Inventory & External Bypass Governance

- **Repository Deployment Artifacts:** Only two deployment files exist across the repository:
  1. Intended CI workflow: [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml)
  2. Intended manual CLI entry point: `npm --prefix backend run deploy:fly:single` / `deploy:fly:rollback` -> [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs) (plus [`backend/fly.toml`](../../backend/fly.toml) header guidance).
  *(Frontend deployment uses Cloudflare Pages [`frontend/wrangler.toml`](../../frontend/wrangler.toml).)*
- **Honest Security Limitation:** Neither TOML comments nor Node scripts can technically block a human or CI system possessing a raw Fly deploy token from running raw `fly deploy` (`--ha=true`) or `fly scale count 2`. Before live launch:
  1. Restrict repo `FLY_API_TOKEN` exclusively to protected GitHub Environment `staging` (requiring designated reviewer approval and protected branches).
  2. Use scoped Fly deploy tokens rather than org-wide admin tokens for automation, and restrict interactive CLI deploy tokens to maintainers aware of single-instance rules.

### 2.6 F6 — Strict Lifecycle & Readiness Checks ([`deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs#L413-L615))

- `inspectMachineInventory()` rejects crashed, failed, transitional, and unexpected states (`requiredState: 'stopped'` before update/start, `requiredState: 'started'` after boot).
- Step 6 refuses ANY HTTP `200` on `/api/ready` OR `/api/health` (including `200 DRAINING`), guaranteeing zero active/draining old processes remain before starting replacement.
- Step 8 uses `fly machine wait --state started` (failing immediately on post-boot crash to `stopped`) followed by independent `/api/ready` `200 READY|DISABLED` polling.

---

## 3. Verification Results (Post-Final-Edit)

| Check | Command | Observed Result |
|---|---|---|
| Targeted deployment, hosting & readiness tests | `node --test backend/tests/hosting-config.test.js backend/tests/deploy-fly-single.test.js backend/tests/step18-server-wiring.test.js` | **Exit 0 — `18/18` pass (`0` fail, `0` skipped, `8,863.55 ms`)** |
| Full backend offline suite | `npm --prefix backend test` | **Exit 0 — `877/877` pass (`0` fail, `0` skipped, `35,050.27 ms`)** |
| Full frontend offline suite | `npm --prefix frontend test` | **Exit 0 — `96/96` pass (`0` fail, `0` skipped, `33,175.68 ms`)** |
| Script syntax & `npm --prefix backend` invocation | `node --check backend/scripts/deploy-fly-single.mjs`, `npm --prefix backend run deploy:fly:single -- --help`, localhost reject check | **Exit 0** (`--help`), **Exit 1 `DEPLOY_INVALID_ARGS`** (resolved `backend/fly.toml` cleanly without `ENOENT`) |
| TOML & Workflow YAML checks | Python `tomllib.loads`, Node structural YAML/SHA check | **Exit 0** (`chatzy-api-staging`, `immediate`, `/api/ready`; `ALL_40_HEX: true`, `YAML_TABS: false`, `HAS_ENV_STAGING: true`, `CANCEL_FALSE: true`) |
| Diff & `.env` hygiene | `git diff --check`, file timestamps | **Exit 0**; `backend/.env` & `frontend/.env` untouched (`18-11-2026`); `MATCHMAKING_ENABLED="false"` preserved |

---

## 4. Remaining Warnings & Unresolved Provider Risks

- **`flyctl` & Live Staging Unverified:** Because `fly`/`flyctl` is unavailable locally and no Fly operations are authorized, live `flyctl config validate`, exact `flyctl deploy . -c fly.toml --build-only --push` stdout digest output, live `flyctl machine list --json` nested `config.checks` / `config.services` structure, `machine wait --state started`, and `PyYAML`/GitHub Actions runner execution remain unverified until initial staging provisioning.
- **External Organizational Governance (`F5`):** GitHub Environment reviewers (`staging`) and Fly token scoping remain operator configuration steps outside git.
