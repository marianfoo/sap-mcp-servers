# Changelog

## Unreleased

### Features

* **auth:** trusted-browser MFA bypass — tick SAP's "Trust this browser" box, persist the 90-day device cookies across session timeouts, and stretch their client-side expiry on save.
* **auth:** headless second-factor handling — desktop notification plus a one-field loopback code page, an optional TOTP seed (`TOTP_SECRET` / `TOTP_SECRET_CMD`) for zero-touch logins, and one automatic retry on a rejected code.
* **auth:** cookie-derived cache expiry (earliest session cookie, capped by `MAX_*_AGE_H`) instead of a blind TTL.
* **auth:** optional IdP keepalive while the process runs.
* **auth:** `status()` reporting plus `logout()` / `dropSessionCookies()`; `invalidateAuth()` now keeps device cookies instead of wiping everything.

### Tests

* Unit coverage for TOTP (RFC 6238 vectors), device-cookie handling, expiry math, and the authenticator's session/device split, with an injectable clock for fast time travel.

## [0.1.4](https://github.com/marianfoo/sap-mcp-servers/compare/sap-mcp-auth-v0.1.3...sap-mcp-auth-v0.1.4) (2026-11-20)


### Features

* **auth:** CertHttpsClient, a browserless client-certificate login ([#102](https://github.com/marianfoo/sap-mcp-servers/issues/102)) ([74d108a](https://github.com/marianfoo/sap-mcp-servers/commit/74d108aa86e347934e2fff09193cb1a9e02f115a))


### Bug Fixes

* **auth:** complete interactive sign-in at the target SAP service ([#106](https://github.com/marianfoo/sap-mcp-servers/issues/106)) ([58e4804](https://github.com/marianfoo/sap-mcp-servers/commit/58e48040dd2efae04ff5a32d5a51ff2eb3ba78b6))

## [0.1.3](https://github.com/marianfoo/sap-mcp-servers/compare/sap-mcp-auth-v0.1.2...sap-mcp-auth-v0.1.3) (2026-10-17)


### Features

* **notes:** add fetch_attachment tool to download SAP Note attachments ([#48](https://github.com/marianfoo/sap-mcp-servers/issues/48)) ([b7f5655](https://github.com/marianfoo/sap-mcp-servers/commit/b7f5655fe60b99ae0003a0d5fd14a37c94a65d29))


### Bug Fixes

* **auth:** recover malformed SSO state and validate Notes sessions ([#87](https://github.com/marianfoo/sap-mcp-servers/issues/87)) ([565145c](https://github.com/marianfoo/sap-mcp-servers/commit/565145c5c980c14d10e5b27efa328b433cfe5607))
* **deps:** refresh SDK and vulnerable dependency resolutions ([#83](https://github.com/marianfoo/sap-mcp-servers/issues/83)) ([e20284b](https://github.com/marianfoo/sap-mcp-servers/commit/e20284b923c92c3896f9d38eb79e6a438cc5c6e6))
* enforce IAS login origin boundaries ([#49](https://github.com/marianfoo/sap-mcp-servers/issues/49)) ([cee93e2](https://github.com/marianfoo/sap-mcp-servers/commit/cee93e27fc0775bd9ac51e7be97c209d76aac687))
* shared SSO state path on Windows, real notes version, keep SSO state on session expiry ([#81](https://github.com/marianfoo/sap-mcp-servers/issues/81)) ([b9ffee1](https://github.com/marianfoo/sap-mcp-servers/commit/b9ffee17604348df056eab591c8eaed1a806604b))

## [0.1.2](https://github.com/marianfoo/sap-mcp-servers/compare/sap-mcp-auth-v0.1.1...sap-mcp-auth-v0.1.2) (2026-06-02)


### Bug Fixes

* stabilize API Hub authentication ([#13](https://github.com/marianfoo/sap-mcp-servers/issues/13)) ([b584fba](https://github.com/marianfoo/sap-mcp-servers/commit/b584fba4a07eeeb2d0a0d9c33949546e1edbd070))

## [0.1.1](https://github.com/marianfoo/sap-mcp-servers/compare/sap-mcp-auth-v0.1.0...sap-mcp-auth-v0.1.1) (2026-05-29)


### Documentation

* **auth:** note npm build provenance ([fc55f39](https://github.com/marianfoo/sap-mcp-servers/commit/fc55f396a4197cee7b9a26ac4ed92ea1c867d86b))
