import { config } from './config.js';
import { hasValidEmailDeliveryConfig, parseEmailSender } from './email-config.js';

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
  const sender = parseEmailSender(deliveryConfig?.emailFrom);
  if (!hasValidEmailDeliveryConfig(deliveryConfig) || !sender) {
    throw emailError('EMAIL_NOT_CONFIGURED', 'Email delivery not configured: valid provider API key and EMAIL_FROM required');
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw emailError('EMAIL_INVALID_SIGNAL', 'Email delivery signal must be an AbortSignal');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > DEFAULT_EMAIL_TIMEOUT_MS) {
    throw emailError('EMAIL_INVALID_TIMEOUT', `Email delivery timeout must be an integer from 1 to ${DEFAULT_EMAIL_TIMEOUT_MS} ms`);
  }
  if (signal?.aborted) throw emailError('EMAIL_PROVIDER_ERROR', 'Email delivery request failed');

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const useBrevo = typeof deliveryConfig.brevoApiKey === 'string' && deliveryConfig.brevoApiKey.length > 0;
  const endpoint = useBrevo ? 'https://api.brevo.com/v3/smtp/email' : 'https://api.resend.com/emails';
  const headers = useBrevo
    ? { 'api-key': deliveryConfig.brevoApiKey, 'Content-Type': 'application/json' }
    : { Authorization: `Bearer ${deliveryConfig.resendApiKey}`, 'Content-Type': 'application/json' };
  const body = useBrevo
    ? {
        sender: { name: sender.name, email: sender.email },
        to: [{ email }],
        subject: 'Your chatZy verification code',
        textContent: `Your chatZy verification code is ${otp}. It expires in 10 minutes. Never share it.`
      }
    : {
        from: sender.raw,
        to: [email],
        subject: 'Your chatZy verification code',
        text: `Your chatZy verification code is ${otp}. It expires in 10 minutes. Never share it.`
      };

  let response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: requestSignal
    });
  } catch {
    throw emailError('EMAIL_PROVIDER_ERROR', 'Email delivery request failed');
  }
  await response?.body?.cancel?.().catch(() => {});
  if (!response?.ok) {
    // Never log full provider responses, which can contain recipient data.
    throw emailError('EMAIL_PROVIDER_ERROR', `Email provider returned status ${response?.status ?? 'unknown'}`);
  }
}
