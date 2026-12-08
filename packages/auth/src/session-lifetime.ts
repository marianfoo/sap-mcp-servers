import type { Cookie } from 'playwright';

/** Never keep a session alive on the strength of cookies that expire within this window. */
export const EXPIRY_BUFFER_MS = 5 * 60 * 1000;
/** Floor so a fresh login is not immediately considered stale. */
export const MIN_SESSION_MS = 10 * 60 * 1000;

/**
 * Decide when cached cookies stop being trusted.
 *
 * The old implementation used a blind `maxSessionAgeH` TTL, which happily
 * outlived the real server session (30 min idle) and so replayed dead cookies.
 * Instead the earliest cookie expiry wins, capped by the configured maximum.
 */
export function computeCookieExpiry(
  cookies: Cookie[],
  maxSessionAgeH: number,
  now = Date.now()
): number {
  const cap = now + maxSessionAgeH * 60 * 60 * 1000;
  const expiries = cookies
    .filter(cookie => cookie.expires !== -1)
    .map(cookie => cookie.expires * 1000)
    .filter(at => at > now);

  if (expiries.length === 0) return cap;
  return Math.max(now + MIN_SESSION_MS, Math.min(cap, ...expiries));
}
