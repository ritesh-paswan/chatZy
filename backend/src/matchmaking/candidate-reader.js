import { actorContext, FoundationError, uuid } from './validation.js';
import { eligibleActor, POLICY } from './policy.js';

// Advisory candidate reads only. PENDING/ACTIVE transactions still perform the
// existing canonical locking and fresh authorization; this is never a cache.
export class CandidateReader {
  constructor(repository, wall = Date.now) {
    if (typeof repository?.read !== 'function' || !(repository.domains instanceof Set)) throw new FoundationError('ENGINE_CONFIGURATION_INVALID', 500);
    this.repository = repository; this.wall = wall;
  }
  async eligibility(actors) {
    if (!Array.isArray(actors) || !actors.length || actors.length > POLICY.batch + 1) throw new FoundationError('INVALID_PAYLOAD');
    actors.forEach(actorContext);
    if (new Set(actors.map(actor => actor.userId)).size !== actors.length) throw new FoundationError('INVALID_PARTICIPANTS');
    const marks = actors.map(() => '?').join(',');
    const rows = await this.repository.read('SELECT u.id AS user_id,u.status,u.college_domain,u.email_verified,u.adult_attested,s.id AS session_id,s.expires_at,s.revoked_at FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.id IN (' + marks + ')', actors.map(actor => actor.sessionId), 'background');
    if (!Array.isArray(rows) || rows.length > actors.length) throw new FoundationError('CANDIDATE_READ_INVALID', 503);
    const bySession = new Map();
    for (const row of rows) {
      if (!actors.some(actor => actor.sessionId === row.session_id) || bySession.has(row.session_id)) throw new FoundationError('CANDIDATE_READ_INVALID', 503);
      bySession.set(row.session_id, row);
    }
    return new Map(actors.map(actor => [actor.userId, eligibleActor(actor, bySession.get(actor.sessionId), this.wall(), this.repository.domains)]));
  }
  async blocks(anchorId, candidates) {
    uuid(anchorId);
    if (!Array.isArray(candidates) || !candidates.length || candidates.length > POLICY.batch) throw new FoundationError('INVALID_PAYLOAD');
    candidates.forEach(uuid);
    if (new Set(candidates).size !== candidates.length || candidates.includes(anchorId)) throw new FoundationError('INVALID_PARTICIPANTS');
    const marks = candidates.map(() => '?').join(',');
    const rows = await this.repository.read('SELECT blocker_id,blocked_id FROM user_blocks WHERE (blocker_id=? AND blocked_id IN (' + marks + ')) OR (blocked_id=? AND blocker_id IN (' + marks + '))', [anchorId, ...candidates, anchorId, ...candidates], 'background');
    if (!Array.isArray(rows) || rows.length > 2 * candidates.length) throw new FoundationError('CANDIDATE_READ_INVALID', 503);
    const blocked = new Set();
    for (const row of rows) {
      const other = row.blocker_id === anchorId ? row.blocked_id : row.blocked_id === anchorId ? row.blocker_id : null;
      if (!candidates.includes(other)) throw new FoundationError('CANDIDATE_READ_INVALID', 503);
      blocked.add(other);
    }
    return blocked;
  }
  async health() {
    const rows = await this.repository.read('SELECT 1 AS ok', [], 'critical-maintenance');
    if (rows?.length !== 1 || rows[0].ok !== 1) throw new FoundationError('SERVICE_UNAVAILABLE', 503);
    return true;
  }
}
