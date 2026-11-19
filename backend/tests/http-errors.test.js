import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apiErrorHandler, safeErrorCode } from '../src/http-errors.js';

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
