import './helpers/unit-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasValidEmailDeliveryConfig, sendVerificationEmail } from '../src/mailer.js';

const deliveryConfig = {
  devPrintOtp: false,
  brevoApiKey: 'xkeysib-test-key',
  resendApiKey: '',
  emailFrom: 'chatzy.sender@gmail.com'
};

test('Brevo credentials and verified sender are required and validated', () => {
  assert.equal(hasValidEmailDeliveryConfig(deliveryConfig), true);
  assert.equal(hasValidEmailDeliveryConfig({ ...deliveryConfig, brevoApiKey: '' }), false);
  assert.equal(hasValidEmailDeliveryConfig({ ...deliveryConfig, emailFrom: 'not-an-email' }), false);
  assert.equal(hasValidEmailDeliveryConfig({ ...deliveryConfig, emailFrom: 'bad\n@example.com' }), false);
  assert.equal(hasValidEmailDeliveryConfig({ ...deliveryConfig, brevoApiKey: 'key with spaces' }), false);
});

test('verification email uses Brevo HTTP API with expected payload and no leaked response body', async () => {
  let request;
  await sendVerificationEmail('student@iiita.ac.in', '123456', {
    deliveryConfig,
    fetchFn: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 201, body: { cancel: async () => {} } };
    }
  });
  assert.equal(request.url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers['api-key'], deliveryConfig.brevoApiKey);
  const payload = JSON.parse(request.options.body);
  assert.deepEqual(payload.sender, { name: 'chatZy', email: deliveryConfig.emailFrom });
  assert.deepEqual(payload.to, [{ email: 'student@iiita.ac.in' }]);
  assert.equal(payload.subject, 'Your chatZy verification code');
  assert.match(payload.textContent, /123456/);
  assert.match(payload.textContent, /10 minutes/);
  assert.ok(request.options.signal instanceof AbortSignal);
});

test('provider failures return a redacted error', async () => {
  await assert.rejects(
    sendVerificationEmail('student@iiita.ac.in', '123456', {
      deliveryConfig,
      fetchFn: async () => ({ ok: false, status: 401, body: { cancel: async () => {} } })
    }),
    error => error.code === 'EMAIL_PROVIDER_ERROR' && error.message === 'Email provider returned status 401'
  );
  await assert.rejects(
    sendVerificationEmail('student@iiita.ac.in', '123456', {
      deliveryConfig,
      fetchFn: async () => { throw new Error('private transport detail'); }
    }),
    error => error.code === 'EMAIL_PROVIDER_ERROR' && error.message === 'Email delivery request failed'
  );
});

test('delivery refuses missing credentials, invalid signals, invalid timeout and aborted signals', async () => {
  await assert.rejects(
    sendVerificationEmail('student@iiita.ac.in', '123456', { deliveryConfig: { ...deliveryConfig, brevoApiKey: '' } }),
    error => error.code === 'EMAIL_NOT_CONFIGURED'
  );
  await assert.rejects(
    sendVerificationEmail('student@iiita.ac.in', '123456', { deliveryConfig, signal: {} }),
    error => error.code === 'EMAIL_INVALID_SIGNAL'
  );
  await assert.rejects(
    sendVerificationEmail('student@iiita.ac.in', '123456', { deliveryConfig, timeoutMs: 10001 }),
    error => error.code === 'EMAIL_INVALID_TIMEOUT'
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    sendVerificationEmail('student@iiita.ac.in', '123456', { deliveryConfig, signal: controller.signal }),
    error => error.code === 'EMAIL_PROVIDER_ERROR'
  );
});

test('legacy Resend configuration remains supported during provider transition', async () => {
  const legacyConfig = { devPrintOtp: false, brevoApiKey: '', resendApiKey: 're_test_key', emailFrom: 'ChatZy <sender@example.com>' };
  let request;
  await sendVerificationEmail('student@iiita.ac.in', '654321', {
    deliveryConfig: legacyConfig,
    fetchFn: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200, body: { cancel: async () => {} } };
    }
  });
  assert.equal(request.url, 'https://api.resend.com/emails');
  assert.equal(request.options.headers.Authorization, 'Bearer re_test_key');
});
