import './helpers/unit-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hasValidEmailDeliveryConfig, sendVerificationEmail } from '../src/mailer.js';
import { parseEmailSender } from '../src/email-config.js';

const backendRoot = fileURLToPath(new URL('..', import.meta.url));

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

test('Brevo sender formatting supports bare email and legacy Resend display-name formats while rejecting malformed senders', async () => {
  const validFormats = [
    {
      raw: 'chatzy.sender@gmail.com',
      expectedBrevoSender: { name: 'chatZy', email: 'chatzy.sender@gmail.com' }
    },
    {
      raw: 'ChatZy Support <NoReply@Mail.Example.edu>',
      expectedBrevoSender: { name: 'ChatZy Support', email: 'noreply@mail.example.edu' }
    },
    {
      raw: '"chatZy Campus" <verify@mail.chatzy.test>',
      expectedBrevoSender: { name: 'chatZy Campus', email: 'verify@mail.chatzy.test' }
    },
    {
      raw: '<verify@send.example.test>',
      expectedBrevoSender: { name: 'chatZy', email: 'verify@send.example.test' }
    }
  ];

  for (const item of validFormats) {
    const cfg = { ...deliveryConfig, emailFrom: item.raw };
    assert.equal(hasValidEmailDeliveryConfig(cfg), true, `Expected valid EMAIL_FROM: ${item.raw}`);
    const parsed = parseEmailSender(item.raw);
    assert.deepEqual(
      parsed ? { name: parsed.name, email: parsed.email } : null,
      item.expectedBrevoSender
    );

    let capturedBody = null;
    await sendVerificationEmail('student@iiita.ac.in', '123456', {
      deliveryConfig: cfg,
      fetchFn: async (_url, options) => {
        capturedBody = JSON.parse(options.body);
        return { ok: true, status: 201, body: { cancel: async () => {} } };
      }
    });
    assert.deepEqual(capturedBody.sender, item.expectedBrevoSender);
  }

  let fetchCalls = 0;
  const malformedSenders = [
    'chatZy <not-an-email>',
    'spoof@evil.com <verify@example.com>',
    'chatZy <verify@example.com> trailing',
    'a@example.com, b@example.com',
    '"" <verify@example.com>',
    '"unclosed <verify@example.com>',
    'chatZy < verify@example.com >',
    'chatZy <verify@sub.your-verified-domain.com>',
    'user@invalid_tld',
    'chatZy <verify@example.com>\r\nBcc: evil@example.com',
    '   ',
    'a <b@example.com> <c@example.com>'
  ];

  for (const badSender of malformedSenders) {
    const badCfg = { ...deliveryConfig, emailFrom: badSender };
    assert.equal(hasValidEmailDeliveryConfig(badCfg), false, `Expected invalid EMAIL_FROM: ${badSender}`);
    await assert.rejects(
      sendVerificationEmail('student@iiita.ac.in', '123456', {
        deliveryConfig: badCfg,
        fetchFn: async () => {
          fetchCalls++;
          return { ok: true, status: 201, body: { cancel: async () => {} } };
        }
      }),
      error => error.code === 'EMAIL_NOT_CONFIGURED'
    );
  }
  assert.equal(fetchCalls, 0);
});

test('config keeps brevoApiKey, resendApiKey, and emailFrom non-enumerable and confidential', () => {
  const probeConfidentiality = envOverrides => {
    const script = `
      import assert from 'node:assert/strict';
      import { inspect } from 'node:util';
      import { config } from './src/config.js';
      import { pool } from './src/db.js';
      import { sendVerificationEmail } from './src/mailer.js';

      const keys = Object.keys(config);
      const entriesKeys = Object.entries(config).map(([k]) => k);
      const spreadCopy = { ...config };
      const jsonOut = JSON.stringify(config);
      const inspected = inspect(config);

      for (const secretProp of ['brevoApiKey', 'resendApiKey', 'emailFrom']) {
        const desc = Object.getOwnPropertyDescriptor(config, secretProp);
        assert.equal(desc?.enumerable, false, secretProp + ' must be non-enumerable');
        assert.equal(desc?.writable, false, secretProp + ' must be read-only');
        assert.equal(keys.includes(secretProp), false, secretProp + ' must not appear in Object.keys(config)');
        assert.equal(entriesKeys.includes(secretProp), false, secretProp + ' must not appear in Object.entries(config)');
        assert.equal(Object.hasOwn(spreadCopy, secretProp), false, secretProp + ' must not appear in object spread');
        assert.equal(jsonOut.includes(secretProp), false, secretProp + ' must not appear in JSON.stringify(config)');
        assert.equal(inspected.includes(secretProp), false, secretProp + ' must not appear in util.inspect(config)');
      }

      let capturedRequest = null;
      await sendVerificationEmail('student@iiita.ac.in', '654321', {
        fetchFn: async (url, options) => {
          capturedRequest = { url, headers: options.headers, body: JSON.parse(options.body) };
          return { ok: true, status: 201, body: { cancel: async () => {} } };
        }
      });
      await pool.end();
      console.log(JSON.stringify({
        explicitBrevo: config.brevoApiKey,
        explicitResend: config.resendApiKey,
        explicitFrom: config.emailFrom,
        jsonOut,
        inspected,
        capturedRequest
      }));
    `;

    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: backendRoot,
      env: {
        ...process.env,
        CHATZY_DISABLE_DOTENV: '1',
        NODE_ENV: 'production',
        DB_SSL: 'true',
        EMAIL_REQUIRED: 'true',
        ...envOverrides
      },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };

  const brevoSecret = 'xkeysib_synthetic_confidential_test_token';
  const brevoFrom = 'chatZy <sender@mail.example.test>';
  const brevoOut = probeConfidentiality({
    BREVO_API_KEY: brevoSecret,
    RESEND_API_KEY: '',
    EMAIL_FROM: brevoFrom
  });
  assert.equal(brevoOut.explicitBrevo, brevoSecret);
  assert.equal(brevoOut.explicitFrom, brevoFrom);
  assert.equal(brevoOut.jsonOut.includes(brevoSecret), false);
  assert.equal(brevoOut.jsonOut.includes(brevoFrom), false);
  assert.equal(brevoOut.inspected.includes(brevoSecret), false);
  assert.equal(brevoOut.inspected.includes(brevoFrom), false);
  assert.equal(brevoOut.capturedRequest.url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(brevoOut.capturedRequest.headers['api-key'], brevoSecret);
  assert.deepEqual(brevoOut.capturedRequest.body.sender, { name: 'chatZy', email: 'sender@mail.example.test' });

  const resendSecret = 're_synthetic_confidential_legacy_token';
  const resendFrom = 'ChatZy Legacy <legacy@mail.example.test>';
  const resendOut = probeConfidentiality({
    BREVO_API_KEY: '',
    RESEND_API_KEY: resendSecret,
    EMAIL_FROM: resendFrom
  });
  assert.equal(resendOut.explicitResend, resendSecret);
  assert.equal(resendOut.explicitFrom, resendFrom);
  assert.equal(resendOut.jsonOut.includes(resendSecret), false);
  assert.equal(resendOut.jsonOut.includes(resendFrom), false);
  assert.equal(resendOut.inspected.includes(resendSecret), false);
  assert.equal(resendOut.inspected.includes(resendFrom), false);
  assert.equal(resendOut.capturedRequest.url, 'https://api.resend.com/emails');
  assert.equal(resendOut.capturedRequest.headers.Authorization, `Bearer ${resendSecret}`);
  assert.equal(resendOut.capturedRequest.body.from, resendFrom);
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
