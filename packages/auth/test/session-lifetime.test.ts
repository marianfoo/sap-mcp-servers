import { describe, expect, it } from 'vitest';
import type { Cookie } from 'playwright';
import { EXPIRY_BUFFER_MS, MIN_SESSION_MS, computeCookieExpiry } from '../src/session-lifetime.js';

const NOW = Date.UTC(2026, 0, 1);
const at = (minutes: number): Cookie => ({
  name: 'LBSESSIONID',
  value: 'v',
  domain: 'me.sap.com',
  path: '/',
  expires: Math.floor(NOW / 1000) + minutes * 60,
  httpOnly: true,
  secure: true,
  sameSite: 'Lax'
});
const session = (): Cookie => ({ ...at(0), expires: -1 });

describe('computeCookieExpiry', () => {
  it('uses the earliest cookie expiry', () => {
    expect(computeCookieExpiry([at(30), at(10), at(60)], 12, NOW)).toBe(NOW + 10 * 60_000);
  });

  it('caps at the configured maximum', () => {
    expect(computeCookieExpiry([at(24 * 60)], 1, NOW)).toBe(NOW + 60 * 60_000);
  });

  it('applies the floor for a fresh login', () => {
    expect(computeCookieExpiry([at(1)], 12, NOW)).toBe(NOW + MIN_SESSION_MS);
  });

  it('uses the cap when only session cookies exist', () => {
    expect(computeCookieExpiry([session()], 12, NOW)).toBe(NOW + 12 * 60 * 60_000);
  });

  it('ignores already expired cookies', () => {
    expect(computeCookieExpiry([at(-10), at(20)], 12, NOW)).toBe(NOW + 20 * 60_000);
  });

  it('keeps the buffer smaller than the floor', () => {
    expect(EXPIRY_BUFFER_MS).toBeLessThan(MIN_SESSION_MS);
  });
});
