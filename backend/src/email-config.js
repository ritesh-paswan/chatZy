/**
 * Validate supported email-provider credentials without exposing secrets or sender addresses.
 */
export function hasValidEmailDeliveryConfig({ brevoApiKey, resendApiKey, emailFrom } = {}) {
  const apiKey = typeof brevoApiKey === 'string' && brevoApiKey
    ? brevoApiKey
    : resendApiKey;
  if (typeof apiKey !== 'string' || typeof emailFrom !== 'string') return false;
  if (!apiKey || !emailFrom) return false;
  if (/[\s\x00-\x1F\x7F]/.test(apiKey)) return false;
  if (/[\r\n\x00-\x1F\x7F]/.test(emailFrom) || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(emailFrom)) return false;
  if (/@your-verified-domain\.com\b/i.test(emailFrom)) return false;
  return true;
}
