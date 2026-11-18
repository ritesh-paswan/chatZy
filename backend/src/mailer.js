import { config } from './config.js';

export async function sendVerificationEmail(email, otp) {
  if (config.devPrintOtp) {
    console.info(`[DEVELOPMENT OTP] ${email} — ${otp}`);
    return;
  }
  if (!config.resendApiKey || !config.emailFrom) {
    throw new Error('Email delivery not configured: RESEND_API_KEY and EMAIL_FROM required');
  }

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.resendApiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: config.emailFrom,
      to: [email],
      subject: 'Your CampusConnect verification code',
      text: `Your CampusConnect verification code is ${otp}. It expires in 10 minutes. Never share it.`,
    }),
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    // Do not log full provider responses, which can contain recipient data.
    throw new Error(`Email provider returned status ${response.status}`);
  }
}
