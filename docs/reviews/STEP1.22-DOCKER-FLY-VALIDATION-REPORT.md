# chatZy — Step 1.22 & 1.22A Docker and Fly.io Deployment Validation Report

**Date:** `2026-12-22`  
**Branch:** `feature/phase1-step1.6`  
**Validation Scope:** Local Docker Engine & Compose runtime verification (`Step 1.22A`), production Docker build & image inspection, isolated non-root/`tini` container lifecycle + `/api/ready` + `/api/health` + `HEALTHCHECK` + `SIGTERM` verification, targeted offline & full backend regression suites, and read-only Stage 3 Fly.io deployment procedure audit. **Zero TiDB connections, zero protected development credentials, zero emails sent, zero Fly deployments, zero cloud provisioning, zero source/config/`.env` edits, and zero Git commits/pushes were performed.**

---

## 1. Executive Verdict

### **`STEP1.22_PASS_WITH_WARNINGS`** *(Promoted from initial `STEP1.22_BLOCKED` after Step 1.22A resolved `F-22-1` with live Docker Desktop validation)*

**Summary:** With Docker Desktop `4.103.0` (`Docker Engine 29.10.2`, `Docker Compose v5.8.1`, Linux `x86_64` via WSL2) now active, Stage 2 live container validation completed end-to-end against `chatzy-api-staging:step22a`:
- Image built cleanly from `backend` context (`Attempt 2` exit `0` after documenting a transient `104.0s` cold Alpine CDN `APKINDEX.tar.gz` `I/O error` on `Attempt 1`).
- Container image contains zero `.env*`/`.cfg`/`.pem`/`.key`/`.sql`/migrator files, non-root `uid=1000(node)` cannot write `/app/src`, `tini` runs as PID 1, `Allowed institution domains: example.edu` confirms `CHATZY_DISABLE_DOTENV=1` ignores host `.env`, fail-closed DB absence exits `1` cleanly (`Server startup failed: ENOTFOUND`, zero leaks), and isolated TLS MySQL stub testing verifies `200` `/api/ready`, `200` `/api/health`, Docker `HEALTHCHECK` `healthy` (`ExitCode=0`), and `SIGTERM` graceful exit in **`771 ms`** (`ExitCode=0`, `LOG_LEAK_HITS=0`).
- Offline regression suites passed (`21/21` targeted, `880/880` full backend suite, `0` failures, `0` skipped).
- Verdict carries **`WITH_WARNINGS`** strictly for verified non-blocking `LOW` hardening items (`F-22-2`, `F-22-3`, `F-22-4`) and **PROVIDER-DEPENDENT** Fly.io/GitHub external checks (`F-22-5`) that cannot run until authorized cloud provisioning (`Step 1.23+`).

---

## 2. Stage 1 — Docker Availability Check (`Step 1.22A`)

| Check Target | Step 1.22 (Initial) | Step 1.22A (Current Verified) |
|---|---|---|
| Docker Client & Engine | `MISSING` | **Engine `29.10.2`**, API `1.57`, Go `go1.27.5`, context `desktop-linux` (`DOCKER_VERSION_EXIT=0`) |
| Docker Desktop / Daemon | `NO_DOCKER_SERVICES` | **Server `Docker Desktop 4.103.0 (249122)`**, `OSType=linux`, `Architecture=x86_64` (`linux/amd64`), `Driver=overlayfs` (`DOCKER_INFO_EXIT=0`) |
| Docker Compose | `MISSING` | **`Docker Compose version v5.8.1`** (`COMPOSE_VERSION_EXIT=0`) |
| Fly CLI (`fly`, `flyctl`) | `MISSING` | Still **`MISSING`** locally *(recorded under `F-22-5` provider checks)* |

---

## 3. Stage 2 — Docker Image Build & Inspection Results (`Step 1.22A`)

### Build Execution Record
1. **Build Attempt 1 (`docker build --no-cache -f backend/Dockerfile -t chatzy-api-staging:step22a backend`) -> Exit `1`:**  
   Base image `node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400` downloaded and extracted in `152.9s`, then `#7 [2/7] RUN apk add --no-cache tini ca-certificates` failed at `104.0s` (`WARNING: fetching https://cdn.alpinelinux.org/v3.25/main/x86_64/APKINDEX.tar.gz: I/O error`, `ERROR: unable to select packages: ca-certificates`).
2. **Diagnostic Check (`docker run --rm node:22-alpine sh -c "... apk update --timeout 15"`) -> Exit `0` (`18s`):**  
   Confirmed `Alpine Linux v3.25.1`, repositories `https://cdn.alpinelinux.org/v3.25/{main,community}`, DNS resolved `cdn.alpinelinux.org`, and `apk update` succeeded (`OK: 28650 distinct packages available`), establishing that Attempt 1 was a transient CDN/network timeout.
3. **Build Attempt 2 (`docker build -f backend/Dockerfile -t chatzy-api-staging:step22a backend`) -> Exit `0` (`22s`):**  
   Succeeded cleanly: `ca-certificates (20261020-r0)` + `tini (0.19.0-r3)` (`5.9s`), `npm ci --omit=dev --ignore-scripts && npm cache clean --force` (`added 116 packages`, `6.2s`), `rm -f` + `chmod -R u=rwX,go=rX /app` + image build assertions (`4.3s`), producing `chatzy-api-staging:step22a` (`ID: 7ed38f2f1e4c`, disk `261 MB` / `261,329,842` B, content `64.8 MB`).

### Built Image Config & Live Filesystem Inspection
Executed `docker image inspect chatzy-api-staging:step22a` (`INSPECT_EXIT=0`) and `docker run --rm --entrypoint /bin/sh chatzy-api-staging:step22a ...` (`FS_CHECK_EXIT=0`):

| Verification Check | Observed Result | Status |
|---|---|---|
| **Runtime Config (`docker image inspect`)** | `User=node`, `Entrypoint=["/sbin/tini","--"]`, `Cmd=["node","src/server.js"]`, `ExposedPorts={"8080/tcp":{}}`, default `Env` contains only `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=8080`, `DEV_PRINT_OTP=false`, `CHATZY_DISABLE_DOTENV=1` (**zero** secrets). | **PASS** |
| **Non-Root UID/GID & Write Guard** | `id` -> `uid=1000(node) gid=1000(node) groups=1000(node),1000(node)`, `whoami` -> `node`; `/app` owned `root:root` / `root:node`; write probe `touch /app/src/.ro_test` failed cleanly (`OK_READONLY_SRC`). | **PASS** |
| **Secret, Credential & Non-Runtime Scan** | `find /app -maxdepth 4 ...` matched **only** third-party package documentation files under `/app/node_modules/*` (`README.md`, `CHANGELOG.md`, `LICENSE.md`, `SECURITY.md`) — **zero** `.env*`, `.cfg`, `.pem`, `.key`, `.p12`, `.pfx`, `.crt`, `.csr`, `.sql`, `.patch`, `fly.toml`, `Dockerfile*`, `staging-*`, or `migrate*` files. All `/app/tests`, `/app/scripts`, `/app/migrations`, `/app/docs`, `/app/coverage`, `/app/.git` dirs returned `ABSENT`. | **PASS** |
| **Runtime Source Files & Migrator Exclusion** | `/app/src` contains `34` runtime `.js` files cleanly; `staging-migrator.js`, `staging-migration-env.js`, and `staging-migration-sql.js` are confirmed absent. Static check ([`hosting-config.test.js`](../../backend/tests/hosting-config.test.js)): `src/server.js` import graph intact, zero `devDependencies` (`116` packages match `package-lock.json` via `npm --prefix backend ci --omit=dev --ignore-scripts --dry-run` `exit 0`). | **PASS** |

---

## 4. Non-Root & `tini` PID 1 Verification (`Step 1.22A`)

- Verified inside both isolated container runs via `docker exec chatzy-step22a-test ps -o pid,ppid,user,stat,comm,args` (`PS_EXIT=0`):
  - `PID=1`, `PPID=0`, `USER=node`, `COMMAND=tini` (`/sbin/tini -- node src/server.js`)
  - `PID=7`, `PPID=1`, `USER=node`, `COMMAND=node` (`node src/server.js`)

---

## 5. Isolated Startup, `/api/ready`, `/api/health`, `HEALTHCHECK` & `SIGTERM` Results (`Step 1.22A`)

### Run 1 — Fail-Closed Isolated Startup Without DB (`DB_HOST=db.invalid`)
- Started unmodified container `chatzy-step22a-test` (`DOCKER_RUN_EXIT=0`) with `MATCHMAKING_ENABLED=false`, `ALLOWED_COLLEGE_DOMAINS=example.edu`, synthetic invalid DB (`DB_HOST=db.invalid`), and zero `.env`/Resend credentials.
- Because [`runtime.js:643-646`](../../backend/src/matchmaking/runtime.js#L643-L646) checks `SELECT 1 AS ok` and `SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0` before binding HTTP even when `MATCHMAKING_ENABLED=false`, the container captured `tini` PID 1 in `ps` briefly, then failed startup closed (`Status=exited ExitCode=1`, HTTP probes failed cleanly as port closed, `docker logs` emitted only sanitized `Server startup failed: ENOTFOUND` with zero secret/credential leak, `RM1_EXIT=0`).

### Run 2 — Full Lifecycle Validation With Isolated Local Mock TLS MySQL Stub (`db.step22.local`)
- Created isolated Docker bridge network `step22-net`, launched sidecar `chatzy-step22a-mockdb` (`--network-alias db.step22.local`, speaking TLSv1.2+ MySQL handshake + `SELECT 1 AS ok` + empty `auth_sessions LIMIT 0`, zero TiDB traffic), and launched **unmodified** `chatzy-api-staging:step22a` (`chatzy-step22a-test`) with `-p 127.0.0.1:18080:8080`, throwaway test CA (`NODE_EXTRA_CA_CERTS`), `DB_SSL=true`, `MATCHMAKING_ENABLED=false`, `ALLOWED_COLLEGE_DOMAINS=example.edu`, synthetic dummy secrets, zero `RESEND_API_KEY`, and zero `backend/.env` mount:

| Check | Command / Mechanism | Observed Result |
|---|---|---|
| **Container Startup & Process Tree** | `docker run -d ...` (`APP_RUN_EXIT=0`), `docker exec ... ps` (`PS_EXIT=0`) | `PID 1 tini` (`node`), `PID 7 node src/server.js` (`node`). |
| **`/api/ready` & `/api/health`** | Host `fetch('http://127.0.0.1:18080/api/ready')` & `/api/health` (`HTTP_PROBE_EXIT=0`) | `/api/ready`: HTTP **`200`**, `Cache-Control: no-store`, **`{"ok":true,"ready":true,"status":"DISABLED"}`**.<br>/api/health: HTTP **`200`**, **`{"ok":true,"service":"chatzy-api"}`**. |
| **Built-In Docker `HEALTHCHECK`** | `docker inspect` after `38s` (`--interval=30s --timeout=5s --start-period=15s --retries=3`, `HEALTH_INSPECT_EXIT=0`) | `Status=running`, **`Health.Status="healthy"`**, `FailingStreak=0`, `2` probe log entries both **`ExitCode=0`** (`221 ms`, `267 ms`). |
| **`SIGTERM` Graceful Shutdown** | `docker stop -t 15 chatzy-step22a-test` (`DOCKER_STOP_EXIT=0`) | Stopped cleanly in **`771 ms`** (`Status=exited`, **`ExitCode=0`**, `OOMKilled=false`, `Error=""`) — cleanly within `server-lifecycle.js` (`7s`) and `fly.toml` (`15s`). |
| **Log Hygiene & `DOTENV` Guard** | `docker logs chatzy-step22a-test` + regex scan | Exact output:<br>`chatZy API listening at http://0.0.0.0:8080`<br>`Allowed institution domains: example.edu`<br>**`LOG_LEAK_HITS=0`** (no host `.env` domain `iiita.ac.in`, no passwords, no JWT/OTP secrets). |
| **Container & Network Cleanup** | `docker rm` / `docker network rm` (`CLEANUP_EXITS app=0 db=0 net=0`) | `docker ps -a --filter name=chatzy-step22a` empty. |

---

## 6. Stage 3 — Fly.io Deployment Procedure Audit

Audited [`backend/fly.toml`](../../backend/fly.toml), [`backend/scripts/deploy-fly-single.mjs`](../../backend/scripts/deploy-fly-single.mjs) (`L1-1782`), [`.github/workflows/deploy-backend-single.yml`](../../.github/workflows/deploy-backend-single.yml) (`L1-136`), and [`backend/tests/hosting-config.test.js`](../../backend/tests/hosting-config.test.js) (`L213-294`) across all `10` controls:

| # | Stage 3 Criterion | Verification Result & Exact Source Basis | Status |
|---|---|---|---|
| **1** | Target app is `chatzy-api-staging` | `fly.toml:16` (`chatzy-api-staging`), workflow input match (`L87-90`), `assertSafeFlyTomlConfig()` (`deploy-fly-single.mjs:360-362`). | **PASS** |
| **2** | Region is `sin` | `fly.toml:17` (`sin`), workflow `--region sin` (`L116,133`), `inspectMachineInventory()` (`L743-748`). | **PASS** |
| **3** | Deployment maintains exactly `1` Machine | `fly.toml:28-30,52-55` (`immediate`, `auto_stop_machines="off"`, `auto_start_machines=false`, `min_machines_running=1`, `processes=["app"]`); `--build-only --push` (`L1510-1517`), `MACHINE_COUNT_VIOLATION` (`L731-736`), `--ha=false` (`L1606,1636`), final count check (`L1701-1703`). *(Note `F-22-2`.)* | **PASS (Note `F-22-2`)** |
| **4** | Old Machine stops before new Machine starts | Steps 4–6 (`L1549-1597`): `machine stop`, `machine wait --state stopped`, `machine list` `stopped` verification, and `/api/ready` + `/api/health` both required non-`200` (`OLD_INSTANCE_STILL_SERVING`) before Step 7 (`L1599-1623`). | **PASS** |
| **5** | Readiness independently verified using `/api/ready` | `fly.toml:61-67` & `Dockerfile:31-32` probe `/api/ready`; `parseDeployArgs()` (`L136-154`) requires public `https://.../api/ready`; Step 9 (`L1660-1692`) requires `200` `{ ok: true, ready: true, status: 'READY'|'DISABLED' }`. | **PASS** |
| **6** | Rollback uses previously published immutable image | `--rollback --image` (`deploy-backend-single.yml:124-136`), forbids `--allow-bootstrap`/`--apply-toml-config` (`L176-181`), rejects `:latest` (`parseRegistryImageRef`, `L194-228`), skips build (`L1523`), checks digest parity (`assertMachineMatchesImage`, `L493-577`). | **PASS** |
| **7** | Lock recovery remains fail-closed | `acquireDeployLock()` (`L1005-1376`): atomic `wx`, strict JSON/ISO timestamp/PID/host/app checks, symlink refusal, zero age-only breaks, local PID check rejecting remote auto-break (`DEPLOY_LOCK_REMOTE_UNVERIFIED`, `L960-999`), `op.lock` + `.op-recover.lock` serialization (`--recover-op-lock`), direct ownership unlink. *(Note `F-22-4`.)* | **PASS (Note `F-22-4`)** |
| **8** | Matchmaking remains disabled | `fly.toml:48` sets `MATCHMAKING_ENABLED = "false"` and `assertMachineMatchesFlyToml()` (`L632-642`) checks `[env]` parity. *(Nuance: see `F-22-3`.)* | **PASS (Note `F-22-3`)** |
| **9** | Workflow concurrency prevents overlapping workflow deployments | `deploy-backend-single.yml:41-43` (`group: fly-backend-staging`, `cancel-in-progress: false`), manual `workflow_dispatch`, `environment: staging`, `permissions: { contents: read }`, SHA-pinned actions (`L54,57,99`), `env:` input passing. | **PASS** |
| **10** | No alternate deployment path is accidentally treated as safe | `fly.toml:2-16` & `deploy-fly-single.mjs:18,1767` explicitly warn raw `fly deploy` (`--ha=true`) and remote hosts (`os.tmpdir()`) are outside script guarantees, reject `max_unavailable` (`L370-372`), and reject confirmation-only remote lock breaks. *(External control: `F-22-5`.)* | **PASS (External Control `F-22-5`)** |

---

## 7. Stage 4 — Classified Findings & Remediation

| ID | Severity | Location | Technical Explanation & Evidence | Required Correction & Auth Needed |
|---|---|---|---|---|
| **F-22-1** | **RESOLVED** *(Was BLOCKER)* | Local host runtime & [`Dockerfile#L1-L40`](../../backend/Dockerfile#L1-L40) | Resolved in **Step 1.22A** using Docker Desktop `4.103.0` (`Engine 29.10.2`, `Compose v5.8.1`, `linux/amd64`): image built cleanly (`Attempt 2` exit `0`), `0` leaked/dev/migrator files, `uid=1000(node)`, `/sbin/tini` PID 1, `200` `/api/ready` & `/api/health`, Docker `HEALTHCHECK` `healthy`, `SIGTERM` exit `0` in `771 ms`, `LOG_LEAK_HITS=0`. *(Note: startup DB reachability is required even with `MATCHMAKING_ENABLED=false`, verified via both `ENOTFOUND` fail-closed test and isolated mock TLS MySQL test.)* | Resolved locally; repeat live container startup against real provisioned staging TiDB schema during authorized staging rollout. |
| **F-22-2** | **LOW** | [`deploy-fly-single.mjs#L1599-L1612`](../../backend/scripts/deploy-fly-single.mjs#L1599-L1612) (vs [`L1633-L1641`](../../backend/scripts/deploy-fly-single.mjs#L1633-L1641)) | Under `--apply-toml-config`, `fly deploy ... --ha=false --strategy immediate --yes` proceeds directly to Step 8 (`machine wait`, `L1651`) before checking `machine list` for `length === 1` and `id === targetMachineId` (checked at Step 10 `L1697-1705`). | Insert an immediate post-`apply-toml-config` `machine list` check before Step 8 matching `L1634-1641`. **Offline script fix (no cloud auth required).** |
| **F-22-3** | **LOW** | [`fly.toml#L48`](../../backend/fly.toml#L48), [`deploy-fly-single.mjs#L433-L441`](../../backend/scripts/deploy-fly-single.mjs#L433-L441), [`deploy-backend-single.yml#L83-L99`](../../.github/workflows/deploy-backend-single.yml#L83-L99) | `MATCHMAKING_ENABLED="false"` relies on `fly.toml:48` and `assertMachineMatchesFlyToml()` (`config.env`), without an independent CI/script assertion or visibility into out-of-band Fly secret overrides. | Keep `MATCHMAKING_ENABLED="false"` in `backend/fly.toml` and Fly secrets until explicit matchmaking rollout authorization. **Offline/ops discipline.** |
| **F-22-4** | **LOW** | [`deploy-fly-single.mjs#L789-L805,L1116-L1168`](../../backend/scripts/deploy-fly-single.mjs#L789-L805), [`Dockerfile#L3,L6`](../../backend/Dockerfile#L3-L6) | Inherited `STEP1.20F` `F-20F-1`/`F-20F-3` (no `SIGKILL` escalation timer after child `SIGTERM`; `.op-recover.lock` `SIGKILL` needs manual cleanup); plus `Dockerfile:3,6` uses unpinned `FROM node:22-alpine` and observed a transient `104.0s` Alpine CDN `APKINDEX.tar.gz` `I/O error` on `Attempt 1` before succeeding cleanly on retry. | Optional offline hardening: add `SIGKILL` grace timer, `.op-recover.lock` holder output, and base digest pin `FROM node:22-alpine@sha256:...`; CI workflows should keep transient retry awareness on cold `apk` fetches. |
| **F-22-5** | **PROVIDER-DEPENDENT** | [`deploy-fly-single.mjs#L21-L38,L655-L705`](../../backend/scripts/deploy-fly-single.mjs#L21-L38), [`fly.toml#L7-L16`](../../backend/fly.toml#L7-L16), [`deploy-backend-single.yml#L51-L55`](../../.github/workflows/deploy-backend-single.yml#L51-L55) | `fly`/`flyctl` is absent locally (`MISSING`); live `fly deploy --build-only --push` digest parsing, real Go `omitempty` Machine JSON serialization, real staging DB startup against TiDB, and external GitHub `staging` Environment RBAC + app-scoped `FLY_API_TOKEN` preventing `fly deploy --ha=true` bypass remain unverified offline. | Execute read-only `flyctl config validate` and `fly machine list --json` parity check once Fly staging app exists; configure GitHub Environment reviewers/branch policy and scoped `FLY_API_TOKEN`. **Requires cloud/provider authorization.** |

---

## 8. Regression Tests & Repository Integrity (`Step 1.22A`)

| Check Command | Observed Outcome |
|---|---|
| `node --test backend/tests/hosting-config.test.js backend/tests/deploy-fly-single.test.js backend/tests/step18-server-wiring.test.js` | **PASS (`21/21`, `0` fail, `0` skipped, `12,626.00 ms`, `TARGETED_EXIT=0`)** |
| `npm --prefix backend test` | **PASS (`880/880`, `0` fail, `0` skipped, `46,969.02 ms`, `BACKEND_TEST_EXIT=0`)** |
| `npm --prefix backend ci --omit=dev --ignore-scripts --dry-run` *(Step 1.22 baseline)* | **PASS (`exit 0`)**; real `npm ci --omit=dev --ignore-scripts` inside Docker added exact `116` packages (`exit 0`). |

---

## 9. Exact Command Ledger (`Step 1.22A`)

| # | Command Summary | Exit Code | Key Result |
|---|---|---:|---|
| 1 | `docker version` / `docker compose version` / `docker info` / `Get-Command fly,flyctl` | `0` | Engine `29.10.2`, Desktop `4.103.0`, Compose `v5.8.1`, `flyctl` `MISSING` |
| 2 | `docker build --no-cache -f backend/Dockerfile -t chatzy-api-staging:step22a backend` | **`1`** | Base image pulled (`152.9s`); failed at `apk add` (`104.0s` `APKINDEX.tar.gz: I/O error`) |
| 3 | `docker run --rm node:22-alpine sh -c "... apk update --timeout 15"` | `0` | Diagnostic passed (`Alpine v3.25.1`, `OK: 28650 distinct packages available`) |
| 4 | `docker build -f backend/Dockerfile -t chatzy-api-staging:step22a backend` | `0` | Image `sha256:7ed38f2f1e4c` (`261 MB`, `116` npm pkgs, build asserts OK) |
| 5 | `docker image inspect` & `docker run --rm --entrypoint /bin/sh ...` | `0` | `User=node` (`uid=1000`), `OK_READONLY_SRC`, `0` secrets/`.env`/migrators |
| 6 | Isolated `docker run -d` (`DB_HOST=db.invalid`), `ps`, HTTP probes, `docker rm` | `0` / app **`1`** | `tini` PID 1; fail-closed exit (`Server startup failed: ENOTFOUND`), zero leaks |
| 7 | `docker network create step22-net` + `mockdb` + `chatzy-step22a-test` (`db.step22.local`) | `0` | `PS_EXIT=0` (`tini` PID 1), `HTTP_PROBE_EXIT=0` (`/api/ready` & `/api/health` `200`) |
| 8 | `docker inspect` (after `38s`), `docker stop -t 15`, `docker logs`, cleanup | `0` | `Health=healthy` (`2` checks `exit 0`), `SIGTERM` `771 ms` (`ExitCode=0`), `LOG_LEAK_HITS=0`, cleanup `0` |
| 9 | `node --test hosting-config + deploy-fly-single + step18-server-wiring` | `0` | **`21/21` pass** |
| 10 | `npm --prefix backend test` | `0` | **`880/880` pass** |

---

## 10. Next-Step Recommendation

Step 1.22 is now **complete (`STEP1.22_PASS_WITH_WARNINGS`)** — do not deploy or provision resources automatically here. When authorized to begin **Step 1.23**, address external prerequisites (`F-22-5` and [`STEP1.21` Section 6](./STEP1.21-STAGING-INFRASTRUCTURE-READINESS-REPORT.md#L198-L234)):
1. Provision isolated staging cloud resources (`chatzy-staging-db`, Fly app `chatzy-api-staging` in `sin`, Cloudflare Pages `chatzy-web`, custom domain DNS, verified Resend sender, GitHub `staging` Environment RBAC + app-scoped `FLY_API_TOKEN`).
2. Run read-only `flyctl config validate` and first live `fly machine list --json` parity check (`F-22-5`).
3. Keep `MATCHMAKING_ENABLED=false` initially during first live smoke checks before any matchmaking rollout.
