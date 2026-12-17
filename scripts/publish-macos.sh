#!/bin/bash
# Publish a completed, notarized build. The feed is the last write.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in
  --verify) ;;
  --publish) : "${R2_REMOTE:?Set R2_REMOTE to the name of the Lootbag rclone remote, without a colon}" ;;
  *) echo "Usage: $0 --verify | --publish" >&2; exit 1 ;;
esac
version=$(node -p "require('./src-tauri/tauri.conf.json').version")
endpoint=$(node -p "require('./src-tauri/tauri.conf.json').plugins.updater.endpoints[0]")
base=${endpoint%/latest.json}
cd src-tauri/target/release/bundle
archive="Lootbag-$version-aarch64.app.tar.gz"
zip="Lootbag-$version-macos.zip"
node - "$version" "$base/$archive" "$archive.sig" <<'NODE'
const assert = require('node:assert/strict');
const [version, url, sig] = process.argv.slice(2);
const feed = require('./latest.json');
assert.equal(feed.version, version);
assert.deepEqual(feed.platforms['darwin-aarch64'], {url, signature: require('node:fs').readFileSync(sig, 'utf8').trim()});
NODE

if [[ $1 == --publish ]]; then
  [[ $R2_REMOTE =~ ^[a-zA-Z0-9_-]+$ ]]
  remote="$R2_REMOTE:lootbag-releases"
  # Never move an existing public feed backwards or reuse a published version.
  curl -fsS --max-time 30 "$endpoint" | node -e '
    const live = JSON.parse(require("fs").readFileSync(0)).version;
    const next = process.argv[1];
    if (![live,next].every(v => /^\d+\.\d+\.\d+$/.test(v)) ||
        next.localeCompare(live, "en", {numeric:true}) <= 0) throw Error("Expected a newer stable version");
  ' "$version"
fi

for file in "$zip" "$archive" latest.json; do
  if [[ $1 == --publish ]]; then
    flags=(--immutable --checksum)
    if [[ $file == latest.json ]]; then
      flags=(--ignore-times --header-upload "Cache-Control: no-store")
    fi
    rclone copyto "$file" "$remote/$file" --s3-no-check-bucket "${flags[@]}"
  fi
  curl -fsS --max-time 300 "$base/$file" | cmp "$file" -
  echo "Verified $base/$file"
done
