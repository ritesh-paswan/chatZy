import './helpers/unit-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

function configuration(overrides = {}) {
  const script = "const { config } = await import('./src/config.js'); const { cookieOptions } = await import('./src/session.js'); const { pool } = await import('./src/db.js'); console.log(JSON.stringify({ nodeEnv: config.nodeEnv, host: config.host, devPrintOtp: config.devPrintOtp, secureCookie: cookieOptions.secure, sameSite: cookieOptions.sameSite, trustProxyHops: config.trustProxyHops, tlsCertificateVerification: config.db.ssl?.rejectUnauthorized === true, tlsHostnameVerification: config.db.ssl?.verifyIdentity === true })); await pool.end();";
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: new URL('..', import.meta.url), env: { ...process.env, ...overrides }, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return { accepted: result.status === 0, data: result.status === 0 ? JSON.parse(result.stdout) : null };
}
for (const key of ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME', 'JWT_SECRET', 'OTP_HMAC_KEY', 'WEB_ORIGINS', 'ALLOWED_COLLEGE_DOMAINS']) test('startup rejects missing ' + key, () => {
  assert.equal(configuration({ [key]: '' }).accepted, false);
});
test('short or identical authentication keys are rejected', () => {
  assert.equal(configuration({ JWT_SECRET: 'short' }).accepted, false);
  assert.equal(configuration({ OTP_HMAC_KEY: process.env.JWT_SECRET }).accepted, false);
});
test('empty parsed origins/domains and invalid cookie policies are rejected', () => {
  for (const overrides of [{ WEB_ORIGINS: ',' }, { ALLOWED_COLLEGE_DOMAINS: ',' }, { COOKIE_SAMESITE: 'invalid' }, { COOKIE_SAMESITE: 'none' }]) assert.equal(configuration(overrides).accepted, false);
});
test('production always disables development OTP logging and secures cookies', () => {
  const result = configuration({ NODE_ENV: 'production', DB_SSL: 'true', DEV_PRINT_OTP: 'true', COOKIE_SAMESITE: 'none' });
  assert.ok(result.accepted && result.data.devPrintOtp === false && result.data.secureCookie === true && result.data.sameSite === 'none');
});
test('TLS connections require certificate and hostname verification in mysql2', () => {
  const result = configuration({ DB_SSL: 'true' });
  assert.ok(result.accepted && result.data.tlsCertificateVerification && result.data.tlsHostnameVerification);
});
test('proxy trust defaults to zero and requires an explicit bounded integer', () => {
  const result = configuration({ NODE_ENV: 'production', DB_SSL: 'true', TRUST_PROXY_HOPS: '' });
  assert.ok(result.accepted && result.data.trustProxyHops === 0);
  assert.ok(configuration({ TRUST_PROXY_HOPS: '1' }).data.trustProxyHops === 1);
  for (const value of ['-1', '1.5', '11', 'one']) assert.equal(configuration({ TRUST_PROXY_HOPS: value }).accepted, false);
});

test('only the supported NODE_ENV values are accepted', () => {
  for (const nodeEnv of ['development', 'test', 'production']) {
    const result = configuration({ NODE_ENV: nodeEnv, DB_SSL: 'true' });
    assert.ok(result.accepted && result.data.nodeEnv === nodeEnv);
  }
  for (const nodeEnv of ['', 'prod', 'Production', 'production ', 'staging']) {
    assert.equal(configuration({ NODE_ENV: nodeEnv }).accepted, false);
  }
});

test('development and test bind only to IPv4 loopback', () => {
  for (const nodeEnv of ['development', 'test']) {
    for (const host of ['', '127.0.0.1']) {
      const result = configuration({ NODE_ENV: nodeEnv, HOST: host });
      assert.ok(result.accepted && result.data.host === '127.0.0.1');
    }
    for (const host of ['0.0.0.0', '::', '::1', '192.0.2.1', 'localhost']) {
      assert.equal(configuration({ NODE_ENV: nodeEnv, HOST: host }).accepted, false);
    }
  }
});

test('production exposure requires an explicit valid IP address', () => {
  const local = configuration({ NODE_ENV: 'production', DB_SSL: 'true', HOST: '' });
  assert.ok(local.accepted && local.data.host === '127.0.0.1');
  for (const host of ['127.0.0.1', '0.0.0.0', '::']) {
    const result = configuration({ NODE_ENV: 'production', DB_SSL: 'true', HOST: host });
    assert.ok(result.accepted && result.data.host === host);
  }
  for (const host of ['invalid', 'http://0.0.0.0', '0.0.0.0:4000']) {
    assert.equal(configuration({ NODE_ENV: 'production', DB_SSL: 'true', HOST: host }).accepted, false);
  }
});

test('production refuses disabled TLS and every TLS setting is explicit', () => {
  assert.equal(configuration({ NODE_ENV: 'production', DB_SSL: 'false' }).accepted, false);
  for (const value of ['', 'FALSE', '0', 'off', 'true ']) {
    assert.equal(configuration({ DB_SSL: value }).accepted, false);
  }
  assert.equal(configuration({ NODE_ENV: 'test', DB_SSL: 'false' }).accepted, true);
});
