import { isAbsolute, join, resolve } from 'path';
import { homedir } from 'os';
import type { AuthConfig, AuthMethod, BrowserType, Logger, MfaMode } from './types.js';

export interface LoadAuthConfigOptions {
  /** Absolute default path for the cookie cache when no env var is set. */
  defaultTokenCacheFile: string;
  /** Env var names checked (in order) for an explicit cookie cache path. */
  tokenCacheEnvVars?: string[];
  sharedSsoTokenFastPath?: boolean;
  logger?: Logger;
  /** Override any resolved field (e.g. inject sapLoginUrl). */
  overrides?: Partial<AuthConfig>;
}

/** Env-driven MFA / trusted-browser options shared by all three servers. */
export interface MfaEnvOptions {
  mfaMode: MfaMode;
  totpSecret?: string;
  totpSecretCommand?: string;
  trustBrowser: boolean;
  notify: boolean;
  deviceCookieExtensionDays: number;
  keepAliveIntervalMs: number;
}

/**
 * Read the MFA-related env vars. Servers that build their own AuthConfig (rather
 * than using loadAuthConfigFromEnv) spread this into it.
 */
export function loadMfaOptionsFromEnv(
  headful: boolean,
  logger?: Logger,
  overrides: Partial<MfaEnvOptions> = {}
): MfaEnvOptions {
  const env = process.env;
  return {
    // An explicit MFA_MODE wins; otherwise keep the old headful behaviour when a
    // window is opened, and answer the second factor out of band (headless) when not.
    mfaMode: normalizeMfaMode(env.MFA_MODE, headful ? 'headful' : 'auto', logger),
    totpSecret: env.TOTP_SECRET || undefined,
    totpSecretCommand: env.TOTP_SECRET_CMD || undefined,
    trustBrowser: env.TRUST_BROWSER !== 'false',
    notify: env.NOTIFY !== 'false',
    deviceCookieExtensionDays: parseNumber(env.DEVICE_COOKIE_EXTENSION_DAYS, 395, logger),
    keepAliveIntervalMs: parseNumber(env.KEEPALIVE_INTERVAL_MS, 0, logger),
    ...overrides
  };
}

/**
 * Build an AuthConfig from the SAP MCP env vars. Reads both MAX_JWT_AGE_H and
 * MAX_COOKIE_AGE_H for backwards compatibility across the three servers.
 */
export function loadAuthConfigFromEnv(options: LoadAuthConfigOptions): AuthConfig {
  const env = process.env;
  const headful = env.HEADFUL === 'true';
  const tokenCacheFile =
    firstEnv(options.tokenCacheEnvVars ?? ['TOKEN_CACHE_FILE']) ?? options.defaultTokenCacheFile;

  const config: AuthConfig = {
    authMethod: normalizeAuthMethod(env.AUTH_METHOD, options.logger),
    sapUsername: env.SAP_USERNAME || undefined,
    sapPassword: env.SAP_PASSWORD || undefined,
    pfxPath: resolveOptionalPath(env.PFX_PATH),
    pfxPassphrase: env.PFX_PASSPHRASE || undefined,
    sapLoginUrl: env.SAP_LOGIN_URL || 'https://me.sap.com/home',
    mfaTimeout: Number.parseInt(env.MFA_TIMEOUT || '180000', 10),
    ...loadMfaOptionsFromEnv(headful, options.logger),
    maxSessionAgeH: Number.parseInt(env.MAX_JWT_AGE_H || env.MAX_COOKIE_AGE_H || '12', 10),
    headful,
    tokenCacheFile: resolveOptionalPath(tokenCacheFile) ?? tokenCacheFile,
    ssoStorageStateFile: resolveOptionalPath(
      env.SAP_SSO_STORAGE_STATE || join(env.HOME || homedir(), '.sap-mcp', 'sso-storage-state.json')
    ),
    browserType: normalizeBrowserType(env.PLAYWRIGHT_BROWSER_TYPE),
    sharedSsoTokenFastPath: options.sharedSsoTokenFastPath,
    logger: options.logger
  };

  return { ...config, ...options.overrides };
}

function firstEnv(names: string[]): string | undefined {
  for (const name of names) {
    if (process.env[name]) return process.env[name];
  }
  return undefined;
}

function normalizeAuthMethod(value: string | undefined, logger?: Logger): AuthMethod {
  if (value === 'password' || value === 'certificate' || value === 'interactive' || value === 'auto') {
    return value;
  }
  if (value) {
    logger?.warn(`Unsupported AUTH_METHOD="${value}", falling back to auto`);
  }
  return 'auto';
}

function normalizeBrowserType(value: string | undefined): BrowserType | undefined {
  if (value === 'chromium' || value === 'firefox' || value === 'webkit') return value;
  return undefined;
}

function normalizeMfaMode(value: string | undefined, fallback: MfaMode, logger?: Logger): MfaMode {
  if (value === 'auto' || value === 'totp' || value === 'interactive' || value === 'headful') return value;
  if (value) logger?.warn(`Unsupported MFA_MODE="${value}", falling back to ${fallback}`);
  return fallback;
}

function parseNumber(value: string | undefined, fallback: number, logger?: Logger): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  logger?.warn(`Ignoring invalid number "${value}", using ${fallback}`);
  return fallback;
}

function resolveOptionalPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let resolvedPath = value;
  if (resolvedPath.startsWith('~')) {
    const home = process.env.HOME || homedir();
    resolvedPath = join(home, resolvedPath.slice(1));
  }
  if (!isAbsolute(resolvedPath)) {
    resolvedPath = join(process.cwd(), resolvedPath);
  }
  return resolve(resolvedPath);
}
