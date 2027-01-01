import { createHmac, randomUUID } from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { pool as sharedPool } from './db.js';
import { sendVerificationEmail } from './mailer.js';
import {
  generateOtp, isAllowedEmail, isValidOtp, normalizeCollegeDomain, normalizeCollegeDomains, normalizeDisplayName,
  normalizeEmail, otpHash, safeHashEquals,
  OTP_TTL_MS, OTP_RESEND_COOLDOWN_MS, OTP_WINDOW_MS,
  OTP_MAX_PER_WINDOW, OTP_MAX_ATTEMPTS
} from './auth-utils.js';
import { COOKIE_NAME, cookieOptions, createRequireAuth, requireAuth, createSession, revokeSession } from './session.js';
import { safeErrorCode } from './http-errors.js';

// The ordinary application uses the unchanged Phase 0 dependencies. Isolated
// gateway tests explicitly supply the shared admission adapter/session runtime.
const OTP_SIGNIN_RESPONSE = 'If an eligible verified account exists for this email, a sign-in code has been sent.';

function unusableSigninHash(email, key) {
  return createHmac('sha256', key)
    .update(`unusable-signin:${email}\0${randomUUID()}`)
    .digest('hex');
}

export function createAuthRouter({ database = sharedPool, sessions = null, collegeDomains = null } = {}) {
const pool = database;
let normalizedDomains = null;
if (collegeDomains !== null) {
  const validDomains = Array.isArray(collegeDomains)
    && collegeDomains.length > 0
    && collegeDomains.every(d => typeof d === 'string' && !/\s/.test(d) && normalizeCollegeDomain(d) !== null);
  if (!validDomains) {
    throw new Error('createAuthRouter requires at least one participating college domain.');
  }
  normalizedDomains = normalizeCollegeDomains(collegeDomains);
}
const effectiveSessions = sessions ?? {
  requireAuth: normalizedDomains
    ? createRequireAuth({ collegeDomains: normalizedDomains })
    : requireAuth,
  createSession,
  revokeSession
};
const { requireAuth: activeRequireAuth, createSession: activeCreateSession, revokeSession: activeRevokeSession } = effectiveSessions;
const resolveAllowedDomains = () => normalizedDomains ?? config.collegeDomains;
const authRouter = express.Router();

const otpRequestLimit = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: 'draft-7',
  legacyHeaders: false, message: { error: 'Too many requests. Try later.' }
});
const otpVerifyLimit = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-7',
  legacyHeaders: false, message: { error: 'Too many attempts. Try later.' }
});

function errorResponse(res, status, error) {
  return res.status(status).json({ error });
}

authRouter.post('/request-otp', otpRequestLimit, async (req, res, next) => {
  const email = normalizeEmail(req.body?.email);
  const mode = req.body?.mode === undefined ? 'register' : req.body.mode;
  if (mode !== 'register' && mode !== 'signin') {
    return errorResponse(res, 400, 'Invalid sign-in mode.');
  }
  const isSignIn = mode === 'signin';
  const displayName = isSignIn ? null : normalizeDisplayName(req.body?.displayName);
  const adultAttested = isSignIn ? true : req.body?.adultAttested === true;
  if (!email || !isAllowedEmail(email, resolveAllowedDomains())) {
    return errorResponse(res, 400, 'Use an email address from a supported college domain.');
  }
  if (!isSignIn && !displayName) return errorResponse(res, 400, 'Display name must contain 2–60 valid characters.');
  if (!isSignIn && !adultAttested) return errorResponse(res, 400, 'You must attest that you are at least 18.');

  const now = Date.now();
  const code = generateOtp();
  const hash = otpHash(email, code, config.otpHmacKey);
  const conn = await pool.getConnection().catch(next);
  if (!conn) return;
  let committed = false;
  let txPhase = 'begin';
  let effectiveDisplayName = displayName;
  let storedHash = hash;
  let sendOtpEmail = true;
  try {
    await conn.beginTransaction();
    // Evaluate cooldown/window in persistent verification_otps before checking account eligibility.
    txPhase = 'select-otp';
    const [rows] = await conn.execute(
      'SELECT sent_count, sent_window_started_at, last_sent_at FROM verification_otps WHERE email=? FOR UPDATE',
      [email]
    );
    const dbRow = rows[0] ?? null;
    const dbLastSent = Number(dbRow?.last_sent_at);
    const dbWindowStart = Number(dbRow?.sent_window_started_at);
    const dbSentCount = Number(dbRow?.sent_count);
    const lastSentAt = Number.isFinite(dbLastSent) && dbLastSent > 0 ? dbLastSent : 0;
    const activeWindow = Boolean(dbRow) && Number.isFinite(dbWindowStart) && now - dbWindowStart < OTP_WINDOW_MS;
    if (lastSentAt > 0 && now - lastSentAt < OTP_RESEND_COOLDOWN_MS) {
      await conn.rollback();
      return errorResponse(res, 429, 'Wait 60 seconds before requesting another code.');
    }
    let count = 1;
    let windowStart = now;
    if (activeWindow) {
      count = (Number.isFinite(dbSentCount) ? dbSentCount : 0) + 1;
      windowStart = dbWindowStart;
    }
    if (count > OTP_MAX_PER_WINDOW) {
      await conn.rollback();
      return errorResponse(res, 429, 'Maximum codes requested. Try again in 15 minutes.');
    }

    if (isSignIn) {
      if (!config.devPrintOtp && !config.emailDeliveryConfigured) {
        await conn.rollback();
        return errorResponse(res, 503, 'Verification email could not be sent. Please try later.');
      }
      txPhase = 'select-user';
      const [existingUsers] = await conn.execute(
        'SELECT display_name, adult_attested, status FROM users WHERE email=? FOR UPDATE',
        [email]
      );
      const existing = existingUsers[0];
      if (!existing || existing.status !== 'active' || Number(existing.adult_attested) !== 1) {
        // Persist a non-verifiable sentinel row so signin cooldowns/windows survive restarts and reveal no DB/write differences.
        effectiveDisplayName = 'Campus member';
        storedHash = unusableSigninHash(email, config.otpHmacKey);
        sendOtpEmail = false;
      } else {
        effectiveDisplayName = normalizeDisplayName(existing.display_name) || 'Campus member';
      }
    }

    if (rows.length) {
      txPhase = 'update-otp';
      await conn.execute(
        `UPDATE verification_otps
           SET display_name=?, otp_hash=?, expires_at=?, attempts=0,
               sent_count=?, sent_window_started_at=?, last_sent_at=?
         WHERE email=?`,
        [effectiveDisplayName, storedHash, now + OTP_TTL_MS, count, windowStart, now, email]
      );
    } else {
      txPhase = 'insert-otp';
      await conn.execute(
        `INSERT INTO verification_otps
          (email, display_name, otp_hash, expires_at, attempts, sent_count,
           sent_window_started_at, last_sent_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
        [email, effectiveDisplayName, storedHash, now + OTP_TTL_MS, count, windowStart, now]
      );
    }
    txPhase = 'commit';
    await conn.commit();
    committed = true;
  } catch (error) {
    if (!committed) await conn.rollback().catch(() => {});
    if (txPhase === 'insert-otp' && (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062)) {
      return errorResponse(res, 429, 'Wait 60 seconds before requesting another code.');
    }
    return next(error);
  } finally {
    conn.release();
  }

  if (!sendOtpEmail) {
    return res.json({ message: OTP_SIGNIN_RESPONSE });
  }

  try {
    await sendVerificationEmail(email, code);
    return res.json({
      message: isSignIn
        ? OTP_SIGNIN_RESPONSE
        : 'Verification code sent, if delivery is configured.'
    });
  } catch (error) {
    console.error('OTP delivery failed:', safeErrorCode(error));
    if (isSignIn) {
      // Keep signin cooldown/window counters intact while permanently invalidating the unsent OTP hash.
      await pool.execute(
        'UPDATE verification_otps SET otp_hash=? WHERE email=? AND otp_hash=?',
        [unusableSigninHash(email, config.otpHmacKey), email, hash]
      ).catch(e => console.error('OTP invalidation failed:', safeErrorCode(e)));
      return res.json({ message: OTP_SIGNIN_RESPONSE });
    }
    // Only delete our own failed register request; never delete a newer OTP.
    await pool.execute('DELETE FROM verification_otps WHERE email=? AND otp_hash=?', [email, hash])
      .catch(e => console.error('OTP cleanup failed:', safeErrorCode(e)));
    return errorResponse(res, 503, 'Verification email could not be sent. Please try later.');
  }
});

authRouter.post('/verify-otp', otpVerifyLimit, async (req, res, next) => {
  const email = normalizeEmail(req.body?.email);
  const code = req.body?.code;
  const allowedDomains = resolveAllowedDomains();
  if (!email || !isValidOtp(code) || !isAllowedEmail(email, allowedDomains)) {
    return errorResponse(res, 400, 'Enter a valid email and six-digit code.');
  }

  let userId;
  let session;
  const conn = await pool.getConnection().catch(next);
  if (!conn) return;
  let committed = false;
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(
      `SELECT email, display_name, otp_hash, expires_at, attempts
       FROM verification_otps WHERE email=? FOR UPDATE`, [email]
    );
    if (!rows.length || Number(rows[0].expires_at) <= Date.now()) {
      await conn.rollback();
      return errorResponse(res, 400, 'Code expired or missing. Request a new code.');
    }
    const record = rows[0];
    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await conn.rollback();
      return errorResponse(res, 429, 'Too many attempts. Request a new code.');
    }
    const candidate = otpHash(email, code, config.otpHmacKey);
    if (!safeHashEquals(candidate, record.otp_hash)) {
      await conn.execute('UPDATE verification_otps SET attempts=attempts+1 WHERE email=?', [email]);
      await conn.commit();
      committed = true;
      return errorResponse(res, 401, 'Incorrect code.');
    }

    const [users] = await conn.execute(
      'SELECT id, status, college_domain, email_verified, adult_attested FROM users WHERE email=? FOR UPDATE',
      [email]
    );
    if (users.length) {
      const existing = users[0];
      const userDomain = normalizeCollegeDomain(existing.college_domain);
      const emailDomain = email.split('@')[1];
      if (
        existing.status !== 'active'
        || Number(existing.email_verified) !== 1
        || Number(existing.adult_attested) !== 1
        || !userDomain
        || userDomain !== emailDomain
        || !allowedDomains.includes(userDomain)
      ) {
        await conn.rollback();
        return errorResponse(res, 403, 'This account is not active.');
      }
      userId = existing.id;
    } else {
      userId = randomUUID();
      await conn.execute(
        `INSERT INTO users
         (id, email, display_name, college_domain, email_verified, adult_attested, status)
         VALUES (?, ?, ?, ?, TRUE, TRUE, 'active')`,
        [userId, email, record.display_name, email.split('@')[1]]
      );
    }
    session = await activeCreateSession(userId, conn);
    await conn.execute('DELETE FROM verification_otps WHERE email=?', [email]);
    await conn.commit();
    committed = true;
  } catch (error) {
    if (!committed) await conn.rollback().catch(() => {});
    return next(error);
  } finally {
    conn.release();
  }

  res.cookie(COOKIE_NAME, session.token, cookieOptions);
  return res.json({ message: 'Email verified and signed in.' });
});

authRouter.get('/me', activeRequireAuth, (req, res) => res.json({ user: req.user }));

authRouter.post('/logout', async (req, res, next) => {
  try {
    await activeRevokeSession(req.cookies?.[COOKIE_NAME]);
    const { maxAge: _maxAge, ...clearOptions } = cookieOptions;
    res.clearCookie(COOKIE_NAME, clearOptions);
    res.json({ message: 'Signed out.' });
  } catch (error) { next(error); }
});
return authRouter;
}

export const authRouter = createAuthRouter();
