import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apiErrorHandler, safeErrorCode } from '../src/http-errors.js';
import { FoundationError } from '../src/matchmaking/validation.js';

function response() {
  return { code: null, body: null, status(value) { this.code = value; return this; }, json(value) { this.body = value; return this; } };
}
for (const [name, error, status] of [
  ['denied origin', { status: 403 }, 403],
  ['invalid JSON', { type: 'entity.parse.failed' }, 400],
  ['oversized JSON', { type: 'entity.too.large' }, 413]
]) test(name + ' has a safe client-error response', () => {
  const res = response(); apiErrorHandler(error, {}, res, () => {});
  assert.equal(res.code, status); assert.equal(typeof res.body.error, 'string');
});
test('unexpected errors keep raw exception text out of both responses and diagnostics', t => {
  const error = new Error('private fixture detail that must never appear in diagnostics'); error.code = 'ECONNRESET';
  const log = t.mock.method(console, 'error', () => {});
  const res = response(); apiErrorHandler(error, {}, res, () => {});
  assert.equal(res.code, 500); assert.deepEqual(res.body, { error: 'Internal server error' });
  assert.ok(!JSON.stringify(log.mock.calls).includes(error.message));
});
test('diagnostics retain machine-readable error codes and discard arbitrary text', () => {
  assert.equal(safeErrorCode({ code: 'ECONNRESET' }), 'ECONNRESET');
  for (const value of [null, {}, { code: 'private detail with spaces' }, { code: 'a'.repeat(100) }, { message: 'private fixture detail' }]) assert.equal(safeErrorCode(value), 'UNEXPECTED_ERROR');
});

test('Step 1.66 AUD-65-02: apiErrorHandler distinguishes admission/timeout 503s from 500 internal failures safely', t => {
  const errLogs = [];
  t.mock.method(console, 'error', (...args) => errLogs.push(args.map(String).join(' ')));

  for (const code of ['BUSY', 'DB_ADMISSION_TIMEOUT', 'DB_CONNECTION_TIMEOUT', 'DB_OPERATION_TIMEOUT']) {
    const res = response();
    apiErrorHandler(new FoundationError(code, 503), {}, res, () => {});
    assert.equal(res.code, 503);
    assert.equal(res.body.code, code);
    assert.equal(typeof res.body.error, 'string');
    assert.equal(res.body.error.includes('Foundation'), false);
  }

  for (const err of [
    new FoundationError('SERVICE_UNAVAILABLE', 503),
    new FoundationError('WRITE_OUTCOME_UNKNOWN', 503),
    Object.assign(new Error('secret SQL detail'), { code: 'BUSY' })
  ]) {
    const res = response();
    apiErrorHandler(err, {}, res, () => {});
    assert.equal(res.code, 500);
    assert.deepEqual(res.body, { error: 'Internal server error' });
  }
  assert.ok(errLogs.some(l => l.includes('BUSY')));
  assert.ok(errLogs.some(l => l.includes('DB_OPERATION_TIMEOUT')));
});
