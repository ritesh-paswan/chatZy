# Step 1.75 — Final Commit Execution Plan & Git Recovery Review

**Date:** 2027-01-01  
**Branch / Base Commit:** `feature/phase1-step1.6` @ `75a80864e7914ac93f26b0d2ddf56820e8cf586c`  
**Audit Baseline Referenced:** [STEP1.74-INDEPENDENT-STAGED-CHANGE-AUDIT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.74-INDEPENDENT-STAGED-CHANGE-AUDIT.md) (`STEP1.74_STAGED_AUDIT_PASS_WITH_BLOCKERS`)  
**Manifest Reconciled Against:** [STEP1.72-README-AND-COMMIT-MANIFEST-REPORT.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.72-README-AND-COMMIT-MANIFEST-REPORT.md)  
**Verdict:** **`STEP1.75_COMMIT_PLAN_VERIFIED`**

> [!IMPORTANT]
> **Strictly Read-Only Execution Plan:** Zero Git staging/unstaging (`git add`, `git reset`, `git rm`), commits, pushes, resets, file edits/deletions, `frontend/dist` cleanups, `.env` inspections, or live cloud/DB operations were performed during Step 1.75. This report (`docs/reviews/STEP1.75-FINAL-COMMIT-EXECUTION-PLAN.md`) and the prior audit report (`docs/reviews/STEP1.74-INDEPENDENT-STAGED-CHANGE-AUDIT.md`) remain untracked (`??`), preserving the exact `220`-file staging index intact.

---

## 1. Phase 1 — Verified Current Git Baseline

Captured directly via read-only Git and workspace inspection prior to writing this plan:

| Check | Verified Value |
|---|---|
| **Git / Node / Line Endings** | `git version 2.52.0.windows.1`, `Node v25.6.1`, `core.autocrlf = true`, custom `.git/hooks/*` active = `0` (`[]`) |
| **Branch & `HEAD`** | `feature/phase1-step1.6` @ `75a80864e7914ac93f26b0d2ddf56820e8cf586c` |
| **Current Staged Index** | **`220` paths**: **`169 A`** (added), **`50 M`** (modified), **`1 D`** (deleted: `frontend/public/chatzy-home.png`), `54412 insertions(+), 1172 deletions(-)` |
| **Unstaged Modifications** | **`0`** (`[]`) — every file modification and the `chatzy-home.png` deletion currently in the working tree are already staged |
| **Pre-Step-1.75 Untracked Files** | **`1`** (`docs/reviews/STEP1.74-INDEPENDENT-STAGED-CHANGE-AUDIT.md` `??`; Step 1.73 ended with `0` untracked files before Step 1.74 created this report) |
| **Step 1.72 Manifest Reconciliation** | **`220/220` exact path match** (`inStagedNotManifest: []`, `inManifestNotStaged: []`); `0` missing or extra files |
| **Git Diff Whitespace / Markers** | `git diff --cached --check -- ":(exclude)*.md"` exits **`0` (`PASS`)**; `0` conflict markers across all `219` non-deleted `:0:` blobs (full `git diff --cached --check` flags only `500` CommonMark two-space line breaks inside Markdown reports, exit `2`) |
| **Ignored Non-`node_modules/` Paths** | `backend/.env`, `frontend/.env`, and `6` stale build files under `frontend/dist/` (left untouched; separate cleanup/rebuild authorization required later) |

---

## 2. Phase 2 — Seven-Commit Execution Strategy

### 2.1 Why Explicit Group-by-Group Unstage + Selective Staging Beats `git commit -- <paths>`

Do **not** rely on `git commit -m "..." -- <paths>` against the combined `220`-file staging index:

1. **`--only` Semantics Bypass Index Verification:** Passing pathspecs to `git commit -- <paths>` defaults to `--only` (`-o`), synthesizing a temporary commit index directly from `HEAD` + **working-tree contents** of those paths, while still leaving all other `220 - k` files staged in `.git/index`.
2. **No Clean Pre-Commit `git diff --cached` Inspection:** Because the remaining `220 - k` files stay in `.git/index`, you cannot run `git diff --cached --name-status` or `git diff --cached --check -- ":(exclude)*.md"` strictly for Commit `k` before executing the commit.
3. **Untracked Report Constraint:** Untracked files not yet in the index (such as `STEP1.74-INDEPENDENT-STAGED-CHANGE-AUDIT.md`) cannot be passed directly to `git commit -o` without first running `git add`.
4. **Silent Partial/Divergence Hazard:** Although Step 1.74 confirmed `0` LF-normalized mismatches between index and disk today, `--only` treats working-tree state rather than reviewed staged blobs as authoritative and risks accidental pathspec omissions or hook surprises if a future edit occurs mid-sequence.

**Approved Strategy:** **Pre-flight backup snapshot -> non-destructive mixed `git reset` unstage -> explicit per-group `git add -- <paths>` (and `git rm` for `chatzy-home.png`) -> pre-commit index verification -> `git commit` -> post-commit `HEAD` verification.**

### 2.2 Step 0 — Pre-Flight Backup & Non-Destructive Mixed Unstage (Windows PowerShell 5.1)

Before changing `.git/index`, preserve an immutable external manifest + diff snapshot outside the repository (`$env:TEMP`) and unstage **index only** using mixed `git reset` (NEVER `--hard`, NEVER `git clean`, NEVER `git checkout -- .`):

```powershell
$ErrorActionPreference = 'Stop'
$backupDir = Join-Path $env:TEMP 'chatzy-step175-precommit'
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null

# 1. Verify expected entry baseline before touching the index
git rev-parse HEAD | Set-Content (Join-Path $backupDir 'base-head.txt')
git diff --cached --name-status | Set-Content (Join-Path $backupDir 'staged-220-name-status.txt')
git ls-files --stage | Set-Content (Join-Path $backupDir 'index-stage-snapshot.txt')
git diff --cached --patch | Set-Content (Join-Path $backupDir 'staged-220-backup.patch')

$count = (Get-Content (Join-Path $backupDir 'staged-220-name-status.txt')).Count
if ($count -ne 220) { throw "Expected 220 staged files before reset, found $count" }

# 2. Mixed unstage ONLY (working tree edits, untracked files, and chatzy-home.png removal remain untouched)
git reset
if ($LASTEXITCODE -ne 0) { throw 'git reset failed' }

# 3. Confirm index is empty while all working-tree changes remain intact
if (git diff --cached --name-status) { throw 'Index is not empty after git reset' }
git status --short -uall | Measure-Object -Line
```

Expected state immediately after Step 0:
- Staged index: **`0`** files.
- Working tree: **`50 M`** (unstaged modified), **`1 D`** (`frontend/public/chatzy-home.png` deleted on disk, tracked in `HEAD`), plus **`171 ??`** (`169` original Commit `1`–`7` added files + `STEP1.74` + `STEP1.75`, assuming `STEP1.75` exists in `docs/reviews/`).

### 2.3 Handling Staged Deletion of `frontend/public/chatzy-home.png`

- Currently `HEAD` contains `frontend/public/chatzy-home.png` while the disk file is absent (`disk exists: false`).
- After Step 0 (`git reset`), Git shows ` D frontend/public/chatzy-home.png`.
- Do **not** stage this deletion in Commits `1`–`5`, because `HEAD:frontend/src/App.jsx` still references `/chatzy-home.png` until Commit `6`.
- Inside **Commit 6 (Frontend Feature Integration)**, run `git rm -- frontend/public/chatzy-home.png` right alongside `git add --` for updated `frontend/src/App.jsx` and the remaining Commit `6` paths so the asset removal and code migration land in one atomic commit.

### 2.4 Accounting for `STEP1.74` (Required) & `STEP1.75` (Explicit Decision)

- **`docs/reviews/STEP1.74-INDEPENDENT-STAGED-CHANGE-AUDIT.md` (`??`):** **Included explicitly in Commit 7** (`README and historical documentation`). This increases Commit 7 from `95` to **`96` files (`95 A`, `1 M`)** and total committed paths from `220` to **`221`**.
- **`docs/reviews/STEP1.75-FINAL-COMMIT-EXECUTION-PLAN.md` (`??`, this report):** Not part of the `220`-file index, **two clean options**:
  - **Recommended Default (if closing with zero untracked files):** Add `docs/reviews/STEP1.75-FINAL-COMMIT-EXECUTION-PLAN.md` explicitly to **Commit 7** as file #`97` (`96 A`, `1 M`, `222` total committed paths), ensuring `git status --short -uall` ends empty after Commit 7.
  - **Alternative:** Leave `STEP1.75-FINAL-COMMIT-EXECUTION-PLAN.md` untracked (or commit it in an `8th` sign-off commit alongside an execution summary) if keeping Commit 7 strictly bounded to pre-execution artifacts. **Never use wildcard globs (`git add docs/reviews/*.md`)**; list explicit paths only.

---

## 3. Phase 3 — Commit Order Validation & Adjustments

Validated against direct static import analysis across all `220` staged `.js`/`.jsx`/`.mjs` files and filesystem references (`inspect_step175.mjs`, `check_extra_175.mjs`):

| Proposed Commit # | Proposed Title | Step 1.72 Group Mapping | Verified Scope & File Count | Dependency Justification |
|---|---|---|---|---|
| **Commit 1** | Database schema and migrations | Group `1` | **`9`** (`7 A`, `2 M`, `0 D`) | Self-contained SQL schema, additive `000`/`003` migrations, and `staging-migrator*` tooling (`0` imports from Commits `2`–`7`). |
| **Commit 2** | Deployment, email and build configuration | Group `2` | **`17`** (`13 A`, `4 M`, `0 D`) | Uses Commit `1` `db:migrate:staging*` script targets from `backend/package.json`. Only forward edge is [mailer.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/mailer.js) -> [config.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/config.js) (`Commit 3`), which reads only `deliveryConfig.{devPrintOtp, resendApiKey, emailFrom}` already present on `HEAD:backend/src/config.js`. |
| **Commit 3** | Backend leaf modules | Group `3A` | **`21`** (`4 A`, `17 M`, `0 D`) | Depends on Commit `1` (`003_student_profiles.sql`) and Commit `2` (`email-config.js`); leaf unit suites (`auth-routes`, `http-errors`, `gateway-contract`, `delivery`) import `0` Commit `4` runtime files. |
| **Commit 4** | Backend runtime integration | Group `3B` | **`25`** (`17 A`, `8 M`, `0 D`) | Wires [socket.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js), [runtime.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/matchmaking/runtime.js), [server-lifecycle.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server-lifecycle.js), [server.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/server.js), all `4` backend test helpers, and `17` runtime/security/hosting/WebRTC backend suites. |
| **Commit 5** | Brand system and UI primitives | Group `4` | **`16`** (`13 A`, `3 M`, `0 D`) | Uses Commit `2` Vite/CSP settings; adds tokens, SVG brand components, and `10` UI primitives while retaining `.landing-page`, `.hero-join`, `.matchmaking-shell`, `.matchmaking-card`, `:focus-visible`, and `chatzy-home.png` for `HEAD:App.jsx` compatibility. |
| **Commit 6** | Frontend feature integration | Group `5` | **`37`** (`21 A`, `15 M`, `1 D`) | Atomically replaces [App.jsx](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/App.jsx) + deletes `frontend/public/chatzy-home.png`, adds Legal/Profile/Moderation/WebRTC modules, all `12` frontend tests, `7` E2E specs, plus UI-coupled [gate4-remediation.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/gate4-remediation.test.js) & [auth-flow.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/integration/auth-flow.test.js). |
| **Commit 7** | README and historical documentation | Group `6` + `STEP1.74` *(+ opt. `STEP1.75`)* | **`96`** (`95 A`, `1 M`) *(or `97` w/ `1.75`)* | Updates [README.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/README.md) after all referenced code/migrations/tests exist in `HEAD`, and commits immutable `docs/reviews/*` history plus [STEP1.74](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.74-INDEPENDENT-STAGED-CHANGE-AUDIT.md). |

**Order Adjustment Assessment:** The proposed sequence `1 -> 2 -> 3 -> 4 -> 5 -> 6 -> 7` is **fully valid with zero reordering required**, provided two Step 1.72 boundary rules remain enforced:
1. Keep UI-selector-coupled backend tests (`gate4-remediation.test.js` and `integration/auth-flow.test.js`) in **Commit 6**, not Commits `3` or `4`.
2. Add `docs/reviews/STEP1.74-INDEPENDENT-STAGED-CHANGE-AUDIT.md` explicitly to **Commit 7**.

---

## 4. Phase 4 — P3 and INFO Finding Disposition

| Step 1.74 ID | Observed Location & Fact | Pre-Commit Action? | Recommended Disposition & Rationale |
|---|---|---|---|
| **P3-74-01** | [\_headers#L14-L15](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/public/_headers#L14-L15) and [build-config.js#L77-L78](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/src/build-config.js#L77-L78) retain `/chatzy-home.png` `Cache-Control` rules | **No** (Defer) | Inert when asset is absent; confirmed [hosting-stage2.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/frontend/tests/hosting-stage2.test.js) does not depend on `/chatzy-home.png`. Removing now dirties Step 1.74's verified `220`-file baseline; clean up in a minor post-commit housekeeping PR. |
| **P3-74-02** | [Dockerfile#L2](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/Dockerfile#L2) comment says `engines (>=20)` above `FROM node:22-alpine` (`>=22` in [package.json#L6](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/package.json#L6)) | **No** (Defer) | Comment-only discrepancy; runtime image already uses `node:22-alpine`. Fix in a post-commit cleanup PR to avoid invalidating audited `Commit 2`/`hosting-config.test.js` hashes. |
| **P3-74-03** | [STEP1.45#L109](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.45-FULL-PRODUCT-UX-INTERACTION-AUDIT.md#L109), [#L159](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.45-FULL-PRODUCT-UX-INTERACTION-AUDIT.md#L159) (`file:///` URIs missing `/chatZy/`) + historical offsets (`STEP1.69`, `CHATZY-FINAL-COMPLETION-AUDIT.md`, `STEP1.62`, `STEP1.64`) | **No** (Keep Immutable) | Historical milestone reports are point-in-time evidentiary artifacts and must **not** be altered retroactively. |
| **P3-74-04** | [STEP1.72](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.72-README-AND-COMMIT-MANIFEST-REPORT.md) `A`/`M` count/tag typos (`matchmaking-schema.test.js` `(??)` vs `M`; Commit `2`/`3A`/`5` header counts) | **No** (No Separate Erratum File Needed) | All `220/220` file paths in `STEP1.72` are exact. Rather than editing `STEP1.72` or creating an extra erratum report, `STEP1.74` and Section 5 of this plan supply exact corrected Git status counts. |
| **INFO-74-01** | [socket.js#L103](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js#L103) outdated comment (`there is NO matching queue yet`) above active `gateway.attach` (`L105`) | **No** (Defer) | Runtime behavior unaffected; editing [socket.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js) now would invalidate Step 1.74 security review and `968/968` test snapshot. Update on next authorized backend change. |
| **INFO-74-02** | Combined `220`-file staging index & stale ignored `frontend/dist/*` | **Index Only via Step 1.75 Execution** | Resolve combined index via Section 2's explicit sequential staging plan; leave ignored `frontend/dist/*` untouched until separate cleanup/rebuild authorization. |

---

## 5. Phase 5 — Per-Commit Execution & Verification Plan

### Crucial Working-Tree vs. Isolated-Commit Testing Distinction

During sequential commits `1`–`6`, files belonging to **later commits remain modified/untracked on disk in the main working directory** (`App.jsx`, `runtime.js`, `socket.js`, etc.). Running `node --test` directly inside the main working tree after Commit `1`–`5` therefore executes against **remaining uncommitted files on disk**, not pure Commit `k` alone.

Accordingly, verification has two complementary layers:
1. **Mandatory Gate at Every Commit (`1`–`7`):** Pre-commit index checks (`git diff --cached --name-status` exact path/count match, `git diff --cached --check -- ":(exclude)*.md"`, secret/invariant check) + post-commit `HEAD` verification (`git show --name-status --stat HEAD`, `git diff --cached --name-status` empty) + scoped sanity test check, followed by the **full offline test suites (`backend npm test` `968/968`, `frontend npm test` `150/150`) and protected-invariants check** immediately after Commit `6` (and again after Commit `7`).
2. **Optional Strict Bisectability Verification (Commits `1`–`5`):** If true clean-checkout testing of intermediate commits `1`–`5` is desired without touching working-tree files, check out `<commit-sha>` into a temporary read-only `git worktree add --detach "$env:TEMP\chatzy-verify-k" <sha>`, junction `node_modules`, run the listed tests, and remove the temporary worktree.

### Reusable PowerShell Pre-Commit / Post-Commit Verification Helper

Dot-source or reuse this check function inside the same PowerShell session executing Commits `1`–`7`:

```powershell
function Invoke-CommitGroup {
  param(
    [Parameter(Mandatory)][string]$Message,
    [Parameter(Mandatory)][string[]]$StagePaths,
    [string[]]$DeletePaths = @(),
    [Parameter(Mandatory)][int]$ExpectedCount,
    [Parameter(Mandatory)][int]$ExpectedA,
    [Parameter(Mandatory)][int]$ExpectedM,
    [Parameter(Mandatory)][int]$ExpectedD,
    [switch]$AllowMarkdownLineBreakWarnings
  )
  if (git diff --cached --name-status) { throw 'Index must be empty before staging group' }

  if ($StagePaths.Count -gt 0) {
    git add -- @StagePaths
    if ($LASTEXITCODE -ne 0) { throw 'git add failed' }
  }
  if ($DeletePaths.Count -gt 0) {
    git rm -- @DeletePaths
    if ($LASTEXITCODE -ne 0) { throw 'git rm failed' }
  }

  $staged = @(git diff --cached --name-status)
  if ($staged.Count -ne $ExpectedCount) {
    throw "Expected $ExpectedCount staged files, got $($staged.Count): $($staged -join '; ')"
  }
  $a = @($staged | Where-Object { $_ -match '^A\t' }).Count
  $m = @($staged | Where-Object { $_ -match '^M\t' }).Count
  $d = @($staged | Where-Object { $_ -match '^D\t' }).Count
  if ($a -ne $ExpectedA -or $m -ne $ExpectedM -or $d -ne $ExpectedD) {
    throw "Status count mismatch: got A=$a M=$m D=$d, expected A=$ExpectedA M=$ExpectedM D=$ExpectedD"
  }

  $actualPaths = @($staged | ForEach-Object { ($_ -split "`t", 2)[1] }) | Sort-Object
  $expectedAll = @($StagePaths + $DeletePaths) | Sort-Object
  if (Compare-Object $actualPaths $expectedAll) {
    throw 'Exact staged path set mismatch against group manifest'
  }

  git diff --cached --check -- ':(exclude)*.md'
  if ($LASTEXITCODE -ne 0) { throw 'git diff --cached --check failed on non-Markdown files' }
  if (-not $AllowMarkdownLineBreakWarnings) {
    # Ensure no conflict markers or PEM key headers accidentally staged
    $bad = git diff --cached -S '-----BEGIN ' --name-only
    if ($bad) { throw "Unexpected PEM header match in: $bad" }
  }

  git commit -m $Message
  if ($LASTEXITCODE -ne 0) { throw 'git commit failed' }
  if (git diff --cached --name-status) { throw 'Index not empty immediately after commit' }
  git show --stat --oneline -1 HEAD
}
```

---

### Commit 1 — Database Schema, Incremental Migrations & Staging Migration Tooling (`9`: `7 A`, `2 M`, `0 D`)

- **Suggested Commit Message:** `feat(db): add phase0/profile migrations and guarded staging migrator`
- **Exact Paths (`9`):**
  - `M`: `backend/schema.sql`, `backend/tests/matchmaking-schema.test.js`
  - `A`: `backend/migrations/000_phase0_core.sql`, `backend/migrations/003_student_profiles.sql`, `backend/scripts/migrate-staging.js`, `backend/src/staging-migration-env.js`, `backend/src/staging-migration-sql.js`, `backend/src/staging-migrator.js`, `backend/tests/staging-migration.test.js`
- **Command:**
```powershell
$g1 = @(
  'backend/schema.sql',
  'backend/migrations/000_phase0_core.sql',
  'backend/migrations/003_student_profiles.sql',
  'backend/scripts/migrate-staging.js',
  'backend/src/staging-migration-env.js',
  'backend/src/staging-migration-sql.js',
  'backend/src/staging-migrator.js',
  'backend/tests/staging-migration.test.js',
  'backend/tests/matchmaking-schema.test.js'
)
Invoke-CommitGroup -Message 'feat(db): add phase0/profile migrations and guarded staging migrator' -StagePaths $g1 -ExpectedCount 9 -ExpectedA 7 -ExpectedM 2 -ExpectedD 0
```
- **Verification:** `Push-Location backend; try { node --test tests/staging-migration.test.js tests/matchmaking-schema.test.js; if ($LASTEXITCODE -ne 0) { throw 'Commit 1 tests failed' } } finally { Pop-Location }` (note: main-worktree run sees later files still on disk; for strict Commit 1 isolation test against temporary worktree).
- **Expected Remaining After Commit 1:** Staged: **`0`** | Remaining Unstaged/Untracked from original `220`: **`211`** (`48 M`, `1 D`, `162` original `??`) + **`1` (`STEP1.74`)** *(+ `STEP1.75`)*.
- **Dependency & Safety Check:** `0` forward imports; no `.env`/live DB access.

---

### Commit 2 — Deployment, Email & Build Configuration (`17`: `13 A`, `4 M`, `0 D`)

- **Suggested Commit Message:** `chore(deploy): harden Docker/Fly/Pages config, email guard, and cold-start helper`
- **Exact Paths (`17`):**
  - `M`: `backend/package.json`, `backend/package-lock.json`, `backend/src/mailer.js`, `frontend/vite.config.js`
  - `A`: `.github/workflows/deploy-backend-single.yml`, `backend/.dockerignore`, `backend/Dockerfile`, `backend/fly.toml`, `backend/scripts/deploy-fly-single.mjs`, `backend/src/email-config.js`, `backend/tests/deploy-fly-single.test.js`, `backend/tests/helpers/fly-lock-worker.js`, `frontend/public/_headers`, `frontend/src/build-config.js`, `frontend/src/cold-start.js`, `frontend/src/prod-origin.js`, `frontend/wrangler.toml`
- **Command:**
```powershell
$g2 = @(
  '.github/workflows/deploy-backend-single.yml',
  'backend/.dockerignore',
  'backend/Dockerfile',
  'backend/fly.toml',
  'backend/package.json',
  'backend/package-lock.json',
  'backend/scripts/deploy-fly-single.mjs',
  'backend/src/email-config.js',
  'backend/src/mailer.js',
  'backend/tests/deploy-fly-single.test.js',
  'backend/tests/helpers/fly-lock-worker.js',
  'frontend/public/_headers',
  'frontend/src/build-config.js',
  'frontend/src/cold-start.js',
  'frontend/src/prod-origin.js',
  'frontend/vite.config.js',
  'frontend/wrangler.toml'
)
Invoke-CommitGroup -Message 'chore(deploy): harden Docker/Fly/Pages config, email guard, and cold-start helper' -StagePaths $g2 -ExpectedCount 17 -ExpectedA 13 -ExpectedM 4 -ExpectedD 0
```
- **Verification:** `Push-Location backend; try { node --test tests/deploy-fly-single.test.js; if ($LASTEXITCODE -ne 0) { throw 'deploy-fly-single failed' } } finally { Pop-Location }; node -e "Promise.all([import('./frontend/src/build-config.js'), import('./frontend/src/cold-start.js'), import('./backend/src/email-config.js')]).then(() => console.log('OK'))"`.
- **Expected Remaining After Commit 2:** Staged: **`0`** | Remaining Unstaged/Untracked from original `220`: **`194`** (`44 M`, `1 D`, `149` original `??`) + **`1` (`STEP1.74`)** *(+ `STEP1.75`)*.
- **Dependency & Safety Check:** Commit `1` present; Node `>=22` aligned; `mailer.js` reads `HEAD`-compatible `deliveryConfig` keys; `EMAIL_REQUIRED` defaults to `false`.

---

### Commit 3 — Backend Leaf Modules (`21`: `4 A`, `17 M`, `0 D`)

- **Suggested Commit Message:** `feat(api): harden auth/OTP/HTTP/session security and add profile, signaling & retention modules`
- **Exact Paths (`21`):**
  - `M`: `backend/src/auth-database.js`, `backend/src/auth-routes.js`, `backend/src/auth-utils.js`, `backend/src/config.js`, `backend/src/http-errors.js`, `backend/src/matchmaking/events.js`, `backend/src/matchmaking/gateway-contract.js`, `backend/src/matchmaking/gateway-policy.js`, `backend/src/matchmaking/repository.js`, `backend/src/matchmaking/rooms.js`, `backend/src/safety/routes.js`, `backend/src/session-runtime.js`, `backend/src/session.js`, `backend/tests/auth-routes.test.js`, `backend/tests/delivery.test.js`, `backend/tests/gateway-contract.test.js`, `backend/tests/http-errors.test.js`
  - `A`: `backend/src/matchmaking/call-signaling.js`, `backend/src/matchmaking/retention-worker.js`, `backend/src/profile-routes.js`, `backend/src/profile-service.js`
- **Command:**
```powershell
$g3 = @(
  'backend/src/auth-database.js',
  'backend/src/auth-routes.js',
  'backend/src/auth-utils.js',
  'backend/src/config.js',
  'backend/src/http-errors.js',
  'backend/src/matchmaking/call-signaling.js',
  'backend/src/matchmaking/events.js',
  'backend/src/matchmaking/gateway-contract.js',
  'backend/src/matchmaking/gateway-policy.js',
  'backend/src/matchmaking/repository.js',
  'backend/src/matchmaking/retention-worker.js',
  'backend/src/matchmaking/rooms.js',
  'backend/src/profile-routes.js',
  'backend/src/profile-service.js',
  'backend/src/safety/routes.js',
  'backend/src/session-runtime.js',
  'backend/src/session.js',
  'backend/tests/auth-routes.test.js',
  'backend/tests/delivery.test.js',
  'backend/tests/gateway-contract.test.js',
  'backend/tests/http-errors.test.js'
)
Invoke-CommitGroup -Message 'feat(api): harden auth/OTP/HTTP/session security and add profile, signaling & retention modules' -StagePaths $g3 -ExpectedCount 21 -ExpectedA 4 -ExpectedM 17 -ExpectedD 0
```
- **Verification:** `Push-Location backend; try { node --test tests/auth-routes.test.js tests/http-errors.test.js tests/gateway-contract.test.js tests/delivery.test.js; if ($LASTEXITCODE -ne 0) { throw 'Commit 3 leaf tests failed' } } finally { Pop-Location }`.
- **Expected Remaining After Commit 3:** Staged: **`0`** | Remaining Unstaged/Untracked from original `220`: **`173`** (`27 M`, `1 D`, `145` original `??`) + **`1` (`STEP1.74`)** *(+ `STEP1.75`)*.
- **Dependency & Safety Check:** Commits `1`–`2` present; leaf tests do not import `Commit 4` (`runtime.js`, `socket.js`, `server.js`, `server-lifecycle.js`); protected DB pool limit (`8`) & deadlines (`3s`/`5s`/`8s`) unchanged.

---

### Commit 4 — Backend Runtime Integration (`25`: `17 A`, `8 M`, `0 D`)

- **Suggested Commit Message:** `feat(runtime): wire socket Origin guards, Phase 0 admission runtime, lifecycle & security/WebRTC tests`
- **Exact Paths (`25`):**
  - `M`: `backend/src/matchmaking/runtime.js`, `backend/src/server.js`, `backend/src/socket.js`, `backend/tests/helpers/disabled-startup.js`, `backend/tests/helpers/gateway-database.js`, `backend/tests/helpers/integrated-runtime.js`, `backend/tests/helpers/matchmaking-live.js`, `backend/tests/runtime-composition.test.js`
  - `A`: `backend/src/server-lifecycle.js`, `backend/tests/gateway-calls.test.js`, `backend/tests/gateway-chat.test.js`, `backend/tests/hosting-config.test.js`, `backend/tests/phase0-database-admission.test.js`, `backend/tests/phase0-local-remediation.test.js`, `backend/tests/profile-routes.test.js`, `backend/tests/retention-worker.test.js`, `backend/tests/safety-admin-moderation.test.js`, `backend/tests/step151-security-remediation.test.js`, `backend/tests/step152-adversarial-security-audit.test.js`, `backend/tests/step153-security-remediation.test.js`, `backend/tests/step155-auth-remediation.test.js`, `backend/tests/step157-security-remediation.test.js`, `backend/tests/step18-server-wiring.test.js`, `backend/tests/webrtc-concurrency.test.js`, `backend/tests/webrtc-privacy-resource.test.js`
- **Command:**
```powershell
$g4 = @(
  'backend/src/matchmaking/runtime.js',
  'backend/src/server-lifecycle.js',
  'backend/src/server.js',
  'backend/src/socket.js',
  'backend/tests/gateway-calls.test.js',
  'backend/tests/gateway-chat.test.js',
  'backend/tests/helpers/disabled-startup.js',
  'backend/tests/helpers/gateway-database.js',
  'backend/tests/helpers/integrated-runtime.js',
  'backend/tests/helpers/matchmaking-live.js',
  'backend/tests/hosting-config.test.js',
  'backend/tests/phase0-database-admission.test.js',
  'backend/tests/phase0-local-remediation.test.js',
  'backend/tests/profile-routes.test.js',
  'backend/tests/retention-worker.test.js',
  'backend/tests/runtime-composition.test.js',
  'backend/tests/safety-admin-moderation.test.js',
  'backend/tests/step151-security-remediation.test.js',
  'backend/tests/step152-adversarial-security-audit.test.js',
  'backend/tests/step153-security-remediation.test.js',
  'backend/tests/step155-auth-remediation.test.js',
  'backend/tests/step157-security-remediation.test.js',
  'backend/tests/step18-server-wiring.test.js',
  'backend/tests/webrtc-concurrency.test.js',
  'backend/tests/webrtc-privacy-resource.test.js'
)
Invoke-CommitGroup -Message 'feat(runtime): wire socket Origin guards, Phase 0 admission runtime, lifecycle & security/WebRTC tests' -StagePaths $g4 -ExpectedCount 25 -ExpectedA 17 -ExpectedM 8 -ExpectedD 0
```
- **Verification:** Run all Commit `1`–`4` backend offline suites (every test in `backend/tests/*.test.js` EXCEPT `gate4-remediation.test.js`, which stays deferred to Commit `6` with `App.jsx`).
- **Expected Remaining After Commit 4:** Staged: **`0`** | Remaining Unstaged/Untracked from original `220`: **`148`** (`19 M`, `1 D`, `128` original `??`) + **`1` (`STEP1.74`)** *(+ `STEP1.75`)*.
- **Dependency & Safety Check:** `MATCHMAKING_ENABLED=false` disabled runtime passes `DatabaseAdmission`, returns `retention: null`, omits `/api/admin/safety` (`404`).

---

### Commit 5 — Brand System & UI Primitives (`16`: `13 A`, `3 M`, `0 D`)

- **Suggested Commit Message:** `feat(ui): introduce Obsidian Scholar tokens, brand SVG identity, and accessible primitives`
- **Exact Paths (`16`):**
  - `M`: `frontend/index.html`, `frontend/public/chatzy-symbol.svg`, `frontend/src/styles.css`
  - `A`: `frontend/src/components/brand/ChatZyBrand.jsx`, `frontend/src/components/brand/HeroBrandPreview.jsx`, `frontend/src/components/ui/Alert.jsx`, `frontend/src/components/ui/Badge.jsx`, `frontend/src/components/ui/Button.jsx`, `frontend/src/components/ui/Card.jsx`, `frontend/src/components/ui/EmptyState.jsx`, `frontend/src/components/ui/Input.jsx`, `frontend/src/components/ui/LoadingState.jsx`, `frontend/src/components/ui/Modal.jsx`, `frontend/src/components/ui/Tabs.jsx`, `frontend/src/components/ui/index.js`, `frontend/src/styles/breakpoints.js`
- **Command:**
```powershell
$g5 = @(
  'frontend/index.html',
  'frontend/public/chatzy-symbol.svg',
  'frontend/src/components/brand/ChatZyBrand.jsx',
  'frontend/src/components/brand/HeroBrandPreview.jsx',
  'frontend/src/components/ui/Alert.jsx',
  'frontend/src/components/ui/Badge.jsx',
  'frontend/src/components/ui/Button.jsx',
  'frontend/src/components/ui/Card.jsx',
  'frontend/src/components/ui/EmptyState.jsx',
  'frontend/src/components/ui/Input.jsx',
  'frontend/src/components/ui/LoadingState.jsx',
  'frontend/src/components/ui/Modal.jsx',
  'frontend/src/components/ui/Tabs.jsx',
  'frontend/src/components/ui/index.js',
  'frontend/src/styles.css',
  'frontend/src/styles/breakpoints.js'
)
Invoke-CommitGroup -Message 'feat(ui): introduce Obsidian Scholar tokens, brand SVG identity, and accessible primitives' -StagePaths $g5 -ExpectedCount 16 -ExpectedA 13 -ExpectedM 3 -ExpectedD 0
```
- **Verification:** `node -e "Promise.all([import('./frontend/src/styles/breakpoints.js'), import('./frontend/src/components/ui/index.js')]).then(() => console.log('UI_EXPORTS_OK'))"`. Note: `frontend/public/chatzy-home.png` deletion stays deferred until Commit `6`.
- **Expected Remaining After Commit 5:** Staged: **`0`** | Remaining Unstaged/Untracked from original `220`: **`132`** (`16 M`, `1 D`, `115` original `??`) + **`1` (`STEP1.74`)** *(+ `STEP1.75`)*.

---

### Commit 6 — Frontend Feature Integration, Atomic Asset Removal & Coupled Suites (`37`: `21 A`, `15 M`, `1 D`)

- **Suggested Commit Message:** `feat(web): integrate profiles, moderation, WebRTC calling, legal views & frontend/integration suites`
- **Exact Paths (`37`):**
  - `D`: `frontend/public/chatzy-home.png` (via `git rm --`)
  - `M`: `backend/tests/gate4-remediation.test.js`, `backend/tests/integration/auth-flow.test.js`, `frontend/e2e/01-phase0-and-auth.spec.js`, `frontend/e2e/02-matchmaking.spec.js`, `frontend/e2e/06-concurrent-cleanup.spec.js`, `frontend/src/App.jsx`, `frontend/src/matchmaking/MatchmakingPanel.jsx`, `frontend/src/matchmaking/SafetyActions.jsx`, `frontend/src/matchmaking/controller.js`, `frontend/src/matchmaking/protocol.js`, `frontend/src/matchmaking/state.js`, `frontend/src/matchmaking/useMatchmaking.js`, `frontend/tests/matchmaking-safety.test.js`, `frontend/tests/matchmaking-state.test.js`, `frontend/tests/matchmaking-ui.test.js`
  - `A`: `frontend/e2e/07-webrtc-calling.spec.js`, `frontend/e2e/08-webrtc-cross-browser.spec.js`, `frontend/e2e/09-student-journeys.spec.js`, `frontend/e2e/10-legal-safety-pages.spec.js`, `frontend/src/legal/LegalSafetyPages.jsx`, `frontend/src/matchmaking/CallPanel.jsx`, `frontend/src/matchmaking/call-protocol.js`, `frontend/src/matchmaking/webrtc-call.js`, `frontend/src/profile/ProfileDiscoveryPanel.jsx`, `frontend/src/profile/profile-api.js`, `frontend/src/safety/AdminModerationPanel.jsx`, `frontend/src/safety/admin-api.js`, `frontend/tests/admin-moderation.test.js`, `frontend/tests/brand-typography.test.js`, `frontend/tests/cold-start-recovery.test.js`, `frontend/tests/hosting-stage2.test.js`, `frontend/tests/legal-safety-pages.test.js`, `frontend/tests/matchmaking-chat.test.js`, `frontend/tests/profile-discovery.test.js`, `frontend/tests/ui-primitives.test.js`, `frontend/tests/webrtc-call.test.js`
- **Command:**
```powershell
$g6Stage = @(
  'backend/tests/gate4-remediation.test.js',
  'backend/tests/integration/auth-flow.test.js',
  'frontend/e2e/01-phase0-and-auth.spec.js',
  'frontend/e2e/02-matchmaking.spec.js',
  'frontend/e2e/06-concurrent-cleanup.spec.js',
  'frontend/e2e/07-webrtc-calling.spec.js',
  'frontend/e2e/08-webrtc-cross-browser.spec.js',
  'frontend/e2e/09-student-journeys.spec.js',
  'frontend/e2e/10-legal-safety-pages.spec.js',
  'frontend/src/App.jsx',
  'frontend/src/legal/LegalSafetyPages.jsx',
  'frontend/src/matchmaking/CallPanel.jsx',
  'frontend/src/matchmaking/MatchmakingPanel.jsx',
  'frontend/src/matchmaking/SafetyActions.jsx',
  'frontend/src/matchmaking/call-protocol.js',
  'frontend/src/matchmaking/controller.js',
  'frontend/src/matchmaking/protocol.js',
  'frontend/src/matchmaking/state.js',
  'frontend/src/matchmaking/useMatchmaking.js',
  'frontend/src/matchmaking/webrtc-call.js',
  'frontend/src/profile/ProfileDiscoveryPanel.jsx',
  'frontend/src/profile/profile-api.js',
  'frontend/src/safety/AdminModerationPanel.jsx',
  'frontend/src/safety/admin-api.js',
  'frontend/tests/admin-moderation.test.js',
  'frontend/tests/brand-typography.test.js',
  'frontend/tests/cold-start-recovery.test.js',
  'frontend/tests/hosting-stage2.test.js',
  'frontend/tests/legal-safety-pages.test.js',
  'frontend/tests/matchmaking-chat.test.js',
  'frontend/tests/matchmaking-safety.test.js',
  'frontend/tests/matchmaking-state.test.js',
  'frontend/tests/matchmaking-ui.test.js',
  'frontend/tests/profile-discovery.test.js',
  'frontend/tests/ui-primitives.test.js',
  'frontend/tests/webrtc-call.test.js'
)
$g6Delete = @('frontend/public/chatzy-home.png')
Invoke-CommitGroup -Message 'feat(web): integrate profiles, moderation, WebRTC calling, legal views & frontend/integration suites' -StagePaths $g6Stage -DeletePaths $g6Delete -ExpectedCount 37 -ExpectedA 21 -ExpectedM 15 -ExpectedD 1
```
- **Mandatory Full Offline Test Gate Immediately After Commit 6:**
  - `Push-Location backend; try { npm.cmd test; if ($LASTEXITCODE -ne 0) { throw 'Backend suite failed' } } finally { Pop-Location }` (expected **`968/968` passed**, `0` failed, `0` skipped)
  - `Push-Location frontend; try { npm.cmd test; if ($LASTEXITCODE -ne 0) { throw 'Frontend suite failed' } } finally { Pop-Location }` (expected **`150/150` passed**, `0` failed, `0` skipped — note `hosting-stage2.test.js` builds strictly into `os.tmpdir()` and leaves ignored `frontend/dist/*` untouched)
  - Verify `CHATZY_DISABLE_DOTENV=1` invariants (`MATCHMAKING_ENABLED=false`, pool `8`, `3s`/`5s`/`8s` deadlines, `2/250ms` normal & `1/1000ms` critical lanes, `runtime.retention === null`).
- **Expected Remaining After Commit 6:** Staged: **`0`** | Remaining Unstaged/Untracked: **`1 M` (`README.md`)** + **`95` original `??` (`docs/reviews/CHATZY-FINAL-COMPLETION-AUDIT.md` + `STEP1.8`..`STEP1.72`)** + **`STEP1.74` (`??`)** *(+ `STEP1.75` `??`)*.

---

### Commit 7 — README & Historical Documentation (`96` incl. `STEP1.74`: `95 A`, `1 M`, `0 D`; or `97` w/ `STEP1.75`)

- **Suggested Commit Message:** `docs: update README and archive step 1.8-1.74 security, UX & repository audit reports` *(append `1.75` if including `STEP1.75`)*
- **Exact Paths (`96` base + optional `STEP1.75`):**
  - `M`: `README.md`
  - `A`: `docs/reviews/CHATZY-FINAL-COMPLETION-AUDIT.md`, all `93` reports from `STEP1.8-INDEPENDENT-AUDIT-REPORT.md` through `STEP1.72-README-AND-COMMIT-MANIFEST-REPORT.md` listed in Step 1.72 Group 6, **plus** `docs/reviews/STEP1.74-INDEPENDENT-STAGED-CHANGE-AUDIT.md` *(and `docs/reviews/STEP1.75-FINAL-COMMIT-EXECUTION-PLAN.md` if closing with a clean `0`-untracked tree)*
- **Command (explicit paths, zero globs):**
```powershell
$g7 = @(
  'README.md',
  'docs/reviews/CHATZY-FINAL-COMPLETION-AUDIT.md',
  'docs/reviews/STEP1.8-INDEPENDENT-AUDIT-REPORT.md',
  'docs/reviews/STEP1.8-SERVER-WIRING-IMPLEMENTATION-REPORT.md',
  'docs/reviews/STEP1.9-EMAIL-READINESS-REPORT.md',
  'docs/reviews/STEP1.10-STAGING-INFRASTRUCTURE-READINESS-REPORT.md',
  'docs/reviews/STEP1.11-DATABASE-MIGRATION-TOOLING-REPORT.md',
  'docs/reviews/STEP1.12-DOCKER-HOSTING-READINESS-REPORT.md',
  'docs/reviews/STEP1.13-INDEPENDENT-DEPLOYMENT-AUDIT-REPORT.md',
  'docs/reviews/STEP1.14-DEPLOYMENT-SAFETY-REMEDIATION-PLAN.md',
  'docs/reviews/STEP1.15-STAGES1-2-IMPLEMENTATION-REPORT.md',
  'docs/reviews/STEP1.16-INDEPENDENT-STAGES1-2-AUDIT-REPORT.md',
  'docs/reviews/STEP1.17-DOCKER-HARDENING-IMPLEMENTATION-REPORT.md',
  'docs/reviews/STEP1.18-INDEPENDENT-DOCKER-AUDIT-REPORT.md',
  'docs/reviews/STEP1.19-FLY-SINGLE-INSTANCE-IMPLEMENTATION-REPORT.md',
  'docs/reviews/STEP1.20-INDEPENDENT-FLY-DEPLOYMENT-AUDIT-REPORT.md',
  'docs/reviews/STEP1.20A-FLY-DEPLOYMENT-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.20B-INDEPENDENT-REMEDIATION-AUDIT-REPORT.md',
  'docs/reviews/STEP1.20C-LOCK-AND-CONFIG-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.20D-INDEPENDENT-LOCK-AUDIT-REPORT.md',
  'docs/reviews/STEP1.20E-LOCK-RECOVERY-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.20F-INDEPENDENT-LOCK-AUDIT-REPORT.md',
  'docs/reviews/STEP1.21-STAGING-INFRASTRUCTURE-READINESS-REPORT.md',
  'docs/reviews/STEP1.22-DOCKER-FLY-VALIDATION-REPORT.md',
  'docs/reviews/STEP1.22B-FLY-PROVIDER-READINESS-REPORT.md',
  'docs/reviews/STEP1.22C-FLY-READINESS-AUDIT-REPORT.md',
  'docs/reviews/STEP1.22C1-FLY-DEPLOYMENT-SAFETY-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.23B-RENDER-FREE-TIER-COMPATIBILITY-REPORT.md',
  'docs/reviews/STEP1.23C-RENDER-PHASE0-REMEDIATION-PLAN.md',
  'docs/reviews/STEP1.23D-RENDER-PHASE0-APPLICATION-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.23E-COLD-START-INDEPENDENT-AUDIT-REPORT.md',
  'docs/reviews/STEP1.23F-INDEPENDENT-PHASE0-READINESS-AUDIT.md',
  'docs/reviews/STEP1.23G-ZERO-COST-PHASE0-FEASIBILITY-REPORT.md',
  'docs/reviews/STEP1.23G1-FREE-DOMAIN-FEASIBILITY-REPORT.md',
  'docs/reviews/STEP1.23G2-DOMAIN-EMAIL-ARCHITECTURE-PLAN.md',
  'docs/reviews/STEP1.23H-INDEPENDENT-DOMAIN-SECURITY-AUDIT.md',
  'docs/reviews/STEP1.23I-PHASE0-BLOCKER-CLOSURE-PLAN.md',
  'docs/reviews/STEP1.23J-PHASE-A-LOCAL-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.23K-INDEPENDENT-PHASE-A-AUDIT.md',
  'docs/reviews/STEP1.23L-FINAL-LOCAL-READINESS-AUDIT.md',
  'docs/reviews/STEP1.23M-INDEPENDENT-LOCAL-READINESS-AUDIT.md',
  'docs/reviews/STEP1.23N-RUNTIME-COMPATIBILITY-AND-PHASE-A-EXIT-REVIEW.md',
  'docs/reviews/STEP1.23O-NODE-ENGINE-DECLARATION-REPORT.md',
  'docs/reviews/STEP1.23P-INDEPENDENT-PHASE-A-FINAL-INTEGRITY-AUDIT.md',
  'docs/reviews/STEP1.23Q-NO-COST-STAGING-FEASIBILITY-REASSESSMENT.md',
  'docs/reviews/STEP1.24-PRODUCT-DEVELOPMENT-BASELINE.md',
  'docs/reviews/STEP1.25-STUDENT-PROFILE-DISCOVERY-IMPLEMENTATION.md',
  'docs/reviews/STEP1.26-ADMIN-MODERATION-UI-IMPLEMENTATION.md',
  'docs/reviews/STEP1.27-WEBRTC-AUDIO-VIDEO-IMPLEMENTATION.md',
  'docs/reviews/STEP1.28-INDEPENDENT-WEBRTC-SECURITY-RELIABILITY-AUDIT.md',
  'docs/reviews/STEP1.29-TWO-BROWSER-WEBRTC-SMOKE-TEST.md',
  'docs/reviews/STEP1.30-REAL-DEVICE-CROSS-NETWORK-READINESS.md',
  'docs/reviews/STEP1.31-WEBRTC-SIGNALING-RATE-LIMIT-RELIABILITY-AUDIT.md',
  'docs/reviews/STEP1.32-INDEPENDENT-WEBRTC-RATE-LIMIT-SECURITY-AUDIT.md',
  'docs/reviews/STEP1.33-INDEPENDENT-WEBRTC-LIFECYCLE-CONCURRENCY-AUDIT.md',
  'docs/reviews/STEP1.34-INDEPENDENT-WEBRTC-PRIVACY-RESOURCE-AUDIT.md',
  'docs/reviews/STEP1.35-WEBRTC-PRODUCTION-READINESS-GATE.md',
  'docs/reviews/STEP1.36-CORE-PRODUCT-EXPERIENCE-AUDIT.md',
  'docs/reviews/STEP1.37-P0-FRONTEND-UX-REMEDIATION.md',
  'docs/reviews/STEP1.38-STUDENT-DISCOVERY-PRIVACY-BACKEND-AUDIT.md',
  'docs/reviews/STEP1.39-END-TO-END-STUDENT-JOURNEY-AUDIT.md',
  'docs/reviews/STEP1.40-PREMIUM-PRODUCT-DESIGN-BLUEPRINT.md',
  'docs/reviews/STEP1.41-BRAND-IDENTITY-TYPOGRAPHY-IMPLEMENTATION.md',
  'docs/reviews/STEP1.41-FINAL-VERIFICATION.md',
  'docs/reviews/STEP1.42-DESIGN-TOKENS-COMPONENT-FOUNDATION.md',
  'docs/reviews/STEP1.43-FULL-APPLICATION-UI-CONSISTENCY-AUDIT.md',
  'docs/reviews/STEP1.44-UI-ACCESSIBILITY-RESPONSIVE-REMEDIATION.md',
  'docs/reviews/STEP1.45-FULL-PRODUCT-UX-INTERACTION-AUDIT.md',
  'docs/reviews/STEP1.46-PRODUCT-UX-INTERACTION-REMEDIATION.md',
  'docs/reviews/STEP1.47-FULL-REGRESSION-INTEGRATION-AUDIT.md',
  'docs/reviews/STEP1.48-REGRESSION-REMEDIATION.md',
  'docs/reviews/STEP1.49-FINAL-UI-POLISH-REPORT.md',
  'docs/reviews/STEP1.50-CONSOLIDATED-PRODUCT-SECURITY-AUDIT.md',
  'docs/reviews/STEP1.51-SECURITY-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.52-INDEPENDENT-SECURITY-REGRESSION-AUDIT.md',
  'docs/reviews/STEP1.53-TARGETED-SECURITY-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.54-INDEPENDENT-AUTHENTICATION-SECURITY-AUDIT.md',
  'docs/reviews/STEP1.55-AUTHENTICATION-EDGE-CASE-REMEDIATION.md',
  'docs/reviews/STEP1.56-INDEPENDENT-AUTHENTICATION-REGRESSION-AUDIT.md',
  'docs/reviews/STEP1.57-TARGETED-SECURITY-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.58-INDEPENDENT-HTTP-OTP-SECURITY-AUDIT.md',
  'docs/reviews/STEP1.59-CONSOLIDATED-SECURITY-CLOSURE-AUDIT.md',
  'docs/reviews/STEP1.60-LOCAL-PRELAUNCH-COMPLETENESS-REPORT.md',
  'docs/reviews/STEP1.61-INDEPENDENT-RETENTION-LEGAL-SAFETY-AUDIT.md',
  'docs/reviews/STEP1.62-TARGETED-AUDIT-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.63-PHASE0-ARCHITECTURE-GOVERNANCE-REVIEW.md',
  'docs/reviews/STEP1.64-PHASE0-DATABASE-ADMISSION-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.65-INDEPENDENT-PHASE0-ADMISSION-SECURITY-AUDIT.md',
  'docs/reviews/STEP1.66-TARGETED-STEP65-AUDIT-REMEDIATION-REPORT.md',
  'docs/reviews/STEP1.67-INDEPENDENT-STEP66-REMEDIATION-VERIFICATION-AUDIT.md',
  'docs/reviews/STEP1.68-CONSOLIDATED-LOCAL-PRELAUNCH-AUDIT.md',
  'docs/reviews/STEP1.69-REPOSITORY-FINALIZATION-PREPARATION-REPORT.md',
  'docs/reviews/STEP1.70-OBSOLETE-PATCH-VERIFICATION-REPORT.md',
  'docs/reviews/STEP1.71-REPOSITORY-CLEANUP-AND-COMMIT-RECONCILIATION-REPORT.md',
  'docs/reviews/STEP1.72-README-AND-COMMIT-MANIFEST-REPORT.md',
  'docs/reviews/STEP1.74-INDEPENDENT-STAGED-CHANGE-AUDIT.md'
)
# Optional if closing with 0 untracked files: add 'docs/reviews/STEP1.75-FINAL-COMMIT-EXECUTION-PLAN.md' and change counts to 97 / 96 A
Invoke-CommitGroup -Message 'docs: update README and archive step 1.8-1.74 security, UX & repository audit reports' -StagePaths $g7 -ExpectedCount 96 -ExpectedA 95 -ExpectedM 1 -ExpectedD 0 -AllowMarkdownLineBreakWarnings
```
- **Final Verification After Commit 7:**
  - `git status --short -uall` -> **`0` unstaged/staged changes** (`?? docs/reviews/STEP1.75-FINAL-COMMIT-EXECUTION-PLAN.md` only if omitted, or completely empty if included).
  - `git log --oneline -8` -> base `75a8086` + `7` sequential commits.
  - Diff parity vs backup: `git diff --name-status 75a80864e7914ac93f26b0d2ddf56820e8cf586c HEAD` contains exact `221` (or `222`) paths matching `$backupDir\staged-220-name-status.txt` + `STEP1.74` *(+ `STEP1.75`)* with zero unintended modifications.
  - Verify [README.md](file:///c:/Users/Ritesh%20PASWAN/chatZy/README.md) links (`7/7` valid) and no accidental `.env`/artifact additions in `git status --ignored`.

---

## 6. Phase 6 — Non-Destructive Recovery Playbook

> [!CAUTION]
> Never run destructive recovery commands (`git reset --hard`, `git clean -fdx`, `git checkout -- .`, or `git push --force`) automatically or without explicit user authorization. Every procedure below preserves uncommitted working-tree data.

| Failure Scenario | Safe Non-Destructive Response |
|---|---|
| **1. Staging command includes an unexpected path** | **Before committing:** Remove only that path from the staging index using `git reset -- <unexpected-path>` (or `git restore --staged -- <unexpected-path>`). Working-tree edits on disk remain untouched. If already committed locally (`HEAD`), stop and seek authorization for non-destructive `git reset --soft HEAD~1` -> drop the unintended path -> re-commit. |
| **2. `git commit` command fails** | Do **not** retry with `--no-verify` or reset the worktree. Inspect `git status --short -uall` and `git diff --cached --name-status`. Common causes on Windows: stale `.git/index.lock` from an interrupted tool, missing parent commit (`Invoke-CommitGroup` throws before `git commit`), or CRLF/LF warning treated as error (`core.autocrlf=true`). Clear only verified dead locks or fix the invocation condition after reporting the exact error. |
| **3. Tests fail after a commit** | Inspect `git show --stat HEAD` and determine whether the failure came from (a) running a partial-commit test directly in a working tree that still holds later uncommitted edits, or (b) a genuine missing dependency inside `HEAD`. Verify (a) cleanly in a temporary detached `git worktree`; if (b), keep working tree intact and escalate for explicit authorization (`git reset --soft HEAD~1` + manifest update) rather than force-rewriting without consent. |
| **4. Later commit depends on an earlier uncommitted change** | Halt the sequence immediately without committing the partial later group. Compare the failing import/path against [STEP1.75 Section 3](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.75-FINAL-COMMIT-EXECUTION-PLAN.md) and `$backupDir\staged-220-name-status.txt`, record which file created the forward dependency, and request authorization to unstage (`git reset`) the active group cleanly and place the dependency in the appropriate commit. |
| **5. Git reports unexpected index or working-tree state** | Stop immediately before any further Git command. Run `git status --short --ignored -uall`, `git diff --cached --name-status`, and `git diff --name-only`, compare them against `$backupDir\staged-220-name-status.txt` and `head`, preserve any unexpected files untouched (including `frontend/dist/*` and `.env`), and report the discrepancy to the user before taking corrective action. |

---

## 7. Preserved Restrictions & Verdict

- Zero commits, staging/unstaging actions, pushes, file edits, deletions, `.env` inspections, or `frontend/dist` cleanups were performed.
- All `7` commit groups (`220` original staged files + required [STEP1.74](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.74-INDEPENDENT-STAGED-CHANGE-AUDIT.md) = `221`, or `222` with optional [STEP1.75](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/STEP1.75-FINAL-COMMIT-EXECUTION-PLAN.md)) have explicit PowerShell execution commands, exact status counts, verification checks, and non-destructive recovery procedures.

**Final Verdict:** **`STEP1.75_COMMIT_PLAN_VERIFIED`**
