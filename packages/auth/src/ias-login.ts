import type { Page } from 'playwright';
import type { AuthConfig, Logger, ServiceProfile } from './types.js';
import { AuthenticationError } from './errors.js';
import { promptForPasscode } from './mfa-broker.js';
import { freshTotp, resolveTotpSecret } from './totp.js';

const USERNAME_SELECTORS = [
  '#j_username',
  'input[name="j_username"]',
  'input[name="username"]',
  'input[name="email"]',
  'input[type="email"]',
  '#logOnFormUsername',
  'input[name="logOnFormUsername"]',
  '#USERNAME_FIELD input',
  'input[id*="username" i]',
  'input[id*="email" i]',
  'input[placeholder*="Email" i]',
  'input[placeholder*="User ID" i]',
  'input[aria-label*="Email" i]',
  'input[aria-label*="User ID" i]'
];

const PASSWORD_SELECTORS = [
  '#j_password',
  'input[name="j_password"]',
  'input[name="password"]',
  'input[type="password"]',
  '#logOnFormPassword',
  'input[name="logOnFormPassword"]',
  '#PASSWORD_FIELD input',
  'input[id*="password" i]',
  'input[placeholder*="Password" i]',
  'input[aria-label*="Password" i]'
];

const CONTINUE_SELECTORS = [
  '#logOnFormSubmit',
  'button[type="submit"]',
  'input[type="submit"]',
  'button:has-text("Continue")',
  '[role="button"]:has-text("Continue")',
  'input[type="submit"][value*="Continue" i]',
  'button:has-text("Next")',
  '[role="button"]:has-text("Next")',
  'button[id*="continue" i]',
  'button[id*="next" i]',
  'a[id*="continue" i]'
];

const SUBMIT_SELECTORS = [
  '#logOnFormSubmit',
  'button[type="submit"]',
  'input[type="submit"]',
  'button:has-text("Sign In")',
  'button:has-text("Sign in")',
  '[role="button"]:has-text("Sign In")',
  '[role="button"]:has-text("Sign in")',
  'button:has-text("Log On")',
  'button:has-text("Log in")',
  'button:has-text("Continue")',
  '[role="button"]:has-text("Continue")',
  'button[id*="login" i]',
  'button[id*="signin" i]',
  'button[id*="submit" i]'
];

const SAP_PUBLIC_IDENTITY_ORIGIN = 'https://accounts.sap.com';
const STANDARD_CUSTOMER_IAS_SUFFIXES = [
  '.accounts.ondemand.com',
  '.accounts.cloud.sap',
  '.accounts.sapcloud.cn'
];
const CUSTOMER_IAS_AUTH_PATH_PREFIXES = ['/saml2/', '/oauth2/', '/ui/public', '/ids/'];
const IAS_BOOTSTRAP_TIMEOUT_MS = 10000;

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function isStandardCustomerIasHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return STANDARD_CUSTOMER_IAS_SUFFIXES.some(suffix => normalized.endsWith(suffix));
}

function isStandardCustomerIasAuthUrl(value: string): boolean {
  const parsed = parseUrl(value);
  if (!parsed || !isStandardCustomerIasHostname(parsed.hostname)) return false;
  const path = parsed.pathname.toLowerCase();
  return CUSTOMER_IAS_AUTH_PATH_PREFIXES.some(prefix => path.startsWith(prefix));
}

function isCustomerIasBootstrapPage(url: string, title: string): boolean {
  const parsed = parseUrl(url);
  if (!parsed || !isStandardCustomerIasHostname(parsed.hostname)) return false;
  return parsed.pathname.toLowerCase().startsWith('/admin') &&
    title.toLowerCase().includes('administration console');
}

function allowedCredentialOrigins(config: AuthConfig): Set<string> {
  const origins = new Set([SAP_PUBLIC_IDENTITY_ORIGIN]);
  const configuredLogin = config.sapLoginUrl ? parseUrl(config.sapLoginUrl) : undefined;
  if (
    configuredLogin?.protocol === 'https:' &&
    isStandardCustomerIasHostname(configuredLogin.hostname)
  ) {
    origins.add(configuredLogin.origin);
  }
  return origins;
}

// Login selectors intentionally support several IAS page variants. Re-check the
// top-level origin immediately before every fill so a redirect cannot rebind a
// generic username/password selector to a delegated or lookalike identity site.
function requireCredentialOrigin(
  page: Page,
  config: AuthConfig,
  field: 'username' | 'password',
  expectedOrigin?: string
): string {
  const parsed = parseUrl(page.url());
  const origin = parsed?.origin;
  const allowed = allowedCredentialOrigins(config);

  if (!origin || !allowed.has(origin)) {
    throw new AuthenticationError(
      `Refusing to fill SAP ${field} on untrusted origin ${origin ?? 'unknown'}. ` +
      `Allowed credential origins: ${[...allowed].join(', ')}. ` +
      'The login may have been delegated to a corporate identity provider; complete that flow with a separate interactive login.'
    );
  }
  if (expectedOrigin && origin !== expectedOrigin) {
    throw new AuthenticationError(
      `Refusing to fill SAP ${field} after the credential origin changed from ${expectedOrigin} to ${origin}. ` +
      'The login may have been delegated to a corporate identity provider; complete that flow with a separate interactive login.'
    );
  }
  return origin;
}

export function isOnAuthPage(url: string, title: string): boolean {
  const combined = `${url} ${title}`.toLowerCase();
  return (
    isStandardCustomerIasAuthUrl(url) ||
    combined.includes('authentication') ||
    combined.includes('accounts.sap.com') ||
    combined.includes('login') ||
    combined.includes('oauth') ||
    combined.includes('saml') ||
    combined.includes('sign in') ||
    combined.includes('log on') ||
    combined.includes('two-factor') ||
    combined.includes('verify') ||
    combined.includes('passcode')
  );
}

export function isAuthUrl(url: string): boolean {
  const value = url.toLowerCase();
  return (
    isStandardCustomerIasAuthUrl(url) ||
    value.includes('authentication') ||
    value.includes('accounts.sap.com') ||
    value.includes('login') ||
    value.includes('oauth') ||
    value.includes('saml') ||
    value.includes('two-factor') ||
    value.includes('verify') ||
    value.includes('passcode')
  );
}

async function openAuthPage(page: Page, url: string, label: string, logger: Logger): Promise<void> {
  try {
    const response = await page.goto(url, { waitUntil: 'commit', timeout: 45000 });
    if (response?.headers()['com.sap.cloud.security.login'] === 'login-request') {
      // SAP Neo first posts an HTML form through authn.hana.ondemand.com.
      // Wait for the identity page, not that intermediate SAML form. Do not
      // reload its URL: SAML requests can be single-use.
      const serviceOrigin = new URL(url).origin;
      await page.waitForURL(next => next.origin !== serviceOrigin &&
        next.origin !== 'https://authn.hana.ondemand.com',
      { timeout: IAS_BOOTSTRAP_TIMEOUT_MS, waitUntil: 'domcontentloaded' }).catch(() => {
        // Existing SSO may return straight to the service; the caller still
        // validates its session after navigation.
        logger.warn(`${label} SAML redirect wait ended; checking the current page`);
      });
      // The identity provider may silently post a SAML response back instead of
      // showing a login form. Let either outcome settle before filling fields.
      await Promise.any([
        page.waitForURL(next => next.origin === serviceOrigin,
          { timeout: IAS_BOOTSTRAP_TIMEOUT_MS, waitUntil: 'domcontentloaded' }),
        page.locator(USERNAME_SELECTORS.map(selector => `${selector}:visible`).join(', '))
          .first().waitFor({ state: 'visible', timeout: IAS_BOOTSTRAP_TIMEOUT_MS })
      ]).catch(() => logger.warn(`${label} SAML sign-in did not settle; checking the current page`));
    }
  } catch (error) {
    const currentUrl = page.url();
    if (!currentUrl || currentUrl === 'about:blank') {
      throw error;
    }
    logger.warn(`${label} navigation did not settle at ${currentUrl}; continuing with login detection`, error);
  }

  await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {
    logger.warn(`${label} DOMContentLoaded wait timed out; continuing with login detection`);
  });

  const committedUrl = page.url();
  const committedTitle = await page.title();
  if (isCustomerIasBootstrapPage(committedUrl, committedTitle)) {
    logger.warn(`${label} reached the SAP Cloud Identity Services bootstrap page; waiting for its authentication redirect`);
    const redirected = await page.waitForURL(
      next => next.toString() !== committedUrl,
      { timeout: IAS_BOOTSTRAP_TIMEOUT_MS, waitUntil: 'commit' }
    ).then(() => true).catch(() => false);

    if (redirected) {
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {
        logger.warn(`${label} authentication redirect did not finish loading; continuing with login detection`);
      });
    } else {
      logger.warn(`${label} SAP Cloud Identity Services bootstrap did not redirect within ${IAS_BOOTSTRAP_TIMEOUT_MS / 1000}s`);
    }
  }
}

/**
 * Wait until any of the selectors matches a visible element. Resilient to
 * navigations: a destroyed execution context on one poll is simply retried.
 */
async function waitForAnyVisible(
  page: Page,
  selectors: string[],
  timeout: number
): Promise<{ selector: string; locator: ReturnType<Page['locator']> } | null> {
  const deadline = Date.now() + timeout;
  do {
    for (const selector of selectors) {
      const locator = page.locator(selector).first();
      if (await locator.isVisible().catch(() => false)) return { selector, locator };
    }
    if (Date.now() < deadline) await page.waitForTimeout(250).catch(() => {});
  } while (Date.now() < deadline);
  return null;
}

async function tryFillFirstVisible(
  page: Page,
  selectors: string[],
  value: string,
  label: string,
  timeout: number,
  logger: Logger,
  beforeFill?: () => void
): Promise<boolean> {
  // One deadline for the whole phase. Sequential waits used to multiply a
  // missing password field's 15-second timeout by every supported selector.
  const visible = await page.waitForSelector(selectors.map(selector => `${selector}:visible`).join(', '),
    { timeout, state: 'visible' }).catch(() => null);
  if (!visible) return false;
  await visible.dispose();
  for (const selector of selectors) {
    const field = await page.$(`${selector}:visible`);
    if (field && await field.isVisible()) {
      beforeFill?.();
      await field.click({ clickCount: 3 });
      beforeFill?.(); // A click must not move credential entry to another origin.
      await field.fill(value);
      logger.warn(`Filled ${label} field using selector ${selector}`);
      return true;
    }
  }
  return false;
}

async function fillFirstVisible(
  page: Page,
  selectors: string[],
  value: string,
  label: string,
  logger: Logger,
  beforeFill?: () => void
): Promise<void> {
  const filled = await tryFillFirstVisible(page, selectors, value, label, 5000, logger, beforeFill);
  if (!filled) {
    await page.screenshot({ path: `debug-${label}-not-found.png`, fullPage: true }).catch(() => {});
    throw new AuthenticationError(`Could not find ${label} field on SAP login page`);
  }
}

async function clickFirstVisible(page: Page, selectors: string[], label: string, logger: Logger): Promise<void> {
  for (const selector of selectors) {
    const element = await page.waitForSelector(selector, { timeout: 3000, state: 'visible' }).catch(() => null);
    if (element) {
      await element.click();
      logger.warn(`Clicked ${label} button using selector ${selector}`);
      return;
    }
  }
  throw new AuthenticationError(`Could not find ${label} button on SAP login page`);
}

const OTP_SELECTORS = [
  '#j_otpcode',
  'input[name="j_otpcode"]',
  'input[id*="otp" i]',
  'input[id*="passcode" i]',
  'input[name*="passcode" i]',
  'input[autocomplete="one-time-code"]',
  'input[inputmode="numeric"]'
];

const REMEMBER_ME_SELECTORS = ['#rememberme', 'input[name="rememberme"]', 'input[id*="remember" i]'];

const TRUST_BROWSER_SELECTORS = ['#mfa_trust', 'input[name="mfa_trust"]', 'input[id*="trust" i]'];

const METHOD_CHOOSER_SELECTORS = [
  'text=TOTP Two-Factor Authentication',
  'text=Two-Factor Authentication',
  '#totp',
  '[id*="totp" i]'
];

/** The custom SAP checkboxes are visually hidden; a DOM click works where locator.check() does not. */
async function tickCheckbox(page: Page, selectors: string[], label: string, logger: Logger): Promise<boolean> {
  for (const selector of selectors) {
    // Presence only: the SAP checkboxes are visually hidden, so isVisible() is false.
    const element = await page.$(selector).catch(() => null);
    if (!element) continue;
    await element
      .evaluate(input => {
        const checkbox = input as HTMLInputElement;
        if (!checkbox.checked) checkbox.click();
      })
      .catch(() => {});
    await element.dispose().catch(() => {});
    logger.warn(`Ticked "${label}" (${selector})`);
    return true;
  }
  logger.warn(`"${label}" checkbox not found`);
  return false;
}

async function visible(page: Page, selectors: string[], timeout = 1500): Promise<string | null> {
  return (await waitForAnyVisible(page, selectors, timeout))?.selector ?? null;
}

/**
 * Complete a second-factor challenge: pick the TOTP method, obtain a passcode
 * (generated from a seed, or asked out of band) and submit it, retrying once on
 * a rejected code.
 */
async function completeMfaIfNeeded(
  page: Page,
  config: AuthConfig,
  profile: ServiceProfile,
  logger: Logger,
  trust: boolean,
  totpSecret: string | undefined
): Promise<void> {
  if (await visible(page, METHOD_CHOOSER_SELECTORS, 4000)) {
    logger.warn('Two-factor method chooser shown; selecting TOTP');
    await page.locator(METHOD_CHOOSER_SELECTORS[0]).first().click({ force: true }).catch(async () => {
      await page.locator('text=Two-Factor Authentication').first().click({ force: true }).catch(() => {});
    });
  }

  const otpSelector = await visible(page, OTP_SELECTORS, config.mfaTimeout);
  if (!otpSelector) {
    logger.warn('No passcode field appeared; treating the challenge as already passed');
    return;
  }

  if (trust) await tickCheckbox(page, TRUST_BROWSER_SELECTORS, 'Trust this browser', logger);

  const attempts = totpSecret ? 2 : 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const answer = totpSecret
      ? { code: freshTotp(totpSecret), trust, source: 'totp' as const }
      : await promptForPasscode({
          serviceName: profile.serviceName,
          account: config.sapUsername ?? 'your SAP user',
          timeoutMs: config.mfaTimeout,
          trustDefault: trust,
          notify: config.notify !== false,
          logger
        });

    logger.warn(`Submitting ${answer.source} passcode (attempt ${attempt}/${attempts})`);
    await page.fill(otpSelector, answer.code);
    if (answer.trust !== trust) {
      await page.$eval(TRUST_BROWSER_SELECTORS[0], element => {
        const box = element as HTMLInputElement;
        if (box.checked !== answer.trust) box.click();
      }).catch(() => {});
    }
    await clickFirstVisible(page, SUBMIT_SELECTORS, 'submit', logger);
    await page.waitForTimeout(3000);

    const stillOnCodePage = await page.waitForSelector(otpSelector, { timeout: 4000, state: 'visible' }).catch(() => null);
    if (!stillOnCodePage) {
      logger.warn('Passcode accepted');
      return;
    }
    logger.warn(attempt < attempts ? 'Passcode rejected; retrying with a fresh one' : 'Passcode still rejected');
  }
}

async function completePasswordLoginIfNeeded(
  page: Page,
  config: AuthConfig,
  profile: ServiceProfile,
  logger: Logger,
  label: string,
  expectedHost?: string
): Promise<void> {
  const currentUrl = page.url();
  const pageTitle = await page.title();
  if (!isOnAuthPage(currentUrl, pageTitle)) {
    logger.warn(`${label} loaded without visible authentication challenge`);
    return;
  }

  logger.warn(`Authentication page detected: ${pageTitle} at ${currentUrl}`);
  let credentialOrigin = '';
  await fillFirstVisible(page, USERNAME_SELECTORS, config.sapUsername!, 'username', logger, () => {
    credentialOrigin = requireCredentialOrigin(page, config, 'username');
  });

  const guardPasswordFill = () => requireCredentialOrigin(page, config, 'password', credentialOrigin);
  let passwordFilled = await tryFillFirstVisible(
    page,
    PASSWORD_SELECTORS,
    config.sapPassword!,
    'password',
    500,
    logger,
    guardPasswordFill
  );
  if (!passwordFilled) {
    logger.warn('Password field not visible yet; submitting username step');
    await clickFirstVisible(page, CONTINUE_SELECTORS, 'continue', logger);
    passwordFilled = await tryFillFirstVisible(
      page,
      PASSWORD_SELECTORS,
      config.sapPassword!,
      'password',
      20000,
      logger,
      guardPasswordFill
    );
    if (!passwordFilled) {
      if (await waitForAnyVisible(page, OTP_SELECTORS, 3000)) {
        logger.warn('Password step skipped (trusted browser); passcode requested');
      } else {
        throw new AuthenticationError('Could not find password field after username submission');
      }
    }
  }

  if (passwordFilled) {
    if (config.trustBrowser !== false) {
      await tickCheckbox(page, REMEMBER_ME_SELECTORS, 'Keep me signed in', logger);
    }
    await clickFirstVisible(page, SUBMIT_SELECTORS, 'submit', logger);
    await page.waitForTimeout(3000);
  }

  const postLoginUrl = page.url();
  const postLoginTitle = await page.title();

  if (isOnAuthPage(postLoginUrl, postLoginTitle)) {
    const wantsSeed = config.mfaMode !== 'interactive' && config.mfaMode !== 'headful';
    const totpSecret = wantsSeed ? await resolveTotpSecret(config, logger) : undefined;
    if (config.mfaMode === 'totp' && !totpSecret) {
      logger.warn('MFA_MODE=totp but no TOTP seed is configured (TOTP_SECRET / TOTP_SECRET_CMD)');
    }
    if (config.mfaMode === 'headful') {
      logger.warn(`Waiting up to ${config.mfaTimeout / 1000}s for MFA or final redirect`);
      await page.waitForURL(url => {
        const value = url.toString().toLowerCase();
        if (isAuthUrl(value)) return false;
        return expectedHost ? value.includes(expectedHost) : true;
      }, { timeout: config.mfaTimeout }).catch(() => {
        logger.warn('MFA/redirect wait timed out; checking whether cookies are still usable');
      });
      return;
    }
    await completeMfaIfNeeded(page, config, profile, logger, config.trustBrowser !== false, totpSecret).catch(error => {
      logger.warn(`Second factor could not be completed automatically: ${(error as Error).message}`);
    });
  }

  if (isOnAuthPage(page.url(), await page.title())) {
    logger.warn(`Waiting up to ${config.mfaTimeout / 1000}s for final redirect`);
    await page.waitForURL(url => {
      const value = url.toString().toLowerCase();
      if (isAuthUrl(value)) return false;
      return expectedHost ? value.includes(expectedHost) : true;
    }, { timeout: config.mfaTimeout }).catch(() => {
      logger.warn('Redirect wait timed out; checking whether cookies are still usable');
    });
  }
}

export async function performPasswordLogin(
  page: Page,
  config: AuthConfig,
  profile: ServiceProfile,
  logger: Logger
): Promise<void> {
  if (config.sapLoginUrl) {
    logger.warn(`Opening shared SAP login start URL: ${config.sapLoginUrl}`);
    await openAuthPage(page, config.sapLoginUrl, 'SAP login start', logger);
    await completePasswordLoginIfNeeded(page, config, profile, logger, 'shared SAP login');
  }

  if (profile.appUrl) {
    logger.warn(`Opening ${profile.serviceName} app to mint service session cookies`);
    await openAuthPage(page, profile.appUrl, `${profile.serviceName} app`, logger);
    const currentUrl = page.url();
    const pageTitle = await page.title();
    if (!isOnAuthPage(currentUrl, pageTitle)) {
      logger.warn(`${profile.serviceName} app loaded without visible authentication challenge`);
      return;
    }
    logger.warn(`Authentication page detected: ${pageTitle} at ${currentUrl}`);
    await completePasswordLoginIfNeeded(page, config, profile, logger, `${profile.serviceName} app session`, profile.expectedHost);
  }
}

export async function performCertificateNavigation(
  page: Page,
  config: AuthConfig,
  profile: ServiceProfile,
  logger: Logger
): Promise<void> {
  const target = profile.appUrl ?? config.sapLoginUrl;
  if (!target) {
    throw new AuthenticationError('No appUrl or sapLoginUrl configured for certificate authentication');
  }

  await openAuthPage(page, target, `${profile.serviceName} app`, logger);
  const currentUrl = page.url();
  const pageTitle = await page.title();

  if (isOnAuthPage(currentUrl, pageTitle)) {
    logger.warn(`Still on authentication page after certificate navigation: ${pageTitle} at ${currentUrl}`);
    await page.waitForURL(url => {
      const value = url.toString().toLowerCase();
      if (profile.authCompletePredicate) return profile.authCompletePredicate(value);
      if (isAuthUrl(value)) return false;
      return profile.expectedHost ? value.includes(profile.expectedHost) : true;
    }, { timeout: config.mfaTimeout }).catch(() => {
      logger.warn('Certificate auth redirect wait timed out; checking whether cookies are still usable');
    });
  } else {
    logger.warn(`${profile.serviceName} app loaded without visible authentication challenge`);
  }
}

export async function performInteractiveLogin(
  page: Page,
  config: AuthConfig,
  profile: ServiceProfile,
  logger: Logger,
  deadline: number
): Promise<void> {
  if (!config.headful) {
    throw new AuthenticationError('Interactive SAP login requires HEADFUL=true');
  }
  const targets = new Set([config.sapLoginUrl, profile.appUrl].filter((url): url is string => !!url));
  if (!targets.size) {
    throw new AuthenticationError('No sapLoginUrl or appUrl configured for interactive authentication');
  }

  // The identity provider login can succeed before the application has issued its cookies.
  logger.warn(`Sign in to ${profile.serviceName} in the browser window. Select Log On if the service opens a public page.`);
  for (const target of targets) {
    logger.warn(`Opening ${target} for interactive sign-in`);
    await openAuthPage(page, target, 'SAP login', logger);
    for (;;) {
      if (page.isClosed()) throw new AuthenticationError('Browser window closed before SAP sign-in completed');
      const title = await page.title().catch((error: Error) => {
        // A redirect can replace the document while Playwright reads its title.
        if (/execution context was destroyed|navigation/i.test(error.message)) return null;
        throw error;
      });
      if (title !== null && !isOnAuthPage(page.url(), title)) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new AuthenticationError('Manual SAP login did not complete before the timeout');
      await page.waitForTimeout(Math.min(500, remaining));
    }
  }
}
