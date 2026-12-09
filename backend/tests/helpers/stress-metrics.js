// Offline test observations only. No production policy or timing is overridden.
export const PHASE_MS = Object.freeze({ warmup: 30_000, steady: 120_000, churn: 60_000, cleanup: 60_000 });
export const TIERS = Object.freeze([10, 50, 100, 250]);
export const MAX_OPERATIONS = 30_000;

export function seededRandom(seed) {
  let value = seed >>> 0;
  return maximum => {
    if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error('Invalid random bound.');
    value += 0x6d2b79f5;
    let x = value;
    x = Math.imul(x ^ x >>> 15, x | 1);
    x ^= x + Math.imul(x ^ x >>> 7, x | 61);
    return ((x ^ x >>> 14) >>> 0) % maximum;
  };
}

export function distribution(values) {
  if (values.some(x => !Number.isFinite(x) || x < 0)) throw new Error('Invalid measurement.');
  const sorted = [...values].sort((a, b) => a - b);
  const rank = q => sorted.length ? sorted[Math.ceil(sorted.length * q) - 1] : null;
  return { n: sorted.length, p50: rank(.5), p95: rank(.95), p99: rank(.99), maximum: sorted.at(-1) ?? null };
}

export function boundedPush(array, item, maximum = MAX_OPERATIONS) {
  if (array.length >= maximum) throw new Error('OBSERVATION_BUDGET');
  array.push(item);
}

// Inputs are measured ten-second windows. Model SQL thresholds are labelled
// separately; they cannot establish real-database latency or lock behaviour.
export class AbortGuard {
  slowWindows = 0;
  check({ invariant = true, rss, baselineRSS = null, cpuPercent, loopP95, modelSQLP95 = null,
    modelTimeoutsLastMinute = 0, outcomes = [], operations = 0, elapsedMs = 0, ceilingMs = Infinity }) {
    if (!invariant) return 'SAFETY_INVARIANT';
    if (rss > 512 * 1024 ** 2) return 'RSS_ABSOLUTE';
    if (baselineRSS !== null && rss - baselineRSS > 128 * 1024 ** 2) return 'RSS_GROWTH';
    if (cpuPercent > 85) return 'CPU_TEN_SECOND_WINDOW';
    if (loopP95 > 100) return 'EVENT_LOOP_TEN_SECOND_WINDOW';
    if (outcomes.length >= 50 && outcomes.filter(x => x === 'unexpected').length / outcomes.length > .02) return 'UNEXPECTED_OUTCOMES';
    if (modelTimeoutsLastMinute >= 5) return 'MODEL_SQL_TIMEOUTS';
    if (modelSQLP95 !== null) this.slowWindows = modelSQLP95 > 1000 ? this.slowWindows + 1 : 0;
    if (this.slowWindows >= 3) return 'MODEL_SQL_THREE_SLOW_WINDOWS';
    if (operations >= MAX_OPERATIONS) return 'OPERATION_BUDGET';
    if (elapsedMs >= ceilingMs) return 'ELAPSED_BUDGET';
    return null;
  }
}
