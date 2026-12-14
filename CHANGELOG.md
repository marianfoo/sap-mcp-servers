# Changelog

Notable changes to this fork. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions up to 0.3.x were released by the upstream project,
[marianfoo/sap-mcp-servers](https://github.com/marianfoo/sap-mcp-servers) (archived).
This file starts where the fork does.

## [0.5.3] — 2026-12-14

### Fixed

- Validate SAP Note and KBA identifiers against explicit metadata and SAP note
  links. Dates in titles and numbers embedded in opaque keys can no longer
  become note IDs. Reject conflicting identifiers, including on direct lookup.
- Report malformed search responses and pages with no verifiable IDs as errors.
  A valid search with zero matches still succeeds. Mixed pages keep verified
  rows and report the omitted count in the optional `skippedResults` field.
  `totalResults` remains the source total across all pages.
- Check both stdio and HTTP tool responses in the offline search tests. Run
  the search tests before packaging a tagged release as well as in CI.
- Package direct runtime dependencies at their workspace lockfile versions so
  the bundled Playwright and MCP SDK match the tested versions.

## [0.5.2] — 2026-10-14

### Fixed

- Failed Coveo searches now return an explicit unavailable-search error instead of
  trying speculative internal search endpoints. Removed the HTML fallback that
  fabricated SAP Note results and publication dates from arbitrary numbers.
  Direct retrieval remains available when the query explicitly contains a note ID.
- Added credential-free regression tests for search failures and direct lookup to CI.

## [0.5.1] — 2026-08-18

### Fixed

- Both tools are advertised as JSON Schema **draft-2020-12** instead of draft-07, so
  clients that validate a tool's `outputSchema` accept them again. Claude Code /
  Cowork validates with Ajv 2020 and refused to call either tool — *Tool
  'sap_note_fetch' has an invalid outputSchema: JSON Schema declares an unsupported
  dialect* — before the tool ever ran, which is why no request reached SAP and no
  server log showed anything.

  Nothing in this fork changed to cause it. The MCP SDK converts the Zod schemas
  itself and labels the result draft-07: `McpServer` calls `toJsonSchemaCompat()`
  with no target and its `mapMiniTarget(undefined)` returns `'draft-7'`. That has
  been true of every SDK release from 1.20 through 1.30, so the dialect on the wire
  was always draft-07; what changed is the strictness of the client reading it. Only
  a server that declares an `outputSchema` is exposed at all, which is why the
  sibling SAP Help server and the upstream API Hub / Road Map servers are unaffected.

  `src/schema-compat.ts` now converts both schemas with Zod v4 — whose
  `toJSONSchema` targets 2020-12 — and swaps them into the tools/list response on the
  way out. Tool names, inputs, outputs and the structured content are unchanged. The
  tool-contract test asserts the advertised dialect of every tool, so this cannot
  regress silently, and the whole workaround can be deleted once the SDK stops
  defaulting to draft-07.

## [0.5.0] — 2026-08-03

### Changed — breaking

- The tools are renamed `search` → `sap_note_search` and `fetch` → `sap_note_fetch`.
  Generic names are a poor fit for MCP, where a server cannot know what else is
  connected: in practice these shadowed a web-search server's identically named tools
  and the model routed to whichever it happened to see. No aliases are kept — update
  anything that names a tool explicitly. Clients discover the new names themselves.

  The companion [sap-help-mcp](https://github.com/aamelin1/sap-help-mcp) took the same
  prefix in its 1.1.0, so the two now read as one family.

### Added

- CI on every push: build and a credential-free tool-contract check across Linux,
  macOS and Windows on Node 22 and 24, version agreement between `package.json` and
  the bundle manifest, and a job that packs the `.mcpb` and inspects the result. The
  fork had dropped the upstream workflows during its slim-down because they called
  scripts that no longer existed, which left Dependabot opening pull requests with
  nothing to validate them.
- `npm run test:contract` — starts the built server, completes an `initialize`
  handshake and asserts the advertised tool names, descriptions and schemas. The one
  suite that needs no S-user, which is why CI can run it. A botched rename otherwise
  fails silently: every client keeps working until something refers to the old name.
- `SAP_NOTES_SKIP_BROWSER_PROVISION=1` suppresses the automatic Chromium download.
  Starting the server otherwise begins a ~200 MB fetch, which CI does not need and
  neither does an image with the Playwright cache baked in.

### Fixed

- `serverInfo` reports the version from `package.json` instead of a number written out
  by hand in three places, which had already drifted: clients were told 0.4.5 after the
  package had been bumped.

## [0.4.5] — 2026-07-28

### Fixed

- Session files land in the user's home directory on Windows. `env.HOME` is often
  unset there, which sent the SSO storage state into the process working directory —
  potentially read-only for Claude Desktop. Falls back to `os.homedir()`, and the
  bundle manifest pins `SAP_SSO_STORAGE_STATE` explicitly.

## [0.4.1] — 2026-07-28

### Fixed

- Chromium installs in-process rather than through a child process. Inside Claude
  Desktop `process.execPath` can be an Electron binary, so spawning it for
  `playwright install` was killed outright. The install now goes through
  playwright-core's registry API, with its stdout progress diverted away from the MCP
  protocol channel; the CLI spawn remains as a fallback with `ELECTRON_RUN_AS_NODE=1`.

## [0.4.0] — 2026-07-28

First release of the fork: the repository slimmed down to the SAP Notes server and
packaged as a one-click `.mcpb` bundle for Claude Desktop.

### Fixed

- Self-healing sessions. When SAP invalidates the session (typically after ~12 h) the
  server detects it, deletes both session artifacts and re-authenticates. Upstream
  returned a "requires browser access" stub instead, and a bug overwrote the storage
  state with a logged-out session, making recovery impossible without deleting files
  by hand.
- Clean stdout: dotenv v17 promotional output no longer leaks into the MCP protocol
  channel.

[0.5.0]: https://github.com/aamelin1/sap-notes-mcp/releases/tag/v0.5.0
[0.4.5]: https://github.com/aamelin1/sap-notes-mcp/releases/tag/v0.4.5
[0.4.1]: https://github.com/aamelin1/sap-notes-mcp/releases/tag/v0.4.1
[0.4.0]: https://github.com/aamelin1/sap-notes-mcp/releases/tag/v0.4.0
