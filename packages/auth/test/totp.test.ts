import { describe, expect, it } from 'vitest';
import { base32Decode, freshTotp, normalizeTotpSecret, secondsLeft, totp } from '../src/totp.js';

// RFC 6238 test vector secret "12345678901234567890".
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('base32Decode', () => {
  it('decodes the RFC 6238 seed', () => {
    expect(base32Decode(SECRET).toString('latin1')).toBe('12345678901234567890');
  });

  it('tolerates lower case, spaces and padding', () => {
    expect(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq====').toString('latin1'))
      .toBe('12345678901234567890');
  });

  it('rejects invalid characters', () => {
    expect(() => base32Decode('AAAA1')).toThrow(/Invalid base32/);
  });
});

describe('totp', () => {
  // Subset of the RFC 6238 SHA-1 vectors, truncated to the 6 digits SAP uses.
  it.each([
    [59_000, '287082'],
    [1_111_111_109_000, '081804'],
    [1_111_111_111_000, '050471'],
    [1_234_567_890_000, '005924'],
    [2_000_000_000_000, '279037'],
    [20_000_000_000_000, '353130']
  ])('matches the RFC vector at %d ms', (at, expected) => {
    expect(totp(SECRET, { at })).toBe(expected);
  });
});

describe('secondsLeft', () => {
  it('reports the remainder of the current 30 s step', () => {
    expect(secondsLeft(30, 61_000)).toBe(29);
    expect(secondsLeft(30, 60_000)).toBe(30);
  });
});

describe('freshTotp', () => {
  it('rolls into the next step when fewer than 5 s remain', () => {
    const atCurrent = 2_000_000_000_000;
    const stepEnd = atCurrent - (atCurrent % 30_000) + 30_000;
    expect(freshTotp(SECRET, stepEnd - 1000)).toBe(totp(SECRET, { at: stepEnd }));
  });

  it('stays in the current step mid-window', () => {
    const at = 2_000_000_000_000;
    expect(freshTotp(SECRET, at)).toBe(totp(SECRET, { at }));
  });
});

describe('normalizeTotpSecret', () => {
  it('extracts the seed from an otpauth URI', () => {
    expect(normalizeTotpSecret('otpauth://totp/SAP:user?secret=abcdefgh&issuer=SAP')).toBe('ABCDEFGH');
  });

  it('upper-cases and strips spaces from a bare seed', () => {
    expect(normalizeTotpSecret(' ab cd ef ')).toBe('ABCDEF');
  });
});
