# @marianfoo/sap-mcp-auth

> Part of the [**sap-mcp-servers**](../../README.md) monorepo (npm workspaces) — published to npm independently as `@marianfoo/sap-mcp-auth` with [build provenance](https://docs.npmjs.com/generating-provenance-statements).

Shared SAP IAS (`accounts.sap.com`) browser-login and session module for SAP MCP servers.

It drives a [Playwright](https://playwright.dev) browser to complete SAP login — username/password, SAP Passport (PFX) certificate, or interactive/manual — captures and caches the resulting session cookies, and returns a structured `AuthSession`. Service-specific differences (which app URL to open, how to scope cookies, how to validate a session) are supplied through a small `ServiceProfile`, so the login mechanics live in one place.

Used by its sibling servers in the monorepo: [`sap-api-hub-mcp`](../api-hub), [`sap-roadmap-mcp`](../roadmap), and [`sap-note-search-mcp`](../notes). Each supplies a service-specific `ServiceProfile` to this module's `SapWebAuthenticator`.

> **Unofficial.** This package is not endorsed by SAP. It automates authenticated SAP web endpoints and browser session cookies in ways that may be restricted by SAP terms of service or your organization's policies. Use at your own risk and only where you are permitted to.

## Install

`playwright` is a **peer dependency** — install it in your project (the SAP MCP servers already do):

```bash
npm install @marianfoo/sap-mcp-auth playwright
npx playwright install chromium
```

Requires Node.js >= 18 and is published as ESM only.

## Quick start

```ts
import { SapWebAuthenticator, type AuthConfig, type ServiceProfile } from '@marianfoo/sap-mcp-auth';

const config: AuthConfig = {
  authMethod: 'auto',                 // 'auto' | 'password' | 'certificate' | 'interactive'
  sapUsername: process.env.SAP_USERNAME,
  sapPassword: process.env.SAP_PASSWORD,
  sapLoginUrl: 'https://me.sap.com/home',
  mfaTimeout: 180_000,
  maxSessionAgeH: 12,
  headful: false,                     // true opens a visible browser window
  mfaMode: 'auto',                    // 'auto' | 'totp' | 'interactive' | 'headful'
  trustBrowser: true,                 // tick "Trust this browser" (90-day MFA bypass)
  totpSecretCommand: 'security find-generic-password -s sap-totp -w', // optional zero-touch MFA
  tokenCacheFile: '/abs/path/token-cache.json',
  ssoStorageStateFile: '/abs/path/.sap-mcp/sso-storage-state.json'
};

const profile: ServiceProfile = {
  serviceName: 'SAP Road Map',
  appUrl: 'https://roadmaps.sap.com/board',                 // optional page that mints app cookies
  cookieScope: { type: 'url', url: 'https://roadmaps.sap.com' },
  expectedHost: 'roadmaps.sap.com',
  // optional: confirm the cookies actually work before trusting them (cache reuse AND fresh login)
  validateSession: async cookieHeader => {
    const res = await fetch('https://roadmaps.sap.com/services/deliverable-search/periods?range=CURRENT-LAST', {
      headers: { cookie: cookieHeader, accept: 'application/json' }
    });
    return res.ok && (res.headers.get('content-type') || '').includes('json');
  }
};

const auth = new SapWebAuthenticator(config, profile);

const session = await auth.ensureSession();
const res = await fetch('https://roadmaps.sap.com/services/deliverable-search/search?q=workflow', {
  headers: { cookie: session.cookieHeader }
});
```

### Retry-on-expiry pattern

Wrap calls so an expired session re-authenticates once. Have your API layer throw an error whose message contains `SESSION_EXPIRED` / `401` / `Unauthorized` when the server returns a login page instead of data:

```ts
async function withAuthRetry<T>(fn: (cookieHeader: string) => Promise<T>): Promise<T> {
  const { cookieHeader } = await auth.ensureSession();
  try {
    return await fn(cookieHeader);
  } catch (err) {
    if (/SESSION_EXPIRED|401|Unauthorized/.test(String((err as Error)?.message))) {
      auth.invalidateAuth();
      const { cookieHeader: fresh } = await auth.ensureSession();
      return fn(fresh);
    }
    throw err;
  }
}
```

## How it works

- **Single-flight** — concurrent `ensureSession()` callers share one login attempt.
- **Cookie cache** — the session is cached to `tokenCacheFile` (JSON) and reused until the earliest cookie expiry (capped by `maxSessionAgeH`, 5-minute buffer).
- **Trusted browser** — the login ticks SAP's "Trust this browser" box by default. The resulting 90-day cookie skips MFA on later logins. It is persisted even when the short-lived session is dropped, and its client-side `Expires` is stretched on save so a browser/profile eviction does not lose it. The trust window itself does not slide: only a fresh MFA re-arms it, so call `logout()` before it lapses. `status()` reports the server window, capped at 90 days, never the stretched client expiry.
- **Second factor** — `mfaMode: 'auto'` generates a passcode from `totpSecret`/`totpSecretCommand` when configured, otherwise sends a desktop notification and opens a one-field `127.0.0.1` page (the browser stays headless). `'headful'` opens a visible window, `'interactive'` always asks a human, `'totp'` requires a seed.
- **Shared SSO** — after login the Playwright storage state is written to `ssoStorageStateFile`; other SAP MCP servers seed their browser context from it, so a single SAP login is reused across services. With `sharedSsoTokenFastPath: true` a valid storage-state file is reused **without launching a browser**.
- **`validateSession` gate** — when provided, it runs on both cached reuse and fresh login; a rejected session is evicted and re-minted once.
- **Cookie scoping** — `cookieScope` decides which cookies form the header: `{ type: 'url', url }` (origin-scoped), `{ type: 'domain', includes, fallbackToAll? }`, or `{ type: 'all' }`.
- **Credential-origin guard** — password login fills credentials only on SAP's public identity origin or the configured standard customer-IAS tenant, and refuses to forward the password when federation changes the origin.
- **Keepalive** — `keepAliveIntervalMs > 0` pings the login URL periodically while the process runs, so an idle session does not expire under a running server. It does not extend MFA trust.

## API

### `new SapWebAuthenticator(config: AuthConfig, profile: ServiceProfile)`

| Method | Description |
| --- | --- |
| `ensureSession(): Promise<AuthSession>` | Return a valid session, logging in if needed. |
| `invalidateAuth(): void` | Drop the session (memory + disk) but **keep the trusted-device cookies**; next call re-authenticates without MFA. |
| `dropSessionCookies(): void` | Alias for `invalidateAuth()`. |
| `logout(): void` | Drop session **and** device cookies, so the next login asks for a passcode again (re-arms 90 days). |
| `status(): AuthStatus` | Synchronous report: `valid`, `trustedUntil`, `trustDaysLeft`, `totpConfigured`, … |
| `loginOnly(): Promise<AuthSession>` | Force a fresh login (useful for a `HEADFUL=true` "mint SSO state" script). |
| `destroy(): Promise<void>` | Reset state and close any browser. |

### `AuthSession`

```ts
interface AuthSession {
  cookieHeader: string;       // "name=value; name2=value2" for your API requests
  cookies: Cookie[];          // Playwright cookies, scoped per profile
  expiresAt: number;          // epoch ms
  storageStateFile?: string;  // path to the shared SSO storage state, if configured
  authMethod: 'password' | 'certificate' | 'interactive';
}
```

### `ServiceProfile`

| Field | Required | Description |
| --- | --- | --- |
| `serviceName` | yes | Used in log messages. |
| `appUrl` | no | App page opened after SAP login to mint service-scoped cookies. Omit for `me.sap.com`-only flows. |
| `cookieScope` | yes | `{type:'url',url}` \| `{type:'domain',includes,fallbackToAll?}` \| `{type:'all'}`. |
| `expectedHost` | no | Substring the post-login URL must contain before the MFA/redirect wait resolves. |
| `validateSession` | no | `(cookieHeader) => Promise<boolean>`; gates cached reuse and fresh login. |
| `authCompletePredicate` | no | Override of the "left the auth pages" check during certificate auth. |
| `userAgent` | no | Custom browser user agent. |

### `AuthConfig`

`authMethod`, `sapUsername`, `sapPassword`, `pfxPath`, `pfxPassphrase`, `sapLoginUrl`, `mfaTimeout` (ms), `maxSessionAgeH`, `headful`, `tokenCacheFile`, `ssoStorageStateFile`, `browserType` (`'chromium'|'firefox'|'webkit'`), `launchRetries` (default 3), `sharedSsoTokenFastPath` (default false), `mfaMode` (default `'headful'` when `headful`, else `'auto'`), `totpSecret`, `totpSecretCommand`, `trustBrowser` (default true), `notify` (default true), `deviceCookieExtensionDays` (default 395), `keepAliveIntervalMs` (default 0), `now` (clock override for tests), `logger`.

### `loadMfaOptionsFromEnv(headful, logger?)`

Returns the env-driven MFA/trusted-browser fields as an object, for servers that build their own `AuthConfig`:

```ts
const authConfig: AuthConfig = { /* … */, ...loadMfaOptionsFromEnv(config.headful, logger) };
```

### `loadAuthConfigFromEnv(options)`

Builds an `AuthConfig` from environment variables (reads both `MAX_JWT_AGE_H` and `MAX_COOKIE_AGE_H` for compatibility):

```ts
import { loadAuthConfigFromEnv } from '@marianfoo/sap-mcp-auth';

const config = loadAuthConfigFromEnv({
  defaultTokenCacheFile: '/abs/path/token-cache.json',
  tokenCacheEnvVars: ['MY_TOKEN_CACHE_FILE', 'TOKEN_CACHE_FILE'],
  sharedSsoTokenFastPath: false,
  logger: myLogger
});
```

| Env var | Meaning |
| --- | --- |
| `AUTH_METHOD` | `auto` (default) \| `password` \| `certificate` \| `interactive` |
| `SAP_USERNAME`, `SAP_PASSWORD` | Username/password auth |
| `PFX_PATH`, `PFX_PASSPHRASE` | SAP Passport / client-certificate auth |
| `SAP_LOGIN_URL` | Login start page (default `https://me.sap.com/home`) |
| `HEADFUL` | `true` opens a visible browser |
| `MFA_TIMEOUT` | ms to wait for MFA / redirect (default `180000`) |
| `MFA_MODE` | `auto` (default) \| `totp` \| `interactive` \| `headful` |
| `TOTP_SECRET` | Base32 TOTP seed or `otpauth://` URI for zero-touch MFA |
| `TOTP_SECRET_CMD` | Command that prints the TOTP seed |
| `TRUST_BROWSER` | `false` disables ticking "Trust this browser" (default true) |
| `NOTIFY` | `false` disables the desktop notification (default true) |
| `DEVICE_COOKIE_EXTENSION_DAYS` | Client retention for device cookies (default `395`) |
| `KEEPALIVE_INTERVAL_MS` | IdP keepalive interval, `0` = off (default `0`) |
| `MAX_JWT_AGE_H` / `MAX_COOKIE_AGE_H` | Cache lifetime cap in hours (default `12`) |
| `SAP_SSO_STORAGE_STATE` | Path to the shared SSO storage-state file |
| `PLAYWRIGHT_BROWSER_TYPE` | `chromium` (default) \| `firefox` \| `webkit` |

When loading configuration from a `.env` file, quote any value containing `#`; dotenv otherwise treats `#` and everything after it as a comment. For example, use `SAP_PASSWORD="My#Pass"`. The same applies to `PFX_PASSPHRASE`.

### Customer IAS and corporate identity providers

Direct password login supports the standard SAP Cloud Identity Services tenant domains
`*.accounts.ondemand.com`, `*.accounts.cloud.sap`, and `*.accounts.sapcloud.cn`. Set `SAP_LOGIN_URL`
to the intended tenant's HTTPS URL; only that exact tenant origin and `https://accounts.sap.com`
are allowed to receive credentials. Custom IAS domains require interactive login. The authenticator waits
for the JavaScript redirect used by an unauthenticated tenant `/admin` entry page before detecting the
credential form.

If conditional authentication delegates the login to a corporate identity provider, the password flow
fails closed before filling `SAP_PASSWORD` on the new origin. Corporate federation can require different
credentials, MFA, passkeys, or organization-specific policies and must be completed through a separate
interactive login flow. The authenticator never assumes that `SAP_PASSWORD` is valid for the delegated
identity provider.

### Also exported

`isOnAuthPage`, `isAuthUrl`, `selectCookies`, `serializeCookies`, `defaultLogger`, the device-cookie helpers (`isDeviceCookie`, `splitCookies`, `trustExpiresAt`, `extendDeviceCookieExpiry`, `soonestExpiry`), the TOTP helpers (`totp`, `freshTotp`, `resolveTotpSecret`, …), `computeCookieExpiry`, `promptForPasscode`, and the error classes `AuthenticationError`, `CertificateLoadError`, `AuthenticationTimeoutError`, `BrowserNotFoundError`. The `Logger` interface lets you inject your own logger (`{ warn, error, info, debug }`); a stderr `defaultLogger` is used otherwise.

### `CertHttpsClient`: certificate login without a browser

For SAP services that accept the SAP Passport on every request, such as the Software Center OData
service and `softwaredownloads.sap.com`, `CertHttpsClient` needs no Playwright. Import it from the
subpath `@marianfoo/sap-mcp-auth/cert-client`, which does not load the browser login:

```ts
import { readFileSync } from 'node:fs';
import { CertHttpsClient } from '@marianfoo/sap-mcp-auth/cert-client';

const client = new CertHttpsClient({ pfx: readFileSync(process.env.PFX_PATH!), passphrase: process.env.PFX_PASSPHRASE });
const res = await client.fetch('https://launchpad.support.sap.com/services/odata/svt/swdcuisrv/DownloadAuthProfileSet?$format=json');
```

Each call follows redirects and posts SAML auto-submit pages (a form of hidden fields only) until
the final response; `open()` leaves its body a stream, for downloads. One in-memory cookie jar
(Domain, Path, expiry) spans all hosts; `reset()` clears it. Only HTTPS is followed. A page with a
visible field, such as a login form, is returned instead of posted. The logger gets each form step
and hop as method, host, path and status: never a query string, cookie or form value.

To fetch large HTML documents, set `walkForms: false`. Automatic form detection reads up to 2 MiB of HTML. Caller headers apply to the initial origin. Establish the session with a GET before a write or a ranged download, then send the intended method and headers to the resource.

A BTP app behind an approuter needs one more step. Without a session, it answers with a page whose
script sets cookies and sends the browser to XSUAA. The XSUAA login page names its identity provider
in a meta redirect. `approuterLogin(target, page)` takes that page and does both steps in code. The
redirects and the SAML forms do the rest, up to the app's callback, which sets the session. Then
call the resource again:

```ts
let res = await client.fetch(url, { headers: { Accept: 'application/json' } });
if (String(res.headers['content-type']).includes('html') && await client.approuterLogin(url, res.body.toString('utf8'))) {
  res = await client.fetch(url, { headers: { Accept: 'application/json' } });
}
```

Set `trustedOrigins` on the client to the exact HTTPS origins for your BTP app, XSUAA tenant and identity provider. The built-in origins are `https://accounts.sap.com`, `https://launchpad.support.sap.com` and `https://softwaredownloads.sap.com`. Every network request, including redirects and SAML form submissions, checks this list before presenting the client certificate. Use explicit tenant URLs. A successful approuter walk returns to the application origin; retry the resource there to confirm access.

## Security

The `tokenCacheFile` and the SSO `storageStateFile` contain **live SAP session cookies**. Treat them as secrets: store them outside your repo (e.g. `~/.sap-mcp/`), never commit them, and add them to `.gitignore`. Credentials and passphrases are never written to these files, but the cookies they hold can be used to act as you on SAP services until they expire.

The cache also keeps the trusted-device cookies (90-day MFA bypass). Because they are persisted with a long client expiry, deleting the cache is the way to force a passcode again — that is exactly what `logout()` does. A TOTP seed in `TOTP_SECRET` is as sensitive as the password; prefer `TOTP_SECRET_CMD` with an OS keychain.

### Finding and recovering cached sessions

**For MCP clients, set the shared-state path and each service's token-cache path to explicit absolute
paths outside `node_modules`.** The resolved paths are logged at startup, without cookie contents.

| State | Override | Default when unset |
| --- | --- | --- |
| Shared SSO | `SAP_SSO_STORAGE_STATE` | `~/.sap-mcp/sso-storage-state.json` in the user's home |
| API Hub | `API_HUB_TOKEN_CACHE_FILE` (then `TOKEN_CACHE_FILE`) | `api-hub-token-cache.json` in the process working directory |
| Road Map | `ROADMAP_TOKEN_CACHE_FILE` (then `TOKEN_CACHE_FILE`) | `roadmap-token-cache.json` in the process working directory |
| Notes | `SAP_NOTES_TOKEN_CACHE_FILE` (then `TOKEN_CACHE_FILE`) | `token-cache.json` in the installed Notes package directory |

Create the parent directory, not an empty state file. Malformed state is ignored during login; it
is replaced only after a successful, service-validated login. Rejected service caches trigger fresh
authentication. A temporary validation outage is reported and preserves the cached session.

If login needs MFA, run once with `HEADFUL=true` and complete the browser login. Notes honors this
on Windows and when launched over stdio. Explicit `DOCKER_ENV=true` or `CI=true` still forces its
browser to run headless. Use the same absolute SSO path when returning to the MCP client.

## Tests

Run `npm test -w @marianfoo/sap-mcp-auth` from the repository root for unit tests.
For browser regressions, install Chromium with `npx playwright install chromium`, then run
`npm run test:browser -w @marianfoo/sap-mcp-auth`. These tests use synthetic credentials and
locally served forms to verify allowed origins, delegated login rejection, and the tenant admin redirect.

## License

[Apache-2.0](./LICENSE)
