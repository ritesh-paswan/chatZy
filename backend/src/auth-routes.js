import { randomUUID } from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { pool as sharedPool } from './db.js';
import { sendVerificationEmail } from './mailer.js';
import {
  generateOtp, isAllowedEmail, isValidOtp, normalizeDisplayName,
  normalizeEmail, otpHash, safeHashEquals,
  OTP_TTL_MS, OTP_RESEND_COOLDOWN_MS, OTP_WINDOW_MS,
  OTP_MAX_PER_WINDOW, OTP_MAX_ATTEMPTS
} from './auth-utils.js';
import { COOKIE_NAME, cookieOptions, requireAuth, createSession, revokeSession } from './session.js';
import { safeErrorCode } from './http-errors.js';

const defaultSessions = { requireAuth, createSession, revokeSession };

// The ordinary application uses the unchanged Phase 0 dependencies. Isolated
// gateway tests explicitly supply the shared admission adapter/session runtime.
export function createAuthRouter({ database = sharedPool, sessions = defaultSessions } = {}) {
const pool = database;
const { requireAuth, createSession, revokeSession } = sessions;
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
  const displayName = normalizeDisplayName(req.body?.displayName);
  const adultAttested = req.body?.adultAttested === true;
  if (!email || !isAllowedEmail(email, config.collegeDomains)) {
    return errorResponse(res, 400, 'Use an email address from a supported college domain.');
  }
  if (!displayName) return errorResponse(res, 400, 'Display name must contain 2–60 valid characters.');
  if (!adultAttested) return errorResponse(res, 400, 'You must attest that you are at least 18.');

  const now = Date.now();
  const code = generateOtp();
  const hash = otpHash(email, code, config.otpHmacKey);
  const conn = await pool.getConnection().catch(next);
  if (!conn) return;
  let committed = false;
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(
      'SELECT sent_count, sent_window_started_at, last_sent_at FROM verification_otps WHERE email=? FOR UPDATE',
      [email]
    );
    let count = 1;
    let windowStart = now;
    if (rows.length) {
      const old = rows[0];
      if (now - Number(old.last_sent_at) < OTP_RESEND_COOLDOWN_MS) {
        await conn.rollback();
        return errorResponse(res, 429, 'Wait 60 seconds before requesting another code.');
      }
      if (now - Number(old.sent_window_started_at) < OTP_WINDOW_MS) {
        count = old.sent_count + 1;
        windowStart = Number(old.sent_window_started_at);
      }
      if (count > OTP_MAX_PER_WINDOW) {
        await conn.rollback();
        return errorResponse(res, 429, 'Maximum codes requested. Try again in 15 minutes.');
      }
      await conn.execute(
        `UPDATE verification_otps
           SET display_name=?, otp_hash=?, expires_at=?, attempts=0,
               sent_count=?, sent_window_started_at=?, last_sent_at=?
         WHERE email=?`,
        [displayName, hash, now + OTP_TTL_MS, count, windowStart, now, email]
      );
    } else {
      await conn.execute(
        `INSERT INTO verification_otps
          (email, display_name, otp_hash, expires_at, attempts, sent_count,
           sent_window_started_at, last_sent_at)
         VALUES (?, ?, ?, ?, 0, 1, ?, ?)`,
        [email, displayName, hash, now + OTP_TTL_MS, now, now]
      );
    }
    await conn.commit();
    committed = true;
  } catch (error) {
    if (!committed) await conn.rollback().catch(() => {});
    return next(error);
  } finally {
    conn.release();
  }

  try {
    await sendVerificationEmail(email, code);
    return res.json({ message: 'Verification code sent, if delivery is configured.' });
  } catch (error) {
    console.error('OTP delivery failed:', safeErrorCode(error));
    // Only invalidate our own failed request; never delete a newer OTP.
    await pool.execute('DELETE FROM verification_otps WHERE email=? AND otp_hash=?', [email, hash])
      .catch(e => console.error('OTP cleanup failed:', safeErrorCode(e)));
    return errorResponse(res, 503, 'Verification email could not be sent. Please try later.');
  }
});

authRouter.post('/verify-otp', otpVerifyLimit, async (req, res, next) => {
  const email = normalizeEmail(req.body?.email);
  const code = req.body?.code;
  if (!email || !isValidOtp(code) || !isAllowedEmail(email, config.collegeDomains)) {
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

    const [users] = await conn.execute('SELECT id, status FROM users WHERE email=? FOR UPDATE', [email]);
    if (users.length) {
      if (users[0].status !== 'active') {
        await conn.rollback();
        return errorResponse(res, 403, 'This account is not active.');
      }
      userId = users[0].id;
    } else {
      userId = randomUUID();
      await conn.execute(
        `INSERT INTO users
         (id, email, display_name, college_domain, email_verified, adult_attested, status)
         VALUES (?, ?, ?, ?, TRUE, TRUE, 'active')`,
        [userId, email, record.display_name, email.split('@')[1]]
      );
    }
    session = await createSession(userId, conn);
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

authRouter.get('/me', requireAuth, (req, res) => res.json({ user: req.user }));

authRouter.post('/logout', async (req, res, next) => {
  try {
    await revokeSession(req.cookies?.[COOKIE_NAME]);
    const { maxAge: _maxAge, ...clearOptions } = cookieOptions;
    res.clearCookie(COOKIE_NAME, clearOptions);
    res.json({ message: 'Signed out.' });
  } catch (error) { next(error); }
});
return authRouter;
}

export const authRouter = createAuthRouter();
