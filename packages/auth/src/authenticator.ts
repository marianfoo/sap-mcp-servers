import { existsSync, readFileSync } from 'fs';
import { resolve as resolvePath } from 'path';
import {
  chromium,
  firefox,
  webkit,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type BrowserType as PwBrowserType,
  type Cookie,
  type Page
} from 'playwright';
import type {
  AuthConfig,
  AuthSession,
  AuthStatus,
  CachedToken,
  Logger,
  ResolvedAuthMethod,
  ServiceProfile
} from './types.js';
import { AuthenticationError, BrowserNotFoundError, CertificateLoadError } from './errors.js';
import { defaultLogger } from './logger.js';
import { loadCachedToken, removeCachedToken, saveCachedToken } from './cookie-cache.js';
import { loadSharedSsoStorageState, loadSharedSsoToken, saveSharedSsoStorageState } from './sso-storage-state.js';
import { selectCookies, serializeCookies } from './cookie-scope.js';
import { performCertificateNavigation, performInteractiveLogin, performPasswordLogin } from './ias-login.js';
import {
  DEFAULT_DEVICE_COOKIE_EXTENSION_DAYS,
  extendDeviceCookieExpiry,
  isDeviceCookie,
  resolveTrustEnd,
  soonestExpiry,
  splitCookies
} from './device-cookies.js';
import { EXPIRY_BUFFER_MS, computeCookieExpiry } from './session-lifetime.js';

const CERTIFICATE_ORIGIN = 'https://accounts.sap.com';
const BROWSERS: Record<string, PwBrowserType> = { chromium, firefox, webkit };
const DAY_MS = 24 * 60 * 60 * 1000;

interface AuthState {
  token?: string;
  cookies?: Cookie[];
  expiresAt?: number;
  authMethod?: ResolvedAuthMethod;
  trustedUntil?: number;
}

export class SapWebAuthenticator {
  private authState: AuthState = {};
  private sessionPromise: Promise<AuthSession> | null = null;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private skipSharedSsoOnce = false;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private readonly log: Logger;

  constructor(private readonly config: AuthConfig, private readonly profile: ServiceProfile) {
    this.log = config.logger ?? defaultLogger;
    if (config.tokenCacheFile) this.log.warn(`${profile.serviceName} token cache: ${resolvePath(config.tokenCacheFile)}`);
    if (config.ssoStorageStateFile) {
      this.log.warn(`Shared SAP SSO state: ${resolvePath(config.ssoStorageStateFile)}`);
    }
  }

  private now(): number {
    return this.config.now?.() ?? Date.now();
  }

  /**
   * Returns a valid authenticated session, performing login if needed.
   * Single-flight: concurrent callers share one in-progress attempt.
   */
  async ensureSession(): Promise<AuthSession> {
    if (this.isStateValid()) {
      return this.buildSession();
    }
    if (this.sessionPromise) {
      return this.sessionPromise;
    }
    this.sessionPromise = this.performAuth();
    try {
      return await this.sessionPromise;
    } finally {
      this.sessionPromise = null;
    }
  }

  /**
   * Report what the authenticator currently knows without logging in. Used by
   * the CLI and by server startup banners. Reads the on-disk cache as well, so
   * it also works in a fresh process.
   */
  status(): AuthStatus {
    const fromDisk = !this.authState.token;
    const disk = fromDisk ? loadCachedToken(this.config.tokenCacheFile, this.log) : null;
    const source = fromDisk ? disk : this.authState;
    const cookies = source?.cookies ?? [];
    const hasSession = fromDisk ? !!disk?.access_token : !!this.authState.token;
    const now = this.now();
    // The client expiry is deliberately stretched; the server window is the truth.
    const effectiveTrust = resolveTrustEnd(cookies, now, source?.trustedUntil);
    return {
      hasSession,
      valid: this.isStateValid(),
      trustedUntil: effectiveTrust,
      trustDaysLeft: effectiveTrust ? Math.floor((effectiveTrust - now) / DAY_MS) : undefined,
      totpConfigured: !!(this.config.totpSecret || this.config.totpSecretCommand),
      expiresAt: source?.expiresAt,
      authMethod: source?.authMethod
    };
  }

  /**
   * Drop the *session* but keep the trusted-device cookies (memory + disk).
   * Called on a 401/expired session: the 30-minute session dies, the 90-day MFA
   * bypass must not. The next ensureSession() logs in again without a second
   * factor.
   */
  invalidateAuth(): void {
    this.log.warn(`Invalidating cached ${this.profile.serviceName} session (keeping device cookies)`);
    const disk = loadCachedToken(this.config.tokenCacheFile, this.log);
    const current = this.authState.cookies ?? disk?.cookies ?? [];
    const trustedUntil = this.authState.trustedUntil ?? disk?.trustedUntil;
    const authMethod = this.authState.authMethod ?? disk?.authMethod;
    const deviceCookies = current.filter(isDeviceCookie);
    this.authState = deviceCookies.length ? { cookies: deviceCookies, trustedUntil, authMethod } : {};
    this.skipSharedSsoOnce = true;
    this.stopKeepAlive();
    this.persistDeviceOnly(deviceCookies, trustedUntil);
  }

  /** Alias kept for callers that expressed the intent more explicitly. */
  dropSessionCookies(): void {
    this.invalidateAuth();
  }

  /**
   * Full logout: forget session *and* device cookies, so the next login asks for
   * a passcode again (which re-arms the 90-day window). Does not revoke the
   * trust server-side.
   */
  logout(): void {
    this.log.warn(`Logging out of ${this.profile.serviceName} (device cookies dropped; next login needs MFA)`);
    this.authState = {};
    this.skipSharedSsoOnce = true;
    this.stopKeepAlive();
    removeCachedToken(this.config.tokenCacheFile, this.log);
  }

  /** Force a fresh login (used by HEADFUL "login only" flows to mint shared SSO state). */
  async loginOnly(): Promise<AuthSession> {
    this.invalidateAuth();
    return this.ensureSession();
  }

  async destroy(): Promise<void> {
    this.authState = {};
    this.stopKeepAlive();
    await this.cleanup();
  }

  private async performAuth(): Promise<AuthSession> {
    await this.authenticate();
    if (!this.authState.token) {
      throw new AuthenticationError('Authentication completed but no cookies were captured');
    }
    return this.buildSession();
  }

  private buildSession(): AuthSession {
    return {
      cookieHeader: this.authState.token!,
      cookies: this.authState.cookies ?? [],
      expiresAt: this.authState.expiresAt!,
      storageStateFile: this.config.ssoStorageStateFile,
      authMethod: this.authState.authMethod ?? 'password'
    };
  }

  private isStateValid(): boolean {
    if (!this.authState.token || !this.authState.expiresAt) return false;
    return this.now() < this.authState.expiresAt - EXPIRY_BUFFER_MS;
  }

  private applyState(cached: CachedToken): void {
    const cookies = cached.cookies ?? [];
    const { session } = splitCookies(cookies);
    const expiresAt = session.length
      ? Math.min(cached.expiresAt, computeCookieExpiry(session, this.config.maxSessionAgeH, this.now()))
      : cached.expiresAt;
    this.authState = {
      token: cached.access_token,
      cookies,
      expiresAt,
      authMethod: cached.authMethod,
      trustedUntil: cached.trustedUntil
    };
  }

  /**
   * Write only the device cookies back to the cache file, with a far-future
   * expiry, so the trust survives the session and any later login replays it.
   */
  private persistDeviceOnly(deviceCookies: Cookie[], trustedUntil?: number): void {
    if (deviceCookies.length === 0) {
      removeCachedToken(this.config.tokenCacheFile, this.log);
      return;
    }
    const days = this.config.deviceCookieExtensionDays ?? DEFAULT_DEVICE_COOKIE_EXTENSION_DAYS;
    const extended = extendDeviceCookieExpiry(deviceCookies, days, this.now());
    saveCachedToken(
      this.config.tokenCacheFile,
      { access_token: '', cookies: extended, expiresAt: 0, authMethod: this.authState.authMethod, trustedUntil },
      this.log
    );
  }

  private resolveAuthMethod(): ResolvedAuthMethod {
    const hasPassword = !!(this.config.sapUsername && this.config.sapPassword);
    const hasCertificate = !!(this.config.pfxPath && this.config.pfxPassphrase);

    if (this.config.authMethod === 'password') {
      if (!hasPassword) throw new AuthenticationError('Password auth requested but SAP_USERNAME or SAP_PASSWORD is not set');
      return 'password';
    }
    if (this.config.authMethod === 'certificate') {
      if (!hasCertificate) throw new AuthenticationError('Certificate auth requested but PFX_PATH or PFX_PASSPHRASE is not set');
      return 'certificate';
    }
    if (this.config.authMethod === 'interactive') {
      if (!this.config.headful) throw new AuthenticationError('Interactive auth requested but HEADFUL is not true');
      return 'interactive';
    }

    if (hasPassword) {
      this.log.warn('Auto auth: using username/password authentication');
      return 'password';
    }
    if (hasCertificate) {
      this.log.warn('Auto auth: using SAP Passport certificate authentication');
      return 'certificate';
    }
    if (this.config.headful) {
      this.log.warn('Auto auth: no credentials configured, using interactive browser login');
      return 'interactive';
    }

    throw new AuthenticationError(
      'No authentication credentials configured. Set SAP_USERNAME + SAP_PASSWORD, PFX_PATH + PFX_PASSPHRASE, ' +
      'or HEADFUL=true for interactive login.'
    );
  }

  private prepareClientCertificate() {
    const certPath = this.config.pfxPath!;
    try {
      if (!existsSync(certPath)) {
        throw new Error(`PFX file not found: ${certPath}`);
      }
      return {
        origin: CERTIFICATE_ORIGIN,
        pfx: readFileSync(certPath),
        passphrase: this.config.pfxPassphrase
      };
    } catch (error) {
      throw new CertificateLoadError(certPath, error as Error);
    }
  }

  private async launchBrowser(headless: boolean): Promise<Browser> {
    const type = this.config.browserType ?? 'chromium';
    const launcher = BROWSERS[type];
    if (!launcher) throw new BrowserNotFoundError(type);

    const maxRetries = this.config.launchRetries ?? 3;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await launcher.launch({ headless });
      } catch (error) {
        lastError = error as Error;
        const message = lastError.message;
        this.log.error(`Browser launch failed (attempt ${attempt}/${maxRetries}): ${message}`);
        if ((message.includes('pthread_create') || message.includes('Resource temporarily unavailable')) && attempt < maxRetries) {
          const delayMs = Math.pow(2, attempt) * 1000;
          this.log.warn(`Resource exhaustion, retrying in ${delayMs / 1000}s...`);
          await new Promise(resolve => setTimeout(resolve, delayMs));
          continue;
        }
        if (attempt >= maxRetries) break;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    throw lastError ?? new BrowserNotFoundError(type);
  }

  private async authenticate(): Promise<void> {    const cached = loadCachedToken(this.config.tokenCacheFile, this.log);
    if (cached && cacheIsFresh(cached, this.now())) {
      if (this.profile.validateSession) {
        this.log.warn(`Validating cached ${this.profile.serviceName} cookies`);
        if (await this.profile.validateSession(cached.access_token, cached.cookies)) {
          this.log.warn(`Using cached ${this.profile.serviceName} cookies`);
          this.applyState(cached);
          this.startKeepAlive();
          return;
        }
        this.log.warn(`Cached ${this.profile.serviceName} cookies failed validation; forcing fresh authentication`);
        this.persistDeviceOnly((cached.cookies ?? []).filter(isDeviceCookie), cached.trustedUntil);
      } else {
        this.log.warn(`Using cached ${this.profile.serviceName} cookies`);
        this.applyState(cached);
        this.startKeepAlive();
        return;
      }
    }

    if (this.config.sharedSsoTokenFastPath && !this.skipSharedSsoOnce) {
      const sso = loadSharedSsoToken(this.config.ssoStorageStateFile, this.config.maxSessionAgeH, this.log);
      if (sso && (!this.profile.validateSession || await this.profile.validateSession(sso.access_token, sso.cookies))) {
        this.log.warn('Using shared SAP SSO browser state');
        this.applyState(sso);
        saveCachedToken(this.config.tokenCacheFile, sso, this.log);
        this.startKeepAlive();
        return;
      }
      if (sso) this.log.warn(`Shared SAP SSO cookies failed ${this.profile.serviceName} validation; forcing fresh authentication`);
    } else if (this.skipSharedSsoOnce) {
      this.log.warn('Skipping shared SAP SSO browser state for this authentication retry');
      this.skipSharedSsoOnce = false;
    }

    const authMethod = this.resolveAuthMethod();
    const headless = !this.config.headful;
    const startTime = this.now();
    this.log.warn(`Starting ${this.profile.serviceName} authentication (method: ${authMethod}, headless: ${headless})`);

    try {
      this.browser = await this.launchBrowser(headless);

      const contextOptions: BrowserContextOptions = {
        ignoreHTTPSErrors: true,
        locale: 'en-US',
        viewport: { width: 1440, height: 900 }
      };
      if (this.profile.userAgent) {
        contextOptions.userAgent = this.profile.userAgent;
      }
      const sharedState = loadSharedSsoStorageState(this.config.ssoStorageStateFile, this.log);
      if (sharedState) {
        contextOptions.storageState = sharedState;
        this.log.warn(`Loading shared SAP SSO browser state from ${this.config.ssoStorageStateFile}`);
      }
      if (authMethod === 'certificate') {
        contextOptions.clientCertificates = [this.prepareClientCertificate()];
      }

      try {
        this.context = await this.browser.newContext(contextOptions);
      } catch (error) {
        if (!sharedState) throw error;
        // Playwright validates cookie/origin fields. If it cannot restore them,
        // retry with an empty context; never delete another server's shared file.
        this.log.warn('Could not restore shared SAP SSO state; starting a fresh browser login');
        delete contextOptions.storageState;
        this.context = await this.browser.newContext(contextOptions);
      }

      // Replay persisted device cookies into the fresh context, so a password
      // login on a trusted browser does not ask for a second factor.
      const staleDeviceCookies = (cached?.cookies ?? []).filter(
        cookie => isDeviceCookie(cookie) && (cookie.expires === -1 || cookie.expires * 1000 > this.now())
      );
      if (staleDeviceCookies.length > 0) {
        await this.context.addCookies(staleDeviceCookies);
        this.log.warn(`Replayed ${staleDeviceCookies.length} trusted-device cookie(s)`);
      }

      this.page = await this.context.newPage();
      this.page.on('dialog', dialog => {
        this.log.warn(`Dialog appeared: ${dialog.type()} ${dialog.message()}`);
        dialog.dismiss().catch(() => {});
      });

      const configuredTimeout = this.config.mfaTimeout;
      const deadline = Date.now() + (Number.isFinite(configuredTimeout) ? Math.max(0, configuredTimeout) : 180_000);
      if (authMethod === 'password') {
        await performPasswordLogin(this.page, this.config, this.profile, this.log);
      } else if (authMethod === 'certificate') {
        await performCertificateNavigation(this.page, this.config, this.profile, this.log);
      } else {
        await performInteractiveLogin(this.page, this.config, this.profile, this.log, deadline);
      }

      if (authMethod !== 'interactive') await this.page.waitForTimeout(1500);
      const { captured, cookieHeader } = await this.captureSession(
        this.context, this.page, authMethod === 'interactive' ? deadline : 0
      );

      const device = captured.filter(isDeviceCookie);
      const { session } = splitCookies(captured);
      const expiresAt = computeCookieExpiry(session.length ? session : captured, this.config.maxSessionAgeH, this.now());
      const trustEnd = resolveTrustEnd(device, this.now(), cached?.trustedUntil);
      this.authState = { token: cookieHeader, cookies: captured, expiresAt, authMethod, trustedUntil: trustEnd };

      const days = this.config.deviceCookieExtensionDays ?? DEFAULT_DEVICE_COOKIE_EXTENSION_DAYS;
      saveCachedToken(
        this.config.tokenCacheFile,
        {
          access_token: cookieHeader,
          cookies: extendDeviceCookieExpiry(captured, days, this.now()),
          expiresAt,
          authMethod,
          trustedUntil: trustEnd
        },
        this.log
      );

      if (trustEnd) {
        this.log.warn(
          `Trusted browser registered; MFA is skipped until ${new Date(trustEnd).toISOString()} ` +
          `(${Math.floor((trustEnd - this.now()) / DAY_MS)} days). Re-run with --logout before that date to re-arm.`
        );
      } else if (this.config.trustBrowser !== false) {
        this.log.warn('Login completed without a trusted-browser cookie; the next login may ask for a passcode again');
      }

      await saveSharedSsoStorageState(this.context, this.config.ssoStorageStateFile, this.log);
      this.startKeepAlive();

      this.log.warn(`${this.profile.serviceName} authentication completed in ${this.now() - startTime}ms (method: ${authMethod})`);
    } catch (error) {
      this.authState = {};
      const message = error instanceof Error ? error.message : String(error);
      this.log.error(`${this.profile.serviceName} authentication failed: ${message}`);
      throw error;
    } finally {
      await this.cleanup();
    }
  }

  /** A public landing page may render before the user selects Log On or finishes MFA. */
  private async captureSession(context: BrowserContext, page: Page, deadline: number) {
    for (;;) {
      const scoped = await selectCookies(context, this.profile.cookieScope);
      // Device cookies live on accounts.sap.com and may fall outside a narrow
      // service scope (e.g. an api.sap.com domain scope). Always keep them, or
      // the 90-day MFA bypass is lost on the next login.
      const device = (await context.cookies()).filter(isDeviceCookie);
      const captured = mergeCookies(scoped, device);
      const cookieHeader = serializeCookies(captured);
      if (cookieHeader && (!this.profile.validateSession || await this.profile.validateSession(cookieHeader, captured))) {
        return { captured, cookieHeader };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new AuthenticationError(cookieHeader
          ? `${this.profile.serviceName} login produced cookies, but the service still rejected the session. Verify service access and complete SAP sign-in with HEADFUL=true, or configure PFX_PATH and PFX_PASSPHRASE.`
          : `${this.profile.serviceName}: no service cookies were captured. Complete SAP sign-in in the browser before the timeout.`);
      }
      await page.waitForTimeout(Math.min(3000, remaining));
    }
  }

  /**
   * Cheap periodic request that keeps the IdP session from idling out while the
   * process runs. Best effort: failures are logged and ignored. No-op unless
   * `keepAliveIntervalMs` is set.
   */
  private startKeepAlive(): void {
    this.stopKeepAlive();
    const intervalMs = this.config.keepAliveIntervalMs ?? 0;
    if (intervalMs <= 0) return;
    const url = this.profile.keepAliveUrl ?? this.config.sapLoginUrl ?? this.profile.appUrl;
    if (!url) return;

    this.keepAliveTimer = setInterval(() => {
      const cookieHeader = this.authState.token;
      if (!cookieHeader) return;
      fetch(url, { headers: { cookie: cookieHeader, referer: 'https://me.sap.com/' } })
        .then(response => {
          if (!response.ok) this.log.warn(`Keepalive ${response.status} for ${url}`);
        })
        .catch(error => this.log.warn(`Keepalive failed: ${(error as Error).message}`));
    }, intervalMs);
    this.keepAliveTimer.unref?.();
    this.log.warn(`Keeping the IdP session warm every ${Math.round(intervalMs / 1000)}s`);
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private async cleanup(): Promise<void> {
    if (this.browser) {
      await this.browser.close().catch(error => this.log.warn('Failed to close browser', error));
      this.browser = null;
      this.context = null;
      this.page = null;
    }
  }
}

/** Merge cookies, keeping the first occurrence of each domain+name pair. */
function mergeCookies(primary: Cookie[], extra: Cookie[]): Cookie[] {
  const seen = new Set(primary.map(cookie => `${cookie.domain}|${cookie.name}`));
  const merged = [...primary];
  for (const cookie of extra) {
    const key = `${cookie.domain}|${cookie.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(cookie);
  }
  return merged;
}

function cacheIsFresh(cached: CachedToken, now: number): boolean {
  if (typeof cached.expiresAt !== 'number' || cached.expiresAt <= 0) return false;
  if (!cached.access_token) return false;
  if (now >= cached.expiresAt - EXPIRY_BUFFER_MS) return false;
  // Never trust cookies that already expired on disk, even if the TTL says so.
  const soonest = soonestExpiry(cached.cookies ?? []);
  return !soonest || now < soonest;
}
