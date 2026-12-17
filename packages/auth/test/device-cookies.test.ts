import { describe, expect, it } from 'vitest';
import type { Cookie } from 'playwright';
import {
  DEFAULT_DEVICE_COOKIE_EXTENSION_DAYS,
  extendDeviceCookieExpiry,
  isDeviceCookie,
  resolveTrustEnd,
  soonestExpiry,
  splitCookies,
  trustExpiresAt
} from '../src/device-cookies.js';

const NOW = Date.UTC(2026, 0, 1);
const cookie = (name: string, expires: number): Cookie => ({
  name,
  value: 'v',
  domain: 'accounts.sap.com',
  path: '/',
  expires,
  httpOnly: true,
  secure: true,
  sameSite: 'Lax'
});

describe('isDeviceCookie', () => {
  it.each([
    '__HOST-mfaTrustBrowser',
    '__HOST-REMEMBERME_COOKIE',
    '__HOST-authIdentifierData',
    'mfaTrustBrowser'
  ])('matches %s', name => {
    expect(isDeviceCookie({ name })).toBe(true);
  });

  it.each(['LBSESSIONID', 'JSESSIONID', 'IDP_USER', 'SAP_SESSION'])('does not match %s', name => {
    expect(isDeviceCookie({ name })).toBe(false);
  });
});

describe('splitCookies', () => {
  it('separates device cookies from session cookies', () => {
    const result = splitCookies([
      cookie('__HOST-mfaTrustBrowser', 9999),
      cookie('LBSESSIONID', 1),
      cookie('JSESSIONID', -1)
    ]);
    expect(result.device.map(c => c.name)).toEqual(['__HOST-mfaTrustBrowser']);
    expect(result.session.map(c => c.name)).toEqual(['LBSESSIONID', 'JSESSIONID']);
  });
});

describe('trustExpiresAt', () => {
  it('returns the trust expiry in epoch ms', () => {
    expect(trustExpiresAt([cookie('__HOST-mfaTrustBrowser', 5_000_000_000)], NOW)).toBe(5_000_000_000_000);
  });

  it('ignores expired and session cookies', () => {
    expect(trustExpiresAt([cookie('__HOST-mfaTrustBrowser', 1)], NOW)).toBeUndefined();
    expect(trustExpiresAt([cookie('__HOST-mfaTrustBrowser', -1)], NOW)).toBeUndefined();
    expect(trustExpiresAt([], NOW)).toBeUndefined();
  });
});

describe('resolveTrustEnd', () => {
  it('caps a stretched client expiry at the 90-day server window', () => {
    const extended = Math.floor((NOW + 395 * 86_400_000) / 1000);
    expect(resolveTrustEnd([cookie('__HOST-mfaTrustBrowser', extended)], NOW)).toBe(NOW + 90 * 86_400_000);
  });

  it('keeps a real server expiry below the cap', () => {
    const in45Days = Math.floor((NOW + 45 * 86_400_000) / 1000);
    expect(resolveTrustEnd([cookie('__HOST-mfaTrustBrowser', in45Days)], NOW)).toBe(NOW + 45 * 86_400_000);
  });

  it('never extends a previously known window', () => {
    const previous = NOW + 30 * 86_400_000;
    const extended = Math.floor((NOW + 395 * 86_400_000) / 1000);
    expect(resolveTrustEnd([cookie('__HOST-mfaTrustBrowser', extended)], NOW, previous)).toBe(previous);
  });

  it('returns undefined without a trust cookie', () => {
    expect(resolveTrustEnd([cookie('LBSESSIONID', 5_000_000_000)], NOW)).toBeUndefined();
  });
});

describe('extendDeviceCookieExpiry', () => {
  it('pushes only device cookies to the configured horizon', () => {
    const extended = extendDeviceCookieExpiry(
      [cookie('__HOST-mfaTrustBrowser', 1), cookie('LBSESSIONID', 1)],
      DEFAULT_DEVICE_COOKIE_EXTENSION_DAYS,
      NOW
    );
    const expected = Math.floor(NOW / 1000) + DEFAULT_DEVICE_COOKIE_EXTENSION_DAYS * 86_400;
    expect(extended[0].expires).toBe(expected);
    expect(extended[1].expires).toBe(1);
  });

  it('keeps the default horizon below the browser cookie cap (~400 days)', () => {
    expect(DEFAULT_DEVICE_COOKIE_EXTENSION_DAYS).toBeLessThan(400);
    expect(DEFAULT_DEVICE_COOKIE_EXTENSION_DAYS).toBeGreaterThan(300);
  });

  it('leaves session cookies (expires = -1) alone', () => {
    const [result] = extendDeviceCookieExpiry([cookie('__HOST-mfaTrustBrowser', -1)], 30, NOW);
    expect(result.expires).toBe(-1);
  });
});

describe('soonestExpiry', () => {
  it('returns the earliest real expiry', () => {
    expect(soonestExpiry([cookie('a', 300), cookie('b', 100), cookie('c', -1)])).toBe(100_000);
  });

  it('returns undefined when only session cookies exist', () => {
    expect(soonestExpiry([cookie('a', -1)])).toBeUndefined();
  });
});
