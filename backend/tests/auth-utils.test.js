import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeEmail, isAllowedEmail, normalizeDisplayName, generateOtp,
  otpHash, safeHashEquals, isValidOtp
} from '../src/auth-utils.js';

test('email parsing and exact-domain allowlist', () => {
  const allowed = ['iiita.ac.in'];
  assert.equal(normalizeEmail(' STUDENT@IIITA.AC.IN '), 'student@iiita.ac.in');
  assert.equal(isAllowedEmail('student@iiita.ac.in', allowed), true);
  assert.equal(isAllowedEmail('student@iiita.ac.in.attacker.com', allowed), false);
  assert.equal(isAllowedEmail('student@sub.iiita.ac.in', allowed), false);
  assert.equal(normalizeEmail('not-an-email'), null);
});

test('display name normalization', () => {
  assert.equal(normalizeDisplayName('  Alice  Student '), 'Alice Student');
  assert.equal(normalizeDisplayName('<script>'), null);
  assert.equal(normalizeDisplayName('A'), null);
});

test('OTP generation and HMAC comparisons', () => {
  for (let i = 0; i < 200; i++) assert.match(generateOtp(), /^\d{6}$/);
  assert.equal(isValidOtp('123456'), true);
  assert.equal(isValidOtp(123456), false);
  const a = otpHash('alice@iiita.ac.in', '012345', 'a long test key');
  const b = otpHash('alice@iiita.ac.in', '012345', 'a long test key');
  const c = otpHash('alice@iiita.ac.in', '999999', 'a long test key');
  assert.equal(safeHashEquals(a, b), true);
  assert.equal(safeHashEquals(a, c), false);
});
