#!/bin/sh
# Builds, signs, notarizes and staples Lootbag.app on this Mac.
# One-time setup: xcrun notarytool store-credentials lootbag --apple-id <id> --team-id <team>
set -eu
cd "$(dirname "$0")/.."
[ "$(uname -m)" = arm64 ] && [ -z "${CARGO_TARGET_DIR:-}" ] || { echo "Use an Apple silicon Mac and the default target directory." >&2; exit 1; }
PROFILE="${NOTARY_PROFILE:-lootbag}"
# The certificate hash from the keychain: keeps names out of the repo, and Tauri fails on non-ASCII identity names.
APPLE_SIGNING_IDENTITY="$(security find-identity -v -p codesigning | awk '/Developer ID Application/ {print $2; exit}')"
[ -n "$APPLE_SIGNING_IDENTITY" ] || { echo "No Developer ID Application certificate in the keychain." >&2; exit 1; }
export APPLE_SIGNING_IDENTITY
xcrun notarytool history --keychain-profile "$PROFILE" >/dev/null || { echo "Notary profile '$PROFILE' missing, see the setup line at the top." >&2; exit 1; }
security find-generic-password -a app.lootbag.desktop -s 'Lootbag Updater Signing' >/dev/null

pnpm test
pnpm tauri build --bundles app
BUNDLE=src-tauri/target/release/bundle
APP="$BUNDLE/macos/Lootbag.app"
VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
ZIP="$BUNDLE/Lootbag-$VERSION-macos.zip"
UPDATE="$BUNDLE/Lootbag-$VERSION-aarch64.app.tar.gz"
[ "$(plutil -extract CFBundleShortVersionString raw "$APP/Contents/Info.plist")" = "$VERSION" ]
[ "$(lipo -archs "$APP/Contents/MacOS/lootbag")" = arm64 ]
codesign --verify --strict --deep "$APP"

ditto -c -k --keepParent "$APP" "$ZIP"
xcrun notarytool submit "$ZIP" --keychain-profile "$PROFILE" --wait
xcrun stapler staple "$APP"
xcrun stapler validate "$APP"
# Re-zip so the download carries the stapled ticket and opens offline.
rm "$ZIP" && ditto -c -k --keepParent "$APP" "$ZIP"
spctl --assess --type execute --verbose "$APP"

# Sign the stapled bundle. Keep the private key out of arguments and build logs.
COPYFILE_DISABLE=1 /usr/bin/tar -czf "$UPDATE" -C "$BUNDLE/macos" Lootbag.app
set +x
key="$(security find-generic-password -a app.lootbag.desktop -s 'Lootbag Updater Signing' -w)"
TAURI_SIGNING_PRIVATE_KEY="$key" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="" \
  node_modules/.bin/tauri signer sign "$UPDATE" --app-version "$VERSION" >/dev/null
unset key
node - "$UPDATE" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const {version, plugins: {updater}} = require('./src-tauri/tauri.conf.json');
const file = process.argv[2];
const signature = fs.readFileSync(file + '.sig', 'utf8').trim();
const payload = text => Buffer.from(Buffer.from(text, 'base64').toString().split('\n')[1], 'base64');
if (!payload(signature).subarray(2, 10).equals(payload(updater.pubkey).subarray(2, 10)))
  throw Error('Signing key does not match the public key in the app');
const url = new URL(path.basename(file), updater.endpoints[0]).href;
const feed = {version, pub_date: new Date().toISOString(), platforms: {'darwin-aarch64': {url, signature}}};
fs.writeFileSync(path.join(path.dirname(file), 'latest.json'), JSON.stringify(feed, null, 2) + '\n');
NODE
echo "Ready: $ZIP, $UPDATE and $BUNDLE/latest.json"
