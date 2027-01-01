import express from 'express';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { normalizeCollegeDomain, normalizeCollegeDomains } from './auth-utils.js';
import { pool as sharedPool } from './db.js';
import { requireAuth as defaultRequireAuth } from './session.js';
import {
  ProfileValidationError,
  SUGGESTED_INTERESTS,
  canViewProfile,
  escapeSqlLikePattern,
  isEligibleUserRow,
  isUuidV4,
  parseStoredInterests,
  projectPublicProfile,
  projectSelfProfile,
  validateDiscoveryQuery,
  validateProfileUpdatePayload
} from './profile-service.js';

function isMissingTableError(error, tableName) {
  const msg = String(error?.message || '');
  const mentionsTarget = msg.includes(tableName);
  if (error?.code === 'ER_NO_SUCH_TABLE') {
    return !msg || mentionsTarget || !/table\s+/i.test(msg);
  }
  return mentionsTarget && /doesn't exist|no such table/i.test(msg);
}

function isMissingProfileTableError(error) {
  return isMissingTableError(error, 'student_profiles');
}

function isMissingBlocksTableError(error) {
  return isMissingTableError(error, 'user_blocks');
}

function sendKnownError(res, error, next) {
  if (error instanceof ProfileValidationError) {
    return res.status(error.status).json({ error: error.message, code: error.code });
  }
  return next(error);
}

/**
 * Authenticated self profile, privacy settings, and campus discovery router.
 * Enforces strict authenticated ownership, input validation, active college verification,
 * zero cross-user modification, and opt-in privacy/block visibility rules.
 */
export function createProfileRouter({
  database = sharedPool,
  sessions = { requireAuth: defaultRequireAuth },
  collegeDomains = config.collegeDomains,
  includeBlocksFilter = true,
  rateLimitEnabled = true,
  now = Date.now
} = {}) {
  const validDomains = Array.isArray(collegeDomains)
    && collegeDomains.length > 0
    && collegeDomains.every(d => typeof d === 'string' && !/\s/.test(d) && normalizeCollegeDomain(d) !== null);
  if (!validDomains) {
    throw new Error('createProfileRouter requires at least one participating college domain.');
  }
  const allowedDomains = normalizeCollegeDomains(collegeDomains);
  const authenticate = sessions?.requireAuth ?? defaultRequireAuth;
  const router = express.Router();

  if (rateLimitEnabled) {
    router.use(rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 120,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'Too many profile requests. Try again later.' }
    }));
  }

  const writeLimiter = rateLimitEnabled
    ? rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 30,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        message: { error: 'Too many profile updates. Wait before trying again.' }
      })
    : (_req, _res, next) => next();

  async function readOwnUser(executor, userId) {
    const [userRows] = await executor.execute(
      `SELECT id, email, display_name, college_domain, email_verified, adult_attested, status
         FROM users
        WHERE id=?
        LIMIT 1`,
      [userId]
    );
    return userRows?.[0] ?? null;
  }

  async function readOwnProfileRow(executor, userId) {
    try {
      const [rows] = await executor.execute(
        `SELECT user_id, department, graduation_year, bio, interests_json,
                visibility, show_graduation_year, updated_at
           FROM student_profiles
          WHERE user_id=?
          LIMIT 1`,
        [userId]
      );
      return { row: rows?.[0] ?? null, schemaReady: true };
    } catch (error) {
      if (isMissingProfileTableError(error)) {
        return { row: null, schemaReady: false };
      }
      throw error;
    }
  }

  router.get('/', authenticate, async (req, res, next) => {
    try {
      const userId = req.user?.id;
      if (!isUuidV4(userId)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const userRow = await readOwnUser(database, userId);
      if (!isEligibleUserRow(userRow, allowedDomains)) {
        return res.status(403).json({ error: 'Account unavailable.' });
      }
      const { row: profileRow, schemaReady } = await readOwnProfileRow(database, userId);
      return res.json({
        profile: projectSelfProfile(userRow, profileRow),
        participatingColleges: allowedDomains,
        suggestedInterests: SUGGESTED_INTERESTS,
        schemaReady
      });
    } catch (error) {
      return sendKnownError(res, error, next);
    }
  });

  router.put('/', authenticate, writeLimiter, async (req, res, next) => {
    const userId = req.user?.id;
    if (!isUuidV4(userId)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    let validated;
    try {
      validated = validateProfileUpdatePayload(req.body);
    } catch (error) {
      return sendKnownError(res, error, next);
    }

    const conn = await database.getConnection().catch(next);
    if (!conn) return;
    let committed = false;
    try {
      await conn.beginTransaction();
      const [userRows] = await conn.execute(
        `SELECT id, email, display_name, college_domain, email_verified, adult_attested, status
           FROM users
          WHERE id=?
          FOR UPDATE`,
        [userId]
      );
      const userRow = userRows?.[0] ?? null;
      if (!isEligibleUserRow(userRow, allowedDomains)) {
        await conn.rollback().catch(() => {});
        return res.status(403).json({ error: 'Account unavailable.' });
      }

      const updatedAt = now();
      await conn.execute(
        'UPDATE users SET display_name=? WHERE id=? AND status=?',
        [validated.displayName, userId, 'active']
      );

      await conn.execute(
        `INSERT INTO student_profiles
          (user_id, department, graduation_year, bio, interests_json, visibility, show_graduation_year, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           department=VALUES(department),
           graduation_year=VALUES(graduation_year),
           bio=VALUES(bio),
           interests_json=VALUES(interests_json),
           visibility=VALUES(visibility),
           show_graduation_year=VALUES(show_graduation_year),
           updated_at=VALUES(updated_at)`,
        [
          userId,
          validated.department,
          validated.graduationYear,
          validated.bio,
          JSON.stringify(validated.interests),
          validated.visibility,
          validated.showGraduationYear ? 1 : 0,
          updatedAt
        ]
      );

      await conn.commit();
      committed = true;

      const updatedUserRow = { ...userRow, display_name: validated.displayName };
      const updatedProfileRow = {
        user_id: userId,
        department: validated.department,
        graduation_year: validated.graduationYear,
        bio: validated.bio,
        interests_json: JSON.stringify(validated.interests),
        visibility: validated.visibility,
        show_graduation_year: validated.showGraduationYear ? 1 : 0,
        updated_at: updatedAt
      };

      return res.json({
        message: 'Profile saved.',
        profile: projectSelfProfile(updatedUserRow, updatedProfileRow),
        participatingColleges: allowedDomains,
        suggestedInterests: SUGGESTED_INTERESTS
      });
    } catch (error) {
      if (!committed) await conn.rollback().catch(() => {});
      if (isMissingProfileTableError(error)) {
        return res.status(503).json({ error: 'Profile storage migration is pending.' });
      }
      return sendKnownError(res, error, next);
    } finally {
      conn.release();
    }
  });

  // Mounted before /:profileId so "discover" is never matched as a UUID profile identifier.
  router.get('/discover', authenticate, async (req, res, next) => {
    try {
      const viewerId = req.user?.id;
      if (!isUuidV4(viewerId)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const filters = validateDiscoveryQuery(req.query, { collegeDomains: allowedDomains });

      const viewerRow = await readOwnUser(database, viewerId);
      if (!isEligibleUserRow(viewerRow, allowedDomains)) {
        return res.status(403).json({ error: 'Account unavailable.' });
      }
      const viewerCollegeDomain = viewerRow.college_domain.toLowerCase();

      const domainPlaceholders = allowedDomains.map(() => '?').join(', ');
      const conditions = [
        'u.id <> ?',
        "u.status = 'active'",
        'u.email_verified = 1',
        'u.adult_attested = 1',
        `LOWER(u.college_domain) IN (${domainPlaceholders})`,
        "(p.visibility = 'all_colleges' OR (p.visibility = 'same_college' AND LOWER(u.college_domain) = ?))"
      ];
      const values = [viewerId, ...allowedDomains, viewerCollegeDomain];

      if (filters.scope === 'same_college') {
        conditions.push('LOWER(u.college_domain) = ?');
        values.push(viewerCollegeDomain);
      }
      if (filters.college) {
        conditions.push('LOWER(u.college_domain) = ?');
        values.push(filters.college);
      }
      if (filters.interest) {
        conditions.push("LOWER(p.interests_json) LIKE ? ESCAPE '\\\\'");
        values.push(`%${escapeSqlLikePattern(JSON.stringify(filters.interest))}%`);
      }
      if (filters.q) {
        const pattern = `%${escapeSqlLikePattern(filters.q.toLowerCase())}%`;
        conditions.push(
          "(LOWER(u.display_name) LIKE ? ESCAPE '\\\\' OR LOWER(COALESCE(p.department, '')) LIKE ? ESCAPE '\\\\' OR LOWER(p.interests_json) LIKE ? ESCAPE '\\\\')"
        );
        values.push(pattern, pattern, pattern);
      }
      if (includeBlocksFilter) {
        conditions.push(
          'NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = ? AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = ?))'
        );
        values.push(viewerId, viewerId);
      }

      const fetchLimit = filters.limit + 1;
      const sql = `SELECT u.id, u.display_name, u.college_domain, u.email_verified, u.adult_attested, u.status,
                          p.department, p.graduation_year, p.bio, p.interests_json, p.visibility, p.show_graduation_year, p.updated_at
                     FROM student_profiles p
                     JOIN users u ON u.id = p.user_id
                    WHERE ${conditions.join(' AND ')}
                    ORDER BY p.updated_at DESC, u.id ASC
                    LIMIT ? OFFSET ?`;

      const [rows] = await database.query(sql, [...values, fetchLimit, filters.offset]);
      const safeRows = Array.isArray(rows) ? rows : [];
      const hasMore = safeRows.length > filters.limit;
      const slice = safeRows.slice(0, filters.limit);

      const profiles = [];
      for (const row of slice) {
        if (!canViewProfile(row, { viewerId, viewerCollegeDomain, collegeDomains: allowedDomains })) {
          continue;
        }
        if (filters.scope === 'same_college' && row.college_domain.toLowerCase() !== viewerCollegeDomain) {
          continue;
        }
        if (filters.college && row.college_domain.toLowerCase() !== filters.college) {
          continue;
        }
        if (filters.interest && !parseStoredInterests(row.interests_json).includes(filters.interest)) {
          continue;
        }
        profiles.push(projectPublicProfile(row));
      }

      return res.json({
        profiles,
        hasMore,
        nextOffset: hasMore ? filters.offset + filters.limit : null,
        participatingColleges: allowedDomains,
        suggestedInterests: SUGGESTED_INTERESTS,
        filters
      });
    } catch (error) {
      if (isMissingBlocksTableError(error)) {
        return res.status(503).json({ error: 'Safety block filtering is unavailable on this server.' });
      }
      if (isMissingProfileTableError(error)) {
        return res.status(503).json({ error: 'Student discovery is not yet initialized on this server.' });
      }
      return sendKnownError(res, error, next);
    }
  });

  router.get('/:profileId', authenticate, async (req, res, next) => {
    try {
      const viewerId = req.user?.id;
      const targetId = req.params?.profileId;
      if (!isUuidV4(viewerId)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      if (!isUuidV4(targetId)) {
        return res.status(400).json({ error: 'Invalid profile identifier.' });
      }

      const viewerRow = await readOwnUser(database, viewerId);
      if (!isEligibleUserRow(viewerRow, allowedDomains)) {
        return res.status(403).json({ error: 'Account unavailable.' });
      }

      if (targetId === viewerId) {
        const { row: selfProfile, schemaReady } = await readOwnProfileRow(database, viewerId);
        return res.json({
          profile: projectSelfProfile(viewerRow, selfProfile),
          isSelf: true,
          schemaReady
        });
      }

      const blockClause = includeBlocksFilter
        ? 'AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = ? AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = ?))'
        : '';
      const params = includeBlocksFilter ? [targetId, viewerId, viewerId] : [targetId];

      const [rows] = await database.execute(
        `SELECT u.id, u.display_name, u.college_domain, u.email_verified, u.adult_attested, u.status,
                p.department, p.graduation_year, p.bio, p.interests_json, p.visibility, p.show_graduation_year
           FROM student_profiles p
           JOIN users u ON u.id = p.user_id
          WHERE u.id = ?
          ${blockClause}
          LIMIT 1`,
        params
      );
      const targetRow = rows?.[0] ?? null;
      if (!canViewProfile(targetRow, {
        viewerId,
        viewerCollegeDomain: viewerRow.college_domain,
        collegeDomains: allowedDomains
      })) {
        return res.status(404).json({ error: 'Profile not found.' });
      }

      return res.json({
        profile: projectPublicProfile(targetRow),
        isSelf: false
      });
    } catch (error) {
      if (isMissingBlocksTableError(error)) {
        return res.status(503).json({ error: 'Safety block filtering is unavailable on this server.' });
      }
      if (isMissingProfileTableError(error)) {
        return res.status(404).json({ error: 'Profile not found.' });
      }
      return sendKnownError(res, error, next);
    }
  });

  // Explicitly refuse cross-user writes or deletions under /:profileId.
  router.all('/:profileId', authenticate, (_req, res) => {
    return res.status(403).json({ error: 'You can only modify your own profile.' });
  });

  router.use((error, _req, res, next) => {
    if (error?.type === 'entity.parse.failed' || error?.type === 'entity.too.large') {
      return res.status(400).json({ error: 'Invalid profile payload.' });
    }
    return next(error);
  });

  return router;
}
