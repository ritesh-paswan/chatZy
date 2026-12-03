import { FoundationError } from './validation.js';

// Observe once; retain the original work promise and resource owner after an
// early handler response. This module constructs no application/database state.
export function observeDeadline(context, pending) {
  let timer, unsubscribe;
  const timeout = new Promise((_, reject) => {
    const stop = error => reject(error);
    timer = context.timers.setTimeout(() => { const error = new FoundationError('SERVICE_UNAVAILABLE', 503); context.cancel(error); stop(error); }, Math.max(0, context.deadline - context.now()));
    unsubscribe = context.subscribe(stop);
  });
  return Promise.race([pending, timeout]).finally(() => { context.timers.clearTimeout(timer); unsubscribe?.(); });
}
