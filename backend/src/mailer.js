import { config } from './config.js';
import { hasValidEmailDeliveryConfig } from './email-config.js';

export { hasValidEmailDeliveryConfig };

function emailError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const DEFAULT_EMAIL_TIMEOUT_MS = 10000;

export async function sendVerificationEmail(
  email,
  otp,
  { deliveryConfig = config, fetchFn = globalThis.fetch, signal, timeoutMs = DEFAULT_EMAIL_TIMEOUT_MS } = {}
) {
  if (deliveryConfig.devPrintOtp) {
    console.info(`[DEVELOPMENT OTP] ${email} — ${otp}`);
    return;
  }
  if (!hasValidEmailDeliveryConfig(deliveryConfig)) {
    throw emailError('EMAIL_NOT_CONFIGURED', 'Email delivery not configured: RESEND_API_KEY and EMAIL_FROM required');
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw emailError('EMAIL_INVALID_SIGNAL', 'Email delivery signal must be an AbortSignal');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > DEFAULT_EMAIL_TIMEOUT_MS) {
    throw emailError('EMAIL_INVALID_TIMEOUT', `Email delivery timeout must be an integer from 1 to ${DEFAULT_EMAIL_TIMEOUT_MS} ms`);
  }
  if (signal?.aborted) {
    throw emailError('EMAIL_PROVIDER_ERROR', 'Email delivery request failed');
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let response;
  try {
    response = await fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deliveryConfig.resendApiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: deliveryConfig.emailFrom,
        to: [email],
        subject: 'Your chatZy verification code',
        text: `Your chatZy verification code is ${otp}. It expires in 10 minutes. Never share it.`
      }),
      signal: requestSignal
    });
  } catch {
    throw emailError('EMAIL_PROVIDER_ERROR', 'Email delivery request failed');
  }

  await response?.body?.cancel?.().catch(() => {});

  if (!response?.ok) {
    // Do not log full provider responses, which can contain recipient data.
    throw emailError('EMAIL_PROVIDER_ERROR', `Email provider returned status ${response?.status ?? 'unknown'}`);
  }
}
