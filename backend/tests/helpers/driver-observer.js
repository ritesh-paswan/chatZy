// Shared test-only mysql2 command observer. No command text/values are retained.
// open() supplies bounded storage, opaque correlation and its owner's clock.
export function observeDriverCommands(core, { now, open, formatError }) {
  if (typeof core?.addCommand !== 'function') return () => {};
  const add = core.addCommand;
  function observed(command, ...args) {
    const kind = ['Prepare', 'Execute', 'Query', 'Quit'].includes(command.constructor?.name) ? command.constructor.name : 'OTHER';
    const entry = open(kind);
    if (entry) {
      Object.assign(entry, { enqueueMs: now(), startMs: null, endMs: null, cache: 'UNKNOWN', timerArmedMs: null, timeoutMs: null, timerFiredMs: null, resultMs: null, driverError: null, state: 'PENDING' });
      const start = command.start;
      command.start = function(...values) {
        entry.startMs = now();
        const next = start.apply(this, values);
        if (kind === 'Prepare') entry.cache = next === null ? 'HIT' : 'MISS';
        return next;
      };
      if (typeof command._setTimeout === 'function') {
        const arm = command._setTimeout, fire = command._handleTimeoutError;
        command._setTimeout = function(...values) { entry.timerArmedMs = now(); entry.timeoutMs = Number.isFinite(this.timeout) && this.timeout >= 0 ? this.timeout : null; return arm.apply(this, values); };
        if (typeof fire === 'function') command._handleTimeoutError = function(...values) { entry.timerFiredMs = now(); return fire.apply(this, values); };
      }
      const callback = command.onResult;
      if (typeof callback === 'function') command.onResult = function(error, ...values) {
        entry.resultMs = now();
        if (error) entry.driverError = formatError(error);
        return callback.call(this, error, ...values);
      };
      // Do not add an error listener: that would change EventEmitter semantics.
      command.once('end', () => { entry.endMs = now(); entry.state = entry.driverError ? 'FAILED' : 'COMPLETED'; });
    }
    return add.call(this, command, ...args);
  }
  core.addCommand = observed;
  return () => { if (core.addCommand === observed) core.addCommand = add; };
}
