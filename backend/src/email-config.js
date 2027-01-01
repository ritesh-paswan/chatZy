/**
 * Return true when non-placeholder Resend delivery credentials pass strict format checks
 * without exposing raw secrets or sender addresses.
 */
export function hasValidEmailDeliveryConfig({ resendApiKey, emailFrom } = {}) {
  if (typeof resendApiKey !== 'string' || typeof emailFrom !== 'string') return false;
  if (!resendApiKey || !emailFrom) return false;
  if (/[\s\x00-\x1F\x7F]/.test(resendApiKey)) return false;
  if (/[\r\n\x00-\x1F\x7F]/.test(emailFrom) || !emailFrom.includes('@')) return false;
  if (/@your-verified-domain\.com\b/i.test(emailFrom)) return false;
  return true;
}
