import { createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AuthConfig, Logger } from './types.js';

const execFileAsync = promisify(execFile);
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input: string): Buffer {
  const clean = input.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const character of clean) {
    const index = BASE32_ALPHABET.indexOf(character);
    if (index === -1) throw new Error(`Invalid base32 character "${character}" in TOTP secret`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s step) — the scheme SAP ID uses. */
export function totp(
  secret: string,
  options: { step?: number; digits?: number; at?: number; skewSteps?: number } = {}
): string {
  const { step = 30, digits = 6, at = Date.now(), skewSteps = 0 } = options;
  const counter = Math.floor(at / 1000 / step) + skewSteps;
  const buffer = Buffer.alloc(8);
  buffer.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  buffer.writeUInt32BE(counter >>> 0, 4);
  const hmac = createHmac('sha1', base32Decode(secret)).update(buffer).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    (hmac[offset + 1] << 16) |
    (hmac[offset + 2] << 8) |
    hmac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** Seconds left in the current step; wait for the next one when fewer than 5 remain. */
export function secondsLeft(step = 30, now = Date.now()): number {
  return step - (Math.floor(now / 1000) % step);
}

/** Generate a passcode, rolling into the next step if the current one is nearly over. */
export function freshTotp(secret: string, now = Date.now()): string {
  return totp(secret, { at: now, skewSteps: secondsLeft(30, now) < 5 ? 1 : 0 });
}

/** Accepts a bare base32 seed or an `otpauth://` URI. */
export function normalizeTotpSecret(input: string): string {
  const match = /[?&]secret=([A-Za-z2-7]+)/.exec(input);
  return (match ? match[1] : input).replace(/\s/g, '').toUpperCase();
}

/**
 * Resolve the TOTP seed from config, falling back to a command (Keychain, pass,
 * op, …). Returns undefined when nothing is configured or the command fails.
 */
export async function resolveTotpSecret(
  config: Pick<AuthConfig, 'totpSecret' | 'totpSecretCommand'>,
  logger?: Logger
): Promise<string | undefined> {
  if (config.totpSecret) return normalizeTotpSecret(config.totpSecret);
  if (!config.totpSecretCommand) return undefined;
  try {
    const { stdout } = await execFileAsync('/bin/sh', ['-c', config.totpSecretCommand]);
    const secret = normalizeTotpSecret(stdout.trim());
    return secret || undefined;
  } catch (error) {
    logger?.warn(`Could not read TOTP secret via command: ${(error as Error).message}`);
    return undefined;
  }
}
