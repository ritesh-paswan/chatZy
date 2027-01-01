# chatZy — Campus Student Platform (`MATCHMAKING_ENABLED=false` Default)

chatZy is a college-email-verified student platform designed strictly for **ephemeral 1:1 random conversations** alongside opt-in campus student profiles. By default, live matchmaking remains paused (`MATCHMAKING_ENABLED=false`) while authentication, profiles, and local safety/readiness controls are active:

**Active by default (`MATCHMAKING_ENABLED=false`):**
- Exact college-email domain allowlisting (configured server-side)
- Six-digit email OTPs (`register` and anti-enumeration `signin` modes), HMAC-hashed in TiDB/MySQL and valid for 10 minutes
- 60-second OTP resend cooldown and up to 3 sends per 15 minutes in persistent `verification_otps` rows; successful verification consumes the OTP row (resets counters), while failed `signin` attempts use non-verifiable sentinel hashes
- Maximum 5 invalid OTP attempts per code; additional IP-based limits
- Server-signed JWT in an `HttpOnly` session cookie (7 days), backed by revocable `auth_sessions` records and Option B `DatabaseAdmission` concurrency isolation
- Campus student profiles, privacy scopes (`hidden` / `same_college` / `all_colleges`), and read-only campus discovery (`/api/profile*`, additive `003_student_profiles.sql` migration)
- `/api/health`, zero-DB `/api/ready`, `#legal/*` Legal & Safety views (`Privacy Policy`, `Terms`, `Guidelines`, `18+ Notice`, `Grievance`), and authenticated Socket.IO handshake

**Implemented behind the server feature gate (`MATCHMAKING_ENABLED=true`, disabled by default):**
- Single-instance process-local 1:1 random matchmaking queue (`match:*` events)
- Ephemeral 1:1 text chat (`chat:send` / `chat:message`) stored strictly in volatile server/browser memory and cleared on match exit, skip, disconnect, or sign-out
- 1:1 WebRTC audio and video calling signaling (`call:*` events) using **public STUN only (`stun:stun.l.google.com:19302`) — no TURN server is provisioned**
- In-match blocking/reporting (`safety:block` / `safety:report`), `#moderation` admin queue (`/api/admin/safety/*`), and bounded background retention cleanup (`retention-worker.js`)

**Permanent product boundaries & deferred external prerequisites:**
- chatZy provides random 1:1 conversations only: **no** persistent DMs, conversation history/transcripts, previous-partner directories, friend graphs, or appearance-based gender filtering.
- Real institutional OTP delivery via Resend, TURN relay provisioning, cloud hosting/TiDB staging deployment, custom same-site HTTPS domains, verified operator legal contact details, and live moderation operations remain **externally blocked/deferred**. This repository is **not** production-deployed or production-ready.

## 1. Requirements

- Node.js 22 or newer (`backend/package.json` `engines.node >=22`; container image uses `node:22-alpine`)
- TiDB Cloud or a local MySQL instance
- An email sending service (Resend; real external OTP delivery remains deferred to its activation milestone)

## 2. Database setup

Create the dedicated database `chatzy` and set `DB_NAME=chatzy`. Execute [`backend/schema.sql`](backend/schema.sql) inside that database once using the TiDB SQL Editor or MySQL client.

Existing `chatzy` installations apply tracked incremental migrations from [`backend/migrations/`](backend/migrations/) (`000_phase0_core.sql`, [`001_auth_sessions.sql`](backend/migrations/001_auth_sessions.sql), [`002_matchmaking_safety.sql`](backend/migrations/002_matchmaking_safety.sql), and [`003_student_profiles.sql`](backend/migrations/003_student_profiles.sql)):

```powershell
Set-Location backend
npm.cmd run db:migrate:sessions        # Phase 0 session migration helper (auth_sessions only)
npm.cmd run db:migrate:staging:dry-run # Non-disposable staging preflight (000..003, zero DDL)
npm.cmd run db:migrate:staging         # Apply pending tracked migrations (requires staging env vars)
```

- `001_auth_sessions.sql` creates `auth_sessions` using `CREATE TABLE IF NOT EXISTS` (`verified` TLS targeting `chatzy`). Pre-migration JWTs have no session record and require signing in again.
- `002_matchmaking_safety.sql` creates `matches`, `user_blocks`, and `user_reports`.
- `003_student_profiles.sql` additively creates `student_profiles` (department, optional graduation year, bio, interests JSON, visibility setting `hidden` / `same_college` / `all_colleges`, `show_graduation_year`, `updated_at`) without altering existing Phase 0/Phase 1 tables. Until `003` is applied, `GET /api/profile` returns `schemaReady: false` with default `'hidden'` privacy, while `PUT /api/profile` and `GET /api/profile/discover` fail closed with HTTP `503`.

For TiDB Cloud Starter public connection, `DB_SSL=true` is required. Use your cluster's connection information. Do not expose database credentials in your frontend.

## 3. Backend setup

```bash
cd backend
npm ci
cp .env.example .env
```

On Windows PowerShell, use `Copy-Item .env.example .env` instead of `cp`.

Edit `.env`:

- `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`
- `DB_SSL=true` for TiDB Cloud; `false` only for a trusted local MySQL development instance
- `NODE_ENV` accepts only `development`, `test` or `production`; omitted values default to `development`
- `HOST=127.0.0.1` is the default in every environment and is required in development/test. Intentional production exposure requires `NODE_ENV=production` and an explicit IP such as `HOST=0.0.0.0` (IPv4) or `HOST=::` (IPv6), with restricted ingress and a verified HTTPS reverse proxy.
- `JWT_SECRET` and `OTP_HMAC_KEY` — **two different, long, randomly generated secrets**
- `WEB_ORIGINS=http://localhost:5173`
- `ALLOWED_COLLEGE_DOMAINS=iiita.ac.in` is an **example**; confirm the actual domain of your institution-issued student addresses before deploying
- Keep `MATCHMAKING_ENABLED=false` (the safe default) unless explicitly running a single-instance matchmaking environment with all three `002_matchmaking_safety.sql` tables and `MATCHMAKING_DEPLOYMENT_ID` configured
- For local development only, keep `NODE_ENV=development` and `DEV_PRINT_OTP=true` (`EMAIL_REQUIRED` defaults to `false`; setting `EMAIL_REQUIRED=true` fails closed at startup unless valid `RESEND_API_KEY` and `EMAIL_FROM` are configured)
- Keep `TRUST_PROXY_HOPS=0` for direct connections. In production, set a positive hop count only after verifying the reverse-proxy topology and restricting direct access to the backend. Caller-supplied forwarding headers must not determine rate-limit identities.

Generate each secret separately:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Launch:

```bash
npm run dev
```

The backend binds to `127.0.0.1:4000`; the existing frontend API URL `http://localhost:4000` remains valid. In **local development only**, OTPs are written to the backend terminal, not sent to inboxes. Production always disables this logging, even if `DEV_PRINT_OTP=true`, and rejects `DB_SSL=false`. Verified database TLS (certificate and hostname verification, TLS 1.2 or newer) is mandatory in production; `DB_SSL` accepts only `true` or `false`.

Real institutional email delivery via Resend remains deferred to its external provider activation milestone. When configured later, verify a sender domain with Resend and set:

```ini
DEV_PRINT_OTP=false
EMAIL_REQUIRED=true
RESEND_API_KEY=re_...
EMAIL_FROM=chatZy <verify@your-verified-domain.com>
```

Do not send test OTPs to random third-party email addresses.

## 4. Frontend setup

In a **second terminal**:

```bash
cd frontend
npm ci
cp .env.example .env
npm run dev
```

Open `http://localhost:5173`.

Enter a name, a valid allowlisted college email and the 18+ attestation to register (or use Sign-in mode for existing verified accounts). Copy the six-digit code from the backend console (if local development logging is on), and submit it. The signed-in view navigates the student workspace (`Discover`, `Profile`, `Privacy`, `Chats`, and `#legal/*` Legal & Safety links), while keeping live matching paused when `MATCHMAKING_ENABLED=false`.

## 5. Backend API

| Endpoint | Method | Authentication | Purpose |
| --- | --- | --- | --- |
| `/api/health` | GET | No | API health and availability state |
| `/api/ready` | GET | No | Zero-DB O(1) readiness probe (`200` when ready/disabled, `503` while starting/draining/closed) |
| `/api/auth/request-otp` | POST | No | `{email, mode?: 'register' \| 'signin', displayName, adultAttested}` |
| `/api/auth/verify-otp` | POST | No | `{email, code}` |
| `/api/auth/me` | GET | Yes | Returns `{user}` |
| `/api/auth/logout` | POST | Cookie | Revokes the current database session, disconnects its sockets, then clears its cookie |
| `/api/profile` | GET / PUT | Yes | Read or update signed-in user's campus profile & privacy settings |
| `/api/profile/discover` | GET | Yes | Search opted-in campus peers excluding hidden, ineligible, and blocked accounts |
| `/api/profile/:profileId` | GET | Yes | View permitted campus profile (`404` for hidden, blocked, out-of-scope, or missing accounts; `403` on writes) |
| `/api/admin/safety/reports*` | GET / POST | Yes (Admin) | Mounted **only** when `MATCHMAKING_ENABLED=true`; list and review safety reports (`404` when matchmaking is disabled) |

A valid session cookie is also required to connect to Socket.IO. When `MATCHMAKING_ENABLED=false` (default), Socket.IO completes authenticated handshake (`authenticated` event) with zero matchmaking, chat, or calling listeners mounted. When `MATCHMAKING_ENABLED=true` on a single backend instance, the authenticated gateway handles `match:*`, ephemeral `chat:*` (memory-only, no persistence), `call:*` WebRTC signaling (STUN-only), and `safety:block`/`safety:report`.

Each login creates a unique JWT `jti` and matching `auth_sessions` row in the OTP-verification transaction. Authenticated requests check JWT validity, the matching session's owner/expiry/revocation state, and current user eligibility. Logout affects only that session; other devices/sessions remain authorized. A database error during revocation returns 500 without clearing the cookie or claiming success, allowing an idempotent retry. Legacy or missing-record tokens are rejected.

In the current single-process server, session-scoped Socket.IO rooms disconnect active connections on logout and suspension-driven `SessionFences` revocation (when matchmaking/gateway mode is active); sockets also close at expiry. Cross-process socket disconnection and distributed rate limiting would require shared infrastructure. Bounded automated retention cleanup (`backend/src/matchmaking/retention-worker.js` — purging expired OTPs, expired/revoked sessions, 30-day ended match metadata without open reports, and 90-day terminal reports) runs **only when `MATCHMAKING_ENABLED=true`**; in paused `MATCHMAKING_ENABLED=false` mode, `runtime.retention` is `null` and no scheduled cleanup timer runs.

## 6. Tests and checks

```bash
cd backend
npm test

cd ../frontend
npm test
npm run test:e2e # optional Chromium/Edge Playwright end-to-end suite
```

Offline tests use Node's built-in test runner for input validation, OTP anti-enumeration policy, HTTP/Socket.IO security, `DatabaseAdmission` lifecycle, profile privacy, ephemeral chat, WebRTC state/signaling, legal pages, and UI primitives. Database operations are mocked; ordinary tests need no running database, email provider, or live TURN server and create only temporary loopback HTTP servers.

The optional live suite uses the dedicated `chatzy` database and the existing schema. Install both backend and frontend dependencies first. Browser checks require Node.js 22 or newer and an existing Chrome/Edge installation; set `CHATZY_CHROME_PATH` if the browser is elsewhere. Validation was executed with Node.js 25.6.1 on Windows.

From `backend` in PowerShell:

```powershell
$previousIntegration = $env:CHATZY_INTEGRATION
try {
  $env:CHATZY_INTEGRATION = '1'
  npm.cmd run test:integration
} finally {
  $env:CHATZY_INTEGRATION = $previousIntegration
}
```

Without explicit `CHATZY_INTEGRATION=1`, live tests are skipped; skipped tests do not prove connectivity. The suite starts isolated backend/Vite processes, temporarily allowlists unique reserved `.test` domains in those processes, captures development OTP output privately, and sends no real emails. It preserves both `.env` files and deletes only exact synthetic fixture identifiers after verification. Cloud-facing test requests allow 60 seconds; this does not change application timeouts.

Fixture ownership is saved before writes in a credential-free `chatzy-auth-fixtures-<run-id>.json` manifest in the OS temporary directory. Successful cleanup removes it. If cleanup fails or a run is interrupted, new live runs refuse to start until those exact identifiers are recovered. Validate the manifest's `chatzy` database, run-specific `.test` domain and email identifiers. Delete only matching OTP emails, session rows matching exact owned session/user IDs, and users matching their ID, email and domain. Remove owned sessions before deleting their user; never use a wildcard or bulk cleanup against unrelated records.

See [Phase 0 authentication validation](docs/phase0-auth-validation.md) for executed results, session-revocation regressions and residual limitations. Real email delivery and production deployment were not tested.

## 7. Deployment precautions

1. Deploy only over **HTTPS** and set strong secrets using hosting-provider environment variables.
2. Prefer same-site subdomains such as `app.example.com` and `api.example.com`, with `COOKIE_SAMESITE=lax`. Deploying on unrelated `vercel.app` and `onrender.com` domains makes your cookie cross-site; `SameSite=None; Secure` may not fix browser restrictions on third-party cookies.
3. The rate limiter's IP counters run in memory. Before multi-instance deployment, use a shared rate-limit store. Per-email limits currently live in the database's outstanding OTP row and reset on consumption; persistent limits independent of consumption are a required follow-up.
4. In production, set `DEV_PRINT_OTP=false`, configure Resend and ensure `DB_SSL=true` for hosted TiDB.
5. Apply tracked migrations before startup. Logout revokes the current database session and closes its sockets in the current server process; in single-instance `MATCHMAKING_ENABLED=true` mode, administrative suspension also closes active sockets via `SessionFences`, whereas direct manual DB edits outside the coordinator or multi-process topologies require shared notification infrastructure.
6. Do not claim a student email proves age. The checkbox is only a user attestation, not an independently verified age check.
7. Although safety reporting/blocking, `#moderation` UI, `#legal/*` disclosures (including Privacy, Terms, Community Guidelines, 18+ Notice, and Grievance info), and `retention-worker.js` are implemented in code, live deployment still requires completing **verified Indian operator/grievance identity details, human moderation operations, abuse response SLAs, and formal legal sign-off**. Do not collect ID scans or call recordings.
8. The original framework's proposed appearance-based gender review and punishment from user flags are **not included**. They are unreliable and risk abusive reporting.
9. Configure official college-domain allowlists carefully. A public college domain alone does not prove enrollment when addresses can be issued to alumni or staff.
10. **WebRTC STUN-only limitation:** Current `DEFAULT_ICE_SERVERS` includes only `stun:stun.l.google.com:19302` (`frontend/src/matchmaking/call-protocol.js`). **No TURN relay server is provisioned**; calls across symmetric NATs or restrictive campus/corporate networks will fail without external TURN infrastructure.
11. Treat hosting quotas, free tiers, media relay limits, and platform expenses as estimates requiring current provider verification rather than guaranteed free capacity.

## 8. Implemented State & Remaining External Prerequisites

Steps `1.2` through `1.71` have completed local/offline application engineering and security verification (`MATCHMAKING_ENABLED=false` default, `DatabaseAdmission` pool limit `8` with `3s`/`5s`/`8s` deadlines and bounded normal/critical lanes, ephemeral memory-only chat, WebRTC signaling, campus discovery/profiles, admin moderation UI, and legal/retention foundations). However, **production readiness is not claimed**, and the following external/operational prerequisites remain open before public staging or launch:

- Configure and verify real institutional OTP email delivery via Resend with an approved custom sender domain and owned test inbox (`DEV_PRINT_OTP=false`, `EMAIL_REQUIRED=true`).
- Provision isolated staging/production TiDB databases, apply `000`–`003` migrations safely, and configure single-instance HTTPS hosting with same-site custom subdomains and CORS/cookie settings.
- Provision TURN relay infrastructure if reliable cross-network WebRTC audio/video calling across restrictive campus NATs is required.
- Replace operator/legal entity and grievance contact placeholders in `frontend/src/legal/LegalSafetyPages.jsx` and confirm operational moderation coverage.
- Persist per-email OTP limits across OTP consumption/deletions (including repeated logins) and add shared distributed rate-limit, revocation, and matching state before ever scaling beyond a single backend instance.

## 9. Phase 1 Foundation & Database Admission Status

Normal server startup keeps `MATCHMAKING_ENABLED=false`, requires no matchmaking deployment ID, mounts `/api/health`, `/api/ready`, `/api/auth`, `/api/profile`, and Socket.IO auth without mounting `/api/admin/safety` or matchmaking listeners, and routes disabled-mode `authDatabase`, `profileDatabase`, and `criticalSessionDatabase` queries through `DatabaseAdmission` (`connectionLimit: 8`, `3s`/`5s`/`8s` deadlines; normal lanes `2 slots / 250ms`, critical lanes `1 slot / 1000ms`). Real `.env` files are never modified by migration or test scripts.

From `backend`, `npm run db:preflight:safety` verifies the dedicated `chatzy` target, certificate/hostname-verified TLS, legacy schema, existing foundation-table compatibility and actual pessimistic/current-read locking (`migrations/002_matchmaking_safety.sql`); `npm run db:migrate:staging:dry-run` verifies tracked incremental migrations `000`–`003`. `npm test` runs all offline tests; `CHATZY_FOUNDATION_INTEGRATION=1 npm run test:foundation:live` and `CHATZY_MATCHMAKING_LIVE=1 npm run test:matchmaking:live` stay explicitly opt-in. See also [Step 1.2 validation](docs/phase1-step1.2-validation.md) for historical Phase 1 foundation validation records.

**Security scope:** Local offline security, header, admission, retention, and WebRTC lifecycle controls are verified in code, but this repository has not completed live provider deployment, external infrastructure provisioning, or production launch verification.
