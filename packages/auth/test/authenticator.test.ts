import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Cookie } from 'playwright';
import { SapWebAuthenticator } from '../src/authenticator.js';
import type { AuthConfig, CachedToken, ServiceProfile } from '../src/types.js';

const NOW = Date.UTC(2026, 0, 1, 12);
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** Cookie factory; `minutes` relative to NOW, or -1 for a session cookie. */
const cookie = (name: string, minutes = 60, domain = 'me.sap.com'): Cookie => ({
  name,
  value: `${name}-value`,
  domain,
  path: '/',
  expires: minutes === -1 ? -1 : Math.floor((NOW + minutes * 60_000) / 1000),
  httpOnly: true,
  secure: true,
  sameSite: 'Lax'
});

const PROFILE: ServiceProfile = { serviceName: 'Test Service' };

let dir: string;
let cacheFile: string;
let clock: number;

function makeAuth(overrides: Partial<AuthConfig> = {}): SapWebAuthenticator {
  const config: AuthConfig = {
    authMethod: 'password',
    sapUsername: 'user',
    sapPassword: 'secret',
    sapLoginUrl: 'https://me.sap.com/home',
    mfaTimeout: 1000,
    maxSessionAgeH: 12,
    headful: false,
    tokenCacheFile: cacheFile,
    now: () => clock,
    ...overrides
  };
  return new SapWebAuthenticator(config, PROFILE);
}

function writeCache(data: Partial<CachedToken> & { cookies: Cookie[] }): void {
  const token: CachedToken = {
    access_token: 'LBSESSIONID=LBSESSIONID-value',
    expiresAt: clock + 12 * HOUR,
    authMethod: 'password',
    ...data
  };
  writeFileSync(cacheFile, JSON.stringify(token));
}

const readCache = (): CachedToken => JSON.parse(readFileSync(cacheFile, 'utf-8'));
const names = (cookies: Cookie[] | undefined): string[] => (cookies ?? []).map(c => c.name);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sap-auth-'));
  cacheFile = join(dir, 'token-cache.json');
  clock = NOW;
});

describe('status', () => {
  it('reports an empty authenticator', () => {
    const status = makeAuth().status();
    expect(status.hasSession).toBe(false);
    expect(status.valid).toBe(false);
    expect(status.totpConfigured).toBe(false);
    expect(status.trustedUntil).toBeUndefined();
  });

  it('reports the trust end date from a cached trusted browser', () => {
    writeCache({ cookies: [cookie('__HOST-mfaTrustBrowser', 80 * 24 * 60, 'accounts.sap.com')] });
    const status = makeAuth().status();
    expect(status.trustedUntil).toBe(NOW + 80 * DAY);
    expect(status.trustDaysLeft).toBe(80);
  });

  it('prefers the server window over the stretched client expiry', () => {
    writeCache({
      cookies: [cookie('__HOST-mfaTrustBrowser', 395 * 24 * 60, 'accounts.sap.com')],
      trustedUntil: NOW + 90 * DAY
    });
    expect(makeAuth().status().trustDaysLeft).toBe(90);
  });

  it('flags a configured TOTP seed', () => {
    expect(makeAuth({ totpSecret: 'JBSWY3DPEHPK3PXP' }).status().totpConfigured).toBe(true);
    expect(makeAuth({ totpSecretCommand: 'pass show sap' }).status().totpConfigured).toBe(true);
  });
});

describe('session expiry', () => {
  it('derives validity from the session cookie, not only the blind TTL', async () => {
    writeCache({ cookies: [cookie('LBSESSIONID', 20)] });
    const auth = makeAuth();
    await auth.ensureSession();

    clock = NOW + 10 * 60_000;
    await expect(auth.ensureSession()).resolves.toBeDefined();
    expect(auth.status().valid).toBe(true);

    clock = NOW + 40 * 60_000;
    expect(auth.status().valid).toBe(false);
  });

  it('does not expire on the strength of a trusted-device cookie', async () => {
    writeCache({
      cookies: [cookie('LBSESSIONID', 20), cookie('__HOST-mfaTrustBrowser', 90 * 24 * 60, 'accounts.sap.com')]
    });
    const auth = makeAuth();
    await auth.ensureSession();
    // Earliest expiry is the 20-minute session cookie, not the 90-day trust.
    expect(auth.status().expiresAt).toBe(NOW + 20 * 60_000);
  });
});

describe('invalidateAuth', () => {
  it('keeps the device cookies and drops the session', async () => {
    writeCache({
      cookies: [cookie('LBSESSIONID', 20), cookie('__HOST-mfaTrustBrowser', 90 * 24 * 60, 'accounts.sap.com')],
      trustedUntil: NOW + 90 * DAY
    });
    const auth = makeAuth();
    await auth.ensureSession();

    auth.invalidateAuth();

    const cached = readCache();
    expect(names(cached.cookies)).toContain('__HOST-mfaTrustBrowser');
    expect(names(cached.cookies)).not.toContain('LBSESSIONID');
    expect(cached.expiresAt).toBe(0);
    expect(auth.status().hasSession).toBe(false);
    expect(auth.status().trustDaysLeft).toBe(90);
  });

  it('stretches the kept device cookies on disk', async () => {
    writeCache({ cookies: [cookie('__HOST-mfaTrustBrowser', 10, 'accounts.sap.com')] });
    const auth = makeAuth({ deviceCookieExtensionDays: 395 });
    await auth.ensureSession();
    auth.invalidateAuth();

    const trust = readCache().cookies!.find(c => c.name === '__HOST-mfaTrustBrowser')!;
    expect(trust.expires).toBe(Math.floor(clock / 1000) + 395 * 86_400);
  });

  it('removes the cache entirely when no device cookies exist', async () => {
    writeCache({ cookies: [cookie('LBSESSIONID', 20)] });
    const auth = makeAuth();
    await auth.ensureSession();

    auth.invalidateAuth();
    expect(readCacheSafe()).toBeNull();
  });

  it('keeps device cookies from disk even before a session is loaded', () => {
    writeCache({
      cookies: [cookie('__HOST-mfaTrustBrowser', 90 * 24 * 60, 'accounts.sap.com')],
      trustedUntil: NOW + 90 * DAY
    });
    makeAuth().invalidateAuth();

    const cached = readCache();
    expect(names(cached.cookies)).toContain('__HOST-mfaTrustBrowser');
    expect(cached.trustedUntil).toBe(NOW + 90 * DAY);
  });
});

describe('logout', () => {
  it('drops session and device cookies', async () => {
    writeCache({
      cookies: [cookie('LBSESSIONID', 20), cookie('__HOST-mfaTrustBrowser', 90 * 24 * 60, 'accounts.sap.com')]
    });
    const auth = makeAuth();
    await auth.ensureSession();

    auth.logout();

    expect(readCacheSafe()).toBeNull();
    expect(auth.status().hasSession).toBe(false);
    expect(auth.status().trustedUntil).toBeUndefined();
  });
});

function readCacheSafe(): CachedToken | null {
  try {
    return readCache();
  } catch {
    return null;
  }
}
