import { randomUUID } from 'node:crypto';
import {
  normalizeCollegeDomain, normalizeCollegeDomains, normalizeEmail,
  OTP_RESEND_COOLDOWN_MS, OTP_WINDOW_MS
} from '../auth-utils.js';
import { DatabaseAdmission } from '../db-admission.js';
import { withDeadline, currentDeadline, sqlCall, recordCommit } from './deadline.js';
import { FoundationError, fail, uuid, integer, pair, actorContext, matchRow, reportRow, reportProjection, CATEGORIES, END_REASONS, DAY } from './validation.js';

const unique = values => [...new Set(values.map(uuid))].sort();
const participants = row => [row.user_a_id, row.user_b_id];

// Persistent foundation only: no queue, scheduler, ownership registry or room operations.
export class MatchmakingRepository {
  #admins;
  constructor({ pool, admission = new DatabaseAdmission(pool), deploymentId, serverEpoch = randomUUID(), collegeDomains, adminUserIds = [], now = Date.now, publicationProof = () => false, actorGuard = () => true, engine = 'tidb', operationTimeoutMs = 3000, sqlOperationTimeoutMs = operationTimeoutMs, operationDeadlineMs = 8000, monotonicNow = () => performance.now(), timers = { setTimeout, clearTimeout } }) {
    this.admission = admission; this.scope = uuid(deploymentId); this.epoch = uuid(serverEpoch);
    if (!Array.isArray(collegeDomains) || !collegeDomains.length
      || collegeDomains.some(value => typeof value !== 'string' || /\s/.test(value) || normalizeCollegeDomain(value) === null)
      || !['tidb', 'mysql'].includes(engine)) fail('FOUNDATION_CONFIGURATION_INVALID', 500);
    this.domains = new Set(normalizeCollegeDomains(collegeDomains));
    this.#admins = new Set(adminUserIds.map(uuid));
    this.now = now; this.proof = publicationProof; this.actorGuard = actorGuard; this.engine = engine; this.timeout = integer(sqlOperationTimeoutMs, 1, 3000); this.monotonicNow = monotonicNow;
    this.operationDeadlineMs = integer(operationDeadlineMs, 1, 8000); this.timers = timers;
  }
  withDeadline(options, work) {
    return withDeadline({ timeoutMs: this.operationDeadlineMs, now: () => this.monotonicNow(), timers: this.timers, ...options }, work);
  }
  async read(sql, values, lane = 'foreground', textProtocol = false) {
    return this.withDeadline({}, () => this.admission.run(lane, async (conn, control) => {
      try { return (await sqlCall({ timeoutMs: this.timeout, control, run: timeout => (textProtocol ? conn.query({ sql, timeout }, values) : conn.execute({ sql, timeout }, values)) }))[0]; }
      catch (error) { try { await control.destroy(); } catch {} if (error instanceof FoundationError) throw error; fail('SERVICE_UNAVAILABLE', 503); }
    }));
  }
  async transaction(lane, operation, work) {
    return this.withDeadline({}, () => this.admission.run(lane, async (conn, control) => {
      let phase = 'begin', wrote = false, committed = false;
      const call = (method, sql, values = [], { write = false, commit = false, cleanup = false } = {}) => sqlCall({
        timeoutMs: this.timeout, control, cleanup,
        run: timeout => { if (write) wrote = true; if (commit) phase = 'commit'; return conn[method]({ sql, timeout }, values); },
        onResult: () => { if (commit) { committed = true; if (wrote) recordCommit(operation); } }
      });
      const tx = {
        checks: [],
        q: async (sql, values = []) => (await call('execute', sql, values))[0],
        // This TiDB version rejects binary prepared LIMIT arguments. mysql2 query()
        // safely escapes the same placeholders through its text protocol instead.
        page: async (sql, values = []) => (await call('query', sql, values))[0],
        write: async (sql, values = []) => (await call('execute', sql, values, { write: true }))[0]
      };
      try {
        await call('query', this.engine === 'tidb' ? 'BEGIN PESSIMISTIC' : 'START TRANSACTION');
        phase = 'work'; const result = await work(tx);
        for (const check of tx.checks) check();
        currentDeadline().check();
        await call('query', 'COMMIT', [], { commit: true }); phase = 'done';
        return result;
      } catch (error) {
        try { await control.settle(); } catch { /* Keep disposal/unknown ownership quarantined. */ }
        let uncertain = (phase === 'commit' || control.disposed()) && wrote;
        if (phase === 'commit') { try { await control.destroy(); } catch {} }
        if (phase !== 'commit' && !control.disposed()) {
          try { await call('query', 'ROLLBACK', [], { cleanup: true }); }
          catch { uncertain = wrote; try { await control.destroy(); } catch {} }
        }
        if (uncertain) {
          try { await control.destroy(); } catch {}
          throw new FoundationError('WRITE_OUTCOME_UNKNOWN', 503, { operation, outcome: committed ? 'COMMITTED' : 'UNKNOWN' });
        }
        if (error instanceof FoundationError) throw error;
        if (error.code === 'ER_DUP_ENTRY') fail('OPERATION_ID_REUSED', 409);
        fail('SERVICE_UNAVAILABLE', 503);
      }
    }));
  }
  async lockUsers(tx, ids) {
    const users = new Map();
    for (const id of unique(ids)) {
      const [row] = await tx.q('SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE', [id]);
      users.set(id, row || null);
    }
    return users;
  }
  async lockSessions(tx, ids) {
    const sessions = new Map();
    for (const id of unique(ids)) {
      const [row] = await tx.q('SELECT id,user_id,expires_at,revoked_at FROM auth_sessions WHERE id=? FOR UPDATE', [id]);
      sessions.set(id, row || null);
    }
    return sessions;
  }
  authorize(actor, users, sessions, admin = false) {
    actorContext(actor);
    const user = users.get(actor.userId), session = sessions.get(actor.sessionId), now = this.now();
    if (!user || !session || session.user_id !== actor.userId || session.revoked_at !== null || Number(session.expires_at) <= now || actor.tokenExpiresAt <= now || !Number.isSafeInteger(Number(session.expires_at))) fail('UNAUTHORIZED_SESSION', 401);
    if (user.status !== 'active' || Number(user.email_verified) !== 1 || Number(user.adult_attested) !== 1 || !this.domains.has(user.college_domain.toLowerCase())) fail('ACCOUNT_INELIGIBLE', 403);
    if (admin && !this.#admins.has(actor.userId)) fail('ADMIN_FORBIDDEN', 403);
    if (this.actorGuard(actor) !== true) fail('SERVICE_UNAVAILABLE', 503);
  }
  async lockActors(tx, ids, actors, { admin = false, extraSessionIds = [] } = {}) {
    actors.forEach(actorContext);
    const users = await this.lockUsers(tx, [...ids, ...actors.map(actor => actor.userId)]);
    const sessions = await this.lockSessions(tx, [...actors.map(actor => actor.sessionId), ...extraSessionIds]);
    const check = () => actors.forEach(actor => this.authorize(actor, users, sessions, admin));
    check(); tx.checks.push(check);
    return { users, sessions };
  }
  async getMatch(id) {
    return this.withDeadline({}, async () => {
    uuid(id); const [row] = await this.read('SELECT * FROM matches WHERE id=? AND deployment_id=?', [id, this.scope]);
    return matchRow(row || null);
    });
  }
  async lockedMatch(tx, id) {
    const [row] = await tx.q('SELECT * FROM matches WHERE id=? AND deployment_id=? FOR UPDATE', [uuid(id), this.scope]);
    if (!row) fail('MATCH_NOT_FOUND', 404);
    return matchRow(row);
  }
  ensureContext(row, original) {
    if (row.user_a_id !== original.user_a_id || row.user_b_id !== original.user_b_id || row.creation_key !== original.creation_key || row.server_epoch !== original.server_epoch) fail('RESOURCE_CHANGED', 409);
  }
  eligibleContext(row, actor, action) {
    if (!participants(row).includes(actor.userId)) fail('MATCH_NOT_FOUND', 404);
    if (row.started_at === null || !['ACTIVE','ENDED'].includes(row.status) || ['ABORTED','UNCERTAIN'].includes(row.publication_state) || row.status === 'ENDED' && this.now() >= row.ended_at + DAY) fail(action === 'block' ? 'BLOCK_NOT_PERMITTED' : 'REPORT_NOT_PERMITTED', 403);
    if (row.publication_state !== 'PUBLISHED' && !(row.publication_state === 'UNPUBLISHED' && row.server_epoch === this.epoch && this.proof(Object.freeze({ ...row })) === true)) fail(action === 'block' ? 'BLOCK_NOT_PERMITTED' : 'REPORT_NOT_PERMITTED', 403);
  }
  async promoteProof(tx, row) {
    if (row.publication_state === 'PUBLISHED') return;
    if (row.publication_state !== 'UNPUBLISHED' || row.server_epoch !== this.epoch || this.proof(Object.freeze({ ...row })) !== true) fail('PUBLICATION_PROOF_REQUIRED', 409);
    await tx.write("UPDATE matches SET publication_state='PUBLISHED' WHERE id=? AND deployment_id=? AND publication_state='UNPUBLISHED'", [row.id, this.scope]);
    row.publication_state = 'PUBLISHED';
    tx.checks.push(() => { if (this.proof(Object.freeze({ ...row })) !== true) fail('PUBLICATION_PROOF_REQUIRED', 409); });
  }
  async safetyContext(actor, matchId, action = 'report') {
    return this.withDeadline({}, async () => {
    actorContext(actor); const initial = await this.getMatch(matchId);
    if (!initial || !participants(initial).includes(actor.userId)) fail('MATCH_NOT_FOUND', 404);
    return this.transaction('foreground', { kind: 'context', matchId }, async tx => {
      await this.lockActors(tx, participants(initial), [actor]);
      const row = await this.lockedMatch(tx, matchId); this.ensureContext(row, initial); this.eligibleContext(row, actor, action);
      return { matchId, counterpartId: participants(row).find(id => id !== actor.userId) };
    });
    });
  }
  async currentEligibility(actors) {
    return this.withDeadline({}, async () => {
    return this.transaction('foreground', { kind: 'eligibility' }, async tx => {
      await this.lockActors(tx, actors.map(actor => actor.userId), actors); return true;
    });
    });
  }
  async reciprocalBlock(a, b) {
    return this.withDeadline({}, async () => {
    pair(a, b);
    const rows = await this.read('SELECT blocker_id FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?) LIMIT 1', [a, b, b, a]);
    return rows.length > 0;
    });
  }
  async createPending({ id, creationKey, actors, createdAt = this.now() }) {
    return this.withDeadline({}, async () => {
    uuid(id); uuid(creationKey); integer(createdAt); if (!Array.isArray(actors) || actors.length !== 2) fail('INVALID_PARTICIPANTS'); actors.forEach(actorContext);
    const ids = pair(actors[0].userId, actors[1].userId);
    return this.transaction('background', { kind: 'create', id, creationKey, userIds: ids, deploymentId: this.scope }, async tx => {
      await this.lockActors(tx, ids, actors);
      const [existing] = await tx.q('SELECT * FROM matches WHERE creation_key=? FOR UPDATE', [creationKey]);
      if (existing) {
        if (existing.id !== id || existing.deployment_id !== this.scope || existing.server_epoch !== this.epoch || participants(existing).join() !== ids.join()) fail('OPERATION_ID_REUSED', 409);
        return matchRow(existing);
      }
      const conflicts = await tx.q("SELECT id FROM matches WHERE deployment_id=? AND status IN ('PENDING','ACTIVE') AND (user_a_id IN (?,?) OR user_b_id IN (?,?)) ORDER BY id FOR UPDATE", [this.scope, ...ids, ...ids]);
      if (conflicts.length) fail('ACCOUNT_ALREADY_PENDING_OR_ACTIVE', 409);
      const blocks = await tx.q('SELECT blocker_id FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?) FOR UPDATE', [ids[0], ids[1], ids[1], ids[0]]);
      if (blocks.length) fail('PAIR_BLOCKED', 403);
      await tx.write("INSERT INTO matches (id,creation_key,deployment_id,server_epoch,user_a_id,user_b_id,status,publication_state,created_at,started_at,ended_at,end_reason) VALUES (?,?,?,?,?,?,'PENDING','UNPUBLISHED',?,NULL,NULL,NULL)", [id, creationKey, this.scope, this.epoch, ...ids, createdAt]);
      return matchRow({ id, creation_key: creationKey, deployment_id: this.scope, server_epoch: this.epoch, user_a_id: ids[0], user_b_id: ids[1], status: 'PENDING', publication_state: 'UNPUBLISHED', created_at: createdAt, started_at: null, ended_at: null, end_reason: null });
    });
    });
  }
  async activate(matchId, actors) {
    return this.withDeadline({}, async () => {
    const initial = await this.getMatch(matchId); if (!initial) fail('MATCH_NOT_FOUND', 404);
    if (!Array.isArray(actors) || actors.length !== 2 || pair(...actors.map(actor => actorContext(actor).userId)).join() !== participants(initial).join()) fail('INVALID_PARTICIPANTS');
    return this.transaction('background', { kind: 'activate', matchId, userIds: participants(initial) }, async tx => {
      await this.lockActors(tx, participants(initial), actors);
      const row = await this.lockedMatch(tx, matchId); this.ensureContext(row, initial);
      if (row.server_epoch !== this.epoch || row.publication_state !== 'UNPUBLISHED' || row.status !== 'PENDING') fail('INVALID_STATE', 409);
      const blocks = await tx.q('SELECT blocker_id FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?) FOR UPDATE', [row.user_a_id, row.user_b_id, row.user_b_id, row.user_a_id]);
      if (blocks.length) fail('PAIR_BLOCKED', 403);
      const now = integer(this.now()); if (now < row.created_at) fail('INVALID_PAYLOAD');
      await tx.write("UPDATE matches SET status='ACTIVE',started_at=? WHERE id=? AND deployment_id=? AND status='PENDING' AND publication_state='UNPUBLISHED'", [now, matchId, this.scope]);
      return matchRow({ ...row, status: 'ACTIVE', started_at: now });
    });
    });
  }
  async markPublished(matchId) {
    return this.withDeadline({}, async () => {
    const initial = await this.getMatch(matchId); if (!initial) fail('MATCH_NOT_FOUND', 404);
    return this.transaction('background', { kind: 'publication', matchId, userIds: participants(initial) }, async tx => {
      await this.lockUsers(tx, participants(initial));
      const row = await this.lockedMatch(tx, matchId); this.ensureContext(row, initial);
      if (row.started_at === null || !['ACTIVE','ENDED'].includes(row.status)) fail('INVALID_STATE', 409);
      await this.promoteProof(tx, row); return row;
    });
    });
  }
  async terminate(matchId, reason, { disposition = null, endedAt = this.now() } = {}) {
    return this.withDeadline({}, async () => {
    if (!END_REASONS.includes(reason) || disposition !== null && !['ABORTED','UNCERTAIN'].includes(disposition)) fail('INVALID_PAYLOAD'); integer(endedAt);
    const initial = await this.getMatch(matchId); if (!initial) fail('MATCH_NOT_FOUND', 404);
    return this.transaction('critical-maintenance', { kind: 'terminate', matchId, userIds: participants(initial) }, async tx => {
      await this.lockUsers(tx, participants(initial)); const row = await this.lockedMatch(tx, matchId); this.ensureContext(row, initial);
      if (row.publication_state === 'PUBLISHED' && disposition !== null || ['ABORTED','UNCERTAIN'].includes(row.publication_state) && disposition !== null && disposition !== row.publication_state) fail('INVALID_STATE', 409);
      if (row.status === 'ENDED') {
        if (row.publication_state === 'UNPUBLISHED' && disposition) {
          await tx.write("UPDATE matches SET publication_state=? WHERE id=? AND deployment_id=? AND status='ENDED' AND publication_state='UNPUBLISHED'", [disposition, matchId, this.scope]); row.publication_state = disposition;
        }
        return row;
      }
      const state = disposition ?? row.publication_state;
      const next = matchRow({ ...row, status: 'ENDED', ended_at: endedAt, end_reason: reason, publication_state: state });
      await tx.write("UPDATE matches SET status='ENDED',ended_at=?,end_reason=?,publication_state=? WHERE id=? AND deployment_id=? AND status IN ('PENDING','ACTIVE')", [endedAt, reason, state, matchId, this.scope]);
      return next;
    });
    });
  }
  async reconcileCreation({ creationKey, userIds }) {
    return this.withDeadline({}, async () => {
    uuid(creationKey); const ids = pair(...userIds);
    return this.transaction('critical-maintenance', { kind: 'read-create-outcome', creationKey }, async tx => {
      await this.lockUsers(tx, ids);
      const [row] = await tx.q('SELECT * FROM matches WHERE creation_key=? AND deployment_id=? FOR UPDATE', [creationKey, this.scope]);
      if (row && participants(row).join() !== ids.join()) fail('RESOURCE_CHANGED', 409);
      return { outcome: row ? 'PRESENT' : 'ABSENT', match: matchRow(row || null) };
    });
    });
  }
  async block(actor, matchId) {
    return this.withDeadline({}, async () => {
    const initial = await this.getMatch(matchId); actorContext(actor);
    if (!initial || !participants(initial).includes(actor.userId)) fail('MATCH_NOT_FOUND', 404);
    const subject = participants(initial).find(id => id !== actor.userId);
    return this.transaction('foreground', { kind: 'block', matchId, blockerId: actor.userId, blockedId: subject, actorId: actor.userId, actorSessionId: actor.sessionId }, async tx => {
      await this.lockActors(tx, participants(initial), [actor]);
      const row = await this.lockedMatch(tx, matchId); this.ensureContext(row, initial); this.eligibleContext(row, actor, 'block');
      const [existing] = await tx.q('SELECT created_at FROM user_blocks WHERE blocker_id=? AND blocked_id=? FOR UPDATE', [actor.userId, subject]);
      if (existing) { await this.promoteProof(tx, row); return { matchId, created: false, createdAt: Number(existing.created_at) }; }
      const [count] = await tx.q('SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=?', [actor.userId]);
      if (Number(count.n) >= 1000) fail('BLOCK_LIMIT_REACHED', 409);
      await this.promoteProof(tx, row);
      const createdAt = integer(this.now());
      await tx.write('INSERT INTO user_blocks (blocker_id,blocked_id,created_at) VALUES (?,?,?)', [actor.userId, subject, createdAt]);
      return { matchId, created: true, createdAt };
    });
    });
  }
  async report(actor, matchId, category, { reportId = randomUUID() } = {}) {
    return this.withDeadline({}, async () => {
    actorContext(actor); uuid(reportId); if (!CATEGORIES.includes(category)) fail('INVALID_PAYLOAD');
    const initial = await this.getMatch(matchId); if (!initial || !participants(initial).includes(actor.userId)) fail('MATCH_NOT_FOUND', 404);
    const subject = participants(initial).find(id => id !== actor.userId);
    return this.transaction('foreground', { kind: 'report', reportId, matchId, reporterId: actor.userId, subjectId: subject, actorId: actor.userId, actorSessionId: actor.sessionId }, async tx => {
      await this.lockActors(tx, participants(initial), [actor]);
      const row = await this.lockedMatch(tx, matchId); this.ensureContext(row, initial); this.eligibleContext(row, actor, 'report');
      const [existing] = await tx.q('SELECT * FROM user_reports WHERE reporter_id=? AND match_id=? FOR UPDATE', [actor.userId, matchId]);
      if (existing) {
        if (existing.subject_id !== subject || existing.reporter_id !== actor.userId || existing.match_id !== matchId) fail('RESOURCE_CHANGED', 409);
        await this.promoteProof(tx, row); return { created: false, report: reportProjection(existing) };
      }
      const now = integer(this.now());
      const [counts] = await tx.q('SELECT SUM(created_at>?) AS recent,COUNT(*) AS daily FROM user_reports WHERE reporter_id=? AND created_at>?', [now - 600000, actor.userId, now - DAY]);
      if (Number(counts.recent) >= 3 || Number(counts.daily) >= 10) fail('RATE_LIMIT_EXCEEDED', 429);
      await this.promoteProof(tx, row);
      await tx.write("INSERT INTO user_reports (id,match_id,reporter_id,subject_id,category,status,created_at,reviewed_at,reviewed_by,resolution,review_version,last_review_key) VALUES (?,?,?,?,?,'OPEN',?,NULL,NULL,NULL,0,NULL)", [reportId, matchId, actor.userId, subject, category, now]);
      return { created: true, report: reportProjection({ id: reportId, match_id: matchId, reporter_id: actor.userId, subject_id: subject, category, status: 'OPEN', created_at: now, reviewed_at: null, reviewed_by: null, resolution: null, review_version: 0, last_review_key: null }) };
    });
    });
  }
  async reportContext(reportId, lane = 'foreground') {
    return this.withDeadline({}, async () => {
    uuid(reportId);
    const [row] = await this.read('SELECT r.*,m.user_a_id,m.user_b_id,m.creation_key,m.server_epoch FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE r.id=? AND m.deployment_id=?', [reportId, this.scope], lane);
    if (!row || !participants(row).includes(row.reporter_id) || !participants(row).includes(row.subject_id) || row.reporter_id === row.subject_id) fail('REPORT_NOT_FOUND', 404);
    return reportRow(row);
    });
  }
  async adminContext(actor, reportId, lane = 'foreground') {
    return this.withDeadline({}, async () => {
    actorContext(actor);
    return this.transaction(lane, { kind: 'admin-context', reportId }, async tx => {
      await this.lockActors(tx, [actor.userId], [actor], { admin: true });
      const [row] = await tx.q('SELECT r.*,m.user_a_id,m.user_b_id FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE r.id=? AND m.deployment_id=?', [uuid(reportId), this.scope]);
      if (!row || !participants(row).includes(row.reporter_id) || !participants(row).includes(row.subject_id) || row.reporter_id === row.subject_id) fail('REPORT_NOT_FOUND', 404);
      reportRow(row);
      return { subjectId: row.subject_id, matchId: row.match_id };
    });
    });
  }
  async listReports(actor, { limit = 25, status = null, after = null } = {}) {
    return this.withDeadline({}, async () => {
    integer(limit, 1, 25); if (status !== null && !['OPEN','REVIEWING','RESOLVED','DISMISSED'].includes(status)) fail('INVALID_PAYLOAD');
    if (after) { integer(after.createdAt); uuid(after.reportId); }
    return this.transaction('foreground', { kind: 'admin-list' }, async tx => {
      await this.lockActors(tx, [actor.userId], [actor], { admin: true });
      const clauses = ['m.deployment_id=?'], values = [this.scope];
      if (status) { clauses.push('r.status=?'); values.push(status); }
      if (after) { clauses.push('(r.created_at>? OR (r.created_at=? AND r.id>?))'); values.push(after.createdAt, after.createdAt, after.reportId); }
      const rows = await tx.page('SELECT r.* FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE ' + clauses.join(' AND ') + ' ORDER BY r.created_at,r.id LIMIT ?', [...values, limit + 1]);
      return { reports: rows.slice(0, limit).map(reportProjection), hasMore: rows.length > limit };
    });
    });
  }
  async review(actor, reportId, { operationId, expectedReviewVersion, status, resolution }) {
    return this.withDeadline({}, async () => {
    actorContext(actor); uuid(reportId); uuid(operationId); integer(expectedReviewVersion, 0, Number.MAX_SAFE_INTEGER - 1);
    if (status === 'REVIEWING' ? resolution !== null : status === 'RESOLVED' ? !['no_action','account_suspended'].includes(resolution) : status === 'DISMISSED' ? resolution !== 'dismissed' : true) fail('INVALID_PAYLOAD');
    const suspend = resolution === 'account_suspended', lane = suspend ? 'critical-interactive' : 'foreground';
    const initial = await this.reportContext(reportId, lane);
    return this.transaction(lane, { kind: 'review', reportId, operationId, expectedReviewVersion, actorId: actor.userId, actorSessionId: actor.sessionId, userIds: unique([...participants(initial), actor.userId]) }, async tx => {
      const users = await this.lockUsers(tx, [...participants(initial), actor.userId]);
      const subjectSessions = suspend ? await tx.q('SELECT id FROM auth_sessions WHERE user_id=? ORDER BY id', [initial.subject_id]) : [];
      const sessions = await this.lockSessions(tx, [actor.sessionId, ...subjectSessions.map(row => row.id)]);
      const check = () => this.authorize(actor, users, sessions, true); check(); tx.checks.push(check);
      const match = await this.lockedMatch(tx, initial.match_id);
      const [row] = await tx.q('SELECT * FROM user_reports WHERE id=? AND match_id=? FOR UPDATE', [reportId, initial.match_id]);
      if (!row || row.reporter_id !== initial.reporter_id || row.subject_id !== initial.subject_id || participants(match).join() !== participants(initial).join()) fail('RESOURCE_CHANGED', 409);
      reportRow(row);
      if (suspend && row.subject_id === actor.userId) fail('SELF_SUSPENSION_NOT_ALLOWED', 409);
      if (row.last_review_key === operationId) {
        if (Number(row.review_version) !== expectedReviewVersion + 1 || row.status !== status || row.resolution !== resolution || row.reviewed_by !== null && row.reviewed_by !== actor.userId) fail('OPERATION_ID_REUSED', 409);
        return { applied: false, report: reportProjection(row), operationId };
      }
      if (Number(row.review_version) !== expectedReviewVersion) fail('REVIEW_CONFLICT', 409);
      if (!['OPEN','REVIEWING'].includes(row.status) || row.status === 'REVIEWING' && status === 'REVIEWING') fail('INVALID_STATE', 409);
      if (!users.get(row.subject_id)) fail('RESOURCE_CHANGED', 409);
      const now = integer(this.now()), terminal = status !== 'REVIEWING';
      // The actor is checked before the operation changes its locked subject snapshots.
      if (suspend) {
        await tx.write("UPDATE users SET status='disabled' WHERE id=?", [row.subject_id]);
        await tx.write('UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,?) WHERE user_id=?', [now, row.subject_id]);
      }
      await tx.write('UPDATE user_reports SET status=?,reviewed_at=?,reviewed_by=?,resolution=?,review_version=review_version+1,last_review_key=? WHERE id=? AND review_version=?', [status, terminal ? now : null, terminal ? actor.userId : null, resolution, operationId, reportId, expectedReviewVersion]);
      return { applied: true, operationId, report: reportProjection({ ...row, status, reviewed_at: terminal ? now : null, reviewed_by: terminal ? actor.userId : null, resolution, review_version: expectedReviewVersion + 1, last_review_key: operationId }), suspendedAccountId: suspend ? row.subject_id : null };
    });
    });
  }
  async reconcileSafety(operation) {
    return this.withDeadline({}, async () => {
    const { kind } = operation;
    if (!['block','report','review'].includes(kind)) fail('INVALID_PAYLOAD');
    const initial = kind === 'review' ? await this.reportContext(operation.reportId) : await this.getMatch(operation.matchId);
    if (!initial) fail('MATCH_NOT_FOUND', 404);
    const matchId = kind === 'review' ? initial.match_id : initial.id;
    if (kind === 'report' && (!participants(initial).includes(uuid(operation.reporterId)) || !participants(initial).includes(uuid(operation.subjectId)) || operation.reporterId === operation.subjectId)) fail('INVALID_PAYLOAD');
    if (kind === 'review') { uuid(operation.operationId); integer(operation.expectedReviewVersion, 0, Number.MAX_SAFE_INTEGER - 1); }
    const ids = [...participants(initial), ...(operation.actorId ? [uuid(operation.actorId)] : [])];
    return this.transaction('critical-maintenance', { kind: 'read-safety-outcome', matchId }, async tx => {
      await this.lockUsers(tx, ids);
      if (operation.actorSessionId) await this.lockSessions(tx, [operation.actorSessionId]);
      const current = await this.lockedMatch(tx, matchId); this.ensureContext(current, initial);
      if (kind === 'block') {
        if (!participants(initial).includes(operation.blockerId) || !participants(initial).includes(operation.blockedId) || operation.blockerId === operation.blockedId) fail('INVALID_PAYLOAD');
        const [row] = await tx.q('SELECT created_at FROM user_blocks WHERE blocker_id=? AND blocked_id=? FOR UPDATE', [operation.blockerId, operation.blockedId]);
        return { outcome: row ? 'PRESENT' : 'ABSENT', createdAt: row ? Number(row.created_at) : null };
      }
      const [row] = kind === 'report'
        ? await tx.q('SELECT * FROM user_reports WHERE reporter_id=? AND match_id=? FOR UPDATE', [uuid(operation.reporterId), matchId])
        : await tx.q('SELECT * FROM user_reports WHERE id=? AND match_id=? FOR UPDATE', [uuid(operation.reportId), matchId]);
      if (kind === 'report' && row && row.subject_id !== operation.subjectId) fail('RESOURCE_CHANGED', 409);
      if (kind === 'review') {
        const outcome = row?.last_review_key === operation.operationId && Number(row.review_version) === operation.expectedReviewVersion + 1 ? 'PRESENT' : Number(row?.review_version) > operation.expectedReviewVersion ? 'SUPERSEDED' : 'ABSENT';
        return { outcome, report: row ? reportProjection(row) : null };
      }
      return { outcome: row ? 'PRESENT' : 'ABSENT', report: row ? reportProjection(row) : null };
    });
    });
  }
  async staleCandidates(limit = 100) {
    return this.withDeadline({}, async () => {
    integer(limit, 1, 100);
    const rows = await this.read("SELECT id FROM matches WHERE deployment_id=? AND server_epoch<>? AND (status IN ('PENDING','ACTIVE') OR (status='ENDED' AND publication_state='UNPUBLISHED')) ORDER BY id LIMIT ?", [this.scope, this.epoch, limit], 'critical-maintenance', true);
    return rows.map(row => row.id);
    });
  }
  async classifyInterrupted(matchId) {
    return this.withDeadline({}, async () => {
    const initial = await this.getMatch(matchId); if (!initial) fail('MATCH_NOT_FOUND', 404);
    return this.transaction('critical-maintenance', { kind: 'classify', matchId }, async tx => {
      await this.lockUsers(tx, participants(initial)); const row = await this.lockedMatch(tx, matchId); this.ensureContext(row, initial);
      if (row.server_epoch === this.epoch) fail('CURRENT_EPOCH_NOT_STALE', 409);
      if (row.status === 'ENDED' && row.publication_state !== 'UNPUBLISHED') return row;
      const disposition = row.publication_state === 'PUBLISHED' ? 'PUBLISHED' : row.status === 'PENDING' ? 'ABORTED' : 'UNCERTAIN';
      const endedAt = row.ended_at ?? integer(this.now()), reason = row.end_reason ?? 'server_restart';
      const next = matchRow({ ...row, status: 'ENDED', publication_state: disposition, ended_at: endedAt, end_reason: reason });
      await tx.write("UPDATE matches SET status='ENDED',publication_state=?,ended_at=COALESCE(ended_at,?),end_reason=COALESCE(end_reason,?) WHERE id=? AND deployment_id=?", [disposition, endedAt, reason, matchId, this.scope]);
      return next;
    });
    });
  }
  async retentionCandidates(limit = 100) {
    return this.withDeadline({}, async () => {
    integer(limit, 1, 100); const now = this.now();
    const reports = await this.read("SELECT r.id FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE m.deployment_id=? AND r.status IN ('RESOLVED','DISMISSED') AND r.created_at<=? ORDER BY r.id LIMIT ?", [this.scope, now - 90 * DAY, limit], 'background', true);
    const remaining = limit - reports.length;
    const matches = remaining ? await this.read("SELECT m.id FROM matches m WHERE m.deployment_id=? AND m.status='ENDED' AND m.publication_state<>'UNPUBLISHED' AND m.ended_at<=? AND NOT EXISTS (SELECT 1 FROM user_reports r WHERE r.match_id=m.id) ORDER BY m.id LIMIT ?", [this.scope, now - 30 * DAY, remaining], 'background', true) : [];
    return { reportIds: reports.map(row => row.id), matchIds: matches.map(row => row.id) };
    });
  }
  async escalationCandidates(limit = 25) {
    return this.withDeadline({}, async () => {
    integer(limit, 1, 100); const now = this.now();
    const rows = await this.read("SELECT r.* FROM user_reports r JOIN matches m ON m.id=r.match_id WHERE m.deployment_id=? AND r.status IN ('OPEN','REVIEWING') AND r.created_at<=? ORDER BY r.created_at,r.id LIMIT ?", [this.scope, now - 7 * DAY, limit], 'background', true);
    return rows.map(row => ({ ...reportProjection(row), escalation: now >= Number(row.created_at) + 89 * DAY ? 'RETENTION_REVIEW_REQUIRED' : 'REVIEW_OVERDUE' }));
    });
  }
  async purgeRetention({ reportIds = [], matchIds = [] }) {
    return this.withDeadline({}, async () => {
    if (!Array.isArray(reportIds) || !Array.isArray(matchIds) || reportIds.length + matchIds.length > 100) fail('INVALID_PAYLOAD');
    unique([...reportIds, ...matchIds]); let deletedReports = 0, deletedMatches = 0;
    for (const reportId of unique(reportIds)) {
      const initial = await this.reportContext(reportId);
      deletedReports += await this.transaction('background', { kind: 'retain-report', reportId }, async tx => {
        await this.lockUsers(tx, participants(initial));
        const match = await this.lockedMatch(tx, initial.match_id); this.ensureContext(match, initial);
        const [row] = await tx.q('SELECT * FROM user_reports WHERE id=? AND match_id=? FOR UPDATE', [reportId, initial.match_id]);
        if (row) {
          reportRow(row);
          if (row.reporter_id !== initial.reporter_id || row.subject_id !== initial.subject_id) fail('RESOURCE_CHANGED', 409);
        }
        if (!row || !['RESOLVED','DISMISSED'].includes(row.status) || Number(row.created_at) + 90 * DAY > this.now()) return 0;
        const result = await tx.write("DELETE FROM user_reports WHERE id=? AND match_id=? AND status IN ('RESOLVED','DISMISSED') AND created_at<=?", [reportId, initial.match_id, this.now() - 90 * DAY]);
        return result.affectedRows;
      });
    }
    for (const matchId of unique(matchIds)) {
      const initial = await this.getMatch(matchId); if (!initial) continue;
      deletedMatches += await this.transaction('background', { kind: 'retain-match', matchId }, async tx => {
        await this.lockUsers(tx, participants(initial)); const row = await this.lockedMatch(tx, matchId);
        this.ensureContext(row, initial);
        if (row.status !== 'ENDED' || row.publication_state === 'UNPUBLISHED' || row.ended_at + 30 * DAY > this.now()) return 0;
        const retained = await tx.q('SELECT id FROM user_reports WHERE match_id=? ORDER BY id FOR UPDATE', [matchId]);
        if (retained.length) return 0;
        const result = await tx.write("DELETE FROM matches WHERE id=? AND deployment_id=? AND status='ENDED' AND ended_at<=? AND NOT EXISTS (SELECT 1 FROM user_reports WHERE match_id=?)", [matchId, this.scope, this.now() - 30 * DAY, matchId]);
        return result.affectedRows;
      });
    }
    return { deletedReports, deletedMatches };
    });
  }
  async otpRetentionCandidates(limit = 100) {
    return this.withDeadline({}, async () => {
    integer(limit, 1, 100);
    const now = this.now();
    const rows = await this.read(
      'SELECT email FROM verification_otps WHERE expires_at<=? AND sent_window_started_at<=? AND last_sent_at<=? ORDER BY expires_at,email LIMIT ?',
      [now, now - OTP_WINDOW_MS, now - OTP_RESEND_COOLDOWN_MS, limit],
      'background',
      true
    );
    return rows.map(row => row.email);
    });
  }
  async purgeExpiredOtps({ emails = [] } = {}) {
    return this.withDeadline({}, async () => {
    if (!Array.isArray(emails) || emails.length > 100) fail('INVALID_PAYLOAD');
    const uniqueEmails = [];
    const seen = new Set();
    for (const raw of emails) {
      const normalized = normalizeEmail(raw);
      if (!normalized) fail('INVALID_PAYLOAD');
      if (!seen.has(normalized)) {
        seen.add(normalized);
        uniqueEmails.push(normalized);
      }
    }
    uniqueEmails.sort();
    let deletedOtps = 0;
    for (const email of uniqueEmails) {
      deletedOtps += await this.transaction('background', { kind: 'retain-otp' }, async tx => {
        const [row] = await tx.q(
          'SELECT email,expires_at,sent_window_started_at,last_sent_at FROM verification_otps WHERE email=? FOR UPDATE',
          [email]
        );
        const now = integer(this.now());
        if (!row || !Number.isSafeInteger(Number(row.expires_at)) || Number(row.expires_at) > now) return 0;
        const windowStart = Number(row.sent_window_started_at);
        const lastSent = Number(row.last_sent_at);
        if ((Number.isSafeInteger(windowStart) && windowStart + OTP_WINDOW_MS > now)
          || (Number.isSafeInteger(lastSent) && lastSent + OTP_RESEND_COOLDOWN_MS > now)) {
          return 0;
        }
        const result = await tx.write(
          'DELETE FROM verification_otps WHERE email=? AND expires_at<=? AND sent_window_started_at<=? AND last_sent_at<=?',
          [email, now, now - OTP_WINDOW_MS, now - OTP_RESEND_COOLDOWN_MS]
        );
        return result.affectedRows;
      });
    }
    return { deletedOtps };
    });
  }
  async sessionRetentionCandidates(limit = 100) {
    return this.withDeadline({}, async () => {
    integer(limit, 1, 100);
    const now = this.now();
    const rows = await this.read(
      'SELECT id FROM auth_sessions WHERE expires_at<=? ORDER BY expires_at,id LIMIT ?',
      [now, limit],
      'background',
      true
    );
    return rows.map(row => row.id);
    });
  }
  async purgeExpiredSessions({ sessionIds = [] } = {}) {
    return this.withDeadline({}, async () => {
    if (!Array.isArray(sessionIds) || sessionIds.length > 100) fail('INVALID_PAYLOAD');
    const uniqueSessions = unique(sessionIds);
    let deletedSessions = 0;
    for (const sessionId of uniqueSessions) {
      const [initial] = await this.read(
        'SELECT id,user_id,expires_at FROM auth_sessions WHERE id=?',
        [sessionId],
        'background'
      );
      if (!initial || !Number.isSafeInteger(Number(initial.expires_at)) || Number(initial.expires_at) > this.now()) {
        continue;
      }
      deletedSessions += await this.transaction('background', { kind: 'retain-session', sessionId }, async tx => {
        await this.lockUsers(tx, [initial.user_id]);
        const sessions = await this.lockSessions(tx, [sessionId]);
        const row = sessions.get(sessionId);
        if (row && row.user_id !== initial.user_id) fail('RESOURCE_CHANGED', 409);
        const now = integer(this.now());
        if (!row || !Number.isSafeInteger(Number(row.expires_at)) || Number(row.expires_at) > now) return 0;
        const result = await tx.write(
          'DELETE FROM auth_sessions WHERE id=? AND user_id=? AND expires_at<=?',
          [sessionId, initial.user_id, now]
        );
        return result.affectedRows;
      });
    }
    return { deletedSessions };
    });
  }
}
