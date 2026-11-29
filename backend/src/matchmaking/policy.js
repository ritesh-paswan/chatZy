import { randomInt } from 'node:crypto';
import { FoundationError } from './validation.js';

export const POLICY = Object.freeze({
  capacity: 1000, onlineAccounts: 2000, connections: 4000, connectionsPerAccount: 4,
  retainedAccounts: 5000, recovery: 1000, reservationWorkers: 4, commands: 16,
  searchMs: 120000, reservationMs: 5000, operationMs: 8000, skipMs: 2000,
  recentMs: 60000, recentCount: 32, offlineMs: 300000,
  candidates: 10, batch: 100, sliceMs: 5, retryMs: 250, sweepMs: 1000
});

// Only memory/admission ceilings may be lowered for isolated compositions.
export function policyLimits(overrides = {}) {
  const allowed = ['capacity', 'onlineAccounts', 'connections', 'connectionsPerAccount',
    'retainedAccounts', 'recovery', 'reservationWorkers', 'commands'];
  if (!overrides || Object.getPrototypeOf(overrides) !== Object.prototype) throw new FoundationError('ENGINE_CONFIGURATION_INVALID', 500);
  for (const [key, value] of Object.entries(overrides)) {
    if (!allowed.includes(key) || !Number.isSafeInteger(value) || value < 1 || value > POLICY[key]) throw new FoundationError('ENGINE_CONFIGURATION_INVALID', 500);
  }
  return Object.freeze({ ...POLICY, ...overrides });
}

export class TokenBudget {
  constructor(rate, burst, now) { this.maximum = rate; this.rate = rate / 1000; this.burst = burst; this.now = now; this.tokens = burst; this.at = now(); this.window = []; }
  refill() {
    const at = this.now();
    if (!Number.isFinite(at) || at < this.at) throw new FoundationError('ENGINE_CLOCK_INVALID', 500);
    this.tokens = Math.min(this.burst, this.tokens + (at - this.at) * this.rate); this.at = at;
    while (this.window.length && this.window[0] <= at - 1000) this.window.shift();
  }
  take(count = 1) {
    this.refill();
    if (!Number.isSafeInteger(count) || count < 1 || count > this.burst) throw new FoundationError('ENGINE_CONFIGURATION_INVALID', 500);
    if (this.tokens + 1e-9 < count || this.window.length + count > this.maximum) return false;
    this.tokens = Math.max(0, this.tokens - count);
    for (let n = 0; n < count; n++) this.window.push(this.at);
    return true;
  }
  wait(count = 1) { this.refill(); return Math.max(0, Math.ceil((count - this.tokens) / this.rate), this.window.length + count > this.maximum ? this.window[0] + 1000 - this.at : 0); }
}

export function eligibleActor(actor, row, now, domains) {
  return Boolean(row && row.user_id === actor.userId && row.session_id === actor.sessionId
    && row.status === 'active' && Number(row.email_verified) === 1 && Number(row.adult_attested) === 1
    && typeof row.college_domain === 'string' && domains.has(row.college_domain.toLowerCase())
    && row.revoked_at === null && Number.isSafeInteger(Number(row.expires_at))
    && Number(row.expires_at) > now && actor.tokenExpiresAt > now);
}

// Input is already in original-ticket order. Preference never excludes an
// otherwise possible pair; a recent fallback is used only after the full scan.
export class CandidatePool {
  preferred = []; recent = [];
  constructor(anchorId, recentPartners, now) { this.anchorId = anchorId; this.recentPartners = recentPartners; this.now = now; }
  add(candidate, eligible, blocked) {
    if (candidate.userId === this.anchorId || eligible !== true || blocked !== false) return;
    const at = typeof this.now === 'function' ? this.now() : this.now;
    const recent = this.recentPartners.some(entry => entry.userId === candidate.userId && at < entry.at + POLICY.recentMs);
    const pool = recent ? this.recent : this.preferred;
    // At most 32 recent partners exist. Retain those bounded candidates so a
    // preference expiring during the scan can be reclassified at selection.
    if (pool.length < (recent ? POLICY.recentCount : POLICY.candidates)) pool.push(candidate);
  }
  get full() { return this.preferred.length === POLICY.candidates; }
  choose(randomIndex = randomInt) {
    const at = typeof this.now === 'function' ? this.now() : this.now;
    const all = [...this.preferred, ...this.recent].sort((a, b) => a.ticket - b.ticket);
    const isRecent = candidate => this.recentPartners.some(entry => entry.userId === candidate.userId && at < entry.at + POLICY.recentMs);
    const preferred = all.filter(candidate => !isRecent(candidate));
    const pool = (preferred.length ? preferred : all).slice(0, POLICY.candidates);
    if (!pool.length) return null;
    const index = randomIndex(pool.length);
    if (!Number.isSafeInteger(index) || index < 0 || index >= pool.length) throw new FoundationError('ENGINE_RANDOM_INVALID', 500);
    return pool[index];
  }
}
