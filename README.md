# chatZy — Phase 0: College email authentication

This is a **runnable authentication starter**, NOT a public random-chat service. It implements:

- Exact college-email domain allowlisting (configured server-side)
- Six-digit email OTPs, HMAC-hashed in TiDB/MySQL and valid for 10 minutes
- 60-second OTP resend cooldown and up to 3 sends per 15 minutes while an address's OTP row exists; successful verification consumes that row and resets its counters
- Maximum 5 invalid OTP attempts per code; additional IP-based limits
- User creation only after OTP verification
- Server-signed JWT in an HttpOnly session cookie (7 days), backed by a revocable database session
- `GET /api/auth/me` to check signed-in session; logout
- Socket.IO handshake rejection unless the session belongs to an active verified account
- React + Vite interface for requesting and verifying OTPs

It intentionally **does not** implement user matching, chat, WebRTC calling, reporting, recordings, gender preference or moderation. Do not publicly launch stranger conversations using this starter.

## 1. Requirements

- Node.js 20 or newer
- TiDB Cloud or a local MySQL instance
- An email sending service (Resend in this starter) for real verification emails

## 2. Database setup

Create the dedicated database `chatzy` and set `DB_NAME=chatzy`. Execute [`backend/schema.sql`](backend/schema.sql) inside that database once using the TiDB SQL Editor or MySQL client.

Existing `chatzy` installations must apply the additive [session migration](backend/migrations/001_auth_sessions.sql) before starting this version:

```powershell
Set-Location backend
npm.cmd run db:migrate:sessions
```

The runner verifies that the TLS connection selects `chatzy`, creates only `auth_sessions` with `CREATE TABLE IF NOT EXISTS`, and checks its columns/indexes and the existing authentication tables. It is safe to rerun. Existing user/OTP records are preserved; no token values are stored. Pre-migration JWTs have no session record and require signing in again.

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
- For local development only, keep `NODE_ENV=development` and `DEV_PRINT_OTP=true`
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

To enable real email delivery, verify a sender domain with Resend and set:

```ini
DEV_PRINT_OTP=false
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

Enter a name, a valid allowlisted college email and the 18+ attestation. Copy the six-digit code from the backend console (if local development logging is on), and submit it. The signed-in view should show the account and `Real-time authentication: connected`.

## 5. Backend API

| Endpoint | Method | Authentication | Purpose |
| --- | --- | --- | --- |
| `/api/health` | GET | No | API health |
| `/api/auth/request-otp` | POST | No | `{email, displayName, adultAttested: true}` |
| `/api/auth/verify-otp` | POST | No | `{email, code}` |
| `/api/auth/me` | GET | Yes | Returns `{user}` |
| `/api/auth/logout` | POST | Cookie | Revokes the current database session, disconnects its sockets, then clears its cookie |

A valid session cookie is also required to connect to Socket.IO. This starter emits an `authenticated` event to successful connections. There is no matching event or user chat implemented yet.

Each login creates a unique JWT `jti` and matching `auth_sessions` row in the OTP-verification transaction. Authenticated requests check JWT validity, the matching session's owner/expiry/revocation state, and current user eligibility. Logout affects only that session; other devices/sessions remain authorized. A database error during revocation returns 500 without clearing the cookie or claiming success, allowing an idempotent retry. Legacy or missing-record tokens are rejected.

In the current single-process server, session-scoped Socket.IO rooms disconnect active connections on logout; sockets also close at expiry. Cross-process socket disconnection would require shared notification infrastructure. Direct administrative database edits do not publish socket-disconnect events. Revoked/expired session rows are retained; automated retention cleanup is not included.

## 6. Tests and checks

```bash
cd backend
npm test
```

These use Node's test runner for input validation, OTP policy, authentication endpoints, transaction failures, session validation, cookie policy and Socket.IO authorization. Database operations are mocked; ordinary tests need no running database, email provider or frontend installation. They create temporary loopback HTTP servers.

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
5. Apply the session migration before startup. Logout revokes the current database session and closes its sockets in the current server process. A ban blocks `/me` and new Socket.IO handshakes, but direct administrative state changes do not proactively close an already established socket. Review shared revocation notification and session-row retention before multi-instance deployment.
6. Do not claim a student email proves age. The checkbox is only a user attestation, not an independently verified age check.
7. Before introducing real strangers, complete a **report/block mechanism, human review capacity, abuse response procedures, privacy notice, Terms of Service, data retention policy and applicable legal review**. Do not collect ID scans or call recordings without a privacy assessment and appropriate protections.
8. The original framework's proposed appearance-based gender review and punishment from user flags are **not included**. They are unreliable and risk abusive reporting.
9. Configure official college-domain allowlists carefully. A public college domain alone does not prove enrollment when addresses can be issued to alumni or staff.
10. Treat quotas, free tiers, media relay limits, and platform expenses as estimates requiring current provider verification rather than guaranteed free capacity.

## 8. Suggested next implementation sequence

Phase 0 approval does not authorize this sequence. The following are explicit requirements for later phases, not implemented or validated as part of this task:

- Persist per-email OTP request limits independently of OTP consumption/deletion, including repeated successful logins and requests arriving through different IPs.
- Authorize every protected socket event using server-derived identity, current eligibility/session state, and resource permissions; a successful handshake alone is insufficient.
- Disconnect active sockets when an account is suspended, including all of its active sessions.
- Define and implement expired/revoked-session retention and safe bounded cleanup.
- Propagate session revocation and socket disconnection across multiple server instances, with a shared rate-limit strategy.
- Configure and verify real OTP email delivery using an approved sender and an owned inbox, with development OTP logging disabled.
- Validate production HTTPS, proxy/ingress and cookie configuration, security controls, abuse resistance and load behavior before exposure.

1. Auth integration tests (database + actual email provider) and operational logs.
2. User block/report primitives and minimum moderation admin actions.
3. Authenticated, server-authoritative Socket.IO **text-only queue** (server uses `socket.data.user.id`, never a client-provided `userId`).
4. State-safe matching (join, disconnect, skip, timeout, lock and reconnect handling).
5. WebRTC signaling/ICE/TURN for audio/video with mutual upgrade consent.
6. Pilot with consenting adult students and measured moderation response times.

## 9. Phase 1 Step 1.2 foundation

Standalone database, blocking, reporting and administrative review components are available for independent review. Normal startup keeps `MATCHMAKING_ENABLED=false`, needs no deployment ID or new tables, and mounts no safety/admin routes or matchmaking socket events. Setting the flag to true is rejected until the full Phase 1 integration is approved. `SAFETY_ADMIN_USER_IDS` defaults to empty; an optional `MATCHMAKING_DEPLOYMENT_ID` is a stable canonical UUID v4 for future integration, not an instruction to enable it. Real `.env` files are not edited by migration or test scripts.

From `backend`, `npm run db:preflight:safety` verifies the dedicated `chatzy` target, certificate/hostname-verified TLS, legacy schema, existing foundation-table compatibility and actual pessimistic/current-read locking. Its small synthetic lock probe saves exact recovery identifiers before writes and cleans them afterward. `npm run db:migrate:safety` performs that preflight and adds only `matches`, `user_blocks` and `user_reports` from `migrations/002_matchmaking_safety.sql`; rerunning is idempotent. DDL is not transactionally reversible: a failure stops and reports the completed statements and failing stage; inspect that stage before retrying.

`npm test` includes foundation tests and every existing unit test. Explicitly set `CHATZY_FOUNDATION_INTEGRATION=1` to run `npm run test:foundation:live` against the verified development database. This separate, bounded correctness suite uses reserved `.test` users, synthetic administrators, a unique deployment scope and exact pre-write recovery manifests. It does not exercise an engine or send email. Unresolved writes/cleanup retain their manifest and block another foundation run. Recovery must use those exact owned report, block, match, session, OTP and user identifiers in that relationship order, with deployment and account-ownership predicates; never use domain wildcards or unrelated-account cleanup.

The eight-connection admission helper and injected fencing/notification interfaces are independently tested. Phase 0 callers have not been moved through that helper, so global shared-pool isolation and actual account-wide socket/room termination are later integration requirements. Retention primitives are standalone local-test operations, with no scheduled worker or approved real-user deletion policy. See [Step 1.2 validation](docs/phase1-step1.2-validation.md) for evidence, exact administrative contracts, test-plan subchecks and remaining integration gates. Step 1.3 has not begun.

**Security scope:** This is a starting point for development, not an audited production security implementation. Its use in a real user-facing service requires additional security testing and legal review.
