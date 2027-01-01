import { COOKIE_NAME, inspectSession, sessionIdentity, createSession } from './session.js';
import { SessionFences } from './session-fence.js';
import { FoundationError } from './matchmaking/validation.js';
import { currentDeadline } from './matchmaking/deadline.js';
import { observeDeadline } from './matchmaking/response-deadline.js';

// Explicit isolated composition, sharing the EXISTING JWT verifier and the
// existing repository/admission transaction implementation. No normal mounting.
export function createSessionRuntime({ repository, fences = null }) {
  if (!repository || !(repository.domains instanceof Set) || typeof repository.actorGuard !== 'function') throw new FoundationError('SERVICE_UNAVAILABLE', 503);
  if (!fences) {
    fences = new SessionFences({ now: () => (typeof repository.monotonicNow === 'function' ? repository.monotonicNow() : Date.now()) });
  }
  const priorActorGuard = repository.actorGuard;
  // Compose the approved repository guard as well as inherited deadlines. A
  // late/direct collaborator cannot bypass the shared pre-write session fence.
  repository.actorGuard = actor => fences.allowed(actor) && priorActorGuard(actor) === true;
  const identity = sessionIdentity;
  const persistence = {
    async revoke(actor) {
      try {
        return await repository.transaction('critical-interactive', { kind: 'revoke-session', userId: actor.userId, sessionId: actor.sessionId }, async tx => {
          await repository.lockUsers(tx, [actor.userId]); await repository.lockSessions(tx, [actor.sessionId]);
          await tx.write('UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at, ?) WHERE id=? AND user_id=?', [repository.now(), actor.sessionId, actor.userId]);
        });
      } catch (error) {
        // The unchanged repository distinguishes acknowledged rollback from an
        // issued/lost COMMIT or disposed possible write. Never guess from time.
        if (!['WRITE_OUTCOME_UNKNOWN', 'NOTIFICATION_PENDING'].includes(error.code)) error.revocationOutcome = 'ROLLED_BACK';
        throw error;
      }
    },
    reconcile(actor) {
      return repository.transaction('critical-maintenance', { kind: 'read-session-outcome', userId: actor.userId, sessionId: actor.sessionId }, async tx => {
        const users = await repository.lockUsers(tx, [actor.userId]), sessions = await repository.lockSessions(tx, [actor.sessionId]);
        const u = users.get(actor.userId), s = sessions.get(actor.sessionId);
        const now = repository.now();
        if (!s || s.user_id !== actor.userId || s.revoked_at !== null) return 'REVOKED';
        if (!Number.isSafeInteger(Number(s.expires_at)) || Number(s.expires_at) <= now || !Number.isSafeInteger(actor.tokenExpiresAt) || actor.tokenExpiresAt <= now) return 'REVOKED';
        return u?.status === 'active' && Number(u.email_verified) === 1 && Number(u.adult_attested) === 1 && repository.domains.has(u.college_domain?.toLowerCase()) ? 'VALID' : 'INELIGIBLE';
      });
    }
  };
  async function authorize(token, { lane = 'foreground', matchmaking = true } = {}) {
    const actor = identity(token); if (!actor) return { session: null, code: 'UNAUTHORIZED_SESSION' };
    const phase = fences.status(actor);
    if (phase !== 'OPEN') return { session: null, code: phase === 'REVOKED' ? 'SESSION_REVOKED' : phase === 'INELIGIBLE' ? 'ACCOUNT_INELIGIBLE' : 'SERVICE_UNAVAILABLE' };
    const capture = fences.capture(actor);
    try {
      return await repository.withDeadline({ valid: capture.valid }, async budget => {
        const result = await inspectSession(token, { executor: { execute: async (sql, values) => [await repository.read(sql, values, lane)] }, collegeDomains: matchmaking ? [...repository.domains] : null });
        budget.check(); return result;
      });
    } catch { return { session: null, code: 'SERVICE_UNAVAILABLE' }; }
    finally { capture.release(); }
  }
  const runtime = {
    repository, fences, persistence, identity, authorize, createSession,
    onSessionRevoked: listener => fences.subscribe(change => { if (change.phase === 'REVOKED' || change.phase === 'INELIGIBLE') listener(change.sessionId); }),
    beginSocket(token) {
      const actor = identity(token); if (!actor) throw new FoundationError('UNAUTHORIZED_SESSION', 401);
      const capture = fences.capture(actor), parent = currentDeadline(); let live = true, releaseRequested = false, running = 0;
      const deadline = Math.min(parent?.deadline ?? Infinity, repository.monotonicNow() + 8000);
      const valid = () => live && capture.valid();
      const drain = () => { if (releaseRequested && !running) capture.release(); };
      return Object.freeze({
        run: work => repository.withDeadline({ deadline, valid }, context => {
          running++;
          const pending = Promise.resolve().then(() => { context.check(); return work(context); }).then(value => { context.check(); return value; }).finally(() => { running--; drain(); });
          return observeDeadline(context, pending);
        }),
        cancel: () => { live = false; },
        release: () => { live = false; releaseRequested = true; drain(); }
      });
    },
    sessionFromToken: async token => {
      const result = await authorize(token, { lane: 'authentication', matchmaking: false });
      if (result.code === 'SERVICE_UNAVAILABLE') throw new FoundationError('SERVICE_UNAVAILABLE', 500);
      return result.session;
    },
    revokeSession(token) {
      const actor = identity(token); if (!actor) return Promise.resolve();
      return repository.withDeadline({}, context => observeDeadline(context, fences.revoke(actor, persistence)));
    },
    unresolvedSessions: options => fences.unresolved(options),
    reconcileSession: (actor, options) => fences.reconcile(actor, persistence, options),
    reconcile: (tokenOrActor, options) => {
      const actor = typeof tokenOrActor === 'string' ? identity(tokenOrActor) : tokenOrActor;
      return actor ? fences.reconcile(actor, persistence, options) : Promise.resolve(false);
    },
    async reconcilePending({ limit = 16 } = {}) {
      const items = fences.unresolved({ limit: Math.min(limit, fences.maxRecoveries), dueOnly: true });
      let resolved = 0, failed = 0;
      for (const entry of items) {
        try {
          const ok = await fences.reconcile(entry, persistence, { respectBackoff: true });
          if (ok) resolved++;
        } catch {
          failed++;
        }
      }
      const gauges = fences.recoveryGauges();
      return { attempted: items.length, resolved, failed, remaining: gauges.unknown, exhausted: gauges.exhausted };
    },
    async requireAuth(req, res, next) {
      try {
        const result = await authorize(req.cookies?.[COOKIE_NAME], { lane: 'authentication', matchmaking: true });
        if (result.code === 'SERVICE_UNAVAILABLE') throw new FoundationError('SERVICE_UNAVAILABLE', 500);
        const session = result.session;
        if (!session) return res.status(401).json({ error: 'Unauthorized' });
        req.user = session.user;
        req.sessionId = session.id;
        next();
      } catch (error) { next(error); }
    }
  };
  return Object.freeze(runtime);
}
