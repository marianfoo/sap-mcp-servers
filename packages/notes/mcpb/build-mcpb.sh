#!/usr/bin/env bash
# Builds the sap-notes .mcpb bundle for Claude Desktop.
# Prereqs: npm install + npm run build at the repo root; npm i -g @anthropic-ai/mcpb (or use npx).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
NOTES="$ROOT/packages/notes"
STAGE="$(mktemp -d)/sap-notes"
mkdir -p "$STAGE/server"

# 1. pack the workspace auth dependency as a tarball
(cd "$ROOT/packages/auth" && npm pack --quiet --pack-destination "$STAGE/server")
mv "$STAGE/server"/marianfoo-sap-mcp-auth-*.tgz "$STAGE/server/sap-mcp-auth.tgz"

# 2. stage compiled server + minimal package.json pointing at the tarball
cp -r "$NOTES/dist" "$STAGE/server/dist"
# The staging directory has no workspace lockfile. Resolve direct dependencies
# from the build lock so the bundle uses the same SDK and Chromium revision as CI.
node - "$ROOT" "$STAGE/server" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [root, stage] = process.argv.slice(2);
const p = require(path.join(root, 'packages/notes/package.json'));
const lock = require(path.join(root, 'package-lock.json')).packages;
const dependencies = { ...p.dependencies };
for (const name of Object.keys(dependencies)) {
  if (name === '@marianfoo/sap-mcp-auth') {
    dependencies[name] = 'file:./sap-mcp-auth.tgz';
    continue;
  }
  const entry = lock['packages/notes/node_modules/' + name] ?? lock['node_modules/' + name];
  if (!entry?.version) throw new Error('Missing locked version for ' + name);
  dependencies[name] = entry.version;
}
const pkg = { name: p.name, version: p.version, type: p.type, main: p.main, dependencies };
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(pkg, null, 2));
NODE
(cd "$STAGE/server" && npm install --omit=dev --no-audit --no-fund)

# 3. manifest + pack
cp "$NOTES/mcpb/manifest.json" "$STAGE/manifest.json"
cp "$NOTES/mcpb/icon.png" "$STAGE/icon.png"
VERSION=$(node -p "require('$STAGE/manifest.json').version")
OUT="${1:-$NOTES/sap-notes-$VERSION.mcpb}"
npx --yes @anthropic-ai/mcpb pack "$STAGE" "$OUT"
echo "Bundle: $OUT"
