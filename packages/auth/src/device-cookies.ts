import type { Cookie } from 'playwright';

/**
 * Cookies that make a browser a *known* browser to SAP Identity Authentication.
 * They outlive any single session and are the reason a re-login does not need a
 * second factor. They must survive session timeouts, 401s and cache eviction.
 *
 * - `__HOST-mfaTrustBrowser`  device is trusted, second factor is skipped
 * - `__HOST-REMEMBERME_COOKIE` password step is skipped (best effort)
 * - `__HOST-authIdentifierData` browser identifier the other two are bound to
 */
const DEVICE_COOKIE_PATTERNS: RegExp[] = [
  /(^|[-_])mfaTrustBrowser$/i,
  /REMEMBERME_COOKIE$/i,
  /authIdentifierData$/i
];

/** IdP-side lifetime of the trust cookie; used when a cookie carries no expiry. */
export const TRUST_COOKIE_MAX_AGE_DAYS = 90;
/** Client-side retention for device cookies (~13 months, the IdP's own cap). */
export const DEFAULT_DEVICE_COOKIE_EXTENSION_DAYS = 395;

export function isDeviceCookie(cookie: Pick<Cookie, 'name'>): boolean {
  return DEVICE_COOKIE_PATTERNS.some(pattern => pattern.test(cookie.name));
}

export function splitCookies(cookies: Cookie[]): { device: Cookie[]; session: Cookie[] } {
  const device: Cookie[] = [];
  const session: Cookie[] = [];
  for (const cookie of cookies) {
    (isDeviceCookie(cookie) ? device : session).push(cookie);
  }
  return { device, session };
}

/** Expiry (epoch ms) of the trusted-browser cookie, if present and still in the future. */
export function trustExpiresAt(cookies: Cookie[], now = Date.now()): number | undefined {
  const trust = cookies.find(cookie => /mfaTrustBrowser$/i.test(cookie.name));
  if (!trust || trust.expires === -1) return undefined;
  const at = trust.expires * 1000;
  return at > now ? at : undefined;
}

/**
 * Resolve the trust window to report. Persisted device cookies carry a stretched
 * client expiry (~13 months), so the raw cookie expiry overstates the server
 * window. Cap it at the IdP's 90-day window counted from now, and never extend a
 * previously known window (a trusted re-login does not re-arm it).
 */
export function resolveTrustEnd(
  cookies: Cookie[],
  now = Date.now(),
  previous?: number
): number | undefined {
  const cookieEnd = trustExpiresAt(cookies, now);
  if (!cookieEnd) return undefined;
  const capped = Math.min(cookieEnd, now + TRUST_COOKIE_MAX_AGE_DAYS * 86_400_000);
  return previous && previous > now ? Math.min(capped, previous) : capped;
}

/**
 * Push device cookies so far into the future that a browser or storage-state
 * file keeps them. The IdP accepts this and even re-issues the trust cookie with
 * its own ~13-month expiry instead of the 90-day default.
 */
export function extendDeviceCookieExpiry(
  cookies: Cookie[],
  days: number,
  now = Date.now()
): Cookie[] {
  const expires = Math.floor(now / 1000) + Math.round(days * 86_400);
  return cookies.map(cookie =>
    isDeviceCookie(cookie) && cookie.expires !== -1 ? { ...cookie, expires } : cookie
  );
}

/** Earliest expiry (epoch ms) among cookies, ignoring session cookies (`expires === -1`). */
export function soonestExpiry(cookies: Cookie[]): number | undefined {
  let earliest: number | undefined;
  for (const cookie of cookies) {
    if (cookie.expires === -1) continue;
    const at = cookie.expires * 1000;
    if (!earliest || at < earliest) earliest = at;
  }
  return earliest;
}
