# chatZy — Step 1.22C Fly.io Read-Only Provider and Deployment Safety Audit Report

**Date:** `2026-12-22`  
**Branch:** `feature/phase1-step1.6`  
**Environment Observed:** `flyctl v0.5.39 windows/amd64` (authenticated, `0` Fly apps: `[]`), Free Plan `$1.00` welcome credit (no payment method, expires `December 29, 2026`), Step 1.22A Docker runtime validation complete.  
**Safety Compliance:** Strictly read-only audit. **Zero Fly apps/Machines created, zero images built/pushed/deployed to Fly, zero payment methods/credits changed, zero DB connections, zero emails sent, zero DNS edits, zero source/`.env` edits, and zero Git commits/pushes.**

---

## 1. Final Status & Explicit Go / No-Go Recommendation

### Final Audit Status: **`STEP1.22C_BLOCKED`**

### Explicit Go / No-Go Decision: **`NO-GO` for Fly.io Staging Deployment Under Current Account & Script State**

While the core single-Machine deployment model ([`backend/fly.toml`](../../backend/fly.toml) + [`deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs) + [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml)) passed `flyctl config validate --strict` (`exit 0`) and `880/880` offline tests, **live Fly.io staging deployment is blocked right now** by:
1. **`F-22C-1` [HIGH — Trial Billing / Architecture Blocker]:** Without a payment method, Fly.io's `$1.00` welcome credit **automatically stops every Machine after `5` minutes of continuous runtime** regardless of `auto_stop_machines = "off"` ([`fly.toml:52`](../../backend/fly.toml#L52)), and because [`fly.toml:53`](../../backend/fly.toml#L53) mandates `auto_start_machines = false`, requests cannot wake the Machine back up (`502/503` + lost process-local state).
2. **`F-22C-2` [MEDIUM — Live CLI Flag Defect]:** [`deploy-fly-single.mjs:1553`](../../backend/scripts/deploy-fly-single.mjs#L1553) passes bare integer `'30'` (`String(opts.stopTimeoutSec)`) rather than duration `'30s'` to `flyctl machine stop --wait-timeout duration`, risking Go duration parse failure on live stop.
3. **`F-22C-3` [MEDIUM — App Bootstrap & Remote Builder Gap]:** `0` Fly apps currently exist (`apps list`: `[]`); `fly deploy` cannot create apps (`deploy --help`), the GitHub workflow lacks `--allow-bootstrap`, and Step 1 (`deploy --build-only --push`) omits `--local-only` (defaulting to Depot / remote builders that can provision extra builder resources).

---

## 2. Read-Only `flyctl v0.5.39` Provider Verification

| Read-Only Command | Exit Code | Sanitized Verified Result |
|---|---:|---|
| `flyctl version` | `0` | `flyctl.exe v0.5.39 windows/amd64` (Commit `0807e8b...`, Built `2026-12-21T18:17:35Z`) |
| `flyctl auth whoami` *(identity suppressed)* | `0` | Authenticated session verified (`AUTH_WHOAMI_EXIT=0`; account email/ID omitted intentionally) |
| `flyctl apps list --json` | `0` | `[]` (`0` Fly apps exist) |
| `flyctl config validate -c backend/fly.toml -a chatzy-api-staging --strict` | `0` | `✓ Configuration is valid` (`STRICT_VAL_EXIT=0`, runs local TOML validation cleanly even with `0` remote apps) |

---

## 3. Audit Findings by Severity (`F-22C-1` to `F-22C-7`)

| ID | Severity | Exact File & Line(s) | Technical Finding & Verification Evidence | Required Action / Remediation |
|---|---|---|---|---|
| **F-22C-1** | **HIGH (Blocker)** | [`backend/fly.toml#L50-L55,L70-L72`](../../backend/fly.toml#L50-L55) + Fly `$1.00` No-Card Trial | Official `fly.io/docs/about/pricing` confirms accounts **without a credit card** receive a 7-day `$1` credit (`expires Dec 29, 2026`) under which **Fly automatically stops every Machine after 5 minutes of continuous runtime**, even when `auto_stop_machines = "off"`, and with `auto_start_machines = false` incoming traffic will not restart the Machine. Furthermore, any continuous `512mb` `sin` runtime once a card is added still carries [`STEP1.21`](./STEP1.21-STAGING-INFRASTRUCTURE-READINESS-REPORT.md) `$5` cliff billing risk (`~$5–$9/mo`). | **No-Go for continuous staging on `$1` trial.** Either add a payment method with billing cap/monitoring before normal staging, OR explicitly constrain any pre-Dec-29 unbilled experiment to `< 5`-minute single-boot smoke checks accepting forced stop after 5 min. |
| **F-22C-2** | **MEDIUM** | [`deploy-fly-single.mjs#L1550-L1554`](../../backend/scripts/deploy-fly-single.mjs#L1550-L1554) (vs [`L1557-L1561`](../../backend/scripts/deploy-fly-single.mjs#L1557-L1561)) | Inspected `flyctl v0.5.39 machine stop --help`: `-w, --wait-timeout duration` expects a Go `duration` string (note `--timeout duration` explicitly lists `(whole seconds, e.g. 30, 30s or 2m)`, whereas `--wait-timeout` does not document unitless integers). Line `1553` passes `String(opts.stopTimeoutSec)` = `'30'` without `'s'`, inconsistent with `machine wait --wait-timeout '90s'` (`L1559,1655`). | Update [`deploy-fly-single.mjs#L1553`](../../backend/scripts/deploy-fly-single.mjs#L1553) (in a separate authorized fix step) to pass `${opts.stopTimeoutSec}s` (`'30s'`). |
| **F-22C-3** | **MEDIUM (Bootstrap & Billable Builder)** | [`deploy-fly-single.mjs#L1508-L1537,L1625-L1648`](../../backend/scripts/deploy-fly-single.mjs#L1508-L1537), [`.github/workflows/deploy-backend-single.yml#L107-L122`](../../.github/workflows/deploy-backend-single.yml#L107-L122) | `flyctl apps list --json` returned `[]`, and `flyctl deploy --help` confirms `fly deploy` **never creates apps** (`use fly launch`). Running CI deploy or `deploy-fly-single.mjs --allow-bootstrap` before `flyctl apps create chatzy-api-staging` fails at Step 1 (`--build-only --push`) / Step 2 (`machine list`). Even after `apps create`, CI lacks `--allow-bootstrap` so initial 1st-Machine provisioning must run manually (`--allow-bootstrap`) or via an approved workflow bootstrap input. Additionally, Step 1 (`L1510-1517`) omits `--local-only`, defaulting to Depot (`--depot="auto"`) / remote builder (`fly-builder-*` Machine/volume). | Pre-create app only when authorized; document `--local-only` option (since Docker Desktop passed Step 1.22A) or explicit builder accountability; keep CI fail-closed against accidental uninvited bootstrap. |
| **F-22C-4** | **LOW** | [`deploy-fly-single.mjs#L1599-L1612`](../../backend/scripts/deploy-fly-single.mjs#L1599-L1612) (vs [`L1633-L1641`](../../backend/scripts/deploy-fly-single.mjs#L1633-L1641)) | When `--apply-toml-config` executes `fly deploy ... --ha=false --strategy immediate`, Step 8 (`machine wait`, `L1651`) executes before Step 10 (`L1697-1705`) re-verifies `length === 1` and `finalMachines[0].id === targetMachineId` (whereas `--allow-bootstrap` checks `booted.length === 1` immediately at `L1634-1643`). Step 10 still fails closed before returning success. | Add an immediate `machine list` assertion after `apply-toml-config-single-machine` before Step 8. |
| **F-22C-5** | **LOW** | [`fly.toml#L48`](../../backend/fly.toml#L48), [`deploy-fly-single.mjs#L433-L441,L632-L642`](../../backend/scripts/deploy-fly-single.mjs#L433-L441), [`.github/workflows/deploy-backend-single.yml#L83-L99`](../../.github/workflows/deploy-backend-single.yml#L83-L99) | `MATCHMAKING_ENABLED="false"` is enforced via `fly.toml:48` and `assertMachineMatchesFlyToml()` `config.env` parity (`L632-642`). Neither `assertSafeFlyTomlConfig()` nor the workflow forbids `"true"` if `fly.toml` were changed later, and out-of-band `fly secrets` overrides do not appear in plaintext `machine.config.env`. | Keep `MATCHMAKING_ENABLED="false"` in `backend/fly.toml` and Fly secrets until explicit matchmaking enablement approval. |
| **F-22C-6** | **LOW** | [`deploy-fly-single.mjs#L19,L789-L805,L1116-L1168`](../../backend/scripts/deploy-fly-single.mjs#L789-L805) | Carries `STEP1.20F` `F-20F-1` / `F-20F-3` / `F-20F-4` notes: no `SIGKILL` fallback timer if an aborted `flyctl` child ignores `SIGTERM`; `SIGKILL` inside `.op-recover.lock` strands manual host cleanup; default `os.tmpdir()` locking is host-local only (does not coordinate CI runners with operator laptops). | Enforce single-operator/CI workflow discipline + optional bounded `SIGKILL` grace timer. |
| **F-22C-7** | **PROVIDER-DEPENDENT** | [`deploy-fly-single.mjs#L21-L38,L655-L705`](../../backend/scripts/deploy-fly-single.mjs#L21-L38), [`fly.toml#L7-L16`](../../backend/fly.toml#L7-L16), [`.github/workflows/deploy-backend-single.yml#L51-L55`](../../.github/workflows/deploy-backend-single.yml#L51-L55) | Real `fly machine list --json` Go `omitempty` serialization (`autostop`, `autostart`, `min_machines_running`, `ports[]`, `stop_config.timeout`), real `fly deploy --build-only --push` stdout digest text, and external GitHub `staging` Environment RBAC + app-scoped `FLY_API_TOKEN` preventing direct `fly deploy --ha=true` bypass remain unverified until initial live staging setup. | Verify on first authorized read-only `machine list --json` after bootstrap and configure GitHub `staging` UI protections + scoped Fly token. |

---

## 4. Technical Audit Breakdown (Tasks 4–10)

### Bootstrap Behavior When No Fly App Exists (Task 4)
- **Current Fly State:** `flyctl apps list --json` returned `[]` (`0` apps).
- **Attempt Without Pre-Creating App:** Fails at Step 1 (`deploy . -c fly.toml -a chatzy-api-staging --build-only --push`, `L1510`) and/or Step 2 (`machine list -a chatzy-api-staging --json`, `L1528`), creating zero Machines.
- **Attempt After App Exists (`0` Machines):** Without `--allow-bootstrap`, [`deploy-fly-single.mjs:1531-1536`](../../backend/scripts/deploy-fly-single.mjs#L1531-L1536) aborts cleanly with `NO_EXISTING_MACHINE`. GitHub Actions workflow `.github/workflows/deploy-backend-single.yml:107-122` intentionally omits `--allow-bootstrap`, preventing accidental CI creation of a first Machine.
- **With `--allow-bootstrap` (`L1625-1648`):** Probes `opts.readyUrl` & `/api/health` first (`OLD_INSTANCE_STILL_SERVING` if either returns `200`), runs `flyctl deploy . -c fly.toml -a <app> --image <targetImage> --ha=false --strategy immediate --yes` (`L1631-1638`), verifies `booted.length === 1` (`L1641-1643`), waits `started` (`L1651`), polls `/api/ready` (`L1660-1692`), and validates `assertMachineMatchesFlyToml` (`L1705-1710`).

### Single-Machine Safety (Task 5)
- [`fly.toml:28-30,52-55`](../../backend/fly.toml#L28-L30): `strategy = "immediate"`, `auto_stop_machines = "off"`, `auto_start_machines = false`, `min_machines_running = 1`, `processes = ["app"]`.
- [`deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs): Step 1 builds `--build-only --push` (`L1514-1515`); `inspectMachineInventory()` (`L731-736`) aborts on `list.length > 1` (`MACHINE_COUNT_VIOLATION`); Steps 4–6 stop existing Machine, confirm `state === 'stopped'`, and require non-`200` on both `/api/ready` and `/api/health` before updating/starting; `--ha=false` (`L1606,1636`) suppresses Fly's 2-Machine HA default; Step 10 (`L1701-1703`) confirms `finalMachines.length === 1`.
- Raw `fly deploy` outside `deploy-fly-single.mjs` is explicitly documented as unsafe in [`fly.toml:7-16`](../../backend/fly.toml#L7-L16).

### Matchmaking Safety (Task 6)
- Code default in [`config.js`](../../backend/src/config.js) keeps `MATCHMAKING_ENABLED=false` unless explicitly set `'true'` with valid UUIDv4 `MATCHMAKING_DEPLOYMENT_ID`.
- [`fly.toml:48`](../../backend/fly.toml#L48) explicitly sets `MATCHMAKING_ENABLED = "false"`.
- [`deploy-fly-single.mjs:632-642`](../../backend/scripts/deploy-fly-single.mjs#L632-L642) verifies `machine.config.env[key] === expectedVal` for all `[env]` entries on existing and final Machines (`MACHINE_CONFIG_DRIFT` otherwise). *(See `F-22C-5` regarding `fly secrets` invisibility.)*

### Fly CLI Commands, Arguments & Billable Resource Risks (Tasks 7 & 8)

| Script / Workflow Location | Exact Subcommand & Flags | Flag Parity (`v0.5.39 --help`) | Billable Resource Impact |
|---|---|---|---|
| `deploy-backend-single.yml:105` | `flyctl config validate -c backend/fly.toml -a "$INPUT_APP_NAME"` | Valid (`exit 0` live with `--strict`) | **None** (local config check) |
| `deploy-fly-single.mjs:1510` | `flyctl deploy . -c <cfg> -a <app> --build-only --push --image-label <lbl>` | Flags valid (`F-22C-3`: omits `--local-only`) | **Medium:** Uses remote builder/Depot unless `--local-only` passed; pushes OCI image to `registry.fly.io` |
| `deploy-fly-single.mjs:1528,1559,1618,1639,1697` | `flyctl machine list -a <app> --json` | Exact match | **None** (read-only) |
| `deploy-fly-single.mjs:1550` | `flyctl machine stop <id> -a <app> --wait-timeout 30` | **Mismatch (`F-22C-2`):** passes `'30'` without `'s'` to `duration` flag | **None** (stops compute billing while stopped, leaving rootfs storage) |
| `deploy-fly-single.mjs:1557,1651` | `flyctl machine wait <id> -a <app> --state stopped\|started --wait-timeout 90s` | Exact match | **None** |
| `deploy-fly-single.mjs:1601,1631` | `flyctl deploy . -c <cfg> -a <app> --image <ref> --ha=false --strategy immediate --yes` | Exact match (`--yes` skips paid dedicated IPv4 allocation prompt per `deploy --help:54-56`) | **Billable:** Allocates/updates `shared-cpu-1x` `512mb` `sin` Machine, rootfs, outbound bandwidth, shared IPv4/v6 |
| `deploy-fly-single.mjs:1612` | `flyctl machine update <id> -a <app> --image <ref> --skip-start --yes` | Exact match | **Updates Machine config/rootfs** without starting |
| `deploy-fly-single.mjs:1623` | `flyctl machine start <id> -a <app>` | Exact match | **Billable:** Starts `512mb` `sin` runtime billing per second |

### Rollback Behavior & Image-Reference Validation (Task 9)
- `.github/workflows/deploy-backend-single.yml:94-96,124-136` requires `rollback_image` and calls `deploy-fly-single.mjs --rollback --image "$INPUT_ROLLBACK_IMAGE"`.
- `parseDeployArgs()` (`deploy-fly-single.mjs:176-181`) forbids `--allow-bootstrap` / `--apply-toml-config` on rollback, validates image ref upfront before acquiring lock (`L1429`), rejects `:latest` and non-`registry.fly.io/<app>` strings (`parseRegistryImageRef`, `L194-228`), skips build (`L1523`), stops current Machine + verifies non-`200` on `/api/ready` & `/api/health`, applies `machine update --skip-start --yes`, starts, polls `/api/ready`, and confirms image digest parity (`assertMachineMatchesImage`, `L493-577`).

### $1.00 Welcome Credit Without Payment Method Assessment (Task 10)
- **Verified Rules (`fly.io/docs/about/pricing`):** New accounts without a credit card receive a **one-time `$1.00` credit expiring after `7` days** (`December 29, 2026` here), AND **Fly automatically stops every Machine after `5` minutes of continuous runtime**, regardless of traffic or `auto_stop_machines = "off"`. With `auto_start_machines = false`, stopped Machines do not auto-wake on incoming requests.
- **Unverified Without Live Provisioning (Not Assumed):** Whether remote Depot builders / shared IPs impose extra trial throttling or quota stops before exhausting `$1.00` without a card cannot be verified without executing provisioning commands (forbidden here).
- **Assessment:** **Cannot safely support continuous or normal multi-user staging** — 5-minute hard stops break active Socket.IO rooms, wipe in-memory queues/rate-limits, trigger prior-epoch cancellation on restart, and take the site offline after 5 minutes. Suitable **only** if a later step explicitly authorizes a transient `< 5`-minute cold-boot smoke probe using `--local-only` before Dec 29; real continuous staging requires adding a payment method (plus verifying `512mb` `sin` `$5` Free-plan threshold from `STEP1.21`).

---

## 5. Offline Test Verification & Remaining Blockers

| Check / Suite | Exit Code | Observed Result |
|---|---:|---|
| `node --test backend/tests/hosting-config.test.js backend/tests/deploy-fly-single.test.js backend/tests/step18-server-wiring.test.js` | `0` | **`21/21` PASS**, `0` fail, `0` skipped (`9,386.74 ms`, `TARGETED_EXIT=0`) |
| `npm --prefix backend test` | `0` | **`880/880` PASS**, `0` fail, `0` skipped (`45,957.47 ms`, `BACKEND_EXIT=0`) |

### Remaining Blockers Before Step 1.22D / Staging Provisioning
1. **Resolve Trial Billing Model (`F-22C-1`):** Operator decides between adding a payment method (to remove 5-min auto-stops and cover `~$5–$9/mo` `512mb` `sin` risk) vs constraining any pre-Dec-29 experiment strictly to `< 5`-minute single-boot smoke tests.
2. **Fix `machine stop --wait-timeout` Duration Unit (`F-22C-2`):** Update `deploy-fly-single.mjs:1553` to pass `${opts.stopTimeoutSec}s` (and evaluate `--local-only` build flag option `F-22C-3`) in an implementation step before live deployment.
3. **External Provisioning Prerequisites (`F-22C-3`, `F-22C-7` & [`STEP1.21` Section 6](./STEP1.21-STAGING-INFRASTRUCTURE-READINESS-REPORT.md)):** Staging TiDB cluster + migrations, `flyctl apps create chatzy-api-staging`, secrets injection (`.stage_app`, `RESEND_API_KEY`, `EMAIL_FROM`, distinct `JWT_SECRET`/`OTP_HMAC_KEY`), custom domain DNS, GitHub `staging` Environment RBAC + app-scoped `FLY_API_TOKEN`, and initial authorized `--allow-bootstrap` + `machine list --json` parity check.
