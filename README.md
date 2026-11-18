# CampusConnect — Phase 0: College email authentication

This is a **runnable authentication starter**, NOT a public random-chat service. It implements:

- Exact college-email domain allowlisting (configured server-side)
- Six-digit email OTPs, HMAC-hashed in TiDB/MySQL and valid for 10 minutes
- 60-second OTP resend cooldown; maximum 3 code sends per 15 minutes per address
- Maximum 5 invalid OTP attempts per code; additional IP-based limits
- User creation only after OTP verification
- Server-signed JWT in an HttpOnly session cookie (7 days)
- `GET /api/auth/me` to check signed-in session; logout
- Socket.IO handshake rejection unless the session belongs to an active verified account
- React + Vite interface for requesting and verifying OTPs

It intentionally **does not** implement user matching, chat, WebRTC calling, reporting, recordings, gender preference or moderation. Do not publicly launch stranger conversations using this starter.

## 1. Requirements

- Node.js 20 or newer
- TiDB Cloud or a local MySQL instance
- An email sending service (Resend in this starter) for real verification emails

## 2. Database setup

Create a database named `campusconnect` (or set `DB_NAME` to your existing database). Execute [`backend/schema.sql`](backend/schema.sql) once using the TiDB SQL Editor or MySQL client.

For TiDB Cloud Starter public connection, `DB_SSL=true` is required. Use your cluster's connection information. Do not expose database credentials in your frontend.

## 3. Backend setup

```bash
cd backend
npm install
cp .env.example .env
```

On Windows PowerShell, use `Copy-Item .env.example .env` instead of `cp`.

Edit `.env`:

- `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`
- `DB_SSL=true` for TiDB Cloud; `false` only for a trusted local MySQL development instance
- `JWT_SECRET` and `OTP_HMAC_KEY` — **two different, long, randomly generated secrets**
- `WEB_ORIGINS=http://localhost:5173`
- `ALLOWED_COLLEGE_DOMAINS=iiita.ac.in` is an **example**; confirm the actual domain of your institution-issued student addresses before deploying
- For local development only, keep `NODE_ENV=development` and `DEV_PRINT_OTP=true`

Generate each secret separately:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Launch:

```bash
npm run dev
```

The backend runs on `http://localhost:4000`. In **local development only**, OTPs are written to the backend terminal, not sent to inboxes.

To enable real email delivery, verify a sender domain with Resend and set:

```ini
DEV_PRINT_OTP=false
RESEND_API_KEY=re_...
EMAIL_FROM=CampusConnect <verify@your-verified-domain.com>
```

Do not send test OTPs to random third-party email addresses.

## 4. Frontend setup

In a **second terminal**:

```bash
cd frontend
npm install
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
| `/api/auth/logout` | POST | Cookie | Clears browser session |

A valid session cookie is also required to connect to Socket.IO. This starter emits an `authenticated` event to successful connections. There is no matching event or user chat implemented yet.

## 6. Tests and checks

```bash
cd backend
npm test
```

These run local input-validation and HMAC tests. An end-to-end integration test requires your own running database and configured mail mode. No production or integration testing is claimed in this repository.

## 7. Deployment precautions

1. Deploy only over **HTTPS** and set strong secrets using hosting-provider environment variables.
2. Prefer same-site subdomains such as `app.example.com` and `api.example.com`, with `COOKIE_SAMESITE=lax`. Deploying on unrelated `vercel.app` and `onrender.com` domains makes your cookie cross-site; `SameSite=None; Secure` may not fix browser restrictions on third-party cookies.
3. The rate limiter's IP counters run in memory. Before multi-instance deployment, use a **shared Redis-backed** rate-limit store. The per-email OTP limits are database-backed.
4. In production, set `DEV_PRINT_OTP=false`, configure Resend and ensure `DB_SSL=true` for hosted TiDB.
5. Handle database errors and blocked accounts explicitly in production observability. Add session revocation/rotation for high-risk accounts. A ban currently blocks `/me` and new Socket.IO handshakes, but does not proactively close an already established socket.
6. Do not claim a student email proves age. The checkbox is only a user attestation, not an independently verified age check.
7. Before introducing real strangers, complete a **report/block mechanism, human review capacity, abuse response procedures, privacy notice, Terms of Service, data retention policy and applicable legal review**. Do not collect ID scans or call recordings without a privacy assessment and appropriate protections.
8. The original framework's proposed appearance-based gender review and punishment from user flags are **not included**. They are unreliable and risk abusive reporting.
9. Configure official college-domain allowlists carefully. A public college domain alone does not prove enrollment when addresses can be issued to alumni or staff.
10. Treat quotas, free tiers, media relay limits, and platform expenses as estimates requiring current provider verification rather than guaranteed free capacity.

## 8. Suggested next implementation sequence

1. Auth integration tests (database + actual email provider) and operational logs.
2. User block/report primitives and minimum moderation admin actions.
3. Authenticated, server-authoritative Socket.IO **text-only queue** (server uses `socket.data.user.id`, never a client-provided `userId`).
4. State-safe matching (join, disconnect, skip, timeout, lock and reconnect handling).
5. WebRTC signaling/ICE/TURN for audio/video with mutual upgrade consent.
6. Pilot with consenting adult students and measured moderation response times.

**Security scope:** This is a starting point for development, not an audited production security implementation. Its use in a real user-facing service requires additional security testing and legal review.
