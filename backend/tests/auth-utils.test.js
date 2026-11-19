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

test('email local-part dot placement and length cannot bypass format validation', () => {
  for (const input of ['.student@college.test', 'student.@college.test', 'student..name@college.test', `${'a'.repeat(65)}@college.test`]) {
    assert.equal(normalizeEmail(input), null);
  }
  assert.equal(normalizeEmail('first.last+tag@college.test'), 'first.last+tag@college.test');
});

test('email and display-name normalization reject invalid types and boundaries', () => {
  for (const value of [undefined, null, 12, {}, [], '', ' ', 'student@college.test\nother']) assert.equal(normalizeEmail(value), null);
  for (const value of [undefined, null, 12, {}, [], '', 'A', '<script>', 'a'.repeat(61), 'a\u0000b']) assert.equal(normalizeDisplayName(value), null);
  assert.equal(normalizeDisplayName('  Synthetic   Student  '), 'Synthetic Student');
  assert.equal(normalizeDisplayName('a'.repeat(60))?.length, 60);
  assert.equal(normalizeEmail(`${'a'.repeat(64)}@college.test`)?.split('@')[0].length, 64);
});

test('OTP formats require exactly six ASCII digits and retain leading zeroes', () => {
  for (const value of [undefined, null, 123456, {}, [], '12345', '1234567', ' 123456', '123456 ', '12a456', '１２３４５６']) assert.equal(isValidOtp(value), false);
  assert.equal(isValidOtp('000001'), true);
});

test('OTP digests are bound to the email, exact code and HMAC key', () => {
  const digest = otpHash('synthetic@college.test', '000001', 'unit-only-key-a');
  for (const other of [otpHash('other@college.test', '000001', 'unit-only-key-a'), otpHash('synthetic@college.test', '000002', 'unit-only-key-a'), otpHash('synthetic@college.test', '000001', 'unit-only-key-b')]) assert.equal(safeHashEquals(digest, other), false);
  for (const invalid of ['', 'a'.repeat(63), 'z'.repeat(64), null, undefined]) assert.equal(safeHashEquals(digest, invalid), false);
  assert.equal(safeHashEquals(digest, digest.toUpperCase()), true);
});
